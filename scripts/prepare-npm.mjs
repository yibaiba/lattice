import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist-npm');
const outBinDir = path.join(outDir, 'bin');
const cliDist = path.join(root, 'packages/cli/dist');

const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = rootPkg.version;
if (!version || typeof version !== 'string') {
  throw new Error('Root package.json is missing a valid "version" field.');
}

const requiredArtifacts = ['bin.js', 'cli-bundle.mjs', 'hook-fast.mjs'];
for (const file of requiredArtifacts) {
  const src = path.join(cliDist, file);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing built artifact: ${src}. Run "pnpm build" first.`);
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outBinDir, { recursive: true });

for (const file of requiredArtifacts) {
  const src = path.join(cliDist, file);
  const dst = path.join(outBinDir, file);
  fs.copyFileSync(src, dst);
}
if (process.platform !== 'win32') {
  fs.chmodSync(path.join(outBinDir, 'bin.js'), 0o755);
}

const rawBase = 'https://raw.githubusercontent.com/yibaiba/lattice/main';
const rewriteReadmeLinks = (md) =>
  md
    .replaceAll('](./docs/assets/', `](${rawBase}/docs/assets/`)
    .replaceAll(
      '](./README.zh-CN.md)',
      '](https://github.com/yibaiba/lattice/blob/main/README.zh-CN.md)',
    )
    .replaceAll('](./README.md)', '](https://github.com/yibaiba/lattice/blob/main/README.md)')
    .replaceAll('](./LICENSE)', '](https://github.com/yibaiba/lattice/blob/main/LICENSE)');

fs.writeFileSync(
  path.join(outDir, 'README.md'),
  rewriteReadmeLinks(fs.readFileSync(path.join(root, 'README.md'), 'utf8')),
  'utf8',
);
fs.writeFileSync(
  path.join(outDir, 'README.zh-CN.md'),
  rewriteReadmeLinks(fs.readFileSync(path.join(root, 'README.zh-CN.md'), 'utf8')),
  'utf8',
);
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(outDir, 'LICENSE'));

const publishPkg = {
  name: 'lattice-ai',
  version,
  description:
    'Local-first guardrail, shared memory, and parallel workflow layer for AI coding agents (Claude Code, Codex, Cursor, Pi, Gemini, Antigravity, OpenCode).',
  type: 'module',
  license: 'MIT',
  engines: {
    node: '>=22.13.0',
  },
  bin: {
    lattice: './bin/bin.js',
    lt: './bin/bin.js',
    'lattice-ai': './bin/bin.js',
  },
  files: ['bin/', 'README.md', 'README.zh-CN.md', 'LICENSE'],
  keywords: [
    'ai',
    'ai-coding',
    'coding-agent',
    'claude-code',
    'codex',
    'cursor',
    'gemini',
    'opencode',
    'guardrails',
    'sqlite',
    'mcp',
    'git-worktree',
    'developer-tools',
    'workflow',
  ],
  repository: {
    type: 'git',
    url: 'git+https://github.com/yibaiba/lattice.git',
  },
  homepage: 'https://github.com/yibaiba/lattice#readme',
  bugs: {
    url: 'https://github.com/yibaiba/lattice/issues',
  },
  publishConfig: {
    access: 'public',
  },
};

fs.writeFileSync(
  path.join(outDir, 'package.json'),
  JSON.stringify(publishPkg, null, 2) + '\n',
  'utf8',
);

console.log(`Prepared standalone npm package in ${outDir} (lattice-ai@${version})`);
