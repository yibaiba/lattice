import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  StreamEventSchema,
  type AcceptanceCriterion,
  type GateReport,
  type LessonRecord,
  type ModelFamily,
  type Rigor,
  type Role,
  type RoleContextManifest,
  type SessionMemory,
  type StreamEvent,
  type StreamEventType,
  type SyncMode,
  type TaskRecord,
  type TaskStatus,
  type TaskStep,
  type VerdictRecord,
} from '../schema/index.js';
import { withFileLock } from '../util/file-lock.js';
import { sha256 } from '../util/hash.js';
import { eventId, nowIso } from '../util/id.js';
import { getMeta, setMeta, withTransaction } from './db.js';

export interface AppendEventInput {
  type: StreamEventType;
  taskId?: string;
  actor: string;
  role?: Role;
  payload: Record<string, unknown>;
}

/**
 * Applies a single stream event deterministically into SQLite projection tables + FTS5.
 */
export function applyEventToDb(db: DatabaseSync, evt: StreamEvent): void {
  const inserted = db
    .prepare(
      `INSERT OR IGNORE INTO events(event_id, ts, type, task_id, actor, role, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      evt.eventId,
      evt.ts,
      evt.type,
      evt.taskId ?? null,
      evt.actor,
      evt.role,
      JSON.stringify(evt.payload),
    );

  if (inserted.changes === 0) {
    return;
  }

  const p = evt.payload;
  switch (evt.type) {
    case 'task.created': {
      const id = String(p.id ?? evt.taskId ?? '');
      if (!id) return;
      db.prepare(
        `INSERT OR REPLACE INTO tasks(
          id, title, rigor, status, domain, branch, worktree_path, base_sha, head_sha,
          spec_path, spec_hash, allow_globs_json, deny_globs_json, strict_boundary,
          allow_rules_json, depends_on_json, steps_json, acs_json, context_json,
          assignee, assignee_model, last_implementer, last_implementer_model,
          reject_count, direct_push, last_gate_sha, last_gate_passed, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        String(p.title ?? id),
        String((p.rigor as Rigor | undefined) ?? 'L1'),
        String((p.status as TaskStatus | undefined) ?? (p.rigor === 'L2' ? 'draft' : 'open')),
        typeof p.domain === 'string' ? p.domain : null,
        typeof p.branch === 'string' ? p.branch : null,
        typeof p.worktreePath === 'string' ? p.worktreePath : null,
        typeof p.baseSha === 'string' ? p.baseSha : null,
        typeof p.headSha === 'string' ? p.headSha : null,
        typeof p.specPath === 'string' ? p.specPath : null,
        typeof p.specHash === 'string' ? p.specHash : null,
        JSON.stringify(Array.isArray(p.allowGlobs) ? p.allowGlobs : []),
        JSON.stringify(Array.isArray(p.denyGlobs) ? p.denyGlobs : []),
        p.strictBoundary ? 1 : 0,
        JSON.stringify(Array.isArray(p.allowRules) ? p.allowRules : []),
        JSON.stringify(Array.isArray(p.dependsOn) ? p.dependsOn : []),
        JSON.stringify(Array.isArray(p.steps) ? p.steps : []),
        JSON.stringify(Array.isArray(p.acs) ? p.acs : []),
        JSON.stringify(p.context && typeof p.context === 'object' ? p.context : {}),
        null,
        null,
        null,
        null,
        0,
        0,
        null,
        0,
        evt.ts,
        evt.ts,
      );
      break;
    }

    case 'task.claimed': {
      const id = String(evt.taskId ?? p.id ?? '');
      if (!id) return;
      db.prepare(
        `UPDATE tasks SET
           status = ?,
           assignee = ?,
           assignee_model = ?,
           claim_expires_at = ?,
           last_heartbeat_at = ?,
           last_implementer = ?,
           last_implementer_model = ?,
           branch = COALESCE(?, branch),
           worktree_path = COALESCE(?, worktree_path),
           base_sha = COALESCE(?, base_sha),
           spec_hash = COALESCE(?, spec_hash),
           updated_at = ?
         WHERE id = ?`,
      ).run(
        String(p.status ?? 'in_progress'),
        evt.actor,
        typeof p.modelFamily === 'string' ? p.modelFamily : 'other',
        typeof p.claimExpiresAt === 'string' ? p.claimExpiresAt : null,
        evt.ts,
        evt.actor,
        typeof p.modelFamily === 'string' ? p.modelFamily : 'other',
        typeof p.branch === 'string' ? p.branch : null,
        typeof p.worktreePath === 'string' ? p.worktreePath : null,
        typeof p.baseSha === 'string' ? p.baseSha : null,
        typeof p.specHash === 'string' ? p.specHash : null,
        evt.ts,
        id,
      );
      break;
    }

    case 'task.worktree_bound': {
      const id = String(evt.taskId ?? p.id ?? '');
      if (!id) return;
      db.prepare(
        `UPDATE tasks SET
           worktree_path = COALESCE(?, worktree_path),
           branch = COALESCE(?, branch),
           updated_at = ?
         WHERE id = ?`,
      ).run(
        typeof p.worktreePath === 'string' ? p.worktreePath : null,
        typeof p.branch === 'string' ? p.branch : null,
        evt.ts,
        id,
      );
      break;
    }

    case 'task.released': {
      const id = String(evt.taskId ?? p.id ?? '');
      if (!id) return;
      // Intentionally preserve last_implementer & last_implementer_model so RBAC anti-self-review remains intact
      db.prepare(
        `UPDATE tasks SET
           status = ?,
           assignee = NULL,
           assignee_model = NULL,
           claim_expires_at = NULL,
           last_heartbeat_at = NULL,
           updated_at = ?
         WHERE id = ?`,
      ).run(String(p.status ?? 'open'), evt.ts, id);
      break;
    }

    case 'task.cancelled': {
      const id = String(evt.taskId ?? p.id ?? '');
      if (!id) return;
      db.prepare(
        `UPDATE tasks SET
           status = 'cancelled',
           assignee = NULL,
           assignee_model = NULL,
           claim_expires_at = NULL,
           last_heartbeat_at = NULL,
           updated_at = ?
         WHERE id = ?`,
      ).run(evt.ts, id);
      break;
    }

    case 'task.step_done': {
      const id = String(evt.taskId ?? '');
      const stepId = String(p.stepId ?? '');
      if (!id || !stepId) return;
      const row = db.prepare('SELECT steps_json FROM tasks WHERE id = ?').get(id) as
        { steps_json: string } | undefined;
      if (!row) return;
      const steps = JSON.parse(row.steps_json) as TaskStep[];
      const next = steps.map((s) =>
        s.id === stepId
          ? {
              ...s,
              done: true,
              completedAt: evt.ts,
              commitSha: typeof p.commitSha === 'string' ? p.commitSha : s.commitSha,
            }
          : s,
      );
      db.prepare('UPDATE tasks SET steps_json = ?, updated_at = ? WHERE id = ?').run(
        JSON.stringify(next),
        evt.ts,
        id,
      );
      break;
    }

    case 'task.spec_updated': {
      const id = String(evt.taskId ?? '');
      if (!id) return;
      db.prepare(
        `UPDATE tasks SET
           title = COALESCE(?, title),
           rigor = COALESCE(?, rigor),
           domain = COALESCE(?, domain),
           spec_hash = COALESCE(?, spec_hash),
           last_gate_passed = 0,
           status = CASE WHEN status = 'gated' THEN 'in_progress' ELSE status END,
           allow_globs_json = COALESCE(?, allow_globs_json),
           deny_globs_json = COALESCE(?, deny_globs_json),
           strict_boundary = COALESCE(?, strict_boundary),
           allow_rules_json = COALESCE(?, allow_rules_json),
           depends_on_json = COALESCE(?, depends_on_json),
           steps_json = COALESCE(?, steps_json),
           acs_json = COALESCE(?, acs_json),
           context_json = COALESCE(?, context_json),
           updated_at = ?
         WHERE id = ?`,
      ).run(
        typeof p.title === 'string' ? p.title : null,
        typeof p.rigor === 'string' ? p.rigor : null,
        typeof p.domain === 'string' ? p.domain : null,
        typeof p.specHash === 'string' ? p.specHash : null,
        Array.isArray(p.allowGlobs) ? JSON.stringify(p.allowGlobs) : null,
        Array.isArray(p.denyGlobs) ? JSON.stringify(p.denyGlobs) : null,
        typeof p.strictBoundary === 'boolean' ? (p.strictBoundary ? 1 : 0) : null,
        Array.isArray(p.allowRules) ? JSON.stringify(p.allowRules) : null,
        Array.isArray(p.dependsOn) ? JSON.stringify(p.dependsOn) : null,
        Array.isArray(p.steps) ? JSON.stringify(p.steps) : null,
        Array.isArray(p.acs) ? JSON.stringify(p.acs) : null,
        p.context && typeof p.context === 'object' ? JSON.stringify(p.context) : null,
        evt.ts,
        id,
      );
      break;
    }

    case 'task.gated': {
      const report = p.report as GateReport | undefined;
      if (!report) return;
      db.prepare(
        `INSERT OR REPLACE INTO gates(id, task_id, head_sha, base_ref, passed, report_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        report.id,
        report.taskId ?? evt.taskId ?? null,
        report.headSha,
        report.baseRef,
        report.passed ? 1 : 0,
        JSON.stringify(report),
        report.createdAt,
      );
      const taskId = report.taskId ?? evt.taskId;
      if (taskId) {
        // Only promote status to 'gated' when task is already actively being implemented;
        // never let a passing gate bypass 'draft' / 'ready' / 'open' workflow states.
        const existingRow = db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId) as
          { status: string } | undefined;
        const canPromoteToGated =
          report.passed &&
          existingRow &&
          ['claimed', 'in_progress', 'rework', 'gated'].includes(existingRow.status);
        const nextStatus = canPromoteToGated ? 'gated' : undefined;
        db.prepare(
          `UPDATE tasks SET
             last_gate_sha = ?,
             last_gate_passed = ?,
             head_sha = ?,
             status = COALESCE(?, status),
             updated_at = ?
           WHERE id = ?`,
        ).run(
          report.headSha,
          report.passed ? 1 : 0,
          report.headSha,
          nextStatus ?? null,
          evt.ts,
          taskId,
        );
      }
      break;
    }

    case 'task.submitted': {
      const id = String(evt.taskId ?? '');
      if (!id) return;
      db.prepare(
        `UPDATE tasks SET
           status = ?,
           head_sha = COALESCE(?, head_sha),
           direct_push = ?,
           updated_at = ?
         WHERE id = ?`,
      ).run(
        String(p.status ?? 'reviewing'),
        typeof p.headSha === 'string' ? p.headSha : null,
        p.directPush ? 1 : 0,
        evt.ts,
        id,
      );
      break;
    }

    case 'task.verdict': {
      const v = p.verdict as VerdictRecord | undefined;
      if (!v) return;
      db.prepare(
        `INSERT OR REPLACE INTO verdicts(
          id, task_id, kind, decision, actor, role, model_family,
          head_sha, round, summary, findings_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        v.id,
        v.taskId,
        v.kind,
        v.decision,
        v.actor,
        v.role,
        v.modelFamily,
        v.headSha,
        v.round,
        v.summary,
        JSON.stringify(v.findings),
        v.createdAt,
      );
      const nextStatus = typeof p.nextStatus === 'string' ? p.nextStatus : undefined;
      const rejectInc = v.decision === 'reject' ? 1 : 0;
      db.prepare(
        `UPDATE tasks SET
           status = COALESCE(?, status),
           reject_count = reject_count + ?,
           last_gate_passed = CASE WHEN ? = 1 THEN 0 ELSE last_gate_passed END,
           updated_at = ?
         WHERE id = ?`,
      ).run(nextStatus ?? null, rejectInc, rejectInc, evt.ts, v.taskId);
      break;
    }

    case 'task.transitioned': {
      const id = String(evt.taskId ?? '');
      if (!id || typeof p.status !== 'string') return;
      db.prepare(
        `UPDATE tasks SET
           status = ?,
           head_sha = COALESCE(?, head_sha),
           updated_at = ?
         WHERE id = ?`,
      ).run(p.status, typeof p.headSha === 'string' ? p.headSha : null, evt.ts, id);
      break;
    }

    case 'task.archived': {
      const id = String(evt.taskId ?? '');
      if (!id) return;
      db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(
        'archived',
        evt.ts,
        id,
      );
      break;
    }

    case 'memory.session': {
      const s = p.session as SessionMemory | undefined;
      if (!s) return;
      if (s.topicKey) {
        db.prepare(
          'UPDATE sessions SET superseded_by = ? WHERE topic_key = ? AND superseded_by IS NULL',
        ).run(s.id, s.topicKey);
      }
      db.prepare(
        `INSERT OR REPLACE INTO sessions(
          id, actor, branch, task_id, topic_key, summary,
          decisions_json, open_loops_json, next_step, superseded_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        s.id,
        s.actor,
        s.branch,
        s.taskId ?? null,
        s.topicKey ?? null,
        s.summary,
        JSON.stringify(s.decisions),
        JSON.stringify(s.openLoops),
        s.nextStep,
        s.supersededBy ?? null,
        s.createdAt,
      );
      db.prepare('DELETE FROM sessions_fts WHERE id = ?').run(s.id);
      db.prepare(
        `INSERT INTO sessions_fts(id, actor, branch, topic_key, summary, decisions, open_loops, next_step)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        s.id,
        s.actor,
        s.branch,
        s.topicKey ?? '',
        s.summary,
        s.decisions.join(' '),
        s.openLoops.join(' '),
        s.nextStep,
      );
      break;
    }

    case 'memory.state': {
      const topicKey = String(p.topicKey ?? '');
      const value = String(p.value ?? '');
      if (!topicKey) return;
      // Bi-temporal succession (Graphiti-inspired): close prior validity window, open new one
      db.prepare(
        'UPDATE memory_state_history SET valid_until = ? WHERE topic_key = ? AND valid_until IS NULL',
      ).run(evt.ts, topicKey);
      db.prepare(
        `INSERT INTO memory_state_history(topic_key, value, actor, event_id, valid_from, valid_until)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      ).run(topicKey, value, evt.actor, evt.eventId, evt.ts);
      db.prepare(
        `INSERT OR REPLACE INTO memory_state(topic_key, value, actor, event_id, valid_from, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(topicKey, value, evt.actor, evt.eventId, evt.ts, evt.ts);
      break;
    }

    case 'memory.lesson': {
      const l = p.lesson as LessonRecord | undefined;
      if (!l) return;
      if (l.topicKey) {
        db.prepare(
          'UPDATE lessons SET superseded_by = ? WHERE topic_key = ? AND superseded_by IS NULL',
        ).run(l.id, l.topicKey);
      }
      db.prepare(
        `INSERT OR REPLACE INTO lessons(
          id, topic_key, path_globs_json, error_fingerprint, trigger_text,
          rule_text, fix_pattern, scope, hit_count, last_hit_at, superseded_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        l.id,
        l.topicKey ?? null,
        JSON.stringify(l.pathGlobs),
        l.errorFingerprint ?? null,
        l.trigger,
        l.rule,
        l.fixPattern,
        l.scope,
        l.hitCount,
        l.lastHitAt ?? null,
        l.supersededBy ?? null,
        l.createdAt,
      );
      db.prepare('DELETE FROM lessons_fts WHERE id = ?').run(l.id);
      db.prepare(
        `INSERT INTO lessons_fts(id, topic_key, trigger_text, rule_text, fix_pattern)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(l.id, l.topicKey ?? '', l.trigger, l.rule, l.fixPattern);
      break;
    }

    case 'memory.lesson_hit': {
      const id = String(p.lessonId ?? '');
      if (!id) return;
      db.prepare('UPDATE lessons SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?').run(
        evt.ts,
        id,
      );
      break;
    }

    case 'memory.superseded': {
      const targetType = String(p.targetType ?? '');
      const id = String(p.id ?? '');
      const by = String(p.by ?? 'compacted');
      if (targetType === 'lesson' && id) {
        db.prepare('UPDATE lessons SET superseded_by = ? WHERE id = ?').run(by, id);
      } else if (targetType === 'session' && id) {
        db.prepare('UPDATE sessions SET superseded_by = ? WHERE id = ?').run(by, id);
      }
      break;
    }
  }
}

const STREAM_HEAD_BYTES = 512;

export function getStreamLockPath(streamPath: string): string {
  return `${streamPath}.lock`;
}

export function computeStreamHeadSha(
  streamPath: string,
  maxBytes = STREAM_HEAD_BYTES,
): { sha: string; bytes: number } {
  if (!fs.existsSync(streamPath) || maxBytes <= 0) return { sha: '', bytes: 0 };
  const fd = fs.openSync(streamPath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return { sha: sha256(buf.subarray(0, bytesRead)), bytes: bytesRead };
  } finally {
    fs.closeSync(fd);
  }
}

export function recordStreamSyncMeta(db: DatabaseSync, streamPath: string): void {
  try {
    const st = fs.statSync(streamPath);
    const head = computeStreamHeadSha(streamPath, STREAM_HEAD_BYTES);
    setMeta(db, 'stream_size', String(st.size));
    setMeta(db, 'stream_offset', String(st.size));
    setMeta(db, 'stream_mtime', String(st.mtimeMs));
    setMeta(db, 'stream_head_sha', head.sha);
    setMeta(db, 'stream_head_len', String(head.bytes));
  } catch {
    // Non-fatal
  }
}

export function appendEvent(
  db: DatabaseSync,
  streamPath: string,
  syncMode: SyncMode,
  input: AppendEventInput,
): StreamEvent {
  const evt: StreamEvent = {
    eventId: eventId(),
    ts: nowIso(),
    type: input.type,
    taskId: input.taskId,
    actor: input.actor,
    role: input.role ?? 'implementer',
    payload: input.payload,
  };

  withTransaction(db, () => {
    applyEventToDb(db, evt);
  });

  if (syncMode === 'git') {
    fs.mkdirSync(path.dirname(streamPath), { recursive: true });
    withFileLock(getStreamLockPath(streamPath), () => {
      const prevSize = fs.existsSync(streamPath) ? fs.statSync(streamPath).size : 0;
      const recordedOffset = Number.parseInt(getMeta(db, 'stream_offset') ?? '-1', 10);
      fs.appendFileSync(streamPath, JSON.stringify(evt) + '\n', 'utf8');
      // Only advance stream_offset directly if no concurrent writer appended bytes before us
      if (recordedOffset === prevSize || prevSize === 0) {
        recordStreamSyncMeta(db, streamPath);
      }
    });
  }

  return evt;
}

/**
 * Ultra-fast (<0.2ms when unchanged) incremental replay of stream.jsonl into SQLite.
 * Uses byte-offset tail reads for append-only growth and automatically falls back to full replay
 * after compaction, git pull rewrites, or `--force`.
 */
export function ensureSynced(
  db: DatabaseSync,
  streamPath: string,
  force = false,
): { replayed: number; skipped: boolean; mode?: 'skipped' | 'incremental' | 'full' } {
  if (!fs.existsSync(streamPath)) {
    return { replayed: 0, skipped: true, mode: 'skipped' };
  }
  const st = fs.statSync(streamPath);
  const prevOffset = Number.parseInt(
    getMeta(db, 'stream_offset') ?? getMeta(db, 'stream_size') ?? '-1',
    10,
  );
  const prevMtime = getMeta(db, 'stream_mtime');
  const prevHeadSha = getMeta(db, 'stream_head_sha') ?? '';
  const prevHeadLen = Number.parseInt(getMeta(db, 'stream_head_len') ?? '0', 10);

  if (!force && prevOffset === st.size && prevMtime === String(st.mtimeMs)) {
    return { replayed: 0, skipped: true, mode: 'skipped' };
  }

  const checkHead =
    prevHeadLen > 0 ? computeStreamHeadSha(streamPath, prevHeadLen) : { sha: '', bytes: 0 };
  const canTail =
    !force &&
    prevOffset > 0 &&
    st.size > prevOffset &&
    prevHeadLen > 0 &&
    prevHeadSha.length > 0 &&
    checkHead.bytes === prevHeadLen &&
    checkHead.sha === prevHeadSha;

  const headNow = computeStreamHeadSha(streamPath, STREAM_HEAD_BYTES);

  let raw = '';
  let syncMode: 'incremental' | 'full' = 'full';

  if (canTail) {
    const deltaBytes = st.size - prevOffset;
    const buf = Buffer.alloc(deltaBytes);
    const fd = fs.openSync(streamPath, 'r');
    try {
      const readLen = fs.readSync(fd, buf, 0, deltaBytes, prevOffset);
      raw = buf.subarray(0, readLen).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    syncMode = 'incremental';
  } else {
    raw = fs.readFileSync(streamPath, 'utf8');
  }

  const parsedEvents: StreamEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const res = StreamEventSchema.safeParse(JSON.parse(line));
      if (res.success) parsedEvents.push(res.data);
    } catch {
      // Skip malformed line without crashing
    }
  }

  parsedEvents.sort((a, b) => {
    const t = a.ts.localeCompare(b.ts);
    return t !== 0 ? t : a.eventId.localeCompare(b.eventId);
  });

  let replayed = 0;
  withTransaction(db, () => {
    for (const evt of parsedEvents) {
      const exists = db.prepare('SELECT 1 FROM events WHERE event_id = ?').get(evt.eventId);
      if (!exists) {
        applyEventToDb(db, evt);
        replayed += 1;
      }
    }
    setMeta(db, 'stream_size', String(st.size));
    setMeta(db, 'stream_offset', String(st.size));
    setMeta(db, 'stream_mtime', String(st.mtimeMs));
    setMeta(db, 'stream_head_sha', headNow.sha);
    setMeta(db, 'stream_head_len', String(headNow.bytes));
  });

  return { replayed, skipped: false, mode: syncMode };
}

export function rowToTask(row: Record<string, unknown>): TaskRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    rigor: String(row.rigor) as Rigor,
    status: String(row.status) as TaskStatus,
    domain: row.domain ? String(row.domain) : null,
    branch: row.branch ? String(row.branch) : null,
    worktreePath: row.worktree_path ? String(row.worktree_path) : null,
    baseSha: row.base_sha ? String(row.base_sha) : null,
    headSha: row.head_sha ? String(row.head_sha) : null,
    specPath: row.spec_path ? String(row.spec_path) : null,
    specHash: row.spec_hash ? String(row.spec_hash) : null,
    allowGlobs: JSON.parse(String(row.allow_globs_json ?? '[]')) as string[],
    denyGlobs: JSON.parse(String(row.deny_globs_json ?? '[]')) as string[],
    strictBoundary: Boolean(row.strict_boundary),
    allowRules: JSON.parse(String(row.allow_rules_json ?? '[]')) as string[],
    dependsOn: JSON.parse(String(row.depends_on_json ?? '[]')) as string[],
    steps: JSON.parse(String(row.steps_json ?? '[]')) as TaskStep[],
    acs: JSON.parse(String(row.acs_json ?? '[]')) as AcceptanceCriterion[],
    context: {
      common: [],
      implement: [],
      review: [],
      debug: [],
      ...(JSON.parse(String(row.context_json ?? '{}')) as Partial<RoleContextManifest>),
    },
    assignee: row.assignee ? String(row.assignee) : null,
    assigneeModel: row.assignee_model ? (String(row.assignee_model) as ModelFamily) : null,
    claimExpiresAt: row.claim_expires_at ? String(row.claim_expires_at) : null,
    lastHeartbeatAt: row.last_heartbeat_at ? String(row.last_heartbeat_at) : null,
    lastImplementer: row.last_implementer ? String(row.last_implementer) : null,
    lastImplementerModel: row.last_implementer_model
      ? (String(row.last_implementer_model) as ModelFamily)
      : null,
    rejectCount: Number(row.reject_count ?? 0),
    directPush: Boolean(row.direct_push),
    lastGateSha: row.last_gate_sha ? String(row.last_gate_sha) : null,
    lastGatePassed: Boolean(row.last_gate_passed),
    ...(row.integrated == null ? {} : { integrated: Boolean(row.integrated) }),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

// Old archives may lack explicit integration evidence. Keep that distinct from false.
const taskProjection = `SELECT tasks.*, CASE WHEN status='archived' THEN
  (SELECT json_extract(payload_json, '$.integrated') FROM events
   WHERE task_id=tasks.id AND type IN ('task.archived','task.transitioned','task.created')
   ORDER BY rowid DESC LIMIT 1) END AS integrated FROM tasks`;

export function getTaskById(db: DatabaseSync, id: string): TaskRecord | null {
  const row = db.prepare(`${taskProjection} WHERE id = ?`).get(id) as
    Record<string, unknown> | undefined;
  return row ? rowToTask(row) : null;
}

export function listAllTasks(db: DatabaseSync): TaskRecord[] {
  const rows = db.prepare(`${taskProjection} ORDER BY updated_at DESC`).all() as Record<
    string,
    unknown
  >[];
  return rows.map(rowToTask);
}
