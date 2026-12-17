import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  archiveTask,
  checkSpecTamper,
  claimTask,
  completeStep,
  createTask,
  getChangeFilePath,
  initLivingSpec,
  listSpecs,
  loadConfig,
  openStateDb,
  promoteChangeSpecToReady,
  readChangeDocument,
  resolveRepoPaths,
  runDeterministicGate,
  runRepoDoctor,
  searchMemory,
  showSpec,
  submitTask,
  syncChangeSpec,
  validateChangeSpec,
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

function runCli(repo: string, home: string, args: string[]): { stdout: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, [BIN_PATH, '--cwd', repo, ...args], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, LATTICE_HOME: home },
    });
    return { stdout, status: 0 };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      stdout: `${e.stdout ?? ''}${e.stderr ?? ''}`,
      status: e.status ?? 1,
    };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('OpenSpec Authoring Lifecycle: Init, Validate, RBAC Sync, Ready Lock, CLI & MCP', () => {
  it('bootstraps living specs, catches lazy/hallucinated specs, enforces RBAC sync, promotes to ready, and merges delta cleanly', () => {
    const home = makeTempDir('lattice-spec-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-spec-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src/auth/token.ts'),
      'export function issueToken(userId: string): string { return `tok_${userId}`; }\n',
      'utf8',
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({
      cwd: repo,
      targets: ['claude', 'gemini', 'antigravity', 'pi'],
      auto: true,
      actor: 'arch-1',
    });
    // Confirm lattice-spec skill deployed to all targets
    expect(fs.existsSync(path.join(repo, '.claude/skills/lattice-spec/SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(repo, '.agents/skills/lattice-spec/SKILL.md'))).toBe(true);
    expect(
      fs.existsSync(path.join(repo, '.agents/plugins/lattice/skills/lattice-spec/SKILL.md')),
    ).toBe(true);
    expect(fs.existsSync(path.join(repo, '.pi/skills/lattice-spec/SKILL.md'))).toBe(true);

    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init lattice']);

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      // 1. Bootstrap baseline Living Spec for existing auth module
      const living = initLivingSpec(db, paths, {
        domain: 'auth',
        summary: 'Authentication and token lifecycle invariants.',
        tracks: ['src/auth/**'],
        requirements: [
          {
            id: 'REQ-AUTH-01',
            title: 'Issue Signed Token',
            body: '- **Given** valid userId\n- **When** issueToken is called\n- **Then** return token string',
          },
          {
            id: 'REQ-AUTH-02',
            title: 'Legacy Session Cookie',
            body: '- **Given** legacy cookie\n- **When** verified\n- **Then** accept cookie',
          },
        ],
      });
      expect(living.created).toBe(true);
      expect(living.requirementCount).toBe(2);

      // Immediately searchable via FTS5 memory engine
      const hits = searchMemory(db, paths, 'Issue Signed Token');
      expect(hits.some((h) => h.source === 'spec')).toBe(true);

      // 2. Create a lazy, hallucinated L2 change spec and verify validator blocks every shortcut
      const badTask = createTask(db, paths, config, {
        title: 'Lazy auth refactor',
        rigor: 'L2',
        domain: 'auth',
        goal: 'TODO fill later',
        allow: [],
        steps: [],
        acs: [{ id: 'AC-1', text: 'works as expected', kind: 'functional' }],
        context: { implement: ['src/auth/nonexistent.ts#ghostFn'] },
        deltaMarkdown: [
          '### ADDED',
          '*(none)*',
          '',
          '### MODIFIED',
          '#### REQ-AUTH-999: Hallucinated Existing Req',
          '- **Then** magically modified',
          '',
          '### REMOVED',
          '- `REQ-AUTH-888`',
        ].join('\n'),
        actor: 'arch-1',
        role: 'architect',
      });

      const badVal = validateChangeSpec(db, paths, badTask.id);
      expect(badVal.passed).toBe(false);
      const ruleIds = new Set(badVal.issues.map((i) => i.ruleId));
      expect(ruleIds.has('spec-placeholder-text')).toBe(true);
      expect(ruleIds.has('spec-missing-allow')).toBe(true);
      expect(ruleIds.has('spec-missing-steps')).toBe(true);
      expect(ruleIds.has('spec-vague-ac')).toBe(true);
      expect(ruleIds.has('spec-ac-missing-verify')).toBe(true);
      expect(ruleIds.has('spec-delta-unknown-req')).toBe(true);
      expect(ruleIds.has('ground-ref-missing')).toBe(true);

      // promoteChangeSpecToReady refuses invalid L2 spec!
      expect(() =>
        promoteChangeSpecToReady(db, paths, config, {
          taskId: badTask.id,
          actor: 'arch-1',
          role: 'architect',
        }),
      ).toThrow(/Spec validation failed/);

      // 3. Edit the change spec markdown directly on disk to fix every issue -> listSpecs detects dirty
      const changeFile = getChangeFilePath(paths, badTask.id);
      const fixedMarkdown = `---
id: ${badTask.id}
title: Rotate tokens and retire legacy cookie
rigor: L2
domain: auth
dependsOn: []
allow:
  - src/auth/**
deny: []
strictBoundary: true
allowRules: []
context:
  common:
    - src/auth/token.ts#issueToken
  implement: []
  review: []
  debug: []
steps:
  - id: S1
    title: Add rotateToken helper
    done: false
  - id: S2
    title: Export rotateToken cleanly
    done: false
acs:
  - id: AC-1
    text: rotateToken returns a fresh non-empty token string
    kind: functional
    verify: node -e "process.exit(0)"
---

## Goal
Add deterministic token rotation and retire the legacy session cookie flow.

## Non-Goals
- Do not change billing or database schemas.

## Delta
### ADDED
#### REQ-AUTH-03: Rotate Token
- **Given** an active token
- **When** rotateToken is called
- **Then** emit a new rotated token

### MODIFIED
#### REQ-AUTH-01: Issue Signed Token
- **Given** valid userId
- **When** issueToken is called
- **Then** return prefixed token string with rotation support

### REMOVED
- \`REQ-AUTH-02\`
`;
      fs.writeFileSync(changeFile, fixedMarkdown, 'utf8');

      // listSpecs detects dirty (disk edited, not yet synced)
      const beforeSyncList = listSpecs(db, paths);
      const dirtyItem = beforeSyncList.changes.find((c) => c.taskId === badTask.id);
      expect(dirtyItem?.dirty).toBe(true);
      expect(dirtyItem?.deltaCounts).toEqual({ added: 1, modified: 1, removed: 1 });

      // Non-architect cannot promote L2 spec to ready
      expect(() =>
        promoteChangeSpecToReady(db, paths, config, {
          taskId: badTask.id,
          actor: 'dev-1',
          role: 'implementer',
        }),
      ).toThrow(/Only architect or admin/);

      // Architect runs atomic promoteChangeSpecToReady -> syncs, validates clean, transitions to ready!
      const promoted = promoteChangeSpecToReady(db, paths, config, {
        taskId: badTask.id,
        actor: 'arch-1',
        role: 'architect',
      });
      expect(promoted.sync.changed).toBe(true);
      expect(promoted.validation.passed).toBe(true);
      expect(promoted.task.status).toBe('ready');
      expect(promoted.task.title).toBe('Rotate tokens and retire legacy cookie');
      expect(promoted.task.steps).toHaveLength(2);
      expect(promoted.task.acs).toHaveLength(1);

      // 4. Claim & implement -> post-claim RBAC blocks implementer from syncing tampered spec!
      claimTask(db, paths, config, { taskId: badTask.id, actor: 'dev-1', modelFamily: 'gemini' });
      completeStep(db, paths, config, badTask.id, 'S1', 'dev-1');

      fs.writeFileSync(
        changeFile,
        fixedMarkdown.replace('Export rotateToken cleanly', 'Skip export'),
        'utf8',
      );
      expect(() =>
        syncChangeSpec(db, paths, config, {
          taskId: badTask.id,
          actor: 'dev-1',
          role: 'implementer',
        }),
      ).toThrow(/RBAC denied/);

      // Architect CAN legitimately amend an active spec and completed S1 progress is preserved!
      const archSync = syncChangeSpec(db, paths, config, {
        taskId: badTask.id,
        actor: 'arch-1',
        role: 'architect',
      });
      expect(archSync.changed).toBe(true);
      expect(archSync.task.steps.find((s) => s.id === 'S1')?.done).toBe(true);
      expect(archSync.task.steps.find((s) => s.id === 'S2')?.title).toBe('Skip export');

      // 5. Implement code, pass gate (including spec-tamper check!), submit, archive -> Living Spec updated!
      fs.writeFileSync(
        path.join(repo, 'src/auth/token.ts'),
        'export function issueToken(userId: string): string { return `tok_${userId}`; }\nexport function rotateToken(prev: string): string { return `${prev}_r`; }\n',
        'utf8',
      );
      git(repo, ['add', 'src/auth/token.ts']);
      git(repo, ['commit', '-m', 'feat(auth): add rotateToken']);
      completeStep(db, paths, config, badTask.id, 'S2', 'dev-1');

      const gate = runDeterministicGate(db, paths, config, { taskId: badTask.id, actor: 'dev-1' });
      expect(gate.passed).toBe(true);

      submitTask(db, paths, config, { taskId: badTask.id, actor: 'dev-1' });
      const archived = archiveTask(db, paths, config, badTask.id, 'arch-1', true);
      expect(archived.specMerge.addedCount).toBe(1);
      expect(archived.specMerge.modifiedCount).toBe(1);
      expect(archived.specMerge.removedCount).toBe(1);

      const livingAfter = showSpec(db, paths, 'auth');
      expect(livingAfter?.kind).toBe('living');
      const reqIds = livingAfter?.requirements?.map((r) => r.reqId) ?? [];
      expect(reqIds).toContain('REQ-AUTH-01');
      expect(reqIds).toContain('REQ-AUTH-03');
      expect(reqIds).not.toContain('REQ-AUTH-02');
      expect(livingAfter?.raw).toContain('rotation support');
    } finally {
      db.close();
    }
  });

  it('exposes full spec authoring and createTask passthrough over both CLI (`lt spec`) and real stdio MCP (`spec` tool)', async () => {
    const home = makeTempDir('lattice-spec-mcp-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-spec-mcp-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.mkdirSync(path.join(repo, 'src/billing'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src/billing/price.ts'),
      'export function toCents(dollars: number): number { return Math.round(dollars * 100); }\n',
      'utf8',
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({ cwd: repo, targets: ['claude'], auto: true, actor: 'arch-cli' });

    // CLI: lt spec init + lt task create with full passthrough + lt spec validate + lt spec list
    const initOut = runCli(repo, home, [
      '--json',
      'spec',
      'init',
      'billing',
      '--tracks',
      'src/billing/**',
      '--req',
      'REQ-BILL-01:Store prices as integer cents',
    ]);
    expect(initOut.status).toBe(0);
    expect(JSON.parse(initOut.stdout).domain).toBe('billing');

    const createOut = runCli(repo, home, [
      '--json',
      'task',
      'create',
      'Add discount helper',
      '--rigor',
      'L1',
      '--domain',
      'billing',
      '--goal',
      'Support deterministic integer percentage discounts without float drift.',
      '--non-goal',
      'No multi-currency conversion',
      '--allow',
      'src/billing/**',
      '--step',
      'Add applyDiscount helper',
      '--ac',
      'AC-1:applyDiscount returns integer cents::node -e "process.exit(0)"',
      '--context-common',
      'src/billing/price.ts#toCents',
      '--delta',
      '### ADDED\n#### REQ-BILL-02: Integer Discount\n- **Given** cents\n- **When** applying 10%\n- **Then** floor to integer cents',
    ]);
    expect(createOut.status).toBe(0);
    const cliTask = JSON.parse(createOut.stdout) as { id: string; specPath: string };

    const valOut = runCli(repo, home, ['--json', 'spec', 'validate', cliTask.id]);
    expect(valOut.status).toBe(0);
    const valJson = JSON.parse(valOut.stdout) as {
      passed: boolean;
      summary: { checkedRefs: number };
    };
    expect(valJson.passed).toBe(true);
    expect(valJson.summary.checkedRefs).toBe(1);

    // Real stdio MCP roundtrip: task(create) with goal/nonGoals/deltaMarkdown/context + spec(show/list/validate/ready)
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [BIN_PATH, '--cwd', repo, 'mcp'],
      env: { ...process.env, LATTICE_HOME: home } as Record<string, string>,
    });
    const client = new Client({ name: 'spec-test-client', version: '1.0.0' });
    await client.connect(transport);
    try {
      const mcpCreate = await client.callTool({
        name: 'task',
        arguments: {
          action: 'create',
          title: 'MCP grounded L2 billing spec',
          rigor: 'L2',
          domain: 'billing',
          goal: 'Add invoice rounding guard with zero floating point precision loss.',
          nonGoals: ['Do not alter tax rates'],
          allow: ['src/billing/**'],
          strictBoundary: true,
          steps: [{ id: 'S1', title: 'Add roundInvoice helper' }],
          acs: [
            {
              id: 'AC-1',
              text: 'roundInvoice produces exact integer cents',
              kind: 'functional',
              verify: 'node -e "process.exit(0)"',
            },
          ],
          context: { common: ['src/billing/price.ts#toCents'] },
          deltaMarkdown:
            '### ADDED\n#### REQ-BILL-03: Invoice Rounding\n- **Given** fractional cents\n- **When** rounding\n- **Then** round half up deterministically',
        },
      });
      expect(mcpCreate.isError).toBeFalsy();
      const mcpTask = JSON.parse((mcpCreate.content as Array<{ text: string }>)[0]!.text) as {
        id: string;
        status: string;
      };
      expect(mcpTask.status).toBe('draft');

      const mcpReady = await client.callTool({
        name: 'spec',
        arguments: { action: 'ready', taskId: mcpTask.id },
      });
      expect(mcpReady.isError).toBeFalsy();
      const readyPayload = JSON.parse((mcpReady.content as Array<{ text: string }>)[0]!.text) as {
        task: { status: string };
        validation: { passed: boolean };
      };
      expect(readyPayload.validation.passed).toBe(true);
      expect(readyPayload.task.status).toBe('ready');

      const mcpList = await client.callTool({
        name: 'spec',
        arguments: { action: 'list' },
      });
      expect(mcpList.isError).toBeFalsy();
      const listed = JSON.parse((mcpList.content as Array<{ text: string }>)[0]!.text) as {
        living: Array<{ domain: string }>;
        changes: Array<{ taskId: string }>;
      };
      expect(listed.living.some((s) => s.domain === 'billing')).toBe(true);
      expect(listed.changes.some((c) => c.taskId === mcpTask.id)).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('detects Living Spec placeholders, syncs completed steps to change spec markdown without breaking tamper lock, and supports --scoped gate/submit in dirty repos', () => {
    const repo = makeTempDir('lt-spec-scoped-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.mkdirSync(path.join(repo, 'src/mod'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src/mod/app.ts'),
      'export function runMod(): string { return "ok"; }\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'src/unrelated.ts'), 'export const wip = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    initProject({ cwd: repo, targets: ['claude'], actor: 'dev-1' });
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init lattice']);

    // 1a. `lt spec bootstrap` seeds clean, code-grounded Living Specs with real symbols & zero placeholders
    const bootOut = execFileSync(
      process.execPath,
      [BIN_PATH, '--cwd', repo, 'spec', 'bootstrap', '--max', '2'],
      { encoding: 'utf8' },
    );
    expect(bootOut).toContain('Bootstrapped');
    expect(bootOut).toContain('.lattice/specs/mod.md');
    const bootContent = fs.readFileSync(path.join(repo, '.lattice/specs/mod.md'), 'utf8');
    expect(bootContent).toContain('## Key Modules & Symbols');
    expect(bootContent).toContain('runMod');
    expect(bootContent).not.toContain('Given** precondition');

    // 1b. `lt spec init` never injects fake Given precondition boilerplate on its own
    const initCleanOut = execFileSync(
      process.execPath,
      [
        BIN_PATH,
        '--cwd',
        repo,
        'spec',
        'init',
        'mod',
        '--overwrite',
        '--tracks',
        'src/mod/**',
        '--req',
        'REQ-MOD-01:Deterministic output',
      ],
      { encoding: 'utf8' },
    );
    expect(initCleanOut).not.toContain('placeholders');

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      expect(runRepoDoctor(db, paths).find((c) => c.name === 'living-specs')?.ok).toBe(true);

      // 1c. Legacy/manual template placeholders in a Living Spec are still detected by validateChangeSpec and doctor
      fs.writeFileSync(
        path.join(repo, '.lattice/specs/mod.md'),
        [
          '---',
          'domain: mod',
          'tracks:',
          '  - src/mod/**',
          'verifiedAtSha: HEAD',
          'staleThresholdCommits: 10',
          '---',
          '# mod Specification',
          '',
          '## Requirements',
          '',
          '### REQ-MOD-01: Deterministic output',
          '- **Given** precondition',
          '- **When** action occurs',
          '- **Then** expected invariant holds',
          '',
        ].join('\n'),
        'utf8',
      );
      const doctorBefore = runRepoDoctor(db, paths).find((c) => c.name === 'living-specs');
      expect(doctorBefore?.ok).toBe(false);
      expect(doctorBefore?.detail).toContain('REQ-MOD-01');

      const task = createTask(db, paths, config, {
        title: 'Enhance mod output',
        rigor: 'L1',
        domain: 'mod',
        goal: 'Return versioned output from runMod.',
        allow: ['src/mod/**'],
        strictBoundary: true,
        steps: [
          { id: 'S1', title: 'Update runMod return value' },
          { id: 'S2', title: 'Verify output' },
        ],
        acs: [
          {
            id: 'AC-1',
            text: 'runMod returns ok-v2',
            kind: 'functional',
            verify: 'node -e "process.exit(0)"',
          },
        ],
        context: { common: ['src/mod/app.ts#runMod'] },
        deltaMarkdown:
          '### ADDED\n#### REQ-MOD-02: Versioned Output\n- **Given** a call to runMod\n- **When** executed\n- **Then** return ok-v2',
        actor: 'dev-1',
      });

      const valWithPlaceholder = validateChangeSpec(db, paths, task.id);
      expect(valWithPlaceholder.passed).toBe(true);
      expect(valWithPlaceholder.issues.some((i) => i.ruleId === 'living-spec-placeholder')).toBe(
        true,
      );

      // Re-init with real ::body clears placeholder warning in both validate and doctor
      const initRichOut = execFileSync(
        process.execPath,
        [
          BIN_PATH,
          '--cwd',
          repo,
          'spec',
          'init',
          'mod',
          '--overwrite',
          '--tracks',
          'src/mod/**',
          '--req',
          'REQ-MOD-01:Deterministic output::Given valid input, runMod returns a non-empty string.',
        ],
        { encoding: 'utf8' },
      );
      expect(initRichOut).not.toContain('placeholders');
      expect(
        validateChangeSpec(db, paths, task.id).issues.some(
          (i) => i.ruleId === 'living-spec-placeholder',
        ),
      ).toBe(false);
      expect(runRepoDoctor(db, paths).find((c) => c.name === 'living-specs')?.ok).toBe(true);

      // 2. Dirty unrelated WIP file -> claim prints tip; completeStep syncs done: true to .md cleanly
      fs.writeFileSync(path.join(repo, 'src/unrelated.ts'), 'export const wip = 2;\n', 'utf8');
      const claimOut = execFileSync(
        process.execPath,
        [BIN_PATH, '--cwd', repo, 'task', 'claim', task.id],
        { encoding: 'utf8' },
      );
      expect(claimOut).toContain('pre-existing dirty file(s) outside allow globs');
      expect(claimOut).toContain('--scoped');

      const afterS1 = completeStep(db, paths, config, task.id, 'S1', 'dev-1');
      const docAfterS1 = readChangeDocument(getChangeFilePath(paths, task.id));
      expect(docAfterS1?.frontmatter.steps.find((s) => s.id === 'S1')?.done).toBe(true);
      expect(docAfterS1?.frontmatter.steps.find((s) => s.id === 'S2')?.done).toBe(false);
      expect(checkSpecTamper(paths, afterS1)).toEqual([]);
      expect(validateChangeSpec(db, paths, task.id).dirty).toBe(false);

      // Modify allowed file alongside unrelated dirty WIP
      fs.writeFileSync(
        path.join(repo, 'src/mod/app.ts'),
        'export function runMod(): string { return "ok-v2"; }\n',
        'utf8',
      );
      completeStep(db, paths, config, task.id, 'S2', 'dev-1');

      // 3. Normal gate blocks on dirty working tree (with --scoped hint), while --scoped gate + submit succeed
      const normalGate = runDeterministicGate(db, paths, config, {
        taskId: task.id,
        actor: 'dev-1',
      });
      expect(normalGate.passed).toBe(false);
      const dirtyIssue = normalGate.issues.find((i) => i.ruleId === 'dirty-working-tree');
      expect(dirtyIssue?.message).toContain('--scoped');

      const scopedGate = runDeterministicGate(db, paths, config, {
        taskId: task.id,
        scoped: true,
        actor: 'dev-1',
      });
      expect(scopedGate.passed).toBe(true);
      expect(scopedGate.issues.some((i) => i.ruleId === 'scoped-dirty-tree')).toBe(true);

      const submitted = submitTask(db, paths, config, {
        taskId: task.id,
        scoped: true,
        actor: 'dev-1',
      });
      expect(submitted.status).toBe('done');
    } finally {
      db.close();
    }
  });

  it('hides cancelled change specs in `lt spec list` by default and reveals them with `--all`', () => {
    const home = makeTempDir('lt-spec-list-home-');
    const repo = makeTempDir('lt-spec-list-hide-');
    git(repo, ['init', '-b', 'main']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/index.ts'), 'export const ok = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    initProject({ cwd: repo, targets: ['claude'], actor: 'dev-1' });

    const tActive = JSON.parse(
      runCli(repo, home, ['--json', 'task', 'create', 'Active change', '--rigor', 'L1']).stdout,
    ) as { id: string };
    const tCancelled = JSON.parse(
      runCli(repo, home, ['--json', 'task', 'create', 'Cancelled change', '--rigor', 'L1']).stdout,
    ) as { id: string };

    expect(
      runCli(repo, home, ['task', 'cancel', tCancelled.id, '--reason', 'not needed']).status,
    ).toBe(0);

    const defaultOut = runCli(repo, home, ['spec', 'list']).stdout;
    expect(defaultOut).toContain('Active Change Specs (1):');
    expect(defaultOut).toContain(tActive.id);
    expect(defaultOut).not.toContain(tCancelled.id);
    expect(defaultOut).toContain('(1 cancelled hidden; pass --all to view)');

    const defaultJson = JSON.parse(runCli(repo, home, ['--json', 'spec', 'list']).stdout) as {
      changes: Array<{ taskId: string }>;
      hiddenCancelledCount: number;
    };
    expect(defaultJson.changes.map((c) => c.taskId)).toEqual([tActive.id]);
    expect(defaultJson.hiddenCancelledCount).toBe(1);

    const allOut = runCli(repo, home, ['spec', 'list', '--all']).stdout;
    expect(allOut).toContain('Change Specs (2):');
    expect(allOut).toContain(tActive.id);
    expect(allOut).toContain(tCancelled.id);
    expect(allOut).not.toContain('cancelled hidden');
  });
});
