import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import {
  buildRepoResolveContext,
  normalizeRelPath,
  resolveModuleSpecifier,
  type RepoResolveContext,
} from '../util/index.js';

export interface ImportIssue {
  file: string;
  line: number;
  specifier: string;
  kind: 'missing-relative' | 'undeclared-package' | 'missing-symbol';
  symbol?: string;
  message: string;
}

const NODE_BUILTINS = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
]);

const JS_TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const SFC_EXTS = new Set(['.vue', '.svelte']);

function extractSfcScripts(content: string): string {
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

function readDeclaredPackages(startDir: string, repoRoot: string): Set<string> {
  const declared = new Set<string>();
  const rootAbs = path.resolve(repoRoot);
  let cur = path.resolve(startDir);

  while (true) {
    const pkgPath = path.join(cur, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
          name?: string;
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
          peerDependencies?: Record<string, string>;
          optionalDependencies?: Record<string, string>;
        };
        if (pkg.name) declared.add(pkg.name);
        for (const bag of [
          pkg.dependencies,
          pkg.devDependencies,
          pkg.peerDependencies,
          pkg.optionalDependencies,
        ]) {
          if (bag) {
            for (const name of Object.keys(bag)) declared.add(name);
          }
        }
      } catch {
        // Ignore malformed package.json
      }
    }
    if (cur === rootAbs || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }

  for (const parent of ['packages', 'apps', 'libs', 'services']) {
    const dir = path.join(rootAbs, parent);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const pkgPath = path.join(dir, entry.name, 'package.json');
        if (!fs.existsSync(pkgPath)) continue;
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: string };
        if (pkg.name) declared.add(pkg.name);
      }
    } catch {
      // ignore
    }
  }

  return declared;
}

function extractPackageRoot(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0] ?? specifier;
}

/**
 * Strips JS/TS line & block comments while preserving exact `\n` counts so line numbers stay accurate.
 */
function stripJsCommentsPreserveLines(content: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  let quote = '"';

  while (i < content.length) {
    const ch = content[i]!;
    const next = content[i + 1];

    if (inString) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) inString = false;
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      inString = true;
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < content.length && content[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) {
        if (content[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

interface ExtractedJsSpecifier {
  specifier: string;
  line: number;
  namedSymbols: string[];
  kind: 'import' | 'reexport' | 'call';
}

function parseNamedImportedSymbols(clause: string): string[] {
  const braceMatch = clause.match(/\{([\s\S]*?)\}/);
  if (!braceMatch?.[1]) return [];
  const syms: string[] = [];
  for (const part of braceMatch[1].split(',')) {
    const cleaned = part.replace(/\btype\s+/g, '').trim();
    if (!cleaned) continue;
    // `foo as bar` -> original exported symbol in target module is `foo`
    const orig = cleaned.split(/\s+as\s+/i)[0]?.trim();
    if (orig && /^[A-Za-z0-9_$]+$/.test(orig) && orig !== 'default') {
      syms.push(orig);
    }
  }
  return [...new Set(syms)];
}

function parseNamedExportedSymbols(braceInner: string): string[] {
  const syms: string[] = [];
  for (const part of braceInner.split(',')) {
    const cleaned = part.replace(/\btype\s+/g, '').trim();
    if (!cleaned) continue;
    // `foo as bar` -> exported name is `bar`; `foo` -> `foo`
    const pieces = cleaned.split(/\s+as\s+/i);
    const exported = (pieces[1] ?? pieces[0])?.trim();
    if (exported && /^[A-Za-z0-9_$]+$/.test(exported)) {
      syms.push(exported);
    }
  }
  return syms;
}

interface EffectiveExports {
  symbols: Set<string>;
  /** True when target uses dynamic CJS exports, external `export *`, or non-JS/TS assets (skip symbol checks). */
  open: boolean;
}

function collectEffectiveExports(
  ctx: RepoResolveContext,
  targetRelPath: string,
  cache: Map<string, EffectiveExports>,
  visiting: Set<string> = new Set(),
  depth = 0,
): EffectiveExports {
  const norm = normalizeRelPath(targetRelPath);
  const cached = cache.get(norm);
  if (cached) return cached;

  const ext = path.extname(norm).toLowerCase();
  if (!JS_TS_EXTS.has(ext) || norm.endsWith('.d.ts') || depth > 4 || visiting.has(norm)) {
    return { symbols: new Set(), open: true };
  }

  const abs = path.resolve(ctx.repoRootAbs, norm);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return { symbols: new Set(), open: true };
  }

  visiting.add(norm);
  const symbols = new Set<string>();
  let open = false;

  try {
    const raw = fs.readFileSync(abs, 'utf8');
    const cleaned = stripJsCommentsPreserveLines(raw);

    // Dynamic CommonJS or ambient module exports -> open (zero false positives)
    if (/\bmodule\.exports\b|\bexports\.[A-Za-z0-9_$]+\s*=|\bexport\s*=/.test(cleaned)) {
      open = true;
    }

    // 1. Direct declarations: export [default] [declare] [async|abstract] function/class/interface/type/enum/const/let/var/namespace
    const declRe =
      /(?:^|[\n;])\s*export\s+(?:default\s+)?(?:declare\s+)?(?:(?:async\s+)?function\b|(?:abstract\s+)?class\b|interface\b|type\b|(?:const\s+)?enum\b|(?:const|let|var)\b|namespace\b)\s+([A-Za-z0-9_$]+)/g;
    let m: RegExpExecArray | null;
    while ((m = declRe.exec(cleaned)) !== null) {
      if (m[1]) symbols.add(m[1]);
    }

    // 2. Destructured exports: export const { a, b: c } = ...
    const destructRe = /(?:^|[\n;])\s*export\s+(?:const|let|var)\s*\{([^}]+)\}\s*=/g;
    while ((m = destructRe.exec(cleaned)) !== null) {
      for (const part of (m[1] ?? '').split(',')) {
        const seg = part.split('=')[0]?.trim() ?? '';
        const colon = seg.split(':');
        const name = (colon[1] ?? colon[0])?.trim();
        if (name && /^[A-Za-z0-9_$]+$/.test(name)) symbols.add(name);
      }
    }

    // 3. export default
    if (/(?:^|[\n;])\s*export\s+default\b/.test(cleaned)) {
      symbols.add('default');
    }

    // 4. Local or re-exported named lists: export [type] { a, b as c } [from '...']
    const namedListRe = /(?:^|[\n;])\s*export\s+(?:type\s+)?\{([\s\S]*?)\}/g;
    while ((m = namedListRe.exec(cleaned)) !== null) {
      for (const s of parseNamedExportedSymbols(m[1] ?? '')) {
        symbols.add(s);
      }
    }

    // 5. Namespace re-export: export * as ns from '...'
    const nsReexportRe =
      /(?:^|[\n;])\s*export\s+(?:type\s+)?\*\s+as\s+([A-Za-z0-9_$]+)\s+from\s+['"]([^'"\n]+)['"]/g;
    while ((m = nsReexportRe.exec(cleaned)) !== null) {
      if (m[1]) symbols.add(m[1]);
    }

    // 6. Wildcard barrel re-export: export * from '...'
    const starRe = /(?:^|[\n;])\s*export\s+(?:type\s+)?\*\s+from\s+['"]([^'"\n]+)['"]/g;
    while ((m = starRe.exec(cleaned)) !== null) {
      const spec = m[1];
      if (!spec) continue;
      const subRes = resolveModuleSpecifier(ctx, norm, spec, 'ts');
      if (subRes.resolvedRelPath) {
        const subExp = collectEffectiveExports(
          ctx,
          subRes.resolvedRelPath,
          cache,
          visiting,
          depth + 1,
        );
        for (const s of subExp.symbols) symbols.add(s);
        if (subExp.open) open = true;
      } else {
        // External wildcard re-export (e.g. `export * from 'zod'`) -> open
        open = true;
      }
    }
  } catch {
    open = true;
  } finally {
    visiting.delete(norm);
  }

  const result: EffectiveExports = { symbols, open };
  cache.set(norm, result);
  return result;
}

function isValidEsFromClause(kw: 'import' | 'reexport', clause: string): boolean {
  const c = clause.trim();
  if (!c) return false;
  // Valid ES import/export clauses only contain identifiers, `*`, `as`, `type`, commas, braces, and whitespace.
  if (!/^[A-Za-z0-9_$,*{}\s]+$/.test(c)) return false;
  if (
    /^(?:default\s+)?(?:declare\s+)?(?:(?:abstract|async)\s+)?(?:class|function|const|let|var|interface|enum|namespace)\b/.test(
      c,
    )
  ) {
    return false;
  }
  if (kw === 'reexport') {
    return /^\*(?:\s+as\s+[A-Za-z0-9_$]+)?$/.test(c) || /^\{[\s\S]*\}$/.test(c);
  }
  return true;
}

function extractJsTsSpecifiers(content: string): ExtractedJsSpecifier[] {
  const cleaned = stripJsCommentsPreserveLines(content);
  const found: ExtractedJsSpecifier[] = [];
  const seen = new Set<string>();

  const push = (
    specifier: string,
    matchIdx: number,
    namedSymbols: string[],
    kind: ExtractedJsSpecifier['kind'],
  ) => {
    const line = lineNumberAt(cleaned, matchIdx);
    const key = `${line}:${kind}:${specifier}:${namedSymbols.join(',')}`;
    if (!seen.has(key)) {
      seen.add(key);
      found.push({ specifier, line, namedSymbols, kind });
    }
  };

  // Full multiline `import ... from '...'` and `export ... from '...'`
  const fromRe =
    /(?:^|[\n;])\s*(import|export)\s+(?:type\s+)?([A-Za-z0-9_$,*{}\s]+?)\s+from\s+['"]([^'"\n]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = fromRe.exec(cleaned)) !== null) {
    const kw = m[1] === 'export' ? 'reexport' : 'import';
    const clause = (m[2] ?? '').trim();
    if (!isValidEsFromClause(kw, clause)) continue;
    const spec = m[3];
    if (spec) {
      push(
        spec,
        m.index + m[0].lastIndexOf(spec),
        kw === 'import' ? parseNamedImportedSymbols(clause) : [],
        kw,
      );
    }
  }

  // Side-effect `import '...'`
  const sideEffectRe = /(?:^|[\n;])\s*import\s+['"]([^'"\n]+)['"]/g;
  while ((m = sideEffectRe.exec(cleaned)) !== null) {
    if (m[1]) push(m[1], m.index + m[0].lastIndexOf(m[1]), [], 'import');
  }

  // CommonJS `require('...')` and dynamic `import('...')`
  const callRe = /\b(?:require|import)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g;
  while ((m = callRe.exec(cleaned)) !== null) {
    if (m[1]) push(m[1], m.index + m[0].lastIndexOf(m[1]), [], 'call');
  }

  return found.sort((a, b) => a.line - b.line);
}

function findNearestAncestorWithFile(
  repoRootAbs: string,
  startDirAbs: string,
  fileName: string,
): string | null {
  let cur = startDirAbs;
  while (true) {
    if (fs.existsSync(path.join(cur, fileName))) return cur;
    if (cur === repoRootAbs || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }
  return null;
}

function hasLocalPythonPackageRoot(
  repoRootAbs: string,
  fromDirAbs: string,
  topPkg: string,
): boolean {
  const roots = new Set<string>([repoRootAbs]);
  for (const marker of ['pyproject.toml', 'setup.py', 'setup.cfg', 'pytest.ini']) {
    const found = findNearestAncestorWithFile(repoRootAbs, fromDirAbs, marker);
    if (found) roots.add(found);
  }
  for (const root of roots) {
    for (const base of [root, path.join(root, 'src')]) {
      const dirCand = path.join(base, topPkg);
      const fileCand = path.join(base, `${topPkg}.py`);
      if (
        (fs.existsSync(dirCand) && fs.statSync(dirCand).isDirectory()) ||
        (fs.existsSync(fileCand) && fs.statSync(fileCand).isFile())
      ) {
        return true;
      }
    }
  }
  return false;
}

function probePythonImports(repoRoot: string, norm: string, content: string): ImportIssue[] {
  const ctx = buildRepoResolveContext(repoRoot);
  const fromDirAbs = path.dirname(path.resolve(ctx.repoRootAbs, norm));
  const issues: ImportIssue[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // 1. Relative Python imports: `from .foo import bar` / `from ..pkg.mod import baz`
    const relM = trimmed.match(/^from\s+(\.{1,4}[A-Za-z0-9_.]*)\s+import\s+(.+)$/);
    if (relM?.[1]) {
      const spec = relM[1];
      const importedNames = (relM[2] ?? '')
        .replace(/[()]/g, '')
        .split(',')
        .map(
          (s) =>
            s
              .trim()
              .split(/\s+as\s+/i)[0]
              ?.trim() ?? '',
        )
        .filter((s) => s && s !== '*');

      const res = resolveModuleSpecifier(ctx, norm, spec, 'py');
      if (res.resolvedRelPath) continue;

      if (/^\.+$/.test(spec) && importedNames.length > 0) {
        const anyModuleFound = importedNames.some(
          (name) =>
            resolveModuleSpecifier(ctx, norm, `${spec}${name}`, 'py').resolvedRelPath !== null,
        );
        if (anyModuleFound) continue;
      }

      issues.push({
        file: norm,
        line: i + 1,
        specifier: spec,
        kind: 'missing-relative',
        message: `${norm}:${i + 1} Python relative import '${spec}' does not resolve to a local module`,
      });
      continue;
    }

    // 2. Local project-root absolute imports: `from app.auth.foo import bar` (only when top-level dir `app/` exists locally)
    const absFromM = trimmed.match(
      /^from\s+([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\s+import\s+(.+)$/,
    );
    if (absFromM?.[1]) {
      const spec = absFromM[1];
      const topPkg = spec.split('.')[0]!;
      if (!hasLocalPythonPackageRoot(ctx.repoRootAbs, fromDirAbs, topPkg)) continue;
      const res = resolveModuleSpecifier(ctx, norm, spec, 'py');
      if (res.resolvedRelPath) continue;
      issues.push({
        file: norm,
        line: i + 1,
        specifier: spec,
        kind: 'missing-relative',
        message: `${norm}:${i + 1} Python local import '${spec}' does not resolve to a module under '${topPkg}/'`,
      });
    }
  }

  return issues;
}

function probeGoImports(repoRoot: string, norm: string, content: string): ImportIssue[] {
  const ctx = buildRepoResolveContext(repoRoot);
  const fromDirAbs = path.dirname(path.resolve(ctx.repoRootAbs, norm));
  const goRoot = findNearestAncestorWithFile(ctx.repoRootAbs, fromDirAbs, 'go.mod');
  if (!goRoot) return [];
  let modPath = '';
  try {
    const raw = fs.readFileSync(path.join(goRoot, 'go.mod'), 'utf8');
    modPath = raw.match(/^\s*module\s+(\S+)/m)?.[1]?.trim() ?? '';
  } catch {
    return [];
  }
  if (!modPath) return [];

  const issues: ImportIssue[] = [];
  const lines = content.split(/\r?\n/);
  let inBlock = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    let spec: string | null = null;
    if (/^import\s*\($/.test(line)) {
      inBlock = true;
      continue;
    }
    if (inBlock) {
      if (line.startsWith(')')) {
        inBlock = false;
        continue;
      }
      spec = line.match(/^(?:[A-Za-z_.]\w*\s+)?"([^"]+)"/)?.[1] ?? null;
    } else {
      spec = line.match(/^import\s+(?:[A-Za-z_.]\w*\s+)?"([^"]+)"/)?.[1] ?? null;
    }
    if (!spec) continue;
    if (spec !== modPath && !spec.startsWith(`${modPath}/`)) continue;
    const res = resolveModuleSpecifier(ctx, norm, spec, 'go');
    if (!res.resolvedRelPath) {
      issues.push({
        file: norm,
        line: i + 1,
        specifier: spec,
        kind: 'missing-relative',
        message: `${norm}:${i + 1} Go intra-module import '${spec}' does not resolve to an existing package in module '${modPath}'`,
      });
    }
  }
  return issues;
}

function probeRustImports(repoRoot: string, norm: string, content: string): ImportIssue[] {
  const ctx = buildRepoResolveContext(repoRoot);
  const issues: ImportIssue[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').replace(/\/\/.*$/, '').trim();
    if (!line) continue;

    const modM = line.match(/^(?:pub(?:\([^)]+\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/);
    if (modM?.[1]) {
      const spec = `mod:${modM[1]}`;
      if (!resolveModuleSpecifier(ctx, norm, spec, 'rs').resolvedRelPath) {
        issues.push({
          file: norm,
          line: i + 1,
          specifier: modM[1],
          kind: 'missing-relative',
          message: `${norm}:${i + 1} Rust module declaration 'mod ${modM[1]};' does not resolve to '${modM[1]}.rs' or '${modM[1]}/mod.rs'`,
        });
      }
      continue;
    }

    const useM = line.match(
      /^(?:pub(?:\([^)]+\))?\s+)?use\s+((?:crate|super|self)::[\w:]+(?:::\{[^}]+\})?)\s*;/,
    );
    if (useM?.[1]) {
      const spec = useM[1];
      // Skip `use super::*;` in inline #[cfg(test)] mod tests blocks
      if (/^(?:super|self)::\*$/.test(spec)) continue;
      if (!resolveModuleSpecifier(ctx, norm, spec, 'rs').resolvedRelPath) {
        issues.push({
          file: norm,
          line: i + 1,
          specifier: spec,
          kind: 'missing-relative',
          message: `${norm}:${i + 1} Rust intra-crate import '${spec}' does not resolve to a local module file`,
        });
      }
    }
  }
  return issues;
}

function probeJvmImports(
  repoRoot: string,
  norm: string,
  content: string,
  lang: 'java' | 'kt',
): ImportIssue[] {
  const ctx = buildRepoResolveContext(repoRoot);
  const fromDirAbs = path.dirname(path.resolve(ctx.repoRootAbs, norm));
  const pkgM = content.match(/^\s*package\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;?/m);
  if (!pkgM?.[1]) return [];
  const pkgParts = pkgM[1].split('.');
  if (pkgParts.length < 2) return [];
  const rootPrefix = `${pkgParts[0]}.${pkgParts[1]}`;
  const rootPrefixRel = `${pkgParts[0]}/${pkgParts[1]}`;

  const jvmRoot =
    findNearestAncestorWithFile(ctx.repoRootAbs, fromDirAbs, 'pom.xml') ??
    findNearestAncestorWithFile(ctx.repoRootAbs, fromDirAbs, 'build.gradle.kts') ??
    findNearestAncestorWithFile(ctx.repoRootAbs, fromDirAbs, 'build.gradle') ??
    ctx.repoRootAbs;

  const hasLocalPrefix = ['src/main/java', 'src/main/kotlin', 'src', ''].some((sub) => {
    const dir = sub ? path.join(jvmRoot, sub, rootPrefixRel) : path.join(jvmRoot, rootPrefixRel);
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
  });
  if (!hasLocalPrefix) return [];

  const issues: ImportIssue[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').replace(/\/\/.*$/, '').trim();
    const impM = line.match(/^import\s+(static\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*;?$/);
    if (!impM?.[2]) continue;
    const isStatic = Boolean(impM[1]);
    const fqn = impM[2];
    if (fqn.endsWith('.*') || !fqn.startsWith(`${rootPrefix}.`)) continue;
    const direct = resolveModuleSpecifier(ctx, norm, fqn, lang).resolvedRelPath;
    if (direct) continue;
    // Allow static member import (`import static com.acme.Foo.BAR`) or inner class (`com.acme.Foo.Bar`)
    const parentFqn = fqn.includes('.') ? fqn.slice(0, fqn.lastIndexOf('.')) : '';
    if (parentFqn && resolveModuleSpecifier(ctx, norm, parentFqn, lang).resolvedRelPath) {
      continue;
    }
    if (isStatic && !parentFqn) continue;
    issues.push({
      file: norm,
      line: i + 1,
      specifier: fqn,
      kind: 'missing-relative',
      message: `${norm}:${i + 1} JVM project import '${fqn}' does not resolve to a local source file under '${rootPrefix}'`,
    });
  }
  return issues;
}

function probeDartImports(repoRoot: string, norm: string, content: string): ImportIssue[] {
  const ctx = buildRepoResolveContext(repoRoot);
  const issues: ImportIssue[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').replace(/\/\/.*$/, '').trim();
    const m = line.match(/^(?:import|export|part)\s+['"]([^'"\n]+)['"]/);
    const spec = m?.[1];
    if (!spec || spec.startsWith('dart:')) continue;
    const res = resolveModuleSpecifier(ctx, norm, spec, 'dart');
    if (res.kind === 'relative' && !res.resolvedRelPath) {
      issues.push({
        file: norm,
        line: i + 1,
        specifier: spec,
        kind: 'missing-relative',
        message: `${norm}:${i + 1} Dart import '${spec}' does not exist on disk`,
      });
    }
  }
  return issues;
}

function probeRubyImports(repoRoot: string, norm: string, content: string): ImportIssue[] {
  const ctx = buildRepoResolveContext(repoRoot);
  const issues: ImportIssue[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').replace(/#.*$/, '').trim();
    const m = line.match(/^require_relative\s+['"]([^'"\n]+)['"]/);
    const spec = m?.[1];
    if (!spec) continue;
    const res = resolveModuleSpecifier(ctx, norm, `rel:${spec}`, 'rb');
    if (!res.resolvedRelPath) {
      issues.push({
        file: norm,
        line: i + 1,
        specifier: spec,
        kind: 'missing-relative',
        message: `${norm}:${i + 1} Ruby require_relative '${spec}' does not exist on disk`,
      });
    }
  }
  return issues;
}

/**
 * <5ms sub-second anti-hallucination import checker for a single edited file.
 * Supports JS/TS/JSX/TSX, Vue/Svelte SFCs, Python (relative & local package root),
 * Go (intra-module), Rust (`mod`/`crate::`/`super::`/`self::`), Java/Kotlin (project package),
 * Dart (relative & local `package:`), and Ruby (`require_relative`).
 */
export function probeFileImports(
  repoRoot: string,
  relFilePath: string,
  contentOverride?: string | (() => string),
): ImportIssue[] {
  const norm = normalizeRelPath(relFilePath);
  const ext = path.extname(norm).toLowerCase();
  const isJsTs = JS_TS_EXTS.has(ext);
  const isSfc = SFC_EXTS.has(ext);
  if (
    !isJsTs &&
    !isSfc &&
    ext !== '.py' &&
    ext !== '.go' &&
    ext !== '.rs' &&
    ext !== '.java' &&
    ext !== '.kt' &&
    ext !== '.dart' &&
    ext !== '.rb'
  ) {
    return [];
  }

  const absPath = path.resolve(repoRoot, norm);
  const rawContent =
    typeof contentOverride === 'function'
      ? contentOverride()
      : (contentOverride ??
        (fs.existsSync(absPath) && fs.lstatSync(absPath).isFile()
          ? fs.readFileSync(absPath, 'utf8')
          : null));
  if (rawContent === null) return [];

  if (ext === '.py') return probePythonImports(repoRoot, norm, rawContent);
  if (ext === '.go') return probeGoImports(repoRoot, norm, rawContent);
  if (ext === '.rs') return probeRustImports(repoRoot, norm, rawContent);
  if (ext === '.java' || ext === '.kt') {
    return probeJvmImports(repoRoot, norm, rawContent, ext === '.kt' ? 'kt' : 'java');
  }
  if (ext === '.dart') return probeDartImports(repoRoot, norm, rawContent);
  if (ext === '.rb') return probeRubyImports(repoRoot, norm, rawContent);

  const content = isSfc ? extractSfcScripts(rawContent) : rawContent;
  if (!content.trim()) return [];

  const fromDir = path.dirname(absPath);
  const hasPkgJson =
    fs.existsSync(path.join(repoRoot, 'package.json')) ||
    fs.existsSync(path.join(fromDir, 'package.json'));
  const declaredPkgs = hasPkgJson ? readDeclaredPackages(fromDir, repoRoot) : null;
  const ctx = buildRepoResolveContext(repoRoot);

  const issues: ImportIssue[] = [];
  const extracted = extractJsTsSpecifiers(content);
  const exportCache = new Map<string, EffectiveExports>();

  const checkNamedSymbols = (spec: string, line: number, targetRel: string, syms: string[]) => {
    if (syms.length === 0) return;
    const eff = collectEffectiveExports(ctx, targetRel, exportCache);
    if (eff.open) return;
    for (const sym of syms) {
      if (!eff.symbols.has(sym)) {
        issues.push({
          file: norm,
          line,
          specifier: spec,
          kind: 'missing-symbol',
          symbol: sym,
          message: `${norm}:${line} imports symbol '${sym}' from '${spec}' (${targetRel}), which is not exported (inspect via 'lt slice ${targetRel}')`,
        });
      }
    }
  };

  for (const { specifier: spec, line, namedSymbols } of extracted) {
    const res = resolveModuleSpecifier(ctx, norm, spec, 'ts');

    if (res.kind === 'relative') {
      if (!res.resolvedRelPath) {
        issues.push({
          file: norm,
          line,
          specifier: spec,
          kind: 'missing-relative',
          message: `${norm}:${line} imports '${spec}', which does not exist on disk`,
        });
      } else {
        checkNamedSymbols(spec, line, res.resolvedRelPath, namedSymbols);
      }
      continue;
    }

    if (res.kind === 'ts-alias') {
      if (!res.resolvedRelPath) {
        issues.push({
          file: norm,
          line,
          specifier: spec,
          kind: 'missing-relative',
          message: `${norm}:${line} imports tsconfig alias '${spec}', which does not resolve to an existing file`,
        });
      } else {
        checkNamedSymbols(spec, line, res.resolvedRelPath, namedSymbols);
      }
      continue;
    }

    if (res.kind === 'workspace') {
      if (res.resolvedRelPath) {
        checkNamedSymbols(spec, line, res.resolvedRelPath, namedSymbols);
      }
      continue;
    }

    if (
      declaredPkgs &&
      !spec.startsWith('#') &&
      !spec.startsWith('/') &&
      !spec.startsWith('~/') &&
      !spec.startsWith('@/') &&
      !spec.startsWith('node:')
    ) {
      const pkgName = extractPackageRoot(spec);
      if (!NODE_BUILTINS.has(pkgName) && !declaredPkgs.has(pkgName)) {
        const nmPath = path.join(repoRoot, 'node_modules', pkgName);
        if (!fs.existsSync(nmPath)) {
          issues.push({
            file: norm,
            line,
            specifier: spec,
            kind: 'undeclared-package',
            message: `${norm}:${line} imports package '${pkgName}', which is not in package.json or node_modules`,
          });
        }
      }
    }
  }

  return issues;
}
