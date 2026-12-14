import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  HarnessModeSchema,
  RoutingConfigSchema,
  type HarnessMode,
  type HarnessProfile,
  type LatticeConfig,
  type ModelFamily,
  type RelayDriverConfig,
  type RoutingConfig,
} from '../schema/index.js';
import type { RepoPaths } from './git.js';
import { getLatticeHome } from './registry.js';

const HEADLESS_CLIENTS = ['codex', 'claude', 'pi', 'gemini', 'opencode'] as const;

const CLIENT_MODEL_FAMILY: Record<string, ModelFamily> = {
  claude: 'claude',
  codex: 'openai',
  gemini: 'gemini',
  pi: 'other',
  opencode: 'other',
};

const DEFAULT_WORKER_PROFILES: Record<string, HarnessProfile> = {
  codex: 'frontier',
  claude: 'frontier',
  gemini: 'balanced',
  pi: 'balanced',
  opencode: 'balanced',
};

export interface EffectiveRoute {
  mode: HarnessMode;
  defaultWorker: string;
  l1Worker: string;
  l2Worker: string;
  reviewer?: string;
  concurrency: number;
  autoMerge: boolean;
  maxRepairRounds: number;
  workerProfiles: Record<string, HarnessProfile>;
  drivers: Record<string, RelayDriverConfig>;
  detectedHeadlessClients: string[];
  sources: {
    globalPath: string;
    globalExists: boolean;
    localPath?: string;
    localExists: boolean;
  };
}

export function getGlobalRoutingPath(): string {
  return path.join(getLatticeHome(), 'routing.yaml');
}

export function getLocalRoutingPath(paths: RepoPaths): string {
  return path.join(paths.localDir, 'routing.yaml');
}

export function loadRoutingFile(filePath: string): RoutingConfig | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = YAML.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const res = RoutingConfigSchema.safeParse(parsed);
    return res.success ? res.data : null;
  } catch {
    return null;
  }
}

export function saveRoutingFile(filePath: string, routing: Partial<RoutingConfig>): RoutingConfig {
  const normalized = RoutingConfigSchema.parse(routing);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const clean: Record<string, unknown> = { version: normalized.version };
  if (normalized.mode) clean.mode = normalized.mode;
  if (normalized.defaultWorker) clean.defaultWorker = normalized.defaultWorker;
  if (normalized.l1Worker) clean.l1Worker = normalized.l1Worker;
  if (normalized.l2Worker) clean.l2Worker = normalized.l2Worker;
  if (normalized.reviewer) clean.reviewer = normalized.reviewer;
  if (normalized.concurrency !== undefined) clean.concurrency = normalized.concurrency;
  if (normalized.autoMerge !== undefined) clean.autoMerge = normalized.autoMerge;
  if (normalized.maxRepairRounds !== undefined) clean.maxRepairRounds = normalized.maxRepairRounds;
  if (Object.keys(normalized.workerProfiles).length > 0) {
    clean.workerProfiles = normalized.workerProfiles;
  }
  if (Object.keys(normalized.drivers).length > 0) {
    clean.drivers = normalized.drivers;
  }
  fs.writeFileSync(filePath, YAML.stringify(clean, { lineWidth: 100 }), 'utf8');
  return normalized;
}

export function resetRoutingFile(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  fs.rmSync(filePath, { force: true });
  return true;
}

/**
 * Loads merged personal routing config: global (`~/.lattice/routing.yaml`) < repo-local (`.lattice/.local/routing.yaml`).
 */
export function loadRoutingConfig(paths?: RepoPaths): {
  routing: RoutingConfig;
  globalPath: string;
  globalExists: boolean;
  localPath?: string;
  localExists: boolean;
} {
  const globalPath = getGlobalRoutingPath();
  const localPath = paths ? getLocalRoutingPath(paths) : undefined;
  const globalCfg = loadRoutingFile(globalPath);
  const localCfg = localPath ? loadRoutingFile(localPath) : null;

  const merged = RoutingConfigSchema.parse({
    version: 1,
    mode: localCfg?.mode ?? globalCfg?.mode,
    defaultWorker: localCfg?.defaultWorker ?? globalCfg?.defaultWorker,
    l1Worker: localCfg?.l1Worker ?? globalCfg?.l1Worker,
    l2Worker: localCfg?.l2Worker ?? globalCfg?.l2Worker,
    reviewer: localCfg?.reviewer ?? globalCfg?.reviewer,
    concurrency: localCfg?.concurrency ?? globalCfg?.concurrency,
    autoMerge: localCfg?.autoMerge ?? globalCfg?.autoMerge,
    maxRepairRounds: localCfg?.maxRepairRounds ?? globalCfg?.maxRepairRounds,
    workerProfiles: {
      ...(globalCfg?.workerProfiles ?? {}),
      ...(localCfg?.workerProfiles ?? {}),
    },
    drivers: {
      ...(globalCfg?.drivers ?? {}),
      ...(localCfg?.drivers ?? {}),
    },
  });

  return {
    routing: merged,
    globalPath,
    globalExists: globalCfg !== null,
    localPath,
    localExists: localCfg !== null,
  };
}

function inferFamily(target: string, drivers: Record<string, RelayDriverConfig>): ModelFamily {
  const custom = drivers[target];
  if (custom) return custom.modelFamily;
  return CLIENT_MODEL_FAMILY[target] ?? 'other';
}

export interface ResolveRouteOverrides {
  target?: string;
  l1Target?: string;
  l2Target?: string;
  reviewTarget?: string;
  concurrency?: number;
  autoMerge?: boolean;
  maxRepairRounds?: number;
  localIdentityMode?: HarnessMode;
}

/**
 * Resolves the effective machine+repo execution route with zero-config auto-detection:
 * CLI overrides > repo `.lattice/.local/routing.yaml` > global `~/.lattice/routing.yaml` > detected installed CLIs.
 */
export function resolveEffectiveRoute(
  paths: RepoPaths | undefined,
  config: LatticeConfig | undefined,
  detectedClients: string[],
  overrides: ResolveRouteOverrides = {},
): EffectiveRoute {
  const loaded = loadRoutingConfig(paths);
  const r = loaded.routing;

  const detectedHeadless = detectedClients.filter((c) =>
    (HEADLESS_CLIENTS as readonly string[]).includes(c),
  );

  // Merge drivers: global routing < repo-local routing < repo lattice.yaml relay.drivers
  const drivers: Record<string, RelayDriverConfig> = {
    ...r.drivers,
    ...(config?.relay?.drivers ?? {}),
  };

  const autoDefaultWorker =
    detectedHeadless.find((c) => c === 'claude') ??
    detectedHeadless.find((c) => c === 'codex') ??
    detectedHeadless[0] ??
    'claude';

  const defaultWorker = overrides.target ?? r.defaultWorker ?? autoDefaultWorker;
  const l1Worker = overrides.l1Target ?? overrides.target ?? r.l1Worker ?? defaultWorker;
  const l2Worker = overrides.l2Target ?? overrides.target ?? r.l2Worker ?? defaultWorker;

  // Auto-pick a distinct-family installed headless client as L2 reviewer when >= 2 families exist,
  // unless explicitly opted out via `reviewer: 'none'` (`--no-reviewer` or wizard `none`).
  const rawReviewer = overrides.reviewTarget ?? r.reviewer;
  let reviewer: string | undefined;
  if (rawReviewer && rawReviewer.toLowerCase() === 'none') {
    reviewer = undefined;
  } else if (rawReviewer) {
    reviewer = rawReviewer;
  } else if (detectedHeadless.length >= 2) {
    const l2Fam = inferFamily(l2Worker, drivers);
    const distinct = detectedHeadless.find(
      (c) => c !== l2Worker && inferFamily(c, drivers) !== l2Fam,
    );
    if (distinct) reviewer = distinct;
  }

  const workerProfiles: Record<string, HarnessProfile> = {
    ...DEFAULT_WORKER_PROFILES,
  };
  for (const [name, drv] of Object.entries(drivers)) {
    if (drv.profile) workerProfiles[name] = drv.profile;
  }
  Object.assign(workerProfiles, r.workerProfiles);

  const envModeRaw = process.env.LATTICE_MODE?.trim().toLowerCase();
  const envMode =
    envModeRaw && HarnessModeSchema.safeParse(envModeRaw).success
      ? (envModeRaw as HarnessMode)
      : undefined;

  const mode: HarnessMode = envMode ?? overrides.localIdentityMode ?? r.mode ?? 'auto';

  return {
    mode,
    defaultWorker,
    l1Worker,
    l2Worker,
    reviewer,
    concurrency: overrides.concurrency ?? r.concurrency ?? 3,
    autoMerge: overrides.autoMerge ?? r.autoMerge ?? true,
    maxRepairRounds: overrides.maxRepairRounds ?? r.maxRepairRounds ?? 2,
    workerProfiles,
    drivers,
    detectedHeadlessClients: detectedHeadless,
    sources: {
      globalPath: loaded.globalPath,
      globalExists: loaded.globalExists,
      localPath: loaded.localPath,
      localExists: loaded.localExists,
    },
  };
}
