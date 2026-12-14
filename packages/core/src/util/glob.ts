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
