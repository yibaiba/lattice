import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildRepoResolveContext,
  matchGlobList,
  normalizeRelPath,
  nowIso,
  resolveModuleSpecifier,
  sha256,
  type RepoResolveContext,
} from '../util/index.js';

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
  'bin',
  'obj',
  'vendor',
  '.gradle',
  '.dart_tool',
  '.build',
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
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.py': 'py',
  '.go': 'go',
  '.rs': 'rs',
  '.java': 'java',
  '.kt': 'kt',
  '.kts': 'kt',
  '.cs': 'cs',
  '.php': 'php',
  '.rb': 'rb',
  '.swift': 'swift',
  '.dart': 'dart',
};

function parseTsClauseSymbols(clause: string, isReexport = false): string[] {
  const cleaned = clause.replace(/\btype\s+/g, '').trim();
  if (!cleaned) return ['*'];
  if (cleaned === '*') return ['*'];
  const nsMatch = cleaned.match(/^\*\s+as\s+([A-Za-z0-9_$]+)/i);
  if (nsMatch?.[1]) {
    return isReexport ? [`* as ${nsMatch[1]}`] : ['*'];
  }
  const symbols: string[] = [];
  const braceMatch = cleaned.match(/\{([\s\S]*?)\}/);
  if (braceMatch?.[1]) {
    for (const part of braceMatch[1].split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      // "foo as bar": imports keep original "foo"; re-exports keep "foo as bar" so Blast Radius maps alias across barrels
      const pieces = trimmed.split(/\s+as\s+/i);
      const orig = pieces[0]?.trim();
      const alias = pieces[1]?.trim();
      if (!orig) continue;
      if (isReexport && alias && alias !== orig) {
        symbols.push(`${orig} as ${alias}`);
      } else {
        symbols.push(orig);
      }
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

/**
 * Extracts `<script ...>...</script>` body blocks from Vue/Svelte SFC files while replacing
 * non-script lines with empty lines so 1-based line numbers remain identical to the original SFC.
 */
export function extractSfcScriptPreserveLines(content: string): string {
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  const spans: Array<{ start: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = scriptRe.exec(content)) !== null) {
    const body = m[1] ?? '';
    const openEnd = m.index + m[0].indexOf('>') + 1;
    spans.push({ start: openEnd, end: openEnd + body.length });
  }
  if (spans.length === 0) return '';
  let out = '';
  let cursor = 0;
  for (const sp of spans) {
    const skipped = content.slice(cursor, sp.start);
    for (let i = 0; i < skipped.length; i += 1) {
      if (skipped[i] === '\n') out += '\n';
    }
    out += content.slice(sp.start, sp.end);
    cursor = sp.end;
  }
  return out;
}

export function extractDetailedImports(content: string, lang: string): ExtractedImport[] {
  const results: ExtractedImport[] = [];
  if (lang === 'vue' || lang === 'svelte') {
    return extractDetailedImports(extractSfcScriptPreserveLines(content), 'ts');
  }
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
        symbols: parseTsClauseSymbols(clause, kw === 'reexport'),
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
  } else if (lang === 'go') {
    const singleRe = /(?:^|\n)\s*import\s+(?:[A-Za-z_.]\w*\s+)?"([^"\n]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = singleRe.exec(content)) !== null) {
      if (m[1]) results.push({ specifier: m[1], symbols: ['*'], kind: 'import' });
    }
    const blockRe = /(?:^|\n)\s*import\s*\(([\s\S]*?)\)/g;
    while ((m = blockRe.exec(content)) !== null) {
      const body = m[1] ?? '';
      for (const line of body.split(/\r?\n/)) {
        const trimmed = line.replace(/\/\/.*$/, '').trim();
        const q = trimmed.match(/^(?:[A-Za-z_.]\w*\s+)?"([^"]+)"/);
        if (q?.[1]) results.push({ specifier: q[1], symbols: ['*'], kind: 'import' });
      }
    }
  } else if (lang === 'rs') {
    const modRe = /(?:^|\n)\s*(?:pub(?:\([^)]+\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g;
    let m: RegExpExecArray | null;
    while ((m = modRe.exec(content)) !== null) {
      if (m[1]) results.push({ specifier: `mod:${m[1]}`, symbols: ['*'], kind: 'import' });
    }
    const useRe =
      /(?:^|\n)\s*(?:pub(?:\([^)]+\))?\s+)?use\s+((?:crate|super|self)::[\w:]+(?:::\{[^}]+\})?)\s*;/g;
    while ((m = useRe.exec(content)) !== null) {
      const usePath = m[1];
      if (!usePath) continue;
      const braceM = usePath.match(/::\{([^}]+)\}$/);
      const syms = braceM?.[1]
        ? braceM[1]
            .split(',')
            .map(
              (s) =>
                s
                  .trim()
                  .split(/\s+as\s+/i)[0]
                  ?.trim() ?? '',
            )
            .filter(Boolean)
        : [usePath.split('::').pop() ?? '*'];
      results.push({ specifier: usePath, symbols: syms.length > 0 ? syms : ['*'], kind: 'import' });
    }
  } else if (lang === 'java' || lang === 'kt') {
    const impRe = /(?:^|\n)\s*import\s+(?:static\s+)?([\w.]+)(?:\.\*)?\s*;?/g;
    let m: RegExpExecArray | null;
    while ((m = impRe.exec(content)) !== null) {
      const fqn = m[1];
      if (!fqn) continue;
      const sym = fqn.split('.').pop() ?? '*';
      results.push({ specifier: fqn, symbols: [sym], kind: 'import' });
    }
  } else if (lang === 'dart') {
    const dartImpRe = /(?:^|\n)\s*(?:import|export|part)\s+['"]([^'"\n]+)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = dartImpRe.exec(content)) !== null) {
      const spec = m[1];
      if (spec && !spec.startsWith('dart:')) {
        results.push({ specifier: spec, symbols: ['*'], kind: 'import' });
      }
    }
  } else if (lang === 'rb') {
    const rbRelRe = /(?:^|\n)\s*require_relative\s+['"]([^'"\n]+)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = rbRelRe.exec(content)) !== null) {
      if (m[1]) results.push({ specifier: `rel:${m[1]}`, symbols: ['*'], kind: 'import' });
    }
  } else if (lang === 'php') {
    const phpUseRe = /(?:^|\n)\s*use\s+([A-Za-z_][A-Za-z0-9_\\]+)(?:\s+as\s+\w+)?\s*;/g;
    let m: RegExpExecArray | null;
    while ((m = phpUseRe.exec(content)) !== null) {
      const fqn = m[1];
      if (!fqn) continue;
      const sym = fqn.split('\\').pop() ?? '*';
      results.push({ specifier: fqn, symbols: [sym], kind: 'import' });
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
  resolveCtx?: RepoResolveContext,
): string | null {
  const ctx = resolveCtx ?? buildRepoResolveContext(repoRoot);
  const res = resolveModuleSpecifier(ctx, fromRelPath, specifier, lang);
  return res.resolvedRelPath;
}

export function extractSymbolsFromSource(
  content: string,
  lang: string,
): {
  exports: ExtractedSymbol[];
  imports: string[];
} {
  if (lang === 'vue' || lang === 'svelte') {
    const scriptText = extractSfcScriptPreserveLines(content);
    const base = extractSymbolsFromSource(scriptText, 'ts');
    const seen = new Set(base.exports.map((e) => e.name));
    // Also capture top-level `<script setup>` functions & composables in Vue/Svelte SFCs
    const sfcLines = scriptText.split(/\r?\n/);
    for (let idx = 0; idx < sfcLines.length; idx += 1) {
      const line = sfcLines[idx] ?? '';
      const fnM = line.match(/^(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/);
      if (fnM?.[1] && !seen.has(fnM[1])) {
        seen.add(fnM[1]);
        base.exports.push({
          name: fnM[1],
          kind: 'function',
          line: idx + 1,
          signature: line.trim().slice(0, 120),
        });
      }
    }
    return base;
  }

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
      const constM = line.match(/^\s*export\s+(?:declare\s+)?(?:const|let|var)\s+([A-Za-z0-9_$]+)/);
      if (constM?.[1]) {
        exports.push({
          name: constM[1],
          kind: 'const',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
        continue;
      }
      if (/^\s*export\s+default\b/.test(line)) {
        exports.push({
          name: 'default',
          kind: 'const',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
        continue;
      }
      const namedExportM = line.match(/^\s*export\s+(?:type\s+)?\{([^}]+)\}\s*;?\s*$/);
      if (namedExportM?.[1] && !/\bfrom\s+['"]/.test(line)) {
        for (const part of namedExportM[1].split(',')) {
          const cleaned = part.replace(/\btype\s+/g, '').trim();
          if (!cleaned) continue;
          const pieces = cleaned.split(/\s+as\s+/i);
          const exportedName = (pieces[1] ?? pieces[0])?.trim();
          if (exportedName && /^[A-Za-z0-9_$]+$/.test(exportedName)) {
            exports.push({
              name: exportedName,
              kind: 'const',
              line: lineNo,
              signature: line.trim().slice(0, 120),
            });
          }
        }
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
    } else if (lang === 'java' || lang === 'kt') {
      const imp = line.match(/^\s*import\s+(?:static\s+)?([\w.]+)\s*;?/);
      if (imp?.[1]) imports.push(imp[1]);
      const typeM = line.match(
        /^\s*(?:public\s+|internal\s+|protected\s+)?(?:abstract\s+|final\s+|sealed\s+|open\s+|data\s+)?(class|interface|enum|record|object)\s+([A-Za-z_][A-Za-z0-9_]*)/,
      );
      if (typeM?.[2]) {
        exports.push({
          name: typeM[2],
          kind: typeM[1] === 'interface' ? 'interface' : typeM[1] === 'enum' ? 'enum' : 'class',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
        continue;
      }
      const methodM =
        lang === 'kt'
          ? line.match(
              /^\s*(?:public\s+|internal\s+|override\s+)?(?:suspend\s+)?fun\s+(?:<[^>]+>\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
            )
          : line.match(
              /^\s*public\s+(?:static\s+|final\s+|synchronized\s+|abstract\s+)?(?:<[^>]+>\s+)?[A-Za-z0-9_<>,?[\]\s]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
            );
      if (methodM?.[1]) {
        exports.push({
          name: methodM[1],
          kind: 'method',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
      }
    } else if (lang === 'cs') {
      const typeM = line.match(
        /^\s*public\s+(?:static\s+|abstract\s+|sealed\s+|partial\s+)?(class|interface|struct|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)/,
      );
      if (typeM?.[2]) {
        exports.push({
          name: typeM[2],
          kind:
            typeM[1] === 'interface'
              ? 'interface'
              : typeM[1] === 'enum'
                ? 'enum'
                : typeM[1] === 'struct'
                  ? 'struct'
                  : 'class',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
      }
    } else if (lang === 'php' || lang === 'rb' || lang === 'swift' || lang === 'dart') {
      const typeM = line.match(
        /^\s*(?:public\s+|open\s+|abstract\s+|final\s+)?(class|interface|trait|struct|protocol|enum|module|mixin)\s+([A-Za-z_][A-Za-z0-9_]*)/,
      );
      if (typeM?.[2]) {
        exports.push({
          name: typeM[2],
          kind:
            typeM[1] === 'interface' || typeM[1] === 'protocol' || typeM[1] === 'trait'
              ? 'interface'
              : typeM[1] === 'enum'
                ? 'enum'
                : typeM[1] === 'struct'
                  ? 'struct'
                  : 'class',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
        continue;
      }
      const fnM = line.match(
        /^\s*(?:public\s+)?(?:static\s+)?(?:async\s+)?(?:function|def|func)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
      );
      if (fnM?.[1] && !fnM[1].startsWith('_')) {
        exports.push({
          name: fnM[1],
          kind: 'function',
          line: lineNo,
          signature: line.trim().slice(0, 120),
        });
      }
    }
  }

  return { exports, imports: [...new Set(imports)] };
}

export function indexSingleRepoFile(
  db: DatabaseSync,
  repoRoot: string,
  relPath: string,
  resolveCtx?: RepoResolveContext,
): boolean {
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
    const target = resolveImportTargetFile(repoRoot, norm, imp.specifier, lang, resolveCtx);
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

  const ctx = buildRepoResolveContext(repoRoot);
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
        const target = resolveImportTargetFile(repoRoot, f.rel_path, imp.specifier, f.lang, ctx);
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
  const resolveCtx = buildRepoResolveContext(repoRoot);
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
        if (indexSingleRepoFile(db, repoRoot, rel, resolveCtx)) {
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
  /** Canonical file path alias (identical to `relPath`, aligned with `lt blast --json` `file`) */
  file: string;
  exports: ExtractedSymbol[];
  inDegree: number;
  pageRankScore?: number;
}

/**
 * Lightweight zero-dependency Personalized PageRank over SQLite `repo_edges`.
 * When `seedFiles` are supplied (e.g. active task `allowGlobs` / `context` refs / dirty files),
 * boosts both direct dependencies and downstream callers of the task neighborhood.
 */
function computeRepoPageRank(
  fileList: string[],
  edges: Array<{ from_file: string; to_file: string }>,
  seedFiles: string[] = [],
  iterations = 12,
  damping = 0.85,
): Map<string, number> {
  const n = fileList.length;
  if (n === 0) return new Map();

  const fileSet = new Set(fileList);
  const validSeeds = [
    ...new Set(seedFiles.map((s) => normalizeRelPath(s)).filter((s) => fileSet.has(s))),
  ];
  const hasSeeds = validSeeds.length > 0;

  // Build weighted adjacency list (bidirectional when seeded so callers & callees both rank high)
  const outAdj = new Map<string, Array<{ to: string; w: number }>>();
  const outWeightSum = new Map<string, number>();
  const addEdge = (u: string, v: string, w: number) => {
    if (!fileSet.has(u) || !fileSet.has(v) || u === v) return;
    let list = outAdj.get(u);
    if (!list) {
      list = [];
      outAdj.set(u, list);
    }
    list.push({ to: v, w });
    outWeightSum.set(u, (outWeightSum.get(u) ?? 0) + w);
  };

  for (const e of edges) {
    addEdge(e.from_file, e.to_file, 1.0);
    if (hasSeeds) {
      addEdge(e.to_file, e.from_file, 0.6);
    }
  }

  const seedSet = new Set(validSeeds);
  const personal = new Map<string, number>();
  for (const f of fileList) {
    if (hasSeeds) {
      const baseUniform = 0.2 / n;
      const seedMass = seedSet.has(f) ? 0.8 / validSeeds.length : 0;
      personal.set(f, baseUniform + seedMass);
    } else {
      personal.set(f, 1 / n);
    }
  }

  let ranks = new Map<string, number>(personal);
  for (let iter = 0; iter < iterations; iter++) {
    const next = new Map<string, number>();
    let danglingMass = 0;
    for (const f of fileList) {
      next.set(f, (1 - damping) * (personal.get(f) ?? 0));
      if (!outAdj.has(f)) {
        danglingMass += ranks.get(f) ?? 0;
      }
    }

    // Redistribute dangling node rank according to personalization vector
    if (danglingMass > 0) {
      for (const f of fileList) {
        next.set(f, (next.get(f) ?? 0) + damping * danglingMass * (personal.get(f) ?? 0));
      }
    }

    for (const [u, neighbors] of outAdj.entries()) {
      const rankU = ranks.get(u) ?? 0;
      const sumW = outWeightSum.get(u) ?? 1;
      for (const { to, w } of neighbors) {
        next.set(to, (next.get(to) ?? 0) + damping * rankU * (w / sumW));
      }
    }
    ranks = next;
  }

  return ranks;
}

/**
 * Produces a compact (<500 token default) ranked Repo Map ordered by Personalized PageRank
 * over resolved `repo_edges` (tsconfig aliases + monorepo workspaces) or FTS5 symbol query.
 */
export function queryRepoMap(
  db: DatabaseSync,
  repoRoot: string,
  opts: {
    query?: string;
    pathPrefix?: string;
    seedFiles?: string[];
    maxBytes?: number;
    refresh?: boolean;
  } = {},
): { text: string; entries: RepoMapEntry[]; totalFiles: number } {
  if (opts.refresh !== false) {
    refreshRepoMap(db, repoRoot);
  }
  ensureRepoEdgesPopulated(db, repoRoot);

  const allFiles = db
    .prepare('SELECT rel_path, imports_json, exports_json FROM repo_files')
    .all() as Array<{
    rel_path: string;
    imports_json: string;
    exports_json: string;
  }>;

  const edges = db.prepare('SELECT from_file, to_file FROM repo_edges').all() as Array<{
    from_file: string;
    to_file: string;
  }>;

  // Accurate in-degree centrality from resolved repo_edges
  const inDegree = new Map<string, number>();
  for (const e of edges) {
    inDegree.set(e.to_file, (inDegree.get(e.to_file) ?? 0) + 1);
  }

  const pageRank = computeRepoPageRank(
    allFiles.map((f) => f.rel_path),
    edges,
    opts.seedFiles ?? [],
  );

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
      file: f.rel_path,
      exports: JSON.parse(f.exports_json) as ExtractedSymbol[],
      inDegree: inDegree.get(f.rel_path) ?? 0,
      pageRankScore: Math.round((pageRank.get(f.rel_path) ?? 0) * 100000) / 100000,
    }))
    .sort((a, b) => {
      const prDiff = (b.pageRankScore ?? 0) - (a.pageRankScore ?? 0);
      if (Math.abs(prDiff) > 1e-6) return prDiff;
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

/**
 * Collects Personalized PageRank seed files from an active task's allow globs,
 * context refs (`file#symbol` / `file:line`), and uncommitted dirty code files.
 */
export function collectRepoMapSeedFiles(
  db: DatabaseSync,
  opts: {
    allowGlobs?: string[];
    contextRefs?: string[];
    dirtyFiles?: string[];
  } = {},
): string[] {
  const seeds = new Set<string>();
  for (const ref of opts.contextRefs ?? []) {
    const filePart = ref.split('#')[0]?.split(':')[0]?.trim();
    if (filePart) seeds.add(normalizeRelPath(filePart));
  }
  for (const f of opts.dirtyFiles ?? []) {
    if (!f.startsWith('.lattice/')) seeds.add(normalizeRelPath(f));
  }
  if (opts.allowGlobs && opts.allowGlobs.length > 0) {
    const rows = db.prepare('SELECT rel_path FROM repo_files').all() as Array<{ rel_path: string }>;
    for (const r of rows) {
      if (matchGlobList(r.rel_path, opts.allowGlobs)) {
        seeds.add(r.rel_path);
        if (seeds.size >= 40) break;
      }
    }
  }
  return [...seeds];
}
