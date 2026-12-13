import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import {
  buildRepoResolveContext,
  normalizeRelPath,
  resolveModuleSpecifier,
} from '../util/index.js';

export interface ImportIssue {
  file: string;
  line: number;
  specifier: string;
  kind: 'missing-relative' | 'undeclared-package';
  message: string;
}

const NODE_BUILTINS = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
]);

const JS_TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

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

function extractJsTsSpecifiers(content: string): Array<{ specifier: string; line: number }> {
  const cleaned = stripJsCommentsPreserveLines(content);
  const found: Array<{ specifier: string; line: number }> = [];
  const seen = new Set<string>();

  const push = (specifier: string, matchIdx: number) => {
    const line = lineNumberAt(cleaned, matchIdx);
    const key = `${line}:${specifier}`;
    if (!seen.has(key)) {
      seen.add(key);
      found.push({ specifier, line });
    }
  };

  // Full multiline `import ... from '...'` and `export ... from '...'`
  const fromRe =
    /(?:^|[\n;])\s*(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"\n]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = fromRe.exec(cleaned)) !== null) {
    if (m[1]) push(m[1], m.index + m[0].lastIndexOf(m[1]));
  }

  // Side-effect `import '...'`
  const sideEffectRe = /(?:^|[\n;])\s*import\s+['"]([^'"\n]+)['"]/g;
  while ((m = sideEffectRe.exec(cleaned)) !== null) {
    if (m[1]) push(m[1], m.index + m[0].lastIndexOf(m[1]));
  }

  // CommonJS `require('...')` and dynamic `import('...')`
  const callRe = /\b(?:require|import)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g;
  while ((m = callRe.exec(cleaned)) !== null) {
    if (m[1]) push(m[1], m.index + m[0].lastIndexOf(m[1]));
  }

  return found.sort((a, b) => a.line - b.line);
}

function probePythonImports(repoRoot: string, norm: string, content: string): ImportIssue[] {
  const ctx = buildRepoResolveContext(repoRoot);
  const issues: ImportIssue[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    // Check relative Python imports: `from .foo import bar` / `from ..pkg.mod import baz`
    const relM = trimmed.match(/^from\s+(\.{1,4}[A-Za-z0-9_.]*)\s+import\s+(.+)$/);
    if (!relM?.[1]) continue;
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

    // For `from . import foo` where `.` directory has `foo.py` even without `__init__.py`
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
  }

  return issues;
}

/**
 * <5ms sub-second anti-hallucination import checker for a single edited file.
 * Supports multiline JS/TS imports, `tsconfig.json` `paths` aliases, monorepo workspace packages,
 * and Python relative imports.
 */
export function probeFileImports(
  repoRoot: string,
  relFilePath: string,
  contentOverride?: string,
): ImportIssue[] {
  const norm = normalizeRelPath(relFilePath);
  const ext = path.extname(norm).toLowerCase();
  if (!JS_TS_EXTS.has(ext) && ext !== '.py') return [];

  const absPath = path.resolve(repoRoot, norm);
  const content =
    contentOverride !== undefined
      ? contentOverride
      : fs.existsSync(absPath)
        ? fs.readFileSync(absPath, 'utf8')
        : null;
  if (content === null) return [];

  if (ext === '.py') {
    return probePythonImports(repoRoot, norm, content);
  }

  const fromDir = path.dirname(absPath);
  const hasPkgJson =
    fs.existsSync(path.join(repoRoot, 'package.json')) ||
    fs.existsSync(path.join(fromDir, 'package.json'));
  const declaredPkgs = hasPkgJson ? readDeclaredPackages(fromDir, repoRoot) : null;
  const ctx = buildRepoResolveContext(repoRoot);

  const issues: ImportIssue[] = [];
  const extracted = extractJsTsSpecifiers(content);

  for (const { specifier: spec, line } of extracted) {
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
      }
      continue;
    }

    if (res.kind === 'workspace') {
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
