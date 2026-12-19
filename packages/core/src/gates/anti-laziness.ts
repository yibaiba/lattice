import type { AuditableEscape, GateIssue, LatticeConfig } from '../schema/index.js';
import { matchGlobList, normalizeRelPath } from '../util/index.js';

export interface ScanLine {
  file: string;
  line: number;
  text: string;
}

export interface AntiLazinessResult {
  issues: GateIssue[];
  escapes: AuditableEscape[];
}

const TEST_FILE_RE =
  /(?:^|\/)(?:__tests__\/|tests?\/|src\/test\/|.*\.(?:test|spec)\.[cm]?[jt]sx?$|.*_test\.(?:go|py|rs|dart)$|.*_spec\.rb$|.*Tests?\.(?:java|kt|cs|php|swift)$)/i;

// Documentation files frequently quote anti-patterns (e.g., SKILL.md warning against `// ... existing code`).
// Change Specs have their own dedicated anti-laziness validator in `specs/manage.ts`.
const DOC_FILE_RE = /\.(?:md|mdx|txt|rst|adoc)$/i;

const ALLOW_COMMENT_RE =
  /(?:\/\/|#)\s*lattice-allow(?::\s*|\s+)([a-z0-9_*-]+)(?:\s*(?:\(([^)]*)\)|:\s*(.*)|\s+(.*)))?$/i;
const PURE_ALLOW_COMMENT_LINE_RE = /^\s*(?:\/\/|#)\s*lattice-allow(?::\s*|\s+)/i;

const TRUNCATION_PATTERNS: Array<{ re: RegExp; label: string }> = [
  {
    re: /\/\/\s*\.\.\.\s*(?:existing|rest|remaining|more|unchanged|omitted|same|previous|code|implementation)/i,
    label: 'lazy truncation placeholder comment',
  },
  {
    re: /\/\*\s*\.\.\.\s*(?:existing|rest|remaining|unchanged|omitted|same|previous)/i,
    label: 'lazy block truncation placeholder',
  },
  {
    re: /#\s*\.\.\.\s*(?:existing|rest|remaining|unchanged|omitted|same|previous)/i,
    label: 'lazy truncation placeholder comment',
  },
  {
    re: /<!--\s*\.\.\.\s*(?:existing|rest|remaining|unchanged|omitted|same|previous|code|markup|template)/i,
    label: 'lazy HTML/SFC truncation placeholder comment',
  },
];

const UNIMPLEMENTED_PATTERNS: Array<{ re: RegExp; label: string }> = [
  {
    re: /\bthrow\s+new\s+Error\s*\(\s*['"`](?:not\s+implemented|unimplemented|todo|stub\b)[^'"`]*['"`]\s*\)/i,
    label: 'unimplemented Error stub',
  },
  {
    re: /\bthrow\s+new\s+(?:UnsupportedOperationException|NotImplementedException)\s*\(/,
    label: 'Java/C# unimplemented exception stub',
  },
  {
    re: /\braise\s+NotImplementedError\b/,
    label: 'Python NotImplementedError stub',
  },
  {
    re: /\b(?:todo|unimplemented)!\s*\(/,
    label: 'Rust todo!/unimplemented! stub',
  },
  {
    re: /\bpanic\s*\(\s*["'`](?:not\s+implemented|unimplemented|todo\b)[^"'`]*["'`]\s*\)/i,
    label: 'Go unimplemented panic stub',
  },
  {
    re: /\bTODO\s*\([^)]*\)/,
    label: 'Kotlin TODO() unimplemented stub',
  },
  {
    re: /\bUnimplementedError\s*\([^)]*\)|\bfatalError\s*\(\s*["'](?:not\s+implemented|unimplemented|todo)[^"']*["']\s*\)/i,
    label: 'Dart/Swift unimplemented stub',
  },
];

const SUPPRESSION_PATTERNS: Array<{ re: RegExp; ruleId: string; label: string }> = [
  { re: /@ts-ignore\b/, ruleId: 'no-ts-ignore', label: '@ts-ignore suppression' },
  { re: /@ts-nocheck\b/, ruleId: 'no-ts-nocheck', label: '@ts-nocheck suppression' },
  {
    re: /eslint-disable(?:-next-line)?(?:\s*\*\/|\s*$)/,
    ruleId: 'no-blanket-eslint-disable',
    label: 'blanket eslint-disable without specific rule',
  },
  {
    re: /@SuppressWarnings\s*\(\s*["']all["']\s*\)|#\[allow\s*\(\s*warnings\s*\)\]/i,
    ruleId: 'no-blanket-warning-suppress',
    label: 'blanket compiler warning suppression',
  },
  {
    re: /\b(?:test|it|describe)\.skip\s*\(|\b(?:xit|xdescribe|xtest)\s*\(|\btest\.todo\s*\(/,
    ruleId: 'no-skipped-test',
    label: 'skipped or todo test',
  },
  {
    re: /\b(?:test|it|describe)\.only\s*\(|\b(?:fit|fdescribe)\s*\(/,
    ruleId: 'no-focused-test',
    label: 'focused test (.only/fit) that skips the rest of the test suite',
  },
  {
    re: /@pytest\.mark\.skip\b|@(?:Disabled|Ignore)\b|#\[ignore\]|\bt\.Skip\s*\(|\[(?:Fact|Theory)\s*\([^)]*Skip\s*=/,
    ruleId: 'no-skipped-test',
    label: 'skipped test annotation/directive',
  },
];

const TODO_RE = /(?:\/\/|\/\*|#)\s*(?:TODO|FIXME|XXX)\b/i;

/**
 * Checks whether a TODO/FIXME marker appears inside a real comment rather than inside
 * a quoted string literal or RegExp literal (eliminates false positives on docs/tests/parsers).
 */
function hasTodoInActualComment(line: string): boolean {
  if (!TODO_RE.test(line)) return false;
  let inQuote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    const next = line[i + 1];
    if (inQuote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inQuote = ch;
      continue;
    }
    if ((ch === '/' && (next === '/' || next === '*')) || ch === '#') {
      return TODO_RE.test(line.slice(i));
    }
  }
  return false;
}

const TAUTOLOGY_PATTERNS: Array<{ re: RegExp; label: string }> = [
  {
    re: /\bexpect\s*\(\s*(true|false|\d+|'[^']*'|"[^"]*")\s*\)\s*\.to(?:Be|Equal|StrictEqual)\s*\(\s*\1\s*\)/,
    label: 'tautological assertion (always passes)',
  },
  {
    re: /\bexpect\s*\(\s*true\s*\)\s*\.toBeTruthy\s*\(\s*\)/,
    label: 'tautological expect(true).toBeTruthy()',
  },
  {
    re: /^\s*assert\s+True\b/,
    label: 'tautological Python assert True',
  },
];

const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;

function checkEscape(
  prevLineText: string | undefined,
  currentLineText: string,
  ruleId: string,
  taskAllowRules: string[],
): { escaped: boolean; reason?: string } {
  if (taskAllowRules.includes(ruleId) || taskAllowRules.includes('*')) {
    return { escaped: true, reason: 'task allowRules' };
  }
  for (const candidate of [currentLineText, prevLineText ?? '']) {
    const m = candidate.match(ALLOW_COMMENT_RE);
    if (m && (m[1]?.toLowerCase() === ruleId.toLowerCase() || m[1] === '*')) {
      const reason =
        (m[2] ?? m[3] ?? m[4] ?? 'explicit inline escape').trim() || 'explicit inline escape';
      return { escaped: true, reason };
    }
  }
  return { escaped: false };
}

/**
 * Deterministic Anti-Laziness & Anti-Fake-Test Scanner.
 * Used both in real-time `PreToolUse` (before disk write) and in `lt gate` (full diff).
 */
export function scanLinesForLaziness(
  lines: ScanLine[],
  config: LatticeConfig,
  opts: {
    mode: 'pre_edit' | 'gate';
    taskAllowRules?: string[];
  },
): AntiLazinessResult {
  const cfg = config.gates.antiLaziness;
  const allowRules = opts.taskAllowRules ?? [];
  const issues: GateIssue[] = [];
  const escapes: AuditableEscape[] = [];

  // Group by file to inspect adjacent lines and test blocks
  const byFile = new Map<string, ScanLine[]>();
  for (const entry of lines) {
    const norm = normalizeRelPath(entry.file);
    if (DOC_FILE_RE.test(norm) || matchGlobList(norm, cfg.excludeGlobs)) continue;
    const arr = byFile.get(norm) ?? [];
    arr.push({ ...entry, file: norm });
    byFile.set(norm, arr);
  }

  for (const [file, fileLines] of byFile.entries()) {
    const isTestFile = TEST_FILE_RE.test(file);

    for (let i = 0; i < fileLines.length; i++) {
      const cur = fileLines[i]!;
      const prev = i > 0 ? fileLines[i - 1] : undefined;
      const text = cur.text;

      // Skip pure standalone lattice-allow comment lines themselves; inline trailing escapes
      // on code/comment lines must still be scanned so ruleId matching and audit trails run.
      if (PURE_ALLOW_COMMENT_LINE_RE.test(text)) continue;

      // 1. Truncation & unimplemented stubs
      if (cfg.stubs !== 'off') {
        for (const pat of [...TRUNCATION_PATTERNS, ...UNIMPLEMENTED_PATTERNS]) {
          if (pat.re.test(text)) {
            const ruleId = 'no-lazy-stub';
            const esc = checkEscape(prev?.text, text, ruleId, allowRules);
            if (esc.escaped) {
              escapes.push({ ruleId, file, line: cur.line, reason: esc.reason! });
            } else {
              issues.push({
                gate: 'anti-laziness',
                ruleId,
                severity: cfg.stubs,
                message: `Detected ${pat.label}: ${text.trim().slice(0, 100)}`,
                file,
                line: cur.line,
              });
            }
            break;
          }
        }
      }

      // 2. Suppressions & skipped tests
      if (cfg.suppressions !== 'off') {
        for (const pat of SUPPRESSION_PATTERNS) {
          if (pat.re.test(text)) {
            const esc = checkEscape(prev?.text, text, pat.ruleId, allowRules);
            if (esc.escaped) {
              escapes.push({ ruleId: pat.ruleId, file, line: cur.line, reason: esc.reason! });
            } else {
              issues.push({
                gate: 'anti-laziness',
                ruleId: pat.ruleId,
                severity: cfg.suppressions,
                message: `Detected ${pat.label}`,
                file,
                line: cur.line,
              });
            }
          }
        }
      }

      // 3. TODO / FIXME (warn during edit, block in gate by default; ignores string/regex literals)
      const todoSeverity = opts.mode === 'pre_edit' ? cfg.todoInEdit : cfg.todoInGate;
      if (todoSeverity !== 'off' && hasTodoInActualComment(text)) {
        const ruleId = 'no-todo';
        const esc = checkEscape(prev?.text, text, ruleId, allowRules);
        if (esc.escaped) {
          escapes.push({ ruleId, file, line: cur.line, reason: esc.reason! });
        } else {
          issues.push({
            gate: 'anti-laziness',
            ruleId,
            severity: todoSeverity,
            message: `Unresolved TODO/FIXME added: ${text.trim().slice(0, 100)}`,
            file,
            line: cur.line,
          });
        }
      }

      // 4. Empty catch blocks
      if (cfg.emptyCatch !== 'off' && EMPTY_CATCH_RE.test(text)) {
        const ruleId = 'no-empty-catch';
        const esc = checkEscape(prev?.text, text, ruleId, allowRules);
        if (esc.escaped) {
          escapes.push({ ruleId, file, line: cur.line, reason: esc.reason! });
        } else {
          issues.push({
            gate: 'anti-laziness',
            ruleId,
            severity: isTestFile && cfg.fakeTests === 'block' ? 'block' : cfg.emptyCatch,
            message: isTestFile
              ? 'Empty catch block inside test file swallows test failures'
              : 'Empty catch block silently swallows errors',
            file,
            line: cur.line,
          });
        }
      }

      // 5. Fake / tautological tests (only in test files)
      if (isTestFile && cfg.fakeTests !== 'off') {
        for (const pat of TAUTOLOGY_PATTERNS) {
          if (pat.re.test(text)) {
            const ruleId = 'no-fake-test';
            const esc = checkEscape(prev?.text, text, ruleId, allowRules);
            if (esc.escaped) {
              escapes.push({ ruleId, file, line: cur.line, reason: esc.reason! });
            } else {
              issues.push({
                gate: 'anti-fake-test',
                ruleId,
                severity: cfg.fakeTests,
                message: `Detected ${pat.label}`,
                file,
                line: cur.line,
              });
            }
          }
        }
      }
    }

    // 6. Assertion-less newly added test blocks (in test files) using balanced brace scanning
    if (isTestFile && cfg.fakeTests !== 'off') {
      const testStartRe = /\b(?:it|test)\s*\(\s*['"`]([^'"`]+)['"`]\s*,/;
      for (let i = 0; i < fileLines.length; i++) {
        const startObj = fileLines[i]!;
        const m = startObj.text.match(testStartRe);
        if (!m) continue;
        // Skip `.skip` / `.todo` already flagged above
        if (/\b(?:it|test)\.(?:skip|todo)\s*\(/.test(startObj.text)) continue;

        const testName = m[1] ?? 'unnamed';
        let depth = 0;
        let sawOpenBrace = false;
        const bodyParts: string[] = [];

        for (let j = i; j < Math.min(fileLines.length, i + 120); j++) {
          const t = fileLines[j]!.text;
          bodyParts.push(t);
          for (const ch of t) {
            if (ch === '{') {
              depth += 1;
              sawOpenBrace = true;
            } else if (ch === '}') {
              depth -= 1;
            }
          }
          if (sawOpenBrace && depth <= 0) {
            break;
          }
        }

        // Only flag assertion-less tests when the scanned hunk actually contains the complete
        // test block (closing `}` reached); partial Edit hunks of a larger test have assertions below.
        if (!sawOpenBrace || depth > 0) continue;
        const body = bodyParts.join('\n');
        const hasAssertion =
          /\b(?:expect|assert|should|toThrow|rejects|resolves|verify|check|strictEqual|deepEqual|match)\b/.test(
            body,
          );
        if (!hasAssertion) {
          const prevLineObj = i > 0 ? fileLines[i - 1] : undefined;
          const esc = checkEscape(
            prevLineObj?.text,
            startObj.text,
            'no-assertionless-test',
            allowRules,
          );
          if (esc.escaped) {
            escapes.push({
              ruleId: 'no-assertionless-test',
              file,
              line: startObj.line,
              reason: esc.reason!,
            });
          } else {
            issues.push({
              gate: 'anti-fake-test',
              ruleId: 'no-assertionless-test',
              severity: cfg.fakeTests,
              message: `Test "${testName}" contains no assertions (expect/assert)`,
              file,
              line: startObj.line,
            });
          }
        }
      }
    }
  }

  return { issues, escapes };
}

export function scanContentForLaziness(
  file: string,
  content: string,
  config: LatticeConfig,
  opts: { mode: 'pre_edit' | 'gate'; taskAllowRules?: string[] },
): AntiLazinessResult {
  const lines: ScanLine[] = content.split(/\r?\n/).map((text, idx) => ({
    file,
    line: idx + 1,
    text,
  }));
  return scanLinesForLaziness(lines, config, opts);
}
