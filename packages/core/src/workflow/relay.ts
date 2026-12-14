import { spawn, spawnSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { buildTaskExplainBrief } from '../context/explain.js';
import { buildHandoffPacket } from '../context/handoff.js';
import { runDeterministicGate } from '../gates/runner.js';
import { runTargetedMutationProbe } from '../gates/mutate.js';
import { matchVaccines, saveSessionMemory } from '../memory/index.js';
import type {
  GateReport,
  LatticeConfig,
  ModelFamily,
  VerdictFinding,
  VerdictRecord,
} from '../schema/index.js';
import { getMeta, getTaskById, setMeta } from '../store/index.js';
import { getDiffFiles, resolveRepoPaths, runGit, type RepoPaths } from '../util/index.js';
import { cleanManagedWorktree, createManagedWorktree } from '../workspace/worktree.js';
import { recordVerdict } from './machine.js';

export type RelayTarget = 'claude' | 'codex' | 'gemini' | 'pi';
export type RelayMode = 'diagnose' | 'review' | 'verify' | 'implement';

export interface RelayCommandSpec {
  command: string;
  args: string[];
  modelFamily: ModelFamily;
}

export interface RunRelayOptions {
  taskId: string;
  target: RelayTarget;
  mode: RelayMode;
  actor?: string;
  timeoutSec?: number;
  /** Optional shell command override (receives prompt via stdin or LATTICE_RELAY_PROMPT env) */
  commandOverride?: string;
  cwdOverride?: string;
  dryRun?: boolean;
}

export interface RelayResult {
  taskId: string;
  target: RelayTarget;
  mode: RelayMode;
  modelFamily: ModelFamily;
  dryRun: boolean;
  exitCode: number;
  durationMs: number;
  prompt: string;
  rawOutput: string;
  sessionId?: string;
  verdict?: VerdictRecord;
  escalated?: boolean;
}

export function resolveRelayDriver(target: RelayTarget, prompt: string): RelayCommandSpec {
  switch (target) {
    case 'claude':
      return { command: 'claude', args: ['-p', prompt], modelFamily: 'claude' };
    case 'codex':
      return { command: 'codex', args: ['exec', prompt], modelFamily: 'openai' };
    case 'gemini':
      return { command: 'gemini', args: ['-p', prompt], modelFamily: 'gemini' };
    case 'pi':
      return { command: 'pi', args: ['-p', prompt], modelFamily: 'other' };
  }
}

function buildRelayPrompt(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  taskId: string,
  mode: RelayMode,
): string {
  const handoff = buildHandoffPacket(db, paths, taskId);
  const task = getTaskById(db, taskId);

  const recentErr = db
    .prepare(
      `SELECT id, command, exit_code, digest_json FROM log_runs
       WHERE task_id = ? AND exit_code != 0
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(taskId) as
    { id: string; command: string; exit_code: number; digest_json: string } | undefined;

  const vaccines = task?.allowGlobs[0]
    ? matchVaccines(db, paths, config, {
        relPath: task.allowGlobs[0].replace(/\*+$/, 'index.ts'),
        maxItems: 3,
      })
    : [];

  const parts: string[] = [`[Lattice Cross-Model Relay: mode=${mode}]`, handoff.compactText];

  if (vaccines.length > 0) {
    parts.push(`Vaccines:\n${vaccines.map((v) => `- ${v.rule}`).join('\n')}`);
  }

  if (recentErr) {
    parts.push(
      `Latest Failure (${recentErr.id}): $ ${recentErr.command} -> exit ${recentErr.exit_code}`,
    );
  }

  if (mode === 'review' || mode === 'verify') {
    const brief = buildTaskExplainBrief(db, paths, config, taskId);
    parts.push(brief.markdown);
    parts.push(
      `Respond ONLY with valid JSON: {"decision":"approve"|"reject","summary":"...","findings":[{"severity":"blocker|major|minor|nit","message":"...","file":"optional","line":1}]}`,
    );
  } else if (mode === 'diagnose') {
    parts.push(
      'Diagnose the root cause concisely in <= 6 bullet points and propose the exact next fix.',
    );
  } else {
    parts.push(
      'Implement the remaining micro-steps cleanly inside this worktree and commit changes.',
    );
  }

  return parts.join('\n\n');
}

function extractVerdictJson(raw: string): {
  decision: 'approve' | 'reject';
  summary: string;
  findings: VerdictFinding[];
} {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? raw).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error(`Relay output did not contain structured JSON verdict: ${raw.slice(0, 200)}`);
  }
  const parsed = JSON.parse(candidate.slice(start, end + 1)) as {
    decision?: string;
    summary?: string;
    findings?: VerdictFinding[];
  };
  const decision = parsed.decision === 'approve' ? 'approve' : 'reject';
  const findings: VerdictFinding[] = Array.isArray(parsed.findings) ? parsed.findings : [];
  if (decision === 'reject' && findings.length === 0) {
    findings.push({
      severity: 'major',
      message: parsed.summary?.trim() || 'Relay auditor rejected without explicit finding list.',
    });
  }
  return {
    decision,
    summary: parsed.summary?.trim() || '',
    findings,
  };
}

function buildPlatformExec(command: string, args: string[]): { file: string; args: string[] } {
  if (process.platform === 'win32' && !/\.exe$/i.test(command)) {
    // Route npm-installed .cmd/.bat CLI shims through cmd.exe without DEP0190 shell+args warning
    return {
      file: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', command, ...args],
    };
  }
  return { file: command, args };
}

function invokeHeadlessAgent(
  target: RelayTarget,
  prompt: string,
  cwd: string,
  timeoutSec: number,
  commandOverride?: string,
): { exitCode: number; output: string; durationMs: number; modelFamily: ModelFamily } {
  const driver = resolveRelayDriver(target, prompt);
  const envOverride = process.env[`LATTICE_RELAY_CMD_${target.toUpperCase()}`];
  const shellCmd = commandOverride?.trim() || envOverride?.trim() || null;

  const start = Date.now();
  const execSpec = buildPlatformExec(driver.command, driver.args);
  const res = shellCmd
    ? spawnSync(shellCmd, {
        cwd,
        shell: true,
        input: prompt,
        encoding: 'utf8',
        timeout: timeoutSec * 1000,
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, LATTICE_RELAY_PROMPT: prompt, LATTICE_RELAY_TARGET: target },
      })
    : spawnSync(execSpec.file, execSpec.args, {
        cwd,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: timeoutSec * 1000,
        maxBuffer: 10 * 1024 * 1024,
      });

  const durationMs = Date.now() - start;
  const output = `${res.stdout ?? ''}${res.stderr ? `\n${res.stderr}` : ''}${
    res.error ? `\n[Relay Error] ${res.error.message}` : ''
  }`.trim();
  const exitCode = res.status ?? (res.signal ? 124 : 1);

  return { exitCode, output, durationMs, modelFamily: driver.modelFamily };
}

function invokeHeadlessAgentAsync(
  target: RelayTarget,
  prompt: string,
  cwd: string,
  timeoutSec: number,
  commandOverride?: string,
  extraEnv?: Record<string, string>,
): Promise<{ exitCode: number; output: string; durationMs: number; modelFamily: ModelFamily }> {
  const driver = resolveRelayDriver(target, prompt);
  const envOverride = process.env[`LATTICE_RELAY_CMD_${target.toUpperCase()}`];
  const shellCmd = commandOverride?.trim() || envOverride?.trim() || null;
  const start = Date.now();
  const maxBytes = 10 * 1024 * 1024;

  return new Promise((resolve) => {
    const env = {
      ...process.env,
      ...extraEnv,
      LATTICE_RELAY_PROMPT: prompt,
      LATTICE_RELAY_TARGET: target,
    };

    const execSpec = buildPlatformExec(driver.command, driver.args);
    const child = shellCmd
      ? spawn(shellCmd, { cwd, shell: true, stdio: ['pipe', 'pipe', 'pipe'], env })
      : spawn(execSpec.file, execSpec.args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let settled = false;

    const appendChunk = (arr: Buffer[], chunk: Buffer) => {
      if (totalBytes >= maxBytes) return;
      const remaining = maxBytes - totalBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      arr.push(slice);
      totalBytes += slice.length;
    };

    child.stdout?.on('data', (c: Buffer) => appendChunk(outChunks, c));
    child.stderr?.on('data', (c: Buffer) => appendChunk(errChunks, c));

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }, 2000).unref();
    }, timeoutSec * 1000);

    const finish = (code: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      const output = `${stdout}${stderr ? `\n${stderr}` : ''}${
        errMsg ? `\n[Relay Error] ${errMsg}` : ''
      }${timedOut ? `\n[Relay Timeout after ${timeoutSec}s]` : ''}`.trim();
      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        output,
        durationMs: Date.now() - start,
        modelFamily: driver.modelFamily,
      });
    };

    child.on('error', (err) => finish(1, err.message));
    child.on('close', (code) => finish(code));

    try {
      if (shellCmd) {
        child.stdin?.write(prompt);
      }
      child.stdin?.end();
    } catch {
      // Ignore broken pipe if child exited early
    }
  });
}

function finalizeRelayOutcome(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: RunRelayOptions,
  prompt: string,
  execRes: { exitCode: number; output: string; durationMs: number; modelFamily: ModelFamily },
): RelayResult {
  const actor = opts.actor ?? `relay-${opts.target}`;

  if (opts.mode === 'diagnose' && execRes.exitCode === 0 && execRes.output) {
    const ses = saveSessionMemory(db, paths, config, {
      actor,
      taskId: opts.taskId,
      topicKey: `relay:diagnose:${opts.taskId}`,
      summary: `[Relay/${opts.target}] ${execRes.output.slice(0, 600)}`,
      nextStep: 'Apply relay diagnosis and re-run verification',
    });
    return {
      taskId: opts.taskId,
      target: opts.target,
      mode: opts.mode,
      modelFamily: execRes.modelFamily,
      dryRun: false,
      exitCode: execRes.exitCode,
      durationMs: execRes.durationMs,
      prompt,
      rawOutput: execRes.output,
      sessionId: ses.id,
    };
  }

  if ((opts.mode === 'review' || opts.mode === 'verify') && execRes.exitCode === 0) {
    const parsed = extractVerdictJson(execRes.output);
    const recorded = recordVerdict(db, paths, config, {
      taskId: opts.taskId,
      kind: opts.mode,
      decision: parsed.decision,
      actor,
      role: opts.mode === 'review' ? 'reviewer' : 'verifier',
      modelFamily: execRes.modelFamily,
      summary: parsed.summary || `Cross-model ${opts.mode} by ${opts.target}`,
      findings: parsed.findings,
    });
    return {
      taskId: opts.taskId,
      target: opts.target,
      mode: opts.mode,
      modelFamily: execRes.modelFamily,
      dryRun: false,
      exitCode: execRes.exitCode,
      durationMs: execRes.durationMs,
      prompt,
      rawOutput: execRes.output,
      verdict: recorded.verdict,
      escalated: recorded.escalated,
    };
  }

  return {
    taskId: opts.taskId,
    target: opts.target,
    mode: opts.mode,
    modelFamily: execRes.modelFamily,
    dryRun: false,
    exitCode: execRes.exitCode,
    durationMs: execRes.durationMs,
    prompt,
    rawOutput: execRes.output,
  };
}

/**
 * Asynchronous Cross-Model Headless Relay used by the parallel Wave Runner so multiple
 * worktree agents execute concurrently across CPU cores without blocking the event loop.
 */
export async function runCrossModelRelayAsync(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: RunRelayOptions,
): Promise<RelayResult> {
  const prompt = buildRelayPrompt(db, paths, config, opts.taskId, opts.mode);
  const driver = resolveRelayDriver(opts.target, prompt);

  if (opts.dryRun) {
    return {
      taskId: opts.taskId,
      target: opts.target,
      mode: opts.mode,
      modelFamily: driver.modelFamily,
      dryRun: true,
      exitCode: 0,
      durationMs: 0,
      prompt,
      rawOutput: '',
    };
  }

  const execRes = await invokeHeadlessAgentAsync(
    opts.target,
    prompt,
    opts.cwdOverride ?? paths.worktreeRoot,
    opts.timeoutSec ?? 120,
    opts.commandOverride,
    { LATTICE_TASK_ID: opts.taskId },
  );

  return finalizeRelayOutcome(db, paths, config, opts, prompt, execRes);
}

/**
 * Cross-Model Headless Relay:
 * Packages minimal handoff + failure digest + vaccines, invokes a distinct client CLI (`claude`, `codex`, `gemini`, `pi`),
 * and writes diagnosis into SessionMemory or structured review/verify into RBAC-enforced Verdicts.
 */
export function runCrossModelRelay(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: RunRelayOptions,
): RelayResult {
  const prompt = buildRelayPrompt(db, paths, config, opts.taskId, opts.mode);
  const driver = resolveRelayDriver(opts.target, prompt);

  if (opts.dryRun) {
    return {
      taskId: opts.taskId,
      target: opts.target,
      mode: opts.mode,
      modelFamily: driver.modelFamily,
      dryRun: true,
      exitCode: 0,
      durationMs: 0,
      prompt,
      rawOutput: '',
    };
  }

  const execRes = invokeHeadlessAgent(
    opts.target,
    prompt,
    opts.cwdOverride ?? paths.worktreeRoot,
    opts.timeoutSec ?? 120,
    opts.commandOverride,
  );

  const actor = opts.actor ?? `relay-${opts.target}`;

  if (opts.mode === 'diagnose' && execRes.exitCode === 0 && execRes.output) {
    const ses = saveSessionMemory(db, paths, config, {
      actor,
      taskId: opts.taskId,
      topicKey: `relay:diagnose:${opts.taskId}`,
      summary: `[Relay/${opts.target}] ${execRes.output.slice(0, 600)}`,
      nextStep: 'Apply relay diagnosis and re-run verification',
    });
    return {
      taskId: opts.taskId,
      target: opts.target,
      mode: opts.mode,
      modelFamily: execRes.modelFamily,
      dryRun: false,
      exitCode: execRes.exitCode,
      durationMs: execRes.durationMs,
      prompt,
      rawOutput: execRes.output,
      sessionId: ses.id,
    };
  }

  if ((opts.mode === 'review' || opts.mode === 'verify') && execRes.exitCode === 0) {
    const parsed = extractVerdictJson(execRes.output);
    const recorded = recordVerdict(db, paths, config, {
      taskId: opts.taskId,
      kind: opts.mode,
      decision: parsed.decision,
      actor,
      role: opts.mode === 'review' ? 'reviewer' : 'verifier',
      modelFamily: execRes.modelFamily,
      summary: parsed.summary,
      findings: parsed.findings,
    });
    return {
      taskId: opts.taskId,
      target: opts.target,
      mode: opts.mode,
      modelFamily: execRes.modelFamily,
      dryRun: false,
      exitCode: execRes.exitCode,
      durationMs: execRes.durationMs,
      prompt,
      rawOutput: execRes.output,
      verdict: recorded.verdict,
      escalated: recorded.escalated,
    };
  }

  return {
    taskId: opts.taskId,
    target: opts.target,
    mode: opts.mode,
    modelFamily: execRes.modelFamily,
    dryRun: false,
    exitCode: execRes.exitCode,
    durationMs: execRes.durationMs,
    prompt,
    rawOutput: execRes.output,
  };
}

export interface ArenaCandidateInput {
  name: string;
  target: RelayTarget;
  commandOverride?: string;
}

export interface ArenaCandidateScore {
  name: string;
  target: RelayTarget;
  branch: string;
  worktreePath: string;
  exitCode: number;
  gatePassed: boolean;
  killScore: number;
  escapeCount: number;
  touchedFiles: number;
  diffLines: number;
  durationMs: number;
  score: number;
  gateReport: GateReport;
}

export interface ArenaReport {
  taskId: string;
  winner: string | null;
  candidates: ArenaCandidateScore[];
}

function countDiffLines(cwd: string, baseRef: string): number {
  const res = runGit(cwd, ['diff', '--numstat', baseRef]);
  if (!res.ok) return 0;
  let total = 0;
  for (const line of res.stdout.split(/\r?\n/)) {
    const [a, d] = line.split('\t');
    const ai = Number.parseInt(a ?? '0', 10);
    const di = Number.parseInt(d ?? '0', 10);
    if (!Number.isNaN(ai)) total += ai;
    if (!Number.isNaN(di)) total += di;
  }
  return total;
}

/**
 * Dual/Multi-Model Arena Mode:
 * Runs N competing models in isolated worktrees on the exact same task spec, scores each
 * objectively via deterministic gate + optional diff mutation kill score + diff simplicity,
 * and persists the scoreboard so a human can inspect & pick the winner cleanly.
 */
export function runModelArena(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: {
    taskId: string;
    candidates: ArenaCandidateInput[];
    mutate?: boolean;
    testCommand?: string;
    timeoutSec?: number;
  },
): ArenaReport {
  const task = getTaskById(db, opts.taskId);
  if (!task) throw new Error(`Task not found: ${opts.taskId}`);
  const baseRef = task.baseSha ?? 'HEAD';
  const results: ArenaCandidateScore[] = [];

  for (const cand of opts.candidates) {
    const safeName = cand.name.replace(/[^a-zA-Z0-9._-]/g, '-');
    const branch = `lattice/arena/${task.id}/${safeName}`;
    const wt = createManagedWorktree(db, paths, config, {
      taskId: `${task.id}-arena-${safeName}`,
      role: 'implementer',
      actor: `arena-${safeName}`,
      branch,
    });

    const wtPaths = resolveRepoPaths(wt.path);
    const relayRes = runCrossModelRelay(db, wtPaths, config, {
      taskId: task.id,
      target: cand.target,
      mode: 'implement',
      actor: `arena-${safeName}`,
      timeoutSec: opts.timeoutSec ?? 180,
      commandOverride: cand.commandOverride,
      cwdOverride: wt.path,
    });

    const gateReport = runDeterministicGate(db, wtPaths, config, {
      taskId: task.id,
      baseRef,
      quick: false,
      actor: `arena-${safeName}`,
    });

    let killScore = 100;
    if (opts.mutate && gateReport.passed) {
      const mut = runTargetedMutationProbe(db, wtPaths, config, {
        taskId: task.id,
        baseRef,
        testCommand: opts.testCommand,
      });
      killScore = mut.killScore;
    }

    const touchedFiles = getDiffFiles(wt.path, baseRef, false).length;
    const diffLines = countDiffLines(wt.path, baseRef);
    const escapeCount = gateReport.escapes.length;

    const score =
      Math.round(
        ((gateReport.passed ? 100 : 0) +
          killScore * 0.5 -
          escapeCount * 15 -
          Math.min(25, diffLines / 40)) *
          10,
      ) / 10;

    results.push({
      name: safeName,
      target: cand.target,
      branch,
      worktreePath: wt.path,
      exitCode: relayRes.exitCode,
      gatePassed: gateReport.passed,
      killScore,
      escapeCount,
      touchedFiles,
      diffLines,
      durationMs: relayRes.durationMs,
      score,
      gateReport,
    });
  }

  results.sort((a, b) => b.score - a.score);
  const winner = results[0]?.gatePassed ? results[0].name : null;

  const report: ArenaReport = { taskId: task.id, winner, candidates: results };
  setMeta(db, `arena:${task.id}`, JSON.stringify(report));
  return report;
}

export function pickArenaWinner(
  db: DatabaseSync,
  paths: RepoPaths,
  taskId: string,
  winnerName: string,
): { mergedBranch: string; cleanedWorktrees: number } {
  const raw = getMeta(db, `arena:${taskId}`);
  if (!raw) throw new Error(`No arena run found for task ${taskId}.`);
  const report = JSON.parse(raw) as ArenaReport;
  const chosen = report.candidates.find((c) => c.name === winnerName);
  if (!chosen) {
    throw new Error(
      `Arena candidate '${winnerName}' not found. Available: ${report.candidates.map((c) => c.name).join(', ')}`,
    );
  }

  const mergeRes = runGit(paths.worktreeRoot, ['merge', '--no-edit', chosen.branch]);
  if (!mergeRes.ok) {
    throw new Error(
      `Failed to merge winner branch ${chosen.branch}: ${mergeRes.stderr || mergeRes.stdout}`,
    );
  }

  let cleaned = 0;
  for (const c of report.candidates) {
    const res = cleanManagedWorktree(db, paths, `${taskId}-arena-${c.name}`, true);
    cleaned += res.removed.length;
  }

  return { mergedBranch: chosen.branch, cleanedWorktrees: cleaned };
}
