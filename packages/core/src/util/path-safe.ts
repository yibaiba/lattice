import fs from 'node:fs';
import path from 'node:path';
import { normalizeRelPath } from './glob.js';

export interface RepoPathResolution {
  /** True iff the real filesystem target (after resolving symlinks) stays inside repoRoot. */
  withinRepo: boolean;
  /** True iff the lexical path appears inside repoRoot, but a symlink redirects it outside repoRoot. */
  escapedViaSymlink: boolean;
  /** Repo-relative POSIX path when withinRepo is true; otherwise normalized real/lexical path. */
  relPath: string;
  /** Resolved lexical absolute path. */
  absPath: string;
  /** Real absolute path after resolving existing symlinks (including ancestor symlinks for new files). */
  realPath: string;
}

function isSubpath(baseAbs: string, targetAbs: string): boolean {
  const rel = path.relative(baseAbs, targetAbs);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveRealWithAncestors(absPath: string): string {
  let probe = absPath;
  const trailing: string[] = [];
  while (true) {
    if (fs.existsSync(probe)) {
      try {
        const realBase = fs.realpathSync(probe);
        return trailing.length > 0 ? path.join(realBase, ...trailing.reverse()) : realBase;
      } catch {
        return absPath;
      }
    }
    const parent = path.dirname(probe);
    if (parent === probe) return absPath;
    trailing.push(path.basename(probe));
    probe = parent;
  }
}

/**
 * Safely resolves a relative or absolute path against `repoRoot`, preventing both:
 * 1. Sibling-directory prefix collisions (`/tmp/repo-secret` matching `/tmp/repo`)
 * 2. Symlink escapes (both file symlinks and ancestor directory symlinks pointing outside `repoRoot`)
 */
export function resolvePathWithinRepo(repoRoot: string, rawPath: string): RepoPathResolution {
  const lexicalRoot = path.resolve(repoRoot);
  let realRoot = lexicalRoot;
  try {
    if (fs.existsSync(lexicalRoot)) {
      realRoot = fs.realpathSync(lexicalRoot);
    }
  } catch {
    // Fallback to lexical root
  }

  const trimmed = rawPath.trim();
  const absPath = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(lexicalRoot, trimmed);
  const realPath = resolveRealWithAncestors(absPath);

  const lexicalInside = isSubpath(lexicalRoot, absPath) || isSubpath(realRoot, absPath);
  const realInside = isSubpath(realRoot, realPath);

  if (realInside) {
    return {
      withinRepo: true,
      escapedViaSymlink: false,
      relPath: normalizeRelPath(path.relative(realRoot, realPath)),
      absPath,
      realPath,
    };
  }

  return {
    withinRepo: false,
    escapedViaSymlink: lexicalInside && !realInside,
    relPath: normalizeRelPath(realPath),
    absPath,
    realPath,
  };
}

/**
 * Truncates a UTF-8 string to at most `maxBytes` bytes without splitting multi-byte
 * characters (CJK, emoji, etc.) into U+FFFD replacement glyphs.
 */
export function truncateUtf8Bytes(text: string, maxBytes: number, suffix = ''): string {
  if (maxBytes <= 0) return suffix;
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8') + suffix;
}
