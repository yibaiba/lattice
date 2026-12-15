import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  buildRepoResolveContext,
  buildTaskExplainBrief,
  claimTask,
  completeStep,
  computeBlastRadius,
  createManagedWorktree,
  createTask,
  formatPrDescription,
  loadConfig,
  openStateDb,
  probeFileImports,
  recordVerdict,
  refreshRepoMap,
  resolveModuleSpecifier,
  resolveRelayDriver,
  resolveRepoPaths,
  runDeterministicGate,
  saveConfig,
  submitTask,
} from '@lattice/core';
import { startWarRoomServer } from '@lattice/ui';

const BIN_JS = path.resolve(process.cwd(), 'packages/cli/dist/bin.js');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): void {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  }
}

function initGitRepo(dir: string, files: Record<string, string>): void {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test Dev']);
  git(dir, ['config', 'user.email', 'dev@test.local']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Path Aliases, Shell Completion, PR Export, War Room Actions & Codex/Pi Drivers', () => {
  it('1) resolves Vite tsconfig.app.json references, jsconfig.json, array extends, and bare baseUrl across blast & import-probe', () => {
    const repo = makeTempDir('lt-alias-');
    initGitRepo(repo, {
      'package.json': JSON.stringify({ name: 'vite-alias-app', dependencies: { vue: '^3.5.0' } }),
      // Standard Vite layout: root tsconfig.json delegates paths to tsconfig.app.json via `references`
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.app.json' }],
      }),
      'tsconfig.app.json': JSON.stringify({
        extends: ['./tsconfig.extra.json'],
        compilerOptions: {
          baseUrl: 'src',
          paths: {
            '@/*': ['./src/*'],
          },
        },
      }),
      'tsconfig.extra.json': JSON.stringify({
        compilerOptions: {
          paths: {
            '~/*': ['./src/*'],
          },
        },
      }),
      'src/utils/math.ts': 'export function add(a: number, b: number) { return a + b; }\n',
      'src/components/Badge.vue':
        '<script setup lang="ts">\nimport { add } from "@/utils/math";\nconst v = add(1, 2);\n</script>\n<template>{{ v }}</template>\n',
      'src/pages/Home.ts':
        'import { add } from "~/utils/math";\nimport { fmt } from "shared/format";\nexport const home = () => fmt(add(2, 3));\n',
      'src/shared/format.ts': 'export const fmt = (n: number) => String(n);\n',
    });

    initProject({ cwd: repo, targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      refreshRepoMap(db, repo);
      const blast = computeBlastRadius(db, paths, config, 'src/utils/math.ts', { depth: 2 });
      const impacted = blast.impactedFiles.map((f) => f.relPath);
      expect(impacted).toContain('src/components/Badge.vue');
      expect(impacted).toContain('src/pages/Home.ts');

      // Bare baseUrl (`shared/format` -> `src/shared/format.ts`) resolves cleanly
      const ctx = buildRepoResolveContext(repo);
      const baseRes = resolveModuleSpecifier(ctx, 'src/pages/Home.ts', 'shared/format', 'ts');
      expect(baseRes.resolvedRelPath).toBe('src/shared/format.ts');

      // import-probe accepts valid `@/` & `~/` aliases AND catches broken `@/utils/missing` + wrong symbol
      expect(probeFileImports(repo, 'src/components/Badge.vue')).toEqual([]);
      expect(probeFileImports(repo, 'src/pages/Home.ts')).toEqual([]);

      const brokenAlias = probeFileImports(
        repo,
        'src/pages/Broken.ts',
        'import { ghost } from "@/utils/does-not-exist";\nexport const x = ghost;\n',
      );
      expect(brokenAlias.some((i) => i.kind === 'missing-relative')).toBe(true);

      const brokenSym = probeFileImports(
        repo,
        'src/pages/BadSym.ts',
        'import { nonexistentFn } from "@/utils/math";\nexport const y = nonexistentFn;\n',
      );
      expect(brokenSym.some((i) => i.kind === 'missing-symbol')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('2) generates valid zsh/bash/pwsh completions and prints grouped workflow help', () => {
    const zsh = spawnSync(process.execPath, [BIN_JS, 'completion', 'zsh'], { encoding: 'utf8' });
    expect(zsh.status).toBe(0);
    expect(zsh.stdout).toContain('#compdef lt lattice');
    expect(zsh.stdout).toContain('merge-queue');

    const bash = spawnSync(process.execPath, [BIN_JS, 'completion', 'bash'], { encoding: 'utf8' });
    expect(bash.status).toBe(0);
    expect(bash.stdout).toContain('complete -F _lattice_completions lt');
    // Validate syntax with real bash -n on POSIX platforms
    if (process.platform !== 'win32') {
      const checkBash = spawnSync('bash', ['-n'], { input: bash.stdout, encoding: 'utf8' });
      expect(checkBash.status).toBe(0);
    }

    const pwsh = spawnSync(process.execPath, [BIN_JS, 'completion', 'pwsh'], { encoding: 'utf8' });
    expect(pwsh.status).toBe(0);
    expect(pwsh.stdout).toContain('Register-ArgumentCompleter');

    const bad = spawnSync(process.execPath, [BIN_JS, 'completion', 'fish'], { encoding: 'utf8' });
    expect(bad.status).not.toBe(0);

    const help = spawnSync(process.execPath, [BIN_JS, '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Plan & Spec:');
    expect(help.stdout).toContain('Implement & Orchestrate:');
    expect(help.stdout).toContain('Verify & Ship:');
    expect(help.stdout).toContain('pr [id] [--out file]');
    expect(help.stdout).toContain('completion <zsh|bash|pwsh>');
  });

  it('3) exports rich PR description via `lt pr` / `lt explain --pr` and exposes Cancel Task + Copy PR Summary in War Room UI', async () => {
    const repo = makeTempDir('lt-pr-ui-');
    initGitRepo(repo, {
      'src/calc.mjs': 'export const add = (a, b) => a + b;\n',
      'test/calc.test.mjs':
        'import test from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/calc.mjs"; test("add", () => assert.equal(add(1, 2), 3));\n',
    });
    initProject({ cwd: repo, targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    config.gates.commands = [
      {
        name: 'unit',
        cmd: 'node --test test/calc.test.mjs',
        timeoutSec: 30,
        requiredFor: ['L1', 'L2'],
      },
    ];
    saveConfig(paths, config);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'lattice']);

    const db = openStateDb(paths.stateDbPath);
    try {
      const task = createTask(db, paths, config, {
        title: 'Add multiply helper with tests',
        rigor: 'L2',
        allow: ['src/calc.mjs', 'test/calc.test.mjs'],
        steps: [{ id: 'S1', title: 'Implement mul', done: true }],
        acs: [{ id: 'AC-1', text: 'Unit tests pass', verify: 'node --test test/calc.test.mjs' }],
        actor: 'dev-a',
      });
      claimTask(db, paths, config, { taskId: task.id, actor: 'dev-a', force: true });
      fs.appendFileSync(path.join(repo, 'src/calc.mjs'), 'export const mul = (a, b) => a * b;\n');
      fs.appendFileSync(
        path.join(repo, 'test/calc.test.mjs'),
        'import { mul } from "../src/calc.mjs"; test("mul", () => assert.equal(mul(3, 4), 12));\n',
      );
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-m', 'feat: add mul']);
      completeStep(db, paths, config, task.id, 'S1', 'dev-a');
      runDeterministicGate(db, paths, config, { taskId: task.id, actor: 'dev-a' });
      submitTask(db, paths, config, { taskId: task.id, actor: 'dev-a' });
      recordVerdict(db, paths, config, {
        taskId: task.id,
        kind: 'review',
        decision: 'approve',
        actor: 'rev-codex',
        role: 'reviewer',
        modelFamily: 'openai',
        summary: 'Clean implementation',
      });

      const brief = buildTaskExplainBrief(db, paths, config, task.id);
      const pr = formatPrDescription(brief);
      expect(pr.markdown).toContain('## Summary');
      expect(pr.markdown).toContain('## Verification & Audit Trail');
      expect(pr.markdown).toContain('| review | **APPROVE** | `rev-codex` | openai |');
      expect(brief.prMarkdown).toBe(pr.markdown);

      // CLI `lt pr <id> --out ...` and `lt explain <id> --pr`
      const outPath = path.join(repo, 'pr-body.md');
      const prCli = spawnSync(
        process.execPath,
        [BIN_JS, '--cwd', repo, 'pr', task.id, '--out', outPath],
        { cwd: repo, encoding: 'utf8' },
      );
      expect(prCli.status).toBe(0);
      expect(fs.readFileSync(outPath, 'utf8')).toContain('Clean implementation');

      const explainPr = spawnSync(
        process.execPath,
        [BIN_JS, '--cwd', repo, 'explain', task.id, '--pr'],
        { cwd: repo, encoding: 'utf8' },
      );
      expect(explainPr.status).toBe(0);
      expect(explainPr.stdout).toContain('## Verification & Audit Trail');

      // War Room UI HTML includes Cancel Task & Copy PR Summary buttons, and GetTaskDetail includes prMarkdown
      const handle = await startWarRoomServer({ cwd: repo, port: 0 });
      try {
        const html = await (await fetch(handle.url)).text();
        expect(html).toContain('Cancel Task');
        expect(html).toContain('/api/CancelTask');
        expect(html).toContain('Copy PR Summary');

        const detail = (await (
          await fetch(`${handle.url}/api/GetTaskDetail?taskId=${task.id}`)
        ).json()) as { explain: { prMarkdown: string } };
        expect(detail.explain.prMarkdown).toContain('## Verification & Audit Trail');
      } finally {
        await handle.close();
      }
    } finally {
      db.close();
    }
  });

  it('4) resolves mode-aware codex (read-only vs workspace-write + --add-dir in worktrees) and ephemeral pi driver args', () => {
    const repo = makeTempDir('lt-drivers-');
    initGitRepo(repo, { 'src/a.mjs': 'export const a = 1;\n' });
    initProject({ cwd: repo, targets: ['codex', 'pi'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const t = createTask(db, paths, config, {
        title: 'Driver args test',
        rigor: 'L1',
        allow: ['src/**'],
        actor: 'dev',
      });
      const wt = createManagedWorktree(db, paths, config, { taskId: t.id, actor: 'dev' });
      const wtPaths = resolveRepoPaths(wt.path);

      const codexReview = resolveRelayDriver('codex', 'Review this', config, paths, 'review');
      expect(codexReview.command).toBe('codex');
      expect(codexReview.args).toEqual([
        'exec',
        '--ephemeral',
        '-s',
        'read-only',
        '--',
        'Review this',
      ]);

      const codexImplWt = resolveRelayDriver('codex', 'Fix bug', config, wtPaths, 'implement');
      expect(codexImplWt.args).toEqual([
        'exec',
        '--ephemeral',
        '-s',
        'workspace-write',
        '--add-dir',
        wtPaths.mainRepoRoot,
        '--',
        'Fix bug',
      ]);

      const piDiag = resolveRelayDriver(
        'pi',
        '-prompt starting with dash',
        config,
        paths,
        'diagnose',
      );
      expect(piDiag.command).toBe('pi');
      expect(piDiag.args).toEqual([
        '-p',
        '--no-session',
        '--tools',
        'read,grep,find,ls',
        '--',
        '-prompt starting with dash',
      ]);

      const piImpl = resolveRelayDriver('pi', 'Implement feature', config, paths, 'implement');
      expect(piImpl.args).toEqual(['-p', '--no-session', '--', 'Implement feature']);
    } finally {
      db.close();
    }
  });
});
