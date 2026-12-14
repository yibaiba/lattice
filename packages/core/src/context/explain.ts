import type { DatabaseSync } from 'node:sqlite';
import type { GateIssue, GateReport, LatticeConfig, VerdictRecord } from '../schema/index.js';
import { getChangeFilePath, parseDeltaFromBody, readChangeDocument } from '../specs/index.js';
import { getTaskById } from '../store/index.js';
import { getDiffFiles, runGit, type RepoPaths } from '../util/index.js';
import { findUnmodifiedDownstreamCallers } from './blast.js';
import { verifyTddRedGreenProof, type TddProofResult } from './log-sandbox.js';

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

  const baseRef = task.baseSha ?? 'HEAD';
  const touchedFiles = paths.isGitRepo
    ? getDiffFiles(paths.worktreeRoot, baseRef, false).filter((f) => !f.startsWith('.lattice/'))
    : [];
  let commits: string[] = [];
  if (paths.isGitRepo && task.baseSha && task.baseSha !== 'UNBORN') {
    const logRes = runGit(paths.worktreeRoot, ['log', '--oneline', `${task.baseSha}..HEAD`]);
    if (logRes.ok && logRes.stdout.trim()) {
      commits = logRes.stdout.trim().split(/\r?\n/).slice(0, 20);
    }
  }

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
    ? findUnmodifiedDownstreamCallers(db, paths.worktreeRoot, touchedFiles)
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

  return {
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
}
