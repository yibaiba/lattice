import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Command } from 'commander';
import {
  applyRulePackToRepo,
  detectInstalledClients,
  initProject,
  installExternalRulePack,
  installExternalSkill,
  listAvailableRulePacks,
  listInstalledSkills,
  mergeRulePackIntoConfig,
  removeExternalSkill,
  saveRulePackFile,
  scanRepoForRulePack,
  uninstallProject,
  upgradeProject,
  type AdapterTarget,
} from '@lattice/adapters';
import {
  acquireLease,
  applyRuleGraduations,
  applyTaskPlan,
  archiveTask,
  buildHandoffPacket,
  buildPresetDriver,
  buildSurgicalBrief,
  buildTaskExplainBrief,
  buildTaskReplay,
  cancelTask,
  checkStaleSpecs,
  claimTask,
  cleanManagedWorktree,
  collectRepoMapSeedFiles,
  commandExistsOnPath,
  compactMemory,
  completeStep,
  computeBlastRadius,
  computeNextAction,
  createCheckpoint,
  createManagedWorktree,
  createTask,
  detectPreferredOllamaRunner,
  diffSinceCheckpoint,
  formatPrDescription,
  ensureSynced,
  finishSessionHandoff,
  forkFromCheckpoint,
  GateCommandSchema,
  getAllRegisteredRepoStats,
  getAllRegisteredRepoStatuses,
  getCurrentBranch,
  getGlobalRoutingPath,
  getLocalRoutingPath,
  getMemoryDetail,
  getMemoryTimeline,
  getModelTelemetryStats,
  getReadyTasks,
  getRepoStats,
  getRepoStatus,
  getRoleContextRefs,
  getStateFactHistory,
  getTaskById,
  HarnessModeSchema,
  HarnessProfileSchema,
  initLivingSpec,
  inoculateRepoFromBrain,
  isWorkingTreeClean,
  LATTICE_VERSION,
  listAllTasks,
  listCheckpoints,
  listLeases,
  listManagedWorktrees,
  listSpecs,
  listStateFacts,
  loadConfig,
  loadLocalIdentity,
  loadRoutingFile,
  markSpecVerified,
  openStateDb,
  parseTaskPlanFile,
  pickArenaWinner,
  planExecutionWaves,
  previewTaskPlan,
  promoteChangeSpecToReady,
  promoteLessonToBrain,
  proposeRuleGraduations,
  pruneCheckpoints,
  queryRepoMap,
  readLogLines,
  reapStaleClaims,
  recallRecentSessions,
  recordVerdict,
  releaseLease,
  releaseTask,
  renderMemoryDigestMarkdown,
  renewLease,
  repairRepoDoctor,
  resetRoutingFile,
  resolveActiveTask,
  resolveEffectiveProfile,
  resolveEffectiveRoute,
  resolveRepoPaths,
  rollbackToCheckpoint,
  runCapturedCommand,
  runCrossModelRelay,
  runDeterministicGate,
  runExecutionWave,
  runHookFast,
  runLlmAutoDream,
  runMergeQueueAsync,
  runModelArenaAsync,
  runRepoDoctor,
  saveConfig,
  saveLesson,
  saveLocalIdentity,
  saveRoutingFile,
  saveSessionMemory,
  saveStateFact,
  searchLogRun,
  searchMemoryHybrid,
  showSpec,
  sliceReference,
  submitTask,
  syncChangeSpec,
  transitionTask,
  validateChangeSpec,
  verifyTaskGrounding,
  type ExecutionWavePlan,
  type HarnessMode,
  type HarnessProfile,
  type HookClient,
  type ModelFamily,
  type RelayMode,
  type RelayTarget,
  type Rigor,
  type Role,
  type TaskStatus,
} from '@lattice/core';
import { startLatticeMcpStdio } from '@lattice/mcp';
import { startWarRoomServer } from '@lattice/ui';
import { renderShellCompletion, type CompletionShell } from './completion.js';
import { runSelfUpdate, type SelfUpdateResult } from './self-update.js';

function printOut(data: unknown, asJson: boolean, humanText?: string): void {
  if (asJson) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  } else if (humanText !== undefined) {
    process.stdout.write(humanText + '\n');
  } else {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  }
}

function openCtx(cwd?: string) {
  const paths = resolveRepoPaths(cwd ?? process.cwd());
  const config = loadConfig(paths);
  const identity = loadLocalIdentity(paths);
  const db = openStateDb(paths.stateDbPath);
  if (config.syncMode === 'git') {
    ensureSynced(db, paths.streamPath);
  }
  return { paths, config, identity, db };
}

function collectTargets(opts: Record<string, unknown>, repoRoot?: string): AdapterTarget[] {
  if (opts.all) return ['claude', 'gemini', 'codex', 'cursor', 'opencode', 'antigravity', 'pi'];
  const list: AdapterTarget[] = [];
  for (const t of [
    'claude',
    'gemini',
    'codex',
    'cursor',
    'opencode',
    'antigravity',
    'pi',
  ] as const) {
    if (opts[t]) list.push(t);
  }
  return list.length > 0 ? list : detectInstalledClients({ repoRoot });
}

export async function runMainCli(argv: string[]): Promise<void> {
  const program = new Command();
  program
    .name('lattice')
    .description('Next-gen zero-bloat AI coding harness (CLI + MCP + Unified Hooks + Memory)')
    .version(LATTICE_VERSION)
    .option('--cwd <dir>', 'Working directory override')
    .option('--json', 'Output machine-readable JSON', false)
    .configureHelp({
      formatHelp(cmd, helper) {
        if (cmd.parent) {
          return Object.getPrototypeOf(helper).formatHelp.call(helper, cmd, helper);
        }
        return [
          `Lattice (v${LATTICE_VERSION}) — Zero-bloat AI coding harness (7-Client Hooks + 3 Progressive Skills + opt-in MCP)`,
          '',
          'Usage: lt [options] <command>   (alias: lattice)',
          'Global Options:  --cwd <dir>   --json   -V, --version   -h, --help',
          '',
          'Daily Essentials (90% of your workflow):',
          '  init [options]         Auto-detect clients, scripts & inoculate repo',
          '  next                   Autopilot: show the single highest-priority next action',
          '  status [--all]         Show repo / cross-repo tasks, locks & stale specs',
          '  gate [id|list|add|rm]  7-in-1 deterministic gate (+ manage gate commands)',
          '  explain [id] [--pr]    Intent-level review brief (or GitHub/GitLab PR body)',
          '  pr [id] [--out file]   Export PR description with gate, mutation & verdict trail',
          '  ui [--port 4173]       Open zero-dependency local War Room Control Plane',
          '',
          'Plan & Spec:',
          '  spec                   init|list|show|sync|validate|ready|blast|stale',
          '  task                   create|list|ready|show|claim|release|cancel|reap|step|transition',
          '  ground <id>            Pre-code anti-hallucination check on context refs',
          '  brief [id]             Generate open-book Surgical Briefing Pack for workers',
          '',
          'Implement & Orchestrate:',
          '  plan | wave | merge-queue   Batch YAML DAG, parallel waves & serial rebase queue',
          '  mode [auto|quiet|strict]    Toggle local/global AIMD harness strictness',
          '  route [show|set|add-driver|remove-driver|reset]   Configure L1/L2 & Ollama routing',
          '  relay | arena | wt | lock   Cross-model handoff, race, worktrees & TTL locks',
          '  ckpt | diff | replay | fork | rollback            Invisible Git shadow time-travel',
          '',
          'Verify & Ship:',
          '  submit | review | verify | archive | handoff | finish',
          '',
          'Memory & Code Intelligence:',
          '  map | slice | blast    Symbol Repo Map, slicing & tsconfig/monorepo Blast Radius',
          '  run | log              SQLite FTS5 log sandbox & multi-language digest',
          '  mem                    set|facts|search|timeline|get|export|lesson|graduate|inoculate|compact',
          '',
          'Ops & Maintenance:',
          '  pack | skill | doctor [--fix] | stats [--by-model] | sync | hook | mcp',
          '  upgrade | self-update | uninstall | completion <zsh|bash|pwsh>',
          '',
          'Run `lt <command> --help` for full options on any command.',
          '',
        ].join('\n');
      },
    });

  const globalJson = () => Boolean(program.opts().json);
  const globalCwd = () => (program.opts().cwd as string | undefined) ?? process.cwd();

  // --- init / upgrade / uninstall ---
  program
    .command('init')
    .description('Initialize Lattice in the current repository (non-destructive)')
    .option(
      '--auto',
      'Auto-detect ecosystem, gate commands, and project-tailored rules (non-interactive)',
      false,
    )
    .option(
      '-y, --yes',
      'Non-interactive full auto setup (gate commands + scanned rules + git pre-commit)',
      false,
    )
    .option('--no-auto-rules', 'Skip auto-scanning project rules during --auto init')
    .option('--dry-run', 'Preview planned changes without writing files', false)
    .option('--git-hooks', 'Install optional 1-line Git pre-commit safety gate', false)
    .option('--sync-mode <mode>', 'Sync mode: git | local', 'git')
    .option('-u, --user <actor>', 'Local developer/agent identity name')
    .option('--model <family>', 'Default model family: claude|openai|gemini|other')
    .option('--bin <command>', 'Binary command written into hooks/MCP configs', 'lattice')
    .option('--claude', 'Configure Claude Code')
    .option('--gemini', 'Configure Gemini CLI')
    .option('--antigravity', 'Configure Antigravity')
    .option('--codex', 'Configure Codex CLI')
    .option('--cursor', 'Configure Cursor')
    .option('--opencode', 'Configure OpenCode')
    .option('--pi', 'Configure Pi coding agent (.pi/extensions, skills)')
    .option('--all', 'Configure all supported clients')
    .option(
      '--with-mcp',
      'Opt in to 11-tool MCP configs & Pi native tools (default: zero-MCP progressive CLI + Hooks + Skills)',
      false,
    )
    .option(
      '--pack <name...>',
      'Apply team rule packs (e.g. ts-esm-strict, nestjs-layered, python-pytest)',
    )
    .action(async (opts) => {
      const cwd = globalCwd();
      const targets = collectTargets(opts, cwd);
      const withMcp = Boolean(opts.withMcp);
      let auto = Boolean(opts.auto || opts.yes);
      let autoRules = opts.autoRules !== false;
      let gitHooks = Boolean(opts.gitHooks || opts.yes);
      const explicitPacks = opts.pack as string[] | undefined;

      // Single-prompt friendly confirmation ONLY for bare interactive human TTY runs;
      // never blocks AI agents, scripts, pipes, --auto, --yes, --dry-run, or --json.
      const isInteractiveBareInit =
        Boolean(process.stdin.isTTY && process.stdout.isTTY) &&
        !auto &&
        !opts.dryRun &&
        !globalJson() &&
        (!explicitPacks || explicitPacks.length === 0);

      if (isInteractiveBareInit) {
        const preview = scanRepoForRulePack(cwd);
        const cmds = preview.profile.suggestedCommands.map((c) => c.cmd);
        const ruleCount = preview.pack.rules.length;
        if (cmds.length > 0 || ruleCount > 0 || !gitHooks) {
          process.stdout.write(
            `Detected ${preview.profile.ecosystem}${preview.profile.packageManager ? ` (${preview.profile.packageManager})` : ''}${preview.stackTags.length > 0 ? ` [${preview.stackTags.join(', ')}]` : ''}:\n` +
              `  Gate commands : ${cmds.length > 0 ? cmds.join(', ') : '(none detected)'}\n` +
              `  Project rules : ${ruleCount} scanned rule(s)${
                ruleCount > 0
                  ? ` (${preview.pack.rules
                      .map((r) => r.id)
                      .slice(0, 4)
                      .join(', ')}${ruleCount > 4 ? ', ...' : ''})`
                  : ''
              }\n` +
              `  Git pre-commit: ${gitHooks ? 'enabled' : 'recommended (`lt gate --staged`)'}\n`,
          );
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          try {
            const ans = (
              await rl.question(
                'Apply detected gate commands, project rules, and git pre-commit hook? [Y/n] ',
              )
            )
              .trim()
              .toLowerCase();
            if (ans === '' || ans === 'y' || ans === 'yes') {
              auto = true;
              autoRules = true;
              gitHooks = true;
            }
          } finally {
            rl.close();
          }
        }
      }

      const res = initProject({
        cwd,
        targets,
        auto,
        autoRules,
        dryRun: Boolean(opts.dryRun),
        gitHooks,
        syncMode: opts.syncMode === 'local' ? 'local' : 'git',
        actor: opts.user as string | undefined,
        modelFamily: opts.model as ModelFamily | undefined,
        commandBin: opts.bin as string | undefined,
        packs: explicitPacks,
        withMcp,
      });

      let packHint = '';
      if (res.scannedPack && res.scannedPack.pack.rules.length > 0) {
        packHint = `\nTip: inspect or export tailored project rules via \`lt pack scan --save\``;
      } else if (!auto && (!explicitPacks || explicitPacks.length === 0)) {
        packHint = `\nTip: auto-scan & apply project-specific rules anytime via \`lt pack scan --apply\``;
      }
      if (res.scannedPack && res.scannedPack.recommendedSkills.length > 0) {
        const rec = res.scannedPack.recommendedSkills[0]!;
        packHint += `\nTip: find external ${rec.stack} skills via \`${rec.searchCmd}\` or install any SKILL.md via \`lt skill add <path-or-url>\``;
      }
      printOut(
        res,
        globalJson(),
        `${res.dryRun ? '[DRY RUN] ' : ''}Initialized Lattice at ${res.repoRoot} (clients: ${targets.join(', ')}; mode: ${withMcp ? 'CLI + Hooks + MCP' : 'zero-MCP progressive CLI + Hooks'}; ${res.actions.length} actions, ${res.indexedFiles} files indexed)\n` +
          res.actions
            .map((a) => `  ${a.op.toUpperCase().padEnd(6)} ${a.detail}: ${a.path}`)
            .join('\n') +
          packHint,
      );
    });

  const formatSelfUpdate = (res: SelfUpdateResult): string => {
    if (res.checkOnly || res.dryRun) {
      const tag = res.dryRun ? '[DRY RUN] ' : '';
      return res.upToDate
        ? `${tag}Lattice is up to date (v${res.beforeVersion} @ ${res.beforeSha}, ${res.upstream}) at ${res.installDir}`
        : `${tag}Update available: ${res.beforeSha} -> ${res.remoteSha} (${res.behindCount} commit(s) behind ${res.upstream}) at ${res.installDir}`;
    }
    if (!res.updated) {
      return `Lattice is already up to date (v${res.beforeVersion} @ ${res.beforeSha}, ${res.upstream}) at ${res.installDir}`;
    }
    return `Updated Lattice at ${res.installDir}: v${res.beforeVersion} (${res.beforeSha}) -> v${res.afterVersion} (${res.afterSha})\n  Steps: ${res.steps.join(' -> ')}`;
  };

  program
    .command('self-update')
    .description(
      'Update the global Lattice CLI installation (git pull --ff-only, pnpm install/build, relink shims)',
    )
    .option('--check', 'Check whether a newer upstream commit is available without updating', false)
    .option('--dry-run', 'Preview update steps without modifying files', false)
    .option(
      '--force',
      'Rebuild and relink even if already up to date or working tree is dirty',
      false,
    )
    .option('--dir <path>', 'Explicit Lattice installation repo path')
    .action((opts) => {
      const res = runSelfUpdate({
        installDir: opts.dir as string | undefined,
        checkOnly: Boolean(opts.check),
        dryRun: Boolean(opts.dryRun),
        force: Boolean(opts.force),
      });
      printOut(res, globalJson(), formatSelfUpdate(res));
    });

  program
    .command('upgrade')
    .description(
      'Upgrade managed repo skills & hooks (preserving lattice.yaml & specs), or pass --self to update the Lattice CLI itself',
    )
    .option(
      '--self',
      'Update the global Lattice CLI installation instead of repo hooks/skills',
      false,
    )
    .option('--check', 'With --self: only check if an upstream update is available', false)
    .option('--force', 'With --self: rebuild/relink even when already up to date', false)
    .option('--dir <path>', 'With --self: explicit Lattice installation repo path')
    .option('--dry-run', 'Preview upgrade changes', false)
    .option('--claude', 'Claude Code')
    .option('--gemini', 'Gemini CLI')
    .option('--antigravity', 'Antigravity')
    .option('--codex', 'Codex CLI')
    .option('--cursor', 'Cursor')
    .option('--opencode', 'OpenCode')
    .option('--pi', 'Pi coding agent')
    .option('--all', 'All clients')
    .option(
      '--with-mcp',
      'Install/keep optional 11-tool MCP configs (preserves existing repo setting if omitted)',
    )
    .option('--no-with-mcp', 'Strip optional MCP configs and switch to zero-MCP progressive mode')
    .action((opts) => {
      if (opts.self) {
        const res = runSelfUpdate({
          installDir: opts.dir as string | undefined,
          checkOnly: Boolean(opts.check),
          dryRun: Boolean(opts.dryRun),
          force: Boolean(opts.force),
        });
        printOut(res, globalJson(), formatSelfUpdate(res));
        return;
      }
      const res = upgradeProject({
        cwd: globalCwd(),
        targets: collectTargets(opts, globalCwd()),
        dryRun: Boolean(opts.dryRun),
        withMcp: typeof opts.withMcp === 'boolean' ? opts.withMcp : undefined,
      });
      printOut(
        res,
        globalJson(),
        `Upgraded Lattice at ${res.repoRoot} (${res.actions.length} actions)`,
      );
    });

  program
    .command('uninstall')
    .description('Cleanly remove Lattice skills, MCP entries, hooks, and AGENTS.md block')
    .option('--dry-run', 'Preview uninstall actions', false)
    .action((opts) => {
      const actions = uninstallProject(globalCwd(), Boolean(opts.dryRun));
      printOut(
        actions,
        globalJson(),
        actions.map((a) => `  ${a.op.toUpperCase().padEnd(6)} ${a.detail}: ${a.path}`).join('\n') ||
          'Nothing to uninstall.',
      );
    });

  // --- task ---
  const taskCmd = program
    .command('task')
    .description('Manage tasks (L0/L1/L2), DAG readiness, and micro-steps');

  taskCmd
    .command('create <title>')
    .option('--id <id>', 'Custom task ID')
    .option('--rigor <level>', 'Rigor level: L0|L1|L2')
    .option('--domain <name>', 'Living spec domain name')
    .option('--goal <text>', 'Concrete desired outcome for ## Goal')
    .option('--non-goal <item...>', 'Explicit out-of-scope items for ## Non-Goals')
    .option('--delta <markdown>', 'OpenSpec ## Delta markdown content')
    .option('--delta-file <path>', 'Read OpenSpec ## Delta markdown from file')
    .option('--allow <glob...>', 'Allowed path globs')
    .option('--deny <glob...>', 'Forbidden path globs')
    .option('--strict', 'Enforce allow globs as hard blocks', false)
    .option('--depends-on <id...>', 'Dependency task IDs')
    .option('--step <title...>', 'Atomic micro-steps')
    .option('--ac <spec...>', 'Acceptance criteria in "ID:text[::verifyCmd]" format')
    .option('--context-common <ref...>', 'Shared context slice refs (file#symbol or file#heading)')
    .option('--context-implement <ref...>', 'Implementer context slice refs')
    .option('--context-review <ref...>', 'Reviewer context slice refs')
    .option('--context-debug <ref...>', 'Debugger context slice refs')
    .option(
      '--from-blast <ref...>',
      'Auto-populate --allow globs and --context-common refs from `lt blast <file#symbol>`',
    )
    .option('--blast-depth <n>', 'BFS hop depth when using --from-blast (1-5)', '2')
    .option('--actor <actor>', 'Creator actor')
    .action((title: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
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
        const deltaMarkdown = opts.deltaFile
          ? fs.readFileSync(opts.deltaFile as string, 'utf8')
          : (opts.delta as string | undefined);

        const allowSet = new Set<string>((opts.allow as string[] | undefined) ?? []);
        const commonSet = new Set<string>((opts.contextCommon as string[] | undefined) ?? []);
        const blastRefs = (opts.fromBlast as string[] | undefined) ?? [];
        const blastDepth = Number.parseInt(String(opts.blastDepth ?? '2'), 10);
        const blastNotes: string[] = [];
        for (const ref of blastRefs) {
          const rep = computeBlastRadius(db, paths, config, ref, {
            depth: Number.isFinite(blastDepth) ? blastDepth : 2,
          });
          if (!rep.exists) {
            throw new Error(`--from-blast target not found: ${ref}`);
          }
          for (const g of rep.suggestedAllowGlobs) allowSet.add(g);
          for (const c of rep.suggestedContextRefs) commonSet.add(c);
          blastNotes.push(
            `${ref} (+${rep.suggestedAllowGlobs.length} allow, +${rep.suggestedContextRefs.length} context)`,
          );
        }

        const task = createTask(db, paths, config, {
          id: opts.id as string | undefined,
          title,
          rigor: opts.rigor as Rigor | undefined,
          domain: opts.domain as string | undefined,
          goal: opts.goal as string | undefined,
          nonGoals: opts.nonGoal as string[] | undefined,
          deltaMarkdown,
          allow: allowSet.size > 0 ? [...allowSet] : undefined,
          deny: opts.deny as string[] | undefined,
          strictBoundary: Boolean(opts.strict),
          dependsOn: opts.dependsOn as string[] | undefined,
          steps,
          acs,
          context: {
            common: commonSet.size > 0 ? [...commonSet] : undefined,
            implement: opts.contextImplement as string[] | undefined,
            review: opts.contextReview as string[] | undefined,
            debug: opts.contextDebug as string[] | undefined,
          },
          actor: (opts.actor as string | undefined) ?? identity.actor,
        });
        printOut(
          task,
          globalJson(),
          `Created ${task.id} (${task.rigor}, ${task.status}): ${task.title}${task.specPath ? `\n  spec: ${task.specPath}` : ''}${blastNotes.length > 0 ? `\n  from-blast: ${blastNotes.join('; ')}` : ''}`,
        );
      } finally {
        db.close();
      }
    });

  taskCmd.command('list').action(() => {
    const { db } = openCtx(globalCwd());
    try {
      const tasks = listAllTasks(db);
      printOut(
        tasks,
        globalJson(),
        tasks.length === 0
          ? 'No tasks.'
          : tasks
              .map(
                (t) =>
                  `${t.id} [${t.rigor}/${t.status}] ${t.title}${t.assignee ? ` (@${t.assignee})` : ''}`,
              )
              .join('\n'),
      );
    } finally {
      db.close();
    }
  });

  taskCmd.command('ready').action(() => {
    const { db } = openCtx(globalCwd());
    try {
      const ready = getReadyTasks(db);
      printOut(
        ready,
        globalJson(),
        ready.length === 0
          ? 'No ready tasks.'
          : ready.map((t) => `${t.id} [${t.rigor}/${t.status}] ${t.title}`).join('\n'),
      );
    } finally {
      db.close();
    }
  });

  taskCmd.command('show [taskId]').action((taskId?: string) => {
    const { paths, identity, db } = openCtx(globalCwd());
    try {
      const id = taskId ?? resolveActiveTask(db, paths, identity.actor)?.id;
      if (!id) throw new Error('No taskId specified and no active task found.');
      const task = getTaskById(db, id);
      if (!task) throw new Error(`Task not found: ${id}`);
      printOut(task, globalJson());
    } finally {
      db.close();
    }
  });

  taskCmd
    .command('claim <taskId>')
    .option('--actor <actor>', 'Claiming actor')
    .option('--model <family>', 'Model family')
    .option('--ttl <sec>', 'Claim heartbeat TTL in seconds')
    .option('--force', 'Override existing claim/draft check', false)
    .action((taskId: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const res = claimTask(db, paths, config, {
          taskId,
          actor: (opts.actor as string | undefined) ?? identity.actor,
          modelFamily: (opts.model as ModelFamily | undefined) ?? identity.modelFamily,
          ttlSec: opts.ttl ? Number.parseInt(opts.ttl as string, 10) : undefined,
          force: Boolean(opts.force),
        });
        printOut(
          res,
          globalJson(),
          `Claimed ${res.task.id} as ${res.task.assignee}${
            res.task.claimExpiresAt ? ` (ttl until ${res.task.claimExpiresAt})` : ''
          }${
            res.fileCollisions.length > 0
              ? `\n⚠️ File scope overlaps: ${res.fileCollisions.map((c) => c.taskId).join(', ')}`
              : ''
          }`,
        );
      } finally {
        db.close();
      }
    });

  taskCmd
    .command('release <taskId>')
    .description('Gracefully release an active claim back to open/ready (preserves RBAC history)')
    .option('--actor <actor>', 'Actor')
    .option('--role <role>', 'Role', 'implementer')
    .option('--reason <text>', 'Release reason')
    .option('--force', 'Force release even if claimed by another actor', false)
    .action((taskId: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const task = releaseTask(db, paths, config, {
          taskId,
          actor: (opts.actor as string | undefined) ?? identity.actor,
          role: opts.role as Role,
          reason: opts.reason as string | undefined,
          force: Boolean(opts.force),
        });
        printOut(task, globalJson(), `Released ${task.id} back to '${task.status}'`);
      } finally {
        db.close();
      }
    });

  taskCmd
    .command('cancel <taskId>')
    .description('Cancel a task so `lt wave` and `lt next` no longer schedule it')
    .option('--actor <actor>', 'Actor')
    .option('--role <role>', 'Role', 'implementer')
    .option('--reason <text>', 'Cancellation reason')
    .option('--force', 'Force cancel even if claimed by another actor or already terminal', false)
    .action((taskId: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const task = cancelTask(db, paths, config, {
          taskId,
          actor: (opts.actor as string | undefined) ?? identity.actor,
          role: opts.role as Role,
          reason: opts.reason as string | undefined,
          force: Boolean(opts.force),
        });
        printOut(task, globalJson(), `Cancelled ${task.id} (${task.title})`);
      } finally {
        db.close();
      }
    });

  taskCmd
    .command('reap')
    .description('Reclaim tasks whose claim heartbeat TTL has expired')
    .option('--dry-run', 'Preview expired zombie claims without releasing them', false)
    .action((opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const res = reapStaleClaims(db, paths, config, {
          actor: identity.actor,
          dryRun: Boolean(opts.dryRun),
        });
        printOut(
          res,
          globalJson(),
          res.reaped.length === 0
            ? 'No expired zombie task claims.'
            : `${res.dryRun ? '[DRY RUN] ' : ''}Reaped ${res.reaped.length} stale claim(s):\n` +
                res.reaped
                  .map(
                    (r) =>
                      `  - ${r.taskId} (${r.assignee ?? 'unknown'}, ${r.overdueSec}s overdue): ${r.title}`,
                  )
                  .join('\n'),
        );
      } finally {
        db.close();
      }
    });

  taskCmd
    .command('step <taskId> <stepId>')
    .option('--actor <actor>', 'Actor')
    .action((taskId: string, stepId: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const task = completeStep(
          db,
          paths,
          config,
          taskId,
          stepId,
          (opts.actor as string | undefined) ?? identity.actor,
        );
        printOut(task, globalJson(), `Completed step ${stepId} on ${task.id}`);
      } finally {
        db.close();
      }
    });

  taskCmd
    .command('transition <taskId> <status>')
    .option('--role <role>', 'Role', 'architect')
    .option('--actor <actor>', 'Actor')
    .action((taskId: string, status: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const task = transitionTask(
          db,
          paths,
          config,
          taskId,
          status as TaskStatus,
          (opts.actor as string | undefined) ?? identity.actor,
          opts.role as Role,
        );
        printOut(task, globalJson(), `Transitioned ${task.id} -> ${task.status}`);
      } finally {
        db.close();
      }
    });

  // --- plan / wave / merge-queue (DAG Orchestration) ---
  const planCmd = program
    .command('plan')
    .description('Validate and apply declarative YAML/JSON multi-task DAG plans');

  const formatWavePlanHuman = (wp: ExecutionWavePlan): string => {
    if (!wp.valid) {
      return `Invalid DAG — cycles detected:\n${wp.cycles.map((c) => `  - ${c.join(' -> ')}`).join('\n')}`;
    }
    if (wp.waves.length === 0) return 'No pending tasks in DAG.';
    const lines: string[] = [];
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
  };

  planCmd
    .command('preview <file>')
    .description('Validate a YAML/JSON plan (cycle check + wave preview) without writing anything')
    .action((file: string) => {
      const { config, db } = openCtx(globalCwd());
      try {
        const plan = parseTaskPlanFile(file);
        const preview = previewTaskPlan(db, config, plan);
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

  const executeWaveRun = async (rawOpts: Record<string, unknown>, cmd?: Command) => {
    const opts = mergeWaveRunOpts(rawOpts, cmd);
    const { paths, config, identity, db } = openCtx(globalCwd());
    try {
      const detected = detectInstalledClients({ repoRoot: paths.mainRepoRoot });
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

      const res = await runExecutionWave(db, paths, config, {
        target: route.defaultWorker as RelayTarget,
        l1Target: route.l1Worker as RelayTarget,
        l2Target: route.l2Worker as RelayTarget,
        reviewTarget:
          opts.review === false ? undefined : (route.reviewer as RelayTarget | undefined),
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
      const routeSummary =
        route.l1Worker !== route.l2Worker
          ? `L1=${route.l1Worker}, L2=${route.l2Worker}${route.reviewer && opts.review !== false ? `, review=${route.reviewer}` : ''}`
          : `worker=${route.defaultWorker}${route.reviewer && opts.review !== false ? `, review=${route.reviewer}` : ''}`;
      const human = [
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
              ]
            : []),
        ]),
      ].join('\n');
      printOut({ ...res, route }, globalJson(), human);
      const anyFailed = res.wavesExecuted.some((w) =>
        w.outcomes.some(
          (o) =>
            o.status === 'error' ||
            o.status === 'relay_failed' ||
            o.status === 'gate_failed' ||
            o.status === 'review_rejected',
        ),
      );
      if (
        !res.dryRun &&
        (res.stoppedReason === 'no_progress_in_wave' ||
          res.stoppedReason.startsWith('dag_cycle:') ||
          anyFailed)
      ) {
        process.exitCode = 1;
      }
    } finally {
      db.close();
    }
  };

  const waveCmd = attachWaveRunOptions(
    program
      .command('wave')
      .description(
        'Zero-flag parallel DAG wave runner (uses `lt route` defaults + auto-merge; subcommands: plan, run)',
      ),
  ).action(executeWaveRun);

  waveCmd
    .command('plan')
    .description('Preview conflict-free parallel execution waves for all pending tasks')
    .option('--concurrency <n>', 'Max parallel tasks per wave')
    .option('--exclude-draft', 'Exclude draft L2 tasks from wave planning', false)
    .action((opts) => {
      const { db } = openCtx(globalCwd());
      try {
        const wp = planExecutionWaves(db, {
          includeDraft: !opts.excludeDraft,
          maxConcurrency: opts.concurrency
            ? Number.parseInt(opts.concurrency as string, 10)
            : undefined,
        });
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
  ).action(executeWaveRun);

  program
    .command('mode [level]')
    .description('View or switch local adaptive harness mode: auto | quiet | strict')
    .option(
      '--global',
      'Store mode globally in ~/.lattice/routing.yaml instead of this repo',
      false,
    )
    .action((level?: string, opts?: { global?: boolean }) => {
      const cwd = globalCwd();
      const paths = resolveRepoPaths(cwd);
      const isGlobal = Boolean(opts?.global);

      if (level) {
        const parsed = HarnessModeSchema.safeParse(level.trim().toLowerCase());
        if (!parsed.success) {
          throw new Error(`Invalid mode '${level}'. Choose one of: auto, quiet, strict`);
        }
        const nextMode: HarnessMode = parsed.data;
        if (isGlobal) {
          const globalPath = getGlobalRoutingPath();
          const cur = loadRoutingFile(globalPath) ?? {};
          saveRoutingFile(globalPath, { ...cur, mode: nextMode });
          printOut(
            { scope: 'global', path: globalPath, mode: nextMode },
            globalJson(),
            `Global harness mode set to '${nextMode}' (${globalPath}).`,
          );
          return;
        }
        if (!fs.existsSync(paths.latticeDir)) {
          throw new Error(
            "Lattice is not initialized in this repo. Run 'lt init' first, or pass '--global'.",
          );
        }
        const identity = loadLocalIdentity(paths);
        saveLocalIdentity(paths, { ...identity, mode: nextMode });
        printOut(
          { scope: 'repo-local', path: paths.localIdentityPath, mode: nextMode },
          globalJson(),
          `Repo-local harness mode set to '${nextMode}' (${paths.localIdentityPath}).`,
        );
        return;
      }

      const config = loadConfig(paths);
      const identity = loadLocalIdentity(paths);
      const isInitialized = fs.existsSync(paths.configPath) || fs.existsSync(paths.stateDbPath);
      if (!isInitialized) {
        const route = resolveEffectiveRoute(paths, config, [], {
          localIdentityMode: identity.mode,
        });
        const effProfile =
          route.mode === 'quiet' ? 'frontier' : route.mode === 'strict' ? 'guided' : 'balanced';
        const summary = {
          mode: route.mode,
          profile: effProfile,
          source: route.mode === 'auto' ? 'default:balanced' : `mode:${route.mode}`,
          initialized: false,
        };
        const human = [
          `Harness Mode: ${summary.mode} -> Effective Profile: ${summary.profile} (${summary.source})`,
          `Repo: not initialized with Lattice yet (showing global/env defaults)`,
          `Switch anytime: lt mode auto|quiet|strict --global`,
        ].join('\n');
        printOut(summary, globalJson(), human);
        return;
      }
      const db = openStateDb(paths.stateDbPath);
      try {
        const task = resolveActiveTask(db, paths, identity.actor);
        const resolved = resolveEffectiveProfile(db, paths, config, identity, task, {
          client: identity.client,
        });
        const human = [
          `Harness Mode: ${resolved.mode} -> Effective Profile: ${resolved.profile} (${resolved.source})`,
          `Model: ${resolved.modelId ?? '(auto/none)'} [family=${resolved.modelFamily}]`,
          `AIMD: strikes=${resolved.aimd.strikes}, cleanStreak=${resolved.aimd.cleanStreak}, escalated=${resolved.aimd.escalated}`,
          `Switch anytime: lt mode auto | lt mode quiet | lt mode strict (add --global for all repos)`,
        ].join('\n');
        printOut(resolved, globalJson(), human);
      } finally {
        db.close();
      }
    });

  const formatRouteHuman = (r: ReturnType<typeof resolveEffectiveRoute>): string =>
    [
      `Lattice Execution Route (${r.sources.localExists ? 'repo-local' : r.sources.globalExists ? 'global' : 'auto-detected'}):`,
      `  Mode:          ${r.mode}`,
      `  Default/L1:    ${r.l1Worker} (profile=${r.workerProfiles[r.l1Worker] ?? 'balanced'})`,
      `  L2 Worker:     ${r.l2Worker} (profile=${r.workerProfiles[r.l2Worker] ?? 'balanced'})`,
      `  L2 Reviewer:   ${r.reviewer ?? '(none)'}`,
      `  Wave Defaults: concurrency=${r.concurrency}, autoMerge=${r.autoMerge}, maxRepairRounds=${r.maxRepairRounds}`,
      `  Detected CLIs: ${r.detectedHeadlessClients.length > 0 ? r.detectedHeadlessClients.join(', ') : '(none on PATH)'}`,
      ...(Object.keys(r.drivers).length > 0
        ? [
            `  Custom Drivers: ${Object.entries(r.drivers)
              .map(([k, d]) => `${k}(${d.command}${d.profile ? `/${d.profile}` : ''})`)
              .join(', ')}`,
          ]
        : []),
      `  Global File:   ${r.sources.globalPath}${r.sources.globalExists ? '' : ' (not created yet)'}`,
      ...(r.sources.localPath && r.sources.localExists
        ? [`  Local Override:${r.sources.localPath}`]
        : []),
    ].join('\n');

  const routeCmd = program
    .command('route')
    .description(
      'Configure personal cross-repo worker/reviewer routing once (used by zero-flag `lt wave`)',
    )
    .action(async () => {
      const cwd = globalCwd();
      const paths = resolveRepoPaths(cwd);
      const config = loadConfig(paths);
      const identity = loadLocalIdentity(paths);
      const detected = detectInstalledClients({ repoRoot: paths.mainRepoRoot });
      const current = resolveEffectiveRoute(paths, config, detected, {
        localIdentityMode: identity.mode,
      });

      const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !globalJson());
      if (!interactive) {
        printOut(current, globalJson(), formatRouteHuman(current));
        return;
      }

      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        process.stdout.write(
          `\nDetected headless CLIs: ${current.detectedHeadlessClients.join(', ') || 'none'}\n` +
            `Configure global defaults in ${current.sources.globalPath} (press Enter to keep default):\n`,
        );
        const l1Ans = (await rl.question(`  L1 / default worker [${current.l1Worker}]: `)).trim();
        const l2Ans = (
          await rl.question(`  L2 core worker [${l1Ans || current.l2Worker}]: `)
        ).trim();
        const revDefault = current.reviewer ?? 'none';
        const revAns = (await rl.question(`  L2 cross-model reviewer [${revDefault}]: `)).trim();

        const l1Worker = l1Ans || current.l1Worker;
        const l2Worker = l2Ans || l1Ans || current.l2Worker;
        const reviewer = revAns.toLowerCase() === 'none' ? 'none' : revAns || current.reviewer;

        const globalPath = getGlobalRoutingPath();
        const prev = loadRoutingFile(globalPath) ?? {};
        saveRoutingFile(globalPath, {
          ...prev,
          defaultWorker: l1Worker,
          l1Worker,
          l2Worker,
          reviewer,
        });
        const updated = resolveEffectiveRoute(paths, config, detected, {
          localIdentityMode: identity.mode,
        });
        process.stdout.write(
          '\nSaved global routing. Run `lt wave` in any repo with zero flags!\n',
        );
        printOut(updated, globalJson(), formatRouteHuman(updated));
      } finally {
        rl.close();
      }
    });

  routeCmd
    .command('show')
    .description('Display resolved worker/reviewer routing without prompting')
    .action(() => {
      const cwd = globalCwd();
      const paths = resolveRepoPaths(cwd);
      const config = loadConfig(paths);
      const identity = loadLocalIdentity(paths);
      const detected = detectInstalledClients({ repoRoot: paths.mainRepoRoot });
      const current = resolveEffectiveRoute(paths, config, detected, {
        localIdentityMode: identity.mode,
      });
      printOut(current, globalJson(), formatRouteHuman(current));
    });

  routeCmd
    .command('set')
    .description('Set global (or --local) worker/reviewer routing non-interactively')
    .option('--worker <client>', 'Default worker CLI target')
    .option('--l1 <client>', 'Worker CLI target for L1 tasks (e.g. local/cheap worker)')
    .option('--l2 <client>', 'Worker CLI target for L2 tasks (e.g. frontier worker)')
    .option('--reviewer <client>', 'Cross-model reviewer for L2 tasks')
    .option('--no-reviewer', 'Clear configured L2 reviewer')
    .option('--profile <pair...>', 'Per-worker profile mapping (e.g. pi=guided codex=frontier)')
    .option('--concurrency <n>', 'Default max concurrent worktrees per wave')
    .option('--auto-merge', 'Enable auto-merge by default for `lt wave`')
    .option('--no-auto-merge', 'Disable auto-merge by default for `lt wave`')
    .option('--max-repair-rounds <n>', 'Default max repair rounds per wave task')
    .option('--mode <mode>', 'Default harness mode (auto|quiet|strict)')
    .option(
      '--local',
      'Save override to this repo (.lattice/.local/routing.yaml) instead of global',
      false,
    )
    .action((opts) => {
      const cwd = globalCwd();
      const paths = resolveRepoPaths(cwd);
      if (opts.local && !fs.existsSync(paths.latticeDir)) {
        throw new Error(
          "Lattice is not initialized in this repo. Run 'lt init' first, or omit '--local' to save globally.",
        );
      }
      const targetPath = opts.local ? getLocalRoutingPath(paths) : getGlobalRoutingPath();
      const prev = loadRoutingFile(targetPath) ?? { version: 1, workerProfiles: {}, drivers: {} };
      const nextProfiles: Record<string, HarnessProfile> = { ...(prev.workerProfiles ?? {}) };

      if (Array.isArray(opts.profile)) {
        for (const rawPair of opts.profile as string[]) {
          const [k, v] = rawPair.split('=').map((s) => s.trim());
          const parsedP = HarnessProfileSchema.safeParse(v);
          if (!k || !parsedP.success) {
            throw new Error(
              `Invalid --profile '${rawPair}'. Use <target>=frontier|balanced|guided (e.g. pi=guided).`,
            );
          }
          nextProfiles[k] = parsedP.data;
        }
      }

      const nextMode = opts.mode
        ? HarnessModeSchema.parse(String(opts.mode).toLowerCase())
        : prev.mode;
      const explicitWorker = opts.worker as string | undefined;
      const saved = saveRoutingFile(targetPath, {
        ...prev,
        mode: nextMode,
        defaultWorker: explicitWorker ?? prev.defaultWorker,
        l1Worker: (opts.l1 as string | undefined) ?? explicitWorker ?? prev.l1Worker,
        l2Worker: (opts.l2 as string | undefined) ?? explicitWorker ?? prev.l2Worker,
        reviewer:
          opts.reviewer === false
            ? 'none'
            : typeof opts.reviewer === 'string'
              ? opts.reviewer
              : prev.reviewer,
        concurrency: opts.concurrency
          ? Number.parseInt(opts.concurrency as string, 10)
          : prev.concurrency,
        autoMerge: typeof opts.autoMerge === 'boolean' ? opts.autoMerge : prev.autoMerge,
        maxRepairRounds: opts.maxRepairRounds
          ? Number.parseInt(opts.maxRepairRounds as string, 10)
          : prev.maxRepairRounds,
        workerProfiles: nextProfiles,
      });

      const config = loadConfig(paths);
      const identity = loadLocalIdentity(paths);
      const detected = detectInstalledClients({ repoRoot: paths.mainRepoRoot });
      const resolved = resolveEffectiveRoute(paths, config, detected, {
        localIdentityMode: identity.mode,
      });
      printOut(
        { path: targetPath, saved, resolved },
        globalJson(),
        `Saved ${targetPath}\n${formatRouteHuman(resolved)}`,
      );
    });

  routeCmd
    .command('add-driver <name>')
    .description(
      'Register a reusable local Ollama/vLLM or custom headless driver without editing YAML',
    )
    .option('--ollama <model>', 'Preset for a local Ollama model (e.g. qwen2.5-coder:14b)')
    .option(
      '--via <runner>',
      'Runner for --ollama preset: pi | opencode | ollama (auto-detects installed runner if omitted)',
    )
    .option('--cmd <command>', 'Custom executable/binary name or path')
    .option('--arg <arg...>', 'Arguments passed to --cmd (supports {{prompt}} placeholder)')
    .option('--family <family>', 'Model family: claude | openai | gemini | other', 'other')
    .option('--profile <profile>', 'Default profile: frontier | balanced | guided')
    .option('--set-l1', 'Immediately assign this driver as L1 worker', false)
    .option('--set-l2', 'Immediately assign this driver as L2 worker', false)
    .option('--set-worker', 'Immediately assign this driver as default + L1 + L2 worker', false)
    .option(
      '--local',
      'Save driver in this repo (.lattice/.local/routing.yaml) instead of global',
      false,
    )
    .action((name: string, opts) => {
      const cleanName = name.trim();
      if (!/^[a-zA-Z0-9._-]+$/.test(cleanName)) {
        throw new Error(
          `Invalid driver name '${name}'. Use letters, digits, dots, underscores, or hyphens.`,
        );
      }
      const cwd = globalCwd();
      const paths = resolveRepoPaths(cwd);
      if (opts.local && !fs.existsSync(paths.latticeDir)) {
        throw new Error(
          "Lattice is not initialized in this repo. Run 'lt init' first, or omit '--local' to save globally.",
        );
      }
      const via = String(opts.via ?? detectPreferredOllamaRunner()).toLowerCase();
      if (via !== 'pi' && via !== 'opencode' && via !== 'ollama') {
        throw new Error(`Invalid --via '${opts.via}'. Choose one of: pi, opencode, ollama`);
      }
      const profile = opts.profile
        ? HarnessProfileSchema.parse(String(opts.profile).toLowerCase())
        : undefined;
      const driver = buildPresetDriver({
        ollamaModel: opts.ollama as string | undefined,
        via,
        command: opts.cmd as string | undefined,
        args: Array.isArray(opts.arg) ? (opts.arg as string[]) : undefined,
        modelFamily: opts.family as ModelFamily | undefined,
        profile,
      });

      const targetPath = opts.local ? getLocalRoutingPath(paths) : getGlobalRoutingPath();
      const prev = loadRoutingFile(targetPath) ?? { version: 1, workerProfiles: {}, drivers: {} };
      const nextDrivers = { ...(prev.drivers ?? {}), [cleanName]: driver };
      const nextProfiles = {
        ...(prev.workerProfiles ?? {}),
        ...(driver.profile ? { [cleanName]: driver.profile } : {}),
      };

      const saved = saveRoutingFile(targetPath, {
        ...prev,
        drivers: nextDrivers,
        workerProfiles: nextProfiles,
        defaultWorker: opts.setWorker ? cleanName : prev.defaultWorker,
        l1Worker: opts.setL1 || opts.setWorker ? cleanName : prev.l1Worker,
        l2Worker: opts.setL2 || opts.setWorker ? cleanName : prev.l2Worker,
      });

      const config = loadConfig(paths);
      const identity = loadLocalIdentity(paths);
      const detected = detectInstalledClients({ repoRoot: paths.mainRepoRoot });
      const resolved = resolveEffectiveRoute(paths, config, detected, {
        localIdentityMode: identity.mode,
      });
      const binaryInstalled = commandExistsOnPath(driver.command) || fs.existsSync(driver.command);
      const installNote = binaryInstalled
        ? ''
        : `\nNote: '${driver.command}' was not found on PATH yet; install it before running 'lt wave'.`;
      printOut(
        { path: targetPath, driverName: cleanName, driver, binaryInstalled, saved, resolved },
        globalJson(),
        `Added driver '${cleanName}' (${driver.command} ${driver.args.join(' ')}) to ${targetPath}${installNote}\n${formatRouteHuman(resolved)}`,
      );
    });

  routeCmd
    .command('remove-driver <name>')
    .description('Remove a custom driver from global (or --local) routing.yaml')
    .option(
      '--local',
      'Remove from repo-local .lattice/.local/routing.yaml instead of global',
      false,
    )
    .action((name: string, opts) => {
      const paths = resolveRepoPaths(globalCwd());
      const targetPath = opts.local ? getLocalRoutingPath(paths) : getGlobalRoutingPath();
      const prev = loadRoutingFile(targetPath);
      if (!prev || !prev.drivers[name]) {
        printOut(
          { path: targetPath, removed: false, driverName: name },
          globalJson(),
          `Driver '${name}' not found in ${targetPath}.`,
        );
        return;
      }
      const nextDrivers = { ...prev.drivers };
      delete nextDrivers[name];
      const nextProfiles = { ...prev.workerProfiles };
      delete nextProfiles[name];
      saveRoutingFile(targetPath, {
        ...prev,
        drivers: nextDrivers,
        workerProfiles: nextProfiles,
        defaultWorker: prev.defaultWorker === name ? undefined : prev.defaultWorker,
        l1Worker: prev.l1Worker === name ? undefined : prev.l1Worker,
        l2Worker: prev.l2Worker === name ? undefined : prev.l2Worker,
        reviewer: prev.reviewer === name ? undefined : prev.reviewer,
      });
      printOut(
        { path: targetPath, removed: true, driverName: name },
        globalJson(),
        `Removed driver '${name}' from ${targetPath}.`,
      );
    });

  routeCmd
    .command('reset')
    .description('Remove global (or --local) routing file and revert to zero-config auto-detection')
    .option('--local', 'Reset repo-local .lattice/.local/routing.yaml instead of global', false)
    .action((opts) => {
      const paths = resolveRepoPaths(globalCwd());
      const targetPath = opts.local ? getLocalRoutingPath(paths) : getGlobalRoutingPath();
      const removed = resetRoutingFile(targetPath);
      printOut(
        { path: targetPath, removed },
        globalJson(),
        removed
          ? `Removed ${targetPath} (reverted to auto-detection).`
          : `No routing file found at ${targetPath}.`,
      );
    });

  program
    .command('brief [taskId]')
    .description(
      'Print compact open-book Surgical Briefing Pack (symbols + slices + vaccines + ACs)',
    )
    .option('--max-bytes <n>', 'Max UTF-8 byte cap for brief output', '4800')
    .action((taskId?: string, opts?: { maxBytes?: string }) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const resolvedId = taskId ?? resolveActiveTask(db, paths, identity.actor)?.id;
        if (!resolvedId) {
          throw new Error('No taskId provided and no active task found.');
        }
        const packet = buildSurgicalBrief(db, paths, config, resolvedId, {
          maxBytes: opts?.maxBytes ? Number.parseInt(opts.maxBytes, 10) : 4800,
        });
        printOut(packet, globalJson(), packet.compactText);
      } finally {
        db.close();
      }
    });

  program
    .command('merge-queue')
    .description('Serial anti-regression merge queue: rebase -> re-gate -> merge -> cleanup')
    .option('--task <id...>', 'Explicit task IDs to merge (defaults to all mergeable branch tasks)')
    .option('--target-branch <branch>', 'Target branch override (defaults to current main branch)')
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

  // --- spec (OpenSpec Living Specs & Change Spec authoring lifecycle) ---
  const specCmd = program
    .command('spec')
    .description(
      'OpenSpec Living Specs & Change Spec authoring, sync, and anti-laziness validation',
    );

  specCmd
    .command('init <domain>')
    .description('Bootstrap a baseline Living Spec at .lattice/specs/<domain>.md')
    .option('--title <title>', 'Human-readable spec title')
    .option('--summary <text>', 'High-level domain overview')
    .option('--tracks <glob...>', 'Code path globs tracked for staleness detection')
    .option('--threshold <n>', 'Commit threshold before marking spec STALE', '10')
    .option('--req <spec...>', 'Initial requirements in "REQ-ID:title" or "title" format')
    .option('--overwrite', 'Overwrite existing living spec file', false)
    .action((domain: string, opts) => {
      const { paths, db } = openCtx(globalCwd());
      try {
        const requirements = ((opts.req as string[] | undefined) ?? []).map((raw) => {
          const idx = raw.indexOf(':');
          if (idx > 0 && /^REQ-/i.test(raw.slice(0, idx).trim())) {
            return { id: raw.slice(0, idx).trim(), title: raw.slice(idx + 1).trim() };
          }
          return { title: raw.trim() };
        });
        const res = initLivingSpec(db, paths, {
          domain,
          title: opts.title as string | undefined,
          summary: opts.summary as string | undefined,
          tracks: opts.tracks as string[] | undefined,
          staleThresholdCommits: Number.parseInt(opts.threshold as string, 10),
          requirements,
          overwrite: Boolean(opts.overwrite),
        });
        printOut(
          res,
          globalJson(),
          `${res.created ? 'Created' : 'Existing'} living spec ${res.relPath} (${res.requirementCount} req(s), verified@${res.verifiedAtSha.slice(0, 8)})`,
        );
      } finally {
        db.close();
      }
    });

  specCmd
    .command('list')
    .description('List all Living Specs (staleness & req count) and active Change Specs')
    .action(() => {
      const { paths, db } = openCtx(globalCwd());
      try {
        const res = listSpecs(db, paths);
        const lines: string[] = [];
        lines.push(`Living Specs (${res.living.length}):`);
        if (res.living.length === 0) {
          lines.push('  (none)');
        } else {
          for (const s of res.living) {
            lines.push(
              `  ${s.stale ? 'STALE' : 'FRESH'} ${s.domain} (${s.requirementCount} reqs, +${s.commitsSinceVerified}/${s.threshold} commits) -> ${s.relPath}`,
            );
          }
        }
        lines.push(`Active Change Specs (${res.changes.length}):`);
        if (res.changes.length === 0) {
          lines.push('  (none)');
        } else {
          for (const c of res.changes) {
            lines.push(
              `  ${c.taskId} [${c.rigor}/${c.status}]${c.dirty ? ' [DIRTY]' : ''} ${c.title} (steps=${c.stepCount}, acs=${c.acCount}, delta=+${c.deltaCounts.added}/~${c.deltaCounts.modified}/-${c.deltaCounts.removed})`,
            );
          }
        }
        printOut(res, globalJson(), lines.join('\n'));
      } finally {
        db.close();
      }
    });

  specCmd
    .command('show <target>')
    .description('Display a Living Spec (by domain) or Change Spec (by taskId)')
    .action((target: string) => {
      const { paths, db } = openCtx(globalCwd());
      try {
        const doc = showSpec(db, paths, target);
        if (!doc) throw new Error(`Spec not found: ${target}`);
        printOut(doc, globalJson(), doc.raw.trimEnd());
      } finally {
        db.close();
      }
    });

  specCmd
    .command('sync <taskId>')
    .description(
      'Sync edits from .lattice/specs/changes/<taskId>.md into SQLite & refresh specHash',
    )
    .option('--role <role>', 'Role performing sync (architect required after claim)', 'architect')
    .option('--actor <actor>', 'Actor')
    .option('--force', 'Override post-claim RBAC check', false)
    .action((taskId: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const res = syncChangeSpec(db, paths, config, {
          taskId,
          actor: (opts.actor as string | undefined) ?? identity.actor,
          role: opts.role as Role,
          force: Boolean(opts.force),
        });
        printOut(
          res,
          globalJson(),
          res.changed
            ? `Synced spec ${res.task.id} (hash ${res.specHash.slice(0, 10)}, steps=${res.task.steps.length}, acs=${res.task.acs.length})`
            : `Spec ${res.task.id} already in sync (${res.specHash.slice(0, 10)}).`,
        );
      } finally {
        db.close();
      }
    });

  specCmd
    .command('validate [taskId]')
    .description('Run zero-token anti-laziness & anti-hallucination spec validation + grounding')
    .action((taskId?: string) => {
      const { paths, identity, db } = openCtx(globalCwd());
      try {
        const id = taskId ?? resolveActiveTask(db, paths, identity.actor)?.id;
        if (!id) throw new Error('taskId is required when no active task exists.');
        const res = validateChangeSpec(db, paths, id);
        printOut(
          res,
          globalJson(),
          `${res.passed ? 'VALID' : 'INVALID'} spec ${res.taskId} (${res.rigor}, ${res.summary.blocks} block(s), ${res.summary.warns} warn(s), refs=${res.summary.checkedRefs})` +
            (res.issues.length > 0
              ? '\n' +
                res.issues.map((i) => `  [${i.severity}] ${i.ruleId}: ${i.message}`).join('\n')
              : ''),
        );
        if (!res.passed) process.exitCode = 1;
      } finally {
        db.close();
      }
    });

  specCmd
    .command('ready [taskId]')
    .description(
      'Atomically sync, strictly validate, and lock a change spec (or --all drafts) into ready status',
    )
    .option('--all', 'Promote all draft tasks that pass validation to ready', false)
    .option('--role <role>', 'Role', 'architect')
    .option('--actor <actor>', 'Actor')
    .action((taskId: string | undefined, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const actor = (opts.actor as string | undefined) ?? identity.actor;
        const role = opts.role as Role;
        if (opts.all) {
          const drafts = listAllTasks(db).filter((t) => t.status === 'draft');
          if (drafts.length === 0) {
            printOut({ promoted: [], failed: [] }, globalJson(), 'No draft tasks to promote.');
            return;
          }
          const promoted: Array<{ taskId: string; specHash: string; warns: number }> = [];
          const failed: Array<{ taskId: string; error: string }> = [];
          for (const d of drafts) {
            try {
              const res = promoteChangeSpecToReady(db, paths, config, {
                taskId: d.id,
                actor,
                role,
              });
              promoted.push({
                taskId: res.task.id,
                specHash: res.sync.specHash,
                warns: res.validation.summary.warns,
              });
            } catch (err) {
              failed.push({
                taskId: d.id,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          printOut(
            { promoted, failed },
            globalJson(),
            [
              `Promoted ${promoted.length}/${drafts.length} draft spec(s) to ready:`,
              ...promoted.map(
                (p) =>
                  `  OK   ${p.taskId} -> ready (hash ${p.specHash.slice(0, 10)}, ${p.warns} warn(s))`,
              ),
              ...failed.map((f) => `  FAIL ${f.taskId}: ${f.error}`),
            ].join('\n'),
          );
          if (failed.length > 0) process.exitCode = 1;
          return;
        }
        if (!taskId) {
          throw new Error('Specify <taskId> or pass --all to promote all draft specs.');
        }
        const res = promoteChangeSpecToReady(db, paths, config, {
          taskId,
          actor,
          role,
        });
        printOut(
          res,
          globalJson(),
          `Promoted ${res.task.id} -> ready (hash ${res.sync.specHash.slice(0, 10)}, ${res.validation.summary.warns} warn(s))`,
        );
      } finally {
        db.close();
      }
    });

  specCmd
    .command('stale')
    .description('Check living spec staleness or mark a living spec verified at HEAD')
    .option('--verify <domain>', 'Mark living spec verified at current HEAD')
    .action((opts) => {
      const { paths, db } = openCtx(globalCwd());
      try {
        if (opts.verify) {
          const sha = markSpecVerified(paths, opts.verify as string);
          if (!sha) throw new Error(`Living spec not found: ${opts.verify}`);
          printOut(
            { domain: opts.verify, verifiedAtSha: sha },
            globalJson(),
            `Marked ${opts.verify} verified at ${sha.slice(0, 8)}`,
          );
          return;
        }
        const stale = checkStaleSpecs(db, paths);
        printOut(
          stale,
          globalJson(),
          stale.length === 0
            ? 'No living specs.'
            : stale
                .map(
                  (s) =>
                    `${s.stale ? 'STALE' : 'FRESH'} ${s.domain} (+${s.commitsSinceVerified}/${s.threshold} commits)`,
                )
                .join('\n'),
        );
      } finally {
        db.close();
      }
    });

  const formatBlastHuman = (rep: ReturnType<typeof computeBlastRadius>): string => {
    if (!rep.exists) {
      return `Target not found: ${rep.targetRef} (provide a repo file, file#symbol, or living spec domain)`;
    }
    const lines: string[] = [
      `Blast Radius for ${rep.targetFile}${rep.targetSymbol ? `#${rep.targetSymbol}` : ''} (depth=${rep.depth}, impacted=${rep.impactedFiles.length})`,
    ];
    if (rep.impactedFiles.length === 0) {
      lines.push('  No downstream dependents found.');
    } else {
      for (const f of rep.impactedFiles) {
        lines.push(
          `  [hop ${f.hop}${f.isTest ? '/test' : ''}] ${f.file} <- ${f.viaFile} (${f.kind}: ${f.importedSymbols.join(', ')})`,
        );
      }
    }
    if (rep.impactedSpecs.length > 0) {
      lines.push(
        `  Specs: ${rep.impactedSpecs.map((s) => `${s.domain}${s.stale ? '(STALE)' : ''}`).join(', ')}`,
      );
    }
    if (rep.vaccines.length > 0) {
      lines.push(`  Vaccines: ${rep.vaccines.map((v) => v.rule).join(' | ')}`);
    }
    if (rep.suggestedAllowGlobs.length > 0) {
      lines.push(`  Suggested allow: ${rep.suggestedAllowGlobs.join(', ')}`);
    }
    return lines.join('\n');
  };

  specCmd
    .command('blast <ref>')
    .description('Compute multi-hop symbol/file Blast Radius + auto-suggest spec allow globs')
    .option('--depth <n>', 'BFS hop depth (1-5)', '2')
    .action((ref: string, opts) => {
      const { paths, config, db } = openCtx(globalCwd());
      try {
        const rep = computeBlastRadius(db, paths, config, ref, {
          depth: Number.parseInt(opts.depth as string, 10),
        });
        printOut(rep, globalJson(), formatBlastHuman(rep));
        if (!rep.exists) process.exitCode = 1;
      } finally {
        db.close();
      }
    });

  // --- gate / ground / submit / review / verify / archive ---
  const gateCmd = program
    .command('gate [taskId]')
    .description(
      'Run 7-in-1 deterministic zero-token gate (or manage gate commands via `list`, `add`, `rm`)',
    )
    .option('--base <ref>', 'Base git ref')
    .option('--staged', 'Check staged files only (for pre-commit hook)', false)
    .option(
      '--quick',
      'Skip long shell commands, run fast diff/secret/laziness/import checks',
      false,
    )
    .option(
      '--mutate',
      'Run isolated targeted diff mutation probe to expose weak/fake tests',
      false,
    )
    .option('--max-mutants <n>', 'Max mutants to probe', '5')
    .option('--test-cmd <cmd>', 'Explicit test command for mutation probing')
    .action((taskId: string | undefined, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const id = taskId ?? resolveActiveTask(db, paths, identity.actor)?.id;
        const report = runDeterministicGate(db, paths, config, {
          taskId: id,
          baseRef: opts.base as string | undefined,
          stagedOnly: Boolean(opts.staged),
          quick: Boolean(opts.quick),
          mutate: Boolean(opts.mutate),
          maxMutants: Number.parseInt(opts.maxMutants as string, 10),
          testCommand: opts.testCmd as string | undefined,
          actor: identity.actor,
        });
        const mutLine = report.mutation
          ? report.mutation.skippedReason
            ? `\n  Mutation Probe: skipped (${report.mutation.skippedReason})`
            : `\n  Mutation Probe: ${report.mutation.killedCount}/${report.mutation.testedCount} killed (${report.mutation.killScore}% kill score${report.mutation.sandboxStrategy ? `, sandbox=${report.mutation.sandboxStrategy}` : ''})`
          : '';
        printOut(
          report,
          globalJson(),
          `${report.passed ? 'PASS' : 'FAIL'} gate ${report.id} (${report.durationMs}ms, ${report.issues.length} issue(s), ${report.escapes.length} escape(s))` +
            mutLine +
            (report.issues.length > 0
              ? '\n' +
                report.issues
                  .map(
                    (i) =>
                      `  [${i.severity}] ${i.ruleId}: ${i.message}${i.file ? ` (${i.file}${i.line ? `:${i.line}` : ''})` : ''}`,
                  )
                  .join('\n')
              : ''),
        );
        if (!report.passed) process.exitCode = 1;
      } finally {
        db.close();
      }
    });

  gateCmd
    .command('list')
    .description('List configured deterministic gate commands from .lattice/lattice.yaml')
    .action(() => {
      const { config, db } = openCtx(globalCwd());
      try {
        const cmds = config.gates.commands;
        printOut(
          cmds,
          globalJson(),
          cmds.length === 0
            ? 'No gate commands configured (use `lt gate add <name> <cmd>`).'
            : cmds
                .map(
                  (c) =>
                    `${c.name}: ${c.cmd} (for=${c.requiredFor.join(',')}, timeout=${c.timeoutSec}s)`,
                )
                .join('\n'),
        );
      } finally {
        db.close();
      }
    });

  gateCmd
    .command('add <name> <cmd...>')
    .description('Add or update a gate command in .lattice/lattice.yaml (schema-validated)')
    .allowUnknownOption(true)
    .option('--for <rigors>', 'Comma-separated rigors requiring this command (L0,L1,L2)', 'L1,L2')
    .option('--timeout <sec>', 'Command timeout in seconds', '120')
    .action((name: string, cmdParts: string[], opts) => {
      const { paths, config, db } = openCtx(globalCwd());
      try {
        const rawRigors = String(opts.for ?? 'L1,L2')
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean);
        const parsedCmd = GateCommandSchema.parse({
          name: name.trim(),
          cmd: cmdParts.join(' ').trim(),
          timeoutSec: Number.parseInt(String(opts.timeout ?? '120'), 10),
          requiredFor: rawRigors,
        });
        const existingIdx = config.gates.commands.findIndex((c) => c.name === parsedCmd.name);
        const nextCommands = [...config.gates.commands];
        const replaced = existingIdx >= 0;
        if (replaced) {
          nextCommands[existingIdx] = parsedCmd;
        } else {
          nextCommands.push(parsedCmd);
        }
        const nextConfig = {
          ...config,
          gates: {
            ...config.gates,
            commands: nextCommands,
          },
        };
        saveConfig(paths, nextConfig);
        printOut(
          { action: replaced ? 'updated' : 'added', command: parsedCmd, commands: nextCommands },
          globalJson(),
          `${replaced ? 'Updated' : 'Added'} gate command '${parsedCmd.name}': ${parsedCmd.cmd} (for=${parsedCmd.requiredFor.join(',')}, timeout=${parsedCmd.timeoutSec}s)`,
        );
      } finally {
        db.close();
      }
    });

  gateCmd
    .command('rm <name>')
    .alias('remove')
    .description('Remove a configured gate command by name from .lattice/lattice.yaml')
    .action((name: string) => {
      const { paths, config, db } = openCtx(globalCwd());
      try {
        const nextCommands = config.gates.commands.filter((c) => c.name !== name);
        if (nextCommands.length === config.gates.commands.length) {
          throw new Error(
            `Gate command '${name}' not found. Run 'lt gate list' to inspect configured commands.`,
          );
        }
        const nextConfig = {
          ...config,
          gates: {
            ...config.gates,
            commands: nextCommands,
          },
        };
        saveConfig(paths, nextConfig);
        printOut(
          { removed: name, remaining: nextCommands },
          globalJson(),
          `Removed gate command '${name}' (${nextCommands.length} remaining).`,
        );
      } finally {
        db.close();
      }
    });

  program
    .command('ground <taskId>')
    .description('Verify that all files, headings, and symbols referenced by a task spec exist')
    .action((taskId: string) => {
      const { paths, db } = openCtx(globalCwd());
      try {
        const task = getTaskById(db, taskId);
        if (!task) throw new Error(`Task not found: ${taskId}`);
        const res = verifyTaskGrounding(paths.worktreeRoot, task);
        printOut(
          res,
          globalJson(),
          `${res.passed ? 'GROUNDED' : 'HALLUCINATED REFS'} (${res.checkedRefs} refs checked)` +
            (res.issues.length > 0
              ? '\n' + res.issues.map((i) => `  - ${i.message}`).join('\n')
              : ''),
        );
        if (!res.passed) process.exitCode = 1;
      } finally {
        db.close();
      }
    });

  program
    .command('submit <taskId>')
    .description('Submit a gated task for review or completion')
    .option(
      '--direct-push',
      'Mark as audit_pending for cross-machine post-push review/verify',
      false,
    )
    .option('--actor <actor>', 'Actor')
    .action((taskId: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const task = submitTask(db, paths, config, {
          taskId,
          actor: (opts.actor as string | undefined) ?? identity.actor,
          directPush: Boolean(opts.directPush),
        });
        printOut(task, globalJson(), `Submitted ${task.id} -> ${task.status}`);
      } finally {
        db.close();
      }
    });

  for (const kind of ['review', 'verify'] as const) {
    program
      .command(`${kind} <taskId>`)
      .description(`Record independent ${kind} verdict`)
      .option('--decision <decision>', 'approve | reject')
      .option('--approve', 'Shorthand for --decision approve', false)
      .option('--reject', 'Shorthand for --decision reject', false)
      .option('--actor <actor>', 'Auditor actor')
      .option('--role <role>', 'Role', kind === 'review' ? 'reviewer' : 'verifier')
      .option('--model <family>', 'Model family')
      .option('--summary <text>', 'Verdict summary', '')
      .option('--finding <msg...>', 'Finding in "severity:message" format (required on reject)')
      .action((taskId: string, opts) => {
        if (opts.approve && opts.reject) {
          throw new Error('Cannot specify both --approve and --reject.');
        }
        const rawDecision =
          (opts.decision as string | undefined) ??
          (opts.approve ? 'approve' : opts.reject ? 'reject' : undefined);
        if (rawDecision !== 'approve' && rawDecision !== 'reject') {
          throw new Error(
            `Must specify --approve, --reject, or --decision <approve|reject> for lt ${kind}.`,
          );
        }
        const { paths, config, identity, db } = openCtx(globalCwd());
        try {
          const findings = ((opts.finding as string[] | undefined) ?? []).map((raw) => {
            const idx = raw.indexOf(':');
            const sev = idx > 0 ? raw.slice(0, idx).trim() : 'major';
            const message = idx > 0 ? raw.slice(idx + 1).trim() : raw.trim();
            return {
              severity: (['blocker', 'major', 'minor', 'nit'].includes(sev) ? sev : 'major') as
                'blocker' | 'major' | 'minor' | 'nit',
              message,
            };
          });
          const res = recordVerdict(db, paths, config, {
            taskId,
            kind,
            decision: rawDecision,
            actor: (opts.actor as string | undefined) ?? identity.actor,
            role: opts.role as Role,
            modelFamily: (opts.model as ModelFamily | undefined) ?? identity.modelFamily,
            summary: opts.summary as string,
            findings,
          });
          printOut(
            res,
            globalJson(),
            `Recorded ${kind} (${res.verdict.decision}) on ${res.task.id} -> ${res.task.status}${
              res.escalated ? ' [ESCALATED]' : ''
            }`,
          );
        } finally {
          db.close();
        }
      });
  }

  program
    .command('archive <taskId>')
    .description('Merge OpenSpec delta into .lattice/specs/<domain>.md and archive task')
    .option('--force', 'Archive regardless of status', false)
    .action((taskId: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const res = archiveTask(db, paths, config, taskId, identity.actor, Boolean(opts.force));
        printOut(
          res,
          globalJson(),
          `Archived ${res.task.id}${
            res.specMerge.mergedSpecPath
              ? ` (merged +${res.specMerge.addedCount}/~${res.specMerge.modifiedCount}/-${res.specMerge.removedCount} into ${res.specMerge.mergedSpecPath})`
              : ''
          }`,
        );
      } finally {
        db.close();
      }
    });

  // --- handoff / finish ---
  program
    .command('handoff [taskId]')
    .description('Generate compact <300-token cross-agent/cross-machine handoff packet')
    .action((taskId?: string) => {
      const { paths, identity, db } = openCtx(globalCwd());
      try {
        const id = taskId ?? resolveActiveTask(db, paths, identity.actor)?.id;
        if (!id) throw new Error('No taskId specified and no active task found.');
        const packet = buildHandoffPacket(db, paths, id);
        printOut(packet, globalJson(), packet.compactText);
      } finally {
        db.close();
      }
    });

  program
    .command('finish [summary]')
    .description('One-command session wrap-up: save breakpoint and emit handoff')
    .option('--summary <text>', 'Session summary text (alias for positional <summary>)')
    .option('--task <taskId>', 'Task ID')
    .option('--next <text>', 'Next step for next session')
    .option('--open-loop <item...>', 'Remaining open loops')
    .action((summaryArg: string | undefined, opts) => {
      const summary = (summaryArg ?? (opts.summary as string | undefined) ?? '').trim();
      if (!summary) {
        throw new Error(
          'Provide a session summary: lt finish "<summary>" or lt finish --summary "<summary>"',
        );
      }
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const taskId =
          (opts.task as string | undefined) ?? resolveActiveTask(db, paths, identity.actor)?.id;
        const res = finishSessionHandoff(db, paths, config, {
          actor: identity.actor,
          taskId,
          summary,
          nextStep: opts.next as string | undefined,
          openLoops: opts.openLoop as string[] | undefined,
        });
        printOut(
          res,
          globalJson(),
          `Saved session ${res.session.id}${res.handoff ? `\n\n${res.handoff.compactText}` : ''}`,
        );
      } finally {
        db.close();
      }
    });

  // --- memory ---
  const memCmd = program
    .command('mem')
    .description(
      'Unified memory engine (sessions, pitfall vaccines, AutoDream compact, stale specs)',
    );

  memCmd
    .command('search <query>')
    .option('--limit <n>', 'Max hits', '10')
    .action(async (query: string, opts) => {
      const { paths, config, db } = openCtx(globalCwd());
      try {
        const hits = await searchMemoryHybrid(
          db,
          paths,
          query,
          Number.parseInt(opts.limit as string, 10),
          config,
        );
        printOut(
          hits,
          globalJson(),
          hits.length === 0
            ? 'No memory matches.'
            : hits
                .map(
                  (h) =>
                    `[${h.source}${h.matchMode ? `/${h.matchMode}` : ''}] ${h.title}: ${h.snippet}`,
                )
                .join('\n'),
        );
      } finally {
        db.close();
      }
    });

  memCmd.command('recall').action(() => {
    const { identity, db } = openCtx(globalCwd());
    try {
      const sessions = recallRecentSessions(db, { actor: identity.actor, limit: 3 });
      printOut(
        sessions,
        globalJson(),
        sessions.length === 0
          ? 'No recorded sessions.'
          : sessions
              .map(
                (s) =>
                  `${s.id} (${s.branch}): ${s.summary}${s.nextStep ? ` -> ${s.nextStep}` : ''}`,
              )
              .join('\n'),
      );
    } finally {
      db.close();
    }
  });

  memCmd
    .command('note <summary>')
    .option('--topic <key>', 'Topic key (supersedes prior note with same key)')
    .option('--task <taskId>', 'Task ID')
    .option('--next <text>', 'Next step')
    .action((summary: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const ses = saveSessionMemory(db, paths, config, {
          actor: identity.actor,
          taskId: opts.task as string | undefined,
          topicKey: opts.topic as string | undefined,
          summary,
          nextStep: opts.next as string | undefined,
        });
        printOut(ses, globalJson(), `Recorded session memory ${ses.id}`);
      } finally {
        db.close();
      }
    });

  memCmd
    .command('lesson <rule>')
    .requiredOption('--trigger <text>', 'When this pitfall occurs')
    .option('--paths <glob...>', 'Path globs that trigger this vaccine')
    .option('--fingerprint <fp>', 'Error fingerprint that triggers this vaccine')
    .option('--fp <fp>', 'Alias for --fingerprint')
    .option('--fix <pattern>', 'Fix pattern')
    .option('--topic <key>', 'Topic key (supersedes older lesson)')
    .option(
      '--global',
      'Save to ~/.lattice/lessons.jsonl & ~/.lattice/brain.sqlite for all repos',
      false,
    )
    .option(
      '--tags <tag...>',
      'Tech-stack tags when saving to global brain (auto-detected if omitted)',
    )
    .action((rule: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const l = saveLesson(db, paths, config, {
          actor: identity.actor,
          topicKey: opts.topic as string | undefined,
          pathGlobs: opts.paths as string[] | undefined,
          errorFingerprint:
            (opts.fingerprint as string | undefined) ?? (opts.fp as string | undefined),
          trigger: opts.trigger as string,
          rule,
          fixPattern: opts.fix as string | undefined,
          scope: opts.global ? 'global' : 'repo',
        });
        if (opts.global) {
          promoteLessonToBrain(l, paths.worktreeRoot, (opts.tags as string[] | undefined) ?? []);
        }
        printOut(l, globalJson(), `Recorded ${l.scope} pitfall vaccine ${l.id}`);
      } finally {
        db.close();
      }
    });

  memCmd
    .command('graduate')
    .description(
      'Promote recurring Pitfall Vaccines into deterministic .lattice/lattice.yaml hard rules',
    )
    .option('--min-hits <n>', 'Minimum hit count threshold', '3')
    .option('--apply', 'Apply proposed hard rules into lattice.yaml', false)
    .action((opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const minHits = Number.parseInt(opts.minHits as string, 10);
        if (opts.apply) {
          const res = applyRuleGraduations(db, paths, config, { minHits, actor: identity.actor });
          printOut(
            res,
            globalJson(),
            res.graduated.length === 0
              ? 'No vaccines eligible for graduation.'
              : `Graduated ${res.graduated.length} vaccine(s) into ${res.configPath}:\n` +
                  res.graduated
                    .map(
                      (g) =>
                        `  + ${g.proposedRule.id} (${g.proposedRule.action}): ${g.proposedRule.message}`,
                    )
                    .join('\n'),
          );
          return;
        }
        const proposals = proposeRuleGraduations(db, config, { minHits });
        printOut(
          proposals,
          globalJson(),
          proposals.length === 0
            ? 'No vaccines eligible for graduation.'
            : proposals
                .map(
                  (p) =>
                    `  [${p.proposedRule.action}] ${p.proposedRule.id} <- ${p.lesson.id} (${p.rationale})`,
                )
                .join('\n'),
        );
      } finally {
        db.close();
      }
    });

  memCmd
    .command('inoculate')
    .description('Auto-inoculate this repo with stack-matched lessons from ~/.lattice/brain.sqlite')
    .option('--tags <tag...>', 'Explicit tech-stack tags override')
    .option('--dry-run', 'Preview matching global brain lessons without importing', false)
    .action((opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const res = inoculateRepoFromBrain(db, paths, config, {
          stackTags: opts.tags as string[] | undefined,
          actor: identity.actor,
          dryRun: Boolean(opts.dryRun),
        });
        printOut(
          res,
          globalJson(),
          `Stacks: [${res.detectedStacks.join(', ')}] | matched=${res.matched.length}, ${res.dryRun ? 'dry-run' : `inoculated=${res.inoculatedCount}`}`,
        );
      } finally {
        db.close();
      }
    });

  memCmd
    .command('set <key> <value...>')
    .description('Pin or update a bi-temporal project fact (supersedes old value, keeps history)')
    .action((key: string, valueParts: string[]) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const fact = saveStateFact(db, paths, config, key, valueParts.join(' '), identity.actor);
        printOut(fact, globalJson(), `Pinned fact ${fact.topicKey} = ${fact.value}`);
      } finally {
        db.close();
      }
    });

  memCmd
    .command('facts [key]')
    .description(
      'List current pinned project facts, or show bi-temporal history for a specific key',
    )
    .action((key?: string) => {
      const { db } = openCtx(globalCwd());
      try {
        if (key) {
          const history = getStateFactHistory(db, key);
          printOut(
            history,
            globalJson(),
            history.length === 0
              ? `No fact history for '${key}'.`
              : history
                  .map(
                    (h) =>
                      `${h.validUntil ? '[SUPERSEDED]' : '[CURRENT]   '} ${h.topicKey}=${h.value} (${h.validFrom}${h.validUntil ? ` -> ${h.validUntil}` : ''})`,
                  )
                  .join('\n'),
          );
          return;
        }
        const facts = listStateFacts(db, 30);
        printOut(
          facts,
          globalJson(),
          facts.length === 0
            ? 'No pinned facts.'
            : facts.map((f) => `${f.topicKey} = ${f.value} (@${f.actor})`).join('\n'),
        );
      } finally {
        db.close();
      }
    });

  memCmd
    .command('timeline [anchorId]')
    .description(
      'Progressive disclosure Layer 2: chronological window around a memory/event/task ID',
    )
    .option('--task <taskId>', 'Scope timeline to a task')
    .option('--window <n>', 'Events before/after anchor', '4')
    .action((anchorId: string | undefined, opts) => {
      const { db } = openCtx(globalCwd());
      try {
        const entries = getMemoryTimeline(db, {
          anchorId,
          taskId: opts.task as string | undefined,
          window: Number.parseInt(opts.window as string, 10),
        });
        printOut(
          entries,
          globalJson(),
          entries.length === 0
            ? 'No timeline entries.'
            : entries
                .map(
                  (e) =>
                    `${e.isAnchor ? '>>>' : '   '} ${e.ts} [${e.type}] ${e.summary} (${e.eventId})`,
                )
                .join('\n'),
        );
      } finally {
        db.close();
      }
    });

  memCmd
    .command('get <id>')
    .description(
      'Progressive disclosure Layer 3: fetch full details for a session/lesson/event/fact/spec ID',
    )
    .action((id: string) => {
      const { paths, db } = openCtx(globalCwd());
      try {
        const detail = getMemoryDetail(db, paths, id);
        if (!detail) throw new Error(`Memory item not found: ${id}`);
        printOut(detail, globalJson());
      } finally {
        db.close();
      }
    });

  memCmd
    .command('export')
    .description('Render human-readable MEMORY.md-style digest from SQLite projections')
    .action(() => {
      const { paths, db } = openCtx(globalCwd());
      try {
        const markdown = renderMemoryDigestMarkdown(db, paths);
        printOut({ markdown }, globalJson(), markdown.trimEnd());
      } finally {
        db.close();
      }
    });

  memCmd
    .command('compact')
    .description('Zero-token AutoDream memory consolidation (or opt-in --llm synthesis)')
    .option('--llm', 'Run optional LLM-assisted AutoDream via memory.dreamCommand / --cmd', false)
    .option('--cmd <shellCmd>', 'Override dreamCommand when using --llm')
    .action((opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        if (opts.llm) {
          const rep = runLlmAutoDream(db, paths, config, {
            actor: identity.actor,
            commandOverride: opts.cmd as string | undefined,
          });
          printOut(
            rep,
            globalJson(),
            `LLM AutoDream: facts=${rep.factsUpserted}, lessons=${rep.lessonsSynthesized}, deprecatedSessions=${rep.sessionsDeprecated} | stream ${rep.compact.streamEventsBefore} -> ${rep.compact.streamEventsAfter}${rep.skippedReason ? ` (${rep.skippedReason})` : ''}`,
          );
          return;
        }
        const rep = compactMemory(db, paths, config);
        printOut(
          rep,
          globalJson(),
          `Compacted memory: pruned ${rep.supersededSessionsPruned} superseded sessions, archived ${rep.zombieLessonsArchived} zombie lessons, stream ${rep.streamEventsBefore} -> ${rep.streamEventsAfter} events.`,
        );
      } finally {
        db.close();
      }
    });

  memCmd
    .command('stale')
    .option('--verify <domain>', 'Mark living spec verified at current HEAD')
    .action((opts) => {
      const { paths, db } = openCtx(globalCwd());
      try {
        if (opts.verify) {
          const sha = markSpecVerified(paths, opts.verify as string);
          if (!sha) throw new Error(`Living spec not found: ${opts.verify}`);
          printOut(
            { domain: opts.verify, verifiedAtSha: sha },
            globalJson(),
            `Marked ${opts.verify} verified at ${sha.slice(0, 8)}`,
          );
          return;
        }
        const stale = checkStaleSpecs(db, paths);
        printOut(
          stale,
          globalJson(),
          stale.length === 0
            ? 'No living specs.'
            : stale
                .map(
                  (s) =>
                    `${s.stale ? 'STALE' : 'FRESH'} ${s.domain} (+${s.commitsSinceVerified}/${s.threshold} commits)`,
                )
                .join('\n'),
        );
      } finally {
        db.close();
      }
    });

  // --- map / slice / run / log ---
  program
    .command('map [query]')
    .description('Query Personalized PageRank symbol Repo Map (<500 tokens)')
    .option('--prefix <path>', 'Filter by path prefix')
    .option('--max-bytes <n>', 'Output byte cap', '2000')
    .option(
      '--no-seed',
      'Disable automatic Personalized PageRank seeding from active task/dirty files',
    )
    .action((query: string | undefined, opts) => {
      const { paths, identity, db } = openCtx(globalCwd());
      try {
        let seedFiles: string[] = [];
        if (opts.seed !== false) {
          const task = resolveActiveTask(db, paths, identity.actor);
          const dirty = paths.isGitRepo ? isWorkingTreeClean(paths.worktreeRoot).dirtyFiles : [];
          seedFiles = collectRepoMapSeedFiles(db, {
            allowGlobs: task?.allowGlobs,
            contextRefs: task ? getRoleContextRefs(task.context, 'implement') : [],
            dirtyFiles: dirty,
          });
        }
        const res = queryRepoMap(db, paths.worktreeRoot, {
          query,
          pathPrefix: opts.prefix as string | undefined,
          seedFiles,
          maxBytes: Number.parseInt(opts.maxBytes as string, 10),
        });
        printOut(res, globalJson(), res.text || '(empty repo map)');
      } finally {
        db.close();
      }
    });

  program
    .command('slice <ref>')
    .description('Read targeted file#heading, file:start-end, or file#symbol slice')
    .option('--max-bytes <n>', 'Max bytes', '4096')
    .action((ref: string, opts) => {
      const paths = resolveRepoPaths(globalCwd());
      const res = sliceReference(
        paths.worktreeRoot,
        ref,
        Number.parseInt(opts.maxBytes as string, 10),
      );
      printOut(res, globalJson(), res.found ? res.content : `ERROR: ${res.error}`);
      if (!res.found) process.exitCode = 1;
    });

  program
    .command('blast <ref>')
    .description('Compute multi-hop symbol/file Blast Radius, impacted specs, and vaccines')
    .option('--depth <n>', 'BFS hop depth (1-5)', '2')
    .action((ref: string, opts) => {
      const { paths, config, db } = openCtx(globalCwd());
      try {
        const rep = computeBlastRadius(db, paths, config, ref, {
          depth: Number.parseInt(opts.depth as string, 10),
        });
        printOut(rep, globalJson(), formatBlastHuman(rep));
        if (!rep.exists) process.exitCode = 1;
      } finally {
        db.close();
      }
    });

  program
    .command('run <command...>')
    .description('Run command into SQLite FTS5 log sandbox and print compact multi-language digest')
    .allowUnknownOption(true)
    .option('--timeout <sec>', 'Timeout seconds', '120')
    .action((cmdParts: string[], opts) => {
      const { paths, identity, db } = openCtx(globalCwd());
      try {
        const task = resolveActiveTask(db, paths, identity.actor);
        const command =
          cmdParts.length === 1
            ? cmdParts[0]!
            : cmdParts
                .map((part) =>
                  /\s/.test(part) && !/^['"].*['"]$/.test(part) ? JSON.stringify(part) : part,
                )
                .join(' ');
        const digest = runCapturedCommand(db, {
          cwd: paths.worktreeRoot,
          command,
          timeoutSec: Number.parseInt(opts.timeout as string, 10),
          taskId: task?.id,
        });
        printOut(
          digest,
          globalJson(),
          `[${digest.exitCode === 0 ? 'OK' : `FAIL(${digest.exitCode})`}] ${digest.runId} (${digest.totalLines} lines, ${digest.durationMs}ms${
            digest.errorFingerprint ? `, fp=${digest.errorFingerprint}` : ''
          })\n` +
            (digest.diagnostics.length > 0
              ? digest.diagnostics
                  .map(
                    (d) =>
                      `  - ${d.file ? `${d.file}${d.line ? `:${d.line}` : ''} ` : ''}${d.code ? `[${d.code}] ` : ''}${d.message}`,
                  )
                  .join('\n')
              : digest.tail.slice(-5).join('\n')),
        );
        if (digest.exitCode !== 0) process.exitCode = digest.exitCode;
      } finally {
        db.close();
      }
    });

  const logCmd = program.command('log').description('Search or read FTS5-captured command logs');
  logCmd.command('search <runId> <query>').action((runId: string, query: string) => {
    const { db } = openCtx(globalCwd());
    try {
      const hits = searchLogRun(db, runId, query);
      printOut(
        hits,
        globalJson(),
        hits.map((h) => `${h.lineNo}: ${h.text}`).join('\n') || 'No matches.',
      );
    } finally {
      db.close();
    }
  });
  logCmd
    .command('read <runId>')
    .option('--from <n>', 'Start line', '1')
    .option('--to <n>', 'End line', '60')
    .action((runId: string, opts) => {
      const { db } = openCtx(globalCwd());
      try {
        const rows = readLogLines(
          db,
          runId,
          Number.parseInt(opts.from as string, 10),
          Number.parseInt(opts.to as string, 10),
        );
        printOut(rows, globalJson(), rows.map((h) => `${h.lineNo}: ${h.text}`).join('\n'));
      } finally {
        db.close();
      }
    });

  // --- wt / lock / checkpoint ---
  const wtCmd = program.command('wt').description('Manage isolated Git worktrees');
  wtCmd
    .command('create <taskId>')
    .option('--role <role>', 'implementer|reviewer|verifier', 'implementer')
    .option('--branch <name>', 'Branch name')
    .action((taskId: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const wt = createManagedWorktree(db, paths, config, {
          taskId,
          role: opts.role as Role,
          actor: identity.actor,
          branch: opts.branch as string | undefined,
        });
        printOut(
          wt,
          globalJson(),
          `Created worktree ${wt.path} (branch: ${wt.branch}, role: ${wt.role})`,
        );
      } finally {
        db.close();
      }
    });
  wtCmd.command('list').action(() => {
    const { db } = openCtx(globalCwd());
    try {
      const list = listManagedWorktrees(db);
      printOut(
        list,
        globalJson(),
        list
          .map(
            (w) =>
              `${w.taskId} [${w.role}] ${w.branch} -> ${w.path}${w.exists ? '' : ' (MISSING)'}`,
          )
          .join('\n') || 'No managed worktrees.',
      );
    } finally {
      db.close();
    }
  });
  wtCmd
    .command('clean <target>')
    .option('--force', 'Force remove dirty worktree', false)
    .action((target: string, opts) => {
      const { paths, db } = openCtx(globalCwd());
      try {
        const res = cleanManagedWorktree(db, paths, target, Boolean(opts.force));
        printOut(
          res,
          globalJson(),
          `Removed: ${res.removed.length}, Skipped: ${res.skipped.length}`,
        );
      } finally {
        db.close();
      }
    });

  const lockCmd = program.command('lock').description('Atomic TTL lease locks');
  lockCmd
    .command('acquire <resource>')
    .option('--ttl <sec>', 'TTL seconds', '600')
    .option('--holder <actor>', 'Holder actor')
    .option('--reason <text>', 'Reason')
    .action((resource: string, opts) => {
      const { identity, db } = openCtx(globalCwd());
      try {
        const res = acquireLease(db, {
          resource,
          holder: (opts.holder as string | undefined) ?? identity.actor,
          ttlSec: Number.parseInt(opts.ttl as string, 10),
          reason: opts.reason as string | undefined,
        });
        printOut(
          res,
          globalJson(),
          res.acquired
            ? `Acquired '${resource}' until ${res.lease.expiresAt}`
            : `LOCKED by '${res.conflictHolder}' until ${res.lease.expiresAt}`,
        );
        if (!res.acquired) process.exitCode = 1;
      } finally {
        db.close();
      }
    });
  lockCmd
    .command('renew <resource>')
    .option('--ttl <sec>', 'TTL seconds', '600')
    .option('--holder <actor>', 'Holder actor')
    .action((resource: string, opts) => {
      const { identity, db } = openCtx(globalCwd());
      try {
        const lease = renewLease(
          db,
          resource,
          (opts.holder as string | undefined) ?? identity.actor,
          Number.parseInt(opts.ttl as string, 10),
        );
        printOut(lease, globalJson(), `Renewed '${resource}' until ${lease.expiresAt}`);
      } finally {
        db.close();
      }
    });
  lockCmd
    .command('release <resource>')
    .option('--holder <actor>', 'Holder actor')
    .option('--force', 'Force release', false)
    .action((resource: string, opts) => {
      const { identity, db } = openCtx(globalCwd());
      try {
        const res = releaseLease(
          db,
          resource,
          (opts.holder as string | undefined) ?? identity.actor,
          Boolean(opts.force),
        );
        printOut(
          res,
          globalJson(),
          res.released ? `Released '${resource}'` : `Lease '${resource}' not found`,
        );
      } finally {
        db.close();
      }
    });
  lockCmd.command('list').action(() => {
    const { db } = openCtx(globalCwd());
    try {
      const list = listLeases(db);
      printOut(
        list,
        globalJson(),
        list.map((l) => `${l.resource} held by ${l.holder} until ${l.expiresAt}`).join('\n') ||
          'No active locks.',
      );
    } finally {
      db.close();
    }
  });

  program
    .command('ckpt [label]')
    .description('Create, list, or prune GC-safe invisible Git shadow checkpoints')
    .option('--list', 'List checkpoints', false)
    .option(
      '--prune',
      'Prune expired checkpoints and orphan refs/lattice/checkpoints/* refs',
      false,
    )
    .option('--keep <n>', 'Keep at most N newest checkpoints when pruning', '30')
    .option(
      '--max-age-days <n>',
      'Prune checkpoints older than N days (0 disables age cutoff)',
      '30',
    )
    .option('--dry-run', 'Preview prune without deleting', false)
    .action((label: string | undefined, opts) => {
      const { paths, identity, db } = openCtx(globalCwd());
      try {
        if (opts.prune || label === 'prune') {
          const rep = pruneCheckpoints(db, paths, {
            keepLast: Number.parseInt(opts.keep as string, 10),
            maxAgeDays: Number.parseInt(opts.maxAgeDays as string, 10),
            dryRun: Boolean(opts.dryRun),
          });
          printOut(
            rep,
            globalJson(),
            `${rep.dryRun ? '[DRY RUN] ' : ''}Pruned ${rep.prunedIds.length} checkpoint(s) and ${rep.prunedOrphanRefs.length} orphan ref(s); remaining=${rep.remainingCount}.`,
          );
          return;
        }
        if (opts.list || label === 'list') {
          const list = listCheckpoints(db);
          printOut(
            list,
            globalJson(),
            list
              .map((c) => `${c.id} [${c.label}] tree=${c.treeSha.slice(0, 8)} @ ${c.createdAt}`)
              .join('\n') || 'No checkpoints.',
          );
          return;
        }
        const task = resolveActiveTask(db, paths, identity.actor);
        const ckpt = createCheckpoint(db, paths, { taskId: task?.id, label: label ?? 'manual' });
        printOut(
          ckpt,
          globalJson(),
          `Saved invisible checkpoint ${ckpt.id} (tree ${ckpt.treeSha.slice(0, 8)})`,
        );
      } finally {
        db.close();
      }
    });

  program
    .command('diff [checkpointId]')
    .description('Show diff since a shadow checkpoint (default: latest)')
    .action((checkpointId?: string) => {
      const { paths, db } = openCtx(globalCwd());
      try {
        const res = diffSinceCheckpoint(db, paths, checkpointId);
        printOut(res, globalJson(), res.diff || '(no changes since checkpoint)');
      } finally {
        db.close();
      }
    });

  program
    .command('explain [taskId]')
    .description('Generate intent-level human review walkthrough / PR description')
    .option(
      '--trailers',
      'Print verifiable Git commit audit trailers (Lattice-Task/Gate/Spec)',
      false,
    )
    .option(
      '--pr',
      'Format output as a GitHub/GitLab Pull Request description with gate/mutation/verdict trail',
      false,
    )
    .action((taskId: string | undefined, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const id = taskId ?? resolveActiveTask(db, paths, identity.actor)?.id;
        if (!id) throw new Error('No taskId specified and no active task found.');
        const brief = buildTaskExplainBrief(db, paths, config, id);
        if (opts.trailers) {
          printOut(
            { taskId: brief.taskId, auditTrailers: brief.auditTrailers },
            globalJson(),
            brief.auditTrailers.join('\n'),
          );
          return;
        }
        if (opts.pr) {
          const pr = formatPrDescription(brief);
          printOut(
            { taskId: brief.taskId, title: pr.title, markdown: pr.markdown },
            globalJson(),
            pr.markdown.trimEnd(),
          );
          return;
        }
        printOut(brief, globalJson(), brief.markdown.trimEnd());
      } finally {
        db.close();
      }
    });

  program
    .command('pr [taskId]')
    .description(
      'Export a GitHub/GitLab Pull Request description with spec delta, gate, mutation & verdict audit trail',
    )
    .option('--out <file>', 'Write PR Markdown body to a file (for `gh pr create --body-file`)')
    .action((taskId: string | undefined, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const id = taskId ?? resolveActiveTask(db, paths, identity.actor)?.id;
        if (!id) throw new Error('No taskId specified and no active task found.');
        const brief = buildTaskExplainBrief(db, paths, config, id);
        const pr = formatPrDescription(brief);
        if (typeof opts.out === 'string' && opts.out.trim()) {
          const target = path.resolve(globalCwd(), opts.out.trim());
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, pr.markdown, 'utf8');
          printOut(
            { taskId: brief.taskId, title: pr.title, file: target, markdown: pr.markdown },
            globalJson(),
            `Wrote PR description for ${brief.taskId} to ${target}`,
          );
          return;
        }
        printOut(
          { taskId: brief.taskId, title: pr.title, markdown: pr.markdown },
          globalJson(),
          pr.markdown.trimEnd(),
        );
      } finally {
        db.close();
      }
    });

  program
    .command('replay [taskId]')
    .description('Flight Recorder timeline replay with automated anomaly detection')
    .option('--limit <n>', 'Max timeline entries', '80')
    .action((taskId: string | undefined, opts) => {
      const { paths, identity, db } = openCtx(globalCwd());
      try {
        const id = taskId ?? resolveActiveTask(db, paths, identity.actor)?.id;
        const replay = buildTaskReplay(db, id, Number.parseInt(opts.limit as string, 10));
        printOut(replay, globalJson(), replay.summaryText);
      } finally {
        db.close();
      }
    });

  program
    .command('fork <checkpointId>')
    .description(
      'Time-travel fork: reversibly rollback to checkpoint and crystallize a dead-end pitfall vaccine',
    )
    .requiredOption('--reason <text>', 'Why this branch/attempt was abandoned')
    .option('--lesson <rule>', 'Explicit pitfall vaccine rule to avoid repeating this dead-end')
    .action((checkpointId: string, opts) => {
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const res = forkFromCheckpoint(db, paths, config, {
          checkpointId,
          actor: identity.actor,
          reason: opts.reason as string,
          lessonRule: opts.lesson as string | undefined,
        });
        printOut(
          res,
          globalJson(),
          `Forked back to ${res.rollback.target.id} (safety backup: ${res.rollback.safetyCheckpoint?.id ?? 'n/a'}, vaccine: ${res.lesson?.id ?? 'none'})`,
        );
      } finally {
        db.close();
      }
    });

  program
    .command('rollback <checkpointId>')
    .description('Preview or reversibly apply rollback to a shadow checkpoint')
    .option('--apply', 'Apply rollback (auto-creates pre-rollback safety checkpoint first)', false)
    .action((checkpointId: string, opts) => {
      const { paths, db } = openCtx(globalCwd());
      try {
        const res = rollbackToCheckpoint(db, paths, checkpointId, Boolean(opts.apply));
        printOut(
          res,
          globalJson(),
          `${res.applied ? 'APPLIED' : 'PREVIEW'} rollback to ${res.target.id}: restore=${res.filesRestored.length}, remove=${res.filesRemoved.length}${
            res.safetyCheckpoint ? ` (safety backup: ${res.safetyCheckpoint.id})` : ''
          }`,
        );
      } finally {
        db.close();
      }
    });

  // --- relay / arena ---
  program
    .command('relay <taskId>')
    .description(
      'Cross-model headless handoff relay (diagnose, independent review, verify, or implement)',
    )
    .requiredOption('--to <client>', 'Target headless client: claude|codex|gemini|pi')
    .option('--mode <mode>', 'diagnose|review|verify|implement', 'diagnose')
    .option('--cmd <shellCmd>', 'Custom headless command override')
    .option('--timeout <sec>', 'Timeout seconds', '120')
    .option('--dry-run', 'Preview assembled prompt without invoking external CLI', false)
    .action((taskId: string, opts) => {
      const { paths, config, db } = openCtx(globalCwd());
      try {
        const res = runCrossModelRelay(db, paths, config, {
          taskId,
          target: opts.to as RelayTarget,
          mode: opts.mode as RelayMode,
          commandOverride: opts.cmd as string | undefined,
          timeoutSec: Number.parseInt(opts.timeout as string, 10),
          dryRun: Boolean(opts.dryRun),
        });
        printOut(
          res,
          globalJson(),
          res.dryRun
            ? res.prompt
            : `Relay ${res.target}/${res.mode} exited ${res.exitCode} (${res.durationMs}ms)${
                res.verdict ? ` -> verdict=${res.verdict.decision}` : ''
              }${res.sessionId ? ` -> saved session ${res.sessionId}` : ''}`,
        );
        if (res.exitCode !== 0) process.exitCode = res.exitCode;
      } finally {
        db.close();
      }
    });

  const arenaCmd = program
    .command('arena')
    .description('Run multi-model isolated worktree race and pick objective winner');

  arenaCmd
    .command('run <taskId>')
    .requiredOption(
      '--models <models...>',
      'Candidate targets (comma- or space-separated, e.g. claude,codex or claude codex)',
    )
    .option('--concurrency <n>', 'Max concurrent candidate worktrees (defaults to all models)')
    .option('--mutate', 'Include diff mutation kill score in ranking', false)
    .option('--test-cmd <cmd>', 'Test command for mutation scoring')
    .option('--cmd-override <cmd>', 'Custom command override for candidate workers (testing/CI)')
    .option('--timeout <sec>', 'Per-model timeout seconds', '180')
    .action(async (taskId: string, opts) => {
      const { paths, config, db } = openCtx(globalCwd());
      try {
        const rawModels = Array.isArray(opts.models)
          ? (opts.models as string[])
          : [String(opts.models)];
        const models = rawModels
          .flatMap((entry) => entry.split(','))
          .map((s) => s.trim())
          .filter(Boolean) as RelayTarget[];
        const res = await runModelArenaAsync(db, paths, config, {
          taskId,
          candidates: models.map((m) => ({
            name: m,
            target: m,
            commandOverride: opts.cmdOverride as string | undefined,
          })),
          concurrency: opts.concurrency
            ? Number.parseInt(opts.concurrency as string, 10)
            : undefined,
          mutate: Boolean(opts.mutate),
          testCommand: opts.testCmd as string | undefined,
          timeoutSec: Number.parseInt(opts.timeout as string, 10),
        });
        printOut(
          res,
          globalJson(),
          `Arena ${res.taskId} winner: ${res.winner ?? 'none'}\n` +
            res.candidates
              .map(
                (c, i) =>
                  `  #${i + 1} ${c.name} | score=${c.score} gate=${c.gatePassed ? 'PASS' : 'FAIL'} kill=${c.killScore}% diff=${c.diffLines}L escapes=${c.escapeCount} tok=${c.inputTokens + c.outputTokens} cost=$${c.costUsd.toFixed(4)}`,
              )
              .join('\n'),
        );
      } finally {
        db.close();
      }
    });

  arenaCmd
    .command('pick <taskId> <winner>')
    .description('Merge chosen arena candidate branch and clean up arena worktrees')
    .action((taskId: string, winner: string) => {
      const { paths, db } = openCtx(globalCwd());
      try {
        const res = pickArenaWinner(db, paths, taskId, winner);
        printOut(
          res,
          globalJson(),
          `Merged arena winner ${res.mergedBranch} and cleaned ${res.cleanedWorktrees} worktree(s).`,
        );
      } finally {
        db.close();
      }
    });

  // --- hook test / sync / status / stats / doctor / mcp ---
  const hookCmd = program
    .command('hook')
    .description(
      'Run native fast-path hook (`lt hook <event> --client <client>`) or dry-run test rules',
    );
  hookCmd
    .command('test <event>')
    .option('-c, --client <client>', 'claude|gemini|codex|cursor|pi|antigravity', 'claude')
    .option('--payload <json>', 'JSON stdin payload', '{}')
    .action((event: string, opts) => {
      const res = runHookFast({
        event,
        client: opts.client as HookClient,
        stdinText: opts.payload as string,
        cwd: globalCwd(),
      });
      printOut(
        res,
        globalJson(),
        `exit=${res.exitCode}\nstdout=${res.stdout}${res.stderr ? `\nstderr=${res.stderr}` : ''}`,
      );
    });

  program
    .command('sync')
    .description('Force replay stream.jsonl into local SQLite')
    .action(() => {
      const { paths, db } = openCtx(globalCwd());
      try {
        const res = ensureSynced(db, paths.streamPath, true);
        printOut(res, globalJson(), `Synced stream.jsonl (replayed ${res.replayed} new event(s))`);
      } finally {
        db.close();
      }
    });

  program
    .command('status')
    .option('--all', 'Show status across all registered Lattice repos', false)
    .action((opts) => {
      if (opts.all) {
        const all = getAllRegisteredRepoStatuses();
        printOut(
          all,
          globalJson(),
          all.length === 0
            ? 'No registered repos.'
            : all
                .map(
                  (s) =>
                    `${s.repoName} (${s.branch}) | active=${s.activeTasks} ready=${s.readyTasks} escalated=${s.escalatedTasks} locks=${s.activeLeases} wts=${s.managedWorktrees} stale=${s.staleSpecs}`,
                )
                .join('\n'),
        );
        return;
      }
      const checkPaths = resolveRepoPaths(globalCwd());
      if (!fs.existsSync(checkPaths.configPath) && !fs.existsSync(checkPaths.stateDbPath)) {
        const uninitStatus = {
          repoRoot: checkPaths.mainRepoRoot,
          repoName: path.basename(checkPaths.mainRepoRoot),
          branch: checkPaths.isGitRepo ? getCurrentBranch(checkPaths.worktreeRoot) : 'n/a',
          initialized: false,
          activeTasks: 0,
          escalatedTasks: 0,
          readyTasks: 0,
          activeLeases: 0,
          managedWorktrees: 0,
          staleSpecs: 0,
        };
        printOut(
          uninitStatus,
          globalJson(),
          `${uninitStatus.repoName} (${uninitStatus.branch}) | not initialized (run 'lt init --auto')`,
        );
        return;
      }
      const { paths, db } = openCtx(globalCwd());
      try {
        const s = getRepoStatus(db, paths);
        printOut(
          s,
          globalJson(),
          `${s.repoName} (${s.branch}) | active=${s.activeTasks} ready=${s.readyTasks} escalated=${s.escalatedTasks} locks=${s.activeLeases} wts=${s.managedWorktrees} stale=${s.staleSpecs}`,
        );
      } finally {
        db.close();
      }
    });

  program
    .command('stats')
    .option('--all', 'Aggregate ROI stats across all registered repos', false)
    .option(
      '--by-model',
      'Break down hook blocks, hallucinations, and rejections by model family',
      false,
    )
    .action((opts) => {
      if (opts.byModel) {
        const { db } = openCtx(globalCwd());
        try {
          const rows = getModelTelemetryStats(db);
          printOut(
            rows,
            globalJson(),
            rows.length === 0
              ? 'No model telemetry recorded yet.'
              : rows
                  .map(
                    (r) =>
                      `${r.modelFamily.padEnd(8)} hooks=${r.totalHookEvents} blocked=${r.blockedCount} halluc=${r.hallucinationCount} lazy=${r.antiLazinessCount} tasks=${r.tasksHandled} avgRejects=${r.avgRejectRounds} tok=${r.inputTokens + r.outputTokens} cost=$${r.totalCostUsd.toFixed(4)}`,
                  )
                  .join('\n'),
          );
        } finally {
          db.close();
        }
        return;
      }
      if (opts.all) {
        const all = getAllRegisteredRepoStats();
        printOut(
          all,
          globalJson(),
          all
            .map(
              (s) =>
                `${s.repoName}: hooks=${s.totalHookEvents} blocked=${s.blockedCount} avg=${s.avgHookLatencyMs}ms saved=${Math.round(s.savedLogBytes / 1024)}KB gatePass=${s.gatePassRate}%`,
            )
            .join('\n') || 'No registered repos.',
        );
        return;
      }
      const { paths, db } = openCtx(globalCwd());
      try {
        const s = getRepoStats(db, paths);
        printOut(
          s,
          globalJson(),
          `${s.repoName}: hooks=${s.totalHookEvents}, blocked=${s.blockedCount}, bypassed=${s.bypassedCount}, avgLatency=${s.avgHookLatencyMs}ms, savedLogs=${Math.round(s.savedLogBytes / 1024)}KB, gatePass=${s.gatePassRate}%`,
        );
      } finally {
        db.close();
      }
    });

  program
    .command('next')
    .description('Autopilot: deterministically show the single highest-priority next action')
    .action(() => {
      const checkPaths = resolveRepoPaths(globalCwd());
      if (!fs.existsSync(checkPaths.configPath) && !fs.existsSync(checkPaths.stateDbPath)) {
        const rec = {
          priority: 'action' as const,
          headline: 'Initialize Lattice in this repository',
          reason: 'No .lattice/lattice.yaml found yet.',
          command: 'lt init --auto',
          secondaryCommands: ['lt init --auto --dry-run', 'lt pack list'],
        };
        printOut(
          rec,
          globalJson(),
          `[NEXT]   ${rec.headline}\n  why: ${rec.reason}\n  run: ${rec.command}\n  alt: ${rec.secondaryCommands.join('  |  ')}`,
        );
        return;
      }
      const { paths, config, identity, db } = openCtx(globalCwd());
      try {
        const rec = computeNextAction(db, paths, config, identity.actor);
        const badge =
          rec.priority === 'urgent'
            ? '[URGENT]'
            : rec.priority === 'action'
              ? '[NEXT]  '
              : '[IDLE]  ';
        printOut(
          rec,
          globalJson(),
          `${badge} ${rec.headline}\n  why: ${rec.reason}\n  run: ${rec.command}` +
            (rec.secondaryCommands.length > 0
              ? `\n  alt: ${rec.secondaryCommands.join('  |  ')}`
              : ''),
        );
      } finally {
        db.close();
      }
    });

  program
    .command('doctor')
    .description(
      'Verify Node runtime, client JSON/TOML configs, worktrees, specs, and escalations (supports --fix)',
    )
    .option(
      '--fix',
      'Auto-repair missing .gitignore/.gitattributes, stream sync, orphan worktrees & memory',
      false,
    )
    .action((opts) => {
      const { paths, config, db } = openCtx(globalCwd());
      try {
        if (opts.fix) {
          const rep = repairRepoDoctor(db, paths, config);
          printOut(
            rep,
            globalJson(),
            (rep.repairs.length > 0
              ? 'Repairs:\n' + rep.repairs.map((r) => `  FIXED ${r}`).join('\n') + '\n'
              : 'No repairs needed.\n') +
              rep.checksAfter
                .map((c) => `${c.ok ? 'OK  ' : 'FAIL'} ${c.name}: ${c.detail}`)
                .join('\n'),
          );
          if (rep.checksAfter.some((c) => !c.ok)) process.exitCode = 1;
          return;
        }
        const checks = runRepoDoctor(db, paths);
        printOut(
          checks,
          globalJson(),
          checks.map((c) => `${c.ok ? 'OK  ' : 'FAIL'} ${c.name}: ${c.detail}`).join('\n'),
        );
        if (checks.some((c) => !c.ok)) process.exitCode = 1;
      } finally {
        db.close();
      }
    });

  const packCmd = program
    .command('pack')
    .description('Manage reusable declarative Team Rule Packs (builtin, repo, or global)');

  packCmd.command('list').action(() => {
    const paths = resolveRepoPaths(globalCwd());
    const packs = listAvailableRulePacks(paths);
    printOut(
      packs,
      globalJson(),
      packs
        .map((p) => `${p.name.padEnd(18)} [${p.source}] (${p.ruleCount} rules) — ${p.description}`)
        .join('\n'),
    );
  });

  packCmd.command('apply <nameOrPath>').action((nameOrPath: string) => {
    const paths = resolveRepoPaths(globalCwd());
    const res = applyRulePackToRepo(paths, nameOrPath);
    const skillLines =
      res.pack.recommendedSkills.length > 0
        ? '\nRecommended companion skills:\n' +
          res.pack.recommendedSkills
            .map(
              (s) =>
                `  - ${s.name}${s.description ? ` (${s.description})` : ''} -> lt skill add ${s.source}`,
            )
            .join('\n')
        : '';
    printOut(
      res,
      globalJson(),
      `Applied rule pack '${res.pack.name}' (+${res.addedRules.length} rules, +${res.addedForbiddenPaths.length} forbidden paths)${skillLines}`,
    );
  });

  packCmd
    .command('add <pathOrUrl>')
    .description('Install an external YAML/JSON Rule Pack from a local file or HTTPS URL')
    .option('--global', 'Install to ~/.lattice/packs/ for reuse across all repos', false)
    .option('--apply', 'Also merge the installed pack into .lattice/lattice.yaml', false)
    .option('--name <name>', 'Override pack name')
    .action(async (pathOrUrl: string, opts) => {
      const paths = resolveRepoPaths(globalCwd());
      const res = await installExternalRulePack(paths, pathOrUrl, {
        global: Boolean(opts.global),
        apply: Boolean(opts.apply),
        name: opts.name as string | undefined,
      });
      const lines = [
        `Installed rule pack '${res.pack.name}' (${res.scope}) -> ${res.savedPath} (${res.pack.rules.length} rule(s))`,
      ];
      if (res.applied) {
        lines.push(
          `Applied into .lattice/lattice.yaml (+${res.applied.addedRules} rules, +${res.applied.addedForbiddenPaths} forbidden paths)`,
        );
      }
      if (res.pack.recommendedSkills.length > 0) {
        lines.push('Recommended companion skills:');
        for (const s of res.pack.recommendedSkills) {
          lines.push(
            `  - ${s.name}${s.description ? ` (${s.description})` : ''} -> lt skill add ${s.source}`,
          );
        }
      }
      printOut(res, globalJson(), lines.join('\n'));
    });

  packCmd
    .command('scan')
    .description(
      'Scan repo (package.json, tsconfig, layer layout, AGENTS.md/CLAUDE.md) to generate tailored hard rules',
    )
    .option('--apply', 'Merge scanned rules & forbidden paths into .lattice/lattice.yaml', false)
    .option('--save', 'Save generated pack to .lattice/packs/<name>.yaml', false)
    .option('--out <path>', 'Write generated YAML/JSON pack to a specific file path')
    .option('--name <name>', 'Custom pack name (defaults to <repo>-rules)')
    .action((opts) => {
      const cwd = globalCwd();
      const paths = resolveRepoPaths(cwd);
      const scanned = scanRepoForRulePack(paths.worktreeRoot, {
        name: opts.name as string | undefined,
      });

      let savedPath: string | null = null;
      if (opts.out || opts.save) {
        const target = opts.out
          ? path.resolve(paths.worktreeRoot, opts.out as string)
          : path.join(paths.latticeDir, 'packs', `${scanned.pack.name}.yaml`);
        savedPath = saveRulePackFile(scanned.pack, target);
      }

      let applied: { addedRules: number; addedForbiddenPaths: number } | null = null;
      if (opts.apply) {
        const current = loadConfig(paths);
        const merged = mergeRulePackIntoConfig(current, scanned.pack);
        saveConfig(paths, merged.config);
        applied = {
          addedRules: merged.addedRules.length,
          addedForbiddenPaths: merged.addedForbiddenPaths.length,
        };
      }

      const evMap = new Map(scanned.evidence.map((e) => [e.ruleId, e]));
      const lines: string[] = [
        `Scanned ${scanned.repoRoot} (${scanned.profile.ecosystem}${scanned.profile.packageManager ? `/${scanned.profile.packageManager}` : ''}${scanned.stackTags.length > 0 ? ` | stacks: ${scanned.stackTags.join(', ')}` : ''})`,
        `  Gate commands : ${scanned.profile.suggestedCommands.length > 0 ? scanned.profile.suggestedCommands.map((c) => c.cmd).join(', ') : '(none)'}`,
        `  Generated pack: ${scanned.pack.name} (${scanned.pack.rules.length} rule(s), ${scanned.pack.forbiddenPaths.length} forbidden path(s))`,
      ];
      for (const r of scanned.pack.rules) {
        const ev = evMap.get(r.id);
        lines.push(
          `    [${r.action}${r.failClosed ? '/failClosed' : ''}] ${r.id} (${(r.paths ?? ['**/*']).join(', ')}) — ${ev ? `${ev.source}: ${ev.reason}` : r.message}`,
        );
      }
      if (savedPath) lines.push(`  SAVED pack -> ${savedPath}`);
      if (applied) {
        lines.push(
          `  APPLIED into .lattice/lattice.yaml (+${applied.addedRules} rules, +${applied.addedForbiddenPaths} forbidden paths)`,
        );
      }
      if (!savedPath && !applied) {
        lines.push(
          `  Run \`lt pack scan --apply\` to activate in lattice.yaml, or \`lt pack scan --save\` to export editable YAML.`,
        );
      }
      if (scanned.recommendedSkills.length > 0) {
        lines.push('  Recommended external skills (install on demand — zero core bloat):');
        for (const s of scanned.recommendedSkills) {
          lines.push(`    · [${s.stack}] \`${s.searchCmd}\`  |  \`${s.installHint}\``);
        }
      }

      printOut({ ...scanned, savedPath, applied }, globalJson(), lines.join('\n'));
    });

  const skillCmd = program
    .command('skill')
    .description('Manage pluggable external Agent Skills (SKILL.md) across detected AI clients');

  skillCmd.command('list').action(() => {
    const paths = resolveRepoPaths(globalCwd());
    const list = listInstalledSkills(paths.worktreeRoot);
    printOut(
      list,
      globalJson(),
      list.length === 0
        ? 'No skills installed in this repository.'
        : list
            .map(
              (s) =>
                `${s.name.padEnd(20)} [${s.builtin ? 'builtin' : 'external'}] (${s.locations.length} client dir(s))${s.description ? ` — ${s.description.slice(0, 72)}` : ''}`,
            )
            .join('\n'),
    );
  });

  skillCmd
    .command('add <pathOrUrl>')
    .description('Install a portable SKILL.md (local file, skill directory, or HTTPS URL)')
    .option('--name <name>', 'Override skill folder name')
    .option('--claude', 'Also mirror into .claude/skills')
    .option('--antigravity', 'Also mirror into .agents/plugins/lattice/skills')
    .option('--pi', 'Also mirror into .pi/skills')
    .option('--all', 'Mirror into all client skill directories')
    .action(async (pathOrUrl: string, opts) => {
      const paths = resolveRepoPaths(globalCwd());
      const targets: AdapterTarget[] = [];
      if (opts.all) {
        targets.push('claude', 'antigravity', 'pi');
      } else {
        if (opts.claude) targets.push('claude');
        if (opts.antigravity) targets.push('antigravity');
        if (opts.pi) targets.push('pi');
      }
      const res = await installExternalSkill(paths.worktreeRoot, pathOrUrl, {
        name: opts.name as string | undefined,
        targets: targets.length > 0 ? targets : undefined,
      });
      printOut(
        res,
        globalJson(),
        `Installed external skill '${res.name}' into ${res.installedPaths.length} location(s):\n` +
          res.installedPaths.map((p) => `  + ${p}`).join('\n'),
      );
    });

  skillCmd
    .command('remove <name>')
    .description('Remove an installed external skill across all client skill directories')
    .option('--force', 'Allow removing built-in Lattice skill', false)
    .action((name: string, opts) => {
      const paths = resolveRepoPaths(globalCwd());
      const res = removeExternalSkill(paths.worktreeRoot, name, { force: Boolean(opts.force) });
      printOut(
        res,
        globalJson(),
        res.removedPaths.length === 0
          ? `Skill '${res.name}' was not found.`
          : `Removed skill '${res.name}' from ${res.removedPaths.length} location(s).`,
      );
    });

  program
    .command('ui')
    .description('Start zero-dependency local Lattice War Room Control Plane (127.0.0.1 + SSE)')
    .option('--port <n>', 'Local HTTP port', '4173')
    .option('--host <addr>', 'Bind address (default loopback only)', '127.0.0.1')
    .action(async (opts) => {
      const handle = await startWarRoomServer({
        cwd: globalCwd(),
        host: opts.host as string,
        port: Number.parseInt(opts.port as string, 10),
      });
      process.stdout.write(`Lattice War Room listening on ${handle.url}\nPress Ctrl+C to stop.\n`);
      await new Promise<void>((resolve) => {
        const stop = () => {
          void handle.close().finally(resolve);
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    });

  program
    .command('mcp')
    .description('Start stdio MCP server (11 tools + 3 resources)')
    .action(async () => {
      await startLatticeMcpStdio(globalCwd());
    });

  program
    .command('completion <shell>')
    .description('Generate shell tab-completion script (zsh | bash | pwsh)')
    .action((shellRaw: string) => {
      const norm = shellRaw.trim().toLowerCase();
      const shell: CompletionShell =
        norm === 'zsh' || norm === 'bash' || norm === 'pwsh'
          ? norm
          : norm === 'powershell'
            ? 'pwsh'
            : (() => {
                throw new Error(
                  `Unsupported shell '${shellRaw}'. Expected one of: zsh, bash, pwsh.`,
                );
              })();
      const script = renderShellCompletion(shell);
      printOut({ shell, script }, globalJson(), script.trimEnd());
    });

  await program.parseAsync(argv);
}
