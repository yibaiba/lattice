import type { GateIssue, TaskRecord } from '../schema/index.js';
import { sliceReference } from '../context/slicer.js';

export interface GroundingResult {
  passed: boolean;
  checkedRefs: number;
  issues: GateIssue[];
}

/**
 * Pre-code Anti-Hallucination Grounding Gate:
 * Mechanically verifies that every file path, heading, line range, and symbol reference
 * declared in a task's context manifest actually exists in the repository before coding starts.
 */
export function verifyTaskGrounding(repoRoot: string, task: TaskRecord): GroundingResult {
  const allRefs = [
    ...new Set([
      ...task.context.common,
      ...task.context.implement,
      ...task.context.review,
      ...task.context.debug,
    ]),
  ];

  const issues: GateIssue[] = [];
  for (const ref of allRefs) {
    const res = sliceReference(repoRoot, ref, 256);
    if (!res.found) {
      issues.push({
        gate: 'grounding',
        ruleId: 'ground-ref-missing',
        severity: 'block',
        message: `Unverified reference '${ref}': ${res.error ?? 'not found'}`,
        file: res.file,
      });
    }
  }

  return {
    passed: issues.length === 0,
    checkedRefs: allRefs.length,
    issues,
  };
}
