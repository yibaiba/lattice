/**
 * Generates a zero-dependency native Pi coding agent extension (`.pi/extensions/lattice.ts`).
 *
 * Combines the best patterns from Pi's memory ecosystem (click, pi-memory, pi-memory-dreaming,
 * pi-cc-compact, and Pi's native tree/compaction API):
 * - Native `pi.registerTool` tools (`lattice_memory`, `lattice_ground`, `lattice_gate`) working
 *   even in vanilla Pi without `pi-mcp-adapter`
 * - Native `pi.appendEntry` checkpoints & re-injection after `session_before_compact` / `session_before_tree` / `session_switch`
 * - Closed-pipe, timeout-bounded `spawnSync` so Pi never hangs on shutdown (preventing Trellis #662)
 */
export function renderPiExtension(commandBin: string, opts: { withMcp?: boolean } = {}): string {
  const parts = commandBin.trim().split(/\s+/).filter(Boolean);
  const execCmd = JSON.stringify(parts[0] ?? 'lattice');
  const execPrefixArgs = JSON.stringify(parts.slice(1));
  const registerTools = Boolean(opts.withMcp);

  return `// Managed by Lattice (safe to re-run \`lt upgrade --pi\`).
// Zero external npm dependencies; loaded natively by Pi (\`jiti\`).
import { spawnSync } from 'node:child_process';

const LATTICE_CMD = ${execCmd};
const LATTICE_PREFIX_ARGS: string[] = ${execPrefixArgs};

interface PiHookResponse {
  block?: boolean;
  reason?: string;
  additionalContext?: string;
  ruleId?: string;
}

interface PiContentPart {
  type: string;
  text?: string;
  [k: string]: unknown;
}

interface PiModelRef {
  provider?: string;
  id?: string;
  name?: string;
}

interface PiExtensionContext {
  cwd?: string;
  model?: string | PiModelRef;
  ui?: {
    notify?: (message: string, level?: 'info' | 'warning' | 'error') => void;
  };
}

interface PiToolDef {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: unknown,
    onUpdate?: unknown,
    ctx?: PiExtensionContext,
  ) => Promise<{ content: PiContentPart[]; isError?: boolean }>;
}

interface PiExtensionAPI {
  on: (
    event: string,
    handler: (event: Record<string, unknown>, ctx?: PiExtensionContext) => unknown,
  ) => void;
  registerTool?: (tool: PiToolDef) => void;
  registerCommand?: (
    name: string,
    opts: { description: string; handler: (args: string, ctx?: PiExtensionContext) => unknown },
  ) => void;
  appendEntry?: (customType: string, data: Record<string, unknown>) => void;
  sendUserMessage?: (content: string, opts?: Record<string, unknown>) => void;
  sendMessage?: (message: Record<string, unknown>, opts?: Record<string, unknown>) => void;
}

function execLattice(
  args: string[],
  opts: { cwd: string; input?: string; timeout: number },
) {
  const fullArgs = [...LATTICE_PREFIX_ARGS, ...args];
  const useCmd = process.platform === 'win32' && !/\\.exe$/i.test(LATTICE_CMD);
  const file = useCmd ? process.env.ComSpec || 'cmd.exe' : LATTICE_CMD;
  const finalArgs = useCmd ? ['/d', '/s', '/c', LATTICE_CMD, ...fullArgs] : fullArgs;
  return spawnSync(file, finalArgs, {
    cwd: opts.cwd,
    input: opts.input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: opts.timeout,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function callLatticeHook(
  event: string,
  payload: Record<string, unknown>,
  cwd: string,
): PiHookResponse {
  try {
    const res = execLattice(['hook', event, '--client', 'pi', '--cwd', cwd], {
      cwd,
      input: JSON.stringify(payload),
      timeout: 5000,
    });
    if (res.error || !res.stdout) return { block: false };
    const parsed = JSON.parse(res.stdout.trim()) as PiHookResponse;
    return parsed && typeof parsed === 'object' ? parsed : { block: false };
  } catch {
    // Fail-open so a hook transport hiccup never bricks a Pi session
    return { block: false };
  }
}

function runLatticeCli(args: string[], cwd: string): { ok: boolean; output: string } {
  try {
    const res = execLattice(['--cwd', cwd, ...args], {
      cwd,
      timeout: 30_000,
    });
    const output = (res.stdout || res.stderr || '').trim();
    return { ok: res.status === 0, output };
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  }
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as PiContentPart).text === 'string') {
          return (part as PiContentPart).text!;
        }
        return '';
      })
      .filter(Boolean)
      .join('\\n');
  }
  return '';
}

function formatPiModel(model?: string | PiModelRef): string | undefined {
  if (!model) return undefined;
  if (typeof model === 'string') return model.trim() || undefined;
  const id = (model.id ?? model.name ?? '').trim();
  const provider = (model.provider ?? '').trim();
  if (provider && id) return \`\${provider}/\${id}\`;
  return id || undefined;
}

export default function latticePiExtension(pi: PiExtensionAPI): void {
  let injectedThisSession = false;
  let activeModel: string | undefined;
  let piSessionId = \`pi-\${process.pid}-\${Date.now().toString(36)}\`;

  const currentModel = (ctx?: PiExtensionContext): string | undefined => {
    const live = formatPiModel(ctx?.model);
    if (live) activeModel = live;
    return activeModel;
  };

  const withModel = (payload: Record<string, unknown>, ctx?: PiExtensionContext): Record<string, unknown> => {
    const m = currentModel(ctx);
    return { session_id: piSessionId, ...payload, ...(m ? { model: m } : {}) };
  };

  pi.on('model_select', (event, ctx) => {
    const m = formatPiModel((event.model as string | PiModelRef | undefined) ?? ctx?.model);
    if (m) activeModel = m;
  });

  const snapshotAndReset = (reason: string, ctx?: PiExtensionContext) => {
    injectedThisSession = false;
    piSessionId = \`pi-\${process.pid}-\${Date.now().toString(36)}\`;
    const cwd = ctx?.cwd ?? process.cwd();
    const res = callLatticeHook('pre_compact', withModel({ cwd, reason }, ctx), cwd);
    pi.appendEntry?.('lattice-snapshot', {
      reason,
      summary: res.additionalContext ?? '',
      ts: new Date().toISOString(),
    });
    if (res.additionalContext) {
      ctx?.ui?.notify?.(res.additionalContext, 'info');
    }
  };

  // 1. Session context injection (capped <300 tokens; auto re-injects after compact or tree switch)
  //    + low-noise restrained clarify hint on ambiguous new feature prompts (via message to preserve systemPrompt cache)
  pi.on('before_agent_start', (event, ctx) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const out: {
      systemPrompt?: string;
      message?: { customType: string; content: string; display: boolean };
    } = {};

    if (!injectedThisSession) {
      injectedThisSession = true;
      const res = callLatticeHook('session_start', withModel({ cwd }, ctx), cwd);
      if (res.additionalContext) {
        const currentPrompt = typeof event.systemPrompt === 'string' ? event.systemPrompt : '';
        out.systemPrompt = currentPrompt
          ? \`\${currentPrompt}\\n\\n\${res.additionalContext}\`
          : res.additionalContext;
      }
    }

    const userPrompt =
      typeof event.prompt === 'string'
        ? event.prompt.trim()
        : typeof event.userPrompt === 'string'
          ? event.userPrompt.trim()
          : '';
    if (userPrompt) {
      const clarify = callLatticeHook(
        'user_prompt',
        withModel({ cwd, prompt: userPrompt }, ctx),
        cwd,
      );
      if (clarify.additionalContext) {
        out.message = {
          customType: 'lattice-clarify',
          content: clarify.additionalContext,
          display: false,
        };
      }
    }

    return out.systemPrompt || out.message ? out : undefined;
  });

  // 2. Real-time pre-tool guardrail (blocks lazy stubs, deny globs, locked specs, dangerous bash, unheld locks)
  pi.on('tool_call', (event, ctx) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const toolName = String(event.toolName ?? event.tool_name ?? '');
    const input = (event.input ?? event.tool_input ?? {}) as Record<string, unknown>;
    const res = callLatticeHook('pre_tool', withModel({ cwd, tool_name: toolName, tool_input: input }, ctx), cwd);
    if (res.block) {
      ctx?.ui?.notify?.(\`[Lattice] Blocked \${toolName}: \${res.reason ?? 'policy'}\`, 'warning');
      return { block: true, reason: res.reason ?? 'Blocked by Lattice policy' };
    }
    if (res.additionalContext) {
      ctx?.ui?.notify?.(res.additionalContext, 'info');
    }
    return undefined;
  });

  // 3. Post-tool 1s hallucination probe + FTS5 log capture + Doom-Loop Breaker
  pi.on('tool_result', (event, ctx) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const toolName = String(event.toolName ?? event.tool_name ?? '');
    const input = (event.input ?? event.tool_input ?? {}) as Record<string, unknown>;
    const textOut = extractTextContent(event.content);
    const exitCode = event.isError ? 1 : 0;

    const res = callLatticeHook(
      'post_tool',
      withModel(
        {
          cwd,
          tool_name: toolName,
          tool_input: input,
          tool_response: { stdout: textOut, exitCode },
        },
        ctx,
      ),
      cwd,
    );
    if (!res.additionalContext) return undefined;

    if (Array.isArray(event.content)) {
      return {
        content: [
          ...(event.content as PiContentPart[]),
          { type: 'text', text: \`\\n\${res.additionalContext}\` },
        ],
      };
    }
    return {
      content: [{ type: 'text', text: \`\${textOut}\\n\${res.additionalContext}\`.trim() }],
    };
  });

  // 4. Anti-laziness Stop / Ralph Loop with 3x circuit breaker
  pi.on('agent_end', (_event, ctx) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const res = callLatticeHook('stop', withModel({ cwd }, ctx), cwd);
    if (res.block && res.reason) {
      ctx?.ui?.notify?.('[Lattice] Stop gate triggered — continuing task', 'warning');
      if (typeof pi.sendUserMessage === 'function') {
        pi.sendUserMessage(res.reason, { deliverAs: 'followUp' });
      } else if (typeof pi.sendMessage === 'function') {
        pi.sendMessage(
          { customType: 'lattice-stop-gate', content: res.reason, display: true },
          { triggerTurn: true },
        );
      }
    }
  });

  // 5. Anti-amnesia across compaction, tree branching, and session switching
  pi.on('session_before_compact', (_event, ctx) => snapshotAndReset('compact', ctx));
  pi.on('session_compact', () => {
    injectedThisSession = false;
  });
  pi.on('session_before_tree', (_event, ctx) => snapshotAndReset('tree-switch', ctx));
  pi.on('session_switch', () => {
    injectedThisSession = false;
  });

  // 6. Optional native Pi tools (only enabled when initialized with --with-mcp;
  //    default zero-MCP mode keeps 0 always-on tool schemas in Pi's prompt)
  if (${registerTools} && typeof pi.registerTool === 'function') {
    pi.registerTool({
      name: 'lattice_memory',
      label: 'Lattice Memory',
      description:
        '3-layer progressive disclosure memory (search -> timeline -> get), bi-temporal facts (set_fact/facts), pitfall vaccines (save_lesson), and AutoDream compact/export.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['search', 'timeline', 'get', 'set_fact', 'facts', 'save_lesson', 'save_session', 'compact', 'export'],
          },
          query: { type: 'string' },
          id: { type: 'string' },
          topicKey: { type: 'string' },
          value: { type: 'string' },
          summary: { type: 'string' },
          trigger: { type: 'string' },
          rule: { type: 'string' },
          pathGlobs: { type: 'array', items: { type: 'string' } },
        },
        required: ['action'],
      },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        const cwd = ctx?.cwd ?? process.cwd();
        const action = String(params.action ?? 'facts');
        let cliArgs: string[] = ['--json', 'mem', 'facts'];
        if (action === 'search') {
          cliArgs = ['--json', 'mem', 'search', String(params.query ?? '')];
        } else if (action === 'timeline') {
          cliArgs = ['--json', 'mem', 'timeline', ...(params.id ? [String(params.id)] : [])];
        } else if (action === 'get') {
          cliArgs = ['--json', 'mem', 'get', String(params.id ?? params.topicKey ?? '')];
        } else if (action === 'set_fact') {
          cliArgs = ['--json', 'mem', 'set', String(params.topicKey ?? ''), String(params.value ?? '')];
        } else if (action === 'facts') {
          cliArgs = ['--json', 'mem', 'facts', ...(params.topicKey ? [String(params.topicKey)] : [])];
        } else if (action === 'save_session') {
          cliArgs = [
            '--json',
            'mem',
            'note',
            String(params.summary ?? ''),
            ...(params.topicKey ? ['--topic', String(params.topicKey)] : []),
          ];
        } else if (action === 'save_lesson') {
          const globs = Array.isArray(params.pathGlobs) ? (params.pathGlobs as string[]) : [];
          cliArgs = [
            '--json',
            'mem',
            'lesson',
            String(params.rule ?? ''),
            '--trigger',
            String(params.trigger ?? 'lesson'),
            ...(globs.length > 0 ? ['--paths', ...globs] : []),
          ];
        } else if (action === 'compact') {
          cliArgs = ['--json', 'mem', 'compact'];
        } else if (action === 'export') {
          cliArgs = ['mem', 'export'];
        }
        const res = runLatticeCli(cliArgs, cwd);
        return { content: [{ type: 'text', text: res.output || '(empty)' }], isError: !res.ok };
      },
    });

    pi.registerTool({
      name: 'lattice_ground',
      label: 'Lattice Ground',
      description: 'Inspect real repository symbols (map), targeted slices (slice), or multi-hop downstream Blast Radius (blast) without guessing.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['map', 'slice', 'blast'] },
          query: { type: 'string' },
          ref: { type: 'string' },
          depth: { type: 'number' },
        },
        required: ['action'],
      },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        const cwd = ctx?.cwd ?? process.cwd();
        const cliArgs =
          params.action === 'slice'
            ? ['slice', String(params.ref ?? '')]
            : params.action === 'blast'
              ? [
                  '--json',
                  'blast',
                  String(params.ref ?? ''),
                  ...(params.depth ? ['--depth', String(params.depth)] : []),
                ]
              : ['map', ...(params.query ? [String(params.query)] : [])];
        const res = runLatticeCli(cliArgs, cwd);
        return { content: [{ type: 'text', text: res.output || '(empty)' }], isError: !res.ok };
      },
    });

    pi.registerTool({
      name: 'lattice_gate',
      label: 'Lattice Gate',
      description: 'Run Lattice deterministic 7-in-1 gate, grounding check, status, or compact handoff.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['gate', 'ground', 'status', 'handoff'] },
          taskId: { type: 'string' },
        },
        required: ['action'],
      },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        const cwd = ctx?.cwd ?? process.cwd();
        const act = String(params.action ?? 'gate');
        const idArgs = params.taskId ? [String(params.taskId)] : [];
        const cliArgs = act === 'status' ? ['--json', 'status'] : ['--json', act, ...idArgs];
        const res = runLatticeCli(cliArgs, cwd);
        return { content: [{ type: 'text', text: res.output || '(empty)' }], isError: !res.ok };
      },
    });

    pi.registerTool({
      name: 'lattice_spec',
      label: 'Lattice Spec',
      description:
        'OpenSpec Living Specs & Change Spec lifecycle: list, show, init baseline living spec, sync disk edits, validate (anti-laziness + grounding), ready (sync+validate+lock), or check stale.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'show', 'init', 'sync', 'validate', 'ready', 'stale'],
          },
          target: { type: 'string' },
          domain: { type: 'string' },
          taskId: { type: 'string' },
          tracks: { type: 'array', items: { type: 'string' } },
          summary: { type: 'string' },
        },
        required: ['action'],
      },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        const cwd = ctx?.cwd ?? process.cwd();
        const act = String(params.action ?? 'list');
        let cliArgs: string[] = ['--json', 'spec', 'list'];
        if (act === 'show') {
          cliArgs = ['--json', 'spec', 'show', String(params.target ?? params.taskId ?? params.domain ?? '')];
        } else if (act === 'init') {
          const tracks = Array.isArray(params.tracks) ? (params.tracks as string[]) : [];
          cliArgs = [
            '--json',
            'spec',
            'init',
            String(params.domain ?? params.target ?? ''),
            ...(params.summary ? ['--summary', String(params.summary)] : []),
            ...(tracks.length > 0 ? ['--tracks', ...tracks] : []),
          ];
        } else if (act === 'sync') {
          cliArgs = ['--json', 'spec', 'sync', String(params.taskId ?? params.target ?? '')];
        } else if (act === 'validate') {
          const id = params.taskId ?? params.target;
          cliArgs = ['--json', 'spec', 'validate', ...(id ? [String(id)] : [])];
        } else if (act === 'ready') {
          cliArgs = ['--json', 'spec', 'ready', String(params.taskId ?? params.target ?? '')];
        } else if (act === 'stale') {
          cliArgs = ['--json', 'spec', 'stale'];
        }
        const res = runLatticeCli(cliArgs, cwd);
        return { content: [{ type: 'text', text: res.output || '(empty)' }], isError: !res.ok };
      },
    });
  }

  // 7. Native Pi TUI slash commands
  if (typeof pi.registerCommand === 'function') {
    pi.registerCommand('lattice-status', {
      description: 'Show Lattice repository task, lock, and worktree status',
      handler: (_args, ctx) => {
        const res = runLatticeCli(['status'], ctx?.cwd ?? process.cwd());
        ctx?.ui?.notify?.(res.output || 'No status available', res.ok ? 'info' : 'error');
      },
    });
    pi.registerCommand('lattice-gate', {
      description: 'Run Lattice 7-in-1 deterministic gate on active task',
      handler: (args, ctx) => {
        const extra = args.trim() ? args.trim().split(/\\s+/) : [];
        const res = runLatticeCli(['gate', ...extra], ctx?.cwd ?? process.cwd());
        ctx?.ui?.notify?.(res.output || (res.ok ? 'Gate passed' : 'Gate failed'), res.ok ? 'info' : 'warning');
      },
    });
    pi.registerCommand('lattice-handoff', {
      description: 'Print compact Lattice handoff packet for active task',
      handler: (args, ctx) => {
        const extra = args.trim() ? [args.trim()] : [];
        const res = runLatticeCli(['handoff', ...extra], ctx?.cwd ?? process.cwd());
        ctx?.ui?.notify?.(res.output || 'No active task', res.ok ? 'info' : 'warning');
      },
    });
    pi.registerCommand('lattice-mem', {
      description: 'Search Lattice FTS5 memory, export MEMORY.md digest (\`export\`), or list pinned facts',
      handler: (args, ctx) => {
        const q = args.trim();
        const cliArgs = q === 'export' ? ['mem', 'export'] : q ? ['mem', 'search', q] : ['mem', 'facts'];
        const res = runLatticeCli(cliArgs, ctx?.cwd ?? process.cwd());
        ctx?.ui?.notify?.(res.output || 'No memory matches', res.ok ? 'info' : 'warning');
      },
    });
    pi.registerCommand('lattice-remember', {
      description: 'Save a pinned fact (key=value) or session note into Lattice memory',
      handler: (args, ctx) => {
        const raw = args.trim();
        if (!raw) {
          ctx?.ui?.notify?.('Usage: /lattice-remember key=value  OR  /lattice-remember <note>', 'warning');
          return;
        }
        const eqIdx = raw.indexOf('=');
        const cliArgs =
          eqIdx > 0 && !raw.slice(0, eqIdx).includes(' ')
            ? ['mem', 'set', raw.slice(0, eqIdx).trim(), raw.slice(eqIdx + 1).trim()]
            : ['mem', 'note', raw];
        const res = runLatticeCli(cliArgs, ctx?.cwd ?? process.cwd());
        ctx?.ui?.notify?.(res.output || 'Saved memory', res.ok ? 'info' : 'error');
      },
    });
    pi.registerCommand('lattice-dream', {
      description: 'Run zero-token AutoDream memory consolidation (prunes superseded sessions & zombie lessons)',
      handler: (_args, ctx) => {
        const res = runLatticeCli(['mem', 'compact'], ctx?.cwd ?? process.cwd());
        ctx?.ui?.notify?.(res.output || 'Compacted memory', res.ok ? 'info' : 'error');
      },
    });
    pi.registerCommand('lattice-spec', {
      description: 'Inspect or validate OpenSpec Living/Change specs (\`list\` | \`show <id>\` | \`validate <id>\` | \`sync <id>\` | \`ready <id>\`)',
      handler: (args, ctx) => {
        const parts = args.trim() ? args.trim().split(/\\s+/) : ['list'];
        const res = runLatticeCli(['spec', ...parts], ctx?.cwd ?? process.cwd());
        ctx?.ui?.notify?.(res.output || 'No specs found', res.ok ? 'info' : 'warning');
      },
    });
  }
}
`;
}
