import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  archiveTask,
  claimTask,
  createManagedWorktree,
  ensureSynced,
  getReadyTasks,
  getTaskById,
  openStateDb,
  runDeterministicGate,
  submitTask,
  runMergeQueue,
  runExecutionWave,
  resolveRepoPaths,
  transitionTask,
  recordVerdict,
  runRepoDoctor,
  computeNextAction,
} from '@lattice/core';
import { useRepo, git, actor } from './flow-fixture.js';
const use = useRepo();
const params = { actor, taskId: 'A' };
it.each(['git', 'local'] as const)('keeps direct completion across %s reopen', (mode) => {
  const { db, paths, config, create } = use();
  config.syncMode = mode;
  create('A');
  create('B', { dependsOn: ['A'] });
  claimTask(db, paths, config, params);
  expect(runDeterministicGate(db, paths, config, params).passed).toBe(true);
  submitTask(db, paths, config, params);
  archiveTask(db, paths, config, 'A', actor);
  const reopened = openStateDb(paths.stateDbPath);
  try {
    expect(getReadyTasks(reopened, 'main').map((t) => t.id)).toEqual(['B']);
    expect(getTaskById(reopened, 'A')?.integrated).toBe(true);
  } finally {
    reopened.close();
  }
});
it.each([true, false])('replays forced=%s archive evidence from the stream', (force) => {
  const { db, paths, root, config, create } = use();
  create('A');
  create('B', { dependsOn: ['A'] });
  const replay = openStateDb(path.join(root, 'replay.sqlite'));
  try {
    ensureSynced(replay, paths.streamPath);
    claimTask(db, paths, config, params);
    const wt = createManagedWorktree(db, paths, config, params);
    fs.writeFileSync(path.join(wt.path, 'initial.txt'), 'A');
    git(wt.path, 'commit', '-am', 'feature');
    const work = resolveRepoPaths(wt.path);
    runDeterministicGate(db, work, config, params);
    submitTask(db, work, config, params);
    if (force) archiveTask(db, paths, config, 'A', actor, true);
    else expect(runMergeQueue(db, paths, config).mergedCount).toBe(1);
    expect(ensureSynced(replay, paths.streamPath).mode).toBe('incremental');
    expect(getTaskById(replay, 'A')?.integrated).toBe(!force);
    expect(getReadyTasks(replay, 'main')).toHaveLength(force ? 0 : 1);
    expect(getTaskById(replay, 'A')).toEqual(getTaskById(db, 'A'));
  } finally {
    replay.close();
  }
});
function directApproval() {
  const { db, paths, config, repo, create } = use();
  create('A', { rigor: 'L2' });
  transitionTask(db, paths, config, 'A', 'ready', actor, 'architect');
  claimTask(db, paths, config, params);
  runDeterministicGate(db, paths, config, params);
  submitTask(db, paths, config, params);
  for (const kind of ['review', 'verify'] as const) {
    recordVerdict(db, paths, config, {
      taskId: 'A',
      actor: kind,
      role: kind === 'review' ? 'reviewer' : 'verifier',
      kind,
      decision: 'approve',
    });
  }
  fs.writeFileSync(path.join(repo, 'initial.txt'), 'late');
  git(repo, 'commit', '-am', 'late');
  return use();
}
it('does not archive changes added to the active branch after approval', () => {
  const { db, paths, config } = directApproval();
  expect(() => archiveTask(db, paths, config, 'A', actor)).toThrow(/changed/i);
});
it('detects stale direct approval in next and doctor', () => {
  const { db, paths, config } = directApproval();
  expect(runRepoDoctor(db, paths).find((c) => c.name === 'task-approvals')?.ok).toBe(false);
  expect(computeNextAction(db, paths, config, actor).command).toBe('lt task claim A');
});
it.each(['reviewing', 'verifying', 'audit_pending'] as const)(
  'distinguishes %s from completion',
  async (status) => {
    const { db, paths, config, create } = use();
    create('A');
    transitionTask(db, paths, config, 'A', status, actor, 'architect');
    const res = await runExecutionWave(db, paths, config, { target: 'claude', dryRun: true });
    expect(res.stoppedReason).toBe('awaiting_review');
    expect(res.wavesExecuted).toHaveLength(0);
  },
);
it('keeps a missing dependency blocked', async () => {
  const { db, paths, config, create } = use();
  create('A', { dependsOn: ['missing'] });
  const res = await runExecutionWave(db, paths, config, { target: 'claude', dryRun: true });
  expect(res.stoppedReason).toBe('blocked_dependencies');
});
it.each([true, false])(
  'uses commit reachability for legacy archive events, merged=%s',
  (merged) => {
    const { db, paths, config, create, repo, root } = use();
    create('A');
    create('B', { dependsOn: ['A'] });
    claimTask(db, paths, config, params);
    const wt = createManagedWorktree(db, paths, config, params);
    fs.writeFileSync(path.join(wt.path, 'initial.txt'), 'change');
    git(wt.path, 'commit', '-am', 'change');
    const work = resolveRepoPaths(wt.path);
    runDeterministicGate(db, work, config, params);
    submitTask(db, work, config, params);
    if (merged) git(repo, 'merge', '--ff-only', wt.branch);
    archiveTask(db, paths, config, 'A', actor, true);
    const legacy = path.join(root, 'legacy.jsonl');
    const records = fs
      .readFileSync(paths.streamPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const evt = JSON.parse(line);
        if (evt.type === 'task.archived') delete evt.payload.integrated;
        return JSON.stringify(evt);
      });
    fs.writeFileSync(legacy, records.join('\n') + '\n');
    const replay = openStateDb(path.join(root, 'legacy.db'));
    try {
      ensureSynced(replay, legacy);
      expect(getReadyTasks(replay, 'main', paths)).toHaveLength(merged ? 1 : 0);
      expect(runRepoDoctor(replay, paths).find((c) => c.name === 'task-integration')?.ok).toBe(
        merged,
      );
      const claim = () =>
        claimTask(replay, { ...paths, streamPath: legacy }, config, { actor, taskId: 'B' });
      if (merged) expect(claim().task.assignee).toBe(actor);
      else expect(claim).toThrow(/incomplete dependencies: A/);
    } finally {
      replay.close();
    }
  },
);
it('requires gate evidence for L1 completion on main', () => {
  const { db, paths, config, create } = use();
  create('A');
  expect(() => transitionTask(db, paths, config, 'A', 'done', actor, 'architect')).toThrow(/gate/i);
});
it.each(['architect', 'admin'] as const)(
  'blocks manual merge of stale L2 evidence by %s',
  (role) => {
    const { db, paths, config } = directApproval();
    expect(() => transitionTask(db, paths, config, 'A', 'merged', actor, role)).toThrow(/changed/i);
    expect(getTaskById(db, 'A')?.status).toBe('merge_ready');
  },
);
