import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { it, expect, vi } from 'vitest';
import {
  applyTaskPlan,
  claimTask,
  ensureSynced,
  getTaskById,
  heartbeatTask,
  inspectStream,
  openStateDb,
  releaseTask,
  runExecutionWave,
  runModelArenaAsync,
  submitTask,
  TaskPlanSchema,
  transitionTask,
  runDeterministicGate,
  recordVerdict,
  previewTaskPlan,
} from '@lattice/core';
import { useRepo, actor } from './flow-fixture.js';
const use = useRepo();
const who = { taskId: 'A', actor };
it('rejects stale writes even if the same actor reacquires a task', () => {
  const { db, paths, config, create } = use();
  create('A');
  const { leaseId } = claimTask(db, paths, config, who).task;
  expect(() => claimTask(db, paths, config, who)).toThrow(/already claimed/);
  claimTask(db, paths, config, { ...who, force: true });
  expect(heartbeatTask(db, 'A', 90, true, leaseId)).toBe(false);
  expect(() => releaseTask(db, paths, config, { ...who, leaseId })).toThrow(/Stale lease/);
  expect(() => submitTask(db, paths, config, { ...who, leaseId })).toThrow(/Stale lease/);
});
it('replays same-time legacy history in stream order and rejects broken tails', () => {
  const { db, paths, config, create } = use();
  create('A');
  claimTask(db, paths, config, who);
  const file = paths.streamPath;
  const rows = fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l, i) =>
      JSON.stringify({
        ...JSON.parse(l),
        ts: '2026-01-01T00:00:00Z',
        eventId: i ? 'a' : 'z',
        origin: undefined,
      }),
    );
  fs.writeFileSync(file, rows.join('\n') + '\n' + rows[1] + '\n');
  expect(() => ensureSynced(db, file)).toThrow(/rebuild/);
  for (let n = 0; n < 20; n++) {
    ensureSynced(db, file, true);
    expect(getTaskById(db, 'A')?.assignee).toBe(actor);
    expect(inspectStream(db, file).replayed).toBe(2);
  }
  const offset = db.prepare("SELECT value FROM meta WHERE key='stream_offset'").get();
  fs.appendFileSync(file, '{"eventId":');
  expect(() => ensureSynced(db, file)).toThrow(/line 4 byte/);
  expect(db.prepare("SELECT value FROM meta WHERE key='stream_offset'").get()).toEqual(offset);
  expect(() => ensureSynced(db, file, true)).toThrow(/line 4/);
  expect(getTaskById(db, 'A')?.assignee).toBe(actor);
  fs.writeFileSync(file, rows[0] + '\n');
  ensureSynced(db, file, true);
  expect(getTaskById(db, 'A')?.assignee).toBeNull();
});
it('recovers an interrupted outbox write without duplicate events', () => {
  const { db, paths, create } = use();
  const append = fs.appendFileSync;
  const fault = vi.spyOn(fs, 'appendFileSync').mockImplementationOnce((file, data) => {
    append(file, Buffer.from(data).subarray(0, 40));
    throw new Error('interrupted');
  });
  try {
    expect(() => create('A')).toThrow('interrupted');
  } finally {
    fault.mockRestore();
  }
  expect(db.prepare('SELECT * FROM event_outbox').all()).toHaveLength(1);
  ensureSynced(db, paths.streamPath);
  expect(inspectStream(db, paths.streamPath).replayed).toBe(1);
});
it('rolls back an entire plan when the second file cannot be linked', () => {
  const { db, paths, config } = use();
  const plan = TaskPlanSchema.parse({
    tasks: [
      { id: 'A', title: 'a' },
      { id: 'B', title: 'b' },
    ],
  });
  const link = fs.linkSync;
  const failure = vi
    .spyOn(fs, 'linkSync')
    .mockImplementationOnce(link)
    .mockImplementationOnce(() => {
      throw new Error('disk failure');
    });
  try {
    expect(() => applyTaskPlan(db, paths, config, plan, { actor })).toThrow('disk failure');
  } finally {
    failure.mockRestore();
  }
  expect(getTaskById(db, 'A')).toBeNull();
  expect(fs.readdirSync(paths.changesDir).filter((p) => p.endsWith('.md'))).toHaveLength(0);
  expect(db.prepare('SELECT * FROM events').all()).toHaveLength(0);
  plan.tasks[1]!.steps = ['first', { id: 'S1', title: 'second' }];
  expect(previewTaskPlan(db, config, plan, paths).valid).toBe(false);
  expect(() =>
    TaskPlanSchema.parse({ tasks: [{ id: 'A', title: 'a', steps: [{ id: '', title: 'bad' }] }] }),
  ).toThrow();
});
it.each(['git status --short', 'git commit --allow-empty -m empty', 'node -e "process.exit(7)"'])(
  'does not finish a worker with no delivery: %s',
  async (commandOverride) => {
    const { db, paths, config, create } = use();
    create('A', { steps: [{ title: 'work' }] });
    const wave = await runExecutionWave(db, paths, config, {
      target: 'claude',
      commandOverride,
      autoMerge: true,
    });
    expect(wave.stoppedReason).not.toBe('all_done');
    expect(getTaskById(db, 'A')?.steps[0]?.done).toBe(false);
    expect(
      db.prepare("SELECT * FROM events WHERE type IN ('task.submitted','task.archived')").all(),
    ).toHaveLength(0);
  },
);
it('does not use failed or empty candidates as official gate evidence', async () => {
  const { db, paths, config, create } = use();
  create('A');
  const task = claimTask(db, paths, config, who).task;
  const result = await runModelArenaAsync(db, paths, config, {
    taskId: 'A',
    candidates: ['node -e "process.exit(7)"', 'git status --short'].map((commandOverride, i) => ({
      name: 'c' + i,
      target: 'claude',
      commandOverride,
    })),
  });
  expect(result.winner).toBeNull();
  expect(getTaskById(db, 'A')).toEqual(task);
  expect(() => submitTask(db, paths, config, who)).toThrow(/gate/);
});
it('requires a third actor when independent verification is enabled', () => {
  const { db, paths, config, create } = use();
  config.requireIndependentVerify = true;
  create('A', { rigor: 'L2' });
  transitionTask(db, paths, config, 'A', 'ready', actor, 'architect');
  claimTask(db, paths, config, who);
  runDeterministicGate(db, paths, config, who);
  submitTask(db, paths, config, who);
  recordVerdict(db, paths, config, {
    ...who,
    actor: 'b',
    kind: 'review',
    role: 'reviewer',
    decision: 'approve',
  });
  const verify = (actor: string, automatic = false) =>
    recordVerdict(db, paths, config, {
      ...who,
      actor,
      automatic,
      kind: 'verify',
      role: 'verifier',
      decision: 'approve',
    });
  expect(() => verify('b')).toThrow(/Independent/);
  expect(() => verify('c', true)).toThrow(/Independent/);
  expect(verify('c').verdict.verificationSource).toBe('independent');
});
it('accepts verification-only delivery with real AC logs', async () => {
  const { db, paths, config, create } = use();
  create('A', {
    delivery: 'verification',
    acs: [
      {
        id: 'AC1',
        kind: 'functional',
        text: 'Check file',
        verify: 'git ls-files --error-unmatch initial.txt',
      },
    ],
  });
  const result = await runExecutionWave(db, paths, config, {
    target: 'claude',
    commandOverride: 'git status --short',
    autoMerge: false,
  });
  expect(result.wavesExecuted[0]?.outcomes[0]?.status).toBe('completed');
  const row = db.prepare("SELECT payload_json FROM events WHERE type='task.submitted'").get();
  expect(JSON.parse(String(row?.payload_json)).deliveryEvidence.logs).toHaveLength(1);
});
it('records the research artifact and filters harness metadata', async () => {
  const { db, paths, config, create } = use();
  create('A', { delivery: 'research' });
  const result = await runExecutionWave(db, paths, config, {
    target: 'claude',
    commandOverride: 'git log -1 > report.md && git add report.md && git commit -m report',
    autoMerge: false,
  });
  expect(result.wavesExecuted[0]?.outcomes[0]?.status).toBe('completed');
  const row = db.prepare("SELECT payload_json FROM events WHERE type='task.submitted'").get();
  expect(JSON.parse(String(row?.payload_json)).deliveryEvidence.files).toEqual(['report.md']);
});
it('recovers a real process exit between Spec publication and SQLite commit', () => {
  const { paths, repo, db } = use();
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
 import fs from 'node:fs'
 import {applyTaskPlan,loadConfig,resolveRepoPaths,openStateDb,TaskPlanSchema} from '@lattice/core'
 const paths=resolveRepoPaths(process.argv[1])
 const db=openStateDb(paths.stateDbPath)
 const link=fs.linkSync
 fs.linkSync=(...args)=>{link(...args);process.exit(27)}
 applyTaskPlan(db,paths,loadConfig(paths),TaskPlanSchema.parse({tasks:[{id:'A',title:'A'},{id:'B',title:'B'}]}),{actor:'tester'})
 `,
      repo,
    ],
    { encoding: 'utf8', timeout: 15000 },
  );
  expect(child.status, child.stderr).toBe(27);
  expect(fs.existsSync(paths.changesDir + '/A.md')).toBe(true);
  const recovered = openStateDb(paths.stateDbPath);
  recovered.close();
  expect(getTaskById(db, 'A')).toBeNull();
  expect(fs.existsSync(paths.changesDir + '/A.md')).toBe(false);
  expect(inspectStream(db, paths.streamPath).replayed).toBe(0);
});
