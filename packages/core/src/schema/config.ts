import { z } from 'zod';

export const SyncModeSchema = z.enum(['git', 'local']).default('git');
export type SyncMode = z.infer<typeof SyncModeSchema>;

export const RigorSchema = z.enum(['L0', 'L1', 'L2']);
export type Rigor = z.infer<typeof RigorSchema>;

export const SeverityActionSchema = z.enum(['block', 'warn', 'off']);
export type SeverityAction = z.infer<typeof SeverityActionSchema>;

export const GateCommandSchema = z.object({
  name: z.string().min(1),
  cmd: z.string().min(1),
  timeoutSec: z.number().int().positive().default(120),
  requiredFor: z.array(RigorSchema).default(['L1', 'L2']),
});
export type GateCommand = z.infer<typeof GateCommandSchema>;

export const CustomRuleSchema = z.object({
  id: z.string().min(1),
  when: z.enum(['pre_edit', 'post_edit', 'pre_bash']),
  paths: z.array(z.string()).optional(),
  excludePaths: z.array(z.string()).optional(),
  forbidRegex: z.string().optional(),
  commandRegex: z.string().optional(),
  requireLock: z.string().optional(),
  action: z.enum(['block', 'warn', 'remind']).default('block'),
  message: z.string().min(1),
  failClosed: z.boolean().default(false),
});
export type CustomRule = z.infer<typeof CustomRuleSchema>;

export const ResourceDefSchema = z.object({
  name: z.string().min(1),
  defaultTtlSec: z.number().int().positive().default(600),
  commandPattern: z.string().optional(),
});
export type ResourceDef = z.infer<typeof ResourceDefSchema>;

export const AntiLazinessConfigSchema = z
  .object({
    stubs: SeverityActionSchema.default('block'),
    todoInEdit: SeverityActionSchema.default('warn'),
    todoInGate: SeverityActionSchema.default('block'),
    suppressions: SeverityActionSchema.default('block'),
    fakeTests: SeverityActionSchema.default('block'),
    emptyCatch: SeverityActionSchema.default('warn'),
    excludeGlobs: z.array(z.string()).default(['**/fixtures/**', '**/*.fixture.*']),
  })
  .default({});

export const BudgetConfigSchema = z
  .object({
    maxToolCallsPerTask: z.number().int().positive().default(200),
    maxConsecutiveSameError: z.number().int().positive().default(2),
    maxStopRetries: z.number().int().positive().default(3),
    maxSessionInjectBytes: z.number().int().positive().default(1600),
    maxVaccineInjectBytes: z.number().int().positive().default(800),
    defaultClaimTtlSec: z.number().int().positive().default(1800),
    taskScopeFileThreshold: z.number().int().min(0).default(3),
    taskScopeLineThreshold: z.number().int().min(0).default(120),
    enforceTaskScope: z.boolean().default(true),
  })
  .default({});

export const MemoryEmbeddingConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    provider: z.enum(['ollama', 'openai-compat']).default('ollama'),
    endpoint: z.string().default('http://127.0.0.1:11434/api/embeddings'),
    model: z.string().default('nomic-embed-text'),
    apiKeyEnv: z.string().optional(),
    timeoutMs: z.number().int().positive().default(3000),
  })
  .default({});
export type MemoryEmbeddingConfig = z.infer<typeof MemoryEmbeddingConfigSchema>;

export const MemoryConfigSchema = z
  .object({
    aliases: z.record(z.string(), z.array(z.string())).default({}),
    embedding: MemoryEmbeddingConfigSchema,
    dreamCommand: z.string().optional(),
  })
  .default({});

export const HarnessProfileSchema = z.enum(['frontier', 'balanced', 'guided']);
export type HarnessProfile = z.infer<typeof HarnessProfileSchema>;

export const HarnessModeSchema = z.enum(['auto', 'quiet', 'strict']);
export type HarnessMode = z.infer<typeof HarnessModeSchema>;

export const RelayDriverConfigSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  modelFamily: z.enum(['claude', 'openai', 'gemini', 'other']).default('other'),
  profile: HarnessProfileSchema.optional(),
});
export type RelayDriverConfig = z.infer<typeof RelayDriverConfigSchema>;

export const RelayConfigSchema = z
  .object({
    drivers: z.record(z.string(), RelayDriverConfigSchema).default({}),
  })
  .default({});

export const LatticeConfigSchema = z.object({
  version: z.number().int().positive().default(1),
  syncMode: SyncModeSchema,
  defaultRigor: RigorSchema.default('L1'),
  maxRejectRounds: z.number().int().positive().default(3),
  requireIndependentVerify: z.boolean().optional(),
  requireDistinctReviewer: z.boolean().default(true),
  requireDistinctModelFamily: z.boolean().default(false),
  worktreeDir: z.string().default('.lattice/.local/worktrees'),
  worktreeSetup: z.array(z.string()).default([]),
  gates: z
    .object({
      commands: z.array(GateCommandSchema).default([]),
      forbiddenPaths: z
        .array(z.string())
        .default([
          '**/.env',
          '**/.env.*',
          '!**/.env.example',
          '**/.secrets/**',
          '**/__arch_probe__*',
        ]),
      secretScan: z.boolean().default(true),
      requireCleanTree: z.boolean().default(true),
      requireTddProofForL2: z.boolean().default(false),
      warnDownstreamCallers: z.boolean().default(true),
      antiLaziness: AntiLazinessConfigSchema,
    })
    .default({}),
  resources: z.array(ResourceDefSchema).default([]),
  rules: z.array(CustomRuleSchema).default([]),
  packs: z.array(z.string()).default([]),
  adaptiveHarness: z
    .record(
      z.string(),
      z.object({
        extraGroundReminder: z.boolean().optional(),
        mutateOnGate: z.boolean().optional(),
        compactInject: z.boolean().optional(),
      }),
    )
    .default({}),
  memory: MemoryConfigSchema,
  relay: RelayConfigSchema,
  budget: BudgetConfigSchema,
});
export type LatticeConfig = z.infer<typeof LatticeConfigSchema>;

export const ClientTypeSchema = z.enum([
  'claude',
  'gemini',
  'codex',
  'cursor',
  'opencode',
  'antigravity',
  'pi',
  'cli',
]);
export type ClientType = z.infer<typeof ClientTypeSchema>;

export const ModelFamilySchema = z.enum(['claude', 'openai', 'gemini', 'other']);
export type ModelFamily = z.infer<typeof ModelFamilySchema>;

export const LocalIdentitySchema = z.object({
  actor: z.string().min(1).default('dev'),
  client: ClientTypeSchema.default('cli'),
  modelFamily: ModelFamilySchema.default('other'),
  mode: HarnessModeSchema.optional(),
});
export type LocalIdentity = z.infer<typeof LocalIdentitySchema>;

export const RoutingConfigSchema = z.object({
  version: z.number().int().positive().default(1),
  mode: HarnessModeSchema.optional(),
  defaultWorker: z.string().min(1).optional(),
  l1Worker: z.string().min(1).optional(),
  l2Worker: z.string().min(1).optional(),
  reviewer: z.string().min(1).optional(),
  concurrency: z.number().int().positive().optional(),
  autoMerge: z.boolean().optional(),
  maxRepairRounds: z.number().int().min(0).optional(),
  workerProfiles: z.record(z.string(), HarnessProfileSchema).default({}),
  drivers: z.record(z.string(), RelayDriverConfigSchema).default({}),
});
export type RoutingConfig = z.infer<typeof RoutingConfigSchema>;

export function defaultConfig(overrides: Partial<LatticeConfig> = {}): LatticeConfig {
  return LatticeConfigSchema.parse(overrides);
}
