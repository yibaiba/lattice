import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type {
  GateIssue,
  GateReport,
  LatticeConfig,
  TaskRecord,
  VerdictRecord,
} from '../schema/index.js';
import { getChangeFilePath, parseDeltaFromBody, readChangeDocument } from '../specs/index.js';
import { getTaskById } from '../store/index.js';
import {
  getCurrentBranch,
  getDiffFiles,
  getHeadSha,
  normalizeRelPath,
  runGit,
  type RepoPaths,
} from '../util/index.js';
import { findUnmodifiedDownstreamCallers } from './blast.js';
import { verifyTddRedGreenProof, type TddProofResult } from './log-sandbox.js';

export interface TaskGitContext {
  gitCwd: string;
  baseSha: string;
  headSha: string;
  branch: string;
  touchedFiles: string[];
  commits: string[];
}

function isResolvableGitRef(cwd: string, ref: string | null | undefined): ref is string {
  if (!ref || ref === 'UNBORN' || ref === 'NO_GIT') return false;
  return runGit(cwd, ['rev-parse', '--verify', '--quiet', ref]).ok;
}

function getCommittedDiffBetween(cwd: string, baseRef: string, targetRef: string): string[] {
  if (!isResolvableGitRef(cwd, baseRef) || !isResolvableGitRef(cwd, targetRef)) return [];
  let res = runGit(cwd, ['diff', '--name-only', `${baseRef}...${targetRef}`]);
  if (!res.ok) {
    res = runGit(cwd, ['diff', '--name-only', `${baseRef}..${targetRef}`]);
  }
  if (!res.ok) return [];
  return [
    ...new Set(
      res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => normalizeRelPath(line)),
    ),
  ].sort();
}

function getCommitsBetween(cwd: string, baseRef: string, targetRef: string, limit = 20): string[] {
  if (!isResolvableGitRef(cwd, baseRef) || !isResolvableGitRef(cwd, targetRef)) return [];
  const res = runGit(cwd, ['log', '--oneline', `${baseRef}..${targetRef}`]);
  if (!res.ok || !res.stdout.trim()) return [];
  return res.stdout.trim().split(/\r?\n/).slice(0, limit);
}

/**
 * Resolves the accurate git diff & commit scope for a task, accounting for:
 * - Unstarted tasks (draft / open / ready before implementation) -> empty diff
 * - Isolated worktrees (`task.worktreePath`) -> inspect that worktree directly
 * - Different branches or completed tasks -> diff `baseSha..branch|headSha` rather than main `HEAD`
 */
export function resolveTaskGitContext(paths: RepoPaths, task: TaskRecord): TaskGitContext {
  if (!paths.isGitRepo) {
    return {
      gitCwd: paths.worktreeRoot,
      baseSha: task.baseSha ?? 'NO_GIT',
      headSha: task.headSha ?? 'NO_GIT',
      branch: task.branch ?? '',
      touchedFiles: [],
      commits: [],
    };
  }

  const notStarted =
    task.status === 'draft' ||
    ((task.status === 'open' || task.status === 'ready') &&
      !task.lastImplementer &&
      !task.lastGateSha &&
      task.steps.every((s) => !s.done));
  if (notStarted) {
    const headSha = getHeadSha(paths.worktreeRoot);
    return {
      gitCwd: paths.worktreeRoot,
      baseSha: headSha,
      headSha,
      branch: task.branch ?? getCurrentBranch(paths.worktreeRoot),
      touchedFiles: [],
      commits: [],
    };
  }

  let hasSeparateWorktree = false;
  if (task.worktreePath && fs.existsSync(task.worktreePath)) {
    try {
      hasSeparateWorktree =
        fs.realpathSync(task.worktreePath) !== fs.realpathSync(paths.worktreeRoot);
    } catch {
      hasSeparateWorktree = false;
    }
  }
  if (hasSeparateWorktree && task.worktreePath) {
    const gitCwd = task.worktreePath;
    const baseRef = task.baseSha ?? 'HEAD';
    const headSha = getHeadSha(gitCwd);
    const branch = getCurrentBranch(gitCwd);
    const touchedFiles = getDiffFiles(gitCwd, baseRef, false).filter(
      (f) => f !== '.lattice' && !f.startsWith('.lattice/'),
    );
    const commits = getCommitsBetween(gitCwd, baseRef, 'HEAD');
    return { gitCwd, baseSha: baseRef, headSha, branch, touchedFiles, commits };
  }

  const currentBranch = getCurrentBranch(paths.worktreeRoot);
  const isDifferentBranch = Boolean(task.branch && task.branch !== currentBranch);
  const isCompleted = ['done', 'merge_ready', 'merged', 'archived'].includes(task.status);
  if (isDifferentBranch || (isCompleted && isResolvableGitRef(paths.worktreeRoot, task.headSha))) {
    let targetRef = 'HEAD';
    if (isDifferentBranch && isResolvableGitRef(paths.worktreeRoot, task.branch)) {
      targetRef = task.branch!;
    } else if (isResolvableGitRef(paths.worktreeRoot, task.headSha)) {
      targetRef = task.headSha!;
    }
    const rev = runGit(paths.worktreeRoot, ['rev-parse', targetRef]);
    const headSha =
      rev.ok && rev.stdout.trim()
        ? rev.stdout.trim()
        : (task.headSha ?? getHeadSha(paths.worktreeRoot));
    const baseRef = task.baseSha ?? 'HEAD';
    const touchedFiles = getCommittedDiffBetween(paths.worktreeRoot, baseRef, targetRef).filter(
      (f) => f !== '.lattice' && !f.startsWith('.lattice/'),
    );
    const commits = getCommitsBetween(paths.worktreeRoot, baseRef, targetRef);
    return {
      gitCwd: paths.worktreeRoot,
      baseSha: baseRef,
      headSha,
      branch: task.branch ?? currentBranch,
      touchedFiles,
      commits,
    };
  }

  const baseRef = task.baseSha ?? 'HEAD';
  const headSha = getHeadSha(paths.worktreeRoot);
  const touchedFiles = getDiffFiles(paths.worktreeRoot, baseRef, false).filter(
    (f) => f !== '.lattice' && !f.startsWith('.lattice/'),
  );
  const commits = getCommitsBetween(paths.worktreeRoot, baseRef, 'HEAD');
  return {
    gitCwd: paths.worktreeRoot,
    baseSha: baseRef,
    headSha,
    branch: task.branch ?? currentBranch,
    touchedFiles,
    commits,
  };
}

export interface ExplainBrief {
  taskId: string;
  title: string;
  rigor: string;
  status: string;
  domain: string | null;
  goal: string;
  requirements: { added: string[]; modified: string[]; removed: string[] };
  commits: string[];
  touchedFiles: string[];
  latestGate: GateReport | null;
  tddProof: TddProofResult;
  verdicts: VerdictRecord[];
  bypassCount: number;
  downstreamWarnings: GateIssue[];
  auditTrailers: string[];
  markdown: string;
  prMarkdown: string;
}

/**
 * Formats an `ExplainBrief` into a ready-to-paste GitHub/GitLab Pull Request description
 * containing Summary, OpenSpec Delta, Gate & Mutation Evidence, Verdict Audit Trail,
 * Human Review Focus, and collapsible file/commit details.
 */
export function formatPrDescription(brief: Omit<ExplainBrief, 'prMarkdown'>): {
  title: string;
  markdown: string;
} {
  const lines: string[] = [];
  lines.push('## Summary');
  lines.push(
    `- **Task**: \`${brief.taskId}\` (${brief.rigor}${brief.domain ? ` / ${brief.domain}` : ''}) — ${brief.title}`,
  );
  if (brief.goal && brief.goal !== brief.title) {
    lines.push(`- **Goal**: ${brief.goal}`);
  }
  lines.push('');

  if (
    brief.requirements.added.length > 0 ||
    brief.requirements.modified.length > 0 ||
    brief.requirements.removed.length > 0
  ) {
    lines.push('## Spec Delta');
    for (const r of brief.requirements.added) lines.push(`- **ADDED** ${r}`);
    for (const r of brief.requirements.modified) lines.push(`- **MODIFIED** ${r}`);
    for (const r of brief.requirements.removed) lines.push(`- **REMOVED** \`${r}\``);
    lines.push('');
  }

  lines.push('## Verification & Audit Trail');
  if (brief.latestGate) {
    const g = brief.latestGate;
    const mutSuffix = g.mutation
      ? ` | Mutation Kill: **${g.mutation.killScore}%** (${g.mutation.killedCount}/${g.mutation.testedCount})`
      : '';
    lines.push(
      `- **Deterministic Gate**: ${g.passed ? 'PASS' : 'FAIL'} (\`${g.id}\` @ \`${g.headSha.slice(0, 8)}\`, ${g.issues.length} issue(s), ${g.escapes.length} escape(s)${mutSuffix})`,
    );
    for (const ac of g.acResults) {
      lines.push(
        `  - [${ac.passed ? 'x' : ' '}] \`${ac.acId}\` (${ac.mode}${ac.logRunId ? `, log \`${ac.logRunId}\`` : ''})`,
      );
    }
  } else {
    lines.push('- **Deterministic Gate**: *(not run yet)*');
  }
  if (brief.tddProof.satisfied) {
    lines.push(
      `- **TDD Red → Green Proof**: verified (\`${brief.tddProof.redRunId}\` → \`${brief.tddProof.greenRunId}\`)`,
    );
  }
  if (brief.verdicts.length > 0) {
    lines.push('');
    lines.push('| Stage | Decision | Reviewer | Model | Summary |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const v of brief.verdicts.slice(0, 8)) {
      const safeSummary = (v.summary || '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
      lines.push(
        `| ${v.kind} | **${v.decision.toUpperCase()}** | \`${v.actor}\` | ${v.modelFamily} | ${safeSummary} |`,
      );
    }
  }
  lines.push('');

  const attention: string[] = [];
  if (brief.latestGate) {
    for (const esc of brief.latestGate.escapes) {
      attention.push(
        `Escape \`// lattice-allow ${esc.ruleId}\` at \`${esc.file}:${esc.line}\`: ${esc.reason}`,
      );
    }
  }
  if (brief.bypassCount > 0) {
    attention.push(`Emergency bypass \`LATTICE_BYPASS=1\` used ${brief.bypassCount} time(s).`);
  }
  for (const w of brief.downstreamWarnings) {
    attention.push(`Downstream Blast Warning: ${w.message}`);
  }
  if (attention.length > 0) {
    lines.push('## Human Review Focus');
    for (const a of attention) lines.push(`- ${a}`);
    lines.push('');
  }

  if (brief.touchedFiles.length > 0 || brief.commits.length > 0) {
    const collapsible = brief.touchedFiles.length > 8;
    lines.push('## Changes');
    if (collapsible) {
      lines.push(
        `<details><summary>Touched Files (${brief.touchedFiles.length}) & Commits (${brief.commits.length})</summary>\n`,
      );
    }
    if (brief.touchedFiles.length > 0) {
      for (const f of brief.touchedFiles.slice(0, 40)) lines.push(`- \`${f}\``);
      if (brief.touchedFiles.length > 40) {
        lines.push(`- *...and ${brief.touchedFiles.length - 40} more file(s)*`);
      }
    }
    if (brief.commits.length > 0) {
      lines.push('');
      for (const c of brief.commits.slice(0, 15)) lines.push(`- \`${c}\``);
    }
    if (collapsible) {
      lines.push('\n</details>');
    }
    lines.push('');
  }

  if (brief.auditTrailers.length > 0) {
    lines.push('<!-- Lattice Audit Trailers');
    for (const tr of brief.auditTrailers) lines.push(tr);
    lines.push('-->');
  }

  return {
    title: `${brief.title} (${brief.taskId})`,
    markdown: lines.join('\n').trim() + '\n',
  };
}

function extractGoalFromBody(body: string): string {
  const lines = body.split(/\r?\n/);
  let inGoal = false;
  const out: string[] = [];
  for (const line of lines) {
    if (/^##\s+Goal\s*$/i.test(line)) {
      inGoal = true;
      continue;
    }
    if (inGoal && /^##\s+/.test(line)) break;
    if (inGoal) out.push(line);
  }
  return out.join('\n').trim();
}

/**
 * Generates an intent-level human review walkthrough / PR description binding
 * Spec REQ-* deltas, micro-steps, commits, AC proof, TDD attestation, escapes, and blast-radius warnings.
 */
export function buildTaskExplainBrief(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  taskId: string,
): ExplainBrief {
  const task = getTaskById(db, taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);

  const doc = readChangeDocument(getChangeFilePath(paths, task.id));
  const goal = doc ? extractGoalFromBody(doc.body) || task.title : task.title;
  const delta = doc ? parseDeltaFromBody(doc.body) : { added: [], modified: [], removed: [] };

  const gitCtx = resolveTaskGitContext(paths, task);
  const touchedFiles = gitCtx.touchedFiles;
  const commits = gitCtx.commits;

  const gateRow = db
    .prepare('SELECT report_json FROM gates WHERE task_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(task.id) as { report_json: string } | undefined;
  const latestGate = gateRow ? (JSON.parse(gateRow.report_json) as GateReport) : null;

  const verdictRows = db
    .prepare('SELECT * FROM verdicts WHERE task_id = ? ORDER BY created_at DESC LIMIT 10')
    .all(task.id) as Array<Record<string, unknown>>;
  const verdicts: VerdictRecord[] = verdictRows.map((r) => ({
    id: String(r.id),
    taskId: String(r.task_id),
    kind: String(r.kind) as 'review' | 'verify',
    decision: String(r.decision) as 'approve' | 'reject',
    actor: String(r.actor),
    role: String(r.role) as VerdictRecord['role'],
    modelFamily: String(r.model_family) as VerdictRecord['modelFamily'],
    headSha: String(r.head_sha),
    round: Number(r.round),
    summary: String(r.summary),
    findings: JSON.parse(String(r.findings_json ?? '[]')) as VerdictRecord['findings'],
    createdAt: String(r.created_at),
  }));

  const bypassRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM hook_events WHERE task_id = ? AND bypassed = 1')
    .get(task.id) as { cnt: number };
  const bypassCount = Number(bypassRow.cnt ?? 0);

  const tddProof = verifyTddRedGreenProof(db, task.id);
  const downstreamWarnings = config.gates.warnDownstreamCallers
    ? findUnmodifiedDownstreamCallers(db, gitCtx.gitCwd, touchedFiles)
    : [];

  const requirements = {
    added: delta.added.map((b) => b.heading.replace(/^#+\s*/, '')),
    modified: delta.modified.map((b) => b.heading.replace(/^#+\s*/, '')),
    removed: delta.removed,
  };

  const md: string[] = [];
  md.push(`# Review Brief: ${task.title} (\`${task.id}\`)`);
  md.push('');
  md.push(
    `- **Rigor / Status**: \`${task.rigor}\` / \`${task.status}\`${task.domain ? ` | **Domain**: \`${task.domain}\`` : ''}${task.assignee ? ` | **Implementer**: \`${task.assignee}\` (${task.assigneeModel ?? 'other'})` : ''}`,
  );
  md.push(
    `- **Gate**: ${latestGate ? (latestGate.passed ? `PASS (\`${latestGate.headSha.slice(0, 8)}\`, ${latestGate.durationMs}ms)` : `FAIL (${latestGate.issues.length} issue(s))`) : 'Not run yet'}${
      latestGate?.mutation && !latestGate.mutation.skippedReason
        ? ` | **Mutation**: ${latestGate.mutation.killedCount}/${latestGate.mutation.testedCount} killed (${latestGate.mutation.killScore}%)`
        : ''
    }`,
  );
  md.push(
    `- **TDD Red→Green**: ${tddProof.satisfied ? `Verified (\`${tddProof.redRunId}\` → \`${tddProof.greenRunId}\`)` : 'Not recorded'}`,
  );
  md.push('');
  md.push('## Goal');
  md.push(goal);
  md.push('');

  if (
    requirements.added.length > 0 ||
    requirements.modified.length > 0 ||
    requirements.removed.length > 0
  ) {
    md.push('## Spec Delta');
    for (const r of requirements.added) md.push(`- **ADDED** ${r}`);
    for (const r of requirements.modified) md.push(`- **MODIFIED** ${r}`);
    for (const r of requirements.removed) md.push(`- **REMOVED** \`${r}\``);
    md.push('');
  }

  if (task.steps.length > 0) {
    md.push('## Micro-Steps');
    for (const s of task.steps) {
      md.push(
        `- [${s.done ? 'x' : ' '}] \`${s.id}\` ${s.title}${s.commitSha ? ` (\`${s.commitSha.slice(0, 8)}\`)` : ''}`,
      );
    }
    md.push('');
  }

  if (latestGate && latestGate.acResults.length > 0) {
    md.push('## Acceptance Criteria Evidence');
    for (const ac of latestGate.acResults) {
      md.push(
        `- ${ac.passed ? 'PASS' : 'FAIL'} \`${ac.acId}\` (${ac.mode}${ac.logRunId ? `, log: \`${ac.logRunId}\`` : ''}${ac.evidence ? `: ${ac.evidence}` : ''})`,
      );
    }
    md.push('');
  }

  // Human focus zone: escapes, bypasses, downstream warnings, open findings
  const attentionItems: string[] = [];
  if (latestGate) {
    for (const esc of latestGate.escapes) {
      attentionItems.push(
        `Escape \`// lattice-allow ${esc.ruleId}\` at \`${esc.file}:${esc.line}\`: ${esc.reason}`,
      );
    }
  }
  if (bypassCount > 0) {
    attentionItems.push(
      `Emergency bypass \`LATTICE_BYPASS=1\` used ${bypassCount} time(s) during this task.`,
    );
  }
  for (const w of downstreamWarnings) {
    attentionItems.push(`Downstream Blast Warning: ${w.message}`);
  }
  for (const v of verdicts.filter((x) => x.decision === 'reject').slice(0, 3)) {
    for (const f of v.findings) {
      attentionItems.push(`Prior ${v.kind} reject [${f.severity}]: ${f.message}`);
    }
  }

  md.push('## Human Review Focus');
  if (attentionItems.length === 0) {
    md.push(
      '- Clean: zero `lattice-allow` escapes, zero bypasses, zero untouched downstream caller warnings.',
    );
  } else {
    for (const item of attentionItems) md.push(`- ${item}`);
  }
  md.push('');

  if (commits.length > 0) {
    md.push('## Commits');
    for (const c of commits) md.push(`- \`${c}\``);
    md.push('');
  }

  if (touchedFiles.length > 0) {
    md.push(`## Touched Files (${touchedFiles.length})`);
    for (const f of touchedFiles.slice(0, 25)) md.push(`- \`${f}\``);
    md.push('');
  }

  const auditTrailers: string[] = [`Lattice-Task: ${task.id}`];
  if (latestGate) {
    auditTrailers.push(
      `Lattice-Gate: ${latestGate.id} (${latestGate.passed ? 'PASS' : 'FAIL'} @ ${latestGate.headSha.slice(0, 8)})`,
    );
  }
  if (task.specHash) {
    auditTrailers.push(`Lattice-Spec-Hash: ${task.specHash.slice(0, 12)}`);
  }
  if (tddProof.satisfied && tddProof.redRunId && tddProof.greenRunId) {
    auditTrailers.push(`Lattice-TDD: ${tddProof.redRunId}->${tddProof.greenRunId}`);
  }

  const baseBrief: Omit<ExplainBrief, 'prMarkdown'> = {
    taskId: task.id,
    title: task.title,
    rigor: task.rigor,
    status: task.status,
    domain: task.domain,
    goal,
    requirements,
    commits,
    touchedFiles,
    latestGate,
    tddProof,
    verdicts,
    bypassCount,
    downstreamWarnings,
    auditTrailers,
    markdown: md.join('\n').trim() + '\n',
  };
  return {
    ...baseBrief,
    prMarkdown: formatPrDescription(baseBrief).markdown,
  };
}
