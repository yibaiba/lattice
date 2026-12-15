import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isHarnessScaffoldPath } from '../gates/boundary.js';
import { runDeterministicGate } from '../gates/runner.js';
import type { GateReport, LatticeConfig, TaskRecord } from '../schema/index.js';
import { getTaskById, listAllTasks } from '../store/index.js';
import {
  findUnignoredBuildArtifactPaths,
  getCurrentBranch,
  getHeadSha,
  isWorkingTreeClean,
  resolveRepoPaths,
  runGit,
  type RepoPaths,
} from '../util/index.js';
import { cleanManagedWorktree } from '../workspace/worktree.js';
import { archiveTask, transitionTask } from './machine.js';
import { runCrossModelRelayAsync, type RelayTarget } from './relay.js';

export interface MergeQueueOptions {
  taskIds?: string[];
  actor?: string;
  targetBranch?: string;
  noFastForward?: boolean;
  skipGate?: boolean;
  cleanup?: boolean;
  resolveWith?: RelayTarget;
  resolveCommandOverride?: string;
  resolveTimeoutSec?: number;
  dryRun?: boolean;
}

export interface MergeQueueItemResult {
  taskId: string;
  title: string;
  branch: string;
  worktreePath: string | null;
  status: 'merged' | 'conflict' | 'gate_failed' | 'skipped' | 'error' | 'dry_run';
  mergedCommitSha?: string;
  conflictFiles?: string[];
  conflictResolved?: boolean;
  gateIssues?: number;
  detail: string;
}

export interface MergeQueueReport {
  targetBranch: string;
  dryRun: boolean;
  queued: number;
  mergedCount: number;
  failedCount: number;
  items: MergeQueueItemResult[];
}

function controlPlanePathsForWorktree(mainPaths: RepoPaths, wtPaths: RepoPaths): RepoPaths {
  return {
    ...wtPaths,
    latticeDir: mainPaths.latticeDir,
    specsDir: mainPaths.specsDir,
    changesDir: mainPaths.changesDir,
    streamPath: mainPaths.streamPath,
    stateDbPath: mainPaths.stateDbPath,
    localDir: mainPaths.localDir,
    localIdentityPath: mainPaths.localIdentityPath,
  };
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
    (t) =>
      (t.status === 'done' || t.status === 'merge_ready') &&
      Boolean(t.branch) &&
      t.branch !== targetBranch,
  );
  return orderTasksTopologically(candidates);
}

/**
 * Serial Anti-Regression Merge Queue (`lt merge-queue`):
 * Processes `done` / `merge_ready` branch tasks strictly one at a time onto the target branch:
 *   1. Rebase task worktree onto latest targetBranch (immediately `rebase --abort` on conflict)
 *   2. Re-run `runDeterministicGate` on the combined post-rebase tree (prevents integration regressions)
 *   3. Merge into targetBranch (`--ff-only` by default)
 *   4. Transition task to `merged`, merge/archive Change Spec, and clean up worktree & merged branch
 */
export function runMergeQueue(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: MergeQueueOptions = {},
): MergeQueueReport {
  if (!paths.isGitRepo) {
    throw new Error('Merge queue requires a git repository.');
  }

  const actor = opts.actor ?? 'lattice-merger';
  const cleanup = opts.cleanup ?? true;
  const targetBranch = opts.targetBranch ?? getCurrentBranch(paths.mainRepoRoot);

  // Protect main working tree from uncommitted user code changes (ignore Lattice & client harness dirs)
  if (!opts.dryRun) {
    const mainClean = isWorkingTreeClean(paths.mainRepoRoot);
    const nonLatticeDirty = mainClean.dirtyFiles.filter((f) => !isHarnessScaffoldPath(f));
    if (nonLatticeDirty.length > 0) {
      const artifactDirs = findUnignoredBuildArtifactPaths(nonLatticeDirty);
      const artifactHint =
        artifactDirs.length > 0
          ? ` (hint: add generated build/cache paths like '${artifactDirs.slice(0, 3).join("', '")}' to .gitignore)`
          : '';
      throw new Error(
        `Main working tree has uncommitted code changes (${nonLatticeDirty.slice(0, 5).join(', ')}). Commit or stash before running merge queue.${artifactHint}`,
      );
    }
  }

  let queue: TaskRecord[];
  if (opts.taskIds && opts.taskIds.length > 0) {
    const picked: TaskRecord[] = [];
    for (const id of opts.taskIds) {
      const t = getTaskById(db, id);
      if (!t) throw new Error(`Task not found: ${id}`);
      picked.push(t);
    }
    queue = orderTasksTopologically(picked);
  } else {
    queue = listMergeableTasks(db, targetBranch);
  }

  const items: MergeQueueItemResult[] = [];
  const failedIds = new Set<string>();

  for (const task of queue) {
    const branch = task.branch;
    if (!branch || branch === targetBranch) {
      items.push({
        taskId: task.id,
        title: task.title,
        branch: branch ?? targetBranch,
        worktreePath: task.worktreePath,
        status: 'skipped',
        detail: `Task has no distinct feature branch (branch=${branch ?? 'none'}).`,
      });
      continue;
    }

    // Skip downstream tasks whose upstream dependency failed in this queue run
    const failedDep = task.dependsOn.find((depId) => failedIds.has(depId));
    if (failedDep) {
      failedIds.add(task.id);
      items.push({
        taskId: task.id,
        title: task.title,
        branch,
        worktreePath: task.worktreePath,
        status: 'skipped',
        detail: `Skipped because upstream dependency '${failedDep}' failed in merge queue.`,
      });
      continue;
    }

    // Verify branch still exists
    const branchRef = runGit(paths.mainRepoRoot, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ]);
    if (!branchRef.ok) {
      failedIds.add(task.id);
      items.push({
        taskId: task.id,
        title: task.title,
        branch,
        worktreePath: task.worktreePath,
        status: 'error',
        detail: `Branch '${branch}' does not exist in git.`,
      });
      continue;
    }

    if (opts.dryRun) {
      items.push({
        taskId: task.id,
        title: task.title,
        branch,
        worktreePath: task.worktreePath,
        status: 'dry_run',
        detail: `Would rebase '${branch}' onto '${targetBranch}', re-run gate, and merge.`,
      });
      continue;
    }

    const hasLiveWorktree =
      Boolean(task.worktreePath) &&
      task.worktreePath !== paths.mainRepoRoot &&
      fs.existsSync(task.worktreePath!);

    const targetHeadBefore = getHeadSha(paths.mainRepoRoot);

    // Step 1: Rebase inside the isolated worktree (if present) so we test post-rebase integration
    if (hasLiveWorktree && task.worktreePath) {
      const wtClean = isWorkingTreeClean(task.worktreePath);
      const wtDirty = wtClean.dirtyFiles.filter((f) => !isHarnessScaffoldPath(f));
      if (wtDirty.length > 0) {
        failedIds.add(task.id);
        items.push({
          taskId: task.id,
          title: task.title,
          branch,
          worktreePath: task.worktreePath,
          status: 'error',
          detail: `Worktree has uncommitted changes (${wtDirty.slice(0, 4).join(', ')}).`,
        });
        continue;
      }

      const rebaseRes = runGit(task.worktreePath, ['rebase', targetBranch]);
      if (!rebaseRes.ok) {
        const conflictOut = runGit(task.worktreePath, ['diff', '--name-only', '--diff-filter=U']);
        const conflictFiles = conflictOut.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        // Always restore worktree to clean pre-rebase state!
        runGit(task.worktreePath, ['rebase', '--abort']);
        failedIds.add(task.id);
        if (conflictFiles.length === 0) {
          const reason = (rebaseRes.stderr || rebaseRes.stdout || 'unknown git rebase error')
            .trim()
            .replace(/\s+/g, ' ')
            .slice(0, 240);
          items.push({
            taskId: task.id,
            title: task.title,
            branch,
            worktreePath: task.worktreePath,
            status: 'error',
            detail: `Rebase onto '${targetBranch}' failed: ${reason}`,
          });
        } else {
          items.push({
            taskId: task.id,
            title: task.title,
            branch,
            worktreePath: task.worktreePath,
            status: 'conflict',
            conflictFiles,
            detail: `Rebase onto '${targetBranch}' conflicted in: ${conflictFiles.join(', ')}. Aborted cleanly.`,
          });
        }
        continue;
      }

      // Step 2: Re-run deterministic gate on the freshly rebased combined tree!
      if (!opts.skipGate && task.rigor !== 'L0') {
        const wtPaths = resolveRepoPaths(task.worktreePath);
        const gatePaths = controlPlanePathsForWorktree(paths, wtPaths);
        let gateRep: GateReport;
        try {
          gateRep = runDeterministicGate(db, gatePaths, config, {
            taskId: task.id,
            baseRef: targetHeadBefore,
            actor,
          });
        } catch (err) {
          failedIds.add(task.id);
          items.push({
            taskId: task.id,
            title: task.title,
            branch,
            worktreePath: task.worktreePath,
            status: 'error',
            detail: `Post-rebase gate threw error: ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }

        if (!gateRep.passed) {
          const blocking = gateRep.issues.filter((i) => i.severity === 'block');
          failedIds.add(task.id);
          items.push({
            taskId: task.id,
            title: task.title,
            branch,
            worktreePath: task.worktreePath,
            status: 'gate_failed',
            gateIssues: blocking.length,
            detail: `Post-rebase integration gate failed (${blocking.length} blocking issue(s)): ${blocking
              .slice(0, 2)
              .map((i) => `[${i.ruleId}] ${i.message}`)
              .join('; ')}`,
          });
          continue;
        }
      }
    }

    // Step 3: Merge branch into targetBranch on mainRepoRoot
    const mergeArgs = opts.noFastForward
      ? ['merge', '--no-ff', '-m', `merge(${task.id}): ${task.title}`, branch]
      : hasLiveWorktree
        ? ['merge', '--ff-only', branch]
        : ['merge', '--no-edit', branch];
    const mergeRes = runGit(paths.mainRepoRoot, mergeArgs);
    if (!mergeRes.ok) {
      // Abort any partial merge state cleanly
      runGit(paths.mainRepoRoot, ['merge', '--abort']);
      failedIds.add(task.id);
      items.push({
        taskId: task.id,
        title: task.title,
        branch,
        worktreePath: task.worktreePath,
        status: 'conflict',
        detail: `Git merge failed for '${branch}': ${mergeRes.stderr || mergeRes.stdout}`,
      });
      continue;
    }

    const mergedSha = getHeadSha(paths.mainRepoRoot);

    // Step 4: Mark merged, archive Change Spec into Living Spec, and clean worktree + branch
    transitionTask(db, paths, config, task.id, 'merged', actor, 'merger');
    if (task.rigor !== 'L0' && task.specPath) {
      try {
        archiveTask(db, paths, config, task.id, actor, true);
      } catch {
        // Non-fatal if spec already archived
      }
    }

    if (cleanup) {
      if (hasLiveWorktree && task.worktreePath) {
        cleanManagedWorktree(db, paths, task.worktreePath, true);
      }
      // Safe delete of merged branch (non-fatal if another ref holds it)
      runGit(paths.mainRepoRoot, ['branch', '-d', branch]);
    }

    items.push({
      taskId: task.id,
      title: task.title,
      branch,
      worktreePath: task.worktreePath,
      status: 'merged',
      mergedCommitSha: mergedSha,
      detail: `Merged '${branch}' into '${targetBranch}' at ${mergedSha.slice(0, 8)}`,
    });
  }

  return {
    targetBranch,
    dryRun: Boolean(opts.dryRun),
    queued: queue.length,
    mergedCount: items.filter((i) => i.status === 'merged').length,
    failedCount: items.filter(
      (i) => i.status === 'conflict' || i.status === 'gate_failed' || i.status === 'error',
    ).length,
    items,
  };
}

const CONFLICT_MARKER_RE = /^(?:<{7}|={7}|>{7})(?:\s|$)/m;

function hasRemainingConflictMarkers(worktreeRoot: string, files: string[]): boolean {
  for (const rel of files) {
    const abs = path.join(worktreeRoot, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      if (CONFLICT_MARKER_RE.test(fs.readFileSync(abs, 'utf8'))) return true;
    } catch {
      return true;
    }
  }
  const chk = runGit(worktreeRoot, ['diff', '--check']);
  return !chk.ok && /conflict/i.test(chk.stdout + chk.stderr);
}

/**
 * Async Smart Merge Queue (`lt merge-queue --resolve-with <client>`):
 * Identical to `runMergeQueue`, plus optional AI-assisted rebase conflict resolution inside
 * the isolated task worktree (never mutating the main repo staging index), verified for zero
 * conflict markers and gated by `runDeterministicGate` before merging.
 */
export async function runMergeQueueAsync(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: MergeQueueOptions = {},
): Promise<MergeQueueReport> {
  const resolveWith = opts.resolveWith ?? (opts.resolveCommandOverride ? 'claude' : undefined);
  if (!resolveWith) {
    return runMergeQueue(db, paths, config, opts);
  }
  if (!paths.isGitRepo) {
    throw new Error('Merge queue requires a git repository.');
  }

  const actor = opts.actor ?? 'lattice-merger';
  const cleanup = opts.cleanup ?? true;
  const targetBranch = opts.targetBranch ?? getCurrentBranch(paths.mainRepoRoot);

  if (!opts.dryRun) {
    const mainClean = isWorkingTreeClean(paths.mainRepoRoot);
    const nonLatticeDirty = mainClean.dirtyFiles.filter((f) => !isHarnessScaffoldPath(f));
    if (nonLatticeDirty.length > 0) {
      throw new Error(
        `Main working tree has uncommitted code changes (${nonLatticeDirty.slice(0, 5).join(', ')}). Commit or stash before running merge queue.`,
      );
    }
  }

  let queue: TaskRecord[];
  if (opts.taskIds && opts.taskIds.length > 0) {
    const picked: TaskRecord[] = [];
    for (const id of opts.taskIds) {
      const t = getTaskById(db, id);
      if (!t) throw new Error(`Task not found: ${id}`);
      picked.push(t);
    }
    queue = orderTasksTopologically(picked);
  } else {
    queue = listMergeableTasks(db, targetBranch);
  }

  const items: MergeQueueItemResult[] = [];
  const failedIds = new Set<string>();

  for (const task of queue) {
    const branch = task.branch;
    if (!branch || branch === targetBranch) {
      items.push({
        taskId: task.id,
        title: task.title,
        branch: branch ?? targetBranch,
        worktreePath: task.worktreePath,
        status: 'skipped',
        detail: `Task has no distinct feature branch (branch=${branch ?? 'none'}).`,
      });
      continue;
    }

    const failedDep = task.dependsOn.find((depId) => failedIds.has(depId));
    if (failedDep) {
      failedIds.add(task.id);
      items.push({
        taskId: task.id,
        title: task.title,
        branch,
        worktreePath: task.worktreePath,
        status: 'skipped',
        detail: `Skipped because upstream dependency '${failedDep}' failed in merge queue.`,
      });
      continue;
    }

    const branchRef = runGit(paths.mainRepoRoot, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ]);
    if (!branchRef.ok) {
      failedIds.add(task.id);
      items.push({
        taskId: task.id,
        title: task.title,
        branch,
        worktreePath: task.worktreePath,
        status: 'error',
        detail: `Branch '${branch}' does not exist in git.`,
      });
      continue;
    }

    if (opts.dryRun) {
      items.push({
        taskId: task.id,
        title: task.title,
        branch,
        worktreePath: task.worktreePath,
        status: 'dry_run',
        detail: `Would rebase '${branch}' onto '${targetBranch}' (conflict resolver: ${resolveWith}), re-run gate, and merge.`,
      });
      continue;
    }

    const hasLiveWorktree =
      Boolean(task.worktreePath) &&
      task.worktreePath !== paths.mainRepoRoot &&
      fs.existsSync(task.worktreePath!);
    const targetHeadBefore = getHeadSha(paths.mainRepoRoot);
    let conflictResolved = false;

    if (hasLiveWorktree && task.worktreePath) {
      const wtClean = isWorkingTreeClean(task.worktreePath);
      const wtDirty = wtClean.dirtyFiles.filter((f) => !isHarnessScaffoldPath(f));
      if (wtDirty.length > 0) {
        failedIds.add(task.id);
        items.push({
          taskId: task.id,
          title: task.title,
          branch,
          worktreePath: task.worktreePath,
          status: 'error',
          detail: `Worktree has uncommitted changes (${wtDirty.slice(0, 4).join(', ')}).`,
        });
        continue;
      }

      const rebaseRes = runGit(task.worktreePath, ['rebase', targetBranch]);
      if (!rebaseRes.ok) {
        const conflictOut = runGit(task.worktreePath, ['diff', '--name-only', '--diff-filter=U']);
        const conflictFiles = conflictOut.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);

        // Attempt isolated AI conflict resolution inside task worktree
        let resolvedOk = false;
        if (conflictFiles.length > 0) {
          try {
            const relRes = await runCrossModelRelayAsync(db, paths, config, {
              taskId: task.id,
              target: resolveWith,
              mode: 'resolve_conflict',
              phase: 'resolve_conflict',
              actor: `${actor}-resolver`,
              timeoutSec: opts.resolveTimeoutSec ?? 120,
              commandOverride: opts.resolveCommandOverride,
              cwdOverride: task.worktreePath,
              conflictContext: { targetBranch, conflictFiles },
            });
            if (
              relRes.exitCode === 0 &&
              !hasRemainingConflictMarkers(task.worktreePath, conflictFiles)
            ) {
              // Stage both resolved conflict files and any companion tracked edits (e.g. updated tests)
              const addTracked = runGit(task.worktreePath, ['add', '-u']);
              const addRes = addTracked.ok
                ? runGit(task.worktreePath, ['add', '--', ...conflictFiles])
                : addTracked;
              const contRes = addRes.ok
                ? runGit(task.worktreePath, ['rebase', '--continue'], { GIT_EDITOR: 'true' })
                : addRes;
              if (contRes.ok) {
                resolvedOk = true;
                conflictResolved = true;
              }
            }
          } catch {
            resolvedOk = false;
          }
        }

        if (!resolvedOk) {
          runGit(task.worktreePath, ['rebase', '--abort']);
          failedIds.add(task.id);
          if (conflictFiles.length === 0) {
            const reason = (rebaseRes.stderr || rebaseRes.stdout || 'unknown git rebase error')
              .trim()
              .replace(/\s+/g, ' ')
              .slice(0, 240);
            items.push({
              taskId: task.id,
              title: task.title,
              branch,
              worktreePath: task.worktreePath,
              status: 'error',
              conflictResolved: false,
              detail: `Rebase onto '${targetBranch}' failed: ${reason}`,
            });
          } else {
            items.push({
              taskId: task.id,
              title: task.title,
              branch,
              worktreePath: task.worktreePath,
              status: 'conflict',
              conflictFiles,
              conflictResolved: false,
              detail: `Rebase onto '${targetBranch}' conflicted in ${conflictFiles.join(', ')} and auto-resolver (${resolveWith}) could not cleanly resolve. Aborted safely.`,
            });
          }
          continue;
        }
      }

      // Mandatory post-rebase deterministic gate
      if (!opts.skipGate && task.rigor !== 'L0') {
        const wtPaths = resolveRepoPaths(task.worktreePath);
        const gatePaths = controlPlanePathsForWorktree(paths, wtPaths);
        let gateRep: GateReport;
        try {
          gateRep = runDeterministicGate(db, gatePaths, config, {
            taskId: task.id,
            baseRef: targetHeadBefore,
            actor,
          });
        } catch (err) {
          failedIds.add(task.id);
          items.push({
            taskId: task.id,
            title: task.title,
            branch,
            worktreePath: task.worktreePath,
            status: 'error',
            conflictResolved,
            detail: `Post-rebase gate threw error: ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }

        if (!gateRep.passed) {
          const blocking = gateRep.issues.filter((i) => i.severity === 'block');
          failedIds.add(task.id);
          items.push({
            taskId: task.id,
            title: task.title,
            branch,
            worktreePath: task.worktreePath,
            status: 'gate_failed',
            conflictResolved,
            gateIssues: blocking.length,
            detail: `Post-rebase integration gate failed (${blocking.length} blocking issue(s)): ${blocking
              .slice(0, 2)
              .map((i) => `[${i.ruleId}] ${i.message}`)
              .join('; ')}`,
          });
          continue;
        }
      }
    }

    const mergeArgs = opts.noFastForward
      ? ['merge', '--no-ff', '-m', `merge(${task.id}): ${task.title}`, branch]
      : hasLiveWorktree
        ? ['merge', '--ff-only', branch]
        : ['merge', '--no-edit', branch];
    const mergeRes = runGit(paths.mainRepoRoot, mergeArgs);
    if (!mergeRes.ok) {
      runGit(paths.mainRepoRoot, ['merge', '--abort']);
      failedIds.add(task.id);
      items.push({
        taskId: task.id,
        title: task.title,
        branch,
        worktreePath: task.worktreePath,
        status: 'conflict',
        conflictResolved,
        detail: `Git merge failed for '${branch}': ${mergeRes.stderr || mergeRes.stdout}`,
      });
      continue;
    }

    const mergedSha = getHeadSha(paths.mainRepoRoot);
    transitionTask(db, paths, config, task.id, 'merged', actor, 'merger');
    if (task.rigor !== 'L0' && task.specPath) {
      try {
        archiveTask(db, paths, config, task.id, actor, true);
      } catch {
        // Non-fatal
      }
    }

    if (cleanup) {
      if (hasLiveWorktree && task.worktreePath) {
        cleanManagedWorktree(db, paths, task.worktreePath, true);
      }
      runGit(paths.mainRepoRoot, ['branch', '-d', branch]);
    }

    items.push({
      taskId: task.id,
      title: task.title,
      branch,
      worktreePath: task.worktreePath,
      status: 'merged',
      mergedCommitSha: mergedSha,
      conflictResolved,
      detail: `Merged '${branch}' into '${targetBranch}' at ${mergedSha.slice(0, 8)}${conflictResolved ? ' (conflict auto-resolved & gated)' : ''}`,
    });
  }

  return {
    targetBranch,
    dryRun: Boolean(opts.dryRun),
    queued: queue.length,
    mergedCount: items.filter((i) => i.status === 'merged').length,
    failedCount: items.filter(
      (i) => i.status === 'conflict' || i.status === 'gate_failed' || i.status === 'error',
    ).length,
    items,
  };
}
