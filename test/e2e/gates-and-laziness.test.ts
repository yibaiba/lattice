import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  claimTask,
  createTask,
  defaultConfig,
  loadConfig,
  openStateDb,
  probeFileImports,
  resolveRepoPaths,
  runDeterministicGate,
  scanContentForLaziness,
  verifyTaskGrounding,
} from '@lattice/core';

const tempDirs: string[] = [];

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

describe('Anti-Laziness, Anti-Fake-Test, Anti-Hallucination & Spec Integrity Gates', () => {
  it('detects truncation stubs, skips, tautologies, assertionless tests, and records auditable escapes', () => {
    const cfg = defaultConfig();

    const lazyCode = [
      'export function run() {',
      '  // ... existing code ...',
      '  throw new Error("not implemented");',
      '  // @ts-ignore',
      '  // lattice-allow: no-todo (tracked in issue #42)',
      '  // TODO: optimize cache later',
      '}',
    ].join('\n');

    const res = scanContentForLaziness('src/app.ts', lazyCode, cfg, { mode: 'gate' });
    const ruleIds = res.issues.map((i) => i.ruleId);
    expect(ruleIds).toContain('no-lazy-stub');
    expect(ruleIds).toContain('no-ts-ignore');
    expect(ruleIds).not.toContain('no-todo');
    expect(res.escapes).toHaveLength(1);
    expect(res.escapes[0]?.ruleId).toBe('no-todo');

    const fakeTest = [
      "import { it, expect } from 'vitest';",
      "it.skip('skipped', () => { expect(1).toBe(1); });",
      "it('tautology', () => { expect(true).toBe(true); });",
      "it('empty test', () => {\n  const x = 1 + 1;\n  void x;\n});",
    ].join('\n');

    const testRes = scanContentForLaziness('src/app.test.ts', fakeTest, cfg, { mode: 'gate' });
    const testRuleIds = testRes.issues.map((i) => i.ruleId);
    expect(testRuleIds).toContain('no-skipped-test');
    expect(testRuleIds).toContain('no-fake-test');
    expect(testRuleIds).toContain('no-assertionless-test');
  });

  it('catches hallucinated relative imports and undeclared npm packages in <5ms while allowing ESM .js -> .ts', () => {
    const repo = makeTempDir('lattice-imp-');
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { zod: '^3.0.0' } }),
      'utf8',
    );
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/real.ts'), 'export const ok = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'src/entry.ts'),
      [
        "import { z } from 'zod';",
        "import fs from 'node:fs';",
        "import { ok } from './real.js';",
        "import { ghost } from './does-not-exist.js';",
        "import { magic } from 'hallucinated-super-lib';",
        'export const v = [z, fs, ok, ghost, magic];',
      ].join('\n'),
      'utf8',
    );

    const issues = probeFileImports(repo, 'src/entry.ts');
    expect(issues).toHaveLength(2);
    expect(issues[0]?.kind).toBe('missing-relative');
    expect(issues[0]?.specifier).toBe('./does-not-exist.js');
    expect(issues[1]?.kind).toBe('undeclared-package');
    expect(issues[1]?.specifier).toBe('hallucinated-super-lib');
  });

  it('blocks deny paths, leaked secrets, tampered change specs, hallucinated grounding refs, and AC pass-count drop', () => {
    const home = makeTempDir('lattice-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-gate-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src/core.ts'),
      'export function realFn() { return 1; }\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'src/forbidden.ts'), 'export const lock = true;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({ cwd: repo, targets: ['claude'], actor: 'dev' });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      const task = createTask(db, paths, config, {
        title: 'Test strict gates',
        rigor: 'L1',
        allow: ['src/core.ts'],
        deny: ['src/forbidden.ts'],
        strictBoundary: true,
        context: {
          common: ['src/core.ts#realFn', 'src/core.ts#ghostFn'],
        },
        acs: [
          {
            id: 'AC-1',
            text: 'Maintain 10 passing tests',
            kind: 'invariant',
            verify: 'node -e "console.log(\'Tests  5 passed\')"',
            baselinePassCount: 10,
          },
        ],
        actor: 'dev',
      });

      // Pre-code grounding catches ghostFn!
      const ground = verifyTaskGrounding(repo, task);
      expect(ground.passed).toBe(false);
      expect(ground.issues[0]?.message).toContain('ghostFn');

      claimTask(db, paths, config, { taskId: task.id, actor: 'dev' });

      // Violate deny path + leak secret + tamper with locked spec
      fs.writeFileSync(
        path.join(repo, 'src/forbidden.ts'),
        'export const key = "sk-ant-1234567890abcdefghijklmnop";\n',
        'utf8',
      );
      fs.appendFileSync(path.join(repo, task.specPath!), '\n<!-- tampered -->\n', 'utf8');
      git(repo, ['add', 'src/forbidden.ts']);
      git(repo, ['commit', '-m', 'bad commit']);

      const report = runDeterministicGate(db, paths, config, { taskId: task.id, actor: 'dev' });
      expect(report.passed).toBe(false);
      const ids = report.issues.map((i) => i.ruleId);
      expect(ids).toContain('spec-tampered');
      expect(ids).toContain('task-deny-path');
      expect(ids).toContain('secret-api-token');
      expect(ids).toContain('ground-ref-missing');
      expect(ids).toContain('ac-pass-count-dropped');
    } finally {
      db.close();
    }
  });

  it('ignores partial Edit hunks of larger tests while still blocking complete assertion-less tests', () => {
    const config = defaultConfig();

    // 1. Partial Edit hunk covering only the setup lines of a test (closing `}` is below the hunk)
    const partialHunk = [
      "test('Skill changes create immutable versions', async () => {",
      '  const ctx = await createTestContext();',
      '  const created = await ctx.skills.create({ name: "demo" });',
      '  await ctx.skills.publish(created.id);',
    ].join('\n');
    const partialRes = scanContentForLaziness('tests/skills.test.ts', partialHunk, config, {
      mode: 'edit',
    });
    expect(partialRes.issues.some((i) => i.ruleId === 'no-assertionless-test')).toBe(false);

    // 2. Complete newly added test block with closing `}` and zero assertions MUST still be blocked
    const emptyCompleteTest = [
      "test('fake empty test without assertions', async () => {",
      '  const x = 1 + 1;',
      '  void x;',
      '});',
    ].join('\n');
    const completeRes = scanContentForLaziness('tests/skills.test.ts', emptyCompleteTest, config, {
      mode: 'edit',
    });
    expect(completeRes.issues.some((i) => i.ruleId === 'no-assertionless-test')).toBe(true);
  });
});
