import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  archiveTask,
  checkStaleSpecs,
  claimTask,
  completeStep,
  createTask,
  ensureSynced,
  getReadyTasks,
  getTaskById,
  loadConfig,
  openStateDb,
  recordVerdict,
  resolveRepoPaths,
  runDeterministicGate,
  saveLesson,
  saveSessionMemory,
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

function initGitRepo(dir: string): void {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Tester']);
  git(dir, ['config', 'user.email', 'tester@example.com']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Workflow, RBAC, OpenSpec Archive & Cross-Machine Git Sync', () => {
  it('merges stream.jsonl cleanly across two concurrent clones with zero Git conflicts', () => {
    const home = makeTempDir('lattice-home-');
    process.env.LATTICE_HOME = home;

    const bare = makeTempDir('lattice-bare-');
    git(bare, ['init', '--bare', '-b', 'main']);

    const cloneA = makeTempDir('lattice-clone-a-');
    const cloneB = makeTempDir('lattice-clone-b-');

    git(cloneA, ['clone', bare, '.']);
    git(cloneA, ['checkout', '-b', 'main']);
    git(cloneA, ['config', 'user.name', 'Claude']);
    git(cloneA, ['config', 'user.email', 'claude@example.com']);
    fs.writeFileSync(path.join(cloneA, 'index.ts'), 'export const v = 1;\n', 'utf8');
    initProject({ cwd: cloneA, targets: ['claude'], actor: 'claude-local' });
    git(cloneA, ['add', '.']);
    git(cloneA, ['commit', '-m', 'chore: init lattice']);
    git(cloneA, ['push', '-u', 'origin', 'main']);

    git(cloneB, ['clone', bare, '.']);
    git(cloneB, ['config', 'user.name', 'Codex']);
    git(cloneB, ['config', 'user.email', 'codex@example.com']);
    git(cloneB, ['config', 'pull.rebase', 'false']);

    // Machine A creates task A + session memory
    const pathsA = resolveRepoPaths(cloneA);
    const cfgA = loadConfig(pathsA);
    const dbA = openStateDb(pathsA.stateDbPath);
    const taskA = createTask(dbA, pathsA, cfgA, {
      title: 'Auth module',
      rigor: 'L1',
      actor: 'claude-local',
    });
    saveSessionMemory(dbA, pathsA, cfgA, {
      actor: 'claude-local',
      taskId: taskA.id,
      summary: 'Bootstrapped auth module',
    });
    dbA.close();
    git(cloneA, ['add', '.lattice']);
    git(cloneA, ['commit', '-m', 'feat: task A']);
    git(cloneA, ['push']);

    // Machine B concurrently creates task B + lesson without pulling first
    const pathsB = resolveRepoPaths(cloneB);
    const cfgB = loadConfig(pathsB);
    const dbB = openStateDb(pathsB.stateDbPath);
    ensureSynced(dbB, pathsB.streamPath, true);
    const taskB = createTask(dbB, pathsB, cfgB, {
      title: 'Billing module',
      rigor: 'L1',
      actor: 'codex-laptop',
    });
    saveLesson(dbB, pathsB, cfgB, {
      actor: 'codex-laptop',
      trigger: 'decimal math',
      rule: 'Use integer cents for billing',
      pathGlobs: ['src/billing/**'],
    });
    dbB.close();
    git(cloneB, ['add', '.lattice']);
    git(cloneB, ['commit', '-m', 'feat: task B']);

    // Machine B pulls from origin -> merge=union resolves stream.jsonl with ZERO conflicts!
    git(cloneB, ['pull', '--no-edit']);

    const dbB2 = openStateDb(pathsB.stateDbPath);
    const synced = ensureSynced(dbB2, pathsB.streamPath, true);
    expect(synced.replayed).toBeGreaterThanOrEqual(2);
    expect(getTaskById(dbB2, taskA.id)?.title).toBe('Auth module');
    expect(getTaskById(dbB2, taskB.id)?.title).toBe('Billing module');
    dbB2.close();
  });

  it('enforces L2 micro-steps, SHA-bound gate, RBAC separation, cross-model policy, and 3-round escalation', () => {
    const home = makeTempDir('lattice-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-l2-');
    initGitRepo(repo);
    initProject({ cwd: repo, targets: ['claude'], actor: 'arch-1' });
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init lattice']);

    const paths = resolveRepoPaths(repo);
    const config = { ...loadConfig(paths), requireDistinctModelFamily: true };
    const db = openStateDb(paths.stateDbPath);

    try {
      const t1 = createTask(db, paths, config, {
        title: 'Add token rotation',
        rigor: 'L2',
        domain: 'auth',
        allow: ['src/auth/**'],
        deny: ['src/billing/**'],
        strictBoundary: true,
        steps: [
          { id: 'S1', title: 'Add rotate helper' },
          { id: 'S2', title: 'Export helper' },
        ],
        deltaMarkdown:
          '### ADDED\n#### REQ-AUTH-01: Rotate Token\n- **Given** valid token\n- **When** rotating\n- **Then** issue new token\n\n### MODIFIED\n*(none)*\n\n### REMOVED\n*(none)*',
        actor: 'arch-1',
        role: 'architect',
      });

      // Dependent task should not be ready until t1 completes
      const t2 = createTask(db, paths, config, {
        title: 'Consume rotation',
        rigor: 'L1',
        dependsOn: [t1.id],
        actor: 'arch-1',
      });
      expect(getReadyTasks(db).some((t) => t.id === t2.id)).toBe(false);

      // L2 draft cannot be claimed directly
      expect(() =>
        claimTask(db, paths, config, { taskId: t1.id, actor: 'dev-gemini', modelFamily: 'gemini' }),
      ).toThrow(/draft/);

      // Only architect can mark ready
      expect(() =>
        transitionTask(db, paths, config, t1.id, 'ready', 'dev-gemini', 'implementer'),
      ).toThrow(/Only architect/);
      transitionTask(db, paths, config, t1.id, 'ready', 'arch-1', 'architect');

      claimTask(db, paths, config, { taskId: t1.id, actor: 'dev-gemini', modelFamily: 'gemini' });

      // Sequential micro-steps: S2 blocked before S1
      expect(() => completeStep(db, paths, config, t1.id, 'S2', 'dev-gemini')).toThrow(
        /prior step S1/,
      );

      fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
      fs.writeFileSync(
        path.join(repo, 'src/auth/rotate.ts'),
        'export function rotate(): string { return "ok"; }\n',
        'utf8',
      );
      git(repo, ['add', 'src/auth/rotate.ts']);
      git(repo, ['commit', '-m', 'feat(auth): add rotate']);
      completeStep(db, paths, config, t1.id, 'S1', 'dev-gemini');
      completeStep(db, paths, config, t1.id, 'S2', 'dev-gemini');

      // Cannot submit before passing gate
      expect(() => submitTask(db, paths, config, { taskId: t1.id, actor: 'dev-gemini' })).toThrow(
        /gate has not passed/,
      );

      const gate1 = runDeterministicGate(db, paths, config, { taskId: t1.id, actor: 'dev-gemini' });
      expect(gate1.passed).toBe(true);

      // New commit invalidates previous gate SHA!
      fs.writeFileSync(
        path.join(repo, 'src/auth/rotate.ts'),
        'export function rotate(): string { return "v2"; }\n',
        'utf8',
      );
      git(repo, ['add', 'src/auth/rotate.ts']);
      git(repo, ['commit', '-m', 'feat(auth): tweak']);
      expect(() => submitTask(db, paths, config, { taskId: t1.id, actor: 'dev-gemini' })).toThrow(
        /changed after last passing gate/,
      );

      const gate2 = runDeterministicGate(db, paths, config, { taskId: t1.id, actor: 'dev-gemini' });
      expect(gate2.passed).toBe(true);

      const submitted = submitTask(db, paths, config, { taskId: t1.id, actor: 'dev-gemini' });
      expect(submitted.status).toBe('reviewing');

      // RBAC: same actor cannot review
      expect(() =>
        recordVerdict(db, paths, config, {
          taskId: t1.id,
          kind: 'review',
          decision: 'approve',
          actor: 'dev-gemini',
          role: 'reviewer',
          modelFamily: 'claude',
        }),
      ).toThrow(/Separation of duties/);

      // Cross-model policy: same modelFamily cannot review
      expect(() =>
        recordVerdict(db, paths, config, {
          taskId: t1.id,
          kind: 'review',
          decision: 'approve',
          actor: 'reviewer-2',
          role: 'reviewer',
          modelFamily: 'gemini',
        }),
      ).toThrow(/distinct model family/);

      // Reject requires structured finding
      expect(() =>
        recordVerdict(db, paths, config, {
          taskId: t1.id,
          kind: 'review',
          decision: 'reject',
          actor: 'rev-claude',
          role: 'reviewer',
          modelFamily: 'claude',
          findings: [],
        }),
      ).toThrow(/structured finding/);

      // 3 consecutive rejections trigger circuit breaker -> escalated!
      for (let r = 1; r <= 3; r++) {
        const res = recordVerdict(db, paths, config, {
          taskId: t1.id,
          kind: 'review',
          decision: 'reject',
          actor: 'rev-claude',
          role: 'reviewer',
          modelFamily: 'claude',
          findings: [{ severity: 'major', message: `Round ${r} issue` }],
        });
        expect(res.escalated).toBe(r === 3);
        expect(res.task.status).toBe(r === 3 ? 'escalated' : 'rework');
      }

      // OpenSpec delta merge & archive + living spec staleness detection
      const archived = archiveTask(db, paths, config, t1.id, 'arch-1', true);
      expect(archived.specMerge.addedCount).toBe(1);
      expect(archived.specMerge.mergedSpecPath).toBeTruthy();
      expect(fs.existsSync(archived.specMerge.mergedSpecPath!)).toBe(true);
      const specContent = fs.readFileSync(archived.specMerge.mergedSpecPath!, 'utf8');
      expect(specContent).toContain('REQ-AUTH-01: Rotate Token');
      // Active change file removed cleanly
      expect(fs.existsSync(path.join(paths.changesDir, `${t1.id}.md`))).toBe(false);

      // Update staleThresholdCommits to 1 and add a commit in src/auth/** -> stale!
      const tweaked = specContent.replace('staleThresholdCommits: 10', 'staleThresholdCommits: 1');
      fs.writeFileSync(archived.specMerge.mergedSpecPath!, tweaked, 'utf8');
      fs.writeFileSync(
        path.join(repo, 'src/auth/rotate.ts'),
        'export function rotate(): string { return "v3"; }\n',
        'utf8',
      );
      git(repo, ['add', 'src/auth/rotate.ts']);
      git(repo, ['commit', '-m', 'feat(auth): drift']);

      const staleReport = checkStaleSpecs(db, paths);
      expect(staleReport.find((s) => s.domain === 'auth')?.stale).toBe(true);
    } finally {
      db.close();
    }
  });
});
