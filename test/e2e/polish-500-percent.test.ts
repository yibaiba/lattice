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
  computeNextAction,
  createTask,
  defaultConfig,
  getMeta,
  initLivingSpec,
  loadConfig,
  openStateDb,
  repairRepoDoctor,
  resolveRepoPaths,
  runDeterministicGate,
  saveSessionMemory,
  scanAddedLinesForSecrets,
  scanContentForLaziness,
  submitTask,
  transitionTask,
} from '@lattice/core';
import { startWarRoomServer } from '@lattice/ui';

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

describe('500% Polish: lt next, lt doctor --fix, HEAD-cached stale specs, entropy secrets, zero-FP TODO & War Room DAG/Search', () => {
  it('enforces high-entropy secret detection without placeholder false positives and ignores TODO inside string literals', () => {
    const cfg = defaultConfig();

    // Real comment TODO is blocked in gate mode; string-literal TODO produces ZERO false positives!
    const strOnly = scanContentForLaziness(
      'src/parser.ts',
      'export const hint = "// TODO: document this later";\nexport const re = /TODO|FIXME/;\n',
      cfg,
      { mode: 'gate' },
    );
    expect(strOnly.issues).toEqual([]);

    const realTodo = scanContentForLaziness(
      'src/parser.ts',
      'export const ok = 1;\n// TODO: actually unfinished\n',
      cfg,
      { mode: 'gate' },
    );
    expect(realTodo.issues.some((i) => i.ruleId === 'no-todo')).toBe(true);

    // High-entropy custom webhook secret caught; placeholder ignored!
    const secretIssues = scanAddedLinesForSecrets([
      {
        file: 'src/config.ts',
        line: 10,
        text: 'export const webhookSecret = "k9Xm2Qp7Vz4Lr8Nw1Jc5Bt6Hy3Gf";',
      },
      {
        file: 'src/config.ts',
        line: 11,
        text: 'export const apiKey = "fake_placeholder_example_123456";',
      },
    ]);
    expect(secretIssues).toHaveLength(1);
    expect(secretIssues[0]?.ruleId).toBe('secret-high-entropy');
    expect(secretIssues[0]?.line).toBe(10);
  });

  it('guides every task phase via lt next, self-heals via lt doctor --fix, caches stale specs by HEAD SHA, renders grouped help, and powers War Room DAG/Search', async () => {
    const home = makeTempDir('lattice-500-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-500-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    // Grouped lt --help highlights Daily Essentials cleanly
    const helpText = execFileSync(process.execPath, [BIN_PATH, '--help'], { encoding: 'utf8' });
    expect(helpText).toContain('Daily Essentials (90% of your workflow):');
    expect(helpText).toContain('next');

    initProject({ cwd: repo, targets: ['claude'], auto: true, actor: 'dev-1' });
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init lattice']);

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      // 1. Stale specs cache populates meta on first run and invalidates on new commit
      initLivingSpec(db, paths, {
        domain: 'core',
        tracks: ['src/**'],
        staleThresholdCommits: 1,
        requirements: [{ id: 'REQ-CORE-01', title: 'Core invariant' }],
      });
      const stale1 = checkStaleSpecs(db, paths);
      expect(stale1[0]?.stale).toBe(false);
      const cacheKey1 = getMeta(db, 'stale_specs_cache_key');
      expect(cacheKey1).toBeTruthy();

      fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 2;\n', 'utf8');
      git(repo, ['add', 'src/a.ts']);
      git(repo, ['commit', '-m', 'feat: update a']);
      const stale2 = checkStaleSpecs(db, paths);
      expect(stale2[0]?.stale).toBe(true);
      expect(getMeta(db, 'stale_specs_cache_key')).not.toBe(cacheKey1);

      // 2. lt next walks cleanly through draft -> ready -> step -> gate -> submit -> archive
      const task = createTask(db, paths, config, {
        title: 'Autopilot task',
        rigor: 'L2',
        allow: ['src/**'],
        steps: [{ id: 'S1', title: 'Finish impl' }],
        actor: 'arch-1',
        role: 'architect',
      });
      expect(computeNextAction(db, paths, config, 'dev-1').command).toBe(
        `lt spec ready ${task.id}`,
      );

      transitionTask(db, paths, config, task.id, 'ready', 'arch-1', 'architect');
      expect(computeNextAction(db, paths, config, 'dev-1').command).toBe(
        `lt task claim ${task.id}`,
      );

      claimTask(db, paths, config, { taskId: task.id, actor: 'dev-1' });
      expect(computeNextAction(db, paths, config, 'dev-1').command).toBe(
        `lt task step ${task.id} S1`,
      );

      completeStep(db, paths, config, task.id, 'S1', 'dev-1');
      expect(computeNextAction(db, paths, config, 'dev-1').command).toContain(`lt gate ${task.id}`);

      runDeterministicGate(db, paths, config, { taskId: task.id, actor: 'dev-1' });
      expect(computeNextAction(db, paths, config, 'dev-1').command).toBe(`lt submit ${task.id}`);

      submitTask(db, paths, config, { taskId: task.id, actor: 'dev-1' });
      expect(computeNextAction(db, paths, config, 'dev-1').command).toBe(`lt explain ${task.id}`);

      archiveTask(db, paths, config, task.id, 'arch-1', true);

      // 3. doctor --fix repairs missing .gitignore/.gitattributes + orphaned worktree DB row
      fs.unlinkSync(path.join(paths.latticeDir, '.gitignore'));
      fs.unlinkSync(path.join(paths.latticeDir, '.gitattributes'));
      db.prepare(
        `INSERT INTO worktrees(path, task_id, role, branch, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        '/tmp/nonexistent-lattice-wt-xyz',
        task.id,
        'implementer',
        'ghost',
        'dev-1',
        new Date().toISOString(),
      );

      const repaired = repairRepoDoctor(db, paths, config);
      expect(repaired.repairs.some((r) => r.includes('.gitignore'))).toBe(true);
      expect(repaired.repairs.some((r) => r.includes('.gitattributes'))).toBe(true);
      expect(repaired.repairs.some((r) => r.includes('orphaned worktree'))).toBe(true);
      expect(fs.existsSync(path.join(paths.latticeDir, '.gitignore'))).toBe(true);
      expect(fs.existsSync(path.join(paths.latticeDir, '.gitattributes'))).toBe(true);

      // Seed searchable session memory for War Room Search test
      saveSessionMemory(db, paths, config, {
        actor: 'dev-1',
        summary: 'Implemented quantum flux capacitor handler',
      });
    } finally {
      db.close();
    }

    // 4. War Room exposes nextAction, /api/SearchMemory, /api/DoctorFix, and SVG DAG container
    const handle = await startWarRoomServer({ cwd: repo, port: 0 });
    try {
      const html = await (await fetch(handle.url + '/')).text();
      expect(html).toContain('id="dag-box"');
      expect(html).toContain('id="next-bar"');
      expect(html).toContain('id="mem-search-input"');

      const snap = (await (await fetch(handle.url + '/api/GetSnapshot')).json()) as {
        activeRepo: { nextAction: { command: string } };
      };
      expect(snap.activeRepo.nextAction.command).toBeTruthy();

      const search = (await (await fetch(handle.url + '/api/SearchMemory?q=quantum')).json()) as {
        hits: Array<{ snippet: string }>;
      };
      expect(search.hits.length).toBeGreaterThan(0);

      const fixRes = await fetch(handle.url + '/api/DoctorFix', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(fixRes.status).toBe(200);
    } finally {
      await handle.close();
    }
  });
});
