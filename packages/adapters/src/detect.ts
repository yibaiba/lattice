import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultConfig, type GateCommand, type LatticeConfig } from '@lattice/core';
import type { AdapterTarget } from './installer.js';

export interface DetectedRepoProfile {
  ecosystem: 'node' | 'python' | 'go' | 'rust' | 'unknown';
  packageManager: 'pnpm' | 'npm' | 'yarn' | 'bun' | null;
  monorepoWorkspaces: string[];
  suggestedCommands: GateCommand[];
}

export function detectRepoProfile(repoRoot: string): DetectedRepoProfile {
  const pkgJsonPath = path.join(repoRoot, 'package.json');
  const monorepoWorkspaces: string[] = [];

  for (const dir of ['apps', 'packages']) {
    const abs = path.join(repoRoot, dir);
    if (!fs.existsSync(abs)) continue;
    try {
      for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          monorepoWorkspaces.push(`${dir}/${entry.name}/**`);
        }
      }
    } catch {
      // ignore
    }
  }

  if (fs.existsSync(pkgJsonPath)) {
    let pm: DetectedRepoProfile['packageManager'] = 'npm';
    if (
      fs.existsSync(path.join(repoRoot, 'pnpm-lock.yaml')) ||
      fs.existsSync(path.join(repoRoot, 'pnpm-workspace.yaml'))
    ) {
      pm = 'pnpm';
    } else if (
      fs.existsSync(path.join(repoRoot, 'bun.lockb')) ||
      fs.existsSync(path.join(repoRoot, 'bun.lock'))
    ) {
      pm = 'bun';
    } else if (fs.existsSync(path.join(repoRoot, 'yarn.lock'))) {
      pm = 'yarn';
    }

    const suggestedCommands: GateCommand[] = [];
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts ?? {};
      const run = (name: string) => (pm === 'npm' ? `npm run ${name}` : `${pm} ${name}`);

      if (scripts['ci:local']) {
        suggestedCommands.push({
          name: 'ci-local',
          cmd: run('ci:local'),
          timeoutSec: 180,
          requiredFor: ['L1', 'L2'],
        });
      } else {
        if (scripts.typecheck) {
          suggestedCommands.push({
            name: 'typecheck',
            cmd: run('typecheck'),
            timeoutSec: 120,
            requiredFor: ['L1', 'L2'],
          });
        }
        if (scripts.lint) {
          suggestedCommands.push({
            name: 'lint',
            cmd: run('lint'),
            timeoutSec: 120,
            requiredFor: ['L1', 'L2'],
          });
        }
        if (scripts.test) {
          suggestedCommands.push({
            name: 'test',
            cmd: run('test'),
            timeoutSec: 120,
            requiredFor: ['L1', 'L2'],
          });
        }
      }
    } catch {
      // ignore malformed package.json
    }

    return {
      ecosystem: 'node',
      packageManager: pm,
      monorepoWorkspaces,
      suggestedCommands,
    };
  }

  if (
    fs.existsSync(path.join(repoRoot, 'pyproject.toml')) ||
    fs.existsSync(path.join(repoRoot, 'pytest.ini'))
  ) {
    return {
      ecosystem: 'python',
      packageManager: null,
      monorepoWorkspaces,
      suggestedCommands: [
        { name: 'pytest', cmd: 'pytest', timeoutSec: 120, requiredFor: ['L1', 'L2'] },
      ],
    };
  }

  if (fs.existsSync(path.join(repoRoot, 'go.mod'))) {
    return {
      ecosystem: 'go',
      packageManager: null,
      monorepoWorkspaces,
      suggestedCommands: [
        { name: 'go-test', cmd: 'go test ./...', timeoutSec: 120, requiredFor: ['L1', 'L2'] },
      ],
    };
  }

  if (fs.existsSync(path.join(repoRoot, 'Cargo.toml'))) {
    return {
      ecosystem: 'rust',
      packageManager: null,
      monorepoWorkspaces,
      suggestedCommands: [
        { name: 'cargo-test', cmd: 'cargo test', timeoutSec: 180, requiredFor: ['L1', 'L2'] },
      ],
    };
  }

  return {
    ecosystem: 'unknown',
    packageManager: null,
    monorepoWorkspaces,
    suggestedCommands: [],
  };
}

export function buildAutoConfig(
  repoRoot: string,
  syncMode: 'git' | 'local' = 'git',
): {
  config: LatticeConfig;
  profile: DetectedRepoProfile;
} {
  const profile = detectRepoProfile(repoRoot);
  const base = defaultConfig({ syncMode });
  const config = defaultConfig({
    ...base,
    gates: {
      ...base.gates,
      commands: profile.suggestedCommands,
    },
  });
  return { config, profile };
}

function commandExistsOnPath(cmd: string, pathEnv: string): boolean {
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, `${cmd}${ext}`);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return true;
      } catch {
        // Ignore unreadable PATH entries
      }
    }
  }
  return false;
}

/**
 * Pure-FS (<2ms, zero subprocess) detection of AI coding clients installed on this machine
 * or already configured in the repository, so `lt init` only generates configs you actually use.
 */
export function detectInstalledClients(opts?: {
  homeDir?: string;
  repoRoot?: string;
  pathEnv?: string;
}): AdapterTarget[] {
  const home = opts?.homeDir ?? os.homedir();
  const repo = opts?.repoRoot;
  const pathEnv = opts?.pathEnv ?? process.env.PATH ?? '';
  const detected: AdapterTarget[] = [];

  const hasDir = (p: string) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  };

  if (
    hasDir(path.join(home, '.claude')) ||
    commandExistsOnPath('claude', pathEnv) ||
    (repo ? hasDir(path.join(repo, '.claude')) : false)
  ) {
    detected.push('claude');
  }
  if (
    hasDir(path.join(home, '.gemini', 'settings.json')) ||
    commandExistsOnPath('gemini', pathEnv) ||
    (repo ? hasDir(path.join(repo, '.gemini')) : false)
  ) {
    detected.push('gemini');
  }
  if (
    hasDir(path.join(home, '.gemini', 'antigravity')) ||
    commandExistsOnPath('agy', pathEnv) ||
    (repo ? hasDir(path.join(repo, '.agents', 'plugins')) : false)
  ) {
    detected.push('antigravity');
  }
  if (
    hasDir(path.join(home, '.codex')) ||
    commandExistsOnPath('codex', pathEnv) ||
    (repo ? hasDir(path.join(repo, '.codex')) : false)
  ) {
    detected.push('codex');
  }
  if (
    hasDir(path.join(home, '.cursor')) ||
    commandExistsOnPath('cursor', pathEnv) ||
    (repo ? hasDir(path.join(repo, '.cursor')) : false)
  ) {
    detected.push('cursor');
  }
  if (
    hasDir(path.join(home, '.config', 'opencode')) ||
    commandExistsOnPath('opencode', pathEnv) ||
    (repo ? hasDir(path.join(repo, 'opencode.json')) : false)
  ) {
    detected.push('opencode');
  }
  if (
    hasDir(path.join(home, '.pi')) ||
    commandExistsOnPath('pi', pathEnv) ||
    (repo ? hasDir(path.join(repo, '.pi')) : false)
  ) {
    detected.push('pi');
  }

  return detected.length > 0 ? detected : ['claude', 'gemini', 'codex', 'cursor', 'pi'];
}
