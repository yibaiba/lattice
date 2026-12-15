import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { detectInstalledClients, initProject } from '@lattice/adapters';
import {
  computeBlastRadius,
  LATTICE_VERSION,
  loadConfig,
  openStateDb,
  probeFileImports,
  resolveRepoPaths,
} from '@lattice/core';

const tempDirs: string[] = [];
const BIN_PATH = path.resolve(import.meta.dirname, '../../packages/cli/dist/bin.js');
const CLI_BUNDLE_PATH = path.resolve(import.meta.dirname, '../../packages/cli/dist/cli-bundle.mjs');

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.com',
      GIT_COMMITTER_NAME: 'Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.com',
    },
  }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Monorepo Cross-Package Blast Radius, Multiline/Alias/Python Import Probe & Client Auto-Detect', () => {
  it('catches multiline TS imports, validates tsconfig JSONC paths aliases, probes Python relative imports, and traces cross-package Blast Radius', () => {
    const home = makeTempDir('lattice-mono-home-');
    process.env.LATTICE_HOME = home;
    const repo = makeTempDir('lattice-mono-repo-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'tester@example.com']);

    // Monorepo root with JSONC comments + paths alias
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'mono-root', private: true }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'tsconfig.json'),
      `{
  // Root JSONC config with path aliases containing /*
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@app/*": ["apps/api/src/*"],
    },
  },
}
`,
      'utf8',
    );

    // Workspace package: @demo/contracts
    fs.mkdirSync(path.join(repo, 'packages/contracts/src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'packages/contracts/package.json'),
      JSON.stringify({ name: '@demo/contracts', version: '1.0.0' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'packages/contracts/src/order.ts'),
      'export interface CreateOrder { id: string; }\nexport interface CancelOrder { id: string; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'packages/contracts/src/index.ts'),
      "export { CreateOrder, CancelOrder } from './order.js';\n",
      'utf8',
    );

    // Workspace app: apps/api importing @demo/contracts & @app/helper via multiline import
    fs.mkdirSync(path.join(repo, 'apps/api/src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'apps/api/package.json'),
      JSON.stringify({ name: '@demo/api', dependencies: { '@demo/contracts': 'workspace:*' } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'apps/api/src/helper.ts'),
      'export function helper() { return 1; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'apps/api/src/controller.ts'),
      `import {
  CreateOrder,
} from '@demo/contracts';
import { helper } from '@app/helper';

export function handle(o: CreateOrder) {
  return helper() + o.id.length;
}
`,
      'utf8',
    );

    // Broken multiline import + broken tsconfig alias
    fs.writeFileSync(
      path.join(repo, 'apps/api/src/broken.ts'),
      `import {
  ghost,
} from './nonexistent.js';
import { missingAlias } from '@app/does-not-exist';
export const x = [ghost, missingAlias];
`,
      'utf8',
    );

    // Python module with one valid relative import and one hallucinated relative import
    fs.mkdirSync(path.join(repo, 'py_service'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'py_service/__init__.py'), '', 'utf8');
    fs.writeFileSync(path.join(repo, 'py_service/real_mod.py'), 'def ok(): return True\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'py_service/handler.py'),
      'from .real_mod import ok\nfrom .ghost_mod import nope\n',
      'utf8',
    );

    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init monorepo']);

    // 1. Clean controller with @demo/contracts + @app/helper has ZERO false positives
    expect(probeFileImports(repo, 'apps/api/src/controller.ts')).toEqual([]);

    // 2. Broken multiline relative import AND broken @app/* tsconfig alias are BOTH caught!
    const brokenIssues = probeFileImports(repo, 'apps/api/src/broken.ts');
    expect(brokenIssues.some((i) => i.specifier === './nonexistent.js' && i.line === 3)).toBe(true);
    expect(brokenIssues.some((i) => i.specifier === '@app/does-not-exist' && i.line === 4)).toBe(
      true,
    );

    // 3. Python relative import probe catches ghost_mod while allowing real_mod
    const pyIssues = probeFileImports(repo, 'py_service/handler.py');
    expect(pyIssues).toHaveLength(1);
    expect(pyIssues[0]?.specifier).toBe('.ghost_mod');
    expect(pyIssues[0]?.line).toBe(2);

    // 4. Cross-package Monorepo Blast Radius traces packages/contracts -> apps/api/src/controller.ts!
    initProject({ cwd: repo, targets: ['claude'], auto: true, actor: 'arch-1' });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      const blast = computeBlastRadius(
        db,
        paths,
        config,
        'packages/contracts/src/order.ts#CreateOrder',
        {
          depth: 3,
        },
      );
      const files = blast.impactedFiles.map((f) => f.file);
      expect(files).toContain('packages/contracts/src/index.ts');
      expect(files).toContain('apps/api/src/controller.ts');
    } finally {
      db.close();
    }
  });

  it('auto-detects only installed clients on the machine and builds standalone cli-bundle.mjs', () => {
    const fakeHome = makeTempDir('lattice-detect-home-');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.pi'), { recursive: true });

    const detected = detectInstalledClients({ homeDir: fakeHome, pathEnv: '' });
    expect(detected).toEqual(['claude', 'antigravity', 'pi']);

    // Standalone bundled CLI artifact exists and executes cleanly
    expect(fs.existsSync(CLI_BUNDLE_PATH)).toBe(true);
    const versionOut = execFileSync(process.execPath, [BIN_PATH, '--version'], {
      encoding: 'utf8',
    }).trim();
    expect(versionOut).toBe(LATTICE_VERSION);
  });
});
