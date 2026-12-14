import type { DatabaseSync } from 'node:sqlite';
import type { LatticeConfig } from '../schema/index.js';
import { matchVaccines } from '../memory/index.js';
import { getRoleContextRefs } from '../specs/index.js';
import { getTaskById } from '../store/index.js';
import { matchGlobList, type RepoPaths } from '../util/index.js';
import { refreshRepoMap } from './repo-map.js';
import { sliceReference } from './slicer.js';

export interface SurgicalBriefPacket {
  taskId: string;
  title: string;
  rigor: string;
  allowGlobs: string[];
  symbols: Array<{ file: string; exports: string[] }>;
  slices: Array<{ ref: string; startLine?: number; endLine?: number; content: string }>;
  vaccines: Array<{ id: string; rule: string; fixPattern: string }>;
  acCommands: Array<{ id: string; text: string; verify?: string }>;
  compactText: string;
}

function capBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8') + '\n...[capped]';
}

/**
 * Builds an Open-Book Surgical Briefing Pack (<= ~1500 tokens) tailored for
 * guided / local small-model workers so they never guess paths, signatures, or ACs.
 */
export function buildSurgicalBrief(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  taskId: string,
  opts: { maxBytes?: number; refreshMap?: boolean } = {},
): SurgicalBriefPacket {
  const maxBytes = Math.max(1200, opts.maxBytes ?? 4800);
  const task = getTaskById(db, taskId);
  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }

  if (opts.refreshMap !== false) {
    try {
      refreshRepoMap(db, paths.worktreeRoot);
    } catch {
      // Non-fatal
    }
  }

  // 1. Collect exported symbols for files inside task.allowGlobs (or top repo files if open)
  const symbolEntries: Array<{ file: string; exports: string[] }> = [];
  try {
    const rows = db
      .prepare('SELECT rel_path, exports_json FROM repo_files ORDER BY rel_path ASC LIMIT 400')
      .all() as Array<{ rel_path: string; exports_json: string }>;

    for (const r of rows) {
      if (task.allowGlobs.length > 0 && !matchGlobList(r.rel_path, task.allowGlobs)) {
        continue;
      }
      let rawExports: Array<{ name?: string; signature?: string } | string> = [];
      try {
        rawExports = JSON.parse(r.exports_json || '[]') as Array<
          { name?: string; signature?: string } | string
        >;
      } catch {
        rawExports = [];
      }
      const names = rawExports
        .map((e) => (typeof e === 'string' ? e : (e.signature ?? e.name ?? '')).trim())
        .filter(Boolean)
        .slice(0, 8);
      if (names.length > 0) {
        symbolEntries.push({ file: r.rel_path, exports: names });
      }
      if (symbolEntries.length >= 10) break;
    }
  } catch {
    // Non-fatal
  }

  // 2. Pre-bake targeted code slices from task context refs
  const refs = getRoleContextRefs(task.context, 'implement');
  const slices: SurgicalBriefPacket['slices'] = [];
  for (const ref of refs.slice(0, 3)) {
    const sliced = sliceReference(paths.worktreeRoot, ref, 1000);
    if (sliced.found && sliced.content.trim()) {
      slices.push({
        ref,
        startLine: sliced.startLine,
        endLine: sliced.endLine,
        content: sliced.content.trim(),
      });
    }
  }

  // 3. Collect path-matched Pitfall Vaccines
  const probePath =
    task.allowGlobs[0]?.replace(/\*+$/, 'index.ts') ?? symbolEntries[0]?.file ?? 'src/index.ts';
  const matchedVaccines = matchVaccines(db, paths, config, {
    relPath: probePath,
    maxItems: 3,
  }).map((v) => ({ id: v.id, rule: v.rule, fixPattern: v.fixPattern }));

  // 4. Concrete acceptance criteria & remaining steps
  const remainingSteps = task.steps.filter((s) => !s.done);
  const acCommands = task.acs.map((a) => ({ id: a.id, text: a.text, verify: a.verify }));

  let goalText = '';
  if (task.specPath) {
    const goalSlice = sliceReference(paths.mainRepoRoot, `${task.specPath}#goal`, 400);
    if (goalSlice.found) {
      goalText = goalSlice.content
        .replace(/^#{1,6}\s+goal\s*/i, '')
        .trim()
        .slice(0, 320);
    }
  }

  const sections: string[] = [
    `[Lattice Surgical Brief (Open-Book Guided Pack)]`,
    `Task: ${task.id} (${task.rigor}${task.domain ? `, domain=${task.domain}` : ''}) - ${task.title}`,
    goalText && goalText !== task.title ? `Goal: ${goalText}` : '',
    task.allowGlobs.length > 0 ? `Allow: ${task.allowGlobs.join(', ')}` : '',
    task.denyGlobs.length > 0 ? `Deny: ${task.denyGlobs.join(', ')}` : '',
  ].filter(Boolean);

  if (remainingSteps.length > 0) {
    sections.push(
      `Remaining Steps:\n${remainingSteps.map((s) => `- ${s.id}: ${s.title}`).join('\n')}`,
    );
  }

  if (acCommands.length > 0) {
    sections.push(
      `Acceptance Criteria:\n${acCommands
        .map((a) => `- ${a.id}: ${a.text}${a.verify ? ` [verify: ${a.verify}]` : ''}`)
        .join('\n')}`,
    );
  }

  if (symbolEntries.length > 0) {
    sections.push(
      `Verified Symbols In Scope (DO NOT GUESS IMPORTS):\n${symbolEntries
        .map((s) => `- ${s.file}: ${s.exports.join(', ')}`)
        .join('\n')}`,
    );
  }

  if (matchedVaccines.length > 0) {
    sections.push(
      `Pitfall Vaccines:\n${matchedVaccines
        .map((v) => `- ${v.rule}${v.fixPattern ? ` -> ${v.fixPattern}` : ''}`)
        .join('\n')}`,
    );
  }

  if (slices.length > 0) {
    const sliceText = slices
      .map(
        (s) =>
          `--- ${s.ref}${s.startLine ? ` (L${s.startLine}-${s.endLine ?? s.startLine})` : ''} ---\n${s.content}`,
      )
      .join('\n\n');
    sections.push(`Pre-Baked Context Slices:\n${sliceText}`);
  }

  return {
    taskId: task.id,
    title: task.title,
    rigor: task.rigor,
    allowGlobs: task.allowGlobs,
    symbols: symbolEntries,
    slices,
    vaccines: matchedVaccines,
    acCommands,
    compactText: capBytes(sections.join('\n\n'), maxBytes),
  };
}
