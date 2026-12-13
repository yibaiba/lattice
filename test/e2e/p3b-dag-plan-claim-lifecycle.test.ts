import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  claimTask,
  computeExecutionWaves,
  createTask,
  getTaskById,
  heartbeatTask,
  listAllTasks,
  listStaleClaims,
  loadConfig,
  openStateDb,
  reapStaleClaims,
  recordVerdict,
  releaseTask,
  repairRepoDoctor,
  resolveRepoPaths,
  syncChangeSpec,
  transitionTask,
} from '@lattice/core';
import { startWarRoomServer } from '@lattice/ui';

const tempDirs: string[] = [];
const BIN_PATH = path.resolve(import.meta.dirname, '../../packages/cli/dist/bin.js');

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
  fs.writeFileSync(path.join(dir, 'src/index.ts'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, env });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('P3-B: DAG Cycle Validation, Declarative Plan Apply, Conflict Waves & Claim Lifecycle', () => {
  it('blocks circular dependencies in createTask, syncChangeSpec, and lt plan apply', () => {
    const repo = makeTempRepo('lattice-p3b-cycles-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'arch', targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      // Self-dependency blocked immediately
      expect(() =>
        createTask(db, paths, config, {
          id: 'SELF',
          title: 'Self loop',
          dependsOn: ['SELF'],
          actor: 'arch',
        }),
      ).toThrow(/Circular dependency/);

      // Two-node cycle blocked on second creation
      createTask(db, paths, config, {
        id: 'A',
        title: 'Task A',
        rigor: 'L1',
        dependsOn: ['B'],
        actor: 'arch',
      });
      expect(() =>
        createTask(db, paths, config, {
          id: 'B',
          title: 'Task B',
          rigor: 'L1',
          dependsOn: ['A'],
          actor: 'arch',
        }),
      ).toThrow(/Circular dependency/);

      // Valid non-cyclic B succeeds, then tampering B's spec to depend on A is rejected by syncChangeSpec
      createTask(db, paths, config, {
        id: 'B',
        title: 'Task B',
        rigor: 'L1',
        actor: 'arch',
      });
      const bSpecPath = path.join(paths.changesDir, 'B.md');
      const raw = fs.readFileSync(bSpecPath, 'utf8');
      fs.writeFileSync(bSpecPath, raw.replace('dependsOn: []', 'dependsOn:\n  - A'), 'utf8');
      expect(() =>
        syncChangeSpec(db, paths, config, { taskId: 'B', actor: 'arch', role: 'architect' }),
      ).toThrow(/Circular dependency/);
    } finally {
      db.close();
    }

    // Cyclic YAML plan rejected atomically via CLI without creating partial tasks
    const badPlanPath = path.join(repo, 'bad-plan.yaml');
    fs.writeFileSync(
      badPlanPath,
      [
        'name: broken-cycle',
        'tasks:',
        '  - id: P1',
        '    title: First',
        '    dependsOn: [P2]',
        '  - id: P2',
        '    title: Second',
        '    dependsOn: [P1]',
      ].join('\n'),
      'utf8',
    );
    expect(() =>
      execFileSync(process.execPath, [BIN_PATH, '--cwd', repo, 'plan', 'apply', badPlanPath], {
        encoding: 'utf8',
        stdio: 'pipe',
      }),
    ).toThrow();
  });

  it('applies a YAML DAG plan via CLI and splits file-overlapping tasks into separate waves', () => {
    const repo = makeTempRepo('lattice-p3b-plan-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'arch', targets: ['claude'] });

    const planPath = path.join(repo, 'feature-plan.yaml');
    fs.writeFileSync(
      planPath,
      [
        'name: auth-and-billing',
        'defaultRigor: L1',
        'tasks:',
        '  - id: T-AUTH-1',
        '    title: Implement JWT signer',
        '    allow: ["src/auth/**"]',
        '    steps: ["Add signer"]',
        '  - id: T-AUTH-2',
        '    title: Implement OAuth callback (overlaps src/auth/**)',
        '    allow: ["src/auth/oauth.ts"]',
        '    steps: ["Add callback"]',
        '  - id: T-BILL-1',
        '    title: Implement invoice calculator (disjoint)',
        '    allow: ["src/billing/**"]',
        '    steps: ["Add invoice calc"]',
        '  - id: T-FINAL',
        '    title: Wire auth + billing checkout',
        '    dependsOn: [T-AUTH-1, T-BILL-1]',
        '    allow: ["src/checkout/**"]',
      ].join('\n'),
      'utf8',
    );

    const out = execFileSync(
      process.execPath,
      [BIN_PATH, '--cwd', repo, '--json', 'plan', 'apply', planPath],
      { encoding: 'utf8' },
    );
    const applied = JSON.parse(out) as {
      created: Array<{ id: string }>;
      preview: {
        valid: boolean;
        wavePlan: {
          waves: Array<{
            waveIndex: number;
            tasks: Array<{ id: string; deferredByConflictWith: string[] }>;
          }>;
        };
      };
    };

    expect(applied.preview.valid).toBe(true);
    expect(applied.created).toHaveLength(4);

    // Wave 1 runs T-AUTH-1 and T-BILL-1 in parallel; T-AUTH-2 overlaps src/auth/** so it is deferred to Wave 2!
    const w1Ids = applied.preview.wavePlan.waves[0]!.tasks.map((t) => t.id);
    expect(w1Ids).toContain('T-AUTH-1');
    expect(w1Ids).toContain('T-BILL-1');
    expect(w1Ids).not.toContain('T-AUTH-2');

    const w2 = applied.preview.wavePlan.waves[1]!;
    const auth2 = w2.tasks.find((t) => t.id === 'T-AUTH-2');
    expect(auth2).toBeDefined();
    expect(auth2!.deferredByConflictWith).toContain('T-AUTH-1');
    expect(w2.tasks.map((t) => t.id)).toContain('T-FINAL');
  });

  it('enforces claim TTL, heartbeat renewal, graceful release preserving RBAC, zombie reaping, and War Room APIs', async () => {
    const repo = makeTempRepo('lattice-p3b-claim-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'alice', targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      createTask(db, paths, config, {
        id: 'T-REL',
        title: 'Task for release & RBAC verification',
        rigor: 'L1',
        actor: 'alice',
      });
      const claimed = claimTask(db, paths, config, {
        taskId: 'T-REL',
        actor: 'alice',
        ttlSec: 300,
      });
      expect(claimed.task.claimExpiresAt).toBeTruthy();
      expect(claimed.task.lastImplementer).toBe('alice');

      // Heartbeat force-write extends claimExpiresAt
      const renewed = heartbeatTask(db, 'T-REL', 3600, true);
      expect(renewed).toBe(true);

      // Graceful release resets assignee & status to 'open' while strictly preserving lastImplementer
      const released = releaseTask(db, paths, config, {
        taskId: 'T-REL',
        actor: 'alice',
        reason: 'handing off',
      });
      expect(released.status).toBe('open');
      expect(released.assignee).toBeNull();
      expect(released.claimExpiresAt).toBeNull();
      expect(released.lastImplementer).toBe('alice');

      // RBAC check: alice STILL cannot review a task she previously implemented after releasing!
      transitionTask(db, paths, config, 'T-REL', 'reviewing', 'arch', 'architect');
      expect(() =>
        recordVerdict(db, paths, config, {
          taskId: 'T-REL',
          kind: 'review',
          decision: 'approve',
          actor: 'alice',
          role: 'reviewer',
          summary: 'trying self-review',
        }),
      ).toThrow(/Separation of duties violation/);

      // Create an expired zombie claim and verify listStaleClaims + War Room UI /api/ReapClaims + doctor --fix
      createTask(db, paths, config, {
        id: 'T-ZOMBIE',
        title: 'Crashed worker task',
        rigor: 'L1',
        actor: 'alice',
      });
      claimTask(db, paths, config, {
        taskId: 'T-ZOMBIE',
        actor: 'dead-bot',
        ttlSec: 1,
      });
      const pastIso = new Date(Date.now() - 120_000).toISOString();
      db.prepare('UPDATE tasks SET claim_expires_at = ? WHERE id = ?').run(pastIso, 'T-ZOMBIE');

      const stale = listStaleClaims(db);
      expect(stale.map((s) => s.taskId)).toContain('T-ZOMBIE');

      // Dry-run reap does not modify state
      const dry = reapStaleClaims(db, paths, config, { dryRun: true });
      expect(dry.reaped).toHaveLength(1);
      expect(getTaskById(db, 'T-ZOMBIE')?.status).toBe('in_progress');
    } finally {
      db.close();
    }

    // Verify War Room HTTP endpoints (/api/WavePlan, /api/ReapClaims, /api/ReleaseTask)
    const ui = await startWarRoomServer({ cwd: repo, port: 0 });
    try {
      const wpRes = await fetch(`${ui.url}/api/WavePlan`);
      expect(wpRes.status).toBe(200);
      const wpJson = (await wpRes.json()) as {
        staleClaims: Array<{ taskId: string }>;
        wavePlan: { valid: boolean };
      };
      expect(wpJson.wavePlan.valid).toBe(true);
      expect(wpJson.staleClaims.map((s) => s.taskId)).toContain('T-ZOMBIE');

      const reapRes = await fetch(`${ui.url}/api/ReapClaims`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo }),
      });
      expect(reapRes.status).toBe(200);
      const reapJson = (await reapRes.json()) as { reaped: Array<{ taskId: string }> };
      expect(reapJson.reaped.map((r) => r.taskId)).toContain('T-ZOMBIE');
    } finally {
      await ui.close();
    }

    // Verify zombie task is now back to 'open' and doctor checks pass cleanly
    const db2 = openStateDb(paths.stateDbPath);
    try {
      expect(getTaskById(db2, 'T-ZOMBIE')?.status).toBe('open');
      expect(listAllTasks(db2).length).toBeGreaterThanOrEqual(2);
      const docFix = repairRepoDoctor(db2, paths, config);
      expect(docFix.checksAfter.find((c) => c.name === 'stale-claims')?.ok).toBe(true);
      expect(computeExecutionWaves(listAllTasks(db2)).valid).toBe(true);
    } finally {
      db2.close();
    }
  });
});
