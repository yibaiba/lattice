import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  evaluateHookEvent,
  loadConfig,
  loadLocalIdentity,
  matchGlobList,
  openStateDb,
  parseMultiLangDiagnostics,
  resolveRepoPaths,
  resolveWindowsShimExec,
} from '@lattice/core';

const tempDirs: string[] = [];
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const LINK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'link-global.mjs');
const INSTALL_PS1 = path.join(REPO_ROOT, 'install.ps1');

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Cross-Platform Global Linker & Windows PowerShell Support', () => {
  it('generates native Windows .ps1 (with pipeline stdin forwarding), .cmd, and POSIX shims with lt collision guard', () => {
    const binDir = makeTempDir('lattice-win-bin-');

    // 1. Clean binDir -> installs both lattice.{ps1,cmd,sh} and lt.{ps1,cmd,sh}
    const out1 = execFileSync(process.execPath, [LINK_SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        LATTICE_TARGET_PLATFORM: 'win32',
        LATTICE_BIN_DIR: binDir,
        PATH: binDir,
      },
    });
    expect(out1).toContain("Linked 'lattice' and 'lt'");
    expect(fs.existsSync(path.join(binDir, 'lattice.ps1'))).toBe(true);
    expect(fs.existsSync(path.join(binDir, 'lattice.cmd'))).toBe(true);
    expect(fs.existsSync(path.join(binDir, 'lattice'))).toBe(true);
    expect(fs.existsSync(path.join(binDir, 'lt.ps1'))).toBe(true);
    expect(fs.existsSync(path.join(binDir, 'lt.cmd'))).toBe(true);

    const ps1Text = fs.readFileSync(path.join(binDir, 'lattice.ps1'), 'utf8');
    expect(ps1Text).toContain('$MyInvocation.ExpectingInput');
    expect(ps1Text).toContain('$input | & node --disable-warning=ExperimentalWarning');
    expect(fs.readFileSync(path.join(binDir, 'lattice.cmd'), 'utf8')).toContain(
      'rem lattice-cli-shim',
    );

    // 2. Re-running idempotently over our own shims succeeds and keeps both
    const out2 = execFileSync(process.execPath, [LINK_SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        LATTICE_TARGET_PLATFORM: 'win32',
        LATTICE_BIN_DIR: binDir,
        PATH: binDir,
      },
    });
    expect(out2).toContain("Linked 'lattice' and 'lt'");

    // 3. External non-Lattice `lt.cmd` present -> skips `lt` cleanly without clobbering!
    const binDirConflict = makeTempDir('lattice-win-conflict-');
    const foreignLt = path.join(binDirConflict, 'lt.cmd');
    fs.writeFileSync(foreignLt, '@echo off\r\necho localtunnel\r\n', 'utf8');

    const out3 = execFileSync(process.execPath, [LINK_SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        LATTICE_TARGET_PLATFORM: 'win32',
        LATTICE_BIN_DIR: binDirConflict,
        PATH: binDirConflict,
      },
    });
    expect(out3).toContain("Skipped shorthand 'lt'");
    expect(fs.existsSync(path.join(binDirConflict, 'lattice.ps1'))).toBe(true);
    expect(fs.readFileSync(foreignLt, 'utf8')).toContain('localtunnel');
    expect(fs.existsSync(path.join(binDirConflict, 'lt.ps1'))).toBe(false);
  });

  it('ships cross-platform safe PowerShell installer install.ps1 with native stderr guard and ExecutionPolicy safety', () => {
    expect(fs.existsSync(INSTALL_PS1)).toBe(true);
    const raw = fs.readFileSync(INSTALL_PS1, 'utf8');
    expect(raw).toContain("$ErrorActionPreference = 'Stop'");
    expect(raw).toContain('function Invoke-Native');
    expect(raw).toContain('DefaultDataRoot');
    expect(raw).toContain('[IO.Path]::PathSeparator');
    expect(raw).toContain('link-global.mjs');
    expect(raw).toContain("SetEnvironmentVariable('Path'");
    expect(raw).toContain('Get-ExecutionPolicy');
  });

  it('resolves both .ps1 shims and absolute-path .cmd wrappers in resolveWindowsShimExec', () => {
    const dir = makeTempDir('lattice-shim-resolve-');
    const targetJs = path.join(dir, 'cli.mjs');
    fs.writeFileSync(targetJs, 'console.log("ok");\n', 'utf8');

    // Lattice-style absolute .cmd shim
    const absCmd = path.join(dir, 'lattice.cmd');
    fs.writeFileSync(
      absCmd,
      `@echo off\r\nnode --disable-warning=ExperimentalWarning "${targetJs}" %*\r\n`,
      'utf8',
    );
    const resCmd = resolveWindowsShimExec('lattice', dir, '/usr/bin/node');
    expect(resCmd).toEqual({ file: '/usr/bin/node', prefixArgs: [targetJs] });

    // PowerShell .ps1 shim with single-quoted target
    const psOnlyDir = makeTempDir('lattice-ps1-resolve-');
    const psShim = path.join(psOnlyDir, 'mytool.ps1');
    fs.writeFileSync(
      psShim,
      `#!/usr/bin/env pwsh\r\n& node --disable-warning=ExperimentalWarning '${targetJs}' @args\r\n`,
      'utf8',
    );
    const resPs1 = resolveWindowsShimExec('mytool', psOnlyDir, '/usr/bin/node');
    expect(resPs1).toEqual({ file: '/usr/bin/node', prefixArgs: [targetJs] });
  });

  it('blocks destructive PowerShell/Windows commands and secret-file writes via PowerShell/pwsh tool names', () => {
    const repo = makeTempDir('lattice-pwsh-sec-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 't@t.com'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'T'], { cwd: repo, stdio: 'pipe' });
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
    initProject({ cwd: repo, actor: 'dev', targets: [] });

    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const dangerous: Array<[string, string]> = [
        ['PowerShell', 'Remove-Item -Recurse -Force C:\\'],
        ['Bash', 'Remove-Item -Recurse -Force /'],
        ['pwsh', 'ri -r -fo ~'],
        ['cmd', 'del /f /s /q C:\\'],
        ['PowerShell', 'Set-Content -Path .env -Value "SECRET=1"'],
        ['PowerShell', '"SECRET=1" | Out-File .env.production'],
        ['pwsh', 'Add-Content .env "K=1"'],
        ['PowerShell', 'Copy-Item foo.txt .env'],
        ['PowerShell', 'Move-Item foo.txt .env'],
      ];
      for (const [toolName, command] of dangerous) {
        const res = evaluateHookEvent(db, paths, config, identity, {
          event: 'pre_tool',
          client: 'claude',
          cwd: repo,
          toolName,
          command,
        });
        expect(res.decision, `expected deny for [${toolName}] ${command}`).toBe('deny');
      }

      const safeExample = evaluateHookEvent(db, paths, config, identity, {
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'PowerShell',
        command: 'Set-Content .env.example "KEY=placeholder"',
      });
      expect(safeExample.decision).toBe('allow');
    } finally {
      db.close();
    }
  });

  it('parses PowerShell Write-Error wrapped diagnostics and matches directory globs cleanly', () => {
    const esc = String.fromCharCode(0x1b);
    const parsed = parseMultiLangDiagnostics(
      `${esc}[31mWrite-Error: src/app.ts(5,1): error TS2322: bad type${esc}[0m\n`,
    );
    expect(parsed.diagnostics).toHaveLength(1);
    expect(parsed.diagnostics[0]).toMatchObject({
      file: 'src/app.ts',
      line: 5,
      code: 'TS2322',
    });

    expect(matchGlobList('src/auth/jwt.ts', ['src/auth'])).toBe(true);
    expect(matchGlobList('src/auth/jwt.ts', ['src/auth/'])).toBe(true);
    expect(matchGlobList('src/auth2/jwt.ts', ['src/auth'])).toBe(false);
  });
});
