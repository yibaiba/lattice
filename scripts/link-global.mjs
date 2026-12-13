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

const pathDirs = new Set((process.env.PATH ?? '').split(path.delimiter).filter(Boolean));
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

for (const name of ['lattice', 'lt']) {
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

console.log(`Linked 'lattice' and 'lt' -> ${binTarget}`);
console.log(`Bin directory: ${chosen}`);
if (!pathDirs.has(chosen)) {
  console.log(`Add to PATH: export PATH="${chosen}:$PATH"`);
}
