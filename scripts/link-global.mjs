import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binTarget = path.join(root, 'packages/cli/dist/bin.js');

if (!fs.existsSync(binTarget)) {
  console.error('Error: packages/cli/dist/bin.js not found. Run `pnpm build` first.');
  process.exit(1);
}

fs.chmodSync(binTarget, 0o755);

const pathList = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
const pathDirs = new Set(pathList);
const homeLocalBin = path.join(os.homedir(), '.local', 'bin');
const nodeBin = path.dirname(process.execPath);

const candidates = [
  process.env.LATTICE_BIN_DIR,
  process.env.PNPM_HOME && pathDirs.has(process.env.PNPM_HOME) ? process.env.PNPM_HOME : null,
  pathDirs.has(homeLocalBin) ? homeLocalBin : null,
  pathDirs.has(nodeBin) ? nodeBin : null,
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

function pointsToLattice(filePath) {
  try {
    const resolved = fs.realpathSync(filePath);
    return (
      resolved === fs.realpathSync(binTarget) ||
      resolved.endsWith(path.join('packages', 'cli', 'dist', 'bin.js'))
    );
  } catch {
    return false;
  }
}

function findExternalCommand(cmdName, targetDir) {
  const dirsToCheck = [...new Set([targetDir, ...pathList])];
  for (const dir of dirsToCheck) {
    const candidate = path.join(dir, cmdName);
    if (!fs.existsSync(candidate)) continue;
    if (!pointsToLattice(candidate)) {
      return candidate;
    }
  }
  return null;
}

function linkBinary(name) {
  const linkPath = path.join(chosen, name);
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink() || stat.isFile()) {
      fs.unlinkSync(linkPath);
    }
  } catch {
    // Does not exist yet
  }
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
if (!pathDirs.has(chosen)) {
  console.log(`Add to PATH: export PATH="${chosen}:$PATH"`);
}
