import type { DatabaseSync } from 'node:sqlite';
import type { LatticeConfig, MemoryEmbeddingConfig } from '../schema/index.js';
import { nowIso, sha256, type RepoPaths } from '../util/index.js';
import { searchMemory, type MemorySearchHit } from './engine.js';

export function serializeEmbedding(vec: number[] | Float32Array): Buffer {
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function deserializeEmbedding(buf: Uint8Array): Float32Array {
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}

export function cosineSimilarity(
  a: Float32Array | readonly number[],
  b: Float32Array | readonly number[],
): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

/**
 * Reciprocal Rank Fusion (RRF) combining lexical (FTS5 + CJK + Alias) and semantic vector channels.
 */
export function fuseReciprocalRank(
  lexicalHits: MemorySearchHit[],
  vectorHits: MemorySearchHit[],
  limit = 10,
  k = 60,
): MemorySearchHit[] {
  const byKey = new Map<
    string,
    { hit: MemorySearchHit; score: number; inLexical: boolean; inVector: boolean }
  >();

  lexicalHits.forEach((hit, rank) => {
    const key = `${hit.source}:${hit.id}`;
    const inc = 1 / (k + rank + 1);
    const prev = byKey.get(key);
    if (prev) {
      prev.score += inc;
      prev.inLexical = true;
    } else {
      byKey.set(key, { hit: { ...hit }, score: inc, inLexical: true, inVector: false });
    }
  });

  vectorHits.forEach((hit, rank) => {
    const key = `${hit.source}:${hit.id}`;
    const inc = 1 / (k + rank + 1);
    const prev = byKey.get(key);
    if (prev) {
      prev.score += inc;
      prev.inVector = true;
    } else {
      byKey.set(key, { hit: { ...hit }, score: inc, inLexical: false, inVector: true });
    }
  });

  return [...byKey.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => ({
      ...entry.hit,
      matchMode:
        entry.inLexical && entry.inVector
          ? 'hybrid'
          : entry.inVector
            ? 'vector'
            : entry.hit.matchMode,
      score: Math.round(entry.score * 10000) / 10000,
    }));
}

/**
 * Calls an opt-in local Ollama or OpenAI-compatible embeddings endpoint using Node 22 built-in `fetch`.
 * Strictly fail-open: returns `null` when disabled, offline, or timed out.
 */
export async function embedText(
  text: string,
  cfg: MemoryEmbeddingConfig,
): Promise<Float32Array | null> {
  if (!cfg.enabled || !text.trim() || !cfg.endpoint) return null;
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (cfg.apiKeyEnv) {
      const apiKey = process.env[cfg.apiKeyEnv];
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    }

    const body =
      cfg.provider === 'ollama'
        ? JSON.stringify({ model: cfg.model, prompt: text.slice(0, 4000) })
        : JSON.stringify({ model: cfg.model, input: text.slice(0, 4000) });

    const res = await fetch(cfg.endpoint, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    if (!res.ok) return null;

    const json = (await res.json()) as {
      embedding?: number[];
      data?: Array<{ embedding?: number[] }>;
    };
    const rawVec =
      Array.isArray(json.embedding) && json.embedding.length > 0
        ? json.embedding
        : Array.isArray(json.data?.[0]?.embedding) && json.data[0]!.embedding!.length > 0
          ? json.data[0]!.embedding!
          : null;

    if (!rawVec) return null;
    return Float32Array.from(rawVec);
  } catch {
    return null;
  }
}

interface EmbeddableMemoryItem {
  source: 'session' | 'lesson' | 'state';
  id: string;
  title: string;
  snippet: string;
  text: string;
}

function collectEmbeddableMemoryItems(db: DatabaseSync): EmbeddableMemoryItem[] {
  const items: EmbeddableMemoryItem[] = [];

  const sessions = db
    .prepare(
      'SELECT id, branch, summary, decisions_json, next_step FROM sessions WHERE superseded_by IS NULL ORDER BY created_at DESC LIMIT 200',
    )
    .all() as Array<Record<string, unknown>>;
  for (const s of sessions) {
    const summary = String(s.summary);
    const decisions = (JSON.parse(String(s.decisions_json ?? '[]')) as string[]).join('; ');
    const next = String(s.next_step ?? '');
    items.push({
      source: 'session',
      id: String(s.id),
      title: `session(${String(s.branch || 'main')})`,
      snippet: `${summary}${next ? ` -> Next: ${next}` : ''}`.slice(0, 160),
      text: `${summary} ${decisions} ${next}`.trim(),
    });
  }

  const lessons = db
    .prepare(
      'SELECT id, trigger_text, rule_text, fix_pattern FROM lessons WHERE superseded_by IS NULL ORDER BY hit_count DESC, created_at DESC LIMIT 200',
    )
    .all() as Array<Record<string, unknown>>;
  for (const l of lessons) {
    const trigger = String(l.trigger_text);
    const rule = String(l.rule_text);
    const fix = String(l.fix_pattern ?? '');
    items.push({
      source: 'lesson',
      id: String(l.id),
      title: trigger,
      snippet: `${rule}${fix ? ` | Fix: ${fix}` : ''}`.slice(0, 160),
      text: `${trigger} ${rule} ${fix}`.trim(),
    });
  }

  const facts = db
    .prepare('SELECT topic_key, value FROM memory_state ORDER BY updated_at DESC LIMIT 200')
    .all() as Array<{ topic_key: string; value: string }>;
  for (const f of facts) {
    items.push({
      source: 'state',
      id: f.topic_key,
      title: `state:${f.topic_key}`,
      snippet: f.value.slice(0, 160),
      text: `${f.topic_key}: ${f.value}`,
    });
  }

  return items;
}

export async function syncMemoryEmbeddings(
  db: DatabaseSync,
  config: LatticeConfig,
): Promise<{ embedded: number; skipped: number }> {
  const embCfg = config.memory?.embedding;
  if (!embCfg?.enabled) return { embedded: 0, skipped: 0 };

  const items = collectEmbeddableMemoryItems(db);
  const existingRows = db
    .prepare('SELECT source, item_id, model, content_sha FROM memory_embeddings')
    .all() as Array<{ source: string; item_id: string; model: string; content_sha: string }>;
  const existingMap = new Map(
    existingRows.map((r) => [`${r.source}:${r.item_id}`, { model: r.model, sha: r.content_sha }]),
  );

  const upsert = db.prepare(
    `INSERT OR REPLACE INTO memory_embeddings(
      source, item_id, model, dims, vector, content_sha, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  let embedded = 0;
  let skipped = 0;

  for (const item of items) {
    const contentSha = sha256(item.text);
    const prev = existingMap.get(`${item.source}:${item.id}`);
    if (prev && prev.model === embCfg.model && prev.sha === contentSha) {
      skipped += 1;
      continue;
    }
    const vec = await embedText(item.text, embCfg);
    if (!vec) {
      // Endpoint unreachable — bail out early without blocking search
      break;
    }
    upsert.run(
      item.source,
      item.id,
      embCfg.model,
      vec.length,
      serializeEmbedding(vec),
      contentSha,
      nowIso(),
    );
    embedded += 1;
  }

  return { embedded, skipped };
}

/**
 * Hybrid semantic + lexical memory search:
 * - Always runs fast synchronous FTS5 + CJK + Bilingual Alias search.
 * - When `config.memory.embedding.enabled` is true, incrementally embeds memory items,
 *   computes pure-JS Float32Array cosine similarity, and fuses rankings via RRF (k=60).
 * - Automatically fails open to lexical search when disabled or offline.
 */
export async function searchMemoryHybrid(
  db: DatabaseSync,
  paths: RepoPaths,
  query: string,
  limit = 10,
  config?: LatticeConfig,
): Promise<MemorySearchHit[]> {
  const lexical = searchMemory(db, paths, query, Math.max(limit * 2, 20), config);
  const embCfg = config?.memory?.embedding;
  if (!embCfg?.enabled || !query.trim()) {
    return lexical.slice(0, limit);
  }

  try {
    await syncMemoryEmbeddings(db, config!);
    const qVec = await embedText(query, embCfg);
    if (!qVec) return lexical.slice(0, limit);

    const itemMap = new Map(
      collectEmbeddableMemoryItems(db).map((i) => [`${i.source}:${i.id}`, i]),
    );
    const vecRows = db
      .prepare('SELECT source, item_id, vector FROM memory_embeddings WHERE model = ?')
      .all(embCfg.model) as Array<{ source: string; item_id: string; vector: Uint8Array }>;

    const scored: Array<{ hit: MemorySearchHit; sim: number }> = [];
    for (const row of vecRows) {
      const key = `${row.source}:${row.item_id}`;
      const item = itemMap.get(key);
      if (!item || !row.vector) continue;
      const vec = deserializeEmbedding(row.vector);
      const sim = cosineSimilarity(qVec, vec);
      if (sim >= 0.2) {
        scored.push({
          sim,
          hit: {
            source: item.source,
            id: item.id,
            title: item.title,
            snippet: item.snippet,
            matchMode: 'vector',
            score: Math.round(sim * 10000) / 10000,
          },
        });
      }
    }

    if (scored.length === 0) return lexical.slice(0, limit);
    scored.sort((a, b) => b.sim - a.sim);
    const vectorHits = scored.slice(0, Math.max(limit * 2, 20)).map((s) => s.hit);
    return fuseReciprocalRank(lexical, vectorHits, limit);
  } catch {
    return lexical.slice(0, limit);
  }
}
