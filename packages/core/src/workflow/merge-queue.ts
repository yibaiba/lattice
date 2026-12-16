import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { approvalIssue, branchHead } from './approval.js';
import { runDeterministicGate } from '../gates/runner.js';
import type { LatticeConfig, TaskRecord } from '../schema/index.js';
import { appendEvent, getTaskById } from '../store/index.js';
import {
  dependencySatisfied,
  isIntegrated,
  checkMain,
  dirtyCode,
  isFinished,
  selectMergeTasks,
} from './merge-plan.js';
import {
  getCurrentBranch,
  getHeadSha,
  isWorkingTreeClean,
  resolveRepoPaths,
  runGit,
  type RepoPaths,
} from '../util/index.js';
import { cleanManagedWorktree, createManagedWorktree } from '../workspace/worktree.js';
import { archiveTask, transitionTask } from './machine.js';
import { abortConflict, rebaseTask, resolveConflict, type RebaseConflict } from './merge-rebase.js';
import type { RelayTarget } from './relay.js';
import { controlPlanePathsForWorktree } from './worktree-paths.js';

export {
  listWorkflowTasks,
  getMergeTargetBranch,
  listMergeableTasks,
  isAwaitingMerge,
} from './merge-plan.js';

const DIRTY_PATH_PREVIEW = 4;

export interface MergeQueueOptions {
  taskIds?: string[];
  actor?: string;
  targetBranch?: string;
  noFastForward?: boolean;
  skipGate?: boolean;
  cleanup?: boolean;
  resolveWith?: RelayTarget;
  resolveCommandOverride?: string;
  resolveTimeoutSec?: number;
  dryRun?: boolean;
}

export interface MergeQueueItemResult {
  taskId: string;
  title: string;
  branch: string;
  worktreePath: string | null;
  status: 'merged' | 'conflict' | 'gate_failed' | 'skipped' | 'error' | 'dry_run';
  mergedCommitSha?: string;
  conflictFiles?: string[];
  conflictResolved?: boolean;
  gateIssues?: number;
  detail: string;
}

export interface MergeQueueReport {
  targetBranch: string;
  dryRun: boolean;
  queued: number;
  mergedCount: number;
  failedCount: number;
  items: MergeQueueItemResult[];
}

interface MergeQueue {
  db: DatabaseSync;
  paths: RepoPaths;
  config: LatticeConfig;
  opts: MergeQueueOptions;
  actor: string;
  targetBranch: string;
  tasks: TaskRecord[];
  failed: Set<string>;
  items: MergeQueueItemResult[];
}

interface MergeWork {
  task: TaskRecord;
  branch: string;
  worktree: string | null;
  base: string;
}

function prepareQueue(input: Pick<MergeQueue, 'db' | 'paths' | 'config' | 'opts'>): MergeQueue {
  const { db, paths, opts } = input;
  if (!paths.isGitRepo) throw new Error('Merge queue requires a git repository.');
  const targetBranch = opts.targetBranch ?? getCurrentBranch(paths.mainRepoRoot);
  if (!opts.dryRun) checkMain(paths.mainRepoRoot, targetBranch);
  return {
    ...input,
    actor: opts.actor ?? 'lattice-merger',
    targetBranch,
    tasks: selectMergeTasks(db, targetBranch, opts.taskIds),
    failed: new Set(),
    items: [],
  };
}

type Outcome = Pick<
  MergeQueueItemResult,
  'status' | 'detail' | 'mergedCommitSha' | 'conflictFiles' | 'conflictResolved' | 'gateIssues'
>;

function record(queue: MergeQueue, task: TaskRecord, result: Outcome): void {
  if (result.status !== 'merged' && result.status !== 'dry_run') queue.failed.add(task.id);
  queue.items.push({
    taskId: task.id,
    title: task.title,
    branch: task.branch ?? queue.targetBranch,
    worktreePath: task.worktreePath,
    ...result,
  });
}

function report(queue: MergeQueue): MergeQueueReport {
  return {
    targetBranch: queue.targetBranch,
    dryRun: Boolean(queue.opts.dryRun),
    queued: queue.tasks.length,
    mergedCount: queue.items.filter((i) => i.status === 'merged').length,
    failedCount: queue.items.filter((i) => ['conflict', 'gate_failed', 'error'].includes(i.status))
      .length,
    items: queue.items,
  };
}

function upstreamReady(queue: MergeQueue, id: string): boolean {
  if (queue.items.some((item) => item.taskId === id && item.status === 'dry_run')) return true;
  const dep = getTaskById(queue.db, id);
  if (dep?.status === 'archived') return isIntegrated(queue.paths, dep);
  return dependencySatisfied(dep ?? undefined, queue.targetBranch);
}
function prepareWork(queue: MergeQueue, task: TaskRecord): MergeWork | Outcome {
  const { branch, worktreePath } = task;
  const root = queue.paths.mainRepoRoot;
  const failedDep = task.dependsOn.find((id) => queue.failed.has(id));
  if (failedDep) {
    return {
      status: 'skipped',
      detail: `Skipped because upstream dependency '${failedDep}' failed in merge queue.`,
    };
  }
  const pending = task.dependsOn.find((id) => !upstreamReady(queue, id));
  if (pending) return { status: 'error', detail: `Dependency '${pending}' must be merged first.` };
  if (!isFinished(task)) {
    return {
      status: 'error',
      detail: `Task ${task.id} is '${task.status}'. Finish the task before merging.`,
    };
  }
  if (!branch || branch === queue.targetBranch) {
    return {
      status: 'skipped',
      detail: `Task has no distinct feature branch (branch=${branch ?? 'none'}).`,
    };
  }
  if (!runGit(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).ok) {
    return { status: 'error', detail: `Branch '${branch}' does not exist in git.` };
  }
  const worktree =
    worktreePath && worktreePath !== root && fs.existsSync(worktreePath) ? worktreePath : null;
  if (worktree) {
    const actual = resolveRepoPaths(worktree);
    if (
      !actual.isLinkedWorktree ||
      actual.mainRepoRoot !== root ||
      actual.worktreeRoot !== worktree
    )
      return { status: 'error', detail: `Expected a linked worktree of ${root} at ${worktree}.` };
  }
  return { task, branch, worktree, base: getHeadSha(root) };
}

function restoreTree(queue: MergeQueue, work: MergeWork): MergeWork {
  const { db, paths, config, actor } = queue;
  const old = work.task.worktreePath;
  if (old && !fs.existsSync(old)) {
    // A manually removed directory can still reserve the branch in Git.
    const list = runGit(paths.mainRepoRoot, ['worktree', 'list', '--porcelain', '-z']);
    if (!list.ok) throw new Error(list.stderr);
    if (list.stdout.split('\0').includes(`worktree ${old}`)) {
      const removed = runGit(paths.mainRepoRoot, ['worktree', 'remove', '--', old]);
      if (!removed.ok) throw new Error(removed.stderr);
    }
  }
  const wt = createManagedWorktree(db, paths, config, {
    actor,
    taskId: work.task.id,
    branch: work.branch,
  });
  return { ...work, worktree: wt.path };
}

function startMerge(
  queue: MergeQueue,
  task: TaskRecord,
  resolver?: RelayTarget,
): Outcome | { work: MergeWork; conflict: RebaseConflict } {
  const work = prepareWork(queue, task);
  if ('status' in work) return work;
  const needsGate = !queue.opts.skipGate && task.rigor !== 'L0';
  const { worktree, branch } = work;
  if (queue.opts.dryRun) {
    const steps = [
      !worktree && needsGate && 'restore worktree',
      (worktree || needsGate) && 'rebase',
      (worktree || needsGate) && resolver && `resolve conflicts with ${resolver}`,
      needsGate && 're-run gate',
      'merge',
    ].filter(Boolean);
    return {
      status: 'dry_run',
      detail: `Would ${steps.join(', ')} '${branch}' into '${queue.targetBranch}'.`,
    };
  }
  try {
    const prepared = !worktree && needsGate ? restoreTree(queue, work) : work;
    return integrate(queue, prepared, resolver);
  } catch (err) {
    return {
      status: 'error',
      detail: `Cannot integrate '${branch}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function integrate(
  queue: MergeQueue,
  work: MergeWork,
  resolver?: RelayTarget,
): ReturnType<typeof startMerge> {
  const { worktree, branch } = work;
  if (!worktree) return finishMerge(queue, work);
  const dirty = dirtyCode(worktree);
  if (dirty.length) {
    return {
      status: 'error',
      detail: `Worktree has uncommitted changes (${dirty.slice(0, DIRTY_PATH_PREVIEW).join(', ')}).`,
    };
  }
  const rebase = rebaseTask({ worktree, branch, targetBranch: queue.targetBranch });
  if (!rebase) return finishMerge(queue, work, resolver ? false : undefined);
  if ('status' in rebase) return rebase;
  return { work, conflict: rebase };
}

function integrationGate(queue: MergeQueue, work: MergeWork): Outcome | null {
  if (queue.opts.skipGate || work.task.rigor === 'L0') return null;
  if (!work.worktree) return { status: 'error', detail: 'Missing integration worktree.' };
  try {
    const paths = controlPlanePathsForWorktree(queue.paths, resolveRepoPaths(work.worktree));
    const gate = runDeterministicGate(queue.db, paths, queue.config, {
      taskId: work.task.id,
      baseRef: work.base,
      actor: queue.actor,
    });
    if (gate.passed) return null;
    const blocking = gate.issues.filter((i) => i.severity === 'block');
    const reasons = blocking
      .slice(0, 2)
      .map((i) => `[${i.ruleId}] ${i.message}`)
      .join('; ');
    return {
      status: 'gate_failed',
      gateIssues: blocking.length,
      detail: `Post-rebase integration gate failed (${blocking.length} blocking issue(s)): ${reasons}`,
    };
  } catch (err) {
    return {
      status: 'error',
      detail: `Post-rebase gate threw error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function checkIntegrationState(queue: MergeQueue, work: MergeWork): Outcome | null {
  const root = queue.paths.mainRepoRoot;
  // The checkout may have changed while the resolver or integration commands ran.
  if (getCurrentBranch(root) !== queue.targetBranch || getHeadSha(root) !== work.base) {
    return {
      status: 'error',
      detail: `Target '${queue.targetBranch}' changed during integration. Re-run the merge queue.`,
    };
  }
  if (!work.worktree) return null;
  const current = getCurrentBranch(work.worktree);
  if (current !== work.branch) {
    return {
      status: 'error',
      detail: `Expected '${work.branch}' after integration, found '${current}'. Check the task worktree.`,
    };
  }
  if (queue.opts.cleanup === false) return null;
  const { dirtyFiles } = isWorkingTreeClean(work.worktree);
  if (!dirtyFiles.length) return null;
  return {
    status: 'error',
    detail: `Cannot clean up worktree with uncommitted changes (${dirtyFiles.slice(0, DIRTY_PATH_PREVIEW).join(', ')}). Commit or stash them, or use --no-cleanup to keep the worktree.`,
  };
}

function finishMerge(queue: MergeQueue, work: MergeWork, conflictResolved?: boolean): Outcome {
  const { task, worktree, branch } = work;
  const root = queue.paths.mainRepoRoot;
  const candidate = branchHead(root, branch);
  const stale = approvalIssue(queue.db, task, {
    root,
    target: work.base,
    candidate,
    resolved: conflictResolved,
    requireIndependentVerify: queue.config.requireIndependentVerify,
  });
  if (stale) {
    transitionTask(queue.db, queue.paths, queue.config, task.id, 'rework', queue.actor, 'merger');
    return {
      status: 'error',
      conflictResolved,
      detail: `${stale} Re-run gate, submit and review ${task.id}.`,
    };
  }
  const failure = integrationGate(queue, work) ?? checkIntegrationState(queue, work);
  if (failure) return { ...failure, conflictResolved };
  const latest = getTaskById(queue.db, task.id);
  if (!latest || latest.status !== task.status || latest.branch !== branch) {
    return {
      status: 'error',
      detail: `Task ${task.id} changed during verification. Check its status before merging.`,
    };
  }
  if (branchHead(root, branch) !== candidate) {
    return {
      status: 'error',
      detail: `Branch '${branch}' changed during verification. Retry the merge queue.`,
    };
  }
  const args = queue.opts.noFastForward
    ? ['merge', '--no-ff', '-m', `merge(${task.id}): ${task.title}`, candidate]
    : ['merge', worktree ? '--ff-only' : '--no-edit', candidate];
  const merge = runGit(root, args);
  if (!merge.ok) {
    const abort = runGit(root, ['merge', '--abort']);
    const detail = `Git merge failed for '${branch}': ${merge.stderr || merge.stdout}`;
    return {
      status: 'conflict',
      conflictResolved,
      detail: abort.ok ? detail : `${detail} ${abort.stderr}`,
    };
  }
  const mergedCommitSha = getHeadSha(root);
  try {
    finalizeTask(queue, work, mergedCommitSha);
  } catch (err) {
    return {
      status: 'error',
      mergedCommitSha,
      conflictResolved,
      detail: `Merged '${branch}' at ${mergedCommitSha.slice(0, 8)} but finalization failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return {
    status: 'merged',
    mergedCommitSha,
    conflictResolved,
    detail: `Merged '${branch}' into '${queue.targetBranch}' at ${mergedCommitSha.slice(0, 8)}${conflictResolved ? ' (conflict auto-resolved)' : ''}`,
  };
}

function finalizeTask(queue: MergeQueue, work: MergeWork, mergedCommitSha: string): void {
  const { db, paths, config, actor } = queue;
  const { task, worktree, branch } = work;
  // The queue checked the candidate against the pre-merge base. Persist the actual target commit.
  appendEvent(db, paths.streamPath, config.syncMode, {
    type: 'task.transitioned',
    taskId: task.id,
    actor,
    role: 'merger',
    payload: { status: 'merged', headSha: mergedCommitSha },
  });
  if (task.rigor !== 'L0' && task.specPath) archiveTask(db, paths, config, task.id, actor, true);
  if (queue.opts.cleanup === false) return;
  if (worktree) {
    const { skipped } = cleanManagedWorktree(db, paths, worktree);
    if (skipped.length) throw new Error(skipped.join(', '));
  }
  const deleted = runGit(paths.mainRepoRoot, ['branch', '-d', branch]);
  if (!deleted.ok) throw new Error(deleted.stderr || deleted.stdout);
}

/** Rebase, verify and merge finished tasks serially in dependency order. */
export function runMergeQueue(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: MergeQueueOptions = {},
): MergeQueueReport {
  const queue = prepareQueue({ db, paths, config, opts });
  for (const task of queue.tasks) {
    const result = startMerge(queue, task);
    record(queue, task, 'conflict' in result ? abortConflict(result.conflict) : result);
  }
  return report(queue);
}

export async function runMergeQueueAsync(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: MergeQueueOptions = {},
): Promise<MergeQueueReport> {
  const resolver = opts.resolveWith ?? (opts.resolveCommandOverride ? 'claude' : undefined);
  if (!resolver) return runMergeQueue(db, paths, config, opts);
  const queue = prepareQueue({ db, paths, config, opts });
  for (const task of queue.tasks) {
    const result = startMerge(queue, task, resolver);
    if ('conflict' in result) {
      const failure = await resolveConflict(result.conflict, {
        ...queue,
        taskId: task.id,
        resolver,
      });
      record(queue, task, failure ?? finishMerge(queue, result.work, true));
    } else {
      record(queue, task, result);
    }
  }
  return report(queue);
}
