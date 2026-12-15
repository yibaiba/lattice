import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  claimTask,
  createManagedWorktree,
  createTask,
  getTaskById,
  isWorkingTreeClean,
  listManagedWorktrees,
  loadConfig,
  openStateDb,
  resolveRepoPaths,
  runExecutionWave,
  runMergeQueue,
  saveSessionMemory,
  transitionTask,
} from '@lattice/core';

const tempDirs: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'WaveTester',
      GIT_AUTHOR_EMAIL: 'wave@example.com',
      GIT_COMMITTER_NAME: 'WaveTester',
      GIT_COMMITTER_EMAIL: 'wave@example.com',
    },
  }).trim();
}

function makeTempRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  git(dir, ['init', '-b', 'main']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/shared.ts'), 'export const VERSION = "1.0.0";\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('P3-C: Async Parallel DAG Wave Runner & Serial Anti-Regression Merge Queue', () => {
  it('dispatches Wave 1 concurrently across isolated worktrees, merges serially, unlocks Wave 2, and passes strictBoundary gates', async () => {
    const repo = makeTempRepo('lattice-p3c-wave-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'lead', targets: ['claude'] });
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init lattice']);

    // Write a tiny deterministic offline mock worker script outside git tracked files
    const workerScript = path.join(repo, '.lattice/.local/mock-worker.mjs');
    fs.writeFileSync(
      workerScript,
      `import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const taskId = process.env.LATTICE_TASK_ID || '';
const prompt = process.env.LATTICE_RELAY_PROMPT || '';
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Bot',
  GIT_AUTHOR_EMAIL: 'bot@example.com',
  GIT_COMMITTER_NAME: 'Bot',
  GIT_COMMITTER_EMAIL: 'bot@example.com',
};

if (taskId === 'W1-A') {
  fs.writeFileSync('src/a.ts', 'export const alpha = 10;\\n', 'utf8');
} else if (taskId === 'W1-B') {
  fs.writeFileSync('src/b.ts', 'export const beta = 20;\\n', 'utf8');
} else if (taskId === 'W2-SUM') {
  // Verify Wave 1 files were already merged into main before Wave 2 worktree branched!
  if (!fs.existsSync('src/a.ts') || !fs.existsSync('src/b.ts')) {
    console.error('Missing merged Wave 1 files in Wave 2 worktree!');
    process.exit(2);
  }
  // Verify upstream context inheritance was delivered in prompt!
  if (!prompt.includes('Upstream:')) {
    console.error('Missing upstream dependency context in Wave 2 prompt!');
    process.exit(3);
  }
  fs.writeFileSync(
    'src/combined.ts',
    'import { alpha } from "./a.js";\\nimport { beta } from "./b.js";\\nexport const total = alpha + beta;\\n',
    'utf8',
  );
} else {
  process.exit(1);
}

execFileSync('git', ['add', 'src/'], { env: gitEnv });
execFileSync('git', ['commit', '-m', 'feat(' + taskId + '): implement'], { env: gitEnv });
console.log('Done ' + taskId);
`,
      'utf8',
    );

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      // Create 3-task fan-in DAG: W1-A & W1-B disjoint -> Wave 1 parallel; W2-SUM depends on both -> Wave 2
      createTask(db, paths, config, {
        id: 'W1-A',
        title: 'Create alpha module',
        rigor: 'L1',
        allow: ['src/a.ts'],
        strictBoundary: true,
        steps: [{ id: 'S1', title: 'Write src/a.ts' }],
        actor: 'lead',
      });
      createTask(db, paths, config, {
        id: 'W1-B',
        title: 'Create beta module',
        rigor: 'L1',
        allow: ['src/b.ts'],
        strictBoundary: true,
        steps: [{ id: 'S1', title: 'Write src/b.ts' }],
        actor: 'lead',
      });
      createTask(db, paths, config, {
        id: 'W2-SUM',
        title: 'Combine alpha and beta',
        rigor: 'L1',
        dependsOn: ['W1-A', 'W1-B'],
        allow: ['src/combined.ts'],
        strictBoundary: true,
        steps: [{ id: 'S1', title: 'Write src/combined.ts' }],
        actor: 'lead',
      });

      // Seed a decision note on W1-A so W2-SUM inherits it via Upstream context
      saveSessionMemory(db, paths, config, {
        actor: 'lead',
        taskId: 'W1-A',
        summary: 'alpha exports numeric constant 10',
        decisions: ['Export named const alpha'],
      });

      const summary = await runExecutionWave(db, paths, config, {
        target: 'claude',
        concurrency: 2,
        autoMerge: true,
        commandOverride: `node "${workerScript}"`,
      });

      expect(summary.wavesExecuted).toHaveLength(2);
      expect(summary.wavesExecuted[0]!.taskIds.sort()).toEqual(['W1-A', 'W1-B']);
      expect(summary.wavesExecuted[0]!.mergeReport?.mergedCount).toBe(2);
      expect(summary.wavesExecuted[1]!.taskIds).toEqual(['W2-SUM']);
      expect(summary.wavesExecuted[1]!.mergeReport?.mergedCount).toBe(1);
      expect(summary.remainingPending).toBe(0);

      // All 3 files landed cleanly on main, and managed worktrees were auto-cleaned!
      expect(fs.existsSync(path.join(repo, 'src/a.ts'))).toBe(true);
      expect(fs.existsSync(path.join(repo, 'src/b.ts'))).toBe(true);
      expect(fs.existsSync(path.join(repo, 'src/combined.ts'))).toBe(true);
      expect(listManagedWorktrees(db)).toHaveLength(0);
      expect(getTaskById(db, 'W2-SUM')?.status).toBe('archived');
    } finally {
      db.close();
    }
  });

  it('aborts rebase cleanly on git conflict in Merge Queue and skips dependent downstream tasks without corrupting main', () => {
    const repo = makeTempRepo('lattice-p3c-conflict-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'lead', targets: ['claude'] });
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init lattice']);

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      createTask(db, paths, config, {
        id: 'C1',
        title: 'Bump version to 2.0.0',
        rigor: 'L0',
        actor: 'lead',
      });
      createTask(db, paths, config, {
        id: 'C2',
        title: 'Conflicting bump to 3.0.0',
        rigor: 'L0',
        actor: 'lead',
      });
      createTask(db, paths, config, {
        id: 'C3',
        title: 'Downstream of C2',
        rigor: 'L0',
        dependsOn: ['C2'],
        actor: 'lead',
      });

      const wt1 = createManagedWorktree(db, paths, config, {
        taskId: 'C1',
        actor: 'lead',
        branch: 'feat/C1',
      });
      const wt2 = createManagedWorktree(db, paths, config, {
        taskId: 'C2',
        actor: 'lead',
        branch: 'feat/C2',
      });
      const wt3 = createManagedWorktree(db, paths, config, {
        taskId: 'C3',
        actor: 'lead',
        branch: 'feat/C3',
      });

      claimTask(db, paths, config, {
        taskId: 'C1',
        actor: 'lead',
        branch: wt1.branch,
        worktreePath: wt1.path,
      });
      fs.writeFileSync(path.join(wt1.path, 'src/shared.ts'), 'export const VERSION = "2.0.0";\n');
      git(wt1.path, ['add', 'src/shared.ts']);
      git(wt1.path, ['commit', '-m', 'feat(C1): 2.0.0']);
      transitionTask(db, paths, config, 'C1', 'done', 'lead', 'architect');

      claimTask(db, paths, config, {
        taskId: 'C2',
        actor: 'lead',
        branch: wt2.branch,
        worktreePath: wt2.path,
      });
      fs.writeFileSync(path.join(wt2.path, 'src/shared.ts'), 'export const VERSION = "3.0.0";\n');
      git(wt2.path, ['add', 'src/shared.ts']);
      git(wt2.path, ['commit', '-m', 'feat(C2): 3.0.0']);
      transitionTask(db, paths, config, 'C2', 'done', 'lead', 'architect');

      claimTask(db, paths, config, {
        taskId: 'C3',
        actor: 'lead',
        force: true, // Deliberately queue a downstream branch to exercise conflict propagation.
        branch: wt3.branch,
        worktreePath: wt3.path,
      });
      fs.writeFileSync(path.join(wt3.path, 'src/extra.ts'), 'export const extra = true;\n');
      git(wt3.path, ['add', 'src/extra.ts']);
      git(wt3.path, ['commit', '-m', 'feat(C3): extra']);
      transitionTask(db, paths, config, 'C3', 'done', 'lead', 'architect');

      const report = runMergeQueue(db, paths, config, {
        taskIds: ['C1', 'C2', 'C3'],
        actor: 'merger',
      });

      expect(report.mergedCount).toBe(1);
      expect(report.failedCount).toBe(1);

      const r1 = report.items.find((i) => i.taskId === 'C1');
      const r2 = report.items.find((i) => i.taskId === 'C2');
      const r3 = report.items.find((i) => i.taskId === 'C3');
      expect(r1?.status).toBe('merged');
      expect(r2?.status).toBe('conflict');
      expect(r2?.conflictFiles).toContain('src/shared.ts');
      expect(r3?.status).toBe('skipped');

      // Verify C2's worktree was cleanly aborted (NOT stuck mid-rebase!) and main has C1 cleanly
      const wt2Clean = isWorkingTreeClean(wt2.path);
      expect(wt2Clean.dirtyFiles.filter((f) => !f.startsWith('.lattice/'))).toEqual([]);
      expect(fs.readFileSync(path.join(repo, 'src/shared.ts'), 'utf8')).toContain('2.0.0');
    } finally {
      db.close();
    }
  });
});
