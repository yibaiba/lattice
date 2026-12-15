import type { Command } from 'commander';
import { openCtx, printOut, type CliGlobals } from '../cli-context.js';
import {
  applyTaskPlan,
  parseTaskPlanFile,
  previewTaskPlan,
  type ExecutionWavePlan,
} from '@lattice/core';

export function formatWavePlanHuman(wp: ExecutionWavePlan): string {
  if (!wp.valid) {
    return `Invalid DAG — cycles detected:\n${wp.cycles.map((c) => `  - ${c.join(' -> ')}`).join('\n')}`;
  }
  if (!wp.totalPending && !wp.awaitingMerge?.length) return 'No pending tasks in DAG.';
  const lines: string[] = [];
  if (wp.awaitingMerge?.length)
    lines.push(`Awaiting merge: ${wp.awaitingMerge.join(', ')}. Run 'lt merge-queue'.`);
  for (const w of wp.waves) {
    lines.push(
      `Wave ${w.waveIndex} (${w.tasks.length} parallel task(s)${w.conflictDeferrals > 0 ? `, ${w.conflictDeferrals} deferred by file overlap` : ''}):`,
    );
    for (const t of w.tasks) {
      const deps = t.dependsOn.length > 0 ? ` deps=[${t.dependsOn.join(',')}]` : '';
      const deferred =
        t.deferredByConflictWith.length > 0
          ? ` ⚠️ deferred-conflict=[${t.deferredByConflictWith.join(',')}]`
          : '';
      lines.push(
        `  ${t.runnableNow ? '▶' : '·'} ${t.id} [${t.rigor}/${t.status}] ${t.title}${deps}${deferred}`,
      );
    }
  }
  if (wp.unscheduled.length > 0) {
    lines.push('Unscheduled:');
    for (const u of wp.unscheduled) lines.push(`  ! ${u.id}: ${u.reason}`);
  }
  return lines.join('\n');
}

export function registerPlan(program: Command, { globalJson, globalCwd }: CliGlobals): void {
  const planCmd = program
    .command('plan')
    .description('Validate and apply declarative YAML/JSON multi-task DAG plans');

  planCmd
    .command('preview <file>')
    .description('Validate a YAML/JSON plan (cycle check + wave preview) without writing anything')
    .action((file: string) => {
      const { config, db, paths } = openCtx(globalCwd());
      try {
        const plan = parseTaskPlanFile(file);
        const preview = previewTaskPlan(db, config, plan, paths);
        printOut(
          preview,
          globalJson(),
          (preview.valid ? `Plan OK (${preview.taskCount} tasks)\n` : 'Plan INVALID:\n') +
            (preview.errors.length > 0
              ? preview.errors.map((e) => `  ERROR ${e}`).join('\n') + '\n'
              : '') +
            (preview.warnings.length > 0
              ? preview.warnings.map((w) => `  WARN  ${w}`).join('\n') + '\n'
              : '') +
            formatWavePlanHuman(preview.wavePlan),
        );
        if (!preview.valid) process.exitCode = 1;
      } finally {
        db.close();
      }
    });

  planCmd
    .command('apply <file>')
    .description('Atomically validate and create all tasks & specs in a YAML/JSON DAG plan')
    .option('--dry-run', 'Preview without creating tasks', false)
    .option('--actor <actor>', 'Creator actor')
    .action((file: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const plan = parseTaskPlanFile(file);
        const res = applyTaskPlan(db, paths, config, plan, {
          actor: (opts.actor as string | undefined) ?? identity.actor,
          dryRun: Boolean(opts.dryRun),
        });
        printOut(
          res,
          globalJson(),
          (res.dryRun
            ? `[DRY RUN] Plan valid (${res.preview.taskCount} tasks)\n`
            : `Created ${res.created.length} task(s): ${res.created.map((t) => t.id).join(', ')}\n`) +
            formatWavePlanHuman(res.preview.wavePlan),
        );
      } finally {
        db.close();
      }
    });
}
