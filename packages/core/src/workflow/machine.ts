import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  type LatticeConfig,
  type ModelFamily,
  type Role,
  type TaskRecord,
  type TaskStatus,
  TaskStatusSchema,
  type TaskStep,
  type VerdictFinding,
  type VerdictRecord,
} from '../schema/index.js';
import {
  getChangeFilePath,
  mergeAndArchiveChangeSpec,
  readChangeDocument,
  syncStepDoneToChangeDoc,
  validateChangeSpec,
  type SpecValidationResult,
} from '../specs/index.js';
import { otherReservations, selectActiveTask, timedClaims } from '../store/active.js';
import { saveLesson } from '../memory/index.js';
import { isHarnessHygieneExcludedPath } from '../gates/boundary.js';
import { checkGateInputs } from '../gates/inputs.js';
import { eventTransaction, appendEvent, getTaskById, listAllTasks } from '../store/index.js';
import {
  getCurrentBranch,
  getHeadSha,
  globsMightOverlap,
  isWorkingTreeClean,
  matchGlobList,
  nowIso,
  runGit,
  shortId,
  type RepoPaths,
} from '../util/index.js';
import { approvalIssue, branchHead, checkReviewVersion } from './approval.js';
import {
  isAwaitingMerge,
  listWorkflowTasks,
  isIntegrated,
  dependencySatisfied,
  getMergeTargetBranch,
} from './merge-plan.js';
import { validateTaskDag } from './dag.js';

const ACTIVE_STATUSES = new Set<TaskStatus>(['claimed', 'in_progress', 'rework', 'gated']);
const DRAFT_EDITABLE_STATUSES = new Set<TaskStatus>(['draft', 'open', 'ready']);

export {
  collectDiffTaskSeed,
  createTask,
  type CreateTaskParams,
  type DiffTaskSeed,
} from './creation.js';

export function getReadyTasks(
  db: DatabaseSync,
  targetBranch?: string,
  paths?: RepoPaths,
): TaskRecord[] {
  return filterReadyTasks(listWorkflowTasks(db, paths), targetBranch);
}

export function filterReadyTasks(all: TaskRecord[], targetBranch?: string): TaskRecord[] {
  const byId = new Map(all.map((t) => [t.id, t]));
  return all.filter((t) => {
    if (t.status !== 'open' && t.status !== 'ready') return false;
    return t.dependsOn.every((depId) => {
      const dep = byId.get(depId);
      return dependencySatisfied(dep, targetBranch);
    });
  });
}

export interface ClaimTaskParams {
  taskId: string;
  actor: string;
  modelFamily?: ModelFamily;
  branch?: string;
  worktreePath?: string;
  baseSha?: string;
  ttlSec?: number;
  force?: boolean;
}

function checkDependencies(db: DatabaseSync, paths: RepoPaths, task: TaskRecord) {
  if (!task.dependsOn.length) return;
  const dependencies = listWorkflowTasks(db, paths, task.dependsOn);
  const byId = new Map(dependencies.map((dep) => [dep.id, dep]));
  const target = getMergeTargetBranch(paths);
  const blocking = task.dependsOn.filter((id) => !dependencySatisfied(byId.get(id), target));
  if (blocking.length) {
    throw new Error(
      `Task ${task.id} is blocked by incomplete dependencies: ${blocking.join(', ')}`,
    );
  }
}

function claimCollisions(db: DatabaseSync, task: TaskRecord) {
  if (!task.allowGlobs.length) return [];
  const collisions = [];
  for (const other of otherReservations(db, ACTIVE_STATUSES, task.id)) {
    if (globsMightOverlap(task.allowGlobs, other.allowGlobs)) {
      collisions.push({ taskId: other.id, title: other.title, assignee: other.assignee });
    }
  }
  return collisions;
}

export function claimTask(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  params: ClaimTaskParams,
): {
  task: TaskRecord;
  fileCollisions: Array<{ taskId: string; title: string; assignee: string | null }>;
} {
  return eventTransaction(db, { streamPath: paths.streamPath, syncMode: config.syncMode }, () => {
    const task = getTaskById(db, params.taskId);
    if (!task) throw new Error(`Task not found: ${params.taskId}`);

    if (task.assignee && ACTIVE_STATUSES.has(task.status) && !params.force) {
      throw new Error(
        `Task ${task.id} is already claimed by ${task.assignee} (status: ${task.status}). Use --force to take over.`,
      );
    }

    if (task.status === 'escalated' && !params.force) {
      throw new Error(
        `Task ${task.id} is escalated after ${task.rejectCount} rejections. Architect/human review required.`,
      );
    }

    if (task.rigor === 'L2' && task.status === 'draft' && !params.force) {
      throw new Error(
        `L2 task ${task.id} is still in 'draft'. Transition to 'ready' (or run ground check) before claiming.`,
      );
    }

    if (!params.force) checkDependencies(db, paths, task);
    const fileCollisions = claimCollisions(db, task);

    const currentBranch = paths.isGitRepo ? getCurrentBranch(paths.worktreeRoot) : undefined;
    const hasExistingDedicatedWorktree = Boolean(
      !params.branch &&
      !params.worktreePath &&
      paths.worktreeRoot === paths.mainRepoRoot &&
      task.worktreePath &&
      path.resolve(task.worktreePath) !== path.resolve(paths.mainRepoRoot) &&
      fs.existsSync(task.worktreePath) &&
      task.branch &&
      task.branch !== currentBranch &&
      task.branch !== 'main' &&
      task.branch !== 'master',
    );
    const branch = params.branch ?? (hasExistingDedicatedWorktree ? task.branch! : currentBranch);
    const effectiveWorktreePath =
      params.worktreePath ??
      (hasExistingDedicatedWorktree ? task.worktreePath! : paths.worktreeRoot);
    const isFreshFirstClaim =
      (task.status === 'open' || task.status === 'ready') &&
      !task.lastImplementer &&
      !task.lastGateSha &&
      task.steps.every((s) => !s.done);
    const currentHeadSha = paths.isGitRepo ? getHeadSha(effectiveWorktreePath) : undefined;
    const baseSha =
      params.baseSha ?? (isFreshFirstClaim ? currentHeadSha : task.baseSha) ?? currentHeadSha;
    const ttlSec = params.ttlSec ?? config.budget.defaultClaimTtlSec;
    const claimExpiresAt = new Date(Date.now() + ttlSec * 1000).toISOString();

    appendEvent(db, paths.streamPath, config.syncMode, {
      type: 'task.claimed',
      taskId: task.id,
      actor: params.actor,
      role: 'implementer',
      payload: {
        status: 'in_progress',
        modelFamily: params.modelFamily ?? 'other',
        claimExpiresAt,
        branch,
        worktreePath: effectiveWorktreePath,
        baseSha,
        specHash: task.specHash,
      },
    });

    const updated = getTaskById(db, task.id);
    if (!updated) throw new Error(`Task disappeared after claim: ${task.id}`);
    return { task: updated, fileCollisions };
  });
}

export interface ReleaseTaskParams {
  leaseId?: string | null;
  taskId: string;
  actor: string;
  role?: Role;
  reason?: string;
  force?: boolean;
}

/**
 * Gracefully releases an active task claim back to the queue (`open` for L0/L1, `ready` for L2)
 * while strictly preserving `lastImplementer` so RBAC anti-self-review cannot be bypassed.
 */
export function releaseTask(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  params: ReleaseTaskParams,
): TaskRecord {
  return eventTransaction(db, { streamPath: paths.streamPath, syncMode: config.syncMode }, () => {
    const task = getTaskById(db, params.taskId);
    if (!task) throw new Error(`Task not found: ${params.taskId}`);

    if (params.leaseId !== undefined && params.leaseId !== task.leaseId)
      throw new Error('Stale lease for ' + task.id);
    if (!ACTIVE_STATUSES.has(task.status) && !params.force) {
      throw new Error(
        `Task ${task.id} is not actively claimed (status: ${task.status}). Pass --force to release anyway.`,
      );
    }

    const role: Role = params.role ?? 'implementer';
    if (
      task.assignee &&
      task.assignee !== params.actor &&
      role !== 'admin' &&
      role !== 'architect' &&
      !params.force
    ) {
      throw new Error(
        `Task ${task.id} is claimed by '${task.assignee}'. Only the assignee, admin/architect, or --force may release it.`,
      );
    }

    const nextStatus: TaskStatus = task.rigor === 'L2' ? 'ready' : 'open';
    appendEvent(db, paths.streamPath, config.syncMode, {
      type: 'task.released',
      taskId: task.id,
      actor: params.actor,
      role,
      payload: {
        status: nextStatus,
        previousAssignee: task.assignee,
        reason: params.reason ?? 'released',
      },
    });

    return getTaskById(db, task.id)!;
  });
}

export interface CancelTaskParams {
  taskId: string;
  actor: string;
  role?: Role;
  reason?: string;
  force?: boolean;
}

/**
 * Permanently cancels a draft/open/ready/active/escalated task so `lt wave` and `lt next`
 * stop dispatching it without destroying its audit history in `stream.jsonl`.
 */
export function cancelTask(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  params: CancelTaskParams,
): TaskRecord {
  return eventTransaction(db, { streamPath: paths.streamPath, syncMode: config.syncMode }, () => {
    const task = getTaskById(db, params.taskId);
    if (!task) throw new Error(`Task not found: ${params.taskId}`);

    if (task.status === 'cancelled') {
      return task;
    }

    if ((task.status === 'merged' || task.status === 'archived') && !params.force) {
      throw new Error(
        `Cannot cancel task ${task.id} in terminal status '${task.status}'. Pass --force to override.`,
      );
    }

    const role: Role = params.role ?? 'implementer';
    if (
      ACTIVE_STATUSES.has(task.status) &&
      task.assignee &&
      task.assignee !== params.actor &&
      role !== 'admin' &&
      role !== 'architect' &&
      !params.force
    ) {
      throw new Error(
        `Task ${task.id} is actively claimed by '${task.assignee}'. Only the assignee, admin/architect, or --force may cancel it.`,
      );
    }

    // Prevent cancelling active tasks as a shortcut to bypass Stop Gate after real code edits/commits
    if (ACTIVE_STATUSES.has(task.status) && paths.isGitRepo) {
      const cwd =
        task.worktreePath && fs.existsSync(task.worktreePath)
          ? task.worktreePath
          : paths.worktreeRoot;
      const headSha = getHeadSha(cwd);
      const committedFiles: string[] = [];
      if (task.baseSha && headSha !== 'UNBORN' && headSha !== task.baseSha) {
        const ahead = runGit(cwd, ['rev-list', '--count', `${task.baseSha}..HEAD`]);
        const aheadCount = ahead.ok ? Number.parseInt(ahead.stdout.trim(), 10) : 0;
        if (aheadCount > 0) {
          const diffRes = runGit(cwd, ['diff', '--name-only', `${task.baseSha}..HEAD`]);
          if (diffRes.ok) {
            for (const raw of diffRes.stdout.split(/\r?\n/)) {
              const f = raw.trim();
              if (f && !isHarnessHygieneExcludedPath(f)) committedFiles.push(f);
            }
          }
        }
      }
      const dirtyAll = isWorkingTreeClean(cwd).dirtyFiles.filter(
        (f) => !isHarnessHygieneExcludedPath(f),
      );
      const dirtyFiles =
        task.allowGlobs.length > 0
          ? dirtyAll.filter((f) => matchGlobList(f, task.allowGlobs))
          : dirtyAll;

      if (committedFiles.length > 0 || dirtyFiles.length > 0) {
        if (!params.force) {
          const parts: string[] = [];
          if (committedFiles.length > 0) {
            parts.push(
              `${committedFiles.length} committed file(s) since base ${task.baseSha!.slice(0, 8)}`,
            );
          }
          if (dirtyFiles.length > 0) {
            parts.push(`${dirtyFiles.length} uncommitted file(s)`);
          }
          throw new Error(
            `Refusing to cancel active task ${task.id} with real code changes (${parts.join(', ')}). Finish it via 'lt done ${task.id}' instead, or pass --force --reason "<why>" if you are genuinely discarding this work.`,
          );
        }
        if (!params.reason || !params.reason.trim()) {
          throw new Error(
            `Cancelling active task ${task.id} with real code changes requires an explicit --reason "<why>" alongside --force.`,
          );
        }
      }
    }

    appendEvent(db, paths.streamPath, config.syncMode, {
      type: 'task.cancelled',
      taskId: task.id,
      actor: params.actor,
      role,
      payload: {
        previousStatus: task.status,
        previousAssignee: task.assignee,
        reason: params.reason ?? 'cancelled',
      },
    });

    return getTaskById(db, task.id)!;
  });
}

/**
 * Silently renews an active task's claim TTL & heartbeat timestamp.
 * Throttled by default (only writes if heartbeat is missing or >60s old) so hot hooks stay <1ms.
 */
export function heartbeatTask(
  db: DatabaseSync,
  taskId: string,
  ttlSec = 1800,
  forceWrite = false,
  expectedLease?: string | null,
): boolean {
  const task = getTaskById(db, taskId);
  if (!task || !ACTIVE_STATUSES.has(task.status) || !task.assignee) {
    return false;
  }
  if (expectedLease !== undefined && task.leaseId !== expectedLease) return false;
  const nowMs = Date.now();
  if (!forceWrite && task.lastHeartbeatAt) {
    const lastMs = Date.parse(task.lastHeartbeatAt);
    if (Number.isFinite(lastMs) && nowMs - lastMs < 60_000) {
      return false;
    }
  }
  const nowStr = new Date(nowMs).toISOString();
  const expiresStr = new Date(nowMs + ttlSec * 1000).toISOString();
  return (
    db
      .prepare(
        'UPDATE tasks SET last_heartbeat_at = ?, claim_expires_at = ? WHERE id = ? AND lease_id IS ? AND status=? AND claim_expires_at IS ? AND claim_expires_at>?',
      )
      .run(
        nowStr,
        expiresStr,
        taskId,
        task.leaseId ?? null,
        task.status,
        task.claimExpiresAt,
        nowStr,
      ).changes === 1
  );
}

export interface StaleClaimInfo {
  taskId: string;
  title: string;
  status: TaskStatus;
  assignee: string | null;
  claimExpiresAt: string;
  overdueSec: number;
}

export function listStaleClaims(db: DatabaseSync, nowMs = Date.now()): StaleClaimInfo[] {
  const tasks = timedClaims(db, ACTIVE_STATUSES);
  const stale: StaleClaimInfo[] = [];
  for (const t of tasks) {
    if (!t.claimExpiresAt) continue;
    const expMs = Date.parse(t.claimExpiresAt);
    if (!Number.isFinite(expMs) || expMs > nowMs) continue;
    stale.push({
      taskId: t.id,
      title: t.title,
      status: t.status,
      assignee: t.assignee,
      claimExpiresAt: t.claimExpiresAt,
      overdueSec: Math.max(1, Math.round((nowMs - expMs) / 1000)),
    });
  }
  return stale;
}

export interface ReapStaleClaimsResult {
  dryRun: boolean;
  reaped: StaleClaimInfo[];
}

export function reapStaleClaims(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: { actor?: string; dryRun?: boolean; nowMs?: number } = {},
): ReapStaleClaimsResult {
  return eventTransaction(db, { streamPath: paths.streamPath, syncMode: config.syncMode }, () => {
    const stale = listStaleClaims(db, opts.nowMs ?? Date.now());
    if (opts.dryRun || stale.length === 0) {
      return { dryRun: Boolean(opts.dryRun), reaped: stale };
    }

    for (const s of stale) {
      releaseTask(db, paths, config, {
        taskId: s.taskId,
        actor: opts.actor ?? 'lattice-reaper',
        role: 'admin',
        reason: `stale claim expired (${s.overdueSec}s overdue, previous assignee: ${s.assignee ?? 'unknown'})`,
        force: true,
      });
    }
    return { dryRun: false, reaped: stale };
  });
}

export function completeStep(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  taskId: string,
  stepId: string,
  actor: string,
): TaskRecord {
  return eventTransaction(db, { streamPath: paths.streamPath, syncMode: config.syncMode }, () => {
    const task = getTaskById(db, taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status === 'draft') {
      throw new Error(
        `Cannot complete step on draft task ${task.id}. Validate & lock spec via 'lt spec ready ${task.id}' and claim first.`,
      );
    }
    if (task.rigor === 'L2' && !ACTIVE_STATUSES.has(task.status)) {
      throw new Error(
        `Cannot complete step on unclaimed L2 task ${task.id} (status: ${task.status}). Run 'lt task claim ${task.id}' first.`,
      );
    }
    const step = task.steps.find((s) => s.id === stepId);
    if (!step) throw new Error(`Step ${stepId} not found on task ${taskId}`);

    // Enforce sequential micro-step progression: earlier incomplete steps must be done first
    const idx = task.steps.findIndex((s) => s.id === stepId);
    const priorIncomplete = task.steps.slice(0, idx).find((s) => !s.done);
    if (priorIncomplete) {
      throw new Error(
        `Cannot complete ${stepId} before prior step ${priorIncomplete.id} ("${priorIncomplete.title}").`,
      );
    }

    const commitSha = paths.isGitRepo ? getHeadSha(paths.worktreeRoot) : undefined;
    const synced = syncStepDoneToChangeDoc(paths, taskId, stepId, task.specHash);
    try {
      appendEvent(db, paths.streamPath, config.syncMode, {
        type: 'task.step_done',
        taskId,
        actor,
        role: 'implementer',
        payload: { stepId, commitSha, ...(synced.newHash ? { specHash: synced.newHash } : {}) },
      });
    } catch (err) {
      if (synced.updated && synced.previousRaw !== undefined) {
        try {
          fs.writeFileSync(getChangeFilePath(paths, taskId), synced.previousRaw, 'utf8');
        } catch {
          // Preserve original error
        }
      }
      throw err;
    }

    return getTaskById(db, taskId)!;
  });
}

export function getNextStep(task: TaskRecord): TaskStep | null {
  return task.steps.find((s) => !s.done) ?? null;
}

export function transitionTask(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  taskId: string,
  targetStatus: TaskStatus,
  actor: string,
  role: Role,
): TaskRecord {
  const task = getTaskById(db, taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);

  TaskStatusSchema.parse(targetStatus);
  if (targetStatus === 'archived') {
    archiveTask(db, paths, config, taskId, actor, role === 'admin');
    return getTaskById(db, taskId)!;
  }
  if (task.rigor === 'L2' && ['done', 'merge_ready'].includes(targetStatus)) {
    throw new Error(`L2 task ${taskId} must pass review and verify before merge.`);
  }
  if (
    targetStatus === 'done' &&
    task.rigor === 'L1' &&
    !isAwaitingMerge({ ...task, status: 'done' }, getMergeTargetBranch(paths))
  ) {
    return submitTask(db, paths, config, { taskId, actor });
  }
  if (targetStatus === 'merged' && !isIntegrated(paths, task)) {
    throw new Error(`Cannot mark ${taskId} merged before its branch is integrated.`);
  }
  if (targetStatus === 'ready' && task.rigor === 'L2' && role !== 'architect' && role !== 'admin') {
    throw new Error(`Only architect or admin can mark L2 task ${taskId} as 'ready'.`);
  }
  if (targetStatus === 'merged' && task.rigor === 'L2' && task.status !== 'merge_ready') {
    throw new Error(
      `L2 task ${taskId} must reach 'merge_ready' (review + verify approved) before 'merged'. Current: ${task.status}`,
    );
  }

  // Manual transitions have no verified rebase result from the queue.
  if (targetStatus === 'merged' && task.rigor === 'L2') {
    const candidate = checkReviewVersion(db, paths, task);
    const issue = approvalIssue(db, task, {
      requireIndependentVerify: config.requireIndependentVerify,
      root: paths.mainRepoRoot,
      target: candidate,
      candidate,
    });
    if (issue) throw new Error(issue);
  }
  const headSha = paths.isGitRepo ? getHeadSha(paths.worktreeRoot) : undefined;
  appendEvent(db, paths.streamPath, config.syncMode, {
    type: 'task.transitioned',
    taskId,
    actor,
    role,
    payload: { status: targetStatus, headSha },
  });
  return getTaskById(db, taskId)!;
}

export interface SyncChangeSpecParams {
  taskId: string;
  actor: string;
  role?: Role;
  force?: boolean;
}

export interface SyncChangeSpecResult {
  task: TaskRecord;
  changed: boolean;
  previousHash: string | null;
  specHash: string;
}

/**
 * Parses edits made to `.lattice/specs/changes/<taskId>.md`, enforces RBAC anti-tamper
 * after claim, and atomically updates SQLite projection + `specHash` via `task.spec_updated`.
 */
export function syncChangeSpec(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  params: SyncChangeSpecParams,
): SyncChangeSpecResult {
  const task = getTaskById(db, params.taskId);
  if (!task) throw new Error(`Task not found: ${params.taskId}`);
  if (task.rigor === 'L0') {
    throw new Error(`L0 task ${task.id} has no change spec file to sync.`);
  }

  const role: Role = params.role ?? 'implementer';
  if (
    !DRAFT_EDITABLE_STATUSES.has(task.status) &&
    role !== 'architect' &&
    role !== 'admin' &&
    !params.force
  ) {
    throw new Error(
      `RBAC denied: cannot sync locked change spec for ${task.id} in status '${task.status}' as role '${role}'. Only architect or admin may amend a claimed/active spec.`,
    );
  }

  const changePath = getChangeFilePath(paths, task.id);
  const doc = readChangeDocument(changePath);
  if (!doc) {
    throw new Error(`Change spec file not found: ${changePath}`);
  }
  if (doc.frontmatter.id !== task.id) {
    throw new Error(
      `Change spec frontmatter id '${doc.frontmatter.id}' does not match taskId '${task.id}'.`,
    );
  }

  // Guard against introducing a dependency cycle via manual spec edits
  if (doc.frontmatter.dependsOn.length > 0) {
    const allTasks = listAllTasks(db);
    const simulated = allTasks.map((t) =>
      t.id === task.id ? { ...t, dependsOn: doc.frontmatter.dependsOn } : t,
    );
    const dagCheck = validateTaskDag(simulated);
    if (!dagCheck.valid) {
      const cycleStr = dagCheck.cycles.map((c) => c.join(' -> ')).join('; ');
      throw new Error(`Circular dependency detected in change spec '${task.id}': ${cycleStr}`);
    }
  }

  const previousHash = task.specHash;
  if (previousHash === doc.hash) {
    return {
      task,
      changed: false,
      previousHash,
      specHash: doc.hash,
    };
  }

  // Preserve completed step metadata when step IDs remain present
  const prevStepsById = new Map(task.steps.map((s) => [s.id, s]));
  const mergedSteps: TaskStep[] = doc.frontmatter.steps.map((s) => {
    const prev = prevStepsById.get(s.id);
    if (prev?.done) {
      return {
        ...s,
        done: true,
        completedAt: prev.completedAt,
        commitSha: prev.commitSha,
      };
    }
    return s;
  });

  appendEvent(db, paths.streamPath, config.syncMode, {
    type: 'task.spec_updated',
    taskId: task.id,
    actor: params.actor,
    role,
    payload: {
      title: doc.frontmatter.title,
      rigor: doc.frontmatter.rigor,
      domain: doc.frontmatter.domain ?? null,
      specHash: doc.hash,
      allowGlobs: doc.frontmatter.allow,
      denyGlobs: doc.frontmatter.deny,
      strictBoundary: doc.frontmatter.strictBoundary,
      allowRules: doc.frontmatter.allowRules,
      dependsOn: doc.frontmatter.dependsOn,
      steps: mergedSteps,
      acs: doc.frontmatter.acs,
      context: doc.frontmatter.context,
    },
  });

  return {
    task: getTaskById(db, task.id)!,
    changed: true,
    previousHash,
    specHash: doc.hash,
  };
}

export interface PromoteSpecResult {
  task: TaskRecord;
  sync: SyncChangeSpecResult;
  validation: SpecValidationResult;
}

/**
 * Atomic Spec Finalization Gate: syncs disk edits -> runs deterministic anti-laziness &
 * anti-hallucination spec validation -> locks & transitions task to `ready`.
 */
export function promoteChangeSpecToReady(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  params: { taskId: string; actor: string; role?: Role },
): PromoteSpecResult {
  const role: Role = params.role ?? 'architect';
  const existing = getTaskById(db, params.taskId);
  if (!existing) throw new Error(`Task not found: ${params.taskId}`);
  if (existing.rigor === 'L2' && role !== 'architect' && role !== 'admin') {
    throw new Error(`Only architect or admin can promote L2 spec ${params.taskId} to 'ready'.`);
  }

  const sync = syncChangeSpec(db, paths, config, {
    taskId: params.taskId,
    actor: params.actor,
    role,
  });

  const validation = validateChangeSpec(db, paths, params.taskId);
  if (!validation.passed) {
    const blocking = validation.issues
      .filter((i) => i.severity === 'block')
      .map((i) => `[${i.ruleId}] ${i.message}`)
      .join('; ');
    throw new Error(`Spec validation failed for ${params.taskId}: ${blocking}`);
  }

  const task = transitionTask(db, paths, config, params.taskId, 'ready', params.actor, role);
  return { task, sync, validation };
}

export function submitTask(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  params: {
    taskId: string;
    actor: string;
    directPush?: boolean;
    scoped?: boolean;
    leaseId?: string | null;
    deliveryEvidence?: Record<string, unknown>;
  },
): TaskRecord {
  return eventTransaction(db, { streamPath: paths.streamPath, syncMode: config.syncMode }, () => {
    const task = getTaskById(db, params.taskId);
    if (!task) throw new Error(`Task not found: ${params.taskId}`);

    if (params.leaseId !== undefined) assertLease(task, params.leaseId);
    if (task.status === 'draft') {
      throw new Error(
        `Cannot submit draft task ${task.id}. Validate & lock spec via 'lt spec ready ${task.id}' and claim first.`,
      );
    }
    if (task.rigor === 'L2' && !ACTIVE_STATUSES.has(task.status)) {
      throw new Error(
        `Cannot submit L2 task ${task.id} in status '${task.status}'. Claim and implement the task first ('lt task claim ${task.id}').`,
      );
    }
    if (task.status === 'rework') {
      throw new Error(
        `Cannot submit ${task.id} while in 'rework'. Fix audit findings and re-run 'lt gate ${task.id}' first.`,
      );
    }

    const incompleteStep = getNextStep(task);
    if (incompleteStep) {
      throw new Error(
        `Cannot submit ${task.id}: micro-step ${incompleteStep.id} ("${incompleteStep.title}") is not complete.`,
      );
    }

    const currentSha = paths.isGitRepo ? getHeadSha(paths.worktreeRoot) : 'NO_GIT';
    if (task.rigor !== 'L0') {
      if (!task.lastGatePassed || !task.lastGateSha) {
        throw new Error(
          `Cannot submit ${task.id}: deterministic gate has not passed yet. Run 'lt gate ${task.id}'.`,
        );
      }
      if (task.lastGateSha !== currentSha) {
        throw new Error(
          `Cannot submit ${task.id}: HEAD (${currentSha.slice(0, 8)}) changed after last passing gate (${task.lastGateSha.slice(0, 8)}). Re-run 'lt gate ${task.id}'.`,
        );
      }
      const [issue] = checkGateInputs(paths, task, {
        requireCleanTree: params.scoped ? false : config.gates.requireCleanTree,
      });
      if (issue) throw new Error(`Cannot submit ${task.id}: ${issue.message}`);
    }

    let nextStatus: TaskStatus;
    if (task.rigor === 'L0' || task.rigor === 'L1') {
      nextStatus = params.directPush ? 'audit_pending' : 'done';
    } else {
      nextStatus = params.directPush ? 'audit_pending' : 'reviewing';
    }

    appendEvent(db, paths.streamPath, config.syncMode, {
      type: 'task.submitted',
      taskId: task.id,
      actor: params.actor,
      role: 'implementer',
      payload: {
        status: nextStatus,
        headSha: currentSha,
        directPush: Boolean(params.directPush),
        deliveryEvidence: params.deliveryEvidence,
      },
    });

    return getTaskById(db, task.id)!;
  });
}

export interface RecordVerdictParams {
  automatic?: boolean;
  leaseId?: string | null;
  taskId: string;
  kind: 'review' | 'verify';
  decision: 'approve' | 'reject';
  actor: string;
  role: Role;
  modelFamily?: ModelFamily;
  summary?: string;
  findings?: VerdictFinding[];
}

export function recordVerdict(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  params: RecordVerdictParams,
): { task: TaskRecord; verdict: VerdictRecord; escalated: boolean } {
  return eventTransaction(db, { streamPath: paths.streamPath, syncMode: config.syncMode }, () => {
    const task = getTaskById(db, params.taskId);
    if (!task) throw new Error(`Task not found: ${params.taskId}`);

    if (params.leaseId !== undefined) assertLease(task, params.leaseId);
    const reviewer = db
      .prepare(
        "SELECT actor FROM verdicts WHERE task_id=? AND kind='review' ORDER BY rowid DESC LIMIT 1",
      )
      .get(task.id)?.actor;
    const independent =
      !params.automatic && params.actor !== task.lastImplementer && params.actor !== reviewer;
    if (
      params.kind === 'verify' &&
      params.decision === 'approve' &&
      config.requireIndependentVerify &&
      !independent
    )
      throw new Error('Independent verifier required for ' + task.id);
    // Strict RBAC role separation
    if (params.kind === 'review' && params.role !== 'reviewer' && params.role !== 'admin') {
      throw new Error(
        `RBAC denied: role '${params.role}' cannot submit a review verdict (requires 'reviewer').`,
      );
    }
    if (params.kind === 'verify' && params.role !== 'verifier' && params.role !== 'admin') {
      throw new Error(
        `RBAC denied: role '${params.role}' cannot submit a verify verdict (requires 'verifier').`,
      );
    }

    // Distinct actor & optional cross-model family adversarial check
    if (task.rigor === 'L2' || config.requireDistinctReviewer) {
      if (
        task.lastImplementer &&
        task.lastImplementer === params.actor &&
        params.role !== 'admin'
      ) {
        throw new Error(
          `Separation of duties violation: implementer '${params.actor}' cannot ${params.kind} their own task ${task.id}.`,
        );
      }
    }
    if (
      config.requireDistinctModelFamily &&
      task.lastImplementerModel &&
      params.modelFamily &&
      task.lastImplementerModel !== 'other' &&
      params.modelFamily !== 'other' &&
      task.lastImplementerModel === params.modelFamily &&
      params.role !== 'admin'
    ) {
      throw new Error(
        `Cross-model verification policy: task implemented by '${task.lastImplementerModel}' must be ${params.kind}ed by a distinct model family.`,
      );
    }

    // State-machine guard: never allow approving unsubmitted/draft/claimed/rework tasks or rejecting terminal/draft tasks
    if (task.status === 'draft' || task.status === 'merged' || task.status === 'archived') {
      throw new Error(
        `Cannot record ${params.kind} verdict on ${task.id} in status '${task.status}'.`,
      );
    }
    if (params.decision === 'approve') {
      const allowedReviewStatuses: Set<TaskStatus> =
        task.rigor === 'L2'
          ? new Set(['reviewing', 'audit_pending'])
          : new Set(['reviewing', 'audit_pending', 'done']);
      const allowedVerifyStatuses: Set<TaskStatus> =
        task.rigor === 'L2' && !task.directPush
          ? params.role === 'admin'
            ? new Set(['reviewing', 'verifying', 'audit_pending'])
            : new Set(['verifying'])
          : new Set(['verifying', 'audit_pending', 'done']);

      if (params.kind === 'review' && !allowedReviewStatuses.has(task.status)) {
        throw new Error(
          `Cannot approve review on ${task.id} while status is '${task.status}'. Pass 'lt gate ${task.id}' and 'lt submit ${task.id}' first.`,
        );
      }
      if (params.kind === 'verify' && !allowedVerifyStatuses.has(task.status)) {
        throw new Error(
          task.rigor === 'L2' && !task.directPush && task.status === 'reviewing'
            ? `Cannot verify ${task.id} while status is '${task.status}'. Review must approve first.`
            : `Cannot approve verify on ${task.id} while status is '${task.status}'. Submit and complete prior audit step first.`,
        );
      }
    } else if (params.kind === 'verify' && task.rigor === 'L2' && !task.directPush) {
      // Rejecting a verify still requires review approved first (except direct_push async audit or admin)
      if (task.status !== 'verifying' && params.role !== 'admin') {
        throw new Error(
          `Cannot verify ${task.id} while status is '${task.status}'. Review must approve first.`,
        );
      }
    }

    const findings = params.findings ?? [];
    if (params.decision === 'reject' && findings.length === 0) {
      throw new Error(
        'Reject verdict must include at least one structured finding with severity and reason.',
      );
    }

    const headSha =
      task.rigor === 'L2' && params.decision === 'approve'
        ? checkReviewVersion(db, paths, task)
        : (task.headSha ?? (paths.isGitRepo ? getHeadSha(paths.worktreeRoot) : 'NO_GIT'));
    const nextRejectCount = params.decision === 'reject' ? task.rejectCount + 1 : task.rejectCount;
    const escalated = params.decision === 'reject' && nextRejectCount >= config.maxRejectRounds;

    let nextStatus: TaskStatus;
    if (params.decision === 'reject') {
      nextStatus = escalated ? 'escalated' : 'rework';
    } else if (params.kind === 'review') {
      nextStatus = task.rigor === 'L2' ? 'verifying' : 'done';
    } else {
      nextStatus = task.rigor === 'L2' ? 'merge_ready' : 'done';
    }

    const verdict: VerdictRecord = {
      id: shortId('vrd'),
      verificationSource:
        params.kind === 'verify'
          ? independent
            ? 'independent'
            : params.automatic
              ? 'automatic'
              : 'legacy'
          : undefined,
      taskId: task.id,
      kind: params.kind,
      decision: params.decision,
      actor: params.actor,
      role: params.role,
      modelFamily: params.modelFamily ?? 'other',
      headSha,
      round: task.rejectCount + 1,
      summary: params.summary ?? '',
      findings,
      createdAt: nowIso(),
    };

    appendEvent(db, paths.streamPath, config.syncMode, {
      type: 'task.verdict',
      taskId: task.id,
      actor: params.actor,
      role: params.role,
      payload: { verdict, nextStatus },
    });

    // Auto-crystallize blocker/major rejection findings into Pitfall Vaccines so all future agents stay immunized
    if (params.decision === 'reject') {
      for (const f of findings) {
        if (f.severity !== 'blocker' && f.severity !== 'major') continue;
        const targetGlobs = f.file
          ? [f.file]
          : task.allowGlobs.length > 0
            ? task.allowGlobs
            : ['**/*'];
        const topicKey = `verdict:${f.rule ?? f.acId ?? f.severity}:${f.file ?? task.domain ?? 'repo'}`;
        saveLesson(db, paths, config, {
          actor: params.actor,
          topicKey,
          pathGlobs: targetGlobs,
          trigger: `${params.kind} reject (${f.severity}${f.rule ? ` ${f.rule}` : ''})`,
          rule: f.message,
          fixPattern: f.acId ? `Satisfy ${f.acId}` : '',
          scope: 'repo',
        });
      }
    }

    return { task: getTaskById(db, task.id)!, verdict, escalated };
  });
}

export function archiveTask(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  taskId: string,
  actor: string,
  force = false,
  fallbackDomain?: string | null,
) {
  const task = getTaskById(db, taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (
    !force &&
    task.status !== 'done' &&
    task.status !== 'merged' &&
    task.status !== 'merge_ready'
  ) {
    throw new Error(
      `Cannot archive ${taskId} in status '${task.status}'. Finish/merge first or pass --force.`,
    );
  }

  const issue =
    task.status === 'merge_ready' && paths.isGitRepo && task.branch
      ? approvalIssue(db, task, {
          requireIndependentVerify: config.requireIndependentVerify,
          root: paths.mainRepoRoot,
          target: getHeadSha(paths.mainRepoRoot),
          candidate: branchHead(paths.mainRepoRoot, task.branch),
        })
      : null;
  if (!force && issue) throw new Error(`${issue} Re-run gate, submit and review ${task.id}.`);
  const integrated = !issue && isIntegrated(paths, task);
  if (!force && !integrated)
    throw new Error(`Cannot archive ${taskId} before merge. Run 'lt merge-queue'.`);
  const latestGateRow = db
    .prepare(
      'SELECT id, head_sha, passed, report_json FROM gates WHERE task_id = ? ORDER BY created_at DESC LIMIT 1',
    )
    .get(task.id) as
    { id: string; head_sha: string | null; passed: number; report_json: string } | undefined;
  let gateDurationMs: number | undefined;
  let acResults:
    Array<{ acId: string; passed: boolean; mode: string; exitCode?: number }> | undefined;
  let touchedFiles: string[] | undefined;
  if (latestGateRow?.report_json) {
    try {
      const rep = JSON.parse(latestGateRow.report_json) as {
        durationMs?: number;
        acResults?: Array<{ acId: string; passed: boolean; mode: string; exitCode?: number }>;
        touchedFiles?: string[];
      };
      gateDurationMs = rep.durationMs;
      acResults = rep.acResults;
      touchedFiles = rep.touchedFiles;
    } catch {
      // ignore malformed gate report JSON
    }
  }
  const headSha =
    latestGateRow?.head_sha ??
    task.headSha ??
    (paths.isGitRepo ? getHeadSha(paths.worktreeRoot) : null);
  const archiveCwd =
    task.worktreePath && fs.existsSync(task.worktreePath) ? task.worktreePath : paths.worktreeRoot;
  const uncommittedAtArchive = paths.isGitRepo
    ? isWorkingTreeClean(archiveCwd).dirtyFiles.filter(
        (f) =>
          !isHarnessHygieneExcludedPath(f) &&
          (task.allowGlobs.length === 0 || matchGlobList(f, task.allowGlobs)),
      )
    : [];
  const filteredTouched = touchedFiles?.filter((f) => !isHarnessHygieneExcludedPath(f));
  const commitPending =
    uncommittedAtArchive.length > 0 ||
    (Boolean(task.baseSha) &&
      headSha === task.baseSha &&
      Boolean(filteredTouched && filteredTouched.length > 0));

  const specMerge = mergeAndArchiveChangeSpec(paths, task.id, fallbackDomain ?? task.domain, {
    archivedAt: nowIso(),
    commitSha: headSha,
    commitPending,
    gateId: latestGateRow?.id,
    gatePassed: latestGateRow ? Boolean(latestGateRow.passed) : undefined,
    gateDurationMs,
    acResults,
    touchedFiles: filteredTouched && filteredTouched.length > 0 ? filteredTouched : touchedFiles,
  });
  appendEvent(db, paths.streamPath, config.syncMode, {
    type: 'task.archived',
    taskId: task.id,
    actor,
    role: 'merger',
    payload: {
      integrated,
      mergedSpecPath: specMerge.mergedSpecPath,
      added: specMerge.addedCount,
      modified: specMerge.modifiedCount,
      removed: specMerge.removedCount,
    },
  });

  return { task: getTaskById(db, task.id)!, specMerge };
}

/**
 * Deterministic active-task resolution for hooks & CLI commands.
 * Priority: LATTICE_TASK_ID -> current worktree path -> current non-main branch -> actor's active task.
 * Returns null cleanly when no task is active (zero-harassment on casual main chats).
 */
export function resolveActiveTask(
  db: DatabaseSync,
  paths: RepoPaths,
  actor: string,
): TaskRecord | null {
  const envId = process.env.LATTICE_TASK_ID?.trim();
  if (envId) {
    return getTaskById(db, envId);
  }

  return selectActiveTask(db, ACTIVE_STATUSES, (locations) => {
    const root = path.resolve(paths.worktreeRoot);
    const byWorktree = locations.find(
      (t) => t.worktreePath && path.resolve(t.worktreePath) === root,
    );
    if (byWorktree) return byWorktree;
    const branch = paths.isGitRepo ? getCurrentBranch(root) : undefined;
    if (branch && !['main', 'master', 'unborn'].includes(branch)) {
      const byBranch = locations.find((t) => t.branch === branch);
      if (byBranch) return byBranch;
    }
    return locations.find((t) => t.assignee === actor);
  });
}

export function assertLease(task: TaskRecord, leaseId: string | null | undefined) {
  if (
    !leaseId ||
    task.leaseId !== leaseId ||
    !task.claimExpiresAt ||
    Date.parse(task.claimExpiresAt) <= Date.now()
  )
    throw new Error('Stale lease for ' + task.id);
}
