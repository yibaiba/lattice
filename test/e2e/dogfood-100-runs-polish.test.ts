import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  claimTask,
  createTask,
  evaluateHookEvent,
  loadConfig,
  loadLocalIdentity,
  openStateDb,
  resolveEffectiveProfile,
  resolveRepoPaths,
  runDeterministicGate,
  saveStateFact,
} from '@lattice/core';

const CLI_BIN = path.resolve(process.cwd(), 'packages/cli/dist/bin.js');
const tmpDirs: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
}

function runCli(
  cwd: string,
  args: string[],
  envExtra: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...envExtra },
    timeout: 30_000,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function makeTempGitRepo(prefix = 'lattice-df100-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@lattice.dev']);
  git(dir, ['config', 'user.name', 'Tester']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/index.ts'), 'export const ok = true;\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup races
    }
  }
});

describe('100-run dogfooding final polish fixes (Runs 61–100)', () => {
  it('honors `lt merge-queue --no-ff` by creating a true 2-parent merge commit (P1)', () => {
    const repo = makeTempGitRepo('lattice-noff-');
    initProject({ cwd: repo, actor: 'dev', targets: [] });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'lattice']);

    const t = JSON.parse(
      runCli(repo, [
        'task',
        'create',
        'No-FF merge',
        '--rigor',
        'L1',
        '--allow',
        'src/**',
        '--json',
      ]).stdout,
    ) as { id: string };
    const wt = JSON.parse(
      runCli(repo, ['wt', 'create', t.id, '--branch', 'feat/noff', '--json']).stdout,
    ) as { path: string };

    runCli(wt.path, ['task', 'claim', t.id]);
    fs.writeFileSync(path.join(wt.path, 'src/feat.ts'), 'export const f = 1;\n', 'utf8');
    git(wt.path, ['add', '.']);
    git(wt.path, ['commit', '-m', 'feat no-ff']);
    expect(runCli(wt.path, ['gate', t.id]).status).toBe(0);
    expect(runCli(wt.path, ['submit', t.id]).status).toBe(0);

    const mq = runCli(repo, ['merge-queue', '--no-ff', '--json']);
    expect(mq.status).toBe(0);
    const parentCount =
      git(repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/).length - 1;
    expect(parentCount).toBe(2);
  });

  it('triggers Risk Floor on Next.js parenthesized route groups like app/(auth)/login/page.tsx (P2)', () => {
    const repo = makeTempGitRepo('lattice-nextjs-risk-');
    initProject({ cwd: repo, actor: 'dev', targets: [] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const task = createTask(db, paths, config, {
        title: 'Next.js auth route',
        rigor: 'L1',
        actor: 'dev',
        allow: ['app/(auth)/**'],
      });
      claimTask(db, paths, config, { taskId: task.id, actor: 'dev' });

      const prevModel = process.env.LATTICE_MODEL;
      const prevMode = process.env.LATTICE_MODE;
      process.env.LATTICE_MODEL = 'claude-opus-4-6';
      process.env.LATTICE_MODE = 'auto';
      try {
        const prof = resolveEffectiveProfile(db, paths, config, identity, task, {
          client: 'claude',
        });
        expect(prof.risk.highRiskPath).toBe(true);
        expect(prof.risk.highRisk).toBe(true);
        expect(prof.profile).toBe('balanced');
        expect(prof.source).toBe('risk-floor:sensitive-path');
      } finally {
        if (prevModel === undefined) delete process.env.LATTICE_MODEL;
        else process.env.LATTICE_MODEL = prevModel;
        if (prevMode === undefined) delete process.env.LATTICE_MODE;
        else process.env.LATTICE_MODE = prevMode;
      }
    } finally {
      db.close();
    }
  });

  it('ignores untracked client harness dirs in stop hook and preserves pinned facts in pre_compact (P2/P3)', () => {
    const repo = makeTempGitRepo('lattice-stop-compact-');
    initProject({
      cwd: repo,
      actor: 'dev',
      targets: ['claude', 'codex', 'pi', 'cursor'],
    });
    // Commit AGENTS.md while leaving .lattice/.claude/.codex/.pi/.agents/.cursor untracked
    if (fs.existsSync(path.join(repo, 'AGENTS.md'))) {
      git(repo, ['add', 'AGENTS.md']);
      git(repo, ['commit', '-m', 'add AGENTS.md']);
    }

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      saveStateFact(db, paths, config, 'db.engine', 'sqlite-wal', 'dev');
      const task = createTask(db, paths, config, {
        title: 'Clean feature',
        rigor: 'L1',
        actor: 'dev',
        allow: ['src/**'],
      });
      claimTask(db, paths, config, { taskId: task.id, actor: 'dev' });

      fs.writeFileSync(path.join(repo, 'src/index.ts'), 'export const ok = "done";\n', 'utf8');
      git(repo, ['add', 'src/index.ts']);
      git(repo, ['commit', '-m', 'update index']);

      const gate = runDeterministicGate(db, paths, config, { taskId: task.id, actor: 'dev' });
      expect(gate.passed).toBe(true);

      // Stop hook must allow cleanly despite untracked .claude/.codex/.pi/.agents/.cursor dirs!
      const stopRes = evaluateHookEvent(db, paths, config, identity, {
        event: 'stop',
        client: 'claude',
        cwd: repo,
      });
      expect(stopRes.decision).toBe('allow');

      // PreCompact must include pinned bi-temporal facts and omit harness dirs from openLoops
      const compactRes = evaluateHookEvent(db, paths, config, identity, {
        event: 'pre_compact',
        client: 'claude',
        cwd: repo,
      });
      expect(compactRes.decision).toBe('allow');
      expect(compactRes.additionalContext).toContain('db.engine=sqlite-wal');
    } finally {
      db.close();
    }
  });
});
