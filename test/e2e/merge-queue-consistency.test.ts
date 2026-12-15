import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startWarRoomServer } from '@lattice/ui';
import { initProject } from '@lattice/adapters';
import {
  createManagedWorktree,
  createTask,
  getTaskById,
  loadConfig,
  openStateDb,
  resolveRepoPaths,
  runMergeQueue,
  runMergeQueueAsync,
  transitionTask,
  type WaveRunSummary,
} from '@lattice/core';

const actor = 'dev';
const bin = path.resolve('packages/cli/dist/bin.js');
let root: string;
let repo: string;
let paths: ReturnType<typeof resolveRepoPaths>;
let config: ReturnType<typeof loadConfig>;
let db: ReturnType<typeof openStateDb>;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function cli(...args: string[]) {
  return spawnSync(process.execPath, [bin, ...args], { cwd: repo, encoding: 'utf8' });
}

function create(id: string, dependsOn: string[] = [], rigor: 'L0' | 'L1' = 'L0') {
  return createTask(db, paths, config, { id, title: id, actor, rigor, dependsOn });
}

function branchWithEdit(id: string, rigor: 'L0' | 'L1' = 'L0') {
  create(id, [], rigor);
  const wt = createManagedWorktree(db, paths, config, { taskId: id, actor });
  fs.writeFileSync(path.join(wt.path, 'value.txt'), id + '\n');
  git(wt.path, 'commit', '-am', id);
  return wt;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-queue-'));
  vi.stubEnv('LATTICE_HOME', path.join(root, 'home'));
  repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Tester');
  git(repo, 'config', 'user.email', 'tester@example.com');
  fs.writeFileSync(path.join(repo, 'value.txt'), 'initial\n');
  initProject({ cwd: repo, actor, targets: ['claude'] });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'initial');
  paths = resolveRepoPaths(repo);
  config = loadConfig(paths);
  db = openStateDb(paths.stateDbPath);
});

afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Merge queue consistency', () => {
  it.each(['tracked', 'staged', 'partial', 'new'])('leaves %s worker input untouched', (kind) => {
    create('held');
    const wt = createManagedWorktree(db, paths, config, { taskId: 'held', actor });
    const file = path.join(wt.path, kind === 'new' ? 'notes.txt' : 'value.txt');
    fs.writeFileSync(file, 'personal');
    if (kind === 'partial' || kind === 'staged') git(wt.path, 'add', 'value.txt');
    if (kind === 'partial') fs.writeFileSync(file, 'later');
    const index = git(wt.path, 'ls-files', '--stage');
    const head = git(repo, 'rev-parse', 'HEAD');
    const result = cli(
      '--json',
      'wave',
      '--target',
      'claude',
      '--auto-merge',
      '--cmd-override',
      `node -e "require('fs').writeFileSync('worker.txt','ran')"`,
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('uncommitted');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(wt.path, 'ls-files', '--stage')).toBe(index);
    expect(fs.existsSync(path.join(wt.path, 'worker.txt'))).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(kind === 'partial' ? 'later' : 'personal');
  });

  it.each(['L0', 'L1'] as const)('keeps uncommitted %s output for recovery', (rigor) => {
    create('unfinished', [], rigor);
    const result = cli(
      '--json',
      'wave',
      '--target',
      'claude',
      '--auto-merge',
      '--cmd-override',
      `node -e "require('fs').writeFileSync('value.txt','pending')"`,
    );
    expect(result.status).toBe(1);
    const task = getTaskById(db, 'unfinished')!;
    expect(task.status).toBe('in_progress');
    expect(git(task.worktreePath!, 'diff', '--cached')).toBe('');
    expect(fs.readFileSync(path.join(task.worktreePath!, 'value.txt'), 'utf8')).toBe('pending');
    expect(git(repo, 'show', 'HEAD:value.txt')).toBe('initial');
  });
  it('reports a partial merge failure and only advances children of merged branches', () => {
    create('A');
    create('B');
    create('child-A', ['A']);
    create('child-B', ['B']);
    const worker = path.join(root, 'worker.mjs');
    fs.writeFileSync(
      worker,
      [
        "import fs from 'node:fs';",
        "import {execFileSync} from 'node:child_process';",
        'const id = process.env.LATTICE_TASK_ID;',
        "fs.writeFileSync(id.startsWith('child-') ? 'child.txt' : 'value.txt', id + '\\n');",
        "execFileSync('git',['add',id.startsWith('child-')?'child.txt':'value.txt']);",
        "execFileSync('git',['commit','-m',id]);",
      ].join('\n'),
    );
    const result = cli(
      '--json',
      'wave',
      '--target',
      'claude',
      '--auto-merge',
      '--concurrency',
      '2',
      '--cmd-override',
      `node "${worker}"`,
    );
    const summary = JSON.parse(result.stdout) as WaveRunSummary;
    const report = summary.wavesExecuted[0]?.mergeReport;
    expect(report).toMatchObject({ mergedCount: 1, failedCount: 1 });
    const failed = report!.items.find((item) => item.status === 'conflict')!.taskId;
    const merged = report!.items.find((item) => item.status === 'merged')!.taskId;
    expect(result.status).toBe(1);
    expect(summary.stoppedReason).toBe('merge_failed');
    expect(getTaskById(db, 'child-' + failed)?.status).toBe('open');
    expect(getTaskById(db, 'child-' + merged)?.status).toBe('merged');
    expect(summary.remainingPending).toBe(1);
    const preview = cli('wave', 'plan');
    expect(preview.stdout).toContain('child-' + failed);
    expect(preview.stdout).toContain('lt merge-queue');
    const retry = cli('wave', '--dry-run', '--auto-merge', '--target', 'claude');
    expect(retry.stdout).toContain('lt merge-queue');
    expect(retry.stdout).not.toContain('Would claim');
  });

  it('keeps CLI, MCP and War Room readiness in sync before and after integration', async () => {
    const wt = branchWithEdit('parent');
    transitionTask(db, paths, config, wt.taskId, 'done', actor, 'architect');
    create('child', [wt.taskId]);
    const waiting = { awaitingMerge: ['parent'], waves: [], unscheduled: [{ id: 'child' }] };
    expect(JSON.parse(cli('--json', 'task', 'ready').stdout)).toEqual([]);
    expect(JSON.parse(cli('--json', 'wave', 'plan').stdout)).toMatchObject(waiting);
    const client = new Client({ name: 'merge-queue-test', version: '1.0.0' });
    const ui = await startWarRoomServer({ cwd: repo, port: 0 });
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [bin, '--cwd', repo, 'mcp'],
          env: { ...process.env } as Record<string, string>,
        }),
      );
      const waves = await client.callTool({ name: 'task', arguments: { action: 'waves' } });
      expect(waves.isError).toBeFalsy();
      expect(JSON.parse((waves.content as Array<{ text: string }>)[0]!.text)).toMatchObject(
        waiting,
      );
      const ready = await client.readResource({ uri: 'lattice://ready' });
      expect(JSON.parse(String(ready.contents[0]?.text))).toEqual([]);
      const snapshot = async () => (await fetch(ui.url + '/api/GetSnapshot')).json();
      expect(await snapshot()).toMatchObject({
        activeRepo: { wavePlan: waiting, status: { readyTasks: 0 } },
      });
      expect(runMergeQueue(db, paths, config).mergedCount).toBe(1);
      expect(await snapshot()).toMatchObject({ activeRepo: { status: { readyTasks: 1 } } });
      const tasks = await client.callTool({ name: 'task', arguments: { action: 'ready' } });
      expect(JSON.parse((tasks.content as Array<{ text: string }>)[0]!.text)).toMatchObject([
        { id: 'child' },
      ]);
      expect(JSON.parse(cli('--json', 'task', 'ready').stdout)).toMatchObject([{ id: 'child' }]);
    } finally {
      await client.close();
      await ui.close();
    }
  });

  it('does not merge into the current branch while claiming a different target', () => {
    git(repo, 'branch', 'release');
    branchWithEdit('topic');
    transitionTask(db, paths, config, 'topic', 'done', actor, 'architect');
    const before = git(repo, 'rev-parse', 'HEAD');
    const result = cli('merge-queue', '--target-branch', 'release');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/release.*main/);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(repo, 'rev-parse', 'release')).toBe(before);
    expect(getTaskById(db, 'topic')?.status).toBe('done');
  });

  it('keeps explicitly selected unfinished tasks out of the merge queue', () => {
    const wt = branchWithEdit('open-task');
    const report = runMergeQueue(db, paths, config, { taskIds: [wt.taskId] });
    expect(report.failedCount).toBe(1);
    expect(report.items[0]?.detail).toMatch(/open/);
    expect(fs.existsSync(wt.path)).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'value.txt'), 'utf8')).toBe('initial\n');
  });

  it('does not rebase a different branch checked out in the recorded worktree', () => {
    const wt = branchWithEdit('topic');
    transitionTask(db, paths, config, wt.taskId, 'done', actor, 'architect');
    git(wt.path, 'switch', '--quiet', '-c', 'unrelated');
    const before = git(repo, 'rev-parse', 'HEAD');
    const report = runMergeQueue(db, paths, config);
    expect(report.failedCount).toBe(1);
    expect(report.items[0]?.detail).toContain('unrelated');
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(wt.path, 'branch', '--show-current')).toBe('unrelated');
  });

  it.each([
    { requireCleanTree: true, cleanup: true, status: 'gate_failed' },
    { requireCleanTree: false, cleanup: true, status: 'error' },
    { requireCleanTree: false, cleanup: false, status: 'merged' },
  ])(
    'preserves integration edits with requireCleanTree=$requireCleanTree and cleanup=$cleanup',
    ({ requireCleanTree, cleanup, status }) => {
      const wt = branchWithEdit('topic', 'L1');
      transitionTask(db, paths, config, wt.taskId, 'done', actor, 'architect');
      const before = git(repo, 'rev-parse', 'HEAD');
      config.gates.requireCleanTree = requireCleanTree;
      config.gates.commands = [
        {
          name: 'generate',
          cmd: `node -e "require('node:fs').writeFileSync('generated.txt', 'keep me')"`,
          timeoutSec: 10,
          requiredFor: ['L1'],
        },
      ];
      const report = runMergeQueue(db, paths, config, { cleanup });
      expect(report.items[0]?.status).toBe(status);
      if (status !== 'merged') expect(report.items[0]?.detail).toContain('generated.txt');
      expect(getTaskById(db, wt.taskId)?.lastGatePassed).toBe(!requireCleanTree);
      const expectedHead = status === 'merged' ? git(wt.path, 'rev-parse', 'HEAD') : before;
      expect(git(repo, 'rev-parse', 'HEAD')).toBe(expectedHead);
      expect(fs.existsSync(path.join(repo, 'generated.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(wt.path, 'generated.txt'), 'utf8')).toBe('keep me');
      expect(git(wt.path, 'branch', '--show-current')).toBe(wt.branch);
    },
  );

  it('does not clean up a different branch checked out by a gate at the same commit', () => {
    const wt = branchWithEdit('topic', 'L1');
    transitionTask(db, paths, config, wt.taskId, 'done', actor, 'architect');
    const before = git(repo, 'rev-parse', 'HEAD');
    config.gates.commands = [
      { name: 'switch', cmd: 'git switch -c unrelated', requiredFor: ['L1'], timeoutSec: 10 },
    ];
    const report = runMergeQueue(db, paths, config);
    expect(report.items[0]?.detail).toContain('unrelated');
    expect(report.failedCount).toBe(1);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(wt.path, 'branch', '--show-current')).toBe('unrelated');
  });

  it('uses the same dirty-tree diagnostics with and without a conflict resolver', async () => {
    fs.mkdirSync(path.join(repo, 'dist'));
    fs.writeFileSync(path.join(repo, 'dist', 'bundle.js'), 'export {};');
    expect(() => runMergeQueue(db, paths, config)).toThrow(/\.gitignore/);
    await expect(runMergeQueueAsync(db, paths, config, { resolveWith: 'claude' })).rejects.toThrow(
      /\.gitignore/,
    );
  });

  it('reports the resolver failure and restores the feature worktree', async () => {
    const wt = branchWithEdit('topic');
    transitionTask(db, paths, config, wt.taskId, 'done', actor, 'architect');
    fs.writeFileSync(path.join(repo, 'value.txt'), 'main\n');
    git(repo, 'commit', '-am', 'upstream');
    const before = git(wt.path, 'rev-parse', 'HEAD');
    const report = await runMergeQueueAsync(db, paths, config, {
      resolveCommandOverride: 'node -e "process.exit(7)"',
    });
    expect(report.items[0]).toMatchObject({
      status: 'conflict',
      conflictResolved: false,
      conflictFiles: ['value.txt'],
    });
    expect(report.items[0]?.detail).toMatch(/exit.*7/);
    expect(git(wt.path, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(wt.path, 'branch', '--show-current')).toBe(wt.branch);
    expect(git(wt.path, 'status', '--porcelain')).toBe('');
  });
});
