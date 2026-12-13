import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  buildTaskExplainBrief,
  buildTaskReplay,
  claimTask,
  completeStep,
  createCheckpoint,
  createTask,
  forkFromCheckpoint,
  loadConfig,
  openStateDb,
  resolveRepoPaths,
  runCapturedCommand,
  runDeterministicGate,
  runTargetedMutationProbe,
  searchMemory,
  transitionTask,
} from '@lattice/core';

const tempDirs: string[] = [];
const BIN_PATH = path.resolve(import.meta.dirname, '../../packages/cli/dist/bin.js');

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

describe('P2-B: Targeted Diff Mutation, TDD Red-Green Proof, Explain Brief & Time-Travel Fork', () => {
  it('exposes weak fake tests via isolated diff mutation without touching live workspace, and passes once real assertions exist', () => {
    const home = makeTempDir('lattice-p2b-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-p2b-mut-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), '# Mutation Demo\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({ cwd: repo, targets: ['claude'], auto: true, actor: 'dev-1' });
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init lattice']);

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      const baseSha = git(repo, ['rev-parse', 'HEAD']);
      const srcContent = [
        'export function applyDiscount(amount) {',
        '  if (amount >= 100) {',
        '    return amount - 10;',
        '  }',
        '  return amount;',
        '}',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(repo, 'src/discount.mjs'), srcContent, 'utf8');

      // Weak/fake test: only checks typeof, never tests the `>= 100` branch!
      fs.writeFileSync(
        path.join(repo, 'test/discount.test.mjs'),
        "import { applyDiscount } from '../src/discount.mjs';\nif (typeof applyDiscount(50) !== 'number') process.exit(1);\n",
        'utf8',
      );
      git(repo, ['add', 'src/discount.mjs', 'test/discount.test.mjs']);
      git(repo, ['commit', '-m', 'feat: add discount with weak test']);

      const weakReport = runTargetedMutationProbe(db, paths, config, {
        baseRef: baseSha,
        testCommand: `${process.execPath} test/discount.test.mjs`,
        maxMutants: 3,
      });
      expect(weakReport.baselinePassed).toBe(true);
      expect(weakReport.testedCount).toBeGreaterThan(0);
      expect(weakReport.survivedCount).toBeGreaterThan(0);
      expect(weakReport.passed).toBe(false);
      expect(weakReport.issues[0]?.ruleId).toBe('mutation-survived');
      // Live workspace file MUST remain completely untouched!
      expect(fs.readFileSync(path.join(repo, 'src/discount.mjs'), 'utf8')).toBe(srcContent);

      // Strengthen test with real boundary assertions -> mutant gets KILLED!
      fs.writeFileSync(
        path.join(repo, 'test/discount.test.mjs'),
        [
          "import { applyDiscount } from '../src/discount.mjs';",
          'if (applyDiscount(100) !== 90) process.exit(1);',
          'if (applyDiscount(99) !== 99) process.exit(1);',
          '',
        ].join('\n'),
        'utf8',
      );
      git(repo, ['add', 'test/discount.test.mjs']);
      git(repo, ['commit', '-m', 'test: strengthen boundary assertions']);

      const strongReport = runTargetedMutationProbe(db, paths, config, {
        baseRef: baseSha,
        testCommand: `${process.execPath} test/discount.test.mjs`,
        maxMutants: 3,
      });
      expect(strongReport.passed).toBe(true);
      expect(strongReport.killScore).toBe(100);
      expect(strongReport.survivedCount).toBe(0);
    } finally {
      db.close();
    }
  });

  it('enforces L2 TDD Red-Green proof, builds intent-level explain brief, detects replay anomalies, and executes time-travel fork', () => {
    const home = makeTempDir('lattice-p2b-home2-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-p2b-flow-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/app.mjs'), 'export const mode = "v1";\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({ cwd: repo, targets: ['claude'], auto: true, actor: 'arch-1' });
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init lattice']);

    const paths = resolveRepoPaths(repo);
    const config = {
      ...loadConfig(paths),
      gates: { ...loadConfig(paths).gates, requireTddProofForL2: true },
    };
    const db = openStateDb(paths.stateDbPath);

    try {
      const task = createTask(db, paths, config, {
        title: 'Add strict mode toggle',
        rigor: 'L2',
        domain: 'runtime',
        goal: 'Introduce strict runtime validation toggle.',
        allow: ['src/**'],
        steps: [{ id: 'S1', title: 'Implement toggle' }],
        acs: [
          {
            id: 'AC-1',
            text: 'Toggle check script passes',
            kind: 'functional',
            verify: `${process.execPath} -e "process.exit(0)"`,
          },
        ],
        deltaMarkdown:
          '### ADDED\n#### REQ-RT-01: Strict Toggle\n- **Then** strict mode returns true',
        actor: 'arch-1',
        role: 'architect',
      });
      transitionTask(db, paths, config, task.id, 'ready', 'arch-1', 'architect');
      claimTask(db, paths, config, { taskId: task.id, actor: 'dev-1', modelFamily: 'gemini' });

      // Save clean checkpoint BEFORE taking a bad dead-end
      const cleanCkpt = createCheckpoint(db, paths, {
        taskId: task.id,
        label: 'before-experiment',
      });

      // Simulate dead-end edits + 2 identical failing runs (Doom-Loop)
      fs.writeFileSync(path.join(repo, 'src/app.mjs'), 'export const mode = "broken";\n', 'utf8');
      runCapturedCommand(db, {
        cwd: repo,
        command: `${process.execPath} -e "console.error('TypeError: bad mode'); process.exit(1)"`,
        taskId: task.id,
      });
      runCapturedCommand(db, {
        cwd: repo,
        command: `${process.execPath} -e "console.error('TypeError: bad mode'); process.exit(1)"`,
        taskId: task.id,
      });

      const replay = buildTaskReplay(db, task.id);
      expect(replay.anomalies.some((a) => a.kind === 'doom-loop')).toBe(true);
      expect(replay.checkpoints.some((c) => c.id === cleanCkpt.id)).toBe(true);

      // Time-travel fork back to cleanCkpt -> restores file & saves negative pitfall vaccine!
      const forked = forkFromCheckpoint(db, paths, config, {
        checkpointId: cleanCkpt.id,
        actor: 'dev-1',
        reason: 'Global singleton mutation caused bad mode TypeError',
        lessonRule: 'Never mutate runtime mode via global singleton',
      });
      expect(forked.rollback.applied).toBe(true);
      expect(forked.rollback.safetyCheckpoint).toBeTruthy();
      expect(fs.readFileSync(path.join(repo, 'src/app.mjs'), 'utf8')).toBe(
        'export const mode = "v1";\n',
      );
      expect(searchMemory(db, paths, 'global singleton').some((h) => h.source === 'lesson')).toBe(
        true,
      );

      // Implement cleanly and verify TDD Red-Green gate enforcement
      fs.writeFileSync(
        path.join(repo, 'src/app.mjs'),
        'export const mode = "v2";\n// lattice-allow: no-todo (tracking follow-up cleanup)\n// TODO: minor\n',
        'utf8',
      );
      git(repo, ['add', 'src/app.mjs']);
      git(repo, ['commit', '-m', 'feat: v2 strict mode']);
      completeStep(db, paths, config, task.id, 'S1', 'dev-1');

      // Before recording a RED->GREEN pair on the same command, L2 gate blocks with tdd-red-green-missing
      const failTdd = runDeterministicGate(db, paths, config, { taskId: task.id, actor: 'dev-1' });
      expect(failTdd.passed).toBe(false);
      expect(failTdd.issues.some((i) => i.ruleId === 'tdd-red-green-missing')).toBe(true);

      // Record RED then GREEN on the same test command -> passes!
      const tddCmd = `${process.execPath} -e "process.exit(Number(process.env.TDD_EXIT || 0))"`;
      runCapturedCommand(db, {
        cwd: repo,
        command: tddCmd,
        taskId: task.id,
        envExtra: { TDD_EXIT: '1' },
      });
      runCapturedCommand(db, {
        cwd: repo,
        command: tddCmd,
        taskId: task.id,
        envExtra: { TDD_EXIT: '0' },
      });

      const passGate = runDeterministicGate(db, paths, config, { taskId: task.id, actor: 'dev-1' });
      expect(passGate.passed).toBe(true);

      // Explain brief synthesizes Goal, REQ-RT-01, AC evidence, TDD Verified, and lattice-allow escape!
      const brief = buildTaskExplainBrief(db, paths, config, task.id);
      expect(brief.tddProof.satisfied).toBe(true);
      expect(brief.markdown).toContain('REQ-RT-01: Strict Toggle');
      expect(brief.markdown).toContain('TDD Red→Green**: Verified');
      expect(brief.markdown).toContain('lattice-allow no-todo');
      expect(brief.commits.length).toBeGreaterThanOrEqual(1);

      // CLI lt explain works end-to-end
      const cliExplain = execFileSync(
        process.execPath,
        [BIN_PATH, '--cwd', repo, 'explain', task.id],
        { encoding: 'utf8', env: { ...process.env, LATTICE_HOME: home } },
      );
      expect(cliExplain).toContain('# Review Brief: Add strict mode toggle');
    } finally {
      db.close();
    }
  });
});
