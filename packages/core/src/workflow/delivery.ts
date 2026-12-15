import type { TaskRecord, GateReport } from '../schema/index.js';
import { isHarnessScaffoldPath } from '../gates/boundary.js';
import { getHeadSha, runGitOrThrow, type RepoPaths } from '../util/index.js';

export function deliveryEvidence(paths: RepoPaths, task: TaskRecord, gate: GateReport | null) {
  const baseSha = task.baseSha;
  const headSha = paths.isGitRepo ? getHeadSha(paths.worktreeRoot) : 'NO_GIT';
  const files =
    baseSha && paths.isGitRepo && headSha !== baseSha
      ? runGitOrThrow(paths.worktreeRoot, [
          'diff',
          '--name-only',
          '--no-renames',
          '-z',
          baseSha,
          headSha,
          '--',
        ])
          .split('\0')
          .filter((f) => f && !isHarnessScaffoldPath(f))
      : [];
  const logs =
    gate?.acResults
      .filter((ac) => ac.passed && ac.mode === 'command' && ac.exitCode === 0 && ac.logRunId)
      .map((ac) => ac.logRunId) ?? [];
  const kind = task.delivery ?? 'implementation';
  const valid = kind === 'verification' ? logs.length > 0 : files.length > 0;
  if (!valid || (gate && (!gate.passed || gate.headSha !== headSha))) return null;
  return { kind, exitCode: 0, baseSha, headSha, files, logs, gateId: gate?.id };
}
