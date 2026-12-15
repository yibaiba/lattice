import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { it, expect } from 'vitest';
import {
  claimTask,
  runDeterministicGate,
  getTaskById,
  applyTaskPlan,
  parseTaskPlanContent,
} from '@lattice/core';
import { useRepo, actor, bin } from './flow-fixture.js';
const repoCtx = useRepo();
it.each(['L0', 'L1', 'L2'] as const)(
  'preserves gated evidence on duplicate %s creation',
  (rigor) => {
    const { create, db, paths, config, repo } = repoCtx();
    const { specPath } = create('unique');
    const params = { actor, taskId: 'unique' };
    claimTask(db, paths, config, params);
    expect(runDeterministicGate(db, paths, config, params).passed).toBe(true);
    const task = getTaskById(db, 'unique');
    const spec = path.join(repo, specPath!);
    const before = [spec, paths.streamPath].map((f) => fs.readFileSync(f));
    expect(() => create('unique', { title: 'replacement', rigor })).toThrow(/already exists/);
    expect(getTaskById(db, 'unique')).toEqual(task);
    expect([spec, paths.streamPath].map((f) => fs.readFileSync(f))).toEqual(before);
  },
);
it('preflights orphan specs before creating any plan item', () => {
  const { db, paths, config } = repoCtx();
  fs.mkdirSync(paths.changesDir, { recursive: true });
  const spec = path.join(paths.changesDir, 'B.md');
  fs.writeFileSync(spec, 'manual spec');
  const plan = parseTaskPlanContent('tasks: [{id: A, title: A}, {id: B, title: B}]');
  expect(() => applyTaskPlan(db, paths, config, plan, { actor })).toThrow(/already exists/);
  expect(getTaskById(db, 'A')).toBeNull();
  expect(fs.readFileSync(spec, 'utf8')).toBe('manual spec');
});
it.each(['L0', 'L1'])('serializes concurrent %s creates', async (rigor) => {
  const { repo, db } = repoCtx();
  const results = await Promise.allSettled(
    ['one', 'two'].map((title) =>
      promisify(execFile)(
        process.execPath,
        [bin, '--json', 'task', 'create', title, '--id', 'shared', '--rigor', rigor],
        { cwd: repo, timeout: 15000 },
      ),
    ),
  );
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(String(results.find((r) => r.status === 'rejected')?.reason)).toMatch(/already exists/);
  expect(db.prepare("SELECT count(*) AS n FROM events WHERE type='task.created'").get()?.n).toBe(1);
});
