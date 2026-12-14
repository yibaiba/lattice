import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import type { GateIssue, LatticeConfig, TaskRecord } from '../schema/index.js';
import { getTaskById } from '../store/index.js';
import { HARNESS_SCAFFOLD_DIR_RE } from './boundary.js';
import {
  getAddedDiffLines,
  isWorkingTreeClean,
  normalizeRelPath,
  runGit,
  type RepoPaths,
} from '../util/index.js';

export interface MutationCandidate {
  id: string;
  file: string;
  line: number;
  operator: string;
  original: string;
  mutated: string;
}

export interface MutantOutcome extends MutationCandidate {
  status: 'killed' | 'survived' | 'timeout';
  exitCode: number | null;
  durationMs: number;
}

export interface MutationReport {
  passed: boolean;
  baselinePassed: boolean;
  skippedReason?: string;
  testCommand: string | null;
  sandboxStrategy?: 'worktree' | 'copy';
  setupMs?: number;
  testedCount: number;
  killedCount: number;
  survivedCount: number;
  killScore: number;
  durationMs: number;
  mutants: MutantOutcome[];
  issues: GateIssue[];
}

const TEST_OR_NON_SOURCE_RE =
  /(?:^|\/)(?:__tests__|tests?|fixtures?|src\/test)\/|\.(?:test|spec|d)\.[cm]?[jt]sx?$|_test\.(?:go|py|rs|dart)$|_spec\.rb$|Tests?\.(?:java|kt|cs|php|swift)$|\.(?:md|json|ya?ml|css|scss|html|svg|png|lock)$/i;

const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|php|rb|swift|dart)$/i;

const SKIP_COPY_DIRS = new Set([
  '.git',
  'node_modules',
  '.lattice',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '__pycache__',
  '.venv',
]);

interface MutationRule {
  operator: string;
  apply: (line: string) => string | null;
}

const MUTATION_RULES: MutationRule[] = [
  {
    operator: 'strict-eq-flip',
    apply: (line) => {
      if (line.includes('===')) return line.replace('===', '!==');
      if (line.includes('!==')) return line.replace('!==', '===');
      return null;
    },
  },
  {
    operator: 'relational-flip',
    apply: (line) => {
      if (/\s>=\s/.test(line)) return line.replace(/\s>=\s/, ' < ');
      if (/\s<=\s/.test(line)) return line.replace(/\s<=\s/, ' > ');
      if (/\s>\s/.test(line) && !/=>/.test(line)) return line.replace(/\s>\s/, ' <= ');
      if (/\s<\s/.test(line) && !/<[A-Za-z]/.test(line)) return line.replace(/\s<\s/, ' >= ');
      return null;
    },
  },
  {
    operator: 'logical-flip',
    apply: (line) => {
      if (line.includes(' && ')) return line.replace(' && ', ' || ');
      if (line.includes(' || ')) return line.replace(' || ', ' && ');
      if (line.includes(' ?? ')) return line.replace(' ?? ', ' || ');
      return null;
    },
  },
  {
    operator: 'guard-negate',
    apply: (line) => {
      if (/\bif\s*\(\s*!([A-Za-z0-9_.$()]+)\s*\)/.test(line)) {
        return line.replace(/\bif\s*\(\s*!([A-Za-z0-9_.$()]+)\s*\)/, 'if ($1)');
      }
      return null;
    },
  },
  {
    operator: 'return-bool-flip',
    apply: (line) => {
      if (/\breturn\s+true\b/.test(line)) return line.replace(/\breturn\s+true\b/, 'return false');
      if (/\breturn\s+false\b/.test(line)) return line.replace(/\breturn\s+false\b/, 'return true');
      return null;
    },
  },
  {
    operator: 'arithmetic-flip',
    apply: (line) => {
      if (/\s\+\s+1\b/.test(line)) return line.replace(/\s\+\s+1\b/, ' - 1');
      if (/\s-\s+1\b/.test(line)) return line.replace(/\s-\s+1\b/, ' + 1');
      if (/\s\*\s+/.test(line) && !/^\s*\*/.test(line)) return line.replace(/\s\*\s+/, ' + ');
      return null;
    },
  },
  {
    operator: 'eq-flip',
    apply: (line) => {
      if (/(?<![=!])==(?!=)/.test(line)) return line.replace(/(?<![=!])==(?!=)/, '!=');
      if (/(?<!!)!=(?!=)/.test(line)) return line.replace(/(?<!!)!=(?!=)/, '==');
      return null;
    },
  },
];

function isMutableCodeLine(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('import ') ||
    trimmed.startsWith('export type ') ||
    trimmed.startsWith('interface ') ||
    trimmed.startsWith('type ')
  ) {
    return false;
  }
  if (/\/\/\s*lattice-allow/i.test(trimmed)) return false;
  return true;
}

export function extractMutationCandidates(
  addedLines: Array<{ file: string; line: number; text: string }>,
  maxMutants = 5,
): MutationCandidate[] {
  const candidates: MutationCandidate[] = [];
  const seen = new Set<string>();

  for (const item of addedLines) {
    if (candidates.length >= maxMutants) break;
    const norm = normalizeRelPath(item.file);
    if (HARNESS_SCAFFOLD_DIR_RE.test(norm)) continue;
    if (!CODE_EXT_RE.test(norm) || TEST_OR_NON_SOURCE_RE.test(norm)) continue;
    if (!isMutableCodeLine(item.text)) continue;

    const key = `${norm}:${item.line}`;
    if (seen.has(key)) continue;

    for (const rule of MUTATION_RULES) {
      const mutated = rule.apply(item.text);
      if (mutated && mutated !== item.text) {
        seen.add(key);
        candidates.push({
          id: `M${candidates.length + 1}`,
          file: norm,
          line: item.line,
          operator: rule.operator,
          original: item.text,
          mutated,
        });
        break;
      }
    }
  }
  return candidates;
}

function copyWorkspaceToSandbox(srcRoot: string, dstRoot: string): void {
  const walk = (srcDir: string, dstDir: string) => {
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const srcPath = path.join(srcDir, entry.name);
      const dstPath = path.join(dstDir, entry.name);

      if (entry.name === 'node_modules') {
        try {
          fs.symlinkSync(srcPath, dstPath, process.platform === 'win32' ? 'junction' : 'dir');
        } catch {
          // Ignore symlink failure if not needed
        }
        continue;
      }
      if (SKIP_COPY_DIRS.has(entry.name)) continue;

      if (entry.isDirectory()) {
        walk(srcPath, dstPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, dstPath);
      } else if (entry.isSymbolicLink()) {
        try {
          const target = fs.readlinkSync(srcPath);
          fs.symlinkSync(target, dstPath);
        } catch {
          // Non-fatal
        }
      }
    }
  };
  walk(srcRoot, dstRoot);
}

function resolveMutationTestCommand(
  task: TaskRecord | null,
  config: LatticeConfig,
  overrideCmd?: string,
): string | null {
  if (overrideCmd?.trim()) return overrideCmd.trim();
  // Prefer the repository's configured test suite when available so mutating a reformatted
  // sibling line in a touched file isn't falsely flagged by a narrow single-AC test command.
  const testGate = config.gates.commands.find((c) =>
    /test|vitest|jest|pytest|spec/i.test(c.name + ' ' + c.cmd),
  );
  if (testGate) return testGate.cmd;
  const acCmd = task?.acs.find((a) => a.verify && a.verify.trim().length > 0)?.verify;
  if (acCmd) return acCmd.trim();
  return config.gates.commands[0]?.cmd ?? null;
}

function linkNodeModulesIntoSandbox(srcRoot: string, dstRoot: string): void {
  const linkIfPresent = (srcNm: string, dstNm: string) => {
    if (!fs.existsSync(srcNm) || fs.existsSync(dstNm)) return;
    try {
      fs.mkdirSync(path.dirname(dstNm), { recursive: true });
      fs.symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // Non-fatal
    }
  };
  linkIfPresent(path.join(srcRoot, 'node_modules'), path.join(dstRoot, 'node_modules'));
  for (const parent of ['packages', 'apps', 'libs', 'services']) {
    const pDir = path.join(srcRoot, parent);
    if (!fs.existsSync(pDir)) continue;
    try {
      for (const entry of fs.readdirSync(pDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        linkIfPresent(
          path.join(pDir, entry.name, 'node_modules'),
          path.join(dstRoot, parent, entry.name, 'node_modules'),
        );
      }
    } catch {
      // Non-fatal
    }
  }
}

function prepareMutationSandbox(
  srcRoot: string,
  sandboxDir: string,
  strategy: 'auto' | 'worktree' | 'copy',
): { usedStrategy: 'worktree' | 'copy'; cleanup: () => void } {
  if (strategy !== 'copy') {
    const wtDir = path.join(sandboxDir, 'wt');
    const addRes = runGit(srcRoot, ['worktree', 'add', '--detach', wtDir, 'HEAD']);
    if (addRes.ok && fs.existsSync(wtDir)) {
      // Overlay only dirty/untracked non-.lattice files so uncommitted working-tree edits are tested too
      const clean = isWorkingTreeClean(srcRoot);
      for (const rel of clean.dirtyFiles) {
        if (rel.startsWith('.lattice/')) continue;
        const srcAbs = path.join(srcRoot, rel);
        const dstAbs = path.join(wtDir, rel);
        if (fs.existsSync(srcAbs) && fs.statSync(srcAbs).isFile()) {
          fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
          fs.copyFileSync(srcAbs, dstAbs);
        } else if (!fs.existsSync(srcAbs) && fs.existsSync(dstAbs)) {
          try {
            fs.unlinkSync(dstAbs);
          } catch {
            // Non-fatal
          }
        }
      }
      linkNodeModulesIntoSandbox(srcRoot, wtDir);
      return {
        usedStrategy: 'worktree',
        cleanup: () => {
          runGit(srcRoot, ['worktree', 'remove', '--force', wtDir]);
          runGit(srcRoot, ['worktree', 'prune']);
          try {
            fs.rmSync(sandboxDir, { recursive: true, force: true });
          } catch {
            // Ignore cleanup errors
          }
        },
      };
    }
  }

  copyWorkspaceToSandbox(srcRoot, sandboxDir);
  return {
    usedStrategy: 'copy',
    cleanup: () => {
      try {
        fs.rmSync(sandboxDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    },
  };
}

/**
 * Targeted Diff Mutation Probe:
 * Applies single-line semantic mutations ONLY to diff-touched source lines inside a 100% isolated
 * temp shadow workspace (detached Git worktree + dirty overlay, never touching the live repo).
 * If tests remain green despite broken logic, flags `mutation-survived` to expose weak/fake AI tests.
 */
export function runTargetedMutationProbe(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: {
    taskId?: string;
    baseRef?: string;
    testCommand?: string;
    maxMutants?: number;
    timeoutSec?: number;
    sandboxStrategy?: 'auto' | 'worktree' | 'copy';
  } = {},
): MutationReport {
  const startMs = Date.now();
  const task = opts.taskId ? getTaskById(db, opts.taskId) : null;
  const baseRef = opts.baseRef ?? task?.baseSha ?? 'HEAD~1';
  const testCommand = resolveMutationTestCommand(task, config, opts.testCommand);

  if (!paths.isGitRepo) {
    return {
      passed: true,
      baselinePassed: true,
      skippedReason: 'Mutation probe requires a git repository.',
      testCommand,
      testedCount: 0,
      killedCount: 0,
      survivedCount: 0,
      killScore: 100,
      durationMs: Date.now() - startMs,
      mutants: [],
      issues: [],
    };
  }

  if (!testCommand) {
    return {
      passed: true,
      baselinePassed: true,
      skippedReason: 'No test/AC verify command configured for mutation probing.',
      testCommand: null,
      testedCount: 0,
      killedCount: 0,
      survivedCount: 0,
      killScore: 100,
      durationMs: Date.now() - startMs,
      mutants: [],
      issues: [],
    };
  }

  const { added } = getAddedDiffLines(paths.worktreeRoot, baseRef, false);
  const candidates = extractMutationCandidates(added, opts.maxMutants ?? 5);

  if (candidates.length === 0) {
    return {
      passed: true,
      baselinePassed: true,
      skippedReason: 'No mutable source-code lines found in diff.',
      testCommand,
      testedCount: 0,
      killedCount: 0,
      survivedCount: 0,
      killScore: 100,
      durationMs: Date.now() - startMs,
      mutants: [],
      issues: [],
    };
  }

  const timeoutMs = (opts.timeoutSec ?? 15) * 1000;
  const sandboxBase = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-mut-'));
  const setupStart = Date.now();
  const sandbox = prepareMutationSandbox(
    paths.worktreeRoot,
    sandboxBase,
    opts.sandboxStrategy ?? 'auto',
  );
  const sandboxDir =
    sandbox.usedStrategy === 'worktree' ? path.join(sandboxBase, 'wt') : sandboxBase;
  const setupMs = Date.now() - setupStart;

  try {
    // 1. Verify baseline tests pass in isolated sandbox before blaming mutants
    const baseRun = spawnSync(testCommand, {
      cwd: sandboxDir,
      shell: true,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (baseRun.status !== 0) {
      return {
        passed: false,
        baselinePassed: false,
        skippedReason: `Baseline test command failed in mutation sandbox (exit ${baseRun.status ?? 'timeout'}). Fix tests before running mutation probe.`,
        testCommand,
        sandboxStrategy: sandbox.usedStrategy,
        setupMs,
        testedCount: 0,
        killedCount: 0,
        survivedCount: 0,
        killScore: 0,
        durationMs: Date.now() - startMs,
        mutants: [],
        issues: [
          {
            gate: 'mutation',
            ruleId: 'mutation-baseline-failed',
            severity: 'block',
            message: `Baseline test failed before mutation probing (exit ${baseRun.status ?? 'timeout'}).`,
          },
        ],
      };
    }

    // 2. Test each targeted mutant sequentially inside the isolated sandbox
    const outcomes: MutantOutcome[] = [];
    for (const m of candidates) {
      const absTarget = path.join(sandboxDir, m.file);
      if (!fs.existsSync(absTarget)) continue;
      const originalFile = fs.readFileSync(absTarget, 'utf8');
      const fileLines = originalFile.split(/\r?\n/);
      const idx = m.line - 1;
      if (idx < 0 || idx >= fileLines.length || fileLines[idx] !== m.original) {
        // Fallback: locate exact original line if line numbers shifted slightly in working tree
        const altIdx = fileLines.findIndex((l) => l === m.original);
        if (altIdx < 0) continue;
        fileLines[altIdx] = m.mutated;
      } else {
        fileLines[idx] = m.mutated;
      }

      const mStart = Date.now();
      fs.writeFileSync(absTarget, fileLines.join('\n'), 'utf8');
      try {
        const res = spawnSync(testCommand, {
          cwd: sandboxDir,
          shell: true,
          encoding: 'utf8',
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
        });
        const timedOut = Boolean(
          res.signal === 'SIGTERM' || res.error?.message.includes('ETIMEDOUT'),
        );
        const status: MutantOutcome['status'] = timedOut
          ? 'timeout'
          : res.status === 0
            ? 'survived'
            : 'killed';
        outcomes.push({
          ...m,
          status,
          exitCode: res.status,
          durationMs: Date.now() - mStart,
        });
      } finally {
        fs.writeFileSync(absTarget, originalFile, 'utf8');
      }
    }

    const testedCount = outcomes.length;
    const survived = outcomes.filter((o) => o.status === 'survived');
    const killedCount = testedCount - survived.length;
    const killScore = testedCount > 0 ? Math.round((killedCount / testedCount) * 1000) / 10 : 100;

    const issues: GateIssue[] = survived.map((s) => ({
      gate: 'mutation',
      ruleId: 'mutation-survived',
      severity: 'block',
      file: s.file,
      line: s.line,
      message: `Weak/fake test detected: mutating '${s.original.trim()}' -> '${s.mutated.trim()}' (${s.operator}) left tests GREEN. Add a real behavioral assertion covering this branch.`,
    }));

    return {
      passed: survived.length === 0,
      baselinePassed: true,
      testCommand,
      sandboxStrategy: sandbox.usedStrategy,
      setupMs,
      testedCount,
      killedCount,
      survivedCount: survived.length,
      killScore,
      durationMs: Date.now() - startMs,
      mutants: outcomes,
      issues,
    };
  } finally {
    sandbox.cleanup();
  }
}
