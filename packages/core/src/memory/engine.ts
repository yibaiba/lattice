import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { redactSecrets } from '../gates/boundary.js';
import { type LatticeConfig, type LessonRecord, type SessionMemory } from '../schema/index.js';
import { checkStaleSpecs, indexLivingSpecs } from '../specs/index.js';
import {
  appendEvent,
  syncLocked,
  getMeta,
  getStreamLockPath,
  recordStreamSyncMeta,
  setMeta,
} from '../store/index.js';
import {
  appendGlobalLesson,
  getCurrentBranch,
  matchGlobList,
  nowIso,
  readGlobalLessons,
  shortId,
  withFileLock,
  type RepoPaths,
} from '../util/index.js';

export interface SaveSessionInput {
  actor: string;
  branch?: string;
  taskId?: string;
  topicKey?: string;
  summary: string;
  decisions?: string[];
  openLoops?: string[];
  nextStep?: string;
}

export function saveSessionMemory(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  input: SaveSessionInput,
): SessionMemory {
  const session: SessionMemory = {
    id: shortId('ses'),
    actor: input.actor,
    branch: input.branch ?? (paths.isGitRepo ? getCurrentBranch(paths.worktreeRoot) : ''),
    taskId: input.taskId,
    topicKey: input.topicKey,
    summary: redactSecrets(input.summary.trim()).redacted,
    decisions: (input.decisions ?? []).map((d) => redactSecrets(d).redacted),
    openLoops: (input.openLoops ?? []).map((l) => redactSecrets(l).redacted),
    nextStep: redactSecrets(input.nextStep ?? '').redacted,
    createdAt: nowIso(),
  };

  appendEvent(db, paths.streamPath, config.syncMode, {
    type: 'memory.session',
    taskId: session.taskId,
    actor: session.actor,
    role: 'implementer',
    payload: { session },
  });

  return session;
}

export interface StateFact {
  topicKey: string;
  value: string;
  actor: string;
  validFrom: string;
  validUntil?: string | null;
  updatedAt?: string;
}

export function saveStateFact(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  topicKey: string,
  value: string,
  actor: string,
): StateFact {
  const safeValue = redactSecrets(value.trim()).redacted;
  const evt = appendEvent(db, paths.streamPath, config.syncMode, {
    type: 'memory.state',
    actor,
    role: 'implementer',
    payload: { topicKey: topicKey.trim(), value: safeValue },
  });
  return {
    topicKey: topicKey.trim(),
    value: safeValue,
    actor,
    validFrom: evt.ts,
    validUntil: null,
    updatedAt: evt.ts,
  };
}

export function listStateFacts(db: DatabaseSync, limit = 20): StateFact[] {
  const rows = db
    .prepare(
      'SELECT topic_key, value, actor, valid_from, updated_at FROM memory_state ORDER BY updated_at DESC LIMIT ?',
    )
    .all(limit) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    topicKey: String(r.topic_key),
    value: String(r.value),
    actor: String(r.actor),
    validFrom: String(r.valid_from || r.updated_at),
    validUntil: null,
    updatedAt: String(r.updated_at),
  }));
}

export function getStateFactHistory(db: DatabaseSync, topicKey: string): StateFact[] {
  const rows = db
    .prepare(
      'SELECT topic_key, value, actor, valid_from, valid_until FROM memory_state_history WHERE topic_key = ? ORDER BY valid_from DESC',
    )
    .all(topicKey) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    topicKey: String(r.topic_key),
    value: String(r.value),
    actor: String(r.actor),
    validFrom: String(r.valid_from),
    validUntil: r.valid_until ? String(r.valid_until) : null,
  }));
}

export interface SaveLessonInput {
  actor: string;
  topicKey?: string;
  pathGlobs?: string[];
  errorFingerprint?: string;
  trigger: string;
  rule: string;
  fixPattern?: string;
  scope?: 'repo' | 'global';
}

export function saveLesson(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  input: SaveLessonInput,
): LessonRecord {
  const lesson: LessonRecord = {
    id: shortId('lsn'),
    topicKey: input.topicKey,
    pathGlobs: input.pathGlobs && input.pathGlobs.length > 0 ? input.pathGlobs : ['**/*'],
    errorFingerprint: input.errorFingerprint,
    trigger: redactSecrets(input.trigger.trim()).redacted,
    rule: redactSecrets(input.rule.trim()).redacted,
    fixPattern: redactSecrets(input.fixPattern?.trim() ?? '').redacted,
    scope: input.scope ?? 'repo',
    hitCount: 0,
    createdAt: nowIso(),
  };

  if (lesson.scope === 'global') {
    appendGlobalLesson(lesson);
  }
  appendEvent(db, paths.streamPath, config.syncMode, {
    type: 'memory.lesson',
    actor: input.actor,
    role: 'implementer',
    payload: { lesson },
  });

  // Clear matching doom-loop vaccine candidate once crystallized
  if (lesson.errorFingerprint) {
    try {
      db.prepare('DELETE FROM runtime_counters WHERE scope_key = ?').run(
        `vaccine_candidate:${lesson.errorFingerprint}`,
      );
    } catch {
      // Non-fatal
    }
  }

  return lesson;
}

export interface VaccineCandidate {
  errorFingerprint: string;
  failCount: number;
  taskId: string | null;
  command: string;
  curedAt: string;
}

export function listVaccineCandidates(db: DatabaseSync, limit = 10): VaccineCandidate[] {
  const rows = db
    .prepare(
      `SELECT scope_key, value_int, value_text, updated_at
       FROM runtime_counters
       WHERE scope_key LIKE 'vaccine_candidate:%'
       ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(limit) as Array<{
    scope_key: string;
    value_int: number;
    value_text: string;
    updated_at: string;
  }>;

  const out: VaccineCandidate[] = [];
  for (const r of rows) {
    const fp = r.scope_key.slice('vaccine_candidate:'.length);
    try {
      const data = JSON.parse(r.value_text || '{}') as {
        fp?: string;
        taskId?: string | null;
        command?: string;
        curedAt?: string;
      };
      out.push({
        errorFingerprint: data.fp || fp,
        failCount: Number(r.value_int ?? 0),
        taskId: data.taskId ?? null,
        command: data.command ?? '',
        curedAt: data.curedAt || r.updated_at,
      });
    } catch {
      out.push({
        errorFingerprint: fp,
        failCount: Number(r.value_int ?? 0),
        taskId: null,
        command: '',
        curedAt: r.updated_at,
      });
    }
  }
  return out;
}

export function recallRecentSessions(
  db: DatabaseSync,
  opts: { actor?: string; branch?: string; taskId?: string; limit?: number },
): SessionMemory[] {
  const limit = opts.limit ?? 2;

  const queryWith = (where: string, params: (string | number)[]): SessionMemory[] => {
    const rows = db
      .prepare(
        `SELECT * FROM sessions WHERE superseded_by IS NULL AND ${where} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      actor: String(r.actor),
      branch: String(r.branch),
      taskId: r.task_id ? String(r.task_id) : undefined,
      topicKey: r.topic_key ? String(r.topic_key) : undefined,
      summary: String(r.summary),
      decisions: JSON.parse(String(r.decisions_json ?? '[]')) as string[],
      openLoops: JSON.parse(String(r.open_loops_json ?? '[]')) as string[],
      nextStep: String(r.next_step ?? ''),
      createdAt: String(r.created_at),
      supersededBy: r.superseded_by ? String(r.superseded_by) : undefined,
    }));
  };

  if (opts.taskId) {
    const byTask = queryWith('task_id = ?', [opts.taskId]);
    if (byTask.length > 0) return byTask;
  }
  if (opts.branch && opts.branch !== 'main' && opts.branch !== 'master') {
    const byBranch = queryWith('branch = ?', [opts.branch]);
    if (byBranch.length > 0) return byBranch;
  }
  if (opts.actor) {
    const byActor = queryWith('actor = ?', [opts.actor]);
    if (byActor.length > 0) return byActor;
  }
  return queryWith('1 = 1', []);
}

function computeDecayScore(hitCount: number, isoTs: string, isExactFingerprint: boolean): number {
  const tsMs = Date.parse(isoTs);
  const ageDays = Number.isFinite(tsMs)
    ? Math.max(0, (Date.now() - tsMs) / (1000 * 60 * 60 * 24))
    : 0;
  // Ebbinghaus-inspired reinforcement + 30-day recency decay
  const reinforcement = 1 + Math.log2(1 + Math.max(0, hitCount));
  const recency = Math.exp(-ageDays / 30);
  return reinforcement * recency + (isExactFingerprint ? 10 : 0);
}

export function matchVaccines(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  query: {
    relPath?: string;
    errorFingerprint?: string;
    errorText?: string;
    maxItems?: number;
    maxBytes?: number;
  },
  recordHit = true,
): LessonRecord[] {
  const rows = db.prepare('SELECT * FROM lessons WHERE superseded_by IS NULL').all() as Array<
    Record<string, unknown>
  >;

  const repoLessons: LessonRecord[] = rows.map((r) => ({
    id: String(r.id),
    topicKey: r.topic_key ? String(r.topic_key) : undefined,
    pathGlobs: JSON.parse(String(r.path_globs_json ?? '["**/*"]')) as string[],
    errorFingerprint: r.error_fingerprint ? String(r.error_fingerprint) : undefined,
    trigger: String(r.trigger_text),
    rule: String(r.rule_text),
    fixPattern: String(r.fix_pattern ?? ''),
    scope: (String(r.scope) === 'global' ? 'global' : 'repo') as 'repo' | 'global',
    hitCount: Number(r.hit_count ?? 0),
    lastHitAt: r.last_hit_at ? String(r.last_hit_at) : undefined,
    createdAt: String(r.created_at),
  }));

  const seenLessonIds = new Set(repoLessons.map((l) => l.id));
  const combined = [...repoLessons, ...readGlobalLessons().filter((l) => !seenLessonIds.has(l.id))];
  const scored: Array<{ lesson: LessonRecord; score: number }> = [];

  const lowerErr = query.errorText ? query.errorText.toLowerCase() : '';

  for (const l of combined) {
    const fpHit =
      Boolean(query.errorFingerprint) &&
      Boolean(l.errorFingerprint) &&
      l.errorFingerprint === query.errorFingerprint;
    const triggerNorm = l.trigger.trim().toLowerCase();
    const triggerHit =
      Boolean(lowerErr) && triggerNorm.length >= 4 && lowerErr.includes(triggerNorm);
    const pathHit = Boolean(query.relPath) && matchGlobList(query.relPath!, l.pathGlobs);
    if (!fpHit && !triggerHit && !pathHit) continue;
    const score =
      computeDecayScore(l.hitCount, l.lastHitAt ?? l.createdAt, fpHit) +
      (triggerHit && !fpHit ? 8 : 0);
    scored.push({ lesson: l, score });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score || (a.lesson.scope === 'repo' ? -1 : b.lesson.scope === 'repo' ? 1 : 0),
  );

  const matched: LessonRecord[] = [];
  const seenRules = new Set<string>();
  const maxItems = query.maxItems ?? 2;
  const maxBytes = query.maxBytes ?? config.budget.maxVaccineInjectBytes;
  let usedBytes = 0;

  for (const { lesson: l } of scored) {
    if (matched.length >= maxItems) break;
    const ruleKey = l.rule.trim().toLowerCase();
    if (seenRules.has(ruleKey)) continue;
    const lineBytes = Buffer.byteLength(`${l.rule} ${l.fixPattern}`, 'utf8');
    if (usedBytes + lineBytes > maxBytes && matched.length > 0) break;
    seenRules.add(ruleKey);
    usedBytes += lineBytes;
    matched.push(l);

    if (recordHit && l.scope === 'repo') {
      db.prepare('UPDATE lessons SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?').run(
        nowIso(),
        l.id,
      );
    }
  }

  return matched;
}

export interface MemorySearchHit {
  source: 'session' | 'lesson' | 'spec' | 'state';
  id: string;
  title: string;
  snippet: string;
  matchMode?: 'fts' | 'cjk' | 'alias' | 'vector' | 'hybrid';
  score?: number;
}

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const ASCII_WORD_RE = /[a-zA-Z0-9_./:-]+/g;

/**
 * Compact zero-dependency bilingual engineering concept clusters for cross-language recall
 * (e.g., querying "鉴权" recalls "JWT auth middleware", querying "concurrency" recalls "并发锁").
 * Teams can extend this map via `memory.aliases` in `.lattice/lattice.yaml`.
 */
const BUILTIN_ALIAS_GROUPS: ReadonlyArray<readonly string[]> = [
  ['鉴权', '认证', '登录', 'auth', 'authn', 'jwt', 'oauth', 'token', 'bearer'],
  ['权限', '授权', '角色', 'rbac', 'acl', 'authz', 'permission', 'role'],
  ['并发', '竞态', '互斥', '锁', 'concurrency', 'race', 'lock', 'mutex', 'lease', 'parallel'],
  ['缓存', 'cache', 'redis', 'memo', 'invalidation'],
  ['数据库', '迁移', '建表', 'database', 'db', 'sql', 'sqlite', 'postgres', 'migration', 'schema'],
  ['循环依赖', '环依赖', '死锁', 'circular', 'cycle', 'deadlock'],
  ['回滚', '撤回', '快照', 'rollback', 'revert', 'checkpoint', 'restore', 'fork'],
  ['超时', '重试', '熔断', 'timeout', 'retry', 'circuit', 'breaker', 'backoff', 'ttl'],
  ['门禁', '校验', '拦截', '守卫', 'gate', 'lint', 'guard', 'validate', 'boundary'],
  ['测试', '单测', '变异', 'test', 'vitest', 'jest', 'pytest', 'mutation', 'tdd', 'spec'],
  ['编排', '调度', '波次', '依赖', 'orchestration', 'dag', 'wave', 'schedule', 'pipeline', 'plan'],
  ['合并', '冲突', '变基', 'merge', 'conflict', 'rebase', 'worktree'],
  ['记忆', '疫苗', '复盘', 'memory', 'vaccine', 'lesson', 'autodream', 'recall'],
  ['性能', '延迟', '优化', 'latency', 'perf', 'benchmark', 'bundle', 'fast'],
  ['密钥', '脱敏', '安全', 'secret', 'security', 'entropy', 'sanitize', 'xss', 'csrf'],
  ['日志', '追踪', '排查', 'log', 'trace', 'debug', 'diagnose', 'replay'],
  ['接口', '契约', '协议', 'api', 'contract', 'http', 'sse', 'rpc', 'mcp'],
  ['配置', '环境变量', 'config', 'yaml', 'env'],
  ['报错', '异常', '崩溃', '指纹', 'error', 'exception', 'crash', 'fingerprint', 'doom'],
  ['前端', '界面', '看板', '组件', 'ui', 'frontend', 'react', 'html', 'css', 'svg', 'warroom'],
  ['规范', '活文档', 'openspec', 'living', 'spec', 'stale'],
  ['提交', '分支', 'git', 'commit', 'branch', 'diff', 'sha'],
  ['接力', '赛马', '交接', '子代理', 'relay', 'arena', 'handoff', 'subagent'],
  ['心跳', '回收', '释放', '僵尸', 'heartbeat', 'reap', 'release', 'stale', 'claim'],
  ['导入', '符号', '幻觉', 'import', 'symbol', 'hallucination', 'tsconfig', 'blast'],
];

function containsCjk(text: string): boolean {
  CJK_RUN_RE.lastIndex = 0;
  return CJK_RUN_RE.test(text);
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function sanitizeFtsTokens(tokens: string[]): string {
  const cleaned = tokens
    .map((t) => t.replace(/["'*():^]/g, ' ').trim())
    .filter((t) => t.length > 0 && !containsCjk(t));
  if (cleaned.length === 0) return '';
  return [...new Set(cleaned)].map((t) => `"${t}"`).join(' OR ');
}

function extractQueryTerms(
  raw: string,
  config?: LatticeConfig,
): {
  rawLower: string;
  asciiTerms: string[];
  cjkTerms: string[];
  aliasTerms: string[];
} {
  const trimmed = raw.trim();
  const rawLower = trimmed.toLowerCase();

  const asciiSet = new Set<string>();
  for (const m of trimmed.matchAll(ASCII_WORD_RE)) {
    const tok = m[0].toLowerCase();
    if (tok.length >= 2 || trimmed.length <= 2) asciiSet.add(tok);
  }

  const cjkSet = new Set<string>();
  for (const m of trimmed.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    cjkSet.add(run);
    // Split 4+ char CJK phrases into overlapping 2-char bigrams so partial CJK queries recall reliably
    if (run.length >= 4) {
      for (let i = 0; i <= run.length - 2 && cjkSet.size < 10; i++) {
        cjkSet.add(run.slice(i, i + 2));
      }
    }
  }

  const baseTerms = new Set<string>([...asciiSet, ...cjkSet]);
  const aliasSet = new Set<string>();

  const applyCluster = (cluster: readonly string[]) => {
    const lowerCluster = cluster.map((c) => c.toLowerCase().trim()).filter(Boolean);
    const matched = lowerCluster.some((entry) => {
      if (baseTerms.has(entry)) return true;
      if (containsCjk(entry) && entry.length >= 2 && rawLower.includes(entry)) return true;
      return false;
    });
    if (!matched) return;
    for (const entry of lowerCluster) {
      if (!baseTerms.has(entry) && aliasSet.size < 14) {
        aliasSet.add(entry);
      }
    }
  };

  for (const group of BUILTIN_ALIAS_GROUPS) {
    applyCluster(group);
  }

  const customAliases = config?.memory?.aliases;
  if (customAliases) {
    for (const [key, vals] of Object.entries(customAliases)) {
      applyCluster([key, ...vals]);
    }
  }

  return {
    rawLower,
    asciiTerms: [...asciiSet],
    cjkTerms: [...cjkSet],
    aliasTerms: [...aliasSet],
  };
}

function buildSnippetAround(text: string, needles: string[], maxLen = 140): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  const lower = compact.toLowerCase();
  let matchIdx = -1;
  for (const n of needles) {
    const idx = lower.indexOf(n.toLowerCase());
    if (idx >= 0) {
      matchIdx = idx;
      break;
    }
  }
  if (matchIdx < 0) return compact.slice(0, maxLen) + '...';
  const start = Math.max(0, matchIdx - Math.floor(maxLen / 3));
  const end = Math.min(compact.length, start + maxLen);
  return `${start > 0 ? '...' : ''}${compact.slice(start, end)}${end < compact.length ? '...' : ''}`;
}

function parseDecisionsList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter(Boolean);
  }
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map((x) => String(x).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function formatSessionSearchSnippet(
  summary: string,
  decisionsRaw: unknown,
  nextStep: unknown,
): string {
  const decisions = parseDecisionsList(decisionsRaw);
  const decPart = decisions.length > 0 ? ` | Decisions: ${decisions.slice(0, 2).join('; ')}` : '';
  const nextPart = nextStep ? ` -> Next: ${String(nextStep)}` : '';
  return `${summary}${decPart}${nextPart}`;
}

export function searchMemory(
  db: DatabaseSync,
  paths: RepoPaths,
  query: string,
  limit = 10,
  config?: LatticeConfig,
): MemorySearchHit[] {
  indexLivingSpecs(db, paths);
  const { rawLower, asciiTerms, cjkTerms, aliasTerms } = extractQueryTerms(query, config);
  if (!rawLower) return [];

  const byKey = new Map<string, MemorySearchHit & { score: number }>();
  const addHit = (hit: MemorySearchHit, score: number) => {
    const key = `${hit.source}:${hit.id}`;
    const prev = byKey.get(key);
    if (!prev || score > prev.score) {
      byKey.set(key, { ...hit, score });
    }
  };

  const runFtsChannel = (ftsQuery: string, mode: 'fts' | 'alias', baseScore: number) => {
    if (!ftsQuery) return;
    try {
      const sessRows = db
        .prepare(
          `SELECT s.id, s.summary, s.decisions_json, s.next_step, s.branch
           FROM sessions_fts f
           JOIN sessions s ON s.id = f.id
           WHERE sessions_fts MATCH ? AND s.superseded_by IS NULL
           LIMIT ?`,
        )
        .all(ftsQuery, limit) as Array<Record<string, unknown>>;
      for (const r of sessRows) {
        addHit(
          {
            source: 'session',
            id: String(r.id),
            title: `session(${String(r.branch || 'main')})`,
            snippet: formatSessionSearchSnippet(String(r.summary), r.decisions_json, r.next_step),
            matchMode: mode,
          },
          baseScore,
        );
      }
    } catch {
      // Fallback ignored
    }

    try {
      const lessonRows = db
        .prepare(
          `SELECT l.id, l.trigger_text, l.rule_text, l.fix_pattern, l.hit_count
           FROM lessons_fts f
           JOIN lessons l ON l.id = f.id
           WHERE lessons_fts MATCH ? AND l.superseded_by IS NULL
           LIMIT ?`,
        )
        .all(ftsQuery, limit) as Array<Record<string, unknown>>;
      for (const r of lessonRows) {
        const hitBoost = Math.min(15, Number(r.hit_count ?? 0) * 2);
        addHit(
          {
            source: 'lesson',
            id: String(r.id),
            title: String(r.trigger_text),
            snippet: `${String(r.rule_text)}${r.fix_pattern ? ` | Fix: ${String(r.fix_pattern)}` : ''}`,
            matchMode: mode,
          },
          baseScore + 5 + hitBoost,
        );
      }
    } catch {
      // Ignore
    }

    try {
      const specRows = db
        .prepare(
          `SELECT rel_path, domain, snippet(specs_fts, 2, '[', ']', '...', 16) AS snip
           FROM specs_fts
           WHERE specs_fts MATCH ?
           LIMIT ?`,
        )
        .all(ftsQuery, limit) as Array<Record<string, unknown>>;
      for (const r of specRows) {
        addHit(
          {
            source: 'spec',
            id: String(r.rel_path),
            title: `spec:${String(r.domain)}`,
            snippet: String(r.snip ?? ''),
            matchMode: mode,
          },
          baseScore - 2,
        );
      }
    } catch {
      // Ignore
    }
  };

  // Channel 1: Fast FTS5 for direct ASCII terms + expanded ASCII aliases
  const directFts = sanitizeFtsTokens(asciiTerms);
  if (directFts) {
    runFtsChannel(directFts, 'fts', 100);
  }
  const aliasFts = sanitizeFtsTokens(aliasTerms);
  if (aliasFts) {
    runFtsChannel(aliasFts, 'alias', 68);
  }

  // Channel 2: CJK / Substring parameterized LIKE recall (zero-dependency fix for 2+ char CJK terms)
  const likePrimaryTerms =
    cjkTerms.length > 0
      ? cjkTerms
      : byKey.size < limit
        ? [rawLower, ...asciiTerms].slice(0, 4)
        : [];
  const likeAliasTerms = aliasTerms.filter((t) => containsCjk(t)).slice(0, 6);

  const runLikeChannel = (terms: string[], mode: 'fts' | 'cjk' | 'alias', baseScore: number) => {
    if (terms.length === 0) return;
    const patterns = terms.slice(0, 8).map((t) => `%${escapeLikePattern(t)}%`);

    // Sessions LIKE recall
    const sessWhere = patterns
      .map(
        () =>
          `(summary LIKE ? ESCAPE '\\' OR decisions_json LIKE ? ESCAPE '\\' OR open_loops_json LIKE ? ESCAPE '\\' OR next_step LIKE ? ESCAPE '\\' OR COALESCE(topic_key, '') LIKE ? ESCAPE '\\')`,
      )
      .join(' OR ');
    const sessArgs: Array<string | number> = [];
    for (const pat of patterns) sessArgs.push(pat, pat, pat, pat, pat);
    sessArgs.push(limit);
    try {
      const sessRows = db
        .prepare(
          `SELECT id, branch, summary, decisions_json, next_step
           FROM sessions
           WHERE superseded_by IS NULL AND (${sessWhere})
           ORDER BY created_at DESC LIMIT ?`,
        )
        .all(...sessArgs) as Array<Record<string, unknown>>;
      for (const r of sessRows) {
        const summary = String(r.summary);
        const fullText = formatSessionSearchSnippet(summary, r.decisions_json, r.next_step);
        const exactBonus = fullText.toLowerCase().includes(rawLower) ? 14 : 0;
        addHit(
          {
            source: 'session',
            id: String(r.id),
            title: `session(${String(r.branch || 'main')})`,
            snippet: buildSnippetAround(fullText, terms, 180),
            matchMode: mode,
          },
          baseScore + exactBonus,
        );
      }
    } catch {
      // Ignore
    }

    // Lessons LIKE recall
    const lessonWhere = patterns
      .map(
        () =>
          `(trigger_text LIKE ? ESCAPE '\\' OR rule_text LIKE ? ESCAPE '\\' OR fix_pattern LIKE ? ESCAPE '\\' OR COALESCE(topic_key, '') LIKE ? ESCAPE '\\')`,
      )
      .join(' OR ');
    const lessonArgs: Array<string | number> = [];
    for (const pat of patterns) lessonArgs.push(pat, pat, pat, pat);
    lessonArgs.push(limit);
    try {
      const lessonRows = db
        .prepare(
          `SELECT id, trigger_text, rule_text, fix_pattern, hit_count
           FROM lessons
           WHERE superseded_by IS NULL AND (${lessonWhere})
           ORDER BY hit_count DESC, created_at DESC LIMIT ?`,
        )
        .all(...lessonArgs) as Array<Record<string, unknown>>;
      for (const r of lessonRows) {
        const trigger = String(r.trigger_text);
        const rule = String(r.rule_text);
        const fix = String(r.fix_pattern ?? '');
        const titleBonus = trigger.toLowerCase().includes(rawLower) ? 16 : 0;
        const hitBoost = Math.min(15, Number(r.hit_count ?? 0) * 2);
        addHit(
          {
            source: 'lesson',
            id: String(r.id),
            title: trigger,
            snippet: buildSnippetAround(`${rule}${fix ? ` | Fix: ${fix}` : ''}`, terms),
            matchMode: mode,
          },
          baseScore + 5 + titleBonus + hitBoost,
        );
      }
    } catch {
      // Ignore
    }

    // Living specs LIKE recall (reads directly from specs_fts shadow table without disk I/O)
    const specWhere = patterns
      .map(() => `(domain LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')`)
      .join(' OR ');
    const specArgs: Array<string | number> = [];
    for (const pat of patterns) specArgs.push(pat, pat);
    specArgs.push(limit);
    try {
      const specRows = db
        .prepare(
          `SELECT rel_path, domain, body
           FROM specs_fts
           WHERE ${specWhere}
           LIMIT ?`,
        )
        .all(...specArgs) as Array<Record<string, unknown>>;
      for (const r of specRows) {
        const domain = String(r.domain);
        const body = String(r.body ?? '');
        const domainBonus = domain.toLowerCase().includes(rawLower) ? 12 : 0;
        addHit(
          {
            source: 'spec',
            id: String(r.rel_path),
            title: `spec:${domain}`,
            snippet: buildSnippetAround(body, terms),
            matchMode: mode,
          },
          baseScore - 2 + domainBonus,
        );
      }
    } catch {
      // Ignore
    }
  };

  if (likePrimaryTerms.length > 0) {
    runLikeChannel(likePrimaryTerms, containsCjk(query) ? 'cjk' : 'fts', 96);
  }
  if (likeAliasTerms.length > 0) {
    runLikeChannel(likeAliasTerms, 'alias', 66);
  }

  // Channel 3: Current-state bi-temporal facts (direct + CJK + aliases)
  const stateDirectTerms = [rawLower, ...cjkTerms, ...asciiTerms].slice(0, 6);
  const stateAliasTerms = aliasTerms.slice(0, 8);
  const queryStateFacts = (terms: string[], mode: 'fts' | 'cjk' | 'alias', baseScore: number) => {
    if (terms.length === 0) return;
    const patterns = terms.map((t) => `%${escapeLikePattern(t)}%`);
    const where = patterns
      .map(() => `(topic_key LIKE ? ESCAPE '\\' OR value LIKE ? ESCAPE '\\')`)
      .join(' OR ');
    const args: Array<string | number> = [];
    for (const pat of patterns) args.push(pat, pat);
    args.push(limit);
    try {
      const stateRows = db
        .prepare(`SELECT topic_key, value FROM memory_state WHERE ${where} LIMIT ?`)
        .all(...args) as Array<{ topic_key: string; value: string }>;
      for (const r of stateRows) {
        const keyBonus = r.topic_key.toLowerCase().includes(rawLower) ? 15 : 0;
        addHit(
          {
            source: 'state',
            id: r.topic_key,
            title: `state:${r.topic_key}`,
            snippet: r.value,
            matchMode: mode,
          },
          baseScore + keyBonus,
        );
      }
    } catch {
      // Ignore
    }
  };

  queryStateFacts(stateDirectTerms, containsCjk(query) ? 'cjk' : 'fts', 98);
  queryStateFacts(stateAliasTerms, 'alias', 65);

  return [...byKey.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

export interface TimelineEntry {
  eventId: string;
  ts: string;
  type: string;
  taskId: string | null;
  actor: string;
  summary: string;
  isAnchor: boolean;
}

/**
 * Layer 2 of Progressive Disclosure (Search -> Timeline -> Get, inspired by claude-mem):
 * Shows chronological context around an anchor event/session/lesson/task so the agent sees causality
 * without reading full raw transcripts.
 */
export function getMemoryTimeline(
  db: DatabaseSync,
  opts: { anchorId?: string; taskId?: string; window?: number } = {},
): TimelineEntry[] {
  const win = Math.max(1, Math.min(20, opts.window ?? 4));
  const allRows = (
    opts.taskId
      ? db
          .prepare('SELECT * FROM events WHERE task_id = ? ORDER BY ts ASC, event_id ASC')
          .all(opts.taskId)
      : db.prepare('SELECT * FROM events ORDER BY ts ASC, event_id ASC').all()
  ) as Array<Record<string, unknown>>;

  if (allRows.length === 0) return [];

  let anchorIdx = allRows.length - 1;
  if (opts.anchorId) {
    const found = allRows.findIndex((r) => {
      if (String(r.event_id) === opts.anchorId) return true;
      const payloadStr = String(r.payload_json ?? '');
      return payloadStr.includes(`"${opts.anchorId}"`);
    });
    if (found >= 0) anchorIdx = found;
  }

  const start = Math.max(0, anchorIdx - win);
  const end = Math.min(allRows.length, anchorIdx + win + 1);
  return allRows.slice(start, end).map((r, offset) => {
    const type = String(r.type);
    let summary = type;
    try {
      const p = JSON.parse(String(r.payload_json ?? '{}')) as Record<string, unknown>;
      if (type === 'memory.session' && p.session && typeof p.session === 'object') {
        summary = String((p.session as { summary?: string }).summary ?? type);
      } else if (type === 'memory.lesson' && p.lesson && typeof p.lesson === 'object') {
        summary = String((p.lesson as { rule?: string }).rule ?? type);
      } else if (type === 'memory.state') {
        summary = `${String(p.topicKey ?? '')} = ${String(p.value ?? '')}`;
      } else if (type === 'task.created') {
        summary = `Created ${String(p.title ?? '')}`;
      } else if (type === 'task.verdict' && p.verdict && typeof p.verdict === 'object') {
        const v = p.verdict as { kind?: string; decision?: string; summary?: string };
        summary = `${v.kind ?? 'verdict'} ${v.decision ?? ''}${v.summary ? `: ${v.summary}` : ''}`;
      } else if (type === 'task.gated' && p.report && typeof p.report === 'object') {
        const rep = p.report as { passed?: boolean; issues?: unknown[] };
        summary = `gate ${rep.passed ? 'PASS' : 'FAIL'} (${Array.isArray(rep.issues) ? rep.issues.length : 0} issues)`;
      }
    } catch {
      // keep type
    }
    return {
      eventId: String(r.event_id),
      ts: String(r.ts),
      type,
      taskId: r.task_id ? String(r.task_id) : null,
      actor: String(r.actor),
      summary: summary.slice(0, 140),
      isAnchor: start + offset === anchorIdx,
    };
  });
}

/**
 * Layer 3 of Progressive Disclosure (Search -> Timeline -> Get):
 * Fetches complete structured observation details ONLY for the explicitly chosen ID.
 */
export function getMemoryDetail(
  db: DatabaseSync,
  paths: RepoPaths,
  id: string,
): Record<string, unknown> | null {
  if (id.startsWith('ses-')) {
    const r = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      source: 'session',
      id: String(r.id),
      actor: String(r.actor),
      branch: String(r.branch),
      taskId: r.task_id ? String(r.task_id) : null,
      topicKey: r.topic_key ? String(r.topic_key) : null,
      summary: String(r.summary),
      decisions: JSON.parse(String(r.decisions_json ?? '[]')),
      openLoops: JSON.parse(String(r.open_loops_json ?? '[]')),
      nextStep: String(r.next_step ?? ''),
      createdAt: String(r.created_at),
      supersededBy: r.superseded_by ? String(r.superseded_by) : null,
    };
  }

  if (id.startsWith('lsn-')) {
    const r = db.prepare('SELECT * FROM lessons WHERE id = ?').get(id) as
      Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      source: 'lesson',
      id: String(r.id),
      topicKey: r.topic_key ? String(r.topic_key) : null,
      pathGlobs: JSON.parse(String(r.path_globs_json ?? '[]')),
      errorFingerprint: r.error_fingerprint ? String(r.error_fingerprint) : null,
      trigger: String(r.trigger_text),
      rule: String(r.rule_text),
      fixPattern: String(r.fix_pattern ?? ''),
      hitCount: Number(r.hit_count ?? 0),
      lastHitAt: r.last_hit_at ? String(r.last_hit_at) : null,
      createdAt: String(r.created_at),
    };
  }

  if (id.startsWith('evt_')) {
    const r = db.prepare('SELECT * FROM events WHERE event_id = ?').get(id) as
      Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      source: 'event',
      eventId: String(r.event_id),
      ts: String(r.ts),
      type: String(r.type),
      taskId: r.task_id ? String(r.task_id) : null,
      actor: String(r.actor),
      payload: JSON.parse(String(r.payload_json ?? '{}')),
    };
  }

  // Try state fact (with bi-temporal history!)
  const factKey = id.startsWith('state:') ? id.slice(6) : id;
  const factRow = db.prepare('SELECT * FROM memory_state WHERE topic_key = ?').get(factKey) as
    Record<string, unknown> | undefined;
  if (factRow) {
    return {
      source: 'state',
      topicKey: String(factRow.topic_key),
      value: String(factRow.value),
      actor: String(factRow.actor),
      validFrom: String(factRow.valid_from || factRow.updated_at),
      history: getStateFactHistory(db, factKey),
    };
  }

  // Try living spec file
  const specRel = id.startsWith('spec:') ? id.slice(5) : id;
  const abs = path.resolve(paths.worktreeRoot, specRel);
  if (
    abs.startsWith(path.resolve(paths.worktreeRoot)) &&
    fs.existsSync(abs) &&
    fs.statSync(abs).isFile()
  ) {
    return {
      source: 'spec',
      relPath: specRel,
      content: fs.readFileSync(abs, 'utf8'),
    };
  }

  return null;
}

/**
 * Passive zero-token AutoDream trigger (inspired by Claude Code AutoDream):
 * Automatically runs `compactMemory` during SessionStart when >=5 new sessions
 * or >200 stream lines accumulated since last consolidation.
 */
export function maybeRunAutoDream(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: { minNewSessions?: number; minStreamLines?: number } = {},
): CompactMemoryReport | null {
  const minSessions = opts.minNewSessions ?? 5;
  const minLines = opts.minStreamLines ?? 200;

  const totalSessionsRow = db.prepare('SELECT COUNT(*) AS cnt FROM sessions').get() as {
    cnt: number;
  };
  const lastSessions = Number.parseInt(getMeta(db, 'last_dream_sessions') ?? '0', 10);
  const newSessions = Math.max(0, totalSessionsRow.cnt - lastSessions);

  let streamLines = 0;
  if (config.syncMode === 'git' && fs.existsSync(paths.streamPath)) {
    const size = fs.statSync(paths.streamPath).size;
    if (size > minLines * 100) {
      streamLines = fs
        .readFileSync(paths.streamPath, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0).length;
    }
  }

  if (newSessions < minSessions && streamLines < minLines) {
    return null;
  }

  const report = compactMemory(db, paths, config);
  const afterRow = db.prepare('SELECT COUNT(*) AS cnt FROM sessions').get() as { cnt: number };
  setMeta(db, 'last_dream_at', nowIso());
  setMeta(db, 'last_dream_sessions', String(afterRow.cnt));
  return report;
}

/**
 * Renders a concise, human-readable Markdown digest (inspired by Claude Code MEMORY.md & pi-memory)
 * directly from SQLite projections on demand—zero conflict-prone index files committed to Git.
 */
export function renderMemoryDigestMarkdown(
  db: DatabaseSync,
  paths: RepoPaths,
  opts: { maxFacts?: number; maxLessons?: number; maxSessions?: number } = {},
): string {
  const facts = listStateFacts(db, opts.maxFacts ?? 15);
  const lessonsRows = db
    .prepare(
      'SELECT * FROM lessons WHERE superseded_by IS NULL ORDER BY hit_count DESC, created_at DESC LIMIT ?',
    )
    .all(opts.maxLessons ?? 15) as Array<Record<string, unknown>>;
  const sessions = recallRecentSessions(db, { limit: opts.maxSessions ?? 5 });
  const specs = checkStaleSpecs(db, paths);

  const lines: string[] = [
    `# Lattice Memory Digest (${path.basename(paths.mainRepoRoot)})`,
    '',
    '## Pinned Facts (Current Truth)',
  ];
  if (facts.length === 0) {
    lines.push('- *(none)*');
  } else {
    for (const f of facts) {
      lines.push(
        `- **${f.topicKey}**: ${f.value} *(since ${f.validFrom.slice(0, 10)}, @${f.actor})*`,
      );
    }
  }

  lines.push('', '## Active Pitfall Vaccines');
  if (lessonsRows.length === 0) {
    lines.push('- *(none)*');
  } else {
    for (const r of lessonsRows) {
      const globs = (JSON.parse(String(r.path_globs_json ?? '["**/*"]')) as string[]).join(', ');
      const fix = String(r.fix_pattern ?? '');
      lines.push(
        `- \`${String(r.id)}\` [${globs}] (hits: ${Number(r.hit_count ?? 0)}): ${String(r.rule_text)}${fix ? ` -> ${fix}` : ''}`,
      );
    }
  }

  lines.push('', '## Recent Session Breakpoints');
  if (sessions.length === 0) {
    lines.push('- *(none)*');
  } else {
    for (const s of sessions) {
      const decPart =
        s.decisions.length > 0 ? ` | Decisions: ${s.decisions.slice(0, 3).join('; ')}` : '';
      lines.push(
        `- \`${s.id}\` (${s.branch || 'main'}, @${s.actor}): ${s.summary}${decPart}${s.nextStep ? ` | Next: ${s.nextStep}` : ''}`,
      );
    }
  }

  lines.push('', '## Living Specs Health');
  if (specs.length === 0) {
    lines.push('- *(none)*');
  } else {
    for (const sp of specs) {
      lines.push(
        `- ${sp.stale ? '⚠️ STALE' : '✅ FRESH'} \`${sp.domain}\` (${sp.relPath}, +${sp.commitsSinceVerified}/${sp.threshold} commits)`,
      );
    }
  }

  return lines.join('\n') + '\n';
}

export interface CompactMemoryReport {
  supersededSessionsPruned: number;
  zombieLessonsArchived: number;
  staleSpecsFound: number;
  streamEventsBefore: number;
  streamEventsAfter: number;
}

/**
 * Zero-token AutoDream consolidation (directly addresses Trellis #371):
 * - Prunes superseded sessions & completed task noise
 * - Flags/archives 0-hit lessons whose target paths no longer exist in repo
 * - Rewrites stream.jsonl cleanly so git storage never bloats linearly
 */
export function compactMemory(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
): CompactMemoryReport {
  const supersededSessions = db
    .prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE superseded_by IS NOT NULL')
    .get() as { cnt: number };

  // Find lessons with 0 hits whose explicit non-wildcard file targets no longer exist
  const zeroHitLessons = db
    .prepare(
      'SELECT id, path_globs_json FROM lessons WHERE superseded_by IS NULL AND hit_count = 0',
    )
    .all() as Array<{ id: string; path_globs_json: string }>;

  let zombieLessonsArchived = 0;
  for (const l of zeroHitLessons) {
    const globs = JSON.parse(l.path_globs_json) as string[];
    const concretePaths = globs.filter((g) => !g.includes('*') && !g.startsWith('!'));
    if (concretePaths.length > 0) {
      const anyExists = concretePaths.some((p) => fs.existsSync(path.join(paths.worktreeRoot, p)));
      if (!anyExists) {
        db.prepare('UPDATE lessons SET superseded_by = ? WHERE id = ?').run(
          'compacted-missing-path',
          l.id,
        );
        zombieLessonsArchived += 1;
      }
    }
  }

  db.prepare('DELETE FROM sessions WHERE superseded_by IS NOT NULL').run();
  db.prepare('DELETE FROM sessions_fts WHERE id NOT IN (SELECT id FROM sessions)').run();

  const staleSpecs = checkStaleSpecs(db, paths).filter((s) => s.stale);

  let streamBefore = 0;
  let streamAfter = 0;
  if (config.syncMode === 'git' && fs.existsSync(paths.streamPath)) {
    withFileLock(getStreamLockPath(paths.streamPath), () => {
      // Sync any events appended concurrently before rewriting stream.jsonl
      syncLocked(db, paths.streamPath);

      const rawLines = fs
        .readFileSync(paths.streamPath, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
      streamBefore = rawLines.length;

      const liveSessionIds = new Set(
        (
          db.prepare('SELECT id FROM sessions WHERE superseded_by IS NULL').all() as Array<{
            id: string;
          }>
        ).map((r) => r.id),
      );
      const liveLessonIds = new Set(
        (
          db.prepare('SELECT id FROM lessons WHERE superseded_by IS NULL').all() as Array<{
            id: string;
          }>
        ).map((r) => r.id),
      );

      const kept: string[] = [];
      for (const line of rawLines) {
        try {
          const evt = JSON.parse(line) as { type?: string; payload?: Record<string, unknown> };
          if (evt.type === 'memory.session') {
            const sid = (evt.payload?.session as { id?: string } | undefined)?.id;
            if (sid && !liveSessionIds.has(sid)) continue;
          }
          if (evt.type === 'memory.lesson') {
            const lid = (evt.payload?.lesson as { id?: string } | undefined)?.id;
            if (lid && !liveLessonIds.has(lid)) continue;
          }
          kept.push(line);
        } catch {
          // Drop corrupted lines
        }
      }
      streamAfter = kept.length;
      const tmp = `${paths.streamPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, kept.length > 0 ? kept.join('\n') + '\n' : '', 'utf8');
      fs.renameSync(tmp, paths.streamPath);
      recordStreamSyncMeta(db, paths.streamPath);
    });
  }

  return {
    supersededSessionsPruned: supersededSessions.cnt,
    zombieLessonsArchived,
    staleSpecsFound: staleSpecs.length,
    streamEventsBefore: streamBefore,
    streamEventsAfter: streamAfter,
  };
}

const LlmDreamOutputSchema = z.object({
  newFacts: z
    .array(z.object({ topicKey: z.string().min(1), value: z.string().min(1) }))
    .default([]),
  mergeLessons: z
    .array(
      z.object({
        trigger: z.string().min(1),
        rule: z.string().min(1),
        fixPattern: z.string().optional(),
        pathGlobs: z.array(z.string()).optional(),
        supersedesIds: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  deprecateSessionIds: z.array(z.string()).default([]),
});

export interface LlmAutoDreamReport {
  compact: CompactMemoryReport;
  factsUpserted: number;
  lessonsSynthesized: number;
  sessionsDeprecated: number;
  skippedReason?: string;
}

/**
 * Optional LLM-assisted AutoDream consolidation (`lt mem compact --llm`):
 * Feeds recent active sessions, lessons, and facts to an opt-in shell command (`config.memory.dreamCommand`
 * or `commandOverride`), validates strict JSON output via Zod, applies idempotently, and compacts stream.
 * Default `compactMemory` remains 100% zero-token and offline.
 */
export function runLlmAutoDream(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: { actor?: string; commandOverride?: string; timeoutSec?: number } = {},
): LlmAutoDreamReport {
  const cmd = opts.commandOverride?.trim() || config.memory?.dreamCommand?.trim();
  const actor = opts.actor ?? 'lattice-dream';
  if (!cmd) {
    return {
      compact: compactMemory(db, paths, config),
      factsUpserted: 0,
      lessonsSynthesized: 0,
      sessionsDeprecated: 0,
      skippedReason:
        'No dreamCommand configured (set memory.dreamCommand in .lattice/lattice.yaml or pass --cmd). Ran zero-token compactMemory.',
    };
  }

  const sessions = recallRecentSessions(db, { limit: 15 });
  const facts = listStateFacts(db, 20);
  const lessons = db
    .prepare(
      'SELECT id, trigger_text, rule_text, fix_pattern, hit_count FROM lessons WHERE superseded_by IS NULL ORDER BY hit_count DESC, created_at DESC LIMIT 25',
    )
    .all() as Array<Record<string, unknown>>;

  const prompt = [
    '[Lattice AutoDream Consolidation]',
    'Consolidate duplicate/fragmented sessions and lessons into crisp durable facts and merged pitfall lessons.',
    'Respond ONLY with valid JSON matching: {"newFacts":[{"topicKey":"...","value":"..."}],"mergeLessons":[{"trigger":"...","rule":"...","fixPattern":"...","supersedesIds":["lsn-..."]}],"deprecateSessionIds":["ses-..."]}',
    `Facts: ${JSON.stringify(facts.map((f) => ({ k: f.topicKey, v: f.value })))}`,
    `Sessions: ${JSON.stringify(sessions.map((s) => ({ id: s.id, summary: s.summary, decisions: s.decisions })))}`,
    `Lessons: ${JSON.stringify(lessons)}`,
  ].join('\n');

  const res = spawnSync(cmd, {
    cwd: paths.worktreeRoot,
    shell: true,
    input: prompt,
    encoding: 'utf8',
    timeout: (opts.timeoutSec ?? 60) * 1000,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, LATTICE_DREAM_PROMPT: prompt },
  });

  if (res.status !== 0) {
    return {
      compact: compactMemory(db, paths, config),
      factsUpserted: 0,
      lessonsSynthesized: 0,
      sessionsDeprecated: 0,
      skippedReason: `dreamCommand exited ${res.status ?? 'timeout'}; fell back to zero-token compactMemory.`,
    };
  }

  const rawOut = `${res.stdout ?? ''}`.trim();
  const fenced = rawOut.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced?.[1] ?? rawOut).trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return {
      compact: compactMemory(db, paths, config),
      factsUpserted: 0,
      lessonsSynthesized: 0,
      sessionsDeprecated: 0,
      skippedReason: 'dreamCommand did not emit valid JSON; fell back to zero-token compactMemory.',
    };
  }

  let rawParsedJson: unknown;
  try {
    rawParsedJson = JSON.parse(body.slice(start, end + 1));
  } catch (err) {
    return {
      compact: compactMemory(db, paths, config),
      factsUpserted: 0,
      lessonsSynthesized: 0,
      sessionsDeprecated: 0,
      skippedReason: `dreamCommand emitted malformed JSON (${err instanceof Error ? err.message : String(err)}); fell back to zero-token compactMemory.`,
    };
  }

  const parsed = LlmDreamOutputSchema.safeParse(rawParsedJson);
  if (!parsed.success) {
    return {
      compact: compactMemory(db, paths, config),
      factsUpserted: 0,
      lessonsSynthesized: 0,
      sessionsDeprecated: 0,
      skippedReason: `dreamCommand JSON schema mismatch: ${parsed.error.message}`,
    };
  }

  let factsUpserted = 0;
  for (const f of parsed.data.newFacts) {
    saveStateFact(db, paths, config, f.topicKey, f.value, actor);
    factsUpserted += 1;
  }

  let lessonsSynthesized = 0;
  for (const l of parsed.data.mergeLessons) {
    const created = saveLesson(db, paths, config, {
      actor,
      trigger: l.trigger,
      rule: l.rule,
      fixPattern: l.fixPattern,
      pathGlobs: l.pathGlobs,
    });
    lessonsSynthesized += 1;
    for (const oldId of l.supersedesIds) {
      if (oldId && oldId !== created.id) {
        appendEvent(db, paths.streamPath, config.syncMode, {
          type: 'memory.superseded',
          actor,
          payload: { targetType: 'lesson', id: oldId, by: created.id },
        });
      }
    }
  }

  let sessionsDeprecated = 0;
  for (const sid of parsed.data.deprecateSessionIds) {
    if (!sid) continue;
    appendEvent(db, paths.streamPath, config.syncMode, {
      type: 'memory.superseded',
      actor,
      payload: { targetType: 'session', id: sid, by: 'llm-autodream' },
    });
    sessionsDeprecated += 1;
  }

  const compact = compactMemory(db, paths, config);
  return {
    compact,
    factsUpserted,
    lessonsSynthesized,
    sessionsDeprecated,
  };
}
