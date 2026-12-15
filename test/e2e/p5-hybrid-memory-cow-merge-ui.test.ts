import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  buildTaskExplainBrief,
  claimTask,
  createManagedWorktree,
  createTask,
  getHeadSha,
  getWorkerLogPath,
  loadConfig,
  openStateDb,
  recordUsageTelemetry,
  resolveRepoPaths,
  runDeterministicGate,
  runLlmAutoDream,
  runMergeQueueAsync,
  runTargetedMutationProbe,
  saveConfig,
  saveLesson,
  saveSessionMemory,
  searchMemoryHybrid,
  submitTask,
} from '@lattice/core';
import { startWarRoomServer } from '@lattice/ui';

const tempDirs: string[] = [];
const activeServers: Array<{ close: () => Promise<void> | void }> = [];

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Tester',
  GIT_AUTHOR_EMAIL: 'tester@example.com',
  GIT_COMMITTER_NAME: 'Tester',
  GIT_COMMITTER_EMAIL: 'tester@example.com',
};

function makeTempRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env: GIT_ENV });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src/math.mjs'),
    'export function add(a, b) {\n  return a + b;\n}\n',
    'utf8',
  );
  execFileSync('git', ['add', '.'], { cwd: dir, env: GIT_ENV });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env: GIT_ENV });
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop()!;
    await s.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('P5: Hybrid Vector RRF Memory, Worktree Mutation Sandbox, Smart Merge Queue & War Room v2', () => {
  it('fuses pure-JS Float32Array vector similarity with FTS5 via RRF, fails open offline, and supports optional LLM AutoDream', async () => {
    const repo = makeTempRepo('lattice-p5-vec-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'alice', targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);

    // Deterministic mock local Ollama embedding server mapping semantic concepts onto orthogonal axes
    const mockEmbedServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { prompt?: string };
        const txt = (body.prompt ?? '').toLowerCase();
        // Concept 1: hydration / blank screen -> [1, 0, 0]
        // Concept 2: database pool / connection -> [0, 1, 0]
        // Other -> [0, 0, 1]
        const vec =
          txt.includes('hydration') || txt.includes('白屏') || txt.includes('ssr')
            ? [0.99, 0.05, 0.01]
            : txt.includes('pool') || txt.includes('database')
              ? [0.05, 0.99, 0.01]
              : [0.01, 0.05, 0.99];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embedding: vec }));
      });
    });
    await new Promise<void>((resolve) => mockEmbedServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (mockEmbedServer.address() as AddressInfo).port;
    activeServers.push({
      close: () => new Promise<void>((r) => mockEmbedServer.close(() => r())),
    });

    config.memory.embedding = {
      enabled: true,
      provider: 'ollama',
      endpoint: `http://127.0.0.1:${port}/api/embeddings`,
      model: 'mock-embed-v1',
      timeoutMs: 2000,
    };
    saveConfig(paths, config);

    const db = openStateDb(paths.stateDbPath);
    try {
      const l1 = saveLesson(db, paths, config, {
        actor: 'alice',
        trigger: 'Next.js SSR hydration mismatch on date formatting',
        rule: 'Always format locale timestamps inside useEffect or UTC ISO strings',
        fixPattern: 'Use toISOString() during SSR render',
      });
      saveSessionMemory(db, paths, config, {
        actor: 'alice',
        summary: 'Tuned postgres connection pool max size to 20',
      });

      // Zero lexical overlap query ("首屏白屏") recalls English SSR hydration lesson via vector RRF!
      const hits = await searchMemoryHybrid(db, paths, '首屏白屏', 5, config);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]!.id).toBe(l1.id);
      expect(hits[0]!.matchMode).toBe('vector');

      // Fail-open when embedding endpoint is unreachable
      const offlineCfg = {
        ...config,
        memory: {
          ...config.memory,
          embedding: {
            ...config.memory.embedding,
            endpoint: 'http://127.0.0.1:1/dead',
            timeoutMs: 300,
          },
        },
      };
      const fallbackHits = await searchMemoryHybrid(db, paths, 'hydration', 5, offlineCfg);
      expect(fallbackHits.some((h) => h.id === l1.id)).toBe(true);

      // Optional LLM AutoDream synthesis
      const dreamScript = path.join(repo, '.lattice/.local/mock-dream.mjs');
      fs.mkdirSync(path.dirname(dreamScript), { recursive: true });
      fs.writeFileSync(
        dreamScript,
        `console.log(JSON.stringify({
  newFacts: [{ topicKey: 'ssr.policy', value: 'Use UTC ISO timestamps in SSR components' }],
  mergeLessons: [],
  deprecateSessionIds: []
}));`,
        'utf8',
      );
      const dreamRep = runLlmAutoDream(db, paths, config, {
        actor: 'alice',
        commandOverride: `node "${dreamScript}"`,
      });
      expect(dreamRep.factsUpserted).toBe(1);
    } finally {
      db.close();
    }
  });

  it('runs mutation probe in fast detached-worktree sandbox without mutating main staging index', () => {
    const repo = makeTempRepo('lattice-p5-mut-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'alice', targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      const baseSha = getHeadSha(repo);
      fs.writeFileSync(
        path.join(repo, 'src/check.mjs'),
        'export function isAdult(age) {\n  if (age >= 18) {\n    return true;\n  }\n  return false;\n}\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(repo, 'src/check.test.mjs'),
        [
          "import assert from 'node:assert/strict';",
          "import { isAdult } from './check.mjs';",
          'assert.equal(isAdult(18), true);',
          'assert.equal(isAdult(17), false);',
        ].join('\n') + '\n',
        'utf8',
      );
      execFileSync('git', ['add', 'src/check.mjs', 'src/check.test.mjs'], {
        cwd: repo,
        env: GIT_ENV,
      });
      execFileSync('git', ['commit', '-m', 'add check + test'], { cwd: repo, env: GIT_ENV });

      const rep = runTargetedMutationProbe(db, paths, config, {
        baseRef: baseSha,
        testCommand: 'node src/check.test.mjs',
        sandboxStrategy: 'worktree',
      });

      expect(rep.sandboxStrategy).toBe('worktree');
      expect(rep.passed).toBe(true);
      expect(rep.killedCount).toBeGreaterThanOrEqual(2);
      expect(rep.killScore).toBe(100);
      // Verify temporary worktree was completely removed
      const wtList = execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' });
      expect(wtList.trim().split(/\r?\n/)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('auto-resolves rebase conflicts in Smart Merge Queue, generates audit trailers, and serves War Room v2 diff/stream/cost APIs', async () => {
    const repo = makeTempRepo('lattice-p5-merge-ui-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'alice', targets: ['claude'] });
    execFileSync('git', ['add', '.'], { cwd: repo, env: GIT_ENV });
    execFileSync('git', ['commit', '-m', 'chore: init lattice'], { cwd: repo, env: GIT_ENV });

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      const task = createTask(db, paths, config, {
        id: 'T-CONFLICT',
        title: 'Update shared math helper',
        rigor: 'L1',
        allow: ['src/**'],
        actor: 'alice',
      });
      const wt = createManagedWorktree(db, paths, config, {
        taskId: task.id,
        role: 'implementer',
        actor: 'alice',
        branch: 'feat/T-CONFLICT',
      });
      claimTask(db, paths, config, {
        taskId: task.id,
        actor: 'alice',
        modelFamily: 'claude',
        branch: wt.branch,
        worktreePath: wt.path,
        baseSha: getHeadSha(wt.path),
      });

      // Branch edit in worktree
      fs.writeFileSync(
        path.join(wt.path, 'src/math.mjs'),
        'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n',
        'utf8',
      );
      execFileSync('git', ['add', 'src/math.mjs'], { cwd: wt.path, env: GIT_ENV });
      execFileSync('git', ['commit', '-m', 'feat: coerce numbers in add'], {
        cwd: wt.path,
        env: GIT_ENV,
      });

      // Pass gate & submit inside worktree
      const wtControlPaths = {
        ...resolveRepoPaths(wt.path),
        latticeDir: paths.latticeDir,
        specsDir: paths.specsDir,
        changesDir: paths.changesDir,
        streamPath: paths.streamPath,
        stateDbPath: paths.stateDbPath,
        localDir: paths.localDir,
        localIdentityPath: paths.localIdentityPath,
      };
      const gateRep = runDeterministicGate(db, wtControlPaths, config, {
        taskId: task.id,
        actor: 'alice',
      });
      expect(gateRep.passed).toBe(true);
      submitTask(db, wtControlPaths, config, { taskId: task.id, actor: 'alice' });

      // Record usage telemetry & worker log for War Room v2 verification
      recordUsageTelemetry(db, {
        taskId: task.id,
        actor: 'alice',
        target: 'claude',
        modelFamily: 'claude',
        phase: 'implement',
        usage: { inputTokens: 1500, outputTokens: 450, costUsd: 0.025 },
        durationMs: 1200,
      });
      const wLogPath = getWorkerLogPath(paths, task.id);
      fs.mkdirSync(path.dirname(wLogPath), { recursive: true });
      fs.writeFileSync(wLogPath, '[worker] implemented src/math.mjs cleanly\n', 'utf8');

      // Audit trailers check
      const brief = buildTaskExplainBrief(db, wtControlPaths, config, task.id);
      expect(brief.auditTrailers.some((t) => t === 'Lattice-Task: T-CONFLICT')).toBe(true);
      expect(brief.auditTrailers.some((t) => t.startsWith('Lattice-Gate:'))).toBe(true);

      // Start War Room v2 BEFORE merging (so diff against baseSha is non-empty!)
      const ui = await startWarRoomServer({ cwd: repo, port: 0 });
      activeServers.push(ui);

      const diffRes = await fetch(
        `${ui.url}/api/GetTaskDiff?repo=${encodeURIComponent(repo)}&taskId=${encodeURIComponent(task.id)}`,
      );
      const diffJson = (await diffRes.json()) as {
        files: Array<{ file: string; lines: Array<{ kind: string; text: string }> }>;
      };
      expect(diffRes.status).toBe(200);
      expect(diffJson.files.some((f) => f.file === 'src/math.mjs')).toBe(true);

      const detailRes = await fetch(
        `${ui.url}/api/GetTaskDetail?repo=${encodeURIComponent(repo)}&taskId=${encodeURIComponent(task.id)}`,
      );
      const detailJson = (await detailRes.json()) as {
        cost: { inputTokens: number; totalCostUsd: number };
        hasWorkerLog: boolean;
      };
      expect(detailJson.cost.inputTokens).toBe(1500);
      expect(detailJson.cost.totalCostUsd).toBeCloseTo(0.025, 4);
      expect(detailJson.hasWorkerLog).toBe(true);

      // Conflicting commit on main!
      fs.writeFileSync(
        path.join(repo, 'src/math.mjs'),
        'export function add(a, b) {\n  // upstream comment\n  return a + b;\n}\n',
        'utf8',
      );
      execFileSync('git', ['add', 'src/math.mjs'], { cwd: repo, env: GIT_ENV });
      execFileSync('git', ['commit', '-m', 'chore: upstream edit on main'], {
        cwd: repo,
        env: GIT_ENV,
      });

      // Mock conflict resolver that merges both changes cleanly with zero markers
      const resolverScript = path.join(repo, '.lattice/.local/mock-resolver.mjs');
      fs.writeFileSync(
        resolverScript,
        `import fs from 'node:fs';
fs.writeFileSync('src/math.mjs', 'export function add(a, b) {\\n  // upstream comment\\n  return Number(a) + Number(b);\\n}\\n', 'utf8');
import {execFileSync} from 'node:child_process';execFileSync('git',['add','src/math.mjs']);
`,
        'utf8',
      );

      const mq = await runMergeQueueAsync(db, paths, config, {
        taskIds: [task.id],
        resolveWith: 'claude',
        resolveCommandOverride: `node "${resolverScript}"`,
      });
      expect(mq.mergedCount).toBe(1);
      expect(mq.items[0]!.conflictResolved).toBe(true);
      const finalMath = fs.readFileSync(path.join(repo, 'src/math.mjs'), 'utf8');
      expect(finalMath).toContain('// upstream comment');
      expect(finalMath).toContain('Number(a) + Number(b)');
    } finally {
      db.close();
    }
  });
});
