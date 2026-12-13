import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  CustomRuleSchema,
  getLatticeHome,
  loadConfig,
  saveConfig,
  type CustomRule,
  type LatticeConfig,
  type RepoPaths,
} from '@lattice/core';
import { z } from 'zod';

export const RulePackSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  tags: z.array(z.string()).default([]),
  forbiddenPaths: z.array(z.string()).default([]),
  rules: z.array(CustomRuleSchema).default([]),
});

export type RulePack = z.infer<typeof RulePackSchema>;

export const BUILTIN_RULE_PACKS: Record<string, RulePack> = {
  'ts-esm-strict': {
    name: 'ts-esm-strict',
    description:
      'Strict TypeScript ESM conventions (no eval, warn stray console.log, .js relative imports)',
    tags: ['typescript', 'esm', 'node'],
    forbiddenPaths: [],
    rules: [
      {
        id: 'pack-ts-no-eval',
        when: 'pre_edit',
        paths: ['**/*.ts', '**/*.tsx', '**/*.mts'],
        forbidRegex: '\\b(?:eval|new\\s+Function)\\s*\\(',
        action: 'block',
        message: 'Forbidden dynamic code execution (eval / new Function) in TypeScript source.',
        failClosed: true,
      },
      {
        id: 'pack-ts-esm-js-ext',
        when: 'pre_edit',
        paths: ['src/**/*.ts', 'packages/**/src/**/*.ts'],
        forbidRegex: 'from\\s+[\'"]\\.{1,2}/[^\'"]+\\.ts[\'"]',
        action: 'block',
        message: 'TypeScript ESM relative imports must use .js extension (not .ts).',
        failClosed: false,
      },
      {
        id: 'pack-ts-no-console-log',
        when: 'pre_edit',
        paths: ['src/**/*.ts', 'packages/**/src/**/*.ts'],
        excludePaths: ['**/*.test.ts', '**/cli/**'],
        forbidRegex: '\\bconsole\\.log\\s*\\(',
        action: 'warn',
        message: 'Avoid stray console.log in library/service code; use structured logger.',
        failClosed: false,
      },
    ],
  },

  'nestjs-layered': {
    name: 'nestjs-layered',
    description:
      'Layered NestJS + Action HTTP API conventions (kernel -> platform -> core -> business -> interaction, GET/POST /api/{Action} only)',
    tags: ['nestjs', 'typescript', 'esm'],
    forbiddenPaths: ['**/.env.production', '**/.env.local'],
    rules: [
      {
        id: 'pack-nest-action-http-only',
        when: 'pre_edit',
        paths: ['**/*.controller.ts'],
        forbidRegex: '@(?:Put|Patch|Delete)\\s*\\(',
        action: 'block',
        message:
          'HTTP Action API policy: use GET/POST /api/{Action} only; PUT/PATCH/DELETE decorators are forbidden.',
        failClosed: false,
      },
      {
        id: 'pack-nest-kernel-layer',
        when: 'pre_edit',
        paths: ['**/kernel/**/*.ts'],
        forbidRegex: 'from\\s+[\'"][^\'"]*(?:/platform/|/core/|/business/|/interaction/)',
        action: 'block',
        message:
          'Layer violation: kernel cannot import higher layers (platform/core/business/interaction).',
        failClosed: true,
      },
      {
        id: 'pack-nest-platform-layer',
        when: 'pre_edit',
        paths: ['**/platform/**/*.ts'],
        forbidRegex: 'from\\s+[\'"][^\'"]*(?:/core/|/business/|/interaction/)',
        action: 'block',
        message:
          'Layer violation: platform cannot import higher layers (core/business/interaction).',
        failClosed: true,
      },
      {
        id: 'pack-nest-esm-js-ext',
        when: 'pre_edit',
        paths: ['apps/**/*.ts', 'packages/**/*.ts'],
        forbidRegex: 'from\\s+[\'"]\\.{1,2}/[^\'"]+\\.ts[\'"]',
        action: 'block',
        message: 'ESM relative imports must end with .js instead of .ts.',
        failClosed: false,
      },
      {
        id: 'pack-nest-no-demo-flag',
        when: 'pre_edit',
        paths: ['apps/**/src/**/*.ts'],
        excludePaths: ['**/*.test.ts'],
        forbidRegex: '\\b(?:AUTH_DEV_FAKE|LLM_FAKE)\\s*===?\\s*[\'"]?1',
        action: 'warn',
        message: 'Keep dev/fake auth or LLM branches isolated outside business runtime logic.',
        failClosed: false,
      },
    ],
  },

  'python-pytest': {
    name: 'python-pytest',
    description: 'Python engineering guardrails (no bare except, no eval/exec, no pdb breakpoints)',
    tags: ['python', 'pytest'],
    forbiddenPaths: ['**/.venv/**'],
    rules: [
      {
        id: 'pack-py-no-bare-except',
        when: 'pre_edit',
        paths: ['**/*.py'],
        forbidRegex: '^\\s*except\\s*:',
        action: 'block',
        message: 'Avoid bare `except:`; catch explicit exception types.',
        failClosed: false,
      },
      {
        id: 'pack-py-no-eval',
        when: 'pre_edit',
        paths: ['**/*.py'],
        forbidRegex: '\\b(?:eval|exec)\\s*\\(',
        action: 'block',
        message: 'Forbidden eval()/exec() in Python source.',
        failClosed: true,
      },
      {
        id: 'pack-py-no-breakpoint',
        when: 'pre_edit',
        paths: ['**/*.py'],
        forbidRegex: '\\b(?:breakpoint\\s*\\(|pdb\\.set_trace\\s*\\()',
        action: 'block',
        message: 'Remove debugger breakpoint() / pdb.set_trace() before saving.',
        failClosed: false,
      },
    ],
  },
};

function loadCustomPackFile(filePath: string): RulePack | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = filePath.endsWith('.json') ? JSON.parse(raw) : YAML.parse(raw);
  return RulePackSchema.parse(parsed);
}

/**
 * Resolves a Rule Pack by name or path:
 * 1. Repo `.lattice/packs/<name>.yaml|.json`
 * 2. User global `~/.lattice/packs/<name>.yaml|.json`
 * 3. Direct file path
 * 4. Built-in packs (`ts-esm-strict`, `nestjs-layered`, `python-pytest`)
 */
export function resolveRulePack(paths: RepoPaths, nameOrPath: string): RulePack | null {
  const candidates = [
    path.join(paths.latticeDir, 'packs', `${nameOrPath}.yaml`),
    path.join(paths.latticeDir, 'packs', `${nameOrPath}.yml`),
    path.join(paths.latticeDir, 'packs', `${nameOrPath}.json`),
    path.join(getLatticeHome(), 'packs', `${nameOrPath}.yaml`),
    path.join(getLatticeHome(), 'packs', `${nameOrPath}.yml`),
    path.join(getLatticeHome(), 'packs', `${nameOrPath}.json`),
    path.resolve(paths.worktreeRoot, nameOrPath),
  ];

  for (const file of candidates) {
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      return loadCustomPackFile(file);
    }
  }

  return BUILTIN_RULE_PACKS[nameOrPath] ?? null;
}

export function listAvailableRulePacks(paths?: RepoPaths): Array<{
  name: string;
  description: string;
  source: 'builtin' | 'repo' | 'global';
  ruleCount: number;
  tags: string[];
}> {
  const seen = new Map<
    string,
    {
      name: string;
      description: string;
      source: 'builtin' | 'repo' | 'global';
      ruleCount: number;
      tags: string[];
    }
  >();

  for (const pack of Object.values(BUILTIN_RULE_PACKS)) {
    seen.set(pack.name, {
      name: pack.name,
      description: pack.description,
      source: 'builtin',
      ruleCount: pack.rules.length,
      tags: pack.tags,
    });
  }

  const scanDir = (dir: string, source: 'repo' | 'global') => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:ya?ml|json)$/i.test(entry.name)) continue;
      try {
        const pack = loadCustomPackFile(path.join(dir, entry.name));
        if (pack) {
          seen.set(pack.name, {
            name: pack.name,
            description: pack.description,
            source,
            ruleCount: pack.rules.length,
            tags: pack.tags,
          });
        }
      } catch {
        // Ignore malformed custom pack file
      }
    }
  };

  scanDir(path.join(getLatticeHome(), 'packs'), 'global');
  if (paths) {
    scanDir(path.join(paths.latticeDir, 'packs'), 'repo');
  }

  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function mergeRulePackIntoConfig(
  config: LatticeConfig,
  pack: RulePack,
): { config: LatticeConfig; addedRules: CustomRule[]; addedForbiddenPaths: string[] } {
  const existingRuleIds = new Set(config.rules.map((r) => r.id));
  const addedRules = pack.rules.filter((r) => !existingRuleIds.has(r.id));

  const existingForbidden = new Set(config.gates.forbiddenPaths);
  const addedForbiddenPaths = pack.forbiddenPaths.filter((p) => !existingForbidden.has(p));

  const nextPacks = config.packs.includes(pack.name) ? config.packs : [...config.packs, pack.name];

  return {
    config: {
      ...config,
      packs: nextPacks,
      gates: {
        ...config.gates,
        forbiddenPaths: [...config.gates.forbiddenPaths, ...addedForbiddenPaths],
      },
      rules: [...config.rules, ...addedRules],
    },
    addedRules,
    addedForbiddenPaths,
  };
}

export function applyRulePackToRepo(
  paths: RepoPaths,
  packNameOrPath: string,
): { pack: RulePack; addedRules: CustomRule[]; addedForbiddenPaths: string[] } {
  const pack = resolveRulePack(paths, packNameOrPath);
  if (!pack) {
    throw new Error(
      `Rule pack '${packNameOrPath}' not found. Run 'lt pack list' to see available packs.`,
    );
  }
  const current = loadConfig(paths);
  const merged = mergeRulePackIntoConfig(current, pack);
  saveConfig(paths, merged.config);
  return {
    pack,
    addedRules: merged.addedRules,
    addedForbiddenPaths: merged.addedForbiddenPaths,
  };
}
