import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from '../gates/boundary.js';
import type { LatticeConfig } from '../schema/index.js';
import { getCurrentBranch, runGit, type RepoPaths } from '../util/index.js';
import type { MergeQueueOptions } from './merge-queue.js';
import { runCrossModelRelayAsync, type RelayTarget } from './relay.js';

interface RebaseInput {
  worktree: string;
  branch: string;
  targetBranch: string;
}

export interface RebaseConflict extends RebaseInput {
  conflictFiles: string[];
}

interface Failure {
  status: 'error' | 'conflict';
  detail: string;
  conflictFiles?: string[];
  conflictResolved?: boolean;
}

interface ResolverContext {
  db: DatabaseSync;
  paths: RepoPaths;
  config: LatticeConfig;
  opts: MergeQueueOptions;
  actor: string;
  taskId: string;
  resolver: RelayTarget;
}

const CONFLICT_MARKER_RE = /^(?:<{7}|={7}|>{7})(?:\s|$)/m;
const DEFAULT_RESOLVE_TIMEOUT_SEC = 120;

export function rebaseTask(input: RebaseInput): RebaseConflict | Failure | null {
  const { worktree, branch, targetBranch } = input;
  const current = getCurrentBranch(worktree);
  if (current !== branch) {
    return {
      status: 'error',
      detail: `Expected '${branch}' in the task worktree, found '${current}'.`,
    };
  }
  const rebase = runGit(worktree, ['rebase', targetBranch]);
  if (rebase.ok) return null;
  const files = runGit(worktree, ['diff', '--name-only', '--diff-filter=U', '-z']);
  const conflictFiles = files.stdout.split('\0').filter(Boolean);
  if (files.ok && conflictFiles.length) return { ...input, conflictFiles };
  const reason = files.ok ? rebase.stderr || rebase.stdout : files.stderr;
  const head = runGit(worktree, ['rev-parse', '--verify', '--quiet', 'REBASE_HEAD']);
  const detail = `Rebase onto '${targetBranch}' failed: ${reason}`;
  if (!head.ok) return { status: 'error', detail };
  const abort = runGit(worktree, ['rebase', '--abort']);
  return { status: 'error', detail: abort.ok ? detail : `${detail} Abort failed: ${abort.stderr}` };
}

export function abortConflict(conflict: RebaseConflict, reason?: string): Failure {
  const { worktree, targetBranch, conflictFiles } = conflict;
  const abort = runGit(worktree, ['rebase', '--abort']);
  const cause = reason ? ` ${reason}` : '';
  const state = abort.ok ? 'Aborted cleanly.' : `Abort failed: ${abort.stderr}`;
  return {
    status: abort.ok ? 'conflict' : 'error',
    conflictFiles,
    conflictResolved: reason ? false : undefined,
    detail: `Rebase onto '${targetBranch}' conflicted in: ${conflictFiles.join(', ')}.${cause} ${state}`,
  };
}

function continueRebase({ worktree, conflictFiles }: RebaseConflict): void {
  for (const file of conflictFiles) {
    const abs = path.join(worktree, file);
    if (fs.existsSync(abs) && CONFLICT_MARKER_RE.test(fs.readFileSync(abs, 'utf8'))) {
      throw new Error(`Conflict markers remain in '${file}'.`);
    }
  }
  const check = runGit(worktree, ['diff', '--check']);
  if (!check.ok && /conflict/i.test(check.stdout + check.stderr)) {
    throw new Error('Unresolved conflict markers remain.');
  }
  // Include companion tracked edits only inside the isolated task worktree.
  const tracked = runGit(worktree, ['add', '-u']);
  if (!tracked.ok) throw new Error(tracked.stderr);
  const files = conflictFiles.filter((file) => fs.existsSync(path.join(worktree, file)));
  if (files.length) {
    const added = runGit(worktree, ['--literal-pathspecs', 'add', '--', ...files]);
    if (!added.ok) throw new Error(added.stderr);
  }
  const continued = runGit(worktree, ['rebase', '--continue'], { GIT_EDITOR: 'true' });
  if (!continued.ok) throw new Error(continued.stderr || continued.stdout);
}

export async function resolveConflict(
  conflict: RebaseConflict,
  ctx: ResolverContext,
): Promise<Failure | null> {
  const { db, paths, config, actor, resolver, taskId, opts } = ctx;
  try {
    const relay = await runCrossModelRelayAsync(db, paths, config, {
      taskId,
      target: resolver,
      mode: 'resolve_conflict',
      phase: 'resolve_conflict',
      actor: `${actor}-resolver`,
      timeoutSec: opts.resolveTimeoutSec ?? DEFAULT_RESOLVE_TIMEOUT_SEC,
      commandOverride: opts.resolveCommandOverride,
      cwdOverride: conflict.worktree,
      conflictContext: {
        targetBranch: conflict.targetBranch,
        conflictFiles: conflict.conflictFiles,
      },
    });
    if (relay.exitCode !== 0) throw new Error(`Resolver exited with code ${relay.exitCode}.`);
    continueRebase(conflict);
    return null;
  } catch (err) {
    const reason = redactSecrets(err instanceof Error ? err.message : String(err)).redacted;
    return abortConflict(conflict, `Resolver (${resolver}) failed. ${reason}`);
  }
}
