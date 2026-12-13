import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  applyRuleGraduations,
  claimTask,
  completeStep,
  createTask,
  evaluateHookEvent,
  getModelTelemetryStats,
  loadConfig,
  loadLocalIdentity,
  openStateDb,
  pickArenaWinner,
  proposeRuleGraduations,
  recallRecentSessions,
  resolveRepoPaths,
  runCrossModelRelay,
  runDeterministicGate,
  runModelArena,
  saveLesson,
  saveLessonToGlobalBrain,
  searchMemory,
  submitTask,
  transitionTask,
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

describe('P2-C: Cross-Model Relay & Arena, Vaccine Graduation, Global Brain & Model Telemetry', () => {
  it('runs cross-model headless relay (diagnose & RBAC review) and dual-model isolated worktree arena + winner merge', () => {
    const home = makeTempDir('lattice-p2c-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-p2c-relay-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src/calc.mjs'),
      'export function add(a, b) { return a + b; }\n',
      'utf8',
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({ cwd: repo, targets: ['claude'], auto: true, actor: 'arch-1' });
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init lattice']);

    const paths = resolveRepoPaths(repo);
    const config = { ...loadConfig(paths), requireDistinctModelFamily: true };
    const db = openStateDb(paths.stateDbPath);

    try {
      const task = createTask(db, paths, config, {
        title: 'Add multiply helper',
        rigor: 'L2',
        allow: ['src/**'],
        steps: [{ id: 'S1', title: 'Add multiply' }],
        acs: [
          {
            id: 'AC-1',
            text: 'multiply(3, 4) === 12',
            kind: 'functional',
            verify: `${process.execPath} -e "import('./src/calc.mjs').then(m => { if (m.multiply?.(3,4) !== 12) process.exit(1); })"`,
          },
        ],
        actor: 'arch-1',
        role: 'architect',
      });
      transitionTask(db, paths, config, task.id, 'ready', 'arch-1', 'architect');
      claimTask(db, paths, config, { taskId: task.id, actor: 'dev-gemini', modelFamily: 'gemini' });

      // 1. Diagnose relay (mocked headless claude CLI) saves diagnosis into SessionMemory
      const diag = runCrossModelRelay(db, paths, config, {
        taskId: task.id,
        target: 'claude',
        mode: 'diagnose',
        commandOverride: `${process.execPath} -e "console.log('Root cause: export multiply from src/calc.mjs')"`,
      });
      expect(diag.exitCode).toBe(0);
      expect(diag.sessionId).toBeTruthy();
      const sessions = recallRecentSessions(db, { taskId: task.id, limit: 3 });
      expect(sessions[0]?.summary).toContain('export multiply');

      // 2. Arena mode: compete 2 headless candidates in isolated worktrees -> clean candidate beats lazy/failing one!
      const arena = runModelArena(db, paths, config, {
        taskId: task.id,
        candidates: [
          {
            name: 'model-good',
            target: 'claude',
            commandOverride: `${process.execPath} -e "const fs=require('fs'),cp=require('child_process'); fs.appendFileSync('src/calc.mjs','export function multiply(a,b){return a*b;}\\n'); cp.execSync('git add src/calc.mjs && git commit -m feat:good');"`,
          },
          {
            name: 'model-bad',
            target: 'codex',
            commandOverride: `${process.execPath} -e "const fs=require('fs'),cp=require('child_process'); fs.appendFileSync('src/calc.mjs','export function multiply(a,b){return 0;}\\n'); cp.execSync('git add src/calc.mjs && git commit -m feat:bad');"`,
          },
        ],
      });
      expect(arena.winner).toBe('model-good');
      expect(arena.candidates[0]?.gatePassed).toBe(true);
      expect(arena.candidates[1]?.gatePassed).toBe(false);

      // Pick winner -> merges winning branch cleanly and cleans up BOTH arena worktrees
      const picked = pickArenaWinner(db, paths, task.id, 'model-good');
      expect(picked.mergedBranch).toContain('model-good');
      expect(picked.cleanedWorktrees).toBe(2);
      expect(fs.readFileSync(path.join(repo, 'src/calc.mjs'), 'utf8')).toContain('multiply');

      // Complete step, gate, submit, then run cross-model Review Relay (claude reviewing gemini's work!)
      completeStep(db, paths, config, task.id, 'S1', 'dev-gemini');
      const gate = runDeterministicGate(db, paths, config, {
        taskId: task.id,
        actor: 'dev-gemini',
      });
      expect(gate.passed).toBe(true);
      submitTask(db, paths, config, { taskId: task.id, actor: 'dev-gemini' });

      const rev = runCrossModelRelay(db, paths, config, {
        taskId: task.id,
        target: 'claude',
        mode: 'review',
        commandOverride: `${process.execPath} -e "console.log(JSON.stringify({decision:'approve',summary:'Clean implementation',findings:[]}))"`,
      });
      expect(rev.verdict?.decision).toBe('approve');
      expect(rev.verdict?.modelFamily).toBe('claude');
    } finally {
      db.close();
    }
  });

  it('graduates recurring vaccines into lattice.yaml hard rules, auto-inoculates new repos from Global Brain, and tracks per-model telemetry + adaptive harness', () => {
    const home = makeTempDir('lattice-p2c-brain-home-');
    process.env.LATTICE_HOME = home;

    // Seed Global Craft Brain with a NestJS+TypeScript lesson BEFORE initializing the repo
    saveLessonToGlobalBrain({
      topicKey: 'nestjs-esm-ext',
      stackTags: ['nestjs', 'typescript'],
      pathGlobs: ['src/**/*.ts'],
      trigger: 'ESM relative imports',
      rule: 'Always append .js extension on relative TypeScript ESM imports',
      sourceRepo: 'aisuo-hub',
      hitCount: 5,
    });

    const repo = makeTempDir('lattice-p2c-evolve-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({
        name: 'nest-demo',
        type: 'module',
        dependencies: { '@nestjs/core': '^11.0.0' },
        devDependencies: { typescript: '^5.8.0' },
      }),
      'utf8',
    );
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/main.ts'), 'export const app = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    // Auto-init detects ['esm','nestjs','node','typescript'] and auto-inoculates matching Global Brain lesson!
    const initRes = initProject({
      cwd: repo,
      targets: ['claude'],
      auto: true,
      actor: 'dev-gemini',
      modelFamily: 'gemini',
    });
    expect(initRes.actions.some((a) => a.detail.includes('Auto-inoculated 1'))).toBe(true);

    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    try {
      // Verify auto-inoculated vaccine is immediately searchable in local repo memory
      expect(
        searchMemory(db, paths, 'relative TypeScript ESM').some((h) => h.source === 'lesson'),
      ).toBe(true);

      // Add a recurring vaccine with backticked forbidden token `eval(` and simulate 3 hits -> graduate to hard rule!
      const config = {
        ...loadConfig(paths),
        adaptiveHarness: {
          gemini: { extraGroundReminder: true },
        },
      };
      const lesson = saveLesson(db, paths, config, {
        actor: 'dev-gemini',
        topicKey: 'no-eval-call',
        pathGlobs: ['src/**/*.ts'],
        trigger: 'dynamic code eval',
        rule: 'Never use `eval(` in runtime code',
      });
      db.prepare('UPDATE lessons SET hit_count = 3 WHERE id = ?').run(lesson.id);

      const proposals = proposeRuleGraduations(db, config, { minHits: 3 });
      expect(proposals).toHaveLength(1);
      expect(proposals[0]?.proposedRule.forbidRegex).toBe('eval\\(');
      expect(proposals[0]?.proposedRule.action).toBe('block');

      const applied = applyRuleGraduations(db, paths, config, { minHits: 3, actor: 'arch-1' });
      expect(applied.graduated).toHaveLength(1);

      // Reload config from disk -> graduated rule now deterministically BLOCKS `eval(` in PreToolUse!
      const reloaded = {
        ...loadConfig(paths),
        adaptiveHarness: { gemini: { extraGroundReminder: true } },
      };
      const identity = loadLocalIdentity(paths);

      const startDec = evaluateHookEvent(db, paths, reloaded, identity, {
        event: 'session_start',
        client: 'gemini',
        cwd: repo,
        raw: {},
      });
      expect(startDec.additionalContext).toContain('[Adaptive/gemini]');

      const blocked = evaluateHookEvent(db, paths, reloaded, identity, {
        event: 'pre_tool',
        client: 'gemini',
        cwd: repo,
        toolName: 'write_file',
        filePath: path.join(repo, 'src/main.ts'),
        content: 'export const x = eval("1+1");\n',
        raw: {},
      });
      expect(blocked.decision).toBe('deny');
      expect(blocked.ruleId).toContain('graduated-no-eval-call');

      // Model Telemetry Radar accurately breaks down gemini hook events & blocks!
      const telemetry = getModelTelemetryStats(db);
      const gem = telemetry.find((t) => t.modelFamily === 'gemini');
      expect(gem?.totalHookEvents).toBeGreaterThanOrEqual(2);
      expect(gem?.blockedCount).toBe(1);
    } finally {
      db.close();
    }
  });
});
