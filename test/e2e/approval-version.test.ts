import { it, expect } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import {
  claimTask,
  createManagedWorktree,
  transitionTask,
  getTaskById,
  recordVerdict,
  resolveRepoPaths,
  runDeterministicGate,
  submitTask,
  runMergeQueue,
} from '@lattice/core';
import { useRepo, actor, git } from './flow-fixture.js';
const use = useRepo();
function edit(root: string, file = 'feature.txt', text = 'approved') {
  fs.writeFileSync(path.join(root, file), text);
  git(root, 'add', file);
  git(root, 'commit', '-m', 'edit fixture');
}
function submit() {
  const { db, paths, config, create } = use();
  create('A', { rigor: 'L2' });
  transitionTask(db, paths, config, 'A', 'ready', actor, 'architect');
  const params = { taskId: 'A', actor };
  claimTask(db, paths, config, params);
  const wt = createManagedWorktree(db, paths, config, params);
  edit(wt.path);
  const work = resolveRepoPaths(wt.path);
  expect(runDeterministicGate(db, work, config, params).passed).toBe(true);
  submitTask(db, work, config, params);
  return wt;
}
function approve(kind: 'review' | 'verify') {
  const { db, paths, config } = use();
  return recordVerdict(db, paths, config, {
    kind,
    decision: 'approve',
    role: kind === 'review' ? 'reviewer' : 'verifier',
    actor: kind,
    taskId: 'A',
  });
}
it.each(['review', 'verify'] as const)('requires fresh submission at %s', (kind) => {
  const wt = submit();
  if (kind === 'verify') approve('review');
  edit(wt.path, 'feature.txt', 'late edit');
  expect(() => approve(kind)).toThrow(/changed|stale/i);
});
it.each(['edit', 'rename', 'delete', 'binary', 'added', 'new gate'])(
  'invalidates approval on %s',
  (scenario) => {
    const { db, paths, config, repo } = use();
    const wt = submit();
    approve('review');
    approve('verify');
    const before = git(repo, 'rev-parse', 'HEAD');
    if (scenario === 'rename' || scenario === 'delete') {
      if (scenario === 'rename') git(wt.path, 'mv', 'feature.txt', 'other.txt');
      else git(wt.path, 'rm', 'feature.txt');
      git(wt.path, 'commit', '-m', scenario);
    } else
      edit(
        wt.path,
        scenario === 'added' ? 'other.txt' : 'feature.txt',
        scenario === 'binary' ? 'bin\0data' : 'late',
      );
    if (scenario === 'new gate')
      runDeterministicGate(db, resolveRepoPaths(wt.path), config, { actor, taskId: 'A' });
    const result = runMergeQueue(db, paths, config);
    expect(result.failedCount).toBe(1);
    expect(getTaskById(db, 'A')?.status).toBe('rework');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(before);
    expect(fs.existsSync(wt.path)).toBe(true);
  },
);
it('accepts an unrelated upstream edit on a clean rebase', () => {
  const { db, paths, config, repo } = use();
  submit();
  approve('review');
  approve('verify');
  edit(repo, 'other.txt', 'upstream');
  expect(runMergeQueue(db, paths, config).mergedCount).toBe(1);
  expect(getTaskById(db, 'A')?.status).toBe('archived');
});
