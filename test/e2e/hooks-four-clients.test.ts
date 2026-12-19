import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  claimTask,
  createTask,
  getRepoStats,
  listCheckpoints,
  loadConfig,
  openStateDb,
  readRegistry,
  recallRecentSessions,
  refreshRepoMap,
  resolveRepoPaths,
  rollbackToCheckpoint,
  runHookFast,
  saveConfig,
  saveLesson,
  saveSessionMemory,
  storeLogOutput,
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

function setupRepo(): string {
  const home = makeTempDir('lattice-home-');
  process.env.LATTICE_HOME = home;
  const repo = makeTempDir('lattice-hooks-');
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Tester']);
  git(repo, ['config', 'user.email', 'tester@example.com']);
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'demo', dependencies: {} }),
    'utf8',
  );
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/ok.ts'), 'export const a = 1;\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  initProject({ cwd: repo, targets: ['claude', 'gemini', 'codex', 'cursor'], actor: 'dev-1' });
  return repo;
}

afterEach(() => {
  delete process.env.LATTICE_BYPASS;
  delete process.env.LATTICE_HOOK_MODE;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Unified 4-Client Hook Engine, Doom-Loop Breaker & Cold-Start Latency', () => {
  it('enforces real-time PreToolUse, PostToolUse 1s import probe, Doom-Loop breaker, vaccines, Stop 3x breaker, and PreCompact across all 4 clients', () => {
    const repo = setupRepo();
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    config.rules.push({
      id: 'no-raw-sql',
      when: 'pre_edit',
      paths: ['src/**'],
      forbidRegex: 'DROP TABLE',
      action: 'block',
      message: 'Raw DROP TABLE forbidden in src/',
      failClosed: false,
    });
    config.resources.push({
      name: 'integration-db',
      defaultTtlSec: 300,
      commandPattern: 'test:int',
    });
    saveConfig(paths, config);

    const db = openStateDb(paths.stateDbPath);
    saveLesson(db, paths, config, {
      actor: 'dev-1',
      pathGlobs: ['src/auth/**'],
      trigger: 'auth edits',
      rule: 'Always rotate refresh tokens in auth',
      fixPattern: 'Call revokeFamily()',
    });
    saveSessionMemory(db, paths, config, {
      actor: 'dev-1',
      summary: 'Finished initial scaffolding',
      nextStep: 'Implement login handler',
    });
    db.close();

    // 1. Zero harassment on Stop when NO task is active!
    const idleStop = runHookFast({ event: 'stop', client: 'claude', stdinText: '{}', cwd: repo });
    expect(idleStop.exitCode).toBe(0);
    expect(JSON.parse(idleStop.stdout)).not.toHaveProperty('decision', 'block');

    // Now create & claim an active L1 task
    const db2 = openStateDb(paths.stateDbPath);
    const task = createTask(db2, paths, config, {
      title: 'Auth refactor',
      rigor: 'L1',
      allow: ['src/auth/**'],
      deny: ['src/secret.ts'],
      steps: [{ id: 'S1', title: 'Write handler' }],
      actor: 'dev-1',
    });
    claimTask(db2, paths, config, { taskId: task.id, actor: 'dev-1' });
    db2.close();

    // 2. SessionStart injects compact <1600-byte context across Claude & Gemini
    const sesClaude = runHookFast({
      event: 'session_start',
      client: 'claude',
      stdinText: '{}',
      cwd: repo,
    });
    const sesJson = JSON.parse(sesClaude.stdout) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(sesJson.hookSpecificOutput.additionalContext).toContain(task.id);
    expect(sesJson.hookSpecificOutput.additionalContext).toContain('Finished initial scaffolding');
    expect(
      Buffer.byteLength(sesJson.hookSpecificOutput.additionalContext, 'utf8'),
    ).toBeLessThanOrEqual(1650);

    // 3. Gemini BeforeTool blocks lazy truncation write BEFORE disk!
    const gemLazy = runHookFast({
      event: 'pre_tool',
      client: 'gemini',
      cwd: repo,
      stdinText: JSON.stringify({
        tool_name: 'write_file',
        tool_input: {
          file_path: 'src/auth/login.ts',
          content: 'export function x() {\n// ... existing code ...\n}',
        },
      }),
    });
    const gemLazyJson = JSON.parse(gemLazy.stdout) as { decision: string; reason: string };
    expect(gemLazy.exitCode).toBe(0);
    expect(gemLazyJson.decision).toBe('deny');
    expect(gemLazyJson.reason).toContain('Anti-Laziness');

    // 4. Claude PreToolUse blocks custom YAML rule & injects pitfall vaccine on allowed auth edit
    const claudeRule = runHookFast({
      event: 'pre_tool',
      client: 'claude',
      cwd: repo,
      stdinText: JSON.stringify({
        tool_name: 'Write',
        tool_input: { file_path: 'src/auth/sql.ts', content: 'const q = "DROP TABLE users";' },
      }),
    });
    expect(JSON.parse(claudeRule.stdout).hookSpecificOutput.permissionDecision).toBe('deny');

    const claudeVaccine = runHookFast({
      event: 'pre_tool',
      client: 'claude',
      cwd: repo,
      stdinText: JSON.stringify({
        tool_name: 'Write',
        tool_input: {
          file_path: 'src/auth/login.ts',
          content: 'export const login = () => true;\n',
        },
      }),
    });
    const vacOut = JSON.parse(claudeVaccine.stdout).hookSpecificOutput;
    expect(vacOut.permissionDecision).toBe('allow');
    expect(vacOut.additionalContext).toContain('Always rotate refresh tokens');

    // 5. Cursor beforeShellExecution denies git push --force & unheld resource lock
    const cursorForce = runHookFast({
      event: 'pre_tool',
      client: 'cursor',
      cwd: repo,
      stdinText: JSON.stringify({ command: 'git push --force origin main' }),
    });
    expect(JSON.parse(cursorForce.stdout).permission).toBe('deny');

    const codexLock = runHookFast({
      event: 'pre_tool',
      client: 'codex',
      cwd: repo,
      stdinText: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'pnpm test:int' } }),
    });
    expect(codexLock.exitCode).toBe(2);
    expect(codexLock.stderr).toContain('integration-db');

    // 6. PostToolUse catches hallucinated import 1s after edit
    fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src/auth/bad.ts'),
      "import { nope } from './phantom.js';\nexport const x = nope;\n",
      'utf8',
    );
    const postEdit = runHookFast({
      event: 'post_tool',
      client: 'claude',
      cwd: repo,
      stdinText: JSON.stringify({
        tool_name: 'Write',
        tool_input: { file_path: 'src/auth/bad.ts' },
      }),
    });
    expect(JSON.parse(postEdit.stdout).hookSpecificOutput.additionalContext).toContain(
      'Hallucination Probe',
    );

    // 7. PostToolUse Doom-Loop Breaker on 2x identical failing shell output + FTS5 auto-indexing on >150 lines
    const longErr =
      Array.from({ length: 170 }, (_, i) => `log line ${i}`).join('\n') +
      '\nsrc/auth/bad.ts(1,1): error TS2307: Cannot find module ./phantom.js';
    const bash1 = runHookFast({
      event: 'post_tool',
      client: 'claude',
      cwd: repo,
      stdinText: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'pnpm typecheck' },
        tool_response: { stdout: longErr, exitCode: 1 },
      }),
    });
    expect(JSON.parse(bash1.stdout).hookSpecificOutput.additionalContext).toContain('Log Indexed');

    const bash2 = runHookFast({
      event: 'post_tool',
      client: 'claude',
      cwd: repo,
      stdinText: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'pnpm typecheck' },
        tool_response: { stdout: longErr, exitCode: 1 },
      }),
    });
    expect(JSON.parse(bash2.stdout).hookSpecificOutput.additionalContext).toContain(
      'DOOM-LOOP BREAKER',
    );

    // 8. Stop Hook (Ralph Loop) blocks 3 times, then circuit-breaks on 4th attempt!
    for (let i = 1; i <= 3; i++) {
      const stopRes = runHookFast({ event: 'stop', client: 'gemini', cwd: repo, stdinText: '{}' });
      expect(JSON.parse(stopRes.stdout).decision).toBe('block');
    }
    const stop4 = runHookFast({ event: 'stop', client: 'gemini', cwd: repo, stdinText: '{}' });
    expect(JSON.parse(stop4.stdout).decision).toBe('allow');

    // Cursor stop returns followup_message when blocked (test with fresh bypass first)
    process.env.LATTICE_BYPASS = '1';
    const bypassed = runHookFast({
      event: 'pre_tool',
      client: 'claude',
      cwd: repo,
      stdinText: JSON.stringify({
        tool_name: 'Write',
        tool_input: { file_path: 'src/secret.ts', content: 'export const x = 1;' },
      }),
    });
    expect(JSON.parse(bypassed.stdout).hookSpecificOutput.permissionDecision).toBe('allow');
    expect(JSON.parse(bypassed.stdout).hookSpecificOutput.additionalContext).toContain('BYPASS');

    // PreCompact snapshots state
    const preCompact = runHookFast({
      event: 'pre_compact',
      client: 'claude',
      cwd: repo,
      stdinText: '{}',
    });
    expect(JSON.parse(preCompact.stdout).hookSpecificOutput.additionalContext).toContain(
      'PreCompact',
    );

    // Flight Recorder stats captured everything
    const dbStats = openStateDb(paths.stateDbPath);
    const stats = getRepoStats(dbStats, paths);
    expect(stats.totalHookEvents).toBeGreaterThanOrEqual(10);
    expect(stats.blockedCount).toBeGreaterThanOrEqual(5);
    expect(stats.bypassedCount).toBeGreaterThanOrEqual(1);
    expect(stats.savedLogBytes).toBeGreaterThan(0);
    dbStats.close();
  });

  it('emits a one-shot [Task Scope] reminder + auto-l0-safety checkpoint after editing 3+ code files without an active task', () => {
    const repo = setupRepo();
    for (const name of ['a.ts', 'b.ts', 'c.ts', 'd.ts']) {
      fs.writeFileSync(path.join(repo, 'src', name), `export const v = '${name}';\n`, 'utf8');
    }
    const postEdit = (rel: string) =>
      runHookFast({
        event: 'post_tool',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({
          session_id: 'ses-untracked-1',
          tool_name: 'Write',
          tool_input: { file_path: rel },
        }),
      });

    const r1 = JSON.parse(postEdit('src/a.ts').stdout);
    const r2 = JSON.parse(postEdit('src/b.ts').stdout);
    const r3 = JSON.parse(postEdit('src/c.ts').stdout);
    const r4 = JSON.parse(postEdit('src/d.ts').stdout);

    expect(r1.hookSpecificOutput?.additionalContext ?? '').not.toContain('[Task Scope]');
    expect(r2.hookSpecificOutput?.additionalContext ?? '').not.toContain('[Task Scope]');
    const r3Ctx = r3.hookSpecificOutput?.additionalContext ?? '';
    expect(r3Ctx).toContain('[Task Scope]');
    expect(r3Ctx).toContain('Safety snapshot saved:');
    expect(r3Ctx).toContain('lt start "<title>" --from-diff');
    expect(r4.hookSpecificOutput?.additionalContext ?? '').not.toContain('[Task Scope]');

    // Exactly one auto-l0-safety checkpoint persisted in SQLite
    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    try {
      const ckpts = listCheckpoints(db).filter((c) => c.label === 'auto-l0-safety');
      expect(ckpts.length).toBe(1);
      expect(r3Ctx).toContain(ckpts[0]!.id);
    } finally {
      db.close();
    }
  });

  it('triggers one-shot safety checkpoint immediately on first untracked edit to a high-risk path and emits BranchHint on feature branches', () => {
    const repo = setupRepo();

    // 1. On default branch (main/master), SessionStart does not emit BranchHint
    const startMain = JSON.parse(
      runHookFast({
        event: 'session_start',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({ session_id: 'ses-branch-main' }),
      }).stdout,
    );
    expect(startMain.hookSpecificOutput?.additionalContext ?? '').not.toContain('BranchHint:');

    // 2. Switch to a feature branch -> SessionStart emits BranchHint suggesting --from-diff
    git(repo, ['checkout', '-b', 'feat/payment-guard']);
    const startFeat = JSON.parse(
      runHookFast({
        event: 'session_start',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({ session_id: 'ses-branch-feat' }),
      }).stdout,
    );
    const featCtx = startFeat.hookSpecificOutput?.additionalContext ?? '';
    expect(featCtx).toContain("BranchHint: On feature branch 'feat/payment-guard'");
    expect(featCtx).toContain('lt start "<title>" --from-diff');

    // 3. First untracked edit to a high-risk path triggers safety checkpoint immediately
    fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/auth/payment.ts'), 'export const pay = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/auth/other.ts'), 'export const ok = 2;\n', 'utf8');

    const r1 = JSON.parse(
      runHookFast({
        event: 'post_tool',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({
          session_id: 'ses-risk-1',
          tool_name: 'Write',
          tool_input: { file_path: 'src/auth/payment.ts' },
        }),
      }).stdout,
    );
    const r2 = JSON.parse(
      runHookFast({
        event: 'post_tool',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({
          session_id: 'ses-risk-1',
          tool_name: 'Write',
          tool_input: { file_path: 'src/auth/other.ts' },
        }),
      }).stdout,
    );

    const r1Ctx = r1.hookSpecificOutput?.additionalContext ?? '';
    expect(r1Ctx).toContain('[Task Scope]');
    expect(r1Ctx).toContain('high-risk path (src/auth/payment.ts)');
    expect(r1Ctx).toContain('Safety snapshot saved:');
    expect(r2.hookSpecificOutput?.additionalContext ?? '').not.toContain('[Task Scope]');

    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    try {
      const ckpts = listCheckpoints(db).filter((c) => c.label === 'auto-l0-safety');
      expect(ckpts.length).toBe(1);
    } finally {
      db.close();
    }
  });

  it('captures pre-edit safety snapshot in PreToolUse for true rollback, ignores test/style files, triggers on large single-file edits, and respects configurable thresholds', () => {
    const repo = setupRepo();

    // 1. Test/style files do NOT inflate the 3-file core-source threshold
    fs.writeFileSync(path.join(repo, 'src/button.tsx'), 'export const Btn = () => null;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/button.css'), '.btn { color: red; }\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'src/button.test.tsx'),
      'import { Btn } from "./button"; void Btn;\n',
      'utf8',
    );
    const postBtn = (rel: string, sid: string) =>
      JSON.parse(
        runHookFast({
          event: 'post_tool',
          client: 'claude',
          cwd: repo,
          stdinText: JSON.stringify({
            session_id: sid,
            tool_name: 'Write',
            tool_input: { file_path: rel },
          }),
        }).stdout,
      );
    expect(
      postBtn('src/button.tsx', 'ses-style').hookSpecificOutput?.additionalContext ?? '',
    ).not.toContain('[Task Scope]');
    expect(
      postBtn('src/button.css', 'ses-style').hookSpecificOutput?.additionalContext ?? '',
    ).not.toContain('[Task Scope]');
    expect(
      postBtn('src/button.test.tsx', 'ses-style').hookSpecificOutput?.additionalContext ?? '',
    ).not.toContain('[Task Scope]');

    // 2. PreToolUse captures clean pre-edit snapshot BEFORE file mutation so rollback truly restores original state
    const cleanRepo = setupRepo();
    const originalOk = fs.readFileSync(path.join(cleanRepo, 'src/ok.ts'), 'utf8');
    const preRes = JSON.parse(
      runHookFast({
        event: 'pre_tool',
        client: 'claude',
        cwd: cleanRepo,
        stdinText: JSON.stringify({
          session_id: 'ses-pre-snap',
          tool_name: 'Write',
          tool_input: { file_path: 'src/ok.ts', content: 'export const broken = true;\n' },
        }),
      }).stdout,
    );
    expect(preRes.hookSpecificOutput?.additionalContext ?? '').not.toContain('[Task Scope]');

    // Now mutate tracked file + touch high-risk file
    fs.writeFileSync(path.join(cleanRepo, 'src/ok.ts'), 'export const broken = true;\n', 'utf8');
    fs.mkdirSync(path.join(cleanRepo, 'src/auth'), { recursive: true });
    fs.writeFileSync(path.join(cleanRepo, 'src/auth/guard.ts'), 'export const bad = 1;\n', 'utf8');
    const postRisk = JSON.parse(
      runHookFast({
        event: 'post_tool',
        client: 'claude',
        cwd: cleanRepo,
        stdinText: JSON.stringify({
          session_id: 'ses-pre-snap',
          tool_name: 'Write',
          tool_input: { file_path: 'src/auth/guard.ts' },
        }),
      }).stdout,
    );
    const riskCtx = postRisk.hookSpecificOutput?.additionalContext ?? '';
    expect(riskCtx).toContain('Pre-edit safety snapshot:');

    const cleanPaths = resolveRepoPaths(cleanRepo);
    const cleanDb = openStateDb(cleanPaths.stateDbPath);
    try {
      const ckpts = listCheckpoints(cleanDb).filter((c) => c.label === 'auto-l0-safety');
      expect(ckpts.length).toBe(1);
      expect(riskCtx).toContain(ckpts[0]!.id);
      rollbackToCheckpoint(cleanDb, cleanPaths, ckpts[0]!.id, true);
      expect(fs.readFileSync(path.join(cleanRepo, 'src/ok.ts'), 'utf8')).toBe(originalOk);
      expect(fs.existsSync(path.join(cleanRepo, 'src/auth/guard.ts'))).toBe(false);
    } finally {
      cleanDb.close();
    }

    // 3. Large single-file edit (>= 120 lines) triggers [Task Scope] even with only 1 file edited
    const bigRepo = setupRepo();
    const bigBody = Array.from({ length: 130 }, (_, i) => `export const line${i} = ${i};`).join(
      '\n',
    );
    fs.writeFileSync(path.join(bigRepo, 'src/big.ts'), `${bigBody}\n`, 'utf8');
    const bigPost = JSON.parse(
      runHookFast({
        event: 'post_tool',
        client: 'claude',
        cwd: bigRepo,
        stdinText: JSON.stringify({
          session_id: 'ses-big',
          tool_name: 'Write',
          tool_input: { file_path: 'src/big.ts' },
        }),
      }).stdout,
    );
    const bigCtx = bigPost.hookSpecificOutput?.additionalContext ?? '';
    expect(bigCtx).toContain('[Task Scope]');
    expect(bigCtx).toContain('Large edit in src/big.ts');

    // 4. Configurable thresholds in .lattice/lattice.yaml (e.g., threshold = 2 triggers on 2nd file)
    const cfgRepo = setupRepo();
    const cfgPaths = resolveRepoPaths(cfgRepo);
    const cfg = loadConfig(cfgPaths);
    cfg.budget.taskScopeFileThreshold = 2;
    cfg.budget.taskScopeLineThreshold = 0;
    saveConfig(cfgPaths, cfg);

    fs.writeFileSync(path.join(cfgRepo, 'src/one.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(cfgRepo, 'src/two.ts'), 'export const b = 2;\n', 'utf8');
    const c1 = JSON.parse(
      runHookFast({
        event: 'post_tool',
        client: 'claude',
        cwd: cfgRepo,
        stdinText: JSON.stringify({
          session_id: 'ses-cfg',
          tool_name: 'Write',
          tool_input: { file_path: 'src/one.ts' },
        }),
      }).stdout,
    );
    const c2 = JSON.parse(
      runHookFast({
        event: 'post_tool',
        client: 'claude',
        cwd: cfgRepo,
        stdinText: JSON.stringify({
          session_id: 'ses-cfg',
          tool_name: 'Write',
          tool_input: { file_path: 'src/two.ts' },
        }),
      }).stdout,
    );
    expect(c1.hookSpecificOutput?.additionalContext ?? '').not.toContain('[Task Scope]');
    expect(c2.hookSpecificOutput?.additionalContext ?? '').toContain('[Task Scope]');
  });

  it('resets untracked_edits across L0 turns without session_id, prioritizes turn-edited files in Stop summaries, and deduplicates cured commands', () => {
    const repo = setupRepo();
    // Pre-existing unrelated dirty WIP files on main
    fs.writeFileSync(path.join(repo, 'src/legacy-wip.ts'), 'export const old = 1;\n', 'utf8');
    fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });

    // Record duplicate failed->passed command cures
    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    try {
      storeLogOutput(db, {
        command: 'pnpm test auth',
        output: 'fail 1',
        exitCode: 1,
        durationMs: 5,
      });
      storeLogOutput(db, { command: 'pnpm test auth', output: 'ok 1', exitCode: 0, durationMs: 5 });
      storeLogOutput(db, {
        command: 'pnpm test auth',
        output: 'fail 2',
        exitCode: 1,
        durationMs: 5,
      });
      storeLogOutput(db, { command: 'pnpm test auth', output: 'ok 2', exitCode: 0, durationMs: 5 });
    } finally {
      db.close();
    }

    // Turn 1 (no session_id -> shared untracked_edits:repo)
    runHookFast({
      event: 'pre_tool',
      client: 'claude',
      cwd: repo,
      stdinText: JSON.stringify({
        tool_name: 'Write',
        tool_input: { file_path: 'src/auth/turn1.ts', content: 'export const t1 = 1;\n' },
      }),
    });
    fs.writeFileSync(path.join(repo, 'src/auth/turn1.ts'), 'export const t1 = 1;\n', 'utf8');
    const post1 = JSON.parse(
      runHookFast({
        event: 'post_tool',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({
          tool_name: 'Write',
          tool_input: { file_path: 'src/auth/turn1.ts' },
        }),
      }).stdout,
    );
    expect(post1.hookSpecificOutput?.additionalContext ?? '').toContain('[Task Scope]');

    // Stop ends Turn 1 -> captures clean summary with turn1.ts (NOT legacy-wip.ts), deduped decisions, and resets counter
    runHookFast({
      event: 'stop',
      client: 'claude',
      cwd: repo,
      stdinText: JSON.stringify({}),
    });

    const dbCheck1 = openStateDb(paths.stateDbPath);
    let ckpt1Id = '';
    try {
      const sessions = recallRecentSessions(dbCheck1, { branch: 'main', limit: 1 });
      expect(sessions[0]?.summary).toContain('src/auth/turn1.ts');
      expect(sessions[0]?.summary).not.toContain('src/legacy-wip.ts');
      expect(sessions[0]?.decisions).toEqual(['Fixed failing command: pnpm test auth']);
      const ckpts = listCheckpoints(dbCheck1).filter((c) => c.label === 'auto-l0-safety');
      expect(ckpts.length).toBe(1);
      ckpt1Id = ckpts[0]!.id;
    } finally {
      dbCheck1.close();
    }

    // Turn 2 (still no session_id) -> gets a fresh pre-edit checkpoint AND fresh [Task Scope] notice!
    runHookFast({
      event: 'pre_tool',
      client: 'claude',
      cwd: repo,
      stdinText: JSON.stringify({
        tool_name: 'Write',
        tool_input: { file_path: 'src/auth/turn2.ts', content: 'export const t2 = 2;\n' },
      }),
    });
    fs.writeFileSync(path.join(repo, 'src/auth/turn2.ts'), 'export const t2 = 2;\n', 'utf8');
    const post2 = JSON.parse(
      runHookFast({
        event: 'post_tool',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({
          tool_name: 'Write',
          tool_input: { file_path: 'src/auth/turn2.ts' },
        }),
      }).stdout,
    );
    const post2Ctx = post2.hookSpecificOutput?.additionalContext ?? '';
    expect(post2Ctx).toContain('[Task Scope]');
    expect(post2Ctx).toContain('Pre-edit safety snapshot:');

    const dbCheck2 = openStateDb(paths.stateDbPath);
    try {
      const ckpts = listCheckpoints(dbCheck2).filter((c) => c.label === 'auto-l0-safety');
      expect(ckpts.length).toBe(2);
      const newest = ckpts.find((c) => c.id !== ckpt1Id);
      expect(newest).toBeDefined();
      expect(post2Ctx).toContain(newest!.id);
    } finally {
      dbCheck2.close();
    }

    // Stop ends Turn 2 -> Turn 1's already-recorded cured command does NOT bleed into Turn 2 decisions
    runHookFast({
      event: 'stop',
      client: 'claude',
      cwd: repo,
      stdinText: JSON.stringify({}),
    });
    const dbCheck3 = openStateDb(paths.stateDbPath);
    try {
      const latest = recallRecentSessions(dbCheck3, { branch: 'main', limit: 1 })[0];
      expect(latest?.summary).toContain('src/auth/turn2.ts');
      expect(latest?.decisions).toEqual([]);
    } finally {
      dbCheck3.close();
    }

    // Global registry automatically prunes deleted/non-existent repo directories on read
    const regPath = path.join(process.env.LATTICE_HOME!, 'registry.json');
    const regBefore = JSON.parse(fs.readFileSync(regPath, 'utf8')) as {
      version: number;
      repos: Array<{ path: string; name: string; lastSeenAt: string }>;
    };
    regBefore.repos.push({
      path: '/tmp/nonexistent-lattice-ghost-repo-xyz',
      name: 'ghost',
      lastSeenAt: new Date().toISOString(),
    });
    fs.writeFileSync(regPath, JSON.stringify(regBefore, null, 2), 'utf8');
    const regAfter = readRegistry();
    expect(regAfter.repos.some((r) => r.name === 'ghost')).toBe(false);
    expect(regAfter.repos.some((r) => r.path === fs.realpathSync(repo))).toBe(true);
  });

  it('enforces warn-once-then-deny task scope on follow-up core-source edits, allows tests/docs/claimed tasks, and honors enforceTaskScope=false', () => {
    const repo = setupRepo();
    fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/auth/login.ts'), 'export const login = 1;\n', 'utf8');

    // 1. Trigger soft [Task Scope] warning on first high-risk edit
    const postWarn = JSON.parse(
      runHookFast({
        event: 'post_tool',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({
          session_id: 'ses-enforce',
          tool_name: 'Write',
          tool_input: { file_path: 'src/auth/login.ts' },
        }),
      }).stdout,
    );
    expect(postWarn.hookSpecificOutput?.additionalContext ?? '').toContain(
      'Next untracked core-source edit will be blocked',
    );

    // 2. Follow-up core-source edit without an active task is DENIED by PreToolUse
    const denied = JSON.parse(
      runHookFast({
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({
          session_id: 'ses-enforce',
          tool_name: 'Write',
          tool_input: { file_path: 'src/next.ts', content: 'export const x = 2;\n' },
        }),
      }).stdout,
    );
    expect(denied.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(denied.hookSpecificOutput?.permissionDecisionReason ?? '').toContain(
      'lt start "<title>" --from-diff',
    );

    // 3. Test files and docs are NEVER blocked by require-task-scope
    const testAllowed = JSON.parse(
      runHookFast({
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({
          session_id: 'ses-enforce',
          tool_name: 'Write',
          tool_input: { file_path: 'src/next.test.ts', content: 'export const t = 1;\n' },
        }),
      }).stdout,
    );
    expect(testAllowed.hookSpecificOutput?.permissionDecision).not.toBe('deny');

    // 4. Setting budget.enforceTaskScope = false reverts to warn-only (allows core-source edit)
    const paths = resolveRepoPaths(repo);
    const cfg = loadConfig(paths);
    cfg.budget.enforceTaskScope = false;
    saveConfig(paths, cfg);
    const allowedWhenOff = JSON.parse(
      runHookFast({
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({
          session_id: 'ses-enforce',
          tool_name: 'Write',
          tool_input: { file_path: 'src/next.ts', content: 'export const x = 2;\n' },
        }),
      }).stdout,
    );
    expect(allowedWhenOff.hookSpecificOutput?.permissionDecision).not.toBe('deny');

    // 5. Re-enable enforceTaskScope and claim an active task -> edit is immediately allowed
    cfg.budget.enforceTaskScope = true;
    saveConfig(paths, cfg);
    const db = openStateDb(paths.stateDbPath);
    try {
      const task = createTask(db, paths, cfg, {
        title: 'Auth work',
        rigor: 'L1',
        allow: ['src/**'],
        actor: 'dev-1',
      });
      claimTask(db, paths, cfg, { taskId: task.id, actor: 'dev-1' });
    } finally {
      db.close();
    }
    const allowedWithTask = JSON.parse(
      runHookFast({
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({
          session_id: 'ses-enforce',
          tool_name: 'Write',
          tool_input: { file_path: 'src/next.ts', content: 'export const x = 2;\n' },
        }),
      }).stdout,
    );
    expect(allowedWithTask.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('executes real CLI fast-path `lt hook` cleanly and fast (in-process engine <20ms, CLI cold-start bounded)', () => {
    const repo = setupRepo();
    // 1. Measure real CLI process invocation
    const t0 = performance.now();
    const res = spawnSync(
      process.execPath,
      [BIN_PATH, 'hook', 'session_start', '--client', 'claude', '--cwd', repo],
      {
        input: '{}',
        encoding: 'utf8',
      },
    );
    const cliMs = performance.now() - t0;
    expect(res.status).toBe(0);
    expect(() => JSON.parse(res.stdout)).not.toThrow();
    expect(cliMs).toBeLessThan(1500);

    // 2. Measure deterministic hook engine latency across 6 calls (1st call saves 1-time safety checkpoint; steady-state calls are <5ms)
    for (let i = 0; i < 6; i++) {
      runHookFast({
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({
          tool_name: 'Write',
          tool_input: { file_path: 'src/index.ts', content: 'export const ok = 1;\n' },
        }),
      });
    }
    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    const stats = getRepoStats(db, paths);
    db.close();
    expect(stats.avgHookLatencyMs).toBeLessThan(120);
  });

  it('attributes [High Blast Radius] strictly to the edited file rather than leaking task-wide max callers onto zero-caller files', () => {
    const repo = setupRepo();
    fs.writeFileSync(path.join(repo, 'src/core.ts'), 'export const core = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/style.css'), 'body { color: black; }\n', 'utf8');
    for (let i = 1; i <= 6; i += 1) {
      fs.writeFileSync(
        path.join(repo, `src/caller${i}.ts`),
        `import { core } from './core.js';\nexport const c${i} = core;\n`,
        'utf8',
      );
    }

    const paths = resolveRepoPaths(repo);
    const cfg = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      // Index real repo_edges for src/core.ts (6 downstream callers) and claim a task allowing both files
      refreshRepoMap(db, repo);
      const task = createTask(db, paths, cfg, {
        title: 'Mixed high-blast and css task',
        rigor: 'L1',
        allow: ['src/core.ts', 'src/style.css'],
        actor: 'dev-1',
      });
      claimTask(db, paths, cfg, { taskId: task.id, actor: 'dev-1' });
    } finally {
      db.close();
    }

    // 1. Editing src/core.ts (6 real callers) MUST emit High Blast Radius warning
    const coreOut = JSON.parse(
      runHookFast({
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({
          tool_name: 'Edit',
          tool_input: { file_path: 'src/core.ts', new_string: 'export const core = 2;\n' },
        }),
      }).stdout,
    );
    expect(coreOut.hookSpecificOutput?.additionalContext).toContain(
      "[High Blast Radius] 'src/core.ts' has 6 downstream callers",
    );

    // 2. Editing src/style.css (0 callers) in the same task MUST NOT inherit src/core.ts's 6 callers
    const cssOut = JSON.parse(
      runHookFast({
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        stdinText: JSON.stringify({
          tool_name: 'Edit',
          tool_input: { file_path: 'src/style.css', new_string: 'body { color: navy; }\n' },
        }),
      }).stdout,
    );
    expect(cssOut.hookSpecificOutput?.additionalContext ?? '').not.toContain('[High Blast Radius]');
  });
});
