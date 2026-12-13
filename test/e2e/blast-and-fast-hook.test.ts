import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  computeBlastRadius,
  initLivingSpec,
  loadConfig,
  openStateDb,
  resolveRepoPaths,
  runDeterministicGate,
  saveLesson,
} from '@lattice/core';

const tempDirs: string[] = [];
const BIN_PATH = path.resolve(import.meta.dirname, '../../packages/cli/dist/bin.js');
const FAST_BUNDLE_PATH = path.resolve(import.meta.dirname, '../../packages/cli/dist/hook-fast.mjs');

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.com',
      GIT_COMMITTER_NAME: 'Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.com',
    },
  }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('P2-A: Symbol Blast Radius Radar, Downstream Drift Advisory & Bundled Fast Hook', () => {
  it('traces multi-hop symbol blast radius across barrel re-exports, filters unrelated symbols, cross-refs specs/vaccines, and warns on untouched callers', async () => {
    const home = makeTempDir('lattice-blast-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-blast-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);

    fs.mkdirSync(path.join(repo, 'src/core'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src/api'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });

    fs.writeFileSync(
      path.join(repo, 'src/core/money.ts'),
      'export function toCents(n: number) { return Math.round(n * 100); }\nexport function formatUsd(c: number) { return `$${c}`; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src/core/index.ts'),
      "export { toCents, formatUsd } from './money.js';\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src/api/invoice.ts'),
      "import { toCents } from '../core/index.js';\nexport function bill(x: number) { return toCents(x); }\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src/api/display.ts'),
      "import { formatUsd } from '../core/money.js';\nexport function show(c: number) { return formatUsd(c); }\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'test/invoice.test.ts'),
      "import { bill } from '../src/api/invoice.js';\nexport const ok = bill(1);\n",
      'utf8',
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({ cwd: repo, targets: ['claude'], auto: true, actor: 'arch-1' });
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init lattice']);

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      initLivingSpec(db, paths, {
        domain: 'billing',
        tracks: ['src/core/**', 'src/api/**'],
        requirements: [{ id: 'REQ-BILL-01', title: 'Integer cents math' }],
      });
      saveLesson(db, paths, config, {
        actor: 'arch-1',
        pathGlobs: ['src/api/**'],
        trigger: 'billing rounding',
        rule: 'Always round half-up on cents',
      });

      // Symbol-scoped blast for toCents: hits barrel index.ts (hop 1) -> invoice.ts (hop 2) -> test (hop 3), skips display.ts!
      const blast = computeBlastRadius(db, paths, config, 'src/core/money.ts#toCents', {
        depth: 3,
      });
      expect(blast.exists).toBe(true);
      const files = blast.impactedFiles.map((f) => f.file);
      expect(files).toContain('src/core/index.ts');
      expect(files).toContain('src/api/invoice.ts');
      expect(files).toContain('test/invoice.test.ts');
      expect(files).not.toContain('src/api/display.ts');
      expect(blast.impactedFiles.find((f) => f.file === 'test/invoice.test.ts')?.isTest).toBe(true);
      expect(blast.impactedSpecs.some((s) => s.domain === 'billing')).toBe(true);
      expect(blast.vaccines.some((v) => v.rule.includes('round half-up'))).toBe(true);
      expect(blast.suggestedAllowGlobs.length).toBeGreaterThan(0);

      // Modify src/core/money.ts without touching callers -> gate surfaces unmodified-downstream-caller warning
      const baseSha = git(repo, ['rev-parse', 'HEAD']);
      fs.writeFileSync(
        path.join(repo, 'src/core/money.ts'),
        'export function toCents(n: number) { return Math.floor(n * 100); }\nexport function formatUsd(c: number) { return `$${c}`; }\n',
        'utf8',
      );
      git(repo, ['add', 'src/core/money.ts']);
      git(repo, ['commit', '-m', 'fix: tweak toCents']);

      const report = runDeterministicGate(db, paths, config, {
        baseRef: baseSha,
        quick: true,
        actor: 'dev-1',
      });
      expect(report.passed).toBe(true);
      expect(report.issues.some((i) => i.ruleId === 'unmodified-downstream-caller')).toBe(true);
    } finally {
      db.close();
    }

    // CLI lt blast works & MCP ground(action="blast") works while keeping strict 11-tool budget
    const cliOut = execFileSync(
      process.execPath,
      [BIN_PATH, '--cwd', repo, '--json', 'blast', 'src/core/money.ts#toCents', '--depth', '2'],
      { encoding: 'utf8', env: { ...process.env, LATTICE_HOME: home } },
    );
    expect(
      JSON.parse(cliOut).impactedFiles.some(
        (f: { file: string }) => f.file === 'src/api/invoice.ts',
      ),
    ).toBe(true);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [BIN_PATH, '--cwd', repo, 'mcp'],
      env: { ...process.env, LATTICE_HOME: home } as Record<string, string>,
    });
    const client = new Client({ name: 'blast-client', version: '1.0.0' });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      expect(tools.tools).toHaveLength(11);
      const res = await client.callTool({
        name: 'ground',
        arguments: { action: 'blast', ref: 'src/core/money.ts#formatUsd', depth: 2 },
      });
      expect(res.isError).toBeFalsy();
      const parsed = JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as {
        impactedFiles: Array<{ file: string }>;
      };
      expect(parsed.impactedFiles.some((f) => f.file === 'src/api/display.ts')).toBe(true);
      expect(parsed.impactedFiles.some((f) => f.file === 'src/api/invoice.ts')).toBe(false);
    } finally {
      await client.close();
    }

    // Verify bundled single-file hook-fast.mjs exists and executes real CLI hook cleanly
    expect(fs.existsSync(FAST_BUNDLE_PATH)).toBe(true);
    const hookOut = execFileSync(
      process.execPath,
      [BIN_PATH, 'hook', 'pre_tool', '--client', 'claude', '--cwd', repo],
      {
        input: JSON.stringify({
          tool_name: 'Write',
          tool_input: { file_path: 'src/core/money.ts', content: '// ... existing code ...' },
        }),
        encoding: 'utf8',
        env: { ...process.env, LATTICE_HOME: home },
      },
    );
    expect(JSON.parse(hookOut).hookSpecificOutput.permissionDecision).toBe('deny');
  });
});
