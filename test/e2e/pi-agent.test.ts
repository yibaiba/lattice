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

    initProject({
      cwd: repo,
      targets: ['pi'],
      auto: true,
      actor: 'pi-dev',
      commandBin: `${process.execPath} ${BIN_PATH}`,
    });

    const extPath = path.join(repo, '.pi', 'extensions', 'lattice.ts');
    const devSkillPath = path.join(repo, '.pi', 'skills', 'lattice-dev', 'SKILL.md');
    const auditSkillPath = path.join(repo, '.pi', 'skills', 'lattice-audit', 'SKILL.md');
    const mcpPath = path.join(repo, '.pi', 'mcp.json');

    expect(fs.existsSync(extPath)).toBe(true);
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
    const listeners = new Map<string, Handler>();
    const commands = new Map<string, (args: string, ctx?: unknown) => unknown>();
    const followUps: string[] = [];
    const notifications: Array<{ message: string; level?: string }> = [];

    const mockPi = {
      on: (event: string, handler: Handler) => {
        listeners.set(event, handler);
      },
      registerCommand: (
        name: string,
        opts: { description: string; handler: (args: string, ctx?: unknown) => unknown },
      ) => {
        commands.set(name, opts.handler);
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
      'session_before_compact',
      'tool_call',
      'tool_result',
    ]);
    expect([...commands.keys()].sort()).toEqual([
      'lattice-gate',
      'lattice-handoff',
      'lattice-mem',
      'lattice-remember',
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

    // 5. session_before_compact snapshots cleanly
    listeners.get('session_before_compact')!({}, mockCtx);
    expect(notifications.some((n) => n.message.includes('PreCompact'))).toBe(true);

    // 6. TUI slash commands `/lattice-status`, `/lattice-remember`, `/lattice-mem` run real CLI
    commands.get('lattice-status')!('', mockCtx);
    expect(notifications.some((n) => n.message.includes('active=1'))).toBe(true);

    commands.get('lattice-remember')!('orm=Drizzle only', mockCtx);
    expect(notifications.some((n) => n.message.includes('Pinned fact orm = Drizzle only'))).toBe(
      true,
    );

    commands.get('lattice-mem')!('Drizzle', mockCtx);
    expect(notifications.some((n) => n.message.includes('Drizzle only'))).toBe(true);

    // 7. Uninstall cleans up all `.pi/` managed artifacts without deleting `.pi/mcp.json` user fields
    uninstallProject(repo);
    expect(fs.existsSync(extPath)).toBe(false);
    expect(fs.existsSync(devSkillPath)).toBe(false);
    expect(fs.existsSync(auditSkillPath)).toBe(false);
    const mcpAfter = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as {
      mcpServers?: Record<string, unknown>;
    };
    expect(mcpAfter.mcpServers?.lattice).toBeUndefined();
  });
});
