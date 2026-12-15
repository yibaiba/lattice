import type { TaskRecord, TaskStatus } from '../schema/index.js';
import { globsMightOverlap } from '../util/index.js';
import { dependencySatisfied, isAwaitingMerge } from './merge-plan.js';

const EXCLUDED_FROM_QUEUE_STATUSES = new Set<TaskStatus>([
  'done',
  'merged',
  'archived',
  'cancelled',
]);

export interface DagNodeLike {
  id: string;
  title: string;
  rigor?: string;
  status?: TaskStatus;
  branch?: string | null;
  integrated?: boolean;
  dependsOn: string[];
  allowGlobs: string[];
}

export interface DagValidationResult {
  valid: boolean;
  /** Cycle paths such as ['T1', 'T2', 'T1'] */
  cycles: string[][];
  /** Missing dependency references */
  missingDeps: Array<{ taskId: string; missingDepId: string }>;
}

/**
 * Validates that a set of tasks forms a strict acyclic DAG (no dependency deadlocks)
 * and surfaces any dangling dependency references.
 */
export function validateTaskDag(nodes: DagNodeLike[]): DagValidationResult {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const missingDeps: Array<{ taskId: string; missingDepId: string }> = [];

  for (const n of nodes) {
    for (const depId of n.dependsOn) {
      if (depId === n.id) {
        return {
          valid: false,
          cycles: [[n.id, n.id]],
          missingDeps,
        };
      }
      if (!byId.has(depId)) {
        missingDeps.push({ taskId: n.id, missingDepId: depId });
      }
    }
  }

  // Three-color DFS cycle detection: 0=unvisited, 1=visiting, 2=visited
  const color = new Map<string, number>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const dfs = (id: string) => {
    color.set(id, 1);
    stack.push(id);
    const node = byId.get(id);
    if (node) {
      for (const depId of node.dependsOn) {
        if (!byId.has(depId)) continue;
        const c = color.get(depId) ?? 0;
        if (c === 1) {
          const idx = stack.indexOf(depId);
          if (idx >= 0) {
            cycles.push([...stack.slice(idx), depId]);
          }
        } else if (c === 0) {
          dfs(depId);
        }
      }
    }
    stack.pop();
    color.set(id, 2);
  };

  for (const n of nodes) {
    if ((color.get(n.id) ?? 0) === 0) {
      dfs(n.id);
    }
  }

  return {
    valid: cycles.length === 0,
    cycles,
    missingDeps,
  };
}

export interface WaveTaskEntry {
  id: string;
  title: string;
  rigor: string;
  status: string;
  dependsOn: string[];
  allowGlobs: string[];
  runnableNow: boolean;
  deferredByConflictWith: string[];
}

export interface ExecutionWave {
  waveIndex: number;
  tasks: WaveTaskEntry[];
  /** Number of tasks deferred from an earlier layer due to overlapping allowGlobs */
  conflictDeferrals: number;
}

export interface ExecutionWavePlan {
  valid: boolean;
  cycles: string[][];
  waves: ExecutionWave[];
  unscheduled: Array<{ id: string; reason: string }>;
  totalPending: number;
  awaitingMerge?: string[];
}

export interface WavePlanOptions {
  includeDraft?: boolean;
  maxConcurrency?: number;
  /** Workers start from this branch, so completed work on other branches is not available yet. */
  targetBranch?: string;
}

function tasksHaveFileConflict(a: DagNodeLike, b: DagNodeLike): boolean {
  if (a.allowGlobs.length === 0 || b.allowGlobs.length === 0) return false;
  return globsMightOverlap(a.allowGlobs, b.allowGlobs);
}

/**
 * Conflict-Aware Wave Planner:
 * 1. Filters to incomplete tasks (status not in done/merged/archived).
 * 2. Topologically schedules tasks whose dependencies are satisfied by completed tasks or earlier waves.
 * 3. Within each topological frontier, partitions tasks via greedy conflict-graph coloring on
 *    `allowGlobs` (`globsMightOverlap`) so every task inside a single wave can safely run in parallel
 *    across isolated Git worktrees without stepping on each other's files.
 */
export function computeExecutionWaves(
  allTasks: Array<TaskRecord | DagNodeLike>,
  opts: WavePlanOptions = {},
): ExecutionWavePlan {
  const includeDraft = opts.includeDraft ?? true;
  const maxConcurrency = opts.maxConcurrency ?? Number.POSITIVE_INFINITY;

  const normalized: Array<DagNodeLike & { status: TaskStatus; rigor: string }> = allTasks.map(
    (t) => ({
      id: t.id,
      title: t.title,
      rigor: t.rigor ?? 'L1',
      status: t.status ?? 'open',
      dependsOn: t.dependsOn ?? [],
      allowGlobs: t.allowGlobs ?? [],
    }),
  );

  const dagCheck = validateTaskDag(normalized);
  if (!dagCheck.valid) {
    return {
      valid: false,
      cycles: dagCheck.cycles,
      waves: [],
      unscheduled: normalized
        .filter((t) => !EXCLUDED_FROM_QUEUE_STATUSES.has(t.status))
        .map((t) => ({ id: t.id, reason: 'DAG contains dependency cycle' })),
      totalPending: normalized.filter((t) => !EXCLUDED_FROM_QUEUE_STATUSES.has(t.status)).length,
    };
  }

  const awaitingMerge = new Set(
    allTasks.filter((t) => isAwaitingMerge(t, opts.targetBranch)).map((t) => t.id),
  );
  const completed = new Set<string>(
    allTasks.filter((t) => dependencySatisfied(t, opts.targetBranch)).map((t) => t.id),
  );
  const cancelledIds = new Set<string>(
    normalized.filter((t) => t.status === 'cancelled').map((t) => t.id),
  );

  const pending = normalized.filter((t) => {
    if (EXCLUDED_FROM_QUEUE_STATUSES.has(t.status) || awaitingMerge.has(t.id)) return false;
    if (!includeDraft && t.status === 'draft') return false;
    return true;
  });

  const reservations = pending.filter((t) =>
    ['claimed', 'in_progress', 'rework', 'gated'].includes(t.status),
  );
  const runnableIds = new Set(
    pending
      .filter(
        (t) =>
          (t.status === 'open' || t.status === 'ready') &&
          t.dependsOn.every((id) => completed.has(id)) &&
          !reservations.some((active) => tasksHaveFileConflict(t, active)),
      )
      .map((t) => t.id),
  );
  const remaining = new Map(pending.map((t) => [t.id, t]));
  const scheduled = new Set<string>(completed);
  const waves: ExecutionWave[] = [];
  const unscheduled: Array<{ id: string; reason: string }> = [];

  // Precompute reverse adjacency & downstream critical-path depth so bottleneck tasks
  // that unlock downstream work win earlier waves over leaf tasks when allowGlobs overlap
  const dependents = new Map<string, string[]>();
  for (const t of pending) {
    for (const depId of t.dependsOn) {
      if (!remaining.has(depId)) continue;
      const list = dependents.get(depId) ?? [];
      list.push(t.id);
      dependents.set(depId, list);
    }
  }
  const criticalDepthMemo = new Map<string, number>();
  const getCriticalDepth = (id: string): number => {
    const cached = criticalDepthMemo.get(id);
    if (cached !== undefined) return cached;
    const children = dependents.get(id) ?? [];
    const depth =
      children.length === 0 ? 0 : 1 + Math.max(...children.map((cid) => getCriticalDepth(cid)));
    criticalDepthMemo.set(id, depth);
    return depth;
  };

  // Track which tasks were deferred by conflict from a previous frontier
  const deferredReasons = new Map<string, Set<string>>();

  let waveIndex = 1;
  while (remaining.size > 0) {
    // Collect all remaining tasks whose dependencies are satisfied, prioritized by critical path
    const frontier = [...remaining.values()]
      .filter((t) => t.dependsOn.every((depId) => scheduled.has(depId)))
      .sort((a, b) => {
        // Keep the forecast for later waves, but never displace runnable work in the first.
        if (waveIndex === 1) {
          const priority = Number(runnableIds.has(b.id)) - Number(runnableIds.has(a.id));
          if (priority) return priority;
        }
        const depthDiff = getCriticalDepth(b.id) - getCriticalDepth(a.id);
        if (depthDiff !== 0) return depthDiff;
        const fanDiff = (dependents.get(b.id)?.length ?? 0) - (dependents.get(a.id)?.length ?? 0);
        if (fanDiff !== 0) return fanDiff;
        return a.id.localeCompare(b.id);
      });

    if (frontier.length === 0) {
      for (const stuck of remaining.values()) {
        const blocking = stuck.dependsOn.filter((d) => !scheduled.has(d));
        const waiting = blocking.filter((id) => awaitingMerge.has(id));
        if (waiting.length) {
          unscheduled.push({
            id: stuck.id,
            reason: `Waiting for ${waiting.join(', ')} to merge into '${opts.targetBranch}'.`,
          });
          continue;
        }
        const cancelledBlockers = blocking.filter((d) => cancelledIds.has(d));
        unscheduled.push({
          id: stuck.id,
          reason:
            cancelledBlockers.length > 0
              ? `Blocked by cancelled dependencies: ${cancelledBlockers.join(', ')}`
              : blocking.length > 0
                ? `Blocked by unscheduled/missing dependencies: ${blocking.join(', ')}`
                : `Not eligible in current status (${stuck.status})`,
        });
      }
      break;
    }

    // Greedy conflict-free batch selection (respecting file-scope overlaps and optional concurrency cap)
    const chosen: Array<DagNodeLike & { status: TaskStatus; rigor: string }> = [];
    let deferralsInWave = 0;

    for (const candidate of frontier) {
      if (chosen.length >= maxConcurrency) {
        continue;
      }
      const conflicts = chosen.filter((c) => tasksHaveFileConflict(c, candidate));
      if (conflicts.length > 0) {
        deferralsInWave += 1;
        let reasons = deferredReasons.get(candidate.id);
        if (!reasons) {
          reasons = new Set<string>();
          deferredReasons.set(candidate.id, reasons);
        }
        for (const c of conflicts) reasons.add(c.id);
        continue;
      }
      chosen.push(candidate);
    }

    // Guarantee forward progress even if concurrency <= 0 wasn't passed
    if (chosen.length === 0 && frontier.length > 0) {
      chosen.push(frontier[0]!);
    }

    const entries: WaveTaskEntry[] = chosen.map((t) => ({
      id: t.id,
      title: t.title,
      rigor: t.rigor,
      status: t.status,
      dependsOn: t.dependsOn,
      allowGlobs: t.allowGlobs,
      runnableNow: waveIndex === 1 && runnableIds.has(t.id),
      deferredByConflictWith: [...(deferredReasons.get(t.id) ?? [])],
    }));

    waves.push({
      waveIndex,
      tasks: entries,
      conflictDeferrals: deferralsInWave,
    });

    for (const t of chosen) {
      remaining.delete(t.id);
      scheduled.add(t.id);
    }
    waveIndex += 1;
  }

  return {
    valid: true,
    cycles: [],
    waves,
    unscheduled,
    totalPending: pending.length,
    ...(awaitingMerge.size ? { awaitingMerge: [...awaitingMerge] } : {}),
  };
}
