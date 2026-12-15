import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { initProject } from '@lattice/adapters';
import { seedEvents } from './replay-bench.mjs';
import {
  openStateDb,
  appendEvent,
  eventTransaction,
  claimTask,
  listStaleClaims,
  resolveRepoPaths,
  loadConfig,
  saveConfig,
} from '@lattice/core';
import { runHookFast } from '@lattice/core/hook-fast';
const seed = 20261215;
const activeBench = process.argv[2] === '--active';
const report = {
  seed,
  sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 10000 }).trim(),
  node: process.version,
  os: [os.platform(), os.release(), os.arch()],
  cpu: os.cpus()[0].model,
  cores: os.cpus().length,
  memory: os.totalmem(),
  metrics: {},
  workload: activeBench
    ? { gitFiles: 1, tasks: 10000, initialClaims: 1000 }
    : {
        gitFiles: 10000,
        tasks: 10000,
        sessions: 10000,
        stateEvents: 80000,
        logLines: 100000,
      },
  dirty: !!execFileSync('git', ['status', '--porcelain'], {
    encoding: 'utf8',
    timeout: 10000,
  }).trim(),
};
const self = fileURLToPath(import.meta.url);
const cli = path.resolve('packages/cli/dist/bin.js');
const input = JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'f0.txt' } });
const now = () => performance.now();
const measure = (fn) => {
  const t = now();
  fn();
  return now() - t;
};
const samples = (n, fn) => Array.from({ length: n }, () => measure(fn));
function metric(key, ms, details = {}) {
  const sorted = ms.toSorted((a, b) => a - b);
  const q = (p) => sorted[Math.ceil(ms.length * p) - 1];
  const avg = ms.reduce((a, b) => a + b, 0) / ms.length;
  report.metrics[key] = {
    samples: ms.length,
    meanMs: avg,
    p50: q(0.5),
    p95: q(0.95),
    p99: q(0.99),
    opsPerSecond: 1000 / avg,
    rawMs: ms,
    ...details,
  };
  if (details.passes) {
    for (const [i, pass] of details.passes.entries())
      console.error(
        key,
        'round',
        i + 1,
        'wall/CPU ms',
        pass.wallMs.toFixed(2),
        pass.cpuMs.toFixed(2),
      );
    return;
  }
  console.error(key, 'P50/P95/P99 ms', ...[q(0.5), q(0.95), q(0.99)].map((x) => x.toFixed(2)));
}
function contention(dbPath) {
  const db = openStateDb(dbPath);
  const waits = [];
  const durations = samples(25, () => {
    waits.push(measure(() => db.exec('BEGIN IMMEDIATE')));
    db.prepare('INSERT OR REPLACE INTO runtime_counters(scope_key,updated_at) VALUES(?,?)').run(
      'bench-' + process.pid,
      new Date().toISOString(),
    );
    db.exec('COMMIT');
  });
  db.close();
  console.log(JSON.stringify({ waits, durations }));
}
async function parallel(width, fn) {
  const t = now();
  const values = await Promise.all(Array.from({ length: width }, fn));
  return { values, wall: now() - t };
}
function assertDecision(stdout, expected) {
  assert.equal(JSON.parse(stdout).hookSpecificOutput?.permissionDecision, expected);
}
function coldHooks(cwd, expected) {
  return samples(100, () => {
    const stdout = execFileSync(
      process.execPath,
      [cli, 'hook', 'pre_tool', '--client', 'claude', '--cwd', cwd],
      { input, timeout: 15000, encoding: 'utf8' },
    );
    assertDecision(stdout, expected);
  });
}
async function concurrent(paths) {
  const run = promisify(execFile);
  for (const n of [1, 4, 8, 16]) {
    const jobs = await parallel(n, async () =>
      JSON.parse(
        (await run(process.execPath, [self, 'writer', paths.stateDbPath], { timeout: 60000 }))
          .stdout,
      ),
    );
    metric(
      'lock-' + n,
      jobs.values.flatMap((v) => v.waits),
    );
    metric(
      'write-' + n,
      jobs.values.flatMap((v) => v.durations),
    );
    report.metrics['write-' + n].wallOpsPerSecond = (n * 25 * 1000) / jobs.wall;
    const calls = [];
    const start = now();
    while (calls.length < 100) {
      const hooks = await parallel(n, async () => {
        const t = now();
        const child = run(
          process.execPath,
          [cli, 'hook', 'pre_tool', '--client', 'claude', '--cwd', paths.mainRepoRoot],
          { timeout: 60000 },
        );
        child.child.stdin.end(input);
        assertDecision((await child).stdout, 'allow');
        return now() - t;
      });
      calls.push(...hooks.values);
    }
    metric('hook-concurrent-' + n, calls);
    report.metrics['hook-concurrent-' + n].wallOpsPerSecond =
      (1000 * calls.length) / (now() - start);
  }
}
function startupControls() {
  const probe = fileURLToPath(new URL('./hook-load-bench.mjs', import.meta.url));
  const empty = [];
  const imports = [];
  const options = { timeout: 15000, encoding: 'utf8' };
  for (let i = 0; i < 50; i++) {
    empty.push(measure(() => execFileSync(process.execPath, ['-e', ''], options)));
    const ms = JSON.parse(execFileSync(process.execPath, [probe], options));
    assert.ok(Number.isFinite(ms) && ms > 0);
    imports.push(ms);
  }
  metric('startup-empty-node', empty);
  metric('startup-bundle-import', imports);
}

function hookLatency(cwd) {
  metric(
    'hook-warm',
    samples(100, () => {
      const result = runHookFast({ cwd, event: 'pre_tool', client: 'claude', stdinText: input });
      assertDecision(result.stdout, 'allow');
    }),
  );
  metric('hook-cold', coldHooks(cwd, 'allow'));
  startupControls();
}
function activeTasks(paths, db) {
  const { initialClaims } = report.workload;
  const config = loadConfig(paths);
  const { streamPath, worktreeRoot } = paths;
  const claimExpiresAt = new Date(
    Date.now() + config.budget.defaultClaimTtlSec * 1000,
  ).toISOString();
  eventTransaction(db, { streamPath, syncMode: config.syncMode }, () => {
    for (let i = 0; i < initialClaims; i++) {
      appendEvent(db, streamPath, config.syncMode, {
        type: 'task.claimed',
        taskId: 'T' + i,
        actor: i === 0 ? 'bench' : 'worker-' + i,
        payload: { claimExpiresAt, branch: 'feature-' + i },
      });
    }
  });
  hookLatency(worktreeRoot);
  const expected = report.metrics['hook-warm'].samples + report.metrics['hook-cold'].samples;
  assert.equal(
    db.prepare("SELECT COUNT(*) n FROM hook_events WHERE task_id='T0' AND decision='allow'").get()
      .n,
    expected,
  );
  assert.equal(
    db.prepare("SELECT value_int FROM runtime_counters WHERE scope_key='budget:T0'").get()
      .value_int,
    expected,
  );
  metric(
    'stale-scan',
    samples(100, () => assert.equal(listStaleClaims(db).length, 0)),
  );
  let next = initialClaims;
  metric(
    'claim',
    samples(100, () => {
      const taskId = 'T' + next++;
      const { task } = claimTask(db, paths, config, { taskId, actor: 'worker-' + taskId });
      assert.equal(task.status, 'in_progress');
    }),
  );
}

async function history(paths, db, git) {
  const cwd = paths.worktreeRoot;
  const root = path.dirname(cwd);
  db.exec(`WITH RECURSIVE lines(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM lines WHERE i<100000)
    INSERT INTO log_lines_fts(run_id,line_no,text) SELECT 'run-'||(i/100),i,'asset line'||i FROM lines`);
  metric(
    'log-search-100000',
    samples(100, () =>
      assert.ok(
        db.prepare('SELECT run_id FROM log_lines_fts WHERE log_lines_fts MATCH ?').get('line45678'),
      ),
    ),
  );

  metric(
    'status',
    samples(10, () => git('status', '--short')),
  );
  const wt = path.join(root, 'wt');
  metric('worktree', [measure(() => git('worktree', 'add', '--quiet', '--detach', wt))]);
  hookLatency(cwd);
  await concurrent(paths);
  // Exercise full YAML parsing, glob matching and a real deny decision as well.
  const config = loadConfig(paths);
  config.gates.forbiddenPaths.push('**/f[0-9].txt');
  saveConfig(paths, config);
  metric('hook-custom-deny', coldHooks(cwd, 'deny'));
}
async function bench(root) {
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  process.env.LATTICE_HOME = path.join(root, 'home');
  const git = (...args) => execFileSync('git', args, { cwd, timeout: 60000 });
  git('init', '-b', 'main');
  for (let i = 0; i < report.workload.gitFiles; i++)
    fs.writeFileSync(path.join(cwd, 'f' + i + '.txt'), String(i));
  git('add', '.');
  git('-c', 'user.name=bench', '-c', 'user.email=bench@example.org', 'commit', '-qm', 'base');
  initProject({ cwd, actor: 'bench', targets: ['claude'], syncMode: 'git' });
  const paths = resolveRepoPaths(cwd);
  const db = openStateDb(paths.stateDbPath);
  try {
    seedEvents(db, paths.streamPath, { seed, activeBench, samples, metric });
    if (activeBench) activeTasks(paths, db);
    else await history(paths, db, git);
    const count = db.prepare('SELECT COUNT(*) AS n FROM hook_events').get().n;
    const expected = Object.entries(report.metrics)
      .filter(([name]) => name.startsWith('hook-'))
      .reduce((sum, [, m]) => sum + m.samples, 0);
    assert.equal(count, expected, 'Every hook must leave a real decision');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    report.dbBytes = fs.statSync(paths.stateDbPath).size;
    report.streamBytes = fs.statSync(paths.streamPath).size;
    report.failedHookCalls = expected - count;
    report.peakRssKiB = process.resourceUsage().maxRSS;
  } finally {
    db.close();
  }
}
if (process.argv[2] === 'writer') contention(process.argv[3]);
else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-perf-'));
  try {
    await bench(root);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
