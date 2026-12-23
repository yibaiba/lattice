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
  designNotes?: string;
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

  const sections: string[] = [`# ${opts.title}`, `## Goal\n${opts.goal?.trim() || opts.title}`];

  if (opts.designNotes && opts.designNotes.trim()) {
    sections.push(`## Design & Notes\n${opts.designNotes.trim()}`);
  }

  const scopeLines: string[] = [];
  if (frontmatter.domain) {
    scopeLines.push(`- Domain: \`${frontmatter.domain}\``);
  }
  if (frontmatter.allow.length > 0) {
    scopeLines.push(`- Allow: ${frontmatter.allow.map((g) => `\`${g}\``).join(', ')}`);
  }
  if (frontmatter.deny.length > 0) {
    scopeLines.push(`- Deny: ${frontmatter.deny.map((g) => `\`${g}\``).join(', ')}`);
  }
  if (frontmatter.context.common.length > 0) {
    scopeLines.push(`- Context: ${frontmatter.context.common.map((c) => `\`${c}\``).join(', ')}`);
  }
  if (scopeLines.length > 0) {
    sections.push(`## Scope\n${scopeLines.join('\n')}`);
  }

  if (frontmatter.steps.length > 0) {
    const planLines = frontmatter.steps.map(
      (s) => `- [${s.done ? 'x' : ' '}] **${s.id}**: ${s.title}`,
    );
    sections.push(`## Plan\n${planLines.join('\n')}`);
  }

  if (frontmatter.acs.length > 0) {
    const acLines = frontmatter.acs.map(
      (a) => `- **${a.id}**: ${a.text}${a.verify ? ` — verify: \`${a.verify}\`` : ''}`,
    );
    sections.push(`## Acceptance Criteria\n${acLines.join('\n')}`);
  }

  if ((opts.nonGoals && opts.nonGoals.length > 0) || opts.rigor === 'L2') {
    const nonGoalsSection =
      opts.nonGoals && opts.nonGoals.length > 0
        ? opts.nonGoals.map((g) => `- ${g}`).join('\n')
        : '- (none specified)';
    sections.push(`## Non-Goals\n${nonGoalsSection}`);
  }

  const deltaSection =
    opts.deltaMarkdown?.trim() ||
    `### ADDED\n*(none)*\n\n### MODIFIED\n*(none)*\n\n### REMOVED\n*(none)*`;
  sections.push(`## Delta\n${deltaSection}`);

  const body = `${sections.join('\n\n')}\n`;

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

/**
 * Mirrors a completed step (`done: true`) back into `.lattice/specs/changes/<taskId>.md`
 * only when the file on disk is still un-tampered (matching `expectedSpecHash`), so disk docs
 * stay aligned with SQLite without ever blessing an unauthorized manual edit.
 */
export function syncStepDoneToChangeDoc(
  paths: RepoPaths,
  taskId: string,
  stepId: string,
  expectedSpecHash: string | null,
): { updated: boolean; newHash?: string; previousRaw?: string } {
  const filePath = getChangeFilePath(paths, taskId);
  const doc = readChangeDocument(filePath);
  if (!doc) return { updated: false };
  if (expectedSpecHash && doc.hash !== expectedSpecHash) {
    return { updated: false };
  }
  const target = doc.frontmatter.steps.find((s) => s.id === stepId);
  if (!target || target.done) {
    return { updated: false };
  }
  const updatedFrontmatter: ChangeFrontmatter = {
    ...doc.frontmatter,
    steps: doc.frontmatter.steps.map((s) => (s.id === stepId ? { ...s, done: true } : s)),
  };
  const escapedId = stepId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const updatedBody = doc.body.replace(
    new RegExp(`^(- \\[ \\] (?:\\*\\*)?${escapedId}(?:\\*\\*)?:)`, 'm'),
    (m) => m.replace('- [ ] ', '- [x] '),
  );
  const nextRaw = stringifyFrontmatter(
    updatedFrontmatter as unknown as Record<string, unknown>,
    updatedBody,
  );
  fs.writeFileSync(filePath, nextRaw, 'utf8');
  return {
    updated: true,
    newHash: sha256(nextRaw),
    previousRaw: doc.raw,
  };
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

/**
 * Extracts concise decision/design bullets from a Change Spec's `## Design & Notes` section
 * (checking active `changes/<taskId>.md` first, then `archive/<taskId>.md`) so confirmed
 * architectural and business trade-offs automatically flow into Hindsight session memory.
 */
export function extractDecisionsFromChangeDoc(
  paths: RepoPaths,
  taskId: string,
  maxItems = 5,
): string[] {
  const candidates = [
    getChangeFilePath(paths, taskId),
    path.join(paths.specsDir, 'archive', `${taskId}.md`),
  ];
  let doc: ChangeDocument | null = null;
  for (const filePath of candidates) {
    try {
      doc = readChangeDocument(filePath);
      if (doc) break;
    } catch {
      // Ignore malformed frontmatter when harvesting optional notes
    }
  }
  if (!doc) return [];

  const sectionMatch = doc.body.match(/^## Design & Notes\s*\r?\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m);
  if (!sectionMatch?.[1]) return [];
  const section = sectionMatch[1].trim();
  if (!section) return [];

  const collected: string[] = [];
  const seen = new Set<string>();
  const pushClean = (rawLine: string) => {
    if (collected.length >= maxItems) return;
    const cleaned = rawLine
      .replace(/^[-*+]\s+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || cleaned.startsWith('#') || /^\*\(none.*\)\*$/i.test(cleaned)) return;
    const capped = cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
    const key = capped.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    collected.push(capped);
  };

  // Prioritize explicit `### Decisions` entries first, then any remaining notes lines
  const decisionsSub = section.match(/^### Decisions\s*\r?\n([\s\S]*?)(?=^###\s|(?![\s\S]))/m);
  if (decisionsSub?.[1]) {
    for (const line of decisionsSub[1].split(/\r?\n/)) {
      pushClean(line);
    }
  }
  for (const line of section.split(/\r?\n/)) {
    pushClean(line);
  }
  return collected;
}
