import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectRepoProfile, initProject } from '@lattice/adapters';
import {
  claimTask,
  computeBlastRadius,
  createTask,
  createManagedWorktree,
  initLivingSpec,
  loadConfig,
  loadLocalIdentity,
  openStateDb,
  evaluateHookEvent,
  resolveRepoPaths,
  runDeterministicGate,
  runLlmAutoDream,
  runMergeQueue,
  saveSessionMemory,
  sliceReference,
  submitTask,
  truncateUtf8Bytes,
} from '@lattice/core';

const CLI_BIN = path.resolve(process.cwd(), 'packages/cli/dist/bin.js');
const tmpDirs: string[] = [];

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function runCli(
  cwd: string,
  args: string[],
  envExtra: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...envExtra },
    timeout: 30_000,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function makeTempGitRepo(prefix = 'lattice-df20-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@lattice.dev']);
  git(dir, ['config', 'user.name', 'Tester']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/index.ts'), 'export const ok = true;\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup races
    }
  }
});

describe('20-run deep dogfooding fixes (Runs 11–30)', () => {
  it('blocks relative & nested symlinks escaping repo root or targeting .env in pre_tool hook (P0)', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-sym-parent-'));
    tmpDirs.push(parent);
    const repo = path.join(parent, 'repo');
    const outside = path.join(parent, 'repo-secret');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'vault.txt'), 'TOP_SECRET=1\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.env'), 'DB_PASS=secret\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/app.ts'), 'export const x = 1;\n', 'utf8');
    fs.symlinkSync(path.join(outside, 'vault.txt'), path.join(repo, 'src/out-link.ts'));
    fs.symlinkSync(outside, path.join(repo, 'src/ext-dir'));
    fs.symlinkSync(path.join(repo, '.env'), path.join(repo, 'src/env-link.ts'));

    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@lattice.dev']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['add', 'src/app.ts']);
    git(repo, ['commit', '-m', 'init']);
    initProject({ cwd: repo, actor: 'dev', targets: [] });

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const task = createTask(db, paths, config, {
        title: 'Edit src',
        rigor: 'L1',
        actor: 'dev',
        allowGlobs: ['src/**'],
        strictBoundary: true,
      });
      claimTask(db, paths, config, { taskId: task.id, actor: 'dev' });

      const identity = loadLocalIdentity(paths);
      // Relative symlink pointing outside repo -> fail-closed deny even with LATTICE_BYPASS=1
      const prevBypass = process.env.LATTICE_BYPASS;
      process.env.LATTICE_BYPASS = '1';
      try {
        const relOut = evaluateHookEvent(db, paths, config, identity, {
          event: 'pre_tool',
          client: 'claude',
          cwd: repo,
          toolName: 'Edit',
          filePath: 'src/out-link.ts',
        });
        expect(relOut.decision).toBe('deny');
        expect(relOut.ruleId).toBe('symlink-repo-escape');

        // Non-existent file inside a symlinked directory escaping repo -> also fail-closed deny
        const nestedOut = evaluateHookEvent(db, paths, config, identity, {
          event: 'pre_tool',
          client: 'claude',
          cwd: repo,
          toolName: 'Write',
          filePath: 'src/ext-dir/new-subdir/pwn.ts',
        });
        expect(nestedOut.decision).toBe('deny');
        expect(nestedOut.ruleId).toBe('symlink-repo-escape');
      } finally {
        if (prevBypass === undefined) delete process.env.LATTICE_BYPASS;
        else process.env.LATTICE_BYPASS = prevBypass;
      }

      // Relative symlink inside repo pointing to .env -> resolved to '.env' and blocked as forbidden-repo-path
      const envLink = evaluateHookEvent(db, paths, config, identity, {
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Edit',
        filePath: 'src/env-link.ts',
      });
      expect(envLink.decision).toBe('deny');
      expect(envLink.ruleId).toBe('forbidden-repo-path');
    } finally {
      db.close();
    }
  });

  it('prevents symlink escape and sibling-directory prefix collision in sliceReference (P0)', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-slice-sec-'));
    tmpDirs.push(parent);
    const repo = path.join(parent, 'repo');
    const sibling = path.join(parent, 'repo-secret');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'vault.txt'), 'SIBLING_SECRET=42\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/ok.ts'), 'export const ok = 1;\n', 'utf8');
    fs.symlinkSync(path.join(sibling, 'vault.txt'), path.join(repo, 'src/link.ts'));

    const symRes = sliceReference(repo, 'src/link.ts');
    expect(symRes.found).toBe(false);
    expect(symRes.error).toContain('symlink');

    const sibRes = sliceReference(repo, '../repo-secret/vault.txt');
    expect(sibRes.found).toBe(false);
    expect(sibRes.error).toContain('escapes repository root');

    const okRes = sliceReference(repo, 'src/ok.ts');
    expect(okRes.found).toBe(true);
    expect(okRes.content).toContain('export const ok = 1');
  });

  it('falls back gracefully on malformed braced JSON in runLlmAutoDream (P1)', () => {
    const repo = makeTempGitRepo('lattice-dream-');
    initProject({ cwd: repo, actor: 'dev', targets: [] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      saveSessionMemory(db, paths, config, { actor: 'dev', summary: 'WAL mode enabled' });
      const bad = runLlmAutoDream(db, paths, config, {
        commandOverride: `node -e "console.log('{bad json}')"`,
      });
      expect(bad.factsUpserted).toBe(0);
      expect(bad.skippedReason).toMatch(/malformed JSON/i);

      const good = runLlmAutoDream(db, paths, config, {
        commandOverride: `node -e "console.log(JSON.stringify({newFacts:[{topicKey:'db.journal',value:'WAL'}],mergeLessons:[],deprecateSessionIds:[]}))"`,
      });
      expect(good.skippedReason).toBeUndefined();
      expect(good.factsUpserted).toBe(1);
    } finally {
      db.close();
    }
  });

  it('exempts untracked AI client harness dirs during merge-queue clean check (P1)', () => {
    const repo = makeTempGitRepo('lattice-mq-harness-');
    // Initialize with all client adapters (.claude, .codex, .pi, .agents, .cursor, .gemini) and leave hidden harness dirs untracked
    initProject({
      cwd: repo,
      actor: 'dev',
      targets: ['claude', 'codex', 'pi', 'cursor', 'gemini', 'antigravity'],
    });
    // Commit AGENTS.md (doc file), leaving .lattice/.claude/.codex/.pi/.agents/.cursor/.gemini untracked
    if (fs.existsSync(path.join(repo, 'AGENTS.md'))) {
      git(repo, ['add', 'AGENTS.md']);
      git(repo, ['commit', '-m', 'add AGENTS.md']);
    }

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const task = createTask(db, paths, config, {
        title: 'Add helper',
        rigor: 'L1',
        actor: 'dev',
        allowGlobs: ['src/**'],
      });
      const wt = createManagedWorktree(db, paths, config, {
        taskId: task.id,
        role: 'implementer',
        actor: 'dev',
        branch: 'feat/helper',
      });
      claimTask(db, { ...paths, worktreeRoot: wt.path }, config, {
        taskId: task.id,
        actor: 'dev',
      });
      fs.writeFileSync(
        path.join(wt.path, 'src/helper.ts'),
        'export const help = () => 1;\n',
        'utf8',
      );
      git(wt.path, ['add', 'src/helper.ts']);
      git(wt.path, ['commit', '-m', 'add helper']);
      const wtPaths = {
        ...resolveRepoPaths(wt.path),
        streamPath: paths.streamPath,
        stateDbPath: paths.stateDbPath,
        latticeDir: paths.latticeDir,
        specsDir: paths.specsDir,
        changesDir: paths.changesDir,
        localDir: paths.localDir,
        localIdentityPath: paths.localIdentityPath,
      };
      const gate = runDeterministicGate(db, wtPaths, config, { taskId: task.id, actor: 'dev' });
      expect(gate.passed).toBe(true);
      submitTask(db, wtPaths, config, { taskId: task.id, actor: 'dev' });

      // Untracked .claude/.codex/.pi/.agents dirs exist in repo root, yet merge-queue must succeed!
      const mq = runMergeQueue(db, paths, config, { actor: 'dev' });
      expect(mq.mergedCount).toBe(1);
      expect(mq.failedCount).toBe(0);
    } finally {
      db.close();
    }
  });

  it('penetrates aliased TS barrel re-exports in computeBlastRadius (P2)', () => {
    const repo = makeTempGitRepo('lattice-blast-alias-');
    fs.mkdirSync(path.join(repo, 'packages/core/src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'apps/api/src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'tsconfig.base.json'),
      JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@core/*': ['packages/core/src/*'] } },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'packages/core/src/money.ts'),
      'export function toCents(n: number) { return Math.round(n * 100); }\nexport default class Money {}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'packages/core/src/index.ts'),
      'export { toCents as cents, default as MoneyBag } from "./money.js";\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'apps/api/src/bill.ts'),
      'import { cents } from "@core/index.js";\nexport const bill = (x: number) => cents(x);\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'apps/api/src/wallet.ts'),
      'import { MoneyBag } from "@core/index.js";\nexport const w = new MoneyBag();\n',
      'utf8',
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'add monorepo alias barrel']);
    initProject({ cwd: repo, actor: 'dev', targets: [] });

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const rep = computeBlastRadius(db, paths, config, 'packages/core/src/money.ts#toCents', {
        depth: 3,
      });
      const files = rep.impactedFiles.map((f) => f.file);
      expect(files).toContain('packages/core/src/index.ts');
      expect(files).toContain('apps/api/src/bill.ts');
      expect(files).not.toContain('apps/api/src/wallet.ts');

      // Default alias re-export propagates ONLY to wallet.ts, not bill.ts
      const defRep = computeBlastRadius(db, paths, config, 'packages/core/src/money.ts#default', {
        depth: 3,
      });
      const defFiles = defRep.impactedFiles.map((f) => f.file);
      expect(defFiles).toContain('packages/core/src/index.ts');
      expect(defFiles).toContain('apps/api/src/wallet.ts');
      expect(defFiles).not.toContain('apps/api/src/bill.ts');
    } finally {
      db.close();
    }
  });

  it('never emits U+FFFD replacement characters when truncating UTF-8 CJK/emoji text (P2)', () => {
    const sample = '中文测试🚀边界截断验证🎉ABC中文';
    const total = Buffer.byteLength(sample, 'utf8');
    for (let cap = 1; cap <= total; cap++) {
      const out = truncateUtf8Bytes(sample, cap);
      expect(out.includes('\uFFFD')).toBe(false);
      expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(cap);
    }

    const repo = makeTempGitRepo('lattice-utf8-slice-');
    fs.writeFileSync(
      path.join(repo, 'src/cn.ts'),
      `export const text = "${'中文边界截断测试🚀'.repeat(40)}";\n`,
      'utf8',
    );
    for (const cap of [31, 32, 33, 34, 101, 102, 103]) {
      const res = sliceReference(repo, 'src/cn.ts', cap);
      expect(res.found).toBe(true);
      expect(res.content.includes('\uFFFD')).toBe(false);
    }
  });

  it('detects dotnet (.csproj/.sln) inside polyglot sub-services (P2)', () => {
    const repo = makeTempGitRepo('lattice-dotnet-poly-');
    fs.mkdirSync(path.join(repo, 'services/billing'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'services/gateway'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'services/billing/Billing.csproj'), '<Project />\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'services/gateway/go.mod'), 'module gateway\n', 'utf8');

    const profile = detectRepoProfile(repo);
    expect(profile.ecosystem).toBe('polyglot');
    expect(profile.subEcosystems).toContain('dotnet');
    expect(profile.subEcosystems).toContain('go');
  });

  it('expands living spec domain in spec blast and exits non-zero on missing targets (P3)', () => {
    const repo = makeTempGitRepo('lattice-spec-blast-');
    fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src/api'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src/auth/jwt.ts'),
      'export function verifyJwt(t: string) { return t.length > 0; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src/api/middleware.ts'),
      'import { verifyJwt } from "../auth/jwt.js";\nexport const guard = (t: string) => verifyJwt(t);\n',
      'utf8',
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'add auth']);
    initProject({ cwd: repo, actor: 'dev', targets: [] });

    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    try {
      initLivingSpec(db, paths, { domain: 'auth', tracks: ['src/auth/**'] });
    } finally {
      db.close();
    }

    const domRes = runCli(repo, ['spec', 'blast', 'auth', '--json']);
    expect(domRes.status).toBe(0);
    const domJson = JSON.parse(domRes.stdout) as {
      exists: boolean;
      impactedFiles: Array<{ file: string }>;
      suggestedAllowGlobs: string[];
    };
    expect(domJson.exists).toBe(true);
    expect(domJson.impactedFiles.map((f) => f.file)).toContain('src/api/middleware.ts');
    expect(domJson.suggestedAllowGlobs).toContain('src/auth/jwt.ts');

    const missRes = runCli(repo, ['spec', 'blast', 'does-not-exist', '--json']);
    expect(missRes.status).toBe(1);
    const missJson = JSON.parse(missRes.stdout) as {
      exists: boolean;
      suggestedAllowGlobs: string[];
    };
    expect(missJson.exists).toBe(false);
    expect(missJson.suggestedAllowGlobs).toEqual([]);
  });
});
