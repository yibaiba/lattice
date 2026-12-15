import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyRulePackToRepo,
  initProject,
  listAvailableRulePacks,
  scanRepoForRulePack,
} from '@lattice/adapters';
import {
  claimTask,
  completeStep,
  createCheckpoint,
  createTask,
  evaluateHookEvent,
  getTaskById,
  loadConfig,
  loadLocalIdentity,
  openStateDb,
  resolveRepoPaths,
  runDeterministicGate,
  runRepoDoctor,
  saveLesson,
  submitTask,
  transitionTask,
} from '@lattice/core';
import { startWarRoomServer } from '@lattice/ui';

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

describe('P2-D: Team Rule Packs & Zero-Dependency Local War Room Control Plane', () => {
  it('applies built-in nestjs-layered & custom YAML packs and enforces layer/HTTP rules in real-time hooks', () => {
    const home = makeTempDir('lattice-p2d-pack-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-p2d-pack-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.mkdirSync(path.join(repo, 'apps/api/src/kernel'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'apps/api/src/interaction'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'apps/api/src/kernel/clock.ts'),
      'export const now = () => 1;\n',
      'utf8',
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({
      cwd: repo,
      targets: ['claude'],
      auto: true,
      packs: ['nestjs-layered'],
      actor: 'arch-1',
    });

    const paths = resolveRepoPaths(repo);
    const available = listAvailableRulePacks(paths);
    expect(available.some((p) => p.name === 'nestjs-layered')).toBe(true);
    expect(available.some((p) => p.name === 'ts-esm-strict')).toBe(true);
    expect(available.some((p) => p.name === 'python-pytest')).toBe(true);

    // Custom YAML pack inside .lattice/packs/
    fs.mkdirSync(path.join(paths.latticeDir, 'packs'), { recursive: true });
    fs.writeFileSync(
      path.join(paths.latticeDir, 'packs', 'custom-team.yaml'),
      `name: custom-team
description: Custom team guard
rules:
  - id: custom-no-alert
    when: pre_edit
    paths: ["**/*.ts"]
    forbidRegex: "\\\\balert\\\\("
    action: block
    message: Do not use window.alert
`,
      'utf8',
    );
    const applied = applyRulePackToRepo(paths, 'custom-team');
    expect(applied.addedRules).toHaveLength(1);

    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      expect(runRepoDoctor(db, paths).every((c) => c.ok)).toBe(true);

      // 1. NestJS layered pack blocks @Delete() in controller
      const ctrlBlock = evaluateHookEvent(db, paths, config, identity, {
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Write',
        filePath: path.join(repo, 'apps/api/src/interaction/task.controller.ts'),
        content: "@Controller('api')\nexport class TaskCtrl { @Delete('task') del() {} }\n",
        raw: {},
      });
      expect(ctrlBlock.decision).toBe('deny');
      expect(ctrlBlock.ruleId).toBe('pack-nest-action-http-only');

      // 2. NestJS layered pack blocks kernel -> business import
      const layerBlock = evaluateHookEvent(db, paths, config, identity, {
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Write',
        filePath: path.join(repo, 'apps/api/src/kernel/clock.ts'),
        content: "import { x } from '../business/order.js';\nexport const y = x;\n",
        raw: {},
      });
      expect(layerBlock.decision).toBe('deny');
      expect(layerBlock.ruleId).toBe('pack-nest-kernel-layer');

      // 3. Custom pack blocks alert()
      const customBlock = evaluateHookEvent(db, paths, config, identity, {
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Write',
        filePath: path.join(repo, 'apps/api/src/kernel/clock.ts'),
        content: 'alert("hi");\n',
        raw: {},
      });
      expect(customBlock.decision).toBe('deny');
      expect(customBlock.ruleId).toBe('custom-no-alert');
    } finally {
      db.close();
    }
  });

  it('serves zero-dependency War Room HTML + JSON APIs + live SSE + 1-click Approve/Reject, Fork & Graduate', async () => {
    const home = makeTempDir('lattice-p2d-ui-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-p2d-ui-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/index.ts'), 'export const v = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({ cwd: repo, targets: ['claude'], auto: true, actor: 'dev-1' });
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init lattice']);

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    let taskId = '';
    let ckptId = '';
    try {
      const task = createTask(db, paths, config, {
        title: 'War Room Demo Task',
        rigor: 'L2',
        allow: ['src/**'],
        steps: [{ id: 'S1', title: 'Update index' }],
        actor: 'arch-1',
        role: 'architect',
      });
      taskId = task.id;
      transitionTask(db, paths, config, task.id, 'ready', 'arch-1', 'architect');
      claimTask(db, paths, config, { taskId: task.id, actor: 'dev-1', modelFamily: 'gemini' });
      const ckpt = createCheckpoint(db, paths, { taskId: task.id, label: 'clean-v1' });
      ckptId = ckpt.id;

      fs.writeFileSync(path.join(repo, 'src/index.ts'), 'export const v = 2;\n', 'utf8');
      git(repo, ['add', 'src/index.ts']);
      git(repo, ['commit', '-m', 'feat: v2']);
      completeStep(db, paths, config, task.id, 'S1', 'dev-1');
      runDeterministicGate(db, paths, config, { taskId: task.id, actor: 'dev-1' });
      submitTask(db, paths, config, { taskId: task.id, actor: 'dev-1' });

      // Seed a recurring vaccine eligible for UI 1-click graduation
      const les = saveLesson(db, paths, config, {
        actor: 'dev-1',
        topicKey: 'ui-grad-test',
        pathGlobs: ['src/**'],
        trigger: 'bad api',
        rule: 'Never use `document.write(` in UI code',
      });
      db.prepare('UPDATE lessons SET hit_count = 4 WHERE id = ?').run(les.id);
    } finally {
      db.close();
    }

    const handle = await startWarRoomServer({ cwd: repo, port: 0 });
    try {
      // 1. HTML page serves cleanly with CSP & modern color-scheme meta
      const htmlRes = await fetch(handle.url + '/');
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('<meta name="color-scheme" content="light dark" />');
      expect(html).toContain('<dialog id="reject-dialog"');
      expect(html).toContain('id="lang-switch"');
      expect(html).toContain('data-lang="zh"');
      expect(html).toContain('Lattice 控制台');
      expect(html).toContain('任务与 DAG');
      expect(html).toContain('运行波次');

      // 2. GetSnapshot aggregates repo, tasks, graduation queue, and doctor checks
      const snapRes = await fetch(handle.url + '/api/GetSnapshot');
      expect(snapRes.status).toBe(200);
      const snap = (await snapRes.json()) as {
        repos: Array<{ repoRoot: string }>;
        activeRepo: {
          tasks: Array<{ id: string }>;
          graduationCandidates: Array<{ lesson: { id: string } }>;
        };
      };
      expect(snap.repos.length).toBeGreaterThanOrEqual(1);
      expect(snap.activeRepo.tasks.some((t) => t.id === taskId)).toBe(true);
      expect(snap.activeRepo.graduationCandidates).toHaveLength(1);

      // 3. GetTaskDetail returns explain brief + replay
      const detailRes = await fetch(
        `${handle.url}/api/GetTaskDetail?taskId=${encodeURIComponent(taskId)}`,
      );
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        explain: { markdown: string };
        replay: { entries: unknown[] };
      };
      expect(detail.explain.markdown).toContain('War Room Demo Task');
      expect(detail.replay.entries.length).toBeGreaterThan(0);

      // 4. POST /api/RecordVerdict approves review and persists into stream.jsonl / SQLite
      const approveRes = await fetch(handle.url + '/api/RecordVerdict', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId,
          kind: 'review',
          decision: 'approve',
          actor: 'reviewer-ui',
          role: 'admin',
          summary: 'LGTM',
        }),
      });
      expect(approveRes.status).toBe(200);
      const dbCheck = openStateDb(paths.stateDbPath);
      expect(getTaskById(dbCheck, taskId)?.status).toBe('verifying');
      dbCheck.close();

      // 5. POST /api/GraduateVaccines promotes the 4-hit vaccine directly into lattice.yaml!
      const gradRes = await fetch(handle.url + '/api/GraduateVaccines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ minHits: 3 }),
      });
      expect(gradRes.status).toBe(200);
      expect(loadConfig(paths).rules.some((r) => r.id.includes('ui-grad-test'))).toBe(true);

      // 6. POST /api/ForkCheckpoint reversibly rolls back working tree via UI
      const forkRes = await fetch(handle.url + '/api/ForkCheckpoint', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ checkpointId: ckptId, reason: 'UI fork test' }),
      });
      expect(forkRes.status).toBe(200);
      expect(fs.readFileSync(path.join(repo, 'src/index.ts'), 'utf8')).toBe(
        'export const v = 1;\n',
      );
    } finally {
      await handle.close();
    }
  });

  it('scans repo stack, layers, and AGENTS.md via lt pack scan & auto-applies tailored rules in lt init --auto', () => {
    const binPath = path.resolve(import.meta.dirname, '../../packages/cli/dist/bin.js');

    // 1. Realistic layered NestJS + React + Prisma + NodeNext ESM monorepo
    const repo = makeTempDir('lattice-pack-scan-');
    git(repo, ['init', '-b', 'main']);
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify(
        {
          name: 'acme-platform',
          type: 'module',
          scripts: { 'ci:local': 'pnpm test', test: 'node --test' },
          dependencies: { '@nestjs/core': '^11.0.0', react: '^19.0.0', prisma: '^6.0.0' },
          devDependencies: { typescript: '^5.8.0' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    fs.writeFileSync(
      path.join(repo, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { moduleResolution: 'NodeNext', strict: true } }),
    );
    fs.writeFileSync(
      path.join(repo, 'AGENTS.md'),
      [
        '# Repo Rules',
        'API layers are kernel -> platform -> core -> business -> interaction; lower layers cannot import higher layers.',
        'Do not use PUT, PATCH, DELETE decorators; use GET/POST /api/{Action}.',
        'Avoid console.log in runtime code; use structured logger.',
        'Keep AUTH_DEV_FAKE and LLM_FAKE off outside tests.',
      ].join('\n'),
    );
    for (const layer of ['kernel', 'platform', 'core', 'business', 'interaction']) {
      fs.mkdirSync(path.join(repo, 'apps/api/src', layer), { recursive: true });
      fs.writeFileSync(
        path.join(repo, 'apps/api/src', layer, 'index.ts'),
        'export const ok = 1;\n',
      );
    }
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init monorepo']);

    // Read-only scan before init
    const scanned = scanRepoForRulePack(repo);
    const ruleIds = scanned.pack.rules.map((r) => r.id);
    expect(ruleIds).toContain('scan-ts-no-eval');
    expect(ruleIds).toContain('scan-ts-esm-js-ext');
    expect(ruleIds).toContain('scan-layer-kernel');
    expect(ruleIds).toContain('scan-layer-platform');
    expect(ruleIds).toContain('scan-layer-core');
    expect(ruleIds).toContain('scan-layer-business');
    expect(ruleIds).toContain('scan-nest-action-http-only');
    expect(ruleIds).toContain('scan-doc-isolate-fake-flags');
    expect(ruleIds).toContain('scan-doc-no-console-log');
    expect(ruleIds).toContain('scan-react-no-dangerous-html');
    expect(ruleIds).toContain('scan-db-no-destructive-sql');
    expect(scanned.evidence.length).toBe(scanned.pack.rules.length);

    // `lt init --auto` automatically populates gate commands + scanned rules with zero prompts
    const initOut = spawnSync(
      process.execPath,
      [binPath, '--cwd', repo, '--json', 'init', '--auto', '--claude'],
      { encoding: 'utf8' },
    );
    expect(initOut.status, initOut.stderr).toBe(0);

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    expect(config.gates.commands.map((c) => c.cmd)).toContain('pnpm ci:local');
    expect(config.rules.some((r) => r.id === 'scan-layer-kernel')).toBe(true);
    expect(config.rules.some((r) => r.id === 'scan-nest-action-http-only')).toBe(true);

    // Verify auto-scanned rules enforce immediately via Hook engine
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const layerViolation = evaluateHookEvent(db, paths, config, identity, {
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Write',
        filePath: 'apps/api/src/kernel/bad.ts',
        content: "import { x } from '../business/order.js';\n",
      });
      expect(layerViolation.decision).toBe('deny');
      expect(layerViolation.ruleId).toBe('scan-layer-kernel');
    } finally {
      db.close();
    }

    // `lt pack scan --save --apply` exports editable YAML pack and stays idempotent on apply
    const scanCli = spawnSync(
      process.execPath,
      [
        binPath,
        '--cwd',
        repo,
        '--json',
        'pack',
        'scan',
        '--save',
        '--apply',
        '--name',
        'acme-pack',
      ],
      { encoding: 'utf8' },
    );
    expect(scanCli.status, scanCli.stderr).toBe(0);
    const scanJson = JSON.parse(scanCli.stdout) as {
      savedPath: string | null;
      applied: { addedRules: number };
    };
    expect(scanJson.savedPath).toBe(path.join(paths.latticeDir, 'packs', 'acme-pack.yaml'));
    expect(fs.existsSync(scanJson.savedPath!)).toBe(true);
    expect(scanJson.applied.addedRules).toBe(0);

    // 2. Vite/bundler TypeScript project (`moduleResolution: bundler`) must NOT emit false-positive .js ext rule
    const viteRepo = makeTempDir('lattice-vite-scan-');
    fs.writeFileSync(
      path.join(viteRepo, 'package.json'),
      JSON.stringify({
        name: 'vite-web',
        type: 'module',
        dependencies: { react: '^19.0.0' },
        devDependencies: { typescript: '^5.8.0', vite: '^6.0.0' },
      }),
    );
    fs.writeFileSync(
      path.join(viteRepo, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { moduleResolution: 'bundler' } }),
    );
    const viteScanned = scanRepoForRulePack(viteRepo);
    expect(viteScanned.pack.rules.some((r) => r.id === 'scan-ts-esm-js-ext')).toBe(false);
    expect(viteScanned.pack.rules.some((r) => r.id === 'scan-react-no-dangerous-html')).toBe(true);
  });
});
