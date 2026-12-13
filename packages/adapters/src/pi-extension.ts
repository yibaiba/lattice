/**
 * Generates a zero-dependency native Pi coding agent extension (`.pi/extensions/lattice.ts`).
 *
 * Uses `node:child_process` `spawnSync` with closed pipes and strict timeouts so Pi never
 * hangs on shutdown (preventing Trellis #662) and fails open if Lattice is unavailable.
 */
export function renderPiExtension(commandBin: string): string {
  const parts = commandBin.trim().split(/\s+/).filter(Boolean);
  const execCmd = JSON.stringify(parts[0] ?? 'lattice');
  const execPrefixArgs = JSON.stringify(parts.slice(1));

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

interface PiExtensionContext {
  cwd?: string;
  ui?: {
    notify?: (message: string, level?: 'info' | 'warning' | 'error') => void;
  };
}

interface PiExtensionAPI {
  on: (event: string, handler: (event: Record<string, unknown>, ctx?: PiExtensionContext) => unknown) => void;
  registerCommand?: (
    name: string,
    opts: { description: string; handler: (args: string, ctx?: PiExtensionContext) => unknown },
  ) => void;
  sendUserMessage?: (content: string, opts?: Record<string, unknown>) => void;
  sendMessage?: (message: Record<string, unknown>, opts?: Record<string, unknown>) => void;
}

function callLatticeHook(
  event: string,
  payload: Record<string, unknown>,
  cwd: string,
): PiHookResponse {
  try {
    const res = spawnSync(
      LATTICE_CMD,
      [...LATTICE_PREFIX_ARGS, 'hook', event, '--client', 'pi', '--cwd', cwd],
      {
        cwd,
        input: JSON.stringify(payload),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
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
    const res = spawnSync(LATTICE_CMD, [...LATTICE_PREFIX_ARGS, '--cwd', cwd, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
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

export default function latticePiExtension(pi: PiExtensionAPI): void {
  let injectedThisSession = false;

  // 1. Session context injection (capped <300 tokens, once per session for prompt-cache stability)
  pi.on('before_agent_start', (event, ctx) => {
    if (injectedThisSession) return;
    injectedThisSession = true;
    const cwd = ctx?.cwd ?? process.cwd();
    const res = callLatticeHook('session_start', { cwd }, cwd);
    if (!res.additionalContext) return;
    const currentPrompt = typeof event.systemPrompt === 'string' ? event.systemPrompt : '';
    return {
      systemPrompt: currentPrompt
        ? \`\${currentPrompt}\\n\\n\${res.additionalContext}\`
        : res.additionalContext,
    };
  });

  // 2. Real-time pre-tool guardrail (blocks lazy stubs, deny globs, locked specs, dangerous bash, unheld locks)
  pi.on('tool_call', (event, ctx) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const toolName = String(event.toolName ?? event.tool_name ?? '');
    const input = (event.input ?? event.tool_input ?? {}) as Record<string, unknown>;
    const res = callLatticeHook(
      'pre_tool',
      { cwd, tool_name: toolName, tool_input: input },
      cwd,
    );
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
      {
        cwd,
        tool_name: toolName,
        tool_input: input,
        tool_response: { stdout: textOut, exitCode },
      },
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
    const res = callLatticeHook('stop', { cwd }, cwd);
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

  // 5. Anti-amnesia snapshot before compaction
  pi.on('session_before_compact', (_event, ctx) => {
    const cwd = ctx?.cwd ?? process.cwd();
    const res = callLatticeHook('pre_compact', { cwd }, cwd);
    if (res.additionalContext) {
      ctx?.ui?.notify?.(res.additionalContext, 'info');
    }
  });

  // Bonus native Pi TUI slash commands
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
      description: 'Search Lattice FTS5 memory (sessions, vaccines, facts, specs)',
      handler: (args, ctx) => {
        const q = args.trim();
        const cliArgs = q ? ['mem', 'search', q] : ['mem', 'facts'];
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
  }
}
`;
}
