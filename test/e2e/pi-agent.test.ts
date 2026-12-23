import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject, uninstallProject } from '@lattice/adapters';
import {
  claimTask,
  createTask,
  loadConfig,
  openStateDb,
  resolveRepoPaths,
  runRepoDoctor,
  saveLesson,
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

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Pi Coding Agent Native Extension, Skills, MCP & Uninstall', () => {
  it('installs, loads, and executes .pi/extensions/lattice.ts across all 5 Pi lifecycle hooks and TUI commands', async () => {
    const home = makeTempDir('lattice-pi-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-pi-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'pi-demo', dependencies: {} }),
      'utf8',
    );
    fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/auth/index.ts'), 'export const ready = true;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    // Default zero-MCP init: installs extension + CLI-native skills with NO .pi/mcp.json & 0 always-on tool schemas
    initProject({
      cwd: repo,
      targets: ['pi'],
      auto: true,
      actor: 'pi-dev',
      commandBin: `${process.execPath} ${BIN_PATH}`,
    });
    const extPath = path.join(repo, '.pi', 'extensions', 'lattice.ts');
    const mcpPath = path.join(repo, '.pi', 'mcp.json');
    expect(fs.existsSync(extPath)).toBe(true);
    expect(fs.existsSync(mcpPath)).toBe(false);
    expect(fs.readFileSync(extPath, 'utf8')).toContain(
      "if (false && typeof pi.registerTool === 'function')",
    );

    // Now opt in with --with-mcp to verify full native Pi tools + .pi/mcp.json + uninstall lifecycle
    initProject({
      cwd: repo,
      targets: ['pi'],
      auto: true,
      withMcp: true,
      actor: 'pi-dev',
      commandBin: `${process.execPath} ${BIN_PATH}`,
    });

    const specSkillPath = path.join(repo, '.pi', 'skills', 'lattice-spec', 'SKILL.md');
    const devSkillPath = path.join(repo, '.pi', 'skills', 'lattice-dev', 'SKILL.md');
    const auditSkillPath = path.join(repo, '.pi', 'skills', 'lattice-audit', 'SKILL.md');

    expect(fs.existsSync(extPath)).toBe(true);
    expect(fs.existsSync(specSkillPath)).toBe(true);
    expect(fs.existsSync(devSkillPath)).toBe(true);
    expect(fs.existsSync(auditSkillPath)).toBe(true);
    expect(fs.existsSync(mcpPath)).toBe(true);

    // Doctor validates .pi/mcp.json and repo health
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    expect(runRepoDoctor(db, paths).every((c) => c.ok)).toBe(true);

    // Seed an active task and a pitfall vaccine
    const task = createTask(db, paths, config, {
      title: 'Implement Pi auth guard',
      rigor: 'L1',
      allow: ['src/auth/**'],
      deny: ['src/billing/**'],
      steps: [{ id: 'S1', title: 'Write guard' }],
      actor: 'pi-dev',
    });
    claimTask(db, paths, config, { taskId: task.id, actor: 'pi-dev' });
    saveLesson(db, paths, config, {
      actor: 'pi-dev',
      pathGlobs: ['src/auth/**'],
      trigger: 'auth edits',
      rule: 'Never skip signature verification',
    });
    db.close();

    // Load the generated `.pi/extensions/lattice.ts` directly (just like Pi's jiti loader)
    const mod = (await import(pathToFileURL(extPath).href)) as {
      default: (api: unknown) => void;
    };

    type Handler = (event: Record<string, unknown>, ctx?: unknown) => unknown;
    type ToolDef = {
      name: string;
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal?: unknown,
        onUpdate?: unknown,
        ctx?: unknown,
      ) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
    };
    const listeners = new Map<string, Handler>();
    const tools = new Map<string, ToolDef>();
    const commands = new Map<string, (args: string, ctx?: unknown) => unknown>();
    const appendedEntries: Array<{ customType: string; data: Record<string, unknown> }> = [];
    const followUps: string[] = [];
    const notifications: Array<{ message: string; level?: string }> = [];

    const mockPi = {
      on: (event: string, handler: Handler) => {
        listeners.set(event, handler);
      },
      registerTool: (tool: ToolDef) => {
        tools.set(tool.name, tool);
      },
      registerCommand: (
        name: string,
        opts: { description: string; handler: (args: string, ctx?: unknown) => unknown },
      ) => {
        commands.set(name, opts.handler);
      },
      appendEntry: (customType: string, data: Record<string, unknown>) => {
        appendedEntries.push({ customType, data });
      },
      sendUserMessage: (content: string) => {
        followUps.push(content);
      },
    };
    const mockCtx = {
      cwd: repo,
      ui: {
        notify: (message: string, level?: string) => {
          notifications.push({ message, level });
        },
      },
    };

    mod.default(mockPi);
    expect([...listeners.keys()].sort()).toEqual([
      'agent_end',
      'before_agent_start',
      'model_select',
      'session_before_compact',
      'session_before_tree',
      'session_compact',
      'session_switch',
      'tool_call',
      'tool_result',
    ]);
    expect([...tools.keys()].sort()).toEqual([
      'lattice_gate',
      'lattice_ground',
      'lattice_memory',
      'lattice_spec',
    ]);
    expect([...commands.keys()].sort()).toEqual([
      'lattice-dream',
      'lattice-gate',
      'lattice-handoff',
      'lattice-mem',
      'lattice-remember',
      'lattice-spec',
      'lattice-status',
    ]);

    // 1. before_agent_start injects compact session context once (second call no-op for Prompt Cache)
    const start1 = listeners.get('before_agent_start')!({ systemPrompt: 'BASE' }, mockCtx) as {
      systemPrompt: string;
    };
    expect(start1.systemPrompt).toContain('BASE');
    expect(start1.systemPrompt).toContain(task.id);
    const start2 = listeners.get('before_agent_start')!({ systemPrompt: 'BASE' }, mockCtx);
    expect(start2).toBeUndefined();

    // 2. tool_call blocks Pi's `edit` tool carrying `newText` lazy truncation AND blocks `bash` force push
    const lazyBlock = listeners.get('tool_call')!(
      {
        toolName: 'edit',
        input: {
          path: 'src/auth/index.ts',
          oldText: 'ready = true',
          newText: '// ... existing code ...',
        },
      },
      mockCtx,
    ) as { block: boolean; reason: string };
    expect(lazyBlock.block).toBe(true);
    expect(lazyBlock.reason).toContain('Anti-Laziness');

    const forcePushBlock = listeners.get('tool_call')!(
      { toolName: 'bash', input: { command: 'git push --force origin main' } },
      mockCtx,
    ) as { block: boolean; reason: string };
    expect(forcePushBlock.block).toBe(true);

    // Clean edit passes and surfaces Pitfall Vaccine via ui.notify
    const cleanAllow = listeners.get('tool_call')!(
      {
        toolName: 'edit',
        input: { path: 'src/auth/index.ts', oldText: 'true', newText: 'export const ok = 1;' },
      },
      mockCtx,
    );
    expect(cleanAllow).toBeUndefined();
    expect(notifications.some((n) => n.message.includes('Never skip signature verification'))).toBe(
      true,
    );

    // 3. tool_result appends 1-second hallucination probe into Pi's tool result content array
    fs.writeFileSync(
      path.join(repo, 'src/auth/hallucinated.ts'),
      "import { ghost } from './missing-file.js';\nexport const g = ghost;\n",
      'utf8',
    );
    const postRes = listeners.get('tool_result')!(
      {
        toolName: 'write',
        input: { path: 'src/auth/hallucinated.ts' },
        content: [{ type: 'text', text: 'Wrote file.' }],
        isError: false,
      },
      mockCtx,
    ) as { content: Array<{ type: string; text: string }> };
    expect(postRes.content.some((c) => c.text.includes('Hallucination Probe'))).toBe(true);

    // 4. agent_end triggers follow-up up to 3x, then trips Stop circuit breaker on 4th
    for (let i = 0; i < 4; i++) {
      listeners.get('agent_end')!({}, mockCtx);
    }
    expect(followUps).toHaveLength(3);
    expect(followUps[0]).toContain('Lattice Stop Gate 1/3');

    // 5. session_before_compact & session_before_tree persist via pi.appendEntry AND re-arm context injection!
    listeners.get('session_before_compact')!({}, mockCtx);
    expect(notifications.some((n) => n.message.includes('PreCompact'))).toBe(true);
    expect(
      appendedEntries.some(
        (e) => e.customType === 'lattice-snapshot' && e.data.reason === 'compact',
      ),
    ).toBe(true);
    // After compact, before_agent_start re-injects context cleanly (zero post-compact amnesia)
    const startAfterCompact = listeners.get('before_agent_start')!(
      { systemPrompt: 'BASE2' },
      mockCtx,
    ) as {
      systemPrompt: string;
    };
    expect(startAfterCompact.systemPrompt).toContain(task.id);

    listeners.get('session_before_tree')!({}, mockCtx);
    expect(
      appendedEntries.some(
        (e) => e.customType === 'lattice-snapshot' && e.data.reason === 'tree-switch',
      ),
    ).toBe(true);

    // 6. Native Pi tools (`lattice_memory`, `lattice_ground`, `lattice_gate`) work without pi-mcp-adapter
    const setFactToolRes = await tools
      .get('lattice_memory')!
      .execute(
        'tc-1',
        { action: 'set_fact', topicKey: 'orm', value: 'Drizzle only' },
        undefined,
        undefined,
        mockCtx,
      );
    expect(setFactToolRes.isError).toBe(false);
    expect(setFactToolRes.content[0]?.text).toContain('Drizzle only');

    const exportToolRes = await tools
      .get('lattice_memory')!
      .execute('tc-2', { action: 'export' }, undefined, undefined, mockCtx);
    expect(exportToolRes.isError).toBe(false);
    expect(exportToolRes.content[0]?.text).toContain('# Lattice Memory Digest');
    expect(exportToolRes.content[0]?.text).toContain('**orm**: Drizzle only');

    const groundToolRes = await tools
      .get('lattice_ground')!
      .execute('tc-3', { action: 'map', query: 'ready' }, undefined, undefined, mockCtx);
    expect(groundToolRes.isError).toBe(false);
    expect(groundToolRes.content[0]?.text).toContain('src/auth/index.ts');

    const statusToolRes = await tools
      .get('lattice_gate')!
      .execute('tc-4', { action: 'status' }, undefined, undefined, mockCtx);
    expect(statusToolRes.isError).toBe(false);
    expect(statusToolRes.content[0]?.text).toContain('"activeTasks": 1');

    const specInitToolRes = await tools
      .get('lattice_spec')!
      .execute(
        'tc-5',
        { action: 'init', domain: 'auth', tracks: ['src/auth/**'], summary: 'Auth domain' },
        undefined,
        undefined,
        mockCtx,
      );
    expect(specInitToolRes.isError).toBe(false);
    expect(specInitToolRes.content[0]?.text).toContain('"domain": "auth"');

    // 7. TUI slash commands `/lattice-status`, `/lattice-remember`, `/lattice-mem`, `/lattice-dream`, `/lattice-spec`
    commands.get('lattice-spec')!('list', mockCtx);
    expect(notifications.some((n) => n.message.includes('Living Specs (1):'))).toBe(true);
    commands.get('lattice-status')!('', mockCtx);
    expect(notifications.some((n) => n.message.includes('active=1'))).toBe(true);

    commands.get('lattice-remember')!('api=Action POST/GET only', mockCtx);
    expect(
      notifications.some((n) => n.message.includes('Pinned fact api = Action POST/GET only')),
    ).toBe(true);

    commands.get('lattice-mem')!('export', mockCtx);
    expect(notifications.some((n) => n.message.includes('# Lattice Memory Digest'))).toBe(true);

    commands.get('lattice-dream')!('', mockCtx);
    expect(notifications.some((n) => n.message.includes('Compacted memory'))).toBe(true);

    // 7. Uninstall cleans up all `.pi/` managed artifacts (including Lattice-only `.pi/mcp.json`)
    uninstallProject(repo);
    expect(fs.existsSync(extPath)).toBe(false);
    expect(fs.existsSync(specSkillPath)).toBe(false);
    expect(fs.existsSync(devSkillPath)).toBe(false);
    expect(fs.existsSync(auditSkillPath)).toBe(false);
    expect(fs.existsSync(mcpPath)).toBe(false);
  });

  it('wires restrained user_prompt clarify hint through Pi before_agent_start without busting systemPrompt cache', async () => {
    const home = makeTempDir('lattice-pi-clarify-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-pi-clarify-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'pi-clarify-demo', dependencies: {} }),
      'utf8',
    );
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/index.ts'), 'export const ok = true;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({
      cwd: repo,
      targets: ['pi'],
      auto: true,
      actor: 'pi-dev',
      commandBin: `${process.execPath} ${BIN_PATH}`,
    });

    const extPath = path.join(repo, '.pi', 'extensions', 'lattice.ts');
    const mod = (await import(`${pathToFileURL(extPath).href}?t=${Date.now()}`)) as {
      default: (api: unknown) => void;
    };
    type Handler = (event: Record<string, unknown>, ctx?: unknown) => unknown;
    const listeners = new Map<string, Handler>();
    mod.default({
      on: (event: string, handler: Handler) => {
        listeners.set(event, handler);
      },
    });
    const ctx = { cwd: repo };
    const beforeStart = listeners.get('before_agent_start')!;

    // Turn 1: bugfix prompt injects session_start systemPrompt only (no clarify hint)
    const turn1 = beforeStart({ systemPrompt: 'BASE', prompt: '帮我修复一下登录报错' }, ctx) as {
      systemPrompt?: string;
      message?: { customType: string; content: string; display: boolean };
    };
    expect(turn1.systemPrompt).toContain('[Lattice Session Context]');
    expect(turn1.message).toBeUndefined();

    // Turn 2: ambiguous feature prompt injects hidden clarify message WITHOUT touching systemPrompt
    const turn2 = beforeStart(
      { systemPrompt: 'BASE', prompt: '帮我新增一个基于租户的 API 限流模块' },
      ctx,
    ) as {
      systemPrompt?: string;
      message?: { customType: string; content: string; display: boolean };
    };
    expect(turn2.systemPrompt).toBeUndefined();
    expect(turn2.message?.customType).toBe('lattice-clarify');
    expect(turn2.message?.display).toBe(false);
    expect(turn2.message?.content).toContain('[Lattice Clarify]');

    // Turn 3: follow-up in same session is deduplicated (returns undefined)
    const turn3 = beforeStart({ systemPrompt: 'BASE', prompt: '设计一下方案，按默认来' }, ctx);
    expect(turn3).toBeUndefined();
  });
});
