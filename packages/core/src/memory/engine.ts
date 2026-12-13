import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { type LatticeConfig, type LessonRecord, type SessionMemory } from '../schema/index.js';
import { checkStaleSpecs, indexLivingSpecs } from '../specs/index.js';
import { appendEvent, setMeta } from '../store/index.js';
import {
  appendGlobalLesson,
  getCurrentBranch,
  matchGlobList,
  nowIso,
  readGlobalLessons,
  shortId,
  type RepoPaths,
} from '../util/index.js';

export interface SaveSessionInput {
  actor: string;
  branch?: string;
  taskId?: string;
  topicKey?: string;
  summary: string;
  decisions?: string[];
  openLoops?: string[];
  nextStep?: string;
}

export function saveSessionMemory(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  input: SaveSessionInput,
): SessionMemory {
  const session: SessionMemory = {
    id: shortId('ses'),
    actor: input.actor,
    branch: input.branch ?? (paths.isGitRepo ? getCurrentBranch(paths.worktreeRoot) : ''),
    taskId: input.taskId,
    topicKey: input.topicKey,
    summary: input.summary.trim(),
    decisions: input.decisions ?? [],
    openLoops: input.openLoops ?? [],
    nextStep: input.nextStep ?? '',
    createdAt: nowIso(),
  };

  appendEvent(db, paths.streamPath, config.syncMode, {
    type: 'memory.session',
    taskId: session.taskId,
    actor: session.actor,
    role: 'implementer',
    payload: { session },
  });

  return session;
}

export function saveStateFact(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  topicKey: string,
  value: string,
  actor: string,
): void {
  appendEvent(db, paths.streamPath, config.syncMode, {
    type: 'memory.state',
    actor,
    role: 'implementer',
    payload: { topicKey, value },
  });
}

export interface SaveLessonInput {
  actor: string;
  topicKey?: string;
  pathGlobs?: string[];
  errorFingerprint?: string;
  trigger: string;
  rule: string;
  fixPattern?: string;
  scope?: 'repo' | 'global';
}

export function saveLesson(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  input: SaveLessonInput,
): LessonRecord {
  const lesson: LessonRecord = {
    id: shortId('lsn'),
    topicKey: input.topicKey,
    pathGlobs: input.pathGlobs && input.pathGlobs.length > 0 ? input.pathGlobs : ['**/*'],
    errorFingerprint: input.errorFingerprint,
    trigger: input.trigger.trim(),
    rule: input.rule.trim(),
    fixPattern: input.fixPattern?.trim() ?? '',
    scope: input.scope ?? 'repo',
    hitCount: 0,
    createdAt: nowIso(),
  };

  if (lesson.scope === 'global') {
    appendGlobalLesson(lesson);
  } else {
    appendEvent(db, paths.streamPath, config.syncMode, {
      type: 'memory.lesson',
      actor: input.actor,
      role: 'implementer',
      payload: { lesson },
    });
  }

  return lesson;
}

export function recallRecentSessions(
  db: DatabaseSync,
  opts: { actor?: string; branch?: string; taskId?: string; limit?: number },
): SessionMemory[] {
  const limit = opts.limit ?? 2;

  const queryWith = (where: string, params: (string | number)[]): SessionMemory[] => {
    const rows = db
      .prepare(
        `SELECT * FROM sessions WHERE superseded_by IS NULL AND ${where} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      actor: String(r.actor),
      branch: String(r.branch),
      taskId: r.task_id ? String(r.task_id) : undefined,
      topicKey: r.topic_key ? String(r.topic_key) : undefined,
      summary: String(r.summary),
      decisions: JSON.parse(String(r.decisions_json ?? '[]')) as string[],
      openLoops: JSON.parse(String(r.open_loops_json ?? '[]')) as string[],
      nextStep: String(r.next_step ?? ''),
      createdAt: String(r.created_at),
      supersededBy: r.superseded_by ? String(r.superseded_by) : undefined,
    }));
  };

  if (opts.taskId) {
    const byTask = queryWith('task_id = ?', [opts.taskId]);
    if (byTask.length > 0) return byTask;
  }
  if (opts.branch && opts.branch !== 'main' && opts.branch !== 'master') {
    const byBranch = queryWith('branch = ?', [opts.branch]);
    if (byBranch.length > 0) return byBranch;
  }
  if (opts.actor) {
    const byActor = queryWith('actor = ?', [opts.actor]);
    if (byActor.length > 0) return byActor;
  }
  return queryWith('1 = 1', []);
}

export function matchVaccines(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  query: { relPath?: string; errorFingerprint?: string; maxItems?: number; maxBytes?: number },
  recordHit = true,
): LessonRecord[] {
  const rows = db
    .prepare(
      'SELECT * FROM lessons WHERE superseded_by IS NULL ORDER BY hit_count DESC, created_at DESC',
    )
    .all() as Array<Record<string, unknown>>;

  const repoLessons: LessonRecord[] = rows.map((r) => ({
    id: String(r.id),
    topicKey: r.topic_key ? String(r.topic_key) : undefined,
    pathGlobs: JSON.parse(String(r.path_globs_json ?? '["**/*"]')) as string[],
    errorFingerprint: r.error_fingerprint ? String(r.error_fingerprint) : undefined,
    trigger: String(r.trigger_text),
    rule: String(r.rule_text),
    fixPattern: String(r.fix_pattern ?? ''),
    scope: (String(r.scope) === 'global' ? 'global' : 'repo') as 'repo' | 'global',
    hitCount: Number(r.hit_count ?? 0),
    lastHitAt: r.last_hit_at ? String(r.last_hit_at) : undefined,
    createdAt: String(r.created_at),
  }));

  const combined = [...repoLessons, ...readGlobalLessons()];
  const matched: LessonRecord[] = [];
  const maxItems = query.maxItems ?? 2;
  const maxBytes = query.maxBytes ?? config.budget.maxVaccineInjectBytes;
  let usedBytes = 0;

  for (const l of combined) {
    if (matched.length >= maxItems) break;
    const fpHit =
      Boolean(query.errorFingerprint) &&
      Boolean(l.errorFingerprint) &&
      l.errorFingerprint === query.errorFingerprint;
    const pathHit = Boolean(query.relPath) && matchGlobList(query.relPath!, l.pathGlobs);
    if (!fpHit && !pathHit) continue;

    const lineBytes = Buffer.byteLength(`${l.rule} ${l.fixPattern}`, 'utf8');
    if (usedBytes + lineBytes > maxBytes && matched.length > 0) break;
    usedBytes += lineBytes;
    matched.push(l);

    if (recordHit && l.scope === 'repo') {
      db.prepare('UPDATE lessons SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?').run(
        nowIso(),
        l.id,
      );
    }
  }

  return matched;
}

export interface MemorySearchHit {
  source: 'session' | 'lesson' | 'spec' | 'state';
  id: string;
  title: string;
  snippet: string;
}

function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .replace(/["'*():^-]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"`).join(' OR ');
}

export function searchMemory(
  db: DatabaseSync,
  paths: RepoPaths,
  query: string,
  limit = 10,
): MemorySearchHit[] {
  indexLivingSpecs(db, paths);
  const ftsQuery = sanitizeFtsQuery(query);
  if (!ftsQuery) return [];

  const hits: MemorySearchHit[] = [];

  try {
    const sessRows = db
      .prepare(
        `SELECT s.id, s.summary, s.next_step, s.branch
         FROM sessions_fts f
         JOIN sessions s ON s.id = f.id
         WHERE sessions_fts MATCH ? AND s.superseded_by IS NULL
         LIMIT ?`,
      )
      .all(ftsQuery, limit) as Array<Record<string, unknown>>;
    for (const r of sessRows) {
      hits.push({
        source: 'session',
        id: String(r.id),
        title: `session(${String(r.branch || 'main')})`,
        snippet: `${String(r.summary)}${r.next_step ? ` -> Next: ${String(r.next_step)}` : ''}`,
      });
    }
  } catch {
    // Fallback ignored
  }

  try {
    const lessonRows = db
      .prepare(
        `SELECT l.id, l.trigger_text, l.rule_text, l.fix_pattern
         FROM lessons_fts f
         JOIN lessons l ON l.id = f.id
         WHERE lessons_fts MATCH ? AND l.superseded_by IS NULL
         LIMIT ?`,
      )
      .all(ftsQuery, limit) as Array<Record<string, unknown>>;
    for (const r of lessonRows) {
      hits.push({
        source: 'lesson',
        id: String(r.id),
        title: String(r.trigger_text),
        snippet: `${String(r.rule_text)}${r.fix_pattern ? ` | Fix: ${String(r.fix_pattern)}` : ''}`,
      });
    }
  } catch {
    // Ignore
  }

  try {
    const specRows = db
      .prepare(
        `SELECT rel_path, domain, snippet(specs_fts, 2, '[', ']', '...', 16) AS snip
         FROM specs_fts
         WHERE specs_fts MATCH ?
         LIMIT ?`,
      )
      .all(ftsQuery, limit) as Array<Record<string, unknown>>;
    for (const r of specRows) {
      hits.push({
        source: 'spec',
        id: String(r.rel_path),
        title: `spec:${String(r.domain)}`,
        snippet: String(r.snip ?? ''),
      });
    }
  } catch {
    // Ignore
  }

  // Also search current-state key/value facts
  const like = `%${query.trim()}%`;
  const stateRows = db
    .prepare(
      'SELECT topic_key, value FROM memory_state WHERE topic_key LIKE ? OR value LIKE ? LIMIT ?',
    )
    .all(like, like, limit) as Array<{ topic_key: string; value: string }>;
  for (const r of stateRows) {
    hits.push({
      source: 'state',
      id: r.topic_key,
      title: `state:${r.topic_key}`,
      snippet: r.value,
    });
  }

  return hits.slice(0, limit);
}

export interface CompactMemoryReport {
  supersededSessionsPruned: number;
  zombieLessonsArchived: number;
  staleSpecsFound: number;
  streamEventsBefore: number;
  streamEventsAfter: number;
}

/**
 * Zero-token AutoDream consolidation (directly addresses Trellis #371):
 * - Prunes superseded sessions & completed task noise
 * - Flags/archives 0-hit lessons whose target paths no longer exist in repo
 * - Rewrites stream.jsonl cleanly so git storage never bloats linearly
 */
export function compactMemory(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
): CompactMemoryReport {
  const supersededSessions = db
    .prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE superseded_by IS NOT NULL')
    .get() as { cnt: number };

  // Find lessons with 0 hits whose explicit non-wildcard file targets no longer exist
  const zeroHitLessons = db
    .prepare(
      'SELECT id, path_globs_json FROM lessons WHERE superseded_by IS NULL AND hit_count = 0',
    )
    .all() as Array<{ id: string; path_globs_json: string }>;

  let zombieLessonsArchived = 0;
  for (const l of zeroHitLessons) {
    const globs = JSON.parse(l.path_globs_json) as string[];
    const concretePaths = globs.filter((g) => !g.includes('*') && !g.startsWith('!'));
    if (concretePaths.length > 0) {
      const anyExists = concretePaths.some((p) => fs.existsSync(path.join(paths.worktreeRoot, p)));
      if (!anyExists) {
        db.prepare('UPDATE lessons SET superseded_by = ? WHERE id = ?').run(
          'compacted-missing-path',
          l.id,
        );
        zombieLessonsArchived += 1;
      }
    }
  }

  db.prepare('DELETE FROM sessions WHERE superseded_by IS NOT NULL').run();
  db.prepare('DELETE FROM sessions_fts WHERE id NOT IN (SELECT id FROM sessions)').run();

  const staleSpecs = checkStaleSpecs(db, paths).filter((s) => s.stale);

  let streamBefore = 0;
  let streamAfter = 0;
  if (config.syncMode === 'git' && fs.existsSync(paths.streamPath)) {
    const rawLines = fs
      .readFileSync(paths.streamPath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    streamBefore = rawLines.length;

    const liveSessionIds = new Set(
      (
        db.prepare('SELECT id FROM sessions WHERE superseded_by IS NULL').all() as Array<{
          id: string;
        }>
      ).map((r) => r.id),
    );
    const liveLessonIds = new Set(
      (
        db.prepare('SELECT id FROM lessons WHERE superseded_by IS NULL').all() as Array<{
          id: string;
        }>
      ).map((r) => r.id),
    );

    const kept: string[] = [];
    for (const line of rawLines) {
      try {
        const evt = JSON.parse(line) as { type?: string; payload?: Record<string, unknown> };
        if (evt.type === 'memory.session') {
          const sid = (evt.payload?.session as { id?: string } | undefined)?.id;
          if (sid && !liveSessionIds.has(sid)) continue;
        }
        if (evt.type === 'memory.lesson') {
          const lid = (evt.payload?.lesson as { id?: string } | undefined)?.id;
          if (lid && !liveLessonIds.has(lid)) continue;
        }
        kept.push(line);
      } catch {
        // Drop corrupted lines
      }
    }
    streamAfter = kept.length;
    const tmp = `${paths.streamPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, kept.length > 0 ? kept.join('\n') + '\n' : '', 'utf8');
    fs.renameSync(tmp, paths.streamPath);
    const st = fs.statSync(paths.streamPath);
    setMeta(db, 'stream_size', String(st.size));
    setMeta(db, 'stream_mtime', String(st.mtimeMs));
  }

  return {
    supersededSessionsPruned: supersededSessions.cnt,
    zombieLessonsArchived,
    staleSpecsFound: staleSpecs.length,
    streamEventsBefore: streamBefore,
    streamEventsAfter: streamAfter,
  };
}
