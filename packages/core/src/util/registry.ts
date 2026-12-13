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

export function readRegistry(): GlobalRegistry {
  const p = getRegistryPath();
  if (!fs.existsSync(p)) return { version: 1, repos: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<GlobalRegistry>;
    return {
      version: parsed.version ?? 1,
      repos: Array.isArray(parsed.repos) ? parsed.repos : [],
    };
  } catch {
    return { version: 1, repos: [] };
  }
}

export function registerRepo(repoRoot: string): void {
  const home = getLatticeHome();
  fs.mkdirSync(home, { recursive: true });
  const registry = readRegistry();
  const normalized = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const name = path.basename(normalized);
  const existing = registry.repos.find((r) => r.path === normalized);
  if (existing) {
    existing.lastSeenAt = nowIso();
    existing.name = name;
  } else {
    registry.repos.push({ path: normalized, name, lastSeenAt: nowIso() });
  }
  const tmp = `${getRegistryPath()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(registry, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, getRegistryPath());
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
