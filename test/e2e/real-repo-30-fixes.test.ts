import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  archiveTask,
  claimTask,
  createManagedWorktree,
  createTask,
  ensureSynced,
  evaluateHookEvent,
  getTaskById,
  initLivingSpec,
  loadConfig,
  loadLocalIdentity,
  openStateDb,
  resolveRepoPaths,
  runDeterministicGate,
  runExecutionWave,
  runMergeQueue,
  saveConfig,
  submitTask,
  validateChangeSpec,
} from '@lattice/core';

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

describe('Real-Repo 30-Run Full-Lifecycle Regression Fixes', () => {
  it('1) allows `claim -> wt create` on main without branch collision and persists branch via task.worktree_bound event', () => {
    const repo = makeTempDir('lt-r30-wt-');
    initGitRepo(repo, { 'src/a.mjs': 'export const a = 1;\n' });
    initProject({ cwd: repo, targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    config.gates.commands = [
      { name: 'ok', cmd: 'node -e "process.exit(0)"', timeoutSec: 30, requiredFor: ['L1', 'L2'] },
    ];
    saveConfig(paths, config);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'lattice']);

    const db = openStateDb(paths.stateDbPath);
    try {
      const task = createTask(db, paths, config, {
        title: 'Worktree after claim on main',
        rigor: 'L1',
        allow: ['src/**'],
        actor: 'dev-a',
      });
      claimTask(db, paths, config, { taskId: task.id, actor: 'dev-a' });
      expect(getTaskById(db, task.id)?.branch).toBe('main');

      // Creating implementer worktree after claiming on main must mint feat/<id>, not crash on 'main'
      const wt = createManagedWorktree(db, paths, config, {
        taskId: task.id,
        role: 'implementer',
        actor: 'dev-a',
      });
      expect(wt.branch).toBe(`feat/${task.id}`);
      expect(fs.existsSync(wt.path)).toBe(true);

      // Replaying stream.jsonl into a fresh SQLite DB must preserve branch & worktreePath!
      db.close();
      fs.unlinkSync(paths.stateDbPath);
      const db2 = openStateDb(paths.stateDbPath);
      try {
        ensureSynced(db2, paths.streamPath);
        const restored = getTaskById(db2, task.id);
        expect(restored?.branch).toBe(`feat/${task.id}`);
        expect(restored?.worktreePath).toBe(wt.path);
      } finally {
        db2.close();
      }
    } finally {
      try {
        db.close();
      } catch {
        // already closed above
      }
    }
  });

  it('2) parses standard OpenSpec `#### Requirement: <Title>` headings cleanly and matches MODIFIED/REMOVED by title', () => {
    const repo = makeTempDir('lt-r30-openspec-');
    initGitRepo(repo, { 'src/auth.mjs': 'export const v = 1;\n' });
    initProject({ cwd: repo, targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    config.gates.commands = [
      { name: 'ok', cmd: 'node -e "process.exit(0)"', timeoutSec: 30, requiredFor: ['L1', 'L2'] },
    ];
    saveConfig(paths, config);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'lattice']);

    const db = openStateDb(paths.stateDbPath);
    try {
      initLivingSpec(db, paths, {
        domain: 'auth',
        title: 'Auth Domain',
        tracks: ['src/auth.mjs'],
        requirements: [
          { id: 'REQ-AUTH-1', title: 'Password Login' },
          { id: 'REQ-AUTH-2', title: 'Legacy Basic Auth' },
        ],
      });

      const deltaMarkdown = [
        '### ADDED Requirements',
        '#### Requirement: Passkey Login',
        'Support WebAuthn passkeys.',
        '#### Requirement: Session Rotation',
        'Rotate refresh tokens on every refresh.',
        '### MODIFIED Requirements',
        '#### Requirement: Password Login',
        'Enforce Argon2id password hashing.',
        '### REMOVED Requirements',
        '#### Requirement: Legacy Basic Auth',
        'Removed insecure Basic Auth.',
      ].join('\n');

      const task = createTask(db, paths, config, {
        title: 'Modernize authentication requirements',
        rigor: 'L2',
        domain: 'auth',
        allow: ['src/auth.mjs'],
        deltaMarkdown,
        steps: [{ id: 'S1', title: 'Update auth', done: false }],
        acs: [{ id: 'AC-1', text: 'Auth passes', verify: 'node -e "process.exit(0)"' }],
        actor: 'arch',
      });

      const validation = validateChangeSpec(db, paths, task.id);
      expect(validation.passed).toBe(true);

      // Post-claim disk tampering must cause validateChangeSpec to block with spec-unsynced
      claimTask(db, paths, config, { taskId: task.id, actor: 'dev-auth', force: true });
      const changeFile = path.join(paths.changesDir, `${task.id}.md`);
      fs.appendFileSync(changeFile, '\n<!-- tampered post-claim -->\n', 'utf8');
      const tamperedVal = validateChangeSpec(db, paths, task.id);
      expect(tamperedVal.passed).toBe(false);
      expect(
        tamperedVal.issues.some((i) => i.ruleId === 'spec-unsynced' && i.severity === 'block'),
      ).toBe(true);

      // Force archive to verify exact merge semantics
      archiveTask(db, paths, config, task.id, 'merger', true);
      const specAfter = fs.readFileSync(path.join(paths.specsDir, 'auth.md'), 'utf8');
      expect(specAfter).toContain('Passkey Login');
      expect(specAfter).toContain('Session Rotation');
      expect(specAfter).toContain('REQ-AUTH-1: Password Login');
      expect(specAfter).toContain('Argon2id');
      expect(specAfter).not.toContain('Legacy Basic Auth');
    } finally {
      db.close();
    }
  });

  it('3) wave fails fast on dirty main tree before spawning workers, and preserves uncommitted worker edits inside isolated worktrees', async () => {
    const repo = makeTempDir('lt-r30-wave-');
    initGitRepo(repo, {
      'src/app.mjs': 'export const v = 1;\n',
      'test/app.test.mjs':
        'import test from "node:test"; import assert from "node:assert/strict"; import { v } from "../src/app.mjs"; test("v", () => assert.ok(v >= 1));\n',
    });
    initProject({ cwd: repo, targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    config.gates.commands = [
      {
        name: 'unit',
        cmd: 'node --test test/app.test.mjs',
        timeoutSec: 30,
        requiredFor: ['L1', 'L2'],
      },
    ];
    saveConfig(paths, config);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'lattice']);

    const db = openStateDb(paths.stateDbPath);
    try {
      createTask(db, paths, config, {
        title: 'Bump version without explicit git commit in worker',
        rigor: 'L1',
        allow: ['src/app.mjs'],
        actor: 'planner',
      });

      // 1. Dirty main tree must fail fast BEFORE running worker command
      const marker = path.join(repo, 'should-not-run.marker');
      const dirty = path.join(repo, 'untracked-plan.yaml');
      fs.writeFileSync(dirty, 'tasks: []\n');
      await expect(
        runExecutionWave(db, paths, config, {
          target: 'claude',
          autoMerge: true,
          commandOverride: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')"`,
        }),
      ).rejects.toThrow(/untracked-plan\.yaml/);
      expect(fs.existsSync(marker)).toBe(false);
      fs.unlinkSync(dirty);

      // 2. Clean main tree: worker edits src/app.mjs WITHOUT calling git commit -> retained for recovery
      const summary = await runExecutionWave(db, paths, config, {
        target: 'claude',
        autoMerge: true,
        commandOverride: `node -e "require('fs').writeFileSync('src/app.mjs', 'export const v = 2;\\n')"`,
      });
      expect(summary.stoppedReason).toBe('no_progress_in_wave');
      expect(fs.readFileSync(path.join(repo, 'src/app.mjs'), 'utf8')).toContain('v = 1');
    } finally {
      db.close();
    }
  });

  it('4) stages companion tracked edits during merge-queue --resolve-cmd, blocks Python subprocess shell=True, and supports space-separated arena --models', async () => {
    const repo = makeTempDir('lt-r30-conflict-');
    initGitRepo(repo, {
      'pyproject.toml': '[project]\nname = "demo"\nversion = "0.1.0"\n',
      'src/pricing.mjs': 'export const A = 1;\nexport const B = 2;\n',
      'test/pricing.test.mjs':
        'import test from "node:test"; import assert from "node:assert/strict"; import { A, B } from "../src/pricing.mjs"; test("ok", () => assert.ok(A > 0 && B > 0));\n',
    });
    initProject({ cwd: repo, targets: ['claude'], auto: true });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    config.gates.commands = [
      {
        name: 'unit',
        cmd: 'node --test test/pricing.test.mjs',
        timeoutSec: 30,
        requiredFor: ['L1', 'L2'],
      },
    ];
    saveConfig(paths, config);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'lattice']);

    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      // Python subprocess(..., shell=True) blocked by auto-scanned rule
      const pyShellBlock = evaluateHookEvent(db, paths, config, identity, {
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Write',
        filePath: 'app/run.py',
        content: 'import subprocess\nsubprocess.run("ls", shell=True)\n',
      });
      expect(pyShellBlock.decision).toBe('deny');

      // Two tasks conflicting on src/pricing.mjs; resolver updates BOTH src/pricing.mjs and test/pricing.test.mjs
      const t1 = createTask(db, paths, config, {
        title: 'Change A',
        rigor: 'L1',
        allow: ['src/pricing.mjs', 'test/pricing.test.mjs'],
        actor: 'alice',
      });
      const t2 = createTask(db, paths, config, {
        title: 'Change B',
        rigor: 'L1',
        allow: ['src/pricing.mjs', 'test/pricing.test.mjs'],
        actor: 'bob',
      });
      claimTask(db, paths, config, { taskId: t1.id, actor: 'alice' });
      claimTask(db, paths, config, { taskId: t2.id, actor: 'bob' });
      const wt1 = createManagedWorktree(db, paths, config, { taskId: t1.id, actor: 'alice' });
      const wt2 = createManagedWorktree(db, paths, config, { taskId: t2.id, actor: 'bob' });

      fs.writeFileSync(
        path.join(wt1.path, 'src/pricing.mjs'),
        'export const A = 10;\nexport const B = 2;\n',
      );
      git(wt1.path, ['add', '-A']);
      git(wt1.path, ['commit', '-m', 'A=10']);
      const g1 = runDeterministicGate(db, resolveRepoPaths(wt1.path), config, {
        taskId: t1.id,
        actor: 'alice',
      });
      expect(g1.issues).toEqual([]);
      expect(g1.passed).toBe(true);
      submitTask(db, resolveRepoPaths(wt1.path), config, { taskId: t1.id, actor: 'alice' });

      fs.writeFileSync(
        path.join(wt2.path, 'src/pricing.mjs'),
        'export const A = 1;\nexport const B = 20;\n',
      );
      git(wt2.path, ['add', '-A']);
      git(wt2.path, ['commit', '-m', 'B=20']);
      const g2 = runDeterministicGate(db, resolveRepoPaths(wt2.path), config, {
        taskId: t2.id,
        actor: 'bob',
      });
      expect(g2.issues).toEqual([]);
      expect(g2.passed).toBe(true);
      submitTask(db, resolveRepoPaths(wt2.path), config, { taskId: t2.id, actor: 'bob' });

      // Merge t1 cleanly; t2 conflicts
      const mq1 = runMergeQueue(db, paths, config);
      expect(mq1.mergedCount).toBe(1);
      expect(mq1.items.find((i) => i.taskId === t2.id)?.status).toBe('conflict');

      // Resolve t2 updating BOTH src/pricing.mjs and companion test/pricing.test.mjs
      const resolverScript = path.join(makeTempDir('lt-r30-res-'), 'resolve.mjs');
      fs.writeFileSync(
        resolverScript,
        `import fs from 'node:fs';
fs.writeFileSync('src/pricing.mjs', 'export const A = 10;\\nexport const B = 20;\\n');
fs.writeFileSync('test/pricing.test.mjs', 'import test from "node:test"; import assert from "node:assert/strict"; import { A, B } from "../src/pricing.mjs"; test("both", () => assert.equal(A + B, 30));\\n');
import {execFileSync} from 'node:child_process';
execFileSync('git',['add','src/pricing.mjs','test/pricing.test.mjs']);
`,
      );
      const mq2Res = spawnSync(
        process.execPath,
        [BIN_JS, '--cwd', repo, '--json', 'merge-queue', '--resolve-cmd', `node ${resolverScript}`],
        { cwd: repo, encoding: 'utf8' },
      );
      expect(mq2Res.status).toBe(0);
      const mq2 = JSON.parse(mq2Res.stdout) as { mergedCount: number };
      expect(mq2.mergedCount).toBe(1);
      expect(fs.readFileSync(path.join(repo, 'test/pricing.test.mjs'), 'utf8')).toContain(
        'A + B, 30',
      );

      // Verify `lt arena run --models claude codex` accepts space-separated targets + auto-commits
      const t3 = createTask(db, paths, config, {
        title: 'Arena CLI space-separated models test',
        rigor: 'L1',
        allow: ['src/pricing.mjs'],
        actor: 'alice',
      });
      const arenaRes = spawnSync(
        process.execPath,
        [
          BIN_JS,
          '--cwd',
          repo,
          '--json',
          'arena',
          'run',
          t3.id,
          '--models',
          'claude',
          'codex',
          '--cmd-override',
          `node -e "require('fs').writeFileSync('src/pricing.mjs', 'export const A = 10;\\nexport const B = 20;\\nexport const C = 30;\\n')" && git commit -am arena`,
        ],
        { cwd: repo, encoding: 'utf8', timeout: 60_000 },
      );
      expect(arenaRes.status).toBe(0);
      const arenaJson = JSON.parse(arenaRes.stdout) as {
        candidates: Array<{ gatePassed: boolean }>;
      };
      expect(arenaJson.candidates).toHaveLength(2);
      expect(arenaJson.candidates.every((c) => c.gatePassed)).toBe(true);
    } finally {
      db.close();
    }
  });
});
