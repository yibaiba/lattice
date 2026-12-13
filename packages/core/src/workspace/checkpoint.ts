import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getHeadSha, nowIso, runGit, shortId, type RepoPaths } from '../util/index.js';

export interface CheckpointRecord {
  id: string;
  taskId: string | null;
  label: string;
  treeSha: string;
  headSha: string;
  createdAt: string;
}

function getGitIndexPath(cwd: string): string | null {
  const res = runGit(cwd, ['rev-parse', '--git-path', 'index']);
  if (!res.ok || !res.stdout.trim()) return null;
  return path.resolve(cwd, res.stdout.trim());
}

/**
 * Creates a completely invisible shadow snapshot of the working tree using a temporary
 * GIT_INDEX_FILE + `git write-tree`:
 * - Zero commits added to git log
 * - Zero branches created
 * - Zero mutations to the user's real staging index
 * - Respects `.gitignore` (so `.env`, `node_modules`, `.lattice/.local/` are never touched)
 */
export function createCheckpoint(
  db: DatabaseSync,
  paths: RepoPaths,
  opts: { taskId?: string | null; label?: string } = {},
): CheckpointRecord {
  if (!paths.isGitRepo) {
    throw new Error('Checkpoints require a git repository.');
  }

  const tmpIndex = path.join(
    os.tmpdir(),
    `lattice-idx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    const realIndex = getGitIndexPath(paths.worktreeRoot);
    if (realIndex && fs.existsSync(realIndex)) {
      fs.copyFileSync(realIndex, tmpIndex);
    }

    const env = { GIT_INDEX_FILE: tmpIndex };
    const addRes = runGit(paths.worktreeRoot, ['add', '-A'], env);
    if (!addRes.ok) {
      throw new Error(`Shadow snapshot git add failed: ${addRes.stderr || addRes.stdout}`);
    }

    const writeRes = runGit(paths.worktreeRoot, ['write-tree'], env);
    if (!writeRes.ok || !writeRes.stdout.trim()) {
      throw new Error(
        `Shadow snapshot git write-tree failed: ${writeRes.stderr || writeRes.stdout}`,
      );
    }

    const treeSha = writeRes.stdout.trim();
    const headSha = getHeadSha(paths.worktreeRoot);
    const id = shortId('ckpt');
    const label = opts.label ?? 'manual';
    const createdAt = nowIso();

    db.prepare(
      `INSERT INTO checkpoints(id, task_id, label, tree_sha, head_sha, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, opts.taskId ?? null, label, treeSha, headSha, createdAt);

    return {
      id,
      taskId: opts.taskId ?? null,
      label,
      treeSha,
      headSha,
      createdAt,
    };
  } finally {
    try {
      if (fs.existsSync(tmpIndex)) fs.unlinkSync(tmpIndex);
    } catch {
      // ignore cleanup error
    }
  }
}

export function listCheckpoints(db: DatabaseSync, taskId?: string, limit = 20): CheckpointRecord[] {
  const rows = (
    taskId
      ? db
          .prepare('SELECT * FROM checkpoints WHERE task_id = ? ORDER BY created_at DESC LIMIT ?')
          .all(taskId, limit)
      : db.prepare('SELECT * FROM checkpoints ORDER BY created_at DESC LIMIT ?').all(limit)
  ) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    taskId: r.task_id ? String(r.task_id) : null,
    label: String(r.label),
    treeSha: String(r.tree_sha),
    headSha: String(r.head_sha),
    createdAt: String(r.created_at),
  }));
}

export function getCheckpointById(db: DatabaseSync, id: string): CheckpointRecord | null {
  const r = db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id) as
    Record<string, unknown> | undefined;
  if (!r) return null;
  return {
    id: String(r.id),
    taskId: r.task_id ? String(r.task_id) : null,
    label: String(r.label),
    treeSha: String(r.tree_sha),
    headSha: String(r.head_sha),
    createdAt: String(r.created_at),
  };
}

export function diffSinceCheckpoint(
  db: DatabaseSync,
  paths: RepoPaths,
  checkpointId?: string,
): { checkpoint: CheckpointRecord; diff: string; changedFiles: string[] } {
  const ckpt = checkpointId
    ? getCheckpointById(db, checkpointId)
    : (listCheckpoints(db, undefined, 1)[0] ?? null);
  if (!ckpt) {
    throw new Error(
      checkpointId ? `Checkpoint not found: ${checkpointId}` : 'No checkpoints recorded.',
    );
  }

  // Snapshot current working tree into temporary tree for accurate full diff (including untracked)
  const current = createCheckpoint(db, paths, { taskId: ckpt.taskId, label: 'diff-probe' });
  db.prepare('DELETE FROM checkpoints WHERE id = ?').run(current.id);

  const nameOnly = runGit(paths.worktreeRoot, [
    'diff-tree',
    '-r',
    '--name-only',
    ckpt.treeSha,
    current.treeSha,
  ]);
  const patch = runGit(paths.worktreeRoot, ['diff-tree', '-p', ckpt.treeSha, current.treeSha]);
  const changedFiles = nameOnly.ok
    ? nameOnly.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0)
    : [];

  return {
    checkpoint: ckpt,
    diff: patch.ok ? patch.stdout : '',
    changedFiles,
  };
}

/**
 * Safely and reversibly rolls back working tree files to a shadow checkpoint.
 * Always creates a `pre-rollback` safety checkpoint first and never deletes `.gitignore`d files.
 */
export function rollbackToCheckpoint(
  db: DatabaseSync,
  paths: RepoPaths,
  checkpointId: string,
  apply = false,
): {
  applied: boolean;
  target: CheckpointRecord;
  safetyCheckpoint: CheckpointRecord | null;
  filesRestored: string[];
  filesRemoved: string[];
} {
  const target = getCheckpointById(db, checkpointId);
  if (!target) throw new Error(`Checkpoint not found: ${checkpointId}`);

  // Preview or safety-snapshot current tree
  const safety = createCheckpoint(db, paths, {
    taskId: target.taskId,
    label: apply ? `pre-rollback:${target.id}` : 'rollback-preview',
  });
  if (!apply) {
    db.prepare('DELETE FROM checkpoints WHERE id = ?').run(safety.id);
  }

  // Compute exact file deltas between current tree and target tree
  const diffRes = runGit(paths.worktreeRoot, [
    'diff-tree',
    '-r',
    '--name-status',
    safety.treeSha,
    target.treeSha,
  ]);
  const filesRestored: string[] = [];
  const filesRemoved: string[] = [];

  if (diffRes.ok && diffRes.stdout) {
    for (const line of diffRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      const status = parts[0] ?? '';
      const file = parts[1] ?? '';
      if (!file) continue;
      if (status === 'D') {
        filesRemoved.push(file);
      } else {
        filesRestored.push(file);
      }
    }
  }

  if (!apply) {
    return {
      applied: false,
      target,
      safetyCheckpoint: null,
      filesRestored,
      filesRemoved,
    };
  }

  // Apply restore using isolated temp index so user's real staging index is untouched
  const tmpIndex = path.join(os.tmpdir(), `lattice-rb-${process.pid}-${Date.now()}`);
  try {
    const env = { GIT_INDEX_FILE: tmpIndex };
    const readRes = runGit(paths.worktreeRoot, ['read-tree', target.treeSha], env);
    if (!readRes.ok) {
      throw new Error(`Rollback read-tree failed: ${readRes.stderr || readRes.stdout}`);
    }
    if (filesRestored.length > 0) {
      const coRes = runGit(
        paths.worktreeRoot,
        ['checkout-index', '-f', '--', ...filesRestored],
        env,
      );
      if (!coRes.ok) {
        throw new Error(`Rollback checkout-index failed: ${coRes.stderr || coRes.stdout}`);
      }
    }
    for (const rel of filesRemoved) {
      const abs = path.resolve(paths.worktreeRoot, rel);
      if (abs.startsWith(path.resolve(paths.worktreeRoot)) && fs.existsSync(abs)) {
        fs.unlinkSync(abs);
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpIndex)) fs.unlinkSync(tmpIndex);
    } catch {
      // ignore
    }
  }

  return {
    applied: true,
    target,
    safetyCheckpoint: safety,
    filesRestored,
    filesRemoved,
  };
}
