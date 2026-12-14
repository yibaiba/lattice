import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject, uninstallProject, upgradeProject } from '@lattice/adapters';
import {
  claimTask,
  createTask,
  loadConfig,
  openStateDb,
  resolveRepoPaths,
  runHookFast,
  runRepoDoctor,
  saveStateFact,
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

describe('Antigravity (AGY) Native Plugin & Protojson Hooks + Gemini CLI PreCompress', () => {
  it('installs native .agents/plugins/lattice/ bundle and enforces strict camelCase protojson hooks across all AGY lifecycle events', () => {
    const home = makeTempDir('lattice-agy-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-agy-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'agy-demo', dependencies: {} }),
      'utf8',
    );
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/main.ts'), 'export const v = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({ cwd: repo, targets: ['antigravity', 'gemini'], auto: true, actor: 'agy-dev' });

    const pluginDir = path.join(repo, '.agents', 'plugins', 'lattice');
    expect(fs.existsSync(path.join(pluginDir, 'plugin.json'))).toBe(true);
    // Zero-MCP progressive default: no mcp_config.json and no mcpServers in .gemini/settings.json
    expect(fs.existsSync(path.join(pluginDir, 'mcp_config.json'))).toBe(false);
    expect(fs.existsSync(path.join(pluginDir, 'hooks.json'))).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, 'skills', 'lattice-spec', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, 'skills', 'lattice-dev', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, 'skills', 'lattice-audit', 'SKILL.md'))).toBe(true);
    // Default skills are CLI-native (zero MCP tool references)
    const devSkill = fs.readFileSync(
      path.join(pluginDir, 'skills', 'lattice-dev', 'SKILL.md'),
      'utf8',
    );
    expect(devSkill).toContain('lt gate <id>');
    expect(devSkill).not.toContain('gate(action=');

    // Verify Gemini CLI PreCompress + startup/resume/clear SessionStart (zero-MCP default)
    const geminiSettings = JSON.parse(
      fs.readFileSync(path.join(repo, '.gemini', 'settings.json'), 'utf8'),
    ) as {
      mcpServers?: Record<string, unknown>;
      hooks: Record<string, Array<{ matcher: string }>>;
    };
    expect(geminiSettings.mcpServers).toBeUndefined();
    expect(geminiSettings.hooks.PreCompress).toHaveLength(1);
    expect(geminiSettings.hooks.SessionStart?.map((h) => h.matcher)).toEqual([
      'startup',
      'resume',
      'clear',
    ]);

    // Verify opt-in --with-mcp installs MCP configs cleanly, and upgrading back strips them!
    upgradeProject({ cwd: repo, targets: ['antigravity', 'gemini'], withMcp: true });
    expect(fs.existsSync(path.join(pluginDir, 'mcp_config.json'))).toBe(true);
    const geminiWithMcp = JSON.parse(
      fs.readFileSync(path.join(repo, '.gemini', 'settings.json'), 'utf8'),
    ) as { mcpServers?: Record<string, unknown> };
    expect(geminiWithMcp.mcpServers?.lattice).toBeDefined();

    upgradeProject({ cwd: repo, targets: ['antigravity', 'gemini'], withMcp: false });
    expect(fs.existsSync(path.join(pluginDir, 'mcp_config.json'))).toBe(false);
    const geminiBackToZeroMcp = JSON.parse(
      fs.readFileSync(path.join(repo, '.gemini', 'settings.json'), 'utf8'),
    ) as { mcpServers?: Record<string, unknown> };
    expect(geminiBackToZeroMcp.mcpServers).toBeUndefined();

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    expect(runRepoDoctor(db, paths).every((c) => c.ok)).toBe(true);

    saveStateFact(db, paths, config, 'runtime', 'Node 24 + native node:sqlite', 'agy-dev');
    const task = createTask(db, paths, config, {
      title: 'AGY feature',
      rigor: 'L1',
      allow: ['src/**'],
      deny: ['src/locked.ts'],
      steps: [{ id: 'S1', title: 'Implement feature' }],
      actor: 'agy-dev',
    });
    claimTask(db, paths, config, { taskId: task.id, actor: 'agy-dev' });
    db.close();

    // 1. AGY SessionStart returns strict protojson `injectSteps` with nested systemMessage object
    const sesRes = runHookFast({
      event: 'session_start',
      client: 'antigravity',
      cwd: repo,
      stdinText: JSON.stringify({
        conversationId: 'conv-1',
        workspacePaths: [repo],
        cwd: repo,
        hookEventName: 'SessionStart',
      }),
    });
    expect(sesRes.exitCode).toBe(0);
    const sesJson = JSON.parse(sesRes.stdout) as {
      injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
    };
    expect(Object.keys(sesJson)).toEqual(['injectSteps']);
    expect(sesJson.injectSteps[0]?.systemMessage.systemMessage).toContain('runtime=Node 24');
    expect(sesJson.injectSteps[0]?.systemMessage.systemMessage).toContain(task.id);

    // 2. AGY PreToolUse parses camelCase `toolCall: { name, args: { Path, Content, Edits, CommandLine } }`
    const denyLazy = runHookFast({
      event: 'pre_tool',
      client: 'antigravity',
      cwd: repo,
      stdinText: JSON.stringify({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: {
          id: 't1',
          name: 'edit_file',
          args: {
            Path: path.join(repo, 'src/main.ts'),
            Edits: [{ Target: 'v = 1', Replacement: '// ... existing code ...' }],
          },
        },
      }),
    });
    expect(denyLazy.exitCode).toBe(0);
    const denyJson = JSON.parse(denyLazy.stdout) as { decision: string; reason: string };
    expect(denyJson.decision).toBe('deny');
    expect(denyJson.reason).toContain('Anti-Laziness');

    // 3. AGY PostToolUse leaves tool output intact (`{}`) and queues 1s hallucination alert for PreInvocation!
    fs.writeFileSync(
      path.join(repo, 'src/bad.ts'),
      "import { ghost } from './does-not-exist.js';\nexport const x = ghost;\n",
      'utf8',
    );
    const postRes = runHookFast({
      event: 'post_tool',
      client: 'antigravity',
      cwd: repo,
      stdinText: JSON.stringify({
        hookEventName: 'PostToolUse',
        cwd: repo,
        toolCall: { id: 't2', name: 'write_file', args: { Path: path.join(repo, 'src/bad.ts') } },
      }),
    });
    expect(postRes.stdout).toBe('{}');

    const preInv = runHookFast({
      event: 'pre_invocation',
      client: 'antigravity',
      cwd: repo,
      stdinText: JSON.stringify({ hookEventName: 'PreInvocation', cwd: repo, invocationNum: 1 }),
    });
    const preInvJson = JSON.parse(preInv.stdout) as {
      injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
    };
    expect(preInvJson.injectSteps[0]?.systemMessage.systemMessage).toContain('Hallucination Probe');

    // Second PreInvocation is idempotent (queue drained -> `{}`)
    const preInv2 = runHookFast({
      event: 'pre_invocation',
      client: 'antigravity',
      cwd: repo,
      stdinText: JSON.stringify({ hookEventName: 'PreInvocation', cwd: repo, invocationNum: 2 }),
    });
    expect(preInv2.stdout).toBe('{}');

    // 4. AGY Stop emits strict protojson `{ decision: "continue", reason }` up to 3x, then allows!
    for (let i = 1; i <= 3; i++) {
      const stopRes = runHookFast({
        event: 'stop',
        client: 'antigravity',
        cwd: repo,
        stdinText: JSON.stringify({
          hookEventName: 'Stop',
          cwd: repo,
          terminationReason: 'NO_TOOL_CALL',
        }),
      });
      expect(JSON.parse(stopRes.stdout).decision).toBe('continue');
    }
    const stop4 = runHookFast({
      event: 'stop',
      client: 'antigravity',
      cwd: repo,
      stdinText: JSON.stringify({ hookEventName: 'Stop', cwd: repo, continuationActive: true }),
    });
    expect(JSON.parse(stop4.stdout).decision).toBe('allow');

    // 5. Gemini CLI PreCompress snapshots memory and returns strict Gemini JSON with hookEventName=PreCompress
    const preCompress = runHookFast({
      event: 'PreCompress',
      client: 'gemini',
      cwd: repo,
      stdinText: JSON.stringify({ cwd: repo }),
    });
    expect(preCompress.exitCode).toBe(0);
    const pcJson = JSON.parse(preCompress.stdout) as {
      decision: string;
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(pcJson.decision).toBe('allow');
    expect(pcJson.hookSpecificOutput.hookEventName).toBe('PreCompress');
    expect(pcJson.hookSpecificOutput.additionalContext).toContain('PreCompact');

    // 6. Uninstall removes `.agents/plugins/lattice` cleanly
    uninstallProject(repo);
    expect(fs.existsSync(pluginDir)).toBe(false);
  });
});
