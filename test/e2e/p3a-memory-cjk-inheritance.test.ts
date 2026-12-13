import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  buildHandoffPacket,
  claimTask,
  computeNextAction,
  createTask,
  evaluateHookEvent,
  initLivingSpec,
  listVaccineCandidates,
  loadConfig,
  loadLocalIdentity,
  openStateDb,
  resolveRepoPaths,
  saveConfig,
  saveLesson,
  saveSessionMemory,
  saveStateFact,
  searchMemory,
  transitionTask,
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
  fs.writeFileSync(path.join(dir, 'src/index.ts'), 'export const ok = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, env });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('P3-A: Hybrid CJK/Alias Memory Recall, Upstream DAG Inheritance & Doom-Loop Vaccine Loop', () => {
  it('recalls 2-char & multi-char Chinese queries and cross-language engineering aliases + custom config aliases', () => {
    const repo = makeTempRepo('lattice-p3a-cjk-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'alice', targets: ['claude'] });

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    config.memory.aliases = {
      订单风暴: ['order-storm', 'seckill-throttle'],
    };
    saveConfig(paths, config);

    const db = openStateDb(paths.stateDbPath);
    try {
      // Save Chinese session, Chinese lesson, English JWT fact, and Chinese Living Spec
      saveSessionMemory(db, paths, config, {
        actor: 'alice',
        summary: '修复了用户鉴权中间件的循环依赖问题并补充了单测',
        decisions: ['将 TokenVerifier 抽离到独立核心模块'],
        nextStep: '继续推进限流改造',
      });
      saveLesson(db, paths, config, {
        actor: 'alice',
        trigger: '并发锁竞态导致任务重复认领',
        rule: '写 SQLite 认领必须走 BEGIN IMMEDIATE 事务',
        fixPattern: '使用 withTransaction 包裹 claim 检查与更新',
      });
      saveStateFact(
        db,
        paths,
        config,
        'auth.strategy',
        'Use rotating JWT bearer token with 15m TTL',
        'alice',
      );
      saveStateFact(
        db,
        paths,
        config,
        'traffic.guard',
        'Enable seckill-throttle token bucket on checkout API',
        'alice',
      );
      initLivingSpec(db, paths, {
        domain: 'payment',
        summary: '支付回调幂等与缓存穿透防护规范',
        tracks: ['src/**'],
        requirements: [{ id: 'REQ-PAY-01', title: '回调接口必须支持幂等键防重放' }],
      });

      // 1. 2-char Chinese substring query (previously missed by FTS5 unicode61 AND impossible for trigram!)
      const cjkAuth = searchMemory(db, paths, '鉴权', 10, config);
      expect(cjkAuth.some((h) => h.source === 'session' && h.matchMode === 'cjk')).toBe(true);
      // Cross-language alias expansion: Chinese "鉴权" ALSO recalls English JWT fact!
      expect(cjkAuth.some((h) => h.source === 'state' && h.id === 'auth.strategy')).toBe(true);

      // 2. Multi-char Chinese phrase matches Living Spec and Session
      const cjkSpec = searchMemory(db, paths, '幂等', 10, config);
      expect(cjkSpec.some((h) => h.source === 'spec' && h.id.includes('payment.md'))).toBe(true);

      // 3. English -> Chinese cross-language alias recall ("concurrency" finds Chinese "并发锁竞态" lesson)
      const enToZh = searchMemory(db, paths, 'concurrency', 10, config);
      expect(enToZh.some((h) => h.source === 'lesson' && h.title.includes('并发锁竞态'))).toBe(
        true,
      );

      // 4. Custom team alias in lattice.yaml ("订单风暴" recalls "seckill-throttle")
      const customAlias = searchMemory(db, paths, '订单风暴', 10, config);
      expect(customAlias.some((h) => h.source === 'state' && h.id === 'traffic.guard')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('automatically inherits completed upstream dependsOn decisions into downstream Handoff, SessionStart, and SubagentStart', () => {
    const repo = makeTempRepo('lattice-p3a-inherit-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'bob', targets: ['claude'] });

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      createTask(db, paths, config, {
        id: 'T-UP',
        title: 'Define shared AuthToken interface',
        rigor: 'L0',
        actor: 'bob',
      });
      claimTask(db, paths, config, { taskId: 'T-UP', actor: 'bob' });
      saveSessionMemory(db, paths, config, {
        actor: 'bob',
        taskId: 'T-UP',
        summary: 'Exported AuthTokenPayload from src/auth/types.ts',
        decisions: ['Renamed userId field to subjectId', 'Token expiry uses epoch milliseconds'],
      });
      transitionTask(db, paths, config, 'T-UP', 'done', 'bob', 'architect');

      createTask(db, paths, config, {
        id: 'T-DOWN',
        title: 'Implement refresh middleware using AuthToken',
        rigor: 'L0',
        dependsOn: ['T-UP'],
        actor: 'bob',
      });
      claimTask(db, paths, config, { taskId: 'T-DOWN', actor: 'bob' });

      // Handoff packet includes structured upstreamContext + compactText
      const handoff = buildHandoffPacket(db, paths, 'T-DOWN');
      expect(handoff.upstreamContext).toHaveLength(1);
      expect(handoff.upstreamContext[0]!.taskId).toBe('T-UP');
      expect(handoff.upstreamContext[0]!.decisions).toContain('Renamed userId field to subjectId');
      expect(handoff.compactText).toContain('Upstream:');
      expect(handoff.compactText).toContain('Renamed userId field to subjectId');

      // SessionStart hook injects upstream decisions automatically
      const sessDecision = evaluateHookEvent(db, paths, config, identity, {
        event: 'session_start',
        client: 'claude',
        cwd: repo,
      });
      expect(sessDecision.additionalContext).toContain('Upstream: T-UP');
      expect(sessDecision.additionalContext).toContain('Renamed userId field to subjectId');

      // SubagentStart hook injects upstream context too
      const subDecision = evaluateHookEvent(db, paths, config, identity, {
        event: 'subagent_start',
        client: 'claude',
        cwd: repo,
        subagentRole: 'implement',
      });
      expect(subDecision.additionalContext).toContain('Upstream(T-UP)');
    } finally {
      db.close();
    }
  });

  it('emits a Vaccine Candidate when a recurring Doom-Loop error is cured and clears it once saved as a lesson', () => {
    const repo = makeTempRepo('lattice-p3a-cure-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'dev', targets: ['claude'] });

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const errOut = 'Error: TS2307 Cannot find module "./missing.js"';
      // Fail twice to trigger Doom-Loop threshold (default maxConsecutiveSameError = 2)
      evaluateHookEvent(db, paths, config, identity, {
        event: 'post_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Bash',
        command: 'pnpm test',
        toolExitCode: 1,
        toolOutput: errOut,
      });
      const secondFail = evaluateHookEvent(db, paths, config, identity, {
        event: 'post_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Bash',
        command: 'pnpm test',
        toolExitCode: 1,
        toolOutput: errOut,
      });
      expect(secondFail.additionalContext).toContain('DOOM-LOOP BREAKER');

      // Now the command succeeds -> Hook emits [Vaccine Candidate] with exact fingerprint!
      const cured = evaluateHookEvent(db, paths, config, identity, {
        event: 'post_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Bash',
        command: 'pnpm test',
        toolExitCode: 0,
        toolOutput: 'All tests passed',
      });
      expect(cured.additionalContext).toContain('[Vaccine Candidate]');
      expect(cured.additionalContext).toContain('--fingerprint');

      const candidates = listVaccineCandidates(db);
      expect(candidates).toHaveLength(1);
      expect(candidates[0]!.failCount).toBe(2);

      // `lt next` surfaces the candidate when no active/ready tasks exist
      const next = computeNextAction(db, paths, config, identity.actor);
      expect(next.command).toContain(candidates[0]!.errorFingerprint);

      // Saving a lesson with that fingerprint clears the pending candidate cleanly
      saveLesson(db, paths, config, {
        actor: 'dev',
        errorFingerprint: candidates[0]!.errorFingerprint,
        trigger: 'ESM relative import missing .js extension',
        rule: 'Always include explicit .js suffix on relative ESM imports',
        fixPattern: 'Append .js to relative imports',
      });
      expect(listVaccineCandidates(db)).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
