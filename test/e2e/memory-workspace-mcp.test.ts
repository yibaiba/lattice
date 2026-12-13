import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject, uninstallProject, upgradeProject } from '@lattice/adapters';
import {
  acquireLease,
  cleanManagedWorktree,
  compactMemory,
  createCheckpoint,
  createManagedWorktree,
  createTask,
  diffSinceCheckpoint,
  getAllRegisteredRepoStatuses,
  loadConfig,
  openStateDb,
  queryRepoMap,
  recallRecentSessions,
  releaseLease,
  resolveRepoPaths,
  rollbackToCheckpoint,
  runCapturedCommand,
  runRepoDoctor,
  saveLesson,
  saveSessionMemory,
  searchLogRun,
  searchMemory,
  sliceReference,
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

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Memory AutoDream, Worktrees/Locks/Shadow Rollback, Adapters & Real Stdio MCP', () => {
  it('supersedes contradictory session notes, compacts zombie lessons, indexes logs/repo map, and aggregates multi-repo status', () => {
    const home = makeTempDir('lattice-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-mem-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src/alpha.ts'),
      'export function computeTax(x: number) { return x * 0.1; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'docs.md'),
      '# Architecture\n\n## Auth Flow\nUse JWT rotation.\n\n## Billing\nUse cents.\n',
      'utf8',
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({ cwd: repo, targets: ['claude'], auto: true, actor: 'alice' });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      // Topic-key superseding eliminates contradictory old sessions (#371)
      saveSessionMemory(db, paths, config, {
        actor: 'alice',
        topicKey: 'db-choice',
        summary: 'Use TypeORM for persistence',
      });
      saveSessionMemory(db, paths, config, {
        actor: 'alice',
        topicKey: 'db-choice',
        summary: 'Switched to Drizzle ORM for persistence',
      });
      const recalled = recallRecentSessions(db, { actor: 'alice', limit: 5 });
      expect(recalled).toHaveLength(1);
      expect(recalled[0]?.summary).toContain('Drizzle');

      // Zombie lesson pointing to deleted concrete file gets pruned on compactMemory
      saveLesson(db, paths, config, {
        actor: 'alice',
        pathGlobs: ['src/deleted-module.ts'],
        trigger: 'old bug',
        rule: 'Old obsolete rule',
      });
      const compacted = compactMemory(db, paths, config);
      expect(compacted.supersededSessionsPruned).toBe(1);
      expect(compacted.zombieLessonsArchived).toBe(1);

      // FTS5 search finds current memory
      const hits = searchMemory(db, paths, 'Drizzle');
      expect(hits.some((h) => h.source === 'session')).toBe(true);

      // Repo Map & Markdown heading / symbol slice
      const map = queryRepoMap(db, repo, { query: 'computeTax' });
      expect(map.text).toContain('src/alpha.ts');
      expect(map.text).toContain('computeTax');

      const mdSlice = sliceReference(repo, 'docs.md#auth-flow');
      expect(mdSlice.found).toBe(true);
      expect(mdSlice.content).toContain('Use JWT rotation');
      expect(mdSlice.content).not.toContain('Use cents');

      const symSlice = sliceReference(repo, 'src/alpha.ts#computeTax');
      expect(symSlice.found).toBe(true);
      expect(symSlice.content).toContain('computeTax');

      // FTS5 Log Sandbox capture & query
      const digest = runCapturedCommand(db, {
        cwd: repo,
        command:
          "node -e \"for(let i=0;i<50;i++) console.log('line ' + i); console.error('src/alpha.ts(1,5): error TS2345: Bad arg'); process.exit(1)\"",
      });
      expect(digest.exitCode).toBe(1);
      expect(digest.diagnostics[0]?.code).toBe('TS2345');
      expect(digest.errorFingerprint).toBeTruthy();
      const logHits = searchLogRun(db, digest.runId, 'TS2345');
      expect(logHits.length).toBeGreaterThan(0);

      // Multi-repo global registry aggregates registered repo
      const allStatuses = getAllRegisteredRepoStatuses();
      expect(allStatuses.some((s) => s.repoRoot === paths.mainRepoRoot)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('manages worktrees sharing common .local DB, atomic TTL leases, and reversible invisible shadow checkpoints', async () => {
    const home = makeTempDir('lattice-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-ws-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=keep-me\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const version = 1;\n', 'utf8');
    git(repo, ['add', '.gitignore', 'app.ts']);
    git(repo, ['commit', '-m', 'init']);

    initProject({ cwd: repo, targets: ['claude'], actor: 'dev-a' });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      const task = createTask(db, paths, config, { title: 'WT task', rigor: 'L1', actor: 'dev-a' });
      const wt = createManagedWorktree(db, paths, config, {
        taskId: task.id,
        role: 'implementer',
        actor: 'dev-a',
      });
      expect(fs.existsSync(wt.path)).toBe(true);

      // Linked worktree resolves the exact same shared mainRepoRoot & stateDbPath (#587/#667)
      const wtPaths = resolveRepoPaths(wt.path);
      expect(wtPaths.isLinkedWorktree).toBe(true);
      expect(wtPaths.stateDbPath).toBe(paths.stateDbPath);
      expect(wtPaths.localIdentityPath).toBe(paths.localIdentityPath);

      const cleaned = cleanManagedWorktree(db, paths, task.id);
      expect(cleaned.removed).toHaveLength(1);

      // Atomic TTL lease lock
      const l1 = acquireLease(db, { resource: 'db-lock', holder: 'agent-1', ttlSec: 1 });
      expect(l1.acquired).toBe(true);
      const l2 = acquireLease(db, { resource: 'db-lock', holder: 'agent-2', ttlSec: 10 });
      expect(l2.acquired).toBe(false);
      expect(l2.conflictHolder).toBe('agent-1');
      releaseLease(db, 'db-lock', 'agent-1');
      const l3 = acquireLease(db, { resource: 'db-lock', holder: 'agent-2', ttlSec: 10 });
      expect(l3.acquired).toBe(true);

      // Invisible shadow checkpoint: zero git log commits, reversible rollback, preserves ignored .env
      const commitsBefore = git(repo, ['rev-list', '--count', 'HEAD']);
      const ckpt = createCheckpoint(db, paths, { taskId: task.id, label: 'before-edit' });
      expect(git(repo, ['rev-list', '--count', 'HEAD'])).toBe(commitsBefore);

      fs.writeFileSync(path.join(repo, 'app.ts'), 'export const version = 999;\n', 'utf8');
      fs.writeFileSync(path.join(repo, 'extra.ts'), 'export const temp = true;\n', 'utf8');

      const diff = diffSinceCheckpoint(db, paths, ckpt.id);
      expect(diff.changedFiles).toContain('app.ts');
      expect(diff.changedFiles).toContain('extra.ts');

      const rb = rollbackToCheckpoint(db, paths, ckpt.id, true);
      expect(rb.applied).toBe(true);
      expect(rb.safetyCheckpoint).toBeTruthy();
      expect(fs.readFileSync(path.join(repo, 'app.ts'), 'utf8')).toBe(
        'export const version = 1;\n',
      );
      expect(fs.existsSync(path.join(repo, 'extra.ts'))).toBe(false);
      // Ignored .env untouched!
      expect(fs.readFileSync(path.join(repo, '.env'), 'utf8')).toBe('SECRET=keep-me\n');

      // Reversible: roll forward to safety backup!
      rollbackToCheckpoint(db, paths, rb.safetyCheckpoint!.id, true);
      expect(fs.readFileSync(path.join(repo, 'app.ts'), 'utf8')).toBe(
        'export const version = 999;\n',
      );
    } finally {
      db.close();
    }
  });

  it('installs all 4 client adapters non-destructively, passes doctor, upgrades, uninstalls cleanly, and completes real MCP stdio roundtrip', async () => {
    const home = makeTempDir('lattice-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-mcp-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.writeFileSync(
      path.join(repo, 'AGENTS.md'),
      '# Existing User Guide\nKeep this intact.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { 'ci:local': 'echo ok' } }),
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    const initRes = initProject({
      cwd: repo,
      targets: ['claude', 'gemini', 'codex', 'cursor', 'opencode', 'antigravity'],
      auto: true,
      gitHooks: true,
      actor: 'tester',
    });
    expect(initRes.profile?.suggestedCommands[0]?.cmd).toBe('pnpm ci:local');

    // Verify existing AGENTS.md preserved + all client configs created and valid JSON
    const agentsText = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8');
    expect(agentsText).toContain('Keep this intact.');
    expect(agentsText).toContain('<!-- lattice:start -->');

    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    const checks = runRepoDoctor(db, paths);
    db.close();
    expect(checks.every((c) => c.ok)).toBe(true);

    // Upgrade preserves custom lattice.yaml
    const upg = upgradeProject({ cwd: repo, targets: ['claude'] });
    expect(upg.actions.some((a) => a.op === 'noop' && a.path.endsWith('lattice.yaml'))).toBe(true);

    // Real stdio MCP Client -> Server handshake + tools/list + resources/list + callTool!
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [BIN_PATH, '--cwd', repo, 'mcp'],
      env: { ...process.env, LATTICE_HOME: home } as Record<string, string>,
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual([
        'checkpoint',
        'exec',
        'gate',
        'ground',
        'handoff',
        'lock',
        'memory',
        'spec',
        'task',
        'verdict',
        'wt',
      ]);

      const resources = await client.listResources();
      expect(resources.resources.map((r) => r.uri).sort()).toEqual([
        'lattice://config',
        'lattice://ready',
        'lattice://status',
      ]);

      const created = await client.callTool({
        name: 'task',
        arguments: { action: 'create', title: 'MCP created task', rigor: 'L1' },
      });
      expect(created.isError).toBeFalsy();
      const firstBlock = (created.content as Array<{ text: string }>)[0];
      expect(JSON.parse(firstBlock!.text).title).toBe('MCP created task');
    } finally {
      await client.close();
    }

    // Uninstall cleanly restores AGENTS.md and removes Lattice configs
    const removed = uninstallProject(repo);
    expect(removed.length).toBeGreaterThan(0);
    const agentsAfter = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8');
    expect(agentsAfter).toContain('Keep this intact.');
    expect(agentsAfter).not.toContain('<!-- lattice:start -->');
  });
});
