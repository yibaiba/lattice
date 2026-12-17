import type { DatabaseSync } from 'node:sqlite';
import {
  type AcCheckResult,
  type GateIssue,
  type GateMutationSummary,
  type GateReport,
  type HarnessProfile,
  type LatticeConfig,
  type TaskRecord,
} from '../schema/index.js';
import { findUnmodifiedDownstreamCallers } from '../context/blast.js';
import { runCapturedCommand, verifyTddRedGreenProof } from '../context/log-sandbox.js';
import { runTargetedMutationProbe } from './mutate.js';
import { appendEvent, getTaskById } from '../store/index.js';
import { collectGateDiff } from '../util/git-diff.js';
import { getHeadSha, matchGlobList, nowIso, shortId, type RepoPaths } from '../util/index.js';
import { createCheckpoint } from '../workspace/checkpoint.js';
import { assessEditRisk, recordAimdClean, resolveEffectiveProfile } from '../hooks/profile.js';
import { loadLocalIdentity } from '../util/config-io.js';
import { scanLinesForLaziness } from './anti-laziness.js';
import {
  checkFileBoundaries,
  isHarnessHygieneExcludedPath,
  isHarnessScaffoldPath,
  scanAddedLinesForSecrets,
} from './boundary.js';
import { verifyTaskGrounding } from './ground.js';
import { probeFileImports } from './import-probe.js';
import { checkGateInputs } from './inputs.js';

export interface RunGateOptions {
  candidateId?: string;
  leaseId?: string | null;
  taskId?: string;
  baseRef?: string;
  stagedOnly?: boolean;
  quick?: boolean;
  scoped?: boolean;
  mutate?: boolean;
  maxMutants?: number;
  testCommand?: string;
  profile?: HarnessProfile;
  actor: string;
  manualEvidence?: Record<string, string>;
}

/**
 * 7-in-1 Zero-Token Deterministic Gate Runner:
 * 1. Spec integrity (anti-tamper hash lock)
 * 2. Pre-code grounding (context refs exist)
 * 3. File boundaries & working tree hygiene
 * 4. Secret leak scanner
 * 5. Anti-laziness & anti-fake-test diff scanner (+ auditable escapes)
 * 6. Fast import hallucination probe on touched code files
 * 7. AC verify commands & configured repo gate commands (captured into FTS5 log sandbox)
 *
 * Results are bound to HEAD SHA and automatically create a green shadow checkpoint on pass.
 */
export function runDeterministicGate(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: RunGateOptions,
): GateReport {
  const startMs = Date.now();
  const task: TaskRecord | null = opts.taskId ? getTaskById(db, opts.taskId) : null;
  if (opts.taskId !== undefined && !task) throw new Error(`Task not found: ${opts.taskId}`);
  const baseRef = opts.baseRef ?? task?.baseSha ?? 'HEAD';
  const headSha = paths.isGitRepo ? getHeadSha(paths.worktreeRoot) : 'NO_GIT';
  const stagedOnly = Boolean(opts.stagedOnly);
  const scoped = Boolean(opts.scoped);
  if (scoped && (!task || task.allowGlobs.length === 0)) {
    throw new Error('--scoped requires an active/specified task with non-empty allow globs.');
  }
  const fullGate = !stagedOnly && !opts.quick;
  const requireCleanTree = fullGate && config.gates.requireCleanTree && !scoped;

  const issues: GateIssue[] = [];
  const acResults: AcCheckResult[] = [];
  let mutationSummary: GateMutationSummary | undefined;

  // 1. Spec integrity and working tree hygiene
  const rawDiff = collectGateDiff(paths, {
    headSha,
    baseRef,
    stagedOnly,
  });
  const inScope = (file: string) =>
    !scoped || !task || isHarnessScaffoldPath(file) || matchGlobList(file, task.allowGlobs);
  const staged = rawDiff.staged;
  const touchedFiles = scoped ? rawDiff.touchedFiles.filter(inScope) : rawDiff.touchedFiles;
  const dirtyFiles = rawDiff.dirtyFiles;
  const added = scoped ? rawDiff.added.filter((line) => inScope(line.file)) : rawDiff.added;
  const deletedFiles = scoped ? rawDiff.deletedFiles.filter(inScope) : rawDiff.deletedFiles;
  if (scoped && task) {
    const unrelatedDirty = dirtyFiles.filter(
      (f) => !isHarnessHygieneExcludedPath(f) && !matchGlobList(f, task.allowGlobs),
    );
    if (unrelatedDirty.length > 0) {
      issues.push({
        gate: 'hygiene',
        ruleId: 'scoped-dirty-tree',
        severity: 'warn',
        message: `Scoped gate restricted diff/hygiene checks to ${task.id} allow globs (${unrelatedDirty.length} unrelated dirty file(s) excluded). Consider 'lt wt create ${task.id}' or committing WIP before merge.`,
      });
    }
    const inScopeDirty = dirtyFiles.filter(
      (f) => !isHarnessHygieneExcludedPath(f) && matchGlobList(f, task.allowGlobs),
    );
    if (fullGate && inScopeDirty.length > 0) {
      issues.push({
        gate: 'hygiene',
        ruleId: 'scoped-uncommitted-files',
        severity: 'warn',
        message: `Scoped gate verified ${inScopeDirty.length} uncommitted in-scope file(s) (${inScopeDirty.slice(0, 5).join(', ')}). Commit your task changes before 'lt done' so archived Outcome records the final commit SHA.`,
      });
    }
  }
  issues.push(...checkGateInputs(paths, task, { requireCleanTree, dirtyFiles }));

  // 2. Grounding check
  if (task) {
    const ground = verifyTaskGrounding(paths.worktreeRoot, task);
    issues.push(...ground.issues);
  }

  // 3. Flag deleted test files as suspicious unless explicitly allowed
  for (const deleted of deletedFiles) {
    if (
      /(?:test|spec)\.[cm]?[jt]sx?$/i.test(deleted) &&
      !task?.allowRules.includes('allow-delete-test')
    ) {
      issues.push({
        gate: 'anti-fake-test',
        ruleId: 'deleted-test-file',
        severity: 'block',
        message: `Test file deleted: ${deleted} (add allowRules: [allow-delete-test] if intentional)`,
        file: deleted,
      });
    }
  }

  // 4. File boundaries & forbidden paths
  issues.push(...checkFileBoundaries(touchedFiles, config, task));

  // 5. Secrets scan
  if (config.gates.secretScan) {
    issues.push(...scanAddedLinesForSecrets(added));
  }

  // 6. Anti-laziness & anti-fake-test scan (exclude harness scaffold files like .lattice/stream.jsonl so past gate logs never self-trigger)
  const nonScaffoldAdded = added.filter((line) => !isHarnessScaffoldPath(line.file));
  const lazy = scanLinesForLaziness(nonScaffoldAdded, config, {
    mode: 'gate',
    taskAllowRules: task?.allowRules ?? [],
  });
  issues.push(...lazy.issues);

  // 7. Sub-second import probe across touched source files
  for (const file of touchedFiles) {
    if (isHarnessScaffoldPath(file)) continue;
    const readStaged = staged?.get(file);
    if (readStaged === null) continue;
    const importIssues = probeFileImports(paths.worktreeRoot, file, readStaged);
    for (const imp of importIssues) {
      issues.push({
        gate: 'import-probe',
        ruleId: imp.kind,
        severity: 'block',
        message: imp.message,
        file: imp.file,
        line: imp.line,
      });
    }
  }

  // 7b. Downstream Blast Radius contract-drift advisory
  if (config.gates.warnDownstreamCallers && touchedFiles.length > 0) {
    issues.push(...findUnmodifiedDownstreamCallers(db, paths.worktreeRoot, touchedFiles));
  }

  // 8. Runnable ACs & repo gate commands (skipped in --quick / --staged pre-commit mode)
  if (fullGate) {
    if (task) {
      for (const ac of task.acs) {
        if (ac.verify) {
          const digest = runCapturedCommand(db, {
            cwd: paths.worktreeRoot,
            command: ac.verify,
            timeoutSec: 120,
            taskId: opts.candidateId ?? task.id,
          });
          const countDrop =
            typeof ac.baselinePassCount === 'number' &&
            digest.passCount !== null &&
            digest.passCount < ac.baselinePassCount;

          const passed = digest.exitCode === 0 && !countDrop;
          acResults.push({
            acId: ac.id,
            passed,
            mode: 'command',
            exitCode: digest.exitCode,
            logRunId: digest.runId,
          });

          if (!passed) {
            issues.push({
              gate: 'ac',
              ruleId: countDrop ? 'ac-pass-count-dropped' : 'ac-verify-failed',
              severity: 'block',
              message: countDrop
                ? `AC ${ac.id} pass count dropped (${digest.passCount} < baseline ${ac.baselinePassCount})`
                : `AC ${ac.id} verify command failed (exit ${digest.exitCode}, log: ${digest.runId})`,
              logRunId: digest.runId,
            });
          }
        } else {
          const ev = opts.manualEvidence?.[ac.id];
          const passed = Boolean(ev && ev.trim().length > 0);
          acResults.push({
            acId: ac.id,
            passed,
            mode: 'manual',
            evidence: ev,
          });
          if (!passed) {
            issues.push({
              gate: 'ac',
              ruleId: 'ac-evidence-missing',
              severity: task.rigor === 'L2' ? 'block' : 'warn',
              message: `Manual AC ${ac.id} ("${ac.text}") missing verification evidence (pass --evidence "${ac.id}:<note>" on 'lt done' or add ::<verifyCmd>)`,
            });
          }
        }
      }
    }

    const rigor = task?.rigor ?? config.defaultRigor;
    for (const cmdDef of config.gates.commands) {
      if (!cmdDef.requiredFor.includes(rigor)) continue;
      const digest = runCapturedCommand(db, {
        cwd: paths.worktreeRoot,
        command: cmdDef.cmd,
        timeoutSec: cmdDef.timeoutSec,
        taskId: opts.candidateId ?? task?.id,
      });
      if (digest.exitCode !== 0) {
        issues.push({
          gate: 'command',
          ruleId: `cmd-${cmdDef.name}`,
          severity: 'block',
          message: `Gate command '${cmdDef.name}' failed (exit ${digest.exitCode}, log: ${digest.runId})`,
          logRunId: digest.runId,
        });
      }
    }

    // 9. Optional mechanical TDD Red -> Green proof for L2 tasks
    if (task && task.rigor === 'L2' && config.gates.requireTddProofForL2) {
      const tdd = verifyTddRedGreenProof(db, task.id);
      if (!tdd.satisfied) {
        issues.push({
          gate: 'tdd',
          ruleId: 'tdd-red-green-missing',
          severity: 'block',
          message:
            'L2 TDD proof required: record at least one failing test run (RED) followed by a passing run (GREEN) via `lt run` / MCP `exec` for the same test command.',
        });
      }
    }

    // 10. Optional Targeted Diff Mutation Probe (--mutate, adaptiveHarness, or guided profile)
    const identity = loadLocalIdentity(paths);
    const resolvedProfile = resolveEffectiveProfile(db, paths, config, identity, task, {
      relPaths: touchedFiles,
    });
    const effectiveProfile = opts.profile ?? resolvedProfile.profile;
    const risk = assessEditRisk(db, touchedFiles, task);
    const shouldMutate =
      Boolean(opts.mutate) ||
      Boolean(
        task?.assigneeModel &&
        task.rigor === 'L2' &&
        config.adaptiveHarness[task.assigneeModel]?.mutateOnGate,
      ) ||
      Boolean(effectiveProfile === 'guided' && task && task.rigor !== 'L0');
    if (shouldMutate && !issues.some((i) => i.severity === 'block')) {
      const mut = runTargetedMutationProbe(db, paths, config, {
        taskId: task?.id,
        baseRef,
        maxMutants: opts.maxMutants,
        testCommand: opts.testCommand,
      });
      issues.push(...mut.issues);
      mutationSummary = {
        testedCount: mut.testedCount,
        killedCount: mut.killedCount,
        survivedCount: mut.survivedCount,
        killScore: mut.killScore,
        sandboxStrategy: mut.sandboxStrategy,
        skippedReason: mut.skippedReason,
      };
    } else if (
      !shouldMutate &&
      !issues.some((i) => i.severity === 'block') &&
      (risk.highRiskPath || risk.highBlastCallers >= 5)
    ) {
      issues.push({
        gate: 'mutation',
        ruleId: 'high-risk-mutate-hint',
        severity: 'warn',
        message: risk.highRiskPath
          ? "Touched high-risk path; consider running 'lt gate --mutate' for mutation proofing."
          : `Touched high-blast file (${risk.highBlastCallers} downstream callers); consider 'lt gate --mutate'.`,
      });
    }
  }

  if (fullGate && !issues.some((i) => i.severity === 'block')) {
    issues.push(...checkGateInputs(paths, task, { requireCleanTree, expectedHead: headSha }));
  }
  const passed = !issues.some((i) => i.severity === 'block');
  if (passed && !opts.candidateId) {
    recordAimdClean(db, { taskId: task?.id, weight: 5 });
  }
  const report: GateReport = {
    id: shortId('gate'),
    taskId: task?.id,
    headSha,
    baseRef,
    passed,
    issues,
    acResults,
    escapes: lazy.escapes,
    touchedFiles,
    mutation: mutationSummary,
    durationMs: Date.now() - startMs,
    createdAt: nowIso(),
  };

  if (fullGate && !opts.candidateId) {
    appendEvent(db, paths.streamPath, config.syncMode, {
      type: 'task.gated',
      leaseId: opts.leaseId,
      taskId: task?.id,
      actor: opts.actor,
      role: 'implementer',
      payload: { report },
    });

    if (passed && paths.isGitRepo) {
      try {
        createCheckpoint(db, paths, { taskId: task?.id, label: `green-gate:${report.id}` });
      } catch {
        // Non-fatal if repo is unborn
      }
    }
  }

  return report;
}
