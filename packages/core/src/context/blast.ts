import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { GateIssue, LatticeConfig, LessonRecord } from '../schema/index.js';
import { matchVaccines } from '../memory/engine.js';
import { checkStaleSpecs } from '../specs/stale.js';
import { matchGlobList, normalizeRelPath, type RepoPaths } from '../util/index.js';
import { ensureRepoEdgesPopulated, refreshRepoMap } from './repo-map.js';

export interface BlastImpactedFile {
  file: string;
  /** Canonical path alias (identical to `file`, aligned with `lt map --json` `relPath`) */
  relPath: string;
  hop: number;
  viaFile: string;
  kind: 'import' | 'reexport';
  importedSymbols: string[];
  isTest: boolean;
}

export interface BlastRadiusReport {
  targetRef: string;
  targetFile: string;
  targetSymbol: string | null;
  exists: boolean;
  depth: number;
  impactedFiles: BlastImpactedFile[];
  impactedSpecs: Array<{ domain: string; relPath: string; stale: boolean }>;
  vaccines: Array<{ id: string; rule: string; fixPattern: string; pathGlobs: string[] }>;
  suggestedAllowGlobs: string[];
  suggestedContextRefs: string[];
}

const TEST_FILE_RE =
  /(?:^|\/)(?:__tests__|tests?|spec|src\/test)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py|rs|dart)$|_spec\.rb$|Tests?\.(?:java|kt|cs|php|swift)$/i;

function isTestFile(relPath: string): boolean {
  return TEST_FILE_RE.test(relPath);
}

/**
 * Verifies an indexed repo file still exists on disk; prunes stale rows from
 * `repo_files`, `repo_symbols_fts`, and `repo_edges` when deleted so blast/gate
 * warnings never cite ghost files.
 */
function isLiveIndexedFile(db: DatabaseSync, repoRoot: string, relPath: string): boolean {
  const norm = normalizeRelPath(relPath);
  const abs = path.join(repoRoot, norm);
  if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
    return true;
  }
  try {
    db.prepare('DELETE FROM repo_files WHERE rel_path = ?').run(norm);
    db.prepare('DELETE FROM repo_symbols_fts WHERE rel_path = ?').run(norm);
    db.prepare('DELETE FROM repo_edges WHERE from_file = ? OR to_file = ?').run(norm, norm);
  } catch {
    // Non-fatal stale index cleanup
  }
  return false;
}

function parseTargetRef(
  repoRoot: string,
  ref: string,
): { targetFile: string; targetSymbol: string | null } {
  const hashIdx = ref.indexOf('#');
  const rawPath = (hashIdx >= 0 ? ref.slice(0, hashIdx) : ref).trim();
  const rawSym = hashIdx >= 0 ? ref.slice(hashIdx + 1).trim() : null;
  const resolved = path.isAbsolute(rawPath) ? path.relative(repoRoot, rawPath) : rawPath;
  return {
    targetFile: normalizeRelPath(resolved),
    targetSymbol: rawSym || null,
  };
}

function parseEdgeSymbol(raw: string): { source: string; exported: string } {
  const m = raw.match(/^(.+?)\s+as\s+(.+)$/i);
  if (m?.[1] && m?.[2]) {
    return { source: m[1].trim(), exported: m[2].trim() };
  }
  return { source: raw, exported: raw };
}

function buildSuggestedAllowGlobs(files: string[]): string[] {
  if (files.length === 0) return [];
  if (files.length <= 4) return [...new Set(files)].sort();
  const dirs = new Set<string>();
  for (const f of files) {
    const dir = path.posix.dirname(f);
    dirs.add(dir === '.' ? f : `${dir}/**`);
  }
  return [...dirs].sort().slice(0, 8);
}

/**
 * Computes multi-hop downstream symbol/file impact ("Blast Radius") using SQLite `repo_edges`,
 * cross-referencing impacted Living Specs, Pitfall Vaccines, and auto-suggested Spec scope globs.
 */
export function computeBlastRadius(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  targetRef: string,
  opts: { depth?: number; refresh?: boolean } = {},
): BlastRadiusReport {
  const depth = Math.max(1, Math.min(5, opts.depth ?? 2));
  const { targetFile, targetSymbol } = parseTargetRef(paths.worktreeRoot, targetRef);
  const abs = path.join(paths.worktreeRoot, targetFile);
  let exists = fs.existsSync(abs) && fs.statSync(abs).isFile();

  if (opts.refresh !== false) {
    refreshRepoMap(db, paths.worktreeRoot);
  }
  ensureRepoEdgesPopulated(db, paths.worktreeRoot);

  const livingSpecs = checkStaleSpecs(db, paths);
  let seedFiles: string[] = [];
  if (exists) {
    seedFiles = [targetFile];
  } else if (!targetSymbol) {
    const matchedSpec = livingSpecs.find(
      (s) => s.domain.toLowerCase() === targetFile.toLowerCase(),
    );
    if (matchedSpec) {
      exists = true;
      if (matchedSpec.tracks.length > 0) {
        const indexed = db
          .prepare('SELECT rel_path FROM repo_files ORDER BY rel_path ASC')
          .all() as Array<{ rel_path: string }>;
        seedFiles = indexed
          .map((r) => r.rel_path)
          .filter(
            (rel) =>
              matchGlobList(rel, matchedSpec.tracks) &&
              isLiveIndexedFile(db, paths.worktreeRoot, rel),
          );
      }
    }
  }

  if (!exists) {
    return {
      targetRef,
      targetFile,
      targetSymbol,
      exists: false,
      depth,
      impactedFiles: [],
      impactedSpecs: [],
      vaccines: [],
      suggestedAllowGlobs: [],
      suggestedContextRefs: [],
    };
  }

  const visited = new Set<string>(seedFiles);
  const impacted: BlastImpactedFile[] = [];
  let frontier: Array<{ file: string; filterSymbol: string | null }> = seedFiles.map((file) => ({
    file,
    filterSymbol: targetSymbol,
  }));

  const stmt = db.prepare(
    'SELECT from_file, symbols_json, kind FROM repo_edges WHERE to_file = ? ORDER BY from_file',
  );

  for (let hop = 1; hop <= depth && frontier.length > 0; hop++) {
    const nextFrontier: Array<{ file: string; filterSymbol: string | null }> = [];
    for (const node of frontier) {
      const edges = stmt.all(node.file) as Array<{
        from_file: string;
        symbols_json: string;
        kind: 'import' | 'reexport';
      }>;
      for (const edge of edges) {
        const syms = JSON.parse(edge.symbols_json) as string[];
        const parsedSyms = syms.map(parseEdgeSymbol);
        const matchedEntries = node.filterSymbol
          ? parsedSyms.filter(
              (s) =>
                s.source === '*' ||
                s.source === node.filterSymbol ||
                (edge.kind === 'import' && s.source === 'default'),
            )
          : parsedSyms;
        if (node.filterSymbol && matchedEntries.length === 0) {
          continue;
        }
        if (visited.has(edge.from_file)) continue;
        if (!isLiveIndexedFile(db, paths.worktreeRoot, edge.from_file)) continue;
        visited.add(edge.from_file);
        impacted.push({
          file: edge.from_file,
          relPath: edge.from_file,
          hop,
          viaFile: node.file,
          kind: edge.kind,
          importedSymbols: syms,
          isTest: isTestFile(edge.from_file),
        });
        // Preserve (and alias-translate) symbol filter across barrel re-exports; broaden once inside a consumer module
        if (edge.kind === 'reexport' && node.filterSymbol) {
          const propagated = new Set<string>();
          for (const entry of matchedEntries) {
            if (entry.source === '*' && entry.exported === '*') {
              propagated.add(node.filterSymbol);
            } else {
              propagated.add(entry.exported);
            }
          }
          for (const nextSym of propagated) {
            nextFrontier.push({ file: edge.from_file, filterSymbol: nextSym });
          }
        } else {
          nextFrontier.push({
            file: edge.from_file,
            filterSymbol: edge.kind === 'reexport' ? node.filterSymbol : null,
          });
        }
      }
    }
    frontier = nextFrontier;
  }

  impacted.sort((a, b) => {
    if (a.hop !== b.hop) return a.hop - b.hop;
    if (a.isTest !== b.isTest) return a.isTest ? 1 : -1;
    return a.file.localeCompare(b.file);
  });

  const allRelatedFiles = [...seedFiles, ...impacted.map((i) => i.file)];

  // Cross-reference Living Specs whose tracks overlap target or impacted callers
  const impactedSpecs = livingSpecs
    .filter(
      (spec) =>
        spec.domain.toLowerCase() === targetFile.toLowerCase() ||
        (spec.tracks.length > 0 && allRelatedFiles.some((f) => matchGlobList(f, spec.tracks))),
    )
    .map((s) => ({ domain: s.domain, relPath: s.relPath, stale: s.stale }));

  // Cross-reference Pitfall Vaccines across target and top impacted files
  const vaccineMap = new Map<string, LessonRecord>();
  for (const rel of allRelatedFiles.slice(0, 12)) {
    for (const v of matchVaccines(db, paths, config, { relPath: rel, maxItems: 3 })) {
      vaccineMap.set(v.id, v);
    }
  }
  const vaccines = [...vaccineMap.values()].slice(0, 6).map((v) => ({
    id: v.id,
    rule: v.rule,
    fixPattern: v.fixPattern,
    pathGlobs: v.pathGlobs,
  }));

  const suggestedAllowGlobs = buildSuggestedAllowGlobs(allRelatedFiles);
  const directCallers = impacted.filter((i) => i.hop === 1).slice(0, 5);
  const suggestedContextRefs = [
    ...(seedFiles.length === 1
      ? [targetSymbol ? `${seedFiles[0]}#${targetSymbol}` : seedFiles[0]!]
      : seedFiles.slice(0, 5)),
    ...directCallers.map((c) => c.file),
  ];

  return {
    targetRef,
    targetFile,
    targetSymbol,
    exists,
    depth,
    impactedFiles: impacted,
    impactedSpecs,
    vaccines,
    suggestedAllowGlobs,
    suggestedContextRefs,
  };
}

/**
 * Gate helper: detects direct downstream callers of modified exported source modules
 * that were not touched in the same diff (helps catch silent contract drift).
 */
export function findUnmodifiedDownstreamCallers(
  db: DatabaseSync,
  repoRoot: string,
  touchedFiles: string[],
): GateIssue[] {
  const sourceTouched = touchedFiles.filter(
    (f) => !f.startsWith('.lattice/') && !isTestFile(f) && /\.[cm]?[jt]sx?$|\.py$/i.test(f),
  );
  if (sourceTouched.length === 0) return [];

  ensureRepoEdgesPopulated(db, repoRoot);
  const touchedSet = new Set(touchedFiles.map((f) => normalizeRelPath(f)));
  const stmt = db.prepare('SELECT from_file, kind FROM repo_edges WHERE to_file = ?');

  const issues: GateIssue[] = [];
  for (const file of sourceTouched) {
    const norm = normalizeRelPath(file);
    const edges = stmt.all(norm) as Array<{ from_file: string; kind: string }>;
    const untouchedCallers = edges
      .map((e) => e.from_file)
      .filter(
        (caller) =>
          !touchedSet.has(caller) && !isTestFile(caller) && isLiveIndexedFile(db, repoRoot, caller),
      );
    if (untouchedCallers.length > 0) {
      issues.push({
        gate: 'blast-radius',
        ruleId: 'unmodified-downstream-caller',
        severity: 'warn',
        file: norm,
        message: `Modified '${norm}' is imported by ${untouchedCallers.length} untouched caller(s) (${untouchedCallers.slice(0, 3).join(', ')}). Verify contract compatibility.`,
      });
      if (issues.length >= 3) break;
    }
  }
  return issues;
}
