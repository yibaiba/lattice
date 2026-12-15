import type { DatabaseSync } from 'node:sqlite';
import type { TaskRecord } from '../schema/index.js';
import { getHeadSha, runGitOrThrow, type RepoPaths } from '../util/index.js';

interface Submission {
  sha: string;
  review: boolean;
  verify: boolean;
  independent: boolean;
}

// A later integration gate updates task.headSha. Only events from this submission count.
function submission(db: DatabaseSync, id: string): Submission | null {
  const rows = db
    .prepare(
      `SELECT type,payload_json FROM events WHERE task_id=? AND type IN ('task.created','task.submitted','task.verdict') ORDER BY rowid DESC`,
    )
    .all(id);
  let independent = false;
  const approvals = new Map<string, string>();
  for (const row of rows) {
    const p = JSON.parse(String(row.payload_json));
    if (row.type === 'task.created') return null;
    if (row.type === 'task.submitted') {
      if (!p.headSha) return null;
      return {
        sha: p.headSha,
        review: approvals.get('review') === p.headSha,
        independent,
        verify: approvals.get('verify') === p.headSha,
      };
    }
    if (row.type !== 'task.verdict') continue;
    if (p.verdict?.decision !== 'approve') return null;
    if (p.verdict.kind === 'verify') independent = p.verdict.verificationSource === 'independent';
    approvals.set(p.verdict.kind, p.verdict.headSha);
  }
  return null;
}
export function branchHead(root: string, branch: string): string {
  return runGitOrThrow(root, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    `refs/heads/${branch}^{commit}`,
  ]);
}
export function checkReviewVersion(db: DatabaseSync, paths: RepoPaths, task: TaskRecord): string {
  const evidence = submission(db, task.id);
  const actual = !paths.isGitRepo
    ? 'NO_GIT'
    : task.branch && !task.branch.startsWith('detached-')
      ? branchHead(paths.mainRepoRoot, task.branch)
      : getHeadSha(paths.worktreeRoot);
  if (!evidence || evidence.sha !== actual || !task.lastGatePassed || task.lastGateSha !== actual) {
    throw new Error(
      `Task ${task.id} changed since submission. Re-run gate and submit before approval.`,
    );
  }
  return actual;
}

function delta(root: string, target: string, head: string): string {
  const base = runGitOrThrow(root, ['merge-base', target, head]);
  return runGitOrThrow(root, [
    'diff',
    '--raw',
    '--no-abbrev',
    '--no-renames',
    '-z',
    base,
    head,
    '--',
  ]);
}

export function approvalIssue(
  db: DatabaseSync,
  task: TaskRecord,
  ctx: {
    root: string;
    target: string;
    candidate: string;
    resolved?: boolean;
    requireIndependentVerify?: boolean;
  },
): string | null {
  if (task.rigor !== 'L2') return null;
  const evidence = submission(db, task.id);
  if (!evidence?.verify || (!task.directPush && !evidence.review))
    return 'Missing approval for the latest submission.';
  if (ctx.requireIndependentVerify && !evidence.independent)
    return 'Independent verification required.';
  if (ctx.resolved) return 'Rebase conflict resolution requires fresh approval.';
  if (evidence.sha === ctx.candidate) return null;
  if (ctx.candidate === ctx.target) return 'Code changed since approval.';
  const original = delta(ctx.root, ctx.target, evidence.sha);
  const candidate = delta(ctx.root, ctx.target, ctx.candidate);
  return original === candidate ? null : 'Code changed since approval.';
}
