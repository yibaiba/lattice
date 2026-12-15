import { it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  claimTask,
  createManagedWorktree,
  cleanManagedWorktree,
  getTaskById,
  resolveRepoPaths,
  runDeterministicGate,
  submitTask,
  runMergeQueue,
  runMergeQueueAsync,
} from '@lattice/core';
import { useRepo, actor, git } from './flow-fixture.js';
const use = useRepo();
function removeTree(manual = false) {
  const { db, config, paths, create, repo } = use();
  const params = { actor, taskId: 'A' };
  create('A', {
    acs: [
      {
        id: 'test',
        text: 'base compatible',
        kind: 'functional',
        verify: `node -e "if(require('fs').existsSync('breaking.txt'))process.exit(1)"`,
      },
    ],
  });
  claimTask(db, paths, config, params);
  const wt = createManagedWorktree(db, paths, config, params);
  fs.writeFileSync(path.join(wt.path, 'initial.txt'), 'impl');
  git(wt.path, 'commit', '-am', 'impl');
  const work = resolveRepoPaths(wt.path);
  expect(runDeterministicGate(db, work, config, params).passed).toBe(true);
  submitTask(db, work, config, params);
  if (manual) fs.rmSync(wt.path, { recursive: true });
  else expect(cleanManagedWorktree(db, paths, wt.path).removed).toEqual([wt.path]);
  return { wt, db, paths, config, repo };
}
it.each([false, true])(
  'checks the combined tree after worktree removal (manual=%s)',
  async (manual) => {
    const { wt, repo, db, paths, config } = removeTree(manual);
    fs.writeFileSync(path.join(repo, 'breaking.txt'), 'upstream');
    git(repo, 'add', 'breaking.txt');
    git(repo, 'commit', '-m', 'breaking');
    const before = git(repo, 'rev-parse', 'HEAD');
    const report = await runMergeQueueAsync(db, paths, config, { resolveWith: 'claude' });
    expect(report.items[0]?.status).toBe('gate_failed');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(before);
    expect(fs.existsSync(wt.path)).toBe(true);
    expect(getTaskById(db, 'A')?.status).toBe('done');
  },
);
it('previews recovery without writing', () => {
  const { wt, db, paths, config } = removeTree();
  expect(runMergeQueue(db, paths, config, { dryRun: true }).items[0]?.detail).toMatch(
    /restore.*re-run gate/,
  );
  expect(fs.existsSync(wt.path)).toBe(false);
});
it.each([true, false])('merges verified work with cleanup=%s', (cleanup) => {
  const { wt, db, paths, config, repo } = removeTree();
  expect(runMergeQueue(db, paths, config, { cleanup }).mergedCount).toBe(1);
  expect(fs.existsSync(wt.path)).toBe(!cleanup);
  expect(git(repo, 'show', 'HEAD:initial.txt')).toBe('impl');
  expect(db.prepare("SELECT count(*) AS n FROM gates WHERE task_id='A'").get()?.n).toBe(2);
});
it('reports setup errors without merging', () => {
  const { db, paths, config, repo } = removeTree();
  config.worktreeSetup = ['node -e "process.exit(1)"'];
  expect(runMergeQueue(db, paths, config).items[0]?.detail).toContain('worktreeSetup');
  expect(git(repo, 'show', 'HEAD:initial.txt')).toBe('base');
});
it('honors explicit skipGate', () => {
  const { db, paths, config } = removeTree();
  expect(runMergeQueue(db, paths, config, { skipGate: true }).mergedCount).toBe(1);
  expect(db.prepare("SELECT count(*) AS n FROM gates WHERE task_id='A'").get()?.n).toBe(1);
});
