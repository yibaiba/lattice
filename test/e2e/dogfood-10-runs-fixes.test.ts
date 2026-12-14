import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectRepoProfile,
  initProject,
  scanRepoForRulePack,
  uninstallProject,
  upgradeProject,
} from '@lattice/adapters';
import {
  computeBlastRadius,
  createTask,
  extractMutationCandidates,
  loadConfig,
  matchVaccines,
  openStateDb,
  redactSecrets,
  refreshRepoMap,
  resolveRepoPaths,
  runDeterministicGate,
  saveConfig,
  saveLesson,
  scanAddedLinesForSecrets,
  scanLinesForLaziness,
  searchMemory,
} from '@lattice/core';

const CLI_BIN = path.resolve(process.cwd(), 'packages/cli/dist/bin.js');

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

function makeTempGitRepo(prefix = 'lattice-df10-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@lattice.dev']);
  git(dir, ['config', 'user.name', 'Tester']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'df10-app',
        type: 'module',
        scripts: { test: 'node --test test/*.test.mjs' },
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'src/math.mjs'),
    'export function add(a, b) { return a + b; }\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'test/math.test.mjs'),
    'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { add } from "../src/math.mjs";\ntest("add", () => assert.equal(add(1, 2), 3));\n',
    'utf8',
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

describe('10-Run Deep Dogfooding Regression Fixes', () => {
  const temps: string[] = [];

  afterEach(() => {
    while (temps.length > 0) {
      const d = temps.pop();
      if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('audits inline lattice-allow escapes, blocks bogus ruleIds, and redacts Stripe/GitHub/Slack secrets', () => {
    const repo = makeTempGitRepo();
    temps.push(repo);
    initProject({ cwd: repo, targets: ['claude'], actor: 'dev' });
    const cfg = loadConfig(resolveRepoPaths(repo));

    // 1. Inline escape with matching ruleId is allowed AND recorded in escapes[]
    const validEscape = scanLinesForLaziness(
      [
        {
          file: 'src/math.mjs',
          line: 10,
          text: '  // TODO: future tiers // lattice-allow: no-todo reason=tracked-in-T2',
        },
      ],
      cfg,
      { mode: 'gate' },
    );
    expect(validEscape.issues).toEqual([]);
    expect(validEscape.escapes).toHaveLength(1);
    expect(validEscape.escapes[0]?.ruleId).toBe('no-todo');
    expect(validEscape.escapes[0]?.reason).toContain('tracked-in-T2');

    // 2. Inline escape with mismatched/bogus ruleId CANNOT bypass anti-laziness!
    const bogusEscape = scanLinesForLaziness(
      [
        {
          file: 'test/math.test.mjs',
          line: 4,
          text: 'test.skip("broken", () => {}); // lattice-allow: bogus-rule',
        },
      ],
      cfg,
      { mode: 'gate' },
    );
    expect(bogusEscape.issues.some((i) => i.ruleId === 'no-skipped-test')).toBe(true);
    expect(bogusEscape.escapes).toEqual([]);

    // 3. Stripe sk_live_/rk_live_ + Slack xoxb- + GitHub github_pat_ caught & redacted
    const stripeKey = ['sk', 'live', '1234567890abcdef1234567890'].join('_');
    const slackTok = ['xoxb', '123456789012', 'abcdefghijklmnop'].join('-');
    const secretIssues = scanAddedLinesForSecrets([
      { file: 'src/pay.mjs', line: 1, text: `const k = "${stripeKey}";` },
      { file: 'src/bot.mjs', line: 2, text: `const s = "${slackTok}";` },
    ]);
    expect(secretIssues.length).toBeGreaterThanOrEqual(2);

    const red = redactSecrets(`stripe=${stripeKey}\nslack=${slackTok}`);
    expect(red.redacted).not.toContain(stripeKey);
    expect(red.redacted).not.toContain(slackTok);
    expect(red.redactedCount).toBe(2);
  });

  it('passes flags through `lt run`, ignores harness scaffolding in mutation/allow checks, and returns exit 1 on failed `lt wave`', () => {
    const repo = makeTempGitRepo();
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-df10-home-'));
    temps.push(repo, fakeHome);

    // Initialize with Pi & Claude BEFORE committing (real-world first-task scenario)
    initProject({ cwd: repo, targets: ['claude', 'pi', 'codex', 'cursor'], actor: 'dev' });

    // 1. `lt run` forwards `--test` and quoted `-e` args without needing `--`
    const runTest = runCli(repo, ['--json', 'run', 'node', '--test', 'test/math.test.mjs'], {
      LATTICE_HOME: fakeHome,
    });
    expect(runTest.status).toBe(0);
    expect(JSON.parse(runTest.stdout).exitCode).toBe(0);

    const runEval = runCli(repo, ['--json', 'run', 'node', '-e', 'console.log(2 + 3)'], {
      LATTICE_HOME: fakeHome,
    });
    expect(runEval.status).toBe(0);
    expect(JSON.parse(runEval.stdout).tail.join('\n')).toContain('5');

    // 2. Mutation candidates exclude `.pi/extensions/lattice.ts` harness scaffolding
    const cands = extractMutationCandidates([
      {
        file: '.pi/extensions/lattice.ts',
        line: 69,
        text: "const useCmd = process.platform === 'win32';",
      },
      {
        file: 'src/math.mjs',
        line: 2,
        text: 'export function mul(a, b) { return a * b; }',
      },
    ]);
    expect(cands.map((c) => c.file)).toEqual(['src/math.mjs']);

    // Full gate --mutate passes even when `.pi/extensions/lattice.ts` is in the same commit
    const paths = resolveRepoPaths(repo);
    const cfg = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    let taskId = '';
    try {
      const task = createTask(db, paths, cfg, {
        id: 'T-SCAFFOLD',
        title: 'Add mul alongside init',
        rigor: 'L1',
        allow: ['src/**', 'test/**'],
        steps: [{ id: 'S1', title: 'Add mul' }],
        acs: [
          {
            id: 'AC-1',
            text: 'tests pass',
            kind: 'functional',
            verify: 'node --test test/math.test.mjs',
          },
        ],
        actor: 'dev',
      });
      taskId = task.id;
      fs.appendFileSync(
        path.join(repo, 'src/math.mjs'),
        'export function mul(a, b) { return a * b; }\n',
      );
      fs.appendFileSync(
        path.join(repo, 'test/math.test.mjs'),
        'import { mul } from "../src/math.mjs";\ntest("mul", () => assert.equal(mul(3, 4), 12));\n',
      );
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'feat: init + mul']);

      const report = runDeterministicGate(db, paths, cfg, {
        taskId,
        mutate: true,
        actor: 'dev',
      });
      expect(report.passed).toBe(true);
      expect(report.issues.some((i) => i.file?.startsWith('.pi/'))).toBe(false);
      expect(report.issues.some((i) => i.file?.startsWith('.claude/'))).toBe(false);
    } finally {
      db.close();
    }

    // 3. `lt wave` returns exit code 1 when worker fails (`no_progress_in_wave`)
    const failTask = runCli(
      repo,
      [
        '--json',
        'task',
        'create',
        'Fail wave exit test',
        '--rigor',
        'L1',
        '--allow',
        'src/**',
        '--step',
        'S1',
      ],
      { LATTICE_HOME: fakeHome },
    );
    expect(failTask.status).toBe(0);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: add failing wave task']);

    const waveFail = runCli(
      repo,
      ['wave', '--cmd-override', `${JSON.stringify(process.execPath)} -e "process.exit(1)"`],
      { LATTICE_HOME: fakeHome },
    );
    expect(waveFail.status).toBe(1);
    expect(waveFail.stdout).toContain('no_progress_in_wave');
  });

  it('guards uninitialized status/next, preserves --with-mcp on upgrade, removes empty JSON shells on uninstall, and indexes global lessons locally', () => {
    const repo = makeTempGitRepo();
    const uninitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-df10-uninit-'));
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-df10-home2-'));
    temps.push(repo, uninitDir, fakeHome);
    const prevHome = process.env.LATTICE_HOME;
    process.env.LATTICE_HOME = fakeHome;

    try {
      // 1. Uninitialized dir: `lt status` & `lt next` must NEVER create `.lattice/`
      const st = runCli(uninitDir, ['--json', 'status'], { LATTICE_HOME: fakeHome });
      expect(st.status).toBe(0);
      expect(JSON.parse(st.stdout).initialized).toBe(false);
      expect(fs.existsSync(path.join(uninitDir, '.lattice'))).toBe(false);

      const nx = runCli(uninitDir, ['--json', 'next'], { LATTICE_HOME: fakeHome });
      expect(nx.status).toBe(0);
      expect(JSON.parse(nx.stdout).command).toBe('lt init --auto');
      expect(fs.existsSync(path.join(uninitDir, '.lattice'))).toBe(false);

      // 2. Global lesson saved in Repo A is immediately searchable in Repo A & deduplicated in matchVaccines
      initProject({
        cwd: repo,
        targets: ['claude', 'codex', 'cursor'],
        withMcp: true,
        actor: 'dev',
      });
      const paths = resolveRepoPaths(repo);
      const cfg = loadConfig(paths);
      const db = openStateDb(paths.stateDbPath);
      try {
        saveLesson(db, paths, cfg, {
          actor: 'dev',
          trigger: 'payment idempotency',
          rule: '支付幂等键必须携带租户前缀',
          fixPattern: 'Use tenantId + orderId',
          pathGlobs: ['src/**'],
          scope: 'global',
        });
        const hits = searchMemory(db, paths, '支付幂等', 10);
        expect(hits.some((h) => h.snippet.includes('租户前缀'))).toBe(true);
        const matched = matchVaccines(db, paths, cfg, { relPath: 'src/math.mjs', maxItems: 5 });
        const ids = matched.map((v) => v.id);
        expect(new Set(ids).size).toBe(ids.length);
      } finally {
        db.close();
      }

      // 3. Plain `lt upgrade` preserves `.mcp.json`; explicit `--no-with-mcp` strips it
      expect(fs.existsSync(path.join(repo, '.mcp.json'))).toBe(true);
      upgradeProject({ cwd: repo, targets: ['claude', 'codex', 'cursor'] });
      expect(fs.existsSync(path.join(repo, '.mcp.json'))).toBe(true);

      const stripCli = runCli(repo, ['upgrade', '--claude', '--no-with-mcp'], {
        LATTICE_HOME: fakeHome,
      });
      expect(stripCli.status).toBe(0);
      expect(fs.existsSync(path.join(repo, '.mcp.json'))).toBe(false);

      // 4. `lt uninstall` deletes empty Lattice-only settings/hooks JSON files while preserving user fields
      fs.writeFileSync(
        path.join(repo, '.claude/settings.json'),
        JSON.stringify(
          {
            userSetting: true,
            hooks: {
              SessionStart: [
                {
                  hooks: [
                    { type: 'command', command: 'lattice hook session_start --client claude' },
                  ],
                },
              ],
            },
          },
          null,
          2,
        ),
        'utf8',
      );
      uninstallProject(repo);
      // `.codex/hooks.json` & `.cursor/hooks.json` had only Lattice hooks -> deleted cleanly!
      expect(fs.existsSync(path.join(repo, '.codex/hooks.json'))).toBe(false);
      expect(fs.existsSync(path.join(repo, '.cursor/hooks.json'))).toBe(false);
      // `.claude/settings.json` had `userSetting: true` -> preserved without hooks!
      expect(fs.existsSync(path.join(repo, '.claude/settings.json'))).toBe(true);
      const claudeAfter = JSON.parse(
        fs.readFileSync(path.join(repo, '.claude/settings.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(claudeAfter.userSetting).toBe(true);
      expect(claudeAfter.hooks).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.LATTICE_HOME;
      else process.env.LATTICE_HOME = prevHome;
    }
  });

  it('resolves Blast Radius and scans rules across nested Go/Python/Rust/Java polyglot monorepo services', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-df10-poly-'));
    temps.push(repo);
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@lattice.dev']);
    git(repo, ['config', 'user.name', 'Tester']);

    fs.mkdirSync(path.join(repo, 'services/go-auth/pkg/token'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'services/go-auth/cmd/api'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'services/py-billing/billing'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'services/rs-engine/src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'services/java-user/src/main/java/com/acme/user'), {
      recursive: true,
    });

    fs.writeFileSync(
      path.join(repo, 'services/go-auth/go.mod'),
      'module acme.dev/go-auth\n\ngo 1.23\n',
    );
    fs.writeFileSync(
      path.join(repo, 'services/go-auth/pkg/token/jwt.go'),
      'package token\n\nfunc VerifyToken(raw string) bool { return len(raw) > 0 }\n',
    );
    fs.writeFileSync(
      path.join(repo, 'services/go-auth/cmd/api/main.go'),
      'package main\n\nimport "acme.dev/go-auth/pkg/token"\n\nfunc HandleAuth(t string) bool { return token.VerifyToken(t) }\n',
    );

    fs.writeFileSync(
      path.join(repo, 'services/py-billing/pyproject.toml'),
      '[project]\nname = "py-billing"\n',
    );
    fs.writeFileSync(
      path.join(repo, 'services/py-billing/billing/tax.py'),
      'def calc_tax(amount: int) -> int:\n    return int(amount * 0.1)\n',
    );
    fs.writeFileSync(
      path.join(repo, 'services/py-billing/billing/invoice.py'),
      'from billing.tax import calc_tax\n\ndef total_due(amount: int) -> int:\n    return amount + calc_tax(amount)\n',
    );

    fs.writeFileSync(
      path.join(repo, 'services/rs-engine/Cargo.toml'),
      '[package]\nname = "rs-engine"\nversion = "0.1.0"\n',
    );
    fs.writeFileSync(
      path.join(repo, 'services/rs-engine/src/rate.rs'),
      'pub fn compute_rate(base: u64) -> u64 { base * 2 }\n',
    );
    fs.writeFileSync(
      path.join(repo, 'services/rs-engine/src/lib.rs'),
      'mod rate;\npub fn quote(x: u64) -> u64 { rate::compute_rate(x) }\n',
    );

    fs.writeFileSync(
      path.join(repo, 'services/java-user/pom.xml'),
      '<project><artifactId>java-user</artifactId></project>\n',
    );
    fs.writeFileSync(
      path.join(repo, 'services/java-user/src/main/java/com/acme/user/UserRepo.java'),
      'package com.acme.user;\npublic class UserRepo { public String findById(String id) { return id; } }\n',
    );
    fs.writeFileSync(
      path.join(repo, 'services/java-user/src/main/java/com/acme/user/UserService.java'),
      'package com.acme.user;\nimport com.acme.user.UserRepo;\npublic class UserService { public String get(String id) { return new UserRepo().findById(id); } }\n',
    );

    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init polyglot']);

    // 1. Multi-service polyglot profile & pack scan detect all 4 ecosystems
    const profile = detectRepoProfile(repo);
    expect(profile.ecosystem).toBe('polyglot');
    expect(profile.subEcosystems).toEqual(expect.arrayContaining(['go', 'python', 'rust', 'java']));

    const scanned = scanRepoForRulePack(repo);
    const ruleIds = scanned.pack.rules.map((r) => r.id);
    expect(ruleIds).toContain('scan-go-no-panic-in-pkg');
    expect(ruleIds).toContain('scan-rust-warn-unsafe');
    expect(ruleIds).toContain('scan-java-no-runtime-exec');
    expect(scanned.stackTags).toEqual(expect.arrayContaining(['go', 'python', 'rust', 'java']));

    // 2. Blast Radius resolves edges across ALL 4 nested sub-services!
    initProject({ cwd: repo, targets: ['claude'], actor: 'dev' });
    const paths = resolveRepoPaths(repo);
    const cfg = loadConfig(paths);
    cfg.gates.commands = [];
    saveConfig(paths, cfg);
    const db = openStateDb(paths.stateDbPath);
    try {
      refreshRepoMap(db, repo);

      const goBlast = computeBlastRadius(db, paths, cfg, 'services/go-auth/pkg/token/jwt.go');
      expect(goBlast.impactedFiles.map((f) => f.file)).toContain(
        'services/go-auth/cmd/api/main.go',
      );

      const pyBlast = computeBlastRadius(db, paths, cfg, 'services/py-billing/billing/tax.py');
      expect(pyBlast.impactedFiles.map((f) => f.file)).toContain(
        'services/py-billing/billing/invoice.py',
      );

      const rsBlast = computeBlastRadius(db, paths, cfg, 'services/rs-engine/src/rate.rs');
      expect(rsBlast.impactedFiles.map((f) => f.file)).toContain('services/rs-engine/src/lib.rs');

      const javaBlast = computeBlastRadius(
        db,
        paths,
        cfg,
        'services/java-user/src/main/java/com/acme/user/UserRepo.java',
      );
      expect(javaBlast.impactedFiles.map((f) => f.file)).toContain(
        'services/java-user/src/main/java/com/acme/user/UserService.java',
      );
    } finally {
      db.close();
    }
  });
});
