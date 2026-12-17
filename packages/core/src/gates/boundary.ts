import type { GateIssue, LatticeConfig, TaskRecord } from '../schema/index.js';
import { computeChangeSpecHash, getChangeFilePath } from '../specs/change.js';
import {
  matchGlobList,
  normalizeRelPath,
  type AddedDiffLine,
  type RepoPaths,
} from '../util/index.js';

export const HARNESS_SCAFFOLD_DIR_RE =
  /^(?:\.lattice|\.pi|\.claude|\.agents|\.codex|\.cursor|\.gemini)(?:\/|$)/;

/**
 * Root instruction/MCP files created or patched by `lt init` / `lt upgrade`.
 * Excluded from dirty-working-tree hygiene checks so upgrading Lattice never deadlocks
 * `lt done` / `lt gate`, while still scanned by security & boundary rules.
 */
export const HARNESS_MANAGED_ROOT_FILES = new Set([
  'AGENTS.md',
  'CLAUDE.md',
  '.mcp.json',
  'opencode.json',
]);

export function isHarnessScaffoldPath(relPath: string): boolean {
  return HARNESS_SCAFFOLD_DIR_RE.test(normalizeRelPath(relPath));
}

export function isHarnessHygieneExcludedPath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath);
  return HARNESS_SCAFFOLD_DIR_RE.test(norm) || HARNESS_MANAGED_ROOT_FILES.has(norm);
}

const HIGH_CONFIDENCE_API_TOKEN_RE_SRC =
  '\\b(?:sk-ant-[A-Za-z0-9_-]{24,}|sk-[A-Za-z0-9_-]{24,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{35})\\b';

const SECRET_PATTERNS: Array<{ re: RegExp; ruleId: string; label: string }> = [
  {
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/,
    ruleId: 'secret-private-key',
    label: 'private key block',
  },
  {
    re: new RegExp(HIGH_CONFIDENCE_API_TOKEN_RE_SRC),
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

    // 2. Task explicit deny globs (always enforced even on hidden dirs)
    if (
      !file.startsWith('.lattice/') &&
      task.denyGlobs.length > 0 &&
      matchGlobList(file, task.denyGlobs)
    ) {
      issues.push({
        gate: 'boundary',
        ruleId: 'task-deny-path',
        severity: 'block',
        message: `Task ${task.id} forbids modifying '${file}'`,
        file,
      });
      continue;
    }

    // Allow Lattice & AI-client harness scaffolding dirs and managed root files through
    // task allow-glob checks (forbiddenPaths, denyGlobs & spec tamper are still enforced above)
    if (isHarnessHygieneExcludedPath(file)) continue;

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

const REDACT_TOKEN_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  {
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g,
    replacement: '[REDACTED:private-key]',
  },
  {
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g,
    replacement: '[REDACTED:private-key]',
  },
  {
    re: new RegExp(HIGH_CONFIDENCE_API_TOKEN_RE_SRC, 'g'),
    replacement: '[REDACTED:api-token]',
  },
  {
    re: /\b(Bearer\s+)(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|[A-Za-z0-9._~+/=-]{24,})\b/gi,
    replacement: '$1[REDACTED:bearer-token]',
  },
  {
    re: /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s'"]+:)(?!\$\{|<\w+>|password|changeme|placeholder)[^\s'"@]{6,}(@)/gi,
    replacement: '$1[REDACTED:db-password]$2',
  },
];

const REDACT_ASSIGN_RE =
  /(\b(?:api[_-]?key|auth[_-]?token|access[_-]?token|secret[_-]?key|client[_-]?secret|webhook[_-]?secret|private[_-]?key|jwt[_-]?secret|signing[_-]?secret|password|passwd)\b\s*[:=]\s*['"]?)([A-Za-z0-9+/=._-]{24,160})(['"]?)/gi;

/**
 * Redacts high-confidence secrets and high-entropy credential assignments from logs & telemetry
 * while preserving exact newline structure so FTS5 line numbers stay intact.
 */
export function redactSecrets(text: string): { redacted: string; redactedCount: number } {
  if (!text) return { redacted: text, redactedCount: 0 };
  let out = text;
  let count = 0;

  for (const pat of REDACT_TOKEN_PATTERNS) {
    out = out.replace(pat.re, (...args) => {
      count += 1;
      const match = String(args[0] ?? '');
      // Preserve newline count inside multiline PEM blocks
      const newlineCount = (match.match(/\n/g) ?? []).length;
      const base =
        pat.replacement.includes('$1') || pat.replacement.includes('$2')
          ? pat.replacement
              .replace(/\$1/g, String(args[1] ?? ''))
              .replace(/\$2/g, String(args[2] ?? ''))
          : pat.replacement;
      return newlineCount > 0 ? base + '\n'.repeat(newlineCount) : base;
    });
  }

  out = out.replace(REDACT_ASSIGN_RE, (full, prefix: string, val: string, suffix: string) => {
    if (SAFE_PLACEHOLDER_RE.test(val)) return full;
    if (!hasMixedCharClasses(val) || shannonEntropy(val) < 3.8) return full;
    count += 1;
    return `${prefix}[REDACTED:secret]${suffix}`;
  });

  return { redacted: out, redactedCount: count };
}

export function checkSpecTamper(paths: RepoPaths, task: TaskRecord | null): GateIssue[] {
  if (!task || !task.specPath || !task.specHash) return [];
  // Linked worktrees share the change document, including edits not committed to Git.
  const currentHash = computeChangeSpecHash(getChangeFilePath(paths, task.id));
  if (currentHash === null) {
    return [
      {
        gate: 'spec-integrity',
        ruleId: 'spec-file-missing',
        severity: 'block',
        message: `Change spec file not found: ${task.specPath}. Restore the locked spec for ${task.id}.`,
        file: task.specPath,
      },
    ];
  }
  if (currentHash !== task.specHash) {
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
