import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { defaultConfig } from '../packages/core/dist/schema/config.js';
import fs from 'node:fs';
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

const coreDir = path.join(root, 'packages/core');
const yaml = createRequire(path.join(coreDir, 'package.json'))('yaml');
const defaultYaml = Object.fromEntries(
  ['git', 'local'].map((syncMode) => [
    syncMode,
    yaml.stringify(defaultConfig({ syncMode }), { lineWidth: 100 }),
  ]),
);

// Only wrap static imports. The inner require calls are bundled normally, so a
// standalone install initializes each parser on first use without a node_modules lookup.
const lazyHookParsers = {
  name: 'lazy-hook-parsers',
  setup(builder) {
    builder.onResolve({ filter: /^(yaml|picomatch)$/ }, ({ kind, path }) =>
      kind === 'import-statement' ? { path, namespace: 'hook-codec' } : undefined,
    );
    builder.onLoad({ filter: /.*/, namespace: 'hook-codec' }, ({ path }) => ({
      resolveDir: coreDir,
      contents:
        path === 'yaml'
          ? `export default {
 parse: (...args)=>require('yaml').parse(...args),
 stringify: (...args)=>require('yaml').stringify(...args)
 }`
          : `export default {isMatch:(...args)=>require('picomatch').isMatch(...args)}`,
    }));
  },
};

// 1. Standalone hook bundle skips Commander, MCP SDK, Adapters, and UI
await build({
  ...common,
  entryPoints: [path.join(root, 'packages/cli/dist/hook-entry.js')],
  define: { __LATTICE_DEFAULT_YAML__: JSON.stringify(defaultYaml) },
  plugins: [lazyHookParsers],
  outfile: path.join(root, 'packages/cli/dist/hook-fast.mjs'),
});

// 2. Self-contained standalone CLI bundle (zero workspace:* runtime dependencies)
await build({
  ...common,
  entryPoints: [path.join(root, 'packages/cli/dist/cli-entry.js')],
  outfile: path.join(root, 'packages/cli/dist/cli-bundle.mjs'),
});

// Mark bin.js executable on POSIX without relying on Unix `chmod` in package.json
const binJs = path.join(root, 'packages/cli/dist/bin.js');
if (process.platform !== 'win32' && fs.existsSync(binJs)) {
  fs.chmodSync(binJs, 0o755);
}
