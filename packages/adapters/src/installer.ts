import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {
  defaultConfig,
  inoculateRepoFromBrain,
  loadConfig,
  openStateDb,
  refreshRepoMap,
  registerRepo,
  resolveRepoPaths,
  saveConfig,
  saveLocalIdentity,
  unregisterRepo,
  type ModelFamily,
  type SyncMode,
} from '@lattice/core';
import { buildAutoConfig, type DetectedRepoProfile } from './detect.js';
import { mergeRulePackIntoConfig, resolveRulePack } from './packs.js';
import { renderPiExtension } from './pi-extension.js';
import {
  AGENTS_MD_SNIPPET,
  LATTICE_SPEC_SKILL_MD,
  LATTICE_DEV_SKILL_MD,
  LATTICE_AUDIT_SKILL_MD,
  LATTICE_MARKER_END,
  LATTICE_MARKER_START,
} from './skills.js';

export type AdapterTarget =
  'claude' | 'gemini' | 'codex' | 'cursor' | 'opencode' | 'antigravity' | 'pi';

export interface InitOptions {
  cwd: string;
  targets: AdapterTarget[];
  auto?: boolean;
  dryRun?: boolean;
  gitHooks?: boolean;
  syncMode?: SyncMode;
  actor?: string;
  modelFamily?: ModelFamily;
  commandBin?: string;
  packs?: string[];
}

export interface PlannedAction {
  op: 'create' | 'update' | 'delete' | 'noop';
  path: string;
  detail: string;
}

export interface InitResult {
  dryRun: boolean;
  repoRoot: string;
  profile?: DetectedRepoProfile;
  actions: PlannedAction[];
  indexedFiles: number;
}

function readJsonObj(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeFileManaged(
  filePath: string,
  content: string,
  actions: PlannedAction[],
  dryRun: boolean,
  detail: string,
): void {
  const exists = fs.existsSync(filePath);
  const current = exists ? fs.readFileSync(filePath, 'utf8') : null;
  if (current === content) {
    actions.push({ op: 'noop', path: filePath, detail: `${detail} (unchanged)` });
    return;
  }
  actions.push({ op: exists ? 'update' : 'create', path: filePath, detail });
  if (!dryRun) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
  }
}

function upsertMarkedBlock(
  existing: string,
  block: string,
  startMarker: string,
  endMarker: string,
): string {
  const re = new RegExp(`${escapeRe(startMarker)}[\\s\\S]*?${escapeRe(endMarker)}`, 'm');
  if (re.test(existing)) {
    return existing.replace(re, block);
  }
  const sep =
    existing.length === 0
      ? ''
      : existing.endsWith('\n\n')
        ? ''
        : existing.endsWith('\n')
          ? '\n'
          : '\n\n';
  return `${existing}${sep}${block}\n`;
}

function removeMarkedBlock(existing: string, startMarker: string, endMarker: string): string {
  const re = new RegExp(
    `\\r?\\n?\\r?\\n?${escapeRe(startMarker)}[\\s\\S]*?${escapeRe(endMarker)}\\r?\\n?`,
    'm',
  );
  return existing
    .replace(re, '\n')
    .replace(/^\n+/, '')
    .replace(/\n{3,}/g, '\n\n');
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mergeMcpJson(
  existing: Record<string, unknown>,
  bin: string,
  serverKey = 'mcpServers',
): Record<string, unknown> {
  const servers =
    existing[serverKey] && typeof existing[serverKey] === 'object'
      ? { ...(existing[serverKey] as Record<string, unknown>) }
      : {};
  servers.lattice = {
    command: bin,
    args: ['mcp'],
  };
  return { ...existing, [serverKey]: servers };
}

function mergeClaudeSettings(
  existing: Record<string, unknown>,
  bin: string,
): Record<string, unknown> {
  const hooks =
    existing.hooks && typeof existing.hooks === 'object'
      ? { ...(existing.hooks as Record<string, unknown>) }
      : {};

  const makeEntry = (event: string, matcher?: string) => ({
    ...(matcher ? { matcher } : {}),
    hooks: [
      {
        type: 'command',
        command: `${bin} hook ${event} --client claude`,
      },
    ],
  });

  const stripOld = (arr: unknown): unknown[] => {
    if (!Array.isArray(arr)) return [];
    return arr.filter(
      (item) =>
        !JSON.stringify(item).includes(' hook ') ||
        !JSON.stringify(item).includes('--client claude'),
    );
  };

  hooks.SessionStart = [...stripOld(hooks.SessionStart), makeEntry('session_start')];
  hooks.PreToolUse = [
    ...stripOld(hooks.PreToolUse),
    makeEntry('pre_tool', 'Write|Edit|MultiEdit|Bash|Agent|Task'),
  ];
  hooks.PostToolUse = [
    ...stripOld(hooks.PostToolUse),
    makeEntry('post_tool', 'Write|Edit|MultiEdit|Bash'),
  ];
  hooks.SubagentStart = [...stripOld(hooks.SubagentStart), makeEntry('subagent_start')];
  hooks.SubagentStop = [...stripOld(hooks.SubagentStop), makeEntry('subagent_stop')];
  hooks.Stop = [...stripOld(hooks.Stop), makeEntry('stop')];
  hooks.PreCompact = [...stripOld(hooks.PreCompact), makeEntry('pre_compact')];

  return { ...existing, hooks };
}

function mergeGeminiSettings(
  existing: Record<string, unknown>,
  bin: string,
): Record<string, unknown> {
  const withMcp = mergeMcpJson(existing, bin, 'mcpServers');
  const hooks =
    withMcp.hooks && typeof withMcp.hooks === 'object'
      ? { ...(withMcp.hooks as Record<string, unknown>) }
      : {};

  const stripOld = (arr: unknown): unknown[] => {
    if (!Array.isArray(arr)) return [];
    return arr.filter((item) => !JSON.stringify(item).includes('--client gemini'));
  };

  const makeEntry = (name: string, event: string, matcher: string) => ({
    matcher,
    hooks: [
      {
        name: `lattice-${name}`,
        type: 'command',
        command: `${bin} hook ${event} --client gemini`,
        timeout: 5000,
      },
    ],
  });

  hooks.SessionStart = [
    ...stripOld(hooks.SessionStart),
    makeEntry('session-start', 'session_start', 'startup'),
    makeEntry('session-resume', 'session_start', 'resume'),
    makeEntry('session-clear', 'session_start', 'clear'),
  ];
  hooks.BeforeTool = [
    ...stripOld(hooks.BeforeTool),
    makeEntry(
      'before-tool',
      'pre_tool',
      'write_file|edit_file|replace|run_command|run_shell_command',
    ),
  ];
  hooks.AfterTool = [
    ...stripOld(hooks.AfterTool),
    makeEntry(
      'after-tool',
      'post_tool',
      'write_file|edit_file|replace|run_command|run_shell_command',
    ),
  ];
  hooks.PreCompress = [
    ...stripOld(hooks.PreCompress),
    makeEntry('pre-compress', 'pre_compact', '*'),
  ];
  hooks.AfterAgent = [...stripOld(hooks.AfterAgent), makeEntry('after-agent', 'stop', '*')];

  return { ...withMcp, hooks };
}

function buildAntigravityHooks(bin: string): Record<string, unknown> {
  return {
    lattice: {
      SessionStart: [
        {
          type: 'command',
          command: `${bin} hook session_start --client antigravity`,
          timeout: 5,
        },
      ],
      PreInvocation: [
        {
          type: 'command',
          command: `${bin} hook pre_invocation --client antigravity`,
          timeout: 5,
        },
      ],
      PreToolUse: [
        {
          matcher: 'write_file|edit_file|run_command',
          hooks: [
            {
              type: 'command',
              command: `${bin} hook pre_tool --client antigravity`,
              timeout: 5,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: 'write_file|edit_file|run_command',
          hooks: [
            {
              type: 'command',
              command: `${bin} hook post_tool --client antigravity`,
              timeout: 5,
            },
          ],
        },
      ],
      Stop: [
        {
          type: 'command',
          command: `${bin} hook stop --client antigravity`,
          timeout: 10,
        },
      ],
    },
  };
}

function mergeCursorHooks(existing: Record<string, unknown>, bin: string): Record<string, unknown> {
  const hooks =
    existing.hooks && typeof existing.hooks === 'object'
      ? { ...(existing.hooks as Record<string, unknown>) }
      : {};

  const stripOld = (arr: unknown): unknown[] => {
    if (!Array.isArray(arr)) return [];
    return arr.filter((item) => !JSON.stringify(item).includes('--client cursor'));
  };

  hooks.beforeShellExecution = [
    ...stripOld(hooks.beforeShellExecution),
    { command: `${bin} hook pre_tool --client cursor`, timeout: 5 },
  ];
  hooks.afterFileEdit = [
    ...stripOld(hooks.afterFileEdit),
    { command: `${bin} hook post_tool --client cursor`, timeout: 5 },
  ];
  hooks.stop = [
    ...stripOld(hooks.stop),
    { command: `${bin} hook stop --client cursor`, timeout: 10 },
  ];

  return { version: 1, ...existing, hooks };
}

function mergeCodexHooks(existing: Record<string, unknown>, bin: string): Record<string, unknown> {
  const hooks =
    existing.hooks && typeof existing.hooks === 'object'
      ? { ...(existing.hooks as Record<string, unknown>) }
      : {};

  const stripOld = (arr: unknown): unknown[] => {
    if (!Array.isArray(arr)) return [];
    return arr.filter((item) => !JSON.stringify(item).includes('--client codex'));
  };

  const makeEntry = (event: string) => ({
    hooks: [{ type: 'command', command: `${bin} hook ${event} --client codex` }],
  });

  hooks.SessionStart = [...stripOld(hooks.SessionStart), makeEntry('session_start')];
  hooks.PreToolUse = [...stripOld(hooks.PreToolUse), makeEntry('pre_tool')];
  hooks.PostToolUse = [...stripOld(hooks.PostToolUse), makeEntry('post_tool')];
  hooks.Stop = [...stripOld(hooks.Stop), makeEntry('stop')];

  return { ...existing, hooks };
}

function mergeOpenCodeJson(
  existing: Record<string, unknown>,
  bin: string,
): Record<string, unknown> {
  const mcp =
    existing.mcp && typeof existing.mcp === 'object'
      ? { ...(existing.mcp as Record<string, unknown>) }
      : {};
  mcp.lattice = {
    type: 'local',
    command: [bin, 'mcp'],
    enabled: true,
  };
  return { ...existing, mcp };
}

export function initProject(opts: InitOptions): InitResult {
  const paths = resolveRepoPaths(opts.cwd);
  const dryRun = Boolean(opts.dryRun);
  const bin = opts.commandBin ?? 'lattice';
  const syncMode = opts.syncMode ?? 'git';
  const actions: PlannedAction[] = [];

  let profile: DetectedRepoProfile | undefined;
  let configToWrite = defaultConfig({ syncMode });

  if (opts.auto) {
    const auto = buildAutoConfig(paths.worktreeRoot, syncMode);
    configToWrite = auto.config;
    profile = auto.profile;
  }

  // Apply requested declarative Rule Packs (e.g. ts-esm-strict, nestjs-layered, python-pytest)
  if (opts.packs && opts.packs.length > 0) {
    const baseCfg = fs.existsSync(paths.configPath) ? loadConfig(paths) : configToWrite;
    let current = baseCfg;
    for (const packName of opts.packs) {
      const pack = resolveRulePack(paths, packName);
      if (!pack) {
        throw new Error(
          `Unknown rule pack: '${packName}'. Run 'lt pack list' to inspect available packs.`,
        );
      }
      const merged = mergeRulePackIntoConfig(current, pack);
      current = merged.config;
      actions.push({
        op: 'update',
        path: paths.configPath,
        detail: `Applied rule pack '${pack.name}' (+${merged.addedRules.length} rules)`,
      });
    }
    configToWrite = current;
    if (fs.existsSync(paths.configPath) && !dryRun) {
      saveConfig(paths, configToWrite);
    }
  }

  // 1. Minimal Git-tracked .lattice/ footprint (only 3 concepts + .gitattributes/.gitignore)
  if (!fs.existsSync(paths.configPath)) {
    writeFileManaged(
      paths.configPath,
      YAML.stringify(configToWrite, { lineWidth: 100 }),
      actions,
      dryRun,
      'Lattice config (lattice.yaml)',
    );
  } else {
    actions.push({ op: 'noop', path: paths.configPath, detail: 'Preserved existing lattice.yaml' });
  }

  writeFileManaged(
    path.join(paths.latticeDir, '.gitignore'),
    syncMode === 'local' ? '.local/\nstream.jsonl\n' : '.local/\n',
    actions,
    dryRun,
    'Lattice .gitignore',
  );

  writeFileManaged(
    path.join(paths.latticeDir, '.gitattributes'),
    'stream.jsonl merge=union\n',
    actions,
    dryRun,
    'Zero-conflict union merge driver for stream.jsonl',
  );

  if (syncMode === 'git' && !fs.existsSync(paths.streamPath)) {
    writeFileManaged(paths.streamPath, '', actions, dryRun, 'Shared append-only event stream');
  }

  if (!dryRun) {
    fs.mkdirSync(paths.specsDir, { recursive: true });
    fs.mkdirSync(paths.changesDir, { recursive: true });
    fs.mkdirSync(paths.localDir, { recursive: true });

    const actor = opts.actor || os.userInfo().username || 'dev';
    if (!fs.existsSync(paths.localIdentityPath) || opts.actor || opts.modelFamily) {
      saveLocalIdentity(paths, {
        actor,
        client: opts.targets[0] ?? 'cli',
        modelFamily: opts.modelFamily ?? 'other',
      });
    }
    if (!fs.existsSync(paths.configPath)) {
      saveConfig(paths, configToWrite);
    }
  }

  // 2. Non-destructive AGENTS.md routing block
  const agentsMdPath = path.join(paths.worktreeRoot, 'AGENTS.md');
  const existingAgents = fs.existsSync(agentsMdPath) ? fs.readFileSync(agentsMdPath, 'utf8') : '';
  const updatedAgents = upsertMarkedBlock(
    existingAgents,
    AGENTS_MD_SNIPPET,
    LATTICE_MARKER_START,
    LATTICE_MARKER_END,
  );
  writeFileManaged(agentsMdPath, updatedAgents, actions, dryRun, 'AGENTS.md Lattice routing block');

  // 3. Target-specific skills, MCP, and native Hooks
  const targetSet = new Set(opts.targets);
  const needsAgentsSkills =
    targetSet.has('gemini') ||
    targetSet.has('codex') ||
    targetSet.has('cursor') ||
    targetSet.has('opencode');

  if (needsAgentsSkills) {
    writeFileManaged(
      path.join(paths.worktreeRoot, '.agents', 'skills', 'lattice-spec', 'SKILL.md'),
      LATTICE_SPEC_SKILL_MD,
      actions,
      dryRun,
      'Portable skill: lattice-spec',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.agents', 'skills', 'lattice-dev', 'SKILL.md'),
      LATTICE_DEV_SKILL_MD,
      actions,
      dryRun,
      'Portable skill: lattice-dev',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.agents', 'skills', 'lattice-audit', 'SKILL.md'),
      LATTICE_AUDIT_SKILL_MD,
      actions,
      dryRun,
      'Portable skill: lattice-audit',
    );
  }

  if (targetSet.has('claude')) {
    writeFileManaged(
      path.join(paths.worktreeRoot, '.claude', 'skills', 'lattice-spec', 'SKILL.md'),
      LATTICE_SPEC_SKILL_MD,
      actions,
      dryRun,
      'Claude skill: lattice-spec',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.claude', 'skills', 'lattice-dev', 'SKILL.md'),
      LATTICE_DEV_SKILL_MD,
      actions,
      dryRun,
      'Claude skill: lattice-dev',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.claude', 'skills', 'lattice-audit', 'SKILL.md'),
      LATTICE_AUDIT_SKILL_MD,
      actions,
      dryRun,
      'Claude skill: lattice-audit',
    );
    const mcpPath = path.join(paths.worktreeRoot, '.mcp.json');
    const mergedMcp = mergeMcpJson(readJsonObj(mcpPath), bin, 'mcpServers');
    writeFileManaged(
      mcpPath,
      JSON.stringify(mergedMcp, null, 2) + '\n',
      actions,
      dryRun,
      'Claude MCP config',
    );

    const settingsPath = path.join(paths.worktreeRoot, '.claude', 'settings.json');
    const mergedSettings = mergeClaudeSettings(readJsonObj(settingsPath), bin);
    writeFileManaged(
      settingsPath,
      JSON.stringify(mergedSettings, null, 2) + '\n',
      actions,
      dryRun,
      'Claude Code native hooks',
    );
  }

  if (targetSet.has('gemini')) {
    const geminiPath = path.join(paths.worktreeRoot, '.gemini', 'settings.json');
    const mergedGemini = mergeGeminiSettings(readJsonObj(geminiPath), bin);
    writeFileManaged(
      geminiPath,
      JSON.stringify(mergedGemini, null, 2) + '\n',
      actions,
      dryRun,
      'Gemini CLI MCP & hooks (with PreCompress)',
    );
  }

  if (targetSet.has('antigravity')) {
    const pluginDir = path.join(paths.worktreeRoot, '.agents', 'plugins', 'lattice');
    writeFileManaged(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({ name: 'lattice' }, null, 2) + '\n',
      actions,
      dryRun,
      'Antigravity plugin manifest (.agents/plugins/lattice/plugin.json)',
    );
    writeFileManaged(
      path.join(pluginDir, 'mcp_config.json'),
      JSON.stringify(mergeMcpJson({}, bin, 'mcpServers'), null, 2) + '\n',
      actions,
      dryRun,
      'Antigravity plugin MCP config (mcp_config.json)',
    );
    writeFileManaged(
      path.join(pluginDir, 'hooks.json'),
      JSON.stringify(buildAntigravityHooks(bin), null, 2) + '\n',
      actions,
      dryRun,
      'Antigravity native protojson hooks (hooks.json)',
    );
    writeFileManaged(
      path.join(pluginDir, 'skills', 'lattice-spec', 'SKILL.md'),
      LATTICE_SPEC_SKILL_MD,
      actions,
      dryRun,
      'Antigravity plugin skill: lattice-spec',
    );
    writeFileManaged(
      path.join(pluginDir, 'skills', 'lattice-dev', 'SKILL.md'),
      LATTICE_DEV_SKILL_MD,
      actions,
      dryRun,
      'Antigravity plugin skill: lattice-dev',
    );
    writeFileManaged(
      path.join(pluginDir, 'skills', 'lattice-audit', 'SKILL.md'),
      LATTICE_AUDIT_SKILL_MD,
      actions,
      dryRun,
      'Antigravity plugin skill: lattice-audit',
    );
  }

  if (targetSet.has('codex')) {
    const codexTomlPath = path.join(paths.worktreeRoot, '.codex', 'config.toml');
    const existingToml = fs.existsSync(codexTomlPath) ? fs.readFileSync(codexTomlPath, 'utf8') : '';
    const tomlBlock = `# lattice:start\n[mcp_servers.lattice]\ncommand = "${bin}"\nargs = ["mcp"]\n# lattice:end`;
    const mergedToml = upsertMarkedBlock(
      existingToml,
      tomlBlock,
      '# lattice:start',
      '# lattice:end',
    );
    writeFileManaged(
      codexTomlPath,
      mergedToml,
      actions,
      dryRun,
      'Codex MCP config (.codex/config.toml)',
    );

    const codexHooksPath = path.join(paths.worktreeRoot, '.codex', 'hooks.json');
    const mergedCodexHooks = mergeCodexHooks(readJsonObj(codexHooksPath), bin);
    writeFileManaged(
      codexHooksPath,
      JSON.stringify(mergedCodexHooks, null, 2) + '\n',
      actions,
      dryRun,
      'Codex native hooks',
    );
  }

  if (targetSet.has('cursor')) {
    const cursorMcpPath = path.join(paths.worktreeRoot, '.cursor', 'mcp.json');
    const mergedCursorMcp = mergeMcpJson(readJsonObj(cursorMcpPath), bin, 'mcpServers');
    writeFileManaged(
      cursorMcpPath,
      JSON.stringify(mergedCursorMcp, null, 2) + '\n',
      actions,
      dryRun,
      'Cursor MCP config',
    );

    const cursorHooksPath = path.join(paths.worktreeRoot, '.cursor', 'hooks.json');
    const mergedCursorHooks = mergeCursorHooks(readJsonObj(cursorHooksPath), bin);
    writeFileManaged(
      cursorHooksPath,
      JSON.stringify(mergedCursorHooks, null, 2) + '\n',
      actions,
      dryRun,
      'Cursor native hooks (v1)',
    );
  }

  if (targetSet.has('opencode')) {
    const ocPath = path.join(paths.worktreeRoot, 'opencode.json');
    const mergedOc = mergeOpenCodeJson(readJsonObj(ocPath), bin);
    writeFileManaged(
      ocPath,
      JSON.stringify(mergedOc, null, 2) + '\n',
      actions,
      dryRun,
      'OpenCode MCP config',
    );
  }

  if (targetSet.has('pi')) {
    writeFileManaged(
      path.join(paths.worktreeRoot, '.pi', 'extensions', 'lattice.ts'),
      renderPiExtension(bin),
      actions,
      dryRun,
      'Pi native extension (hooks + TUI commands)',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.pi', 'skills', 'lattice-spec', 'SKILL.md'),
      LATTICE_SPEC_SKILL_MD,
      actions,
      dryRun,
      'Pi skill: lattice-spec',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.pi', 'skills', 'lattice-dev', 'SKILL.md'),
      LATTICE_DEV_SKILL_MD,
      actions,
      dryRun,
      'Pi skill: lattice-dev',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.pi', 'skills', 'lattice-audit', 'SKILL.md'),
      LATTICE_AUDIT_SKILL_MD,
      actions,
      dryRun,
      'Pi skill: lattice-audit',
    );
    const piMcpPath = path.join(paths.worktreeRoot, '.pi', 'mcp.json');
    const mergedPiMcp = mergeMcpJson(readJsonObj(piMcpPath), bin, 'mcpServers');
    writeFileManaged(
      piMcpPath,
      JSON.stringify(mergedPiMcp, null, 2) + '\n',
      actions,
      dryRun,
      'Pi MCP config (.pi/mcp.json)',
    );
  }

  // 4. Optional native Git pre-commit safety net (covers Antigravity / clients without PreToolUse hooks)
  if (opts.gitHooks && paths.isGitRepo) {
    const preCommitPath = path.join(paths.mainRepoRoot, '.git', 'hooks', 'pre-commit');
    const existingHook = fs.existsSync(preCommitPath)
      ? fs.readFileSync(preCommitPath, 'utf8')
      : '#!/usr/bin/env sh\n';
    const gitBlock = `# lattice:start\n${bin} gate --staged || exit 1\n# lattice:end`;
    const mergedHook = upsertMarkedBlock(
      existingHook,
      gitBlock,
      '# lattice:start',
      '# lattice:end',
    );
    writeFileManaged(preCommitPath, mergedHook, actions, dryRun, 'Git pre-commit safety gate');
    if (!dryRun && process.platform !== 'win32' && fs.existsSync(preCommitPath)) {
      fs.chmodSync(preCommitPath, 0o755);
    }
  }

  // 5. Initialize SQLite state, register in global registry, warm Repo Map, and auto-inoculate from Global Brain
  let indexedFiles = 0;
  if (!dryRun) {
    const db = openStateDb(paths.stateDbPath);
    try {
      const scan = refreshRepoMap(db, paths.worktreeRoot);
      indexedFiles = scan.scanned;
      if (opts.auto) {
        const activeConfig = loadConfig(paths);
        const inoc = inoculateRepoFromBrain(db, paths, activeConfig, {
          actor: opts.actor || os.userInfo().username || 'dev',
        });
        if (inoc.inoculatedCount > 0) {
          actions.push({
            op: 'update',
            path: paths.stateDbPath,
            detail: `Auto-inoculated ${inoc.inoculatedCount} stack-matched vaccine(s) from Global Brain [${inoc.detectedStacks.join(',')}]`,
          });
        }
      }
    } finally {
      db.close();
    }
    registerRepo(paths.mainRepoRoot);
  }

  return {
    dryRun,
    repoRoot: paths.mainRepoRoot,
    profile,
    actions,
    indexedFiles,
  };
}

export function upgradeProject(opts: Omit<InitOptions, 'auto'>): InitResult {
  // Re-runs managed skill/hook/MCP updates while strictly preserving user's lattice.yaml & specs/
  return initProject({ ...opts, auto: false });
}

export function uninstallProject(cwd: string, dryRun = false): PlannedAction[] {
  const paths = resolveRepoPaths(cwd);
  const actions: PlannedAction[] = [];

  // 1. Remove AGENTS.md marked block cleanly
  const agentsMdPath = path.join(paths.worktreeRoot, 'AGENTS.md');
  if (fs.existsSync(agentsMdPath)) {
    const raw = fs.readFileSync(agentsMdPath, 'utf8');
    if (raw.includes(LATTICE_MARKER_START)) {
      const cleaned = removeMarkedBlock(raw, LATTICE_MARKER_START, LATTICE_MARKER_END);
      if (cleaned.trim().length === 0) {
        actions.push({ op: 'delete', path: agentsMdPath, detail: 'Remove Lattice-only AGENTS.md' });
        if (!dryRun) fs.unlinkSync(agentsMdPath);
      } else {
        actions.push({
          op: 'update',
          path: agentsMdPath,
          detail: 'Remove Lattice block from AGENTS.md',
        });
        if (!dryRun) fs.writeFileSync(agentsMdPath, cleaned, 'utf8');
      }
    }
  }

  // 2. Remove managed skill directories
  const skillDirs = [
    path.join(paths.worktreeRoot, '.agents', 'skills', 'lattice-spec'),
    path.join(paths.worktreeRoot, '.agents', 'skills', 'lattice-dev'),
    path.join(paths.worktreeRoot, '.agents', 'skills', 'lattice-audit'),
    path.join(paths.worktreeRoot, '.claude', 'skills', 'lattice-spec'),
    path.join(paths.worktreeRoot, '.claude', 'skills', 'lattice-dev'),
    path.join(paths.worktreeRoot, '.claude', 'skills', 'lattice-audit'),
    path.join(paths.worktreeRoot, '.pi', 'skills', 'lattice-spec'),
    path.join(paths.worktreeRoot, '.pi', 'skills', 'lattice-dev'),
    path.join(paths.worktreeRoot, '.pi', 'skills', 'lattice-audit'),
  ];
  for (const dir of skillDirs) {
    if (fs.existsSync(dir)) {
      actions.push({ op: 'delete', path: dir, detail: 'Remove managed Lattice skill' });
      if (!dryRun) fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const piExtPath = path.join(paths.worktreeRoot, '.pi', 'extensions', 'lattice.ts');
  if (fs.existsSync(piExtPath)) {
    actions.push({ op: 'delete', path: piExtPath, detail: 'Remove managed Pi extension' });
    if (!dryRun) fs.unlinkSync(piExtPath);
  }

  const agyPluginDir = path.join(paths.worktreeRoot, '.agents', 'plugins', 'lattice');
  if (fs.existsSync(agyPluginDir)) {
    actions.push({ op: 'delete', path: agyPluginDir, detail: 'Remove managed Antigravity plugin' });
    if (!dryRun) fs.rmSync(agyPluginDir, { recursive: true, force: true });
  }

  // 3. Remove lattice entries from JSON configs without losing user settings
  const stripMcpFromJson = (rel: string, key = 'mcpServers') => {
    const abs = path.join(paths.worktreeRoot, rel);
    if (!fs.existsSync(abs)) return;
    const obj = readJsonObj(abs);
    let changed = false;
    if (
      obj[key] &&
      typeof obj[key] === 'object' &&
      'lattice' in (obj[key] as Record<string, unknown>)
    ) {
      delete (obj[key] as Record<string, unknown>).lattice;
      changed = true;
    }
    if (obj.hooks && typeof obj.hooks === 'object') {
      const hooks = obj.hooks as Record<string, unknown>;
      for (const [k, v] of Object.entries(hooks)) {
        if (Array.isArray(v)) {
          const filtered = v.filter((item) => !JSON.stringify(item).includes(' hook '));
          if (filtered.length !== v.length) {
            hooks[k] = filtered;
            changed = true;
          }
        }
      }
    }
    if (changed) {
      actions.push({ op: 'update', path: abs, detail: `Strip Lattice entries from ${rel}` });
      if (!dryRun) fs.writeFileSync(abs, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    }
  };

  stripMcpFromJson('.mcp.json', 'mcpServers');
  stripMcpFromJson('.claude/settings.json', 'mcpServers');
  stripMcpFromJson('.gemini/settings.json', 'mcpServers');
  stripMcpFromJson('.cursor/mcp.json', 'mcpServers');
  stripMcpFromJson('.cursor/hooks.json', 'mcpServers');
  stripMcpFromJson('.codex/hooks.json', 'mcpServers');
  stripMcpFromJson('.pi/mcp.json', 'mcpServers');
  stripMcpFromJson('opencode.json', 'mcp');

  // 4. Clean Codex config.toml block & Git pre-commit block
  for (const target of [
    path.join(paths.worktreeRoot, '.codex', 'config.toml'),
    path.join(paths.mainRepoRoot, '.git', 'hooks', 'pre-commit'),
  ]) {
    if (!fs.existsSync(target)) continue;
    const raw = fs.readFileSync(target, 'utf8');
    if (raw.includes('# lattice:start')) {
      const cleaned = removeMarkedBlock(raw, '# lattice:start', '# lattice:end');
      actions.push({ op: 'update', path: target, detail: 'Strip Lattice marker block' });
      if (!dryRun) fs.writeFileSync(target, cleaned, 'utf8');
    }
  }

  if (!dryRun) {
    unregisterRepo(paths.mainRepoRoot);
  }

  return actions;
}
