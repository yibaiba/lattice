import { channel } from 'node:diagnostics_channel';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { StreamEventSchema } from '../schema/index.js';
import { openStateDb, withTransaction } from './db.js';
import { applyEventToDb } from './stream.js';

// One cache per pass. Only static projection SQL is keyed here, never event values.
function replayStatements(db: DatabaseSync): Pick<DatabaseSync, 'prepare'> {
  const statements = new Map<string, StatementSync>();
  return {
    prepare(sql) {
      const cached = statements.get(sql);
      if (cached) return cached;
      const statement = db.prepare(sql);
      statements.set(sql, statement);
      return statement;
    },
  };
}

export function fromRow(r: Record<string, unknown>) {
  return StreamEventSchema.parse({
    eventId: r.event_id,
    ts: r.ts,
    type: r.type,
    taskId: r.task_id ?? undefined,
    actor: r.actor,
    role: r.role,
    payload: JSON.parse(String(r.payload_json)),
    origin: JSON.parse(String(r.origin_json)) ?? undefined,
  });
}

function replayLine(raw: string, find: StatementSync, statements: Pick<DatabaseSync, 'prepare'>) {
  if (!raw.trim()) return 0;
  const evt = StreamEventSchema.parse(JSON.parse(raw));
  const old = find.get(evt.eventId);
  if (!old) {
    applyEventToDb(statements, evt);
    return 1;
  }
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(fromRow(old))), evt))
    throw new Error('Duplicate ID with different content');
  return 0;
}

export function replay(db: DatabaseSync, file: string, input: { data: Buffer; offset?: number }) {
  const { data } = input;
  let offset = input.offset ?? 0;
  const statements = replayStatements(db);
  const decoder = new TextDecoder('utf8', { fatal: true });
  let count = 0;
  let line = 1;
  for (let i = 0; i < offset; i++) if (data[i] === 10) line++;
  const find = db.prepare('SELECT * FROM events WHERE event_id=?');
  while (offset < data.length) {
    const end = data.indexOf(10, offset);
    try {
      const raw = decoder.decode(data.subarray(offset, end < 0 ? data.length : end));
      count += replayLine(raw, find, statements);
    } catch (cause) {
      throw new Error(
        'Invalid or conflicting event at ' + file + ' line ' + line + ' byte ' + offset,
        { cause },
      );
    }
    if (end < 0) break;
    offset = end + 1;
    line++;
  }
  return count;
}

export const projections = [
  'events',
  'tasks',
  'gates',
  'verdicts',
  'sessions',
  'sessions_fts',
  'lessons',
  'lessons_fts',
  'memory_state',
  'memory_state_history',
];

export function rebuild(db: DatabaseSync, file: string, data: Buffer) {
  const phase = channel('lattice.store.rebuild');
  phase.publish('validate');
  const shadow = openStateDb(':memory:');
  try {
    withTransaction(shadow, () => replay(shadow, file, { data }));
  } finally {
    shadow.close();
  }
  phase.publish('reset');
  db.exec(
    'CREATE TEMP TABLE saved_ttl AS SELECT id,lease_id,last_heartbeat_at,claim_expires_at FROM tasks WHERE lease_id IS NOT NULL',
  );
  for (const name of projections) db.exec('DELETE FROM ' + name);
  db.exec("DELETE FROM sqlite_sequence WHERE name='memory_state_history'");
  phase.publish('replay');
  const count = replay(db, file, { data });
  phase.publish('restore');
  db.exec(`UPDATE tasks SET last_heartbeat_at=s.last_heartbeat_at, claim_expires_at=s.claim_expires_at FROM saved_ttl s WHERE tasks.id=s.id AND tasks.lease_id=s.lease_id AND tasks.last_heartbeat_at<s.last_heartbeat_at;
 DROP TABLE saved_ttl`);
  return count;
}
