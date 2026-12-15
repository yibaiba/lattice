import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LATTICE_VERSION } from '@lattice/core';

export interface SelfUpdateOptions {
  installDir?: string;
  checkOnly?: boolean;
  dryRun?: boolean;
  force?: boolean;
  argv1?: string;
  /** Internal test hooks to allow offline git self-update verification without reinstalling deps */
  skipInstall?: boolean;
  skipBuild?: boolean;
  skipLink?: boolean;
}

export interface SelfUpdateResult {
  installDir: string;
  branch: string;
  upstream: string;
  beforeSha: string;
  afterSha: string;
  remoteSha: string;
  beforeVersion: string;
  afterVersion: string;
  behindCount: number;
  aheadCount: number;
  dirty: boolean;
  upToDate: boolean;
  updated: boolean;
  checkOnly: boolean;
  dryRun: boolean;
  steps: string[];
}

interface ExecResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runCmd(cmd: string, args: string[], cwd: string, timeoutMs = 120_000): ExecResult {
  const isWinBatch =
    process.platform === 'win32' &&
    cmd !== process.execPath &&
    !/\.(?:exe|com)$/i.test(cmd) &&
    cmd !== 'git';
  const file = isWinBatch ? process.env.ComSpec || 'cmd.exe' : cmd;
  const finalArgs = isWinBatch ? ['/d', '/s', '/c', cmd, ...args] : args;
  const res = spawnSync(file, finalArgs, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`Failed to execute '${cmd} ${args.join(' ')}': ${res.error.message}`);
  }
  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
  };
}

function readPackageMeta(dir: string): { name?: string; version?: string } | null {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      name?: string;
      version?: string;
    };
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function isLatticeRepoDir(dir: string): boolean {
  if (!fs.existsSync(path.join(dir, '.git'))) return false;
  const meta = readPackageMeta(dir);
  return meta?.name === 'lattice-monorepo';
}

function walkUpToLatticeRepo(startPath: string): string | null {
  try {
    const resolved = fs.realpathSync(startPath);
    let cur = fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
    for (let i = 0; i < 7; i += 1) {
      if (isLatticeRepoDir(cur)) return cur;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch {
    // Ignore unresolvable candidate paths
  }
  return null;
}

export function resolveLatticeInstallDir(explicitDir?: string, argv1?: string): string | null {
  const envDir = explicitDir?.trim() || process.env.LATTICE_INSTALL_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }

  const probePaths: string[] = [];
  if (argv1) probePaths.push(argv1);
  if (process.argv[1]) probePaths.push(process.argv[1]);
  try {
    probePaths.push(fileURLToPath(import.meta.url));
  } catch {
    // Ignore in synthetic environments
  }
  for (const p of probePaths) {
    const found = walkUpToLatticeRepo(p);
    if (found) return found;
  }

  const defaults =
    process.platform === 'win32'
      ? [
          path.join(
            process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
            'lattice',
            'repo',
          ),
        ]
      : [
          path.join(os.homedir(), '.local', 'share', 'lattice'),
          path.join(os.homedir(), '.local', 'share', 'lattice', 'repo'),
        ];

  for (const candidate of defaults) {
    if (isLatticeRepoDir(candidate)) return candidate;
  }
  return null;
}

function requireGitOk(args: string[], cwd: string, label: string): string {
  const res = runCmd('git', args, cwd);
  if (res.status !== 0) {
    const detail = res.stderr || res.stdout || `exit code ${res.status}`;
    throw new Error(`${label} failed: ${detail}`);
  }
  return res.stdout;
}

export function runSelfUpdate(opts: SelfUpdateOptions = {}): SelfUpdateResult {
  const installDir = resolveLatticeInstallDir(opts.installDir, opts.argv1);
  if (!installDir) {
    throw new Error(
      'Could not locate a git-managed Lattice installation. If installed via npm, update with: npm i -g @yibaiba/lattice@latest — otherwise pass --dir <path> or re-run install.sh / install.ps1.',
    );
  }
  if (!isLatticeRepoDir(installDir)) {
    throw new Error(
      `Directory '${installDir}' is not a git-managed Lattice repository (missing .git or lattice-monorepo package.json).`,
    );
  }

  const beforeSha = requireGitOk(['rev-parse', '--short', 'HEAD'], installDir, 'git rev-parse');
  const branch = requireGitOk(
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    installDir,
    'git rev-parse branch',
  );
  const beforeVersion = readPackageMeta(installDir)?.version ?? LATTICE_VERSION;
  const dirty = requireGitOk(['status', '--porcelain'], installDir, 'git status').length > 0;

  const checkOnly = Boolean(opts.checkOnly);
  const dryRun = Boolean(opts.dryRun);

  if (dirty && !checkOnly && !dryRun && !opts.force) {
    throw new Error(
      `Lattice repo at '${installDir}' has uncommitted local changes. Commit/stash them first or pass --force.`,
    );
  }

  const steps: string[] = [];
  requireGitOk(['fetch', '--quiet'], installDir, 'git fetch');
  steps.push('git fetch --quiet');

  let upstream = '';
  const upProbe = runCmd(
    'git',
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    installDir,
  );
  if (upProbe.status === 0 && upProbe.stdout) {
    upstream = upProbe.stdout;
  } else if (branch && branch !== 'HEAD') {
    const originCandidate = `origin/${branch}`;
    const verifyOrigin = runCmd('git', ['rev-parse', '--verify', originCandidate], installDir);
    if (verifyOrigin.status === 0) {
      upstream = originCandidate;
    }
  }
  if (!upstream) {
    throw new Error(
      `No upstream tracking branch configured for '${branch}' in '${installDir}'. Set one with: git -C "${installDir}" branch --set-upstream-to=origin/main`,
    );
  }

  const remoteSha = requireGitOk(['rev-parse', '--short', upstream], installDir, 'git remote sha');
  const behindRaw = requireGitOk(
    ['rev-list', '--count', `HEAD..${upstream}`],
    installDir,
    'git rev-list behind',
  );
  const aheadRaw = requireGitOk(
    ['rev-list', '--count', `${upstream}..HEAD`],
    installDir,
    'git rev-list ahead',
  );
  const behindCount = Number.parseInt(behindRaw, 10) || 0;
  const aheadCount = Number.parseInt(aheadRaw, 10) || 0;
  const upToDate = behindCount === 0;

  if (checkOnly || dryRun) {
    if (!upToDate || opts.force) {
      steps.push(`would run: git pull --ff-only`);
      if (!opts.skipInstall) steps.push('would run: pnpm install --frozen-lockfile');
      if (!opts.skipBuild) steps.push('would run: pnpm build');
      if (!opts.skipLink) steps.push('would run: node scripts/link-global.mjs');
    }
    return {
      installDir,
      branch,
      upstream,
      beforeSha,
      afterSha: beforeSha,
      remoteSha,
      beforeVersion,
      afterVersion: beforeVersion,
      behindCount,
      aheadCount,
      dirty,
      upToDate,
      updated: false,
      checkOnly,
      dryRun,
      steps,
    };
  }

  if (upToDate && !opts.force) {
    return {
      installDir,
      branch,
      upstream,
      beforeSha,
      afterSha: beforeSha,
      remoteSha,
      beforeVersion,
      afterVersion: beforeVersion,
      behindCount: 0,
      aheadCount,
      dirty,
      upToDate: true,
      updated: false,
      checkOnly: false,
      dryRun: false,
      steps,
    };
  }

  if (!upToDate) {
    requireGitOk(['pull', '--ff-only'], installDir, 'git pull --ff-only');
    steps.push('git pull --ff-only');
  }

  if (!opts.skipInstall) {
    const inst = runCmd('pnpm', ['install', '--frozen-lockfile'], installDir, 300_000);
    if (inst.status !== 0) {
      throw new Error(`pnpm install failed: ${inst.stderr || inst.stdout}`);
    }
    steps.push('pnpm install --frozen-lockfile');
  }

  if (!opts.skipBuild) {
    const built = runCmd('pnpm', ['build'], installDir, 300_000);
    if (built.status !== 0) {
      throw new Error(`pnpm build failed: ${built.stderr || built.stdout}`);
    }
    steps.push('pnpm build');
  }

  if (!opts.skipLink) {
    const linkScript = path.join(installDir, 'scripts', 'link-global.mjs');
    const linked = runCmd(process.execPath, [linkScript], installDir, 60_000);
    if (linked.status !== 0) {
      throw new Error(`link-global.mjs failed: ${linked.stderr || linked.stdout}`);
    }
    steps.push('node scripts/link-global.mjs');
  }

  const afterSha = requireGitOk(['rev-parse', '--short', 'HEAD'], installDir, 'git rev-parse');
  const afterVersion = readPackageMeta(installDir)?.version ?? beforeVersion;

  return {
    installDir,
    branch,
    upstream,
    beforeSha,
    afterSha,
    remoteSha,
    beforeVersion,
    afterVersion,
    behindCount,
    aheadCount,
    dirty,
    upToDate: false,
    updated: true,
    checkOnly: false,
    dryRun: false,
    steps,
  };
}
