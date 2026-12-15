import type { DatabaseSync } from 'node:sqlite';
import { isHarnessScaffoldPath } from '../gates/boundary.js';
import type { TaskRecord, TaskStatus } from '../schema/index.js';
import { getTaskById, listAllTasks, tasksByIds } from '../store/index.js';
import {
  findUnignoredBuildArtifactPaths,
  getCurrentBranch,
  isWorkingTreeClean,
  runGit,
  type RepoPaths,
} from '../util/index.js';

export function getMergeTargetBranch(paths: RepoPaths): string | undefined {
  return paths.isGitRepo ? getCurrentBranch(paths.mainRepoRoot) : undefined;
}

export function isAwaitingMerge(
  task: { branch?: string | null; status?: TaskStatus },
  targetBranch?: string,
): boolean {
  if (!targetBranch || !task.branch || task.branch === targetBranch) return false;
  return task.status === 'done' || task.status === 'merge_ready';
}

type Dependency = { status?: TaskStatus; branch?: string | null; integrated?: boolean };
export function dependencySatisfied(task: Dependency | undefined, targetBranch?: string): boolean {
  if (!task) return false;
  if (task.status === 'archived')
    return task.integrated ?? (!targetBranch || !task.branch || task.branch === targetBranch);
  if (task.status === 'merged') return true;
  return task.status === 'done' && !isAwaitingMerge(task, targetBranch);
}

export function isIntegrated(paths: RepoPaths, task: TaskRecord): boolean {
  if (task.status === 'archived' && task.integrated !== undefined) return task.integrated;
  if (task.status === 'merged') return true;
  if (!['done', 'merge_ready', 'archived'].includes(task.status)) return false;
  const target = getMergeTargetBranch(paths);
  if (task.status === 'archived' && target && !task.headSha) return false;
  if (!target || !task.branch || task.branch === target) return true;
  const root = paths.mainRepoRoot;
  const ref = `refs/heads/${task.branch}`;
  const branch = runGit(root, ['rev-parse', '--verify', '--end-of-options', ref]);
  const sha = branch.ok ? branch.stdout : task.headSha;
  if (!sha || (!branch.ok && sha === task.baseSha)) return false;
  return runGit(root, ['merge-base', '--is-ancestor', sha, 'HEAD']).ok;
}

// Historic archive events have no integration flag. Resolve them against Git without rewriting the stream.
export function listWorkflowTasks(
  db: DatabaseSync,
  paths?: RepoPaths,
  ids?: readonly string[],
): TaskRecord[] {
  const tasks = ids ? tasksByIds(db, ids) : listAllTasks(db);
  if (!paths) return tasks;
  return tasks.map((t) =>
    t.status === 'archived' && t.integrated === undefined
      ? { ...t, integrated: isIntegrated(paths, t) }
      : t,
  );
}

export function isFinished(task: TaskRecord): boolean {
  return task.status === 'merge_ready' || (task.status === 'done' && task.rigor !== 'L2');
}

function orderTasksTopologically(tasks: TaskRecord[]): TaskRecord[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const visited = new Set<string>();
  const ordered: TaskRecord[] = [];

  const visit = (t: TaskRecord) => {
    if (visited.has(t.id)) return;
    visited.add(t.id);
    for (const depId of t.dependsOn) {
      const dep = byId.get(depId);
      if (dep) visit(dep);
    }
    ordered.push(t);
  };

  for (const t of [...tasks].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))) {
    visit(t);
  }
  return ordered;
}

export function listMergeableTasks(db: DatabaseSync, targetBranch: string): TaskRecord[] {
  const candidates = listAllTasks(db).filter(
    (t) => isFinished(t) && isAwaitingMerge(t, targetBranch),
  );
  return orderTasksTopologically(candidates);
}

export function dirtyCode(root: string): string[] {
  return isWorkingTreeClean(root).dirtyFiles.filter((file) => !isHarnessScaffoldPath(file));
}

export function checkMain(root: string, target: string): void {
  const current = getCurrentBranch(root);
  if (target !== current) {
    throw new Error(
      `Target branch '${target}' is not checked out in the main worktree (currently '${current}'). Check out the target before running the merge queue.`,
    );
  }
  const dirty = dirtyCode(root);
  if (!dirty.length) return;
  const artifacts = findUnignoredBuildArtifactPaths(dirty);
  const hint = artifacts.length
    ? ` (hint: add generated build/cache paths like '${artifacts.slice(0, 3).join("', '")}' to .gitignore)`
    : '';
  throw new Error(
    `Main working tree has uncommitted code changes (${dirty.slice(0, 5).join(', ')}). Commit or stash before running merge queue.${hint}`,
  );
}

export function selectMergeTasks(
  db: DatabaseSync,
  targetBranch: string,
  taskIds?: string[],
): TaskRecord[] {
  const selected = taskIds?.map((id) => {
    const task = getTaskById(db, id);
    if (!task) throw new Error(`Task not found: ${id}`);
    return task;
  });
  return selected?.length
    ? orderTasksTopologically(selected)
    : listMergeableTasks(db, targetBranch);
}
