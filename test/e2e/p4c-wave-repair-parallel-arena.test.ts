import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  createTask,
  getModelTelemetryStats,
  getTaskCostSummary,
  getWorkerLogPath,
  loadConfig,
  openStateDb,
  parseRelayUsage,
  resolveRepoPaths,
  runExecutionWave,
  runModelArenaAsync,
} from '@lattice/core';

const tempDirs: string[] = [];

function makeTempRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Tester',
    GIT_AUTHOR_EMAIL: 'tester@example.com',
    GIT_COMMITTER_NAME: 'Tester',
    GIT_COMMITTER_EMAIL: 'tester@example.com',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/base.ts'), 'export const base = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, env });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('P4-C: Wave Self-Healing Repair Loop, Parallel Arena & Usage Cost Telemetry', () => {
  it('auto-repairs a gate_failed wave worker using repair feedback, streams worker logs, and merges cleanly', async () => {
    const repo = makeTempRepo('lattice-p4c-repair-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'alice', targets: ['claude'] });
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.com',
      GIT_COMMITTER_NAME: 'Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.com',
    };
    execFileSync('git', ['add', '.'], { cwd: repo, env: gitEnv });
    execFileSync('git', ['commit', '-m', 'chore: init lattice'], { cwd: repo, env: gitEnv });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      const task = createTask(db, paths, config, {
        id: 'T-REPAIR',
        title: 'Add feature module with clean implementation',
        rigor: 'L1',
        allow: ['src/**'],
        strictBoundary: true,
        steps: [{ id: 'S1', title: 'Implement src/feat.ts' }],
        actor: 'alice',
      });

      // Mock implementer script:
      // - Attempt 1 (no Repair Feedback in prompt): writes a lazy `// ... existing code` stub (fails gate!)
      // - Attempt 2 (sees `[Repair Feedback` in prompt): replaces stub with real code and commits + emits usage JSON
      const workerScript = path.join(repo, '.lattice/.local/mock-repair-worker.mjs');
      fs.mkdirSync(path.dirname(workerScript), { recursive: true });
      fs.writeFileSync(
        workerScript,
        `import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const prompt = process.env.LATTICE_RELAY_PROMPT || '';
const env = { ...process.env, GIT_AUTHOR_NAME: 'Bot', GIT_AUTHOR_EMAIL: 'bot@example.com', GIT_COMMITTER_NAME: 'Bot', GIT_COMMITTER_EMAIL: 'bot@example.com' };
if (!prompt.includes('[Repair Feedback')) {
  fs.writeFileSync('src/feat.ts', 'export function feat() {\\n  // ... existing code\\n  return 1;\\n}\\n', 'utf8');
  execFileSync('git', ['add', 'src/feat.ts'], { env });
  execFileSync('git', ['commit', '-m', 'attempt 1 stub'], { env });
  console.log(JSON.stringify({ usage: { input_tokens: 500, output_tokens: 150, total_cost_usd: 0.004 } }));
} else {
  fs.writeFileSync('src/feat.ts', 'export function feat(x: number): number {\\n  return x * 2;\\n}\\n', 'utf8');
  execFileSync('git', ['add', 'src/feat.ts'], { env });
  execFileSync('git', ['commit', '-m', 'attempt 2 clean fix'], { env });
  console.log(JSON.stringify({ usage: { input_tokens: 700, output_tokens: 200, total_cost_usd: 0.006 } }));
}
`,
        'utf8',
      );

      const events: string[] = [];
      const summary = await runExecutionWave(db, paths, config, {
        target: 'claude',
        maxRepairRounds: 2,
        autoMerge: true,
        commandOverride: `node "${workerScript}"`,
        onWorkerEvent: (e) => events.push(`${e.phase}:${e.attempt}`),
      });

      expect(summary.wavesExecuted).toHaveLength(1);
      const outcome = summary.wavesExecuted[0]!.outcomes[0]!;
      expect(outcome.taskId).toBe(task.id);
      expect(outcome.status).toBe('completed');
      expect(outcome.repairAttempts).toBe(1);
      expect(outcome.inputTokens).toBe(1200);
      expect(outcome.outputTokens).toBe(350);
      expect(outcome.costUsd).toBeCloseTo(0.01, 4);
      expect(events).toContain('gate_failed:0');
      expect(events).toContain('repair_started:1');
      expect(events).toContain('completed:1');

      // Worker stream log exists and captured repair banner
      const logFile = getWorkerLogPath(paths, task.id);
      expect(fs.existsSync(logFile)).toBe(true);
      expect(fs.readFileSync(logFile, 'utf8')).toContain('Repair Round 1/2');

      // Merged cleanly onto main
      expect(summary.wavesExecuted[0]!.mergeReport?.mergedCount).toBe(1);
      expect(fs.readFileSync(path.join(repo, 'src/feat.ts'), 'utf8')).toContain('return x * 2');

      // Usage telemetry persisted and aggregated per task & per model family
      const taskCost = getTaskCostSummary(db, task.id);
      expect(taskCost.runs).toBe(2);
      expect(taskCost.inputTokens).toBe(1200);
      expect(taskCost.totalCostUsd).toBeCloseTo(0.01, 4);

      const modelStats = getModelTelemetryStats(db);
      const claudeStat = modelStats.find((m) => m.modelFamily === 'claude');
      expect(claudeStat?.inputTokens).toBe(1200);
      expect(claudeStat?.totalCostUsd).toBeCloseTo(0.01, 4);
    } finally {
      db.close();
    }
  });

  it('runs multi-model Arena candidates concurrently and records cost/token scoreboard', async () => {
    const repo = makeTempRepo('lattice-p4c-arena-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'alice', targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      const task = createTask(db, paths, config, {
        id: 'T-ARENA',
        title: 'Race two models concurrently',
        rigor: 'L1',
        allow: ['src/**'],
        actor: 'alice',
      });

      const slowScript = path.join(repo, '.lattice/.local/mock-arena-cand.mjs');
      fs.mkdirSync(path.dirname(slowScript), { recursive: true });
      fs.writeFileSync(
        slowScript,
        `import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const label = process.argv[2] || 'a';
await new Promise((r) => setTimeout(r, 400));
const env = { ...process.env, GIT_AUTHOR_NAME: 'Bot', GIT_AUTHOR_EMAIL: 'bot@example.com', GIT_COMMITTER_NAME: 'Bot', GIT_COMMITTER_EMAIL: 'bot@example.com' };
fs.writeFileSync('src/arena.ts', \`export const winner = '\${label}';\\n\`, 'utf8');
execFileSync('git', ['add', 'src/arena.ts'], { env });
execFileSync('git', ['commit', '-m', 'arena ' + label], { env });
console.log(\`tokens: 800 in / 200 out cost: $0.012\`);
`,
        'utf8',
      );

      expect(parseRelayUsage('tokens: 800 in / 200 out cost: $0.012')).toEqual({
        inputTokens: 800,
        outputTokens: 200,
        costUsd: 0.012,
      });

      const t0 = Date.now();
      const report = await runModelArenaAsync(db, paths, config, {
        taskId: task.id,
        concurrency: 2,
        candidates: [
          { name: 'claude-fast', target: 'claude', commandOverride: `node "${slowScript}" claude` },
          { name: 'codex-fast', target: 'codex', commandOverride: `node "${slowScript}" codex` },
        ],
      });
      const elapsed = Date.now() - t0;

      expect(report.candidates).toHaveLength(2);
      expect(report.winner).not.toBeNull();
      expect(report.candidates[0]!.inputTokens).toBe(800);
      expect(report.candidates[0]!.costUsd).toBeCloseTo(0.012, 4);
      // Both 400ms tasks ran in parallel (well under serial ~1400ms+ overhead)
      expect(elapsed).toBeLessThan(3500);
    } finally {
      db.close();
    }
  });
});
