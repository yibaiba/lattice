import type { GateIssue, TaskRecord } from '../schema/index.js';
import { getHeadSha, isWorkingTreeClean, matchGlobList, type RepoPaths } from '../util/index.js';
import { checkSpecTamper, isHarnessHygieneExcludedPath } from './boundary.js';

const DIRTY_PATH_PREVIEW = 5;

interface GateInputs {
  requireCleanTree: boolean;
  dirtyFiles?: readonly string[];
  expectedHead?: string;
}

/** Reuse the initial diff during scanning, then read fresh state before accepting evidence. */
export function checkGateInputs(
  paths: RepoPaths,
  task: TaskRecord | null,
  inputs: GateInputs,
): GateIssue[] {
  const issues = checkSpecTamper(paths, task);
  if (!paths.isGitRepo) return issues;
  if (inputs.expectedHead && getHeadSha(paths.worktreeRoot) !== inputs.expectedHead) {
    issues.push({
      gate: 'hygiene',
      ruleId: 'gate-head-changed',
      severity: 'block',
      message: 'HEAD changed during verification. Re-run the gate on the intended commit.',
    });
  }
  if (!inputs.requireCleanTree) return issues;
  const dirty = inputs.dirtyFiles ?? isWorkingTreeClean(paths.worktreeRoot).dirtyFiles;
  const files = dirty.filter((file) => !isHarnessHygieneExcludedPath(file));
  if (files.length) {
    const hasUnrelatedDirty =
      Boolean(task && task.allowGlobs.length > 0) &&
      files.some((file) => !matchGlobList(file, task!.allowGlobs));
    const hint = hasUnrelatedDirty
      ? ` Commit/stash changes, isolate via 'lt wt create ${task!.id}', or run 'lt gate ${task!.id} --scoped' to verify only this task's allow globs.`
      : ' Commit or stash changes before the final gate.';
    issues.push({
      gate: 'hygiene',
      ruleId: 'dirty-working-tree',
      severity: 'block',
      message: `Uncommitted changes detected (${files.slice(0, DIRTY_PATH_PREVIEW).join(', ')}).${hint}`,
    });
  }
  return issues;
}
