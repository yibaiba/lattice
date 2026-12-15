import fs from 'node:fs';
import path from 'node:path';
import {
  ChangeFrontmatterSchema,
  type AcceptanceCriterion,
  type ChangeFrontmatter,
  type Rigor,
  type RoleContextManifest,
  type TaskStep,
} from '../schema/index.js';
import type { RepoPaths } from '../util/git.js';
import { sha256 } from '../util/hash.js';
import { parseFrontmatter, stringifyFrontmatter } from '../util/yaml.js';

export interface ChangeDocument {
  frontmatter: ChangeFrontmatter;
  body: string;
  raw: string;
  hash: string;
  filePath: string;
}

export interface CreateChangeOptions {
  id: string;
  title: string;
  rigor: Rigor;
  domain?: string;
  dependsOn?: string[];
  allow?: string[];
  deny?: string[];
  strictBoundary?: boolean;
  allowRules?: string[];
  context?: Partial<RoleContextManifest>;
  steps?: TaskStep[];
  acs?: AcceptanceCriterion[];
  goal?: string;
  nonGoals?: string[];
  deltaMarkdown?: string;
}

export function getChangeFilePath(paths: RepoPaths, taskId: string): string {
  return path.join(paths.changesDir, `${taskId}.md`);
}

export function writeChangeDocument(paths: RepoPaths, opts: CreateChangeOptions): ChangeDocument {
  const doc = renderChangeDocument(paths, opts);
  fs.mkdirSync(path.dirname(doc.filePath), { recursive: true });
  fs.writeFileSync(doc.filePath, doc.raw, { flag: 'wx' });
  return doc;
}
export function renderChangeDocument(paths: RepoPaths, opts: CreateChangeOptions): ChangeDocument {
  const frontmatter = ChangeFrontmatterSchema.parse({
    id: opts.id,
    title: opts.title,
    rigor: opts.rigor,
    domain: opts.domain,
    dependsOn: opts.dependsOn ?? [],
    allow: opts.allow ?? [],
    deny: opts.deny ?? [],
    strictBoundary: opts.strictBoundary ?? false,
    allowRules: opts.allowRules ?? [],
    context: {
      common: opts.context?.common ?? [],
      implement: opts.context?.implement ?? [],
      review: opts.context?.review ?? [],
      debug: opts.context?.debug ?? [],
    },
    steps: opts.steps ?? [],
    acs: opts.acs ?? [],
  });

  const nonGoalsSection =
    opts.nonGoals && opts.nonGoals.length > 0
      ? opts.nonGoals.map((g) => `- ${g}`).join('\n')
      : '- (none specified)';

  const deltaSection =
    opts.deltaMarkdown?.trim() ||
    `### ADDED\n*(none)*\n\n### MODIFIED\n*(none)*\n\n### REMOVED\n*(none)*`;

  const body = `## Goal\n${opts.goal?.trim() || opts.title}\n\n## Non-Goals\n${nonGoalsSection}\n\n## Delta\n${deltaSection}\n`;

  const raw = stringifyFrontmatter(frontmatter as unknown as Record<string, unknown>, body);
  const filePath = getChangeFilePath(paths, opts.id);

  return {
    frontmatter,
    body,
    raw,
    hash: sha256(raw),
    filePath,
  };
}

export function readChangeDocument(filePath: string): ChangeDocument | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  const { data, body } = parseFrontmatter<Record<string, unknown>>(raw);
  const frontmatter = ChangeFrontmatterSchema.parse(data);
  return {
    frontmatter,
    body,
    raw,
    hash: sha256(raw),
    filePath,
  };
}

export function computeChangeSpecHash(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  return sha256(fs.readFileSync(filePath, 'utf8'));
}

export function getRoleContextRefs(
  manifest: RoleContextManifest,
  role: 'implement' | 'review' | 'debug',
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ref of [...manifest.common, ...manifest[role]]) {
    if (!seen.has(ref)) {
      seen.add(ref);
      out.push(ref);
    }
  }
  return out;
}
