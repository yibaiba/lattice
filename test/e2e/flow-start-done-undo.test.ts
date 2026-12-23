import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { detectRepoProfile, initProject, renderLatticeDocs } from '@lattice/adapters';
import {
  createCheckpoint,
  evaluateHookEvent,
  initLivingSpec,
  loadConfig,
  loadLocalIdentity,
  matchLivingSpecDomain,
  openStateDb,
  resolveRepoPaths,
  runHookFast,
  shouldSuggestRestrainedClarify,
  validateChangeSpec,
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

    // 1. Start a new L1 task with minimal plan in one command
    const started = runCliJson<{ mode: string; task: { id: string; status: string } }>(repo, [
      'start',
      'Upgrade greet helper',
      '--allow',
      'src/greet.ts',
      '--step',
      'Update greet output format',
      '--ac',
      'AC-1:greet returns exclamation greeting',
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
    const scopedDone = runCliJson<{
      mode: string;
      task: { id: string; status: string };
      report: { issues: Array<{ ruleId: string }> };
    }>(repo, ['done', '--scoped']);
    expect(scopedDone.status).toBe(0);
    expect(scopedDone.json.mode).toBe('archived');
    expect(scopedDone.json.task.status).toBe('archived');
    expect(scopedDone.json.report.issues.some((i) => i.ruleId === 'scoped-uncommitted-files')).toBe(
      true,
    );
    const scopedArchivedMd = fs.readFileSync(
      path.join(repo, '.lattice/specs/archive', `${scopedDone.json.task.id}.md`),
      'utf8',
    );
    expect(scopedArchivedMd).toContain('verified uncommitted working-tree edits');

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
    }>(repo, [
      'start',
      'Isolated wt feature',
      '--allow',
      'src/other.ts',
      '--step',
      'Update other constant',
      '--ac',
      'AC-1:other exports 42',
      '--wt',
      '--force',
    ]);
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
      '--quick',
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
    }>(repo, [
      'start',
      'Main-invoked wt finish',
      '--allow',
      'src/other.ts',
      '--step',
      'Update other constant in worktree',
      '--ac',
      'AC-1:other exports 777',
      '--wt',
    ]);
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

  it('guides L1 Stop Gate to single-command lt done (or --scoped) and keeps L2 step checks strict', () => {
    const repo = setupRepo();

    // 1. L1 task with committed change -> Stop Gate recommends `lt done <id>` without separate S1/lt gate noise
    const startRes = runCliJson<{ task: { id: string } }>(repo, [
      'start',
      'Upgrade onboarding flow',
      '--allow',
      'src/greet.ts',
      '--step',
      'Update welcome message',
      '--ac',
      'AC-1:greet returns welcome string',
    ]);
    expect(startRes.status).toBe(0);
    const l1Id = startRes.json.task.id;

    fs.writeFileSync(
      path.join(repo, 'src/greet.ts'),
      'export function greet(name: string): string { return `Welcome, ${name}!`; }\n',
      'utf8',
    );
    git(repo, ['add', 'src/greet.ts']);
    git(repo, ['commit', '-m', 'feat: welcome onboarding']);

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const stop1 = evaluateHookEvent(db, paths, config, identity, {
        client: 'antigravity',
        event: 'stop',
      });
      expect(stop1.decision).toBe('block');
      expect(stop1.ruleId).toBe('stop-quality-gate');
      expect(stop1.reason).toContain(`lt done ${l1Id}`);
      expect(stop1.reason).toContain('do not cancel');
      expect(stop1.reason).not.toContain('Unfinished micro-step S1');
      expect(stop1.reason).not.toContain(`lt gate ${l1Id}`);

      // 2. When unrelated dirty WIP exists outside allowGlobs, Stop Gate recommends `--scoped`
      fs.writeFileSync(path.join(repo, 'src/other.ts'), 'export const other = 999;\n', 'utf8');
      const stopScoped = evaluateHookEvent(db, paths, config, identity, {
        client: 'antigravity',
        event: 'stop',
      });
      expect(stopScoped.decision).toBe('block');
      expect(stopScoped.reason).toContain(`lt done ${l1Id} --scoped`);
    } finally {
      db.close();
    }

    // Finish L1 cleanly with --scoped so we can test L2 next
    expect(runCli(repo, ['done', l1Id, '--scoped']).status).toBe(0);
    git(repo, ['checkout', '--', 'src/other.ts']);

    // 3. L2 task keeps strict explicit micro-step guidance alongside `lt done <id>`
    const l2Create = runCliJson<{ id: string }>(repo, [
      'task',
      'create',
      'Strict L2 work',
      '--rigor',
      'L2',
      '--goal',
      'Ensure L2 stop gate requires explicit micro-step completion.',
      '--allow',
      'src/greet.ts',
      '--step',
      'Implement strict L2 logic',
      '--ac',
      'AC-1:greet returns string::node -e "process.exit(0)"',
    ]);
    expect(runCli(repo, ['spec', 'ready', l2Create.json.id]).status).toBe(0);
    expect(runCli(repo, ['start', l2Create.json.id]).status).toBe(0);

    const db2 = openStateDb(paths.stateDbPath);
    try {
      const stopL2 = evaluateHookEvent(db2, paths, config, identity, {
        client: 'claude',
        event: 'stop',
      });
      expect(stopL2.decision).toBe('block');
      expect(stopL2.reason).toContain(`lt task step ${l2Create.json.id} S1`);
      expect(stopL2.reason).toContain(`lt done ${l2Create.json.id}`);
    } finally {
      db2.close();
    }
  });

  it('blocks cancelling active tasks with real edits/commits unless --force --reason is provided', () => {
    const repo = setupRepo();

    // 1. Active task with NO edits can still be cancelled cleanly without --force
    const emptyStart = runCliJson<{ task: { id: string } }>(repo, [
      'start',
      'Mistaken task',
      '--quick',
    ]);
    expect(emptyStart.status).toBe(0);
    const emptyCancel = runCli(repo, ['task', 'cancel', emptyStart.json.task.id]);
    expect(emptyCancel.status).toBe(0);

    // 2. Active task with uncommitted edits -> rejected without --force
    const dirtyStart = runCliJson<{ task: { id: string } }>(repo, [
      'start',
      'Dirty edit task',
      '--allow',
      'src/greet.ts',
      '--quick',
    ]);
    expect(dirtyStart.status).toBe(0);
    const dirtyId = dirtyStart.json.task.id;
    fs.writeFileSync(
      path.join(repo, 'src/greet.ts'),
      'export function greet(name: string): string { return `Yo ${name}`; }\n',
      'utf8',
    );
    const blockedDirty = runCli(repo, ['task', 'cancel', dirtyId]);
    expect(blockedDirty.status).not.toBe(0);
    expect(`${blockedDirty.stdout}${blockedDirty.stderr}`).toContain(`lt done ${dirtyId}`);

    // 3. Committed change after baseSha -> rejected without --force, and --force without --reason is also rejected
    git(repo, ['add', 'src/greet.ts']);
    git(repo, ['commit', '-m', 'feat: real committed change']);
    const blockedCommitted = runCli(repo, ['task', 'cancel', dirtyId]);
    expect(blockedCommitted.status).not.toBe(0);
    expect(`${blockedCommitted.stdout}${blockedCommitted.stderr}`).toContain('committed file(s)');

    const forceNoReason = runCli(repo, ['task', 'cancel', dirtyId, '--force']);
    expect(forceNoReason.status).not.toBe(0);
    expect(`${forceNoReason.stdout}${forceNoReason.stderr}`).toContain('--reason');

    // 4. Explicit --force --reason succeeds for genuinely discarded work
    const forceWithReason = runCliJson<{ id: string; status: string }>(repo, [
      'task',
      'cancel',
      dirtyId,
      '--force',
      '--reason',
      'Superseded prototype discarded after design review',
    ]);
    expect(forceWithReason.status).toBe(0);
    expect(forceWithReason.json.status).toBe('cancelled');
  });

  it('tiers Node default gate commands (fast static/unit on L1+L2, full test on L2 when fast gates exist)', () => {
    const repoFastAndFull = makeTempDir('lt-tier-fast-');
    fs.writeFileSync(
      path.join(repoFastAndFull, 'package.json'),
      JSON.stringify({
        name: 'fullstack',
        scripts: {
          'check-types': 'tsc --noEmit',
          lint: 'eslint .',
          test: 'node scripts/heavy-test.mjs',
        },
      }),
      'utf8',
    );
    const prof1 = detectRepoProfile(repoFastAndFull);
    expect(prof1.suggestedCommands.find((c) => c.name === 'typecheck')?.requiredFor).toEqual([
      'L1',
      'L2',
    ]);
    expect(prof1.suggestedCommands.find((c) => c.name === 'lint')?.requiredFor).toEqual([
      'L1',
      'L2',
    ]);
    expect(prof1.suggestedCommands.find((c) => c.name === 'test')?.requiredFor).toEqual(['L2']);

    const repoWithUnit = makeTempDir('lt-tier-unit-');
    fs.writeFileSync(
      path.join(repoWithUnit, 'package.json'),
      JSON.stringify({
        name: 'with-unit',
        scripts: {
          typecheck: 'tsc --noEmit',
          'test:unit': 'vitest run',
          test: 'playwright test',
        },
      }),
      'utf8',
    );
    const prof2 = detectRepoProfile(repoWithUnit);
    expect(prof2.suggestedCommands.find((c) => c.name === 'test-unit')?.requiredFor).toEqual([
      'L1',
      'L2',
    ]);
    expect(prof2.suggestedCommands.find((c) => c.name === 'test')?.requiredFor).toEqual(['L2']);

    const repoTestOnly = makeTempDir('lt-tier-only-');
    fs.writeFileSync(
      path.join(repoTestOnly, 'package.json'),
      JSON.stringify({
        name: 'test-only',
        scripts: { test: 'vitest run' },
      }),
      'utf8',
    );
    const prof3 = detectRepoProfile(repoTestOnly);
    expect(prof3.suggestedCommands.find((c) => c.name === 'test')?.requiredFor).toEqual([
      'L1',
      'L2',
    ]);
  });

  it('auto-matches Living Spec domain on lt start and folds lt done --delta back into Living Spec', () => {
    const repo = setupRepo();
    fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src/auth/login.ts'),
      'export function login(user: string): boolean { return user.length > 0; }\n',
      'utf8',
    );
    git(repo, ['add', 'src/auth/login.ts']);
    git(repo, ['commit', '-m', 'feat: add auth module']);

    // Seed an auth Living Spec tracking src/auth/**
    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    try {
      initLivingSpec(db, paths, {
        domain: 'auth',
        tracks: ['src/auth/**'],
        requirements: [
          {
            id: 'REQ-AUTH-01',
            title: 'Non-empty username',
            body: 'Login MUST reject empty usernames.',
          },
        ],
      });
    } finally {
      db.close();
    }

    // 1. Edit src/auth/login.ts and run `lt start --from-diff` WITHOUT --domain -> auto-binds `auth`
    fs.writeFileSync(
      path.join(repo, 'src/auth/login.ts'),
      'export function login(user: string, attempts = 0): boolean { return user.length > 0 && attempts < 5; }\n',
      'utf8',
    );
    const started = runCliJson<{
      task: { id: string; domain: string | null; context: { common: string[] } };
      autoMatchedDomain: { domain: string; relPath: string } | null;
    }>(repo, ['start', 'Add login rate limit', '--from-diff']);
    expect(started.status).toBe(0);
    expect(started.json.task.domain).toBe('auth');
    expect(started.json.autoMatchedDomain?.domain).toBe('auth');
    expect(started.json.task.context.common).toContain('.lattice/specs/auth.md');

    git(repo, ['add', 'src/auth/login.ts']);
    git(repo, ['commit', '-m', 'feat(auth): limit failed login attempts']);

    // 2. Finish via `lt done --delta` -> folds REQ-AUTH-02 straight into `.lattice/specs/auth.md`!
    const done = runCliJson<{
      mode: string;
      specMerge: { mergedSpecPath: string | null; addedCount: number };
    }>(repo, [
      'done',
      started.json.task.id,
      '--delta',
      'REQ-AUTH-02:Rate limit login::Login MUST reject callers after 5 failed attempts.',
    ]);
    expect(done.status).toBe(0);
    expect(done.json.mode).toBe('archived');
    expect(done.json.specMerge.addedCount).toBe(1);
    expect(done.json.specMerge.mergedSpecPath).toContain('auth.md');

    const livingContent = fs.readFileSync(path.join(repo, '.lattice/specs/auth.md'), 'utf8');
    expect(livingContent).toContain('REQ-AUTH-01');
    expect(livingContent).toContain('REQ-AUTH-02');
    expect(livingContent).toContain('Login MUST reject callers after 5 failed attempts.');

    // 3. Title-only auto-match when starting before editing files
    const byTitle = runCliJson<{
      task: { id: string; domain: string | null };
      autoMatchedDomain: { domain: string; matchedBy: string } | null;
    }>(repo, ['start', 'Refine auth session timeout', '--quick']);
    expect(byTitle.status).toBe(0);
    expect(byTitle.json.task.domain).toBe('auth');
    expect(byTitle.json.autoMatchedDomain?.matchedBy).toBe('title');
    expect(runCli(repo, ['task', 'cancel', byTitle.json.task.id]).status).toBe(0);

    // 4. `lt done --delta` without any matching domain fails fast
    const noDomainStart = runCliJson<{ task: { id: string } }>(repo, [
      'start',
      'Unrelated helper tweak',
      '--allow',
      'src/other.ts',
      '--quick',
    ]);
    expect(noDomainStart.status).toBe(0);
    fs.writeFileSync(path.join(repo, 'src/other.ts'), 'export const other = 43;\n', 'utf8');
    git(repo, ['add', 'src/other.ts']);
    git(repo, ['commit', '-m', 'chore: tweak other']);
    const noDomainDelta = runCli(repo, [
      'done',
      noDomainStart.json.task.id,
      '--delta',
      'REQ-MISC-1:Something::Should fail without domain',
    ]);
    expect(noDomainDelta.status).not.toBe(0);
    expect(`${noDomainDelta.stdout}${noDomainDelta.stderr}`).toContain('Cannot fold --delta');
  });

  it('ignores harness-managed root files (AGENTS.md / CLAUDE.md / .mcp.json) in dirty-working-tree while keeping security checks active', () => {
    const repo = setupRepo();

    // Simulate `lt upgrade` leaving AGENTS.md & .mcp.json modified in working tree
    fs.appendFileSync(
      path.join(repo, 'AGENTS.md'),
      '\n<!-- simulated lt upgrade harness update -->\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repo, '.mcp.json'), '{"mcpServers":{}}\n', 'utf8');

    // 1. `lt start` should NOT nag about pre-existing dirty files for AGENTS.md/.mcp.json
    const startText = runCli(repo, ['start', 'Clean feature with dirty AGENTS.md', '--quick']);
    expect(startText.status).toBe(0);
    expect(startText.stdout).not.toContain('pre-existing dirty file');

    // Extract task ID
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    let taskId = '';
    try {
      const row = db
        .prepare(
          "SELECT id FROM tasks WHERE status = 'in_progress' ORDER BY created_at DESC LIMIT 1",
        )
        .get() as { id: string };
      taskId = row.id;
    } finally {
      db.close();
    }

    // Commit a real source change while leaving AGENTS.md & .mcp.json uncommitted
    fs.writeFileSync(
      path.join(repo, 'src/greet.ts'),
      'export function greet(name: string): string { return `Hello, ${name}!`; }\n',
      'utf8',
    );
    git(repo, ['add', 'src/greet.ts']);
    git(repo, ['commit', '-m', 'feat: update greeting']);

    // 2. Stop Gate should NOT ask to commit changes when only AGENTS.md/.mcp.json are uncommitted
    const db2 = openStateDb(paths.stateDbPath);
    try {
      const stopRes = evaluateHookEvent(db2, paths, config, identity, {
        client: 'antigravity',
        event: 'stop',
      });
      expect(stopRes.decision).toBe('block');
      expect(stopRes.reason).toContain(`lt done ${taskId}`);
      expect(stopRes.reason).not.toContain('commit your changes');
    } finally {
      db2.close();
    }

    // 3. `lt done` (WITHOUT --scoped, with requireCleanTree: true) passes & archives cleanly without AGENTS.md boundary warn!
    const doneRes = runCliJson<{
      mode: string;
      task: { status: string };
      report: { issues: Array<{ ruleId: string; file?: string }> };
    }>(repo, ['done', taskId]);
    expect(doneRes.status).toBe(0);
    expect(doneRes.json.mode).toBe('archived');
    expect(doneRes.json.task.status).toBe('archived');
    expect(
      doneRes.json.report.issues.some(
        (i) => i.ruleId === 'task-outside-allow' && i.file === 'AGENTS.md',
      ),
    ).toBe(false);

    // 4. Real uncommitted source files STILL trigger dirty-working-tree block
    const start2 = runCliJson<{ task: { id: string } }>(repo, [
      'start',
      'Real dirty source check',
      '--quick',
    ]);
    expect(start2.status).toBe(0);
    fs.writeFileSync(path.join(repo, 'src/other.ts'), 'export const other = 123;\n', 'utf8');
    const blockedDone = runCli(repo, ['done', start2.json.task.id]);
    expect(blockedDone.status).not.toBe(0);
    expect(`${blockedDone.stdout}${blockedDone.stderr}`).toContain('dirty-working-tree');
    expect(`${blockedDone.stdout}${blockedDone.stderr}`).toContain('src/other.ts');

    // 5. Security scan still catches secrets even if accidentally written to AGENTS.md
    git(repo, ['add', 'src/other.ts']);
    git(repo, ['commit', '-m', 'feat: commit other']);
    const fakeSecret = ['sk', 'ant', 'api03', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234'].join('-');
    fs.appendFileSync(path.join(repo, 'AGENTS.md'), `\n${fakeSecret}\n`, 'utf8');
    const secretBlocked = runCli(repo, ['done', start2.json.task.id]);
    expect(secretBlocked.status).not.toBe(0);
    expect(`${secretBlocked.stdout}${secretBlocked.stderr}`).toContain('secret-api-token');
  });

  it('refuses hollow lt start specs, executes planned ACs on lt done, and preserves archived specs in .lattice/specs/archive/', () => {
    const repo = setupRepo();

    // 1. Hollow `lt start "<title>"` without --allow, --step, --ac is refused
    const hollow = runCli(repo, ['start', 'Hollow task with no plan']);
    expect(hollow.status).not.toBe(0);
    const hollowMsg = `${hollow.stdout}${hollow.stderr}`;
    expect(hollowMsg).toContain('Refusing hollow task spec');
    expect(hollowMsg).toContain('--allow');
    expect(hollowMsg).toContain('--step');
    expect(hollowMsg).toContain('--ac');

    // 2. Planned `lt start` creates real Change Spec with readable Plan, Scope, Design Notes, and verifiable AC
    const planned = runCliJson<{
      task: { id: string; steps: Array<{ id: string }>; acs: Array<{ id: string }> };
    }>(repo, [
      'start',
      'Add friendly greeting formatter',
      '--allow',
      'src/greet.ts',
      '--notes',
      'Keep greeting pure and backward compatible with existing callers.',
      '--step',
      'Update greet formatter in src/greet.ts',
      '--step',
      'Verify greet output contract',
      '--ac',
      'AC-1:greet returns formatted greeting::node -e "process.exit(0)"',
    ]);
    expect(planned.status).toBe(0);
    const taskId = planned.json.task.id;
    expect(planned.json.task.steps.map((s) => s.id)).toEqual(['S1', 'S2']);
    expect(planned.json.task.acs.map((a) => a.id)).toEqual(['AC-1']);

    const activeSpecMd = fs.readFileSync(
      path.join(repo, '.lattice/specs/changes', `${taskId}.md`),
      'utf8',
    );
    expect(activeSpecMd).toContain('# Add friendly greeting formatter');
    expect(activeSpecMd).toContain('## Design & Notes');
    expect(activeSpecMd).toContain('Keep greeting pure and backward compatible');
    expect(activeSpecMd).toContain('## Scope');
    expect(activeSpecMd).toContain('- Allow: `src/greet.ts`');
    expect(activeSpecMd).toContain('## Plan');
    expect(activeSpecMd).toContain('- [ ] **S1**: Update greet formatter in src/greet.ts');
    expect(activeSpecMd).toContain('- [ ] **S2**: Verify greet output contract');
    expect(activeSpecMd).toContain('## Acceptance Criteria');
    expect(activeSpecMd).toContain('- **AC-1**: greet returns formatted greeting');

    fs.writeFileSync(
      path.join(repo, 'src/greet.ts'),
      'export function greet(name: string): string { return `Hi, ${name}!`; }\n',
      'utf8',
    );
    git(repo, ['add', 'src/greet.ts']);
    git(repo, ['commit', '-m', 'feat: friendly greet formatter']);

    // 3. `lt done` runs AC verify, flips Plan checkboxes to [x], appends ## Outcome, and archives to `.lattice/specs/archive/<id>.md`
    const done = runCliJson<{
      mode: string;
      report: { acResults: Array<{ acId: string; passed: boolean }> };
      specMerge: { archivedChangePath: string | null };
    }>(repo, ['done', taskId]);
    expect(done.status).toBe(0);
    expect(done.json.mode).toBe('archived');
    expect(done.json.report.acResults).toEqual([
      expect.objectContaining({ acId: 'AC-1', passed: true }),
    ]);
    expect(fs.existsSync(path.join(repo, '.lattice/specs/changes', `${taskId}.md`))).toBe(false);
    const archivedSpecPath = path.join(repo, '.lattice/specs/archive', `${taskId}.md`);
    expect(fs.existsSync(archivedSpecPath)).toBe(true);
    expect(done.json.specMerge.archivedChangePath).toContain(`.lattice/specs/archive/${taskId}.md`);

    const archivedSpecMd = fs.readFileSync(archivedSpecPath, 'utf8');
    expect(archivedSpecMd).toContain('- [x] **S1**: Update greet formatter in src/greet.ts');
    expect(archivedSpecMd).toContain('- [x] **S2**: Verify greet output contract');
    expect(archivedSpecMd).toContain('## Outcome');
    expect(archivedSpecMd).toContain('(**PASS**');
    expect(archivedSpecMd).toContain('`AC-1`: PASS (command, exit 0)');
    expect(archivedSpecMd).toContain('`src/greet.ts`');

    // 4. `lt spec show <taskId>` still resolves the archived change spec, while `lt spec list` stays clean
    const shown = runCli(repo, ['spec', 'show', taskId]);
    expect(shown.status).toBe(0);
    expect(shown.stdout).toContain('Add friendly greeting formatter');
    const listed = runCliJson<{
      living: Array<{ domain: string }>;
      changes: Array<{ taskId: string }>;
    }>(repo, ['spec', 'list']);
    expect(listed.json.living.map((l) => l.domain)).not.toContain(taskId);
    expect(listed.json.changes.map((c) => c.taskId)).not.toContain(taskId);
  });

  it('auto-bootstraps Living Specs on init(auto:true), injects invariants once per session on PreToolUse, and refreshes via lt spec verify', () => {
    const home = makeTempDir('lt-spec-live-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lt-spec-live-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src/billing'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src/auth/login.ts'),
      'export function login(u: string): boolean { return u.length > 0; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src/auth/token.ts'),
      'import { login } from "./login.js";\nexport function issueToken(u: string): string { return login(u) ? "tok" : ""; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src/billing/invoice.ts'),
      'export function total(n: number): number { return n * 100; }\n',
      'utf8',
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init modules']);

    // 1. `initProject({ auto: true })` automatically bootstraps baseline Living Specs!
    const initRes = initProject({ cwd: repo, targets: ['claude'], auto: true, actor: 'dev-1' });
    expect(
      initRes.actions.some((a) => a.detail.includes('Bootstrapped baseline Living Spec')),
    ).toBe(true);
    expect(fs.existsSync(path.join(repo, '.lattice/specs/auth.md'))).toBe(true);

    // Enrich `auth.md` with a real REQ-AUTH-01 invariant
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      initLivingSpec(db, paths, {
        domain: 'auth',
        tracks: ['src/auth/**'],
        overwrite: true,
        requirements: [
          {
            id: 'REQ-AUTH-01',
            title: 'No empty login',
            body: 'Auth login MUST reject empty usernames and never issue tokens for anonymous callers.',
          },
        ],
      });

      // 2. First PreToolUse on `src/auth/login.ts` injects Living Spec invariant
      const firstEdit = evaluateHookEvent(db, paths, config, identity, {
        client: 'claude',
        event: 'pre_tool',
        sessionId: 'sess-1',
        toolName: 'Edit',
        filePath: path.join(repo, 'src/auth/login.ts'),
        newContent: 'export function login(u: string): boolean { return u.trim().length > 0; }\n',
      });
      expect(firstEdit.decision).toBe('allow');
      expect(firstEdit.additionalContext).toContain('[Living Spec: auth (.lattice/specs/auth.md)]');
      expect(firstEdit.additionalContext).toContain('REQ-AUTH-01');

      // 3. Second PreToolUse on `src/auth/token.ts` in same session is deduplicated (no spam)
      const secondEdit = evaluateHookEvent(db, paths, config, identity, {
        client: 'claude',
        event: 'pre_tool',
        sessionId: 'sess-1',
        toolName: 'Edit',
        filePath: path.join(repo, 'src/auth/token.ts'),
        newContent:
          'import { login } from "./login.js";\nexport function issueToken(u: string): string { return login(u) ? "tok2" : ""; }\n',
      });
      expect(secondEdit.decision).toBe('allow');
      expect(secondEdit.additionalContext ?? '').not.toContain('[Living Spec: auth');

      // 4. After SessionStart, editing `src/auth/login.ts` freshly re-injects the Living Spec invariant
      evaluateHookEvent(db, paths, config, identity, {
        client: 'claude',
        event: 'session_start',
        sessionId: 'sess-1',
      });
      const freshEdit = evaluateHookEvent(db, paths, config, identity, {
        client: 'claude',
        event: 'pre_tool',
        sessionId: 'sess-1',
        toolName: 'Edit',
        filePath: path.join(repo, 'src/auth/login.ts'),
        newContent: 'export function login(u: string): boolean { return Boolean(u.trim()); }\n',
      });
      expect(freshEdit.additionalContext).toContain('[Living Spec: auth (.lattice/specs/auth.md)]');
    } finally {
      db.close();
    }

    // 5. `lt spec verify auth` refreshes verifiedAtSha to current HEAD
    fs.writeFileSync(
      path.join(repo, 'src/auth/login.ts'),
      'export function login(u: string): boolean { return u.trim().length > 0; }\n',
      'utf8',
    );
    git(repo, ['add', 'src/auth/login.ts']);
    git(repo, ['commit', '-m', 'chore(auth): trim username']);
    const headSha = git(repo, ['rev-parse', 'HEAD']);
    const verified = runCliJson<{ domain: string; verifiedAtSha: string }>(repo, [
      'spec',
      'verify',
      'auth',
    ]);
    expect(verified.status).toBe(0);
    expect(verified.json.verifiedAtSha).toBe(headSha);
  });

  it('does not misbind broad parent globs, tied domains, or minority overlaps in matchLivingSpecDomain', () => {
    const repo = setupRepo();
    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    try {
      initLivingSpec(db, paths, {
        domain: 'discovery',
        tracks: ['apps/server/src/modules/discovery/**', 'packages/contracts/src/discovery.ts'],
      });
      initLivingSpec(db, paths, {
        domain: 'tool-safety',
        tracks: ['apps/server/src/modules/mcp/**', 'packages/contracts/src/safety.ts'],
      });
      initLivingSpec(db, paths, {
        domain: 'release-docs',
        tracks: ['README.md', 'README_CN.md', 'docs/**'],
      });
    } finally {
      db.close();
    }

    // 1. Broad parent globs (`apps/server/src/**`, `packages/contracts/src/**`) must NOT misbind `discovery`
    expect(
      matchLivingSpecDomain(
        paths,
        ['apps/server/src/**', 'apps/web/src/**', 'packages/contracts/src/**', 'tests/**'],
        'Phase 3 Ecosystem: Legacy /sse gateway and Prometheus metrics',
      ),
    ).toBeNull();

    // 2. Minority overlap (2/8 README files alongside 6 unrelated globs) must NOT hijack into `release-docs`
    expect(
      matchLivingSpecDomain(
        paths,
        [
          'packages/contracts/src/**',
          'apps/server/src/**',
          'apps/web/src/**',
          'deploy/**',
          'connector/packaging/**',
          'tests/**',
          'README.md',
          'README_CN.md',
        ],
        'V1.0 Polish: Quotas, Circuit Breaker, Monitoring, README Refresh',
      ),
    ).toBeNull();

    // 3. Exact tie between two domains without title tie-breaker returns null (no alphabetical lottery)
    expect(
      matchLivingSpecDomain(
        paths,
        ['apps/server/src/modules/discovery/a.ts', 'apps/server/src/modules/mcp/b.ts'],
        'Cross-cutting server refactor',
      ),
    ).toBeNull();

    // 4. Specific sub-glob or majority concrete files STILL match accurately
    expect(
      matchLivingSpecDomain(
        paths,
        ['apps/server/src/modules/discovery/sub/**', 'tests/discovery.test.ts'],
        'Tune lexical ranking',
      )?.domain,
    ).toBe('discovery');
    expect(
      matchLivingSpecDomain(paths, ['README.md', 'README_CN.md'], 'Refresh onboarding docs')
        ?.domain,
    ).toBe('release-docs');
  });

  it('closes the 4-stage loop: restrained Grill Me docs + Hindsight decision/lesson capture & recall across start/done/search/SessionStart', () => {
    // 1. Verify restrained Grill Me guidance exists in rendered CLI & MCP skills
    const cliDocs = renderLatticeDocs(false);
    expect(cliDocs.agentsMd).toContain('0 questions');
    expect(cliDocs.agentsMd).toContain('(Recommended)');
    expect(cliDocs.specSkill).toContain('Restrained Clarification');
    expect(cliDocs.specSkill).toContain('at most 1 round, max 3 questions');
    expect(cliDocs.specSkill).toContain('(Recommended)');
    const mcpDocs = renderLatticeDocs(true);
    expect(mcpDocs.specSkill).toContain('Restrained Clarification');
    expect(mcpDocs.specSkill).toContain('at most 1 round, max 3 questions');

    const repo = setupRepo();

    // 2. Start task with confirmed Grill decision -> written into Change Spec ## Design & Notes
    const started = runCliJson<{ task: { id: string; specPath: string } }>(repo, [
      'start',
      'Implement token bucket rate limiter',
      '--allow',
      'src/greet.ts',
      '--step',
      'Add rate limiter helper',
      '--ac',
      'AC-1:greet still compiles::node -e "process.exit(0)"',
      '--decision',
      'Fail-open on Redis timeout to protect checkout availability',
    ]);
    expect(started.status).toBe(0);
    const taskId = started.json.task.id;
    const specRaw = fs.readFileSync(path.join(repo, started.json.task.specPath), 'utf8');
    expect(specRaw).toContain('## Design & Notes');
    expect(specRaw).toContain('### Decisions');
    expect(specRaw).toContain('Fail-open on Redis timeout to protect checkout availability');

    // Make a real committed edit within allow globs
    fs.writeFileSync(
      path.join(repo, 'src/greet.ts'),
      'export function greet(name: string): string { return `RateLimited ${name}`; }\n',
      'utf8',
    );
    git(repo, ['add', 'src/greet.ts']);
    git(repo, ['commit', '-m', 'feat: add rate limiter hook']);

    // 3. Finish with an extra --decision and --lesson -> harvests Change Spec decision + persists both
    const finished = runCliJson<{
      mode: string;
      session: { id: string; decisions: string[] };
      savedDecisions: string[];
      savedLessons: Array<{ id: string; trigger: string; rule: string; fixPattern: string }>;
    }>(repo, [
      'done',
      '--decision',
      '采用令牌桶限流而非固定窗口',
      '--lesson',
      'rate limiter burst::Always cap burst size to 2x steady RPS::Set maxBurst = rps * 2',
    ]);
    expect(finished.status).toBe(0);
    expect(finished.json.mode).toBe('archived');
    expect(finished.json.savedDecisions).toContain(
      'Fail-open on Redis timeout to protect checkout availability',
    );
    expect(finished.json.savedDecisions).toContain('采用令牌桶限流而非固定窗口');
    expect(finished.json.session.decisions).toContain(
      'Fail-open on Redis timeout to protect checkout availability',
    );
    expect(finished.json.savedLessons).toHaveLength(1);
    expect(finished.json.savedLessons[0]?.rule).toContain('cap burst size');

    // 4. `lt mem search` surfaces decisions in snippet for both ASCII (FTS) and CJK (LIKE) queries
    const asciiSearch = runCliJson<Array<{ source: string; snippet: string }>>(repo, [
      'mem',
      'search',
      'Redis timeout',
    ]);
    expect(asciiSearch.status).toBe(0);
    expect(
      asciiSearch.json.some(
        (h) => h.source === 'session' && h.snippet.includes('Fail-open on Redis timeout'),
      ),
    ).toBe(true);

    const cjkSearch = runCliJson<Array<{ source: string; snippet: string }>>(repo, [
      'mem',
      'search',
      '令牌桶',
    ]);
    expect(cjkSearch.status).toBe(0);
    expect(
      cjkSearch.json.some((h) => h.source === 'session' && h.snippet.includes('采用令牌桶限流')),
    ).toBe(true);

    // 5. SessionStart hook surfaces RecentDecisions automatically
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const startHook = evaluateHookEvent(db, paths, config, identity, {
        client: 'claude',
        event: 'session_start',
        sessionId: 'sess-hindsight-check',
      });
      expect(startHook.additionalContext).toContain('RecentDecisions:');
      expect(startHook.additionalContext).toContain('Fail-open on Redis timeout');
    } finally {
      db.close();
    }

    // 6. Subsequent `lt start` on a related topic automatically surfaces Hindsight recall
    const nextStart = runCliJson<{
      task: { id: string };
      hindsight: Array<{ source: string; snippet: string }>;
    }>(repo, [
      'start',
      'Tune rate limiter burst settings',
      '--allow',
      'src/greet.ts',
      '--step',
      'Adjust burst config',
      '--ac',
      'AC-1:burst updated::node -e "process.exit(0)"',
    ]);
    expect(nextStart.status).toBe(0);
    expect(nextStart.json.hindsight.length).toBeGreaterThan(0);
    expect(
      nextStart.json.hindsight.some(
        (h) =>
          h.snippet.includes('cap burst size') || h.snippet.includes('Fail-open on Redis timeout'),
      ),
    ).toBe(true);
    expect(taskId).not.toBe(nextStart.json.task.id);
  });

  it('triggers restrained UserPromptSubmit clarify hook only on ambiguous feature prompts and guides Hindsight capture', () => {
    // 1. Heuristic precision: fires on ambiguous feature/design/refactor prompts, stays silent on noise/bugfixes
    expect(shouldSuggestRestrainedClarify('帮我新增一个基于租户的 API 限流功能')).toBe(true);
    expect(
      shouldSuggestRestrainedClarify('Implement a billing webhook integration for Stripe'),
    ).toBe(true);
    expect(shouldSuggestRestrainedClarify('重构权限模块，支持多角色继承')).toBe(true);

    // Must NOT trigger on confirmations, bugfixes, diagnostics, slash commands, or detailed specs
    expect(shouldSuggestRestrainedClarify('可以')).toBe(false);
    expect(shouldSuggestRestrainedClarify('1A 2B')).toBe(false);
    expect(shouldSuggestRestrainedClarify('Fix the null pointer error in login.ts')).toBe(false);
    expect(shouldSuggestRestrainedClarify('帮我修复一下登录页报错')).toBe(false);
    expect(shouldSuggestRestrainedClarify('看看最近的运行状态咋样')).toBe(false);
    expect(shouldSuggestRestrainedClarify('/compact')).toBe(false);
    expect(shouldSuggestRestrainedClarify('Implement cache --allow src/cache.ts AC-1:works')).toBe(
      false,
    );

    const repo = setupRepo();

    // 2. Claude UserPromptSubmit fires once on feature prompt, then dedups follow-up in same session
    const firstResp = runHookFast({
      event: 'UserPromptSubmit',
      client: 'claude',
      cwd: repo,
      stdinText: JSON.stringify({
        session_id: 'sess-clarify-1',
        prompt: '帮我新增一个多租户配额告警系统',
      }),
    });
    expect(firstResp.exitCode).toBe(0);
    const firstJson = JSON.parse(firstResp.stdout) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    expect(firstJson.hookSpecificOutput?.hookEventName).toBe('UserPromptSubmit');
    expect(firstJson.hookSpecificOutput?.additionalContext).toContain('[Lattice Clarify]');
    expect(firstJson.hookSpecificOutput?.additionalContext).toContain('(Recommended)');

    // Follow-up in same session is deduplicated (zero harassment while answering questions)
    const secondResp = runHookFast({
      event: 'UserPromptSubmit',
      client: 'claude',
      cwd: repo,
      stdinText: JSON.stringify({
        session_id: 'sess-clarify-1',
        prompt: '设计一下方案，按默认推荐即可',
      }),
    });
    expect(secondResp.stdout).toBe('{}');

    // Gemini BeforeAgent protocol serialization works cleanly for a fresh session
    const geminiResp = runHookFast({
      event: 'BeforeAgent',
      client: 'gemini',
      cwd: repo,
      stdinText: JSON.stringify({
        session_id: 'sess-clarify-gemini',
        prompt: 'Design a new webhook retry workflow with backoff',
      }),
    });
    const geminiJson = JSON.parse(geminiResp.stdout) as {
      decision?: string;
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    expect(geminiJson.decision).toBe('allow');
    expect(geminiJson.hookSpecificOutput?.hookEventName).toBe('BeforeAgent');
    expect(geminiJson.hookSpecificOutput?.additionalContext).toContain('[Lattice Clarify]');

    // Hollow `lt start` error includes `--decision` example
    const hollow = runCli(repo, ['start', 'Add quota alerts']);
    expect(hollow.status).not.toBe(0);
    expect(`${hollow.stdout}${hollow.stderr}`).toContain('--decision');

    // Once an active task exists, UserPromptSubmit stays completely silent
    const activeStart = runCliJson<{ task: { id: string } }>(repo, [
      'start',
      'Add quota alerts',
      '--allow',
      'src/greet.ts',
      '--step',
      'Add alert check',
      '--ac',
      'AC-1:compiles::node -e "process.exit(0)"',
    ]);
    expect(activeStart.status).toBe(0);

    const duringTaskResp = runHookFast({
      event: 'UserPromptSubmit',
      client: 'claude',
      cwd: repo,
      stdinText: JSON.stringify({
        session_id: 'sess-clarify-fresh',
        prompt: 'Implement another new feature right now',
      }),
    });
    expect(duringTaskResp.stdout).toBe('{}');

    // 3. L2 spec without ## Design & Notes emits non-blocking spec-missing-design-notes warn
    const l2Draft = runCliJson<{ id: string }>(repo, [
      'task',
      'create',
      'High risk auth refactor',
      '--rigor',
      'L2',
      '--goal',
      'Refactor auth token verification safely',
      '--allow',
      'src/greet.ts',
      '--step',
      'Verify token flow',
      '--ac',
      'AC-1:Token verification rejects expired signatures::node -e "process.exit(0)"',
    ]);
    expect(l2Draft.status).toBe(0);
    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    try {
      const val = validateChangeSpec(db, paths, l2Draft.json.id);
      expect(val.passed).toBe(true);
      expect(
        val.issues.some((i) => i.ruleId === 'spec-missing-design-notes' && i.severity === 'warn'),
      ).toBe(true);
    } finally {
      db.close();
    }
  });
});
