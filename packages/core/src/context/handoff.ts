import type { DatabaseSync } from 'node:sqlite';
import type { GateReport, LatticeConfig, TaskRecord, VerdictRecord } from '../schema/index.js';
import { getTaskById } from '../store/index.js';
import { getNextStep } from '../workflow/index.js';
import { getCurrentBranch, getDiffFiles, getHeadSha, type RepoPaths } from '../util/index.js';
import { saveSessionMemory } from '../memory/index.js';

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
  recommendedNextRole: string;
  compactText: string;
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

  const touchedFiles = paths.isGitRepo
    ? getDiffFiles(paths.worktreeRoot, task.baseSha ?? 'HEAD').slice(0, 20)
    : (latestGate?.touchedFiles.slice(0, 20) ?? []);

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
