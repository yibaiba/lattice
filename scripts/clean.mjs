import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = path.join(root, 'packages');

if (fs.existsSync(packagesDir)) {
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgDir = path.join(packagesDir, entry.name);
    fs.rmSync(path.join(pkgDir, 'dist'), { recursive: true, force: true });
    for (const file of fs.readdirSync(pkgDir)) {
      if (file.endsWith('.tsbuildinfo')) {
        fs.rmSync(path.join(pkgDir, file), { force: true });
      }
    }
  }
}
