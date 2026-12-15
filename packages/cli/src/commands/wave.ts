import type { Command } from 'commander';
import { openCtx, printOut, type CliGlobals } from '../cli-context.js';
import {
  detectInstalledHeadlessClients,
  getMergeTargetBranch,
  planExecutionWaves,
  waveStatus,
  cancelWave,
  resumeWave,
  resolveEffectiveRoute,
  runExecutionWave,
  validateWaveRouteReadiness,
  type RelayTarget,
  type WaveRunSummary,
} from '@lattice/core';
import { formatWavePlanHuman } from './plan.js';

const attachWaveRunOptions = (cmd: Command): Command =>
  cmd
    .option(
      '--target <client>',
      'Default implementer CLI target override (auto-resolved from `lt route` if omitted)',
    )
    .option('--l1-target <client>', 'Implementer CLI target override for L1 tasks')
    .option('--l2-target <client>', 'Implementer CLI target override for L2 tasks')
    .option('--review-target <client>', 'Cross-model reviewer override for L2 tasks')
    .option('--no-review', 'Disable automatic cross-model reviewer on L2 tasks')
    .option('--concurrency <n>', 'Max concurrent worktrees per wave')
    .option('--max-waves <n>', 'Max waves to advance automatically')
    .option('--max-repair-rounds <n>', 'Max self-healing repair loops on gate/review failure')
    .option('--mutate', 'Include isolated diff mutation probe in worker gate', false)
    .option('--auto-merge', 'Drain passed tasks through serial merge-queue (default: on)')
    .option('--no-merge', 'Leave passed task branches unmerged instead of running merge-queue')
    .option('--timeout <sec>', 'Per-worker timeout seconds', '180')
    .option('--cmd-override <cmd>', 'Custom shell command override for implementer worker')
    .option('--review-cmd-override <cmd>', 'Custom shell command override for reviewer worker')
    .option('--dry-run', 'Preview runnable wave without spawning workers', false);

const mergeWaveRunOpts = (
  opts: Record<string, unknown>,
  cmd?: Command,
): Record<string, unknown> => {
  const parent = cmd?.parent;
  if (!parent || parent.name() !== 'wave') return opts;
  const parentOpts = parent.opts() as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...opts };
  for (const key of Object.keys(parentOpts)) {
    if (cmd.getOptionValueSource(key) !== 'cli' && parent.getOptionValueSource(key) === 'cli') {
      merged[key] = parentOpts[key];
    }
  }
  return merged;
};

async function executeWaveRun(
  rawOpts: Record<string, unknown>,
  cmd: Command,
  { globalCwd, globalJson }: CliGlobals,
) {
  const opts = mergeWaveRunOpts(rawOpts, cmd);
  const { paths, config, identity, db } = openCtx(globalCwd());
  try {
    const detected = detectInstalledHeadlessClients();
    const explicitAutoMerge =
      opts.merge === false ? false : opts.autoMerge === true ? true : undefined;
    const route = resolveEffectiveRoute(paths, config, detected, {
      target: opts.target as string | undefined,
      l1Target: opts.l1Target as string | undefined,
      l2Target: opts.l2Target as string | undefined,
      reviewTarget: opts.reviewTarget as string | undefined,
      concurrency: opts.concurrency ? Number.parseInt(opts.concurrency as string, 10) : undefined,
      autoMerge: explicitAutoMerge,
      maxRepairRounds: opts.maxRepairRounds
        ? Number.parseInt(opts.maxRepairRounds as string, 10)
        : undefined,
      localIdentityMode: identity.mode,
    });

    const readiness = validateWaveRouteReadiness(route, {
      dryRun: Boolean(opts.dryRun),
      hasExplicitTarget: Boolean(opts.target || opts.l1Target || opts.l2Target),
      hasCommandOverride: Boolean(opts.cmdOverride),
    });
    if (!readiness.ok) {
      throw new Error(readiness.error);
    }

    const res = await runExecutionWave(db, paths, config, {
      target: route.defaultWorker as RelayTarget,
      l1Target: route.l1Worker as RelayTarget,
      l2Target: route.l2Worker as RelayTarget,
      reviewTarget: opts.review === false ? undefined : (route.reviewer as RelayTarget | undefined),
      workerProfiles: route.workerProfiles,
      actor: identity.actor,
      concurrency: route.concurrency,
      maxWaves: opts.maxWaves ? Number.parseInt(opts.maxWaves as string, 10) : undefined,
      maxRepairRounds: route.maxRepairRounds,
      mutate: Boolean(opts.mutate),
      autoMerge: route.autoMerge,
      timeoutSec: Number.parseInt((opts.timeout as string | undefined) ?? '180', 10),
      commandOverride: opts.cmdOverride as string | undefined,
      reviewCommandOverride: opts.reviewCmdOverride as string | undefined,
      dryRun: Boolean(opts.dryRun),
    });
    printOut({ ...res, route }, globalJson(), formatWaveResult(res, route, opts.review !== false));
    if (!res.dryRun && waveFailed(res)) process.exitCode = 1;
  } finally {
    db.close();
  }
}

function waveFailed(res: WaveRunSummary): boolean {
  if (res.stoppedReason === 'no_progress_in_wave' || res.stoppedReason.startsWith('dag_cycle:'))
    return true;
  return res.wavesExecuted.some(
    (w) => Boolean(w.mergeReport?.failedCount) || w.outcomes.some((o) => o.status !== 'completed'),
  );
}

function formatWaveResult(
  res: WaveRunSummary,
  route: ReturnType<typeof resolveEffectiveRoute>,
  review: boolean,
): string {
  const routeSummary =
    route.l1Worker !== route.l2Worker
      ? `L1=${route.l1Worker}, L2=${route.l2Worker}${route.reviewer && review ? `, review=${route.reviewer}` : ''}`
      : `worker=${route.defaultWorker}${route.reviewer && review ? `, review=${route.reviewer}` : ''}`;
  const failedTargets = [
    ...new Set(
      res.wavesExecuted
        .flatMap((w) => w.outcomes)
        .filter((o) => o.status !== 'completed' && o.status !== 'dry_run')
        .map((o) => o.target)
        .filter((t): t is string => Boolean(t)),
    ),
  ];
  const alternativeTargets = [
    ...new Set([...route.detectedHeadlessClients, ...Object.keys(route.drivers)]),
  ].filter((c) => !failedTargets.includes(c));
  return [
    `Wave Run (${res.dryRun ? 'DRY RUN' : res.stoppedReason}) [${routeSummary}, merge=${route.autoMerge ? 'auto' : 'off'}] — ${res.wavesExecuted.length} wave(s), remaining=${res.remainingPending}`,
    ...res.wavesExecuted.flatMap((w) => [
      `  Wave ${w.waveNumber}: ${w.taskIds.join(', ')}`,
      ...w.outcomes.map(
        (o) =>
          `    [${o.status}] ${o.taskId} -> ${o.finalTaskStatus}${o.target ? ` (${o.target}${o.profile ? `/${o.profile}` : ''})` : ''}${o.repairAttempts > 0 ? ` (repairs=${o.repairAttempts})` : ''}${o.costUsd > 0 ? ` ($${o.costUsd.toFixed(4)})` : ''} — ${o.detail}`,
      ),
      ...(w.mergeReport
        ? [
            `    MergeQueue: merged=${w.mergeReport.mergedCount}/${w.mergeReport.queued}, failed=${w.mergeReport.failedCount}`,
            ...w.mergeReport.items
              .filter((i) => i.status !== 'merged')
              .map((i) => `      [${i.status}] ${i.taskId} — ${i.detail}`),
          ]
        : []),
    ]),
    ...(res.awaitingMerge?.length
      ? [`Awaiting merge: ${res.awaitingMerge.join(', ')}. Run 'lt merge-queue'.`]
      : []),
    ...(!res.dryRun && failedTargets.length > 0 && alternativeTargets.length > 0
      ? [
          `Hint: If '${failedTargets.join('/')}' is unavailable or unauthenticated, switch with 'lt route set --worker ${alternativeTargets[0]}' (other detected: ${alternativeTargets.join(', ')}).`,
        ]
      : []),
  ].join('\n');
}

export function registerWave(program: Command, { globalJson, globalCwd }: CliGlobals): void {
  const run = (opts: Record<string, unknown>, cmd: Command) =>
    executeWaveRun(opts, cmd, { globalCwd, globalJson });
  const waveCmd = attachWaveRunOptions(
    program
      .command('wave')
      .description(
        'Zero-flag parallel DAG wave runner (uses `lt route` defaults + auto-merge; subcommands: plan, run)',
      ),
  ).action(run);

  for (const action of ['status', 'resume', 'cancel'] as const) {
    waveCmd
      .command(action + (action === 'cancel' ? ' <runId>' : ' [runId]'))
      .description(action + ' a persisted wave run')
      .action(async (id?: string) => {
        const { db, paths, config } = openCtx(globalCwd(), action === 'resume');
        try {
          const run =
            action === 'status'
              ? waveStatus(db, id)
              : action === 'cancel'
                ? cancelWave(db, id!)
                : await resumeWave(db, paths, config, id);
          printOut(
            run,
            globalJson(),
            run
              ? [
                  `${run.runId} ${run.state}`,
                  ...run.tasks.map((t) =>
                    [t.taskId, t.stage, t.worktreePath, t.error].filter(Boolean).join(' '),
                  ),
                  run.error,
                ]
                  .filter(Boolean)
                  .join('\n')
              : 'No saved wave runs',
          );
        } finally {
          db.close();
        }
      });
  }
  waveCmd
    .command('plan')
    .description('Preview conflict-free parallel execution waves for all pending tasks')
    .option('--concurrency <n>', 'Max parallel tasks per wave')
    .option('--exclude-draft', 'Exclude draft L2 tasks from wave planning', false)
    .action((rawOpts, cmd) => {
      const opts = mergeWaveRunOpts(rawOpts, cmd);
      const { db, paths, config, identity } = openCtx(globalCwd());
      try {
        const wp = planExecutionWaves(
          db,
          {
            includeDraft: !opts.excludeDraft,
            targetBranch: getMergeTargetBranch(paths),
            maxConcurrency: opts.concurrency
              ? Number.parseInt(String(opts.concurrency), 10)
              : resolveEffectiveRoute(paths, config, detectInstalledHeadlessClients(), {
                  localIdentityMode: identity.mode,
                }).concurrency,
          },
          paths,
        );
        printOut(wp, globalJson(), formatWavePlanHuman(wp));
        if (!wp.valid) process.exitCode = 1;
      } finally {
        db.close();
      }
    });

  attachWaveRunOptions(
    waveCmd
      .command('run')
      .description('Dispatch conflict-free ready tasks concurrently across isolated worktrees'),
  ).action(run);
}
