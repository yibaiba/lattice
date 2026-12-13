import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { normalizeRelPath } from '../util/index.js';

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

const CODE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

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

  // Also register workspace package names under packages/* and apps/*
  for (const parent of ['packages', 'apps']) {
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

function resolveRelativeTarget(fromDir: string, specifier: string): boolean {
  const cleaned = specifier.split('?')[0]?.split('#')[0] ?? specifier;
  const rawTarget = path.resolve(fromDir, cleaned);
  if (fs.existsSync(rawTarget) && fs.statSync(rawTarget).isFile()) return true;

  // Handle TypeScript ESM convention: import './foo.js' -> './foo.ts' or './foo.tsx'
  const withoutJs = cleaned.replace(/\.(mjs|cjs|js|jsx)$/, '');
  const baseTarget = path.resolve(fromDir, withoutJs);

  const candidates = [
    `${baseTarget}.ts`,
    `${baseTarget}.tsx`,
    `${baseTarget}.mts`,
    `${baseTarget}.cts`,
    `${baseTarget}.js`,
    `${baseTarget}.mjs`,
    `${baseTarget}.cjs`,
    `${baseTarget}.json`,
    path.join(baseTarget, 'index.ts'),
    path.join(baseTarget, 'index.tsx'),
    path.join(baseTarget, 'index.js'),
    path.join(baseTarget, 'index.mjs'),
  ];

  return candidates.some((c) => fs.existsSync(c) && fs.statSync(c).isFile());
}

function extractPackageRoot(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0] ?? specifier;
}

/**
 * <5ms sub-second anti-hallucination import checker for a single edited file.
 * Immediately catches nonexistent relative imports and hallucinated npm packages.
 */
export function probeFileImports(
  repoRoot: string,
  relFilePath: string,
  contentOverride?: string,
): ImportIssue[] {
  const norm = normalizeRelPath(relFilePath);
  const ext = path.extname(norm).toLowerCase();
  if (!CODE_EXTS.has(ext)) return [];

  const absPath = path.resolve(repoRoot, norm);
  const content =
    contentOverride !== undefined
      ? contentOverride
      : fs.existsSync(absPath)
        ? fs.readFileSync(absPath, 'utf8')
        : null;
  if (content === null) return [];

  const fromDir = path.dirname(absPath);
  const hasPkgJson =
    fs.existsSync(path.join(repoRoot, 'package.json')) ||
    fs.existsSync(path.join(fromDir, 'package.json'));
  const declaredPkgs = hasPkgJson ? readDeclaredPackages(fromDir, repoRoot) : null;

  const issues: ImportIssue[] = [];
  const lines = content.split(/\r?\n/);
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();

    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;

    const specifiers: string[] = [];
    const staticRe =
      /(?:^|\s)(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?from\s+)?['"]([^'"]+)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = staticRe.exec(rawLine)) !== null) {
      if (m[1]) specifiers.push(m[1]);
    }
    const reqRe = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = reqRe.exec(rawLine)) !== null) {
      if (m[1]) specifiers.push(m[1]);
    }

    for (const spec of specifiers) {
      if (spec.startsWith('./') || spec.startsWith('../')) {
        if (!resolveRelativeTarget(fromDir, spec)) {
          issues.push({
            file: norm,
            line: i + 1,
            specifier: spec,
            kind: 'missing-relative',
            message: `${norm}:${i + 1} imports '${spec}', which does not exist on disk`,
          });
        }
      } else if (
        declaredPkgs &&
        !spec.startsWith('#') &&
        !spec.startsWith('/') &&
        !spec.startsWith('~/') &&
        !spec.startsWith('@/') &&
        !spec.startsWith('node:')
      ) {
        const pkgName = extractPackageRoot(spec);
        if (!NODE_BUILTINS.has(pkgName) && !declaredPkgs.has(pkgName)) {
          // Also allow if physically installed in node_modules (transitives / hoisted)
          const nmPath = path.join(repoRoot, 'node_modules', pkgName);
          if (!fs.existsSync(nmPath)) {
            issues.push({
              file: norm,
              line: i + 1,
              specifier: spec,
              kind: 'undeclared-package',
              message: `${norm}:${i + 1} imports package '${pkgName}', which is not in package.json or node_modules`,
            });
          }
        }
      }
    }
  }

  return issues;
}
