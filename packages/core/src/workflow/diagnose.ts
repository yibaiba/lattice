import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { DoctorCheck, NextActionRecommendation } from '../diagnostics.js';
import { checkSpecTamper } from '../gates/boundary.js';
import type { TaskRecord } from '../schema/index.js';
import {
  loadConfig,
  getHeadSha,
  getCurrentBranch,
  resolveRepoPaths,
  type RepoPaths,
} from '../util/index.js';
import { approvalIssue, branchHead, checkReviewVersion } from './approval.js';
import { validateTaskDag } from './dag.js';
import { isIntegrated } from './merge-plan.js';

export function approvalProblem(
  db: DatabaseSync,
  paths: RepoPaths,
  task: TaskRecord,
): string | null {
  if (
    task.rigor !== 'L2' ||
    !['reviewing', 'verifying', 'audit_pending', 'merge_ready'].includes(task.status)
  )
    return null;
  try {
    if (task.status === 'merge_ready' && task.branch && paths.isGitRepo) {
      const root = paths.mainRepoRoot;
      return approvalIssue(db, task, {
        requireIndependentVerify: loadConfig(paths).requireIndependentVerify,
        root,
        target: getHeadSha(root),
        candidate: branchHead(root, task.branch),
      });
    }
    checkReviewVersion(db, paths, task);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
export function checkoutProblem(paths: RepoPaths, task: TaskRecord): string | null {
  if (
    !paths.isGitRepo ||
    !task.worktreePath ||
    !task.branch ||
    task.worktreePath === paths.mainRepoRoot
  )
    return null;
  if (['merged', 'archived', 'cancelled'].includes(task.status)) return null;
  if (!fs.existsSync(task.worktreePath)) return 'Missing worktree';
  const actual = resolveRepoPaths(task.worktreePath);
  if (
    !actual.isLinkedWorktree ||
    actual.mainRepoRoot !== paths.mainRepoRoot ||
    getCurrentBranch(actual.worktreeRoot) !== task.branch
  )
    return `Expected linked worktree on ${task.branch}`;
  return null;
}
function check(name: string, issues: string[]): DoctorCheck {
  return { name, ok: !issues.length, detail: issues.join(' | ') || 'Consistent' };
}
export function workflowChecks(
  db: DatabaseSync,
  paths: RepoPaths,
  tasks: TaskRecord[],
): DoctorCheck[] {
  const graph = validateTaskDag(tasks);
  const graphIssues = [
    ...graph.cycles.map((c) => c.join(' -> ')),
    ...graph.missingDeps.map((m) => `${m.taskId} depends on missing ${m.missingDepId}`),
  ];
  const specs: string[] = [],
    approvals: string[] = [],
    trees: string[] = [],
    archives: string[] = [];
  for (const task of tasks) {
    const checkout = checkoutProblem(paths, task);
    if (checkout) trees.push(`${task.id}: ${checkout}`);
    const problem = approvalProblem(db, paths, task);
    if (problem) approvals.push(`${task.id}: ${problem}`);
    if (task.status === 'archived') {
      if (!isIntegrated(paths, task))
        archives.push(`${task.id}: archive lacks integration evidence`);
      continue;
    }
    if (['cancelled', 'draft', 'open', 'ready'].includes(task.status)) continue;
    const [issue] = checkSpecTamper(paths, task);
    if (issue) specs.push(`${task.id}: ${issue.message}`);
  }
  const projection = db
    .prepare(
      `SELECT DISTINCT e.task_id as id FROM events e LEFT JOIN tasks t ON t.id=e.task_id WHERE e.type='task.created' AND t.id IS NULL
 UNION SELECT id FROM tasks t WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.task_id=t.id AND e.type='task.created')`,
    )
    .all();
  return [
    check('task-dag', graphIssues),
    check('task-worktrees', trees),
    check('task-specs', specs),
    check('task-integration', archives),
    check('task-approvals', approvals),
    check(
      'task-events',
      projection.map((r) => `Task/event mismatch: ${r.id}`),
    ),
  ];
}
export function recovery(
  task: TaskRecord,
  reason: string,
  command: string,
): NextActionRecommendation {
  return {
    taskId: task.id,
    priority: 'urgent',
    headline: `Resolve blocker for ${task.id}`,
    reason,
    command,
    secondaryCommands: [`lt task show ${task.id}`, 'lt doctor'],
  };
}
