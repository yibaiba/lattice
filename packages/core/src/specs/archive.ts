import fs from 'node:fs';
import path from 'node:path';
import { LivingSpecFrontmatterSchema } from '../schema/index.js';
import type { RepoPaths } from '../util/git.js';
import { getHeadSha } from '../util/git.js';
import { parseFrontmatter, stringifyFrontmatter } from '../util/yaml.js';
import { getChangeFilePath, readChangeDocument } from './change.js';

export interface DeltaBlock {
  reqId: string;
  heading: string;
  content: string;
}

export interface ParsedDelta {
  added: DeltaBlock[];
  modified: DeltaBlock[];
  removed: string[];
}

/**
 * Extracts a normalized lowercase title from either a requirement heading (`### REQ-AUTH-1: Password Login`
 * or `### Requirement: Password Login`) or a raw requirement title (`Password Login`) so OpenSpec deltas
 * using title headings match REQ-ID living spec entries deterministically.
 */
export function normalizeRequirementTitle(headingOrId: string): string {
  return headingOrId
    .replace(/^#{1,6}\s+/, '')
    .replace(/^Requirement:\s*/i, '')
    .replace(/^REQ-[A-Za-z0-9_-]+(?::\s*|\s+)/i, '')
    .trim()
    .toLowerCase();
}

export function parseReqBlocks(sectionText: string): DeltaBlock[] {
  const blocks: DeltaBlock[] = [];
  const lines = sectionText.split(/\r?\n/);
  let current: { reqId: string; heading: string; lines: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    blocks.push({
      reqId: current.reqId,
      heading: current.heading,
      content: current.lines.join('\n').trim(),
    });
    current = null;
  };

  for (const line of lines) {
    // Keep nested Scenario headings inside the current Requirement block
    if (/^#{3,5}\s+Scenario\b/i.test(line)) {
      if (current) current.lines.push(line);
      continue;
    }
    const reqPrefixMatch = line.match(
      /^#{3,4}\s+Requirement:\s*(REQ-[A-Za-z0-9_-]+)(?:(?::\s*|\s+)(.*))?$/i,
    );
    if (reqPrefixMatch) {
      flush();
      const rawId = (reqPrefixMatch[1] ?? '').trim();
      const title = (reqPrefixMatch[2] ?? '').trim();
      current = {
        reqId: rawId,
        heading: title ? `### ${rawId}: ${title}` : `### ${rawId}`,
        lines: [],
      };
      continue;
    }
    const namedReqMatch = line.match(/^#{3,4}\s+Requirement:\s*(.+?)\s*$/i);
    if (namedReqMatch) {
      flush();
      const title = (namedReqMatch[1] ?? '').trim();
      current = {
        reqId: title,
        heading: `### Requirement: ${title}`,
        lines: [],
      };
      continue;
    }
    const m = line.match(/^#{3,4}\s+((?:REQ-[A-Za-z0-9_-]+)|[^\n:]+)(?::(.*))?$/);
    if (m) {
      flush();
      const rawId = (m[1] ?? '').trim();
      const titleSuffix = m[2] ? `:${m[2]}` : '';
      current = {
        reqId: rawId,
        heading: `### ${rawId}${titleSuffix}`,
        lines: [],
      };
      continue;
    }
    const bulletReq = line.match(
      /^\s*[-*]\s+\*{0,2}(REQ-[A-Za-z0-9_-]+)\*{0,2}(?:(?::\s*|\s+)(.*))?$/,
    );
    if (bulletReq && !current) {
      const rawId = (bulletReq[1] ?? '').trim();
      const desc = (bulletReq[2] ?? '').trim();
      blocks.push({
        reqId: rawId,
        heading: desc ? `### ${rawId}: ${desc}` : `### ${rawId}`,
        content: desc,
      });
      continue;
    }
    if (current) {
      current.lines.push(line);
    }
  }
  flush();
  return blocks;
}

export function parseDeltaFromBody(body: string): ParsedDelta {
  const lines = body.split(/\r?\n/);
  let inDelta = false;
  let currentBucket: 'added' | 'modified' | 'removed' | null = null;
  const buckets: Record<'added' | 'modified' | 'removed', string[]> = {
    added: [],
    modified: [],
    removed: [],
  };

  for (const line of lines) {
    if (/^##\s+Delta\s*$/i.test(line)) {
      inDelta = true;
      currentBucket = null;
      continue;
    }
    if (!inDelta) continue;

    if (/^#{2,3}\s+ADDED(?:\s+Requirements)?\s*$/i.test(line)) {
      currentBucket = 'added';
      continue;
    }
    if (/^#{2,3}\s+MODIFIED(?:\s+Requirements)?\s*$/i.test(line)) {
      currentBucket = 'modified';
      continue;
    }
    if (/^#{2,3}\s+REMOVED(?:\s+Requirements)?\s*$/i.test(line)) {
      currentBucket = 'removed';
      continue;
    }
    if (/^##\s+/.test(line)) {
      break;
    }
    if (currentBucket) {
      buckets[currentBucket].push(line);
    }
  }

  const addedText = buckets.added.join('\n').trim();
  const modifiedText = buckets.modified.join('\n').trim();
  const removedText = buckets.removed.join('\n').trim();

  const added = parseReqBlocks(addedText);
  const modified = parseReqBlocks(modifiedText);

  const removedIds = new Set<string>();
  for (const b of parseReqBlocks(removedText)) {
    removedIds.add(b.reqId);
  }
  for (const line of removedText.split(/\r?\n/)) {
    const m = line.match(/^-\s+`?(REQ-[A-Za-z0-9_-]+)`?/);
    if (m?.[1]) removedIds.add(m[1]);
  }

  return { added, modified, removed: [...removedIds] };
}

export interface ArchiveOutcomeSummary {
  archivedAt: string;
  commitSha: string | null;
  commitPending?: boolean;
  gateId?: string;
  gatePassed?: boolean;
  gateDurationMs?: number;
  acResults?: Array<{ acId: string; passed: boolean; mode: string; exitCode?: number }>;
  touchedFiles?: string[];
}

export interface ArchiveSpecResult {
  mergedSpecPath: string | null;
  removedChangePath: string | null;
  archivedChangePath: string | null;
  addedCount: number;
  modifiedCount: number;
  removedCount: number;
}

function renderOutcomeMarkdown(outcome: ArchiveOutcomeSummary): string {
  const lines: string[] = ['## Outcome', `- Archived: \`${outcome.archivedAt}\``];
  if (outcome.commitSha && outcome.commitSha !== 'UNBORN') {
    lines.push(
      outcome.commitPending
        ? `- Base Commit: \`${outcome.commitSha.slice(0, 8)}\` *(verified uncommitted working-tree edits; commit pending at archive time)*`
        : `- Commit: \`${outcome.commitSha.slice(0, 8)}\``,
    );
  }
  if (outcome.gateId) {
    const statusLabel = outcome.gatePassed ? 'PASS' : 'FAIL';
    const dur =
      typeof outcome.gateDurationMs === 'number'
        ? `, ${(outcome.gateDurationMs / 1000).toFixed(1)}s`
        : '';
    lines.push(`- Gate: \`${outcome.gateId}\` (**${statusLabel}**${dur})`);
  }
  if (outcome.acResults && outcome.acResults.length > 0) {
    lines.push('- Verification:');
    for (const ac of outcome.acResults) {
      const exitPart = typeof ac.exitCode === 'number' ? `, exit ${ac.exitCode}` : '';
      lines.push(`  - \`${ac.acId}\`: ${ac.passed ? 'PASS' : 'FAIL'} (${ac.mode}${exitPart})`);
    }
  }
  if (outcome.touchedFiles && outcome.touchedFiles.length > 0) {
    const preview = outcome.touchedFiles.slice(0, 12).map((f) => `\`${f}\``);
    const more =
      outcome.touchedFiles.length > 12 ? ` (+${outcome.touchedFiles.length - 12} more)` : '';
    lines.push(`- Files Touched (${outcome.touchedFiles.length}): ${preview.join(', ')}${more}`);
  }
  return lines.join('\n');
}

/**
 * Merges a change's OpenSpec delta (ADDED / MODIFIED / REMOVED) into `.lattice/specs/<domain>.md`
 * and moves the completed change spec to `.lattice/specs/archive/<taskId>.md` so task plans remain
 * auditable without cluttering active change specs or touching the git staging index.
 */
export function mergeAndArchiveChangeSpec(
  paths: RepoPaths,
  taskId: string,
  fallbackDomain?: string | null,
  outcome?: ArchiveOutcomeSummary,
): ArchiveSpecResult {
  const changePath = getChangeFilePath(paths, taskId);
  const doc = readChangeDocument(changePath);
  if (!doc) {
    return {
      mergedSpecPath: null,
      removedChangePath: null,
      archivedChangePath: null,
      addedCount: 0,
      modifiedCount: 0,
      removedCount: 0,
    };
  }

  const delta = parseDeltaFromBody(doc.body);
  const domain = doc.frontmatter.domain ?? fallbackDomain ?? null;
  let mergedSpecPath: string | null = null;

  const hasDelta = delta.added.length > 0 || delta.modified.length > 0 || delta.removed.length > 0;

  if (domain && hasDelta) {
    const safeDomain = domain.replace(/[^a-zA-Z0-9._-]/g, '-');
    mergedSpecPath = path.join(paths.specsDir, `${safeDomain}.md`);
    const headSha = getHeadSha(paths.worktreeRoot);

    let fmData: Record<string, unknown> = {
      domain: safeDomain,
      tracks: doc.frontmatter.allow,
      verifiedAtSha: headSha,
      staleThresholdCommits: 10,
    };
    let existingBody = `# ${safeDomain} Specification\n\n## Requirements\n`;

    if (fs.existsSync(mergedSpecPath)) {
      const parsed = parseFrontmatter<Record<string, unknown>>(
        fs.readFileSync(mergedSpecPath, 'utf8'),
      );
      const validFm = LivingSpecFrontmatterSchema.safeParse({
        domain: safeDomain,
        ...parsed.data,
      });
      const existingTracks = validFm.success ? validFm.data.tracks : [];
      const mergedTracks = [...new Set([...existingTracks, ...doc.frontmatter.allow])];
      fmData = {
        domain: safeDomain,
        tracks: mergedTracks,
        verifiedAtSha: headSha,
        staleThresholdCommits: validFm.success ? validFm.data.staleThresholdCommits : 10,
      };
      existingBody = parsed.body;
    }

    const reqSectionMatch = existingBody.match(/^([\s\S]*?^##\s+Requirements\s*$)([\s\S]*)$/im);
    const prefix = reqSectionMatch?.[1]
      ? reqSectionMatch[1].trimEnd()
      : `${existingBody.trimEnd()}\n\n## Requirements`;
    const existingReqText = reqSectionMatch?.[2] ?? '';

    const reqMap = new Map<string, DeltaBlock>();
    const titleToKey = new Map<string, string>();
    for (const block of parseReqBlocks(existingReqText)) {
      reqMap.set(block.reqId, block);
      const normTitle = normalizeRequirementTitle(block.heading);
      if (normTitle) titleToKey.set(normTitle, block.reqId);
    }
    for (const id of delta.removed) {
      const targetKey = reqMap.has(id) ? id : titleToKey.get(normalizeRequirementTitle(id));
      if (targetKey) {
        reqMap.delete(targetKey);
      }
    }
    for (const mod of delta.modified) {
      const targetKey = reqMap.has(mod.reqId)
        ? mod.reqId
        : titleToKey.get(normalizeRequirementTitle(mod.reqId));
      if (targetKey) {
        const existing = reqMap.get(targetKey);
        reqMap.set(targetKey, {
          reqId: targetKey,
          heading: existing && /^REQ-/i.test(targetKey) ? existing.heading : mod.heading,
          content: mod.content,
        });
      } else {
        reqMap.set(mod.reqId, mod);
      }
    }
    for (const add of delta.added) {
      reqMap.set(add.reqId, add);
    }

    const renderedReqs = [...reqMap.values()].map((b) => `${b.heading}\n${b.content}`).join('\n\n');

    const newBody = renderedReqs ? `${prefix}\n\n${renderedReqs}\n` : `${prefix}\n\n*(none)*\n`;
    const serialized = stringifyFrontmatter(fmData, newBody);
    fs.mkdirSync(path.dirname(mergedSpecPath), { recursive: true });
    fs.writeFileSync(mergedSpecPath, serialized, 'utf8');
  }

  let archivedChangePath: string | null = null;
  if (fs.existsSync(changePath)) {
    const archiveDir = path.join(paths.specsDir, 'archive');
    fs.mkdirSync(archiveDir, { recursive: true });
    archivedChangePath = path.join(archiveDir, `${taskId}.md`);
    const existingRaw = fs.readFileSync(changePath, 'utf8');
    const finalRaw =
      outcome && !/^##\s+Outcome\b/im.test(existingRaw)
        ? `${existingRaw.trimEnd()}\n\n${renderOutcomeMarkdown(outcome)}\n`
        : existingRaw;
    fs.writeFileSync(archivedChangePath, finalRaw, 'utf8');
    fs.unlinkSync(changePath);
  }

  return {
    mergedSpecPath,
    removedChangePath: changePath,
    archivedChangePath,
    addedCount: delta.added.length,
    modifiedCount: delta.modified.length,
    removedCount: delta.removed.length,
  };
}
