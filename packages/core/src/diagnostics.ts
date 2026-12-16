import { waveStatus } from './workflow/wave-state.js';

import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isSupportedNodeVersion } from './version.js';
import { compactMemory, listVaccineCandidates, proposeRuleGraduations } from './memory/index.js';
import type { LatticeConfig } from './schema/index.js';
import { approvalProblem, checkoutProblem, recovery, workflowChecks } from './workflow/diagnose.js';
import { checkGateInputs } from './gates/inputs.js';
import { checkSpecTamper } from './gates/boundary.js';
import { checkStaleSpecs, listLivingSpecsWithPlaceholders } from './specs/index.js';
import { getTaskById, ensureSynced, openStateDb } from './store/index.js';
import {
  findUnignoredBuildArtifactPaths,
  getCurrentBranch,
  getHeadSha,
  loadConfig,
  readRegistry,
  resolveRepoPaths,
  runGit,
  type RepoPaths,
} from './util/index.js';
import { computeExecutionWaves } from './workflow/dag.js';
import {
  getNextStep,
  filterReadyTasks,
  listStaleClaims,
  reapStaleClaims,
  resolveActiveTask,
} from './workflow/machine.js';
import {
  listWorkflowTasks,
  getMergeTargetBranch,
  listMergeableTasks,
} from './workflow/merge-queue.js';
import { listOrphanCheckpointRefs, pruneCheckpoints } from './workspace/checkpoint.js';
import { listLeases } from './workspace/lock.js';
import { cleanManagedWorktree, listManagedWorktrees } from './workspace/worktree.js';

export interface RepoStatusSummary {
  repoRoot: string;
  repoName: string;
  branch: string;
  activeTasks: number;
  escalatedTasks: number;
  readyTasks: number;
  activeLeases: number;
  managedWorktrees: number;
  staleSpecs: number;
}

export interface RepoStatsSummary {
  repoRoot: string;
  repoName: string;
  totalHookEvents: number;
  blockedCount: number;
  bypassedCount: number;
  avgHookLatencyMs: number;
  savedLogBytes: number;
  topRules: Array<{ ruleId: string; count: number }>;
  totalGates: number;
  gatePassRate: number;
}

export interface ModelTelemetryEntry {
  modelFamily: string;
  totalHookEvents: number;
  blockedCount: number;
  hallucinationCount: number;
  antiLazinessCount: number;
  bypassedCount: number;
  savedLogBytes: number;
  tasksHandled: number;
  avgRejectRounds: number;
  inputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
  avgCostPerTaskUsd: number;
}

export interface TaskCostSummary {
  costSource?: 'reported' | 'estimated' | 'unknown' | 'mixed';
  taskId: string;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
  totalDurationMs: number;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface NextActionRecommendation {
  priority: 'urgent' | 'action' | 'idle';
  headline: string;
  reason: string;
  command: string;
  taskId?: string;
  secondaryCommands: string[];
}

export interface DoctorRepairResult {
  repairs: string[];
  checksAfter: DoctorCheck[];
}

export function getRepoStatus(db: DatabaseSync, paths: RepoPaths): RepoStatusSummary {
  const config = loadConfig(paths);
  if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);

  const tasks = listWorkflowTasks(db, paths);
  const activeTasks = tasks.filter(
    (t) =>
      t.status === 'claimed' ||
      t.status === 'in_progress' ||
      t.status === 'rework' ||
      t.status === 'reviewing' ||
      t.status === 'verifying',
  ).length;
  const escalatedTasks = tasks.filter((t) => t.status === 'escalated').length;
  const readyTasks = filterReadyTasks(tasks, getMergeTargetBranch(paths)).length;
  const activeLeases = listLeases(db).length;
  const managedWorktrees = listManagedWorktrees(db).length;
  const staleSpecs = checkStaleSpecs(db, paths).filter((s) => s.stale).length;

  return {
    repoRoot: paths.mainRepoRoot,
    repoName: path.basename(paths.mainRepoRoot),
    branch: paths.isGitRepo ? getCurrentBranch(paths.worktreeRoot) : 'n/a',
    activeTasks,
    escalatedTasks,
    readyTasks,
    activeLeases,
    managedWorktrees,
    staleSpecs,
  };
}

export function getRepoStats(db: DatabaseSync, paths: RepoPaths): RepoStatsSummary {
  const agg = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN decision IN ('deny', 'block') THEN 1 ELSE 0 END) AS blocked,
         SUM(CASE WHEN bypassed = 1 THEN 1 ELSE 0 END) AS bypassed,
         AVG(latency_ms) AS avg_ms,
         SUM(saved_bytes) AS saved_bytes
       FROM hook_events`,
    )
    .get() as {
    total: number;
    blocked: number | null;
    bypassed: number | null;
    avg_ms: number | null;
    saved_bytes: number | null;
  };

  const ruleRows = db
    .prepare(
      `SELECT rule_id, COUNT(*) AS cnt
       FROM hook_events
       WHERE rule_id IS NOT NULL
       GROUP BY rule_id
       ORDER BY cnt DESC
       LIMIT 8`,
    )
    .all() as Array<{ rule_id: string; cnt: number }>;

  const gateAgg = db
    .prepare(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN passed = 1 THEN 1 ELSE 0 END) AS passed FROM gates`,
    )
    .get() as { total: number; passed: number | null };

  const totalGates = Number(gateAgg.total ?? 0);
  const passedGates = Number(gateAgg.passed ?? 0);

  return {
    repoRoot: paths.mainRepoRoot,
    repoName: path.basename(paths.mainRepoRoot),
    totalHookEvents: Number(agg.total ?? 0),
    blockedCount: Number(agg.blocked ?? 0),
    bypassedCount: Number(agg.bypassed ?? 0),
    avgHookLatencyMs: Math.round(Number(agg.avg_ms ?? 0) * 100) / 100,
    savedLogBytes: Number(agg.saved_bytes ?? 0),
    topRules: ruleRows.map((r) => ({ ruleId: r.rule_id, count: Number(r.cnt) })),
    totalGates,
    gatePassRate: totalGates > 0 ? Math.round((passedGates / totalGates) * 1000) / 10 : 100,
  };
}

/**
 * Aggregates real hook interception & review-rejection telemetry grouped by model family
 * (`claude`, `openai`, `gemini`, `other`) to calibrate adaptive harness policies.
 */
export function getModelTelemetryStats(db: DatabaseSync): ModelTelemetryEntry[] {
  const hookRows = db
    .prepare(
      `SELECT
         model_family,
         COUNT(*) AS total,
         SUM(CASE WHEN decision IN ('deny', 'block') THEN 1 ELSE 0 END) AS blocked,
         SUM(CASE WHEN rule_id LIKE '%hallucination%' OR rule_id LIKE '%import%' OR detail LIKE '%Hallucination%' THEN 1 ELSE 0 END) AS halluc,
         SUM(CASE WHEN rule_id LIKE 'no-%' OR detail LIKE '%Anti-Laziness%' THEN 1 ELSE 0 END) AS lazy,
         SUM(CASE WHEN bypassed = 1 THEN 1 ELSE 0 END) AS bypassed,
         SUM(saved_bytes) AS saved_bytes
       FROM hook_events
       GROUP BY model_family`,
    )
    .all() as Array<{
    model_family: string;
    total: number;
    blocked: number | null;
    halluc: number | null;
    lazy: number | null;
    bypassed: number | null;
    saved_bytes: number | null;
  }>;

  const taskRows = db
    .prepare(
      `SELECT
         COALESCE(last_implementer_model, assignee_model, 'other') AS model_family,
         COUNT(*) AS tasks_cnt,
         AVG(reject_count) AS avg_rej
       FROM tasks
       WHERE assignee IS NOT NULL OR last_implementer IS NOT NULL
       GROUP BY COALESCE(last_implementer_model, assignee_model, 'other')`,
    )
    .all() as Array<{ model_family: string; tasks_cnt: number; avg_rej: number | null }>;

  const map = new Map<string, ModelTelemetryEntry>();
  const ensure = (mf: string): ModelTelemetryEntry => {
    let e = map.get(mf);
    if (!e) {
      e = {
        modelFamily: mf,
        totalHookEvents: 0,
        blockedCount: 0,
        hallucinationCount: 0,
        antiLazinessCount: 0,
        bypassedCount: 0,
        savedLogBytes: 0,
        tasksHandled: 0,
        avgRejectRounds: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalCostUsd: 0,
        avgCostPerTaskUsd: 0,
      };
      map.set(mf, e);
    }
    return e;
  };

  for (const r of hookRows) {
    const e = ensure(r.model_family || 'other');
    e.totalHookEvents = Number(r.total ?? 0);
    e.blockedCount = Number(r.blocked ?? 0);
    e.hallucinationCount = Number(r.halluc ?? 0);
    e.antiLazinessCount = Number(r.lazy ?? 0);
    e.bypassedCount = Number(r.bypassed ?? 0);
    e.savedLogBytes = Number(r.saved_bytes ?? 0);
  }
  for (const r of taskRows) {
    const e = ensure(r.model_family || 'other');
    e.tasksHandled = Number(r.tasks_cnt ?? 0);
    e.avgRejectRounds = Math.round(Number(r.avg_rej ?? 0) * 100) / 100;
  }

  try {
    const usageRows = db
      .prepare(
        `SELECT
           model_family,
           SUM(input_tokens) AS in_tok,
           SUM(output_tokens) AS out_tok,
           SUM(cost_usd) AS cost_usd,
           COUNT(DISTINCT task_id) AS distinct_tasks
         FROM usage_telemetry
         GROUP BY model_family`,
      )
      .all() as Array<{
      model_family: string;
      in_tok: number | null;
      out_tok: number | null;
      cost_usd: number | null;
      distinct_tasks: number | null;
    }>;

    for (const r of usageRows) {
      const e = ensure(r.model_family || 'other');
      e.inputTokens = Number(r.in_tok ?? 0);
      e.outputTokens = Number(r.out_tok ?? 0);
      e.totalCostUsd = Math.round(Number(r.cost_usd ?? 0) * 10000) / 10000;
      const denom = Math.max(e.tasksHandled, Number(r.distinct_tasks ?? 0));
      e.avgCostPerTaskUsd = denom > 0 ? Math.round((e.totalCostUsd / denom) * 10000) / 10000 : 0;
    }
  } catch {
    // Back-compat if usage_telemetry not initialized
  }

  return [...map.values()].sort(
    (a, b) => b.totalHookEvents - a.totalHookEvents || b.totalCostUsd - a.totalCostUsd,
  );
}

export function getTaskCostSummary(db: DatabaseSync, taskId: string): TaskCostSummary {
  try {
    const row = db
      .prepare(
        `SELECT
           COUNT(*) AS runs, CASE WHEN COUNT(DISTINCT cost_source)>1 THEN 'mixed' ELSE MIN(cost_source) END AS source,
           SUM(input_tokens) AS in_tok,
           SUM(output_tokens) AS out_tok,
           SUM(cost_usd) AS cost_usd,
           SUM(duration_ms) AS dur_ms
         FROM usage_telemetry
         WHERE task_id = ?`,
      )
      .get(taskId) as
      | {
          runs: number;
          source: TaskCostSummary['costSource'];
          in_tok: number | null;
          out_tok: number | null;
          cost_usd: number | null;
          dur_ms: number | null;
        }
      | undefined;

    return {
      taskId,
      runs: Number(row?.runs ?? 0),
      costSource: row?.source ?? 'unknown',
      inputTokens: Number(row?.in_tok ?? 0),
      outputTokens: Number(row?.out_tok ?? 0),
      totalCostUsd: Math.round(Number(row?.cost_usd ?? 0) * 10000) / 10000,
      totalDurationMs: Number(row?.dur_ms ?? 0),
    };
  } catch {
    return {
      taskId,
      runs: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCostUsd: 0,
      totalDurationMs: 0,
    };
  }
}

export function auditGitignoreHygiene(paths: RepoPaths): DoctorCheck {
  if (!paths.isGitRepo) {
    return {
      name: 'gitignore-hygiene',
      ok: true,
      detail: 'Non-git directory (skipped)',
    };
  }
  const untracked = runGit(paths.mainRepoRoot, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '--directory',
  ]);
  if (!untracked.ok) {
    return {
      name: 'gitignore-hygiene',
      ok: true,
      detail: 'Unable to query untracked files',
    };
  }
  const entries = untracked.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const artifactHits = findUnignoredBuildArtifactPaths(entries);
  if (artifactHits.length === 0) {
    return {
      name: 'gitignore-hygiene',
      ok: true,
      detail: 'No untracked build/cache artifact directories detected',
    };
  }
  return {
    name: 'gitignore-hygiene',
    ok: false,
    detail: `Untracked build/cache artifacts not in .gitignore: ${artifactHits.slice(0, 6).join(', ')} (add them to .gitignore to avoid blocking lt merge-queue)`,
  };
}

const BLOAT_BOILERPLATE_PATTERNS: Array<{ label: string; re: RegExp }> = [
  {
    label: 'forced-response-summary',
    re: /(?:always\s+(?:end|conclude|finish)\s+(?:every\s+)?(?:response|reply)\s+with\s+(?:a\s+)?summary|每次回复结尾.*总结)/i,
  },
  {
    label: 'rigid-list-formatting',
    re: /(?:always\s+(?:reply|respond|format)\s+(?:using|with|in)\s+bullet|必须用列表排版|每次回复必须使用列表)/i,
  },
];

/**
 * Checks root `AGENTS.md` / `CLAUDE.md` against GPT-6.3/frontier prompt hygiene best practices:
 * keep root guidance concise (<150 non-empty lines, <8KB), avoid generic style/summary boilerplate
 * that degrades frontier reasoning, and preserve security/permission rules intact.
 */
export function auditAgentsMdHygiene(repoRoot: string): DoctorCheck {
  const candidates = ['AGENTS.md', 'CLAUDE.md'];
  const issues: string[] = [];
  const checked: string[] = [];

  for (const name of candidates) {
    const abs = path.join(repoRoot, name);
    if (!fs.existsSync(abs)) continue;
    let raw = '';
    try {
      raw = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const nonEmptyLines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
    const bytes = Buffer.byteLength(raw, 'utf8');
    checked.push(`${name}(${nonEmptyLines}L)`);

    if (nonEmptyLines > 150 || bytes > 8192) {
      issues.push(
        `${name} is bloated (${nonEmptyLines} non-empty lines, ${(bytes / 1024).toFixed(1)}KB > 150L/8KB limit); move module rules to subdir AGENTS.md or deterministic Lattice rules/skills (keep security/permission rules intact)`,
      );
    }
    for (const pat of BLOAT_BOILERPLATE_PATTERNS) {
      if (pat.re.test(raw)) {
        issues.push(
          `${name} contains generic formatting boilerplate (${pat.label}) that can degrade frontier models; consider pruning`,
        );
      }
    }
  }

  if (checked.length === 0) {
    return {
      name: 'agents-md-hygiene',
      ok: true,
      detail: 'No root AGENTS.md/CLAUDE.md found (clean)',
    };
  }
  return {
    name: 'agents-md-hygiene',
    ok: issues.length === 0,
    detail:
      issues.length === 0 ? `Concise root instructions: ${checked.join(', ')}` : issues.join(' | '),
  };
}

export function runRepoDoctor(db: DatabaseSync, paths: RepoPaths): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const wave = waveStatus(db);
  if (wave && !['completed', 'cancelled'].includes(wave.state))
    checks.push({
      name: 'wave',
      ok: !['failed', 'interrupted'].includes(wave.state),
      detail:
        wave.state +
        ' ' +
        (wave.error ?? wave.tasks.find((t) => t.error)?.error ?? '') +
        ' lt wave status ' +
        wave.runId,
    });
  if (fs.existsSync(paths.configPath) && loadConfig(paths).syncMode === 'git') {
    try {
      if (db.prepare('SELECT 1 FROM event_outbox LIMIT 1').get())
        throw new Error('Pending events. Run lt sync.');
      ensureSynced(db, paths.streamPath);
      checks.push({
        name: 'event-stream',
        ok: true,
        detail: 'Stream synced. Run lt sync --check to compare projections.',
      });
    } catch (error) {
      checks.push({
        name: 'event-stream',
        ok: false,
        detail: String(error) + ' Run lt sync --check.',
      });
    }
  }

  checks.push({
    name: 'node-runtime',
    ok: isSupportedNodeVersion(process.versions.node),
    detail: `Node ${process.versions.node} (requires >= 22.13)`,
  });

  checks.push({
    name: 'lattice-config',
    ok: fs.existsSync(paths.configPath),
    detail: fs.existsSync(paths.configPath)
      ? paths.configPath
      : 'Missing .lattice/lattice.yaml (run lt init)',
  });

  // Validate client config JSON files if present
  const jsonConfigs = [
    '.mcp.json',
    '.claude/settings.json',
    '.gemini/settings.json',
    '.agents/plugins/lattice/plugin.json',
    '.agents/plugins/lattice/mcp_config.json',
    '.agents/plugins/lattice/hooks.json',
    '.cursor/mcp.json',
    '.cursor/hooks.json',
    '.codex/hooks.json',
    '.pi/mcp.json',
    'opencode.json',
  ];
  for (const rel of jsonConfigs) {
    const abs = path.join(paths.worktreeRoot, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      JSON.parse(fs.readFileSync(abs, 'utf8'));
      checks.push({ name: `json:${rel}`, ok: true, detail: 'Valid JSON' });
    } catch (err) {
      checks.push({
        name: `json:${rel}`,
        ok: false,
        detail: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // Check orphan worktrees
  const wts = listManagedWorktrees(db);
  const missingWts = wts.filter((w) => !w.exists);
  checks.push({
    name: 'worktrees',
    ok: missingWts.length === 0,
    detail:
      missingWts.length === 0
        ? `${wts.length} active managed worktree(s)`
        : `${missingWts.length} orphaned worktree record(s) (run lt wt clean)`,
  });

  // Check stale specs & un-filled Living Spec placeholders
  const stale = checkStaleSpecs(db, paths).filter((s) => s.stale);
  const placeholderSpecs = listLivingSpecsWithPlaceholders(paths);
  const livingIssues: string[] = [];
  if (stale.length > 0) {
    livingIssues.push(
      `Stale specs: ${stale.map((s) => `${s.domain}(+${s.commitsSinceVerified})`).join(', ')}`,
    );
  }
  if (placeholderSpecs.length > 0) {
    livingIssues.push(
      `Template placeholders in ${placeholderSpecs.map((p) => `${p.domain}(${p.placeholderReqIds.join(', ')})`).join('; ')} — fill in real Given/When/Then invariants`,
    );
  }
  checks.push({
    name: 'living-specs',
    ok: livingIssues.length === 0,
    detail: livingIssues.length === 0 ? 'All living specs up to date' : livingIssues.join(' | '),
  });

  // Check escalated tasks
  const tasks = listWorkflowTasks(db, paths);
  checks.push(...workflowChecks(db, paths, tasks));
  const escalated = tasks.filter((t) => t.status === 'escalated');
  checks.push({
    name: 'escalations',
    ok: escalated.length === 0,
    detail:
      escalated.length === 0
        ? 'No escalated tasks'
        : `Escalated tasks requiring human/architect review: ${escalated.map((t) => t.id).join(', ')}`,
  });

  // Check expired stale claims
  const staleClaims = listStaleClaims(db);
  checks.push({
    name: 'stale-claims',
    ok: staleClaims.length === 0,
    detail:
      staleClaims.length === 0
        ? 'No expired zombie task claims'
        : `${staleClaims.length} expired task claim(s): ${staleClaims.map((s) => `${s.taskId}(${s.assignee ?? 'unknown'})`).join(', ')} (run lt task reap)`,
  });

  // Check orphaned checkpoint Git refs
  const orphanCkptRefs = listOrphanCheckpointRefs(db, paths);
  checks.push({
    name: 'checkpoint-refs',
    ok: orphanCkptRefs.length === 0,
    detail:
      orphanCkptRefs.length === 0
        ? 'All checkpoint GC refs aligned with SQLite'
        : `${orphanCkptRefs.length} orphaned refs/lattice/checkpoints/* ref(s) (run lt ckpt prune or lt doctor --fix)`,
  });

  // Check AGENTS.md / CLAUDE.md instruction hygiene (prevents frontier model degradation)
  checks.push(auditAgentsMdHygiene(paths.worktreeRoot));

  // Check for untracked build/cache artifacts missing from .gitignore (blocks merge-queue if unignored)
  checks.push(auditGitignoreHygiene(paths));

  return checks;
}

/**
 * Self-healing Doctor (`lt doctor --fix`):
 * Repairs missing `.lattice/.gitignore` & `.gitattributes`, replays stream.jsonl,
 * prunes orphaned worktree rows, and compacts memory when bloated.
 */
export function repairRepoDoctor(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
): DoctorRepairResult {
  const repairs: string[] = [];

  if (fs.existsSync(paths.latticeDir)) {
    const gitignorePath = path.join(paths.latticeDir, '.gitignore');
    if (!fs.existsSync(gitignorePath)) {
      fs.writeFileSync(
        gitignorePath,
        config.syncMode === 'local'
          ? '.local/\nstream.jsonl\nstream.jsonl.lock\n'
          : '.local/\nstream.jsonl.lock\n',
        'utf8',
      );
      repairs.push('Restored missing .lattice/.gitignore');
    } else {
      const gi = fs.readFileSync(gitignorePath, 'utf8');
      if (!gi.includes('stream.jsonl.lock')) {
        fs.writeFileSync(
          gitignorePath,
          `${gi.endsWith('\n') || gi.length === 0 ? gi : `${gi}\n`}stream.jsonl.lock\n`,
          'utf8',
        );
        repairs.push('Added stream.jsonl.lock to .lattice/.gitignore');
      }
    }

    const gitattrPath = path.join(paths.latticeDir, '.gitattributes');
    if (!fs.existsSync(gitattrPath)) {
      fs.writeFileSync(gitattrPath, 'stream.jsonl merge=union\n', 'utf8');
      repairs.push('Restored missing .lattice/.gitattributes (merge=union)');
    }

    fs.mkdirSync(paths.specsDir, { recursive: true });
    fs.mkdirSync(paths.changesDir, { recursive: true });
    fs.mkdirSync(paths.localDir, { recursive: true });
  }

  if (config.syncMode === 'git' && fs.existsSync(paths.streamPath)) {
    const synced = ensureSynced(db, paths.streamPath);
    if (synced.replayed > 0) {
      repairs.push(`Replayed ${synced.replayed} event(s) from stream.jsonl`);
    }
  }

  // Prune orphaned worktree rows whose directory no longer exists on disk
  const orphanWts = listManagedWorktrees(db).filter((w) => !w.exists);
  for (const wt of orphanWts) {
    cleanManagedWorktree(db, paths, wt.path, true);
    repairs.push(`Pruned orphaned worktree record: ${wt.path}`);
  }

  // Reap expired zombie task claims
  const reaped = reapStaleClaims(db, paths, config, { actor: 'lattice-doctor' });
  if (reaped.reaped.length > 0) {
    repairs.push(
      `Reaped ${reaped.reaped.length} expired zombie claim(s): ${reaped.reaped.map((r) => r.taskId).join(', ')}`,
    );
  }

  // Prune orphaned checkpoint refs (keep existing DB checkpoints intact)
  const orphanCkpts = listOrphanCheckpointRefs(db, paths);
  if (orphanCkpts.length > 0) {
    const pruned = pruneCheckpoints(db, paths, { keepLast: 10_000, maxAgeDays: 0 });
    if (pruned.prunedOrphanRefs.length > 0) {
      repairs.push(`Pruned ${pruned.prunedOrphanRefs.length} orphaned checkpoint Git ref(s)`);
    }
  }

  const comp = compactMemory(db, paths, config);
  if (comp.supersededSessionsPruned > 0 || comp.zombieLessonsArchived > 0) {
    repairs.push(
      `Compacted memory (pruned ${comp.supersededSessionsPruned} superseded sessions, ${comp.zombieLessonsArchived} zombie lessons)`,
    );
  }

  return {
    repairs,
    checksAfter: runRepoDoctor(db, paths),
  };
}

/**
 * Zero-mental-load autopilot (`lt next`):
 * Inspects tasks, specs, gates, escalations, vaccines, and staleness to return the single
 * highest-priority next action with an exact copy-pasteable command.
 */
export function computeNextAction(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  actor: string,
): NextActionRecommendation {
  if (!fs.existsSync(paths.configPath)) {
    return {
      priority: 'action',
      headline: 'Initialize Lattice in this repository',
      reason: 'No .lattice/lattice.yaml found yet.',
      command: 'lt init --auto',
      secondaryCommands: ['lt init --auto --dry-run', 'lt pack list'],
    };
  }

  if (config.syncMode === 'git') {
    if (db.prepare('SELECT 1 FROM event_outbox LIMIT 1').get())
      return {
        priority: 'urgent',
        headline: 'Publish pending events',
        reason: 'A prior publication did not finish.',
        command: 'lt sync',
        secondaryCommands: ['lt sync --check'],
      };
    try {
      ensureSynced(db, paths.streamPath);
    } catch (error) {
      return {
        priority: 'urgent',
        headline: 'Inspect event history',
        reason: String(error),
        command: 'lt sync --check',
        secondaryCommands: ['lt doctor'],
      };
    }
  }
  const wave = waveStatus(db);
  if (wave?.state === 'interrupted')
    return {
      priority: 'urgent',
      headline: 'Recover ' + wave.runId,
      reason: wave.tasks.map((t) => t.taskId + ' ' + t.stage).join(', '),
      command: 'lt wave resume ' + wave.runId,
      secondaryCommands: ['lt wave status ' + wave.runId],
    };
  const missing = wave?.tasks.find(
    (item) =>
      item.error?.includes('Awaiting delivery evidence') &&
      getTaskById(db, item.taskId)?.status === 'gated',
  );
  if (missing)
    return {
      priority: 'action',
      headline: 'Provide delivery evidence for ' + missing.taskId,
      reason: missing.error!,
      taskId: missing.taskId,
      command: 'lt explain ' + missing.taskId,
      secondaryCommands: ['lt wt list'],
    };
  const allTasks = listWorkflowTasks(db, paths);

  // 1. Escalated tasks require human/architect decision first
  const escalated = allTasks.find((t) => t.status === 'escalated');
  if (escalated) {
    return {
      priority: 'urgent',
      headline: `Resolve escalated task ${escalated.id}: ${escalated.title}`,
      reason: `Rejected ${escalated.rejectCount} times; circuit breaker tripped.`,
      command: `lt explain ${escalated.id}`,
      taskId: escalated.id,
      secondaryCommands: [`lt replay ${escalated.id}`, 'lt ui'],
    };
  }

  // 1b. Expired zombie claims blocking the queue
  const staleClaims = listStaleClaims(db);
  if (staleClaims.length > 0) {
    return {
      priority: 'urgent',
      headline: `Reap ${staleClaims.length} expired zombie task claim(s)`,
      reason: `Claim TTL expired for ${staleClaims.map((s) => `${s.taskId} (${s.overdueSec}s overdue)`).join(', ')}.`,
      command: 'lt task reap',
      taskId: staleClaims[0]!.taskId,
      secondaryCommands: ['lt task reap --dry-run', 'lt doctor --fix'],
    };
  }

  // 2. Active task workflow progression
  const active = resolveActiveTask(db, paths, actor);
  if (active) {
    const checkout = checkoutProblem(paths, active);
    if (checkout)
      return recovery(
        active,
        checkout,
        checkout === 'Missing worktree' ? `lt wt create ${active.id}` : 'lt wt list',
      );
    const [specIssue] = checkSpecTamper(paths, active);
    if (specIssue?.ruleId === 'spec-file-missing') {
      return {
        priority: 'urgent',
        headline: `Restore the missing change spec for ${active.id}`,
        reason: specIssue.message,
        command: `lt spec validate ${active.id}`,
        taskId: active.id,
        secondaryCommands: [`lt task show ${active.id}`],
      };
    }
    if (specIssue) {
      return {
        priority: 'urgent',
        headline: `Spec changed on disk for active task ${active.id}`,
        reason: specIssue.message,
        command: `lt spec sync ${active.id} --role architect`,
        taskId: active.id,
        secondaryCommands: [`lt spec show ${active.id}`],
      };
    }

    if (active.status === 'rework') {
      const latestReject = db
        .prepare(
          `SELECT summary, findings_json FROM verdicts
           WHERE task_id = ? AND decision = 'reject'
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(active.id) as { summary: string; findings_json: string } | undefined;
      let findingHint = latestReject?.summary?.trim() || '';
      if (!findingHint && latestReject?.findings_json) {
        try {
          const findings = JSON.parse(latestReject.findings_json) as Array<{
            severity?: string;
            message?: string;
          }>;
          const first = findings[0];
          if (first?.message) {
            findingHint = `${first.severity ? `[${first.severity}] ` : ''}${first.message}`;
          }
        } catch {
          // Ignore malformed findings JSON
        }
      }
      return {
        priority: 'urgent',
        headline: `Fix review/verify rejection on ${active.id} (rework round ${active.rejectCount})`,
        reason: findingHint
          ? `Rejected: ${findingHint}. Address findings, commit, and re-run gate.`
          : 'Task was rejected in audit; address open findings, commit, and re-run gate.',
        command: `lt handoff ${active.id}`,
        taskId: active.id,
        secondaryCommands: [`lt explain ${active.id}`, `lt gate ${active.id} --mutate`],
      };
    }

    const nextStep = getNextStep(active);
    if (nextStep) {
      return {
        priority: 'action',
        headline: `Work on ${active.id} step ${nextStep.id}: ${nextStep.title}`,
        reason: `Active ${active.rigor} task (${active.status}) has incomplete micro-step ${nextStep.id}.`,
        command: `lt task step ${active.id} ${nextStep.id}`,
        taskId: active.id,
        secondaryCommands: [`lt handoff ${active.id}`, `lt gate ${active.id} --quick`],
      };
    }

    if (active.rigor !== 'L0') {
      const [issue] = checkGateInputs(paths, active, {
        requireCleanTree: config.gates.requireCleanTree,
      });
      if (issue) return recovery(active, issue.message, 'git status --short');
    }
    const headSha = paths.isGitRepo ? getHeadSha(paths.worktreeRoot) : 'NO_GIT';
    if (active.rigor !== 'L0' && (!active.lastGatePassed || active.lastGateSha !== headSha)) {
      return {
        priority: 'action',
        headline: `Run deterministic gate on ${active.id}`,
        reason: active.lastGatePassed
          ? 'HEAD changed since last passing gate; re-verify before submitting.'
          : 'All steps complete; gate has not passed yet on current HEAD.',
        command: `lt gate ${active.id} --mutate`,
        taskId: active.id,
        secondaryCommands: [`lt gate ${active.id}`, `lt explain ${active.id}`],
      };
    }

    return {
      priority: 'action',
      headline: `Submit gated task ${active.id}: ${active.title}`,
      reason: 'All micro-steps completed and gate passed on current HEAD.',
      command: `lt submit ${active.id}`,
      taskId: active.id,
      secondaryCommands: [`lt explain ${active.id}`, `lt submit ${active.id} --direct-push`],
    };
  }

  for (const task of allTasks) {
    const problem = approvalProblem(db, paths, task);
    if (problem) return recovery(task, problem, `lt task claim ${task.id}`);
  }
  // 3. Tasks awaiting review / verification
  const awaitingAudit = allTasks.find(
    (t) => t.status === 'reviewing' || t.status === 'verifying' || t.status === 'audit_pending',
  );
  if (awaitingAudit) {
    const mode = awaitingAudit.status === 'verifying' ? 'verify' : 'review';
    return {
      priority: 'action',
      headline: `${mode === 'verify' ? 'Verify' : 'Review'} task ${awaitingAudit.id}: ${awaitingAudit.title}`,
      reason: `Task is in '${awaitingAudit.status}' awaiting independent audit.`,
      command: `lt explain ${awaitingAudit.id}`,
      taskId: awaitingAudit.id,
      secondaryCommands: [`lt relay ${awaitingAudit.id} --to claude --mode ${mode}`, 'lt ui'],
    };
  }

  // 4. Finished branch tasks ready for serial merge queue or spec archiving
  const currentBranch = getMergeTargetBranch(paths) ?? '';
  const mergeable = paths.isGitRepo ? listMergeableTasks(db, currentBranch) : [];
  if (mergeable.length > 0) {
    return {
      priority: 'action',
      headline: `Run serial merge queue for ${mergeable.length} finished branch task(s)`,
      reason: `Tasks ready to rebase, re-gate, and merge into '${currentBranch}': ${mergeable.map((m) => m.id).join(', ')}.`,
      command: 'lt merge-queue',
      taskId: mergeable[0]!.id,
      secondaryCommands: ['lt merge-queue --dry-run'],
    };
  }

  const readyToArchive = allTasks.find(
    (t) => t.status === 'done' || t.status === 'merge_ready' || t.status === 'merged',
  );
  if (readyToArchive) {
    return {
      priority: 'action',
      headline: `Archive finished task ${readyToArchive.id} & merge Living Spec`,
      reason: `Task is '${readyToArchive.status}' and ready to fold Delta into .lattice/specs/.`,
      command: `lt archive ${readyToArchive.id}`,
      taskId: readyToArchive.id,
      secondaryCommands: [`lt explain ${readyToArchive.id}`],
    };
  }

  // 5. Draft L2 specs waiting to be validated & locked
  const drafts = allTasks.filter((t) => t.status === 'draft');
  const draft = drafts[0];
  if (draft) {
    if (drafts.length > 1) {
      return {
        priority: 'action',
        headline: `Validate and lock ${drafts.length} draft L2 specs (${drafts
          .slice(0, 3)
          .map((d) => d.id)
          .join(', ')})`,
        reason: 'L2 drafts must pass anti-laziness validation & grounding before claiming.',
        command: 'lt spec ready --all',
        taskId: draft.id,
        secondaryCommands: [`lt spec ready ${draft.id}`, `lt spec validate ${draft.id}`],
      };
    }
    return {
      priority: 'action',
      headline: `Validate and lock draft spec ${draft.id}: ${draft.title}`,
      reason: 'L2 draft must pass anti-laziness validation & grounding before claiming.',
      command: `lt spec ready ${draft.id}`,
      taskId: draft.id,
      secondaryCommands: [`lt spec validate ${draft.id}`, `lt spec show ${draft.id}`],
    };
  }

  // 6. Ready tasks waiting to be claimed (or dispatched as a parallel wave)
  const readyList = filterReadyTasks(allTasks, currentBranch);
  const ready = readyList[0];
  if (ready) {
    const wavePlan = computeExecutionWaves(allTasks, {
      includeDraft: false,
      targetBranch: currentBranch,
    });
    const runnableWave = wavePlan.waves[0]?.tasks.filter((t) => t.runnableNow) ?? [];
    if (runnableWave.length >= 2) {
      const waveLead = runnableWave[0]!;
      return {
        priority: 'action',
        headline: `Dispatch ${runnableWave.length} non-conflicting ready tasks in Wave 1`,
        reason: `Parallel-safe tasks: ${runnableWave.map((t) => t.id).join(', ')}.`,
        command: 'lt wave plan',
        taskId: waveLead.id,
        secondaryCommands: ['lt wave', 'lt wave --dry-run', `lt task claim ${waveLead.id}`],
      };
    }
    return {
      priority: 'action',
      headline: `Claim ready task ${ready.id}: ${ready.title}`,
      reason: 'All dependencies satisfied; ready for implementation.',
      command: `lt task claim ${ready.id}`,
      taskId: ready.id,
      secondaryCommands: [`lt spec show ${ready.id}`, `lt wt create ${ready.id}`],
    };
  }

  const blocked = computeExecutionWaves(allTasks, { targetBranch: currentBranch }).unscheduled[0];
  if (blocked) {
    const task = allTasks.find((t) => t.id === blocked.id)!;
    return recovery(task, `${blocked.id}: ${blocked.reason}`, 'lt wave plan');
  }
  // 7. Maintenance nudges (cured doom-loop vaccine candidates, graduations, stale specs)
  const candidates = listVaccineCandidates(db, 3);
  if (candidates.length > 0) {
    const top = candidates[0]!;
    return {
      priority: 'action',
      headline: `Crystallize ${candidates.length} cured doom-loop error(s) into Pitfall Vaccines`,
      reason: `Error fingerprint ${top.errorFingerprint} failed ${top.failCount}x before resolution.`,
      command: `lt mem lesson "<root cause>" --fingerprint ${top.errorFingerprint} --trigger "${top.command || 'recurring error'}" --fix "<exact fix>"`,
      secondaryCommands: ['lt mem search ' + top.errorFingerprint, 'lt ui'],
    };
  }
  const grads = proposeRuleGraduations(db, config, { minHits: 3 });
  if (grads.length > 0) {
    return {
      priority: 'action',
      headline: `Graduate ${grads.length} recurring pitfall vaccine(s) into hard rules`,
      reason: `High-hit vaccines (${grads
        .map((g) => g.lesson.id)
        .slice(0, 2)
        .join(', ')}) can become zero-token PreToolUse gates.`,
      command: 'lt mem graduate --apply',
      secondaryCommands: ['lt mem graduate', 'lt ui'],
    };
  }

  const stale = checkStaleSpecs(db, paths).filter((s) => s.stale);
  if (stale.length > 0) {
    return {
      priority: 'action',
      headline: `Refresh ${stale.length} stale Living Spec(s): ${stale.map((s) => s.domain).join(', ')}`,
      reason: 'Tracked source directories drifted past staleThresholdCommits.',
      command: 'lt spec stale',
      secondaryCommands: [`lt spec stale --verify ${stale[0]!.domain}`],
    };
  }

  return {
    priority: 'idle',
    headline: 'All clear — ready for your next feature or spec',
    reason: 'No active, escalated, or blocked tasks.',
    command: 'lt map',
    secondaryCommands: ['lt spec list', 'lt ui'],
  };
}

export function getAllRegisteredRepoStatuses(): RepoStatusSummary[] {
  const reg = readRegistry();
  const summaries: RepoStatusSummary[] = [];
  for (const entry of reg.repos) {
    if (!fs.existsSync(entry.path)) continue;
    const paths = resolveRepoPaths(entry.path);
    if (!fs.existsSync(paths.stateDbPath) && !fs.existsSync(paths.configPath)) continue;
    const db = openStateDb(paths.stateDbPath);
    try {
      summaries.push(getRepoStatus(db, paths));
    } finally {
      db.close();
    }
  }
  return summaries;
}

export function getAllRegisteredRepoStats(): RepoStatsSummary[] {
  const reg = readRegistry();
  const summaries: RepoStatsSummary[] = [];
  for (const entry of reg.repos) {
    if (!fs.existsSync(entry.path)) continue;
    const paths = resolveRepoPaths(entry.path);
    if (!fs.existsSync(paths.stateDbPath)) continue;
    const db = openStateDb(paths.stateDbPath);
    try {
      summaries.push(getRepoStats(db, paths));
    } finally {
      db.close();
    }
  }
  return summaries;
}
