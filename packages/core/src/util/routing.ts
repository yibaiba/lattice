import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  HarnessModeSchema,
  HarnessProfileSchema,
  ModelFamilySchema,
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

const HEADLESS_CLIENTS = ['codex', 'claude', 'pi', 'opencode'] as const;

export function commandExistsOnPath(
  bin: string,
  pathEnv: string = process.env.PATH ?? '',
): boolean {
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${bin}${ext}`);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return true;
      } catch {
        // ignore unreadable PATH entries
      }
    }
  }
  return false;
}

/**
 * Picks the best installed local runner for `--ollama` presets (`pi` > `opencode` > `ollama`),
 * falling back cleanly to `pi` when none is on PATH yet.
 */
export function detectPreferredOllamaRunner(opts?: {
  pathEnv?: string;
}): 'pi' | 'opencode' | 'ollama' {
  const pathEnv = opts?.pathEnv ?? process.env.PATH ?? '';
  if (commandExistsOnPath('pi', pathEnv)) return 'pi';
  if (commandExistsOnPath('opencode', pathEnv)) return 'opencode';
  if (commandExistsOnPath('ollama', pathEnv)) return 'ollama';
  return 'pi';
}

/**
 * Pure-FS (<2ms, zero subprocess) detection of actually executable headless agent CLIs on PATH.
 * Intentionally ignores stale config directories (~/.claude, ~/.codex) because an unlinked config
 * directory cannot be spawned by `lt wave` and would fail at runtime.
 */
export function detectInstalledHeadlessClients(opts?: {
  homeDir?: string;
  pathEnv?: string;
}): string[] {
  const pathEnv = opts?.pathEnv ?? process.env.PATH ?? '';
  const found: string[] = [];
  for (const bin of ['claude', 'codex', 'pi', 'opencode'] as const) {
    if (commandExistsOnPath(bin, pathEnv)) {
      found.push(bin);
    }
  }
  return found;
}

export interface WaveRouteReadinessOptions {
  dryRun?: boolean;
  hasExplicitTarget?: boolean;
  hasCommandOverride?: boolean;
}

/**
 * Prevents `lt wave` from blindly guessing among multiple installed CLIs (one of which may be
 * unauthenticated, out of quota, or unintended) when the user has never configured `lt route`.
 * Single-CLI machines, explicit `--target` / `--cmd-override`, dry-runs, and configured routes pass.
 */
export function validateWaveRouteReadiness(
  route: EffectiveRoute,
  opts: WaveRouteReadinessOptions = {},
): { ok: true } | { ok: false; error: string } {
  if (opts.dryRun || opts.hasExplicitTarget || opts.hasCommandOverride) {
    return { ok: true };
  }
  if (route.sources.globalExists || route.sources.localExists) {
    return { ok: true };
  }
  const hasCustomDrivers = Object.keys(route.drivers).length > 0;
  if (route.detectedHeadlessClients.length === 0 && !hasCustomDrivers) {
    return {
      ok: false,
      error:
        "No executable headless CLI (claude, codex, pi, opencode) found on PATH and no custom driver is configured. Install a supported CLI or run 'lt route add-driver <name> --ollama <model>' first.",
    };
  }
  if (route.detectedHeadlessClients.length > 1) {
    const sample = route.detectedHeadlessClients[0]!;
    return {
      ok: false,
      error: `Multiple headless CLIs detected on PATH (${route.detectedHeadlessClients.join(', ')}), but no execution route is configured yet. Run 'lt route' (or 'lt route set --worker ${sample}') once to choose which working CLI to use.`,
    };
  }
  return { ok: true };
}

export interface BuildDriverPresetOptions {
  ollamaModel?: string;
  via?: 'pi' | 'opencode' | 'ollama';
  command?: string;
  args?: string[];
  modelFamily?: ModelFamily;
  profile?: HarnessProfile;
}

/**
 * Builds a validated `RelayDriverConfig` from either a zero-YAML `--ollama <model>` preset
 * or explicit `--cmd` / `--arg` flags.
 */
export function buildPresetDriver(opts: BuildDriverPresetOptions): RelayDriverConfig {
  if (opts.ollamaModel) {
    const model = opts.ollamaModel.trim();
    if (!model)
      throw new Error('--ollama requires a non-empty model name (e.g. qwen2.5-coder:14b)');
    const via = opts.via ?? 'pi';
    const profile: HarnessProfile = opts.profile ?? 'guided';
    const modelFamily: ModelFamily = opts.modelFamily ?? 'other';
    if (via === 'ollama') {
      return {
        command: 'ollama',
        args: ['run', model, '{{prompt}}'],
        modelFamily,
        profile,
      };
    }
    if (via === 'opencode') {
      return {
        command: 'opencode',
        args: ['run', '-m', `ollama/${model}`, '{{prompt}}'],
        modelFamily,
        profile,
      };
    }
    return {
      command: 'pi',
      args: ['--model', `ollama/${model}`, '-p', '{{prompt}}'],
      modelFamily,
      profile,
    };
  }

  const command = opts.command?.trim();
  if (!command) {
    throw new Error('Specify either --ollama <model> (e.g. qwen2.5-coder:14b) or --cmd <binary>.');
  }
  const modelFamily = ModelFamilySchema.parse(opts.modelFamily ?? 'other');
  const profile = opts.profile ? HarnessProfileSchema.parse(opts.profile) : undefined;
  return {
    command,
    args: opts.args ?? [],
    modelFamily,
    ...(profile ? { profile } : {}),
  };
}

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
