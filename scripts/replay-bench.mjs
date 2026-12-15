import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs';
import { ensureSynced, getTaskById, listAllTasks } from '@lattice/core';

const rounds = 3;
const trace = channel('lattice.store.rebuild');
const phases = ['setup', 'validate', 'reset', 'replay', 'restore'];

// Cover all populated projections in the benchmark fixture. Hashing is outside
// the timed section so verification does not inflate replay cost.
function digest(db) {
  const hash = createHash('sha256');
  for (const table of [
    'events',
    'tasks',
    'sessions',
    'sessions_fts',
    'memory_state',
    'memory_state_history',
  ]) {
    for (const row of db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').iterate()) {
      hash.update(JSON.stringify(row) + '\n');
    }
  }
  return hash.digest('hex');
}

function mark() {
  const { user, system } = process.cpuUsage();
  return { wallMs: performance.now(), cpuMs: (user + system) / 1000 };
}

function elapsed(start, end) {
  return { wallMs: end.wallMs - start.wallMs, cpuMs: end.cpuMs - start.cpuMs };
}

function measurePass(db, file, expected) {
  const marks = [];
  const capture = (phase) => marks.push({ phase, ...mark() });
  trace.subscribe(capture);
  try {
    capture('setup');
    const result = ensureSynced(db, file, true);
    const end = mark();
    assert.equal(result.replayed, expected);
    assert.deepEqual(
      marks.map((m) => m.phase),
      phases,
    );
    const stages = Object.fromEntries(
      marks.map((m, i) => [m.phase, elapsed(m, marks[i + 1] ?? end)]),
    );
    return { ...elapsed(marks[0], end), stages };
  } finally {
    trace.unsubscribe(capture);
  }
}

function measureRebuild(db, file, expected) {
  const projectionSha256 = digest(db);
  const passes = Array.from({ length: rounds }, () => {
    const pass = measurePass(db, file, expected);
    assert.equal(digest(db), projectionSha256, 'Rebuild changed projection data');
    return pass;
  });
  return { projectionSha256, passes };
}

function eventAppender(file) {
  let cursor = 0;
  return function append(count, make) {
    const out = [];
    for (let i = 0; i < count; i++) {
      const id = cursor++;
      out.push(
        JSON.stringify({
          eventId: 'e' + id,
          ts: new Date(1700000000000 + id).toISOString(),
          actor: 'bench',
          ...make(i),
        }) + '\n',
      );
      if (out.length === 1000) {
        fs.appendFileSync(file, out.join(''));
        out.length = 0;
      }
    }
    fs.appendFileSync(file, out.join(''));
  };
}

export function seedEvents(db, file, { seed, activeBench, samples, metric }) {
  const append = eventAppender(file);
  const rebuild = (size) => {
    const result = measureRebuild(db, file, size);
    metric(
      'rebuild-' + size,
      result.passes.map((pass) => pass.wallMs),
      result,
    );
  };
  let tasks = 0;
  for (const size of [100, 1000, 10000]) {
    append(size - tasks, (i) => ({
      type: 'task.created',
      taskId: 'T' + (tasks + i),
      payload: { id: 'T' + (tasks + i), title: 'Test ' + i, rigor: 'L1' },
    }));
    tasks = size;
    metric(
      'sync-to-' + size,
      samples(1, () => ensureSynced(db, file)),
    );
    metric(
      'lookup-' + size,
      samples(100, () => assert.ok(getTaskById(db, 'T' + (seed % size)))),
    );
    metric(
      'list-' + size,
      samples(5, () => assert.equal(listAllTasks(db).length, size)),
    );
  }
  if (activeBench) return;
  rebuild(10000);
  append(10000, (i) => ({
    type: 'memory.session',
    payload: {
      session: {
        id: 's' + i,
        actor: 'bench',
        branch: 'main',
        summary: 'session benchmark token' + i,
        decisions: [],
        openLoops: [],
        nextStep: '',
        createdAt: '2026-01-01',
      },
    },
  }));
  append(80000, (i) => ({
    type: 'memory.state',
    payload: { topicKey: 'k' + (i % 10000), value: String(i) },
  }));
  metric(
    'increment-90000',
    samples(1, () => assert.equal(ensureSynced(db, file).replayed, 90000)),
  );
  rebuild(100000);
  metric(
    'fts-10000',
    samples(100, () =>
      assert.ok(
        db.prepare('SELECT id FROM sessions_fts WHERE sessions_fts MATCH ?').get('token7654'),
      ),
    ),
  );
}
