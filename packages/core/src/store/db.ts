import { recoverSpecs } from './spec-batch.js';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 7;

const DDL = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS event_outbox (event_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  task_id TEXT,
  actor TEXT NOT NULL,
  role TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts, event_id);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  rigor TEXT NOT NULL,
  status TEXT NOT NULL,
  domain TEXT,
  branch TEXT,
  worktree_path TEXT,
  base_sha TEXT,
  head_sha TEXT,
  spec_path TEXT,
  spec_hash TEXT,
  allow_globs_json TEXT NOT NULL DEFAULT '[]',
  deny_globs_json TEXT NOT NULL DEFAULT '[]',
  strict_boundary INTEGER NOT NULL DEFAULT 0,
  allow_rules_json TEXT NOT NULL DEFAULT '[]',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  steps_json TEXT NOT NULL DEFAULT '[]',
  acs_json TEXT NOT NULL DEFAULT '[]',
  context_json TEXT NOT NULL DEFAULT '{}',
  assignee TEXT,
  assignee_model TEXT,
  claim_expires_at TEXT,
  last_heartbeat_at TEXT,
  last_implementer TEXT,
  last_implementer_model TEXT,
  reject_count INTEGER NOT NULL DEFAULT 0,
  direct_push INTEGER NOT NULL DEFAULT 0,
  last_gate_sha TEXT,
  last_gate_passed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS task_status_time ON tasks(status, updated_at DESC);
CREATE TABLE IF NOT EXISTS gates (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  head_sha TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  passed INTEGER NOT NULL,
  report_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gates_task ON gates(task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS verdicts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  decision TEXT NOT NULL,
  actor TEXT NOT NULL,
  role TEXT NOT NULL,
  model_family TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  round INTEGER NOT NULL,
  summary TEXT NOT NULL,
  findings_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verdicts_task ON verdicts(task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  branch TEXT NOT NULL,
  task_id TEXT,
  topic_key TEXT,
  summary TEXT NOT NULL,
  decisions_json TEXT NOT NULL DEFAULT '[]',
  open_loops_json TEXT NOT NULL DEFAULT '[]',
  next_step TEXT NOT NULL DEFAULT '',
  superseded_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_lookup ON sessions(actor, branch, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_topic ON sessions(topic_key);

CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
  id UNINDEXED,
  actor,
  branch,
  topic_key,
  summary,
  decisions,
  open_loops,
  next_step
);

CREATE TABLE IF NOT EXISTS memory_state (
  topic_key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  actor TEXT NOT NULL,
  event_id TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_state_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_key TEXT NOT NULL,
  value TEXT NOT NULL,
  actor TEXT NOT NULL,
  event_id TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_until TEXT
);
CREATE INDEX IF NOT EXISTS idx_mem_state_hist_key ON memory_state_history(topic_key, valid_from DESC);

CREATE TABLE IF NOT EXISTS lessons (
  id TEXT PRIMARY KEY,
  topic_key TEXT,
  path_globs_json TEXT NOT NULL DEFAULT '["**/*"]',
  error_fingerprint TEXT,
  trigger_text TEXT NOT NULL,
  rule_text TEXT NOT NULL,
  fix_pattern TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'repo',
  hit_count INTEGER NOT NULL DEFAULT 0,
  last_hit_at TEXT,
  superseded_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lessons_fp ON lessons(error_fingerprint);

CREATE VIRTUAL TABLE IF NOT EXISTS lessons_fts USING fts5(
  id UNINDEXED,
  topic_key,
  trigger_text,
  rule_text,
  fix_pattern
);

CREATE TABLE IF NOT EXISTS specs_index (
  rel_path TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  tracks_json TEXT NOT NULL DEFAULT '[]',
  verified_at_sha TEXT,
  stale_threshold INTEGER NOT NULL DEFAULT 10,
  content_sha TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS specs_fts USING fts5(
  rel_path UNINDEXED,
  domain,
  body
);

CREATE TABLE IF NOT EXISTS repo_files (
  rel_path TEXT PRIMARY KEY,
  mtime_ms REAL NOT NULL,
  size_bytes INTEGER NOT NULL,
  content_sha TEXT NOT NULL,
  lang TEXT NOT NULL,
  imports_json TEXT NOT NULL DEFAULT '[]',
  exports_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS repo_symbols_fts USING fts5(
  rel_path,
  symbol_name,
  kind,
  signature
);

CREATE TABLE IF NOT EXISTS repo_edges (
  from_file TEXT NOT NULL,
  to_file TEXT NOT NULL,
  symbols_json TEXT NOT NULL DEFAULT '[]',
  kind TEXT NOT NULL DEFAULT 'import',
  PRIMARY KEY (from_file, to_file)
);
CREATE INDEX IF NOT EXISTS idx_repo_edges_to ON repo_edges(to_file);

CREATE TABLE IF NOT EXISTS leases (
  resource TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  pid INTEGER,
  reason TEXT NOT NULL DEFAULT '',
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS worktrees (
  path TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  role TEXT NOT NULL,
  branch TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  label TEXT NOT NULL,
  tree_sha TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_task ON checkpoints(task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS log_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  command TEXT NOT NULL,
  exit_code INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  total_lines INTEGER NOT NULL,
  error_fingerprint TEXT,
  tree_sha TEXT,
  digest_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS log_lines_fts USING fts5(
  run_id UNINDEXED,
  line_no UNINDEXED,
  text
);

CREATE TABLE IF NOT EXISTS hook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_name TEXT NOT NULL,
  client TEXT NOT NULL,
  model_family TEXT NOT NULL DEFAULT 'other',
  task_id TEXT,
  decision TEXT NOT NULL,
  rule_id TEXT,
  bypassed INTEGER NOT NULL DEFAULT 0,
  latency_ms REAL NOT NULL,
  saved_bytes INTEGER NOT NULL DEFAULT 0,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runtime_counters (
  scope_key TEXT PRIMARY KEY,
  value_int INTEGER NOT NULL DEFAULT 0,
  value_text TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_telemetry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  actor TEXT NOT NULL,
  target TEXT NOT NULL,
  model_family TEXT NOT NULL DEFAULT 'other',
  phase TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_task ON usage_telemetry(task_id);
CREATE INDEX IF NOT EXISTS idx_usage_model ON usage_telemetry(model_family);

CREATE TABLE IF NOT EXISTS memory_embeddings (
  source TEXT NOT NULL,
  item_id TEXT NOT NULL,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector BLOB NOT NULL,
  content_sha TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (source, item_id)
);
`;

export function openStateDb(dbPath: string): DatabaseSync {
  const existed = fs.existsSync(dbPath);
  if (!existed) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  if (
    existed &&
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get() &&
    getMeta(db, 'schema_version') === String(SCHEMA_VERSION)
  ) {
    try {
      recoverSpecs(db, dbPath);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  db.exec(DDL);
  // Migrate older DBs cleanly (v1/v2 -> v3 additive columns)
  const ensureColumn = (table: string, col: string, ddlSpec: string) => {
    try {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === col)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddlSpec}`);
      }
    } catch (error) {
      throw new Error('Migration failed: ' + table + '.' + col, { cause: error });
    }
  };
  withTransaction(db, () => {
    ensureColumn('usage_telemetry', 'cost_source', "TEXT NOT NULL DEFAULT 'unknown'");
    ensureColumn('events', 'origin_json', 'TEXT');
    ensureColumn('tasks', 'lease_id', 'TEXT');
    ensureColumn('tasks', 'delivery', "TEXT NOT NULL DEFAULT 'implementation'");
    ensureColumn('verdicts', 'verification_source', "TEXT NOT NULL DEFAULT 'legacy'");
    ensureColumn('memory_state', 'valid_from', "TEXT NOT NULL DEFAULT ''");
    ensureColumn('log_runs', 'tree_sha', 'TEXT');
    ensureColumn('hook_events', 'model_family', "TEXT NOT NULL DEFAULT 'other'");
    ensureColumn('tasks', 'claim_expires_at', 'TEXT');
    ensureColumn('tasks', 'last_heartbeat_at', 'TEXT');
    db.exec(`UPDATE tasks SET lease_id=(SELECT event_id FROM events WHERE task_id=tasks.id AND type='task.claimed' ORDER BY rowid DESC LIMIT 1) WHERE assignee IS NOT NULL AND lease_id IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS event_source_seq ON events(json_extract(origin_json,'$.source'),json_extract(origin_json,'$.seq')) WHERE origin_json IS NOT NULL;`);

    db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(
      'schema_version',
      String(SCHEMA_VERSION),
    );
  });
  return db;
}

export function getMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    { value: string } | undefined;
  return row ? row.value : null;
}

export function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(key, value);
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback failure when transaction already aborted
    }
    throw err;
  }
}
