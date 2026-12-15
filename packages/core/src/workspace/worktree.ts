import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LatticeConfig, Role } from '../schema/index.js';
import { appendEvent, getTaskById, listAllTasks } from '../store/index.js';
import {
  findUnignoredBuildArtifactPaths,
  getCurrentBranch,
  isWorkingTreeClean,
  matchGlobList,
  nowIso,
  runGit,
  type RepoPaths,
} from '../util/index.js';

export interface WorktreeRecord {
  path: string;
  taskId: string;
  role: string;
  branch: string;
  actor: string;
  createdAt: string;
  exists: boolean;
}

export function createManagedWorktree(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: {
    taskId: string;
    role?: Role;
    actor: string;
    branch?: string;
    baseRef?: string;
  },
): WorktreeRecord {
  if (!paths.isGitRepo) {
    throw new Error('Cannot create git worktree outside a git repository.');
  }
  const role = opts.role ?? 'implementer';
  const task = getTaskById(db, opts.taskId);
  const safeTask = opts.taskId.replace(/[^a-zA-Z0-9._-]/g, '-');
  const mainCurrentBranch = getCurrentBranch(paths.mainRepoRoot);
  const reusableTaskBranch =
    task?.branch &&
    task.branch !== 'HEAD' &&
    task.branch !== 'unborn' &&
    (role !== 'implementer' ||
      (task.branch !== mainCurrentBranch && task.branch !== 'main' && task.branch !== 'master'))
      ? task.branch
      : null;
  const branch = opts.branch ?? reusableTaskBranch ?? `feat/${safeTask}`;
  const baseRef = opts.baseRef ?? 'HEAD';

  const wtBaseDir = path.isAbsolute(config.worktreeDir)
    ? config.worktreeDir
    : path.resolve(paths.mainRepoRoot, config.worktreeDir);
  fs.mkdirSync(wtBaseDir, { recursive: true });

  const wtPath = path.join(wtBaseDir, `${safeTask}-${role}`);
  if (fs.existsSync(wtPath)) {
    throw new Error(`Worktree directory already exists: ${wtPath}`);
  }

  // Check if branch exists already
  const branchCheck = runGit(paths.mainRepoRoot, [
    'show-ref',
    '--verify',
    '--quiet',
    `refs/heads/${branch}`,
  ]);
  const args =
    role === 'reviewer' || role === 'verifier'
      ? ['worktree', 'add', '--detach', wtPath, branchCheck.ok ? branch : baseRef]
      : branchCheck.ok
        ? ['worktree', 'add', wtPath, branch]
        : ['worktree', 'add', '-b', branch, wtPath, baseRef];

  const res = runGit(paths.mainRepoRoot, args);
  if (!res.ok) {
    throw new Error(`git worktree add failed: ${res.stderr || res.stdout}`);
  }

  const realWtPath = fs.realpathSync(wtPath);

  // Run optional configured worktreeSetup hooks
  for (const cmd of config.worktreeSetup) {
    const setupRes = spawnSync(cmd, {
      cwd: realWtPath,
      shell: true,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        LATTICE_MAIN_REPO: paths.mainRepoRoot,
        LATTICE_WORKTREE: realWtPath,
        LATTICE_TASK_ID: opts.taskId,
        LATTICE_ROLE: role,
      },
    });
    if (setupRes.status !== 0) {
      throw new Error(
        `worktreeSetup command failed (${cmd}): ${setupRes.stderr || setupRes.stdout}`,
      );
    }
  }

  const createdAt = nowIso();
  db.prepare(
    `INSERT OR REPLACE INTO worktrees(path, task_id, role, branch, actor, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(realWtPath, opts.taskId, role, branch, opts.actor, createdAt);

  if (task && role === 'implementer') {
    appendEvent(db, paths.streamPath, config.syncMode, {
      type: 'task.worktree_bound',
      taskId: task.id,
      actor: opts.actor,
      role,
      payload: {
        worktreePath: realWtPath,
        branch,
      },
    });
  }

  return {
    path: realWtPath,
    taskId: opts.taskId,
    role,
    branch,
    actor: opts.actor,
    createdAt,
    exists: true,
  };
}

export function listManagedWorktrees(db: DatabaseSync): WorktreeRecord[] {
  const rows = db.prepare('SELECT * FROM worktrees ORDER BY created_at DESC').all() as Array<
    Record<string, unknown>
  >;
  return rows.map((r) => {
    const p = String(r.path);
    return {
      path: p,
      taskId: String(r.task_id),
      role: String(r.role),
      branch: String(r.branch),
      actor: String(r.actor),
      createdAt: String(r.created_at),
      exists: fs.existsSync(p),
    };
  });
}

export function cleanManagedWorktree(
  db: DatabaseSync,
  paths: RepoPaths,
  target: string,
  force = false,
): { removed: string[]; skipped: string[] } {
  const all = listManagedWorktrees(db);
  const matches = all.filter(
    (w) => w.path === target || w.taskId === target || path.basename(w.path) === target,
  );
  const removed: string[] = [];
  const skipped: string[] = [];

  for (const wt of matches) {
    if (wt.exists && !force) {
      const clean = isWorkingTreeClean(wt.path);
      if (!clean.clean) {
        skipped.push(`${wt.path} (dirty: ${clean.dirtyFiles.slice(0, 3).join(', ')})`);
        continue;
      }
    }
    if (wt.exists) {
      const res = runGit(paths.mainRepoRoot, [
        'worktree',
        'remove',
        ...(force ? ['--force'] : []),
        wt.path,
      ]);
      if (!res.ok) {
        skipped.push(`${wt.path} (${res.stderr || res.stdout})`);
        continue;
      }
    }
    db.prepare('DELETE FROM worktrees WHERE path = ?').run(wt.path);
    removed.push(wt.path);
  }

  runGit(paths.mainRepoRoot, ['worktree', 'prune']);
  return { removed, skipped };
}

/**
 * Checks whether editing `relPath` collides with another active parallel task's `allowGlobs`.
 */
export function findFileReservationCollision(
  db: DatabaseSync,
  currentTaskId: string | null,
  relPath: string,
): { taskId: string; title: string; assignee: string | null } | null {
  const active = listAllTasks(db).filter(
    (t) =>
      t.id !== currentTaskId &&
      (t.status === 'claimed' || t.status === 'in_progress' || t.status === 'rework') &&
      t.allowGlobs.length > 0,
  );

  for (const other of active) {
    if (matchGlobList(relPath, other.allowGlobs)) {
      return { taskId: other.id, title: other.title, assignee: other.assignee };
    }
  }
  return null;
}

/**
 * Safely auto-commits pending worker edits inside a dedicated isolated worktree (never on mainRepoRoot)
 * before deterministic gate evaluation. Skips commit if unignored build artifacts exist so hygiene checks catch them.
 */
export function autoCommitIsolatedWorktree(
  wtPath: string,
  mainRepoRoot: string,
  message: string,
): { committed: boolean; skippedReason?: string } {
  if (path.resolve(wtPath) === path.resolve(mainRepoRoot)) {
    return { committed: false, skippedReason: 'main_repo_root' };
  }
  const clean = isWorkingTreeClean(wtPath);
  if (clean.clean) {
    return { committed: false, skippedReason: 'already_clean' };
  }
  const unignoredArtifacts = findUnignoredBuildArtifactPaths(clean.dirtyFiles);
  if (unignoredArtifacts.length > 0) {
    return {
      committed: false,
      skippedReason: `unignored_artifacts:${unignoredArtifacts.join(',')}`,
    };
  }
  const addRes = runGit(wtPath, ['add', '-A']);
  if (!addRes.ok) {
    return { committed: false, skippedReason: addRes.stderr || 'git_add_failed' };
  }
  // Ensure there is actually something staged after git add -A
  const diffCached = runGit(wtPath, ['diff', '--cached', '--quiet']);
  if (diffCached.ok) {
    return { committed: false, skippedReason: 'nothing_staged' };
  }
  const commitRes = runGit(wtPath, ['commit', '-m', message]);
  if (commitRes.ok) {
    return { committed: true };
  }
  // Fallback identity in minimal CI/container environments without global git user.name/email
  const fallbackRes = runGit(wtPath, [
    '-c',
    'user.name=Lattice Worker',
    '-c',
    'user.email=worker@lattice.local',
    'commit',
    '-m',
    message,
  ]);
  return fallbackRes.ok
    ? { committed: true }
    : { committed: false, skippedReason: fallbackRes.stderr || 'git_commit_failed' };
}
