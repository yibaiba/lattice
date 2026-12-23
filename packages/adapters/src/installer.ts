import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {
  bootstrapLivingSpecs,
  defaultConfig,
  inoculateRepoFromBrain,
  listLivingSpecFiles,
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
import {
  mergeRulePackIntoConfig,
  resolveRulePack,
  scanRepoForRulePack,
  type ScannedRulePackResult,
} from './packs.js';
import { renderPiExtension } from './pi-extension.js';
import { LATTICE_MARKER_END, LATTICE_MARKER_START, renderLatticeDocs } from './skills.js';

export type AdapterTarget =
  'claude' | 'gemini' | 'codex' | 'cursor' | 'opencode' | 'antigravity' | 'pi';

export interface InitOptions {
  cwd: string;
  targets: AdapterTarget[];
  auto?: boolean;
  /** Auto-scan repo conventions into lattice.yaml rules during --auto fresh init (default true when auto=true and no explicit packs) */
  autoRules?: boolean;
  dryRun?: boolean;
  gitHooks?: boolean;
  syncMode?: SyncMode;
  actor?: string;
  modelFamily?: ModelFamily;
  commandBin?: string;
  packs?: string[];
  /** Opt in to 11-tool MCP server configs & Pi native tools (default false: zero-MCP progressive CLI + Hooks + Skills) */
  withMcp?: boolean;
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
  scannedPack?: ScannedRulePackResult;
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
  hooks.UserPromptSubmit = [...stripOld(hooks.UserPromptSubmit), makeEntry('user_prompt')];
  hooks.PreToolUse = [
    ...stripOld(hooks.PreToolUse),
    makeEntry('pre_tool', 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|Agent|Task'),
  ];
  hooks.PostToolUse = [
    ...stripOld(hooks.PostToolUse),
    makeEntry('post_tool', 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell'),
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
  withMcp: boolean,
): Record<string, unknown> {
  const base = withMcp ? mergeMcpJson(existing, bin, 'mcpServers') : { ...existing };
  if (
    !withMcp &&
    base.mcpServers &&
    typeof base.mcpServers === 'object' &&
    'lattice' in (base.mcpServers as Record<string, unknown>)
  ) {
    const copy = { ...(base.mcpServers as Record<string, unknown>) };
    delete copy.lattice;
    if (Object.keys(copy).length === 0) {
      delete base.mcpServers;
    } else {
      base.mcpServers = copy;
    }
  }
  const hooks =
    base.hooks && typeof base.hooks === 'object'
      ? { ...(base.hooks as Record<string, unknown>) }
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
  hooks.BeforeAgent = [
    ...stripOld(hooks.BeforeAgent),
    makeEntry('before-agent', 'user_prompt', '*'),
  ];
  hooks.BeforeTool = [
    ...stripOld(hooks.BeforeTool),
    makeEntry(
      'before-tool',
      'pre_tool',
      'write_file|edit_file|replace|run_command|run_shell_command|run_powershell',
    ),
  ];
  hooks.AfterTool = [
    ...stripOld(hooks.AfterTool),
    makeEntry(
      'after-tool',
      'post_tool',
      'write_file|edit_file|replace|run_command|run_shell_command|run_powershell',
    ),
  ];
  hooks.PreCompress = [
    ...stripOld(hooks.PreCompress),
    makeEntry('pre-compress', 'pre_compact', '*'),
  ];
  hooks.AfterAgent = [...stripOld(hooks.AfterAgent), makeEntry('after-agent', 'stop', '*')];

  return { ...base, hooks };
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

  hooks.beforeSubmitPrompt = [
    ...stripOld(hooks.beforeSubmitPrompt),
    { command: `${bin} hook user_prompt --client cursor`, timeout: 5 },
  ];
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
  hooks.UserPromptSubmit = [...stripOld(hooks.UserPromptSubmit), makeEntry('user_prompt')];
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
  let scannedPack: ScannedRulePackResult | undefined;
  let configToWrite = defaultConfig({ syncMode });

  if (opts.auto) {
    const auto = buildAutoConfig(paths.worktreeRoot, syncMode);
    configToWrite = auto.config;
    profile = auto.profile;

    if (opts.autoRules !== false && (!opts.packs || opts.packs.length === 0)) {
      scannedPack = scanRepoForRulePack(paths.worktreeRoot);
      if (
        !fs.existsSync(paths.configPath) &&
        (scannedPack.pack.rules.length > 0 || scannedPack.pack.forbiddenPaths.length > 0)
      ) {
        const merged = mergeRulePackIntoConfig(configToWrite, scannedPack.pack);
        configToWrite = merged.config;
        actions.push({
          op: 'update',
          path: paths.configPath,
          detail: `Auto-scanned project rules '${scannedPack.pack.name}' (+${merged.addedRules.length} rules, +${merged.addedForbiddenPaths.length} forbidden paths)`,
        });
      }
    }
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
    syncMode === 'local'
      ? '.local/\nstream.jsonl\nstream.jsonl.lock\n'
      : '.local/\nstream.jsonl.lock\n',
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

  // 2. Non-destructive AGENTS.md routing block & rendered Skills (CLI-native by default; MCP on --with-mcp)
  const withMcp = Boolean(opts.withMcp);
  const docs = renderLatticeDocs(withMcp);

  const stripStaleMcpEntry = (absPath: string, key = 'mcpServers', label = absPath) => {
    if (!fs.existsSync(absPath)) return;
    const obj = readJsonObj(absPath);
    if (
      !obj[key] ||
      typeof obj[key] !== 'object' ||
      !('lattice' in (obj[key] as Record<string, unknown>))
    ) {
      return;
    }
    const nextMap = { ...(obj[key] as Record<string, unknown>) };
    delete nextMap.lattice;
    const nextObj = { ...obj };
    if (Object.keys(nextMap).length === 0) {
      delete nextObj[key];
    } else {
      nextObj[key] = nextMap;
    }
    if (Object.keys(nextObj).length === 0) {
      actions.push({ op: 'delete', path: absPath, detail: `Remove unused Lattice-only ${label}` });
      if (!dryRun) fs.unlinkSync(absPath);
    } else {
      actions.push({
        op: 'update',
        path: absPath,
        detail: `Strip Lattice MCP entry from ${label}`,
      });
      if (!dryRun) fs.writeFileSync(absPath, JSON.stringify(nextObj, null, 2) + '\n', 'utf8');
    }
  };

  const agentsMdPath = path.join(paths.worktreeRoot, 'AGENTS.md');
  const existingAgents = fs.existsSync(agentsMdPath) ? fs.readFileSync(agentsMdPath, 'utf8') : '';
  const updatedAgents = upsertMarkedBlock(
    existingAgents,
    docs.agentsMd,
    LATTICE_MARKER_START,
    LATTICE_MARKER_END,
  );
  writeFileManaged(agentsMdPath, updatedAgents, actions, dryRun, 'AGENTS.md Lattice routing block');

  // 3. Target-specific skills, native Hooks, and opt-in MCP
  const targetSet = new Set(opts.targets);
  const needsAgentsSkills =
    targetSet.has('gemini') ||
    targetSet.has('codex') ||
    targetSet.has('cursor') ||
    targetSet.has('opencode');

  if (needsAgentsSkills) {
    writeFileManaged(
      path.join(paths.worktreeRoot, '.agents', 'skills', 'lattice-spec', 'SKILL.md'),
      docs.specSkill,
      actions,
      dryRun,
      'Portable skill: lattice-spec',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.agents', 'skills', 'lattice-dev', 'SKILL.md'),
      docs.devSkill,
      actions,
      dryRun,
      'Portable skill: lattice-dev',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.agents', 'skills', 'lattice-audit', 'SKILL.md'),
      docs.auditSkill,
      actions,
      dryRun,
      'Portable skill: lattice-audit',
    );
  }

  if (targetSet.has('claude')) {
    writeFileManaged(
      path.join(paths.worktreeRoot, '.claude', 'skills', 'lattice-spec', 'SKILL.md'),
      docs.specSkill,
      actions,
      dryRun,
      'Claude skill: lattice-spec',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.claude', 'skills', 'lattice-dev', 'SKILL.md'),
      docs.devSkill,
      actions,
      dryRun,
      'Claude skill: lattice-dev',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.claude', 'skills', 'lattice-audit', 'SKILL.md'),
      docs.auditSkill,
      actions,
      dryRun,
      'Claude skill: lattice-audit',
    );
    const mcpPath = path.join(paths.worktreeRoot, '.mcp.json');
    if (withMcp) {
      const mergedMcp = mergeMcpJson(readJsonObj(mcpPath), bin, 'mcpServers');
      writeFileManaged(
        mcpPath,
        JSON.stringify(mergedMcp, null, 2) + '\n',
        actions,
        dryRun,
        'Claude MCP config (--with-mcp)',
      );
    } else {
      stripStaleMcpEntry(mcpPath, 'mcpServers', '.mcp.json');
    }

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
    const mergedGemini = mergeGeminiSettings(readJsonObj(geminiPath), bin, withMcp);
    writeFileManaged(
      geminiPath,
      JSON.stringify(mergedGemini, null, 2) + '\n',
      actions,
      dryRun,
      withMcp
        ? 'Gemini CLI MCP & hooks (with PreCompress)'
        : 'Gemini CLI native hooks (with PreCompress, zero-MCP)',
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
    const agyMcpPath = path.join(pluginDir, 'mcp_config.json');
    if (withMcp) {
      writeFileManaged(
        agyMcpPath,
        JSON.stringify(mergeMcpJson({}, bin, 'mcpServers'), null, 2) + '\n',
        actions,
        dryRun,
        'Antigravity plugin MCP config (mcp_config.json)',
      );
    } else if (fs.existsSync(agyMcpPath)) {
      actions.push({
        op: 'delete',
        path: agyMcpPath,
        detail: 'Remove unused Antigravity mcp_config.json (zero-MCP mode)',
      });
      if (!dryRun) fs.unlinkSync(agyMcpPath);
    }
    writeFileManaged(
      path.join(pluginDir, 'hooks.json'),
      JSON.stringify(buildAntigravityHooks(bin), null, 2) + '\n',
      actions,
      dryRun,
      'Antigravity native protojson hooks (hooks.json)',
    );
    writeFileManaged(
      path.join(pluginDir, 'skills', 'lattice-spec', 'SKILL.md'),
      docs.specSkill,
      actions,
      dryRun,
      'Antigravity plugin skill: lattice-spec',
    );
    writeFileManaged(
      path.join(pluginDir, 'skills', 'lattice-dev', 'SKILL.md'),
      docs.devSkill,
      actions,
      dryRun,
      'Antigravity plugin skill: lattice-dev',
    );
    writeFileManaged(
      path.join(pluginDir, 'skills', 'lattice-audit', 'SKILL.md'),
      docs.auditSkill,
      actions,
      dryRun,
      'Antigravity plugin skill: lattice-audit',
    );
  }

  if (targetSet.has('codex')) {
    const codexTomlPath = path.join(paths.worktreeRoot, '.codex', 'config.toml');
    if (withMcp) {
      const existingToml = fs.existsSync(codexTomlPath)
        ? fs.readFileSync(codexTomlPath, 'utf8')
        : '';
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
    } else if (fs.existsSync(codexTomlPath)) {
      const rawToml = fs.readFileSync(codexTomlPath, 'utf8');
      if (rawToml.includes('# lattice:start')) {
        const cleaned = removeMarkedBlock(rawToml, '# lattice:start', '# lattice:end');
        if (cleaned.trim().length === 0) {
          actions.push({
            op: 'delete',
            path: codexTomlPath,
            detail: 'Remove unused Lattice-only .codex/config.toml',
          });
          if (!dryRun) fs.unlinkSync(codexTomlPath);
        } else {
          actions.push({
            op: 'update',
            path: codexTomlPath,
            detail: 'Strip Lattice MCP block from .codex/config.toml',
          });
          if (!dryRun) fs.writeFileSync(codexTomlPath, cleaned, 'utf8');
        }
      }
    }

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
    if (withMcp) {
      const mergedCursorMcp = mergeMcpJson(readJsonObj(cursorMcpPath), bin, 'mcpServers');
      writeFileManaged(
        cursorMcpPath,
        JSON.stringify(mergedCursorMcp, null, 2) + '\n',
        actions,
        dryRun,
        'Cursor MCP config (--with-mcp)',
      );
    } else {
      stripStaleMcpEntry(cursorMcpPath, 'mcpServers', '.cursor/mcp.json');
    }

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
    if (withMcp) {
      const mergedOc = mergeOpenCodeJson(readJsonObj(ocPath), bin);
      writeFileManaged(
        ocPath,
        JSON.stringify(mergedOc, null, 2) + '\n',
        actions,
        dryRun,
        'OpenCode MCP config (--with-mcp)',
      );
    } else {
      stripStaleMcpEntry(ocPath, 'mcp', 'opencode.json');
    }
  }

  if (targetSet.has('pi')) {
    writeFileManaged(
      path.join(paths.worktreeRoot, '.pi', 'extensions', 'lattice.ts'),
      renderPiExtension(bin, { withMcp }),
      actions,
      dryRun,
      withMcp
        ? 'Pi native extension (hooks + native tools + TUI commands)'
        : 'Pi native extension (hooks + TUI commands, zero-MCP)',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.pi', 'skills', 'lattice-spec', 'SKILL.md'),
      docs.specSkill,
      actions,
      dryRun,
      'Pi skill: lattice-spec',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.pi', 'skills', 'lattice-dev', 'SKILL.md'),
      docs.devSkill,
      actions,
      dryRun,
      'Pi skill: lattice-dev',
    );
    writeFileManaged(
      path.join(paths.worktreeRoot, '.pi', 'skills', 'lattice-audit', 'SKILL.md'),
      docs.auditSkill,
      actions,
      dryRun,
      'Pi skill: lattice-audit',
    );
    const piMcpPath = path.join(paths.worktreeRoot, '.pi', 'mcp.json');
    if (withMcp) {
      const mergedPiMcp = mergeMcpJson(readJsonObj(piMcpPath), bin, 'mcpServers');
      writeFileManaged(
        piMcpPath,
        JSON.stringify(mergedPiMcp, null, 2) + '\n',
        actions,
        dryRun,
        'Pi MCP config (.pi/mcp.json)',
      );
    } else {
      stripStaleMcpEntry(piMcpPath, 'mcpServers', '.pi/mcp.json');
    }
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
        if (listLivingSpecFiles(paths).length === 0 && scan.scanned >= 3) {
          const seeded = bootstrapLivingSpecs(db, paths, { maxDomains: 3 });
          for (const item of seeded.created) {
            actions.push({
              op: 'create',
              path: item.filePath,
              detail: `Bootstrapped baseline Living Spec (${item.domain})`,
            });
          }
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
    scannedPack,
    actions,
    indexedFiles,
  };
}

function detectRepoHasLatticeMcp(repoRoot: string): boolean {
  const hasJsonMcp = (rel: string, key = 'mcpServers'): boolean => {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) return false;
    const obj = readJsonObj(abs);
    const map = obj[key];
    return Boolean(map && typeof map === 'object' && 'lattice' in (map as Record<string, unknown>));
  };
  if (
    hasJsonMcp('.mcp.json', 'mcpServers') ||
    hasJsonMcp('.gemini/settings.json', 'mcpServers') ||
    hasJsonMcp('.agents/plugins/lattice/mcp_config.json', 'mcpServers') ||
    hasJsonMcp('.cursor/mcp.json', 'mcpServers') ||
    hasJsonMcp('.pi/mcp.json', 'mcpServers') ||
    hasJsonMcp('opencode.json', 'mcp')
  ) {
    return true;
  }
  const codexToml = path.join(repoRoot, '.codex', 'config.toml');
  if (fs.existsSync(codexToml)) {
    try {
      const raw = fs.readFileSync(codexToml, 'utf8');
      if (raw.includes('[mcp_servers.lattice]')) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

export function upgradeProject(opts: Omit<InitOptions, 'auto'>): InitResult {
  // Re-runs managed skill/hook updates while preserving user's lattice.yaml, specs/, and existing MCP opt-in
  const paths = resolveRepoPaths(opts.cwd);
  const resolvedWithMcp =
    opts.withMcp !== undefined ? opts.withMcp : detectRepoHasLatticeMcp(paths.worktreeRoot);
  return initProject({ ...opts, auto: false, withMcp: resolvedWithMcp });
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

  // 3. Remove lattice entries from JSON configs without losing user settings; delete empty Lattice-only shells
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
      const mcpMap = obj[key] as Record<string, unknown>;
      delete mcpMap.lattice;
      if (Object.keys(mcpMap).length === 0) {
        delete obj[key];
      }
      changed = true;
    }
    const isLatticeHookItem = (item: unknown): boolean => {
      const s = JSON.stringify(item);
      if (!s.includes(' hook ')) return false;
      return (
        /--client\s+(?:claude|gemini|codex|cursor|antigravity|pi)\b/.test(s) ||
        /\b(?:lattice|lt)(?:\.(?:cmd|ps1|exe))?\s+hook\s+/.test(s)
      );
    };
    if (obj.hooks && typeof obj.hooks === 'object') {
      const hooks = obj.hooks as Record<string, unknown>;
      for (const [k, v] of Object.entries(hooks)) {
        if (Array.isArray(v)) {
          const filtered = v.filter((item) => !isLatticeHookItem(item));
          if (filtered.length !== v.length) {
            if (filtered.length === 0) {
              delete hooks[k];
            } else {
              hooks[k] = filtered;
            }
            changed = true;
          }
        }
      }
      if (Object.keys(hooks).length === 0) {
        delete obj.hooks;
      }
    }
    if (changed) {
      const remainingKeys = Object.keys(obj);
      const isEmptyCursorHooksShell =
        rel === '.cursor/hooks.json' &&
        remainingKeys.length === 1 &&
        remainingKeys[0] === 'version';
      if (remainingKeys.length === 0 || isEmptyCursorHooksShell) {
        actions.push({ op: 'delete', path: abs, detail: `Remove Lattice-only ${rel}` });
        if (!dryRun) fs.unlinkSync(abs);
      } else {
        actions.push({ op: 'update', path: abs, detail: `Strip Lattice entries from ${rel}` });
        if (!dryRun) fs.writeFileSync(abs, JSON.stringify(obj, null, 2) + '\n', 'utf8');
      }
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

  // 4. Clean Codex config.toml block & Git pre-commit block (delete if only Lattice scaffolding remains)
  for (const target of [
    path.join(paths.worktreeRoot, '.codex', 'config.toml'),
    path.join(paths.mainRepoRoot, '.git', 'hooks', 'pre-commit'),
  ]) {
    if (!fs.existsSync(target)) continue;
    const raw = fs.readFileSync(target, 'utf8');
    if (raw.includes('# lattice:start')) {
      const cleaned = removeMarkedBlock(raw, '# lattice:start', '# lattice:end');
      const isEmptyToml = target.endsWith('config.toml') && cleaned.trim().length === 0;
      const isEmptyPreCommit =
        target.endsWith('pre-commit') &&
        cleaned
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0 && !/^#!\s*\//.test(l)).length === 0;
      if (isEmptyToml || isEmptyPreCommit) {
        actions.push({
          op: 'delete',
          path: target,
          detail: `Remove Lattice-only ${path.basename(target)}`,
        });
        if (!dryRun) fs.unlinkSync(target);
      } else {
        actions.push({ op: 'update', path: target, detail: 'Strip Lattice marker block' });
        if (!dryRun) fs.writeFileSync(target, cleaned, 'utf8');
      }
    }
  }

  if (!dryRun) {
    unregisterRepo(paths.mainRepoRoot);
  }

  return actions;
}
