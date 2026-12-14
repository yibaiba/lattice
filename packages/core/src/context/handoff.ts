import type { DatabaseSync } from 'node:sqlite';
import type { GateReport, LatticeConfig, TaskRecord, VerdictRecord } from '../schema/index.js';
import { getTaskById } from '../store/index.js';
import { getNextStep } from '../workflow/index.js';
import { getCurrentBranch, getDiffFiles, getHeadSha, type RepoPaths } from '../util/index.js';
import { saveSessionMemory } from '../memory/index.js';

export interface UpstreamTaskSummary {
  taskId: string;
  title: string;
  status: string;
  summary: string;
  decisions: string[];
  touchedFiles: string[];
}

export interface HandoffPacket {
  taskId: string;
  title: string;
  rigor: string;
  status: string;
  branch: string;
  commitRange: string;
  assignee: string | null;
  nextStep: string | null;
  gateStatus: 'passed' | 'stale' | 'failed' | 'not_run';
  touchedFiles: string[];
  openFindings: Array<{ severity: string; message: string; file?: string; line?: number }>;
  upstreamContext: UpstreamTaskSummary[];
  recommendedNextRole: string;
  compactText: string;
}

/**
 * Collects concise decisions, session summaries, and touched files from upstream `dependsOn` tasks
 * so downstream tasks automatically inherit prior architectural outcomes without re-reading raw logs.
 */
export function collectDependencyContext(
  db: DatabaseSync,
  task: TaskRecord,
  maxDeps = 4,
): UpstreamTaskSummary[] {
  if (!task.dependsOn || task.dependsOn.length === 0) return [];
  const results: UpstreamTaskSummary[] = [];

  for (const depId of task.dependsOn.slice(0, maxDeps)) {
    const dep = getTaskById(db, depId);
    if (!dep) continue;

    const sessRow = db
      .prepare(
        `SELECT summary, decisions_json FROM sessions
         WHERE task_id = ? AND superseded_by IS NULL
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(depId) as { summary: string; decisions_json: string } | undefined;

    const verdictRow = db
      .prepare(
        `SELECT summary FROM verdicts
         WHERE task_id = ? AND decision = 'approve'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(depId) as { summary: string } | undefined;

    const gateRow = db
      .prepare('SELECT report_json FROM gates WHERE task_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(depId) as { report_json: string } | undefined;

    let touchedFiles: string[] = [];
    if (gateRow) {
      try {
        const rep = JSON.parse(gateRow.report_json) as GateReport;
        touchedFiles = (rep.touchedFiles ?? [])
          .filter((f) => !f.startsWith('.lattice/'))
          .slice(0, 6);
      } catch {
        // Ignore malformed report
      }
    }

    const decisions: string[] = [];
    if (sessRow) {
      try {
        const parsed = JSON.parse(sessRow.decisions_json ?? '[]') as unknown;
        if (Array.isArray(parsed)) {
          for (const d of parsed.slice(0, 3)) {
            if (typeof d === 'string' && d.trim()) decisions.push(d.trim());
          }
        }
      } catch {
        // Ignore
      }
    }

    const summary = sessRow?.summary?.trim() || verdictRow?.summary?.trim() || dep.title;
    results.push({
      taskId: dep.id,
      title: dep.title,
      status: dep.status,
      summary,
      decisions,
      touchedFiles,
    });
  }

  return results;
}

export function buildHandoffPacket(
  db: DatabaseSync,
  paths: RepoPaths,
  taskId: string,
): HandoffPacket {
  const task: TaskRecord | null = getTaskById(db, taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);

  const headSha = paths.isGitRepo ? getHeadSha(paths.worktreeRoot) : (task.headSha ?? 'NO_GIT');
  const branch = task.branch ?? (paths.isGitRepo ? getCurrentBranch(paths.worktreeRoot) : '');
  const baseSha = task.baseSha ?? 'HEAD~1';
  const commitRange = `${baseSha.slice(0, 8)}..${headSha.slice(0, 8)}`;

  const latestGateRow = db
    .prepare('SELECT report_json FROM gates WHERE task_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(task.id) as { report_json: string } | undefined;
  const latestGate = latestGateRow ? (JSON.parse(latestGateRow.report_json) as GateReport) : null;

  let gateStatus: HandoffPacket['gateStatus'] = 'not_run';
  if (latestGate) {
    if (!latestGate.passed) gateStatus = 'failed';
    else if (latestGate.headSha !== headSha) gateStatus = 'stale';
    else gateStatus = 'passed';
  }

  const verdictRows = db
    .prepare('SELECT * FROM verdicts WHERE task_id = ? ORDER BY created_at DESC LIMIT 2')
    .all(task.id) as Array<Record<string, unknown>>;
  const openFindings: HandoffPacket['openFindings'] = [];
  for (const r of verdictRows) {
    if (String(r.decision) === 'reject') {
      const findings = JSON.parse(String(r.findings_json ?? '[]')) as VerdictRecord['findings'];
      for (const f of findings.slice(0, 5)) {
        openFindings.push({ severity: f.severity, message: f.message, file: f.file, line: f.line });
      }
      break;
    }
  }

  const touchedFiles = (
    paths.isGitRepo
      ? getDiffFiles(paths.worktreeRoot, task.baseSha ?? 'HEAD')
      : (latestGate?.touchedFiles ?? [])
  )
    .filter((f) => !f.startsWith('.lattice/'))
    .slice(0, 20);

  const upstreamContext = collectDependencyContext(db, task);

  const nextStepObj = getNextStep(task);
  const nextStep = nextStepObj ? `${nextStepObj.id}: ${nextStepObj.title}` : null;

  const recommendedNextRole =
    task.status === 'reviewing' || task.status === 'audit_pending'
      ? 'reviewer'
      : task.status === 'verifying'
        ? 'verifier'
        : task.status === 'merge_ready'
          ? 'merger'
          : task.status === 'escalated'
            ? 'architect/human'
            : 'implementer';

  const upstreamLines = upstreamContext.map((u) => {
    const dec = u.decisions.length > 0 ? ` | Decisions: ${u.decisions.join('; ')}` : '';
    const files =
      u.touchedFiles.length > 0 ? ` | Files: ${u.touchedFiles.slice(0, 4).join(', ')}` : '';
    return `  - ${u.taskId} (${u.status}): ${u.summary}${dec}${files}`;
  });

  const lines = [
    `[Lattice Handoff] ${task.id} (${task.rigor}) | ${task.title}`,
    `Status: ${task.status} | Branch: ${branch || 'n/a'} | Range: ${commitRange} | Gate: ${gateStatus}`,
    `NextRole: ${recommendedNextRole}${nextStep ? ` | NextStep: ${nextStep}` : ''} | Rejects: ${task.rejectCount}`,
    touchedFiles.length > 0
      ? `Files(${touchedFiles.length}): ${touchedFiles.slice(0, 8).join(', ')}`
      : '',
    openFindings.length > 0
      ? `Blockers: ${openFindings.map((f) => `[${f.severity}] ${f.message}`).join('; ')}`
      : '',
    upstreamLines.length > 0 ? `Upstream:\n${upstreamLines.join('\n')}` : '',
  ].filter(Boolean);

  return {
    taskId: task.id,
    title: task.title,
    rigor: task.rigor,
    status: task.status,
    branch,
    commitRange,
    assignee: task.assignee,
    nextStep,
    gateStatus,
    touchedFiles,
    openFindings,
    upstreamContext,
    recommendedNextRole,
    compactText: lines.join('\n'),
  };
}

export function finishSessionHandoff(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: {
    actor: string;
    taskId?: string;
    summary: string;
    decisions?: string[];
    openLoops?: string[];
    nextStep?: string;
  },
) {
  const session = saveSessionMemory(db, paths, config, {
    actor: opts.actor,
    taskId: opts.taskId,
    topicKey: opts.taskId ? `task:${opts.taskId}` : undefined,
    summary: opts.summary,
    decisions: opts.decisions,
    openLoops: opts.openLoops,
    nextStep: opts.nextStep,
  });
  const handoff = opts.taskId ? buildHandoffPacket(db, paths, opts.taskId) : null;
  return { session, handoff };
}
