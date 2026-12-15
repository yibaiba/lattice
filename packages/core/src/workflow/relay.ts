import { isHarnessScaffoldPath } from '../gates/boundary.js';
import { deliveryEvidence } from './delivery.js';
import { controlPlanePathsForWorktree } from './worktree-paths.js';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { buildSurgicalBrief } from '../context/brief.js';
import { buildTaskExplainBrief } from '../context/explain.js';
import { buildHandoffPacket } from '../context/handoff.js';
import { runDeterministicGate } from '../gates/runner.js';
import { runTargetedMutationProbe } from '../gates/mutate.js';
import { classifyModelToProfile } from '../hooks/profile.js';
import { matchVaccines, saveSessionMemory } from '../memory/index.js';
import type {
  GateReport,
  HarnessProfile,
  LatticeConfig,
  ModelFamily,
  VerdictFinding,
  VerdictRecord,
} from '../schema/index.js';
import { getMeta, getTaskById, setMeta } from '../store/index.js';
import {
  getDiffFiles,
  isWorkingTreeClean,
  loadConfig,
  shortId,
  getHeadSha,
  loadRoutingConfig,
  nowIso,
  resolveRepoPaths,
  runGit,
  type RepoPaths,
} from '../util/index.js';
import { listCheckpoints } from '../workspace/checkpoint.js';
import {
  pendingWorkerEdits,
  cleanManagedWorktree,
  createManagedWorktree,
} from '../workspace/worktree.js';
import { recordVerdict } from './machine.js';

export type RelayTarget = 'claude' | 'codex' | 'gemini' | 'pi' | 'opencode' | (string & {});
export type RelayMode = 'diagnose' | 'review' | 'verify' | 'implement' | 'resolve_conflict';

export interface RelayUsageSummary {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface RelayCommandSpec {
  command: string;
  args: string[];
  modelFamily: ModelFamily;
  profile?: HarnessProfile;
}

export interface RunRelayOptions {
  isCancelled?: () => boolean;
  leaseId?: string | null;
  taskId: string;
  target: RelayTarget;
  mode: RelayMode;
  actor?: string;
  phase?: string;
  profile?: HarnessProfile;
  extraEnv?: Record<string, string>;
  timeoutSec?: number;
  /** Optional shell command override (receives prompt via stdin or LATTICE_RELAY_PROMPT env) */
  commandOverride?: string;
  cwdOverride?: string;
  repairFeedback?: string;
  conflictContext?: { targetBranch: string; conflictFiles: string[] };
  onOutputChunk?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  dryRun?: boolean;
}

export interface RelayResult {
  taskId: string;
  target: RelayTarget;
  mode: RelayMode;
  modelFamily: ModelFamily;
  dryRun: boolean;
  exitCode: number;
  durationMs: number;
  prompt: string;
  rawOutput: string;
  usage?: RelayUsageSummary;
  sessionId?: string;
  verdict?: VerdictRecord;
  escalated?: boolean;
}

export function resolveRelayDriver(
  target: RelayTarget,
  prompt: string,
  config?: LatticeConfig,
  paths?: RepoPaths,
  mode?: RelayMode,
): RelayCommandSpec {
  const custom =
    config?.relay?.drivers?.[target] ?? loadRoutingConfig(paths).routing.drivers?.[target];
  if (custom) {
    const hasPlaceholder = custom.args.some((a) => a.includes('{{prompt}}'));
    const args = hasPlaceholder
      ? custom.args.map((a) => a.replace(/\{\{prompt\}\}/g, prompt))
      : [...custom.args, prompt];
    return {
      command: custom.command,
      args,
      modelFamily: custom.modelFamily,
      profile: custom.profile,
    };
  }
  const needsWrite = mode === 'implement' || mode === 'resolve_conflict';
  switch (target) {
    case 'claude':
      return {
        command: 'claude',
        args: ['-p', prompt],
        modelFamily: 'claude',
        profile: 'frontier',
      };
    case 'codex': {
      const codexArgs = ['exec', '--ephemeral', '-s', needsWrite ? 'workspace-write' : 'read-only'];
      // In linked git worktrees, allow Codex workspace-write sandbox to access shared mainRepoRoot `.git` commondir & `.lattice/`
      if (
        needsWrite &&
        paths?.isGitRepo &&
        paths.mainRepoRoot &&
        paths.worktreeRoot &&
        path.resolve(paths.mainRepoRoot) !== path.resolve(paths.worktreeRoot)
      ) {
        codexArgs.push('--add-dir', paths.mainRepoRoot);
      }
      codexArgs.push('--', prompt);
      return {
        command: 'codex',
        args: codexArgs,
        modelFamily: 'openai',
        profile: 'frontier',
      };
    }
    case 'gemini':
      return {
        command: 'gemini',
        args: ['-p', prompt],
        modelFamily: 'gemini',
        profile: 'balanced',
      };
    case 'pi':
      return {
        command: 'pi',
        args: needsWrite
          ? ['-p', '--no-session', '--', prompt]
          : ['-p', '--no-session', '--tools', 'read,grep,find,ls', '--', prompt],
        modelFamily: 'other',
        profile: 'balanced',
      };
    case 'opencode':
      return {
        command: 'opencode',
        args: ['run', prompt],
        modelFamily: 'other',
        profile: 'balanced',
      };
    default:
      return {
        command: target,
        args: [prompt],
        modelFamily: 'other',
        profile: classifyModelToProfile(target),
      };
  }
}

/**
 * Best-effort extractor for token & USD cost telemetry emitted by headless CLI agents
 * (supports JSON usage objects as well as compact textual usage lines).
 */
export function parseRelayUsage(rawOutput: string): RelayUsageSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;

  // 1. JSON fields (`input_tokens` / `prompt_tokens`, `output_tokens` / `completion_tokens`, `total_cost_usd` / `cost_usd`)
  const inM = rawOutput.match(/"(?:input_tokens|prompt_tokens|inputTokens)"\s*:\s*(\d+)/);
  const outM = rawOutput.match(/"(?:output_tokens|completion_tokens|outputTokens)"\s*:\s*(\d+)/);
  const costM = rawOutput.match(
    /"(?:total_cost_usd|cost_usd|costUsd)"\s*:\s*([0-9]+(?:\.[0-9]+)?)/,
  );
  if (inM?.[1]) inputTokens = Number.parseInt(inM[1], 10);
  if (outM?.[1]) outputTokens = Number.parseInt(outM[1], 10);
  if (costM?.[1]) costUsd = Number.parseFloat(costM[1]);

  // 2. Compact textual fallback (e.g. `tokens: 1200 in / 350 out`, `cost: $0.015`)
  if (inputTokens === 0 && outputTokens === 0) {
    const txtTok = rawOutput.match(/tokens?\s*[:=]\s*(\d+)\s*in\s*[/,]\s*(\d+)\s*out/i);
    if (txtTok?.[1] && txtTok[2]) {
      inputTokens = Number.parseInt(txtTok[1], 10);
      outputTokens = Number.parseInt(txtTok[2], 10);
    }
  }
  if (costUsd === 0) {
    const txtCost = rawOutput.match(/\bcost\s*[:=]\s*\$?([0-9]+(?:\.[0-9]+)?)\b/i);
    if (txtCost?.[1]) costUsd = Number.parseFloat(txtCost[1]);
  }

  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    costUsd: Number.isFinite(costUsd) ? Math.round(costUsd * 100000) / 100000 : 0,
  };
}

export function recordUsageTelemetry(
  db: DatabaseSync,
  entry: {
    taskId?: string | null;
    actor: string;
    target: string;
    modelFamily: ModelFamily;
    phase: string;
    usage: RelayUsageSummary;
    costSource?: 'reported' | 'estimated' | 'unknown';
    durationMs: number;
  },
): void {
  try {
    db.prepare(
      `INSERT INTO usage_telemetry(
        task_id, actor, target, model_family, phase,
        input_tokens, output_tokens, cost_usd, duration_ms, created_at,cost_source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.taskId ?? null,
      entry.actor,
      entry.target,
      entry.modelFamily,
      entry.phase,
      entry.usage.inputTokens,
      entry.usage.outputTokens,
      entry.usage.costUsd,
      entry.durationMs,
      nowIso(),
      entry.costSource ?? 'unknown',
    );
  } catch {
    // Telemetry write must never fail relay execution
  }
}

function buildRelayPrompt(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  taskId: string,
  mode: RelayMode,
  opts: {
    profile?: HarnessProfile;
    repairFeedback?: string;
    conflictContext?: { targetBranch: string; conflictFiles: string[] };
  } = {},
): string {
  const handoff = buildHandoffPacket(db, paths, taskId);
  const task = getTaskById(db, taskId);

  const recentErr = db
    .prepare(
      `SELECT id, command, exit_code, digest_json FROM log_runs
       WHERE task_id = ? AND exit_code != 0
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(taskId) as
    { id: string; command: string; exit_code: number; digest_json: string } | undefined;

  const useSurgicalBrief = mode === 'implement' && opts.profile === 'guided';
  const vaccines =
    !useSurgicalBrief && task?.allowGlobs[0]
      ? matchVaccines(db, paths, config, {
          relPath: task.allowGlobs[0].replace(/\*+$/, 'index.ts'),
          maxItems: 3,
        })
      : [];

  const parts: string[] = [
    `[Lattice Cross-Model Relay: mode=${mode}${opts.profile ? ` profile=${opts.profile}` : ''}]`,
    handoff.compactText,
  ];

  if (useSurgicalBrief) {
    try {
      const surgical = buildSurgicalBrief(db, paths, config, taskId, { maxBytes: 4800 });
      parts.push(surgical.compactText);
    } catch {
      // Fall back cleanly to handoff-only prompt
    }
  } else if (vaccines.length > 0) {
    parts.push(`Vaccines:\n${vaccines.map((v) => `- ${v.rule}`).join('\n')}`);
  }

  if (recentErr) {
    parts.push(
      `Latest Failure (${recentErr.id}): $ ${recentErr.command} -> exit ${recentErr.exit_code} (inspect via 'lt log read ${recentErr.id}')`,
    );
  }

  if (opts.repairFeedback?.trim()) {
    let ckptHint = '';
    const lastGreen = listCheckpoints(db, taskId, 1)[0];
    if (lastGreen && paths.isGitRepo) {
      const stat = runGit(paths.worktreeRoot, ['diff', '--stat', lastGreen.headSha]);
      const statLines = stat.ok ? stat.stdout.trim().split(/\r?\n/).slice(0, 6).join('\n') : '';
      ckptHint = `\nLast Green Checkpoint: ${lastGreen.id} (restore cleanly if stuck: lt rollback ${lastGreen.id} --apply)${statLines ? `\nChanges since checkpoint:\n${statLines}` : ''}`;
    }
    parts.push(
      `[Repair Feedback - Fix These Exact Blockers]\n${opts.repairFeedback.trim()}${ckptHint}\nUse 'lt slice <file#symbol>' / 'lt log read <runId>' to inspect before editing, then pass 'lt gate ${taskId}'.`,
    );
  }

  if (mode === 'resolve_conflict' && opts.conflictContext) {
    parts.push(
      `[Rebase Conflict Resolution]\nTarget branch: ${opts.conflictContext.targetBranch}\nConflicted files:\n${opts.conflictContext.conflictFiles.map((f) => `- ${f}`).join('\n')}\nResolve all Git conflict markers (<<<<<<<, =======, >>>>>>>) cleanly preserving both upstream target changes and this task's intent. Do NOT run git commit or git rebase --continue yourself; stage only the resolved files and intended companion edits with git add.`,
    );
  } else if (mode === 'review' || mode === 'verify') {
    const brief = buildTaskExplainBrief(db, paths, config, taskId);
    parts.push(brief.markdown);
    parts.push(
      [
        '[Audit Discipline - Evidence Over Deference]',
        '1. Verify every claim directly against actual diffs, slices, and gate/test output; never rubber-stamp or yield to pushback on a confirmed defect.',
        '2. Do not invent unverified nitpicks to appear thorough: every reject finding MUST cite concrete file:line and failure mechanism.',
        '3. Report objective status concisely.',
      ].join('\n'),
    );
    parts.push(
      `Respond ONLY with valid JSON: {"decision":"approve"|"reject","summary":"...","findings":[{"severity":"blocker|major|minor|nit","message":"...","file":"optional","line":1}]}`,
    );
  } else if (mode === 'diagnose') {
    parts.push(
      'Diagnose the root cause concisely in <= 6 bullet points and propose the exact next fix.',
    );
  } else {
    parts.push(
      'Implement the remaining micro-steps cleanly inside this worktree without stubs/skips and commit changes.',
    );
  }

  return parts.join('\n\n');
}

function extractVerdictJson(raw: string): {
  decision: 'approve' | 'reject';
  summary: string;
  findings: VerdictFinding[];
} {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? raw).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error(`Relay output did not contain structured JSON verdict: ${raw.slice(0, 200)}`);
  }
  const parsed = JSON.parse(candidate.slice(start, end + 1)) as {
    decision?: string;
    summary?: string;
    findings?: VerdictFinding[];
  };
  const decision = parsed.decision === 'approve' ? 'approve' : 'reject';
  const findings: VerdictFinding[] = Array.isArray(parsed.findings) ? parsed.findings : [];
  if (decision === 'reject' && findings.length === 0) {
    findings.push({
      severity: 'major',
      message: parsed.summary?.trim() || 'Relay auditor rejected without explicit finding list.',
    });
  }
  return {
    decision,
    summary: parsed.summary?.trim() || '',
    findings,
  };
}

/**
 * Resolves a Windows `.cmd`/`.bat` npm/pnpm CLI shim (or `.exe`) to a direct executable so
 * multi-line prompts are passed via `CreateProcessW` without `cmd.exe` newline truncation or
 * shell metacharacter expansion.
 */
export function resolveWindowsShimExec(
  command: string,
  pathEnv: string = process.env.PATH ?? '',
  nodeExecPath: string = process.execPath,
): { file: string; prefixArgs: string[] } | null {
  const candidates: string[] = [];
  const hasSep = command.includes('/') || command.includes('\\');
  if (hasSep) {
    candidates.push(command);
    if (!/\.(?:exe|cmd|bat|ps1)$/i.test(command)) {
      candidates.push(`${command}.exe`, `${command}.cmd`, `${command}.bat`, `${command}.ps1`);
    }
  } else {
    const dirs = pathEnv.split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
      candidates.push(
        path.join(dir, `${command}.exe`),
        path.join(dir, `${command}.cmd`),
        path.join(dir, `${command}.bat`),
        path.join(dir, `${command}.ps1`),
      );
    }
  }

  for (const cand of candidates) {
    try {
      if (!fs.existsSync(cand) || !fs.statSync(cand).isFile()) continue;
      if (/\.exe$/i.test(cand)) {
        return { file: cand, prefixArgs: [] };
      }
      if (/\.(?:cmd|bat|ps1)$/i.test(cand)) {
        const stat = fs.statSync(cand);
        if (stat.size > 16 * 1024) continue;
        const raw = fs.readFileSync(cand, 'utf8');
        // 1. Relative npm/pnpm/yarn shim using %dp0% / %~dp0 / $basedir
        const relM = raw.match(/["'](?:%dp0%|%~dp0|\$basedir)[\\/]*([^"'\r\n]+\.(?:m|c)?js)["']/i);
        if (relM?.[1]) {
          const relScript = relM[1].replace(/\\/g, path.sep);
          const resolvedScript = path.resolve(path.dirname(cand), relScript);
          if (fs.existsSync(resolvedScript) && fs.statSync(resolvedScript).isFile()) {
            return { file: nodeExecPath, prefixArgs: [resolvedScript] };
          }
        }
        // 2. Direct absolute-path Node wrapper (e.g. Lattice `lattice.cmd` / `lattice.ps1`)
        const absM = raw.match(/\bnode(?:\.exe)?\b[^\r\n]*?["']([^"'\r\n]+\.(?:m|c)?js)["']/i);
        if (absM?.[1]) {
          const resolvedScript = absM[1].replace(/''/g, "'");
          if (fs.existsSync(resolvedScript) && fs.statSync(resolvedScript).isFile()) {
            return { file: nodeExecPath, prefixArgs: [resolvedScript] };
          }
        }
      }
    } catch {
      // Ignore unreadable candidates and continue searching
    }
  }
  return null;
}

function buildPlatformExec(command: string, args: string[]): { file: string; args: string[] } {
  if (process.platform === 'win32' && !/\.exe$/i.test(command)) {
    const direct = resolveWindowsShimExec(command);
    if (direct) {
      return {
        file: direct.file,
        args: [...direct.prefixArgs, ...args],
      };
    }
    // Fallback for custom non-Node .bat/.cmd wrappers: flatten raw newlines so cmd.exe cannot
    // split commands mid-prompt (full multi-line prompt is also passed via LATTICE_RELAY_PROMPT & stdin)
    const safeArgs = args.map((a) => a.replace(/\r?\n/g, ' '));
    return {
      file: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', command, ...safeArgs],
    };
  }
  return { file: command, args };
}

function invokeHeadlessAgent(
  target: RelayTarget,
  prompt: string,
  cwd: string,
  timeoutSec: number,
  config?: LatticeConfig,
  commandOverride?: string,
  extraEnv?: Record<string, string>,
  paths?: RepoPaths,
  mode?: RelayMode,
): { exitCode: number; output: string; durationMs: number; modelFamily: ModelFamily } {
  const driver = resolveRelayDriver(target, prompt, config, paths, mode);
  const envOverride = process.env[`LATTICE_RELAY_CMD_${target.toUpperCase()}`];
  const shellCmd = commandOverride?.trim() || envOverride?.trim() || null;

  const start = Date.now();
  const execSpec = buildPlatformExec(driver.command, driver.args);
  const env = {
    ...process.env,
    ...extraEnv,
    LATTICE_RELAY_PROMPT: prompt,
    LATTICE_RELAY_TARGET: target,
  };
  const res = shellCmd
    ? spawnSync(shellCmd, {
        cwd,
        shell: true,
        input: prompt,
        encoding: 'utf8',
        timeout: timeoutSec * 1000,
        maxBuffer: 10 * 1024 * 1024,
        env,
      })
    : spawnSync(execSpec.file, execSpec.args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutSec * 1000,
        maxBuffer: 10 * 1024 * 1024,
        env,
      });

  const durationMs = Date.now() - start;
  const output = `${res.stdout ?? ''}${res.stderr ? `\n${res.stderr}` : ''}${
    res.error ? `\n[Relay Error] ${res.error.message}` : ''
  }`.trim();
  const exitCode = res.status ?? (res.signal ? 124 : 1);

  return { exitCode, output, durationMs, modelFamily: driver.modelFamily };
}

function invokeHeadlessAgentAsync(
  target: RelayTarget,
  prompt: string,
  cwd: string,
  timeoutSec: number,
  config?: LatticeConfig,
  commandOverride?: string,
  extraEnv?: Record<string, string>,
  onOutputChunk?: (chunk: string, stream: 'stdout' | 'stderr') => void,
  paths?: RepoPaths,
  mode?: RelayMode,
  isCancelled?: () => boolean,
): Promise<{ exitCode: number; output: string; durationMs: number; modelFamily: ModelFamily }> {
  const driver = resolveRelayDriver(target, prompt, config, paths, mode);
  const envOverride = process.env[`LATTICE_RELAY_CMD_${target.toUpperCase()}`];
  const shellCmd = commandOverride?.trim() || envOverride?.trim() || null;
  const start = Date.now();
  const maxBytes = 10 * 1024 * 1024;

  if (isCancelled?.()) throw new Error('Wave cancelled');
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      ...extraEnv,
      LATTICE_RELAY_PROMPT: prompt,
      LATTICE_RELAY_TARGET: target,
    };

    const execSpec = buildPlatformExec(driver.command, driver.args);
    const child = shellCmd
      ? spawn(shellCmd, {
          cwd,
          detached: process.platform !== 'win32',
          shell: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env,
        })
      : spawn(execSpec.file, execSpec.args, {
          cwd,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          env,
        });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let settled = false;

    const appendChunk = (arr: Buffer[], chunk: Buffer, stream: 'stdout' | 'stderr') => {
      if (onOutputChunk) {
        try {
          onOutputChunk(chunk.toString('utf8'), stream);
        } catch {
          // Non-fatal streaming callback error
        }
      }
      if (totalBytes >= maxBytes) return;
      const remaining = maxBytes - totalBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      arr.push(slice);
      totalBytes += slice.length;
    };

    child.stdout?.on('data', (c: Buffer) => appendChunk(outChunks, c, 'stdout'));
    child.stderr?.on('data', (c: Buffer) => appendChunk(errChunks, c, 'stderr'));

    const signal = (sig: NodeJS.Signals) => {
      if (!child.pid || settled) return;
      try {
        if (process.platform === 'win32') child.kill(sig);
        else process.kill(-child.pid, sig);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
      }
    };
    const stop = () => {
      if (timedOut || settled) return;
      timedOut = true;
      signal('SIGTERM');
      setTimeout(() => signal('SIGKILL'), 2000).unref();
    };
    const timer = setTimeout(stop, timeoutSec * 1000);
    const watch = isCancelled
      ? setInterval(() => {
          if (isCancelled()) stop();
        }, 250)
      : undefined;
    const finish = (code: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watch);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      const output = `${stdout}${stderr ? `\n${stderr}` : ''}${
        errMsg ? `\n[Relay Error] ${errMsg}` : ''
      }${timedOut ? `\n[Relay Timeout after ${timeoutSec}s]` : ''}`.trim();
      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        output,
        durationMs: Date.now() - start,
        modelFamily: driver.modelFamily,
      });
    };

    child.on('error', (err) => finish(1, err.message));
    child.on('close', (code) => finish(code));

    // Short-lived commands can exit before reading stdin. Their exit code is authoritative.
    child.stdin?.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE') finish(1, err.message);
    });
    child.stdin?.end(shellCmd ? prompt : undefined);
  });
}

function finalizeRelayOutcome(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: RunRelayOptions,
  prompt: string,
  execRes: { exitCode: number; output: string; durationMs: number; modelFamily: ModelFamily },
): RelayResult {
  const actor = opts.actor ?? `relay-${opts.target}`;
  const usage = parseRelayUsage(execRes.output);
  recordUsageTelemetry(db, {
    taskId: opts.taskId,
    actor,
    target: opts.target,
    modelFamily: execRes.modelFamily,
    phase: opts.phase ?? opts.mode,
    usage,
    costSource: /("(?:total_cost_usd|cost_usd|costUsd)"\s*:\s*\d|\bcost\s*[:=]\s*\$?\d)/i.test(
      execRes.output,
    )
      ? 'reported'
      : 'unknown',
    durationMs: execRes.durationMs,
  });

  if (opts.mode === 'diagnose' && execRes.exitCode === 0 && execRes.output) {
    const ses = saveSessionMemory(db, paths, config, {
      actor,
      taskId: opts.taskId,
      topicKey: `relay:diagnose:${opts.taskId}`,
      summary: `[Relay/${opts.target}] ${execRes.output.slice(0, 600)}`,
      nextStep: 'Apply relay diagnosis and re-run verification',
    });
    return {
      taskId: opts.taskId,
      target: opts.target,
      mode: opts.mode,
      modelFamily: execRes.modelFamily,
      dryRun: false,
      exitCode: execRes.exitCode,
      durationMs: execRes.durationMs,
      prompt,
      rawOutput: execRes.output,
      usage,
      sessionId: ses.id,
    };
  }

  if ((opts.mode === 'review' || opts.mode === 'verify') && execRes.exitCode === 0) {
    const parsed = extractVerdictJson(execRes.output);
    const recorded = recordVerdict(db, paths, config, {
      taskId: opts.taskId,
      kind: opts.mode,
      leaseId: opts.leaseId,
      decision: parsed.decision,
      actor,
      role: opts.mode === 'review' ? 'reviewer' : 'verifier',
      modelFamily: execRes.modelFamily,
      summary: parsed.summary || `Cross-model ${opts.mode} by ${opts.target}`,
      findings: parsed.findings,
    });
    return {
      taskId: opts.taskId,
      target: opts.target,
      mode: opts.mode,
      modelFamily: execRes.modelFamily,
      dryRun: false,
      exitCode: execRes.exitCode,
      durationMs: execRes.durationMs,
      prompt,
      rawOutput: execRes.output,
      usage,
      verdict: recorded.verdict,
      escalated: recorded.escalated,
    };
  }

  return {
    taskId: opts.taskId,
    target: opts.target,
    mode: opts.mode,
    modelFamily: execRes.modelFamily,
    dryRun: false,
    exitCode: execRes.exitCode,
    durationMs: execRes.durationMs,
    prompt,
    rawOutput: execRes.output,
    usage,
  };
}

/**
 * Asynchronous Cross-Model Headless Relay used by the parallel Wave Runner & Parallel Arena
 * so multiple worktree agents execute concurrently across CPU cores without blocking the event loop.
 */
export async function runCrossModelRelayAsync(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: RunRelayOptions,
): Promise<RelayResult> {
  const driverProbe = resolveRelayDriver(opts.target, '', config, paths, opts.mode);
  const effectiveProfile = opts.profile ?? driverProbe.profile;
  const prompt = buildRelayPrompt(db, paths, config, opts.taskId, opts.mode, {
    profile: effectiveProfile,
    repairFeedback: opts.repairFeedback,
    conflictContext: opts.conflictContext,
  });
  const driver = resolveRelayDriver(opts.target, prompt, config, paths, opts.mode);

  if (opts.dryRun) {
    return {
      taskId: opts.taskId,
      target: opts.target,
      mode: opts.mode,
      modelFamily: driver.modelFamily,
      dryRun: true,
      exitCode: 0,
      durationMs: 0,
      prompt,
      rawOutput: '',
    };
  }

  const execRes = await invokeHeadlessAgentAsync(
    opts.target,
    prompt,
    opts.cwdOverride ?? paths.worktreeRoot,
    opts.timeoutSec ?? 120,
    config,
    opts.commandOverride,
    {
      LATTICE_TASK_ID: opts.taskId,
      ...(opts.leaseId ? { LATTICE_LEASE_ID: opts.leaseId } : {}),
      ...(effectiveProfile ? { LATTICE_PROFILE: effectiveProfile } : {}),
      ...(opts.extraEnv ?? {}),
    },
    opts.onOutputChunk,
    paths,
    opts.mode,
    opts.isCancelled,
  );

  if (opts.isCancelled?.()) throw new Error('Wave cancelled');
  return finalizeRelayOutcome(db, paths, config, opts, prompt, execRes);
}

/**
 * Cross-Model Headless Relay (sync):
 * Packages minimal handoff + failure digest + vaccines, invokes a distinct client CLI (`claude`, `codex`, `gemini`, `pi`, `opencode`, or custom driver),
 * and writes diagnosis into SessionMemory or structured review/verify into RBAC-enforced Verdicts.
 */
export function runCrossModelRelay(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: RunRelayOptions,
): RelayResult {
  const driverProbe = resolveRelayDriver(opts.target, '', config, paths, opts.mode);
  const effectiveProfile = opts.profile ?? driverProbe.profile;
  const prompt = buildRelayPrompt(db, paths, config, opts.taskId, opts.mode, {
    profile: effectiveProfile,
    repairFeedback: opts.repairFeedback,
    conflictContext: opts.conflictContext,
  });
  const driver = resolveRelayDriver(opts.target, prompt, config, paths, opts.mode);

  if (opts.dryRun) {
    return {
      taskId: opts.taskId,
      target: opts.target,
      mode: opts.mode,
      modelFamily: driver.modelFamily,
      dryRun: true,
      exitCode: 0,
      durationMs: 0,
      prompt,
      rawOutput: '',
    };
  }

  const execRes = invokeHeadlessAgent(
    opts.target,
    prompt,
    opts.cwdOverride ?? paths.worktreeRoot,
    opts.timeoutSec ?? 120,
    config,
    opts.commandOverride,
    {
      LATTICE_TASK_ID: opts.taskId,
      ...(opts.leaseId ? { LATTICE_LEASE_ID: opts.leaseId } : {}),
      ...(effectiveProfile ? { LATTICE_PROFILE: effectiveProfile } : {}),
      ...(opts.extraEnv ?? {}),
    },
    paths,
    opts.mode,
  );

  if (opts.isCancelled?.()) throw new Error('Wave cancelled');
  return finalizeRelayOutcome(db, paths, config, opts, prompt, execRes);
}

export interface ArenaCandidateInput {
  name: string;
  target: RelayTarget;
  commandOverride?: string;
}

export interface ArenaCandidateScore {
  name: string;
  target: RelayTarget;
  branch: string;
  worktreePath: string;
  exitCode: number;
  gatePassed: boolean;
  killScore: number;
  escapeCount: number;
  touchedFiles: number;
  diffLines: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  score: number;
  gateReport: GateReport;
}

export interface ArenaReport {
  taskId: string;
  winner: string | null;
  candidates: ArenaCandidateScore[];
}

function countDiffLines(cwd: string, baseRef: string): number {
  const res = runGit(cwd, ['diff', '--numstat', baseRef]);
  if (!res.ok) return 0;
  let total = 0;
  for (const line of res.stdout.split(/\r?\n/)) {
    const [a, d] = line.split('\t');
    const ai = Number.parseInt(a ?? '0', 10);
    const di = Number.parseInt(d ?? '0', 10);
    if (!Number.isNaN(ai)) total += ai;
    if (!Number.isNaN(di)) total += di;
  }
  return total;
}

function scoreArenaCandidate(
  db: DatabaseSync,
  config: LatticeConfig,
  task: NonNullable<ReturnType<typeof getTaskById>>,
  baseRef: string,
  cand: ArenaCandidateInput,
  safeName: string,
  branch: string,
  wtPath: string,
  relayRes: RelayResult,
  opts: { mutate?: boolean; testCommand?: string },
): ArenaCandidateScore {
  const wtPaths = resolveRepoPaths(wtPath);
  const pending = pendingWorkerEdits(wtPath);
  const failure = relayRes.exitCode !== 0 ? 'Worker exited ' + relayRes.exitCode : pending;
  const gateReport: GateReport = failure
    ? {
        id: shortId('arena'),
        headSha: getHeadSha(wtPath),
        taskId: task.id,
        baseRef,
        passed: false,
        issues: [],
        acResults: [],
        escapes: [],
        touchedFiles: [],
        durationMs: 0,
        createdAt: nowIso(),
      }
    : runDeterministicGate(db, wtPaths, config, {
        taskId: task.id,
        baseRef,
        candidateId: task.id + '-arena-' + safeName,
        actor: 'arena-' + safeName,
      });
  if (
    failure ||
    (gateReport.passed && !deliveryEvidence(wtPaths, { ...task, baseSha: baseRef }, gateReport))
  ) {
    gateReport.passed = false;
    gateReport.issues.push({
      severity: 'block',
      ruleId: 'candidate-delivery',
      message: failure || 'Missing delivery evidence',
      gate: 'arena',
    });
  }
  let killScore = 100;
  if (opts.mutate && gateReport.passed) {
    const mut = runTargetedMutationProbe(db, wtPaths, config, {
      taskId: task.id,
      baseRef,
      testCommand: opts.testCommand,
    });
    killScore = mut.killScore;
  }

  const touchedFiles = getDiffFiles(wtPath, baseRef, false).length;
  const diffLines = countDiffLines(wtPath, baseRef);
  const escapeCount = gateReport.escapes.length;

  const score =
    Math.round(
      ((gateReport.passed ? 100 : 0) +
        killScore * 0.5 -
        escapeCount * 15 -
        Math.min(25, diffLines / 40)) *
        10,
    ) / 10;

  return {
    name: safeName,
    target: cand.target,
    branch,
    worktreePath: wtPath,
    exitCode: relayRes.exitCode,
    gatePassed: gateReport.passed,
    killScore,
    escapeCount,
    touchedFiles,
    diffLines,
    durationMs: relayRes.durationMs,
    inputTokens: relayRes.usage?.inputTokens ?? 0,
    outputTokens: relayRes.usage?.outputTokens ?? 0,
    costUsd: relayRes.usage?.costUsd ?? 0,
    score,
    gateReport,
  };
}

/**
 * Parallel Multi-Model Arena Mode (`lt arena run`):
 * Creates isolated worktrees sequentially (Git lock safety), then executes all competing models
 * concurrently (bounded by `concurrency`) and scores each objectively via deterministic gate +
 * mutation kill score + diff simplicity + token/cost telemetry.
 */
export async function runModelArenaAsync(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: {
    taskId: string;
    candidates: ArenaCandidateInput[];
    mutate?: boolean;
    testCommand?: string;
    timeoutSec?: number;
    concurrency?: number;
  },
): Promise<ArenaReport> {
  const task = getTaskById(db, opts.taskId);
  if (!task) throw new Error(`Task not found: ${opts.taskId}`);
  const arenaId = shortId('arena');
  const baseRef = paths.isGitRepo ? getHeadSha(paths.mainRepoRoot) : (task.baseSha ?? 'HEAD');
  const concurrency = Math.max(1, opts.concurrency ?? opts.candidates.length);

  // 1. Prepare worktrees sequentially to avoid git ref/worktree lock contention
  const prepared = opts.candidates.map((cand) => {
    const safeName = cand.name.replace(/[^a-zA-Z0-9._-]/g, '-');
    const branch = `lattice/arena/${task.id}/${arenaId}/${safeName}`;
    const wt = createManagedWorktree(db, paths, config, {
      taskId: `${task.id}-${arenaId}-${safeName}`,
      role: 'implementer',
      actor: `arena-${safeName}`,
      branch,
    });
    return { cand, safeName, branch, wtPath: wt.path };
  });

  // 2. Execute candidate relays concurrently with bounded pool
  const relayMap = new Map<string, RelayResult>();
  let cursor = 0;
  const worker = async () => {
    while (cursor < prepared.length) {
      const idx = cursor++;
      const item = prepared[idx]!;
      const wtPaths = resolveRepoPaths(item.wtPath);
      const res = await runCrossModelRelayAsync(db, wtPaths, config, {
        taskId: task.id,
        target: item.cand.target,
        mode: 'implement',
        phase: 'arena',
        actor: `arena-${item.safeName}`,
        timeoutSec: opts.timeoutSec ?? 180,
        commandOverride: item.cand.commandOverride,
        cwdOverride: item.wtPath,
        extraEnv: {
          LATTICE_TARGET: item.cand.target,
          LATTICE_ARENA_TARGET: item.cand.target,
          LATTICE_ARENA_CANDIDATE: item.safeName,
        },
      });
      relayMap.set(item.safeName, res);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, prepared.length) }, () => worker()));

  // 3. Score candidates sequentially so SQLite gate/event writes stay ordered
  const results: ArenaCandidateScore[] = prepared.map((item) =>
    scoreArenaCandidate(
      db,
      config,
      task,
      baseRef,
      item.cand,
      item.safeName,
      item.branch,
      item.wtPath,
      relayMap.get(item.safeName)!,
      opts,
    ),
  );

  results.sort((a, b) => Number(b.gatePassed) - Number(a.gatePassed) || b.score - a.score);
  const winner = results[0]?.gatePassed ? results[0].name : null;

  const report: ArenaReport = { taskId: task.id, winner, candidates: results };
  setMeta(db, `arena:${task.id}`, JSON.stringify(report));
  return report;
}

/**
 * Synchronous Dual/Multi-Model Arena Mode (retained for backward compatibility).
 */
export function runModelArena(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: {
    taskId: string;
    candidates: ArenaCandidateInput[];
    mutate?: boolean;
    testCommand?: string;
    timeoutSec?: number;
  },
): ArenaReport {
  const task = getTaskById(db, opts.taskId);
  if (!task) throw new Error(`Task not found: ${opts.taskId}`);
  const arenaId = shortId('arena');
  const baseRef = paths.isGitRepo ? getHeadSha(paths.mainRepoRoot) : (task.baseSha ?? 'HEAD');
  const results: ArenaCandidateScore[] = [];

  for (const cand of opts.candidates) {
    const safeName = cand.name.replace(/[^a-zA-Z0-9._-]/g, '-');
    const branch = `lattice/arena/${task.id}/${arenaId}/${safeName}`;
    const wt = createManagedWorktree(db, paths, config, {
      taskId: `${task.id}-${arenaId}-${safeName}`,
      role: 'implementer',
      actor: `arena-${safeName}`,
      branch,
    });

    const wtPaths = resolveRepoPaths(wt.path);
    const relayRes = runCrossModelRelay(db, wtPaths, config, {
      taskId: task.id,
      target: cand.target,
      mode: 'implement',
      phase: 'arena',
      extraEnv: { LATTICE_ARENA_CANDIDATE: safeName },
      actor: `arena-${safeName}`,
      timeoutSec: opts.timeoutSec ?? 180,
      commandOverride: cand.commandOverride,
      cwdOverride: wt.path,
    });

    results.push(
      scoreArenaCandidate(
        db,
        config,
        task,
        baseRef,
        cand,
        safeName,
        branch,
        wt.path,
        relayRes,
        opts,
      ),
    );
  }

  results.sort((a, b) => Number(b.gatePassed) - Number(a.gatePassed) || b.score - a.score);
  const winner = results[0]?.gatePassed ? results[0].name : null;

  const report: ArenaReport = { taskId: task.id, winner, candidates: results };
  setMeta(db, `arena:${task.id}`, JSON.stringify(report));
  return report;
}

export function pickArenaWinner(
  db: DatabaseSync,
  paths: RepoPaths,
  taskId: string,
  winnerName: string,
): { mergedBranch: string; cleanedWorktrees: number } {
  const raw = getMeta(db, `arena:${taskId}`);
  if (!raw) throw new Error(`No arena run found for task ${taskId}.`);
  const report = JSON.parse(raw) as ArenaReport;
  const chosen = report.candidates.find((c) => c.name === winnerName);
  if (!chosen) {
    throw new Error(
      `Arena candidate '${winnerName}' not found. Available: ${report.candidates.map((c) => c.name).join(', ')}`,
    );
  }

  if (
    !chosen.gatePassed ||
    chosen.exitCode !== 0 ||
    getHeadSha(chosen.worktreePath) !== chosen.gateReport.headSha
  )
    throw new Error(`Candidate ${winnerName} needs a passing gate on its current commit.`);
  const pending = pendingWorkerEdits(chosen.worktreePath);
  if (pending) throw new Error(pending);
  const task = getTaskById(db, taskId);
  if (!task) throw new Error('Task unavailable: ' + taskId);
  const root = task.worktreePath ?? paths.worktreeRoot;
  const work = controlPlanePathsForWorktree(paths, resolveRepoPaths(root));
  const dirty = isWorkingTreeClean(root).dirtyFiles.filter((f) => !isHarnessScaffoldPath(f));
  if (dirty.length) throw new Error('Uncommitted files in task worktree: ' + dirty.join(', '));
  const mergeRes = runGit(root, ['merge', '--ff-only', chosen.gateReport.headSha]);
  if (!mergeRes.ok) {
    throw new Error(
      `Failed to merge winner branch ${chosen.branch}: ${mergeRes.stderr || mergeRes.stdout}`,
    );
  }

  const formal = runDeterministicGate(db, work, loadConfig(paths), {
    taskId,
    actor: task.assignee ?? 'arena-pick',
  });
  if (!formal.passed || !deliveryEvidence(work, task, formal))
    throw new Error('Formal delivery check failed for ' + taskId);
  let cleaned = 0;
  for (const c of report.candidates) {
    if (pendingWorkerEdits(c.worktreePath)) continue;
    const res = cleanManagedWorktree(db, paths, c.worktreePath);
    cleaned += res.removed.length;
  }

  return { mergedBranch: chosen.branch, cleanedWorktrees: cleaned };
}
