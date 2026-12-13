import path from 'node:path';
import type { GateIssue, LatticeConfig, TaskRecord } from '../schema/index.js';
import { computeChangeSpecHash } from '../specs/index.js';
import {
  matchGlobList,
  normalizeRelPath,
  type AddedDiffLine,
  type RepoPaths,
} from '../util/index.js';

const SECRET_PATTERNS: Array<{ re: RegExp; ruleId: string; label: string }> = [
  {
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/,
    ruleId: 'secret-private-key',
    label: 'private key block',
  },
  {
    re: /\b(?:sk-[A-Za-z0-9]{24,}|sk-ant-[A-Za-z0-9_-]{24,}|ghp_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16})\b/,
    ruleId: 'secret-api-token',
    label: 'high-confidence API key or token',
  },
  {
    re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s'"]+:(?!\$\{|<\w+>|password|changeme|placeholder)[^\s'"@]{6,}@/i,
    ruleId: 'secret-db-url',
    label: 'database connection string with inline password',
  },
];

export function checkFileBoundaries(
  touchedFiles: string[],
  config: LatticeConfig,
  task: TaskRecord | null,
): GateIssue[] {
  const issues: GateIssue[] = [];

  for (const rawFile of touchedFiles) {
    const file = normalizeRelPath(rawFile);

    // 1. Repo-wide forbidden paths (e.g. .env, .secrets/**)
    if (matchGlobList(file, config.gates.forbiddenPaths)) {
      issues.push({
        gate: 'boundary',
        ruleId: 'forbidden-repo-path',
        severity: 'block',
        message: `Forbidden repository path touched: ${file}`,
        file,
      });
      continue;
    }

    if (!task) continue;

    // Allow .lattice/ metadata paths through task allow/deny checks except spec tampering (checked separately)
    if (file.startsWith('.lattice/')) continue;

    // 2. Task explicit deny globs
    if (task.denyGlobs.length > 0 && matchGlobList(file, task.denyGlobs)) {
      issues.push({
        gate: 'boundary',
        ruleId: 'task-deny-path',
        severity: 'block',
        message: `Task ${task.id} forbids modifying '${file}'`,
        file,
      });
      continue;
    }

    // 3. Task allow globs (strict or warn)
    if (task.allowGlobs.length > 0 && !matchGlobList(file, task.allowGlobs)) {
      issues.push({
        gate: 'boundary',
        ruleId: 'task-outside-allow',
        severity: task.strictBoundary ? 'block' : 'warn',
        message: `File '${file}' is outside task ${task.id} allow globs (${task.allowGlobs.join(', ')})`,
        file,
      });
    }
  }

  return issues;
}

export function scanAddedLinesForSecrets(added: AddedDiffLine[]): GateIssue[] {
  const issues: GateIssue[] = [];
  for (const entry of added) {
    if (entry.file.endsWith('.example') || entry.file.includes('fixtures/')) continue;
    for (const pat of SECRET_PATTERNS) {
      if (pat.re.test(entry.text)) {
        issues.push({
          gate: 'secrets',
          ruleId: pat.ruleId,
          severity: 'block',
          message: `Potential ${pat.label} detected in ${entry.file}:${entry.line}`,
          file: entry.file,
          line: entry.line,
        });
      }
    }
  }
  return issues;
}

export function checkSpecTamper(paths: RepoPaths, task: TaskRecord | null): GateIssue[] {
  if (!task || !task.specPath || !task.specHash) return [];
  const absSpec = path.resolve(paths.worktreeRoot, task.specPath);
  const currentHash = computeChangeSpecHash(absSpec);
  if (currentHash && currentHash !== task.specHash) {
    return [
      {
        gate: 'spec-integrity',
        ruleId: 'spec-tampered',
        severity: 'block',
        message: `Task ${task.id} spec '${task.specPath}' was modified after claim (expected ${task.specHash.slice(0, 8)}, got ${currentHash.slice(0, 8)}). Architect approval required.`,
        file: task.specPath,
      },
    ];
  }
  return [];
}
