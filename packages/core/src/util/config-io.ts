import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {
  ClientTypeSchema,
  HarnessModeSchema,
  LatticeConfigSchema,
  LocalIdentitySchema,
  ModelFamilySchema,
  defaultConfig,
  type LatticeConfig,
  type LocalIdentity,
} from '../schema/index.js';
import type { RepoPaths } from './git.js';

export function loadConfig(paths: RepoPaths): LatticeConfig {
  if (!fs.existsSync(paths.configPath)) {
    return defaultConfig();
  }
  const raw = fs.readFileSync(paths.configPath, 'utf8');
  const parsed = YAML.parse(raw) ?? {};
  return LatticeConfigSchema.parse(parsed);
}

export function saveConfig(paths: RepoPaths, config: LatticeConfig): void {
  fs.mkdirSync(path.dirname(paths.configPath), { recursive: true });
  fs.writeFileSync(paths.configPath, YAML.stringify(config, { lineWidth: 100 }), 'utf8');
}

export function loadLocalIdentity(paths: RepoPaths): LocalIdentity {
  let fileData: Record<string, unknown> = {};
  if (fs.existsSync(paths.localIdentityPath)) {
    try {
      fileData = (YAML.parse(fs.readFileSync(paths.localIdentityPath, 'utf8')) ?? {}) as Record<
        string,
        unknown
      >;
    } catch {
      fileData = {};
    }
  }
  const envActor = process.env.LATTICE_ACTOR?.trim();
  const envClient = process.env.LATTICE_CLIENT?.trim();
  const envModel = process.env.LATTICE_MODEL_FAMILY?.trim();
  const envMode = process.env.LATTICE_MODE?.trim().toLowerCase();

  const fallbackActor = os.userInfo().username || 'dev';
  const merged = {
    actor: envActor || (typeof fileData.actor === 'string' && fileData.actor) || fallbackActor,
    client:
      (envClient && ClientTypeSchema.safeParse(envClient).success ? envClient : undefined) ??
      fileData.client ??
      'cli',
    modelFamily:
      (envModel && ModelFamilySchema.safeParse(envModel).success ? envModel : undefined) ??
      fileData.modelFamily ??
      'other',
    mode:
      (envMode && HarnessModeSchema.safeParse(envMode).success ? envMode : undefined) ??
      (typeof fileData.mode === 'string' && HarnessModeSchema.safeParse(fileData.mode).success
        ? fileData.mode
        : undefined),
  };
  return LocalIdentitySchema.parse(merged);
}

export function saveLocalIdentity(paths: RepoPaths, identity: LocalIdentity): void {
  fs.mkdirSync(path.dirname(paths.localIdentityPath), { recursive: true });
  fs.writeFileSync(paths.localIdentityPath, YAML.stringify(identity), 'utf8');
}
