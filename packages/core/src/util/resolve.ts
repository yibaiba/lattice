import fs from 'node:fs';
import path from 'node:path';
import { normalizeRelPath } from './glob.js';

export interface TsPathMapping {
  prefix: string;
  suffix: string;
  targets: string[];
  baseDirAbs: string;
}

export interface WorkspacePackageInfo {
  name: string;
  dirRel: string;
  dirAbs: string;
  entryRel: string | null;
}

export interface RepoResolveContext {
  repoRootAbs: string;
  workspaces: Map<string, WorkspacePackageInfo>;
  rootTsPaths: TsPathMapping[];
  tsPathsCache: Map<string, TsPathMapping[]>;
}

/**
 * Strips `//` and `/* ... *\/` comments and trailing commas from JSONC (`tsconfig.json`)
 * without corrupting glob strings like `"@app/*": ["src/app/*"]`.
 */
export function stripJsoncComments(raw: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  let quote = '"';

  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];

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

    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        if (raw[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out.replace(/,\s*([}\]])/g, '$1');
}

function parseTsconfigPathsFromFile(tsconfigPath: string): TsPathMapping[] {
  if (!fs.existsSync(tsconfigPath)) return [];
  try {
    const raw = fs.readFileSync(tsconfigPath, 'utf8');
    const parsed = JSON.parse(stripJsoncComments(raw)) as {
      extends?: string;
      compilerOptions?: {
        baseUrl?: string;
        paths?: Record<string, string[]>;
      };
    };

    const dirAbs = path.dirname(tsconfigPath);
    const mappings: TsPathMapping[] = [];

    if (parsed.compilerOptions?.paths) {
      const baseDirAbs = parsed.compilerOptions.baseUrl
        ? path.resolve(dirAbs, parsed.compilerOptions.baseUrl)
        : dirAbs;
      for (const [pattern, targets] of Object.entries(parsed.compilerOptions.paths)) {
        if (!Array.isArray(targets) || targets.length === 0) continue;
        const starIdx = pattern.indexOf('*');
        if (starIdx >= 0) {
          mappings.push({
            prefix: pattern.slice(0, starIdx),
            suffix: pattern.slice(starIdx + 1),
            targets,
            baseDirAbs,
          });
        } else {
          mappings.push({
            prefix: pattern,
            suffix: '',
            targets,
            baseDirAbs,
          });
        }
      }
    }

    if (typeof parsed.extends === 'string' && parsed.extends.startsWith('.')) {
      const extPath = path.resolve(
        dirAbs,
        parsed.extends.endsWith('.json') ? parsed.extends : `${parsed.extends}.json`,
      );
      if (extPath !== tsconfigPath && fs.existsSync(extPath)) {
        mappings.push(...parseTsconfigPathsFromFile(extPath));
      }
    }

    return mappings;
  } catch {
    return [];
  }
}

function resolveFileCandidateAbs(baseAbs: string): string | null {
  if (fs.existsSync(baseAbs) && fs.statSync(baseAbs).isFile()) return baseAbs;
  const stripped = baseAbs.replace(/\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i, '');
  const candidates = [
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.cts`,
    `${stripped}.js`,
    `${stripped}.jsx`,
    `${stripped}.mjs`,
    `${stripped}.cjs`,
    `${stripped}.vue`,
    `${stripped}.svelte`,
    `${stripped}.json`,
    path.join(stripped, 'index.ts'),
    path.join(stripped, 'index.tsx'),
    path.join(stripped, 'index.mts'),
    path.join(stripped, 'index.js'),
    path.join(stripped, 'index.mjs'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function detectWorkspaceEntryRel(repoRootAbs: string, pkgDirAbs: string): string | null {
  const candidates = [
    path.join(pkgDirAbs, 'src', 'index.ts'),
    path.join(pkgDirAbs, 'src', 'index.tsx'),
    path.join(pkgDirAbs, 'src', 'main.ts'),
    path.join(pkgDirAbs, 'src', 'index.js'),
    path.join(pkgDirAbs, 'index.ts'),
    path.join(pkgDirAbs, 'index.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return normalizeRelPath(path.relative(repoRootAbs, c));
    }
  }
  return null;
}

/**
 * Discovers monorepo workspace packages (`packages/*`, `apps/*`, `libs/*`, `services/*`)
 * and `tsconfig.json` path aliases for cross-package Blast Radius and zero-false-positive import probing.
 */
export function buildRepoResolveContext(repoRoot: string): RepoResolveContext {
  const repoRootAbs = path.resolve(repoRoot);
  const workspaces = new Map<string, WorkspacePackageInfo>();

  for (const parent of ['packages', 'apps', 'libs', 'services']) {
    const parentAbs = path.join(repoRootAbs, parent);
    if (!fs.existsSync(parentAbs)) continue;
    try {
      for (const entry of fs.readdirSync(parentAbs, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dirAbs = path.join(parentAbs, entry.name);
        const pkgPath = path.join(dirAbs, 'package.json');
        if (!fs.existsSync(pkgPath)) continue;
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: string };
          if (!pkg.name) continue;
          workspaces.set(pkg.name, {
            name: pkg.name,
            dirRel: normalizeRelPath(path.relative(repoRootAbs, dirAbs)),
            dirAbs,
            entryRel: detectWorkspaceEntryRel(repoRootAbs, dirAbs),
          });
        } catch {
          // Ignore malformed package.json
        }
      }
    } catch {
      // Ignore unreadable dir
    }
  }

  const rootTsPaths = [
    ...parseTsconfigPathsFromFile(path.join(repoRootAbs, 'tsconfig.json')),
    ...parseTsconfigPathsFromFile(path.join(repoRootAbs, 'tsconfig.base.json')),
  ];

  return {
    repoRootAbs,
    workspaces,
    rootTsPaths,
    tsPathsCache: new Map(),
  };
}

function getTsPathsForDir(ctx: RepoResolveContext, fromDirAbs: string): TsPathMapping[] {
  const cached = ctx.tsPathsCache.get(fromDirAbs);
  if (cached) return cached;

  const collected: TsPathMapping[] = [];
  let cur = fromDirAbs;
  while (true) {
    const tsPath = path.join(cur, 'tsconfig.json');
    if (cur !== ctx.repoRootAbs && fs.existsSync(tsPath)) {
      collected.push(...parseTsconfigPathsFromFile(tsPath));
      break;
    }
    if (cur === ctx.repoRootAbs || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }
  const merged = [...collected, ...ctx.rootTsPaths];
  ctx.tsPathsCache.set(fromDirAbs, merged);
  return merged;
}

function findAncestorMarkerDirs(
  repoRootAbs: string,
  fromDirAbs: string,
  markers: string[],
): string[] {
  const dirs: string[] = [];
  let cur = fromDirAbs;
  while (true) {
    for (const marker of markers) {
      if (fs.existsSync(path.join(cur, marker))) {
        dirs.push(cur);
        break;
      }
    }
    if (cur === repoRootAbs || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }
  if (!dirs.includes(repoRootAbs)) dirs.push(repoRootAbs);
  return dirs;
}

function resolveRustPathUnder(
  baseDirAbs: string,
  segments: string[],
  repoRootAbs: string,
): string | null {
  const trySegs = (segs: string[]): string | null => {
    if (segs.length === 0) return null;
    const rel = segs.join(path.sep);
    for (const cand of [path.join(baseDirAbs, `${rel}.rs`), path.join(baseDirAbs, rel, 'mod.rs')]) {
      if (cand.startsWith(repoRootAbs) && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return normalizeRelPath(path.relative(repoRootAbs, cand));
      }
    }
    return null;
  };
  return trySegs(segments) ?? (segments.length > 1 ? trySegs(segments.slice(0, -1)) : null);
}

export interface ModuleResolutionResult {
  resolvedRelPath: string | null;
  kind: 'relative' | 'ts-alias' | 'workspace' | 'python-local' | 'external';
  matchedAlias: boolean;
}

/**
 * Resolves relative, `tsconfig` `paths`, monorepo workspace package, and local Python imports
 * into repo-relative source file paths.
 */
export function resolveModuleSpecifier(
  ctx: RepoResolveContext,
  fromRelPath: string,
  specifier: string,
  lang: string,
): ModuleResolutionResult {
  const cleaned = specifier.split('?')[0]?.split('#')[0]?.trim() ?? specifier.trim();
  const fromAbs = path.resolve(ctx.repoRootAbs, fromRelPath);
  const fromDirAbs = path.dirname(fromAbs);

  if (lang === 'ts' || lang === 'js' || lang === 'vue' || lang === 'svelte') {
    // 1. Relative import
    if (cleaned.startsWith('./') || cleaned.startsWith('../')) {
      const targetAbs = resolveFileCandidateAbs(path.resolve(fromDirAbs, cleaned));
      if (targetAbs && targetAbs.startsWith(ctx.repoRootAbs)) {
        return {
          resolvedRelPath: normalizeRelPath(path.relative(ctx.repoRootAbs, targetAbs)),
          kind: 'relative',
          matchedAlias: false,
        };
      }
      return { resolvedRelPath: null, kind: 'relative', matchedAlias: false };
    }

    // 2. tsconfig.json `paths` alias
    const tsPaths = getTsPathsForDir(ctx, fromDirAbs);
    for (const m of tsPaths) {
      const isWildcard = m.targets.some((t) => t.includes('*'));
      if (isWildcard) {
        if (cleaned.startsWith(m.prefix) && cleaned.endsWith(m.suffix)) {
          const captured = cleaned.slice(m.prefix.length, cleaned.length - m.suffix.length);
          for (const tpl of m.targets) {
            const relTarget = tpl.replace('*', captured);
            const targetAbs = resolveFileCandidateAbs(path.resolve(m.baseDirAbs, relTarget));
            if (targetAbs && targetAbs.startsWith(ctx.repoRootAbs)) {
              return {
                resolvedRelPath: normalizeRelPath(path.relative(ctx.repoRootAbs, targetAbs)),
                kind: 'ts-alias',
                matchedAlias: true,
              };
            }
          }
          return { resolvedRelPath: null, kind: 'ts-alias', matchedAlias: true };
        }
      } else if (cleaned === m.prefix) {
        for (const tpl of m.targets) {
          const targetAbs = resolveFileCandidateAbs(path.resolve(m.baseDirAbs, tpl));
          if (targetAbs && targetAbs.startsWith(ctx.repoRootAbs)) {
            return {
              resolvedRelPath: normalizeRelPath(path.relative(ctx.repoRootAbs, targetAbs)),
              kind: 'ts-alias',
              matchedAlias: true,
            };
          }
        }
        return { resolvedRelPath: null, kind: 'ts-alias', matchedAlias: true };
      }
    }

    // 3. Monorepo workspace package (exact root or subpath like `@lattice/core/hook-fast`)
    for (const [pkgName, info] of ctx.workspaces) {
      if (cleaned === pkgName) {
        return {
          resolvedRelPath: info.entryRel,
          kind: 'workspace',
          matchedAlias: true,
        };
      }
      if (cleaned.startsWith(`${pkgName}/`)) {
        const subpath = cleaned.slice(pkgName.length + 1);
        const candidates = [
          path.join(info.dirAbs, 'src', subpath),
          path.join(info.dirAbs, subpath),
        ];
        for (const base of candidates) {
          const hit = resolveFileCandidateAbs(base);
          if (hit && hit.startsWith(ctx.repoRootAbs)) {
            return {
              resolvedRelPath: normalizeRelPath(path.relative(ctx.repoRootAbs, hit)),
              kind: 'workspace',
              matchedAlias: true,
            };
          }
        }
        // Fallback to package entry for custom exports subpaths (e.g. `@lattice/core/hook-fast`)
        return {
          resolvedRelPath: info.entryRel,
          kind: 'workspace',
          matchedAlias: true,
        };
      }
    }

    return { resolvedRelPath: null, kind: 'external', matchedAlias: false };
  }

  if (lang === 'py') {
    const dirPosix = path.posix.dirname(normalizeRelPath(fromRelPath));
    const dotPrefix = cleaned.match(/^(\.+)(.*)$/);
    if (dotPrefix) {
      const dots = dotPrefix[1]!.length;
      const modPart = dotPrefix[2] ?? '';
      let cur = dirPosix;
      for (let i = 1; i < dots; i++) cur = path.posix.dirname(cur);
      const baseDir = cur === '.' ? '' : cur;
      const relMod = modPart.replace(/\./g, '/');
      const joined = normalizeRelPath(
        baseDir ? (relMod ? path.posix.join(baseDir, relMod) : baseDir) : relMod,
      );
      const candidates = relMod
        ? [`${joined}.py`, `${joined}/__init__.py`]
        : [joined ? `${joined}/__init__.py` : '__init__.py'];
      for (const rel of candidates) {
        if (!rel || rel.startsWith('..')) continue;
        const abs = path.join(ctx.repoRootAbs, rel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          return {
            resolvedRelPath: normalizeRelPath(rel),
            kind: 'python-local',
            matchedAlias: false,
          };
        }
      }
      return { resolvedRelPath: null, kind: 'python-local', matchedAlias: false };
    }

    const relMod = cleaned.replace(/\./g, '/');
    const pyRoots = findAncestorMarkerDirs(ctx.repoRootAbs, fromDirAbs, [
      'pyproject.toml',
      'setup.py',
      'setup.cfg',
      'pytest.ini',
    ]);
    for (const pyRoot of pyRoots) {
      for (const sub of ['', 'src']) {
        const base = sub ? path.join(pyRoot, sub) : pyRoot;
        for (const cand of [
          path.join(base, `${relMod}.py`),
          path.join(base, relMod, '__init__.py'),
        ]) {
          if (
            cand.startsWith(ctx.repoRootAbs) &&
            fs.existsSync(cand) &&
            fs.statSync(cand).isFile()
          ) {
            return {
              resolvedRelPath: normalizeRelPath(path.relative(ctx.repoRootAbs, cand)),
              kind: 'python-local',
              matchedAlias: false,
            };
          }
        }
      }
    }
  }

  if (lang === 'go') {
    const goRoots = findAncestorMarkerDirs(ctx.repoRootAbs, fromDirAbs, ['go.mod']);
    for (const goRoot of goRoots) {
      const goModPath = path.join(goRoot, 'go.mod');
      if (!fs.existsSync(goModPath)) continue;
      try {
        const raw = fs.readFileSync(goModPath, 'utf8');
        const modM = raw.match(/^\s*module\s+(\S+)/m);
        const modPath = modM?.[1]?.trim();
        if (!modPath) continue;
        if (cleaned === modPath || cleaned.startsWith(`${modPath}/`)) {
          const sub = cleaned.slice(modPath.length).replace(/^\/+/, '');
          const pkgDirAbs = sub ? path.join(goRoot, sub) : goRoot;
          if (
            pkgDirAbs.startsWith(ctx.repoRootAbs) &&
            fs.existsSync(pkgDirAbs) &&
            fs.statSync(pkgDirAbs).isDirectory()
          ) {
            const goFiles = fs
              .readdirSync(pkgDirAbs)
              .filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'))
              .sort();
            if (goFiles[0]) {
              return {
                resolvedRelPath: normalizeRelPath(
                  path.relative(ctx.repoRootAbs, path.join(pkgDirAbs, goFiles[0])),
                ),
                kind: 'relative',
                matchedAlias: false,
              };
            }
          }
        }
      } catch {
        // Ignore unreadable go.mod
      }
    }
  }

  if (lang === 'rs') {
    const normalizeRustSegs = (raw: string): string[] =>
      raw
        .replace(/::\{[\s\S]*$/, '')
        .replace(/\s+as\s+\w+$/, '')
        .split('::')
        .filter((s) => Boolean(s) && s !== '*');
    if (cleaned.startsWith('mod:')) {
      const modName = cleaned.slice(4).trim();
      const hit = resolveRustPathUnder(fromDirAbs, [modName], ctx.repoRootAbs);
      if (hit) return { resolvedRelPath: hit, kind: 'relative', matchedAlias: false };
    } else if (cleaned.startsWith('crate::')) {
      const segs = normalizeRustSegs(cleaned.slice('crate::'.length));
      const cargoRoots = findAncestorMarkerDirs(ctx.repoRootAbs, fromDirAbs, ['Cargo.toml']);
      for (const cargoRoot of cargoRoots) {
        const hit = resolveRustPathUnder(path.join(cargoRoot, 'src'), segs, ctx.repoRootAbs);
        if (hit) return { resolvedRelPath: hit, kind: 'relative', matchedAlias: false };
      }
    } else if (cleaned.startsWith('super::')) {
      const segs = normalizeRustSegs(cleaned.slice('super::'.length));
      const hit = resolveRustPathUnder(path.dirname(fromDirAbs), segs, ctx.repoRootAbs);
      if (hit) return { resolvedRelPath: hit, kind: 'relative', matchedAlias: false };
    } else if (cleaned.startsWith('self::')) {
      const segs = normalizeRustSegs(cleaned.slice('self::'.length));
      const hit = resolveRustPathUnder(fromDirAbs, segs, ctx.repoRootAbs);
      if (hit) return { resolvedRelPath: hit, kind: 'relative', matchedAlias: false };
    }
  }

  if (lang === 'java' || lang === 'kt') {
    const relMod = cleaned.replace(/\./g, '/');
    const exts = lang === 'kt' ? ['.kt', '.java'] : ['.java', '.kt'];
    const jvmRoots = findAncestorMarkerDirs(ctx.repoRootAbs, fromDirAbs, [
      'pom.xml',
      'build.gradle.kts',
      'build.gradle',
    ]);
    const subRoots = [
      'src/main/java',
      'src/main/kotlin',
      'src/test/java',
      'src/test/kotlin',
      'src',
      '',
    ];
    for (const jvmRoot of jvmRoots) {
      for (const sub of subRoots) {
        const base = sub ? path.join(jvmRoot, sub) : jvmRoot;
        for (const ext of exts) {
          const abs = path.join(base, `${relMod}${ext}`);
          if (abs.startsWith(ctx.repoRootAbs) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            return {
              resolvedRelPath: normalizeRelPath(path.relative(ctx.repoRootAbs, abs)),
              kind: 'relative',
              matchedAlias: false,
            };
          }
        }
      }
    }
  }

  if (lang === 'dart') {
    if (cleaned.startsWith('dart:')) {
      return { resolvedRelPath: null, kind: 'external', matchedAlias: false };
    }
    if (cleaned.startsWith('package:')) {
      const rest = cleaned.slice('package:'.length);
      const slashIdx = rest.indexOf('/');
      if (slashIdx > 0) {
        const pkgName = rest.slice(0, slashIdx);
        const subPath = rest.slice(slashIdx + 1);
        const dartRoots = findAncestorMarkerDirs(ctx.repoRootAbs, fromDirAbs, ['pubspec.yaml']);
        for (const dartRoot of dartRoots) {
          const pubspecPath = path.join(dartRoot, 'pubspec.yaml');
          if (!fs.existsSync(pubspecPath)) continue;
          try {
            const raw = fs.readFileSync(pubspecPath, 'utf8');
            const nameM = raw.match(/^\s*name:\s*([A-Za-z0-9_]+)/m);
            if (nameM?.[1] === pkgName) {
              const abs = path.resolve(dartRoot, 'lib', subPath);
              if (
                abs.startsWith(ctx.repoRootAbs) &&
                fs.existsSync(abs) &&
                fs.statSync(abs).isFile()
              ) {
                return {
                  resolvedRelPath: normalizeRelPath(path.relative(ctx.repoRootAbs, abs)),
                  kind: 'relative',
                  matchedAlias: false,
                };
              }
              return { resolvedRelPath: null, kind: 'relative', matchedAlias: false };
            }
          } catch {
            // Ignore unreadable pubspec.yaml
          }
        }
      }
      return { resolvedRelPath: null, kind: 'external', matchedAlias: false };
    }
    const baseAbs = path.resolve(fromDirAbs, cleaned);
    for (const cand of [baseAbs, `${baseAbs}.dart`]) {
      if (cand.startsWith(ctx.repoRootAbs) && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return {
          resolvedRelPath: normalizeRelPath(path.relative(ctx.repoRootAbs, cand)),
          kind: 'relative',
          matchedAlias: false,
        };
      }
    }
    return { resolvedRelPath: null, kind: 'relative', matchedAlias: false };
  }

  if (lang === 'rb') {
    const isRel =
      cleaned.startsWith('rel:') || cleaned.startsWith('./') || cleaned.startsWith('../');
    if (isRel) {
      const relSpec = cleaned.startsWith('rel:') ? cleaned.slice(4) : cleaned;
      const baseAbs = path.resolve(fromDirAbs, relSpec);
      for (const cand of [baseAbs, `${baseAbs}.rb`]) {
        if (cand.startsWith(ctx.repoRootAbs) && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return {
            resolvedRelPath: normalizeRelPath(path.relative(ctx.repoRootAbs, cand)),
            kind: 'relative',
            matchedAlias: false,
          };
        }
      }
      return { resolvedRelPath: null, kind: 'relative', matchedAlias: false };
    }
  }

  if (lang === 'php') {
    const relMod = cleaned.replace(/^\\+/, '').replace(/\\/g, '/');
    const phpRoots = findAncestorMarkerDirs(ctx.repoRootAbs, fromDirAbs, ['composer.json']);
    for (const phpRoot of phpRoots) {
      const candidates = [path.join(phpRoot, `${relMod}.php`)];
      if (relMod.startsWith('App/')) {
        candidates.unshift(path.join(phpRoot, 'app', `${relMod.slice(4)}.php`));
      }
      if (relMod.includes('/')) {
        const afterFirst = relMod.slice(relMod.indexOf('/') + 1);
        candidates.push(path.join(phpRoot, 'src', `${afterFirst}.php`));
      }
      for (const cand of candidates) {
        if (cand.startsWith(ctx.repoRootAbs) && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return {
            resolvedRelPath: normalizeRelPath(path.relative(ctx.repoRootAbs, cand)),
            kind: 'relative',
            matchedAlias: false,
          };
        }
      }
    }
  }

  return { resolvedRelPath: null, kind: 'external', matchedAlias: false };
}
