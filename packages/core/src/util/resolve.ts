import fs from 'node:fs';
import path from 'node:path';
import { normalizeRelPath } from './glob.js';

export interface TsPathMapping {
  prefix: string;
  suffix: string;
  targets: string[];
  baseDirAbs: string;
  configDirAbs: string;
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
  rootBaseUrls: string[];
  tsPathsCache: Map<string, { paths: TsPathMapping[]; baseUrls: string[] }>;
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

const TS_JS_CONFIG_NAMES = [
  'tsconfig.json',
  'tsconfig.app.json',
  'tsconfig.web.json',
  'tsconfig.base.json',
  'jsconfig.json',
] as const;

interface ParsedTsConfigInfo {
  paths: TsPathMapping[];
  baseUrls: string[];
}

function resolveTsconfigRefPath(fromDirAbs: string, ref: string): string | null {
  if (!ref.startsWith('.')) return null;
  const raw = path.resolve(fromDirAbs, ref);
  if (fs.existsSync(raw) && fs.statSync(raw).isFile()) return raw;
  if (fs.existsSync(raw) && fs.statSync(raw).isDirectory()) {
    const nested = path.join(raw, 'tsconfig.json');
    if (fs.existsSync(nested) && fs.statSync(nested).isFile()) return nested;
  }
  const withJson = raw.endsWith('.json') ? raw : `${raw}.json`;
  if (fs.existsSync(withJson) && fs.statSync(withJson).isFile()) return withJson;
  return null;
}

function parseTsconfigPathsFromFile(
  tsconfigPath: string,
  visited = new Set<string>(),
): ParsedTsConfigInfo {
  if (!fs.existsSync(tsconfigPath)) return { paths: [], baseUrls: [] };
  const canonical = path.resolve(tsconfigPath);
  if (visited.has(canonical)) return { paths: [], baseUrls: [] };
  visited.add(canonical);

  try {
    const raw = fs.readFileSync(canonical, 'utf8');
    const parsed = JSON.parse(stripJsoncComments(raw)) as {
      extends?: string | string[];
      references?: Array<{ path?: string }>;
      compilerOptions?: {
        baseUrl?: string;
        paths?: Record<string, string[]>;
      };
    };

    const dirAbs = path.dirname(canonical);
    const mappings: TsPathMapping[] = [];
    const baseUrls: string[] = [];

    if (
      typeof parsed.compilerOptions?.baseUrl === 'string' &&
      parsed.compilerOptions.baseUrl.trim()
    ) {
      baseUrls.push(path.resolve(dirAbs, parsed.compilerOptions.baseUrl.trim()));
    }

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
            configDirAbs: dirAbs,
          });
        } else {
          mappings.push({
            prefix: pattern,
            suffix: '',
            targets,
            baseDirAbs,
            configDirAbs: dirAbs,
          });
        }
      }
    }

    // Follow `extends` (string or TS 5.0+ string[])
    const extendsList = Array.isArray(parsed.extends)
      ? parsed.extends
      : typeof parsed.extends === 'string'
        ? [parsed.extends]
        : [];
    for (const ext of extendsList) {
      if (typeof ext !== 'string') continue;
      const extPath = resolveTsconfigRefPath(dirAbs, ext);
      if (extPath) {
        const sub = parseTsconfigPathsFromFile(extPath, visited);
        mappings.push(...sub.paths);
        baseUrls.push(...sub.baseUrls);
      }
    }

    // Follow Vite/Vue/React project `references` (e.g. `tsconfig.app.json`) in same directory
    if (Array.isArray(parsed.references)) {
      for (const ref of parsed.references) {
        if (typeof ref?.path !== 'string') continue;
        const refPath = resolveTsconfigRefPath(dirAbs, ref.path);
        if (refPath && path.dirname(refPath) === dirAbs) {
          const sub = parseTsconfigPathsFromFile(refPath, visited);
          mappings.push(...sub.paths);
          baseUrls.push(...sub.baseUrls);
        }
      }
    }

    return { paths: mappings, baseUrls: [...new Set(baseUrls)] };
  } catch {
    return { paths: [], baseUrls: [] };
  }
}

function collectTsConfigInDir(dirAbs: string): ParsedTsConfigInfo {
  const visited = new Set<string>();
  const paths: TsPathMapping[] = [];
  const baseUrls: string[] = [];
  for (const name of TS_JS_CONFIG_NAMES) {
    const filePath = path.join(dirAbs, name);
    if (!fs.existsSync(filePath)) continue;
    const sub = parseTsconfigPathsFromFile(filePath, visited);
    paths.push(...sub.paths);
    baseUrls.push(...sub.baseUrls);
  }
  return { paths, baseUrls: [...new Set(baseUrls)] };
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

  const rootConfig = collectTsConfigInDir(repoRootAbs);

  return {
    repoRootAbs,
    workspaces,
    rootTsPaths: rootConfig.paths,
    rootBaseUrls: rootConfig.baseUrls,
    tsPathsCache: new Map(),
  };
}

function getTsConfigForDir(
  ctx: RepoResolveContext,
  fromDirAbs: string,
): { paths: TsPathMapping[]; baseUrls: string[] } {
  const cached = ctx.tsPathsCache.get(fromDirAbs);
  if (cached) return cached;

  const collectedPaths: TsPathMapping[] = [];
  const collectedBaseUrls: string[] = [];
  let cur = fromDirAbs;
  while (true) {
    if (cur !== ctx.repoRootAbs) {
      const hasConfig = TS_JS_CONFIG_NAMES.some((n) => fs.existsSync(path.join(cur, n)));
      if (hasConfig) {
        const local = collectTsConfigInDir(cur);
        collectedPaths.push(...local.paths);
        collectedBaseUrls.push(...local.baseUrls);
        break;
      }
    }
    if (cur === ctx.repoRootAbs || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }
  const merged = {
    paths: [...collectedPaths, ...ctx.rootTsPaths],
    baseUrls: [...new Set([...collectedBaseUrls, ...ctx.rootBaseUrls])],
  };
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

    // 2. tsconfig/jsconfig `paths` alias (try all matching mappings before reporting missing)
    const tsCfg = getTsConfigForDir(ctx, fromDirAbs);
    let matchedAnyAlias = false;
    for (const m of tsCfg.paths) {
      const isWildcard = m.targets.some((t) => t.includes('*'));
      if (isWildcard) {
        if (cleaned.startsWith(m.prefix) && cleaned.endsWith(m.suffix)) {
          matchedAnyAlias = true;
          const captured = cleaned.slice(m.prefix.length, cleaned.length - m.suffix.length);
          for (const tpl of m.targets) {
            const relTarget = tpl.replace('*', captured);
            const targetAbs =
              resolveFileCandidateAbs(path.resolve(m.baseDirAbs, relTarget)) ??
              (m.configDirAbs !== m.baseDirAbs
                ? resolveFileCandidateAbs(path.resolve(m.configDirAbs, relTarget))
                : null);
            if (targetAbs && targetAbs.startsWith(ctx.repoRootAbs)) {
              return {
                resolvedRelPath: normalizeRelPath(path.relative(ctx.repoRootAbs, targetAbs)),
                kind: 'ts-alias',
                matchedAlias: true,
              };
            }
          }
        }
      } else if (cleaned === m.prefix) {
        matchedAnyAlias = true;
        for (const tpl of m.targets) {
          const targetAbs =
            resolveFileCandidateAbs(path.resolve(m.baseDirAbs, tpl)) ??
            (m.configDirAbs !== m.baseDirAbs
              ? resolveFileCandidateAbs(path.resolve(m.configDirAbs, tpl))
              : null);
          if (targetAbs && targetAbs.startsWith(ctx.repoRootAbs)) {
            return {
              resolvedRelPath: normalizeRelPath(path.relative(ctx.repoRootAbs, targetAbs)),
              kind: 'ts-alias',
              matchedAlias: true,
            };
          }
        }
      }
    }
    if (matchedAnyAlias) {
      return { resolvedRelPath: null, kind: 'ts-alias', matchedAlias: true };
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

    // 4. Bare `compilerOptions.baseUrl` local module resolution (e.g. `baseUrl: "src"` -> `components/Button`)
    if (!cleaned.startsWith('node:') && !cleaned.startsWith('#')) {
      for (const baseDirAbs of tsCfg.baseUrls) {
        const targetAbs = resolveFileCandidateAbs(path.resolve(baseDirAbs, cleaned));
        if (targetAbs && targetAbs.startsWith(ctx.repoRootAbs)) {
          return {
            resolvedRelPath: normalizeRelPath(path.relative(ctx.repoRootAbs, targetAbs)),
            kind: 'ts-alias',
            matchedAlias: true,
          };
        }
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
