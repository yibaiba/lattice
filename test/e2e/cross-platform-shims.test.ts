import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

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
  it('generates native Windows .ps1, .cmd, and POSIX shims without symlinks and respects lt collision guard', () => {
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
    expect(fs.readFileSync(path.join(binDir, 'lattice.ps1'), 'utf8')).toContain('& node ');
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

  it('ships native Windows PowerShell installer install.ps1 wired to link-global.mjs and User PATH', () => {
    expect(fs.existsSync(INSTALL_PS1)).toBe(true);
    const raw = fs.readFileSync(INSTALL_PS1, 'utf8');
    expect(raw).toContain("$ErrorActionPreference = 'Stop'");
    expect(raw).toContain('link-global.mjs');
    expect(raw).toContain("SetEnvironmentVariable('Path'");
    expect(raw).toContain('lattice.ps1');
  });
});
