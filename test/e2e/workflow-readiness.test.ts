import { it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  archiveTask,
  claimTask,
  createManagedWorktree,
  filterReadyTasks,
  getReadyTasks,
  getTaskById,
  previewTaskPlan,
  parseTaskPlanContent,
  runMergeQueue,
  submitTask,
  transitionTask,
  computeExecutionWaves,
  listAllTasks,
  runDeterministicGate,
  resolveRepoPaths,
} from '@lattice/core';
import { useRepo, git, actor } from './flow-fixture.js';
const use = useRepo();
function parent() {
  const { db, paths, config, create } = use();
  create('A');
  const params = { actor, taskId: 'A' };
  claimTask(db, paths, config, params);
  const wt = createManagedWorktree(db, paths, config, params);
  fs.writeFileSync(path.join(wt.path, 'initial.txt'), 'A');
  git(wt.path, 'commit', '-am', 'A');
  const work = resolveRepoPaths(wt.path);
  expect(runDeterministicGate(db, work, config, params).passed).toBe(true);
  submitTask(db, work, config, params);
  create('B', { dependsOn: ['A'] });
  return { ...use(), wt };
}
it('holds manual claims until integration', () => {
  const { db, paths, config } = parent();
  const claim = () => claimTask(db, paths, config, { actor, taskId: 'B' });
  expect(claim).toThrow(/A/);
  expect(runMergeQueue(db, paths, config).mergedCount).toBe(1);
  expect(claim().task.status).toBe('in_progress');
});
it('includes branch context in declarative previews', () => {
  const { db, paths, config } = parent();
  const result = previewTaskPlan(
    db,
    config,
    parseTaskPlanContent('tasks: [{id: C,title: C,dependsOn: [A]}]'),
    paths,
  );
  expect(result.valid).toBe(true);
  expect(result.wavePlan.awaitingMerge).toEqual(['A']);
  expect(result.wavePlan.unscheduled.map((t) => t.id).sort()).toEqual(['B', 'C']);
});
it('prevents early archival', () => {
  const { db, paths, config } = parent();
  expect(() => archiveTask(db, paths, config, 'A', actor)).toThrow(/merge/i);
  expect(getTaskById(db, 'A')?.status).toBe('done');
});
it.each(['merged', 'archived'] as const)('cannot mark unintegrated work %s', (status) => {
  const { db, paths, config } = parent();
  expect(() => transitionTask(db, paths, config, 'A', status, actor, 'architect')).toThrow(
    /merge/i,
  );
});
it('keeps forced archives out of completion evidence', () => {
  const { db, paths, config } = parent();
  archiveTask(db, paths, config, 'A', actor, true);
  expect(getReadyTasks(db, 'main')).toEqual([]);
  expect(computeExecutionWaves(listAllTasks(db), { targetBranch: 'main' }).unscheduled[0]?.id).toBe(
    'B',
  );
});
it('accepts a proven external fast forward', () => {
  const { db, paths, config, repo, wt } = parent();
  git(repo, 'merge', '--ff-only', wt.branch);
  archiveTask(db, paths, config, 'A', actor);
  expect(filterReadyTasks(listAllTasks(db), 'main').map((t) => t.id)).toEqual(['B']);
});
it.each(['done', 'merge_ready', 'merged', 'archived'] as const)(
  'does not transition L2 drafts straight to %s',
  (status) => {
    const { db, paths, config, create } = use();
    create('A', { rigor: 'L2' });
    expect(() => transitionTask(db, paths, config, 'A', status, actor, 'architect')).toThrow();
  },
);
