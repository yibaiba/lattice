import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject, scanRepoForRulePack } from '@lattice/adapters';
import {
  computeNextAction,
  evaluateHookEvent,
  loadConfig,
  loadLocalIdentity,
  openStateDb,
  planExecutionWaves,
  proposeRuleGraduations,
  resolveRepoPaths,
  runMergeQueue,
  runRepoDoctor,
  saveLesson,
} from '@lattice/core';
import { startWarRoomServer } from '@lattice/ui';

const tempDirs: string[] = [];
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const BIN_JS = path.join(REPO_ROOT, 'packages', 'cli', 'dist', 'bin.js');

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'ergo@lattice.dev']);
  git(dir, ['config', 'user.name', 'Ergo Tester']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
}

function runCliJson<T = unknown>(cwd: string, args: string[]): { status: number; json: T } {
  const res = spawnSync(process.execPath, [BIN_JS, '--cwd', cwd, '--json', ...args], {
    cwd,
    encoding: 'utf8',
  });
  return {
    status: res.status ?? 1,
    json: JSON.parse((res.stdout ?? '').trim()) as T,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('5 Ergonomic Upgrades: gate CLI, --from-blast, task cancel, polyglot scan rules, JSON parity & gitignore hygiene', () => {
  it('1) manages gate commands cleanly via `lt gate list|add|rm` without hand-editing YAML', () => {
    const repo = makeTempDir('lt-ergo-gate-');
    initGitRepo(repo, { 'src/app.ts': 'export const ok = 1;\n' });
    initProject({ cwd: repo, targets: ['claude'] });

    // Add a command (including unquoted multi-word command)
    const add1 = runCliJson<{
      action: string;
      command: { name: string; cmd: string; requiredFor: string[] };
    }>(repo, [
      'gate',
      'add',
      'unit',
      'node',
      '-e',
      'process.exit(0)',
      '--for',
      'L1,L2',
      '--timeout',
      '60',
    ]);
    expect(add1.status).toBe(0);
    expect(add1.json.action).toBe('added');
    expect(add1.json.command.cmd).toBe('node -e process.exit(0)');

    // Upsert by same name updates cleanly
    const add2 = runCliJson<{ action: string; command: { cmd: string; requiredFor: string[] } }>(
      repo,
      ['gate', 'add', 'unit', 'node -e "process.exit(0)"', '--for', 'L0,L1,L2'],
    );
    expect(add2.status).toBe(0);
    expect(add2.json.action).toBe('updated');
    expect(add2.json.command.requiredFor).toEqual(['L0', 'L1', 'L2']);

    // List reflects schema-validated YAML
    const list1 = runCliJson<Array<{ name: string; cmd: string }>>(repo, ['gate', 'list']);
    expect(list1.status).toBe(0);
    expect(list1.json.some((c) => c.name === 'unit')).toBe(true);

    // Running default `lt gate --quick` still works alongside subcommands
    const gateRun = runCliJson<{ passed: boolean }>(repo, ['gate', '--quick']);
    expect(gateRun.status).toBe(0);
    expect(gateRun.json.passed).toBe(true);

    // Remove by name
    const rm1 = runCliJson<{ removed: string; remaining: unknown[] }>(repo, ['gate', 'rm', 'unit']);
    expect(rm1.status).toBe(0);
    expect(rm1.json.removed).toBe('unit');
    expect(rm1.json.remaining).toHaveLength(0);
  });

  it('2) auto-populates allowGlobs & context.common via `lt task create --from-blast` and exposes consistent file/relPath JSON fields', () => {
    const repo = makeTempDir('lt-ergo-blast-');
    initGitRepo(repo, {
      'src/auth/jwt.ts': 'export function signToken(u: string) { return "v1:" + u; }\n',
      'src/api/login.ts':
        "import { signToken } from '../auth/jwt.js';\nexport function login(u: string) { return signToken(u); }\n",
    });
    initProject({ cwd: repo, targets: ['claude'] });

    // JSON parity: lt map has both `relPath` and `file`; lt blast has both `file` and `relPath`
    const mapRes = runCliJson<{ entries: Array<{ relPath: string; file: string }> }>(repo, ['map']);
    expect(mapRes.status).toBe(0);
    expect(mapRes.json.entries.length).toBeGreaterThanOrEqual(2);
    for (const entry of mapRes.json.entries) {
      expect(entry.file).toBe(entry.relPath);
    }

    const blastRes = runCliJson<{
      impactedFiles: Array<{ file: string; relPath: string }>;
    }>(repo, ['blast', 'src/auth/jwt.ts#signToken']);
    expect(blastRes.status).toBe(0);
    expect(blastRes.json.impactedFiles[0]?.file).toBe('src/api/login.ts');
    expect(blastRes.json.impactedFiles[0]?.relPath).toBe('src/api/login.ts');

    // `lt task create --from-blast` populates allowGlobs and context.common automatically
    const created = runCliJson<{
      id: string;
      allowGlobs: string[];
      context: { common: string[] };
    }>(repo, [
      'task',
      'create',
      'Upgrade token format',
      '--rigor',
      'L1',
      '--from-blast',
      'src/auth/jwt.ts#signToken',
    ]);
    expect(created.status).toBe(0);
    expect(created.json.allowGlobs).toContain('src/auth/jwt.ts');
    expect(created.json.allowGlobs).toContain('src/api/login.ts');
    expect(created.json.context.common).toContain('src/auth/jwt.ts#signToken');
    expect(created.json.context.common).toContain('src/api/login.ts');
  });

  it('2b) retroactively scopes & claims already-started edits via `lt task create --from-diff --claim` (both dirty working tree and feature branch merge-base)', () => {
    const repo = makeTempDir('lt-ergo-from-diff-');
    initGitRepo(repo, {
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
    });
    initProject({ cwd: repo, targets: ['claude'] });
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init lattice']);
    const mainHead = git(repo, ['rev-parse', 'HEAD']);

    // Clean tree rejects --from-diff clearly
    const cleanRes = spawnSync(
      process.execPath,
      [BIN_JS, '--cwd', repo, 'task', 'create', 'No changes', '--from-diff'],
      { encoding: 'utf8' },
    );
    expect(cleanRes.status).not.toBe(0);
    expect(`${cleanRes.stdout}${cleanRes.stderr}`).toContain('no changed files');

    // Switch to a feature branch, make 1 commit + 1 untracked file, then retroactively scope & claim
    git(repo, ['checkout', '-b', 'feat/retro-scope']);
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 2;\n', 'utf8');
    git(repo, ['add', 'src/a.ts']);
    git(repo, ['commit', '-m', 'update a']);
    fs.writeFileSync(path.join(repo, 'src/c.ts'), 'export const c = 3;\n', 'utf8');

    const created = runCliJson<{
      id: string;
      status: string;
      baseSha: string;
      allowGlobs: string[];
      steps: Array<{ id: string; title: string }>;
      context: { common: string[] };
    }>(repo, ['task', 'create', 'Retroactively track share fix', '--from-diff', '--claim']);
    expect(created.status).toBe(0);
    expect(created.json.status).toBe('in_progress');
    expect(created.json.baseSha).toBe(mainHead);
    expect(created.json.allowGlobs).toEqual(['src/a.ts', 'src/c.ts']);
    expect(created.json.context.common).toEqual(['src/a.ts', 'src/c.ts']);
    expect(created.json.steps.length).toBe(1);

    // Spec validates cleanly right out of the box
    const valRes = runCliJson<{ passed: boolean; summary: { blocks: number } }>(repo, [
      'spec',
      'validate',
      created.json.id,
    ]);
    expect(valRes.status).toBe(0);
    expect(valRes.json.passed).toBe(true);
    expect(valRes.json.summary.blocks).toBe(0);
  });

  it('3) cancels tasks cleanly via `lt task cancel`, excluding them from waves and lt next while blocking cancelled dependents', () => {
    const repo = makeTempDir('lt-ergo-cancel-');
    initGitRepo(repo, { 'src/app.ts': 'export const ok = 1;\n' });
    initProject({ cwd: repo, targets: ['claude'] });

    const t1 = runCliJson<{ id: string }>(repo, [
      'task',
      'create',
      'Throwaway task',
      '--rigor',
      'L1',
    ]);
    const t2 = runCliJson<{ id: string }>(repo, [
      'task',
      'create',
      'Dependent task',
      '--rigor',
      'L1',
      '--depends-on',
      t1.json.id,
    ]);
    const t3 = runCliJson<{ id: string }>(repo, [
      'task',
      'create',
      'Independent task',
      '--rigor',
      'L1',
    ]);

    const cancelled = runCliJson<{ id: string; status: string }>(repo, [
      'task',
      'cancel',
      t1.json.id,
      '--reason',
      'superseded by new design',
    ]);
    expect(cancelled.status).toBe(0);
    expect(cancelled.json.status).toBe('cancelled');

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const wavePlan = planExecutionWaves(db);
      const scheduledIds = wavePlan.waves.flatMap((w) => w.tasks.map((t) => t.id));
      expect(scheduledIds).not.toContain(t1.json.id);
      expect(scheduledIds).toContain(t3.json.id);
      // t2 depends on cancelled t1 -> clearly flagged as blocked by cancelled dependency
      const stuckT2 = wavePlan.unscheduled.find((u) => u.id === t2.json.id);
      expect(stuckT2?.reason).toMatch(/cancelled/i);

      // lt next ignores cancelled t1 and recommends t3
      const next = computeNextAction(db, paths, config, 'dev');
      expect(next.taskId).toBe(t3.json.id);
    } finally {
      db.close();
    }
  });

  it('4) auto-scans high-signal security rules for Vue, Svelte, .NET, PHP, Ruby, Dart, and Swift', () => {
    const repo = makeTempDir('lt-ergo-scan-');
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'poly-fe', dependencies: { vue: '^3.5.0', svelte: '^5.0.0' } }),
    );
    fs.writeFileSync(path.join(repo, 'App.csproj'), '<Project />\n');
    fs.writeFileSync(path.join(repo, 'composer.json'), '{"name":"acme/app"}\n');
    fs.writeFileSync(path.join(repo, 'Gemfile'), 'source "https://rubygems.org"\n');
    fs.writeFileSync(path.join(repo, 'pubspec.yaml'), 'name: acme_app\n');
    fs.writeFileSync(path.join(repo, 'Package.swift'), '// swift-tools-version: 6.0\n');

    // Create sub-services so detectRepoProfile picks up every ecosystem in a polyglot scan
    for (const [sub, file, body] of [
      ['services/net', 'Api.csproj', '<Project />\n'],
      ['services/php', 'composer.json', '{"name":"acme/php"}\n'],
      ['services/rb', 'Gemfile', 'gem "rails"\n'],
      ['services/dart', 'pubspec.yaml', 'name: acme_dart\n'],
      ['services/swift', 'Package.swift', '// swift-tools-version: 6.0\n'],
    ] as const) {
      fs.mkdirSync(path.join(repo, sub), { recursive: true });
      fs.writeFileSync(path.join(repo, sub, file), body);
    }

    const scan = scanRepoForRulePack(repo);
    const ids = scan.pack.rules.map((r) => r.id);
    expect(ids).toContain('scan-vue-no-v-html');
    expect(ids).toContain('scan-svelte-no-raw-html');
    expect(ids).toContain('scan-dotnet-no-binaryformatter');
    expect(ids).toContain('scan-dotnet-no-process-start');
    expect(ids).toContain('scan-php-no-eval-shell');
    expect(ids).toContain('scan-ruby-no-eval');
    expect(ids).toContain('scan-dart-no-print-in-lib');
    expect(ids).toContain('scan-swift-no-force-try');
    expect(scan.stackTags).toContain('vue');
    expect(scan.stackTags).toContain('svelte');
  });

  it('5) warns in `lt doctor` and hints in `lt merge-queue` when untracked build artifacts lack .gitignore', () => {
    const repo = makeTempDir('lt-ergo-gitignore-');
    initGitRepo(repo, { 'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n' });
    initProject({ cwd: repo, targets: ['claude'] });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'lattice']);

    // Simulate unignored Rust target/ artifact created by cargo test
    fs.mkdirSync(path.join(repo, 'target', 'debug'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'target', 'debug', 'demo'), 'bin\n');

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const checks = runRepoDoctor(db, paths);
      const giCheck = checks.find((c) => c.name === 'gitignore-hygiene');
      expect(giCheck?.ok).toBe(false);
      expect(giCheck?.detail).toContain('target/');

      expect(() => runMergeQueue(db, paths, config)).toThrow(/\.gitignore/i);

      // Adding target/ to .gitignore clears the warning cleanly
      fs.writeFileSync(path.join(repo, '.gitignore'), 'target/\n');
      const checksAfter = runRepoDoctor(db, paths);
      expect(checksAfter.find((c) => c.name === 'gitignore-hygiene')?.ok).toBe(true);

      // Legitimate developer source dirs `src/build/` and `src/target/` MUST NOT trigger false positives!
      fs.mkdirSync(path.join(repo, 'src', 'build'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src', 'build', 'compiler.ts'), 'export const c = 1;\n');
      fs.mkdirSync(path.join(repo, 'src', 'target'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src', 'target', 'model.ts'), 'export const t = 2;\n');
      expect(runRepoDoctor(db, paths).find((c) => c.name === 'gitignore-hygiene')?.ok).toBe(true);
    } finally {
      db.close();
    }
  });

  it('6) formats ZodError cleanly in CLI, matches --trigger vaccines in post_tool, and supports War Room POST /api/CancelTask', async () => {
    const repo = makeTempDir('lt-ergo-open30-');
    initGitRepo(repo, { 'src/app.ts': 'export const ok = 1;\n' });
    initProject({ cwd: repo, targets: ['claude'] });

    // 1. ZodError in CLI formats cleanly as single-line error (no raw JSON array)
    const badRigor = spawnSync(
      process.execPath,
      [BIN_JS, '--cwd', repo, 'gate', 'add', 'bad', 'echo ok', '--for', 'L9'],
      { cwd: repo, encoding: 'utf8' },
    );
    expect(badRigor.status).not.toBe(0);
    expect(badRigor.stderr).toContain("Invalid 'requiredFor.0'");
    expect(badRigor.stderr).not.toContain('"invalid_enum_value"');

    // 2. `--trigger` vaccine matches shell errors in post_tool and increments hit_count for graduation
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      saveLesson(db, paths, config, {
        actor: identity.actor,
        trigger: 'Cannot read properties of undefined',
        rule: 'Always guard nullable objects before dereferencing',
        fixPattern: 'Use optional chaining ?.',
        pathGlobs: ['src/**'],
      });
      for (let i = 0; i < 3; i += 1) {
        const dec = evaluateHookEvent(db, paths, config, identity, {
          event: 'post_tool',
          client: 'claude',
          cwd: repo,
          toolName: 'Bash',
          command: 'pnpm test',
          toolOutput: 'TypeError: Cannot read properties of undefined (reading foo)',
          toolExitCode: 1,
        });
        expect(dec.additionalContext).toContain('Use optional chaining ?.');
      }
      const grads = proposeRuleGraduations(db, config, { minHits: 3 });
      expect(grads.length).toBeGreaterThanOrEqual(1);
    } finally {
      db.close();
    }

    // 3. War Room POST /api/CancelTask cancels a task cleanly
    const t = runCliJson<{ id: string }>(repo, [
      'task',
      'create',
      'UI cancel target',
      '--rigor',
      'L1',
    ]);
    const handle = await startWarRoomServer({ cwd: repo, port: 0 });
    try {
      const badOriginGet = await fetch(`${handle.url}/api/GetSnapshot`, {
        headers: { Origin: 'https://evil.example.com' },
      });
      expect(badOriginGet.status).toBe(403);

      const res = await fetch(`${handle.url}/api/CancelTask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: t.json.id, reason: 'cancelled from UI test' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { task: { status: string } };
      expect(body.task.status).toBe('cancelled');
    } finally {
      await handle.close();
    }
  });
});
