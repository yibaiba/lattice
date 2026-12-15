import fs from 'node:fs';
import path from 'node:path';
import { getHeadSha, runGit, unquoteGitPath, type RepoPaths } from './git.js';
import { normalizeRelPath } from './glob.js';

const MAX_UNTRACKED_FILE_BYTES = 512 * 1024;
const DIFF_NAMES = ['diff', '--name-only', '--no-renames', '-z'];

function gitOutput(cwd: string, args: string[]): string {
  const result = runGit(cwd, args);
  if (!result.ok)
    throw new Error(
      `git ${args.find((arg) => !arg.startsWith('-'))} failed: ${result.stderr || result.stdout}`,
    );
  return result.stdout;
}

function gitPaths(cwd: string, args: string[]): string[] {
  return gitOutput(cwd, args).split('\0').filter(Boolean);
}

export function isWorkingTreeClean(cwd: string): { clean: boolean; dirtyFiles: string[] } {
  // Suppress rename folding so both the removed path and its replacement get checked.
  const entries = gitPaths(cwd, [
    '--no-optional-locks',
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    '--untracked-files=all',
  ]);
  const dirtyFiles = entries.map((entry) => normalizeRelPath(entry.slice(3)));
  return { clean: dirtyFiles.length === 0, dirtyFiles };
}

type StagedSources = Map<string, (() => string) | null>;

function getStagedChanges(cwd: string): StagedSources {
  // --no-renames gives each NUL-delimited raw record exactly one path, even for moves.
  const fields = gitPaths(cwd, ['diff', '--cached', '--no-renames', '--raw', '--no-abbrev', '-z']);
  const changes: StagedSources = new Map();
  for (let i = 0; i < fields.length; i += 2) {
    const [, mode, , oid] = fields[i]!.split(' ');
    const file = normalizeRelPath(fields[i + 1]!);
    // Only regular files have source content to probe. Keep deletions in boundary checks.
    const readBlob =
      mode?.startsWith('100') && oid ? () => gitOutput(cwd, ['cat-file', 'blob', oid]) : null;
    changes.set(file, readBlob);
  }
  return changes;
}

function touchedSince(
  cwd: string,
  refs: { base: string; head: string },
  dirtyFiles: string[],
): string[] {
  const { base, head } = refs;
  const files = new Set(dirtyFiles);
  if (base !== 'HEAD') {
    const range = head === 'UNBORN' ? [base] : [base, head];
    const names = gitPaths(cwd, [...DIFF_NAMES, '--end-of-options', ...range, '--']);
    for (const file of names) files.add(normalizeRelPath(file));
  }
  return [...files].sort();
}

export function getDiffFiles(cwd: string, baseRef: string, stagedOnly = false): string[] {
  if (stagedOnly) return [...getStagedChanges(cwd).keys()].sort();
  return workingDiffScope(cwd, baseRef, getHeadSha(cwd)).touchedFiles;
}

export interface AddedDiffLine {
  file: string;
  line: number;
  text: string;
}

function diffBase(cwd: string, baseRef: string, head: string): string {
  if (baseRef === 'UNBORN' || head === 'UNBORN') {
    // The empty tree works before the first commit, including SHA-256 repositories.
    if (baseRef && baseRef !== 'HEAD' && baseRef !== 'UNBORN') {
      const target = runGit(cwd, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${baseRef}^{commit}`,
      ]);
      if (!target.ok) throw new Error(`Cannot resolve Git base '${baseRef}': ${target.stderr}`);
      return target.stdout;
    }
    return gitOutput(cwd, ['hash-object', '-t', 'tree', '--stdin']);
  }
  if (!baseRef || baseRef === 'HEAD' || baseRef === head) return 'HEAD';
  const common = runGit(cwd, ['merge-base', '--', baseRef, head]);
  if (common.ok) return common.stdout === head ? 'HEAD' : common.stdout;
  // Disjoint histories have no merge base. Compare their trees directly.
  if (common.status === 1 && !common.stderr) return baseRef;
  throw new Error(`git merge-base failed for '${baseRef}': ${common.stderr}`);
}

function patchFileName(header: string): string {
  const name = header.slice('+++ '.length).replace(/\t$/, '');
  const decoded = name.startsWith('"') ? unquoteGitPath(name) : name;
  return normalizeRelPath(decoded.slice('b/'.length));
}

function parseAddedLines(patch: string): AddedDiffLine[] {
  const added: AddedDiffLine[] = [];
  let file = '';
  let line = 0;
  for (const raw of patch.split(/\r?\n/)) {
    if (raw.startsWith('diff --git ')) {
      file = '';
      line = 0;
    } else if (raw.startsWith('@@ ')) {
      const hunk = raw.match(/\+(\d+)/);
      if (!hunk || !file) throw new Error('Invalid Git patch hunk header');
      line = Number(hunk[1]);
    } else if (line > 0 && raw.startsWith('+')) {
      added.push({ file, line, text: raw.slice(1) });
      line++;
    } else if (line > 0 && raw.startsWith(' ')) {
      line++;
    } else if (raw.startsWith('+++ ')) {
      file = patchFileName(raw);
    }
  }
  return added;
}

function appendUntrackedLines(cwd: string, added: AddedDiffLine[]): void {
  const files = gitPaths(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  for (const file of files) {
    const abs = path.join(cwd, file);
    const stat = fs.lstatSync(abs);
    if (!stat.isFile() || stat.size > MAX_UNTRACKED_FILE_BYTES) continue;
    const content = fs.readFileSync(abs, 'utf8');
    if (content.includes('\u0000')) continue;
    const lines = content.split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    lines.forEach((text, index) => {
      added.push({ file: normalizeRelPath(file), line: index + 1, text });
    });
  }
}

/** Extract added lines from the index or the working tree without modifying either. */
export function getAddedDiffLines(
  cwd: string,
  baseRef: string,
  stagedOnly = false,
): { added: AddedDiffLine[]; deletedFiles: string[] } {
  const base = stagedOnly ? null : diffBase(cwd, baseRef, getHeadSha(cwd));
  return readChanges(cwd, base);
}

function readChanges(cwd: string, base: string | null) {
  const refs = base === null ? ['--cached'] : ['--end-of-options', base];
  const patch = gitOutput(cwd, [
    'diff',
    '--unified=0',
    '--no-color',
    '--no-ext-diff',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    ...refs,
    '--',
  ]);
  const added = parseAddedLines(patch);
  // Binary and empty deletions have no ---/+++ headers. Ask Git for their exact paths.
  const deletedFiles = /^deleted file mode /m.test(patch)
    ? gitPaths(cwd, ['diff', '--name-only', '-z', '--diff-filter=D', ...refs, '--']).map(
        normalizeRelPath,
      )
    : [];
  if (base !== null) appendUntrackedLines(cwd, added);
  return { added, deletedFiles };
}

interface GateDiff {
  staged: StagedSources | null;
  touchedFiles: string[];
  dirtyFiles: string[];
  added: AddedDiffLine[];
  deletedFiles: string[];
}

/** Resolve the base and working tree status once for all checks in a gate. */
export function collectGateDiff(
  paths: RepoPaths,
  opts: { baseRef: string; headSha: string; stagedOnly: boolean },
): GateDiff {
  if (!paths.isGitRepo) {
    return { staged: null, touchedFiles: [], dirtyFiles: [], added: [], deletedFiles: [] };
  }
  const cwd = paths.worktreeRoot;
  if (opts.stagedOnly) {
    const staged = getStagedChanges(cwd);
    return {
      staged,
      touchedFiles: [...staged.keys()].sort(),
      dirtyFiles: [],
      ...readChanges(cwd, null),
    };
  }
  const { base, touchedFiles, dirtyFiles } = workingDiffScope(cwd, opts.baseRef, opts.headSha);
  return { staged: null, touchedFiles, dirtyFiles, ...readChanges(cwd, base) };
}

function workingDiffScope(cwd: string, baseRef: string, head: string) {
  const { dirtyFiles } = isWorkingTreeClean(cwd);
  const base = diffBase(cwd, baseRef, head);
  const touchedFiles = touchedSince(cwd, { base, head }, dirtyFiles);
  return { base, touchedFiles, dirtyFiles };
}
