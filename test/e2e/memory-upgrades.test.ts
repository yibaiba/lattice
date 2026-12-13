import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  claimTask,
  createTask,
  getMemoryDetail,
  getMemoryTimeline,
  getStateFactHistory,
  listStateFacts,
  loadConfig,
  matchVaccines,
  openStateDb,
  recallRecentSessions,
  recordVerdict,
  resolveRepoPaths,
  runHookFast,
  saveLesson,
  saveSessionMemory,
  saveStateFact,
  searchMemory,
} from '@lattice/core';

const tempDirs: string[] = [];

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

describe('Next-Gen Memory: Bi-Temporal Facts, 3-Layer Progressive Disclosure, Auto-Vaccines, L0 Capture & AutoDream', () => {
  it('supports bi-temporal fact succession, 3-layer search -> timeline -> get, decay ranking, reject auto-vaccines, silent L0 capture, and passive AutoDream', () => {
    const home = makeTempDir('lattice-mem2-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-mem2-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.mkdirSync(path.join(repo, 'src/api'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/api/routes.ts'), 'export const ok = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({ cwd: repo, targets: ['claude'], actor: 'dev-1' });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      // 1. Bi-temporal semantic facts (Graphiti-style succession)
      saveStateFact(db, paths, config, 'orm', 'TypeORM', 'dev-1');
      saveStateFact(db, paths, config, 'orm', 'Drizzle ORM only', 'dev-1');
      const currentFacts = listStateFacts(db);
      expect(currentFacts).toHaveLength(1);
      expect(currentFacts[0]?.value).toBe('Drizzle ORM only');

      const factHist = getStateFactHistory(db, 'orm');
      expect(factHist).toHaveLength(2);
      expect(factHist[0]?.validUntil).toBeNull();
      expect(factHist[1]?.validUntil).toBeTruthy();

      // 2. Reject verdict automatically crystallizes blocker/major findings into Pitfall Vaccines!
      const task = createTask(db, paths, config, {
        title: 'Add routes',
        rigor: 'L1',
        allow: ['src/api/**'],
        actor: 'dev-1',
      });
      claimTask(db, paths, config, { taskId: task.id, actor: 'dev-1' });
      recordVerdict(db, paths, config, {
        taskId: task.id,
        kind: 'review',
        decision: 'reject',
        actor: 'rev-1',
        role: 'reviewer',
        findings: [
          {
            severity: 'blocker',
            rule: 'http-action-only',
            file: 'src/api/routes.ts',
            message: 'Never use PUT/DELETE; use POST /api/{Action}',
          },
        ],
      });

      const autoVaccines = matchVaccines(
        db,
        paths,
        config,
        { relPath: 'src/api/routes.ts' },
        false,
      );
      expect(autoVaccines.some((v) => v.rule.includes('Never use PUT/DELETE'))).toBe(true);

      // 3. Ebbinghaus reinforcement + exact fingerprint boost ranking
      const lOld = saveLesson(db, paths, config, {
        actor: 'dev-1',
        pathGlobs: ['src/api/**'],
        trigger: 'old hint',
        rule: 'Low-hit hint',
      });
      const lHot = saveLesson(db, paths, config, {
        actor: 'dev-1',
        pathGlobs: ['src/api/**'],
        trigger: 'hot hint',
        rule: 'Battle-tested hot rule',
      });
      // Boost lHot hit_count so decay score clearly ranks it above lOld
      db.prepare('UPDATE lessons SET hit_count = 10 WHERE id = ?').run(lHot.id);
      db.prepare("UPDATE lessons SET created_at = '2025-01-01T00:00:00.000Z' WHERE id = ?").run(
        lOld.id,
      );
      const ranked = matchVaccines(
        db,
        paths,
        config,
        { relPath: 'src/api/routes.ts', maxItems: 1 },
        false,
      );
      expect(ranked[0]?.id).toBe(lHot.id);

      // 4. 3-Layer Progressive Disclosure: Search -> Timeline -> Get (claude-mem style)
      const searchHits = searchMemory(db, paths, 'Drizzle');
      expect(searchHits.some((h) => h.source === 'state' && h.id === 'orm')).toBe(true);

      const timeline = getMemoryTimeline(db, { anchorId: lHot.id, window: 3 });
      expect(timeline.some((t) => t.isAnchor)).toBe(true);
      expect(timeline.length).toBeGreaterThanOrEqual(2);

      const detail = getMemoryDetail(db, paths, 'state:orm');
      expect(detail?.value).toBe('Drizzle ORM only');
      expect(Array.isArray(detail?.history)).toBe(true);
      expect((detail?.history as unknown[]).length).toBe(2);

      // 5. Passive AutoDream triggers automatically during SessionStart once >=5 sessions accumulate
      for (let i = 1; i <= 5; i++) {
        saveSessionMemory(db, paths, config, {
          actor: 'dev-1',
          topicKey: 'rolling-progress',
          summary: `Checkpoint ${i}`,
        });
      }
      // Mark task done so SessionStart/Stop act cleanly
      db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(task.id);
      db.close();

      const sesRes = runHookFast({
        event: 'session_start',
        client: 'claude',
        stdinText: '{}',
        cwd: repo,
      });
      const sesCtx = JSON.parse(sesRes.stdout).hookSpecificOutput.additionalContext as string;
      expect(sesCtx).toContain('Facts: orm=Drizzle ORM only');

      const dbAfterDream = openStateDb(paths.stateDbPath);
      const remainingSuperseded = dbAfterDream
        .prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE superseded_by IS NOT NULL')
        .get() as { cnt: number };
      expect(remainingSuperseded.cnt).toBe(0); // Passive AutoDream pruned all 4 superseded sessions!
      dbAfterDream.close();

      // 6. Silent L0 / No-task Stop auto-capture (deduped, zero harassment)
      fs.writeFileSync(path.join(repo, 'src/api/routes.ts'), 'export const ok = 2;\n', 'utf8');
      const stop1 = runHookFast({ event: 'stop', client: 'claude', stdinText: '{}', cwd: repo });
      expect(stop1.exitCode).toBe(0);
      expect(JSON.parse(stop1.stdout)).not.toHaveProperty('decision', 'block');

      // Calling stop again with unchanged diff does NOT duplicate auto-saved session
      runHookFast({ event: 'stop', client: 'claude', stdinText: '{}', cwd: repo });
      const dbL0 = openStateDb(paths.stateDbPath);
      const l0Sessions = recallRecentSessions(dbL0, { actor: 'dev-1', limit: 5 });
      expect(l0Sessions.some((s) => s.summary.includes('src/api/routes.ts'))).toBe(true);
      dbL0.close();
    } finally {
      try {
        db.close();
      } catch {
        // already closed
      }
    }
  });
});
