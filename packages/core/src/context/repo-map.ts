import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { normalizeRelPath, nowIso, sha256 } from '../util/index.js';

export interface ExtractedSymbol {
  name: string;
  kind: 'function' | 'class' | 'interface' | 'type' | 'const' | 'method' | 'struct' | 'enum';
  line: number;
  signature: string;
}

export interface ExtractedImport {
  specifier: string;
  symbols: string[];
  kind: 'import' | 'reexport';
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '.lattice',
  'target',
  '__pycache__',
  '.venv',
  'venv',
]);

const EXT_LANG: Record<string, string> = {
  '.ts': 'ts',
  '.tsx': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.js': 'js',
  '.jsx': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.py': 'py',
  '.go': 'go',
  '.rs': 'rs',
};

function parseTsClauseSymbols(clause: string): string[] {
  const cleaned = clause.replace(/\btype\s+/g, '').trim();
  if (!cleaned) return ['*'];
  if (cleaned === '*' || /^\*\s+as\s+/i.test(cleaned)) return ['*'];
  const symbols: string[] = [];
  const braceMatch = cleaned.match(/\{([\s\S]*?)\}/);
  if (braceMatch?.[1]) {
    for (const part of braceMatch[1].split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      // "foo as bar" -> original exported name is "foo"
      const orig = trimmed.split(/\s+as\s+/i)[0]?.trim();
      if (orig) symbols.push(orig);
    }
  }
  const beforeBrace = cleaned
    .replace(/\{[\s\S]*?\}/, '')
    .replace(/,/g, '')
    .trim();
  if (beforeBrace && !beforeBrace.startsWith('*')) {
    symbols.push('default');
  }
  return symbols.length > 0 ? [...new Set(symbols)] : ['*'];
}

export function extractDetailedImports(content: string, lang: string): ExtractedImport[] {
  const results: ExtractedImport[] = [];
  if (lang === 'ts' || lang === 'js') {
    const fromRe = /(?:^|\n)\s*(import|export)\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = fromRe.exec(content)) !== null) {
      const kw = m[1] === 'export' ? 'reexport' : 'import';
      const clause = m[2] ?? '';
      const specifier = m[3] ?? '';
      if (!specifier) continue;
      results.push({
        specifier,
        symbols: parseTsClauseSymbols(clause),
        kind: kw,
      });
    }
    const bareRe = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
    while ((m = bareRe.exec(content)) !== null) {
      if (m[1]) results.push({ specifier: m[1], symbols: ['*'], kind: 'import' });
    }
  } else if (lang === 'py') {
    const fromRe = /(?:^|\n)\s*from\s+(\.{0,3}[\w.]*)\s+import\s+([^\n#]+)/g;
    let m: RegExpExecArray | null;
    while ((m = fromRe.exec(content)) !== null) {
      const mod = (m[1] ?? '').trim();
      const rawSyms = (m[2] ?? '').replace(/[()]/g, '');
      const syms = rawSyms
        .split(',')
        .map(
          (s) =>
            s
              .trim()
              .split(/\s+as\s+/i)[0]
              ?.trim() ?? '',
        )
        .filter(Boolean);
      if (mod) {
        results.push({ specifier: mod, symbols: syms.length > 0 ? syms : ['*'], kind: 'import' });
      }
    }
    const impRe = /(?:^|\n)\s*import\s+([\w.]+)/g;
    while ((m = impRe.exec(content)) !== null) {
      if (m[1]) results.push({ specifier: m[1], symbols: ['*'], kind: 'import' });
    }
  }

  // Merge duplicate edges to the same specifier
  const merged = new Map<string, ExtractedImport>();
  for (const item of results) {
    const prev = merged.get(item.specifier);
    if (!prev) {
      merged.set(item.specifier, { ...item, symbols: [...item.symbols] });
    } else {
      prev.symbols = [...new Set([...prev.symbols, ...item.symbols])];
      if (item.kind === 'reexport') prev.kind = 'reexport';
    }
  }
  return [...merged.values()];
}

export function resolveImportTargetFile(
  repoRoot: string,
  fromRelPath: string,
  specifier: string,
  lang: string,
): string | null {
  if (lang === 'ts' || lang === 'js') {
    if (!specifier.startsWith('.')) return null;
    const dir = path.posix.dirname(normalizeRelPath(fromRelPath));
    const joined = normalizeRelPath(path.posix.join(dir, specifier));
    const stripped = joined.replace(/\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i, '');
    const candidates = [
      joined,
      `${stripped}.ts`,
      `${stripped}.tsx`,
      `${stripped}.mts`,
      `${stripped}.js`,
      `${stripped}.jsx`,
      `${stripped}.mjs`,
      `${stripped}/index.ts`,
      `${stripped}/index.tsx`,
      `${stripped}/index.js`,
    ];
    for (const rel of candidates) {
      if (rel.startsWith('..')) continue;
      const abs = path.join(repoRoot, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        return normalizeRelPath(rel);
      }
    }
    return null;
  }

  if (lang === 'py') {
    const dir = path.posix.dirname(normalizeRelPath(fromRelPath));
    const dotPrefix = specifier.match(/^(\.+)(.*)$/);
    let baseDir = '';
    let modPart = specifier;
    if (dotPrefix) {
      const dots = dotPrefix[1]!.length;
      modPart = dotPrefix[2] ?? '';
      let cur = dir;
      for (let i = 1; i < dots; i++) cur = path.posix.dirname(cur);
      baseDir = cur === '.' ? '' : cur;
    }
    const relMod = modPart.replace(/\./g, '/');
    const joined = normalizeRelPath(baseDir ? path.posix.join(baseDir, relMod) : relMod);
    for (const rel of [`${joined}.py`, `${joined}/__init__.py`]) {
      if (!rel || rel.startsWith('..')) continue;
      const abs = path.join(repoRoot, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        return normalizeRelPath(rel);
      }
    }
  }
  return null;
}

export function extractSymbolsFromSource(
  content: string,
  lang: string,
): {
  exports: ExtractedSymbol[];
  imports: string[];
} {
  const exports: ExtractedSymbol[] = [];
  const imports: string[] = [];
  const lines = content.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? '';
    const lineNo = idx + 1;

    if (lang === 'ts' || lang === 'js') {
      const imp = line.match(
        /^\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?from\s+)?['"]([^'"]+)['"]/,
      );
      if (imp?.[1]) imports.push(imp[1]);

      const fnM = line.match(
        /^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/,
      );
      if (fnM?.[1]) {
        exports.push({
          name: fnM[1],
          kind: 'function',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
        continue;
      }
      const clsM = line.match(
        /^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/,
      );
      if (clsM?.[1]) {
        exports.push({
          name: clsM[1],
          kind: 'class',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
        continue;
      }
      const intfM = line.match(/^\s*export\s+interface\s+([A-Za-z0-9_$]+)/);
      if (intfM?.[1]) {
        exports.push({
          name: intfM[1],
          kind: 'interface',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
        continue;
      }
      const typeM = line.match(/^\s*export\s+type\s+([A-Za-z0-9_$]+)/);
      if (typeM?.[1]) {
        exports.push({
          name: typeM[1],
          kind: 'type',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
        continue;
      }
      const enumM = line.match(/^\s*export\s+(?:const\s+)?enum\s+([A-Za-z0-9_$]+)/);
      if (enumM?.[1]) {
        exports.push({
          name: enumM[1],
          kind: 'enum',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
        continue;
      }
      const constM = line.match(/^\s*export\s+(?:const|let)\s+([A-Za-z0-9_$]+)/);
      if (constM?.[1]) {
        exports.push({
          name: constM[1],
          kind: 'const',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
        continue;
      }
    } else if (lang === 'py') {
      const imp = line.match(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/);
      if (imp?.[1] || imp?.[2]) imports.push((imp[1] ?? imp[2])!);
      const defM = line.match(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
      if (defM?.[1] && !defM[1].startsWith('_')) {
        exports.push({
          name: defM[1],
          kind: 'function',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
      }
      const clsM = line.match(/^class\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (clsM?.[1] && !clsM[1].startsWith('_')) {
        exports.push({
          name: clsM[1],
          kind: 'class',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
      }
    } else if (lang === 'go') {
      const fnM = line.match(/^func\s+(?:\([^)]+\)\s+)?([A-Z][A-Za-z0-9_]*)\s*\(/);
      if (fnM?.[1]) {
        exports.push({
          name: fnM[1],
          kind: 'function',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
      }
      const typeM = line.match(/^type\s+([A-Z][A-Za-z0-9_]*)\s+(struct|interface)/);
      if (typeM?.[1]) {
        exports.push({
          name: typeM[1],
          kind: typeM[2] === 'interface' ? 'interface' : 'struct',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
      }
    } else if (lang === 'rs') {
      const fnM = line.match(/^\s*pub(?:\([^)]+\))?\s+(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (fnM?.[1]) {
        exports.push({
          name: fnM[1],
          kind: 'function',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
      }
      const stM = line.match(
        /^\s*pub(?:\([^)]+\))?\s+(struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/,
      );
      if (stM?.[2]) {
        exports.push({
          name: stM[2],
          kind: stM[1] === 'enum' ? 'enum' : stM[1] === 'trait' ? 'interface' : 'struct',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
      }
    }
  }

  return { exports, imports: [...new Set(imports)] };
}

export function indexSingleRepoFile(db: DatabaseSync, repoRoot: string, relPath: string): boolean {
  const norm = normalizeRelPath(relPath);
  const abs = path.join(repoRoot, norm);
  const ext = path.extname(norm).toLowerCase();
  const lang = EXT_LANG[ext];
  if (!lang || !fs.existsSync(abs)) {
    db.prepare('DELETE FROM repo_files WHERE rel_path = ?').run(norm);
    db.prepare('DELETE FROM repo_symbols_fts WHERE rel_path = ?').run(norm);
    db.prepare('DELETE FROM repo_edges WHERE from_file = ? OR to_file = ?').run(norm, norm);
    return false;
  }

  const st = fs.statSync(abs);
  if (!st.isFile() || st.size > 512 * 1024) return false;

  const prev = db
    .prepare('SELECT mtime_ms, size_bytes FROM repo_files WHERE rel_path = ?')
    .get(norm) as { mtime_ms: number; size_bytes: number } | undefined;
  if (prev && prev.mtime_ms === st.mtimeMs && prev.size_bytes === st.size) {
    return false;
  }

  const content = fs.readFileSync(abs, 'utf8');
  const hash = sha256(content);
  const { exports, imports } = extractSymbolsFromSource(content, lang);
  const detailedImports = extractDetailedImports(content, lang);

  db.prepare(
    `INSERT OR REPLACE INTO repo_files(
      rel_path, mtime_ms, size_bytes, content_sha, lang, imports_json, exports_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    norm,
    st.mtimeMs,
    st.size,
    hash,
    lang,
    JSON.stringify(imports),
    JSON.stringify(exports),
    nowIso(),
  );

  db.prepare('DELETE FROM repo_symbols_fts WHERE rel_path = ?').run(norm);
  const insertSym = db.prepare(
    'INSERT INTO repo_symbols_fts(rel_path, symbol_name, kind, signature) VALUES (?, ?, ?, ?)',
  );
  for (const sym of exports) {
    insertSym.run(norm, sym.name, sym.kind, sym.signature);
  }

  db.prepare('DELETE FROM repo_edges WHERE from_file = ?').run(norm);
  const insertEdge = db.prepare(
    `INSERT OR REPLACE INTO repo_edges(from_file, to_file, symbols_json, kind)
     VALUES (?, ?, ?, ?)`,
  );
  for (const imp of detailedImports) {
    const target = resolveImportTargetFile(repoRoot, norm, imp.specifier, lang);
    if (target && target !== norm) {
      insertEdge.run(norm, target, JSON.stringify(imp.symbols), imp.kind);
    }
  }
  return true;
}

/**
 * Ensures `repo_edges` is populated even on databases migrated from SCHEMA_VERSION <= 2.
 */
export function ensureRepoEdgesPopulated(db: DatabaseSync, repoRoot: string): void {
  const edgeCnt = (db.prepare('SELECT COUNT(*) AS cnt FROM repo_edges').get() as { cnt: number })
    .cnt;
  if (edgeCnt > 0) return;

  const files = db.prepare('SELECT rel_path, lang FROM repo_files').all() as Array<{
    rel_path: string;
    lang: string;
  }>;
  if (files.length === 0) return;

  const insertEdge = db.prepare(
    `INSERT OR REPLACE INTO repo_edges(from_file, to_file, symbols_json, kind)
     VALUES (?, ?, ?, ?)`,
  );
  for (const f of files) {
    const abs = path.join(repoRoot, f.rel_path);
    if (!fs.existsSync(abs)) continue;
    try {
      const content = fs.readFileSync(abs, 'utf8');
      const detailed = extractDetailedImports(content, f.lang);
      for (const imp of detailed) {
        const target = resolveImportTargetFile(repoRoot, f.rel_path, imp.specifier, f.lang);
        if (target && target !== f.rel_path) {
          insertEdge.run(f.rel_path, target, JSON.stringify(imp.symbols), imp.kind);
        }
      }
    } catch {
      // Non-fatal
    }
  }
}

export function refreshRepoMap(
  db: DatabaseSync,
  repoRoot: string,
  maxFiles = 2000,
): { scanned: number; updated: number; removed: number } {
  const discovered = new Set<string>();
  let scanned = 0;
  let updated = 0;

  const walk = (dir: string) => {
    if (scanned >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scanned >= maxFiles) return;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!EXT_LANG[ext]) continue;
        const abs = path.join(dir, entry.name);
        const rel = normalizeRelPath(path.relative(repoRoot, abs));
        discovered.add(rel);
        scanned += 1;
        if (indexSingleRepoFile(db, repoRoot, rel)) {
          updated += 1;
        }
      }
    }
  };

  walk(repoRoot);

  const existing = db.prepare('SELECT rel_path FROM repo_files').all() as Array<{
    rel_path: string;
  }>;
  let removed = 0;
  for (const row of existing) {
    if (!discovered.has(row.rel_path)) {
      db.prepare('DELETE FROM repo_files WHERE rel_path = ?').run(row.rel_path);
      db.prepare('DELETE FROM repo_symbols_fts WHERE rel_path = ?').run(row.rel_path);
      db.prepare('DELETE FROM repo_edges WHERE from_file = ? OR to_file = ?').run(
        row.rel_path,
        row.rel_path,
      );
      removed += 1;
    }
  }

  return { scanned, updated, removed };
}

export interface RepoMapEntry {
  relPath: string;
  exports: ExtractedSymbol[];
  inDegree: number;
}

/**
 * Produces a compact (<500 token default) ranked Repo Map ordered by import centrality
 * or FTS5 symbol query, dramatically reducing blind grepping and API hallucinations.
 */
export function queryRepoMap(
  db: DatabaseSync,
  repoRoot: string,
  opts: { query?: string; pathPrefix?: string; maxBytes?: number; refresh?: boolean } = {},
): { text: string; entries: RepoMapEntry[]; totalFiles: number } {
  if (opts.refresh !== false) {
    refreshRepoMap(db, repoRoot);
  }

  const allFiles = db
    .prepare('SELECT rel_path, imports_json, exports_json FROM repo_files')
    .all() as Array<{
    rel_path: string;
    imports_json: string;
    exports_json: string;
  }>;

  // Compute lightweight import in-degree centrality
  const inDegree = new Map<string, number>();
  for (const f of allFiles) {
    const imps = JSON.parse(f.imports_json) as string[];
    const dir = path.posix.dirname(f.rel_path);
    for (const imp of imps) {
      if (!imp.startsWith('.')) continue;
      const joined = normalizeRelPath(path.posix.join(dir, imp)).replace(/\.(js|mjs|cjs)$/, '');
      for (const candidate of [
        `${joined}.ts`,
        `${joined}.tsx`,
        `${joined}.js`,
        `${joined}/index.ts`,
      ]) {
        inDegree.set(candidate, (inDegree.get(candidate) ?? 0) + 1);
      }
    }
  }

  let candidates = allFiles;
  if (opts.pathPrefix) {
    const pref = normalizeRelPath(opts.pathPrefix);
    candidates = candidates.filter((f) => f.rel_path.startsWith(pref));
  }

  if (opts.query?.trim()) {
    const q = opts.query
      .trim()
      .replace(/["'*():^-]/g, ' ')
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => `"${t}"`)
      .join(' OR ');
    if (q) {
      try {
        const matched = db
          .prepare(
            'SELECT DISTINCT rel_path FROM repo_symbols_fts WHERE repo_symbols_fts MATCH ? LIMIT 40',
          )
          .all(q) as Array<{ rel_path: string }>;
        const matchedSet = new Set(matched.map((m) => m.rel_path));
        const lower = opts.query.toLowerCase();
        candidates = candidates.filter(
          (f) => matchedSet.has(f.rel_path) || f.rel_path.toLowerCase().includes(lower),
        );
      } catch {
        const lower = opts.query.toLowerCase();
        candidates = candidates.filter((f) => f.rel_path.toLowerCase().includes(lower));
      }
    }
  }

  const ranked: RepoMapEntry[] = candidates
    .map((f) => ({
      relPath: f.rel_path,
      exports: JSON.parse(f.exports_json) as ExtractedSymbol[],
      inDegree: inDegree.get(f.rel_path) ?? 0,
    }))
    .sort((a, b) => {
      if (b.inDegree !== a.inDegree) return b.inDegree - a.inDegree;
      if (b.exports.length !== a.exports.length) return b.exports.length - a.exports.length;
      return a.relPath.localeCompare(b.relPath);
    });

  const maxBytes = opts.maxBytes ?? 2000;
  const lines: string[] = [];
  const included: RepoMapEntry[] = [];
  let bytes = 0;

  for (const entry of ranked) {
    const symNames = entry.exports
      .slice(0, 8)
      .map((s) => `${s.kind[0]}:${s.name}`)
      .join(', ');
    const line = `${entry.relPath}${symNames ? ` [${symNames}]` : ''}`;
    const len = Buffer.byteLength(line + '\n', 'utf8');
    if (bytes + len > maxBytes && lines.length > 0) break;
    bytes += len;
    lines.push(line);
    included.push(entry);
  }

  return {
    text: lines.join('\n'),
    entries: included,
    totalFiles: allFiles.length,
  };
}
