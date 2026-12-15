import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  appendEvent,
  claimTask,
  findFileReservationCollision,
  listStaleClaims,
  resolveActiveTask,
  withTransaction,
} from '@lattice/core';
import { useRepo, git, actor } from './flow-fixture.js';

const use = useRepo();

it('chooses an explicit task, normalized worktree, feature branch, then assignee', () => {
  const { db, paths, config, create, repo } = use();
  vi.stubEnv('LATTICE_TASK_ID', undefined);
  const active = () => resolveActiveTask(db, paths, actor)?.id;
  expect(active()).toBeUndefined();
  const claim = (id: string, branch: string, worktreePath: string) => {
    create(id);
    claimTask(db, paths, config, {
      taskId: id,
      actor: id === 'mine' ? actor : 'other',
      branch,
      worktreePath,
      baseSha: 'base',
    });
  };
  claim('mine', 'topic', path.join(repo, 'other'));
  claim('main-task', 'main', path.join(repo, 'elsewhere'));
  expect(active()).toBe('mine');
  git(repo, 'switch', '-c', 'feature');
  claim('branch', 'feature', path.join(repo, 'another'));
  expect(active()).toBe('branch');
  claim('local', 'different', paths.worktreeRoot + '/sub/..');
  expect(withTransaction(db, active)).toBe('local');
  vi.stubEnv('LATTICE_TASK_ID', 'mine');
  expect(active()).toBe('mine');
  vi.stubEnv('LATTICE_TASK_ID', 'missing');
  expect(active()).toBeUndefined();
});

it('checks gated reservations for claims, excludes them for edits and ignores self', () => {
  const { db, paths, config, create } = use();
  const claim = (taskId: string) => claimTask(db, paths, config, { taskId, actor });
  const collision = (id: string | null) => findFileReservationCollision(db, id, 'src/x.ts');
  for (const id of ['A', 'B', 'C']) create(id, { allow: ['src/**'] });
  claim('A');
  expect(collision(null)?.taskId).toBe('A');
  expect(collision('A')).toBeNull();
  appendEvent(db, paths.streamPath, config.syncMode, {
    type: 'task.transitioned',
    actor,
    taskId: 'A',
    payload: { status: 'gated' },
  });
  expect(collision(null)).toBeNull();
  expect(claim('B').fileCollisions.map((c) => c.taskId)).toEqual(['A']);
  expect(collision('C')?.taskId).toBe('B');
  expect(
    claim('C')
      .fileCollisions.map((c) => c.taskId)
      .sort(),
  ).toEqual(['A', 'B']);
  expect(
    listStaleClaims(db, Date.now() + 86400000)
      .map((c) => c.taskId)
      .sort(),
  ).toEqual(['A', 'B', 'C']);
});

it('reports every unmet dependency in spec order without claiming the task', () => {
  const { db, paths, config, create } = use();
  create('pending');
  create('child', { dependsOn: ['pending', 'absent'] });
  const claim = () => claimTask(db, paths, config, { actor, taskId: 'child' });
  expect(claim).toThrow(/incomplete dependencies: pending, absent/);
  expect(db.prepare('SELECT assignee FROM tasks WHERE id = ?').get('child')?.assignee).toBeNull();
});
