import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binTarget = path.join(root, 'packages', 'cli', 'dist', 'bin.js');
const targetPlatform = process.env.LATTICE_TARGET_PLATFORM || process.platform;
const isWin = targetPlatform === 'win32';
const pathSep = isWin ? ';' : ':';

if (!fs.existsSync(binTarget)) {
  console.error('Error: packages/cli/dist/bin.js not found. Run `pnpm build` first.');
  process.exit(1);
}

if (!isWin) {
  fs.chmodSync(binTarget, 0o755);
}

const rawPath = process.env.PATH || process.env.Path || '';
const pathList = rawPath.split(pathSep).filter(Boolean);
const normalizedPathSet = new Set(pathList.map((p) => (isWin ? p.toLowerCase() : p)));
const hasOnPath = (dir) => normalizedPathSet.has(isWin ? dir.toLowerCase() : dir);

const winDefaultBin = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'lattice',
  'bin',
);
const homeLocalBin = isWin ? winDefaultBin : path.join(os.homedir(), '.local', 'bin');
const nodeBin = path.dirname(process.execPath);

const candidates = [
  process.env.LATTICE_BIN_DIR,
  process.env.PNPM_HOME && hasOnPath(process.env.PNPM_HOME) ? process.env.PNPM_HOME : null,
  hasOnPath(homeLocalBin) ? homeLocalBin : null,
  !isWin && hasOnPath(nodeBin) ? nodeBin : null,
  homeLocalBin,
].filter(Boolean);

let chosen = candidates[0] ?? homeLocalBin;
for (const dir of candidates) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    chosen = dir;
    break;
  } catch {
    // Try next candidate
  }
}

const realBinTarget = fs.realpathSync(binTarget);

function pointsToLattice(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      const resolved = fs.realpathSync(filePath);
      return (
        resolved === realBinTarget ||
        resolved.endsWith(path.join('packages', 'cli', 'dist', 'bin.js'))
      );
    }
    if (stat.isFile()) {
      const head = fs.readFileSync(filePath, 'utf8').slice(0, 512);
      return (
        head.includes('lattice-cli-shim') ||
        head.includes(realBinTarget) ||
        head.includes('packages/cli/dist/bin.js') ||
        head.includes('packages\\cli\\dist\\bin.js')
      );
    }
    return false;
  } catch {
    return false;
  }
}

function findExternalCommand(cmdName, targetDir) {
  const dirsToCheck = [...new Set([targetDir, ...pathList])];
  const exts = isWin ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  for (const dir of dirsToCheck) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${cmdName}${ext}`);
      if (!fs.existsSync(candidate)) continue;
      if (!pointsToLattice(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function removeIfExists(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || stat.isFile()) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Does not exist yet
  }
}

function linkBinary(name) {
  if (isWin) {
    // Native Windows PowerShell (.ps1) + CMD/IDE (.cmd) + Git Bash shim — zero admin symlink required!
    const psTarget = binTarget.replace(/'/g, "''");
    const cmdTarget = binTarget.replace(/%/g, '%%');
    const posixTarget = binTarget.replace(/\\/g, '/');

    const ps1Path = path.join(chosen, `${name}.ps1`);
    const cmdPath = path.join(chosen, `${name}.cmd`);
    const shPath = path.join(chosen, name);

    fs.writeFileSync(
      ps1Path,
      `#!/usr/bin/env pwsh\r\n# lattice-cli-shim\r\nif ($MyInvocation.ExpectingInput) {\r\n  $input | & node --disable-warning=ExperimentalWarning '${psTarget}' @args\r\n} else {\r\n  & node --disable-warning=ExperimentalWarning '${psTarget}' @args\r\n}\r\nexit $LASTEXITCODE\r\n`,
      'utf8',
    );
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\nrem lattice-cli-shim\r\nnode --disable-warning=ExperimentalWarning "${cmdTarget}" %*\r\n`,
      'utf8',
    );
    fs.writeFileSync(
      shPath,
      `#!/usr/bin/env sh\n# lattice-cli-shim\nexec node --disable-warning=ExperimentalWarning "${posixTarget}" "$@"\n`,
      'utf8',
    );
    return;
  }

  const linkPath = path.join(chosen, name);
  removeIfExists(linkPath);
  fs.symlinkSync(binTarget, linkPath);
}

// Always install primary `lattice` command
linkBinary('lattice');

// Only install shorthand `lt` if no external non-Lattice `lt` binary exists (e.g., localtunnel)
const externalLt = findExternalCommand('lt', chosen);
if (externalLt && process.env.LATTICE_FORCE_LT !== '1') {
  console.log(`Linked 'lattice' -> ${binTarget}`);
  console.log(
    `Skipped shorthand 'lt' to avoid colliding with existing binary at ${externalLt} (use 'lattice' or set LATTICE_FORCE_LT=1 to override).`,
  );
} else {
  linkBinary('lt');
  console.log(`Linked 'lattice' and 'lt' -> ${binTarget}`);
}

console.log(`Bin directory: ${chosen}`);
if (!hasOnPath(chosen)) {
  if (isWin) {
    console.log(
      `Add to PowerShell User PATH:\n  [Environment]::SetEnvironmentVariable("Path", $env:Path + ";${chosen}", "User")`,
    );
  } else {
    console.log(`Add to PATH: export PATH="${chosen}:$PATH"`);
  }
}
