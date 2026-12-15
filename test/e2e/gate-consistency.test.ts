import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  claimTask,
  computeNextAction,
  ensureSynced,
  createTask,
  getAddedDiffLines,
  getDiffFiles,
  getTaskById,
  loadConfig,
  openStateDb,
  resolveRepoPaths,
  runDeterministicGate,
  submitTask,
  syncChangeSpec,
  type RunGateOptions,
} from '@lattice/core';

const actor = 'dev';
let root: string;
let repo: string;
let db: ReturnType<typeof openStateDb>;

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

function write(file: string, text: string) {
  const target = path.join(repo, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

function gate(options: Omit<RunGateOptions, 'actor'> = {}, cwd = repo) {
  const paths = resolveRepoPaths(cwd);
  return runDeterministicGate(db, paths, loadConfig(paths), { actor, ...options });
}

function taskIn(cwd: string) {
  const paths = resolveRepoPaths(cwd);
  const config = loadConfig(paths);
  const task = createTask(db, paths, config, {
    title: 'Verify the shared change spec',
    rigor: 'L1',
    actor,
  });
  return claimTask(db, paths, config, { taskId: task.id, actor }).task;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-gate-'));
  vi.stubEnv('LATTICE_HOME', path.join(root, 'home'));
  repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git('init', '-b', 'main');
  git('config', 'user.name', 'Tester');
  git('config', 'user.email', 'tester@example.com');
  initProject({ cwd: repo, targets: ['claude'], actor });
  db = openStateDb(resolveRepoPaths(repo).stateDbPath);
});

afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function commitInitialFiles() {
  git('add', '-A');
  git('commit', '-m', 'initial');
}

describe('Gate inputs and task evidence', () => {
  it('reports a mistyped task instead of running a repository-only gate', () => {
    expect(() => gate({ taskId: 'unknown', quick: true })).toThrow(/task not found/i);
    expect(gate({ quick: true }).taskId).toBeUndefined();
  });

  it('checks the shared spec from a linked worktree and detects deletion', () => {
    commitInitialFiles();
    const task = taskIn(repo);
    const wt = path.join(root, 'linked');
    git('worktree', 'add', '--detach', wt);
    const check = () => gate({ taskId: task.id, quick: true }, wt);
    expect(check().passed).toBe(true);
    const spec = path.join(repo, task.specPath!);
    fs.appendFileSync(spec, '\nEdited after claim\n');
    expect(check().issues).toContainEqual(expect.objectContaining({ ruleId: 'spec-tampered' }));
    fs.unlinkSync(spec);
    expect(check().issues).toContainEqual(expect.objectContaining({ ruleId: 'spec-file-missing' }));
    const paths = resolveRepoPaths(repo);
    expect(computeNextAction(db, paths, loadConfig(paths), actor)).toMatchObject({
      priority: 'urgent',
      command: `lt spec validate ${task.id}`,
    });
    expect(taskIn(wt).specPath).toMatch(/^\.lattice\/specs\/changes\//);
  });

  it('invalidates passing evidence when the spec changes at the same HEAD', () => {
    commitInitialFiles();
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const task = taskIn(repo);
    const params = { taskId: task.id, actor };
    expect(gate(params).passed).toBe(true);
    const sync = () => syncChangeSpec(db, paths, config, { ...params, role: 'architect' });
    expect(sync().task.lastGatePassed).toBe(true);
    fs.appendFileSync(path.join(repo, task.specPath!), '\nNew requirement\n');
    const submit = () => submitTask(db, paths, config, params);
    expect(submit).toThrow(/spec/i);
    expect(sync().changed).toBe(true);
    expect(getTaskById(db, task.id)?.lastGatePassed).toBe(false);
    const replay = openStateDb(path.join(root, 'replay.db'));
    try {
      ensureSynced(replay, paths.streamPath);
      expect(getTaskById(replay, task.id)).toMatchObject({
        status: 'in_progress',
        lastGatePassed: false,
      });
    } finally {
      replay.close();
    }
    expect(submit).toThrow(/gate/i);
    expect(gate(params).passed).toBe(true);
    expect(submit().status).toBe('done');
  });

  it.each(['tracked', 'staged', 'untracked'])(
    'checks %s changes at submit without modifying the index',
    (kind) => {
      write('value.txt', 'initial\n');
      commitInitialFiles();
      const paths = resolveRepoPaths(repo);
      const config = loadConfig(paths);
      const params = { taskId: taskIn(repo).id, actor };
      expect(gate(params).passed).toBe(true);
      const file = kind === 'untracked' ? 'new.txt' : 'value.txt';
      write(file, 'edited\n');
      if (kind === 'staged') git('add', file);
      const index = git('ls-files', '--stage');
      const submit = () => submitTask(db, paths, config, params);
      expect(submit).toThrow(/uncommitted.*\.txt/i);
      expect(getTaskById(db, params.taskId)?.status).toBe('gated');
      expect(git('ls-files', '--stage')).toBe(index);
      expect(fs.readFileSync(path.join(repo, file), 'utf8')).toBe('edited\n');
      config.gates.requireCleanTree = false;
      expect(submit().status).toBe('done');
    },
  );

  it('does not certify a different HEAD checked out by a successful gate command', () => {
    commitInitialFiles();
    write('value.txt', 'initial\n');
    git('add', 'value.txt');
    git('commit', '-m', 'add value');
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const taskId = taskIn(repo).id;
    const before = git('rev-parse', 'HEAD');
    config.gates.commands = [
      { name: 'switch', cmd: 'git switch --detach HEAD~1', requiredFor: ['L1'], timeoutSec: 10 },
    ];
    const report = runDeterministicGate(db, paths, config, { taskId, actor });
    expect(git('rev-parse', 'HEAD')).not.toBe(before);
    expect(report).toMatchObject({ headSha: before, passed: false });
    expect(report.issues).toContainEqual(expect.objectContaining({ ruleId: 'gate-head-changed' }));
    expect(getTaskById(db, taskId)?.lastGatePassed).toBe(false);
  });

  it('rejects a locked spec edited by a passing verification command', () => {
    commitInitialFiles();
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const task = taskIn(repo);
    config.gates.commands = [
      {
        name: 'update-spec',
        cmd: `node -e "require('node:fs').appendFileSync('${task.specPath}', 'changed')"`,
        requiredFor: ['L1'],
        timeoutSec: 10,
      },
    ];
    const report = runDeterministicGate(db, paths, config, { taskId: task.id, actor });
    expect(report.passed).toBe(false);
    expect(report.issues.map((issue) => issue.ruleId)).toEqual(['spec-tampered']);
    expect(getTaskById(db, task.id)?.lastGatePassed).toBe(false);
    expect(git('for-each-ref', 'refs/lattice/checkpoints/')).toBe('');
  });

  it('checks individual new files even when Git collapses or hides untracked directories', () => {
    commitInitialFiles();
    git('config', 'status.showUntrackedFiles', 'no');
    const file = process.platform === 'win32' ? 'src/new/名称 演示.ts' : 'src/new/名称 -> 演示.ts';
    write(file, "import './missing.js';\n");
    const report = gate({ quick: true });
    expect(report.touchedFiles).toEqual([file]);
    expect(report.issues).toContainEqual(
      expect.objectContaining({ file, ruleId: 'missing-relative' }),
    );
  });

  it('accounts for both ends of renames before and after commit', () => {
    write('src/old.ts', 'export const value = 1;\n');
    commitInitialFiles();
    git('mv', 'src/old.ts', 'src/new.ts');
    const expected = ['src/new.ts', 'src/old.ts'];
    expect(getDiffFiles(repo, 'HEAD', true)).toEqual(expected);
    expect(getDiffFiles(repo, 'HEAD')).toEqual(expected);
    git('commit', '-m', 'move');
    expect(getDiffFiles(repo, 'HEAD~1')).toEqual(expected);
  });

  it('reads the staged importer when only the unstaged copy has been fixed, and vice versa', () => {
    commitInitialFiles();
    const file = 'src/partial.ts';
    const invalid = "import './missing.js';\n";
    const valid = 'export const ok = true;\n';
    write(file, invalid);
    git('add', file);
    write(file, valid);
    expect(gate({ stagedOnly: true }).issues).toContainEqual(
      expect.objectContaining({ file, ruleId: 'missing-relative' }),
    );
    git('add', file);
    write(file, invalid);
    expect(gate({ stagedOnly: true }).passed).toBe(true);
    expect(git('show', ':' + file)).toBe(valid.trim());
  });

  it('includes initial staged lines and keeps line numbers for increments beginning with ++', () => {
    const file = 'counter.ts';
    write(file, '++count;\n// TODO: fix counter\n');
    git('add', file);
    const added = getAddedDiffLines(repo, 'HEAD').added;
    expect(added.filter((line) => line.file === file)).toEqual([
      { file, line: 1, text: '++count;' },
      { file, line: 2, text: '// TODO: fix counter' },
    ]);
    expect(gate({ stagedOnly: true }).issues).toContainEqual(
      expect.objectContaining({ file, ruleId: 'no-todo', line: 2 }),
    );
  });

  it('identifies deleted tests without probing a replacement left unstaged', () => {
    const file = 'src/empty test.test.ts';
    write(file, '');
    commitInitialFiles();
    git('rm', file);
    write(file, "import './missing.js';\n");
    const report = gate({ stagedOnly: true });
    expect(report.issues.map((issue) => issue.ruleId)).toEqual(['deleted-test-file']);
    expect(report.issues[0]?.file).toBe(file);
  });

  it('uses the merge base for both paths and added lines on diverged branches', () => {
    write('src/shared.ts', '// TODO: existing issue\n');
    commitInitialFiles();
    git('branch', 'feature');
    write('src/shared.ts', 'export const done = true;\n');
    git('commit', '-am', 'resolve existing issue on main');
    git('switch', '--quiet', 'feature');
    write('src/feature.ts', 'export const value = 1;\n');
    git('add', 'src/feature.ts');
    git('commit', '-m', 'new feature');
    const report = gate({ baseRef: 'main', quick: true });
    expect(report.touchedFiles).toEqual(['src/feature.ts']);
    expect(report.issues).toEqual([]);
  });

  it('returns actionable CLI errors before the first commit', () => {
    const bin = path.resolve('packages/cli/dist/bin.js');
    for (const args of [['unknown-task'], ['--base', 'missing-revision']]) {
      const result = spawnSync(process.execPath, [bin, '--json', 'gate', '--quick', ...args], {
        cwd: repo,
        encoding: 'utf8',
      });
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stderr).error).toContain(args.at(-1));
    }
  });

  it('surfaces an unavailable base instead of reporting an empty successful diff', () => {
    commitInitialFiles();
    expect(() => gate({ baseRef: 'missing-revision', quick: true })).toThrow(/missing-revision/);
  });
});
