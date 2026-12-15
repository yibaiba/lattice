import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  getHeadSha,
  nowIso,
  resolvePathWithinRepo,
  runGit,
  shortId,
  unquoteGitPath,
  type RepoPaths,
} from '../util/index.js';

export interface CheckpointRecord {
  id: string;
  taskId: string | null;
  label: string;
  treeSha: string;
  headSha: string;
  createdAt: string;
}

export interface PruneCheckpointsResult {
  dryRun: boolean;
  prunedIds: string[];
  prunedOrphanRefs: string[];
  remainingCount: number;
}

const CHECKPOINT_REF_PREFIX = 'refs/lattice/checkpoints/';

function checkpointRefName(id: string): string {
  return `${CHECKPOINT_REF_PREFIX}${id.replace(/[^a-zA-Z0-9._-]/g, '-')}`;
}

export function listCheckpointRefs(
  repoRoot: string,
): Array<{ id: string; ref: string; sha: string }> {
  const res = runGit(repoRoot, [
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    CHECKPOINT_REF_PREFIX,
  ]);
  if (!res.ok || !res.stdout.trim()) return [];
  const refs: Array<{ id: string; ref: string; sha: string }> = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [ref, sha] = trimmed.split(/\s+/);
    if (!ref || !sha || !ref.startsWith(CHECKPOINT_REF_PREFIX)) continue;
    refs.push({ id: ref.slice(CHECKPOINT_REF_PREFIX.length), ref, sha });
  }
  return refs;
}

export function listOrphanCheckpointRefs(db: DatabaseSync, paths: RepoPaths): string[] {
  if (!paths.isGitRepo) return [];
  const dbIds = new Set(
    (db.prepare('SELECT id FROM checkpoints').all() as Array<{ id: string }>).map((r) => r.id),
  );
  return listCheckpointRefs(paths.worktreeRoot)
    .filter((r) => !dbIds.has(r.id))
    .map((r) => r.ref);
}

/**
 * Creates a completely invisible shadow snapshot of the working tree using a temporary
 * GIT_INDEX_FILE + `git write-tree`:
 * - Zero commits added to git log
 * - Zero branches created
 * - Zero mutations to the user's real staging index
 * - Uses `git read-tree HEAD` (zeroed stat cache) instead of copying `.git/index` so same-second,
 *   same-size file edits never trigger racy-git stale-stat skips
 * - Respects `.gitignore` (so `.env`, `node_modules`, `.lattice/.local/` are never touched)
 */
export function createCheckpoint(
  db: DatabaseSync,
  paths: RepoPaths,
  opts: { taskId?: string | null; label?: string; ephemeral?: boolean } = {},
): CheckpointRecord {
  if (!paths.isGitRepo) {
    throw new Error('Checkpoints require a git repository.');
  }

  const tmpIndex = path.join(
    os.tmpdir(),
    `lattice-idx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    const env = { GIT_INDEX_FILE: tmpIndex };
    // Seed temp index from HEAD with zeroed stat entries (ignore failure on unborn repos)
    runGit(paths.worktreeRoot, ['read-tree', 'HEAD'], env);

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

    if (!opts.ephemeral) {
      // Anchor tree object under refs/lattice/checkpoints/<id> so `git gc` never prunes it
      runGit(paths.worktreeRoot, ['update-ref', checkpointRefName(id), treeSha]);
      db.prepare(
        `INSERT INTO checkpoints(id, task_id, label, tree_sha, head_sha, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(id, opts.taskId ?? null, label, treeSha, headSha, createdAt);
    }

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

/**
 * Prunes old checkpoints (and their GC-protection Git refs under `refs/lattice/checkpoints/*`)
 * as well as orphaned checkpoint refs whose SQLite row no longer exists.
 */
export function pruneCheckpoints(
  db: DatabaseSync,
  paths: RepoPaths,
  opts: { keepLast?: number; maxAgeDays?: number; dryRun?: boolean } = {},
): PruneCheckpointsResult {
  const keepLast = Math.max(0, opts.keepLast ?? 30);
  const maxAgeDays = Math.max(0, opts.maxAgeDays ?? 30);
  const cutoffMs = maxAgeDays > 0 ? Date.now() - maxAgeDays * 24 * 60 * 60 * 1000 : 0;

  const rows = db
    .prepare('SELECT id, created_at FROM checkpoints ORDER BY created_at DESC, rowid DESC')
    .all() as Array<{ id: string; created_at: string }>;

  const prunedIds: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const createdMs = Date.parse(r.created_at);
    const tooOld = cutoffMs > 0 && Number.isFinite(createdMs) && createdMs < cutoffMs;
    const overQuota = i >= keepLast;
    if (tooOld || overQuota) {
      prunedIds.push(r.id);
    }
  }

  const prunedOrphanRefs = listOrphanCheckpointRefs(db, paths);

  if (!opts.dryRun) {
    for (const id of prunedIds) {
      db.prepare('DELETE FROM checkpoints WHERE id = ?').run(id);
      if (paths.isGitRepo) {
        runGit(paths.worktreeRoot, ['update-ref', '-d', checkpointRefName(id)]);
      }
    }
    if (paths.isGitRepo) {
      for (const ref of prunedOrphanRefs) {
        runGit(paths.worktreeRoot, ['update-ref', '-d', ref]);
      }
    }
  }

  return {
    dryRun: Boolean(opts.dryRun),
    prunedIds,
    prunedOrphanRefs,
    remainingCount: rows.length - prunedIds.length,
  };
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
  const current = createCheckpoint(db, paths, {
    taskId: ckpt.taskId,
    label: 'diff-probe',
    ephemeral: true,
  });

  const nameOnly = runGit(paths.worktreeRoot, [
    'diff-tree',
    '-r',
    '--name-only',
    ckpt.treeSha,
    current.treeSha,
  ]);
  const patch = runGit(paths.worktreeRoot, ['diff-tree', '-p', ckpt.treeSha, current.treeSha]);
  const changedFiles = nameOnly.ok
    ? nameOnly.stdout
        .split(/\r?\n/)
        .map((l) => unquoteGitPath(l))
        .filter((l) => l.length > 0)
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
    ephemeral: !apply,
  });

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
      const file = unquoteGitPath(parts[1] ?? '');
      if (!file || file === '.lattice/stream.jsonl' || file === '.lattice/stream.jsonl.lock')
        continue;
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
      const resolved = resolvePathWithinRepo(paths.worktreeRoot, rel);
      if (resolved.withinRepo && fs.existsSync(resolved.realPath)) {
        fs.unlinkSync(resolved.realPath);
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
