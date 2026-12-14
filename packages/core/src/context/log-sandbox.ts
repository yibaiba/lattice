import { spawnSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from '../gates/boundary.js';
import { getHeadSha, normalizeErrorFingerprint, nowIso, shortId } from '../util/index.js';

export interface ErrorDiagnostic {
  file?: string;
  line?: number;
  code?: string;
  message: string;
}

export interface LogDigest {
  runId: string;
  command: string;
  exitCode: number;
  durationMs: number;
  totalLines: number;
  errorFingerprint: string | null;
  diagnostics: ErrorDiagnostic[];
  tail: string[];
  passCount: number | null;
  failCount: number | null;
  redactedSecretsCount?: number;
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, 'g');

/**
 * Language-aware smart error parser for tsc, Vitest/Jest, ESLint, Playwright, Go, Rust, Python.
 * Turns thousands of log lines into a concise deduplicated fault table.
 */
export function parseMultiLangDiagnostics(rawOutput: string): {
  diagnostics: ErrorDiagnostic[];
  passCount: number | null;
  failCount: number | null;
} {
  const lines = rawOutput.split(/\r?\n/);
  const seen = new Set<string>();
  const diagnostics: ErrorDiagnostic[] = [];
  let passCount: number | null = null;
  let failCount: number | null = null;

  const add = (d: ErrorDiagnostic) => {
    const key = `${d.file ?? ''}:${d.line ?? ''}:${d.code ?? ''}:${d.message}`;
    if (seen.has(key) || diagnostics.length >= 15) return;
    seen.add(key);
    diagnostics.push(d);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '')
      .replace(ANSI_ESCAPE_RE, '')
      .trim()
      .replace(/^Write-Error:\s*/i, '');
    if (!line) continue;

    // Test summary counts (Vitest / Jest / Pytest / Go)
    const vitestTests = line.match(/Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed/i);
    if (vitestTests) {
      if (vitestTests[1]) failCount = Number.parseInt(vitestTests[1], 10);
      if (vitestTests[2]) passCount = Number.parseInt(vitestTests[2], 10);
    }
    const pytestSum = line.match(/(\d+)\s+passed(?:.*?(\d+)\s+failed)?/i);
    if (pytestSum && /==/.test(line)) {
      if (pytestSum[1]) passCount = Number.parseInt(pytestSum[1], 10);
      if (pytestSum[2]) failCount = Number.parseInt(pytestSum[2], 10);
    }

    // TypeScript / C# / MSBuild / F# paren format:
    //   src/foo.ts(12,5): error TS2345: ...
    //   Controllers/PaymentController.cs(5,36): error CS1061: ...
    const parenDiag = line.match(
      /^([^\s(]+)\((\d+)(?:,\d+)?\):\s+error\s+(TS\d+|CS\d+|MSB\d+|FS\d+|VB\d+):\s+(.+)$/i,
    );
    if (parenDiag) {
      add({
        file: parenDiag[1],
        line: Number.parseInt(parenDiag[2]!, 10),
        code: parenDiag[3]?.toUpperCase(),
        message: parenDiag[4]!,
      });
      continue;
    }

    // PHP fatal/parse error: Fatal error: Uncaught Error: ... in /app/Foo.php on line 42
    const phpErr = line.match(
      /^(?:PHP\s+)?(?:Fatal|Parse)\s+error:\s+(.+?)\s+in\s+(\S+)\s+on\s+line\s+(\d+)/i,
    );
    if (phpErr) {
      add({
        file: phpErr[2],
        line: Number.parseInt(phpErr[3]!, 10),
        code: 'PHP',
        message: phpErr[1]!,
      });
      continue;
    }

    // TypeScript / Go / Rust / Java / ESLint colon format:
    //   src/foo.ts:12:5 - error TS2345: ...
    //   ./pkg/calc_test.go:42: expected 5 got 4
    //   src/App.java:25: error: incompatible types
    const colonErr = line.match(
      /^([^\s:]+):(\d+)(?::\d+)?(?::|\s*(?:-|\s))\s*(?:error\s+)?(TS\d+|E\d+)?[:\s]+(.+)$/i,
    );
    if (
      colonErr &&
      /\b(error|failed|fail|undefined|cannot|expected|incompatible|panic)\b/i.test(line)
    ) {
      add({
        file: colonErr[1],
        line: Number.parseInt(colonErr[2]!, 10),
        code: colonErr[3] || undefined,
        message: colonErr[4]!,
      });
      continue;
    }

    // Pytest short summary: FAILED tests/test_auth.py::test_token - AssertionError: ...
    const pytestFail = line.match(/^FAILED\s+([^\s:]+)::([^\s]+)(?:\s*-\s*(.+))?$/);
    if (pytestFail) {
      add({
        file: pytestFail[1],
        message: pytestFail[3] ? `${pytestFail[2]} - ${pytestFail[3]}` : pytestFail[2]!,
      });
      continue;
    }

    // Vitest / Jest FAIL line
    const failLine = line.match(/^(?:FAIL|×|✕)\s+(.+)$/);
    if (failLine) {
      add({ message: failLine[1]! });
      continue;
    }

    // Python Traceback file line
    const pyFile = line.match(/^File "([^"]+)", line (\d+)/);
    if (pyFile) {
      const next = (lines[i + 2] ?? lines[i + 1] ?? '').trim();
      add({
        file: pyFile[1],
        line: Number.parseInt(pyFile[2]!, 10),
        message: next || line,
      });
      continue;
    }

    // Rust error[E0308]: ... followed by ` --> src/main.rs:18:9`
    const rustErr = line.match(/^error\[(E\d+)\]:\s+(.+)$/);
    if (rustErr) {
      const nextLoc = (lines[i + 1] ?? '').trim().match(/^-->\s*([^\s:]+):(\d+)(?::\d+)?/);
      add({
        file: nextLoc?.[1],
        line: nextLoc?.[2] ? Number.parseInt(nextLoc[2], 10) : undefined,
        code: rustErr[1],
        message: rustErr[2]!,
      });
      continue;
    }

    // Generic assertion / uncaught error
    if (/^(?:AssertionError|TypeError|ReferenceError|SyntaxError|Error):/.test(line)) {
      add({ message: line.slice(0, 200) });
    }
  }

  return { diagnostics, passCount, failCount };
}

export function storeLogOutput(
  db: DatabaseSync,
  opts: {
    command: string;
    output: string;
    exitCode: number;
    durationMs: number;
    taskId?: string;
    treeSha?: string | null;
  },
): LogDigest {
  const runId = shortId('run');
  const { redacted: safeOutput, redactedCount } = redactSecrets(opts.output);
  const { redacted: safeCommand } = redactSecrets(opts.command);
  const lines = safeOutput.split(/\r?\n/);
  const { diagnostics, passCount, failCount } = parseMultiLangDiagnostics(safeOutput);
  const errorFingerprint = opts.exitCode !== 0 ? normalizeErrorFingerprint(safeOutput) : null;

  const tail = lines
    .filter((l) => l.trim().length > 0)
    .slice(-10)
    .map((l) => l.slice(0, 240));

  const digest: LogDigest = {
    runId,
    command: safeCommand,
    exitCode: opts.exitCode,
    durationMs: opts.durationMs,
    totalLines: lines.length,
    errorFingerprint,
    diagnostics,
    tail,
    passCount,
    failCount,
    ...(redactedCount > 0 ? { redactedSecretsCount: redactedCount } : {}),
  };

  db.prepare(
    `INSERT INTO log_runs(
      id, task_id, command, exit_code, duration_ms, total_lines, error_fingerprint, tree_sha, digest_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    runId,
    opts.taskId ?? null,
    safeCommand,
    opts.exitCode,
    opts.durationMs,
    lines.length,
    errorFingerprint,
    opts.treeSha ?? null,
    JSON.stringify(digest),
    nowIso(),
  );

  const insertLine = db.prepare(
    'INSERT INTO log_lines_fts(run_id, line_no, text) VALUES (?, ?, ?)',
  );
  // Cap FTS indexing at 10,000 lines to keep storage bounded
  const cap = Math.min(lines.length, 10_000);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < cap; i++) {
      insertLine.run(runId, i + 1, lines[i] ?? '');
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }

  return digest;
}

export function runCapturedCommand(
  db: DatabaseSync,
  opts: {
    cwd: string;
    command: string;
    timeoutSec?: number;
    taskId?: string;
    envExtra?: Record<string, string>;
  },
): LogDigest {
  const start = Date.now();
  const res = spawnSync(opts.command, {
    cwd: opts.cwd,
    shell: true,
    encoding: 'utf8',
    timeout: (opts.timeoutSec ?? 120) * 1000,
    maxBuffer: 25 * 1024 * 1024,
    env: opts.envExtra ? { ...process.env, ...opts.envExtra } : process.env,
  });
  const durationMs = Date.now() - start;
  const combined = `${res.stdout ?? ''}${res.stderr ? `\n${res.stderr}` : ''}${
    res.error ? `\n[Process Error] ${res.error.message}` : ''
  }`;
  const exitCode = res.status ?? (res.signal ? 124 : 1);

  let treeSha: string | null = null;
  try {
    treeSha = getHeadSha(opts.cwd);
  } catch {
    treeSha = null;
  }

  return storeLogOutput(db, {
    command: opts.command,
    output: combined,
    exitCode,
    durationMs,
    taskId: opts.taskId,
    treeSha,
  });
}

export interface TddProofResult {
  satisfied: boolean;
  redRunId: string | null;
  greenRunId: string | null;
  command: string | null;
}

/**
 * Verifies mechanical TDD Red -> Green proof from captured `log_runs` for a task:
 * an earlier failing test run (`exit_code !== 0`) followed by a later passing run (`exit_code === 0`).
 */
export function verifyTddRedGreenProof(db: DatabaseSync, taskId: string): TddProofResult {
  const rows = db
    .prepare(
      `SELECT id, command, exit_code, created_at
       FROM log_runs
       WHERE task_id = ?
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(taskId) as Array<{ id: string; command: string; exit_code: number; created_at: string }>;

  const firstRedByCmd = new Map<string, string>();
  for (const r of rows) {
    const cmdKey = r.command.trim();
    if (r.exit_code !== 0) {
      if (!firstRedByCmd.has(cmdKey)) {
        firstRedByCmd.set(cmdKey, r.id);
      }
    } else if (firstRedByCmd.has(cmdKey)) {
      return {
        satisfied: true,
        redRunId: firstRedByCmd.get(cmdKey)!,
        greenRunId: r.id,
        command: cmdKey,
      };
    }
  }

  return {
    satisfied: false,
    redRunId: firstRedByCmd.size > 0 ? [...firstRedByCmd.values()][0]! : null,
    greenRunId: null,
    command: null,
  };
}

export function searchLogRun(
  db: DatabaseSync,
  runId: string,
  query: string,
  limit = 25,
): Array<{ lineNo: number; text: string }> {
  const tokens = query
    .replace(/["'*():^-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [];
  const fts = tokens.map((t) => `"${t}"`).join(' AND ');
  try {
    const rows = db
      .prepare(
        `SELECT line_no, text FROM log_lines_fts
         WHERE run_id = ? AND text MATCH ?
         LIMIT ?`,
      )
      .all(runId, fts, limit) as Array<{ line_no: number; text: string }>;
    return rows.map((r) => ({ lineNo: Number(r.line_no), text: String(r.text) }));
  } catch {
    const like = `%${query}%`;
    const rows = db
      .prepare('SELECT line_no, text FROM log_lines_fts WHERE run_id = ? AND text LIKE ? LIMIT ?')
      .all(runId, like, limit) as Array<{ line_no: number; text: string }>;
    return rows.map((r) => ({ lineNo: Number(r.line_no), text: String(r.text) }));
  }
}

export function readLogLines(
  db: DatabaseSync,
  runId: string,
  fromLine = 1,
  toLine = 60,
): Array<{ lineNo: number; text: string }> {
  const rows = db
    .prepare(
      `SELECT line_no, text FROM log_lines_fts
       WHERE run_id = ? AND CAST(line_no AS INTEGER) >= ? AND CAST(line_no AS INTEGER) <= ?
       ORDER BY CAST(line_no AS INTEGER) ASC`,
    )
    .all(runId, fromLine, toLine) as Array<{ line_no: number; text: string }>;
  return rows.map((r) => ({ lineNo: Number(r.line_no), text: String(r.text) }));
}
