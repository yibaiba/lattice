import { it, expect } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import {
  archiveTask,
  claimTask,
  computeNextAction,
  createManagedWorktree,
  runRepoDoctor,
  runDeterministicGate,
  transitionTask,
  cleanManagedWorktree,
} from '@lattice/core';
import { useRepo, git, actor } from './flow-fixture.js';
const use = useRepo();
const params = { actor, taskId: 'A' };
function next() {
  const { db, paths, config } = use();
  return computeNextAction(db, paths, config, actor);
}
function failure(name: string) {
  const { db, paths } = use();
  return runRepoDoctor(db, paths).find((c) => c.name === name && !c.ok)?.detail;
}
it.each(['staged', 'tracked', 'new'])('explains %s edits after a green gate', (kind) => {
  const { create, db, paths, config, repo } = use();
  create('A');
  claimTask(db, paths, config, params);
  runDeterministicGate(db, paths, config, params);
  const file = kind === 'new' ? 'new.txt' : 'initial.txt';
  fs.writeFileSync(path.join(repo, file), 'edit');
  if (kind === 'staged') git(repo, 'add', file);
  expect(next().command).toBe('git status --short');
  expect(next().reason).toContain(file);
  config.gates.requireCleanTree = false;
  expect(next().command).toBe('lt submit A');
});
it('shows missing dependency IDs in next and doctor', () => {
  use().create('A', { dependsOn: ['missing'] });
  expect(next().reason).toMatch(/A.*missing/);
  expect(failure('task-dag')).toContain('missing');
});
it('explains cancelled dependencies', () => {
  const { db, paths, config, create } = use();
  create('A');
  create('B', { dependsOn: ['A'] });
  transitionTask(db, paths, config, 'A', 'cancelled', actor, 'architect');
  expect(next().reason).toMatch(/cancelled.*A/i);
});
it('diagnoses forced archive without evidence', () => {
  const { create, db, paths, config } = use();
  create('A');
  archiveTask(db, paths, config, 'A', actor, true);
  expect(failure('task-integration')).toContain('A');
});
it('diagnoses a mismatched checkout', () => {
  const { create, db, paths, config } = use();
  create('A');
  const wt = createManagedWorktree(db, paths, config, params);
  git(wt.path, 'switch', '--quiet', '-c', 'wrong');
  expect(failure('task-worktrees')).toContain('A');
});
it('reports lost worktree for an active task', () => {
  const { create, db, paths, config } = use();
  create('A');
  claimTask(db, paths, config, params);
  const wt = createManagedWorktree(db, paths, config, params);
  cleanManagedWorktree(db, paths, wt.path);
  expect(next().command).toBe('lt wt create A');
  expect(failure('task-worktrees')).toContain('A');
});
it('detects a spec edited on disk', () => {
  const { create, db, paths, config, repo } = use();
  const task = create('A');
  claimTask(db, paths, config, params);
  fs.appendFileSync(path.join(repo, task.specPath!), 'modified');
  expect(failure('task-specs')).toContain('A');
});
it('detects missing event projections without rewriting them', () => {
  const { create, db, paths } = use();
  create('A');
  db.prepare('DELETE FROM tasks WHERE id=?').run('A');
  const before = fs.readFileSync(paths.streamPath);
  expect(failure('task-events')).toContain('A');
  expect(fs.readFileSync(paths.streamPath)).toEqual(before);
});
