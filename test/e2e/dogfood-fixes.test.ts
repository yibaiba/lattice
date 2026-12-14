import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  buildHandoffPacket,
  buildTaskExplainBrief,
  claimTask,
  completeStep,
  computeExecutionWaves,
  computeNextAction,
  createTask,
  findUnmodifiedDownstreamCallers,
  getTaskById,
  indexSingleRepoFile,
  loadConfig,
  openStateDb,
  resolveRepoPaths,
  runDeterministicGate,
  scanContentForLaziness,
  submitTask,
  transitionTask,
} from '@lattice/core';

const tempDirs: string[] = [];
const BIN_PATH = path.resolve(import.meta.dirname, '../../packages/cli/dist/bin.js');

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

function makeTempRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  git(dir, ['init', '-b', 'main']);
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'dogfood-reg',
      type: 'module',
      scripts: { test: 'node --test math.test.mjs' },
    }),
    'utf8',
  );
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/math.mjs'), 'export function add(a, b) { return a + b; }\n');
  fs.writeFileSync(
    path.join(dir, 'math.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './src/math.mjs';\ntest('add', () => { assert.equal(add(2, 3), 5); });\n",
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Dogfooding Fixes: Markdown Anti-Laziness, Clean CLI Errors, Review Shorthands, Stale Edges & Mutation Output', () => {
  it('ignores anti-pattern examples in markdown docs (SKILL.md) while still blocking them in code', () => {
    const repo = makeTempRepo('lattice-dogfood-md-');
    initProject({ cwd: repo, targets: ['claude'], gitHooks: true, auto: true, actor: 'alice' });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);

    // SKILL.md contains `// ... existing code` as a negative example — must NOT trigger no-lazy-stub!
    const skillText = fs.readFileSync(
      path.join(repo, '.claude/skills/lattice-dev/SKILL.md'),
      'utf8',
    );
    const mdRes = scanContentForLaziness('.claude/skills/lattice-dev/SKILL.md', skillText, config, {
      mode: 'gate',
    });
    expect(mdRes.issues).toEqual([]);

    // Real code file with `// ... existing code` MUST still be blocked!
    const codeRes = scanContentForLaziness('src/foo.ts', '// ... existing code\n', config, {
      mode: 'gate',
    });
    expect(codeRes.issues.some((i) => i.ruleId === 'no-lazy-stub')).toBe(true);

    // Staged commit of init files passes `lt gate --staged` cleanly
    git(repo, ['add', '.']);
    const gateRes = spawnSync(process.execPath, [BIN_PATH, '--cwd', repo, 'gate', '--staged'], {
      encoding: 'utf8',
    });
    expect(gateRes.status).toBe(0);
    expect(gateRes.stdout).toContain('PASS gate');
  });

  it('prints clean single-line CLI errors (and JSON error with --json) without dumping minified bundle code', () => {
    const repo = makeTempRepo('lattice-dogfood-err-');
    initProject({ cwd: repo, targets: ['claude'], actor: 'alice' });

    const textErr = spawnSync(
      process.execPath,
      [BIN_PATH, '--cwd', repo, 'task', 'claim', 'NO-SUCH-TASK'],
      { encoding: 'utf8' },
    );
    expect(textErr.status).toBe(1);
    expect(textErr.stderr.trim()).toBe('Error: Task not found: NO-SUCH-TASK');
    expect(textErr.stderr).not.toContain('cli-bundle.mjs');

    const jsonErr = spawnSync(
      process.execPath,
      [BIN_PATH, '--cwd', repo, '--json', 'task', 'claim', 'NO-SUCH-TASK'],
      { encoding: 'utf8' },
    );
    expect(jsonErr.status).toBe(1);
    expect(JSON.parse(jsonErr.stderr.trim())).toEqual({
      error: 'Task not found: NO-SUCH-TASK',
    });
  });

  it('prunes deleted files from repo_edges, supports --approve/--reject shorthands, surfaces mutation kill score, and filters .lattice/ from explain/handoff', () => {
    const repo = makeTempRepo('lattice-dogfood-e2e-');
    initProject({ cwd: repo, targets: ['claude'], auto: true, actor: 'alice' });
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init lattice']);

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      // Index a temporary caller file and then delete it from disk -> ghost edge must be pruned!
      const ghostPath = path.join(repo, 'src/ghost.mjs');
      fs.writeFileSync(
        ghostPath,
        "import { add } from './math.mjs';\nexport const g = add(1, 2);\n",
      );
      indexSingleRepoFile(db, repo, 'src/ghost.mjs');
      fs.unlinkSync(ghostPath);

      const warnings = findUnmodifiedDownstreamCallers(db, repo, ['src/math.mjs']);
      expect(warnings).toEqual([]);
      const ghostEdges = db
        .prepare("SELECT * FROM repo_edges WHERE from_file = 'src/ghost.mjs'")
        .all();
      expect(ghostEdges).toHaveLength(0);

      // Create L2 task, implement, run gate --mutate, verify mutation summary & clean touchedFiles
      createTask(db, paths, config, {
        id: 'T-MUL',
        title: 'Add multiply helper',
        rigor: 'L2',
        allow: ['src/**', 'math.test.mjs'],
        steps: [{ id: 'S1', title: 'Add mul' }],
        acs: [{ id: 'AC-1', text: 'tests pass', verify: 'node --test math.test.mjs' }],
        actor: 'alice',
      });
      transitionTask(db, paths, config, 'T-MUL', 'ready', 'alice', 'architect');
      claimTask(db, paths, config, { taskId: 'T-MUL', actor: 'alice' });

      fs.writeFileSync(
        path.join(repo, 'src/math.mjs'),
        'export function add(a, b) { return a + b; }\nexport function isPositive(n) { return n > 0; }\n',
      );
      fs.writeFileSync(
        path.join(repo, 'math.test.mjs'),
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add, isPositive } from './src/math.mjs';\ntest('math', () => { assert.equal(add(2, 3), 5); assert.equal(isPositive(1), true); assert.equal(isPositive(0), false); });\n",
      );
      git(repo, ['add', 'src/math.mjs', 'math.test.mjs']);
      git(repo, ['commit', '-m', 'feat: add isPositive']);
      completeStep(db, paths, config, 'T-MUL', 'S1', 'alice');

      const gate = runDeterministicGate(db, paths, config, {
        taskId: 'T-MUL',
        mutate: true,
        actor: 'alice',
      });
      expect(gate.passed).toBe(true);
      expect(gate.mutation).toBeDefined();
      expect(gate.mutation!.testedCount).toBeGreaterThanOrEqual(1);
      expect(gate.mutation!.killScore).toBe(100);

      // Verify explain & handoff exclude `.lattice/*` noise and explain shows Mutation Kill Score
      const explain = buildTaskExplainBrief(db, paths, config, 'T-MUL');
      expect(explain.touchedFiles.every((f) => !f.startsWith('.lattice/'))).toBe(true);
      expect(explain.markdown).toContain('**Mutation**:');

      const handoff = buildHandoffPacket(db, paths, 'T-MUL');
      expect(handoff.touchedFiles.every((f) => !f.startsWith('.lattice/'))).toBe(true);

      submitTask(db, paths, config, { taskId: 'T-MUL', actor: 'alice' });
    } finally {
      db.close();
    }

    // Verify CLI `lt gate --mutate` human output displays Mutation Probe score
    const gateCli = spawnSync(
      process.execPath,
      [BIN_PATH, '--cwd', repo, 'gate', 'T-MUL', '--mutate'],
      { encoding: 'utf8' },
    );
    expect(gateCli.status).toBe(0);
    expect(gateCli.stdout).toContain('Mutation Probe:');
    expect(gateCli.stdout).toContain('100% kill score');

    // Verify CLI `--approve` shorthand works on both `lt review` and `lt verify`!
    const rev = spawnSync(
      process.execPath,
      [
        BIN_PATH,
        '--cwd',
        repo,
        'review',
        'T-MUL',
        '--approve',
        '--actor',
        'bob',
        '--summary',
        'ok',
      ],
      { encoding: 'utf8' },
    );
    expect(rev.status).toBe(0);
    expect(rev.stdout).toContain('Recorded review (approve)');

    const ver = spawnSync(
      process.execPath,
      [
        BIN_PATH,
        '--cwd',
        repo,
        'verify',
        'T-MUL',
        '--approve',
        '--actor',
        'carol',
        '--summary',
        'ok',
      ],
      { encoding: 'utf8' },
    );
    expect(ver.status).toBe(0);
    expect(ver.stdout).toContain('Recorded verify (approve)');
  });

  it('closes L2 draft/unclaimed bypass, prioritizes critical-path waves, aligns lt next, and supports lt spec ready --all', () => {
    const repo = makeTempRepo('lattice-dogfood-sm-');
    initProject({ cwd: repo, targets: ['claude'], auto: true, actor: 'alice' });
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init lattice']);

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      // 1. L2 draft task MUST reject completeStep, MUST NOT be promoted to 'gated' by gate, and MUST reject submitTask
      createTask(db, paths, config, {
        id: 'T-DRAFT-L2',
        title: 'Unvalidated L2 draft',
        rigor: 'L2',
        allow: ['src/**'],
        steps: [{ id: 'S1', title: 'Step 1' }],
        actor: 'alice',
      });
      expect(() => completeStep(db, paths, config, 'T-DRAFT-L2', 'S1', 'alice')).toThrow(
        /draft task T-DRAFT-L2/,
      );
      runDeterministicGate(db, paths, config, { taskId: 'T-DRAFT-L2', actor: 'alice' });
      expect(getTaskById(db, 'T-DRAFT-L2')?.status).toBe('draft');
      expect(() => submitTask(db, paths, config, { taskId: 'T-DRAFT-L2', actor: 'alice' })).toThrow(
        /draft task T-DRAFT-L2/,
      );

      // Even after ready, unclaimed L2 MUST reject completeStep and submitTask until claimed!
      transitionTask(db, paths, config, 'T-DRAFT-L2', 'ready', 'alice', 'architect');
      expect(() => completeStep(db, paths, config, 'T-DRAFT-L2', 'S1', 'alice')).toThrow(
        /unclaimed L2 task T-DRAFT-L2/,
      );
      expect(() => submitTask(db, paths, config, { taskId: 'T-DRAFT-L2', actor: 'alice' })).toThrow(
        /Claim and implement/,
      );

      // 2. Critical-path wave priority: T-TAX unlocks T-CHECKOUT while T-DISCOUNT is a leaf overlapping src/billing/**
      const wp = computeExecutionWaves([
        {
          id: 'T-DISCOUNT',
          title: 'Leaf discount',
          rigor: 'L1',
          status: 'open',
          dependsOn: [],
          allowGlobs: ['src/billing/**'],
        },
        {
          id: 'T-EMAIL',
          title: 'Receipt email',
          rigor: 'L1',
          status: 'open',
          dependsOn: [],
          allowGlobs: ['src/notify/**'],
        },
        {
          id: 'T-TAX',
          title: 'Critical tax helper',
          rigor: 'L1',
          status: 'open',
          dependsOn: [],
          allowGlobs: ['src/billing/**'],
        },
        {
          id: 'T-CHECKOUT',
          title: 'Checkout fan-in',
          rigor: 'L1',
          status: 'open',
          dependsOn: ['T-TAX', 'T-EMAIL'],
          allowGlobs: ['src/checkout.mjs'],
        },
      ]);
      // Compresses 3 waves down to 2 waves by running critical-path T-TAX ahead of leaf T-DISCOUNT!
      expect(wp.waves).toHaveLength(2);
      expect(wp.waves[0]!.tasks.map((t) => t.id).sort()).toEqual(['T-EMAIL', 'T-TAX']);
      expect(wp.waves[1]!.tasks.map((t) => t.id).sort()).toEqual(['T-CHECKOUT', 'T-DISCOUNT']);

      // 3. Batch `lt spec ready --all` + `lt next` alignment
      transitionTask(db, paths, config, 'T-DRAFT-L2', 'archived', 'alice', 'admin');
      createTask(db, paths, config, {
        id: 'T-D1',
        title: 'Valid draft 1',
        rigor: 'L2',
        goal: 'Add helper 1 cleanly',
        allow: ['src/a.mjs'],
        steps: [{ id: 'S1', title: 'Write helper 1' }],
        acs: [{ id: 'AC-1', text: 'Tests pass', verify: 'node --test math.test.mjs' }],
        actor: 'alice',
      });
      createTask(db, paths, config, {
        id: 'T-D2',
        title: 'Valid draft 2',
        rigor: 'L2',
        goal: 'Add helper 2 cleanly',
        allow: ['src/b.mjs'],
        steps: [{ id: 'S1', title: 'Write helper 2' }],
        acs: [{ id: 'AC-1', text: 'Tests pass', verify: 'node --test math.test.mjs' }],
        actor: 'alice',
      });

      const nextDraft = computeNextAction(db, paths, config, 'alice');
      expect(nextDraft.command).toBe('lt spec ready --all');
    } finally {
      db.close();
    }

    const readyAll = spawnSync(
      process.execPath,
      [BIN_PATH, '--cwd', repo, '--json', 'spec', 'ready', '--all'],
      { encoding: 'utf8' },
    );
    expect(readyAll.status).toBe(0);
    const parsed = JSON.parse(readyAll.stdout) as {
      promoted: Array<{ taskId: string }>;
      failed: unknown[];
    };
    expect(parsed.failed).toHaveLength(0);
    expect(parsed.promoted.map((p) => p.taskId).sort()).toEqual(['T-D1', 'T-D2']);

    // Verify `lt next` aligns secondary claim target with runnableWave[0]
    const db2 = openStateDb(paths.stateDbPath);
    try {
      const nextWave = computeNextAction(db2, paths, config, 'alice');
      expect(nextWave.command).toBe('lt wave plan');
      expect(nextWave.secondaryCommands).toContain(`lt task claim ${nextWave.taskId}`);
    } finally {
      db2.close();
    }
  });
});
