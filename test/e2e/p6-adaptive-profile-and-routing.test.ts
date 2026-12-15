import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject, renderPiExtension } from '@lattice/adapters';
import { startWarRoomServer } from '@lattice/ui';
import {
  auditAgentsMdHygiene,
  buildSurgicalBrief,
  classifyModelToProfile,
  createTask,
  detectPreferredOllamaRunner,
  evaluateHookEvent,
  loadConfig,
  loadLocalIdentity,
  normalizeHookStdin,
  openStateDb,
  promoteChangeSpecToReady,
  readAimdState,
  readCodexDefaultModel,
  readLatestModelFromTranscript,
  recordAimdClean,
  resolveEffectiveProfile,
  detectInstalledHeadlessClients,
  resolveEffectiveRoute,
  validateWaveRouteReadiness,
  resolveRepoPaths,
  resolveWindowsShimExec,
  runDeterministicGate,
  runExecutionWave,
  runRepoDoctor,
  saveConfig,
  saveLesson,
  saveRoutingFile,
  type LatticeConfig,
} from '@lattice/core';

const CLI_BIN = path.resolve(process.cwd(), 'packages/cli/dist/bin.js');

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

function makeTempGitRepo(prefix = 'lattice-p6-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@lattice.dev']);
  git(dir, ['config', 'user.name', 'Lattice Tester']);
  fs.mkdirSync(path.join(dir, 'src/util'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src/auth'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'p6-test', type: 'module', version: '1.0.0' }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'src/util/math.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'src/auth/login.ts'),
    'export function verifyLogin(token: string): boolean {\n  return token.length > 0;\n}\n',
    'utf8',
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

describe('Phase 4: Adaptive Profile, AIMD, Risk Floor, Routing & Zero-Flag Wave', () => {
  const temps: string[] = [];

  afterEach(() => {
    while (temps.length > 0) {
      const d = temps.pop();
      if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('extracts models across clients, tail-reads transcript_path mid-session switches, and falls back safely', () => {
    const repo = makeTempGitRepo();
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-home-'));
    temps.push(repo, fakeHome);
    initProject({ cwd: repo, targets: ['claude', 'codex', 'pi', 'cursor'], actor: 'dev' });

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      // 1. Model classifier sanity (small/local checked before frontier)
      expect(classifyModelToProfile('gpt-6.3-astra')).toBe('frontier');
      expect(classifyModelToProfile('claude-opus-4-6')).toBe('frontier');
      expect(classifyModelToProfile('gpt-6-mini')).toBe('guided');
      expect(classifyModelToProfile('ollama/qwen2.5-coder:14b')).toBe('guided');
      expect(classifyModelToProfile('custom-corp-coder')).toBeUndefined();

      // 2. Cursor & Pi direct stdin model extraction (string + object forms)
      const cursorIn = normalizeHookStdin(
        'pre_tool',
        'cursor',
        JSON.stringify({ model: 'claude-opus-4', tool_name: 'edit_file', cwd: repo }),
        repo,
      );
      expect(cursorIn.modelId).toBe('claude-opus-4');

      const piObjIn = normalizeHookStdin(
        'pre_tool',
        'pi',
        JSON.stringify({
          model: { provider: 'ollama', id: 'qwen2.5-coder:14b' },
          tool_name: 'write',
          cwd: repo,
        }),
        repo,
      );
      expect(piObjIn.modelId).toBe('ollama/qwen2.5-coder:14b');

      // 3. Claude SessionStart caches session_id -> model; transcript_path 4KB tail-read catches mid-session /model switch
      const transcript = path.join(fakeHome, 'sess-1.jsonl');
      fs.writeFileSync(
        transcript,
        `${JSON.stringify({ type: 'assistant', model: 'claude-sonnet-4' })}\n`,
        'utf8',
      );
      const profStart = resolveEffectiveProfile(db, paths, config, identity, null, {
        client: 'claude',
        sessionId: 'sess-1',
        modelId: 'claude-sonnet-4',
        transcriptPath: transcript,
      });
      expect(profStart.profile).toBe('frontier');
      expect(profStart.modelFamily).toBe('claude');

      // Mid-session switch appended to transcript (even after large padding > 4KB)
      fs.appendFileSync(transcript, `${'x'.repeat(5000)}\n`, 'utf8');
      fs.appendFileSync(
        transcript,
        `${JSON.stringify({ type: 'assistant', model: 'claude-3-5-haiku' })}\n`,
        'utf8',
      );
      expect(readLatestModelFromTranscript(transcript)).toBe('claude-3-5-haiku');
      const profSwitched = resolveEffectiveProfile(db, paths, config, identity, null, {
        client: 'claude',
        sessionId: 'sess-1',
        transcriptPath: transcript,
      });
      expect(profSwitched.profile).toBe('guided');

      // 4. Codex safe config.toml fallback (only top-level `model = "..."`, ignores sections/secrets)
      fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
      fs.writeFileSync(
        path.join(fakeHome, '.codex', 'config.toml'),
        'model = "gpt-6.3-astra"\n[profiles.other]\nmodel = "ignored-in-section"\n',
        'utf8',
      );
      expect(readCodexDefaultModel(fakeHome)).toBe('gpt-6.3-astra');
      const codexProf = resolveEffectiveProfile(db, paths, config, identity, null, {
        client: 'codex',
        homeDir: fakeHome,
      });
      expect(codexProf.profile).toBe('frontier');
      expect(codexProf.modelFamily).toBe('openai');

      // 5. Antigravity "auto" is ignored cleanly -> balanced fallback
      const agyProf = resolveEffectiveProfile(db, paths, config, identity, null, {
        client: 'antigravity',
        modelId: 'auto',
      });
      expect(agyProf.modelId).toBeUndefined();
      expect(agyProf.profile).toBe('balanced');
    } finally {
      db.close();
    }
  });

  it('runs TCP AIMD escalation/relaxation, risk-floor protection, and preserves hard security blocks in quiet mode', () => {
    const repo = makeTempGitRepo();
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-home-'));
    temps.push(repo, fakeHome);
    const prevHome = process.env.LATTICE_HOME;
    process.env.LATTICE_HOME = fakeHome;

    try {
      initProject({ cwd: repo, targets: ['claude'], actor: 'dev' });
      const paths = resolveRepoPaths(repo);
      const config = loadConfig(paths);
      const identity = loadLocalIdentity(paths);
      const db = openStateDb(paths.stateDbPath);

      try {
        // 1. Frontier quiet mode suppresses noisy soft warn (todoInEdit) on non-sensitive file
        const softTodo = evaluateHookEvent(db, paths, config, identity, {
          event: 'pre_tool',
          client: 'codex',
          cwd: repo,
          sessionId: 'aimd-sess',
          modelId: 'gpt-6.3-astra',
          toolName: 'Write',
          filePath: 'src/util/math.ts',
          content:
            'export function add(a: number, b: number) {\n  // TODO: optimize later\n  return a + b;\n}\n',
        });
        expect(softTodo.decision).toBe('allow');
        expect(softTodo.additionalContext ?? '').not.toContain('Anti-Laziness Warn');

        // 2. Hard security & anti-laziness blocks stay 100% enforced even in quiet/frontier mode
        const forcePush = evaluateHookEvent(
          db,
          paths,
          config,
          { ...identity, mode: 'quiet' },
          {
            event: 'pre_tool',
            client: 'codex',
            cwd: repo,
            sessionId: 'aimd-sess',
            modelId: 'gpt-6.3-astra',
            toolName: 'Bash',
            command: 'git push --force origin main',
          },
        );
        expect(forcePush.decision).toBe('deny');
        expect(forcePush.ruleId).toBe('no-force-push');

        // 3. Risk floor: sensitive path `src/auth/login.ts` elevates frontier -> balanced so warnings stay active
        const authTodo = evaluateHookEvent(db, paths, config, identity, {
          event: 'pre_tool',
          client: 'codex',
          cwd: repo,
          sessionId: 'risk-sess',
          modelId: 'gpt-6.3-astra',
          toolName: 'Write',
          filePath: 'src/auth/login.ts',
          content:
            'export function verifyLogin(t: string) {\n  // TODO: add expiry\n  return t.length > 0;\n}\n',
        });
        expect(authTodo.decision).toBe('allow');
        expect(authTodo.additionalContext ?? '').toContain('Anti-Laziness Warn');

        // 4. High Blast Radius (>=5 callers in repo_edges) adds advisory even for frontier model
        for (let i = 1; i <= 5; i++) {
          db.prepare(
            'INSERT OR REPLACE INTO repo_edges(from_file, to_file, symbols_json, kind) VALUES (?, ?, ?, ?)',
          ).run(`src/caller${i}.ts`, 'src/util/math.ts', '["add"]', 'import');
        }
        const highBlastEdit = evaluateHookEvent(db, paths, config, identity, {
          event: 'pre_tool',
          client: 'codex',
          cwd: repo,
          sessionId: 'blast-sess',
          modelId: 'gpt-6.3-astra',
          toolName: 'Write',
          filePath: 'src/util/math.ts',
          content: 'export function add(a: number, b: number) { return a + b; }\n',
        });
        expect(highBlastEdit.additionalContext ?? '').toContain('High Blast Radius');

        // 5. TCP AIMD escalation: 2 hallucination strikes on a frontier model auto-tighten to guided!
        fs.writeFileSync(
          path.join(repo, 'src/util/bad.ts'),
          "import { nope } from './does-not-exist.js';\nexport const x = nope;\n",
          'utf8',
        );
        evaluateHookEvent(db, paths, config, identity, {
          event: 'post_tool',
          client: 'codex',
          cwd: repo,
          sessionId: 'aimd-sess',
          modelId: 'gpt-6.3-astra',
          toolName: 'Write',
          filePath: 'src/util/bad.ts',
        });
        const secondHit = evaluateHookEvent(db, paths, config, identity, {
          event: 'post_tool',
          client: 'codex',
          cwd: repo,
          sessionId: 'aimd-sess',
          modelId: 'gpt-6.3-astra',
          toolName: 'Write',
          filePath: 'src/util/bad.ts',
        });
        expect(secondHit.additionalContext ?? '').toContain('Auto-tightened to guided mode');
        expect(readAimdState(db, null, 'aimd-sess').escalated).toBe(true);

        const sessStart = evaluateHookEvent(db, paths, config, identity, {
          event: 'session_start',
          client: 'codex',
          cwd: repo,
          sessionId: 'aimd-sess',
          modelId: 'gpt-6.3-astra',
        });
        expect(sessStart.additionalContext ?? '').toContain('[Adaptive/guided');

        // 6. Additive relaxation: 5 clean actions decay strike -> clears escalation back to frontier
        recordAimdClean(db, { sessionId: 'aimd-sess', weight: 5 });
        expect(readAimdState(db, null, 'aimd-sess').escalated).toBe(false);
        const relaxed = resolveEffectiveProfile(db, paths, config, identity, null, {
          client: 'codex',
          sessionId: 'aimd-sess',
          modelId: 'gpt-6.3-astra',
        });
        expect(relaxed.profile).toBe('frontier');
      } finally {
        db.close();
      }
    } finally {
      if (prevHome === undefined) delete process.env.LATTICE_HOME;
      else process.env.LATTICE_HOME = prevHome;
    }
  });

  it('supports `lt mode`, `lt route` L1/L2 split, zero-flag `lt wave`, pre-baked surgical brief, and anti-sycophancy review', async () => {
    const repo = makeTempGitRepo();
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-home-'));
    temps.push(repo, fakeHome);
    const prevHome = process.env.LATTICE_HOME;
    process.env.LATTICE_HOME = fakeHome;

    try {
      initProject({ cwd: repo, targets: ['claude', 'codex', 'pi'], actor: 'dev' });
      const paths = resolveRepoPaths(repo);
      const cfg: LatticeConfig = loadConfig(paths);
      cfg.gates.commands = [];
      saveConfig(paths, cfg);

      // 1. CLI `lt mode` toggle & readback
      const mSet = runCli(repo, ['--json', 'mode', 'quiet'], { LATTICE_HOME: fakeHome });
      expect(mSet.status).toBe(0);
      expect(JSON.parse(mSet.stdout).mode).toBe('quiet');

      const mRead = runCli(repo, ['--json', 'mode'], { LATTICE_HOME: fakeHome });
      expect(mRead.status).toBe(0);
      expect(JSON.parse(mRead.stdout).profile).toBe('frontier');

      runCli(repo, ['mode', 'auto'], { LATTICE_HOME: fakeHome });

      // 2. Zero-config auto-detection (before any routing.yaml exists) picks distinct-family reviewer
      const autoRoute = resolveEffectiveRoute(undefined, cfg, ['codex', 'claude', 'pi']);
      expect(autoRoute.defaultWorker).toBe('claude');
      expect(autoRoute.reviewer).toBe('codex');
      expect(autoRoute.autoMerge).toBe(true);

      // 2a. Never auto-select gemini or antigravity for headless wave execution
      const noGeminiRoute = resolveEffectiveRoute(undefined, cfg, [
        'codex',
        'gemini',
        'antigravity',
      ]);
      expect(noGeminiRoute.defaultWorker).toBe('codex');
      expect(noGeminiRoute.reviewer).toBeUndefined();
      expect(noGeminiRoute.detectedHeadlessClients).toEqual(['codex']);

      // 2a-ii. detectInstalledHeadlessClients requires real executables on PATH (ignores stale ~/.claude dirs)
      const ghostHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-ghost-home-'));
      try {
        fs.mkdirSync(path.join(ghostHome, '.claude'), { recursive: true });
        fs.mkdirSync(path.join(ghostHome, '.codex'), { recursive: true });
        expect(detectInstalledHeadlessClients({ homeDir: ghostHome, pathEnv: '' })).toEqual([]);
      } finally {
        fs.rmSync(ghostHome, { recursive: true, force: true });
      }

      // 2a-iii. validateWaveRouteReadiness blocks guessing across multiple CLIs until `lt route` is saved
      const unconfiguredMulti = {
        ...autoRoute,
        sources: { ...autoRoute.sources, globalExists: false, localExists: false },
      };
      const multiCheck = validateWaveRouteReadiness(unconfiguredMulti);
      expect(multiCheck.ok).toBe(false);
      if (!multiCheck.ok) expect(multiCheck.error).toContain("Run 'lt route'");
      // Dry-run, explicit --target, single CLI, or saved routing.yaml all pass
      expect(validateWaveRouteReadiness(unconfiguredMulti, { dryRun: true }).ok).toBe(true);
      expect(validateWaveRouteReadiness(unconfiguredMulti, { hasExplicitTarget: true }).ok).toBe(
        true,
      );
      expect(
        validateWaveRouteReadiness({
          ...noGeminiRoute,
          sources: { ...noGeminiRoute.sources, globalExists: false, localExists: false },
        }).ok,
      ).toBe(true);
      expect(
        validateWaveRouteReadiness({
          ...unconfiguredMulti,
          sources: { ...unconfiguredMulti.sources, globalExists: true },
        }).ok,
      ).toBe(true);

      // 2b. CLI `lt route set` writes global `~/.lattice/routing.yaml` (isolated via LATTICE_HOME)
      const rSet = runCli(
        repo,
        [
          '--json',
          'route',
          'set',
          '--l1',
          'local-qwen',
          '--l2',
          'codex',
          '--reviewer',
          'claude',
          '--profile',
          'local-qwen=guided',
          'codex=frontier',
        ],
        { LATTICE_HOME: fakeHome },
      );
      expect(rSet.status).toBe(0);
      const rData = JSON.parse(rSet.stdout);
      expect(rData.resolved.l1Worker).toBe('local-qwen');
      expect(rData.resolved.l2Worker).toBe('codex');
      expect(rData.resolved.reviewer).toBe('claude');
      expect(rData.resolved.autoMerge).toBe(true);
      expect(rData.resolved.workerProfiles['local-qwen']).toBe('guided');

      // 3. Create L1 + L2 tasks + vaccine and verify `lt brief` + zero-flag `lt wave --dry-run`
      const db = openStateDb(paths.stateDbPath);
      try {
        saveLesson(db, paths, cfg, {
          actor: 'dev',
          trigger: 'util math rounding',
          rule: 'Always keep add() pure without side effects',
          fixPattern: 'Return a + b directly',
          pathGlobs: ['src/util/**'],
        });

        const tL1 = createTask(db, paths, cfg, {
          id: 'T-L1',
          title: 'Add subtract helper in util',
          rigor: 'L1',
          allow: ['src/util/**'],
          steps: [{ id: 'S1', title: 'Add subtract export' }],
          acs: [
            {
              id: 'AC-1',
              text: 'subtract works',
              kind: 'functional',
              verify: 'node -e "process.exit(0)"',
            },
          ],
          context: { common: ['src/util/math.ts#add'], implement: [], review: [], debug: [] },
          actor: 'architect',
        });

        const tL2 = createTask(db, paths, cfg, {
          id: 'T-L2',
          title: 'Harden auth token check',
          rigor: 'L2',
          allow: ['src/auth/**'],
          goal: 'Reject blank and whitespace-only auth tokens cleanly',
          steps: [{ id: 'S1', title: 'Reject whitespace tokens' }],
          acs: [
            {
              id: 'AC-1',
              text: 'Whitespace token rejected',
              kind: 'security',
              verify: 'node -e "process.exit(0)"',
            },
          ],
          context: {
            common: ['src/auth/login.ts#verifyLogin'],
            implement: [],
            review: [],
            debug: [],
          },
          actor: 'architect',
        });
        promoteChangeSpecToReady(db, paths, cfg, { taskId: tL2.id, actor: 'architect' });
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'chore: init lattice and tasks']);

        // Verify pre-baked surgical briefing pack
        const brief = buildSurgicalBrief(db, paths, cfg, tL1.id);
        expect(brief.compactText).toContain('[Lattice Surgical Brief (Open-Book Guided Pack)]');
        expect(brief.compactText).toContain('src/util/math.ts');
        expect(brief.compactText).toContain('Always keep add() pure');
        expect(brief.compactText).toContain('export function add');

        const briefCli = runCli(repo, ['brief', tL1.id], { LATTICE_HOME: fakeHome });
        expect(briefCli.status).toBe(0);
        expect(briefCli.stdout).toContain('Verified Symbols In Scope');

        // Zero-flag `lt wave --dry-run --json` uses global route defaults & splits L1/L2!
        const waveDry = runCli(repo, ['--json', 'wave', '--dry-run'], { LATTICE_HOME: fakeHome });
        expect(waveDry.status).toBe(0);
        const dryJson = JSON.parse(waveDry.stdout);
        expect(dryJson.autoMerge).toBe(true);
        const l1Dry = dryJson.wavesExecuted[0].outcomes.find(
          (o: { taskId: string }) => o.taskId === 'T-L1',
        );
        const l2Dry = dryJson.wavesExecuted[0].outcomes.find(
          (o: { taskId: string }) => o.taskId === 'T-L2',
        );
        expect(l1Dry.target).toBe('local-qwen');
        expect(l1Dry.profile).toBe('guided');
        expect(l2Dry.target).toBe('codex');
        expect(l2Dry.profile).toBe('frontier');

        // Real execution with mock drivers capturing LATTICE_PROFILE + prompt contents!
        const captureDir = path.join(fakeHome, 'captures');
        fs.mkdirSync(captureDir, { recursive: true });
        const mockWorkerScript = path.join(fakeHome, 'mock-worker.mjs');
        fs.writeFileSync(
          mockWorkerScript,
          `import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const taskId = process.env.LATTICE_TASK_ID || 'unknown';
const target = process.env.LATTICE_RELAY_TARGET || 'unknown';
const profile = process.env.LATTICE_PROFILE || '';
const prompt = process.env.LATTICE_RELAY_PROMPT || '';
fs.writeFileSync(${JSON.stringify(captureDir)} + '/' + taskId + '.json', JSON.stringify({ taskId, target, profile, prompt }));
if (taskId === 'T-L1') {
  fs.appendFileSync(path.join(process.cwd(), 'src/util/math.ts'), 'export function sub(a: number, b: number) { return a - b; }\\n');
} else {
  fs.appendFileSync(path.join(process.cwd(), 'src/auth/login.ts'), 'export const AUTH_HARDENED = true;\\n');
}
execFileSync('git', ['add', '.'], { cwd: process.cwd() });
execFileSync('git', ['commit', '-m', 'impl ' + taskId], { cwd: process.cwd() });
`,
          'utf8',
        );
        const mockReviewScript = path.join(fakeHome, 'mock-review.mjs');
        fs.writeFileSync(
          mockReviewScript,
          `import fs from 'node:fs';
const taskId = process.env.LATTICE_TASK_ID || 'unknown';
const profile = process.env.LATTICE_PROFILE || '';
const prompt = process.env.LATTICE_RELAY_PROMPT || '';
fs.writeFileSync(${JSON.stringify(captureDir)} + '/' + taskId + '-review.json', JSON.stringify({ taskId, profile, prompt }));
process.stdout.write(JSON.stringify({ decision: 'approve', summary: 'Verified diff cleanly', findings: [] }));
`,
          'utf8',
        );

        saveRoutingFile(path.join(fakeHome, 'routing.yaml'), {
          version: 1,
          l1Worker: 'local-qwen',
          l2Worker: 'codex',
          reviewer: 'claude',
          workerProfiles: { 'local-qwen': 'guided', codex: 'frontier', claude: 'frontier' },
          drivers: {
            'local-qwen': {
              command: process.execPath,
              args: [mockWorkerScript],
              modelFamily: 'other',
              profile: 'guided',
            },
          },
        });

        const waveRes = await runExecutionWave(db, paths, cfg, {
          target: 'codex',
          l1Target: 'local-qwen',
          l2Target: 'codex',
          reviewTarget: 'claude',
          workerProfiles: { 'local-qwen': 'guided', codex: 'frontier', claude: 'frontier' },
          commandOverride: `${JSON.stringify(process.execPath)} ${JSON.stringify(mockWorkerScript)}`,
          reviewCommandOverride: `${JSON.stringify(process.execPath)} ${JSON.stringify(mockReviewScript)}`,
          autoMerge: true,
        });

        expect(waveRes.wavesExecuted.length).toBeGreaterThanOrEqual(1);
        const capL1 = JSON.parse(fs.readFileSync(path.join(captureDir, 'T-L1.json'), 'utf8'));
        const capL2 = JSON.parse(fs.readFileSync(path.join(captureDir, 'T-L2.json'), 'utf8'));
        const capRev = JSON.parse(
          fs.readFileSync(path.join(captureDir, 'T-L2-review.json'), 'utf8'),
        );

        expect(capL1.target).toBe('local-qwen');
        expect(capL1.profile).toBe('guided');
        expect(capL1.prompt).toContain('[Lattice Surgical Brief (Open-Book Guided Pack)]');

        expect(capL2.target).toBe('codex');
        expect(capL2.profile).toBe('frontier');
        expect(capL2.prompt).not.toContain('[Lattice Surgical Brief (Open-Book Guided Pack)]');

        expect(capRev.profile).toBe('frontier');
        expect(capRev.prompt).toContain('[Audit Discipline - Evidence Over Deference]');

        // Dogfooding fix verification: L2 task T-L2 auto-verified (verifying -> merge_ready) and auto-merged!
        const tL2WaveOutcome = waveRes.wavesExecuted[0]?.outcomes.find((o) => o.taskId === 'T-L2');
        expect(tL2WaveOutcome?.finalTaskStatus).toBe('merge_ready');
        expect(waveRes.wavesExecuted[0]?.mergeReport?.mergedCount).toBe(2);
        expect(fs.readFileSync(path.join(repo, 'src/auth/login.ts'), 'utf8')).toContain(
          'AUTH_HARDENED',
        );
      } finally {
        db.close();
      }
    } finally {
      if (prevHome === undefined) delete process.env.LATTICE_HOME;
      else process.env.LATTICE_HOME = prevHome;
    }
  });

  it('audits AGENTS.md bloat in `lt doctor` and forwards live `ctx.model` in Pi extension', () => {
    const repo = makeTempGitRepo();
    temps.push(repo);
    initProject({ cwd: repo, targets: ['pi'], actor: 'dev' });

    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    try {
      // Freshly initialized AGENTS.md is lean (<15 lines) -> passes hygiene check
      const cleanChecks = runRepoDoctor(db, paths);
      const cleanHygiene = cleanChecks.find((c) => c.name === 'agents-md-hygiene');
      expect(cleanHygiene?.ok).toBe(true);

      // Bloated AGENTS.md (>150 non-empty lines + boilerplate summary mandate) -> warns cleanly
      const bloatedLines = [
        '# Bloated Rules',
        'Always end every response with a summary and next steps.',
        ...Array.from({ length: 165 }, (_, i) => `- Generic style rule #${i + 1}`),
      ].join('\n');
      fs.writeFileSync(path.join(repo, 'AGENTS.md'), bloatedLines, 'utf8');

      const bloatedCheck = auditAgentsMdHygiene(repo);
      expect(bloatedCheck.ok).toBe(false);
      expect(bloatedCheck.detail).toContain('bloated');
      expect(bloatedCheck.detail).toContain('forced-response-summary');

      // Gate emits non-blocking mutation hint on high-risk path
      fs.appendFileSync(path.join(repo, 'src/auth/login.ts'), '\nexport const v = 2;\n');
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'touch auth']);
      const cfg = loadConfig(paths);
      cfg.gates.commands = [];
      const gate = runDeterministicGate(db, paths, cfg, {
        baseRef: 'HEAD~1',
        actor: 'dev',
      });
      expect(gate.passed).toBe(true);
      expect(gate.issues.some((i) => i.ruleId === 'high-risk-mutate-hint')).toBe(true);

      // Pi extension forwards live ctx.model & subscribes to model_select
      const piCode = renderPiExtension('lattice');
      expect(piCode).toContain("pi.on('model_select'");
      expect(piCode).toContain('formatPiModel');
      expect(piCode).toContain('withModel');
    } finally {
      db.close();
    }
  });

  it('guards review regression fixes: --no-reviewer persistence, local auto over global strict, --worker sync, uninitialized lt mode, and JSONL-safe transcript tail', () => {
    const repo = makeTempGitRepo();
    const uninitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-uninit-'));
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-home-'));
    temps.push(repo, uninitDir, fakeHome);

    // 1. Uninitialized dir: `lt mode` does not create .lattice/, and local write fails cleanly
    const uninitRead = runCli(uninitDir, ['--json', 'mode'], { LATTICE_HOME: fakeHome });
    expect(uninitRead.status).toBe(0);
    expect(JSON.parse(uninitRead.stdout).initialized).toBe(false);
    expect(fs.existsSync(path.join(uninitDir, '.lattice'))).toBe(false);

    const uninitWrite = runCli(uninitDir, ['mode', 'quiet'], { LATTICE_HOME: fakeHome });
    expect(uninitWrite.status).toBe(1);
    expect(fs.existsSync(path.join(uninitDir, '.lattice'))).toBe(false);

    // 2. Global `strict` overridden cleanly by repo-local `lt mode auto`
    initProject({ cwd: repo, targets: ['claude'], actor: 'dev' });
    expect(runCli(repo, ['mode', 'strict', '--global'], { LATTICE_HOME: fakeHome }).status).toBe(0);
    const inherited = JSON.parse(
      runCli(repo, ['--json', 'mode'], { LATTICE_HOME: fakeHome }).stdout,
    );
    expect(inherited.mode).toBe('strict');
    expect(inherited.profile).toBe('guided');

    expect(runCli(repo, ['mode', 'auto'], { LATTICE_HOME: fakeHome }).status).toBe(0);
    const overridden = JSON.parse(
      runCli(repo, ['--json', 'mode'], { LATTICE_HOME: fakeHome }).stdout,
    );
    expect(overridden.mode).toBe('auto');
    expect(overridden.profile).toBe('balanced');

    // 3. `--no-reviewer` persists opt-out even when multiple CLIs are detected; `--worker` updates L1/L2
    expect(
      runCli(repo, ['route', 'set', '--l1', 'pi', '--l2', 'claude', '--reviewer', 'codex'], {
        LATTICE_HOME: fakeHome,
      }).status,
    ).toBe(0);
    const noRev = JSON.parse(
      runCli(repo, ['--json', 'route', 'set', '--no-reviewer', '--worker', 'codex'], {
        LATTICE_HOME: fakeHome,
      }).stdout,
    );
    expect(noRev.resolved.l1Worker).toBe('codex');
    expect(noRev.resolved.l2Worker).toBe('codex');
    expect(noRev.resolved.reviewer).toBeUndefined();

    // Re-read through resolveEffectiveRoute with multiple detected CLIs -> reviewer MUST remain undefined!
    const prevHome = process.env.LATTICE_HOME;
    process.env.LATTICE_HOME = fakeHome;
    try {
      const rechecked = resolveEffectiveRoute(
        resolveRepoPaths(repo),
        loadConfig(resolveRepoPaths(repo)),
        ['claude', 'codex', 'pi'],
      );
      expect(rechecked.reviewer).toBeUndefined();
      expect(rechecked.l1Worker).toBe('codex');
      expect(rechecked.l2Worker).toBe('codex');
    } finally {
      if (prevHome === undefined) delete process.env.LATTICE_HOME;
      else process.env.LATTICE_HOME = prevHome;
    }

    // 4. Transcript JSONL parser ignores `"model"` embedded inside tool output strings
    const transcript = path.join(fakeHome, 'tool-noise.jsonl');
    fs.writeFileSync(
      transcript,
      [
        JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4' } }),
        JSON.stringify({
          type: 'tool_result',
          content: 'stdout example: {"model":"ollama/qwen-7b"} should NOT fool parser',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    expect(readLatestModelFromTranscript(transcript)).toBe('claude-opus-4');

    // 5. `runDeterministicGate(..., { profile: 'guided' })` honors explicit worker profile
    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    try {
      const cfg = loadConfig(paths);
      cfg.gates.commands = [];
      const t = createTask(db, paths, cfg, {
        id: 'T-GUIDED-GATE',
        title: 'Check explicit profile gate',
        rigor: 'L1',
        allow: ['src/util/**'],
        steps: [{ id: 'S1', title: 'Touch math' }],
        acs: [
          {
            id: 'AC-1',
            text: 'ok',
            kind: 'functional',
            verify: 'node -e "process.exit(0)"',
          },
        ],
        actor: 'dev',
      });
      fs.appendFileSync(path.join(repo, 'src/util/math.ts'), 'export const k = 42;\n');
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'touch math']);
      const report = runDeterministicGate(db, paths, cfg, {
        taskId: t.id,
        baseRef: 'HEAD~1',
        profile: 'guided',
        actor: 'dev',
      });
      // Mutation probe was invoked (records skippedReason when no test cmd configured) instead of undefined
      expect(report.issues.filter((i) => i.severity === 'block')).toEqual([]);
      expect(report.passed).toBe(true);
      expect(report.mutation).toBeDefined();
    } finally {
      db.close();
    }
  });

  it('supports `lt route add-driver` / `remove-driver` presets and interactive War Room mode/route/wave APIs', async () => {
    const repo = makeTempGitRepo();
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-home-'));
    temps.push(repo, fakeHome);
    const prevHome = process.env.LATTICE_HOME;
    process.env.LATTICE_HOME = fakeHome;

    try {
      initProject({ cwd: repo, targets: ['claude'], actor: 'dev' });
      const paths = resolveRepoPaths(repo);
      const cfg = loadConfig(paths);
      cfg.gates.commands = [];
      saveConfig(paths, cfg);

      // 1. `lt route add-driver --ollama` zero-YAML preset (pi runner + ollama runner + custom cmd)
      const addQwen = runCli(
        repo,
        [
          '--json',
          'route',
          'add-driver',
          'local-qwen',
          '--ollama',
          'qwen2.5-coder:14b',
          '--set-l1',
        ],
        { LATTICE_HOME: fakeHome },
      );
      expect(addQwen.status).toBe(0);
      const qwenJson = JSON.parse(addQwen.stdout);
      expect(qwenJson.driver).toEqual({
        command: 'pi',
        args: ['--model', 'ollama/qwen2.5-coder:14b', '-p', '{{prompt}}'],
        modelFamily: 'other',
        profile: 'guided',
      });
      expect(qwenJson.resolved.l1Worker).toBe('local-qwen');

      const addOllamaDirect = runCli(
        repo,
        ['--json', 'route', 'add-driver', 'raw-llama', '--ollama', 'llama3.2', '--via', 'ollama'],
        { LATTICE_HOME: fakeHome },
      );
      expect(addOllamaDirect.status).toBe(0);
      expect(JSON.parse(addOllamaDirect.stdout).driver.command).toBe('ollama');

      const routeShow = runCli(repo, ['route', 'show'], { LATTICE_HOME: fakeHome });
      expect(routeShow.status).toBe(0);
      expect(routeShow.stdout).toContain('Custom Drivers:');
      expect(routeShow.stdout).toContain('local-qwen(pi/guided)');

      const rmRaw = runCli(repo, ['--json', 'route', 'remove-driver', 'raw-llama'], {
        LATTICE_HOME: fakeHome,
      });
      expect(rmRaw.status).toBe(0);
      expect(JSON.parse(rmRaw.stdout).removed).toBe(true);

      // 2. Create a ready L1 task & commit initial repo state for War Room wave run
      const db = openStateDb(paths.stateDbPath);
      try {
        createTask(db, paths, cfg, {
          id: 'T-UI-1',
          title: 'Add multiply helper via War Room',
          rigor: 'L1',
          allow: ['src/util/**'],
          steps: [{ id: 'S1', title: 'Export mul' }],
          acs: [
            {
              id: 'AC-1',
              text: 'mul(3, 4) equals 12',
              kind: 'functional',
              verify:
                'node -e "import(\'./src/util/mul.mjs\').then(m => { if (m.mul(3, 4) !== 12) process.exit(1); })"',
            },
          ],
          actor: 'dev',
        });
      } finally {
        db.close();
      }
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'chore: init and task for war room']);

      const mockScript = path.join(fakeHome, 'ui-wave-worker.mjs');
      fs.writeFileSync(
        mockScript,
        `import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
fs.writeFileSync(path.join(process.cwd(), 'src/util/mul.mjs'), 'export function mul(a, b) { return a * b; }\\n');
execFileSync('git', ['add', '.'], { cwd: process.cwd() });
execFileSync('git', ['commit', '-m', 'feat: mul'], { cwd: process.cwd() });
`,
        'utf8',
      );

      // 3. Boot War Room HTTP server (test-only allowCommandOverride for live wave test)
      const srv = await startWarRoomServer({ cwd: repo, port: 0, allowCommandOverride: true });
      try {
        const htmlRes = await fetch(srv.url + '/');
        expect(htmlRes.status).toBe(200);
        expect(htmlRes.headers.get('x-frame-options')).toBe('DENY');
        expect(htmlRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
        const htmlText = await htmlRes.text();
        expect(htmlText).toContain('id="control-bar"');
        expect(htmlText).toContain('id="route-dialog"');
        expect(htmlText).toContain('Run Wave');

        // Reject cross-site POST (CSRF origin protection)
        const evilRes = await fetch(srv.url + '/api/SetMode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
          body: JSON.stringify({ repo, mode: 'quiet' }),
        });
        expect(evilRes.status).toBe(403);

        // Switch mode via POST /api/SetMode
        const setStrict = await fetch(srv.url + '/api/SetMode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repo, mode: 'strict', scope: 'local' }),
        });
        expect(setStrict.status).toBe(200);
        const strictBody = (await setStrict.json()) as {
          mode: string;
          profile: { profile: string };
        };
        expect(strictBody.mode).toBe('strict');
        expect(strictBody.profile.profile).toBe('guided');

        // Switch back to auto
        await fetch(srv.url + '/api/SetMode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repo, mode: 'auto', scope: 'local' }),
        });

        // Save route via POST /api/SetRoute
        const setRoute = await fetch(srv.url + '/api/SetRoute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            repo,
            l1Worker: 'local-qwen',
            l2Worker: 'codex',
            reviewer: 'none',
            autoMerge: true,
            concurrency: 2,
            scope: 'global',
          }),
        });
        expect(setRoute.status).toBe(200);
        const routeBody = (await setRoute.json()) as {
          resolved: { l1Worker: string; l2Worker: string; reviewer?: string; autoMerge: boolean };
        };
        expect(routeBody.resolved.l1Worker).toBe('local-qwen');
        expect(routeBody.resolved.l2Worker).toBe('codex');
        expect(routeBody.resolved.reviewer).toBeUndefined();
        expect(routeBody.resolved.autoMerge).toBe(true);

        // Preview wave via POST /api/RunWave (dryRun: true)
        const previewRes = await fetch(srv.url + '/api/RunWave', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repo, dryRun: true }),
        });
        expect(previewRes.status).toBe(200);
        const previewBody = (await previewRes.json()) as {
          dryRun: boolean;
          result: {
            wavesExecuted: Array<{ outcomes: Array<{ taskId: string; target?: string }> }>;
          };
        };
        expect(previewBody.dryRun).toBe(true);
        expect(previewBody.result.wavesExecuted[0]?.outcomes[0]?.taskId).toBe('T-UI-1');
        expect(previewBody.result.wavesExecuted[0]?.outcomes[0]?.target).toBe('local-qwen');

        // Execute live background wave via POST /api/RunWave (dryRun: false) and poll GetWaveStatus
        const runRes = await fetch(srv.url + '/api/RunWave', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            repo,
            dryRun: false,
            commandOverride: `${JSON.stringify(process.execPath)} ${JSON.stringify(mockScript)}`,
          }),
        });
        expect(runRes.status).toBe(202);

        let waveStatus: {
          waveJob: { running: boolean; lastResult?: { stoppedReason: string }; lastError?: string };
        } = { waveJob: { running: true } };
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          const stRes = await fetch(
            srv.url + '/api/GetWaveStatus?repo=' + encodeURIComponent(repo),
          );
          waveStatus = (await stRes.json()) as typeof waveStatus;
          if (!waveStatus.waveJob.running) break;
          await new Promise((r) => setTimeout(r, 150));
        }

        expect(waveStatus.waveJob.running).toBe(false);
        expect(waveStatus.waveJob.lastError).toBeUndefined();
        expect(waveStatus.waveJob.lastResult?.wavesExecuted[0]?.outcomes).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ taskId: 'T-UI-1', status: 'completed' }),
          ]),
        );
        expect(waveStatus.waveJob.lastResult?.stoppedReason).toBe('all_done');
        expect(fs.readFileSync(path.join(repo, 'src/util/mul.mjs'), 'utf8')).toContain(
          'export function mul',
        );
      } finally {
        await srv.close();
      }
    } finally {
      if (prevHome === undefined) delete process.env.LATTICE_HOME;
      else process.env.LATTICE_HOME = prevHome;
    }
  });

  it('guards security & audit fixes: War Room Host/repo/commandOverride blocking, wave claim release on exit!=0, live model family priority, Windows shim resolution, and Ollama runner auto-detect', async () => {
    const repo = makeTempGitRepo();
    const uninitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-uninit-ui-'));
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-home-audit-'));
    const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-bin-'));
    temps.push(repo, uninitDir, fakeHome, fakeBinDir);
    const prevHome = process.env.LATTICE_HOME;
    process.env.LATTICE_HOME = fakeHome;

    try {
      initProject({ cwd: repo, targets: ['claude'], actor: 'dev', modelFamily: 'claude' });
      const paths = resolveRepoPaths(repo);
      const cfg = loadConfig(paths);
      cfg.gates.commands = [];
      saveConfig(paths, cfg);

      // 1. War Room default server rejects commandOverride, non-loopback Host (DNS rebinding), and unregistered repo paths
      const lockedSrv = await startWarRoomServer({ cwd: repo, port: 0 });
      try {
        // 1a. commandOverride blocked by default (403)
        const cmdRes = await fetch(lockedSrv.url + '/api/RunWave', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repo, dryRun: false, commandOverride: 'echo pwned' }),
        });
        expect(cmdRes.status).toBe(403);

        // 1b. Non-loopback Host header blocked on GET (DNS rebinding defense)
        const dnsRebindStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              host: lockedSrv.host,
              port: lockedSrv.port,
              path: '/api/GetSnapshot',
              method: 'GET',
              headers: { Host: 'evil.example:4173' },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on('error', reject);
          req.end();
        });
        expect(dnsRebindStatus).toBe(403);

        // 1c. Unregistered/uninitialized repo rejected on both GET and POST without creating .lattice/
        const badSnap = await fetch(
          lockedSrv.url + '/api/GetSnapshot?repo=' + encodeURIComponent(uninitDir),
        );
        expect(badSnap.status).toBe(403);
        expect(fs.existsSync(path.join(uninitDir, '.lattice'))).toBe(false);

        const badMode = await fetch(lockedSrv.url + '/api/SetMode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repo: uninitDir, mode: 'quiet', scope: 'local' }),
        });
        expect(badMode.status).toBe(403);
        expect(fs.existsSync(path.join(uninitDir, '.lattice'))).toBe(false);
      } finally {
        await lockedSrv.close();
      }

      // 2. Wave worker exiting non-zero releases task claim immediately so user can retry `lt wave`
      const db = openStateDb(paths.stateDbPath);
      try {
        createTask(db, paths, cfg, {
          id: 'T-FAIL-REL',
          title: 'Failing worker releases claim',
          rigor: 'L1',
          allow: ['src/util/**'],
          steps: [{ id: 'S1', title: 'Step 1' }],
          acs: [
            { id: 'AC-1', text: 'ok', kind: 'functional', verify: 'node -e "process.exit(0)"' },
          ],
          actor: 'dev',
        });
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'add failing wave task']);

        const failWave = await runExecutionWave(db, paths, cfg, {
          target: 'claude',
          commandOverride: `${JSON.stringify(process.execPath)} -e "process.exit(2)"`,
          autoMerge: false,
        });
        const failOutcome = failWave.wavesExecuted[0]?.outcomes.find(
          (o) => o.taskId === 'T-FAIL-REL',
        );
        expect(failOutcome?.status).toBe('relay_failed');
        expect(failOutcome?.finalTaskStatus).toBe('open');

        // 3. Live model/client family overrides stale identity.modelFamily, and gemini-3.1-pro -> frontier
        expect(classifyModelToProfile('gemini-3.1-pro')).toBe('frontier');
        const identity = loadLocalIdentity(paths);
        expect(identity.modelFamily).toBe('claude');
        const codexLive = resolveEffectiveProfile(db, paths, cfg, identity, null, {
          client: 'codex',
          modelId: 'gpt-6.3-astra',
        });
        expect(codexLive.modelFamily).toBe('openai');
        expect(codexLive.profile).toBe('frontier');

        // Claude proxying local Ollama model maps to `other` rather than misattributing to `claude`
        const localViaClaude = resolveEffectiveProfile(db, paths, cfg, identity, null, {
          client: 'claude',
          modelId: 'ollama/qwen2.5-coder:14b',
        });
        expect(localViaClaude.modelFamily).toBe('other');
        expect(localViaClaude.profile).toBe('guided');
      } finally {
        db.close();
      }

      // 4. Windows `.cmd` npm (`%dp0%`) and pnpm/install.ps1 (`%~dp0`) shims resolve directly to `node <script.js>`
      const shimTarget = path.join(fakeBinDir, 'node_modules', 'demo', 'cli.mjs');
      fs.mkdirSync(path.dirname(shimTarget), { recursive: true });
      fs.writeFileSync(shimTarget, 'console.log("ok");\n', 'utf8');
      fs.writeFileSync(
        path.join(fakeBinDir, 'demo-agent.cmd'),
        '@ECHO off\r\nnode "%~dp0\\node_modules\\demo\\cli.mjs" %*\r\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(fakeBinDir, 'npm-agent.cmd'),
        '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\demo\\cli.mjs" %*\r\n',
        'utf8',
      );
      expect(resolveWindowsShimExec('demo-agent', fakeBinDir, '/mock/bin/node')).toEqual({
        file: '/mock/bin/node',
        prefixArgs: [shimTarget],
      });
      expect(resolveWindowsShimExec('npm-agent', fakeBinDir, '/mock/bin/node')).toEqual({
        file: '/mock/bin/node',
        prefixArgs: [shimTarget],
      });

      // 5. `detectPreferredOllamaRunner` picks installed runner (`pi` > `opencode` > `ollama`)
      const onlyOllamaDir = path.join(fakeBinDir, 'only-ollama');
      fs.mkdirSync(onlyOllamaDir, { recursive: true });
      fs.writeFileSync(path.join(onlyOllamaDir, 'ollama'), '#!/bin/sh\n', 'utf8');
      expect(detectPreferredOllamaRunner({ pathEnv: onlyOllamaDir })).toBe('ollama');
      fs.writeFileSync(path.join(onlyOllamaDir, 'opencode'), '#!/bin/sh\n', 'utf8');
      expect(detectPreferredOllamaRunner({ pathEnv: onlyOllamaDir })).toBe('opencode');
      fs.writeFileSync(path.join(onlyOllamaDir, 'pi'), '#!/bin/sh\n', 'utf8');
      expect(detectPreferredOllamaRunner({ pathEnv: onlyOllamaDir })).toBe('pi');
      expect(detectPreferredOllamaRunner({ pathEnv: '' })).toBe('pi');
    } finally {
      if (prevHome === undefined) delete process.env.LATTICE_HOME;
      else process.env.LATTICE_HOME = prevHome;
    }
  });
});
