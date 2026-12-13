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

const SENSITIVE_ASSIGN_RE =
  /\b(?:api[_-]?key|auth[_-]?token|access[_-]?token|secret[_-]?key|client[_-]?secret|webhook[_-]?secret|private[_-]?key|jwt[_-]?secret|signing[_-]?secret|password|passwd)\b\s*[:=]\s*['"]([A-Za-z0-9+/=._-]{24,160})['"]/i;

const SAFE_PLACEHOLDER_RE =
  /(?:example|placeholder|changeme|replace[_-]?me|your[_-]?|dummy|fake|sample|test[_-]|mock[_-]|xxxx|000000|123456)/i;

const TEST_OR_EXAMPLE_FILE_RE =
  /\.example$|(?:^|\/)(?:fixtures?|__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

export function shannonEntropy(value: string): number {
  if (!value) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = value.length;
  for (const cnt of counts.values()) {
    const p = cnt / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function hasMixedCharClasses(val: string): boolean {
  let classes = 0;
  if (/[a-z]/.test(val)) classes += 1;
  if (/[A-Z]/.test(val)) classes += 1;
  if (/[0-9]/.test(val)) classes += 1;
  if (/[^A-Za-z0-9]/.test(val)) classes += 1;
  return classes >= 2;
}

export function scanAddedLinesForSecrets(added: AddedDiffLine[]): GateIssue[] {
  const issues: GateIssue[] = [];
  for (const entry of added) {
    if (entry.file.endsWith('.example') || entry.file.includes('fixtures/')) continue;
    let flagged = false;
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
        flagged = true;
      }
    }
    if (!flagged && !TEST_OR_EXAMPLE_FILE_RE.test(entry.file)) {
      const m = entry.text.match(SENSITIVE_ASSIGN_RE);
      const val = m?.[1];
      if (
        val &&
        !SAFE_PLACEHOLDER_RE.test(val) &&
        hasMixedCharClasses(val) &&
        shannonEntropy(val) >= 3.8
      ) {
        issues.push({
          gate: 'secrets',
          ruleId: 'secret-high-entropy',
          severity: 'block',
          message: `High-entropy hardcoded secret detected in ${entry.file}:${entry.line} (entropy ${shannonEntropy(val).toFixed(2)})`,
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
