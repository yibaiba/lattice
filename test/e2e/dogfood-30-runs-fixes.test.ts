import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  claimTask,
  createCheckpoint,
  createTask,
  evaluateHookEvent,
  loadConfig,
  loadLocalIdentity,
  openStateDb,
  parseMultiLangDiagnostics,
  recordVerdict,
  resolveEffectiveProfile,
  resolveRepoPaths,
  rollbackToCheckpoint,
  runDeterministicGate,
  saveLesson,
  saveSessionMemory,
  saveStateFact,
  scanContentForLaziness,
} from '@lattice/core';

const CLI_BIN = path.resolve(process.cwd(), 'packages/cli/dist/bin.js');
const tmpDirs: string[] = [];

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function runCli(
  cwd: string,
  args: string[],
  envExtra: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...envExtra },
    timeout: 30_000,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function makeTempGitRepo(prefix = 'lattice-df30-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@lattice.dev']);
  git(dir, ['config', 'user.name', 'Tester']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/index.ts'), 'export const ok = true;\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup races
    }
  }
});

describe('30-run deep dogfooding fixes (Runs 31–60)', () => {
  it('forwards CLI flags cleanly through `lt wave run` instead of letting parent `wave` swallow them (P0)', () => {
    const repo = makeTempGitRepo('lattice-waverun-');
    initProject({ cwd: repo, actor: 'dev', targets: [] });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'lattice']);

    const t = JSON.parse(
      runCli(repo, [
        'task',
        'create',
        'Wave subcommand flag test',
        '--rigor',
        'L1',
        '--allow',
        'src/index.ts',
        '--json',
      ]).stdout,
    ) as { id: string };

    const workerScript = path.join(repo, '.lattice/.local/mock-w.mjs');
    fs.writeFileSync(
      workerScript,
      `import fs from 'node:fs'; import { execFileSync } from 'node:child_process'; fs.writeFileSync('src/index.ts', 'export const ok = "wave-run-ok";\\n'); execFileSync('git', ['add', 'src/index.ts']); execFileSync('git', ['commit', '-m', 'wave-run']);`,
      'utf8',
    );

    const res = runCli(repo, [
      'wave',
      'run',
      '--target',
      'claude',
      '--cmd-override',
      `node ${workerScript}`,
      '--timeout',
      '15',
      '--auto-merge',
      '--json',
    ]);
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout) as {
      wavesExecuted: Array<{ outcomes: Array<{ taskId: string; status: string }> }>;
    };
    expect(out.wavesExecuted.length).toBeGreaterThanOrEqual(1);
    expect(out.wavesExecuted[0]?.outcomes[0]?.taskId).toBe(t.id);
    expect(fs.readFileSync(path.join(repo, 'src/index.ts'), 'utf8')).toContain('wave-run-ok');
  });

  it('blocks approving review/verify on draft, claimed, or unsubmitted tasks (P0)', () => {
    const repo = makeTempGitRepo('lattice-verdict-guard-');
    initProject({ cwd: repo, actor: 'alice', targets: [] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const l2 = createTask(db, paths, config, {
        title: 'Sensitive auth change',
        rigor: 'L2',
        actor: 'alice',
        allow: ['src/**'],
      });
      // Draft task cannot be approved or rejected
      expect(() =>
        recordVerdict(db, paths, config, {
          taskId: l2.id,
          kind: 'review',
          decision: 'approve',
          actor: 'bob',
          role: 'reviewer',
          modelFamily: 'openai',
        }),
      ).toThrow(/draft/);

      // Claimed L1 task cannot be approved before submit
      const l1 = createTask(db, paths, config, {
        title: 'Claimed L1',
        rigor: 'L1',
        actor: 'alice',
        allow: ['src/**'],
      });
      claimTask(db, paths, config, { taskId: l1.id, actor: 'alice' });
      expect(() =>
        recordVerdict(db, paths, config, {
          taskId: l1.id,
          kind: 'review',
          decision: 'approve',
          actor: 'bob',
          role: 'reviewer',
          modelFamily: 'openai',
        }),
      ).toThrow(/lt gate.*lt submit|status is '(?:claimed|in_progress)'/i);

      expect(() =>
        recordVerdict(db, paths, config, {
          taskId: l1.id,
          kind: 'verify',
          decision: 'approve',
          actor: 'carol',
          role: 'verifier',
          modelFamily: 'gemini',
        }),
      ).toThrow(/status is '(?:claimed|in_progress)'/i);
    } finally {
      db.close();
    }
  });

  it('redacts high-confidence secrets before persisting memory sessions, facts, and lessons to stream.jsonl (P0/P1)', () => {
    const repo = makeTempGitRepo('lattice-mem-redact-');
    initProject({ cwd: repo, actor: 'dev', targets: [] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    const stripeKey = ['sk', 'live', '51AbCdEfGhIjKlMnOpQrStUvWxYz'].join('_');
    const ghToken = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_');
    try {
      saveSessionMemory(db, paths, config, {
        actor: 'dev',
        summary: `Rotated ${stripeKey}`,
        decisions: [`Revoked ${ghToken}`],
        nextStep: `Verify ${stripeKey}`,
      });
      saveStateFact(db, paths, config, 'ops.token', `token=${ghToken}`, 'dev');
      saveLesson(db, paths, config, {
        actor: 'dev',
        trigger: `leak ${stripeKey}`,
        rule: `Never commit ${ghToken}`,
        fixPattern: `Use env var instead of ${stripeKey}`,
      });
    } finally {
      db.close();
    }

    const rawStream = fs.readFileSync(paths.streamPath, 'utf8');
    expect(rawStream).not.toContain(stripeKey);
    expect(rawStream).not.toContain(ghToken);
    expect(rawStream).toContain('[REDACTED:api-token]');
  });

  it('handles CJK & space filenames cleanly in git diff, gate boundary checks, and checkpoint rollback (P1)', () => {
    const repo = makeTempGitRepo('lattice-cjk-git-');
    const dirSpecial = path.join(repo, 'src/my app (v2)');
    fs.mkdirSync(dirSpecial, { recursive: true });
    const relCjk = 'src/my app (v2)/订单 处理.ts';
    fs.writeFileSync(path.join(repo, relCjk), 'export const price = 10;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'add cjk file']);
    initProject({ cwd: repo, actor: 'dev', targets: [] });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'lattice']);

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const task = createTask(db, paths, config, {
        title: 'Edit CJK file',
        rigor: 'L1',
        actor: 'dev',
        allow: ['src/my app (v2)/**'],
        strictBoundary: true,
      });
      claimTask(db, paths, config, { taskId: task.id, actor: 'dev' });
      const ck = createCheckpoint(db, paths, { taskId: task.id, label: 'before-cjk' });

      fs.writeFileSync(path.join(repo, relCjk), 'export const price = 25;\n', 'utf8');
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'update cjk']);

      const gate = runDeterministicGate(db, paths, config, { taskId: task.id, actor: 'dev' });
      expect(gate.passed).toBe(true);
      expect(gate.issues.filter((i) => i.ruleId === 'task-outside-allow')).toHaveLength(0);

      const rb = rollbackToCheckpoint(db, paths, ck.id, true);
      expect(rb.applied).toBe(true);
      expect(fs.readFileSync(path.join(repo, relCjk), 'utf8')).toContain('price = 10');
    } finally {
      db.close();
    }
  });

  it('blocks split-flag rm -r -f and tee/cp/mv/sed writes to .env while keeping .env.example allowed (P1)', () => {
    const repo = makeTempGitRepo('lattice-shell-sec-');
    initProject({ cwd: repo, actor: 'dev', targets: [] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const mustBlock = [
        'rm -r -f /',
        'rm -f -r ~',
        'rm --recursive --force ..',
        'echo SECRET=1 | tee .env',
        'cp draft.txt .env',
        'mv draft.txt .env.production',
        'sed -i "s/a/b/" .env',
        'dd if=/dev/zero of=.secrets/key',
      ];
      for (const command of mustBlock) {
        const res = evaluateHookEvent(db, paths, config, identity, {
          event: 'pre_tool',
          client: 'claude',
          cwd: repo,
          toolName: 'Bash',
          command,
        });
        expect(res.decision, `expected deny for: ${command}`).toBe('deny');
      }

      const safe = evaluateHookEvent(db, paths, config, identity, {
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Bash',
        command: 'echo KEY=placeholder | tee .env.example',
      });
      expect(safe.decision).toBe('allow');
    } finally {
      db.close();
    }
  });

  it('applies Risk Floor from active task allowGlobs in resolveEffectiveProfile (P2)', () => {
    const repo = makeTempGitRepo('lattice-risk-task-');
    initProject({ cwd: repo, actor: 'dev', targets: [] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const task = createTask(db, paths, config, {
        title: 'Touch payment auth',
        rigor: 'L1',
        actor: 'dev',
        allow: ['src/auth/payment.ts'],
      });
      claimTask(db, paths, config, { taskId: task.id, actor: 'dev' });

      const prevModel = process.env.LATTICE_MODEL;
      const prevMode = process.env.LATTICE_MODE;
      process.env.LATTICE_MODEL = 'claude-opus-4-6';
      process.env.LATTICE_MODE = 'auto';
      try {
        const prof = resolveEffectiveProfile(db, paths, config, identity, task, {
          client: 'claude',
        });
        expect(prof.risk.highRiskPath).toBe(true);
        expect(prof.risk.highRisk).toBe(true);
        expect(prof.profile).toBe('balanced');
        expect(prof.source).toBe('risk-floor:sensitive-path');
      } finally {
        if (prevModel === undefined) delete process.env.LATTICE_MODEL;
        else process.env.LATTICE_MODEL = prevModel;
        if (prevMode === undefined) delete process.env.LATTICE_MODE;
        else process.env.LATTICE_MODE = prevMode;
      }
    } finally {
      db.close();
    }
  });

  it('blocks focused tests (.only / fit / fdescribe) in anti-laziness scanner (P2)', () => {
    const repo = makeTempGitRepo('lattice-focus-test-');
    initProject({ cwd: repo, actor: 'dev', targets: [] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);

    for (const snippet of [
      'test.only("only this", () => expect(1).toBe(1));',
      'it.only("only this", () => expect(1).toBe(1));',
      'describe.only("suite", () => {});',
      'fit("jasmine focused", () => {});',
    ]) {
      const res = scanContentForLaziness('src/app.test.ts', snippet, config, { mode: 'pre_edit' });
      expect(res.issues.some((i) => i.ruleId === 'no-focused-test' && i.severity === 'block')).toBe(
        true,
      );
    }
  });

  it('extracts multi-language diagnostics for TS, Pytest, Go, Rust (with file:line), and Java (P2)', () => {
    const raw = [
      "src/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      'FAILED tests/test_auth.py::test_token - AssertionError: expected 401',
      './pkg/calc_test.go:42: expected 5 got 4',
      'error[E0308]: mismatched types',
      ' --> src/main.rs:18:9',
      'src/App.java:25: error: incompatible types',
    ].join('\n');

    const parsed = parseMultiLangDiagnostics(raw);
    expect(parsed.diagnostics).toHaveLength(5);
    expect(parsed.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: 'src/app.ts', line: 12, code: 'TS2322' }),
        expect.objectContaining({ file: 'tests/test_auth.py' }),
        expect.objectContaining({ file: './pkg/calc_test.go', line: 42 }),
        expect.objectContaining({ file: 'src/main.rs', line: 18, code: 'E0308' }),
        expect.objectContaining({ file: 'src/App.java', line: 25 }),
      ]),
    );
  });
});
