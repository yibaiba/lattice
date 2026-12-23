import fs from 'node:fs';
import path from 'node:path';
import type { CanonicalHookEvent, HookDecision, NormalizedHookInput } from './engine.js';

export type HookClient = 'claude' | 'gemini' | 'codex' | 'cursor' | 'pi' | 'antigravity';

export interface SerializedHookResponse {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const EVENT_ALIASES: Record<string, CanonicalHookEvent> = {
  session_start: 'session_start',
  sessionstart: 'session_start',
  before_agent_start: 'session_start',
  beforeagentstart: 'session_start',
  user_prompt: 'user_prompt',
  userprompt: 'user_prompt',
  user_prompt_submit: 'user_prompt',
  userpromptsubmit: 'user_prompt',
  before_agent: 'user_prompt',
  beforeagent: 'user_prompt',
  before_submit_prompt: 'user_prompt',
  beforesubmitprompt: 'user_prompt',
  pre_invocation: 'pre_invocation',
  preinvocation: 'pre_invocation',
  pre_tool: 'pre_tool',
  pretooluse: 'pre_tool',
  tool_call: 'pre_tool',
  toolcall: 'pre_tool',
  beforetool: 'pre_tool',
  beforeshellexecution: 'pre_tool',
  beforefileedit: 'pre_tool',
  post_tool: 'post_tool',
  posttooluse: 'post_tool',
  tool_result: 'post_tool',
  toolresult: 'post_tool',
  aftertool: 'post_tool',
  afterfileedit: 'post_tool',
  subagent_start: 'subagent_start',
  subagentstart: 'subagent_start',
  subagent_stop: 'subagent_stop',
  subagentstop: 'subagent_stop',
  stop: 'stop',
  afteragent: 'stop',
  agent_end: 'stop',
  agentend: 'stop',
  pre_compact: 'pre_compact',
  precompact: 'pre_compact',
  precompress: 'pre_compact',
  pre_compress: 'pre_compact',
  session_before_compact: 'pre_compact',
  sessionbeforecompact: 'pre_compact',
};

export function canonicalizeEventName(raw: string): CanonicalHookEvent {
  const key = raw.toLowerCase().replace(/[^a-z0-9_]/g, '');
  return EVENT_ALIASES[key] ?? 'pre_tool';
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function pickStr(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

function pickModelId(parsed: Record<string, unknown>): string | undefined {
  const raw = parsed.model ?? parsed.model_id ?? parsed.modelName ?? parsed.modelId;
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    const provider = typeof o.provider === 'string' ? o.provider.trim() : '';
    const id =
      typeof o.id === 'string' ? o.id.trim() : typeof o.name === 'string' ? o.name.trim() : '';
    if (provider && id) return `${provider}/${id}`;
    if (id) return id;
  }
  return undefined;
}

/**
 * Permissive cross-client stdin JSON normalizer across Claude Code, Gemini CLI, Cursor, and Codex.
 */
export function normalizeHookStdin(
  eventArg: string,
  client: HookClient,
  rawJsonText: string,
  fallbackCwd: string = process.cwd(),
): NormalizedHookInput {
  let parsed: Record<string, unknown> = {};
  if (rawJsonText.trim()) {
    try {
      parsed = asObj(JSON.parse(rawJsonText));
    } catch {
      parsed = {};
    }
  }

  const eventFromPayload = pickStr(parsed.hook_event_name, parsed.hookEventName, parsed.event);
  const event = canonicalizeEventName(eventArg || eventFromPayload || 'pre_tool');

  // Support Antigravity camelCase `toolCall: { id, name, args }` as well as flat payloads
  const agyToolCall = asObj(parsed.toolCall);
  const toolInput = asObj(
    agyToolCall.args ??
      parsed.tool_input ??
      parsed.toolInput ??
      parsed.input ??
      parsed.args ??
      parsed.parameters,
  );
  const toolResp = parsed.tool_response ?? parsed.toolResponse ?? parsed.output ?? parsed.result;
  const toolRespObj = asObj(toolResp);

  const toolName = pickStr(agyToolCall.name, parsed.tool_name, parsed.toolName, parsed.tool);
  const filePath = pickStr(
    toolInput.file_path,
    toolInput.filePath,
    toolInput.path,
    toolInput.Path,
    toolInput.target_file,
    parsed.file_path,
    parsed.filePath,
  );

  // Extract proposed new text across Write / Edit / MultiEdit / replace / Pi / Antigravity payloads
  let content = pickStr(
    toolInput.content,
    toolInput.Content,
    toolInput.new_string,
    toolInput.newString,
    toolInput.new_str,
    toolInput.newText,
    toolInput.Replacement,
    toolInput.replacement,
    parsed.new_content,
  );
  const editsList = Array.isArray(toolInput.edits)
    ? toolInput.edits
    : Array.isArray(toolInput.Edits)
      ? toolInput.Edits
      : null;
  if (!content && editsList) {
    content = editsList
      .map((e) => {
        const eo = asObj(e);
        return pickStr(eo.new_string, eo.Replacement, eo.newText) ?? '';
      })
      .join('\n');
  }

  const command = pickStr(toolInput.command, toolInput.CommandLine, toolInput.cmd, parsed.command);

  let toolOutput: string | undefined;
  if (typeof toolResp === 'string') {
    toolOutput = toolResp;
  } else {
    const outParts = [
      pickStr(toolRespObj.stdout, toolRespObj.output, toolRespObj.text),
      pickStr(toolRespObj.stderr, toolRespObj.error, parsed.error),
    ].filter(Boolean);
    if (outParts.length > 0) toolOutput = outParts.join('\n');
  }

  const exitCodeRaw =
    toolRespObj.exitCode ??
    toolRespObj.exit_code ??
    toolRespObj.status ??
    parsed.exit_code ??
    (typeof parsed.error === 'string' && parsed.error.length > 0 ? 1 : undefined);
  const toolExitCode = typeof exitCodeRaw === 'number' ? exitCodeRaw : undefined;

  const wsPaths = Array.isArray(parsed.workspacePaths) ? parsed.workspacePaths : [];
  const cwd =
    pickStr(
      parsed.cwd,
      parsed.working_directory,
      parsed.projectDir,
      typeof wsPaths[0] === 'string' ? wsPaths[0] : undefined,
    ) ?? fallbackCwd;
  const subagentPrompt = pickStr(toolInput.prompt, toolInput.Prompt, parsed.prompt);
  const userPrompt =
    event === 'user_prompt'
      ? pickStr(
          parsed.prompt,
          parsed.user_prompt,
          parsed.userPrompt,
          parsed.message,
          parsed.text,
          toolInput.prompt,
        )
      : undefined;

  let subagentRole: 'implement' | 'review' | 'debug' | undefined;
  const roleHint = (pickStr(toolInput.role, toolInput.Role, subagentPrompt) ?? '').toLowerCase();
  if (roleHint.includes('review') || roleHint.includes('audit')) subagentRole = 'review';
  else if (roleHint.includes('debug') || roleHint.includes('root cause')) subagentRole = 'debug';
  else subagentRole = 'implement';

  return {
    event,
    client,
    cwd,
    sessionId: pickStr(parsed.session_id, parsed.sessionId),
    modelId: pickModelId(parsed),
    transcriptPath: pickStr(parsed.transcript_path, parsed.transcriptPath),
    userPrompt,
    toolName,
    filePath,
    content,
    command,
    toolOutput,
    toolExitCode,
    subagentPrompt,
    subagentRole,
    stopHookActive: Boolean(
      parsed.stop_hook_active ?? parsed.stopHookActive ?? parsed.continuationActive,
    ),
    rawInput: toolInput,
  };
}

/**
 * Exact protocol serializer matching late-2026 Claude Code, Gemini CLI, Cursor, and Codex specs.
 */
export function serializeHookDecision(
  client: HookClient,
  event: CanonicalHookEvent,
  decision: HookDecision,
): SerializedHookResponse {
  if (client === 'claude') {
    if (event === 'pre_tool') {
      if (decision.decision === 'deny' || decision.decision === 'block') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: decision.reason ?? 'Blocked by Lattice hook',
            },
          }),
          stderr: '',
        };
      }
      const out: Record<string, unknown> = {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      };
      if (decision.additionalContext) out.additionalContext = decision.additionalContext;
      if (decision.updatedInput) out.updatedInput = decision.updatedInput;
      return { exitCode: 0, stdout: JSON.stringify({ hookSpecificOutput: out }), stderr: '' };
    }

    if (event === 'stop' || event === 'subagent_stop') {
      if (decision.decision === 'block' || decision.decision === 'deny') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            decision: 'block',
            reason: decision.reason ?? 'Blocked by Lattice stop gate',
          }),
          stderr: '',
        };
      }
      return {
        exitCode: 0,
        stdout: decision.additionalContext
          ? JSON.stringify({ systemMessage: decision.additionalContext })
          : '{}',
        stderr: '',
      };
    }

    const claudeEventName =
      event === 'session_start'
        ? 'SessionStart'
        : event === 'user_prompt'
          ? 'UserPromptSubmit'
          : event === 'post_tool'
            ? 'PostToolUse'
            : event === 'subagent_start'
              ? 'SubagentStart'
              : 'PreCompact';

    if (decision.additionalContext) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: claudeEventName,
            additionalContext: decision.additionalContext,
          },
        }),
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  if (client === 'gemini') {
    // Golden rule for Gemini CLI: stdout MUST be pure JSON only
    const geminiEventName =
      event === 'session_start'
        ? 'SessionStart'
        : event === 'user_prompt'
          ? 'BeforeAgent'
          : event === 'pre_tool'
            ? 'BeforeTool'
            : event === 'post_tool'
              ? 'AfterTool'
              : event === 'pre_compact'
                ? 'PreCompress'
                : 'AfterAgent';

    const payload: Record<string, unknown> = {
      decision: decision.decision === 'allow' ? 'allow' : event === 'stop' ? 'block' : 'deny',
    };
    if (decision.reason) payload.reason = decision.reason;
    if (decision.additionalContext) {
      payload.hookSpecificOutput = {
        hookEventName: geminiEventName,
        additionalContext: decision.additionalContext,
      };
    }
    return { exitCode: 0, stdout: JSON.stringify(payload), stderr: '' };
  }

  if (client === 'antigravity') {
    // Strict camelCase protojson contract (no unknown keys allowed!)
    if (event === 'session_start' || event === 'pre_invocation' || event === 'user_prompt') {
      if (decision.additionalContext) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: decision.additionalContext,
                },
              },
            ],
          }),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    }
    if (event === 'pre_tool') {
      if (decision.decision === 'deny' || decision.decision === 'block') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            decision: 'deny',
            reason: decision.reason ?? 'Blocked by Lattice hook',
          }),
          stderr: '',
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          decision: 'allow',
          ...(decision.additionalContext ? { reason: decision.additionalContext } : {}),
        }),
        stderr: '',
      };
    }
    if (event === 'post_tool') {
      // Never set overwriteResult (would replace tool output); notices were queued for PreInvocation
      return { exitCode: 0, stdout: '{}', stderr: '' };
    }
    if (event === 'stop') {
      if (decision.decision === 'block' || decision.decision === 'deny') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            decision: 'continue',
            reason: decision.reason ?? 'Complete remaining Lattice checks before stopping.',
          }),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ decision: 'allow' }), stderr: '' };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  if (client === 'cursor') {
    if (event === 'pre_tool') {
      if (decision.decision === 'deny' || decision.decision === 'block') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            permission: 'deny',
            user_message: decision.reason ?? 'Blocked by Lattice hook',
            agent_message: decision.reason ?? 'Blocked by Lattice hook',
          }),
          stderr: '',
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          permission: 'allow',
          ...(decision.additionalContext ? { agent_message: decision.additionalContext } : {}),
        }),
        stderr: '',
      };
    }
    if (event === 'stop') {
      if (decision.decision === 'block' || decision.decision === 'deny') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            followup_message:
              decision.reason ?? 'Complete remaining Lattice checks before stopping.',
          }),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    }
    return {
      exitCode: 0,
      stdout: decision.additionalContext
        ? JSON.stringify({ agent_message: decision.additionalContext })
        : '{}',
      stderr: '',
    };
  }

  if (client === 'pi') {
    if (decision.decision === 'deny' || decision.decision === 'block') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          block: true,
          reason: decision.reason ?? 'Blocked by Lattice hook',
          ...(decision.ruleId ? { ruleId: decision.ruleId } : {}),
        }),
        stderr: '',
      };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        block: false,
        ...(decision.additionalContext ? { additionalContext: decision.additionalContext } : {}),
      }),
      stderr: '',
    };
  }

  // Codex CLI: exit code 2 + stderr blocks; exit 0 + JSON otherwise
  if (decision.decision === 'deny' || decision.decision === 'block') {
    return {
      exitCode: 2,
      stdout: JSON.stringify({
        decision: event === 'stop' ? 'block' : 'deny',
        reason: decision.reason ?? 'Blocked by Lattice hook',
      }),
      stderr: decision.reason ?? 'Blocked by Lattice hook',
    };
  }
  return {
    exitCode: 0,
    stdout: decision.additionalContext
      ? JSON.stringify({ additionalContext: decision.additionalContext })
      : '{}',
    stderr: '',
  };
}

export function logHookErrorFailOpen(localDir: string, err: unknown): void {
  try {
    fs.mkdirSync(localDir, { recursive: true });
    const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
    fs.appendFileSync(
      path.join(localDir, 'hook-errors.log'),
      `[${new Date().toISOString()}] ${msg}\n`,
      'utf8',
    );
  } catch {
    // Completely swallow error logging failures
  }
}
