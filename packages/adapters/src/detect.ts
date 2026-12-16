import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultConfig, type GateCommand, type LatticeConfig } from '@lattice/core';
import type { AdapterTarget } from './installer.js';

export interface DetectedRepoProfile {
  ecosystem:
    | 'node'
    | 'python'
    | 'go'
    | 'rust'
    | 'java'
    | 'dotnet'
    | 'php'
    | 'ruby'
    | 'dart'
    | 'swift'
    | 'polyglot'
    | 'unknown';
  /** Additional ecosystems found in 1-level monorepo sub-services/packages (`services/*`, `apps/*`, `packages/*`, `libs/*`) */
  subEcosystems?: Array<Exclude<DetectedRepoProfile['ecosystem'], 'polyglot' | 'unknown'>>;
  packageManager:
    | 'pnpm'
    | 'npm'
    | 'yarn'
    | 'bun'
    | 'maven'
    | 'gradle'
    | 'dotnet'
    | 'composer'
    | 'bundler'
    | 'pub'
    | 'swift'
    | null;
  monorepoWorkspaces: string[];
  suggestedCommands: GateCommand[];
}

type SubEcosystem = Exclude<DetectedRepoProfile['ecosystem'], 'polyglot' | 'unknown'>;

function detectEcosystemsInDir(dirAbs: string, target: Set<SubEcosystem>): void {
  if (fs.existsSync(path.join(dirAbs, 'package.json'))) target.add('node');
  if (
    fs.existsSync(path.join(dirAbs, 'pyproject.toml')) ||
    fs.existsSync(path.join(dirAbs, 'pytest.ini')) ||
    fs.existsSync(path.join(dirAbs, 'requirements.txt'))
  ) {
    target.add('python');
  }
  if (fs.existsSync(path.join(dirAbs, 'go.mod'))) target.add('go');
  if (fs.existsSync(path.join(dirAbs, 'Cargo.toml'))) target.add('rust');
  if (
    fs.existsSync(path.join(dirAbs, 'pom.xml')) ||
    fs.existsSync(path.join(dirAbs, 'build.gradle')) ||
    fs.existsSync(path.join(dirAbs, 'build.gradle.kts'))
  ) {
    target.add('java');
  }
  if (fs.existsSync(path.join(dirAbs, 'composer.json'))) target.add('php');
  if (fs.existsSync(path.join(dirAbs, 'Gemfile'))) target.add('ruby');
  if (fs.existsSync(path.join(dirAbs, 'pubspec.yaml'))) target.add('dart');
  if (fs.existsSync(path.join(dirAbs, 'Package.swift'))) target.add('swift');
  try {
    const files = fs.readdirSync(dirAbs);
    if (files.some((f) => f.endsWith('.csproj') || f.endsWith('.sln'))) {
      target.add('dotnet');
    }
  } catch {
    // ignore
  }
}

function collectSecondaryEcosystems(repoRoot: string): SubEcosystem[] {
  const ecoSet = new Set<SubEcosystem>();
  detectEcosystemsInDir(repoRoot, ecoSet);
  for (const parent of ['services', 'apps', 'packages', 'libs']) {
    const parentAbs = path.join(repoRoot, parent);
    if (!fs.existsSync(parentAbs)) continue;
    try {
      for (const entry of fs.readdirSync(parentAbs, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        detectEcosystemsInDir(path.join(parentAbs, entry.name), ecoSet);
      }
    } catch {
      // ignore
    }
  }
  return [...ecoSet];
}

export function detectRepoProfile(repoRoot: string): DetectedRepoProfile {
  const pkgJsonPath = path.join(repoRoot, 'package.json');
  const monorepoWorkspaces: string[] = [];
  const allDetectedSubEcos = collectSecondaryEcosystems(repoRoot);
  const attachSubs = (primary: DetectedRepoProfile): DetectedRepoProfile => {
    const extras = allDetectedSubEcos.filter((e) => e !== primary.ecosystem);
    return extras.length > 0 ? { ...primary, subEcosystems: extras } : primary;
  };

  for (const dir of ['apps', 'packages', 'services', 'libs']) {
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
        const typecheckScript = scripts.typecheck
          ? 'typecheck'
          : scripts['type-check']
            ? 'type-check'
            : scripts['check-types']
              ? 'check-types'
              : null;
        if (typecheckScript) {
          suggestedCommands.push({
            name: 'typecheck',
            cmd: run(typecheckScript),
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
        if (scripts['test:unit']) {
          suggestedCommands.push({
            name: 'test-unit',
            cmd: run('test:unit'),
            timeoutSec: 120,
            requiredFor: ['L1', 'L2'],
          });
        }
        if (scripts.test) {
          // Tier full `test` to L2 when fast static/unit gates already guard L1,
          // preventing heavy integration/build suites from blocking quick L1 `lt done`.
          const hasFastL1Gate = Boolean(typecheckScript || scripts.lint || scripts['test:unit']);
          suggestedCommands.push({
            name: 'test',
            cmd: run('test'),
            timeoutSec: 120,
            requiredFor: hasFastL1Gate ? ['L2'] : ['L1', 'L2'],
          });
        }
      }
    } catch {
      // ignore malformed package.json
    }

    return attachSubs({
      ecosystem: 'node',
      packageManager: pm,
      monorepoWorkspaces,
      suggestedCommands,
    });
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

  if (fs.existsSync(path.join(repoRoot, 'pom.xml'))) {
    const hasWrapper =
      fs.existsSync(path.join(repoRoot, 'mvnw')) || fs.existsSync(path.join(repoRoot, 'mvnw.cmd'));
    return {
      ecosystem: 'java',
      packageManager: 'maven',
      monorepoWorkspaces,
      suggestedCommands: [
        {
          name: 'maven-test',
          cmd: hasWrapper ? './mvnw test' : 'mvn test',
          timeoutSec: 240,
          requiredFor: ['L1', 'L2'],
        },
      ],
    };
  }

  if (
    fs.existsSync(path.join(repoRoot, 'build.gradle.kts')) ||
    fs.existsSync(path.join(repoRoot, 'build.gradle'))
  ) {
    const hasWrapper =
      fs.existsSync(path.join(repoRoot, 'gradlew')) ||
      fs.existsSync(path.join(repoRoot, 'gradlew.bat'));
    return {
      ecosystem: 'java',
      packageManager: 'gradle',
      monorepoWorkspaces,
      suggestedCommands: [
        {
          name: 'gradle-test',
          cmd: hasWrapper ? './gradlew test' : 'gradle test',
          timeoutSec: 240,
          requiredFor: ['L1', 'L2'],
        },
      ],
    };
  }

  try {
    const rootEntries = fs.readdirSync(repoRoot);
    if (rootEntries.some((f) => f.endsWith('.csproj') || f.endsWith('.sln'))) {
      return {
        ecosystem: 'dotnet',
        packageManager: 'dotnet',
        monorepoWorkspaces,
        suggestedCommands: [
          { name: 'dotnet-test', cmd: 'dotnet test', timeoutSec: 180, requiredFor: ['L1', 'L2'] },
        ],
      };
    }
  } catch {
    // ignore
  }

  const composerPath = path.join(repoRoot, 'composer.json');
  if (fs.existsSync(composerPath)) {
    let testCmd = 'vendor/bin/phpunit';
    try {
      const comp = JSON.parse(fs.readFileSync(composerPath, 'utf8')) as {
        scripts?: Record<string, unknown>;
      };
      if (comp.scripts?.test) testCmd = 'composer test';
    } catch {
      // ignore
    }
    return {
      ecosystem: 'php',
      packageManager: 'composer',
      monorepoWorkspaces,
      suggestedCommands: [
        { name: 'php-test', cmd: testCmd, timeoutSec: 180, requiredFor: ['L1', 'L2'] },
      ],
    };
  }

  if (fs.existsSync(path.join(repoRoot, 'Gemfile'))) {
    const hasSpec = fs.existsSync(path.join(repoRoot, 'spec'));
    return {
      ecosystem: 'ruby',
      packageManager: 'bundler',
      monorepoWorkspaces,
      suggestedCommands: [
        {
          name: 'ruby-test',
          cmd: hasSpec ? 'bundle exec rspec' : 'bundle exec rake test',
          timeoutSec: 180,
          requiredFor: ['L1', 'L2'],
        },
      ],
    };
  }

  const pubspecPath = path.join(repoRoot, 'pubspec.yaml');
  if (fs.existsSync(pubspecPath)) {
    let isFlutter = false;
    try {
      isFlutter = /\bflutter\s*:/i.test(fs.readFileSync(pubspecPath, 'utf8'));
    } catch {
      // ignore
    }
    return {
      ecosystem: 'dart',
      packageManager: 'pub',
      monorepoWorkspaces,
      suggestedCommands: [
        {
          name: isFlutter ? 'flutter-test' : 'dart-test',
          cmd: isFlutter ? 'flutter test' : 'dart test',
          timeoutSec: 180,
          requiredFor: ['L1', 'L2'],
        },
      ],
    };
  }

  if (fs.existsSync(path.join(repoRoot, 'Package.swift'))) {
    return {
      ecosystem: 'swift',
      packageManager: 'swift',
      monorepoWorkspaces,
      suggestedCommands: [
        { name: 'swift-test', cmd: 'swift test', timeoutSec: 180, requiredFor: ['L1', 'L2'] },
      ],
    };
  }

  // Fallback for polyglot monorepos whose manifests live inside 1-level sub-services/packages
  if (allDetectedSubEcos.length > 0) {
    return {
      ecosystem: allDetectedSubEcos.length > 1 ? 'polyglot' : allDetectedSubEcos[0]!,
      subEcosystems: allDetectedSubEcos,
      packageManager: null,
      monorepoWorkspaces,
      suggestedCommands: [],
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
