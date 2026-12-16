import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import { createCheckpoint, openStateDb, resolveRepoPaths } from '@lattice/core';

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

function runCli(cwd: string, args: string[]) {
  return spawnSync(process.execPath, [BIN_PATH, '--cwd', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env },
  });
}

function runCliJson<T>(cwd: string, args: string[]): { status: number; json: T; raw: string } {
  const res = runCli(cwd, ['--json', ...args]);
  const raw = (res.stdout || '').trim();
  return {
    status: res.status ?? 1,
    json: (raw ? JSON.parse(raw) : {}) as T,
    raw,
  };
}

function setupRepo(): string {
  const home = makeTempDir('lt-flow-home-');
  process.env.LATTICE_HOME = home;
  const repo = makeTempDir('lt-flow-repo-');
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Tester']);
  git(repo, ['config', 'user.email', 'tester@example.com']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'src/greet.ts'),
    'export function greet(name: string): string { return `hi ${name}`; }\n',
    'utf8',
  );
  fs.writeFileSync(path.join(repo, 'src/other.ts'), 'export const other = 1;\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  initProject({ cwd: repo, targets: ['claude'], actor: 'dev-1' });
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init lattice']);
  return repo;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('3-Verb Golden Path: lt start, lt done, and lt undo', () => {
  it('runs full L1 loop (start -> gate-fail guard -> done auto-archive) and enforces single active task guard', () => {
    const repo = setupRepo();

    // 1. Start a new L1 task in one command
    const started = runCliJson<{ mode: string; task: { id: string; status: string } }>(repo, [
      'start',
      'Upgrade greet helper',
      '--allow',
      'src/greet.ts',
    ]);
    expect(started.status).toBe(0);
    expect(started.json.mode).toBe('created_and_claimed');
    expect(started.json.task.status).toBe('in_progress');
    const taskId = started.json.task.id;

    // 2. Starting another task while active is blocked cleanly without --force
    const second = runCli(repo, ['start', 'Conflicting task']);
    expect(second.status).not.toBe(0);
    expect(`${second.stdout}${second.stderr}`).toContain(`Already working on ${taskId}`);

    // 3. Introduce an uncommitted lazy stub -> lt done fails gate and does NOT complete steps or archive
    fs.writeFileSync(
      path.join(repo, 'src/greet.ts'),
      'export function greet(name: string): string { // ... existing code\n return name; }\n',
      'utf8',
    );
    const badDone = runCli(repo, ['done']);
    expect(badDone.status).not.toBe(0);
    expect(`${badDone.stdout}${badDone.stderr}`).toContain('FAIL gate');

    // 4. Write real clean code, commit, and finish in one command via `lt done`
    fs.writeFileSync(
      path.join(repo, 'src/greet.ts'),
      'export function greet(name: string): string { return `hello ${name}!`; }\n',
      'utf8',
    );
    git(repo, ['add', 'src/greet.ts']);
    git(repo, ['commit', '-m', 'feat: upgrade greet']);

    const okDone = runCliJson<{
      mode: string;
      autoCompletedSteps: string[];
      task: { id: string; status: string };
    }>(repo, ['done']);
    expect(okDone.status).toBe(0);
    expect(okDone.json.mode).toBe('archived');
    expect(okDone.json.task.status).toBe('archived');
    expect(okDone.json.autoCompletedSteps).toEqual(['S1']);
  });

  it('supports retroactive `lt start --from-diff`, dirty-WIP `lt done --scoped`, and L0 graceful `lt done`', () => {
    const repo = setupRepo();

    // Edit src/greet.ts first (code first, track later)
    fs.writeFileSync(
      path.join(repo, 'src/greet.ts'),
      'export function greet(name: string): string { return `hey ${name}`; }\n',
      'utf8',
    );
    const started = runCliJson<{ task: { id: string; allowGlobs: string[]; status: string } }>(
      repo,
      ['start', 'Retroactive greet tweak', '--from-diff'],
    );
    expect(started.status).toBe(0);
    expect(started.json.task.status).toBe('in_progress');
    expect(started.json.task.allowGlobs).toEqual(['src/greet.ts']);

    // Add unrelated dirty WIP file outside allowGlobs
    fs.writeFileSync(path.join(repo, 'src/other.ts'), 'export const other = 99;\n', 'utf8');

    // `lt done --scoped` gates, submits, and archives cleanly despite unrelated dirty file
    const scopedDone = runCliJson<{ mode: string; task: { status: string } }>(repo, [
      'done',
      '--scoped',
    ]);
    expect(scopedDone.status).toBe(0);
    expect(scopedDone.json.mode).toBe('archived');
    expect(scopedDone.json.task.status).toBe('archived');

    // With no active task, `lt done` gracefully runs L0 quick gate and saves session memory
    const l0Done = runCliJson<{ mode: string; session: { id: string } }>(repo, ['done']);
    expect(l0Done.status).toBe(0);
    expect(l0Done.json.mode).toBe('l0_done');
    expect(l0Done.json.session.id).toMatch(/^ses-/);
  });

  it('respects L2 strictness (never auto-completes steps or skips review) and preserves unmerged worktree branches on L1', () => {
    const repo = setupRepo();

    // 1. Create an L2 task, lock via spec ready, and start via `lt start <id>`
    const createdL2 = runCliJson<{ id: string }>(repo, [
      'task',
      'create',
      'Strict L2 greet change',
      '--rigor',
      'L2',
      '--goal',
      'Tighten greet output contract cleanly.',
      '--allow',
      'src/greet.ts',
      '--step',
      'Update greet output',
      '--ac',
      'AC-1:greet works::node -e "process.exit(0)"',
    ]);
    expect(createdL2.status).toBe(0);
    const l2Id = createdL2.json.id;

    // Cannot start L2 draft before spec ready
    expect(runCli(repo, ['start', l2Id]).status).not.toBe(0);

    expect(runCli(repo, ['spec', 'ready', l2Id]).status).toBe(0);
    const startedL2 = runCliJson<{ mode: string; task: { status: string } }>(repo, ['start', l2Id]);
    expect(startedL2.status).toBe(0);
    expect(startedL2.json.mode).toBe('claimed');
    expect(startedL2.json.task.status).toBe('in_progress');

    // L2 `lt done` refuses to auto-complete unfinished S1
    const blockedL2 = runCli(repo, ['done']);
    expect(blockedL2.status).not.toBe(0);
    expect(`${blockedL2.stdout}${blockedL2.stderr}`).toContain('unfinished micro-step S1');

    // Complete S1, commit change, and run `lt done` -> stops at reviewing (never skips audit!)
    fs.writeFileSync(
      path.join(repo, 'src/greet.ts'),
      'export function greet(name: string): string { return `L2 ${name}`; }\n',
      'utf8',
    );
    git(repo, ['add', 'src/greet.ts']);
    git(repo, ['commit', '-m', 'feat: L2 greet']);
    expect(runCli(repo, ['task', 'step', l2Id, 'S1']).status).toBe(0);

    const submittedL2 = runCliJson<{ mode: string; task: { status: string } }>(repo, ['done']);
    expect(submittedL2.status).toBe(0);
    expect(submittedL2.json.mode).toBe('submitted_l2');
    expect(submittedL2.json.task.status).toBe('reviewing');

    // 2. Worktree-isolated L1 task (`lt start ... --wt`) stops at awaiting_merge instead of archiving unmerged branch
    const wtStart = runCliJson<{
      task: { id: string };
      worktree: { path: string; branch: string };
    }>(repo, ['start', 'Isolated wt feature', '--allow', 'src/other.ts', '--wt', '--force']);
    expect(wtStart.status).toBe(0);
    const wtPath = wtStart.json.worktree.path;
    fs.writeFileSync(path.join(wtPath, 'src/other.ts'), 'export const other = 42;\n', 'utf8');
    git(wtPath, ['add', 'src/other.ts']);
    git(wtPath, ['commit', '-m', 'feat: wt change']);

    const wtDone = runCliJson<{ mode: string; task: { status: string } }>(wtPath, ['done']);
    expect(wtDone.status).toBe(0);
    expect(wtDone.json.mode).toBe('awaiting_merge');
    expect(wtDone.json.task.status).toBe('done');
  });

  it('previews and reversibly applies `lt undo [--apply]` and exposes start/done/undo in shell completions', () => {
    const repo = setupRepo();
    const original = fs.readFileSync(path.join(repo, 'src/greet.ts'), 'utf8');

    // Record a clean checkpoint, then mutate files
    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    let ckptId = '';
    try {
      ckptId = createCheckpoint(db, paths, { label: 'auto-l0-safety' }).id;
    } finally {
      db.close();
    }

    fs.writeFileSync(path.join(repo, 'src/greet.ts'), 'export const broken = true;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/junk.ts'), 'export const junk = 1;\n', 'utf8');

    // Dry-run `lt undo` previews without touching files
    const preview = runCliJson<{
      applied: boolean;
      target: { id: string };
      filesRestored: string[];
      filesRemoved: string[];
    }>(repo, ['undo']);
    expect(preview.status).toBe(0);
    expect(preview.json.applied).toBe(false);
    expect(preview.json.target.id).toBe(ckptId);
    expect(preview.json.filesRestored).toContain('src/greet.ts');
    expect(preview.json.filesRemoved).toContain('src/junk.ts');
    expect(fs.readFileSync(path.join(repo, 'src/greet.ts'), 'utf8')).toContain('broken');

    // `lt undo --apply` restores files and creates reversible pre-rollback backup
    const applied = runCliJson<{
      applied: boolean;
      safetyCheckpoint: { id: string } | null;
    }>(repo, ['undo', '--apply']);
    expect(applied.status).toBe(0);
    expect(applied.json.applied).toBe(true);
    expect(applied.json.safetyCheckpoint?.id).toMatch(/^ckpt-/);
    expect(fs.readFileSync(path.join(repo, 'src/greet.ts'), 'utf8')).toBe(original);
    expect(fs.existsSync(path.join(repo, 'src/junk.ts'))).toBe(false);

    // Shell completions include start, done, undo
    for (const shell of ['bash', 'zsh', 'pwsh']) {
      const comp = runCli(repo, ['completion', shell]);
      expect(comp.status).toBe(0);
      expect(comp.stdout).toContain('start');
      expect(comp.stdout).toContain('done');
      expect(comp.stdout).toContain('undo');
    }
  });

  it('guards terminal task re-start, rejects --from-diff --wt, fails fast on unclaimed L2 done, and auto-targets linked worktree from main repo', () => {
    const repo = setupRepo();

    // 1. Rejects incompatible --from-diff + --wt
    const badCombo = runCli(repo, ['start', 'Invalid combo', '--from-diff', '--wt']);
    expect(badCombo.status).not.toBe(0);
    expect(`${badCombo.stdout}${badCombo.stderr}`).toContain(
      'Cannot combine --from-diff with --wt',
    );

    // 2. Rejects re-starting an archived task without --force
    const quick = runCliJson<{ task: { id: string } }>(repo, [
      'start',
      'One-shot task',
      '--allow',
      'src/greet.ts',
    ]);
    expect(quick.status).toBe(0);
    const archivedId = quick.json.task.id;
    expect(runCli(repo, ['done']).status).toBe(0);
    const restartArchived = runCli(repo, ['start', archivedId]);
    expect(restartArchived.status).not.toBe(0);
    expect(`${restartArchived.stdout}${restartArchived.stderr}`).toContain(
      `Cannot start task ${archivedId} in status 'archived'`,
    );

    // 3. Fails fast on unclaimed ready L2 task in `lt done <id>`
    const l2 = runCliJson<{ id: string }>(repo, [
      'task',
      'create',
      'Unclaimed L2',
      '--rigor',
      'L2',
      '--goal',
      'Verify fail-fast claim guard.',
      '--allow',
      'src/greet.ts',
      '--step',
      'Step 1',
      '--ac',
      'AC-1:greet returns valid string::node -e "process.exit(0)"',
    ]);
    expect(runCli(repo, ['spec', 'ready', l2.json.id]).status).toBe(0);
    const unclaimedL2Done = runCli(repo, ['done', l2.json.id]);
    expect(unclaimedL2Done.status).not.toBe(0);
    expect(`${unclaimedL2Done.stdout}${unclaimedL2Done.stderr}`).toContain('not claimed yet');

    // 4. `lt done <id>` run from MAIN repo auto-targets the task's dedicated linked worktree!
    const wtStart = runCliJson<{
      task: { id: string };
      worktree: { path: string; branch: string };
    }>(repo, ['start', 'Main-invoked wt finish', '--allow', 'src/other.ts', '--wt']);
    expect(wtStart.status).toBe(0);
    const wtTaskId = wtStart.json.task.id;
    const wtPath = wtStart.json.worktree.path;
    fs.writeFileSync(path.join(wtPath, 'src/other.ts'), 'export const other = 777;\n', 'utf8');
    git(wtPath, ['add', 'src/other.ts']);
    git(wtPath, ['commit', '-m', 'feat: wt commit']);

    // Run `lt done <wtTaskId>` from `repo` (main repo root!), NOT from `wtPath`
    const doneFromMain = runCliJson<{ mode: string; task: { status: string } }>(repo, [
      'done',
      wtTaskId,
    ]);
    expect(doneFromMain.status).toBe(0);
    expect(doneFromMain.json.mode).toBe('awaiting_merge');
    expect(doneFromMain.json.task.status).toBe('done');
  });
});
