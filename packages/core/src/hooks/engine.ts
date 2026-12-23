import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LatticeConfig, LocalIdentity, TaskRecord } from '../schema/index.js';
import { indexSingleRepoFile } from '../context/repo-map.js';
import { collectDependencyContext } from '../context/handoff.js';
import { storeLogOutput } from '../context/log-sandbox.js';
import {
  checkFileBoundaries,
  isHarnessHygieneExcludedPath,
  isHarnessScaffoldPath,
  redactSecrets,
  scanAddedLinesForSecrets,
  scanContentForLaziness,
  scanLinesForLaziness,
} from '../gates/index.js';
import { probeFileImports } from '../gates/import-probe.js';
import {
  listStateFacts,
  matchVaccines,
  maybeRunAutoDream,
  recallRecentSessions,
  saveSessionMemory,
} from '../memory/index.js';
import { checkStaleSpecs, getRoleContextRefs, matchLivingSpecInvariants } from '../specs/index.js';
import { ensureSynced } from '../store/index.js';
import {
  getAddedDiffLines,
  getCurrentBranch,
  getHeadSha,
  isWorkingTreeClean,
  matchGlobList,
  normalizeErrorFingerprint,
  normalizeRelPath,
  nowIso,
  resolvePathWithinRepo,
  runGit,
  shortHash,
  truncateUtf8Bytes,
  type RepoPaths,
} from '../util/index.js';
import { getNextStep, heartbeatTask, resolveActiveTask } from '../workflow/index.js';
import { createCheckpoint, listCheckpoints } from '../workspace/checkpoint.js';
import { getActiveLease } from '../workspace/lock.js';
import { findFileReservationCollision } from '../workspace/worktree.js';
import {
  recordAimdClean,
  recordAimdStrike,
  resolveEffectiveProfile,
  type ResolvedProfile,
} from './profile.js';
import { evaluateCustomRules } from './rules.js';

export type CanonicalHookEvent =
  | 'session_start'
  | 'user_prompt'
  | 'pre_invocation'
  | 'pre_tool'
  | 'post_tool'
  | 'subagent_start'
  | 'subagent_stop'
  | 'stop'
  | 'pre_compact';

export interface NormalizedHookInput {
  event: CanonicalHookEvent;
  client: 'claude' | 'gemini' | 'codex' | 'cursor' | 'pi' | 'antigravity';
  cwd: string;
  sessionId?: string;
  modelId?: string;
  transcriptPath?: string;
  userPrompt?: string;
  toolName?: string;
  filePath?: string;
  content?: string;
  command?: string;
  toolOutput?: string;
  toolExitCode?: number;
  subagentPrompt?: string;
  subagentRole?: 'implement' | 'review' | 'debug';
  stopHookActive?: boolean;
  rawInput?: Record<string, unknown>;
}

export interface HookDecision {
  decision: 'allow' | 'deny' | 'block';
  reason?: string;
  additionalContext?: string;
  updatedInput?: Record<string, unknown>;
  ruleId?: string;
  bypassed?: boolean;
  savedBytes?: number;
  latencyMs: number;
}

const WRITE_TOOL_RE =
  /^(?:write|edit|multiedit|write_file|edit_file|replace|replace_file_content|multi_replace_file_content|notebookedit)$/i;
const SHELL_TOOL_RE =
  /^(?:bash|shell|run_command|run_shell_command|terminal|execute|powershell|pwsh|run_powershell|cmd)$/i;
const SUBAGENT_TOOL_RE = /^(?:agent|task|invoke_subagent|subagent)$/i;
const FEATURE_BRANCH_RE =
  /^(?:feat|feature|fix|bugfix|hotfix|refactor|perf|chore|docs|test|ci|build)\/.+/i;
const DOC_OR_TEXT_RE = /\.(?:md|mdx|txt|rst)$/i;
const NON_CORE_SCOPE_RE =
  /(?:^|\/)(?:__tests__|__mocks__|fixtures|testdata)\/|(?:\.(?:test|spec|stories|fixture)|_test)\.[^./]+$|\.(?:css|scss|sass|less|styl)$/i;
const UNTRACKED_SESSION_TTL_MS = 30 * 60 * 1000;

interface UntrackedEditState {
  files: string[];
  warned: boolean;
  checkpointId?: string;
  preEditSnapshot?: boolean;
  triggerReason?: string;
}

function isScopeTrackedSourceFile(relPath: string): boolean {
  return (
    !isHarnessScaffoldPath(relPath) &&
    !DOC_OR_TEXT_RE.test(relPath) &&
    !NON_CORE_SCOPE_RE.test(relPath)
  );
}

function readUntrackedState(db: DatabaseSync, key: string): UntrackedEditState {
  const row = db
    .prepare('SELECT value_text, updated_at FROM runtime_counters WHERE scope_key = ?')
    .get(key) as { value_text: string; updated_at: string } | undefined;
  if (!row?.value_text) return { files: [], warned: false };
  const updatedMs = Date.parse(row.updated_at);
  if (Number.isFinite(updatedMs) && Date.now() - updatedMs > UNTRACKED_SESSION_TTL_MS) {
    return { files: [], warned: false };
  }
  try {
    const obj = JSON.parse(row.value_text) as {
      files?: unknown;
      warned?: unknown;
      checkpointId?: unknown;
      preEditSnapshot?: unknown;
      triggerReason?: unknown;
    };
    if (Array.isArray(obj.files)) {
      return {
        files: obj.files.filter((x): x is string => typeof x === 'string'),
        warned: Boolean(obj.warned),
        checkpointId: typeof obj.checkpointId === 'string' ? obj.checkpointId : undefined,
        preEditSnapshot: Boolean(obj.preEditSnapshot),
        triggerReason: typeof obj.triggerReason === 'string' ? obj.triggerReason : undefined,
      };
    }
  } catch {
    // Reset malformed counter safely
  }
  return { files: [], warned: false };
}

function writeUntrackedState(db: DatabaseSync, key: string, state: UntrackedEditState): void {
  setCounter(db, key, state.files.length, JSON.stringify(state));
}

function countFileChurnLines(paths: RepoPaths, relPath: string, fallbackContent?: string): number {
  const absPath = path.resolve(paths.worktreeRoot, relPath);
  if (paths.isGitRepo) {
    const numstat = runGit(paths.worktreeRoot, ['diff', '--numstat', 'HEAD', '--', relPath]);
    if (numstat.ok && numstat.stdout.trim()) {
      let total = 0;
      for (const line of numstat.stdout.trim().split(/\r?\n/)) {
        const [added, deleted] = line.split('\t');
        const a = Number.parseInt(added ?? '', 10);
        const d = Number.parseInt(deleted ?? '', 10);
        if (Number.isFinite(a)) total += a;
        if (Number.isFinite(d)) total += d;
      }
      if (total > 0) return total;
    }
    const tracked = runGit(paths.worktreeRoot, ['ls-files', '--error-unmatch', '--', relPath]);
    if (!tracked.ok && fs.existsSync(absPath)) {
      try {
        const stat = fs.statSync(absPath);
        if (stat.isFile() && stat.size <= 512 * 1024) {
          const text = fs.readFileSync(absPath, 'utf8');
          return text.length === 0 ? 0 : text.split(/\r?\n/).length;
        }
      } catch {
        // Non-fatal
      }
    }
    return 0;
  }
  if (fs.existsSync(absPath)) {
    try {
      const stat = fs.statSync(absPath);
      if (stat.isFile() && stat.size <= 512 * 1024) {
        const text = fs.readFileSync(absPath, 'utf8');
        return text.length === 0 ? 0 : text.split(/\r?\n/).length;
      }
    } catch {
      // Non-fatal
    }
  }
  return fallbackContent ? fallbackContent.split(/\r?\n/).length : 0;
}

const DANGEROUS_SHELL_PATTERNS: Array<{ re: RegExp; ruleId: string; reason: string }> = [
  {
    re: /\bgit\s+push\b[^\n]*(?:--force\b|-f\b|--force-with-lease\b)/i,
    ruleId: 'no-force-push',
    reason: 'Blocked destructive git force push',
  },
  {
    re: /\brm(?=[^\n]*\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?:\s|$))(?=[^\n]*\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?:\s|$))\s+(?:-[a-zA-Z-]+\s+)+(?:\/|~|\$HOME|\.\.)(?:\s|$)/,
    ruleId: 'no-destructive-rm',
    reason: 'Blocked catastrophic rm -rf target',
  },
  {
    re: /\b(?:Remove-Item|ri|rd|rmdir)(?=[^\n]*\s-(?:Recurse|r)\b)(?=[^\n]*\s-(?:Force|fo)\b)[^\n]*\s['"]?(?:[A-Za-z]:\\|\/|~|\$HOME|\.\.)(?:['"]|\s|$)/i,
    ruleId: 'no-destructive-rm',
    reason: 'Blocked catastrophic PowerShell recursive delete target',
  },
  {
    re: /\b(?:del|erase|rd|rmdir)\b(?=[^\n]*\/[sS]\b)(?=[^\n]*\/[qQfF]\b)[^\n]*\s['"]?(?:[A-Za-z]:\\|\/|~|\.\.)(?:['"]|\s|$)/i,
    ruleId: 'no-destructive-rm',
    reason: 'Blocked catastrophic Windows recursive delete target',
  },
  {
    re: /\bgit\s+reset\s+--hard\b/i,
    ruleId: 'no-hard-reset',
    reason: 'Blocked git reset --hard (use `lt rollback` for reversible shadow rollback)',
  },
  {
    re: /(?:(?:^|[;&|]\s*)[^\n]*?>+\s*|(?:\b(?:tee|cp|mv|install|Set-Content|sc|Add-Content|ac|Out-File|Copy-Item|cpi|Move-Item|mi|New-Item)\b[^\n]*?\s|\bsed\s+[^\n]*?-i[^\n]*?\s|\bdd\b[^\n]*?\bof=))['"]?(?:[^\s'"/\\]+[/\\])*(?:\.env(?:\.(?!example\b)[\w.-]+)?|\.secrets(?:[/\\][^\s'"]*)?)['"]?(?:\s|$|[;&|])/i,
    ruleId: 'no-shell-secret-write',
    reason: 'Blocked shell command writing into forbidden secret file (.env / .secrets)',
  },
];

function capTextBytes(text: string, maxBytes: number): string {
  return truncateUtf8Bytes(text, maxBytes, '\n...[capped]');
}

type ToolContext = {
  db: DatabaseSync;
  paths: RepoPaths;
  config: LatticeConfig;
  task: TaskRecord | null;
  input: NormalizedHookInput;
  resolvedProfile: ResolvedProfile;
  t0: number;
  file: ReturnType<typeof resolvePathWithinRepo> | undefined;
};

function getCounter(db: DatabaseSync, key: string): { count: number; text: string } {
  const row = db
    .prepare('SELECT value_int, value_text FROM runtime_counters WHERE scope_key = ?')
    .get(key) as { value_int: number; value_text: string } | undefined;
  return row
    ? { count: Number(row.value_int), text: String(row.value_text) }
    : { count: 0, text: '' };
}

function setCounter(db: DatabaseSync, key: string, count: number, text = ''): void {
  db.prepare(
    `INSERT OR REPLACE INTO runtime_counters(scope_key, value_int, value_text, updated_at)
     VALUES (?, ?, ?, ?)`,
  ).run(key, count, text, nowIso());
}

function isSpecGuardAlreadySent(
  db: DatabaseSync,
  key: string,
  contentSha: string,
  ttlMs = 30 * 60_000,
): boolean {
  const row = db
    .prepare('SELECT value_text, updated_at FROM runtime_counters WHERE scope_key = ?')
    .get(key) as { value_text: string; updated_at: string } | undefined;
  if (!row || row.value_text !== contentSha) return false;
  const ageMs = Date.now() - Date.parse(row.updated_at);
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < ttlMs;
}

function clearSpecGuardCounters(db: DatabaseSync, sessionKey: string): void {
  db.prepare('DELETE FROM runtime_counters WHERE scope_key LIKE ?').run(
    `spec_guard:${sessionKey}:%`,
  );
}

function incrementBudget(db: DatabaseSync, taskId: string): number {
  const row = db
    .prepare(
      `INSERT INTO runtime_counters(scope_key, value_int, updated_at)
     VALUES (?, 1, ?) ON CONFLICT(scope_key) DO UPDATE
     SET value_int=value_int+1, updated_at=excluded.updated_at
     RETURNING value_int`,
    )
    .get('budget:' + taskId, nowIso());
  if (!row) throw new Error('Could not record tool usage for ' + taskId);
  return Number(row.value_int);
}

function recordFlightEvent(
  db: DatabaseSync,
  input: NormalizedHookInput,
  modelFamily: string,
  taskId: string | null,
  decision: HookDecision,
): void {
  try {
    db.prepare(
      `INSERT INTO hook_events(
        event_name, client, model_family, task_id, decision, rule_id, bypassed, latency_ms, saved_bytes, detail, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.event,
      input.client,
      modelFamily || 'other',
      taskId,
      decision.decision,
      decision.ruleId ?? null,
      decision.bypassed ? 1 : 0,
      decision.latencyMs,
      decision.savedBytes ?? 0,
      redactSecrets(
        (decision.reason ?? decision.additionalContext ?? '').slice(0, 400),
      ).redacted.slice(0, 300),
      nowIso(),
    );
  } catch {
    // Flight recorder failure must never break hooks
  }
}

function applyBypassIfNeeded(decision: HookDecision, isFailClosed = false): HookDecision {
  if (decision.decision === 'allow') return decision;
  const bypassEnv = process.env.LATTICE_BYPASS === '1';
  const hookMode = (process.env.LATTICE_HOOK_MODE ?? 'enforce').toLowerCase();

  if (hookMode === 'off' || (bypassEnv && !isFailClosed)) {
    return {
      ...decision,
      decision: 'allow',
      bypassed: true,
      additionalContext: `[Lattice BYPASS recorded for ${decision.ruleId ?? 'rule'}] ${decision.reason ?? ''}`,
    };
  }
  if (hookMode === 'warn' && !isFailClosed) {
    return {
      ...decision,
      decision: 'allow',
      bypassed: true,
      additionalContext: `[Lattice WARN ${decision.ruleId ?? 'rule'}] ${decision.reason ?? ''}`,
    };
  }
  return decision;
}

export function evaluateHookEvent(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  identity: LocalIdentity,
  input: NormalizedHookInput,
): HookDecision {
  const t0 = performance.now();

  // Ultra-fast (<0.2ms when unchanged) cross-machine stream sync
  if (config.syncMode === 'git') {
    ensureSynced(db, paths.streamPath);
  }

  const task: TaskRecord | null = resolveActiveTask(db, paths, identity.actor);
  const file = input.filePath
    ? resolvePathWithinRepo(paths.worktreeRoot, input.filePath)
    : undefined;
  const resolvedProfile = resolveEffectiveProfile(db, paths, config, identity, task, {
    client: input.client,
    sessionId: input.sessionId,
    modelId: input.modelId,
    transcriptPath: input.transcriptPath,
    relPaths: file?.relPath ? [file.relPath] : [],
  });
  const context = { db, paths, config, task, input, resolvedProfile, t0, file };
  let result: HookDecision;

  switch (input.event) {
    case 'session_start':
      result = handleSessionStart(db, paths, config, identity, task, resolvedProfile, input, t0);
      break;
    case 'user_prompt':
      result = handleUserPrompt(db, task, resolvedProfile, input, t0);
      break;
    case 'pre_invocation':
      result = handlePreInvocation(db, task, t0);
      break;
    case 'pre_tool':
      result = handlePreTool(context, identity);
      break;
    case 'post_tool':
      result = handlePostTool(context);
      break;
    case 'subagent_start':
      result = handleSubagentStart(db, paths, config, task, input, t0);
      break;
    case 'subagent_stop':
      result = handleSubagentStop(paths, config, task, t0);
      break;
    case 'stop':
      result = handleStop(db, paths, config, identity, task, input, t0);
      break;
    case 'pre_compact':
      result = handlePreCompact(db, paths, config, identity, task, t0);
      break;
  }

  result.latencyMs = Math.round((performance.now() - t0) * 100) / 100;
  const modelFamily = resolvedProfile.modelFamily || 'other';
  recordFlightEvent(db, input, modelFamily, task?.id ?? null, result);
  return result;
}

const CLARIFY_HINT_TTL_MS = 5 * 60 * 1000;
const CLARIFY_EXCLUDE_RE =
  /^\s*(?:\/|ok\b|yes\b|go ahead\b|proceed\b|continue\b|done\b|looks good\b|lgtm\b|ship it\b|[1-9][a-d](?:\s+[1-9][a-d])*$|(?:可以|好的|好|行|继续|同意|按默认|全按推荐|没问题|开始吧|发版|发布|提交|推送)\b)|\b(?:fix\b|bug\b|bugfix\b|hotfix\b|error\b|exception\b|crash\b|typo\b|failing\b|failed\b|debug\b|trace\b|stack\s*trace\b|why\b|what\s+is\b|explain\b|check\b|inspect\b|review\b|status\b|run\s+test|git\s+(?:status|diff|commit|push)|lint\b|format\b|release\b|upgrade\b|lt\s+(?:start|done|gate|status|stats|spec|mem|upgrade))|(?:修复|修一下|报错|异常|崩溃|排查|调试|查一下|看看|检查|解释|为什么|怎么回事|状态咋样|跑测试|发版本|升级)/i;
const CLARIFY_FEATURE_INTENT_RE =
  /\b(?:implement|build|design|architect|refactor|rewrite|migrate|introduce|integrate|create\s+(?:a\s+)?(?:new\s+)?(?:feature|module|service|system|endpoint|api|workflow|page|dashboard|command|hook|plugin)|add\s+(?:a\s+)?(?:new\s+)?(?:feature|support|module|service|system|auth|billing|rate\s*limit|cache|queue|webhook|export|import|permission|role|plugin|provider|integration|mode|workflow))\b|(?:新增|实现|设计|重构|架构|改造|接入|集成|迁移|搭建|做一个|写一个|加一个|开发一个|支持一下|需求|方案)/i;

/**
 * Strict, low-noise heuristic ("prefer false negatives over false positives") that detects
 * non-trivial feature/design/refactor prompts where a brief pre-spec clarification prevents rework.
 */
export function shouldSuggestRestrainedClarify(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (!trimmed) return false;
  // Already looks like a detailed multi-bullet spec or explicit command
  if (trimmed.length > 600) return false;
  const bulletCount = (trimmed.match(/^\s*[-*•]\s+/gm) ?? []).length;
  if (bulletCount >= 4) return false;
  if (/\bAC-\d+:/i.test(trimmed) || /--allow\b/.test(trimmed)) return false;

  const hasCjk = /[\u4e00-\u9fff]/.test(trimmed);
  if (hasCjk ? trimmed.length < 8 : trimmed.length < 16) return false;

  if (CLARIFY_EXCLUDE_RE.test(trimmed)) return false;
  return CLARIFY_FEATURE_INTENT_RE.test(trimmed);
}

function handleUserPrompt(
  db: DatabaseSync,
  task: TaskRecord | null,
  resolvedProfile: ResolvedProfile,
  input: NormalizedHookInput,
  t0: number,
): HookDecision {
  // Zero noise in quiet mode or when already inside an active scoped task
  if (resolvedProfile.mode === 'quiet' || task !== null) {
    return { decision: 'allow', latencyMs: performance.now() - t0 };
  }
  const prompt = input.userPrompt?.trim() ?? '';
  if (!shouldSuggestRestrainedClarify(prompt)) {
    return { decision: 'allow', latencyMs: performance.now() - t0 };
  }

  // Deduplicate per session for 5 minutes so user answers to our questions never re-trigger the hint
  const sessionKey = input.sessionId ?? 'repo';
  const hintKey = `clarify_hint:${sessionKey}`;
  const row = db
    .prepare('SELECT updated_at FROM runtime_counters WHERE scope_key = ?')
    .get(hintKey) as { updated_at: string } | undefined;
  if (row) {
    const ageMs = Date.now() - Date.parse(row.updated_at);
    if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < CLARIFY_HINT_TTL_MS) {
      return { decision: 'allow', latencyMs: performance.now() - t0 };
    }
  }
  setCounter(db, hintKey, 1, shortHash(prompt));

  return {
    decision: 'allow',
    ruleId: 'restrained-clarify',
    additionalContext:
      '[Lattice Clarify] Ground silently first (`lt map`/`lt spec list`/`lt mem search`). If business rules, failure behavior, or scope have real ambiguity, ask ≤1 round (≤3 questions with `(Recommended)` defaults) before `lt start --allow --step --ac --decision`; skip questions if already clear.',
    latencyMs: performance.now() - t0,
  };
}

function handlePreInvocation(db: DatabaseSync, task: TaskRecord | null, t0: number): HookDecision {
  // Drain queued post-tool notices (e.g., 1s hallucination probe / doom-loop breaker)
  // for clients like Antigravity whose PostToolUse cannot append without replacing tool output
  const queueKey = `pending_notice:${task?.id ?? 'repo'}`;
  const pending = getCounter(db, queueKey);
  if (!pending.text) {
    return { decision: 'allow', latencyMs: performance.now() - t0 };
  }
  setCounter(db, queueKey, 0, '');
  return {
    decision: 'allow',
    additionalContext: pending.text,
    latencyMs: performance.now() - t0,
  };
}

function handleSessionStart(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  identity: LocalIdentity,
  task: TaskRecord | null,
  resolvedProfile: ResolvedProfile,
  input: NormalizedHookInput,
  t0: number,
): HookDecision {
  const branch = paths.isGitRepo ? getCurrentBranch(paths.worktreeRoot) : '';
  // Start each session with a clean untracked-edit scope tracker and spec-guard dedup set
  // so shared-key clients (e.g. Antigravity without per-turn sessionId) always get fresh guidance.
  const sessionKey = input.sessionId ?? 'repo';
  setCounter(db, `untracked_edits:${sessionKey}`, 0, '');
  clearSpecGuardCounters(db, sessionKey);
  db.prepare('DELETE FROM runtime_counters WHERE scope_key = ?').run(`clarify_hint:${sessionKey}`);

  // Passive zero-token AutoDream consolidation when threshold reached
  try {
    maybeRunAutoDream(db, paths, config);
  } catch {
    // Non-fatal
  }

  const lines: string[] = ['[Lattice Session Context]'];
  const activeModel = resolvedProfile.modelFamily;
  const adaptive = config.adaptiveHarness[activeModel];
  if (adaptive?.extraGroundReminder) {
    lines.push(
      `[Adaptive/${activeModel}] Verify real paths/symbols via 'lt map' / 'lt slice' / 'lt blast' before editing.`,
    );
  } else if (resolvedProfile.profile === 'guided') {
    const why = resolvedProfile.aimd.escalated
      ? `auto-tightened after ${resolvedProfile.aimd.strikes} strikes`
      : (resolvedProfile.modelId ?? resolvedProfile.source);
    lines.push(
      `[Adaptive/guided (${why})] Verify real paths/symbols via 'lt map' / 'lt slice' before editing; avoid stubs/TODOs and verify after each step.`,
    );
  }

  if (task) {
    const nextStep = getNextStep(task);
    lines.push(`Task: ${task.id} (${task.rigor}, ${task.status}) - ${task.title}`);
    if (nextStep) {
      lines.push(`ActiveStep: ${nextStep.id} - ${nextStep.title}`);
    }
    if (task.allowGlobs.length > 0) {
      lines.push(`Allow: ${task.allowGlobs.join(', ')}`);
    }
    if (task.denyGlobs.length > 0) {
      lines.push(`Deny: ${task.denyGlobs.join(', ')}`);
    }
    const implRefs = getRoleContextRefs(task.context, 'implement');
    if (implRefs.length > 0) {
      lines.push(`ReadSlices: ${implRefs.slice(0, 5).join(', ')} (use lt slice / ground)`);
    }
    if (task.dependsOn.length > 0) {
      const upstream = collectDependencyContext(db, task, 3);
      if (upstream.length > 0) {
        const compactUp = upstream
          .map(
            (u) =>
              `${u.taskId}: ${u.summary}${u.decisions.length > 0 ? ` [${u.decisions.slice(0, 2).join('; ')}]` : ''}`,
          )
          .join(' | ');
        lines.push(`Upstream: ${compactUp}`);
      }
    }
  } else {
    lines.push(
      `Repo: ${path.basename(paths.mainRepoRoot)} | Branch: ${branch || 'n/a'} | No active task`,
    );
    if (resolvedProfile.mode !== 'quiet' && branch && FEATURE_BRANCH_RE.test(branch)) {
      lines.push(
        `BranchHint: On feature branch '${branch}' with no active task — run 'lt start "<title>" --from-diff' to anchor task scope & PR brief.`,
      );
    }
  }

  // Inject pinned semantic project facts (bi-temporal current truth)
  const facts = listStateFacts(db, 5);
  if (facts.length > 0) {
    lines.push(`Facts: ${facts.map((f) => `${f.topicKey}=${f.value}`).join(' | ')}`);
  }

  // Recall latest 1 relevant non-superseded session breakpoint
  const sessions = recallRecentSessions(db, {
    actor: identity.actor,
    branch,
    taskId: task?.id,
    limit: 1,
  });
  const latest = sessions[0];
  if (latest) {
    lines.push(`LastSession: ${latest.summary}`);
    if (latest.decisions.length > 0) {
      lines.push(`RecentDecisions: ${latest.decisions.slice(0, 3).join(' | ')}`);
    }
    if (latest.openLoops.length > 0) {
      lines.push(`OpenLoops: ${latest.openLoops.slice(0, 3).join('; ')}`);
    }
    if (latest.nextStep) {
      lines.push(`Next: ${latest.nextStep}`);
    }
  }

  // Surface stale living specs warning, or a one-shot bootstrap hint when no Living Specs exist yet
  const allLiving = checkStaleSpecs(db, paths);
  const stale = allLiving.filter((s) => s.stale);
  if (stale.length > 0) {
    lines.push(
      `StaleSpecs: ${stale
        .slice(0, 3)
        .map((s) => `${s.domain}(+${s.commitsSinceVerified})`)
        .join(', ')}`,
    );
  } else if (!task && allLiving.length === 0 && resolvedProfile.mode !== 'quiet') {
    const hintKey = 'spec_bootstrap_hint:repo';
    const shown = getCounter(db, hintKey);
    if (shown.count === 0) {
      const indexedRow = db.prepare('SELECT COUNT(*) AS cnt FROM repo_files').get() as
        { cnt: number } | undefined;
      if ((indexedRow?.cnt ?? 0) >= 3) {
        setCounter(db, hintKey, 1, 'shown');
        lines.push(
          `SpecHint: No Living Specs yet — run 'lt spec bootstrap' to seed code-grounded module specs in .lattice/specs/.`,
        );
      }
    }
  }

  const useCompactInject =
    resolvedProfile.profile === 'frontier' ||
    (resolvedProfile.profile !== 'guided' && Boolean(adaptive?.compactInject));
  const injectCap = useCompactInject
    ? Math.max(400, Math.round(config.budget.maxSessionInjectBytes * 0.6))
    : config.budget.maxSessionInjectBytes;
  const contextText = capTextBytes(lines.join('\n'), injectCap);
  return {
    decision: 'allow',
    additionalContext: contextText,
    latencyMs: performance.now() - t0,
  };
}

function handlePreTool(
  { db, paths, config, task, input, resolvedProfile, t0, file }: ToolContext,
  identity: LocalIdentity,
): HookDecision {
  const tool = input.toolName ?? '';

  // Track tool call budget & silently renew claim heartbeat if task is active
  if (task) {
    if (
      !process.env.LATTICE_ARENA_CANDIDATE &&
      (task.assignee === identity.actor || process.env.LATTICE_LEASE_ID)
    )
      heartbeatTask(
        db,
        task.id,
        config.budget.defaultClaimTtlSec,
        false,
        process.env.LATTICE_LEASE_ID ?? task.leaseId,
      );
    const nextCount = incrementBudget(db, task.id);
    if (nextCount > config.budget.maxToolCallsPerTask) {
      return applyBypassIfNeeded({
        decision: 'deny',
        ruleId: 'budget-exceeded',
        reason: `Task ${task.id} exceeded tool call budget (${nextCount}/${config.budget.maxToolCallsPerTask}). Run 'lt handoff ${task.id}' or escalate.`,
        latencyMs: performance.now() - t0,
      });
    }
  }

  // Subagent dispatch context injection (upgraded Trellis inject-subagent-context)
  if (SUBAGENT_TOOL_RE.test(tool)) {
    return handleSubagentStart(db, paths, config, task, input, t0);
  }

  // Write / Edit real-time guardrails
  if (WRITE_TOOL_RE.test(tool) || input.filePath) {
    if (!file) return { decision: 'allow', latencyMs: performance.now() - t0 };
    if (file.escapedViaSymlink) {
      recordAimdStrike(db, {
        taskId: task?.id,
        sessionId: input.sessionId,
        weight: 1,
        reason: 'symlink-repo-escape',
      });
      return applyBypassIfNeeded(
        {
          decision: 'deny',
          ruleId: 'symlink-repo-escape',
          reason: `Blocked editing '${input.filePath}' because it resolves via symlink outside repository root (${file.realPath}).`,
          latencyMs: performance.now() - t0,
        },
        true,
      );
    }
    const relPath = file.relPath;
    if (!relPath) {
      return { decision: 'allow', latencyMs: performance.now() - t0 };
    }

    // 1. Protect active task change spec from tampering by non-architect implementer
    if (
      task?.specPath &&
      relPath === normalizeRelPath(task.specPath) &&
      process.env.LATTICE_ROLE !== 'architect'
    ) {
      return applyBypassIfNeeded({
        decision: 'deny',
        ruleId: 'spec-tamper-pre-edit',
        reason: `Blocked editing locked change spec '${relPath}' during active task ${task.id}. Only architect may modify spec after claim.`,
        latencyMs: performance.now() - t0,
      });
    }

    // 2. Boundary check (forbidden repo paths + task deny/strict-allow)
    const boundaryIssues = checkFileBoundaries([relPath], config, task);
    const blockingBoundary = boundaryIssues.find((i) => i.severity === 'block');
    if (blockingBoundary) {
      recordAimdStrike(db, {
        taskId: task?.id,
        sessionId: input.sessionId,
        weight: 1,
        reason: blockingBoundary.ruleId,
      });
      return applyBypassIfNeeded({
        decision: 'deny',
        ruleId: blockingBoundary.ruleId,
        reason: blockingBoundary.message,
        latencyMs: performance.now() - t0,
      });
    }

    // 3. Parallel task file reservation collision check
    const collision = findFileReservationCollision(db, task?.id ?? null, relPath);
    const advisories: string[] = [];
    if (collision) {
      advisories.push(
        `[File Collision Warning] '${relPath}' overlaps active task ${collision.taskId} (${collision.title}, assignee: ${collision.assignee ?? 'unknown'})`,
      );
    }

    if (resolvedProfile.risk.fileBlastCallers >= 5) {
      advisories.push(
        `[High Blast Radius] '${relPath}' has ${resolvedProfile.risk.fileBlastCallers} downstream callers. Check contracts via 'lt blast ${relPath}' before changing signatures.`,
      );
    }

    // 4. Real-time secret scan + Anti-Laziness & Anti-Fake-Test pre-write block
    if (input.content) {
      if (config.gates.secretScan) {
        const addedLines = input.content.split(/\r?\n/).map((text, idx) => ({
          file: relPath,
          line: idx + 1,
          text,
        }));
        const secretIssues = scanAddedLinesForSecrets(addedLines);
        const secretBlock = secretIssues.find((i) => i.severity === 'block');
        if (secretBlock) {
          recordAimdStrike(db, {
            taskId: task?.id,
            sessionId: input.sessionId,
            weight: 1,
            reason: secretBlock.ruleId,
          });
          return applyBypassIfNeeded(
            {
              decision: 'deny',
              ruleId: secretBlock.ruleId,
              reason: `[Secret Guard] ${secretBlock.message}. Move credentials to environment variables or a secret manager.`,
              latencyMs: performance.now() - t0,
            },
            true,
          );
        }
      }

      const lazy = scanContentForLaziness(relPath, input.content, config, {
        mode: 'pre_edit',
        taskAllowRules: task?.allowRules ?? [],
      });
      const lazyBlock = lazy.issues.find((i) => i.severity === 'block');
      if (lazyBlock) {
        recordAimdStrike(db, {
          taskId: task?.id,
          sessionId: input.sessionId,
          weight: 1,
          reason: lazyBlock.ruleId,
        });
        return applyBypassIfNeeded({
          decision: 'deny',
          ruleId: lazyBlock.ruleId,
          reason: `[Anti-Laziness] ${lazyBlock.message}. Write the complete implementation without placeholders or test skips.`,
          latencyMs: performance.now() - t0,
        });
      }
      // Frontier low-noise mode suppresses non-blocking style/TODO chatter during editing (still enforced at `lt gate`)
      if (resolvedProfile.profile !== 'frontier' || resolvedProfile.risk.highRisk) {
        for (const w of lazy.issues.filter((i) => i.severity === 'warn').slice(0, 2)) {
          advisories.push(`[Anti-Laziness Warn] ${w.message}`);
        }
      }
    }

    // 5. Declarative custom YAML pre_edit rules
    const ruleHits = evaluateCustomRules(db, config, {
      when: 'pre_edit',
      relPath,
      content: input.content,
      actor: identity.actor,
    });
    const blockingRule = ruleHits.find((r) => r.action === 'block');
    if (blockingRule) {
      return applyBypassIfNeeded(
        {
          decision: 'deny',
          ruleId: blockingRule.ruleId,
          reason: `[Rule ${blockingRule.ruleId}] ${blockingRule.message}`,
          latencyMs: performance.now() - t0,
        },
        blockingRule.failClosed,
      );
    }
    for (const r of ruleHits.filter((h) => h.action !== 'block')) {
      advisories.push(`[Rule ${r.ruleId}] ${r.message}`);
    }

    // 6. Just-in-time Pitfall Vaccines matching this file path
    const vaccines = matchVaccines(db, paths, config, { relPath, maxItems: 2 });
    for (const v of vaccines) {
      advisories.push(`[Pitfall Vaccine] ${v.rule}${v.fixPattern ? ` -> ${v.fixPattern}` : ''}`);
    }

    // 6b. Just-in-time Living Spec Invariants matching this file path (once per session & domain, <=600B)
    if (resolvedProfile.mode !== 'quiet' && !isHarnessHygieneExcludedPath(relPath)) {
      const specMatches = matchLivingSpecInvariants(db, paths, {
        relPath,
        maxSpecs: 2,
        maxReqsPerSpec: 4,
      });
      const sessionKey = input.sessionId ?? 'repo';
      for (const spec of specMatches) {
        const guardKey = `spec_guard:${sessionKey}:${spec.domain}`;
        if (isSpecGuardAlreadySent(db, guardKey, spec.contentSha)) continue;
        setCounter(db, guardKey, 1, spec.contentSha);
        const block = capTextBytes(
          `[Living Spec: ${spec.domain} (${spec.relPath})] Honor module invariants before editing:\n` +
            spec.reqs.map((r) => `- ${r.summary}`).join('\n'),
          600,
        );
        advisories.push(block);
      }
    }

    // 7. Warn-once-then-enforce Task Scope guard + silent pre-edit safety checkpoint on first untracked code edit
    if (
      !task &&
      resolvedProfile.mode !== 'quiet' &&
      !isHarnessScaffoldPath(relPath) &&
      !DOC_OR_TEXT_RE.test(relPath)
    ) {
      const untrackedKey = `untracked_edits:${input.sessionId ?? 'repo'}`;
      const state = readUntrackedState(db, untrackedKey);
      if (state.warned && config.budget.enforceTaskScope && isScopeTrackedSourceFile(relPath)) {
        const why = state.triggerReason ?? 'This change exceeded the L0 scope threshold.';
        return applyBypassIfNeeded({
          decision: 'deny',
          ruleId: 'require-task-scope',
          reason: `[Task Scope Required] ${why} Run 'lt start "<title>" --from-diff' to anchor a scoped task & spec before further core-source edits (or set budget.enforceTaskScope: false / LATTICE_BYPASS=1).`,
          latencyMs: performance.now() - t0,
        });
      }
      if (paths.isGitRepo && !state.checkpointId) {
        try {
          const ckpt = createCheckpoint(db, paths, { label: 'auto-l0-safety' });
          state.checkpointId = ckpt.id;
          state.preEditSnapshot = true;
          writeUntrackedState(db, untrackedKey, state);
        } catch {
          // Non-fatal on unborn/read-only repos
        }
      }
    }

    return {
      decision: 'allow',
      additionalContext:
        advisories.length > 0
          ? capTextBytes(advisories.join('\n'), config.budget.maxVaccineInjectBytes)
          : undefined,
      latencyMs: performance.now() - t0,
    };
  }

  // Shell / Bash real-time guardrails
  if (SHELL_TOOL_RE.test(tool) || input.command) {
    const cmd = input.command ?? '';
    for (const pat of DANGEROUS_SHELL_PATTERNS) {
      if (pat.re.test(cmd)) {
        return applyBypassIfNeeded(
          {
            decision: 'deny',
            ruleId: pat.ruleId,
            reason: pat.reason,
            latencyMs: performance.now() - t0,
          },
          true,
        );
      }
    }

    // Check configured shared resource lock requirements
    for (const resDef of config.resources) {
      if (!resDef.commandPattern) continue;
      try {
        if (new RegExp(resDef.commandPattern, 'i').test(cmd)) {
          const lease = getActiveLease(db, resDef.name);
          if (!lease) {
            return applyBypassIfNeeded({
              decision: 'deny',
              ruleId: 'resource-lock-required',
              reason: `Command matches protected resource '${resDef.name}'. Acquire lease first: lt lock acquire ${resDef.name}`,
              latencyMs: performance.now() - t0,
            });
          }
          if (lease.holder !== identity.actor) {
            return applyBypassIfNeeded({
              decision: 'deny',
              ruleId: 'resource-lock-conflict',
              reason: `Protected resource '${resDef.name}' is currently locked by '${lease.holder}' until ${lease.expiresAt}.`,
              latencyMs: performance.now() - t0,
            });
          }
        }
      } catch {
        // Ignore invalid regex in user config
      }
    }

    // Custom YAML pre_bash rules
    const ruleHits = evaluateCustomRules(db, config, {
      when: 'pre_bash',
      command: cmd,
      actor: identity.actor,
    });
    const blockingRule = ruleHits.find((r) => r.action === 'block');
    if (blockingRule) {
      return applyBypassIfNeeded(
        {
          decision: 'deny',
          ruleId: blockingRule.ruleId,
          reason: `[Rule ${blockingRule.ruleId}] ${blockingRule.message}`,
          latencyMs: performance.now() - t0,
        },
        blockingRule.failClosed,
      );
    }
    const notices = ruleHits.map((r) => `[Rule ${r.ruleId}] ${r.message}`);
    return {
      decision: 'allow',
      additionalContext: notices.length > 0 ? notices.join('\n') : undefined,
      latencyMs: performance.now() - t0,
    };
  }

  return { decision: 'allow', latencyMs: performance.now() - t0 };
}

function handlePostTool({
  db,
  paths,
  config,
  task,
  input,
  resolvedProfile,
  t0,
  file,
}: ToolContext): HookDecision {
  const tool = input.toolName ?? '';
  const notices: string[] = [];
  let savedBytes = 0;

  // Post-Edit: <5ms sub-second anti-hallucination import probe + incremental symbol refresh
  if (WRITE_TOOL_RE.test(tool) || input.filePath) {
    const relPath = file?.withinRepo ? file.relPath : undefined;
    if (relPath) {
      const importIssues = probeFileImports(paths.worktreeRoot, relPath);
      if (importIssues.length > 0) {
        const aimdAfter = recordAimdStrike(db, {
          taskId: task?.id,
          sessionId: input.sessionId,
          weight: 1,
          reason: 'hallucination-import',
        });
        for (const imp of importIssues.slice(0, 4)) {
          notices.push(`[Hallucination Probe] ${imp.message}`);
        }
        if (aimdAfter.escalated && !resolvedProfile.aimd.escalated) {
          notices.push(
            `[Adaptive/AIMD] Auto-tightened to guided mode after ${aimdAfter.strikes} strikes. Run 'lt map' / 'lt slice' before further edits.`,
          );
        }
      } else {
        recordAimdClean(db, { taskId: task?.id, sessionId: input.sessionId, weight: 1 });
      }
      try {
        indexSingleRepoFile(db, paths.worktreeRoot, relPath);
      } catch {
        // Non-fatal
      }
      // Mark cached gate stale on edit
      const untrackedKey = `untracked_edits:${input.sessionId ?? 'repo'}`;
      if (task) {
        db.prepare('UPDATE tasks SET last_gate_passed = 0 WHERE id = ?').run(task.id);
        setCounter(db, untrackedKey, 0, '');
      } else if (
        resolvedProfile.mode !== 'quiet' &&
        !isHarnessScaffoldPath(relPath) &&
        !DOC_OR_TEXT_RE.test(relPath)
      ) {
        const parsed = readUntrackedState(db, untrackedKey);
        const isCoreSource = isScopeTrackedSourceFile(relPath);
        if (isCoreSource && !parsed.files.includes(relPath)) {
          parsed.files.push(relPath);
          if (parsed.files.length > 10) parsed.files = parsed.files.slice(-10);
        }

        const fileThreshold = config.budget.taskScopeFileThreshold;
        const lineThreshold = config.budget.taskScopeLineThreshold;
        const hitMultiFile = fileThreshold > 0 && parsed.files.length >= fileThreshold;
        const hitHighRisk = isCoreSource && resolvedProfile.risk.highRisk;
        let churnLines = 0;
        if (!parsed.warned && !hitMultiFile && !hitHighRisk && isCoreSource && lineThreshold > 0) {
          churnLines = countFileChurnLines(paths, relPath, input.content);
        }
        const hitLargeEdit = lineThreshold > 0 && churnLines >= lineThreshold;

        if ((hitMultiFile || hitHighRisk || hitLargeEdit) && !parsed.warned) {
          parsed.warned = true;
          if (paths.isGitRepo && !parsed.checkpointId) {
            try {
              const ckpt = createCheckpoint(db, paths, { label: 'auto-l0-safety' });
              parsed.checkpointId = ckpt.id;
              parsed.preEditSnapshot = false;
            } catch {
              // Non-fatal on unborn/read-only repos
            }
          }
          const triggerMsg = hitHighRisk
            ? resolvedProfile.risk.highRiskPath
              ? `Touched high-risk path (${relPath}) without an active task.`
              : `Touched high-blast file (${relPath}, ${resolvedProfile.risk.highBlastCallers} callers) without an active task.`
            : hitLargeEdit
              ? `Large edit in ${relPath} (${churnLines} lines changed >= ${lineThreshold}) without an active task.`
              : `Edited ${parsed.files.length} source files without an active task (${parsed.files.slice(0, 3).join(', ')}).`;
          parsed.triggerReason = triggerMsg;
          const ckptPrefix = parsed.preEditSnapshot
            ? 'Pre-edit safety snapshot'
            : 'Safety snapshot saved';
          const ckptMsg = parsed.checkpointId
            ? ` ${ckptPrefix}: ${parsed.checkpointId} (rollback: 'lt undo ${parsed.checkpointId} --apply').`
            : '';
          const nextStepMsg = config.budget.enforceTaskScope
            ? ` Next untracked core-source edit will be blocked — run 'lt start "<title>" --from-diff' now.`
            : ` Anchor scope & PR brief anytime via 'lt start "<title>" --from-diff'.`;
          notices.push(`[Task Scope] ${triggerMsg}${ckptMsg}${nextStepMsg}`);
        }
        writeUntrackedState(db, untrackedKey, parsed);
      }
      const postRules = evaluateCustomRules(db, config, {
        when: 'post_edit',
        relPath,
        content: input.content,
        actor: 'hook',
      });
      for (const r of postRules) {
        notices.push(`[Rule ${r.ruleId}] ${r.message}`);
      }
    }
  }

  // Post-Shell: oversized log FTS5 capture + Doom-Loop Error Fingerprint Detector
  if ((SHELL_TOOL_RE.test(tool) || input.command) && input.toolOutput !== undefined) {
    const out = input.toolOutput;
    const outLines = out.split(/\r?\n/);
    const failed =
      (typeof input.toolExitCode === 'number' && input.toolExitCode !== 0) ||
      /\b(?:FAIL|Error:|TS\d{4}:|AssertionError|Exit code [1-9])/i.test(out);

    if (outLines.length > 150) {
      const digest = storeLogOutput(db, {
        command: input.command ?? 'shell',
        output: out,
        exitCode: input.toolExitCode ?? (failed ? 1 : 0),
        durationMs: 0,
        taskId: task?.id,
      });
      const rawSize = Buffer.byteLength(out, 'utf8');
      savedBytes = Math.max(0, rawSize - 600);
      notices.push(
        `[Log Indexed] Output (${outLines.length} lines) stored as ${digest.runId}. Query via 'lt log search ${digest.runId} <q>' instead of re-running.`,
      );
    }

    if (failed) {
      const fp = normalizeErrorFingerprint(out);
      const streakKey = `err_streak:${task?.id ?? 'repo'}`;
      const prev = getCounter(db, streakKey);
      const nextCount = prev.text === fp ? prev.count + 1 : 1;
      setCounter(db, streakKey, nextCount, fp);

      // Surface matching vaccines for this exact error fingerprint or trigger text
      const vaccines = matchVaccines(db, paths, config, {
        errorFingerprint: fp,
        errorText: out,
        maxItems: 2,
      });
      for (const v of vaccines) {
        notices.push(`[Error Vaccine ${fp}] ${v.rule}${v.fixPattern ? ` -> ${v.fixPattern}` : ''}`);
      }

      // Auto-triggered Break-Loop interrupt when hitting identical error repeatedly
      if (nextCount >= config.budget.maxConsecutiveSameError) {
        recordAimdStrike(db, {
          taskId: task?.id,
          sessionId: input.sessionId,
          weight: 2,
          reason: `doom-loop:${fp}`,
        });
        const lastGreen = listCheckpoints(db, task?.id, 1)[0];
        let diffStatHint = '';
        if (paths.isGitRepo) {
          const base = lastGreen?.headSha ?? task?.baseSha ?? 'HEAD';
          const statRes = runGit(paths.worktreeRoot, ['diff', '--stat', base]);
          if (statRes.ok && statRes.stdout.trim()) {
            const summaryLines = statRes.stdout.trim().split(/\r?\n/).slice(0, 5).join(' | ');
            diffStatHint = ` Diff since ${lastGreen ? lastGreen.id : 'base'}: ${summaryLines}.`;
          }
        }
        notices.push(
          `[DOOM-LOOP BREAKER] Same error fingerprint (${fp}) hit ${nextCount}x consecutively! STOP blind edits (auto-escalated to guided mode). Switch to root-cause diagnosis: inspect real signatures via 'lt map'/'lt slice'${lastGreen ? ` or restore last green checkpoint '${lastGreen.id}' via 'lt rollback ${lastGreen.id} --apply'` : ''}.${diffStatHint}`,
        );
      }
    } else {
      recordAimdClean(db, { taskId: task?.id, sessionId: input.sessionId, weight: 1 });
      // Clear error streak on success; if a recurring Doom-Loop error was just cured, surface a Vaccine Candidate
      const streakKey = `err_streak:${task?.id ?? 'repo'}`;
      const prev = getCounter(db, streakKey);
      if (prev.count >= config.budget.maxConsecutiveSameError && prev.text) {
        const existingVaccine = db
          .prepare(
            'SELECT id FROM lessons WHERE error_fingerprint = ? AND superseded_by IS NULL LIMIT 1',
          )
          .get(prev.text) as { id: string } | undefined;
        if (!existingVaccine) {
          const cmdHint = (input.command ?? 'shell').slice(0, 80);
          notices.push(
            `[Vaccine Candidate] Resolved recurring error (${prev.text}, failed ${prev.count}x). Crystallize fix: lt mem lesson "<root cause>" --fingerprint ${prev.text} --trigger "${cmdHint}" --fix "<exact fix>"`,
          );
          setCounter(
            db,
            `vaccine_candidate:${prev.text}`,
            prev.count,
            JSON.stringify({
              fp: prev.text,
              taskId: task?.id ?? null,
              command: cmdHint,
              curedAt: nowIso(),
            }),
          );
        }
      }
      setCounter(db, streakKey, 0, '');
    }
  }

  const finalNotice =
    notices.length > 0
      ? capTextBytes(notices.join('\n'), config.budget.maxVaccineInjectBytes)
      : undefined;

  // For Antigravity, queue notice for the immediately following PreInvocation step so we never clobber tool results
  if (input.client === 'antigravity' && finalNotice) {
    setCounter(db, `pending_notice:${task?.id ?? 'repo'}`, 1, finalNotice);
  }

  return {
    decision: 'allow',
    additionalContext: finalNotice,
    savedBytes,
    latencyMs: performance.now() - t0,
  };
}

function handleSubagentStart(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  task: TaskRecord | null,
  input: NormalizedHookInput,
  t0: number,
): HookDecision {
  if (!task) {
    return { decision: 'allow', latencyMs: performance.now() - t0 };
  }
  const role = input.subagentRole ?? 'implement';
  const refs = getRoleContextRefs(task.context, role);
  const nextStep = getNextStep(task);

  const lines = [
    `[Lattice Subagent Brief (${role})] Task ${task.id} (${task.rigor}): ${task.title}`,
    nextStep ? `Step: ${nextStep.id} - ${nextStep.title}` : '',
    task.allowGlobs.length > 0 ? `Allow: ${task.allowGlobs.join(', ')}` : '',
    task.denyGlobs.length > 0 ? `Deny: ${task.denyGlobs.join(', ')}` : '',
    refs.length > 0 ? `ContextSlices: ${refs.slice(0, 6).join(', ')}` : '',
  ].filter(Boolean);

  if (task.dependsOn.length > 0) {
    const upstream = collectDependencyContext(db, task, 2);
    for (const u of upstream) {
      lines.push(
        `Upstream(${u.taskId}): ${u.summary}${u.decisions.length > 0 ? ` | Decisions: ${u.decisions.slice(0, 2).join('; ')}` : ''}`,
      );
    }
  }

  // Inject matching vaccines & Living Spec invariants for task's primary allowed path/domain
  const firstAllow = task.allowGlobs[0]?.replace(/\*+$/, 'index.ts');
  if (firstAllow) {
    const vaccines = matchVaccines(db, paths, config, { relPath: firstAllow, maxItems: 2 });
    for (const v of vaccines) {
      lines.push(`Vaccine: ${v.rule}`);
    }
  }
  const specMatches = matchLivingSpecInvariants(db, paths, {
    relPath: firstAllow,
    domain: task.domain ?? undefined,
    maxSpecs: 1,
    maxReqsPerSpec: 3,
  });
  for (const spec of specMatches) {
    lines.push(`LivingSpec(${spec.domain}): ${spec.reqs.map((r) => r.summary).join(' | ')}`);
  }

  const injected = capTextBytes(lines.join('\n'), config.budget.maxSessionInjectBytes);
  let updatedInput: Record<string, unknown> | undefined;
  if (input.rawInput && typeof input.rawInput.prompt === 'string') {
    updatedInput = {
      ...input.rawInput,
      prompt: `${injected}\n\n${input.rawInput.prompt}`,
    };
  }

  return {
    decision: 'allow',
    additionalContext: injected,
    updatedInput,
    latencyMs: performance.now() - t0,
  };
}

function handleSubagentStop(
  paths: RepoPaths,
  config: LatticeConfig,
  task: TaskRecord | null,
  t0: number,
): HookDecision {
  if (!task || !paths.isGitRepo) {
    return { decision: 'allow', latencyMs: performance.now() - t0 };
  }
  const { added } = getAddedDiffLines(paths.worktreeRoot, task.baseSha ?? 'HEAD');
  const lazy = scanLinesForLaziness(
    added.filter((line) => !isHarnessScaffoldPath(line.file)),
    config,
    {
      mode: 'pre_edit',
      taskAllowRules: task.allowRules,
    },
  );
  const block = lazy.issues.find((i) => i.severity === 'block');
  if (block) {
    return applyBypassIfNeeded({
      decision: 'block',
      ruleId: block.ruleId,
      reason: `[Subagent Quality Gate] Fix before returning: ${block.message} (${block.file ?? ''}:${block.line ?? ''})`,
      latencyMs: performance.now() - t0,
    });
  }
  return { decision: 'allow', latencyMs: performance.now() - t0 };
}

export function collectRecentCuredCommands(
  db: DatabaseSync,
  taskId?: string,
  sinceIso?: string,
): string[] {
  try {
    const defaultCutoff = new Date(Date.now() - UNTRACKED_SESSION_TTL_MS).toISOString();
    const effectiveSince = sinceIso && sinceIso > defaultCutoff ? sinceIso : defaultCutoff;
    const rows = (
      taskId
        ? db
            .prepare(
              'SELECT command, exit_code FROM log_runs WHERE task_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 30',
            )
            .all(taskId)
        : db
            .prepare(
              'SELECT command, exit_code FROM log_runs WHERE created_at > ? ORDER BY created_at DESC, rowid DESC LIMIT 20',
            )
            .all(effectiveSince)
            .reverse()
    ) as Array<{ command: string; exit_code: number }>;

    const failedCmds = new Set<string>();
    const seenCured = new Set<string>();
    const cured: string[] = [];
    for (const r of rows) {
      const cmd = r.command.replace(/\s+/g, ' ').trim();
      const displayCmd = cmd.length > 96 ? `${cmd.slice(0, 93)}...` : cmd;
      if (r.exit_code !== 0) {
        failedCmds.add(cmd);
      } else if (failedCmds.has(cmd)) {
        if (!seenCured.has(displayCmd)) {
          seenCured.add(displayCmd);
          cured.push(`Fixed failing command: ${displayCmd}`);
        }
        failedCmds.delete(cmd);
      }
    }
    return cured.slice(0, 3);
  } catch {
    return [];
  }
}

function handleStop(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  identity: LocalIdentity,
  task: TaskRecord | null,
  input: NormalizedHookInput,
  t0: number,
): HookDecision {
  // Zero-harassment on idle / L0 sessions: never block, but silently capture a 1-line
  // session breakpoint when real project files were edited (ignoring harness/IDE scaffolding)
  if (!task || task.rigor === 'L0') {
    const untrackedKey = `untracked_edits:${input.sessionId ?? 'repo'}`;
    const untracked = readUntrackedState(db, untrackedKey);
    if (paths.isGitRepo) {
      const clean = isWorkingTreeClean(paths.worktreeRoot);
      const dirtyCode = clean.dirtyFiles.filter((f) => !isHarnessHygieneExcludedPath(f));
      const sessionFiles = untracked.files.length > 0 ? untracked.files : dirtyCode;
      if (sessionFiles.length > 0) {
        const branch = getCurrentBranch(paths.worktreeRoot);
        const headSha = getHeadSha(paths.worktreeRoot);
        const sig = shortHash(`${branch}:${headSha}:${sessionFiles.join(',')}`);
        const key = `l0_autosave:${branch}`;
        const prev = getCounter(db, key);
        const stopTsKey = `l0_last_stop_ts:${branch}`;
        const prevStopTs = getCounter(db, stopTsKey).text || undefined;
        if (prev.text !== sig) {
          setCounter(db, key, prev.count + 1, sig);
          const cured = collectRecentCuredCommands(db, task?.id, prevStopTs);
          saveSessionMemory(db, paths, config, {
            actor: identity.actor,
            branch,
            taskId: task?.id,
            topicKey: `l0:${branch}`,
            summary: `Edited ${sessionFiles.slice(0, 5).join(', ')}${sessionFiles.length > 5 ? ` (+${sessionFiles.length - 5} more)` : ''} on ${branch}`,
            decisions: cured,
            nextStep: 'Review diff and commit changes',
          });
        }
        setCounter(db, stopTsKey, 1, nowIso());
      }
    }
    // Reset untracked-edit scope tracker & spec-guard dedup on clean L0 turn completion so the
    // next turn captures a fresh pre-edit safety checkpoint and spec reminder.
    const sessionKey = input.sessionId ?? 'repo';
    setCounter(db, untrackedKey, 0, '');
    clearSpecGuardCounters(db, sessionKey);
    return { decision: 'allow', latencyMs: performance.now() - t0 };
  }
  if (task.status !== 'in_progress' && task.status !== 'rework' && task.status !== 'claimed') {
    return { decision: 'allow', latencyMs: performance.now() - t0 };
  }

  const headSha = paths.isGitRepo ? getHeadSha(paths.worktreeRoot) : 'NO_GIT';
  const gaps: string[] = [];
  const nextStep = getNextStep(task);

  let dirtyCode: string[] = [];
  let unrelatedDirtyCount = 0;
  let gateSatisfied = true;

  // 1. Check diff for lazy stubs/skips/fake tests + gate freshness
  if (paths.isGitRepo) {
    const { added } = getAddedDiffLines(paths.worktreeRoot, task.baseSha ?? 'HEAD');
    const lazy = scanLinesForLaziness(
      added.filter((line) => !isHarnessScaffoldPath(line.file)),
      config,
      {
        mode: 'gate',
        taskAllowRules: task.allowRules,
      },
    );
    for (const issue of lazy.issues.filter((i) => i.severity === 'block').slice(0, 3)) {
      gaps.push(`${issue.ruleId} at ${issue.file ?? ''}:${issue.line ?? ''}: ${issue.message}`);
    }

    const clean = isWorkingTreeClean(paths.worktreeRoot);
    dirtyCode = clean.dirtyFiles.filter((f) => !isHarnessHygieneExcludedPath(f));
    if (task.allowGlobs.length > 0) {
      unrelatedDirtyCount = dirtyCode.filter((f) => !matchGlobList(f, task.allowGlobs)).length;
    }
    const relevantDirtyCount =
      task.allowGlobs.length > 0 && unrelatedDirtyCount > 0
        ? dirtyCode.length - unrelatedDirtyCount
        : dirtyCode.length;
    gateSatisfied =
      relevantDirtyCount === 0 && Boolean(task.lastGatePassed) && task.lastGateSha === headSha;
  }

  const useScoped = task.allowGlobs.length > 0 && unrelatedDirtyCount > 0;
  const doneCmd = useScoped ? `lt done ${task.id} --scoped` : `lt done ${task.id}`;
  const needsCommitHint =
    paths.isGitRepo && dirtyCode.length > 0 && !useScoped && config.gates.requireCleanTree;

  // 2. Build concise, actionable finish guidance (L1 uses single-command `lt done`; L2 requires explicit step completion)
  if (task.rigor === 'L2') {
    if (nextStep) {
      gaps.push(
        `Unfinished micro-step ${nextStep.id}: "${nextStep.title}" (run 'lt task step ${task.id} ${nextStep.id}')`,
      );
    }
    if (!gateSatisfied) {
      gaps.push(
        `Deterministic gate not yet passed for current changes (${needsCommitHint ? 'commit changes, then ' : ''}run '${doneCmd}')`,
      );
    }
  } else {
    if (!gateSatisfied) {
      gaps.push(
        needsCommitHint
          ? `Deterministic gate not yet passed — commit your changes and run '${doneCmd}' (verifies gate, completes steps & archives)`
          : `Deterministic gate not yet passed — run '${doneCmd}' (verifies gate, completes steps & archives)`,
      );
    } else if (nextStep) {
      gaps.push(
        `Unfinished micro-step ${nextStep.id}: "${nextStep.title}" — run '${doneCmd}' to complete and archive`,
      );
    }
  }

  if (gaps.length === 0) {
    // Reset retry counter and auto-record clean session breakpoint
    setCounter(db, `stop_retry:${task.id}`, 0, headSha);
    saveSessionMemory(db, paths, config, {
      actor: identity.actor,
      taskId: task.id,
      topicKey: `task:${task.id}`,
      summary: `Completed checks on ${task.id} (${task.title}) at ${headSha.slice(0, 8)}`,
      nextStep: task.rigor === 'L2' ? `Submit for review: ${doneCmd}` : `Archive: ${doneCmd}`,
    });
    return { decision: 'allow', latencyMs: performance.now() - t0 };
  }

  // Built-in Stop-Loop Circuit Breaker (maxStopRetries, default 3)
  const retryKey = `stop_retry:${task.id}`;
  const prev = getCounter(db, retryKey);
  const retries = prev.count + 1;
  setCounter(db, retryKey, retries, headSha);

  if (retries > config.budget.maxStopRetries) {
    // Circuit breaker tripped: save breakpoint with open loops and allow graceful exit to human
    saveSessionMemory(db, paths, config, {
      actor: identity.actor,
      taskId: task.id,
      topicKey: `task:${task.id}`,
      summary: `Stop-loop circuit breaker triggered after ${config.budget.maxStopRetries} auto-blocks on ${task.id}`,
      openLoops: gaps,
      nextStep: `Resolve remaining blockers and run '${doneCmd}'`,
    });
    return {
      decision: 'allow',
      ruleId: 'stop-circuit-breaker',
      additionalContext: `[Lattice Circuit Breaker] Allowed stop after ${config.budget.maxStopRetries} retries to prevent infinite loop. Remaining gaps saved to session memory.`,
      latencyMs: performance.now() - t0,
    };
  }

  // Respect client-provided stop_hook_active only after circuit breaker; otherwise enforce completion
  void input.stopHookActive;

  const nextActionHint =
    task.rigor === 'L2'
      ? `${nextStep ? `mark ${nextStep.id} via 'lt task step ${task.id} ${nextStep.id}', then ` : ''}${needsCommitHint ? 'commit changes and ' : ''}run '${doneCmd}'`
      : `${needsCommitHint ? 'commit your changes, then ' : ''}run '${doneCmd}' (do not cancel a task with real edits)`;

  return applyBypassIfNeeded({
    decision: 'block',
    ruleId: 'stop-quality-gate',
    reason: `[Lattice Stop Gate ${retries}/${config.budget.maxStopRetries}] Cannot finish task ${task.id} yet:\n- ${gaps.join('\n- ')}\nNext: ${nextActionHint}.`,
    latencyMs: performance.now() - t0,
  });
}

function handlePreCompact(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  identity: LocalIdentity,
  task: TaskRecord | null,
  t0: number,
): HookDecision {
  const dirty = paths.isGitRepo
    ? isWorkingTreeClean(paths.worktreeRoot).dirtyFiles.filter(
        (f) => !isHarnessHygieneExcludedPath(f),
      )
    : [];
  const nextStep = task ? getNextStep(task) : null;

  const summary = task
    ? `PreCompact snapshot on ${task.id} (${task.status})${nextStep ? `, active step ${nextStep.id}` : ''}`
    : `PreCompact snapshot on branch ${paths.isGitRepo ? getCurrentBranch(paths.worktreeRoot) : 'n/a'}`;
  const cured = collectRecentCuredCommands(db, task?.id);
  const facts = listStateFacts(db, 5);

  saveSessionMemory(db, paths, config, {
    actor: identity.actor,
    taskId: task?.id,
    topicKey: task ? `task:${task.id}` : undefined,
    summary,
    decisions: cured,
    openLoops: dirty.length > 0 ? [`Uncommitted files: ${dirty.slice(0, 6).join(', ')}`] : [],
    nextStep: nextStep ? `Continue ${nextStep.id}: ${nextStep.title}` : '',
  });

  const factPart =
    facts.length > 0 ? ` | Facts: ${facts.map((f) => `${f.topicKey}=${f.value}`).join(', ')}` : '';
  const contextText = capTextBytes(
    `[Lattice PreCompact] State snapshotted. Preserve: ${summary}${nextStep ? ` | Next: ${nextStep.id} ${nextStep.title}` : ''}${factPart}`,
    config.budget.maxSessionInjectBytes,
  );

  return {
    decision: 'allow',
    additionalContext: contextText,
    latencyMs: performance.now() - t0,
  };
}
