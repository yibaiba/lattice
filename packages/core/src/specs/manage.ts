import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { queryRepoMap } from '../context/repo-map.js';
import { verifyTaskGrounding } from '../gates/ground.js';
import {
  LivingSpecFrontmatterSchema,
  type ChangeFrontmatter,
  type GateIssue,
  type Rigor,
  type TaskRecord,
  type TaskStatus,
} from '../schema/index.js';
import { getTaskById } from '../store/stream.js';
import {
  getHeadSha,
  globsMightOverlap,
  matchGlobList,
  normalizeRelPath,
  parseFrontmatter,
  sha256,
  stringifyFrontmatter,
  type RepoPaths,
} from '../util/index.js';
import {
  normalizeRequirementTitle,
  parseDeltaFromBody,
  parseReqBlocks,
  type DeltaBlock,
  type ParsedDelta,
} from './archive.js';
import { getChangeFilePath, readChangeDocument } from './change.js';
import {
  checkStaleSpecs,
  indexLivingSpecs,
  listLivingSpecFiles,
  type StaleSpecReport,
} from './stale.js';

export interface InitLivingSpecRequirement {
  id?: string;
  title: string;
  body?: string;
}

export interface InitLivingSpecOptions {
  domain: string;
  title?: string;
  summary?: string;
  tracks?: string[];
  staleThresholdCommits?: number;
  requirements?: InitLivingSpecRequirement[];
  keyModules?: Array<{ relPath: string; symbols: string[] }>;
  overwrite?: boolean;
}

export interface BootstrapLivingSpecsResult {
  created: InitLivingSpecResult[];
  skipped: InitLivingSpecResult[];
  scannedFiles: number;
}

export interface InitLivingSpecResult {
  domain: string;
  filePath: string;
  relPath: string;
  created: boolean;
  verifiedAtSha: string;
  requirementCount: number;
  placeholderCount: number;
}

export interface LivingSpecPlaceholderReport {
  domain: string;
  relPath: string;
  placeholderReqIds: string[];
}

export interface LivingSpecSummary extends StaleSpecReport {
  requirementCount: number;
  requirementIds: string[];
}

export interface ChangeSpecSummary {
  taskId: string;
  title: string;
  rigor: Rigor;
  domain: string | null;
  status: TaskStatus | 'untracked';
  relPath: string;
  dirty: boolean;
  stepCount: number;
  acCount: number;
  deltaCounts: { added: number; modified: number; removed: number };
}

export interface SpecListResult {
  living: LivingSpecSummary[];
  changes: ChangeSpecSummary[];
  hiddenCancelledCount: number;
}

export interface ListSpecsOptions {
  includeAll?: boolean;
}

export interface ShowSpecResult {
  kind: 'living' | 'change';
  id: string;
  relPath: string;
  raw: string;
  hash: string;
  frontmatter: Record<string, unknown>;
  requirements?: DeltaBlock[];
  parsedDelta?: ParsedDelta;
  taskStatus?: TaskStatus | 'untracked';
  dirty?: boolean;
}

export interface SpecValidationResult {
  passed: boolean;
  taskId: string;
  relPath: string;
  rigor: Rigor;
  dirty: boolean;
  issues: GateIssue[];
  summary: {
    blocks: number;
    warns: number;
    checkedRefs: number;
    stepCount: number;
    acCount: number;
    verifiableAcCount: number;
    deltaCounts: { added: number; modified: number; removed: number };
  };
}

const LAZY_PLACEHOLDER_RE =
  /\b(?:TODO|TBD|FIXME|TBA|placeholder|fill\s+in\s+later|coming\s+soon)\b|\.\.\.(?:\s|$)/i;

const LIVING_PLACEHOLDER_RE =
  /-\s+\*\*Given\*\*\s+precondition\b|-\s+\*\*When\*\*\s+action\s+occurs\b|-\s+\*\*Then\*\*\s+expected\s+invariant\s+holds\b/i;

const VAGUE_AC_RE =
  /^(?:works?(?:\s+as\s+expected)?|implement(?:ed)?|done|fixed?|ok|pass(?:es)?|good|tbd|todo)\.?$/i;

/**
 * Returns requirement IDs inside a Living Spec body that still contain default template
 * Given/When/Then boilerplate or lazy TODO/TBD placeholders.
 */
export function findLivingSpecPlaceholderReqs(body: string): string[] {
  const reqs = extractLivingRequirements(body);
  return reqs
    .filter(
      (r) =>
        !r.content.trim() ||
        LIVING_PLACEHOLDER_RE.test(r.content) ||
        LAZY_PLACEHOLDER_RE.test(r.content),
    )
    .map((r) => r.reqId);
}

/**
 * Scans `.lattice/specs/*.md` for Living Specs that still have un-filled template placeholders.
 */
export function listLivingSpecsWithPlaceholders(paths: RepoPaths): LivingSpecPlaceholderReport[] {
  if (!fs.existsSync(paths.specsDir)) return [];
  const reports: LivingSpecPlaceholderReport[] = [];
  for (const name of fs.readdirSync(paths.specsDir).sort()) {
    if (!name.endsWith('.md')) continue;
    const abs = path.join(paths.specsDir, name);
    if (!fs.statSync(abs).isFile()) continue;
    try {
      const parsed = parseFrontmatter<Record<string, unknown>>(fs.readFileSync(abs, 'utf8'));
      const placeholderReqIds = findLivingSpecPlaceholderReqs(parsed.body);
      if (placeholderReqIds.length > 0) {
        const domain =
          typeof parsed.data.domain === 'string' && parsed.data.domain.trim()
            ? parsed.data.domain.trim()
            : name.replace(/\.md$/, '');
        reports.push({
          domain,
          relPath: normalizeRelPath(path.relative(paths.worktreeRoot, abs)),
          placeholderReqIds,
        });
      }
    } catch {
      // Skip malformed files (reported separately)
    }
  }
  return reports;
}

function sanitizeDomain(domain: string): string {
  const cleaned = domain.trim().replace(/[^a-zA-Z0-9._-]/g, '-');
  if (!cleaned) {
    throw new Error('Living spec domain cannot be empty.');
  }
  return cleaned;
}

function extractLivingRequirements(body: string): DeltaBlock[] {
  const match = body.match(/^[\s\S]*?^##\s+Requirements\s*$([\s\S]*)$/im);
  const section = match?.[1] ?? '';
  return parseReqBlocks(section);
}

function extractMarkdownSection(body: string, headingName: string): string {
  const lines = body.split(/\r?\n/);
  let inside = false;
  const captured: string[] = [];
  const startRe = new RegExp(`^##\\s+${headingName}\\s*$`, 'i');
  for (const line of lines) {
    if (startRe.test(line)) {
      inside = true;
      continue;
    }
    if (inside && /^##\s+/.test(line)) {
      break;
    }
    if (inside) captured.push(line);
  }
  return captured.join('\n').trim();
}

/**
 * Bootstraps or updates a baseline OpenSpec Living Spec at `.lattice/specs/<domain>.md`
 * and indexes it immediately into SQLite FTS5.
 */
export function initLivingSpec(
  db: DatabaseSync,
  paths: RepoPaths,
  opts: InitLivingSpecOptions,
): InitLivingSpecResult {
  const safeDomain = sanitizeDomain(opts.domain);
  const absPath = path.join(paths.specsDir, `${safeDomain}.md`);
  const relPath = normalizeRelPath(path.relative(paths.worktreeRoot, absPath));
  const existed = fs.existsSync(absPath);

  if (existed && !opts.overwrite) {
    indexLivingSpecs(db, paths);
    const existingRaw = fs.readFileSync(absPath, 'utf8');
    const parsed = parseFrontmatter<Record<string, unknown>>(existingRaw);
    const reqs = extractLivingRequirements(parsed.body);
    return {
      domain: safeDomain,
      filePath: absPath,
      relPath,
      created: false,
      verifiedAtSha:
        typeof parsed.data.verifiedAtSha === 'string'
          ? parsed.data.verifiedAtSha
          : getHeadSha(paths.worktreeRoot),
      requirementCount: reqs.length,
      placeholderCount: findLivingSpecPlaceholderReqs(parsed.body).length,
    };
  }

  const headSha = paths.isGitRepo ? getHeadSha(paths.worktreeRoot) : 'UNBORN';
  const domainTag = safeDomain
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

  const fm = LivingSpecFrontmatterSchema.parse({
    domain: safeDomain,
    tracks: opts.tracks ?? [],
    verifiedAtSha: headSha,
    staleThresholdCommits: opts.staleThresholdCommits ?? 10,
  });

  const reqs = opts.requirements ?? [];
  const renderedReqs =
    reqs.length > 0
      ? reqs
          .map((r, idx) => {
            const reqId =
              r.id?.trim() || `REQ-${domainTag || 'SPEC'}-${String(idx + 1).padStart(2, '0')}`;
            const cleanTitle = r.title.trim();
            const detail =
              r.body?.trim() ||
              `- Baseline invariant for ${cleanTitle} (refine with concrete Given/When/Then criteria or via \`lt done\`).`;
            return `### ${reqId}: ${cleanTitle}\n${detail}`;
          })
          .join('\n\n')
      : `*(none yet — enrich with \`### REQ-${domainTag || 'SPEC'}-01: <title>\` invariants or merge changes automatically via \`lt done\` / \`lt archive <taskId>\`)*`;

  let keyModules = opts.keyModules ?? [];
  if (keyModules.length === 0 && (opts.tracks?.length ?? 0) > 0) {
    try {
      const indexed = db
        .prepare('SELECT rel_path, exports_json FROM repo_files LIMIT 500')
        .all() as Array<{ rel_path: string; exports_json: string }>;
      keyModules = indexed
        .filter((row) => matchGlobList(row.rel_path, opts.tracks!))
        .slice(0, 6)
        .map((row) => {
          const exps = JSON.parse(row.exports_json) as Array<{ name?: string }>;
          return {
            relPath: row.rel_path,
            symbols: exps
              .map((e) => e.name)
              .filter((n): n is string => Boolean(n))
              .slice(0, 5),
          };
        });
    } catch {
      // Non-fatal if repo_files is not populated yet
    }
  }

  const title = opts.title?.trim() || `${safeDomain} Specification`;
  const overviewBlock = opts.summary?.trim() ? `\n## Overview\n${opts.summary.trim()}\n` : '';
  const modulesBlock =
    keyModules.length > 0
      ? `\n## Key Modules & Symbols\n${keyModules
          .map((m) =>
            m.symbols.length > 0
              ? `- \`${m.relPath}\`: ${m.symbols.map((s) => `\`${s}\``).join(', ')}`
              : `- \`${m.relPath}\``,
          )
          .join('\n')}\n`
      : '';
  const body = `# ${title}\n${overviewBlock}${modulesBlock}\n## Requirements\n\n${renderedReqs}\n`;

  const serialized = stringifyFrontmatter(fm as unknown as Record<string, unknown>, body);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, serialized, 'utf8');
  indexLivingSpecs(db, paths);

  return {
    domain: safeDomain,
    filePath: absPath,
    relPath,
    created: true,
    verifiedAtSha: headSha,
    requirementCount: reqs.length,
    placeholderCount: findLivingSpecPlaceholderReqs(body).length,
  };
}

const BOOTSTRAP_IGNORE_RE =
  /(?:^|\/)(?:test|tests|__tests__|__mocks__|fixtures|testdata|scripts|dist|build|coverage|migrations)\/|(?:\.(?:test|spec|stories|fixture|d)|_test)\.[^./]+$/i;

function inferModuleBucket(relPath: string): { domain: string; trackGlob: string } | null {
  if (BOOTSTRAP_IGNORE_RE.test(relPath)) return null;
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length < 2) return null;

  // Monorepo apps/<app>/src/(modules|features)/<mod>/...
  if (
    (parts[0] === 'apps' || parts[0] === 'services') &&
    parts[2] === 'src' &&
    (parts[3] === 'modules' || parts[3] === 'features') &&
    parts[4] &&
    parts.length >= 6
  ) {
    return {
      domain: sanitizeDomain(parts[4]),
      trackGlob: `${parts.slice(0, 5).join('/')}/**`,
    };
  }
  // Monorepo packages/<pkg>/... or apps/<app>/...
  if (
    (parts[0] === 'packages' || parts[0] === 'apps' || parts[0] === 'services') &&
    parts[1] &&
    parts.length >= 3
  ) {
    const hasSrc = parts[2] === 'src';
    return {
      domain: sanitizeDomain(parts[1]),
      trackGlob: hasSrc ? `${parts[0]}/${parts[1]}/src/**` : `${parts[0]}/${parts[1]}/**`,
    };
  }
  // Standard repo src/<mod>/..., internal/<mod>/..., cmd/<mod>/..., lib/<mod>/..., app/<mod>/...
  if (
    ['src', 'internal', 'cmd', 'lib', 'app', 'pkg'].includes(parts[0]!) &&
    parts[1] &&
    parts.length >= 3
  ) {
    return {
      domain: sanitizeDomain(parts[1]),
      trackGlob: `${parts[0]}/${parts[1]}/**`,
    };
  }
  // Flat src/<file>
  if (['src', 'lib', 'app'].includes(parts[0]!)) {
    return { domain: 'core', trackGlob: `${parts[0]}/**` };
  }
  return null;
}

/**
 * Deterministically bootstraps clean, code-grounded Living Specs (zero placeholders, zero LLM tokens)
 * for the top hotspot modules ranked by the Repo Map.
 */
export function bootstrapLivingSpecs(
  db: DatabaseSync,
  paths: RepoPaths,
  opts: { maxDomains?: number; overwrite?: boolean } = {},
): BootstrapLivingSpecsResult {
  const maxDomains = Math.max(1, Math.min(10, opts.maxDomains ?? 3));
  const map = queryRepoMap(db, paths.worktreeRoot, {
    maxBytes: 256 * 1024,
    refresh: true,
  });

  const buckets = new Map<
    string,
    {
      domain: string;
      tracks: Set<string>;
      score: number;
      files: Array<{ relPath: string; symbols: string[]; score: number }>;
    }
  >();

  for (const entry of map.entries) {
    const bucket = inferModuleBucket(entry.relPath);
    if (!bucket) continue;
    const score = (entry.pageRankScore ?? 0) + entry.inDegree * 0.05 + 0.01;
    const existing = buckets.get(bucket.domain) ?? {
      domain: bucket.domain,
      tracks: new Set<string>(),
      score: 0,
      files: [],
    };
    existing.tracks.add(bucket.trackGlob);
    existing.score += score;
    existing.files.push({
      relPath: entry.relPath,
      symbols: entry.exports.map((e) => e.name).slice(0, 5),
      score,
    });
    buckets.set(bucket.domain, existing);
  }

  const top = [...buckets.values()].sort((a, b) => b.score - a.score).slice(0, maxDomains);
  const created: InitLivingSpecResult[] = [];
  const skipped: InitLivingSpecResult[] = [];

  for (const item of top) {
    const sortedFiles = item.files.sort((a, b) => b.score - a.score);
    const keyModules = sortedFiles.slice(0, 6).map((f) => ({
      relPath: f.relPath,
      symbols: f.symbols,
    }));
    const res = initLivingSpec(db, paths, {
      domain: item.domain,
      title: `${item.domain} Module Specification`,
      summary: `Code-grounded baseline for \`${item.domain}\` covering ${item.files.length} indexed source file(s). Enrich with concrete business invariants or let \`lt done\` merge task deltas here automatically.`,
      tracks: [...item.tracks].sort(),
      keyModules,
      overwrite: Boolean(opts.overwrite),
    });
    if (res.created) created.push(res);
    else skipped.push(res);
  }

  return {
    created,
    skipped,
    scannedFiles: map.totalFiles,
  };
}

/**
 * Lists all Living Specs (with staleness & requirement counts) and active Change Specs
 * (with SQLite status, dirty/unsynced state, and delta counts).
 */
export function listSpecs(
  db: DatabaseSync,
  paths: RepoPaths,
  opts: ListSpecsOptions = {},
): SpecListResult {
  const staleReports = checkStaleSpecs(db, paths);
  const living: LivingSpecSummary[] = staleReports.map((rep) => {
    const abs = path.join(paths.worktreeRoot, rep.relPath);
    let reqs: DeltaBlock[] = [];
    if (fs.existsSync(abs)) {
      const parsed = parseFrontmatter<Record<string, unknown>>(fs.readFileSync(abs, 'utf8'));
      reqs = extractLivingRequirements(parsed.body);
    }
    return {
      ...rep,
      requirementCount: reqs.length,
      requirementIds: reqs.map((r) => r.reqId),
    };
  });

  const changes: ChangeSpecSummary[] = [];
  let hiddenCancelledCount = 0;
  const includeAll = Boolean(opts.includeAll);
  if (fs.existsSync(paths.changesDir)) {
    const files = fs
      .readdirSync(paths.changesDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => path.join(paths.changesDir, e.name))
      .sort();

    for (const abs of files) {
      const relPath = normalizeRelPath(path.relative(paths.worktreeRoot, abs));
      const fallbackId = path.basename(abs, '.md');
      try {
        const doc = readChangeDocument(abs);
        if (!doc) continue;
        const task = getTaskById(db, doc.frontmatter.id);
        const status: TaskStatus | 'untracked' = task?.status ?? 'untracked';
        if (!includeAll && (status === 'cancelled' || status === 'archived')) {
          hiddenCancelledCount += 1;
          continue;
        }
        const delta = parseDeltaFromBody(doc.body);
        changes.push({
          taskId: doc.frontmatter.id,
          title: doc.frontmatter.title,
          rigor: doc.frontmatter.rigor,
          domain: doc.frontmatter.domain ?? null,
          status,
          relPath,
          dirty: Boolean(task && task.specHash && task.specHash !== doc.hash),
          stepCount: doc.frontmatter.steps.length,
          acCount: doc.frontmatter.acs.length,
          deltaCounts: {
            added: delta.added.length,
            modified: delta.modified.length,
            removed: delta.removed.length,
          },
        });
      } catch {
        const task = getTaskById(db, fallbackId);
        const status: TaskStatus | 'untracked' = task?.status ?? 'untracked';
        if (!includeAll && (status === 'cancelled' || status === 'archived')) {
          hiddenCancelledCount += 1;
          continue;
        }
        changes.push({
          taskId: fallbackId,
          title: '(invalid frontmatter)',
          rigor: task?.rigor ?? 'L1',
          domain: task?.domain ?? null,
          status,
          relPath,
          dirty: true,
          stepCount: 0,
          acCount: 0,
          deltaCounts: { added: 0, modified: 0, removed: 0 },
        });
      }
    }
  }

  return { living, changes, hiddenCancelledCount };
}

/**
 * Loads a Living Spec (by domain) or Change Spec (by taskId) or direct relative markdown path.
 */
export function showSpec(
  db: DatabaseSync,
  paths: RepoPaths,
  target: string,
): ShowSpecResult | null {
  const trimmed = target.trim();
  if (!trimmed) return null;

  // 1. Check active or archived change spec by task ID
  const changePath = getChangeFilePath(paths, trimmed);
  const archivedPath = path.join(paths.specsDir, 'archive', `${trimmed}.md`);
  const resolvedChangePath = fs.existsSync(changePath)
    ? changePath
    : fs.existsSync(archivedPath)
      ? archivedPath
      : null;
  if (resolvedChangePath) {
    const raw = fs.readFileSync(resolvedChangePath, 'utf8');
    const hash = sha256(raw);
    const { data, body } = parseFrontmatter<Record<string, unknown>>(raw);
    const task = getTaskById(db, trimmed);
    return {
      kind: 'change',
      id: typeof data.id === 'string' ? data.id : trimmed,
      relPath: normalizeRelPath(path.relative(paths.worktreeRoot, resolvedChangePath)),
      raw,
      hash,
      frontmatter: data,
      parsedDelta: parseDeltaFromBody(body),
      taskStatus: task?.status ?? 'untracked',
      dirty: Boolean(
        resolvedChangePath === changePath && task && task.specHash && task.specHash !== hash,
      ),
    };
  }

  // 2. Check living spec by domain name
  const safeDomain = trimmed.endsWith('.md') ? trimmed.slice(0, -3) : trimmed;
  const livingPath = path.join(paths.specsDir, `${safeDomain}.md`);
  if (fs.existsSync(livingPath)) {
    const raw = fs.readFileSync(livingPath, 'utf8');
    const { data, body } = parseFrontmatter<Record<string, unknown>>(raw);
    return {
      kind: 'living',
      id: typeof data.domain === 'string' ? data.domain : safeDomain,
      relPath: normalizeRelPath(path.relative(paths.worktreeRoot, livingPath)),
      raw,
      hash: sha256(raw),
      frontmatter: data,
      requirements: extractLivingRequirements(body),
    };
  }

  // 3. Direct relative path inside repo
  const direct = path.resolve(paths.worktreeRoot, trimmed);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    const raw = fs.readFileSync(direct, 'utf8');
    const { data, body } = parseFrontmatter<Record<string, unknown>>(raw);
    const relPath = normalizeRelPath(path.relative(paths.worktreeRoot, direct));
    const isChange =
      relPath.startsWith('.lattice/specs/changes/') ||
      relPath.startsWith('.lattice/specs/archive/');
    const id = isChange
      ? typeof data.id === 'string'
        ? data.id
        : path.basename(direct, '.md')
      : typeof data.domain === 'string'
        ? data.domain
        : path.basename(direct, '.md');
    const task = isChange ? getTaskById(db, id) : null;
    return {
      kind: isChange ? 'change' : 'living',
      id,
      relPath,
      raw,
      hash: sha256(raw),
      frontmatter: data,
      ...(isChange
        ? {
            parsedDelta: parseDeltaFromBody(body),
            taskStatus: task?.status ?? 'untracked',
            dirty: Boolean(task && task.specHash && task.specHash !== sha256(raw)),
          }
        : { requirements: extractLivingRequirements(body) }),
    };
  }

  return null;
}

function buildTempTaskForGrounding(fm: ChangeFrontmatter, existing: TaskRecord | null): TaskRecord {
  const now = new Date().toISOString();
  return {
    id: fm.id,
    title: fm.title,
    rigor: fm.rigor,
    status: existing?.status ?? 'draft',
    domain: fm.domain ?? null,
    branch: existing?.branch ?? null,
    worktreePath: existing?.worktreePath ?? null,
    baseSha: existing?.baseSha ?? null,
    headSha: existing?.headSha ?? null,
    specPath: existing?.specPath ?? null,
    specHash: existing?.specHash ?? null,
    allowGlobs: fm.allow,
    denyGlobs: fm.deny,
    strictBoundary: fm.strictBoundary,
    allowRules: fm.allowRules,
    dependsOn: fm.dependsOn,
    steps: fm.steps,
    acs: fm.acs,
    context: fm.context,
    assignee: existing?.assignee ?? null,
    assigneeModel: existing?.assigneeModel ?? null,
    claimExpiresAt: existing?.claimExpiresAt ?? null,
    lastHeartbeatAt: existing?.lastHeartbeatAt ?? null,
    lastImplementer: existing?.lastImplementer ?? null,
    lastImplementerModel: existing?.lastImplementerModel ?? null,
    rejectCount: existing?.rejectCount ?? 0,
    directPush: existing?.directPush ?? false,
    lastGateSha: existing?.lastGateSha ?? null,
    lastGatePassed: existing?.lastGatePassed ?? false,
    createdAt: existing?.createdAt ?? now,
    updatedAt: existing?.updatedAt ?? now,
  };
}

/**
 * Deterministic zero-token Spec Quality, Anti-Laziness & Anti-Hallucination Validator.
 * Targets common LLM spec shortcuts: empty/placeholder Goals, missing scope or steps,
 * untestable ACs, hallucinated MODIFIED/REMOVED REQ-IDs, and broken context references.
 */
export function validateChangeSpec(
  db: DatabaseSync,
  paths: RepoPaths,
  taskId: string,
): SpecValidationResult {
  const changePath = getChangeFilePath(paths, taskId);
  const relPath = normalizeRelPath(path.relative(paths.worktreeRoot, changePath));
  const existingTask = getTaskById(db, taskId);
  const issues: GateIssue[] = [];

  if (!fs.existsSync(changePath)) {
    issues.push({
      gate: 'spec',
      ruleId: 'spec-file-missing',
      severity: 'block',
      message: `Change spec file not found: ${relPath}`,
      file: relPath,
    });
    return {
      passed: false,
      taskId,
      relPath,
      rigor: existingTask?.rigor ?? 'L1',
      dirty: false,
      issues,
      summary: {
        blocks: 1,
        warns: 0,
        checkedRefs: 0,
        stepCount: 0,
        acCount: 0,
        verifiableAcCount: 0,
        deltaCounts: { added: 0, modified: 0, removed: 0 },
      },
    };
  }

  let doc;
  try {
    doc = readChangeDocument(changePath);
  } catch (err) {
    issues.push({
      gate: 'spec',
      ruleId: 'spec-frontmatter-invalid',
      severity: 'block',
      message: `Invalid change spec YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`,
      file: relPath,
    });
    return {
      passed: false,
      taskId,
      relPath,
      rigor: existingTask?.rigor ?? 'L1',
      dirty: true,
      issues,
      summary: {
        blocks: 1,
        warns: 0,
        checkedRefs: 0,
        stepCount: 0,
        acCount: 0,
        verifiableAcCount: 0,
        deltaCounts: { added: 0, modified: 0, removed: 0 },
      },
    };
  }

  if (!doc) {
    throw new Error(`Unable to read change spec: ${relPath}`);
  }

  const fm = doc.frontmatter;
  const isL2 = fm.rigor === 'L2';
  const dirty = Boolean(existingTask?.specHash && existingTask.specHash !== doc.hash);

  if (fm.id !== taskId) {
    issues.push({
      gate: 'spec',
      ruleId: 'spec-id-mismatch',
      severity: 'block',
      message: `Frontmatter id '${fm.id}' does not match filename taskId '${taskId}'.`,
      file: relPath,
    });
  }

  if (dirty) {
    const isLockedPostClaim =
      existingTask &&
      ['claimed', 'in_progress', 'rework', 'gated', 'reviewing', 'verifying'].includes(
        existingTask.status,
      );
    issues.push({
      gate: 'spec',
      ruleId: 'spec-unsynced',
      severity: isLockedPostClaim ? 'block' : 'warn',
      message: isLockedPostClaim
        ? `Locked spec on disk was modified after claim. Architect must review and run 'lt spec sync ${taskId} --role architect'.`
        : `Spec file on disk differs from SQLite projection. Run 'lt spec sync ${taskId}' before claiming/gating.`,
      file: relPath,
    });
  }

  // 1. Goal & Non-Goals quality (anti-placeholder)
  const goalText = extractMarkdownSection(doc.body, 'Goal');
  if (!goalText || goalText.length < 8) {
    issues.push({
      gate: 'spec',
      ruleId: 'spec-empty-goal',
      severity: isL2 ? 'block' : 'warn',
      message: 'Section "## Goal" is empty or too short; explain concrete desired outcome.',
      file: relPath,
    });
  } else if (LAZY_PLACEHOLDER_RE.test(goalText)) {
    issues.push({
      gate: 'spec',
      ruleId: 'spec-placeholder-text',
      severity: 'block',
      message: 'Section "## Goal" contains lazy placeholder text (TODO/TBD/...).',
      file: relPath,
    });
  }

  const nonGoalsText = extractMarkdownSection(doc.body, 'Non-Goals');
  if (isL2 && (!nonGoalsText || /^\s*-\s*\(none specified\)\s*$/i.test(nonGoalsText))) {
    issues.push({
      gate: 'spec',
      ruleId: 'spec-missing-non-goals',
      severity: 'warn',
      message:
        'L2 spec has no explicit "## Non-Goals"; declare out-of-scope boundaries to curb scope creep.',
      file: relPath,
    });
  }

  const designNotesText = extractMarkdownSection(doc.body, 'Design & Notes');
  if (isL2 && (!designNotesText || designNotesText.trim().length < 8)) {
    issues.push({
      gate: 'spec',
      ruleId: 'spec-missing-design-notes',
      severity: 'warn',
      message:
        'L2 spec has no "## Design & Notes"; capture agreed trade-offs/decisions so Hindsight preserves why this approach was chosen.',
      file: relPath,
    });
  }

  // 2. Scope globs
  if (fm.rigor !== 'L0' && fm.allow.length === 0) {
    issues.push({
      gate: 'spec',
      ruleId: 'spec-missing-allow',
      severity: isL2 ? 'block' : 'warn',
      message: `Spec has no 'allow' path globs; declare target files/directories (e.g. "src/auth/**").`,
      file: relPath,
    });
  }

  // 3. Atomic micro-steps
  if (fm.rigor !== 'L0' && fm.steps.length === 0) {
    issues.push({
      gate: 'spec',
      ruleId: 'spec-missing-steps',
      severity: isL2 ? 'block' : 'warn',
      message: 'Spec defines 0 atomic micro-steps; break work into verifiable sequential steps.',
      file: relPath,
    });
  }
  if (fm.steps.length > 12) {
    issues.push({
      gate: 'spec',
      ruleId: 'spec-steps-bloated',
      severity: 'warn',
      message: `Spec has ${fm.steps.length} steps (>12); consider splitting into dependent tasks.`,
      file: relPath,
    });
  }
  const seenStepIds = new Set<string>();
  for (const step of fm.steps) {
    if (seenStepIds.has(step.id)) {
      issues.push({
        gate: 'spec',
        ruleId: 'spec-duplicate-step-id',
        severity: 'block',
        message: `Duplicate step id '${step.id}'.`,
        file: relPath,
      });
    }
    seenStepIds.add(step.id);
    if (LAZY_PLACEHOLDER_RE.test(step.title)) {
      issues.push({
        gate: 'spec',
        ruleId: 'spec-placeholder-text',
        severity: 'block',
        message: `Step ${step.id} contains lazy placeholder text: "${step.title}".`,
        file: relPath,
      });
    }
  }

  // 4. Acceptance Criteria (AC) anti-laziness
  let verifiableAcCount = 0;
  if (fm.rigor !== 'L0' && fm.acs.length === 0) {
    issues.push({
      gate: 'spec',
      ruleId: 'spec-missing-acs',
      severity: isL2 ? 'block' : 'warn',
      message: 'Spec defines 0 acceptance criteria (acs); define concrete verifiable ACs.',
      file: relPath,
    });
  }
  const seenAcIds = new Set<string>();
  for (const ac of fm.acs) {
    if (seenAcIds.has(ac.id)) {
      issues.push({
        gate: 'spec',
        ruleId: 'spec-duplicate-ac-id',
        severity: 'block',
        message: `Duplicate AC id '${ac.id}'.`,
        file: relPath,
      });
    }
    seenAcIds.add(ac.id);
    if (LAZY_PLACEHOLDER_RE.test(ac.text) || VAGUE_AC_RE.test(ac.text.trim())) {
      issues.push({
        gate: 'spec',
        ruleId: 'spec-vague-ac',
        severity: 'block',
        message: `AC '${ac.id}' is vague or placeholder text ("${ac.text}"). Specify concrete behavior.`,
        file: relPath,
      });
    }
    if ((ac.verify && ac.verify.trim().length > 0) || ac.kind === 'invariant') {
      verifiableAcCount += 1;
    }
  }
  if (fm.acs.length > 0 && verifiableAcCount === 0) {
    issues.push({
      gate: 'spec',
      ruleId: 'spec-ac-missing-verify',
      severity: isL2 ? 'block' : 'warn',
      message:
        'None of the ACs specify a runnable `verify` command (or invariant). Add at least one deterministic verification command.',
      file: relPath,
    });
  }

  // 5. OpenSpec Delta hygiene & Living Spec cross-check
  const delta = parseDeltaFromBody(doc.body);
  const totalDelta = delta.added.length + delta.modified.length + delta.removed.length;
  if (fm.domain && totalDelta === 0) {
    issues.push({
      gate: 'spec',
      ruleId: 'spec-empty-delta',
      severity: isL2 ? 'block' : 'warn',
      message: `Spec targets domain '${fm.domain}' but "## Delta" has no ADDED/MODIFIED/REMOVED requirement blocks.`,
      file: relPath,
    });
  }

  const allDeltaBlocks = [...delta.added, ...delta.modified];
  for (const block of allDeltaBlocks) {
    if (!/^REQ-[A-Za-z0-9_-]+$/.test(block.reqId)) {
      issues.push({
        gate: 'spec',
        ruleId: 'spec-req-id-format',
        severity: 'warn',
        message: `Delta heading '${block.reqId}' should use a stable REQ-* ID (e.g. REQ-AUTH-01) for deterministic merging.`,
        file: relPath,
      });
    }
    if (!block.content || LAZY_PLACEHOLDER_RE.test(block.content)) {
      issues.push({
        gate: 'spec',
        ruleId: 'spec-delta-empty-req',
        severity: 'block',
        message: `Delta requirement '${block.reqId}' has empty or placeholder content.`,
        file: relPath,
      });
    }
  }

  // Anti-hallucination: MODIFIED / REMOVED REQ-IDs must exist in living spec, and warn on un-filled baseline placeholders
  if (fm.domain) {
    const safeDomain = sanitizeDomain(fm.domain);
    const livingPath = path.join(paths.specsDir, `${safeDomain}.md`);
    if (fs.existsSync(livingPath)) {
      const parsedLiving = parseFrontmatter<Record<string, unknown>>(
        fs.readFileSync(livingPath, 'utf8'),
      );
      const existingReqs = extractLivingRequirements(parsedLiving.body);
      if (delta.modified.length > 0 || delta.removed.length > 0) {
        const existingReqIds = new Set(existingReqs.map((r) => r.reqId));
        const existingReqTitles = new Set(
          existingReqs.map((r) => normalizeRequirementTitle(r.heading)).filter(Boolean),
        );
        const hasExistingReq = (idOrTitle: string) =>
          existingReqIds.has(idOrTitle) ||
          existingReqTitles.has(normalizeRequirementTitle(idOrTitle));
        for (const mod of delta.modified) {
          if (!hasExistingReq(mod.reqId)) {
            issues.push({
              gate: 'spec',
              ruleId: 'spec-delta-unknown-req',
              severity: 'block',
              message: `MODIFIED requirement '${mod.reqId}' does not exist in living spec '.lattice/specs/${safeDomain}.md'.`,
              file: relPath,
            });
          }
        }
        for (const remId of delta.removed) {
          if (!hasExistingReq(remId)) {
            issues.push({
              gate: 'spec',
              ruleId: 'spec-delta-unknown-req',
              severity: 'block',
              message: `REMOVED requirement '${remId}' does not exist in living spec '.lattice/specs/${safeDomain}.md'.`,
              file: relPath,
            });
          }
        }
      }
      const modifiedIds = new Set(delta.modified.map((m) => m.reqId));
      const remainingPlaceholders = findLivingSpecPlaceholderReqs(parsedLiving.body).filter(
        (id) => !modifiedIds.has(id),
      );
      if (remainingPlaceholders.length > 0) {
        issues.push({
          gate: 'spec',
          ruleId: 'living-spec-placeholder',
          severity: 'warn',
          message: `Living spec '.lattice/specs/${safeDomain}.md' still has template placeholders in ${remainingPlaceholders.join(', ')}. Fill in real Given/When/Then invariants.`,
          file: `.lattice/specs/${safeDomain}.md`,
        });
      }
    }
  }

  // 6. Pre-code Anti-Hallucination Grounding on context manifest refs
  const grounding = verifyTaskGrounding(
    paths.worktreeRoot,
    buildTempTaskForGrounding(fm, existingTask),
  );
  issues.push(...grounding.issues);

  const blocks = issues.filter((i) => i.severity === 'block').length;
  const warns = issues.filter((i) => i.severity === 'warn').length;

  return {
    passed: blocks === 0,
    taskId,
    relPath,
    rigor: fm.rigor,
    dirty,
    issues,
    summary: {
      blocks,
      warns,
      checkedRefs: grounding.checkedRefs,
      stepCount: fm.steps.length,
      acCount: fm.acs.length,
      verifiableAcCount,
      deltaCounts: {
        added: delta.added.length,
        modified: delta.modified.length,
        removed: delta.removed.length,
      },
    },
  };
}

export interface LivingSpecDomainMatch {
  domain: string;
  relPath: string;
  matchedCount: number;
  matchedBy: 'tracks' | 'title';
}

const GLOB_META_RE = /[*?[\]{}]/;

function globStaticDirPrefix(pattern: string): string {
  const norm = normalizeRelPath(pattern);
  const idx = norm.search(GLOB_META_RE);
  if (idx === -1) return norm;
  const before = norm.slice(0, idx);
  if (!before) return '';
  if (before.endsWith('/')) return before;
  const lastSlash = before.lastIndexOf('/');
  return lastSlash >= 0 ? before.slice(0, lastSlash + 1) : '';
}

function candidateGlobMatchesTrack(candidate: string, track: string): boolean {
  const normTrack = normalizeRelPath(track);
  // A broad glob candidate (e.g. `packages/contracts/src/**`) must not claim a single-file track.
  if (!GLOB_META_RE.test(normTrack)) return false;
  if (!globsMightOverlap([candidate], [normTrack])) return false;
  const candPrefix = globStaticDirPrefix(candidate);
  const trackPrefix = globStaticDirPrefix(normTrack);
  // Candidate glob must be at least as specific as (inside or equal to) the Living Spec track.
  if (!candPrefix) return false;
  return candPrefix.startsWith(trackPrefix);
}

/**
 * Matches candidate file paths / globs (and optionally a task title) against existing
 * Living Specs (`.lattice/specs/*.md`) so `lt start` and `lt done` can bind a domain
 * automatically without requiring manual `--domain`.
 */
export function matchLivingSpecDomain(
  paths: RepoPaths,
  candidatePaths: string[],
  title?: string,
): LivingSpecDomainMatch | null {
  const files = listLivingSpecFiles(paths);
  if (files.length === 0) return null;

  const normalizedCandidates = [
    ...new Set(candidatePaths.map((p) => normalizeRelPath(p.trim())).filter(Boolean)),
  ];
  const lowerTitle = (title ?? '').toLowerCase();

  const scored: Array<{
    domain: string;
    relPath: string;
    trackHits: number;
    titleHit: boolean;
  }> = [];

  for (const abs of files) {
    let raw: string;
    try {
      raw = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseFrontmatter<Record<string, unknown>>(raw);
    const fallbackDomain = path.basename(abs, '.md');
    const fm = LivingSpecFrontmatterSchema.safeParse({ domain: fallbackDomain, ...parsed.data });
    const domain = fm.success ? fm.data.domain : fallbackDomain;
    const tracks = fm.success ? fm.data.tracks : [];
    const relPath = normalizeRelPath(path.relative(paths.worktreeRoot, abs));

    let trackHits = 0;
    if (tracks.length > 0 && normalizedCandidates.length > 0) {
      for (const candidate of normalizedCandidates) {
        const isGlob = GLOB_META_RE.test(candidate);
        const hit = isGlob
          ? tracks.some((t) => candidateGlobMatchesTrack(candidate, t))
          : matchGlobList(candidate, tracks);
        if (hit) trackHits += 1;
      }
    }

    const domainTokens = domain
      .toLowerCase()
      .split(/[-_./]+/)
      .filter((t) => t.length >= 3);
    const titleHit =
      lowerTitle.length > 0 &&
      domain.length >= 3 &&
      (new RegExp(`\\b${domain.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(
        lowerTitle,
      ) ||
        (domainTokens.length > 1 &&
          domainTokens.every((tok) =>
            new RegExp(`\\b${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(lowerTitle),
          )));

    scored.push({ domain, relPath, trackHits, titleHit });
  }

  const trackMatches = scored
    .filter((s) => s.trackHits > 0)
    .sort((a, b) => {
      if (b.trackHits !== a.trackHits) return b.trackHits - a.trackHits;
      if (a.titleHit !== b.titleHit) return a.titleHit ? -1 : 1;
      return a.domain.localeCompare(b.domain);
    });

  if (trackMatches.length > 0) {
    const best = trackMatches[0]!;
    const runnerUp = trackMatches[1];
    const isTied =
      Boolean(runnerUp) &&
      runnerUp!.trackHits === best.trackHits &&
      runnerUp!.titleHit === best.titleHit;
    const meetsMajority = best.titleHit || best.trackHits * 2 >= normalizedCandidates.length;
    if (!isTied && meetsMajority) {
      return {
        domain: best.domain,
        relPath: best.relPath,
        matchedCount: best.trackHits,
        matchedBy: 'tracks',
      };
    }
  }

  const titleMatches = scored.filter((s) => s.titleHit);
  if (titleMatches.length === 1) {
    const only = titleMatches[0]!;
    return {
      domain: only.domain,
      relPath: only.relPath,
      matchedCount: 1,
      matchedBy: 'title',
    };
  }

  return null;
}

/**
 * Appends one or more ADDED requirement blocks into a task's Change Spec (`### ADDED`)
 * so `lt done --delta "REQ-ID:Title::Body"` can fold invariants back into Living Specs.
 */
export function appendAddedDeltasToChangeDoc(
  paths: RepoPaths,
  taskId: string,
  rawEntries: string[],
): number {
  const entries = rawEntries.map((e) => e.trim()).filter(Boolean);
  if (entries.length === 0) return 0;

  const changePath = getChangeFilePath(paths, taskId);
  if (!fs.existsSync(changePath)) {
    throw new Error(`Change spec not found for ${taskId}: ${changePath}`);
  }

  const raw = fs.readFileSync(changePath, 'utf8');
  const parsed = parseFrontmatter<Record<string, unknown>>(raw);

  const renderedBlocks = entries.map((entry) => {
    const [headPart, bodyPart] = entry.split('::');
    const head = (headPart ?? '').trim();
    const body = (bodyPart ?? '').trim();
    const reqMatch = head.match(/^(REQ-[A-Za-z0-9_-]+)(?::\s*|\s+)?(.*)$/i);
    if (reqMatch) {
      const reqId = reqMatch[1]!.toUpperCase();
      const title = (reqMatch[2] ?? '').trim();
      const heading = title ? `### ${reqId}: ${title}` : `### ${reqId}`;
      return `${heading}\n${body || title || reqId}`;
    }
    return `### Requirement: ${head}\n${body || head}`;
  });

  const blockText = renderedBlocks.join('\n\n');
  let body = parsed.body;
  const addedSectionRe =
    /(^###\s+ADDED\s*$)([\s\S]*?)(?=^###\s+(?:MODIFIED|REMOVED)\b|^##\s+|(?![\s\S]))/im;
  if (addedSectionRe.test(body)) {
    body = body.replace(addedSectionRe, (_full, heading: string, existing: string) => {
      const cleaned = existing.replace(/^\s*\*\(none\)\*\s*$/gim, '').trim();
      return cleaned
        ? `${heading}\n${cleaned}\n\n${blockText}\n\n`
        : `${heading}\n${blockText}\n\n`;
    });
  } else if (/^##\s+Delta\b/im.test(body)) {
    body = `${body.trimEnd()}\n\n### ADDED\n${blockText}\n`;
  } else {
    body = `${body.trimEnd()}\n\n## Delta\n### ADDED\n${blockText}\n`;
  }

  fs.writeFileSync(changePath, stringifyFrontmatter(parsed.data, body), 'utf8');
  return renderedBlocks.length;
}

export interface LivingSpecInvariantMatch {
  domain: string;
  relPath: string;
  contentSha: string;
  reqs: Array<{ reqId: string; summary: string }>;
}

/**
 * Ultra-fast (<1ms) SQLite lookup returning non-placeholder `REQ-*` invariants for any
 * Living Spec whose `tracks` match `relPath` (or exact `domain` fallback).
 * Used by `PreToolUse` and `SubagentStart` hooks so Living Specs actively guard edits.
 */
export function matchLivingSpecInvariants(
  db: DatabaseSync,
  paths: RepoPaths,
  opts: { relPath?: string; domain?: string; maxSpecs?: number; maxReqsPerSpec?: number },
): LivingSpecInvariantMatch[] {
  const maxSpecs = Math.max(1, opts.maxSpecs ?? 2);
  const maxReqs = Math.max(1, opts.maxReqsPerSpec ?? 4);
  const normRel = opts.relPath ? normalizeRelPath(opts.relPath) : null;
  const targetDomain = opts.domain?.trim().toLowerCase() || null;
  if (!normRel && !targetDomain) return [];

  let rows = db
    .prepare('SELECT rel_path, domain, tracks_json, content_sha FROM specs_index ORDER BY domain')
    .all() as Array<{
    rel_path: string;
    domain: string;
    tracks_json: string;
    content_sha: string;
  }>;

  // Lazy-index once if Living Spec files exist on disk but SQLite index is empty
  if (rows.length === 0 && listLivingSpecFiles(paths).length > 0) {
    indexLivingSpecs(db, paths);
    rows = db
      .prepare('SELECT rel_path, domain, tracks_json, content_sha FROM specs_index ORDER BY domain')
      .all() as Array<{
      rel_path: string;
      domain: string;
      tracks_json: string;
      content_sha: string;
    }>;
  }

  const results: LivingSpecInvariantMatch[] = [];
  for (const row of rows) {
    if (results.length >= maxSpecs) break;
    let tracks: string[] = [];
    try {
      tracks = JSON.parse(row.tracks_json) as string[];
    } catch {
      tracks = [];
    }
    const domainHit = Boolean(targetDomain && row.domain.toLowerCase() === targetDomain);
    const pathHit = Boolean(normRel && tracks.length > 0 && matchGlobList(normRel, tracks));
    if (!domainHit && !pathHit) continue;

    // Prefer already-indexed body in specs_fts to avoid disk I/O on hot hook path
    const ftsRow = db.prepare('SELECT body FROM specs_fts WHERE rel_path = ?').get(row.rel_path) as
      { body: string } | undefined;
    let body = ftsRow?.body ?? '';
    if (!body) {
      const abs = path.join(paths.worktreeRoot, row.rel_path);
      if (fs.existsSync(abs)) {
        body = parseFrontmatter<Record<string, unknown>>(fs.readFileSync(abs, 'utf8')).body;
      }
    }
    if (!body) continue;

    const placeholders = new Set(findLivingSpecPlaceholderReqs(body));
    const reqs = extractLivingRequirements(body)
      .filter((r) => !placeholders.has(r.reqId))
      .slice(0, maxReqs)
      .map((r) => {
        const title = r.heading.replace(/^#{1,6}\s+/, '').trim();
        const firstMeaningful =
          r.content
            .split(/\r?\n/)
            .map((l) =>
              l
                .replace(/^[-*]\s+/, '')
                .replace(/\*\*/g, '')
                .trim(),
            )
            .find((l) => l.length > 0 && !/^#{1,6}\s+/.test(l)) ?? '';
        const combined = firstMeaningful ? `${title} — ${firstMeaningful}` : title;
        const summary = combined.length > 150 ? `${combined.slice(0, 147)}...` : combined;
        return { reqId: r.reqId, summary };
      });

    if (reqs.length > 0) {
      results.push({
        domain: row.domain,
        relPath: row.rel_path,
        contentSha: row.content_sha,
        reqs,
      });
    }
  }

  return results;
}

export interface VerifyLivingSpecResult {
  domain: string;
  relPath: string;
  previousSha: string | null;
  verifiedAtSha: string;
}

/**
 * Refreshes a Living Spec's `verifiedAtSha` to current `HEAD` after human/agent verification
 * so normal non-breaking changes do not trigger false `STALE` warnings.
 */
export function verifyLivingSpec(
  db: DatabaseSync,
  paths: RepoPaths,
  domain: string,
): VerifyLivingSpecResult {
  const safeDomain = domain
    .trim()
    .replace(/\.md$/i, '')
    .replace(/[^a-zA-Z0-9._-]/g, '-');
  if (!safeDomain) throw new Error('A Living Spec domain name is required.');
  const filePath = path.join(paths.specsDir, `${safeDomain}.md`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Living spec not found: .lattice/specs/${safeDomain}.md`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = parseFrontmatter<Record<string, unknown>>(raw);
  const previousSha =
    typeof parsed.data.verifiedAtSha === 'string' ? parsed.data.verifiedAtSha : null;
  const headSha = paths.isGitRepo ? getHeadSha(paths.worktreeRoot) : 'NO_GIT';
  const nextData = {
    ...parsed.data,
    domain: typeof parsed.data.domain === 'string' ? parsed.data.domain : safeDomain,
    verifiedAtSha: headSha,
  };
  fs.writeFileSync(filePath, stringifyFrontmatter(nextData, parsed.body), 'utf8');
  indexLivingSpecs(db, paths);
  return {
    domain: String(nextData.domain),
    relPath: normalizeRelPath(path.relative(paths.worktreeRoot, filePath)),
    previousSha,
    verifiedAtSha: headSha,
  };
}
