import type { DatabaseSync } from 'node:sqlite';
import { GateReportSchema, type LatticeConfig, type TaskRecord } from '../schema/index.js';
import { ensureSynced, eventTransaction, getTaskById } from '../store/index.js';
import { getCurrentBranch, getHeadSha, resolveRepoPaths, type RepoPaths } from '../util/index.js';
import { runDeterministicGate } from '../gates/runner.js';
import { createManagedWorktree, pendingWorkerEdits } from '../workspace/worktree.js';
import {
  claimTask,
  archiveTask,
  assertLease,
  completeStep,
  recordVerdict,
  submitTask,
  transitionTask,
} from './machine.js';
import { controlPlanePathsForWorktree } from './worktree-paths.js';
import { isIntegrated } from './merge-plan.js';
import { runMergeQueue } from './merge-queue.js';
import { runCrossModelRelayAsync } from './relay.js';
import { deliveryEvidence } from './delivery.js';
import { ownWave, type WaveCheckpoint, type WaveJournal } from './wave-state.js';

type Context = { db: DatabaseSync; paths: RepoPaths; config: LatticeConfig; journal: WaveJournal };
function workspace(ctx: Context, item: WaveCheckpoint, task: TaskRecord) {
  const { db, paths, config, journal } = ctx;
  const { actor } = journal.run;
  if (item.stage === 'planned' || item.stage === 'workspace_ready') {
    if (!['open', 'ready'].includes(task.status))
      throw new Error('Inspect current claim before resuming ' + task.id);
    const wt =
      task.worktreePath && task.worktreePath !== paths.mainRepoRoot
        ? task.worktreePath
        : createManagedWorktree(db, paths, config, { taskId: task.id, actor, role: 'implementer' })
            .path;
    journal.mark(task.id, 'workspace_ready', { worktreePath: wt, branch: getCurrentBranch(wt) });
    const claimed = claimTask(db, paths, config, {
      taskId: task.id,
      actor,
      worktreePath: wt,
      branch: getCurrentBranch(wt),
      baseSha: getHeadSha(wt),
    });
    journal.claimed(claimed.task);
  }
  const current = getTaskById(db, item.taskId)!;
  assertLease(current, item.leaseId);
  if (
    !item.worktreePath ||
    current.worktreePath !== item.worktreePath ||
    current.baseSha !== item.baseSha
  )
    throw new Error('Workspace changed for ' + task.id);
  const actual = resolveRepoPaths(item.worktreePath);
  if (
    !actual.isLinkedWorktree ||
    actual.mainRepoRoot !== paths.mainRepoRoot ||
    getCurrentBranch(item.worktreePath) !== item.branch
  )
    throw new Error('Unexpected worktree for ' + task.id);
  const pending = pendingWorkerEdits(item.worktreePath);
  if (pending) throw new Error(pending);
  return controlPlanePathsForWorktree(paths, actual);
}
async function continueWorker(ctx: Context, item: WaveCheckpoint, work: RepoPaths) {
  const { journal, db, config } = ctx;
  const { options, actor } = journal.run;
  const taskId = item.taskId;
  if (
    item.stage === 'worker_running' ||
    item.stage === 'review_running' ||
    item.stage === 'gate_running'
  )
    throw new Error(
      'Unknown external result for ' +
        taskId +
        ' at ' +
        item.stage +
        '. Inspect lt replay ' +
        taskId +
        ' and the worktree before continuing manually.',
    );
  if (item.stage !== 'claimed') return;
  if (journal.run.customWorker)
    throw new Error(
      'Custom worker command was not stored. Continue manually in ' + work.worktreeRoot,
    );
  if (getHeadSha(work.worktreeRoot) !== item.baseSha)
    throw new Error('Workspace advanced before dispatch: ' + taskId);
  journal.mark(taskId, 'worker_running');
  const result = await runCrossModelRelayAsync(db, work, config, {
    taskId,
    actor,
    target: item.target ?? options.target,
    mode: 'implement',
    timeoutSec: options.timeoutSec,
    leaseId: item.leaseId,
    isCancelled: journal.cancelled,
  });
  if (result.exitCode !== 0) {
    journal.mark(taskId, 'failed', { error: 'Worker exit ' + result.exitCode });
    throw new Error('Worker exit ' + result.exitCode);
  }
  journal.mark(taskId, 'worker_finished', { headSha: getHeadSha(work.worktreeRoot) });
}
function deliver(ctx: Context, item: WaveCheckpoint, work: RepoPaths) {
  const { db, config, journal } = ctx;
  const { actor, options } = journal.run;
  const taskId = item.taskId;
  const task = getTaskById(db, taskId)!;
  assertLease(task, item.leaseId);
  if (!['worker_finished', 'gated', 'delivery_checked'].includes(item.stage))
    throw new Error('No confirmed worker result for ' + taskId);
  if (getHeadSha(work.worktreeRoot) !== item.headSha)
    throw new Error('Delivery changed since checkpoint: ' + taskId);
  const pending = pendingWorkerEdits(work.worktreeRoot);
  if (pending) throw new Error(pending);
  let gate = null;
  if (task.rigor !== 'L0') {
    if (item.stage === 'worker_finished') {
      journal.mark(taskId, 'gate_running');
      gate = runDeterministicGate(db, work, config, {
        actor,
        taskId,
        leaseId: item.leaseId,
        mutate: options.mutate,
      });
      journal.mark(taskId, 'gated', { gateId: gate.id });
    } else {
      const row = db
        .prepare('SELECT report_json FROM gates WHERE task_id=? AND id=?')
        .get(taskId, item.gateId ?? null);
      if (!row) throw new Error('Missing gate for ' + taskId);
      gate = GateReportSchema.parse(JSON.parse(String(row.report_json)));
    }
  }
  const evidence = deliveryEvidence(work, task, gate);
  if (!evidence) throw new Error('Check gate and delivery evidence for ' + taskId);
  journal.mark(taskId, 'delivery_checked', { evidence });
  eventTransaction(db, { streamPath: work.streamPath, syncMode: config.syncMode }, () => {
    if (options.autoCompleteSteps !== false)
      for (const step of task.steps)
        if (!step.done) completeStep(db, work, config, taskId, step.id, actor);
    submitTask(db, work, config, {
      taskId,
      actor,
      leaseId: item.leaseId,
      deliveryEvidence: evidence,
    });
  });
  journal.mark(taskId, 'submitted');
}
async function review(ctx: Context, item: WaveCheckpoint, work: RepoPaths) {
  const { db, config, journal } = ctx;
  const { options } = journal.run;
  const taskId = item.taskId;
  if (getTaskById(db, taskId)?.status === 'reviewing' && options.reviewTarget) {
    if (item.stage === 'review_running' || journal.run.customReview)
      throw new Error('Inspect review result before manual review: lt replay ' + taskId);
    journal.mark(taskId, 'review_running');
    const result = await runCrossModelRelayAsync(db, work, config, {
      taskId,
      target: options.reviewTarget,
      mode: 'review',
      actor: 'wave-reviewer-' + options.reviewTarget,
      timeoutSec: options.timeoutSec,
      leaseId: item.leaseId,
      isCancelled: journal.cancelled,
    });
    if (result.verdict?.decision !== 'approve') throw new Error('Review did not approve ' + taskId);
    journal.mark(taskId, 'reviewed');
  }
  if (
    getTaskById(db, taskId)?.status === 'verifying' &&
    options.autoMerge &&
    !config.requireIndependentVerify
  ) {
    const reviewer = db
      .prepare(
        "SELECT model_family FROM verdicts WHERE task_id=? AND kind='review' ORDER BY rowid DESC LIMIT 1",
      )
      .get(taskId);
    recordVerdict(db, work, config, {
      taskId,
      kind: 'verify',
      role: 'verifier',
      actor: 'lattice-wave-verifier',
      automatic: true,
      decision: 'approve',
      leaseId: item.leaseId,
      modelFamily: (reviewer?.model_family as TaskRecord['lastImplementerModel']) ?? 'other',
      summary: 'Recovered verification from approved review and matching gate.',
    });
    journal.mark(taskId, 'verified');
  }
}
function integrate(ctx: Context, item: WaveCheckpoint) {
  const { db, paths, config, journal } = ctx;
  const { actor, options, targetBranch } = journal.run;
  const task = getTaskById(db, item.taskId)!;
  if (!options.autoMerge || !['done', 'merge_ready', 'merged'].includes(task.status)) return;
  if (getCurrentBranch(paths.mainRepoRoot) !== targetBranch)
    throw new Error('Restore target branch ' + targetBranch);
  if (task.status === 'merged') {
    if (task.specPath) archiveTask(db, paths, config, task.id, actor);
    return;
  }
  if (item.stage === 'merging' && isIntegrated(paths, task)) {
    transitionTask(db, paths, config, task.id, 'merged', actor, 'merger');
    if (task.specPath) archiveTask(db, paths, config, task.id, actor);
    return;
  }
  journal.mark(task.id, 'merging');
  const result = runMergeQueue(db, paths, config, { taskIds: [task.id], actor, targetBranch });
  if (!result.mergedCount) throw new Error(result.items[0]?.detail ?? 'No merge for ' + task.id);
}
async function resumeItem(ctx: Context, item: WaveCheckpoint) {
  const task = getTaskById(ctx.db, item.taskId);
  if (!task) throw new Error('Task missing: ' + item.taskId);
  if (task.status === 'archived') return;
  if (item.leaseId && task.leaseId !== item.leaseId) throw new Error('Stale claim: ' + task.id);
  if (['done', 'merged', 'merge_ready'].includes(task.status)) {
    if (
      task.status !== 'merged' &&
      item.stage !== 'merging' &&
      item.headSha &&
      task.headSha !== item.headSha
    )
      throw new Error('Submission changed since checkpoint: ' + task.id);
    integrate(ctx, item);
    return;
  }
  if (item.stage === 'failed')
    throw new Error(item.error ?? 'Failed worker. Inspect lt replay ' + task.id);
  const work = workspace(ctx, item, task);
  if (
    item.stage === 'gate_running' &&
    task.status === 'gated' &&
    task.lastGatePassed &&
    task.lastGateSha === item.headSha
  ) {
    const gate = ctx.db
      .prepare(
        'SELECT id FROM gates WHERE task_id=? AND head_sha=? AND passed=1 ORDER BY rowid DESC LIMIT 1',
      )
      .get(task.id, item.headSha ?? null);
    if (gate) ctx.journal.mark(task.id, 'gated', { gateId: String(gate.id) });
  }
  if (!['reviewing', 'verifying'].includes(task.status)) {
    await continueWorker(ctx, item, work);
    deliver(ctx, item, work);
  }
  await review(ctx, item, work);
  integrate(ctx, item);
}
export async function resumeWave(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  id?: string,
) {
  if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
  const journal = ownWave(db, id);
  try {
    for (const item of journal.run.tasks) {
      if (journal.cancelled()) throw new Error('Wave cancelled');
      await resumeItem({ db, paths, config, journal }, item);
    }
    journal.finish();
    return journal.run;
  } catch (error) {
    journal.finish(error);
    throw error;
  }
}
