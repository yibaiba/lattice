import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LessonRecordSchema, type LessonRecord } from '../schema/index.js';
import { nowIso } from './id.js';

export interface RegisteredRepo {
  path: string;
  name: string;
  lastSeenAt: string;
}

export interface GlobalRegistry {
  version: number;
  repos: RegisteredRepo[];
}

export function getLatticeHome(): string {
  return process.env.LATTICE_HOME || path.join(os.homedir(), '.lattice');
}

export function getRegistryPath(): string {
  return path.join(getLatticeHome(), 'registry.json');
}

export function getGlobalLessonsPath(): string {
  return path.join(getLatticeHome(), 'lessons.jsonl');
}

function isInsideTmpDir(targetPath: string): boolean {
  const tmpRoots = [os.tmpdir(), fs.existsSync(os.tmpdir()) ? fs.realpathSync(os.tmpdir()) : '']
    .filter(Boolean)
    .map((p) => (p.endsWith(path.sep) ? p : `${p}${path.sep}`));
  return tmpRoots.some((root) => targetPath.startsWith(root));
}

function writeRegistryAtomic(registry: GlobalRegistry): void {
  const p = getRegistryPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(registry, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
}

export function readRegistry(): GlobalRegistry {
  const p = getRegistryPath();
  if (!fs.existsSync(p)) return { version: 1, repos: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<GlobalRegistry>;
    const rawRepos = Array.isArray(parsed.repos) ? parsed.repos : [];
    const seen = new Set<string>();
    const liveRepos: RegisteredRepo[] = [];
    for (const r of rawRepos) {
      if (!r || typeof r.path !== 'string' || !r.path.trim()) continue;
      if (seen.has(r.path)) continue;
      if (!fs.existsSync(r.path) || !fs.existsSync(path.join(r.path, '.lattice'))) continue;
      seen.add(r.path);
      liveRepos.push(r);
    }
    const registry: GlobalRegistry = {
      version: parsed.version ?? 1,
      repos: liveRepos,
    };
    if (liveRepos.length !== rawRepos.length) {
      try {
        writeRegistryAtomic(registry);
      } catch {
        // Non-fatal on read-only environments
      }
    }
    return registry;
  } catch {
    return { version: 1, repos: [] };
  }
}

export function registerRepo(repoRoot: string): void {
  const normalized = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  // Never pollute the user's real ~/.lattice/registry.json with ephemeral OS temp test repos
  if (!process.env.LATTICE_HOME && isInsideTmpDir(normalized)) {
    return;
  }
  const home = getLatticeHome();
  fs.mkdirSync(home, { recursive: true });
  const registry = readRegistry();
  const name = path.basename(normalized);
  const existing = registry.repos.find((r) => r.path === normalized);
  if (existing) {
    existing.lastSeenAt = nowIso();
    existing.name = name;
  } else {
    registry.repos.push({ path: normalized, name, lastSeenAt: nowIso() });
  }
  writeRegistryAtomic(registry);
}

export function unregisterRepo(repoRoot: string): void {
  const registry = readRegistry();
  const normalized = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  registry.repos = registry.repos.filter((r) => r.path !== normalized);
  fs.mkdirSync(getLatticeHome(), { recursive: true });
  fs.writeFileSync(getRegistryPath(), JSON.stringify(registry, null, 2) + '\n', 'utf8');
}

export function readGlobalLessons(): LessonRecord[] {
  const p = getGlobalLessonsPath();
  if (!fs.existsSync(p)) return [];
  const results: LessonRecord[] = [];
  const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const parsed = LessonRecordSchema.safeParse(JSON.parse(line));
      if (parsed.success && !parsed.data.supersededBy) {
        results.push(parsed.data);
      }
    } catch {
      // Ignore malformed lines
    }
  }
  return results;
}

export function appendGlobalLesson(lesson: LessonRecord): void {
  const home = getLatticeHome();
  fs.mkdirSync(home, { recursive: true });
  fs.appendFileSync(
    getGlobalLessonsPath(),
    JSON.stringify({ ...lesson, scope: 'global' }) + '\n',
    'utf8',
  );
}
