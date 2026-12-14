import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject, uninstallProject } from '@lattice/adapters';
import { isSupportedNodeVersion, LATTICE_VERSION } from '@lattice/core';
import { runSelfUpdate } from '../../packages/cli/src/self-update.js';

const tempDirs: string[] = [];
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const BIN_JS = path.join(REPO_ROOT, 'packages', 'cli', 'dist', 'bin.js');
const INSTALL_SH = path.join(REPO_ROOT, 'install.sh');

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitRepo(dir: string): void {
  git(['init', '-b', 'main'], dir);
  git(['config', 'user.email', 'test@lattice.dev'], dir);
  git(['config', 'user.name', 'Lattice Tester'], dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Single-source Version, Installer Parity, Hook Matchers, Uninstall & Self-Update', () => {
  it('keeps LATTICE_VERSION aligned across all workspace package.json files and checks Node >= 22.13', () => {
    const pkgPaths = [
      'package.json',
      'packages/core/package.json',
      'packages/adapters/package.json',
      'packages/mcp/package.json',
      'packages/ui/package.json',
      'packages/cli/package.json',
    ];
    for (const rel of pkgPaths) {
      const parsed = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')) as {
        version: string;
      };
      expect(parsed.version, rel).toBe(LATTICE_VERSION);
    }

    expect(isSupportedNodeVersion('22.13.0')).toBe(true);
    expect(isSupportedNodeVersion('v22.23.5')).toBe(true);
    expect(isSupportedNodeVersion('24.0.0')).toBe(true);
    expect(isSupportedNodeVersion('22.12.9')).toBe(false);
    expect(isSupportedNodeVersion('20.19.0')).toBe(false);
    expect(isSupportedNodeVersion('invalid')).toBe(false);

    // install.sh parses cleanly, checks minor >= 13 + git, and delegates to link-global.mjs
    const shContent = fs.readFileSync(INSTALL_SH, 'utf8');
    expect(shContent).toContain('NODE_MINOR');
    expect(shContent).toContain('command -v git');
    expect(shContent).toContain('scripts/link-global.mjs');
    if (process.platform !== 'win32') {
      execFileSync('bash', ['-n', INSTALL_SH], { encoding: 'utf8' });
    }
  });

  it('registers PowerShell tools in Claude/Gemini hook matchers and keeps uninstall non-destructive for custom hooks', () => {
    const repo = makeTempDir('lattice-uninstall-');
    initTempGitRepo(repo);

    // Seed a user-owned custom hook containing the word " hook " to ensure uninstall won't touch it
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.claude', 'settings.json'),
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: 'my-custom-guard hook check' }],
              },
            ],
          },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    initProject({
      cwd: repo,
      targets: ['claude', 'gemini', 'codex'],
      withMcp: true,
      gitHooks: true,
    });

    const claudeSettings = JSON.parse(
      fs.readFileSync(path.join(repo, '.claude', 'settings.json'), 'utf8'),
    ) as {
      hooks: { PreToolUse: Array<{ matcher?: string }>; PostToolUse: Array<{ matcher?: string }> };
    };
    expect(JSON.stringify(claudeSettings.hooks.PreToolUse)).toContain('PowerShell');
    expect(JSON.stringify(claudeSettings.hooks.PreToolUse)).toContain('NotebookEdit');
    expect(JSON.stringify(claudeSettings.hooks.PostToolUse)).toContain('PowerShell');

    const geminiSettings = JSON.parse(
      fs.readFileSync(path.join(repo, '.gemini', 'settings.json'), 'utf8'),
    ) as { hooks: { BeforeTool: unknown[]; AfterTool: unknown[] } };
    expect(JSON.stringify(geminiSettings.hooks.BeforeTool)).toContain('run_powershell');
    expect(JSON.stringify(geminiSettings.hooks.AfterTool)).toContain('run_powershell');

    // Uninstall should preserve custom non-Lattice hook and delete Lattice-only config.toml & pre-commit
    uninstallProject(repo);

    const claudeAfter = JSON.parse(
      fs.readFileSync(path.join(repo, '.claude', 'settings.json'), 'utf8'),
    ) as { hooks: { PreToolUse?: unknown[] } };
    expect(JSON.stringify(claudeAfter.hooks.PreToolUse)).toContain('my-custom-guard hook check');
    expect(JSON.stringify(claudeAfter.hooks)).not.toContain('--client claude');

    expect(fs.existsSync(path.join(repo, '.codex', 'config.toml'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-commit'))).toBe(false);

    // If pre-commit has user commands alongside Lattice, uninstall preserves the user hook
    const preCommitPath = path.join(repo, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(
      preCommitPath,
      '#!/usr/bin/env sh\necho "user hook"\n\n# lattice:start\nlattice gate --staged || exit 1\n# lattice:end\n',
      'utf8',
    );
    uninstallProject(repo);
    expect(fs.existsSync(preCommitPath)).toBe(true);
    const remainingHook = fs.readFileSync(preCommitPath, 'utf8');
    expect(remainingHook).toContain('echo "user hook"');
    expect(remainingHook).not.toContain('lattice gate --staged');
  });

  it('surfaces mode, route, brief, self-update, and LATTICE_VERSION in CLI --help and --version', () => {
    const versionOut = execFileSync(process.execPath, [BIN_JS, '--version'], {
      encoding: 'utf8',
    }).trim();
    expect(versionOut).toBe(LATTICE_VERSION);

    const helpOut = execFileSync(process.execPath, [BIN_JS, '--help'], {
      encoding: 'utf8',
    });
    expect(helpOut).toContain(`v${LATTICE_VERSION}`);
    expect(helpOut).toContain('mode [auto|quiet|strict]');
    expect(helpOut).toContain('route [show|set|add-driver|remove-driver|reset]');
    expect(helpOut).toContain('brief [id]');
    expect(helpOut).toContain('self-update');
  });

  it('checks and fast-forwards a git-managed Lattice installation via runSelfUpdate and CLI flags', () => {
    const bare = makeTempDir('lattice-upstream-');
    git(['init', '--bare', '-b', 'main'], bare);

    const seed = makeTempDir('lattice-seed-');
    initTempGitRepo(seed);
    fs.writeFileSync(
      path.join(seed, 'package.json'),
      JSON.stringify({ name: 'lattice-monorepo', version: '0.1.0' }, null, 2) + '\n',
      'utf8',
    );
    git(['add', 'package.json'], seed);
    git(['commit', '-m', 'v0.1.0'], seed);
    git(['remote', 'add', 'origin', bare], seed);
    git(['push', '-u', 'origin', 'main'], seed);

    const installDir = makeTempDir('lattice-local-install-');
    git(['clone', '--depth', '1', bare, installDir], os.tmpdir());

    // 1. Up to date initially
    const initial = runSelfUpdate({ installDir, checkOnly: true });
    expect(initial.upToDate).toBe(true);
    expect(initial.behindCount).toBe(0);
    expect(initial.beforeVersion).toBe('0.1.0');

    // 2. Push a new upstream commit
    fs.writeFileSync(
      path.join(seed, 'package.json'),
      JSON.stringify({ name: 'lattice-monorepo', version: '0.1.1' }, null, 2) + '\n',
      'utf8',
    );
    git(['add', 'package.json'], seed);
    git(['commit', '-m', 'v0.1.1'], seed);
    git(['push', 'origin', 'main'], seed);

    // 3. --check detects 1 commit behind without mutating
    const checked = runSelfUpdate({ installDir, checkOnly: true });
    expect(checked.upToDate).toBe(false);
    expect(checked.behindCount).toBe(1);
    expect(checked.updated).toBe(false);
    expect(checked.afterSha).toBe(checked.beforeSha);

    // 4. Dirty local tree refuses update unless --force
    const dirtyFile = path.join(installDir, 'local-note.txt');
    fs.writeFileSync(dirtyFile, 'uncommitted\n', 'utf8');
    expect(() =>
      runSelfUpdate({ installDir, skipInstall: true, skipBuild: true, skipLink: true }),
    ).toThrow(/uncommitted local changes/i);
    fs.unlinkSync(dirtyFile);

    // 5. Fast-forward update succeeds cleanly
    const updated = runSelfUpdate({
      installDir,
      skipInstall: true,
      skipBuild: true,
      skipLink: true,
    });
    expect(updated.updated).toBe(true);
    expect(updated.beforeVersion).toBe('0.1.0');
    expect(updated.afterVersion).toBe('0.1.1');
    expect(updated.afterSha).not.toBe(updated.beforeSha);
    expect(updated.steps).toContain('git pull --ff-only');

    // 6. CLI `self-update --check --json` and `upgrade --self --check --json` both work
    const cliSelf = JSON.parse(
      execFileSync(
        process.execPath,
        [BIN_JS, '--json', 'self-update', '--check', '--dir', installDir],
        { encoding: 'utf8' },
      ),
    ) as { upToDate: boolean; afterVersion: string };
    expect(cliSelf.upToDate).toBe(true);
    expect(cliSelf.afterVersion).toBe('0.1.1');

    const cliUpgradeSelf = JSON.parse(
      execFileSync(
        process.execPath,
        [BIN_JS, '--json', 'upgrade', '--self', '--check', '--dir', installDir],
        { encoding: 'utf8' },
      ),
    ) as { upToDate: boolean; afterVersion: string };
    expect(cliUpgradeSelf.upToDate).toBe(true);
    expect(cliUpgradeSelf.afterVersion).toBe('0.1.1');
  });
});
