import { execFileSync } from 'node:child_process';
import { expect, it, describe } from 'vitest';
import { computeExecutionWaves, type DagNodeLike, type TaskStatus } from '@lattice/core';
import { bin, useRepo } from './flow-fixture.js';

function node(id: string, status: TaskStatus, scope = id): DagNodeLike {
  return { id, title: id, status, dependsOn: [], allowGlobs: [scope + '/**'] };
}
function runnable(active: TaskStatus, scope: string) {
  const plan = computeExecutionWaves([node('A', active), node('B', 'ready', scope)], {
    maxConcurrency: 1,
  });
  return plan.waves.flatMap((w) => w.tasks.filter((t) => t.runnableNow).map((t) => t.id));
}
it.each([
  'in_progress',
  'reviewing',
  'escalated',
  'claimed',
  'draft',
  'verifying',
  'rework',
  'gated',
] as const)('does not spend a slot on %s', (status) => {
  expect(runnable(status, 'B')).toEqual(['B']);
});
it.each(['claimed', 'in_progress', 'rework', 'gated'] as const)(
  'respects files reserved by %s',
  (status) => {
    expect(runnable(status, 'A')).toEqual([]);
  },
);
it('honors active reservations even with lower priority ids', () => {
  const plan = computeExecutionWaves(
    [node('Z', 'in_progress', 'A'), node('A', 'open'), node('B', 'ready')],
    { maxConcurrency: 1 },
  );
  expect(plan.waves[0]?.tasks[0]?.id).toBe('B');
});
describe('wave CLI limits', () => {
  const use = useRepo();
  it.each([
    ['plan', '--concurrency', '1'],
    ['--concurrency', '1', 'plan'],
  ])('honors %s %s %s', (...args) => {
    const { repo, create } = use();
    create('A');
    create('B');
    const plan = JSON.parse(
      execFileSync(process.execPath, [bin, '--json', 'wave', ...args], {
        cwd: repo,
        encoding: 'utf8',
        timeout: 10000,
      }),
    );
    expect(plan.waves.map((w: { tasks: unknown[] }) => w.tasks.length)).toEqual([1, 1]);
  });
});
