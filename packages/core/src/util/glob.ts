import picomatch from 'picomatch';

export function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function matchSingleGlob(target: string, pattern: string): boolean {
  const normPat = normalizeRelPath(pattern);
  if (target === normPat) return true;
  // Plain directory path (e.g. `src/auth` or `src/auth/`) matches all files inside it
  if (normPat.length > 0 && !/[*?[\]{}]/.test(normPat) && target.startsWith(`${normPat}/`)) {
    return true;
  }
  if (picomatch.isMatch(target, pattern, { dot: true })) return true;
  // Support literal parentheses in directory names (e.g. Next.js `app/(auth)/**`, `src/my app (v2)/**`)
  if (/[()]/.test(pattern)) {
    const escaped = pattern.replace(/(?<![@!+*?])\(([^()|]+)\)/g, '\\($1\\)');
    if (escaped !== pattern && picomatch.isMatch(target, escaped, { dot: true })) {
      return true;
    }
  }
  return false;
}

/**
 * Matches a relative path against a list of glob patterns with support for `!negation` patterns.
 * Order matters: later `!pattern` negates earlier positive matches.
 */
export function matchGlobList(relPath: string, patterns: string[]): boolean {
  if (patterns.length === 0) return false;
  const target = normalizeRelPath(relPath);
  let matched = false;
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (!pattern) continue;
    if (pattern.startsWith('!')) {
      const inner = pattern.slice(1);
      if (matchSingleGlob(target, inner)) {
        matched = false;
      }
    } else if (matchSingleGlob(target, pattern)) {
      matched = true;
    }
  }
  return matched;
}

export function globsMightOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const posA = a.filter((p) => !p.startsWith('!'));
  const posB = b.filter((p) => !p.startsWith('!'));
  for (const pa of posA) {
    for (const pb of posB) {
      if (pa === pb) return true;
      const prefixA = pa.split('*')[0] ?? '';
      const prefixB = pb.split('*')[0] ?? '';
      if (
        prefixA.length > 0 &&
        prefixB.length > 0 &&
        (prefixA.startsWith(prefixB) || prefixB.startsWith(prefixA))
      ) {
        return true;
      }
      if (picomatch.isMatch(pa.replace(/\*\*.*$/, 'x'), pb, { dot: true })) return true;
      if (picomatch.isMatch(pb.replace(/\*\*.*$/, 'x'), pa, { dot: true })) return true;
    }
  }
  return false;
}

const ALWAYS_BUILD_ARTIFACT_DIRS = new Set([
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.dart_tool',
  '.gradle',
  'coverage',
]);

const ROOT_OR_WORKSPACE_ARTIFACT_DIRS = new Set(['target', 'dist', 'build', 'bin', 'obj']);
const WORKSPACE_PARENT_DIRS = new Set([
  'apps',
  'packages',
  'services',
  'libs',
  'crates',
  'modules',
]);

/**
 * Identifies untracked/dirty generated build/cache directories while avoiding false positives
 * on legitimate developer source subdirectories like `src/build/` or `src/target/`.
 */
export function findUnignoredBuildArtifactPaths(pathsList: string[]): string[] {
  const hits = new Set<string>();
  for (const raw of pathsList) {
    const cleaned = raw.replace(/\\/g, '/').replace(/\/+$/, '');
    const segs = cleaned.split('/').filter(Boolean);
    if (segs.length === 0) continue;

    let matched = false;
    for (let i = 0; i < segs.length; i += 1) {
      if (ALWAYS_BUILD_ARTIFACT_DIRS.has(segs[i]!)) {
        hits.add(`${segs.slice(0, i + 1).join('/')}/`);
        matched = true;
        break;
      }
    }
    if (matched) continue;

    if (ROOT_OR_WORKSPACE_ARTIFACT_DIRS.has(segs[0]!)) {
      hits.add(`${segs[0]}/`);
    } else if (
      segs.length >= 3 &&
      WORKSPACE_PARENT_DIRS.has(segs[0]!) &&
      ROOT_OR_WORKSPACE_ARTIFACT_DIRS.has(segs[2]!)
    ) {
      hits.add(`${segs.slice(0, 3).join('/')}/`);
    }
  }
  return [...hits].sort();
}
