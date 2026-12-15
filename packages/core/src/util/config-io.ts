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

// The standalone hook bundle knows the exact YAML emitted for stock configurations.
// Edited documents always use the ordinary YAML parser and schema.
declare const __LATTICE_DEFAULT_YAML__: { git: string; local: string } | undefined;

function documentReader() {
  let previous: { raw: string; parsed: unknown } | undefined;
  return (raw: string) => {
    if (previous?.raw === raw) return previous.parsed;
    const parsed: unknown = YAML.parse(raw);
    previous = { raw, parsed };
    return parsed;
  };
}
const readProject = documentReader();
const readIdentity = documentReader();

export function loadConfig(paths: RepoPaths): LatticeConfig {
  if (!fs.existsSync(paths.configPath)) {
    return defaultConfig();
  }
  const raw = fs.readFileSync(paths.configPath, 'utf8');
  if (typeof __LATTICE_DEFAULT_YAML__ !== 'undefined') {
    if (raw === __LATTICE_DEFAULT_YAML__.git) return defaultConfig({ syncMode: 'git' });
    if (raw === __LATTICE_DEFAULT_YAML__.local) return defaultConfig({ syncMode: 'local' });
  }
  const parsed = readProject(raw) ?? {};
  return LatticeConfigSchema.parse(parsed);
}

export function saveConfig(paths: RepoPaths, config: LatticeConfig): void {
  fs.mkdirSync(path.dirname(paths.configPath), { recursive: true });
  fs.writeFileSync(paths.configPath, YAML.stringify(config, { lineWidth: 100 }), 'utf8');
}

// Only the simple string fields written by saveLocalIdentity. Quoted scalars,
// comments, aliases and non-string YAML values require the complete parser.
const plainIdentity =
  /^actor: ([a-zA-Z_][a-zA-Z0-9_.-]*)\nclient: ([a-z]+)\nmodelFamily: ([a-z]+)\n(?:mode: ([a-z]+)\n)?$/;
function identityFields(raw: string): Record<string, unknown> {
  const match = plainIdentity.exec(raw);
  if (match && !match.slice(1).some((value) => value && /^(?:true|false|null)$/i.test(value))) {
    return { actor: match[1], client: match[2], modelFamily: match[3], mode: match[4] };
  }
  return (readIdentity(raw) ?? {}) as Record<string, unknown>;
}

export function loadLocalIdentity(paths: RepoPaths): LocalIdentity {
  let fileData: Record<string, unknown> = {};
  if (fs.existsSync(paths.localIdentityPath)) {
    try {
      fileData = identityFields(fs.readFileSync(paths.localIdentityPath, 'utf8'));
    } catch {
      fileData = {};
    }
  }
  const envActor = process.env.LATTICE_ACTOR?.trim();
  const envClient = process.env.LATTICE_CLIENT?.trim();
  const envModel = process.env.LATTICE_MODEL_FAMILY?.trim();
  const envMode = process.env.LATTICE_MODE?.trim().toLowerCase();

  const merged = {
    actor:
      envActor ||
      (typeof fileData.actor === 'string' && fileData.actor) ||
      os.userInfo().username ||
      'dev',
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
