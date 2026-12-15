import type { Command } from 'commander';
import { openCtx, printOut, type CliGlobals } from '../cli-context.js';
import { runMergeQueueAsync, type RelayTarget } from '@lattice/core';

export function registerMergeQueue(program: Command, { globalJson, globalCwd }: CliGlobals): void {
  program
    .command('merge-queue')
    .description('Serial anti-regression merge queue: rebase -> re-gate -> merge -> cleanup')
    .option('--task <id...>', 'Explicit task IDs to merge (defaults to all mergeable branch tasks)')
    .option(
      '--target-branch <branch>',
      'Expected target branch, which must be checked out in the main worktree',
    )
    .option('--no-ff', 'Use --no-ff merge commit instead of fast-forward')
    .option('--skip-gate', 'Skip post-rebase integration gate (not recommended)', false)
    .option('--no-cleanup', 'Keep worktree and branch after merge')
    .option(
      '--resolve-with <client>',
      'Optional AI client to resolve rebase conflicts inside isolated worktree before re-gating',
    )
    .option('--resolve-cmd <cmd>', 'Custom shell command override for conflict resolver')
    .option('--dry-run', 'Preview merge queue order without modifying git', false)
    .action(async (opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const rep = await runMergeQueueAsync(db, paths, config, {
          taskIds: opts.task as string[] | undefined,
          targetBranch: opts.targetBranch as string | undefined,
          actor: identity.actor,
          noFastForward: opts.ff === false,
          skipGate: Boolean(opts.skipGate),
          cleanup: opts.cleanup !== false,
          resolveWith: opts.resolveWith as RelayTarget | undefined,
          resolveCommandOverride: opts.resolveCmd as string | undefined,
          dryRun: Boolean(opts.dryRun),
        });
        printOut(
          rep,
          globalJson(),
          rep.queued === 0
            ? `Merge queue empty for target '${rep.targetBranch}'.`
            : `Merge Queue -> '${rep.targetBranch}' (merged=${rep.mergedCount}/${rep.queued}, failed=${rep.failedCount}):\n` +
                rep.items
                  .map(
                    (i) => `  [${i.status.toUpperCase()}] ${i.taskId} (${i.branch}): ${i.detail}`,
                  )
                  .join('\n'),
        );
        if (rep.failedCount > 0) process.exitCode = 1;
      } finally {
        db.close();
      }
    });
}
