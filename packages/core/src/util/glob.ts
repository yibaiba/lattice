import picomatch from 'picomatch';

export function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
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
      if (picomatch.isMatch(target, inner, { dot: true })) {
        matched = false;
      }
    } else if (picomatch.isMatch(target, pattern, { dot: true })) {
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
