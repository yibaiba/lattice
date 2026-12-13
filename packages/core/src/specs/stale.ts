import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { LivingSpecFrontmatterSchema } from '../schema/index.js';
import {
  countCommitsBetween,
  getHeadSha,
  normalizeRelPath,
  parseFrontmatter,
  sha256,
  stringifyFrontmatter,
  type RepoPaths,
} from '../util/index.js';
import { nowIso } from '../util/id.js';

export interface StaleSpecReport {
  relPath: string;
  domain: string;
  verifiedAtSha: string | null;
  commitsSinceVerified: number;
  threshold: number;
  stale: boolean;
  tracks: string[];
}

export function listLivingSpecFiles(paths: RepoPaths): string[] {
  if (!fs.existsSync(paths.specsDir)) return [];
  const results: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'changes') continue;
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        results.push(full);
      }
    }
  };
  walk(paths.specsDir);
  return results.sort();
}

export function indexLivingSpecs(db: DatabaseSync, paths: RepoPaths): number {
  const files = listLivingSpecFiles(paths);
  let indexed = 0;

  for (const abs of files) {
    const relPath = normalizeRelPath(path.relative(paths.worktreeRoot, abs));
    const raw = fs.readFileSync(abs, 'utf8');
    const hash = sha256(raw);
    const existing = db
      .prepare('SELECT content_sha FROM specs_index WHERE rel_path = ?')
      .get(relPath) as { content_sha: string } | undefined;
    if (existing?.content_sha === hash) continue;

    const { data, body } = parseFrontmatter<Record<string, unknown>>(raw);
    const fallbackDomain = path.basename(abs, '.md');
    const fm = LivingSpecFrontmatterSchema.safeParse({ domain: fallbackDomain, ...data });
    const domain = fm.success ? fm.data.domain : fallbackDomain;
    const tracks = fm.success ? fm.data.tracks : [];
    const verifiedAtSha = fm.success ? (fm.data.verifiedAtSha ?? null) : null;
    const threshold = fm.success ? fm.data.staleThresholdCommits : 10;

    db.prepare(
      `INSERT OR REPLACE INTO specs_index(
        rel_path, domain, tracks_json, verified_at_sha, stale_threshold, content_sha, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(relPath, domain, JSON.stringify(tracks), verifiedAtSha, threshold, hash, nowIso());

    db.prepare('DELETE FROM specs_fts WHERE rel_path = ?').run(relPath);
    db.prepare('INSERT INTO specs_fts(rel_path, domain, body) VALUES (?, ?, ?)').run(
      relPath,
      domain,
      body,
    );
    indexed += 1;
  }

  return indexed;
}

export function checkStaleSpecs(db: DatabaseSync, paths: RepoPaths): StaleSpecReport[] {
  indexLivingSpecs(db, paths);
  const rows = db.prepare('SELECT * FROM specs_index ORDER BY domain').all() as Array<{
    rel_path: string;
    domain: string;
    tracks_json: string;
    verified_at_sha: string | null;
    stale_threshold: number;
  }>;

  const reports: StaleSpecReport[] = [];
  for (const row of rows) {
    const tracks = JSON.parse(row.tracks_json) as string[];
    let commits = 0;
    if (paths.isGitRepo && row.verified_at_sha && row.verified_at_sha !== 'UNBORN') {
      commits = countCommitsBetween(paths.worktreeRoot, row.verified_at_sha, 'HEAD', tracks);
    }
    reports.push({
      relPath: row.rel_path,
      domain: row.domain,
      verifiedAtSha: row.verified_at_sha,
      commitsSinceVerified: commits,
      threshold: row.stale_threshold,
      stale: commits >= row.stale_threshold,
      tracks,
    });
  }
  return reports;
}

export function markSpecVerified(paths: RepoPaths, domainOrPath: string): string | null {
  const candidate = domainOrPath.endsWith('.md')
    ? path.resolve(paths.worktreeRoot, domainOrPath)
    : path.join(paths.specsDir, `${domainOrPath}.md`);
  if (!fs.existsSync(candidate)) return null;
  const raw = fs.readFileSync(candidate, 'utf8');
  const { data, body } = parseFrontmatter<Record<string, unknown>>(raw);
  const headSha = getHeadSha(paths.worktreeRoot);
  const updated = stringifyFrontmatter({ ...data, verifiedAtSha: headSha }, body);
  fs.writeFileSync(candidate, updated, 'utf8');
  return headSha;
}
