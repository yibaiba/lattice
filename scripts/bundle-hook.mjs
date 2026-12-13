import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const common = {
  bundle: true,
  minify: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  mainFields: ['module', 'main'],
  external: ['node:*'],
  banner: {
    js: "// Bundled single-file Lattice artifact (esbuild)\nimport { createRequire as __latticeCreateRequire } from 'node:module'; const require = __latticeCreateRequire(import.meta.url);\n",
  },
};

// 1. Ultra-fast hook bundle (~280KB): skips Commander, MCP SDK, Adapters, and UI
await build({
  ...common,
  entryPoints: [path.join(root, 'packages/cli/dist/hook-entry.js')],
  outfile: path.join(root, 'packages/cli/dist/hook-fast.mjs'),
});

// 2. Self-contained standalone CLI bundle (zero workspace:* runtime dependencies)
await build({
  ...common,
  entryPoints: [path.join(root, 'packages/cli/dist/cli-entry.js')],
  outfile: path.join(root, 'packages/cli/dist/cli-bundle.mjs'),
});
