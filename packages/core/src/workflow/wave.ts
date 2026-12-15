import { startWave, type WaveJournal } from './wave-state.js';
import { deliveryEvidence } from './delivery.js';
import { eventTransaction } from '../store/index.js';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isHarnessScaffoldPath, redactSecrets } from '../gates/boundary.js';
import { runDeterministicGate } from '../gates/runner.js';
import { classifyModelToProfile } from '../hooks/profile.js';
import type {
  GateIssue,
  GateReport,
  HarnessProfile,
  LatticeConfig,
  TaskRecord,
  VerdictFinding,
} from '../schema/index.js';
import { getTaskById } from '../store/index.js';
import {
  getCurrentBranch,
  getHeadSha,
  isWorkingTreeClean,
  nowIso,
  resolveRepoPaths,
  type RepoPaths,
} from '../util/index.js';
import { pendingWorkerEdits, createManagedWorktree } from '../workspace/worktree.js';
import { computeExecutionWaves, type ExecutionWavePlan, type WavePlanOptions } from './dag.js';
import {
  claimTask,
  assertLease,
  completeStep,
  reapStaleClaims,
  recordVerdict,
  releaseTask,
  submitTask,
  type StaleClaimInfo,
} from './machine.js';
import { controlPlanePathsForWorktree } from './worktree-paths.js';
import {
  listWorkflowTasks,
  getMergeTargetBranch,
  runMergeQueue,
  type MergeQueueReport,
} from './merge-queue.js';
import {
  resolveRelayDriver,
  runCrossModelRelayAsync,
  type RelayResult,
  type RelayTarget,
} from './relay.js';

export interface WaveWorkerEvent {
  taskId: string;
  phase:
    | 'started'
    | 'output'
    | 'gate_failed'
    | 'repair_started'
    | 'review_rejected'
    | 'completed'
    | 'failed';
  attempt: number;
  detail: string;
  ts: string;
}

export interface RunWaveOptions {
  target: RelayTarget;
  l1Target?: RelayTarget;
  l2Target?: RelayTarget;
  reviewTarget?: RelayTarget;
  workerProfiles?: Record<string, HarnessProfile>;
  actor?: string;
  concurrency?: number;
  maxWaves?: number;
  maxRepairRounds?: number;
  mutate?: boolean;
  autoMerge?: boolean;
  timeoutSec?: number;
  commandOverride?: string;
  reviewCommandOverride?: string;
  autoCompleteSteps?: boolean;
  onWorkerEvent?: (evt: WaveWorkerEvent) => void;
  dryRun?: boolean;
}

export interface WaveTaskRunOutcome {
  taskId: string;
  title: string;
  rigor: string;
  target?: string;
  profile?: HarnessProfile;
  worktreePath: string | null;
  branch: string | null;
  status: 'completed' | 'gate_failed' | 'review_rejected' | 'relay_failed' | 'error' | 'dry_run';
  relayExitCode: number;
  durationMs: number;
  repairAttempts: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  gatePassed?: boolean;
  gateBlockingIssues?: number;
  reviewDecision?: 'approve' | 'reject';
  finalTaskStatus: string;
  detail: string;
}

const MAX_WORKER_LOG_BYTES = 256 * 1024;

export function getWorkerLogPath(paths: RepoPaths, taskId: string): string {
  const safeId = taskId.replace(/[^a-zA-Z0-9._-]/g, '-');
  return path.join(paths.localDir, 'worker-logs', `${safeId}.log`);
}

function appendWorkerLog(logFile: string, chunk: string): void {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const safeChunk = redactSecrets(chunk).redacted;
    fs.appendFileSync(logFile, safeChunk, 'utf8');
    const st = fs.statSync(logFile);
    if (st.size > MAX_WORKER_LOG_BYTES) {
      const buf = fs.readFileSync(logFile);
      fs.writeFileSync(logFile, buf.subarray(buf.length - Math.floor(MAX_WORKER_LOG_BYTES * 0.75)));
    }
  } catch {
    // Non-fatal streaming log write
  }
}

function formatGateRepairFeedback(blockers: GateIssue[]): string {
  const lines = blockers.slice(0, 6).map((b) => {
    const loc = b.file ? ` (${b.file}${b.line ? `:${b.line}` : ''})` : '';
    const logHint = b.logRunId ? ` [log: ${b.logRunId}]` : '';
    return `- [${b.ruleId}]${loc}: ${b.message}${logHint}`;
  });
  return `Deterministic gate failed with ${blockers.length} blocker(s):\n${lines.join('\n')}`;
}

function formatReviewRepairFeedback(summary: string, findings: VerdictFinding[]): string {
  const lines = findings.slice(0, 6).map((f) => {
    const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : '';
    return `- [${f.severity}]${loc}: ${f.message}`;
  });
  return `Independent review rejected (${summary || 'see findings'}):\n${lines.join('\n')}`;
}

export interface WaveExecutionStep {
  waveNumber: number;
  taskIds: string[];
  outcomes: WaveTaskRunOutcome[];
  mergeReport?: MergeQueueReport;
}

export interface WaveRunSummary {
  runId?: string;
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  target: RelayTarget;
  reviewTarget?: RelayTarget;
  concurrency: number;
  autoMerge: boolean;
  reapedStaleClaims: StaleClaimInfo[];
  wavesExecuted: WaveExecutionStep[];
  remainingPending: number;
  awaitingMerge?: string[];
  stoppedReason: string;
}

function saveWaveStatusSnapshot(db: DatabaseSync, snapshot: Record<string, unknown>): void {
  db.prepare(
    `INSERT OR REPLACE INTO runtime_counters(scope_key, value_int, value_text, updated_at)
       VALUES (?, ?, ?, ?)`,
  ).run('wave_run:latest', 1, JSON.stringify(snapshot), nowIso());
}

export function getLatestWaveRun(db: DatabaseSync): Record<string, unknown> | null {
  try {
    const row = db
      .prepare('SELECT value_text FROM runtime_counters WHERE scope_key = ?')
      .get('wave_run:latest') as { value_text: string } | undefined;
    if (!row?.value_text) return null;
    return JSON.parse(row.value_text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function idleReason(plan: ExecutionWavePlan): string {
  if (plan.awaitingMerge?.length) return 'awaiting_merge';
  if (plan.totalPending === 0) return 'all_done';
  if (
    plan.waves.some((w) =>
      w.tasks.some((t) => ['reviewing', 'verifying', 'audit_pending'].includes(t.status)),
    )
  )
    return 'awaiting_review';
  if (plan.unscheduled.length) return 'blocked_dependencies';
  return 'no_runnable_tasks (active or reserved)';
}

export function planExecutionWaves(
  db: DatabaseSync,
  opts: WavePlanOptions = {},
  paths?: RepoPaths,
): ExecutionWavePlan {
  return computeExecutionWaves(listWorkflowTasks(db, paths), opts);
}

/**
 * Conflict-Aware Parallel DAG Wave Runner (`lt wave run`):
 * 1. Reaps any expired zombie claims before dispatching.
 * 2. Computes conflict-free parallel batches via `computeExecutionWaves` (`dependsOn` + `globsMightOverlap`).
 * 3. Spawns each task in Wave 1 concurrently across isolated Git worktrees using async headless relay.
 * 4. Runs deterministic gate (and optional cross-model review for L2) inside each worktree, isolating
 *    individual task failures so healthy siblings finish cleanly.
 * 5. When `--auto-merge` is enabled, drains completed tasks through the serial anti-regression Merge Queue
 *    and automatically advances to Wave 2, Wave 3, ... until the DAG completes or blocks.
 */
export async function runExecutionWave(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: RunWaveOptions,
): Promise<WaveRunSummary> {
  const journal = startWave(db, opts, getMergeTargetBranch(paths));
  try {
    const result = await execute({ db, paths, config }, opts, journal);
    journal.finish();
    return result;
  } catch (error) {
    journal.finish(error);
    throw error;
  }
}
async function execute(
  { db, paths, config }: { db: DatabaseSync; paths: RepoPaths; config: LatticeConfig },
  opts: RunWaveOptions,
  journal: WaveJournal,
): Promise<WaveRunSummary> {
  const startedAt = journal.run.startedAt;
  const concurrency = Math.max(1, opts.concurrency ?? 3);
  const autoMerge = Boolean(opts.autoMerge);
  const maxWaves = Math.max(1, opts.maxWaves ?? (autoMerge ? 20 : 1));
  const maxRepairRounds = Math.max(0, opts.maxRepairRounds ?? 2);
  const actor = opts.actor ?? `wave-${opts.target}`;
  const autoCompleteSteps = opts.autoCompleteSteps ?? true;

  // Fail fast BEFORE spawning expensive parallel LLM workers if autoMerge would later abort on a dirty main tree
  if (autoMerge && !opts.dryRun && paths.isGitRepo) {
    const mainClean = isWorkingTreeClean(paths.mainRepoRoot);
    const nonLatticeDirty = mainClean.dirtyFiles.filter((f) => !isHarnessScaffoldPath(f));
    if (nonLatticeDirty.length > 0) {
      throw new Error(
        `Main working tree has uncommitted code changes (${nonLatticeDirty.slice(0, 5).join(', ')}). Commit or stash before running 'lt wave --auto-merge' (or pass --no-merge).`,
      );
    }
  }

  const resolveTaskDispatch = (
    rigor: string,
  ): {
    target: RelayTarget;
    modelFamily: ReturnType<typeof resolveRelayDriver>['modelFamily'];
    profile?: HarnessProfile;
  } => {
    const chosenTarget =
      rigor === 'L2' ? (opts.l2Target ?? opts.target) : (opts.l1Target ?? opts.target);
    const driver = resolveRelayDriver(chosenTarget, '', config, paths);
    const profile =
      opts.workerProfiles?.[chosenTarget] ?? driver.profile ?? classifyModelToProfile(chosenTarget);
    return { target: chosenTarget, modelFamily: driver.modelFamily, profile };
  };

  const emitWorker = (
    taskId: string,
    phase: WaveWorkerEvent['phase'],
    attempt: number,
    detail: string,
  ) => {
    try {
      opts.onWorkerEvent?.({ taskId, phase, attempt, detail, ts: nowIso() });
    } catch {
      // Non-fatal callback error
    }
  };

  const reapRes = reapStaleClaims(db, paths, config, {
    actor: 'lattice-wave-reaper',
    dryRun: opts.dryRun,
  });

  const targetBranch = journal.run.targetBranch;
  const wavesExecuted: WaveExecutionStep[] = [];
  let stoppedReason = 'all_done';

  for (let waveNum = 1; waveNum <= maxWaves; waveNum++) {
    const wavePlan = planExecutionWaves(
      db,
      {
        targetBranch,
        includeDraft: false,
        maxConcurrency: concurrency,
      },
      paths,
    );

    if (!wavePlan.valid) {
      stoppedReason = `dag_cycle: ${wavePlan.cycles.map((c) => c.join(' -> ')).join('; ')}`;
      break;
    }

    const firstWave = wavePlan.waves[0];
    const runnable = firstWave ? firstWave.tasks.filter((t) => t.runnableNow) : [];

    if (runnable.length === 0) {
      stoppedReason = idleReason(wavePlan);
      break;
    }

    saveWaveStatusSnapshot(db, {
      state: opts.dryRun ? 'dry_run' : 'running',
      waveNumber: waveNum,
      taskIds: runnable.map((t) => t.id),
      target: opts.target,
      startedAt,
      updatedAt: nowIso(),
    });

    if (opts.dryRun) {
      wavesExecuted.push({
        waveNumber: waveNum,
        taskIds: runnable.map((t) => t.id),
        outcomes: runnable.map((t) => {
          const disp = resolveTaskDispatch(t.rigor);
          return {
            taskId: t.id,
            title: t.title,
            rigor: t.rigor,
            target: disp.target,
            profile: disp.profile,
            worktreePath: null,
            branch: `feat/${t.id}`,
            status: 'dry_run',
            relayExitCode: 0,
            durationMs: 0,
            repairAttempts: 0,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            finalTaskStatus: t.status,
            detail: `Would claim, create isolated worktree, run ${disp.target}${disp.profile ? ` (${disp.profile})` : ''} implementer (max ${maxRepairRounds} repair rounds), and gate`,
          };
        }),
      });
      stoppedReason = 'dry_run';
      break;
    }

    for (const entry of runnable)
      journal.mark(entry.id, 'planned', { target: resolveTaskDispatch(entry.rigor).target });
    // Prepare isolated worktrees & claim each runnable task sequentially (fast SQLite/git ops)
    const prepared: Array<{
      task: TaskRecord;
      target: RelayTarget;
      profile?: HarnessProfile;
      wtPath: string;
      branch: string;
      wtControlPaths: RepoPaths;
    }> = [];
    const prepErrors: WaveTaskRunOutcome[] = [];

    for (const entry of runnable) {
      const task = getTaskById(db, entry.id);
      if (!task) continue;
      const disp = resolveTaskDispatch(task.rigor);
      try {
        let wtPath = task.worktreePath;
        const defaultFeatBranch = `feat/${task.id.replace(/[^a-zA-Z0-9._-]/g, '-')}`;
        let branch =
          task.branch && task.branch !== targetBranch && task.branch !== 'HEAD'
            ? task.branch
            : defaultFeatBranch;
        if (paths.isGitRepo) {
          if (!wtPath || !fs.existsSync(wtPath) || fs.realpathSync(wtPath) === paths.mainRepoRoot) {
            const wt = createManagedWorktree(db, paths, config, {
              taskId: task.id,
              role: 'implementer',
              actor,
              branch,
            });
            wtPath = wt.path;
            branch = wt.branch;
          }
        } else {
          wtPath = paths.worktreeRoot;
        }

        if (paths.isGitRepo) {
          const actual = resolveRepoPaths(wtPath);
          if (
            !actual.isLinkedWorktree ||
            actual.mainRepoRoot !== paths.mainRepoRoot ||
            actual.worktreeRoot !== wtPath ||
            getCurrentBranch(wtPath) !== branch
          )
            throw new Error(`Expected a linked worktree for '${branch}' at ${wtPath}.`);
          const pending = pendingWorkerEdits(wtPath);
          if (pending) throw new Error(pending);
        }
        journal.mark(task.id, 'workspace_ready', { worktreePath: wtPath, branch });
        const claimed = claimTask(db, paths, config, {
          taskId: task.id,
          actor,
          modelFamily: disp.modelFamily,
          branch,
          worktreePath: wtPath,
          baseSha: paths.isGitRepo ? getHeadSha(wtPath) : undefined,
        });

        journal.claimed(claimed.task);
        const wtPaths = resolveRepoPaths(wtPath);
        prepared.push({
          task: claimed.task,
          target: disp.target,
          profile: disp.profile,
          wtPath,
          branch,
          wtControlPaths: controlPlanePathsForWorktree(paths, wtPaths),
        });
      } catch (err) {
        journal.mark(task.id, 'failed', { error: redactSecrets(String(err)).redacted });
        prepErrors.push({
          taskId: entry.id,
          title: entry.title,
          rigor: entry.rigor,
          target: disp.target,
          profile: disp.profile,
          worktreePath: null,
          branch: null,
          status: 'error',
          relayExitCode: 1,
          durationMs: 0,
          repairAttempts: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          finalTaskStatus: task.status,
          detail: `Failed to prepare worktree/claim: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    // Dispatch all prepared tasks concurrently across isolated worktrees with live log streaming!
    const relaySettled = await Promise.all(
      prepared.map(async (item) => {
        const logFile = getWorkerLogPath(paths, item.task.id);
        try {
          fs.mkdirSync(path.dirname(logFile), { recursive: true });
          fs.writeFileSync(
            logFile,
            `[${nowIso()}] Wave ${waveNum} started ${item.task.id} (${item.target}${item.profile ? `/${item.profile}` : ''}) in ${item.wtPath}\n`,
            'utf8',
          );
        } catch {
          // Non-fatal
        }
        journal.mark(item.task.id, 'worker_running');
        emitWorker(
          item.task.id,
          'started',
          0,
          `Wave ${waveNum} implementer ${item.target}${item.profile ? ` (${item.profile})` : ''}`,
        );
        try {
          const res = await runCrossModelRelayAsync(db, item.wtControlPaths, config, {
            isCancelled: journal.cancelled,
            taskId: item.task.id,
            target: item.target,
            profile: item.profile,
            mode: 'implement',
            leaseId: item.task.leaseId,
            phase: 'implement',
            actor,
            timeoutSec: opts.timeoutSec ?? 180,
            commandOverride: opts.commandOverride,
            cwdOverride: item.wtPath,
            extraEnv: {
              LATTICE_TARGET: item.target,
            },
            onOutputChunk: (chunk) => {
              appendWorkerLog(logFile, chunk);
              emitWorker(item.task.id, 'output', 0, chunk.slice(0, 200));
            },
          });
          journal.mark(item.task.id, res.exitCode === 0 ? 'worker_finished' : 'failed', {
            headSha: paths.isGitRepo ? getHeadSha(item.wtPath) : 'NO_GIT',
            error: res.exitCode ? 'Worker exit ' + res.exitCode : undefined,
          });
          return { item, logFile, res, err: null as unknown };
        } catch (err) {
          return { item, logFile, res: null as RelayResult | null, err };
        }
      }),
    );

    const outcomes: WaveTaskRunOutcome[] = [...prepErrors];

    // Post-process each completed worker with Self-Healing Repair Loop (gate -> repair -> review -> repair)
    for (const { item, logFile, res: initialRes, err } of relaySettled) {
      if (journal.cancelled()) throw new Error('Wave cancelled: ' + journal.run.runId);
      let totalDurationMs = initialRes?.durationMs ?? 0;
      let totalInputTokens = initialRes?.usage?.inputTokens ?? 0;
      let totalOutputTokens = initialRes?.usage?.outputTokens ?? 0;
      let totalCostUsd = initialRes?.usage?.costUsd ?? 0;
      let repairAttempts = 0;

      if (getTaskById(db, item.task.id)?.leaseId !== item.task.leaseId)
        throw new Error('Stale lease for ' + item.task.id);
      if (err || !initialRes) {
        releaseTask(db, paths, config, {
          taskId: item.task.id,
          actor,
          role: 'admin',
          leaseId: item.task.leaseId,
          reason: `wave worker crashed: ${err instanceof Error ? err.message : String(err)}`,
          force: true,
        });
        emitWorker(item.task.id, 'failed', 0, 'Relay threw error');
        outcomes.push({
          taskId: item.task.id,
          title: item.task.title,
          rigor: item.task.rigor,
          target: item.target,
          profile: item.profile,
          worktreePath: item.wtPath,
          branch: item.branch,
          status: 'error',
          relayExitCode: 1,
          durationMs: 0,
          repairAttempts: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          finalTaskStatus: getTaskById(db, item.task.id)?.status ?? item.task.status,
          detail: `Relay threw error: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }

      if (initialRes.exitCode !== 0) {
        releaseTask(db, paths, config, {
          taskId: item.task.id,
          actor,
          role: 'admin',
          leaseId: item.task.leaseId,
          reason: `wave worker '${item.target}' exited ${initialRes.exitCode}`,
          force: true,
        });

        emitWorker(item.task.id, 'failed', 0, `Exit ${initialRes.exitCode}`);
        outcomes.push({
          taskId: item.task.id,
          title: item.task.title,
          rigor: item.task.rigor,
          target: item.target,
          profile: item.profile,
          worktreePath: item.wtPath,
          branch: item.branch,
          status: 'relay_failed',
          relayExitCode: initialRes.exitCode,
          durationMs: totalDurationMs,
          repairAttempts: 0,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          costUsd: Math.round(totalCostUsd * 100000) / 100000,
          finalTaskStatus: getTaskById(db, item.task.id)?.status ?? item.task.status,
          detail: `Implementer '${item.target}' exited ${initialRes.exitCode}: ${initialRes.rawOutput.slice(0, 200)}`,
        });
        continue;
      }

      let lastExitCode = initialRes.exitCode;
      let gateReport: GateReport | null = null;
      let reviewDecision: 'approve' | 'reject' | undefined;
      let finalOutcome: WaveTaskRunOutcome | null = null;

      while (true) {
        const pending = paths.isGitRepo ? pendingWorkerEdits(item.wtPath) : null;
        if (pending) {
          emitWorker(item.task.id, 'failed', repairAttempts, pending);
          finalOutcome = {
            taskId: item.task.id,
            title: item.task.title,
            rigor: item.task.rigor,
            target: item.target,
            profile: item.profile,
            worktreePath: item.wtPath,
            branch: item.branch,
            status: 'error',
            relayExitCode: lastExitCode,
            durationMs: totalDurationMs,
            repairAttempts,
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            costUsd: totalCostUsd,
            finalTaskStatus: getTaskById(db, item.task.id)?.status ?? item.task.status,
            detail: pending,
          };
          break;
        }

        // 1. Deterministic Gate inside the worker worktree
        if (item.task.rigor !== 'L0') {
          journal.mark(item.task.id, 'gate_running');
          gateReport = runDeterministicGate(db, item.wtControlPaths, config, {
            taskId: item.task.id,
            mutate: opts.mutate,
            leaseId: item.task.leaseId,
            profile: item.profile,
            actor,
          });
          journal.mark(item.task.id, 'gated', {
            gateId: gateReport.id,
            headSha: gateReport.headSha,
          });
          if (!gateReport.passed) {
            const blockers = gateReport.issues.filter((i) => i.severity === 'block');
            emitWorker(
              item.task.id,
              'gate_failed',
              repairAttempts,
              `Gate failed (${blockers.length} blockers)`,
            );
            if (repairAttempts < maxRepairRounds) {
              repairAttempts += 1;
              const feedback = formatGateRepairFeedback(blockers);
              appendWorkerLog(
                logFile,
                `\n[${nowIso()}] --- Repair Round ${repairAttempts}/${maxRepairRounds} (gate) ---\n${feedback}\n`,
              );
              emitWorker(item.task.id, 'repair_started', repairAttempts, feedback.slice(0, 160));
              journal.mark(item.task.id, 'worker_running');
              const repRes = await runCrossModelRelayAsync(db, item.wtControlPaths, config, {
                isCancelled: journal.cancelled,
                taskId: item.task.id,
                target: item.target,
                profile: item.profile,
                mode: 'implement',
                leaseId: item.task.leaseId,
                phase: 'repair',
                actor,
                timeoutSec: opts.timeoutSec ?? 180,
                commandOverride: opts.commandOverride,
                cwdOverride: item.wtPath,
                extraEnv: {
                  LATTICE_TARGET: item.target,
                },
                repairFeedback: feedback,
                onOutputChunk: (chunk) => {
                  appendWorkerLog(logFile, chunk);
                  emitWorker(item.task.id, 'output', repairAttempts, chunk.slice(0, 200));
                },
              });
              journal.mark(item.task.id, repRes.exitCode === 0 ? 'worker_finished' : 'failed', {
                headSha: paths.isGitRepo ? getHeadSha(item.wtPath) : 'NO_GIT',
              });
              lastExitCode = repRes.exitCode;
              totalDurationMs += repRes.durationMs;
              totalInputTokens += repRes.usage?.inputTokens ?? 0;
              totalOutputTokens += repRes.usage?.outputTokens ?? 0;
              totalCostUsd += repRes.usage?.costUsd ?? 0;
              if (repRes.exitCode !== 0) {
                finalOutcome = {
                  taskId: item.task.id,
                  title: item.task.title,
                  rigor: item.task.rigor,
                  target: item.target,
                  profile: item.profile,
                  worktreePath: item.wtPath,
                  branch: item.branch,
                  status: 'relay_failed',
                  relayExitCode: repRes.exitCode,
                  durationMs: totalDurationMs,
                  repairAttempts,
                  inputTokens: totalInputTokens,
                  outputTokens: totalOutputTokens,
                  costUsd: Math.round(totalCostUsd * 100000) / 100000,
                  gatePassed: false,
                  gateBlockingIssues: blockers.length,
                  finalTaskStatus: getTaskById(db, item.task.id)?.status ?? item.task.status,
                  detail: `Repair round ${repairAttempts} exited ${repRes.exitCode}: ${repRes.rawOutput.slice(0, 200)}`,
                };
                break;
              }
              continue;
            }

            finalOutcome = {
              taskId: item.task.id,
              title: item.task.title,
              rigor: item.task.rigor,
              target: item.target,
              profile: item.profile,
              worktreePath: item.wtPath,
              branch: item.branch,
              status: 'gate_failed',
              relayExitCode: lastExitCode,
              durationMs: totalDurationMs,
              repairAttempts,
              inputTokens: totalInputTokens,
              outputTokens: totalOutputTokens,
              costUsd: Math.round(totalCostUsd * 100000) / 100000,
              gatePassed: false,
              gateBlockingIssues: blockers.length,
              finalTaskStatus: getTaskById(db, item.task.id)?.status ?? item.task.status,
              detail: `Gate failed after ${repairAttempts} repair round(s) (${blockers.length} blockers): ${blockers
                .slice(0, 2)
                .map((b) => `[${b.ruleId}] ${b.message}`)
                .join('; ')}`,
            };
            break;
          }
        }

        let submitted: TaskRecord;
        try {
          const evidence = deliveryEvidence(item.wtControlPaths, item.task, gateReport);
          if (!evidence)
            throw new Error(
              'Awaiting delivery evidence for ' +
                item.task.id +
                ' (' +
                item.task.delivery +
                '). Provide a committed artifact or verification command result.',
            );
          journal.mark(item.task.id, 'delivery_checked', { evidence, headSha: evidence.headSha });
          submitted = eventTransaction(
            db,
            { streamPath: paths.streamPath, syncMode: config.syncMode },
            () => {
              const latest = getTaskById(db, item.task.id)!;
              assertLease(latest, item.task.leaseId);
              if (autoCompleteSteps)
                for (const step of latest.steps)
                  if (!step.done)
                    completeStep(db, item.wtControlPaths, config, latest.id, step.id, actor);
              return submitTask(db, item.wtControlPaths, config, {
                taskId: latest.id,
                actor,
                leaseId: item.task.leaseId,
                deliveryEvidence: evidence,
              });
            },
          );
          journal.mark(item.task.id, 'submitted');
        } catch (subErr) {
          finalOutcome = {
            taskId: item.task.id,
            title: item.task.title,
            rigor: item.task.rigor,
            target: item.target,
            profile: item.profile,
            worktreePath: item.wtPath,
            branch: item.branch,
            status: 'error',
            relayExitCode: lastExitCode,
            durationMs: totalDurationMs,
            repairAttempts,
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            costUsd: Math.round(totalCostUsd * 100000) / 100000,
            gatePassed: gateReport?.passed,
            finalTaskStatus: getTaskById(db, item.task.id)?.status ?? item.task.status,
            detail: `Submit failed: ${subErr instanceof Error ? subErr.message : String(subErr)}`,
          };
          break;
        }

        // 4. Optional cross-model review relay for L2 tasks (with Repair Loop on reject!)
        if (submitted.status === 'reviewing' && opts.reviewTarget) {
          try {
            journal.mark(item.task.id, 'review_running');
            const revRes = await runCrossModelRelayAsync(db, item.wtControlPaths, config, {
              isCancelled: journal.cancelled,
              taskId: item.task.id,
              target: opts.reviewTarget,
              profile: opts.workerProfiles?.[opts.reviewTarget] ?? 'frontier',
              mode: 'review',
              leaseId: item.task.leaseId,
              phase: 'review',
              actor: `wave-reviewer-${opts.reviewTarget}`,
              timeoutSec: opts.timeoutSec ?? 120,
              commandOverride: opts.reviewCommandOverride,
              cwdOverride: item.wtPath,
            });
            totalDurationMs += revRes.durationMs;
            totalInputTokens += revRes.usage?.inputTokens ?? 0;
            totalOutputTokens += revRes.usage?.outputTokens ?? 0;
            totalCostUsd += revRes.usage?.costUsd ?? 0;
            if (revRes.exitCode !== 0 || !revRes.verdict)
              throw new Error('Review failed with exit ' + revRes.exitCode);
            reviewDecision = revRes.verdict.decision;
            journal.mark(item.task.id, 'reviewed');

            if (reviewDecision === 'reject') {
              const latestAfterReject = getTaskById(db, item.task.id);
              const escalated = Boolean(
                revRes.escalated || latestAfterReject?.status === 'escalated',
              );
              emitWorker(
                item.task.id,
                'review_rejected',
                repairAttempts,
                revRes.verdict?.summary ?? 'Rejected by reviewer',
              );

              if (!escalated && repairAttempts < maxRepairRounds) {
                repairAttempts += 1;
                const feedback = formatReviewRepairFeedback(
                  revRes.verdict?.summary ?? '',
                  revRes.verdict?.findings ?? [],
                );
                appendWorkerLog(
                  logFile,
                  `\n[${nowIso()}] --- Repair Round ${repairAttempts}/${maxRepairRounds} (review) ---\n${feedback}\n`,
                );
                emitWorker(item.task.id, 'repair_started', repairAttempts, feedback.slice(0, 160));
                journal.mark(item.task.id, 'worker_running');
                const repRes = await runCrossModelRelayAsync(db, item.wtControlPaths, config, {
                  isCancelled: journal.cancelled,
                  taskId: item.task.id,
                  target: item.target,
                  profile: item.profile,
                  mode: 'implement',
                  leaseId: item.task.leaseId,
                  phase: 'repair',
                  actor,
                  timeoutSec: opts.timeoutSec ?? 180,
                  commandOverride: opts.commandOverride,
                  cwdOverride: item.wtPath,
                  repairFeedback: feedback,
                  onOutputChunk: (chunk) => {
                    appendWorkerLog(logFile, chunk);
                    emitWorker(item.task.id, 'output', repairAttempts, chunk.slice(0, 200));
                  },
                });
                journal.mark(item.task.id, repRes.exitCode === 0 ? 'worker_finished' : 'failed', {
                  headSha: paths.isGitRepo ? getHeadSha(item.wtPath) : 'NO_GIT',
                });
                lastExitCode = repRes.exitCode;
                totalDurationMs += repRes.durationMs;
                totalInputTokens += repRes.usage?.inputTokens ?? 0;
                totalOutputTokens += repRes.usage?.outputTokens ?? 0;
                totalCostUsd += repRes.usage?.costUsd ?? 0;
                if (repRes.exitCode !== 0) {
                  finalOutcome = {
                    taskId: item.task.id,
                    title: item.task.title,
                    rigor: item.task.rigor,
                    target: item.target,
                    profile: item.profile,
                    worktreePath: item.wtPath,
                    branch: item.branch,
                    status: 'relay_failed',
                    relayExitCode: repRes.exitCode,
                    durationMs: totalDurationMs,
                    repairAttempts,
                    inputTokens: totalInputTokens,
                    outputTokens: totalOutputTokens,
                    costUsd: Math.round(totalCostUsd * 100000) / 100000,
                    gatePassed: gateReport?.passed ?? true,
                    reviewDecision: 'reject',
                    finalTaskStatus: getTaskById(db, item.task.id)?.status ?? submitted.status,
                    detail: `Review repair round ${repairAttempts} exited ${repRes.exitCode}`,
                  };
                  break;
                }
                continue;
              }

              finalOutcome = {
                taskId: item.task.id,
                title: item.task.title,
                rigor: item.task.rigor,
                target: item.target,
                profile: item.profile,
                worktreePath: item.wtPath,
                branch: item.branch,
                status: 'review_rejected',
                relayExitCode: lastExitCode,
                durationMs: totalDurationMs,
                repairAttempts,
                inputTokens: totalInputTokens,
                outputTokens: totalOutputTokens,
                costUsd: Math.round(totalCostUsd * 100000) / 100000,
                gatePassed: gateReport?.passed ?? true,
                reviewDecision: 'reject',
                finalTaskStatus: latestAfterReject?.status ?? submitted.status,
                detail: `Rejected by ${opts.reviewTarget} after ${repairAttempts} repair round(s): ${revRes.verdict?.summary ?? 'see verdict'}`,
              };
              break;
            }

            // When autoMerge is enabled and both deterministic gate (all AC verify commands on HEAD SHA)
            // and independent cross-model review approved, advance L2 `verifying -> merge_ready` so
            // serial merge-queue can merge and unlock downstream DAG waves.
            if (
              !config.requireIndependentVerify &&
              reviewDecision === 'approve' &&
              autoMerge &&
              gateReport?.passed
            ) {
              const postRev = getTaskById(db, item.task.id);
              if (postRev?.status === 'verifying') {
                recordVerdict(db, paths, config, {
                  taskId: item.task.id,
                  kind: 'verify',
                  automatic: true,
                  leaseId: item.task.leaseId,
                  decision: 'approve',
                  actor: 'lattice-wave-verifier',
                  role: 'verifier',
                  modelFamily: revRes.modelFamily,
                  summary:
                    'Auto-verified: deterministic gate and AC verify commands passed on exact HEAD SHA after independent cross-model review.',
                });
              }
            }
          } catch (revErr) {
            finalOutcome = {
              taskId: item.task.id,
              title: item.task.title,
              rigor: item.task.rigor,
              target: item.target,
              profile: item.profile,
              worktreePath: item.wtPath,
              branch: item.branch,
              status: 'error',
              relayExitCode: lastExitCode,
              durationMs: totalDurationMs,
              repairAttempts,
              inputTokens: totalInputTokens,
              outputTokens: totalOutputTokens,
              costUsd: Math.round(totalCostUsd * 100000) / 100000,
              gatePassed: gateReport?.passed ?? true,
              finalTaskStatus: getTaskById(db, item.task.id)?.status ?? submitted.status,
              detail: `Review relay failed: ${revErr instanceof Error ? revErr.message : String(revErr)}`,
            };
            break;
          }
        }

        const finalStatus = getTaskById(db, item.task.id)?.status ?? submitted.status;
        emitWorker(item.task.id, 'completed', repairAttempts, `Completed (${finalStatus})`);
        finalOutcome = {
          taskId: item.task.id,
          title: item.task.title,
          rigor: item.task.rigor,
          target: item.target,
          profile: item.profile,
          worktreePath: item.wtPath,
          branch: item.branch,
          status: 'completed',
          relayExitCode: lastExitCode,
          durationMs: totalDurationMs,
          repairAttempts,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          costUsd: Math.round(totalCostUsd * 100000) / 100000,
          gatePassed: gateReport?.passed ?? true,
          reviewDecision,
          finalTaskStatus: finalStatus,
          detail: `Completed (${item.target}${item.profile ? `/${item.profile}` : ''}) and passed gate${repairAttempts > 0 ? ` after ${repairAttempts} repair round(s)` : ''} (${finalStatus})`,
        };
        break;
      }

      if (finalOutcome) {
        outcomes.push(finalOutcome);
      }
    }

    for (const outcome of outcomes)
      if (outcome.status !== 'completed')
        journal.mark(outcome.taskId, 'failed', { error: redactSecrets(outcome.detail).redacted });
    journal.reconcile();
    let mergeReport: MergeQueueReport | undefined;
    if (autoMerge && paths.isGitRepo) {
      const mergeIds = outcomes
        .filter(
          (o) =>
            o.status === 'completed' &&
            (o.finalTaskStatus === 'done' || o.finalTaskStatus === 'merge_ready'),
        )
        .map((o) => o.taskId);
      if (mergeIds.length > 0) {
        for (const id of mergeIds) journal.mark(id, 'merging');
        mergeReport = runMergeQueue(db, paths, config, {
          taskIds: mergeIds,
          targetBranch,
          actor: `${actor}-merger`,
          cleanup: true,
        });
        for (const item of mergeReport.items)
          if (item.status !== 'merged')
            journal.mark(item.taskId, 'merging', { error: redactSecrets(item.detail).redacted });
        journal.reconcile();
      }
    }

    wavesExecuted.push({
      waveNumber: waveNum,
      taskIds: runnable.map((t) => t.id),
      outcomes,
      mergeReport,
    });

    const anySucceeded = outcomes.some((o) => o.status === 'completed');
    if (!autoMerge) {
      stoppedReason = outcomes.some((o) => ['reviewing', 'verifying'].includes(o.finalTaskStatus))
        ? 'awaiting_review'
        : 'wave_completed_awaiting_merge';
      break;
    }
    if (!anySucceeded || (mergeReport && mergeReport.mergedCount === 0)) {
      stoppedReason = 'no_progress_in_wave';
      break;
    }
  }

  const finalPlan = planExecutionWaves(db, { includeDraft: true, targetBranch }, paths);
  if (wavesExecuted.some((w) => w.mergeReport?.failedCount)) {
    stoppedReason = 'merge_failed';
  } else if (
    finalPlan.awaitingMerge?.length &&
    !finalPlan.waves.some((w) => w.tasks.some((t) => t.runnableNow)) &&
    (stoppedReason === 'all_done' || stoppedReason.startsWith('no_runnable_tasks'))
  ) {
    stoppedReason = 'awaiting_merge';
  }
  if (stoppedReason === 'all_done' && finalPlan.totalPending > 0) {
    stoppedReason = wavesExecuted.length >= maxWaves ? 'max_waves_reached' : 'awaiting_spec_ready';
  }
  const finishedAt = nowIso();
  const summary: WaveRunSummary = {
    runId: opts.dryRun ? undefined : journal.run.runId,
    startedAt,
    finishedAt,
    dryRun: Boolean(opts.dryRun),
    target: opts.target,
    reviewTarget: opts.reviewTarget,
    concurrency,
    autoMerge,
    reapedStaleClaims: reapRes.reaped,
    wavesExecuted,
    remainingPending: finalPlan.totalPending,
    awaitingMerge: finalPlan.awaitingMerge,
    stoppedReason,
  };

  saveWaveStatusSnapshot(db, {
    state: 'finished',
    ...summary,
  });

  return summary;
}
