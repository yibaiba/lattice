import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  acquireLease,
  applyRuleGraduations,
  applyTaskPlan,
  archiveTask,
  buildHandoffPacket,
  buildTaskExplainBrief,
  buildTaskReplay,
  cancelTask,
  checkStaleSpecs,
  claimTask,
  cleanManagedWorktree,
  collectRepoMapSeedFiles,
  compactMemory,
  completeStep,
  computeBlastRadius,
  computeExecutionWaves,
  createCheckpoint,
  createManagedWorktree,
  createTask,
  diffSinceCheckpoint,
  ensureSynced,
  finishSessionHandoff,
  forkFromCheckpoint,
  listWorkflowTasks,
  getMergeTargetBranch,
  getMemoryDetail,
  getMemoryTimeline,
  getReadyTasks,
  getRepoStatus,
  getRoleContextRefs,
  getStateFactHistory,
  getTaskById,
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
  markSpecVerified,
  openStateDb,
  parseTaskPlanContent,
  promoteChangeSpecToReady,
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
  resolveActiveTask,
  resolveRepoPaths,
  rollbackToCheckpoint,
  runCapturedCommand,
  runCrossModelRelay,
  runDeterministicGate,
  runTargetedMutationProbe,
  saveLesson,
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
} from '@lattice/core';

function okJson(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errText(err: unknown) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }],
  };
}

/**
 * Creates the Lattice MCP Server with 11 high-signal orthogonal tools and 3 read-only resources.
 */
export function createLatticeMcpServer(cwd: string = process.cwd()): McpServer {
  const server = new McpServer({
    name: 'lattice',
    version: LATTICE_VERSION,
  });

  const withCtx = <T>(
    fn: (ctx: {
      paths: ReturnType<typeof resolveRepoPaths>;
      config: ReturnType<typeof loadConfig>;
      identity: ReturnType<typeof loadLocalIdentity>;
      db: ReturnType<typeof openStateDb>;
    }) => T,
  ) => {
    const paths = resolveRepoPaths(cwd);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
      return fn({ paths, config, identity, db });
    } finally {
      db.close();
    }
  };

  // 1. task
  server.tool(
    'task',
    'Manage Lattice tasks (L0/L1/L2): create, list, ready, get, claim, release, cancel, reap, plan, waves, step, transition, submit, archive',
    {
      action: z.enum([
        'create',
        'list',
        'ready',
        'get',
        'claim',
        'release',
        'cancel',
        'reap',
        'plan',
        'waves',
        'step',
        'transition',
        'submit',
        'archive',
      ]),
      taskId: z.string().optional(),
      title: z.string().optional(),
      rigor: z.enum(['L0', 'L1', 'L2']).optional(),
      domain: z.string().optional(),
      allow: z.array(z.string()).optional(),
      deny: z.array(z.string()).optional(),
      strictBoundary: z.boolean().optional(),
      dependsOn: z.array(z.string()).optional(),
      steps: z.array(z.object({ id: z.string().optional(), title: z.string() })).optional(),
      acs: z
        .array(
          z.object({
            id: z.string(),
            text: z.string(),
            kind: z.enum(['functional', 'security', 'invariant']).default('functional'),
            verify: z.string().optional(),
          }),
        )
        .optional(),
      goal: z.string().optional(),
      nonGoals: z.array(z.string()).optional(),
      deltaMarkdown: z.string().optional(),
      context: z
        .object({
          common: z.array(z.string()).optional(),
          implement: z.array(z.string()).optional(),
          review: z.array(z.string()).optional(),
          debug: z.array(z.string()).optional(),
        })
        .optional(),
      stepId: z.string().optional(),
      status: z.string().optional(),
      directPush: z.boolean().optional(),
      reason: z.string().optional(),
      ttlSec: z.number().int().positive().optional(),
      planYaml: z.string().optional(),
      dryRun: z.boolean().optional(),
      maxConcurrency: z.number().int().positive().optional(),
      actor: z.string().optional(),
      role: z
        .enum(['architect', 'implementer', 'reviewer', 'verifier', 'merger', 'admin'])
        .optional(),
      force: z.boolean().optional(),
    },
    async (args) => {
      try {
        return withCtx(({ paths, config, identity, db }) => {
          const actor = args.actor ?? identity.actor;
          switch (args.action) {
            case 'create': {
              if (!args.title) throw new Error('title is required for action=create');
              return okJson(
                createTask(db, paths, config, {
                  id: args.taskId,
                  title: args.title,
                  rigor: args.rigor,
                  domain: args.domain,
                  allow: args.allow,
                  deny: args.deny,
                  strictBoundary: args.strictBoundary,
                  dependsOn: args.dependsOn,
                  steps: args.steps,
                  acs: args.acs,
                  goal: args.goal,
                  nonGoals: args.nonGoals,
                  deltaMarkdown: args.deltaMarkdown,
                  context: args.context,
                  actor,
                  role: args.role,
                }),
              );
            }
            case 'list':
              return okJson(listAllTasks(db));
            case 'ready':
              return okJson(getReadyTasks(db, getMergeTargetBranch(paths), paths));
            case 'get': {
              const id = args.taskId ?? resolveActiveTask(db, paths, actor)?.id;
              if (!id) throw new Error('taskId is required when no active task exists');
              return okJson(getTaskById(db, id));
            }
            case 'claim': {
              if (!args.taskId) throw new Error('taskId is required');
              return okJson(
                claimTask(db, paths, config, {
                  taskId: args.taskId,
                  actor,
                  modelFamily: identity.modelFamily,
                  ttlSec: args.ttlSec,
                  force: args.force,
                }),
              );
            }
            case 'release': {
              if (!args.taskId) throw new Error('taskId is required');
              return okJson(
                releaseTask(db, paths, config, {
                  taskId: args.taskId,
                  actor,
                  role: args.role,
                  reason: args.reason,
                  force: args.force,
                }),
              );
            }
            case 'cancel': {
              if (!args.taskId) throw new Error('taskId is required');
              return okJson(
                cancelTask(db, paths, config, {
                  taskId: args.taskId,
                  actor,
                  role: args.role,
                  reason: args.reason,
                  force: args.force,
                }),
              );
            }
            case 'reap': {
              return okJson(
                reapStaleClaims(db, paths, config, {
                  actor,
                  dryRun: args.dryRun,
                }),
              );
            }
            case 'plan': {
              if (!args.planYaml) throw new Error('planYaml is required for action=plan');
              const parsedPlan = parseTaskPlanContent(args.planYaml);
              return okJson(
                applyTaskPlan(db, paths, config, parsedPlan, {
                  actor,
                  role: args.role,
                  dryRun: args.dryRun,
                }),
              );
            }
            case 'waves': {
              return okJson(
                computeExecutionWaves(listWorkflowTasks(db, paths), {
                  includeDraft: true,
                  maxConcurrency: args.maxConcurrency,
                  targetBranch: getMergeTargetBranch(paths),
                }),
              );
            }
            case 'step': {
              if (!args.taskId || !args.stepId) throw new Error('taskId and stepId are required');
              return okJson(completeStep(db, paths, config, args.taskId, args.stepId, actor));
            }
            case 'transition': {
              if (!args.taskId || !args.status) throw new Error('taskId and status are required');
              return okJson(
                transitionTask(
                  db,
                  paths,
                  config,
                  args.taskId,
                  args.status as never,
                  actor,
                  args.role ?? 'architect',
                ),
              );
            }
            case 'submit': {
              if (!args.taskId) throw new Error('taskId is required');
              return okJson(
                submitTask(db, paths, config, {
                  taskId: args.taskId,
                  actor,
                  directPush: args.directPush,
                }),
              );
            }
            case 'archive': {
              if (!args.taskId) throw new Error('taskId is required');
              return okJson(archiveTask(db, paths, config, args.taskId, actor, args.force));
            }
          }
        });
      } catch (err) {
        return errText(err);
      }
    },
  );

  // 2. gate
  server.tool(
    'gate',
    'Run deterministic zero-token gates (boundary, anti-laziness, anti-fake-test, secrets, import probe, ACs), pre-code grounding, targeted diff mutation probe, or intent-level PR explain brief',
    {
      action: z.enum(['run', 'ground', 'mutate', 'explain']),
      taskId: z.string().optional(),
      baseRef: z.string().optional(),
      quick: z.boolean().optional(),
      stagedOnly: z.boolean().optional(),
      mutate: z.boolean().optional(),
      maxMutants: z.number().int().positive().optional(),
      testCommand: z.string().optional(),
      manualEvidence: z.record(z.string()).optional(),
    },
    async (args) => {
      try {
        return withCtx(({ paths, config, identity, db }) => {
          const taskId = args.taskId ?? resolveActiveTask(db, paths, identity.actor)?.id;
          if (args.action === 'ground') {
            if (!taskId) throw new Error('taskId is required for grounding check');
            const task = getTaskById(db, taskId);
            if (!task) throw new Error(`Task not found: ${taskId}`);
            return okJson(verifyTaskGrounding(paths.worktreeRoot, task));
          }
          if (args.action === 'mutate') {
            return okJson(
              runTargetedMutationProbe(db, paths, config, {
                taskId,
                baseRef: args.baseRef,
                maxMutants: args.maxMutants,
                testCommand: args.testCommand,
              }),
            );
          }
          if (args.action === 'explain') {
            if (!taskId) throw new Error('taskId is required for gate(action="explain")');
            return okJson(buildTaskExplainBrief(db, paths, config, taskId));
          }
          return okJson(
            runDeterministicGate(db, paths, config, {
              taskId,
              baseRef: args.baseRef,
              quick: args.quick,
              stagedOnly: args.stagedOnly,
              mutate: args.mutate,
              maxMutants: args.maxMutants,
              testCommand: args.testCommand,
              actor: identity.actor,
              manualEvidence: args.manualEvidence,
            }),
          );
        });
      } catch (err) {
        return errText(err);
      }
    },
  );

  // 3. verdict
  server.tool(
    'verdict',
    'Record independent review or verify verdict with RBAC separation and 3-round escalation circuit breaker',
    {
      action: z.enum(['review', 'verify']),
      taskId: z.string(),
      decision: z.enum(['approve', 'reject']),
      actor: z.string().optional(),
      role: z.enum(['reviewer', 'verifier', 'admin']).optional(),
      modelFamily: z.enum(['claude', 'openai', 'gemini', 'other']).optional(),
      summary: z.string().optional(),
      findings: z
        .array(
          z.object({
            severity: z.enum(['blocker', 'major', 'minor', 'nit']),
            message: z.string(),
            acId: z.string().optional(),
            rule: z.string().optional(),
            file: z.string().optional(),
            line: z.number().int().positive().optional(),
          }),
        )
        .optional(),
    },
    async (args) => {
      try {
        return withCtx(({ paths, config, identity, db }) =>
          okJson(
            recordVerdict(db, paths, config, {
              taskId: args.taskId,
              kind: args.action,
              decision: args.decision,
              actor: args.actor ?? identity.actor,
              role: args.role ?? (args.action === 'review' ? 'reviewer' : 'verifier'),
              modelFamily: args.modelFamily ?? identity.modelFamily,
              summary: args.summary,
              findings: args.findings,
            }),
          ),
        );
      } catch (err) {
        return errText(err);
      }
    },
  );

  // 4. handoff
  server.tool(
    'handoff',
    'Generate a <300-token cold-start handoff brief, finish a session with breakpoint, inspect Flight Recorder replay, or relay task to another headless AI client (diagnose/review/verify)',
    {
      action: z.enum(['get', 'finish', 'replay', 'relay']),
      taskId: z.string().optional(),
      summary: z.string().optional(),
      decisions: z.array(z.string()).optional(),
      openLoops: z.array(z.string()).optional(),
      nextStep: z.string().optional(),
      limit: z.number().int().positive().optional(),
      target: z.enum(['claude', 'codex', 'gemini', 'pi']).optional(),
      mode: z.enum(['diagnose', 'review', 'verify', 'implement']).optional(),
      dryRun: z.boolean().optional(),
    },
    async (args) => {
      try {
        return withCtx(({ paths, config, identity, db }) => {
          const taskId = args.taskId ?? resolveActiveTask(db, paths, identity.actor)?.id;
          if (args.action === 'replay') {
            return okJson(buildTaskReplay(db, taskId, args.limit ?? 80));
          }
          if (args.action === 'relay') {
            if (!taskId) throw new Error('taskId is required for handoff(action="relay")');
            if (!args.target)
              throw new Error('target (claude|codex|gemini|pi) is required for relay');
            return okJson(
              runCrossModelRelay(db, paths, config, {
                taskId,
                target: args.target,
                mode: args.mode ?? 'diagnose',
                dryRun: args.dryRun,
              }),
            );
          }
          if (args.action === 'get') {
            if (!taskId) throw new Error('taskId is required for handoff(get)');
            return okJson(buildHandoffPacket(db, paths, taskId));
          }
          if (!args.summary) throw new Error('summary is required for handoff(finish)');
          return okJson(
            finishSessionHandoff(db, paths, config, {
              actor: identity.actor,
              taskId,
              summary: args.summary,
              decisions: args.decisions,
              openLoops: args.openLoops,
              nextStep: args.nextStep,
            }),
          );
        });
      } catch (err) {
        return errText(err);
      }
    },
  );

  // 5. memory
  server.tool(
    'memory',
    'Unified memory engine with 3-layer progressive disclosure (search -> timeline -> get), bi-temporal facts (set_fact/facts), vaccines, AutoDream compact, and stale spec check',
    {
      action: z.enum([
        'recall',
        'search',
        'timeline',
        'get',
        'set_fact',
        'facts',
        'save_session',
        'save_lesson',
        'compact',
        'check_stale',
        'export',
        'graduate',
        'inoculate',
      ]),
      query: z.string().optional(),
      id: z.string().optional(),
      anchorId: z.string().optional(),
      window: z.number().int().positive().optional(),
      value: z.string().optional(),
      taskId: z.string().optional(),
      topicKey: z.string().optional(),
      summary: z.string().optional(),
      decisions: z.array(z.string()).optional(),
      openLoops: z.array(z.string()).optional(),
      nextStep: z.string().optional(),
      pathGlobs: z.array(z.string()).optional(),
      errorFingerprint: z.string().optional(),
      trigger: z.string().optional(),
      rule: z.string().optional(),
      fixPattern: z.string().optional(),
      scope: z.enum(['repo', 'global']).optional(),
      limit: z.number().int().positive().optional(),
      apply: z.boolean().optional(),
      minHits: z.number().int().positive().optional(),
      stackTags: z.array(z.string()).optional(),
      dryRun: z.boolean().optional(),
    },
    async (args) => {
      try {
        if (args.action === 'search') {
          if (!args.query) throw new Error('query is required');
          const paths = resolveRepoPaths(cwd);
          const config = loadConfig(paths);
          const db = openStateDb(paths.stateDbPath);
          try {
            if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
            return okJson(
              await searchMemoryHybrid(db, paths, args.query, args.limit ?? 10, config),
            );
          } finally {
            db.close();
          }
        }
        return withCtx(({ paths, config, identity, db }) => {
          switch (args.action) {
            case 'recall':
              return okJson(
                recallRecentSessions(db, {
                  actor: identity.actor,
                  taskId: args.taskId,
                  limit: args.limit ?? 2,
                }),
              );
            case 'timeline':
              return okJson(
                getMemoryTimeline(db, {
                  anchorId: args.anchorId ?? args.id,
                  taskId: args.taskId,
                  window: args.window ?? 4,
                }),
              );
            case 'get': {
              const targetId = args.id ?? args.topicKey;
              if (!targetId) throw new Error('id is required for action=get');
              return okJson(getMemoryDetail(db, paths, targetId));
            }
            case 'set_fact':
              if (!args.topicKey || !args.value) {
                throw new Error('topicKey and value are required for action=set_fact');
              }
              return okJson(
                saveStateFact(db, paths, config, args.topicKey, args.value, identity.actor),
              );
            case 'facts':
              return okJson(
                args.topicKey
                  ? {
                      current:
                        listStateFacts(db, 50).find((f) => f.topicKey === args.topicKey) ?? null,
                      history: getStateFactHistory(db, args.topicKey),
                    }
                  : listStateFacts(db, args.limit ?? 20),
              );
            case 'save_session':
              if (!args.summary) throw new Error('summary is required');
              return okJson(
                saveSessionMemory(db, paths, config, {
                  actor: identity.actor,
                  taskId: args.taskId,
                  topicKey: args.topicKey,
                  summary: args.summary,
                  decisions: args.decisions,
                  openLoops: args.openLoops,
                  nextStep: args.nextStep,
                }),
              );
            case 'save_lesson':
              if (!args.trigger || !args.rule) throw new Error('trigger and rule are required');
              return okJson(
                saveLesson(db, paths, config, {
                  actor: identity.actor,
                  topicKey: args.topicKey,
                  pathGlobs: args.pathGlobs,
                  errorFingerprint: args.errorFingerprint,
                  trigger: args.trigger,
                  rule: args.rule,
                  fixPattern: args.fixPattern,
                  scope: args.scope,
                }),
              );
            case 'compact':
              return okJson(compactMemory(db, paths, config));
            case 'check_stale':
              return okJson(checkStaleSpecs(db, paths));
            case 'export':
              return okJson({ markdown: renderMemoryDigestMarkdown(db, paths) });
            case 'graduate':
              return okJson(
                args.apply
                  ? applyRuleGraduations(db, paths, config, {
                      minHits: args.minHits ?? 3,
                      actor: identity.actor,
                    })
                  : proposeRuleGraduations(db, config, { minHits: args.minHits ?? 3 }),
              );
            case 'inoculate':
              return okJson(
                inoculateRepoFromBrain(db, paths, config, {
                  stackTags: args.stackTags,
                  actor: identity.actor,
                  dryRun: args.dryRun,
                }),
              );
            default:
              throw new Error(`Unsupported memory action: ${String(args.action)}`);
          }
        });
      } catch (err) {
        return errText(err);
      }
    },
  );

  // 6. ground
  server.tool(
    'ground',
    'Inspect real repository structure without guessing: incremental symbol Repo Map, targeted file#heading / file:line / file#symbol slice, or multi-hop symbol Blast Radius impact radar',
    {
      action: z.enum(['map', 'slice', 'blast']),
      query: z.string().optional(),
      pathPrefix: z.string().optional(),
      ref: z.string().optional(),
      depth: z.number().int().positive().optional(),
      maxBytes: z.number().int().positive().optional(),
    },
    async (args) => {
      try {
        return withCtx(({ paths, config, identity, db }) => {
          if (args.action === 'map') {
            const active = resolveActiveTask(db, paths, identity.actor);
            const dirty = paths.isGitRepo ? isWorkingTreeClean(paths.worktreeRoot).dirtyFiles : [];
            const seedFiles = collectRepoMapSeedFiles(db, {
              allowGlobs: active?.allowGlobs,
              contextRefs: active ? getRoleContextRefs(active.context, 'implement') : [],
              dirtyFiles: dirty,
            });
            return okJson(
              queryRepoMap(db, paths.worktreeRoot, {
                query: args.query,
                pathPrefix: args.pathPrefix,
                seedFiles,
                maxBytes: args.maxBytes,
              }),
            );
          }
          if (args.action === 'blast') {
            if (!args.ref)
              throw new Error('ref (file or file#symbol) is required for action=blast');
            return okJson(
              computeBlastRadius(db, paths, config, args.ref, {
                depth: args.depth ?? 2,
              }),
            );
          }
          if (!args.ref) throw new Error('ref is required for action=slice');
          return okJson(sliceReference(paths.worktreeRoot, args.ref, args.maxBytes ?? 4096));
        });
      } catch (err) {
        return errText(err);
      }
    },
  );

  // 7. exec
  server.tool(
    'exec',
    'Run commands into SQLite FTS5 log sandbox (returns compact multi-language error digest) and query stored logs without context bloat',
    {
      action: z.enum(['run', 'log_search', 'log_read']),
      command: z.string().optional(),
      timeoutSec: z.number().int().positive().optional(),
      taskId: z.string().optional(),
      runId: z.string().optional(),
      query: z.string().optional(),
      fromLine: z.number().int().positive().optional(),
      toLine: z.number().int().positive().optional(),
    },
    async (args) => {
      try {
        return withCtx(({ paths, db }) => {
          if (args.action === 'run') {
            if (!args.command) throw new Error('command is required');
            return okJson(
              runCapturedCommand(db, {
                cwd: paths.worktreeRoot,
                command: args.command,
                timeoutSec: args.timeoutSec,
                taskId: args.taskId,
              }),
            );
          }
          if (!args.runId) throw new Error('runId is required');
          if (args.action === 'log_search') {
            if (!args.query) throw new Error('query is required');
            return okJson(searchLogRun(db, args.runId, args.query));
          }
          return okJson(readLogLines(db, args.runId, args.fromLine ?? 1, args.toLine ?? 60));
        });
      } catch (err) {
        return errText(err);
      }
    },
  );

  // 8. wt
  server.tool(
    'wt',
    'Manage isolated Git worktrees per task/role',
    {
      action: z.enum(['create', 'list', 'clean']),
      taskId: z.string().optional(),
      role: z.enum(['implementer', 'reviewer', 'verifier']).optional(),
      branch: z.string().optional(),
      target: z.string().optional(),
      force: z.boolean().optional(),
    },
    async (args) => {
      try {
        return withCtx(({ paths, config, identity, db }) => {
          if (args.action === 'list') return okJson(listManagedWorktrees(db));
          if (args.action === 'create') {
            if (!args.taskId) throw new Error('taskId is required');
            return okJson(
              createManagedWorktree(db, paths, config, {
                taskId: args.taskId,
                role: args.role,
                actor: identity.actor,
                branch: args.branch,
              }),
            );
          }
          const target = args.target ?? args.taskId;
          if (!target) throw new Error('target or taskId is required');
          return okJson(cleanManagedWorktree(db, paths, target, args.force));
        });
      } catch (err) {
        return errText(err);
      }
    },
  );

  // 9. lock
  server.tool(
    'lock',
    'Acquire, renew, release, or list atomic TTL resource lease locks (replaces manual flock)',
    {
      action: z.enum(['acquire', 'renew', 'release', 'list']),
      resource: z.string().optional(),
      ttlSec: z.number().int().positive().optional(),
      reason: z.string().optional(),
      force: z.boolean().optional(),
    },
    async (args) => {
      try {
        return withCtx(({ identity, db }) => {
          if (args.action === 'list') return okJson(listLeases(db));
          if (!args.resource) throw new Error('resource is required');
          if (args.action === 'acquire') {
            return okJson(
              acquireLease(db, {
                resource: args.resource,
                holder: identity.actor,
                ttlSec: args.ttlSec,
                reason: args.reason,
              }),
            );
          }
          if (args.action === 'renew') {
            return okJson(renewLease(db, args.resource, identity.actor, args.ttlSec));
          }
          return okJson(releaseLease(db, args.resource, identity.actor, args.force));
        });
      } catch (err) {
        return errText(err);
      }
    },
  );

  // 10. checkpoint
  server.tool(
    'checkpoint',
    'GC-safe invisible Git shadow checkpoints: save, list, diff since checkpoint, prune expired/orphan refs, reversible rollback, or time-travel fork',
    {
      action: z.enum(['save', 'list', 'diff', 'prune', 'rollback', 'fork']),
      taskId: z.string().optional(),
      label: z.string().optional(),
      checkpointId: z.string().optional(),
      apply: z.boolean().optional(),
      keepLast: z.number().int().nonnegative().optional(),
      maxAgeDays: z.number().int().nonnegative().optional(),
      dryRun: z.boolean().optional(),
      reason: z.string().optional(),
      lessonRule: z.string().optional(),
    },
    async (args) => {
      try {
        return withCtx(({ paths, config, identity, db }) => {
          if (args.action === 'save') {
            return okJson(createCheckpoint(db, paths, { taskId: args.taskId, label: args.label }));
          }
          if (args.action === 'list') {
            return okJson(listCheckpoints(db, args.taskId));
          }
          if (args.action === 'diff') {
            return okJson(diffSinceCheckpoint(db, paths, args.checkpointId));
          }
          if (args.action === 'prune') {
            return okJson(
              pruneCheckpoints(db, paths, {
                keepLast: args.keepLast,
                maxAgeDays: args.maxAgeDays,
                dryRun: args.dryRun,
              }),
            );
          }
          if (!args.checkpointId) throw new Error('checkpointId is required');
          if (args.action === 'fork') {
            if (!args.reason) throw new Error('reason is required for checkpoint(action="fork")');
            return okJson(
              forkFromCheckpoint(db, paths, config, {
                checkpointId: args.checkpointId,
                actor: identity.actor,
                reason: args.reason,
                lessonRule: args.lessonRule,
              }),
            );
          }
          return okJson(rollbackToCheckpoint(db, paths, args.checkpointId, Boolean(args.apply)));
        });
      } catch (err) {
        return errText(err);
      }
    },
  );

  // 11. spec
  server.tool(
    'spec',
    'OpenSpec Living Specs & Change Spec authoring lifecycle: init baseline living spec, list, show, sync disk edits (RBAC-checked), validate (anti-laziness + anti-hallucination), ready (atomic sync+validate+lock), stale, verify_fresh',
    {
      action: z.enum([
        'init',
        'list',
        'show',
        'sync',
        'validate',
        'ready',
        'stale',
        'verify_fresh',
      ]),
      domain: z.string().optional(),
      target: z.string().optional(),
      taskId: z.string().optional(),
      title: z.string().optional(),
      summary: z.string().optional(),
      tracks: z.array(z.string()).optional(),
      staleThresholdCommits: z.number().int().positive().optional(),
      requirements: z
        .array(
          z.object({
            id: z.string().optional(),
            title: z.string(),
            body: z.string().optional(),
          }),
        )
        .optional(),
      overwrite: z.boolean().optional(),
      actor: z.string().optional(),
      role: z
        .enum(['architect', 'implementer', 'reviewer', 'verifier', 'merger', 'admin'])
        .optional(),
      force: z.boolean().optional(),
    },
    async (args) => {
      try {
        return withCtx(({ paths, config, identity, db }) => {
          const actor = args.actor ?? identity.actor;
          switch (args.action) {
            case 'init': {
              if (!args.domain) throw new Error('domain is required for spec(action="init")');
              return okJson(
                initLivingSpec(db, paths, {
                  domain: args.domain,
                  title: args.title,
                  summary: args.summary,
                  tracks: args.tracks,
                  staleThresholdCommits: args.staleThresholdCommits,
                  requirements: args.requirements,
                  overwrite: args.overwrite,
                }),
              );
            }
            case 'list':
              return okJson(listSpecs(db, paths));
            case 'show': {
              const target = args.target ?? args.taskId ?? args.domain;
              if (!target) {
                throw new Error('target, taskId, or domain is required for spec(action="show")');
              }
              const doc = showSpec(db, paths, target);
              if (!doc) throw new Error(`Spec not found: ${target}`);
              return okJson(doc);
            }
            case 'sync': {
              const id = args.taskId ?? args.target;
              if (!id) throw new Error('taskId is required for spec(action="sync")');
              return okJson(
                syncChangeSpec(db, paths, config, {
                  taskId: id,
                  actor,
                  role: args.role,
                  force: args.force,
                }),
              );
            }
            case 'validate': {
              const id = args.taskId ?? args.target ?? resolveActiveTask(db, paths, actor)?.id;
              if (!id) throw new Error('taskId is required for spec(action="validate")');
              return okJson(validateChangeSpec(db, paths, id));
            }
            case 'ready': {
              const id = args.taskId ?? args.target;
              if (!id) throw new Error('taskId is required for spec(action="ready")');
              return okJson(
                promoteChangeSpecToReady(db, paths, config, {
                  taskId: id,
                  actor,
                  role: args.role,
                }),
              );
            }
            case 'stale':
              return okJson(checkStaleSpecs(db, paths));
            case 'verify_fresh': {
              const target = args.domain ?? args.target;
              if (!target) {
                throw new Error('domain or target is required for spec(action="verify_fresh")');
              }
              const sha = markSpecVerified(paths, target);
              if (!sha) throw new Error(`Living spec not found: ${target}`);
              return okJson({ domain: target, verifiedAtSha: sha });
            }
          }
        });
      } catch (err) {
        return errText(err);
      }
    },
  );

  // 3 Read-Only MCP Resources
  server.resource('lattice-status', 'lattice://status', async (uri) =>
    withCtx(({ paths, db }) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(getRepoStatus(db, paths), null, 2),
        },
      ],
    })),
  );

  server.resource('lattice-ready', 'lattice://ready', async (uri) =>
    withCtx(({ db, paths }) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(getReadyTasks(db, getMergeTargetBranch(paths), paths), null, 2),
        },
      ],
    })),
  );

  server.resource('lattice-config', 'lattice://config', async (uri) =>
    withCtx(({ config }) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(config, null, 2),
        },
      ],
    })),
  );

  return server;
}

export async function startLatticeMcpStdio(cwd: string = process.cwd()): Promise<void> {
  const server = createLatticeMcpServer(cwd);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
