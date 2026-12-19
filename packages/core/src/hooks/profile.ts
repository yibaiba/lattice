import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  HarnessMode,
  HarnessProfile,
  LatticeConfig,
  LocalIdentity,
  ModelFamily,
  TaskRecord,
} from '../schema/index.js';
import { matchGlobList, nowIso, type RepoPaths } from '../util/index.js';
import { loadRoutingConfig } from '../util/routing.js';

export interface AimdState {
  strikes: number;
  cleanStreak: number;
  escalated: boolean;
  lastReason?: string;
}

export interface RiskAssessment {
  highRiskPath: boolean;
  fileBlastCallers: number;
  highBlastCallers: number;
  isL2: boolean;
  highRisk: boolean;
}

export interface ResolvedProfile {
  profile: HarnessProfile;
  mode: HarnessMode;
  modelId?: string;
  modelFamily: ModelFamily;
  source: string;
  aimd: AimdState;
  risk: RiskAssessment;
  mutateRecommended: boolean;
}

export const DEFAULT_HIGH_RISK_GLOBS = [
  '**/auth/**',
  '**/(auth)/**',
  '**/security/**',
  '**/(security)/**',
  '**/payment*/**',
  '**/(payment*)/**',
  '**/billing/**',
  '**/(billing)/**',
  '**/migrations/**',
  '**/*.sql',
  '**/crypto/**',
  '**/(crypto)/**',
  '**/rbac/**',
  '**/(rbac)/**',
];

const GENERIC_MODEL_NAMES = new Set(['auto', 'default', 'unknown', 'none', 'null', 'undefined']);

const SMALL_OR_LOCAL_MODEL_RE =
  /(?:^|[:/_.-])(?:ollama|local|vllm|lmstudio|mini|nano|flash|haiku|lite|small|tiny|[1-9]b|1[0-9]b|2[0-9]b|3[0-2]b)(?:$|[:/_.-])/i;

const FRONTIER_MODEL_RE =
  /(?:gpt-[6-9]|gpt-5\.[3-9]|claude-(?:opus|sonnet)-4|claude-4|opus|sonnet-4|codex-max|gemini-(?:2\.5|3(?:\.\d+)?|4(?:\.\d+)?)-pro|\bo3(?:-pro)?\b)/i;

const TAIL_READ_BYTES = 8192;

export function normalizeProfileAlias(raw?: string): HarnessProfile | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'frontier' || v === 'quiet') return 'frontier';
  if (v === 'balanced' || v === 'default') return 'balanced';
  if (v === 'guided' || v === 'strict') return 'guided';
  return undefined;
}

export function sanitizeModelId(raw?: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim();
  if (!cleaned || cleaned.length > 160) return undefined;
  if (GENERIC_MODEL_NAMES.has(cleaned.toLowerCase())) return undefined;
  return cleaned;
}

function extractModelFromRecord(obj: Record<string, unknown>): string | undefined {
  const pick = (v: unknown): string | undefined => {
    if (typeof v === 'string') return sanitizeModelId(v);
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const provider = typeof o.provider === 'string' ? o.provider.trim() : '';
      const id =
        typeof o.id === 'string' ? o.id.trim() : typeof o.name === 'string' ? o.name.trim() : '';
      return sanitizeModelId(provider && id ? `${provider}/${id}` : id);
    }
    return undefined;
  };
  const direct = pick(obj.model ?? obj.modelName ?? obj.model_id);
  if (direct) return direct;
  const msg = obj.message;
  if (msg && typeof msg === 'object' && !Array.isArray(msg)) {
    const m = pick((msg as Record<string, unknown>).model);
    if (m) return m;
  }
  const payload = obj.payload;
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const m = pick((payload as Record<string, unknown>).model);
    if (m) return m;
  }
  return undefined;
}

/**
 * O(1) tail-reader (<0.3ms) extracting the latest structured `model` field from complete JSONL
 * transcript records without parsing the whole file or matching arbitrary tool stdout text.
 */
export function readLatestModelFromTranscript(transcriptPath?: string): string | undefined {
  if (!transcriptPath) return undefined;
  let fd: number | null = null;
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size === 0) return undefined;
    const bytesToRead = Math.min(stat.size, TAIL_READ_BYTES);
    const offset = Math.max(0, stat.size - bytesToRead);
    const buf = Buffer.allocUnsafe(bytesToRead);
    fd = fs.openSync(transcriptPath, 'r');
    const actual = fs.readSync(fd, buf, 0, bytesToRead, offset);
    const chunk = buf.subarray(0, actual).toString('utf8');
    const lines = chunk.split(/\r?\n/);
    const startIdx = offset > 0 ? 1 : 0; // Skip potentially mid-line first fragment when seeking

    for (let i = lines.length - 1; i >= startIdx; i--) {
      const line = lines[i]?.trim();
      if (!line || !line.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const candidate = extractModelFromRecord(parsed as Record<string, unknown>);
        if (candidate) return candidate;
      } catch {
        // Skip malformed or partial line
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Safe single-field extractor for `~/.codex/config.toml` top-level `model = "..."`.
 * Strictly ignores all other keys/sections so no credentials or unrelated fields are read.
 */
export function readCodexDefaultModel(homeDir: string = os.homedir()): string | undefined {
  const cfgPath = path.join(homeDir, '.codex', 'config.toml');
  try {
    const stat = fs.statSync(cfgPath);
    if (!stat.isFile() || stat.size > 64 * 1024) return undefined;
    const raw = fs.readFileSync(cfgPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('[')) break; // Only read top-level table before any sub-section
      const m = trimmed.match(/^model\s*=\s*["']([^"'\r\n]+)["']/);
      if (m?.[1]) return sanitizeModelId(m[1]);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function classifyModelToProfile(modelId?: string): HarnessProfile | undefined {
  const clean = sanitizeModelId(modelId);
  if (!clean) return undefined;
  // Check lightweight / local small models FIRST so e.g. `gpt-6-mini` or `claude-4-haiku` maps to guided
  if (SMALL_OR_LOCAL_MODEL_RE.test(clean)) return 'guided';
  if (FRONTIER_MODEL_RE.test(clean)) return 'frontier';
  return undefined;
}

export function inferModelFamilyFromId(modelId?: string, client?: string): ModelFamily | undefined {
  const clean = sanitizeModelId(modelId)?.toLowerCase();
  if (clean) {
    if (/\b(?:claude|opus|sonnet|haiku)\b|anthropic/.test(clean)) return 'claude';
    if (/\b(?:gpt|o1|o3|o4|codex)\b|openai/.test(clean)) return 'openai';
    if (/\bgemini\b/.test(clean)) return 'gemini';
    return 'other';
  }
  if (client === 'claude') return 'claude';
  if (client === 'codex') return 'openai';
  if (client === 'gemini') return 'gemini';
  return undefined;
}

function aimdScopeKey(taskId?: string | null, sessionId?: string): string {
  if (taskId) return `aimd:task:${taskId}`;
  if (sessionId) return `aimd:session:${sessionId}`;
  return 'aimd:repo';
}

export function readAimdState(
  db: DatabaseSync,
  taskId?: string | null,
  sessionId?: string,
): AimdState {
  const key = aimdScopeKey(taskId, sessionId);
  try {
    const row = db
      .prepare('SELECT value_int, value_text FROM runtime_counters WHERE scope_key = ?')
      .get(key) as { value_int: number; value_text: string } | undefined;
    if (!row) return { strikes: 0, cleanStreak: 0, escalated: false };
    if (row.value_text) {
      const parsed = JSON.parse(row.value_text) as Partial<AimdState>;
      const strikes = Number(parsed.strikes ?? row.value_int ?? 0);
      const cleanStreak = Number(parsed.cleanStreak ?? 0);
      return {
        strikes,
        cleanStreak,
        escalated: Boolean(parsed.escalated ?? strikes >= 2),
        lastReason: typeof parsed.lastReason === 'string' ? parsed.lastReason : undefined,
      };
    }
    const strikes = Number(row.value_int ?? 0);
    return { strikes, cleanStreak: 0, escalated: strikes >= 2 };
  } catch {
    return { strikes: 0, cleanStreak: 0, escalated: false };
  }
}

function writeAimdState(
  db: DatabaseSync,
  state: AimdState,
  taskId?: string | null,
  sessionId?: string,
): void {
  const key = aimdScopeKey(taskId, sessionId);
  try {
    db.prepare(
      `INSERT OR REPLACE INTO runtime_counters(scope_key, value_int, value_text, updated_at)
       VALUES (?, ?, ?, ?)`,
    ).run(key, state.strikes, JSON.stringify(state), nowIso());
  } catch {
    // Non-fatal counter update
  }
}

/**
 * TCP-style AIMD multiplicative tighten: escalates immediately when strikes >= 2.
 */
export function recordAimdStrike(
  db: DatabaseSync,
  opts: { taskId?: string | null; sessionId?: string; weight?: number; reason?: string },
): AimdState {
  const cur = readAimdState(db, opts.taskId, opts.sessionId);
  const weight = Math.max(1, opts.weight ?? 1);
  const strikes = Math.min(10, cur.strikes + weight);
  const next: AimdState = {
    strikes,
    cleanStreak: 0,
    escalated: cur.escalated || strikes >= 2,
    lastReason: opts.reason ?? cur.lastReason,
  };
  writeAimdState(db, next, opts.taskId, opts.sessionId);
  return next;
}

/**
 * TCP-style AIMD additive relax: after >= 5 consecutive clean actions (or a passing gate),
 * decays strikes back toward baseline.
 */
export function recordAimdClean(
  db: DatabaseSync,
  opts: { taskId?: string | null; sessionId?: string; weight?: number },
): AimdState {
  const cur = readAimdState(db, opts.taskId, opts.sessionId);
  if (cur.strikes === 0 && !cur.escalated) return cur;
  const weight = Math.max(1, opts.weight ?? 1);
  let strikes = cur.strikes;
  let cleanStreak = cur.cleanStreak + weight;
  if (weight >= 5) {
    // Full gate pass cleanly resets escalation
    strikes = 0;
    cleanStreak = 0;
  } else if (cleanStreak >= 5) {
    strikes = Math.max(0, strikes - 1);
    cleanStreak = 0;
  }
  const next: AimdState = {
    strikes,
    cleanStreak,
    escalated: strikes >= 2,
    lastReason: strikes > 0 ? cur.lastReason : undefined,
  };
  writeAimdState(db, next, opts.taskId, opts.sessionId);
  return next;
}

export function getDirectDownstreamCallerCount(db: DatabaseSync, relPath?: string): number {
  if (!relPath) return 0;
  try {
    const row = db
      .prepare('SELECT COUNT(DISTINCT from_file) AS cnt FROM repo_edges WHERE to_file = ?')
      .get(relPath) as { cnt: number | null } | undefined;
    return Number(row?.cnt ?? 0);
  } catch {
    return 0;
  }
}

export function assessEditRisk(
  db: DatabaseSync,
  relPaths: string[],
  task: TaskRecord | null,
): RiskAssessment {
  // Include task allowGlobs (normalized to sample paths) so session_start & `lt mode`
  // enforce the Risk Floor as soon as a sensitive task (auth/billing/migrations) is claimed
  const candidatePaths = [...relPaths];
  if (task?.allowGlobs) {
    for (const g of task.allowGlobs) {
      const sample = g.trim().replace(/\*\*+/g, 'x').replace(/\*/g, 'x');
      if (sample) candidatePaths.push(sample);
    }
  }
  const highRiskPath = candidatePaths.some((p) => matchGlobList(p, DEFAULT_HIGH_RISK_GLOBS));
  let fileBlastCallers = 0;
  for (const p of relPaths.slice(0, 12)) {
    const cnt = getDirectDownstreamCallerCount(db, p);
    if (cnt > fileBlastCallers) fileBlastCallers = cnt;
  }
  let highBlastCallers = fileBlastCallers;
  for (const p of candidatePaths.slice(relPaths.length, 12)) {
    const cnt = getDirectDownstreamCallerCount(db, p);
    if (cnt > highBlastCallers) highBlastCallers = cnt;
  }
  const isL2 = task?.rigor === 'L2';
  const highRisk = highRiskPath || highBlastCallers >= 5 || isL2;
  return { highRiskPath, fileBlastCallers, highBlastCallers, isL2, highRisk };
}

function getCachedSessionModel(db: DatabaseSync, sessionId?: string): string | undefined {
  if (!sessionId) return undefined;
  try {
    const row = db
      .prepare('SELECT value_text FROM runtime_counters WHERE scope_key = ?')
      .get(`session_model:${sessionId}`) as { value_text: string } | undefined;
    return sanitizeModelId(row?.value_text);
  } catch {
    return undefined;
  }
}

function cacheSessionModel(db: DatabaseSync, sessionId: string | undefined, modelId: string): void {
  if (!sessionId) return;
  try {
    db.prepare(
      `INSERT OR REPLACE INTO runtime_counters(scope_key, value_int, value_text, updated_at)
       VALUES (?, 1, ?, ?)`,
    ).run(`session_model:${sessionId}`, modelId, nowIso());
  } catch {
    // Non-fatal
  }
}

export interface ResolveProfileInput {
  client?: string;
  sessionId?: string;
  modelId?: string;
  transcriptPath?: string;
  relPaths?: string[];
  homeDir?: string;
}

/**
 * Resolves effective per-invocation / per-task harness profile via 5-layer priority:
 * 1. Explicit `LATTICE_PROFILE` env override
 * 2. Local/global `lt mode quiet|strict` override
 * 3. Runtime model detection (stdin `model` -> `transcript_path` 4KB tail-read -> session cache -> env -> Codex config.toml)
 * 4. TCP AIMD behavior-driven escalation (`strikes >= 2` -> `guided`)
 * 5. Objective code risk floor (high-risk paths / >=5 downstream callers / L2 -> at least `balanced`)
 */
export function resolveEffectiveProfile(
  db: DatabaseSync,
  paths: RepoPaths,
  _config: LatticeConfig,
  identity: LocalIdentity,
  task: TaskRecord | null,
  input: ResolveProfileInput = {},
): ResolvedProfile {
  // 1. Resolve best-available exact modelId (fail-open, <1ms)
  let modelId =
    sanitizeModelId(process.env.LATTICE_MODEL) ??
    sanitizeModelId(input.modelId) ??
    readLatestModelFromTranscript(input.transcriptPath) ??
    getCachedSessionModel(db, input.sessionId);

  if (!modelId) {
    modelId =
      sanitizeModelId(process.env.ANTHROPIC_MODEL) ??
      sanitizeModelId(process.env.OPENAI_MODEL) ??
      sanitizeModelId(process.env.GEMINI_MODEL) ??
      sanitizeModelId(process.env.OLLAMA_MODEL);
  }

  if (!modelId && input.client === 'codex') {
    modelId = readCodexDefaultModel(input.homeDir);
  }

  if (modelId && input.sessionId) {
    cacheSessionModel(db, input.sessionId, modelId);
  }

  const modelFamily: ModelFamily =
    inferModelFamilyFromId(modelId, input.client) ??
    task?.assigneeModel ??
    (identity.modelFamily !== 'other' ? identity.modelFamily : undefined) ??
    'other';

  const aimd = readAimdState(db, task?.id, input.sessionId);
  const risk = assessEditRisk(db, input.relPaths ?? [], task);

  // Resolve active mode (env > explicit repo local.yaml > global routing.yaml > auto)
  const envMode = process.env.LATTICE_MODE?.trim().toLowerCase();
  const mode: HarnessMode =
    envMode === 'quiet' || envMode === 'strict' || envMode === 'auto'
      ? envMode
      : (identity.mode ?? loadRoutingConfig(paths).routing.mode ?? 'auto');

  // Layer 1: Explicit env profile override (used by `lt wave` / `lt relay` per-worker isolation)
  const envProfile = normalizeProfileAlias(process.env.LATTICE_PROFILE);
  if (envProfile) {
    return {
      profile: envProfile,
      mode,
      modelId,
      modelFamily,
      source: `env:LATTICE_PROFILE=${envProfile}`,
      aimd,
      risk,
      mutateRecommended: envProfile === 'guided' || risk.highRiskPath || risk.highBlastCallers >= 5,
    };
  }

  // Layer 2: Explicit user mode override (`lt mode quiet|strict`)
  if (mode === 'quiet') {
    return {
      profile: 'frontier',
      mode,
      modelId,
      modelFamily,
      source: 'mode:quiet',
      aimd,
      risk,
      mutateRecommended: risk.highRiskPath || risk.highBlastCallers >= 5,
    };
  }
  if (mode === 'strict') {
    return {
      profile: 'guided',
      mode,
      modelId,
      modelFamily,
      source: 'mode:strict',
      aimd,
      risk,
      mutateRecommended: true,
    };
  }

  // Layer 3: Model classification (unknown falls back cleanly to `balanced`)
  let profile: HarnessProfile = classifyModelToProfile(modelId) ?? 'balanced';
  let source = modelId ? `model:${modelId}` : 'default:balanced';

  // Layer 4: TCP AIMD behavior escalation overrides name-based optimism
  if (aimd.escalated) {
    profile = 'guided';
    source = `aimd-escalated(strikes=${aimd.strikes})`;
  }

  // Layer 5: Objective code risk floor (high-risk paths / high blast radius / L2 never stay noisy-off frontier)
  if (profile === 'frontier' && risk.highRisk) {
    profile = 'balanced';
    source = risk.highRiskPath
      ? 'risk-floor:sensitive-path'
      : risk.highBlastCallers >= 5
        ? `risk-floor:blast(${risk.highBlastCallers})`
        : 'risk-floor:L2';
  }

  return {
    profile,
    mode,
    modelId,
    modelFamily,
    source,
    aimd,
    risk,
    mutateRecommended: profile === 'guided' || risk.highRiskPath || risk.highBlastCallers >= 5,
  };
}
