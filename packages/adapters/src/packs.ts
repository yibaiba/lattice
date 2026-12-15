import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  CustomRuleSchema,
  detectStackTags,
  getLatticeHome,
  loadConfig,
  saveConfig,
  type CustomRule,
  type LatticeConfig,
  type RepoPaths,
} from '@lattice/core';
import { z } from 'zod';
import { detectRepoProfile, type DetectedRepoProfile } from './detect.js';

export const RecommendedSkillSchema = z.object({
  name: z.string().min(1),
  source: z.string().min(1),
  description: z.string().optional(),
});

export type RecommendedSkill = z.infer<typeof RecommendedSkillSchema>;

export const RulePackSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  tags: z.array(z.string()).default([]),
  forbiddenPaths: z.array(z.string()).default([]),
  rules: z.array(CustomRuleSchema).default([]),
  recommendedSkills: z.array(RecommendedSkillSchema).default([]),
});

export type RulePack = z.infer<typeof RulePackSchema>;

export const BUILTIN_RULE_PACKS: Record<string, RulePack> = {
  'ts-esm-strict': {
    name: 'ts-esm-strict',
    description:
      'Strict TypeScript ESM conventions (no eval, warn stray console.log, .js relative imports)',
    tags: ['typescript', 'esm', 'node'],
    forbiddenPaths: [],
    recommendedSkills: [],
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
    recommendedSkills: [],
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
    recommendedSkills: [],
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
        id: 'pack-py-no-subprocess-shell',
        when: 'pre_edit',
        paths: ['**/*.py'],
        forbidRegex:
          '\\bsubprocess\\.(?:run|Popen|call|check_call|check_output)\\s*\\([^)]*shell\\s*=\\s*True',
        action: 'block',
        message:
          'Avoid subprocess with shell=True (command injection risk); pass an explicit argument list.',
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

export interface ScannedRuleEvidence {
  ruleId: string;
  source: 'package.json' | 'tsconfig.json' | 'build-file' | 'layout' | 'docs';
  reason: string;
}

export interface ExternalSkillSuggestion {
  stack: string;
  searchCmd: string;
  installHint: string;
  reason: string;
}

export interface ScannedRulePackResult {
  repoRoot: string;
  pack: RulePack;
  profile: DetectedRepoProfile;
  stackTags: string[];
  recommendedBuiltinPacks: string[];
  recommendedSkills: ExternalSkillSuggestion[];
  evidence: ScannedRuleEvidence[];
}

const ORDERED_ARCH_LAYERS = ['kernel', 'platform', 'core', 'business', 'interaction'] as const;

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    // Strip simple single-line // comments for tsconfig.json compatibility
    const cleaned = raw.replace(/^\s*\/\/.*$/gm, '');
    const parsed: unknown = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function collectWorkspaceDeps(repoRoot: string): {
  deps: Set<string>;
  hasTypeModule: boolean;
} {
  const deps = new Set<string>();
  let hasTypeModule = false;
  const pkgFiles = [path.join(repoRoot, 'package.json')];
  for (const parent of ['apps', 'packages']) {
    const dir = path.join(repoRoot, parent);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          pkgFiles.push(path.join(dir, entry.name, 'package.json'));
        }
      }
    } catch {
      // Ignore unreadable directories
    }
  }
  for (const pf of pkgFiles) {
    const obj = readJsonSafe(pf);
    if (!obj) continue;
    if (obj.type === 'module') hasTypeModule = true;
    for (const bucket of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const rec = obj[bucket];
      if (rec && typeof rec === 'object' && !Array.isArray(rec)) {
        for (const key of Object.keys(rec as Record<string, unknown>)) {
          deps.add(key);
        }
      }
    }
  }
  return { deps, hasTypeModule };
}

function readProjectInstructionDocs(repoRoot: string): string {
  const parts: string[] = [];
  for (const rel of ['AGENTS.md', 'CLAUDE.md', '.cursorrules']) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      const raw = fs.readFileSync(abs, 'utf8');
      // Strip Lattice's own managed block so we only analyze the user's real repository rules
      const stripped = raw.replace(
        /<!--\s*lattice:start\s*-->[\s\S]*?<!--\s*lattice:end\s*-->/gi,
        '',
      );
      if (stripped.trim()) parts.push(stripped);
    } catch {
      // Ignore unreadable doc
    }
  }
  return parts.join('\n\n');
}

function detectPresentArchLayers(repoRoot: string): string[] {
  const candidateRoots = [path.join(repoRoot, 'src'), path.join(repoRoot, 'src', 'modules')];
  const appsDir = path.join(repoRoot, 'apps');
  if (fs.existsSync(appsDir)) {
    try {
      for (const entry of fs.readdirSync(appsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          candidateRoots.push(
            path.join(appsDir, entry.name, 'src'),
            path.join(appsDir, entry.name, 'src', 'modules'),
          );
        }
      }
    } catch {
      // Ignore
    }
  }

  let best: string[] = [];
  for (const srcRoot of candidateRoots) {
    if (!fs.existsSync(srcRoot)) continue;
    const found = ORDERED_ARCH_LAYERS.filter((layer) => {
      const abs = path.join(srcRoot, layer);
      return fs.existsSync(abs) && fs.statSync(abs).isDirectory();
    });
    if (found.length > best.length) best = found;
  }
  return best;
}

/**
 * Zero-LLM, deterministic (<15ms) repository scanner that inspects `package.json` (root + workspaces),
 * `tsconfig.json`, directory layer layout, and user instruction docs (`AGENTS.md` / `CLAUDE.md`)
 * to generate a high-precision, project-tailored enforceable Rule Pack.
 */
export function scanRepoForRulePack(
  repoRoot: string,
  opts?: { name?: string },
): ScannedRulePackResult {
  const resolvedRoot = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const repoSlug =
    (opts?.name ?? `${path.basename(resolvedRoot)}-rules`)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'project-rules';

  const profile = detectRepoProfile(resolvedRoot);
  const activeEcosystems = new Set<string>([profile.ecosystem, ...(profile.subEcosystems ?? [])]);
  const stackTags = [
    ...new Set([...detectStackTags(resolvedRoot), ...(profile.subEcosystems ?? [])]),
  ];
  const { deps, hasTypeModule } = collectWorkspaceDeps(resolvedRoot);
  const docsText = readProjectInstructionDocs(resolvedRoot);

  const tsconfig =
    readJsonSafe(path.join(resolvedRoot, 'tsconfig.base.json')) ??
    readJsonSafe(path.join(resolvedRoot, 'tsconfig.json'));
  const compilerOpts =
    tsconfig?.compilerOptions && typeof tsconfig.compilerOptions === 'object'
      ? (tsconfig.compilerOptions as Record<string, unknown>)
      : {};
  const moduleRes = String(compilerOpts.moduleResolution ?? '').toLowerCase();

  const hasTs =
    stackTags.includes('typescript') ||
    deps.has('typescript') ||
    fs.existsSync(path.join(resolvedRoot, 'tsconfig.json'));
  const hasNest =
    stackTags.includes('nestjs') || deps.has('@nestjs/core') || deps.has('@nestjs/common');
  const hasReact = deps.has('react') || deps.has('next');
  const hasVue = deps.has('vue') || deps.has('nuxt') || stackTags.includes('vue');
  const hasSvelte = deps.has('svelte') || deps.has('@sveltejs/kit') || stackTags.includes('svelte');
  const hasDb =
    deps.has('prisma') ||
    deps.has('@prisma/client') ||
    deps.has('drizzle-orm') ||
    deps.has('typeorm') ||
    deps.has('pg');
  const isNodeEsmTs =
    hasTs &&
    (moduleRes === 'nodenext' ||
      moduleRes === 'node16' ||
      (hasTypeModule && moduleRes !== 'bundler') ||
      /\.js`?\s+relative\s+imports/i.test(docsText));

  const rules: CustomRule[] = [];
  const forbiddenPaths: string[] = [];
  const evidence: ScannedRuleEvidence[] = [];
  const recommendedBuiltinPacks: string[] = [];

  const addRule = (
    rule: CustomRule,
    source: ScannedRuleEvidence['source'],
    reason: string,
  ): void => {
    if (rules.some((r) => r.id === rule.id)) return;
    rules.push(rule);
    evidence.push({ ruleId: rule.id, source, reason });
  };

  if (hasNest) recommendedBuiltinPacks.push('nestjs-layered');
  else if (isNodeEsmTs) recommendedBuiltinPacks.push('ts-esm-strict');
  if (activeEcosystems.has('python')) recommendedBuiltinPacks.push('python-pytest');

  // 1. TypeScript security & ESM import hygiene
  if (hasTs) {
    addRule(
      {
        id: 'scan-ts-no-eval',
        when: 'pre_edit',
        paths: ['**/*.ts', '**/*.tsx', '**/*.mts'],
        forbidRegex: '\\b(?:eval|new\\s+Function)\\s*\\(',
        action: 'block',
        message: 'Forbidden dynamic code execution (eval / new Function) in TypeScript source.',
        failClosed: true,
      },
      'package.json',
      'Detected TypeScript project',
    );
  }

  if (isNodeEsmTs) {
    addRule(
      {
        id: 'scan-ts-esm-js-ext',
        when: 'pre_edit',
        paths: ['src/**/*.ts', 'apps/**/*.ts', 'packages/**/*.ts'],
        forbidRegex: 'from\\s+[\'"]\\.{1,2}/[^\'"]+\\.ts[\'"]',
        action: 'block',
        message: 'TypeScript ESM relative imports must use .js extension (not .ts).',
        failClosed: false,
      },
      moduleRes === 'nodenext' || moduleRes === 'node16' ? 'tsconfig.json' : 'package.json',
      moduleRes ? `moduleResolution=${moduleRes}` : 'package.json uses ESM ("type": "module")',
    );
  }

  // 2. Layered architecture enforcement (only for layers that actually exist on disk!)
  const presentLayers = detectPresentArchLayers(resolvedRoot);
  const docsMentionLayers =
    /lower\s+layers\s+cannot\s+import\s+higher\s+layers|kernel\s*(?:→|->)\s*platform/i.test(
      docsText,
    );
  if (presentLayers.length >= 2 && (hasNest || docsMentionLayers)) {
    for (let i = 0; i < presentLayers.length - 1; i++) {
      const lower = presentLayers[i]!;
      const higher = presentLayers.slice(i + 1);
      addRule(
        {
          id: `scan-layer-${lower}`,
          when: 'pre_edit',
          paths: [`**/${lower}/**/*.ts`],
          forbidRegex: `from\\s+['"][^'"]*(?:${higher.map((h) => `/${h}/`).join('|')})`,
          action: 'block',
          message: `Layer violation: '${lower}' cannot import higher layers (${higher.join('/')}).`,
          failClosed: true,
        },
        'layout',
        `Detected ordered architecture layers (${presentLayers.join(' -> ')})`,
      );
    }
  }

  // 3. Docs-derived high-precision conventions (AGENTS.md / CLAUDE.md)
  if (
    hasNest &&
    /(?:do\s+not\s+use\s+PUT,\s*PATCH,\s*DELETE|GET\/POST\s+\/api\/\{Action\}|禁止\s*PUT)/i.test(
      docsText,
    )
  ) {
    addRule(
      {
        id: 'scan-nest-action-http-only',
        when: 'pre_edit',
        paths: ['**/*.controller.ts'],
        forbidRegex: '@(?:Put|Patch|Delete)\\s*\\(',
        action: 'block',
        message:
          'HTTP Action API policy: use GET/POST /api/{Action} only; PUT/PATCH/DELETE decorators are forbidden.',
        failClosed: false,
      },
      'docs',
      'AGENTS.md / CLAUDE.md enforces GET/POST /api/{Action} without PUT/PATCH/DELETE',
    );
  }

  if (/\b(?:AUTH_DEV_FAKE|LLM_FAKE)\b/.test(docsText)) {
    addRule(
      {
        id: 'scan-doc-isolate-fake-flags',
        when: 'pre_edit',
        paths: ['src/**/*.ts', 'apps/**/src/**/*.ts', 'packages/**/src/**/*.ts'],
        excludePaths: ['**/*.test.ts', '**/*.int.test.ts', '**/test/**'],
        forbidRegex: '\\b(?:AUTH_DEV_FAKE|LLM_FAKE)\\s*===?\\s*[\'"]?1',
        action: 'warn',
        message: 'Keep dev/fake auth or LLM switches isolated outside business runtime code.',
        failClosed: false,
      },
      'docs',
      'AGENTS.md / CLAUDE.md requires isolating AUTH_DEV_FAKE / LLM_FAKE branches',
    );
  }

  if (/(?:avoid|no|forbid|禁止)\s+`?console\.log`?|structured\s+logger/i.test(docsText)) {
    addRule(
      {
        id: 'scan-doc-no-console-log',
        when: 'pre_edit',
        paths: ['src/**/*.ts', 'apps/**/src/**/*.ts', 'packages/**/src/**/*.ts'],
        excludePaths: ['**/*.test.ts', '**/cli/**', '**/scripts/**'],
        forbidRegex: '\\bconsole\\.log\\s*\\(',
        action: 'warn',
        message: 'Avoid stray console.log in runtime source; use structured logger.',
        failClosed: false,
      },
      'docs',
      'Project instructions forbid console.log or require structured logging',
    );
  }

  // 4. Frontend / DB / Multi-language high-precision rules
  if (hasReact) {
    addRule(
      {
        id: 'scan-react-no-dangerous-html',
        when: 'pre_edit',
        paths: ['**/*.tsx', '**/*.jsx'],
        forbidRegex: '\\bdangerouslySetInnerHTML\\b',
        action: 'warn',
        message: 'Review dangerouslySetInnerHTML usage carefully to prevent XSS.',
        failClosed: false,
      },
      'package.json',
      'Detected React / Next.js dependency',
    );
  }

  if (hasDb) {
    addRule(
      {
        id: 'scan-db-no-destructive-sql',
        when: 'pre_edit',
        paths: ['src/**/*.ts', 'apps/**/src/**/*.ts', 'packages/**/src/**/*.ts'],
        excludePaths: ['**/*.test.ts', '**/*.int.test.ts', '**/migrations/**', '**/migration/**'],
        forbidRegex: '\\b(?:DROP\\s+TABLE|TRUNCATE\\s+TABLE)\\b',
        action: 'block',
        message:
          'Destructive SQL (DROP TABLE / TRUNCATE TABLE) is blocked outside migrations/tests.',
        failClosed: false,
      },
      'package.json',
      'Detected SQL/ORM database dependency (Prisma / Drizzle / TypeORM / pg)',
    );
  }

  if (activeEcosystems.has('python')) {
    for (const r of BUILTIN_RULE_PACKS['python-pytest']!.rules) {
      addRule(r, 'build-file', 'Detected Python project (pyproject.toml / pytest.ini)');
    }
    forbiddenPaths.push('**/.venv/**');
  }

  if (activeEcosystems.has('go')) {
    addRule(
      {
        id: 'scan-go-no-panic-in-pkg',
        when: 'pre_edit',
        paths: ['**/*.go'],
        excludePaths: ['**/*_test.go', '**/cmd/**', 'main.go'],
        forbidRegex: '\\bpanic\\s*\\(',
        action: 'warn',
        message: 'Prefer returning errors instead of calling panic() in Go library packages.',
        failClosed: false,
      },
      'build-file',
      'Detected Go module (go.mod)',
    );
  }

  if (activeEcosystems.has('rust')) {
    addRule(
      {
        id: 'scan-rust-warn-unsafe',
        when: 'pre_edit',
        paths: ['**/*.rs'],
        excludePaths: ['**/tests/**'],
        forbidRegex: '\\bunsafe\\s*\\{',
        action: 'warn',
        message: 'Review unsafe block carefully and document safety invariants.',
        failClosed: false,
      },
      'build-file',
      'Detected Rust crate (Cargo.toml)',
    );
  }

  if (activeEcosystems.has('java')) {
    addRule(
      {
        id: 'scan-java-no-runtime-exec',
        when: 'pre_edit',
        paths: ['**/*.java', '**/*.kt'],
        excludePaths: ['**/src/test/**'],
        forbidRegex: '\\bRuntime\\.getRuntime\\(\\)\\.exec\\s*\\(',
        action: 'block',
        message:
          'Avoid Runtime.getRuntime().exec(); use ProcessBuilder with explicit argument arrays.',
        failClosed: true,
      },
      'build-file',
      'Detected JVM build file (pom.xml / build.gradle)',
    );
    addRule(
      {
        id: 'scan-java-no-sysout',
        when: 'pre_edit',
        paths: ['**/src/main/**/*.java', '**/src/main/**/*.kt'],
        forbidRegex: '\\bSystem\\.(?:out|err)\\.print(?:ln)?\\s*\\(',
        action: 'warn',
        message:
          'Avoid System.out/err in production JVM code; use structured SLF4J/Logback logger.',
        failClosed: false,
      },
      'build-file',
      'Detected JVM project (Java / Kotlin)',
    );
    forbiddenPaths.push(
      '**/application-prod*.yml',
      '**/application-prod*.yaml',
      '**/application-prod*.properties',
      '**/application-secret*',
    );
  }

  if (hasVue) {
    addRule(
      {
        id: 'scan-vue-no-v-html',
        when: 'pre_edit',
        paths: ['**/*.vue'],
        forbidRegex: '\\bv-html\\s*=',
        action: 'warn',
        message: 'Review v-html usage carefully to prevent XSS in Vue templates.',
        failClosed: false,
      },
      'package.json',
      'Detected Vue / Nuxt dependency',
    );
  }

  if (hasSvelte) {
    addRule(
      {
        id: 'scan-svelte-no-raw-html',
        when: 'pre_edit',
        paths: ['**/*.svelte'],
        forbidRegex: '\\{@html\\b',
        action: 'warn',
        message: 'Review {@html ...} usage carefully to prevent XSS in Svelte components.',
        failClosed: false,
      },
      'package.json',
      'Detected Svelte / SvelteKit dependency',
    );
  }

  if (activeEcosystems.has('ruby')) {
    addRule(
      {
        id: 'scan-ruby-no-eval',
        when: 'pre_edit',
        paths: ['**/*.rb'],
        excludePaths: ['**/spec/**', '**/test/**'],
        forbidRegex: '\\b(?:eval|instance_eval|class_eval)\\s*(?:\\(|[\'"])',
        action: 'block',
        message: 'Forbidden dynamic code evaluation (eval / instance_eval / class_eval) in Ruby.',
        failClosed: true,
      },
      'build-file',
      'Detected Ruby project (Gemfile)',
    );
    forbiddenPaths.push(
      '**/config/master.key',
      '**/config/credentials*.key',
      '**/secrets.yml',
      '**/secrets.yaml',
    );
  }

  if (activeEcosystems.has('dotnet')) {
    addRule(
      {
        id: 'scan-dotnet-no-binaryformatter',
        when: 'pre_edit',
        paths: ['**/*.cs'],
        forbidRegex: '\\bBinaryFormatter\\b',
        action: 'block',
        message:
          'BinaryFormatter is insecure and obsolete in modern .NET; use System.Text.Json instead.',
        failClosed: true,
      },
      'build-file',
      'Detected .NET project (*.csproj / *.sln)',
    );
    addRule(
      {
        id: 'scan-dotnet-no-process-start',
        when: 'pre_edit',
        paths: ['**/*.cs'],
        excludePaths: ['**/*Tests*.cs', '**/Tests/**'],
        forbidRegex: '\\bProcess\\.Start\\s*\\(',
        action: 'warn',
        message:
          'Review Process.Start() for command injection; prefer ProcessStartInfo.ArgumentList.',
        failClosed: false,
      },
      'build-file',
      'Detected .NET project (*.csproj / *.sln)',
    );
    forbiddenPaths.push('**/appsettings.Production.json', '**/appsettings.Secrets.json');
  }

  if (activeEcosystems.has('php')) {
    addRule(
      {
        id: 'scan-php-no-eval-shell',
        when: 'pre_edit',
        paths: ['**/*.php'],
        excludePaths: ['**/tests/**'],
        forbidRegex: '\\b(?:eval|shell_exec|passthru|system)\\s*\\(',
        action: 'block',
        message:
          'Forbidden dynamic code/shell execution (eval / shell_exec / passthru / system) in PHP.',
        failClosed: true,
      },
      'build-file',
      'Detected PHP project (composer.json)',
    );
  }

  if (activeEcosystems.has('dart')) {
    addRule(
      {
        id: 'scan-dart-no-print-in-lib',
        when: 'pre_edit',
        paths: ['lib/**/*.dart'],
        forbidRegex: '\\bprint\\s*\\(',
        action: 'warn',
        message:
          'Avoid raw print() in Dart/Flutter lib/ code; use debugPrint or a structured logger.',
        failClosed: false,
      },
      'build-file',
      'Detected Dart / Flutter project (pubspec.yaml)',
    );
  }

  if (activeEcosystems.has('swift')) {
    addRule(
      {
        id: 'scan-swift-no-force-try',
        when: 'pre_edit',
        paths: ['Sources/**/*.swift'],
        forbidRegex: '\\btry!\\s+',
        action: 'warn',
        message: 'Avoid force-try (`try!`) in production Swift code; propagate or handle errors.',
        failClosed: false,
      },
      'build-file',
      'Detected Swift package (Package.swift)',
    );
  }

  if (activeEcosystems.has('node')) {
    forbiddenPaths.push('**/.env.production', '**/.env.local');
  }

  const tags = [
    ...new Set([
      ...stackTags,
      ...(hasReact ? ['react'] : []),
      ...(hasVue ? ['vue'] : []),
      ...(hasSvelte ? ['svelte'] : []),
      ...(hasDb ? ['sql'] : []),
      ...(presentLayers.length >= 2 ? ['layered'] : []),
    ]),
  ].sort();

  // Recommend external community/team Skills for detected frameworks without bloating Lattice core
  const SKILL_SUGGESTION_PRIORITY = [
    'spring-boot',
    'nestjs',
    'nextjs',
    'react',
    'vue',
    'svelte',
    'go',
    'gin',
    'rust',
    'axum',
    'java',
    'kotlin',
    'csharp',
    'aspnet',
    'python',
    'flutter',
    'laravel',
    'rails',
    'swift',
    'typescript',
  ];
  const recommendedSkills: ExternalSkillSuggestion[] = [];
  for (const tag of SKILL_SUGGESTION_PRIORITY) {
    if (!tags.includes(tag)) continue;
    if (recommendedSkills.length >= 3) break;
    recommendedSkills.push({
      stack: tag,
      searchCmd: `npx skills find ${tag}`,
      installHint: `lt skill add <path-or-https-url>`,
      reason: `Detected '${tag}' stack — install external domain Skill on demand (0 core bloat)`,
    });
  }

  const pack: RulePack = {
    name: repoSlug,
    description: `Auto-scanned project rules for ${path.basename(resolvedRoot)} (${tags.join(', ') || profile.ecosystem})`,
    tags,
    forbiddenPaths: [...new Set(forbiddenPaths)],
    rules,
    recommendedSkills: [],
  };

  return {
    repoRoot: resolvedRoot,
    pack,
    profile,
    stackTags: tags,
    recommendedBuiltinPacks,
    recommendedSkills,
    evidence,
  };
}

export function saveRulePackFile(pack: RulePack, filePath: string): string {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const content = abs.endsWith('.json')
    ? JSON.stringify(pack, null, 2) + '\n'
    : YAML.stringify(pack, { lineWidth: 100 });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

export interface InstallRulePackResult {
  pack: RulePack;
  savedPath: string;
  scope: 'repo' | 'global';
  applied: { addedRules: number; addedForbiddenPaths: number } | null;
}

/**
 * Installs an external declarative Rule Pack from a local YAML/JSON file or HTTPS URL,
 * strictly validating against `RulePackSchema` before saving into `.lattice/packs/` or `~/.lattice/packs/`.
 */
export async function installExternalRulePack(
  paths: RepoPaths,
  source: string,
  opts: { global?: boolean; apply?: boolean; name?: string } = {},
): Promise<InstallRulePackResult> {
  const trimmed = source.trim();
  let raw: string;
  let isJson = false;

  if (/^https?:\/\//i.test(trimmed)) {
    const parsedUrl = new URL(trimmed);
    if (
      parsedUrl.protocol !== 'https:' &&
      parsedUrl.hostname !== '127.0.0.1' &&
      parsedUrl.hostname !== 'localhost'
    ) {
      throw new Error('Remote rule packs must use https:// (or localhost for local testing).');
    }
    const resp = await fetch(trimmed, { signal: AbortSignal.timeout(15_000) });
    if (!resp.ok) {
      throw new Error(`Failed to fetch rule pack from ${trimmed} (HTTP ${resp.status})`);
    }
    raw = await resp.text();
    isJson = parsedUrl.pathname.endsWith('.json') || raw.trim().startsWith('{');
  } else {
    const absSource = path.resolve(paths.worktreeRoot, trimmed);
    if (!fs.existsSync(absSource) || !fs.statSync(absSource).isFile()) {
      throw new Error(`Rule pack file not found: ${absSource}`);
    }
    raw = fs.readFileSync(absSource, 'utf8');
    isJson = absSource.endsWith('.json') || raw.trim().startsWith('{');
  }

  const parsed: unknown = isJson ? JSON.parse(raw) : YAML.parse(raw);
  const validated = RulePackSchema.parse(parsed);
  const finalName = (opts.name ?? validated.name)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!finalName) {
    throw new Error('Rule pack name is empty after sanitization.');
  }
  const pack: RulePack = { ...validated, name: finalName };

  const scope: 'repo' | 'global' = opts.global ? 'global' : 'repo';
  const targetDir =
    scope === 'global'
      ? path.join(getLatticeHome(), 'packs')
      : path.join(paths.latticeDir, 'packs');
  const savedPath = saveRulePackFile(pack, path.join(targetDir, `${finalName}.yaml`));

  let applied: { addedRules: number; addedForbiddenPaths: number } | null = null;
  if (opts.apply) {
    const current = loadConfig(paths);
    const merged = mergeRulePackIntoConfig(current, pack);
    saveConfig(paths, merged.config);
    applied = {
      addedRules: merged.addedRules.length,
      addedForbiddenPaths: merged.addedForbiddenPaths.length,
    };
  }

  return { pack, savedPath, scope, applied };
}
