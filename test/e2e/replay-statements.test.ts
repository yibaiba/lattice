import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs';
import { expect, it, vi } from 'vitest';
import { claimTask, ensureSynced, getMeta, getTaskById, inspectStream } from '@lattice/core';
import { actor, useRepo } from './flow-fixture.js';

const use = useRepo();

function stateLine(id: number, value = '值-' + id) {
  return (
    JSON.stringify({
      eventId: 'state-' + id,
      type: 'memory.state',
      actor,
      ts: new Date(Date.UTC(2026, 0, 1, 0, 0, id)).toISOString(),
      payload: { topicKey: 'topic', value },
    }) + '\n'
  );
}

it('prepares each projection statement once per pass and rebinds every event', () => {
  const { db, paths } = use();
  const file = paths.streamPath;
  const prepare = vi.spyOn(db, 'prepare');
  const count = (prefix: string) =>
    prepare.mock.calls.filter(([sql]) => sql.startsWith(prefix)).length;
  try {
    fs.writeFileSync(file, Array.from({ length: 50 }, (_, i) => stateLine(i)).join(''));
    expect(ensureSynced(db, file, true).replayed).toBe(50);
    expect(count('INSERT OR IGNORE INTO events')).toBe(1);
    expect(count('INSERT INTO memory_state_history')).toBe(1);
    fs.appendFileSync(file, stateLine(49) + stateLine(50) + stateLine(51));
    expect(ensureSynced(db, file)).toMatchObject({ mode: 'incremental', replayed: 2 });
    expect(count('INSERT OR IGNORE INTO events')).toBe(2);
    expect(count('INSERT INTO memory_state_history')).toBe(2);
    expect(db.prepare('SELECT value FROM memory_state').get()?.value).toBe('值-51');
    expect(inspectStream(db, file).replayed).toBe(52);
    expect(inspectStream(db, file, { local: true, rebuild: true }).replayed).toBe(52);
    expect(count('INSERT INTO memory_state_history')).toBe(3);
    expect(inspectStream(db, file).replayed).toBe(52);
  } finally {
    prepare.mockRestore();
  }
});

it('validates before clearing, rolls back a real write failure, and retries with fresh statements', () => {
  const { db, paths } = use();
  const file = paths.streamPath;
  fs.writeFileSync(file, stateLine(1));
  ensureSynced(db, file, true);
  const digest = getMeta(db, 'stream_digest');
  const stages: unknown[] = [];
  const trace = channel('lattice.store.rebuild');
  const capture = (stage: unknown) => stages.push(stage);
  trace.subscribe(capture);
  try {
    fs.appendFileSync(file, stateLine(1, 'conflict'));
    expect(() => ensureSynced(db, file, true)).toThrow(/line 2 byte/);
    expect(stages).toEqual(['validate']);
    fs.writeFileSync(file, stateLine(2) + stateLine(3));
    db.exec(`CREATE TEMP TRIGGER fail_replay BEFORE INSERT ON memory_state
      WHEN NEW.event_id='state-3' BEGIN SELECT RAISE(ABORT, 'projection failed'); END`);
    expect(() => ensureSynced(db, file, true)).toThrow(/line 2 byte/);
    expect(stages.slice(1)).toEqual(['validate', 'reset', 'replay']);
    expect(db.prepare('SELECT event_id FROM events').all()).toEqual([{ event_id: 'state-1' }]);
    expect(getMeta(db, 'stream_digest')).toBe(digest);
    db.exec('DROP TRIGGER fail_replay');
    expect(ensureSynced(db, file, true).replayed).toBe(2);
    expect(stages.slice(-4)).toEqual(['validate', 'reset', 'replay', 'restore']);
    expect(inspectStream(db, file).replayed).toBe(2);
  } finally {
    trace.unsubscribe(capture);
  }
});

it('keeps the renewed heartbeat and lease expiry across repeated rebuilds', () => {
  const { db, paths, config, create } = use();
  create('A');
  const task = claimTask(db, paths, config, { taskId: 'A', actor }).task;
  const heartbeat = task.claimExpiresAt!;
  const expiry = new Date(
    Date.parse(heartbeat) + config.budget.defaultClaimTtlSec * 1000,
  ).toISOString();
  db.prepare('UPDATE tasks SET last_heartbeat_at=?, claim_expires_at=? WHERE id=?').run(
    heartbeat,
    expiry,
    task.id,
  );
  for (let pass = 0; pass < 2; pass++) {
    ensureSynced(db, paths.streamPath, true);
    expect(getTaskById(db, task.id)).toMatchObject({
      leaseId: task.leaseId,
      lastHeartbeatAt: heartbeat,
      claimExpiresAt: expiry,
    });
  }
});

it('reports invalid UTF-8 at the original byte offset and discards the incremental batch', () => {
  const { db, paths } = use();
  const file = paths.streamPath;
  fs.writeFileSync(file, stateLine(1));
  ensureSynced(db, file, true);
  const valid = stateLine(1) + stateLine(2);
  const partialCharacter = Buffer.from([0xe4, 0xb8]);
  fs.appendFileSync(file, Buffer.concat([Buffer.from(stateLine(2)), partialCharacter]));
  expect(() => ensureSynced(db, file)).toThrow('line 3 byte ' + Buffer.byteLength(valid));
  expect(db.prepare('SELECT value FROM memory_state').get()?.value).toBe('值-1');
  fs.writeFileSync(file, valid + stateLine(3));
  expect(ensureSynced(db, file)).toMatchObject({ mode: 'incremental', replayed: 2 });
  expect(inspectStream(db, file).replayed).toBe(3);
});
