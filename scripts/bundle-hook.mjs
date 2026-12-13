import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(root, 'packages/cli/dist/hook-entry.js');
const outfile = path.join(root, 'packages/cli/dist/hook-fast.mjs');

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  minify: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  mainFields: ['module', 'main'],
  external: ['node:*'],
  banner: {
    js: "// Bundled single-file Lattice hook fast-path (esbuild)\nimport { createRequire as __latticeCreateRequire } from 'node:module'; const require = __latticeCreateRequire(import.meta.url);\n",
  },
});
