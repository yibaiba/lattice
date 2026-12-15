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
  createManagedWorktree,
  createTask,
  findUnmodifiedDownstreamCallers,
  getTaskById,
  indexSingleRepoFile,
  loadConfig,
  matchVaccines,
  openStateDb,
  parseDeltaFromBody,
  recordVerdict,
  resolveRepoPaths,
  runDeterministicGate,
  runExecutionWave,
  runModelArenaAsync,
  saveLesson,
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

  it('refreshes stale baseSha on claim, guards rework next/submit, scopes explain/handoff to worktree, sets max_waves_reached, and parses OpenSpec delta headings', async () => {
    const repo = makeTempRepo('lattice-dogfood-walk3-');
    initProject({ cwd: repo, targets: ['claude'], gitHooks: false, auto: true, actor: 'alice' });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init lattice']);

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      // 1. Create upstream T-UP and downstream T-DOWN (strictBoundary: true) at the same plan-time baseSha
      createTask(db, paths, config, {
        id: 'T-UP',
        title: 'Upstream module',
        rigor: 'L1',
        allow: ['src/up.mjs'],
        steps: [{ id: 'S1', title: 'Write up' }],
        actor: 'alice',
      });
      createTask(db, paths, config, {
        id: 'T-DOWN',
        title: 'Downstream strict module',
        rigor: 'L2',
        dependsOn: ['T-UP'],
        allow: ['src/down.mjs'],
        strictBoundary: true,
        steps: [{ id: 'S1', title: 'Write down' }],
        actor: 'alice',
      });
      transitionTask(db, paths, config, 'T-DOWN', 'ready', 'arch', 'architect');

      // Implement and complete T-UP on main (advancing HEAD past T-DOWN's plan-time baseSha)
      claimTask(db, paths, config, { taskId: 'T-UP', actor: 'alice' });
      fs.writeFileSync(path.join(repo, 'src/up.mjs'), 'export const up = 1;\n');
      git(repo, ['add', 'src/up.mjs']);
      git(repo, ['commit', '-m', 'feat: upstream module']);
      const headAfterUp = git(repo, ['rev-parse', 'HEAD']);
      runDeterministicGate(db, paths, config, { taskId: 'T-UP', actor: 'alice' });
      completeStep(db, paths, config, 'T-UP', 'S1', 'alice');
      submitTask(db, paths, config, { taskId: 'T-UP', actor: 'alice' });

      // Unstarted T-DOWN handoff must NOT blame T-DOWN for upstream src/up.mjs
      const preClaimHandoff = buildHandoffPacket(db, paths, 'T-DOWN');
      expect(preClaimHandoff.touchedFiles).toEqual([]);

      // Claiming T-DOWN refreshes baseSha to headAfterUp so strictBoundary gate only checks src/down.mjs
      const claimedDown = claimTask(db, paths, config, { taskId: 'T-DOWN', actor: 'alice' });
      expect(claimedDown.task.baseSha).toBe(headAfterUp);

      fs.writeFileSync(path.join(repo, 'src/down.mjs'), 'export const down = 2;\n');
      git(repo, ['add', 'src/down.mjs']);
      git(repo, ['commit', '-m', 'feat: downstream module']);

      const downGate = runDeterministicGate(db, paths, config, {
        taskId: 'T-DOWN',
        actor: 'alice',
      });
      expect(downGate.passed).toBe(true);
      expect(downGate.issues.some((i) => i.ruleId === 'task-outside-allow')).toBe(false);

      const downExplain = buildTaskExplainBrief(db, paths, config, 'T-DOWN');
      expect(downExplain.touchedFiles).toEqual(['src/down.mjs']);
      expect(downExplain.commits).toHaveLength(1);
      expect(downExplain.commits[0]).toContain('feat: downstream module');

      // 2. Submit T-DOWN -> review reject -> rework: lt next must direct rework (NOT submit), and submitTask must block
      completeStep(db, paths, config, 'T-DOWN', 'S1', 'alice');
      submitTask(db, paths, config, { taskId: 'T-DOWN', actor: 'alice' });
      const rej = recordVerdict(db, paths, config, {
        taskId: 'T-DOWN',
        kind: 'review',
        decision: 'reject',
        actor: 'bob',
        role: 'reviewer',
        summary: 'Add input validation',
        findings: [{ severity: 'major', message: 'Validate down input' }],
      });
      expect(rej.task.status).toBe('rework');
      expect(rej.task.lastGatePassed).toBe(false);

      const nextAfterReject = computeNextAction(db, paths, config, 'alice');
      expect(nextAfterReject.priority).toBe('urgent');
      expect(nextAfterReject.headline).toContain('Fix review/verify rejection on T-DOWN');
      expect(nextAfterReject.reason).toContain('Add input validation');
      expect(nextAfterReject.command).toBe('lt handoff T-DOWN');

      expect(() => submitTask(db, paths, config, { taskId: 'T-DOWN', actor: 'alice' })).toThrow(
        /rework/i,
      );

      // Fix, re-gate, and finish T-DOWN so worktree/wave checks below run cleanly
      fs.writeFileSync(path.join(repo, 'src/down.mjs'), 'export const down = 3;\n');
      git(repo, ['add', 'src/down.mjs']);
      git(repo, ['commit', '-m', 'fix: validate down input']);
      const reGate = runDeterministicGate(db, paths, config, { taskId: 'T-DOWN', actor: 'alice' });
      expect(reGate.passed).toBe(true);
      expect(getTaskById(db, 'T-DOWN')?.status).toBe('gated');
      submitTask(db, paths, config, { taskId: 'T-DOWN', actor: 'alice' });
      transitionTask(db, paths, config, 'T-DOWN', 'archived', 'alice', 'admin');
      transitionTask(db, paths, config, 'T-UP', 'archived', 'alice', 'admin');

      // 3. Worktree-aware explain & handoff: T-WT lives on feat/T-WT while main advances with an unrelated commit
      createTask(db, paths, config, {
        id: 'T-WT',
        title: 'Isolated worktree feature',
        rigor: 'L1',
        allow: ['src/wt.mjs'],
        steps: [{ id: 'S1', title: 'Write wt' }],
        actor: 'alice',
      });
      const wt = createManagedWorktree(db, paths, config, {
        taskId: 'T-WT',
        branch: 'feat/T-WT',
        actor: 'alice',
      });
      const wtBase = git(wt.path, ['rev-parse', 'HEAD']);
      claimTask(db, paths, config, {
        taskId: 'T-WT',
        actor: 'alice',
        branch: wt.branch,
        worktreePath: wt.path,
        baseSha: wtBase,
      });
      fs.writeFileSync(path.join(wt.path, 'src/wt.mjs'), 'export const wt = 42;\n');
      git(wt.path, ['add', 'src/wt.mjs']);
      git(wt.path, ['commit', '-m', 'feat: isolated wt commit']);

      // Advance main with a completely unrelated commit
      fs.writeFileSync(path.join(repo, 'src/main-other.mjs'), 'export const other = 99;\n');
      git(repo, ['add', 'src/main-other.mjs']);
      git(repo, ['commit', '-m', 'chore: unrelated main commit']);

      const wtExplain = buildTaskExplainBrief(db, paths, config, 'T-WT');
      expect(wtExplain.touchedFiles).toEqual(['src/wt.mjs']);
      expect(wtExplain.commits.some((c) => c.includes('isolated wt commit'))).toBe(true);
      expect(wtExplain.commits.some((c) => c.includes('unrelated main commit'))).toBe(false);

      const wtHandoff = buildHandoffPacket(db, paths, 'T-WT');
      expect(wtHandoff.touchedFiles).toEqual(['src/wt.mjs']);
      expect(wtHandoff.branch).toBe('feat/T-WT');

      transitionTask(db, paths, config, 'T-WT', 'archived', 'alice', 'admin');

      // 4. Wave run stoppedReason reports max_waves_reached when maxWaves caps execution with pending tasks
      createTask(db, paths, config, {
        id: 'T-W1',
        title: 'Wave 1 task',
        rigor: 'L1',
        allow: ['src/w1.mjs'],
        steps: [{ id: 'S1', title: 'Write w1' }],
        actor: 'alice',
      });
      createTask(db, paths, config, {
        id: 'T-W2',
        title: 'Wave 2 dependent task',
        rigor: 'L1',
        dependsOn: ['T-W1'],
        allow: ['src/w2.mjs'],
        steps: [{ id: 'S1', title: 'Write w2' }],
        actor: 'alice',
      });
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-m', 'chore: sync wave tasks']);

      const workerScript = path.join(os.tmpdir(), `lattice-w1-worker-${Date.now()}.mjs`);
      fs.writeFileSync(
        workerScript,
        `import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
fs.writeFileSync('src/w1.mjs', 'export const w1 = 1;\\n');
execFileSync('git', ['add', 'src/w1.mjs']);
execFileSync('git', ['commit', '-m', 'feat: wave 1']);
`,
      );
      try {
        const waveRes = await runExecutionWave(db, paths, config, {
          target: 'claude',
          maxWaves: 1,
          autoMerge: true,
          commandOverride: `${JSON.stringify(process.execPath)} ${JSON.stringify(workerScript)}`,
        });
        expect(waveRes.remainingPending).toBe(1);
        expect(waveRes.stoppedReason).toBe('max_waves_reached');
      } finally {
        fs.rmSync(workerScript, { force: true });
      }

      // 5. OpenSpec standard delta headings: ## ADDED Requirements, ### ADDED Requirements, #### Requirement: REQ-*, #### Scenario:
      const deltaBody = `
## Goal
Test OpenSpec heading compatibility

## Delta
## ADDED Requirements

### Requirement: REQ-BILL-99 Standard OpenSpec Syntax
System MUST support standard OpenSpec requirement headings.

#### Scenario: Nested scenario stays in body
- WHEN parsed
- THEN scenario is not split into a separate requirement

### MODIFIED Requirements
#### REQ-BILL-01: Canonical Syntax
Updated text.

### REMOVED Requirements
- \`REQ-BILL-00\`

## Notes
Trailing section terminates Delta cleanly.
`;
      const parsedDelta = parseDeltaFromBody(deltaBody);
      expect(parsedDelta.added).toHaveLength(1);
      expect(parsedDelta.added[0]!.reqId).toBe('REQ-BILL-99');
      expect(parsedDelta.added[0]!.heading).toBe('### REQ-BILL-99: Standard OpenSpec Syntax');
      expect(parsedDelta.added[0]!.content).toContain(
        '#### Scenario: Nested scenario stays in body',
      );
      expect(parsedDelta.modified).toHaveLength(1);
      expect(parsedDelta.modified[0]!.reqId).toBe('REQ-BILL-01');
      expect(parsedDelta.removed).toEqual(['REQ-BILL-00']);
    } finally {
      db.close();
    }
  });

  it('shares canonical streamPath across linked worktrees, supports --resolve-cmd without --resolve-with, anchors Arena baseRef to HEAD, supports lock --holder, and shows lt hook --help', async () => {
    const repo = makeTempRepo('lattice-dogfood-deep-');
    fs.writeFileSync(path.join(repo, 'src/shared.mjs'), "export const ITEMS = ['base'];\n");
    git(repo, ['add', 'src/shared.mjs']);
    git(repo, ['commit', '-m', 'add shared module']);

    initProject({ cwd: repo, targets: ['claude'], gitHooks: false, auto: true, actor: 'alice' });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init lattice']);

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);

    // 1. `lt hook --help` prints Usage help instead of empty fast-path `{}`
    const hookHelp = spawnSync(process.execPath, [BIN_PATH, 'hook', '--help'], {
      cwd: repo,
      encoding: 'utf8',
    });
    expect(hookHelp.status).toBe(0);
    expect(hookHelp.stdout).toContain('Usage: lattice hook');

    // 2. `lt lock renew --holder` and `lt lock release --holder` succeed for non-default holder without --force
    const acq = spawnSync(
      process.execPath,
      [BIN_PATH, '--cwd', repo, 'lock', 'acquire', 'db-mig', '--holder', 'agent-x', '--ttl', '60'],
      { encoding: 'utf8' },
    );
    expect(acq.status).toBe(0);
    const ren = spawnSync(
      process.execPath,
      [BIN_PATH, '--cwd', repo, 'lock', 'renew', 'db-mig', '--holder', 'agent-x', '--ttl', '120'],
      { encoding: 'utf8' },
    );
    expect(ren.status).toBe(0);
    const rel = spawnSync(
      process.execPath,
      [BIN_PATH, '--cwd', repo, 'lock', 'release', 'db-mig', '--holder', 'agent-x'],
      { encoding: 'utf8' },
    );
    expect(rel.status).toBe(0);

    // 3. Linked worktrees share canonical mainRepoRoot/.lattice/stream.jsonl -> never dirty worktree -> merge-queue works cleanly!
    const db = openStateDb(paths.stateDbPath);
    let wt1Path = '';
    let wt2Path = '';
    try {
      createTask(db, paths, config, {
        id: 'T-WT1',
        title: 'Add alpha item',
        rigor: 'L1',
        allow: ['src/shared.mjs'],
        steps: [{ id: 'S1', title: 'Add alpha' }],
        actor: 'alice',
      });
      createTask(db, paths, config, {
        id: 'T-WT2',
        title: 'Add beta item',
        rigor: 'L1',
        allow: ['src/shared.mjs'],
        steps: [{ id: 'S1', title: 'Add beta' }],
        actor: 'alice',
      });
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-m', 'chore: add conflict worktree tasks']);

      const wt1 = createManagedWorktree(db, paths, config, {
        taskId: 'T-WT1',
        branch: 'feat/T-WT1',
        actor: 'dev-1',
      });
      const wt2 = createManagedWorktree(db, paths, config, {
        taskId: 'T-WT2',
        branch: 'feat/T-WT2',
        actor: 'dev-2',
      });
      wt1Path = wt1.path;
      wt2Path = wt2.path;

      // Linked worktree resolves canonical mainRepoRoot streamPath
      expect(resolveRepoPaths(wt1Path).streamPath).toBe(paths.streamPath);
      expect(resolveRepoPaths(wt2Path).streamPath).toBe(paths.streamPath);
    } finally {
      db.close();
    }

    // Run real CLI commands from INSIDE each linked worktree!
    const runInWt = (wtCwd: string, args: string[]) => {
      const r = spawnSync(process.execPath, [BIN_PATH, ...args], {
        cwd: wtCwd,
        encoding: 'utf8',
      });
      expect(r.status, `${args.join(' ')} failed: ${r.stderr} ${r.stdout}`).toBe(0);
    };

    runInWt(wt1Path, ['task', 'claim', 'T-WT1', '--actor', 'dev-1']);
    fs.writeFileSync(
      path.join(wt1Path, 'src/shared.mjs'),
      "export const ITEMS = ['base', 'alpha'];\n",
    );
    git(wt1Path, ['add', 'src/shared.mjs']);
    git(wt1Path, ['commit', '-m', 'feat: alpha']);
    runInWt(wt1Path, ['gate', 'T-WT1']);
    runInWt(wt1Path, ['task', 'step', 'T-WT1', 'S1']);
    runInWt(wt1Path, ['submit', 'T-WT1', '--actor', 'dev-1']);

    runInWt(wt2Path, ['task', 'claim', 'T-WT2', '--actor', 'dev-2']);
    fs.writeFileSync(
      path.join(wt2Path, 'src/shared.mjs'),
      "export const ITEMS = ['base', 'beta'];\n",
    );
    git(wt2Path, ['add', 'src/shared.mjs']);
    git(wt2Path, ['commit', '-m', 'feat: beta']);
    runInWt(wt2Path, ['gate', 'T-WT2']);
    runInWt(wt2Path, ['task', 'step', 'T-WT2', 'S1']);
    runInWt(wt2Path, ['submit', 'T-WT2', '--actor', 'dev-2']);

    // Neither worktree should have a dirty .lattice/stream.jsonl!
    expect(git(wt1Path, ['status', '--short'])).toBe('');
    expect(git(wt2Path, ['status', '--short'])).toBe('');

    // First merge-queue merges T-WT1 cleanly and cleanly reports conflict on T-WT2
    const mq1 = spawnSync(process.execPath, [BIN_PATH, '--cwd', repo, '--json', 'merge-queue'], {
      encoding: 'utf8',
    });
    expect(mq1.status).toBe(1);
    const mq1Json = JSON.parse(mq1.stdout) as {
      mergedCount: number;
      failedCount: number;
      items: Array<{ taskId: string; status: string; conflictFiles?: string[] }>;
    };
    expect(mq1Json.mergedCount).toBe(1);
    expect(mq1Json.items.find((i) => i.taskId === 'T-WT1')?.status).toBe('merged');
    const wt2Item = mq1Json.items.find((i) => i.taskId === 'T-WT2');
    expect(wt2Item?.status).toBe('conflict');
    expect(wt2Item?.conflictFiles).toContain('src/shared.mjs');

    // Second merge-queue with --resolve-cmd ALONE (no --resolve-with!) resolves T-WT2 cleanly
    const resolverScript = path.join(os.tmpdir(), `lattice-resolver-${Date.now()}.mjs`);
    fs.writeFileSync(
      resolverScript,
      `import fs from 'node:fs';\nfs.writeFileSync('src/shared.mjs', "export const ITEMS = ['base', 'alpha', 'beta'];\\n");\nimport {execFileSync} from 'node:child_process';execFileSync('git',['add','src/shared.mjs']);\n`,
    );
    try {
      const mq2 = spawnSync(
        process.execPath,
        [
          BIN_PATH,
          '--cwd',
          repo,
          '--json',
          'merge-queue',
          '--task',
          'T-WT2',
          '--resolve-cmd',
          `${JSON.stringify(process.execPath)} ${JSON.stringify(resolverScript)}`,
        ],
        { encoding: 'utf8' },
      );
      expect(mq2.status, `mq2 failed: ${mq2.stderr} ${mq2.stdout}`).toBe(0);
      const mq2Json = JSON.parse(mq2.stdout) as { mergedCount: number };
      expect(mq2Json.mergedCount).toBe(1);
      expect(fs.readFileSync(path.join(repo, 'src/shared.mjs'), 'utf8')).toContain("'beta'");
    } finally {
      fs.rmSync(resolverScript, { force: true });
    }

    // 4. Arena anchors baseRef to main HEAD (not stale task.baseSha from prior commits)
    const db2 = openStateDb(paths.stateDbPath);
    const arenaWorker = path.join(os.tmpdir(), `lattice-arena-worker-${Date.now()}.mjs`);
    fs.writeFileSync(
      arenaWorker,
      `import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
fs.writeFileSync('src/arena.mjs', 'export const arenaOk = true;\\n');
execFileSync('git', ['add', 'src/arena.mjs']);
execFileSync('git', ['commit', '-m', 'feat: arena impl']);
`,
    );
    try {
      createTask(db2, paths, config, {
        id: 'T-ARENA',
        title: 'Strict boundary arena task',
        rigor: 'L1',
        allow: ['src/arena.mjs'],
        strictBoundary: true,
        steps: [{ id: 'S1', title: 'Write arena' }],
        actor: 'alice',
      });
      // Commit a 30-line unrelated file on main AFTER creating T-ARENA!
      fs.writeFileSync(
        path.join(repo, 'src/unrelated.mjs'),
        Array.from({ length: 30 }, (_, i) => `export const u${i} = ${i};`).join('\n') + '\n',
      );
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-m', 'chore: unrelated main work after T-ARENA created']);

      const arenaRep = await runModelArenaAsync(db2, paths, config, {
        taskId: 'T-ARENA',
        candidates: [
          {
            name: 'claude',
            target: 'claude',
            commandOverride: `${JSON.stringify(process.execPath)} ${JSON.stringify(arenaWorker)}`,
          },
        ],
      });
      expect(arenaRep.winner).toBe('claude');
      expect(arenaRep.candidates[0]!.gatePassed).toBe(true);
      expect(arenaRep.candidates[0]!.touchedFiles).toBe(1);
      expect(arenaRep.candidates[0]!.diffLines).toBeLessThan(10);

      // 5. Inline escape syntax accepts both `// lattice-allow: <rule> (reason)` and `// lattice-allow <rule>: reason` + wildcard `*`
      const escNoColon = scanContentForLaziness(
        'src/esc.mjs',
        'export function f() {\n  // lattice-allow no-todo: Tracked in JIRA-99\n  // TODO: phase 2\n  return 1;\n}\n',
        config,
        { mode: 'gate' },
      );
      expect(escNoColon.issues).toHaveLength(0);
      expect(escNoColon.escapes).toHaveLength(1);
      expect(escNoColon.escapes[0]!.reason).toBe('Tracked in JIRA-99');

      const escWildcard = scanContentForLaziness(
        'src/esc.mjs',
        'export function g() {\n  // lattice-allow * (emergency hotfix)\n  // TODO: cleanup\n  return 2;\n}\n',
        config,
        { mode: 'gate' },
      );
      expect(escWildcard.issues).toHaveLength(0);
      expect(escWildcard.escapes).toHaveLength(1);
      expect(escWildcard.escapes[0]!.reason).toBe('emergency hotfix');

      // 6. matchVaccines deduplicates identical rules (e.g., inoculated global + local repo copies)
      saveLesson(db2, paths, config, {
        actor: 'alice',
        trigger: 'dup check 1',
        rule: 'Always append .js on ESM relative imports',
        pathGlobs: ['src/**'],
      });
      saveLesson(db2, paths, config, {
        actor: 'alice',
        trigger: 'dup check 2',
        rule: 'Always append .js on ESM relative imports',
        pathGlobs: ['src/**'],
      });
      const deduped = matchVaccines(db2, paths, config, { relPath: 'src/arena.mjs', maxItems: 4 });
      expect(
        deduped.filter((v) => v.rule === 'Always append .js on ESM relative imports'),
      ).toHaveLength(1);
    } finally {
      fs.rmSync(arenaWorker, { force: true });
      db2.close();
    }
  });
});
