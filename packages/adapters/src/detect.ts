import fs from 'node:fs';
import path from 'node:path';
import { defaultConfig, type GateCommand, type LatticeConfig } from '@lattice/core';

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
  const config = defaultConfig({
    syncMode,
    gates: {
      commands: profile.suggestedCommands,
      forbiddenPaths: [
        '**/.env',
        '**/.env.*',
        '!**/.env.example',
        '**/.secrets/**',
        '**/__arch_probe__*',
      ],
      secretScan: true,
      requireCleanTree: true,
      antiLaziness: {
        stubs: 'block',
        todoInEdit: 'warn',
        todoInGate: 'block',
        suppressions: 'block',
        fakeTests: 'block',
        emptyCatch: 'warn',
        excludeGlobs: ['**/fixtures/**', '**/*.fixture.*'],
      },
    },
  });
  return { config, profile };
}
