import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import {
  appendAddedDeltasToChangeDoc,
  archiveTask,
  claimTask,
  collectDiffTaskSeed,
  collectRecentCuredCommands,
  completeStep,
  computeBlastRadius,
  createManagedWorktree,
  createTask,
  extractDecisionsFromChangeDoc,
  finishSessionHandoff,
  getMergeTargetBranch,
  getNextStep,
  getTaskById,
  isAwaitingMerge,
  isHarnessHygieneExcludedPath,
  isWorkingTreeClean,
  listCheckpoints,
  matchGlobList,
  matchLivingSpecDomain,
  resolveActiveTask,
  resolveRepoPaths,
  rollbackToCheckpoint,
  runDeterministicGate,
  saveLesson,
  searchMemory,
  submitTask,
  type LatticeConfig,
  type LessonRecord,
  type MemorySearchHit,
  type RepoPaths,
  type Rigor,
} from '@lattice/core';
import type { DatabaseSync } from 'node:sqlite';
import { openCtx, printOut, type CliGlobals } from '../cli-context.js';

function composeDesignNotes(
  notes: string | undefined,
  decisions: string[] | undefined,
): string | undefined {
  const cleanNotes = notes?.trim() ?? '';
  const cleanDecisions = (decisions ?? []).map((d) => d.trim()).filter(Boolean);
  if (!cleanNotes && cleanDecisions.length === 0) return undefined;
  const parts: string[] = [];
  if (cleanNotes) parts.push(cleanNotes);
  if (cleanDecisions.length > 0) {
    parts.push(`### Decisions\n${cleanDecisions.map((d) => `- ${d}`).join('\n')}`);
  }
  return parts.join('\n\n');
}

function mergeUniqueDecisions(explicit: string[] | undefined, extracted: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...(explicit ?? []), ...extracted]) {
    const clean = raw.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function parseLessonEntry(
  raw: string,
  fallbackTrigger: string,
): { trigger: string; rule: string; fixPattern?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split('::').map((p) => p.trim());
  if (parts.length >= 3 && parts[0] && parts[1]) {
    return { trigger: parts[0], rule: parts[1], fixPattern: parts.slice(2).join('::').trim() };
  }
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { trigger: parts[0], rule: parts[1] };
  }
  return { trigger: fallbackTrigger, rule: trimmed };
}

function persistDoneLessons(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  actor: string,
  entries: string[] | undefined,
  pathGlobs: string[],
  fallbackTrigger: string,
): LessonRecord[] {
  const saved: LessonRecord[] = [];
  for (const raw of entries ?? []) {
    const parsed = parseLessonEntry(raw, fallbackTrigger);
    if (!parsed) continue;
    saved.push(
      saveLesson(db, paths, config, {
        actor,
        trigger: parsed.trigger,
        rule: parsed.rule,
        fixPattern: parsed.fixPattern,
        pathGlobs: pathGlobs.length > 0 ? pathGlobs : ['**/*'],
      }),
    );
  }
  return saved;
}

function recallTaskHindsight(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  queryParts: Array<string | undefined | null>,
): MemorySearchHit[] {
  const query = queryParts
    .map((p) => p?.trim() ?? '')
    .filter(Boolean)
    .join(' ');
  if (!query) return [];
  try {
    const hits = searchMemory(db, paths, query, 6, config);
    const relevant = hits.filter(
      (h) =>
        h.source === 'lesson' ||
        h.source === 'state' ||
        (h.source === 'session' && h.snippet.includes('Decisions:')),
    );
    return relevant.slice(0, 2);
  } catch {
    return [];
  }
}

function formatHindsightBlock(hits: MemorySearchHit[]): string {
  if (hits.length === 0) return '';
  return '\n  hindsight:\n' + hits.map((h) => `    - [${h.source}] ${h.snippet}`).join('\n');
}

export function registerFlowCommands(
  program: Command,
  { globalJson, globalCwd }: CliGlobals,
): void {
  // --- 1. lt start <title-or-taskId> ---
  program
    .command('start <target>')
    .description(
      'Start work in one step: claim an existing task ID or create & claim a new scoped L1 task',
    )
    .option(
      '--from-diff [baseRef]',
      'Retroactively scope a new task from current git diff & untracked files',
    )
    .option(
      '--from-blast <ref...>',
      'Auto-populate allow globs & context refs from `lt blast <file#symbol>`',
    )
    .option('--blast-depth <n>', 'BFS hop depth when using --from-blast (1-5)', '2')
    .option('--allow <glob...>', 'Allowed path globs')
    .option('--deny <glob...>', 'Forbidden path globs')
    .option('--rigor <rigor>', 'Rigor level for new task: L0|L1|L2 (default L1)')
    .option('--domain <name>', 'Target Living Spec domain')
    .option('--goal <text>', 'Task goal statement')
    .option(
      '--notes <text>',
      'Design notes, architecture approach, or key risks for ## Design & Notes',
    )
    .option(
      '--decision <text...>',
      'Confirmed business or design decision(s) recorded in ## Design & Notes and Hindsight',
    )
    .option('--step <title...>', 'Atomic micro-steps')
    .option('--ac <spec...>', 'Acceptance criteria in "ID:text[::verifyCmd]" format')
    .option('--strict', 'Enforce allow globs as hard blocks', false)
    .option('--wt', 'Create and attach an isolated Git worktree for this task', false)
    .option(
      '--quick',
      'Skip minimal upfront planning guard (--allow, --step, --ac) for trivial scaffolding',
      false,
    )
    .option('--force', 'Override existing active task or draft/claim guards', false)
    .option('--actor <actor>', 'Actor override')
    .action((target: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const actor = (opts.actor as string | undefined) ?? identity.actor;
        const active = resolveActiveTask(db, paths, actor);
        const existing = getTaskById(db, target);

        if (existing) {
          if (active && active.id !== existing.id && !opts.force) {
            throw new Error(
              `Already working on ${active.id} ("${active.title}"). Finish it via 'lt done' or pass --force.`,
            );
          }
          if (
            [
              'archived',
              'merged',
              'cancelled',
              'done',
              'reviewing',
              'verifying',
              'merge_ready',
              'audit_pending',
            ].includes(existing.status) &&
            !opts.force
          ) {
            throw new Error(
              `Cannot start task ${existing.id} in status '${existing.status}'. Pass --force to override.`,
            );
          }
          if (existing.rigor === 'L2' && existing.status === 'draft' && !opts.force) {
            throw new Error(
              `L2 task ${existing.id} is still in 'draft'. Validate & lock it via 'lt spec ready ${existing.id}' first.`,
            );
          }

          let wtInfo: { path: string; branch: string } | undefined;
          if (opts.wt) {
            const wt = createManagedWorktree(db, paths, config, {
              taskId: existing.id,
              role: 'implementer',
              actor,
            });
            wtInfo = { path: wt.path, branch: wt.branch };
          }

          const claimed = claimTask(db, paths, config, {
            taskId: existing.id,
            actor,
            modelFamily: identity.modelFamily,
            force: Boolean(opts.force),
            worktreePath: wtInfo?.path,
            branch: wtInfo?.branch,
          });

          let dirtyTip = '';
          if (!wtInfo && !paths.isLinkedWorktree && paths.isGitRepo) {
            const { dirtyFiles } = isWorkingTreeClean(paths.worktreeRoot);
            const unrelated = dirtyFiles.filter(
              (f) =>
                !isHarnessHygieneExcludedPath(f) &&
                (claimed.task.allowGlobs.length === 0 ||
                  !matchGlobList(f, claimed.task.allowGlobs)),
            );
            if (unrelated.length > 0) {
              dirtyTip = `\n  Tip: ${unrelated.length} pre-existing dirty file(s) outside allow globs — use 'lt wt create ${claimed.task.id}' or finish with 'lt done --scoped'.`;
            }
          }

          const hindsight = recallTaskHindsight(db, paths, config, [
            claimed.task.title,
            claimed.task.domain,
          ]);

          printOut(
            { mode: 'claimed', task: claimed.task, worktree: wtInfo ?? null, hindsight },
            globalJson(),
            `Started ${claimed.task.id} (${claimed.task.rigor}, ${claimed.task.status}): ${claimed.task.title}` +
              (wtInfo ? `\n  worktree: ${wtInfo.path} (branch: ${wtInfo.branch})` : '') +
              (claimed.fileCollisions.length > 0
                ? `\n  ⚠️ File scope overlaps: ${claimed.fileCollisions.map((c) => c.taskId).join(', ')}`
                : '') +
              formatHindsightBlock(hindsight) +
              dirtyTip,
          );
          return;
        }

        // Create + claim a new task from title
        if (opts.fromDiff && opts.wt) {
          throw new Error(
            'Cannot combine --from-diff with --wt (a new worktree starts from HEAD without uncommitted edits in the current tree). Omit --wt to track edits in place, or commit first.',
          );
        }
        if (active && !opts.force) {
          throw new Error(
            `Already working on ${active.id} ("${active.title}"). Finish it via 'lt done' or pass --force.`,
          );
        }

        const allowSet = new Set<string>((opts.allow as string[] | undefined) ?? []);
        const commonSet = new Set<string>();
        const blastRefs = (opts.fromBlast as string[] | undefined) ?? [];
        const blastDepth = Number.parseInt(String(opts.blastDepth ?? '2'), 10);
        const blastNotes: string[] = [];
        for (const ref of blastRefs) {
          const rep = computeBlastRadius(db, paths, config, ref, {
            depth: Number.isFinite(blastDepth) ? blastDepth : 2,
          });
          if (!rep.exists) throw new Error(`--from-blast target not found: ${ref}`);
          for (const g of rep.suggestedAllowGlobs) allowSet.add(g);
          for (const c of rep.suggestedContextRefs) commonSet.add(c);
          blastNotes.push(`${ref} (+${rep.suggestedAllowGlobs.length} allow)`);
        }

        let diffNote = '';
        let diffBaseSha: string | null | undefined;
        let goal = opts.goal as string | undefined;
        if (opts.fromDiff) {
          const explicitBase = typeof opts.fromDiff === 'string' ? opts.fromDiff : undefined;
          const seed = collectDiffTaskSeed(paths, explicitBase);
          for (const g of seed.allowGlobs) allowSet.add(g);
          for (const c of seed.contextRefs) commonSet.add(c);
          diffBaseSha = seed.baseSha;
          if (!goal) {
            goal = `Retroactively scoped from ${seed.files.length} changed file(s) relative to ${seed.baseRef}: ${target}`;
          }
          diffNote = `${seed.files.length} file(s) vs ${seed.baseRef}`;
        }

        const rigor = (opts.rigor as Rigor | undefined) ?? 'L1';
        const acs = ((opts.ac as string[] | undefined) ?? []).map((raw, idx) => {
          const [left, verify] = raw.split('::');
          const colonIdx = (left ?? '').indexOf(':');
          const id = colonIdx > 0 ? left!.slice(0, colonIdx).trim() : `AC-${idx + 1}`;
          const text = colonIdx > 0 ? left!.slice(colonIdx + 1).trim() : (left ?? raw).trim();
          return { id, text, kind: 'functional' as const, verify: verify?.trim() || undefined };
        });
        const steps = ((opts.step as string[] | undefined) ?? []).map((s, idx) => ({
          id: `S${idx + 1}`,
          title: s,
        }));

        // Refuse hollow L1/L2 specs unless retroactively anchoring (--from-diff) or explicitly --quick
        if (rigor !== 'L0' && !opts.fromDiff && !opts.quick) {
          const missing: string[] = [];
          if (allowSet.size === 0) missing.push('--allow <glob...>');
          if (steps.length === 0) missing.push('--step <title...>');
          if (acs.length === 0) missing.push('--ac "AC-1:<criteria>[::<verifyCmd>]"');
          if (missing.length > 0) {
            throw new Error(
              `Refusing hollow task spec for "${target}" (missing: ${missing.join(', ')}).\n` +
                `Capture a minimal plan in one command so .lattice/specs/changes/<id>.md records real scope, steps, and acceptance criteria:\n` +
                `  lt start "${target}" \\\n` +
                `    --allow "src/module/**" \\\n` +
                `    --step "Implement core logic" \\\n` +
                `    --step "Wire UI/integration and tests" \\\n` +
                `    --ac "AC-1:Expected behavior holds::pnpm test" \\\n` +
                `    --decision "Key business rule or design trade-off"\n` +
                `(Use --from-diff to retroactively anchor existing edits, or --quick for trivial scaffolding.)`,
            );
          }
        }

        if (steps.length === 0 && rigor !== 'L0') {
          steps.push({ id: 'S1', title: `Implement and verify: ${target}` });
        }

        const explicitDomain = (opts.domain as string | undefined)?.trim() || undefined;
        let autoMatchedDomain: ReturnType<typeof matchLivingSpecDomain> = null;
        if (!explicitDomain) {
          const domainCandidates = [...allowSet];
          if (domainCandidates.length === 0 && paths.isGitRepo) {
            for (const f of isWorkingTreeClean(paths.worktreeRoot).dirtyFiles) {
              if (!isHarnessHygieneExcludedPath(f)) domainCandidates.push(f);
            }
          }
          autoMatchedDomain = matchLivingSpecDomain(paths, domainCandidates, target);
          if (autoMatchedDomain) {
            commonSet.add(autoMatchedDomain.relPath);
          }
        }
        const resolvedDomain = explicitDomain ?? autoMatchedDomain?.domain;

        let task = createTask(db, paths, config, {
          title: target,
          rigor,
          domain: resolvedDomain,
          baseSha: diffBaseSha,
          goal: goal ?? target,
          designNotes: composeDesignNotes(
            opts.notes as string | undefined,
            opts.decision as string[] | undefined,
          ),
          allow: allowSet.size > 0 ? [...allowSet] : undefined,
          deny: opts.deny as string[] | undefined,
          strictBoundary: Boolean(opts.strict),
          steps,
          acs,
          context: commonSet.size > 0 ? { common: [...commonSet] } : undefined,
          actor,
        });

        let wtInfo: { path: string; branch: string } | undefined;
        let claimed = false;
        if (rigor !== 'L2' || opts.force) {
          if (opts.wt) {
            const wt = createManagedWorktree(db, paths, config, {
              taskId: task.id,
              role: 'implementer',
              actor,
            });
            wtInfo = { path: wt.path, branch: wt.branch };
          }
          task = claimTask(db, paths, config, {
            taskId: task.id,
            actor,
            modelFamily: identity.modelFamily,
            force: Boolean(opts.force),
            baseSha: diffBaseSha ?? undefined,
            worktreePath: wtInfo?.path,
            branch: wtInfo?.branch,
          }).task;
          claimed = true;
        }

        let dirtyTip = '';
        if (!wtInfo && !opts.fromDiff && !paths.isLinkedWorktree && paths.isGitRepo) {
          const { dirtyFiles } = isWorkingTreeClean(paths.worktreeRoot);
          const unrelated = dirtyFiles.filter(
            (f) =>
              !isHarnessHygieneExcludedPath(f) &&
              (task.allowGlobs.length === 0 || !matchGlobList(f, task.allowGlobs)),
          );
          if (unrelated.length > 0) {
            dirtyTip = `\n  Tip: ${unrelated.length} pre-existing dirty file(s) in working tree — use '--from-diff' to adopt them, '--wt' for an isolated worktree, or finish with 'lt done --scoped'.`;
          }
        }

        const nextHint =
          rigor === 'L2' && !claimed
            ? `\n  Next: edit/validate ${task.specPath ?? task.id}, then run 'lt spec ready ${task.id}' and 'lt start ${task.id}'.`
            : `\n  Next: implement changes, then run 'lt done' (or 'lt undo' to preview rollback).`;

        const hindsight = recallTaskHindsight(db, paths, config, [target, resolvedDomain]);

        printOut(
          {
            mode: claimed ? 'created_and_claimed' : 'created_draft',
            task,
            worktree: wtInfo ?? null,
            autoMatchedDomain,
            hindsight,
          },
          globalJson(),
          `Started ${task.id} (${task.rigor}, ${task.status}): ${task.title}` +
            (task.specPath ? `\n  spec: ${task.specPath}` : '') +
            (autoMatchedDomain
              ? `\n  domain: ${autoMatchedDomain.domain} (auto-matched ${autoMatchedDomain.relPath})`
              : task.domain
                ? `\n  domain: ${task.domain}`
                : '') +
            (diffNote ? `\n  from-diff: ${diffNote}` : '') +
            (blastNotes.length > 0 ? `\n  from-blast: ${blastNotes.join('; ')}` : '') +
            (wtInfo ? `\n  worktree: ${wtInfo.path} (branch: ${wtInfo.branch})` : '') +
            formatHindsightBlock(hindsight) +
            dirtyTip +
            nextHint,
        );
      } finally {
        db.close();
      }
    });

  // --- 2. lt done [taskId] ---
  program
    .command('done [taskId]')
    .description(
      'Finish work in one step: run gate, submit, archive (L1 on target branch), and save session memory',
    )
    .option(
      '--scoped',
      'Restrict diff/hygiene checks to task allow globs (excludes unrelated dirty WIP)',
      false,
    )
    .option('--mutate', 'Include isolated diff mutation probe during gate', false)
    .option('--no-archive', 'Skip folding OpenSpec delta and archiving L1 task')
    .option(
      '--delta <entry...>',
      'Append ADDED requirement delta(s) into Change Spec before archiving (REQ-ID:Title::Body or Title::Body)',
    )
    .option(
      '--evidence <entry...>',
      'Manual verification evidence for text-only ACs ("AC-1:verified note")',
    )
    .option(
      '--decision <text...>',
      'Key business or design decision(s) to persist into Hindsight memory',
    )
    .option(
      '--lesson <entry...>',
      'Pitfall lesson(s) to persist into Hindsight ("rule" or "trigger::rule[::fix]")',
    )
    .option('--summary <text>', 'Custom session summary')
    .option('--actor <actor>', 'Actor override')
    .action((taskId: string | undefined, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const actor = (opts.actor as string | undefined) ?? identity.actor;
        let task = taskId ? getTaskById(db, taskId) : resolveActiveTask(db, paths, actor);
        if (taskId && !task) throw new Error(`Task not found: ${taskId}`);

        // L0 graceful wrap-up when no active task exists
        if (!task) {
          const report = runDeterministicGate(db, paths, config, {
            quick: true,
            actor,
          });
          if (!report.passed) {
            printOut(
              { mode: 'l0_failed', report },
              globalJson(),
              `FAIL L0 gate ${report.id} (${report.issues.length} issue(s))\n` +
                report.issues
                  .map(
                    (i) =>
                      `  [${i.severity.toUpperCase()}] (${i.ruleId}) ${i.message}${i.file ? ` @ ${i.file}` : ''}`,
                  )
                  .join('\n'),
            );
            process.exitCode = 1;
            return;
          }
          const summary =
            (opts.summary as string | undefined)?.trim() ||
            `Completed L0 changes (${report.touchedFiles.length} file(s))`;
          const l0Cured = collectRecentCuredCommands(db);
          const l0Decisions = mergeUniqueDecisions(opts.decision as string[] | undefined, l0Cured);
          const l0Lessons = persistDoneLessons(
            db,
            paths,
            config,
            actor,
            opts.lesson as string[] | undefined,
            report.touchedFiles,
            'l0-change',
          );
          const handoff = finishSessionHandoff(db, paths, config, {
            actor,
            summary,
            decisions: l0Decisions.length > 0 ? l0Decisions : undefined,
            nextStep: 'Review diff and commit changes',
          });
          const scopeTip =
            report.touchedFiles.length >= 3
              ? `\n  Tip: ${report.touchedFiles.length} files changed — anchor scope & PR brief anytime via 'lt start "<title>" --from-diff'.`
              : '';
          printOut(
            {
              mode: 'l0_done',
              report,
              session: handoff.session,
              savedDecisions: l0Decisions,
              savedLessons: l0Lessons,
            },
            globalJson(),
            `Done (L0 quick gate passed, ${report.touchedFiles.length} file(s)). Session saved: ${handoff.session.id}` +
              (l0Decisions.length > 0 ? `\n  decisions saved: ${l0Decisions.length}` : '') +
              (l0Lessons.length > 0 ? `\n  lessons saved: ${l0Lessons.length}` : '') +
              scopeTip,
          );
          return;
        }

        const targetBranch = getMergeTargetBranch(paths);

        // Idempotent handling for already-completed / post-submit states
        if (task.status === 'archived') {
          printOut(
            { mode: 'already_archived', task },
            globalJson(),
            `Already archived: ${task.id}`,
          );
          return;
        }
        if (task.status === 'cancelled') {
          throw new Error(`Task ${task.id} was cancelled and cannot be finished.`);
        }
        if (task.status === 'escalated') {
          throw new Error(
            `Task ${task.id} is escalated after repeated rejections. Architect/human resolution is required before finishing.`,
          );
        }
        if (task.status === 'draft') {
          throw new Error(
            `Task ${task.id} is still in 'draft'. Run 'lt spec ready ${task.id}' and 'lt start ${task.id}' first.`,
          );
        }
        if (task.rigor === 'L2' && (task.status === 'ready' || task.status === 'open')) {
          throw new Error(
            `L2 task ${task.id} is not claimed yet (status: '${task.status}'). Run 'lt start ${task.id}' first.`,
          );
        }
        if (
          task.status === 'reviewing' ||
          task.status === 'verifying' ||
          task.status === 'audit_pending'
        ) {
          printOut(
            { mode: 'awaiting_audit', task },
            globalJson(),
            `Task ${task.id} is in '${task.status}'. Next: lt review ${task.id} --approve (or lt verify ${task.id} --approve).`,
          );
          return;
        }
        if (
          task.status === 'merged' ||
          (task.status === 'done' && !isAwaitingMerge(task, targetBranch))
        ) {
          if (opts.archive === false) {
            printOut(
              { mode: 'already_done', task },
              globalJson(),
              `Task ${task.id} is already '${task.status}'.`,
            );
            return;
          }
          const archived = archiveTask(db, paths, config, task.id, actor, false);
          printOut(
            { mode: 'archived', task: archived.task, specMerge: archived.specMerge },
            globalJson(),
            `Archived ${archived.task.id}${
              archived.specMerge.mergedSpecPath
                ? ` (merged +${archived.specMerge.addedCount}/~${archived.specMerge.modifiedCount}/-${archived.specMerge.removedCount} into ${archived.specMerge.mergedSpecPath})`
                : ''
            }`,
          );
          return;
        }
        if (task.status === 'done' && isAwaitingMerge(task, targetBranch)) {
          printOut(
            { mode: 'awaiting_merge', task, targetBranch },
            globalJson(),
            `Task ${task.id} is done on branch '${task.branch}'. Run 'lt merge-queue' from the main repo to merge into '${targetBranch}'.`,
          );
          return;
        }

        // L2 strict enforcement: never auto-complete unfinished steps
        if (task.rigor === 'L2') {
          const incomplete = getNextStep(task);
          if (incomplete) {
            throw new Error(
              `L2 task ${task.id} still has unfinished micro-step ${incomplete.id} ("${incomplete.title}"). Mark it complete via 'lt task step ${task.id} ${incomplete.id}' first.`,
            );
          }
        }

        // Auto-target task's dedicated linked worktree when `lt done <id>` is run from the main repo
        const effectivePaths =
          task.worktreePath &&
          path.resolve(task.worktreePath) !== path.resolve(paths.worktreeRoot) &&
          fs.existsSync(task.worktreePath)
            ? resolveRepoPaths(task.worktreePath)
            : paths;

        const manualEvidence: Record<string, string> = {};
        for (const rawEv of (opts.evidence as string[] | undefined) ?? []) {
          const idx = rawEv.indexOf(':');
          if (idx > 0) {
            const k = rawEv.slice(0, idx).trim();
            const v = rawEv.slice(idx + 1).trim();
            if (k && v) manualEvidence[k] = v;
          }
        }

        // 1. Run deterministic gate FIRST (before marking any L1 steps done)
        const report = runDeterministicGate(db, effectivePaths, config, {
          taskId: task.id,
          scoped: Boolean(opts.scoped),
          mutate: Boolean(opts.mutate),
          manualEvidence: Object.keys(manualEvidence).length > 0 ? manualEvidence : undefined,
          actor,
        });
        if (!report.passed) {
          printOut(
            { mode: 'gate_failed', task, report },
            globalJson(),
            `FAIL gate ${report.id} for ${task.id} (${report.durationMs}ms, ${report.issues.length} issue(s))\n` +
              report.issues
                .map(
                  (i) =>
                    `  [${i.severity.toUpperCase()}] (${i.ruleId}) ${i.message}${i.file ? ` @ ${i.file}` : ''}${i.logRunId ? ` [log:${i.logRunId}]` : ''}`,
                )
                .join('\n'),
          );
          process.exitCode = 1;
          return;
        }

        // 2. For L1/L0 tasks, auto-complete remaining micro-steps ONLY after gate passed
        const autoCompletedSteps: string[] = [];
        if (task.rigor !== 'L2') {
          for (const step of task.steps) {
            if (!step.done) {
              task = completeStep(db, effectivePaths, config, task.id, step.id, actor);
              autoCompletedSteps.push(step.id);
            }
          }
        }

        // 3. Submit task (L1 -> done, L2 -> reviewing)
        const submitted = submitTask(db, effectivePaths, config, {
          taskId: task.id,
          actor,
          scoped: Boolean(opts.scoped),
        });

        // Harvest confirmed decisions from Change Spec + explicit --decision flags,
        // falling back to any cured command failures observed during this task, and save --lesson entries
        const explicitAndSpecDecisions = mergeUniqueDecisions(
          opts.decision as string[] | undefined,
          extractDecisionsFromChangeDoc(effectivePaths, submitted.id),
        );
        const curedFallback = collectRecentCuredCommands(db, submitted.id);
        const harvestedDecisions =
          explicitAndSpecDecisions.length > 0
            ? explicitAndSpecDecisions
            : mergeUniqueDecisions([], curedFallback);
        const savedLessons = persistDoneLessons(
          db,
          effectivePaths,
          config,
          actor,
          opts.lesson as string[] | undefined,
          submitted.allowGlobs.length > 0 ? submitted.allowGlobs : report.touchedFiles,
          submitted.domain ?? submitted.title,
        );
        const hindsightSavedLines =
          (harvestedDecisions.length > 0
            ? `\n  hindsight decisions: ${harvestedDecisions.length}`
            : '') +
          (savedLessons.length > 0 ? `\n  hindsight lessons: ${savedLessons.length}` : '');
        const hindsightTip =
          explicitAndSpecDecisions.length === 0 &&
          savedLessons.length === 0 &&
          (report.touchedFiles.length >= 3 || curedFallback.length > 0)
            ? `\n  hindsight tip: capture any non-obvious trade-off or pitfall via 'lt mem lesson "<rule>"' (or pass '--decision' / '--lesson' to 'lt done').`
            : '';

        // 4. L2 stops at reviewing and points to independent audit; L1 archives if not awaiting merge
        if (submitted.rigor === 'L2') {
          const handoff = finishSessionHandoff(db, effectivePaths, config, {
            actor,
            taskId: submitted.id,
            summary:
              (opts.summary as string | undefined)?.trim() ||
              `Gated & submitted L2 task ${submitted.id}: ${submitted.title}`,
            decisions: harvestedDecisions.length > 0 ? harvestedDecisions : undefined,
            nextStep: `Independent review: lt review ${submitted.id} --approve (or lt relay ${submitted.id} --to <client> --mode review)`,
          });
          printOut(
            {
              mode: 'submitted_l2',
              task: submitted,
              report,
              session: handoff.session,
              savedDecisions: harvestedDecisions,
              savedLessons,
            },
            globalJson(),
            `PASS gate ${report.id} -> submitted ${submitted.id} (${submitted.status})` +
              hindsightSavedLines +
              `\n  Next: lt review ${submitted.id} --approve (or lt relay ${submitted.id} --to <client> --mode review)`,
          );
          return;
        }

        const awaitingMerge = isAwaitingMerge(submitted, targetBranch);
        if (awaitingMerge || opts.archive === false) {
          const nextStep = awaitingMerge
            ? `Merge branch '${submitted.branch}' into '${targetBranch}': run 'lt merge-queue' from main repo`
            : `Archive spec delta: lt archive ${submitted.id}`;
          const handoff = finishSessionHandoff(db, effectivePaths, config, {
            actor,
            taskId: submitted.id,
            summary:
              (opts.summary as string | undefined)?.trim() ||
              `Completed ${submitted.id}: ${submitted.title}`,
            decisions: harvestedDecisions.length > 0 ? harvestedDecisions : undefined,
            nextStep,
          });
          printOut(
            {
              mode: awaitingMerge ? 'awaiting_merge' : 'submitted_l1',
              task: submitted,
              report,
              autoCompletedSteps,
              session: handoff.session,
              savedDecisions: harvestedDecisions,
              savedLessons,
            },
            globalJson(),
            `PASS gate ${report.id} -> ${submitted.id} (${submitted.status})` +
              (autoCompletedSteps.length > 0
                ? `\n  steps completed: ${autoCompletedSteps.join(', ')}`
                : '') +
              hindsightSavedLines +
              `\n  Next: ${nextStep}`,
          );
          return;
        }

        const deltaEntries = ((opts.delta as string[] | undefined) ?? [])
          .map((s) => s.trim())
          .filter(Boolean);
        const autoDomainMatch = !submitted.domain
          ? matchLivingSpecDomain(
              effectivePaths,
              [...report.touchedFiles, ...submitted.allowGlobs],
              submitted.title,
            )
          : null;
        const resolvedDomain = submitted.domain ?? autoDomainMatch?.domain ?? null;
        if (deltaEntries.length > 0) {
          if (!resolvedDomain) {
            throw new Error(
              `Cannot fold --delta for ${submitted.id}: no task domain and no matching Living Spec found. Run 'lt spec init <domain>' first or set domain in ${submitted.specPath ?? 'the change spec'}.`,
            );
          }
          appendAddedDeltasToChangeDoc(effectivePaths, submitted.id, deltaEntries);
        }

        const archived = archiveTask(
          db,
          effectivePaths,
          config,
          submitted.id,
          actor,
          false,
          resolvedDomain,
        );
        const handoff = finishSessionHandoff(db, effectivePaths, config, {
          actor,
          taskId: archived.task.id,
          summary:
            (opts.summary as string | undefined)?.trim() ||
            `Completed & archived ${archived.task.id}: ${archived.task.title}`,
          decisions: harvestedDecisions.length > 0 ? harvestedDecisions : undefined,
          nextStep: 'Run `lt next` for the next task or `lt pr` to export PR summary',
        });

        const specTip =
          !archived.specMerge.mergedSpecPath && resolvedDomain
            ? `\n  spec tip: touched living spec '${resolvedDomain}' — pass '--delta "REQ-ID:Title::Rule"' when invariants change, or run 'lt spec verify ${resolvedDomain}'.`
            : '';

        printOut(
          {
            mode: 'archived',
            task: archived.task,
            report,
            autoCompletedSteps,
            specMerge: archived.specMerge,
            session: handoff.session,
            savedDecisions: harvestedDecisions,
            savedLessons,
          },
          globalJson(),
          `Done ${archived.task.id} (gate ${report.id} PASS -> archived)` +
            (autoCompletedSteps.length > 0
              ? `\n  steps completed: ${autoCompletedSteps.join(', ')}`
              : '') +
            (archived.specMerge.archivedChangePath
              ? `\n  archived spec: ${path.relative(effectivePaths.worktreeRoot, archived.specMerge.archivedChangePath)}`
              : '') +
            (archived.specMerge.mergedSpecPath
              ? `\n  spec merged: +${archived.specMerge.addedCount}/~${archived.specMerge.modifiedCount}/-${archived.specMerge.removedCount} into ${archived.specMerge.mergedSpecPath}`
              : '') +
            hindsightSavedLines +
            hindsightTip +
            specTip +
            `\n  session: ${handoff.session.id}`,
        );
      } finally {
        db.close();
      }
    });

  // --- 3. lt undo [checkpointId] ---
  program
    .command('undo [checkpointId]')
    .description(
      'Preview or reversibly restore the latest safety/gate checkpoint (dry-run by default; pass --apply to restore)',
    )
    .option('--apply', 'Apply rollback (auto-saves a reversible pre-rollback backup first)', false)
    .option('--list', 'List recent checkpoints available for undo', false)
    .action((checkpointId: string | undefined, opts) => {
      const { paths, identity, db } = openCtx(globalCwd());
      try {
        const active = resolveActiveTask(db, paths, identity.actor);
        const taskCkpts = active ? listCheckpoints(db, active.id, 5) : [];
        const recent = taskCkpts.length > 0 ? taskCkpts : listCheckpoints(db, undefined, 5);

        if (opts.list) {
          printOut(
            recent,
            globalJson(),
            recent.length === 0
              ? 'No checkpoints recorded.'
              : recent
                  .map(
                    (c) =>
                      `${c.id} [${c.label}]${c.taskId ? ` (${c.taskId})` : ''} @ ${c.createdAt}`,
                  )
                  .join('\n'),
          );
          return;
        }

        const targetId = checkpointId ?? recent[0]?.id;
        if (!targetId) {
          throw new Error(
            "No checkpoints found to undo. Lattice auto-saves 'auto-l0-safety' before untracked edits and 'green-gate' after passing gates.",
          );
        }

        const res = rollbackToCheckpoint(db, paths, targetId, Boolean(opts.apply));
        const previewLines: string[] = [
          `${res.applied ? 'APPLIED' : 'PREVIEW'} undo -> ${res.target.id} [${res.target.label}] @ ${res.target.createdAt}`,
          `  restore=${res.filesRestored.length}, remove=${res.filesRemoved.length}`,
        ];
        const sampleChanges = [
          ...res.filesRestored.map((f) => `M ${f}`),
          ...res.filesRemoved.map((f) => `D ${f}`),
        ].slice(0, 10);
        if (sampleChanges.length > 0) {
          previewLines.push(`  files: ${sampleChanges.join(', ')}`);
        }
        if (res.applied && res.safetyCheckpoint) {
          previewLines.push(
            `  backup: ${res.safetyCheckpoint.id} (revert this undo: 'lt undo ${res.safetyCheckpoint.id} --apply')`,
          );
        } else if (!res.applied) {
          previewLines.push(`  Apply: lt undo ${res.target.id} --apply`);
          if (recent.length > 1) {
            previewLines.push(
              `  Recent: ${recent
                .slice(0, 3)
                .map((c) => `${c.id}(${c.label})`)
                .join(', ')}`,
            );
          }
        }

        printOut(res, globalJson(), previewLines.join('\n'));
      } finally {
        db.close();
      }
    });
}
