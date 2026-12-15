import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { StreamEventSchema, type StreamEvent, type SyncMode } from '../schema/index.js';
import { withFileLock } from '../util/file-lock.js';
import { sha256 } from '../util/hash.js';
import { eventId, nowIso } from '../util/id.js';
import { getMeta, setMeta, withTransaction, openStateDb } from './db.js';
import { fromRow, projections, rebuild, replay } from './replay.js';
import { applyEventToDb, type AppendEventInput } from './stream.js';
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

const active = new WeakSet<DatabaseSync>();
const skip = { replayed: 0, skipped: true, mode: 'skipped' as const };
function bytes(file: string) {
  return fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
}
function unchanged(db: DatabaseSync, file: string) {
  const st = fs.statSync(file, { throwIfNoEntry: false });
  // Check publication and cursor in a single SQLite snapshot, including on the Hook path.
  return !!db
    .prepare(
      `SELECT 1 WHERE
    NOT EXISTS (SELECT 1 FROM event_outbox)
    AND EXISTS (SELECT 1 FROM meta WHERE key='stream_digest')
    AND (SELECT value FROM meta WHERE key='stream_offset')=?
    AND (SELECT value FROM meta WHERE key='stream_mtime')=?
    AND (SELECT value FROM meta WHERE key='stream_ctime')=?`,
    )
    .get(String(st?.size ?? 0), String(st?.mtimeMs ?? 0), String(st?.ctimeMs ?? 0));
}
export function recordStreamSyncMeta(db: DatabaseSync, file: string, data = bytes(file)) {
  const st = fs.statSync(file, { throwIfNoEntry: false });
  setMeta(db, 'stream_offset', String(data.length));
  setMeta(db, 'stream_size', String(data.length));
  setMeta(db, 'stream_mtime', String(st?.mtimeMs ?? 0));
  setMeta(db, 'stream_ctime', String(st?.ctimeMs ?? 0));
  setMeta(db, 'stream_digest', sha256(data));
}
function pending(db: DatabaseSync) {
  return !!db.prepare('SELECT 1 FROM event_outbox LIMIT 1').get();
}
function publish(db: DatabaseSync, file: string) {
  if (!pending(db)) return;
  const data = bytes(file);
  const offset = Number(getMeta(db, 'stream_offset') ?? 0);
  const prefix = data.subarray(0, offset);
  const tail = data.subarray(offset);
  const lines = db.prepare('SELECT event_json FROM event_outbox ORDER BY rowid').all();
  const batch = Buffer.from(
    (prefix.length && prefix.at(-1) !== 10 ? '\n' : '') +
      lines.map((r) => r.event_json).join('\n') +
      '\n',
  );
  if (
    sha256(prefix) !== getMeta(db, 'stream_digest') ||
    !batch.subarray(0, tail.length).equals(tail)
  )
    throw new Error(
      'Unpublished events conflict with ' + file + '. Restore its original prefix before sync.',
    );
  if (tail.length < batch.length)
    fs.appendFileSync(file, batch.subarray(tail.length), { flush: true });
  withTransaction(db, () => {
    recordStreamSyncMeta(db, file, Buffer.concat([prefix, batch]));
    db.exec('DELETE FROM event_outbox');
  });
}

export function eventTransaction<T>(
  db: DatabaseSync,
  ctx: { streamPath: string; syncMode: SyncMode },
  fn: () => T,
): T {
  if (active.has(db)) return fn();
  const run = () =>
    withTransaction(db, () => {
      active.add(db);
      try {
        return fn();
      } finally {
        active.delete(db);
      }
    });
  if (ctx.syncMode !== 'git') return run();
  return withFileLock(getStreamLockPath(ctx.streamPath), () => {
    syncLocked(db, ctx.streamPath);
    const result = run();
    publish(db, ctx.streamPath);
    return result;
  });
}

export function appendEvent(
  db: DatabaseSync,
  streamPath: string,
  syncMode: SyncMode,
  input: AppendEventInput,
): StreamEvent {
  return eventTransaction(db, { streamPath, syncMode }, () => {
    if (input.taskId && input.type.startsWith('task.')) {
      if (process.env.LATTICE_ARENA_CANDIDATE)
        throw new Error('Arena candidates cannot update official tasks');
      const lease = input.leaseId ?? process.env.LATTICE_LEASE_ID;
      if (
        lease &&
        !db
          .prepare('SELECT 1 FROM tasks WHERE id=? AND lease_id=? AND claim_expires_at>?')
          .get(input.taskId, lease, nowIso())
      )
        throw new Error('Stale lease for ' + input.taskId);
    }
    const source = getMeta(db, 'event_source') ?? eventId();
    const seq = Number(getMeta(db, 'event_seq')) + 1;
    const previous = input.taskId
      ? db
          .prepare(
            "SELECT event_id FROM events WHERE task_id=? AND type LIKE 'task.%' ORDER BY rowid DESC LIMIT 1",
          )
          .get(input.taskId)
      : null;
    const evt = StreamEventSchema.parse({
      ...input,
      eventId: eventId(),
      ts: nowIso(),
      origin: { source, seq, parent: previous ? String(previous.event_id) : null },
    });
    setMeta(db, 'event_source', source);
    setMeta(db, 'event_seq', String(seq));
    applyEventToDb(db, evt);
    if (syncMode === 'git')
      db.prepare('INSERT INTO event_outbox VALUES(?)').run(JSON.stringify(evt));
    return evt;
  });
}

export function syncLocked(db: DatabaseSync, file: string, force = false) {
  publish(db, file);
  if (!force && unchanged(db, file)) return skip;
  const data = bytes(file);
  const offset = Number(getMeta(db, 'stream_offset') ?? 0);
  const hash = getMeta(db, 'stream_digest');
  if (!force && hash && (offset > data.length || sha256(data.subarray(0, offset)) !== hash))
    throw new Error('Stream history changed. Inspect ' + file + ' and run lt sync --rebuild.');
  if ((force || !hash) && !fs.existsSync(file) && db.prepare('SELECT 1 FROM events LIMIT 1').get())
    throw new Error('Missing event stream: ' + file);
  return withTransaction(db, () => {
    const full = force || !hash;
    const replayed = full ? rebuild(db, file, data) : replay(db, file, { data, offset });
    recordStreamSyncMeta(db, file, data);
    return { replayed, skipped: false, mode: full ? ('full' as const) : ('incremental' as const) };
  });
}
export function ensureSynced(db: DatabaseSync, file: string, force = false) {
  if (!force && unchanged(db, file)) return skip;
  return withFileLock(getStreamLockPath(file), () => syncLocked(db, file, force));
}
export function inspectStream(
  db: DatabaseSync,
  file: string,
  options: { local?: boolean; rebuild?: boolean } = {},
) {
  const local = options.local;
  if (!local && options.rebuild) return ensureSynced(db, file, true);
  return withTransaction(db, () => {
    const data = local
      ? Buffer.from(
          db
            .prepare('SELECT * FROM events ORDER BY rowid')
            .all()
            .map((r) => JSON.stringify(fromRow(r)))
            .join('\n'),
        )
      : bytes(file);
    if (options.rebuild) return { replayed: rebuild(db, file, data), skipped: false };
    if (pending(db)) throw new Error('Pending events. Run lt sync.');
    const shadow = openStateDb(':memory:');
    try {
      const replayed = withTransaction(shadow, () => replay(shadow, file, { data }));
      for (const table of projections) {
        const cols =
          table === 'tasks' ? '*,NULL AS last_heartbeat_at,NULL AS claim_expires_at' : '*';
        const sql = 'SELECT ' + cols + ' FROM ' + table + ' ORDER BY rowid';
        if (!isDeepStrictEqual(db.prepare(sql).all(), shadow.prepare(sql).all()))
          throw new Error('Projection mismatch in ' + table + '. Run lt sync --rebuild.');
      }
      return { replayed, skipped: true };
    } finally {
      shadow.close();
    }
  });
}
