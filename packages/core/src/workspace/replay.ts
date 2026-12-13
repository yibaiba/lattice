import type { DatabaseSync } from 'node:sqlite';
import type { LatticeConfig, LessonRecord, SessionMemory } from '../schema/index.js';
import { saveLesson, saveSessionMemory } from '../memory/index.js';
import type { RepoPaths } from '../util/index.js';
import { listCheckpoints, rollbackToCheckpoint, type CheckpointRecord } from './checkpoint.js';

export interface ReplayEntry {
  ts: string;
  source: 'event' | 'hook' | 'checkpoint' | 'command';
  id: string;
  summary: string;
  severity: 'info' | 'warn' | 'error';
  meta?: Record<string, unknown>;
}

export interface ReplayAnomaly {
  ts: string;
  kind: 'doom-loop' | 'hook-blocks' | 'bypass' | 'slow-command';
  message: string;
}

export interface TaskReplayReport {
  taskId: string | null;
  entries: ReplayEntry[];
  anomalies: ReplayAnomaly[];
  checkpoints: CheckpointRecord[];
  summaryText: string;
}

/**
 * Flight Recorder Replay: stitches events, hook decisions, invisible shadow checkpoints,
 * and sandboxed command runs into one chronological timeline with automated anomaly detection.
 */
export function buildTaskReplay(db: DatabaseSync, taskId?: string, limit = 80): TaskReplayReport {
  const entries: ReplayEntry[] = [];

  const evtRows = (
    taskId
      ? db
          .prepare(
            'SELECT event_id, ts, type, actor, role FROM events WHERE task_id = ? ORDER BY ts ASC LIMIT ?',
          )
          .all(taskId, limit)
      : db
          .prepare('SELECT event_id, ts, type, actor, role FROM events ORDER BY ts DESC LIMIT ?')
          .all(limit)
  ) as Array<{ event_id: string; ts: string; type: string; actor: string; role: string }>;

  for (const r of evtRows) {
    entries.push({
      ts: r.ts,
      source: 'event',
      id: r.event_id,
      summary: `${r.type} by @${r.actor} (${r.role})`,
      severity: 'info',
    });
  }

  const hookRows = (
    taskId
      ? db
          .prepare(
            `SELECT id, created_at, event_name, client, decision, rule_id, bypassed, latency_ms, detail
             FROM hook_events WHERE task_id = ? ORDER BY created_at ASC LIMIT ?`,
          )
          .all(taskId, limit)
      : db
          .prepare(
            `SELECT id, created_at, event_name, client, decision, rule_id, bypassed, latency_ms, detail
             FROM hook_events ORDER BY created_at DESC LIMIT ?`,
          )
          .all(limit)
  ) as Array<{
    id: number;
    created_at: string;
    event_name: string;
    client: string;
    decision: string;
    rule_id: string | null;
    bypassed: number;
    latency_ms: number;
    detail: string;
  }>;

  let blockCount = 0;
  let bypassCount = 0;
  for (const h of hookRows) {
    const blocked = h.decision === 'deny' || h.decision === 'block';
    if (blocked) blockCount += 1;
    if (h.bypassed) bypassCount += 1;
    entries.push({
      ts: h.created_at,
      source: 'hook',
      id: `hook_${h.id}`,
      summary: `[${h.client}/${h.event_name}] ${h.decision}${h.rule_id ? ` (${h.rule_id})` : ''}${h.bypassed ? ' [BYPASSED]' : ''} ${Math.round(h.latency_ms)}ms`,
      severity: blocked ? 'error' : h.bypassed ? 'warn' : 'info',
      meta: { ruleId: h.rule_id, detail: h.detail },
    });
  }

  const ckpts = listCheckpoints(db, taskId, 30);
  for (const c of ckpts) {
    entries.push({
      ts: c.createdAt,
      source: 'checkpoint',
      id: c.id,
      summary: `Checkpoint [${c.label}] tree=${c.treeSha.slice(0, 8)}`,
      severity: 'info',
    });
  }

  const logRows = (
    taskId
      ? db
          .prepare(
            `SELECT id, created_at, command, exit_code, duration_ms, error_fingerprint
             FROM log_runs WHERE task_id = ? ORDER BY created_at ASC LIMIT ?`,
          )
          .all(taskId, limit)
      : db
          .prepare(
            `SELECT id, created_at, command, exit_code, duration_ms, error_fingerprint
             FROM log_runs ORDER BY created_at DESC LIMIT ?`,
          )
          .all(limit)
  ) as Array<{
    id: string;
    created_at: string;
    command: string;
    exit_code: number;
    duration_ms: number;
    error_fingerprint: string | null;
  }>;

  const anomalies: ReplayAnomaly[] = [];
  const fpCounts = new Map<string, number>();
  let slowest: { id: string; command: string; durationMs: number; ts: string } | null = null;

  for (const l of logRows) {
    entries.push({
      ts: l.created_at,
      source: 'command',
      id: l.id,
      summary: `$ ${l.command} -> exit ${l.exit_code} (${l.duration_ms}ms)`,
      severity: l.exit_code === 0 ? 'info' : 'error',
      meta: { errorFingerprint: l.error_fingerprint },
    });
    if (l.error_fingerprint) {
      const next = (fpCounts.get(l.error_fingerprint) ?? 0) + 1;
      fpCounts.set(l.error_fingerprint, next);
      if (next === 2) {
        anomalies.push({
          ts: l.created_at,
          kind: 'doom-loop',
          message: `Repeated error fingerprint '${l.error_fingerprint}' started at run ${l.id} ($ ${l.command})`,
        });
      }
    }
    if (!slowest || l.duration_ms > slowest.durationMs) {
      slowest = { id: l.id, command: l.command, durationMs: l.duration_ms, ts: l.created_at };
    }
  }

  if (blockCount >= 3) {
    anomalies.push({
      ts: hookRows[hookRows.length - 1]?.created_at ?? '',
      kind: 'hook-blocks',
      message: `${blockCount} hook policy blocks occurred during execution.`,
    });
  }
  if (bypassCount > 0) {
    anomalies.push({
      ts: hookRows[hookRows.length - 1]?.created_at ?? '',
      kind: 'bypass',
      message: `${bypassCount} emergency LATTICE_BYPASS override(s) recorded.`,
    });
  }
  if (slowest && slowest.durationMs >= 10_000) {
    anomalies.push({
      ts: slowest.ts,
      kind: 'slow-command',
      message: `Slowest command (${slowest.durationMs}ms): ${slowest.command}`,
    });
  }

  entries.sort((a, b) => a.ts.localeCompare(b.ts));
  const capped = entries.slice(-limit);

  const lines: string[] = [
    `Flight Replay (${taskId ?? 'repo'}, ${capped.length} entries, ${ckpts.length} checkpoints, ${anomalies.length} anomalies):`,
  ];
  for (const e of capped) {
    const tag = e.severity === 'error' ? '!' : e.severity === 'warn' ? '?' : ' ';
    lines.push(`  ${tag} ${e.ts} [${e.source.padEnd(10)}] ${e.summary} (${e.id})`);
  }
  if (anomalies.length > 0) {
    lines.push('Anomalies:');
    for (const a of anomalies) {
      lines.push(`  - [${a.kind}] ${a.message}`);
    }
  }

  return {
    taskId: taskId ?? null,
    entries: capped,
    anomalies,
    checkpoints: ckpts,
    summaryText: lines.join('\n'),
  };
}

export interface TimeTravelForkResult {
  rollback: ReturnType<typeof rollbackToCheckpoint>;
  session: SessionMemory;
  lesson: LessonRecord | null;
}

/**
 * Time-Travel Fork:
 * 1. Reversibly restores the working tree back to a clean prior shadow checkpoint (keeping a `pre-rollback` backup).
 * 2. Saves a structured session breakpoint explaining why the previous branch was abandoned.
 * 3. Crystallizes a negative Pitfall Vaccine so the retried strategy/model avoids repeating the dead-end.
 */
export function forkFromCheckpoint(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: {
    checkpointId: string;
    actor: string;
    reason: string;
    lessonRule?: string;
    pathGlobs?: string[];
  },
): TimeTravelForkResult {
  const rollback = rollbackToCheckpoint(db, paths, opts.checkpointId, true);
  const taskId = rollback.target.taskId ?? undefined;

  const session = saveSessionMemory(db, paths, config, {
    actor: opts.actor,
    taskId,
    topicKey: `fork:${taskId ?? 'repo'}`,
    summary: `Forked back to checkpoint ${rollback.target.id} (${rollback.target.label}): ${opts.reason}`,
    decisions: [
      `Abandoned prior attempt (preserved in safety backup ${rollback.safetyCheckpoint?.id ?? 'n/a'})`,
    ],
    nextStep: `Retry from checkpoint ${rollback.target.id} avoiding: ${opts.reason}`,
  });

  const globs =
    opts.pathGlobs && opts.pathGlobs.length > 0
      ? opts.pathGlobs
      : rollback.filesRestored.length > 0
        ? rollback.filesRestored.slice(0, 6)
        : ['**/*'];

  const lesson = saveLesson(db, paths, config, {
    actor: opts.actor,
    topicKey: `fork-lesson:${taskId ?? 'repo'}:${rollback.target.id}`,
    pathGlobs: globs,
    trigger: `Dead-end before fork at ${rollback.target.id}`,
    rule: opts.lessonRule?.trim() || `Avoid repeating dead-end: ${opts.reason}`,
    fixPattern: `Start fresh from clean checkpoint ${rollback.target.id}`,
    scope: 'repo',
  });

  return { rollback, session, lesson };
}
