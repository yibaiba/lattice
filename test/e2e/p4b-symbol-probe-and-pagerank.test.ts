import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  collectRepoMapSeedFiles,
  openStateDb,
  probeFileImports,
  queryRepoMap,
  resolveRepoPaths,
} from '@lattice/core';

const tempDirs: string[] = [];

function makeTempRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Tester',
    GIT_AUTHOR_EMAIL: 'tester@example.com',
    GIT_COMMITTER_NAME: 'Tester',
    GIT_COMMITTER_EMAIL: 'tester@example.com',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'demo', type: 'module' }),
    'utf8',
  );
  execFileSync('git', ['add', '.'], { cwd: dir, env });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('P4-B: Symbol-Level Anti-Hallucination Probe & Graph Personalized PageRank', () => {
  it('catches hallucinated named symbols across relative and multi-hop barrel re-exports with zero false positives', () => {
    const repo = makeTempRepo('lattice-p4b-sym-');
    fs.mkdirSync(path.join(repo, 'src/auth'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src/auth/token.ts'),
      [
        'export function verifyToken(raw: string): boolean { return Boolean(raw); }',
        'export interface TokenClaims { sub: string; }',
        'const internalHelper = () => 1;',
        'export { internalHelper as renamedHelper };',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src/auth/index.ts'),
      "export * from './token.js';\nexport const AUTH_VERSION = 2;\n",
      'utf8',
    );

    // Valid consumer importing direct, barrel-reexported, aliased, and type symbols
    fs.writeFileSync(
      path.join(repo, 'src/valid.ts'),
      [
        "import { verifyToken, renamedHelper, AUTH_VERSION, type TokenClaims } from './auth/index.js';",
        'export const use = (c: TokenClaims) => verifyToken(c.sub) && renamedHelper() === AUTH_VERSION;',
      ].join('\n'),
      'utf8',
    );
    expect(probeFileImports(repo, 'src/valid.ts')).toEqual([]);

    // Hallucinated consumer importing non-existent symbol from existing barrel & direct file
    fs.writeFileSync(
      path.join(repo, 'src/hallucinated.ts'),
      [
        "import { verifyToken, nonexistentMagicFn } from './auth/index.js';",
        "import { internalHelper } from './auth/token.js';",
        'export const bad = () => [verifyToken, nonexistentMagicFn, internalHelper];',
      ].join('\n'),
      'utf8',
    );
    const issues = probeFileImports(repo, 'src/hallucinated.ts');
    const missing = issues.filter((i) => i.kind === 'missing-symbol');
    expect(missing.map((i) => i.symbol)).toEqual(['nonexistentMagicFn', 'internalHelper']);
    expect(missing[0]!.message).toContain('lt slice');

    // External wildcard barrel (`export * from 'node:fs'`) stays open (zero false positives)
    fs.writeFileSync(
      path.join(repo, 'src/ext-barrel.ts'),
      "export * from 'node:fs';\nexport const localVal = 1;\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src/use-ext.ts'),
      "import { readFileSync, localVal } from './ext-barrel.js';\nexport const x = [readFileSync, localVal];\n",
      'utf8',
    );
    expect(probeFileImports(repo, 'src/use-ext.ts')).toEqual([]);
  });

  it('produces zero false positives when probing real TypeScript files across the Lattice repository itself', () => {
    const latticeRoot = path.resolve(import.meta.dirname, '../..');
    const sampleFiles = [
      'packages/core/src/hooks/engine.ts',
      'packages/core/src/gates/runner.ts',
      'packages/core/src/workflow/wave.ts',
      'packages/cli/src/cli-entry.ts',
      'packages/mcp/src/server.ts',
    ];
    for (const rel of sampleFiles) {
      const issues = probeFileImports(latticeRoot, rel);
      expect(issues, `Unexpected import probe issues in ${rel}: ${JSON.stringify(issues)}`).toEqual(
        [],
      );
    }
  });

  it('ranks Repo Map using resolved repo_edges (including tsconfig aliases) and Personalized PageRank seeds', () => {
    const repo = makeTempRepo('lattice-p4b-ppr-');
    fs.writeFileSync(
      path.join(repo, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@core/*': ['src/core/*'] },
        },
      }),
      'utf8',
    );
    fs.mkdirSync(path.join(repo, 'src/core'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src/billing'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src/noise'), { recursive: true });

    // Hub imported via tsconfig @core/* alias by many noise files
    fs.writeFileSync(path.join(repo, 'src/core/hub.ts'), 'export const hub = 1;\n', 'utf8');
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(
        path.join(repo, `src/noise/n${i}.ts`),
        `import { hub } from '@core/hub';\nexport const n${i} = hub + ${i};\n`,
        'utf8',
      );
    }

    // Isolated billing cluster (seed target + its helper)
    fs.writeFileSync(
      path.join(repo, 'src/billing/tax.ts'),
      'export function calcTax(v: number) { return v * 0.1; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src/billing/invoice.ts'),
      "import { calcTax } from './tax.js';\nexport function makeInvoice(v: number) { return v + calcTax(v); }\n",
      'utf8',
    );

    initProject({ cwd: repo, syncMode: 'git', actor: 'alice', targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const db = openStateDb(paths.stateDbPath);
    try {
      // Unseeded: tsconfig-alias hub should rank #1 with accurate inDegree = 5
      const unseeded = queryRepoMap(db, repo);
      expect(unseeded.entries[0]?.relPath).toBe('src/core/hub.ts');
      expect(unseeded.entries[0]?.inDegree).toBe(5);
      expect((unseeded.entries[0]?.pageRankScore ?? 0) > 0).toBe(true);

      // Seeded with billing/invoice.ts: invoice + its dependency tax.ts should jump to top 2!
      const seeds = collectRepoMapSeedFiles(db, {
        contextRefs: ['src/billing/invoice.ts#makeInvoice'],
      });
      const seeded = queryRepoMap(db, repo, { seedFiles: seeds, refresh: false });
      const topTwo = seeded.entries.slice(0, 2).map((e) => e.relPath);
      expect(topTwo).toContain('src/billing/invoice.ts');
      expect(topTwo).toContain('src/billing/tax.ts');
    } finally {
      db.close();
    }
  });

  it('does not mistake SQL FROM "table" inside template literals for ES re-exports', () => {
    const repo = makeTempRepo('sql-template-import-probe');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src/shares.ts'),
      [
        'const sql = (s: TemplateStringsArray, ...v: unknown[]) => ({ s, v });',
        'export class ShareAccessService {',
        '  async joinTeamShares(recipientId: string) {',
        '    return sql`',
        '      select t."id"',
        '      from "connection_team_shares" t',
        '      where t."owner_id" <> ${recipientId}',
        '    `;',
        '  }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    const issues = probeFileImports(repo, 'src/shares.ts');
    expect(issues).toEqual([]);
  });
});
