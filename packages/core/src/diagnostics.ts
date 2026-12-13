import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { checkStaleSpecs } from './specs/stale.js';
import { ensureSynced, listAllTasks, openStateDb } from './store/index.js';
import {
  getCurrentBranch,
  loadConfig,
  readRegistry,
  resolveRepoPaths,
  type RepoPaths,
} from './util/index.js';
import { listLeases } from './workspace/lock.js';
import { listManagedWorktrees } from './workspace/worktree.js';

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
  tasksHandled: number;
  avgRejectRounds: number;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export function getRepoStatus(db: DatabaseSync, paths: RepoPaths): RepoStatusSummary {
  const config = loadConfig(paths);
  if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);

  const tasks = listAllTasks(db);
  const activeTasks = tasks.filter(
    (t) =>
      t.status === 'claimed' ||
      t.status === 'in_progress' ||
      t.status === 'rework' ||
      t.status === 'reviewing' ||
      t.status === 'verifying',
  ).length;
  const escalatedTasks = tasks.filter((t) => t.status === 'escalated').length;
  const readyTasks = tasks.filter((t) => t.status === 'open' || t.status === 'ready').length;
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
         SUM(CASE WHEN bypassed = 1 THEN 1 ELSE 0 END) AS bypassed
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
        tasksHandled: 0,
        avgRejectRounds: 0,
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
  }
  for (const r of taskRows) {
    const e = ensure(r.model_family || 'other');
    e.tasksHandled = Number(r.tasks_cnt ?? 0);
    e.avgRejectRounds = Math.round(Number(r.avg_rej ?? 0) * 100) / 100;
  }

  return [...map.values()].sort((a, b) => b.totalHookEvents - a.totalHookEvents);
}

export function runRepoDoctor(db: DatabaseSync, paths: RepoPaths): DoctorCheck[] {
  const checks: DoctorCheck[] = [];

  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  checks.push({
    name: 'node-runtime',
    ok: nodeMajor >= 22,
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

  // Check stale specs
  const stale = checkStaleSpecs(db, paths).filter((s) => s.stale);
  checks.push({
    name: 'living-specs',
    ok: stale.length === 0,
    detail:
      stale.length === 0
        ? 'All living specs up to date'
        : `Stale specs: ${stale.map((s) => `${s.domain}(+${s.commitsSinceVerified})`).join(', ')}`,
  });

  // Check escalated tasks
  const escalated = listAllTasks(db).filter((t) => t.status === 'escalated');
  checks.push({
    name: 'escalations',
    ok: escalated.length === 0,
    detail:
      escalated.length === 0
        ? 'No escalated tasks'
        : `Escalated tasks requiring human/architect review: ${escalated.map((t) => t.id).join(', ')}`,
  });

  return checks;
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
