import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeRelPath } from './glob.js';

export interface RepoPaths {
  /** Top-level directory of the current git working tree (or cwd if not a git repo). */
  worktreeRoot: string;
  /** Main repository root derived from --git-common-dir (shared across all worktrees). */
  mainRepoRoot: string;
  /** True when inside a git repository. */
  isGitRepo: boolean;
  /** True when running inside a linked git worktree rather than the main worktree. */
  isLinkedWorktree: boolean;
  /** Shared .lattice directory inside mainRepoRoot (or current worktree for tracked files). */
  latticeDir: string;
  /** Shared local runtime directory (.lattice/.local) anchored to mainRepoRoot. */
  localDir: string;
  configPath: string;
  specsDir: string;
  changesDir: string;
  streamPath: string;
  stateDbPath: string;
  localIdentityPath: string;
}

export function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

export function runGit(
  cwd: string,
  args: string[],
  envExtra?: Record<string, string>,
): { ok: boolean; stdout: string; stderr: string; status: number } {
  const res = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: envExtra ? { ...process.env, ...envExtra } : process.env,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    ok: res.status === 0,
    stdout: (res.stdout ?? '').trimEnd(),
    stderr: (res.stderr ?? '').trimEnd(),
    status: res.status ?? 1,
  };
}

export function runGitOrThrow(
  cwd: string,
  args: string[],
  envExtra?: Record<string, string>,
): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: envExtra ? { ...process.env, ...envExtra } : process.env,
    maxBuffer: 20 * 1024 * 1024,
  }).trimEnd();
}

function findGitEntryFast(startDir: string): {
  worktreeRoot: string;
  gitDir: string;
  mainRepoRoot: string;
} | null {
  let cur = startDir;
  while (true) {
    const dotGit = path.join(cur, '.git');
    if (fs.existsSync(dotGit)) {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) {
        return { worktreeRoot: cur, gitDir: dotGit, mainRepoRoot: cur };
      }
      if (stat.isFile()) {
        const raw = fs.readFileSync(dotGit, 'utf8').trim();
        const m = raw.match(/^gitdir:\s*(.+)$/i);
        if (m?.[1]) {
          const absGitDir = path.resolve(cur, m[1].trim());
          const commonFile = path.join(absGitDir, 'commondir');
          let mainRepoRoot = cur;
          if (fs.existsSync(commonFile)) {
            const relCommon = fs.readFileSync(commonFile, 'utf8').trim();
            const absCommon = path.resolve(absGitDir, relCommon);
            const resolvedCommon = fs.existsSync(absCommon)
              ? fs.realpathSync(absCommon)
              : absCommon;
            if (path.basename(resolvedCommon) === '.git') {
              mainRepoRoot = path.dirname(resolvedCommon);
            }
          }
          return { worktreeRoot: cur, gitDir: absGitDir, mainRepoRoot };
        }
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * Resolves worktree root and shared main repository root in <0.2ms using direct `.git` / `commondir`
 * inspection (zero git subprocess spawns on the hook hot path!).
 * Ensures all linked worktrees and subdirectories share the exact same `.lattice/.local/`
 * runtime SQLite DB and personal identity file (fixing Trellis #587 and #667).
 */
export function resolveRepoPaths(startDir: string = process.cwd()): RepoPaths {
  const resolvedStart = fs.existsSync(startDir)
    ? fs.realpathSync(startDir)
    : path.resolve(startDir);
  const fast = findGitEntryFast(resolvedStart);

  if (!fast) {
    const latticeDir = path.join(resolvedStart, '.lattice');
    const localDir = path.join(latticeDir, '.local');
    return {
      worktreeRoot: resolvedStart,
      mainRepoRoot: resolvedStart,
      isGitRepo: false,
      isLinkedWorktree: false,
      latticeDir,
      localDir,
      configPath: path.join(latticeDir, 'lattice.yaml'),
      specsDir: path.join(latticeDir, 'specs'),
      changesDir: path.join(latticeDir, 'specs', 'changes'),
      streamPath: path.join(latticeDir, 'stream.jsonl'),
      stateDbPath: path.join(localDir, 'state.db'),
      localIdentityPath: path.join(localDir, 'local.yaml'),
    };
  }

  const worktreeRoot = fs.realpathSync(fast.worktreeRoot);
  const mainRepoRoot = fs.existsSync(fast.mainRepoRoot)
    ? fs.realpathSync(fast.mainRepoRoot)
    : fast.mainRepoRoot;
  const isLinkedWorktree = worktreeRoot !== mainRepoRoot;
  // Share the single canonical `.lattice` control-plane (stream.jsonl + specs) in `mainRepoRoot`
  // for linked worktrees so running `lt` inside a worktree never dirties `WT/.lattice/stream.jsonl`
  // or splits events across ephemeral worktrees.
  const controlRoot =
    isLinkedWorktree && fs.existsSync(path.join(mainRepoRoot, '.lattice'))
      ? mainRepoRoot
      : worktreeRoot;
  const latticeDir = path.join(controlRoot, '.lattice');
  const localDir = path.join(mainRepoRoot, '.lattice', '.local');
  const wtConfigPath = path.join(worktreeRoot, '.lattice', 'lattice.yaml');
  const configPath = fs.existsSync(wtConfigPath)
    ? wtConfigPath
    : path.join(latticeDir, 'lattice.yaml');

  return {
    worktreeRoot,
    mainRepoRoot,
    isGitRepo: true,
    isLinkedWorktree,
    latticeDir,
    localDir,
    configPath,
    specsDir: path.join(latticeDir, 'specs'),
    changesDir: path.join(latticeDir, 'specs', 'changes'),
    streamPath: path.join(latticeDir, 'stream.jsonl'),
    stateDbPath: path.join(localDir, 'state.db'),
    localIdentityPath: path.join(localDir, 'local.yaml'),
  };
}

export function getCurrentBranch(cwd: string): string {
  const resolved = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd);
  const fast = findGitEntryFast(resolved);
  if (fast) {
    const headPath = path.join(fast.gitDir, 'HEAD');
    if (fs.existsSync(headPath)) {
      const head = fs.readFileSync(headPath, 'utf8').trim();
      const refM = head.match(/^ref:\s*refs\/heads\/(.+)$/);
      if (refM?.[1]) return refM[1];
      if (/^[0-9a-f]{7,40}$/i.test(head)) return `detached-${head.slice(0, 7)}`;
    }
  }
  const res = runGit(cwd, ['symbolic-ref', '--short', 'HEAD']);
  if (res.ok && res.stdout.trim()) return res.stdout.trim();
  const rev = runGit(cwd, ['rev-parse', '--short', 'HEAD']);
  return rev.ok ? `detached-${rev.stdout.trim()}` : 'unborn';
}

export function getHeadSha(cwd: string): string {
  const res = runGit(cwd, ['rev-parse', 'HEAD']);
  return res.ok && res.stdout.trim() ? res.stdout.trim() : 'UNBORN';
}

export function isWorkingTreeClean(cwd: string): { clean: boolean; dirtyFiles: string[] } {
  const res = runGit(cwd, ['status', '--porcelain']);
  if (!res.ok) return { clean: true, dirtyFiles: [] };
  const dirtyFiles = res.stdout
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => normalizeRelPath(unquoteGitPath(line.slice(3))));
  return { clean: dirtyFiles.length === 0, dirtyFiles };
}

export function getDiffFiles(cwd: string, baseRef: string, stagedOnly = false): string[] {
  const files = new Set<string>();
  if (stagedOnly) {
    const staged = runGit(cwd, ['diff', '--cached', '--name-only']);
    if (staged.ok) {
      for (const line of staged.stdout.split(/\r?\n/)) {
        if (line.trim()) files.add(normalizeRelPath(unquoteGitPath(line)));
      }
    }
    return [...files].sort();
  }

  if (baseRef && baseRef !== 'UNBORN') {
    const committed = runGit(cwd, ['diff', '--name-only', `${baseRef}...HEAD`]);
    if (committed.ok) {
      for (const line of committed.stdout.split(/\r?\n/)) {
        if (line.trim()) files.add(normalizeRelPath(unquoteGitPath(line)));
      }
    } else {
      const direct = runGit(cwd, ['diff', '--name-only', `${baseRef}..HEAD`]);
      if (direct.ok) {
        for (const line of direct.stdout.split(/\r?\n/)) {
          if (line.trim()) files.add(normalizeRelPath(unquoteGitPath(line)));
        }
      }
    }
  }

  const working = runGit(cwd, ['status', '--porcelain']);
  if (working.ok) {
    for (const line of working.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const filePart = line.slice(3).trim().split(' -> ').pop() ?? '';
      if (filePart) files.add(normalizeRelPath(unquoteGitPath(filePart)));
    }
  }

  return [...files].sort();
}

export interface AddedDiffLine {
  file: string;
  line: number;
  text: string;
}

/**
 * Extracts all added lines from git diff (either staged-only or baseRef..working tree)
 * with accurate file path and 1-based line numbers.
 */
export function getAddedDiffLines(
  cwd: string,
  baseRef: string,
  stagedOnly = false,
): { added: AddedDiffLine[]; deletedFiles: string[] } {
  const args = stagedOnly
    ? ['diff', '--cached', '--unified=0', '--no-color']
    : baseRef && baseRef !== 'UNBORN'
      ? ['diff', '--unified=0', '--no-color', baseRef]
      : ['diff', '--unified=0', '--no-color', 'HEAD'];

  const res = runGit(cwd, args);
  const added: AddedDiffLine[] = [];
  const deletedFiles: string[] = [];

  if (res.ok && res.stdout) {
    let currentFile = '';
    let currentLine = 0;
    const lines = res.stdout.split(/\r?\n/);
    for (const raw of lines) {
      if (raw.startsWith('diff --git ')) {
        const quotedM = raw.match(/^diff --git "a\/(.+?)" "b\/(.+)"$/);
        const plainM = raw.match(/^diff --git a\/(.+?) b\/(.+)$/);
        const bPath = quotedM?.[2] ? unquoteGitPath(`"${quotedM[2]}"`) : plainM?.[2];
        currentFile = bPath ? normalizeRelPath(bPath) : '';
        currentLine = 0;
        continue;
      }
      if (raw.startsWith('deleted file mode ') && currentFile) {
        deletedFiles.push(currentFile);
        continue;
      }
      if (raw.startsWith('@@ ')) {
        const m = raw.match(/\+(\d+)(?:,(\d+))?/);
        currentLine = m?.[1] ? Number.parseInt(m[1], 10) : 1;
        continue;
      }
      if (raw.startsWith('+++') || raw.startsWith('---')) continue;
      if (raw.startsWith('+') && currentFile) {
        added.push({ file: currentFile, line: currentLine, text: raw.slice(1) });
        currentLine += 1;
      }
    }
  }

  // Also include untracked non-ignored files when not stagedOnly
  if (!stagedOnly) {
    const untracked = runGit(cwd, ['ls-files', '--others', '--exclude-standard']);
    if (untracked.ok && untracked.stdout) {
      for (const rel of untracked.stdout.split(/\r?\n/)) {
        const trimmed = unquoteGitPath(rel);
        if (!trimmed) continue;
        const abs = path.join(cwd, trimmed);
        try {
          const stat = fs.statSync(abs);
          if (!stat.isFile() || stat.size > 512 * 1024) continue;
          const content = fs.readFileSync(abs, 'utf8');
          if (content.includes('\u0000')) continue;
          const fileLines = content.split(/\r?\n/);
          fileLines.forEach((text, idx) => {
            added.push({ file: normalizeRelPath(trimmed), line: idx + 1, text });
          });
        } catch {
          // Ignore unreadable files
        }
      }
    }
  }

  return { added, deletedFiles };
}

export function countCommitsBetween(
  cwd: string,
  fromSha: string,
  toRef: string,
  pathGlobs: string[] = [],
): number {
  const args = ['rev-list', '--count', `${fromSha}..${toRef}`];
  if (pathGlobs.length > 0) {
    args.push('--', ...pathGlobs.map((g) => `:(glob)${g}`));
  }
  const res = runGit(cwd, args);
  if (!res.ok) return 0;
  const n = Number.parseInt(res.stdout.trim(), 10);
  return Number.isFinite(n) ? n : 0;
}
