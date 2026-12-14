import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LatticeConfig, LessonRecord } from '../schema/index.js';
import { getLatticeHome, nowIso, shortId, type RepoPaths } from '../util/index.js';
import { saveLesson } from './engine.js';

export interface BrainLessonEntry {
  id: string;
  topicKey?: string;
  stackTags: string[];
  pathGlobs: string[];
  trigger: string;
  rule: string;
  fixPattern: string;
  sourceRepo: string;
  hitCount: number;
  createdAt: string;
}

export interface InoculateResult {
  detectedStacks: string[];
  matched: BrainLessonEntry[];
  inoculatedCount: number;
  dryRun: boolean;
}

const BRAIN_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS brain_lessons (
  id TEXT PRIMARY KEY,
  topic_key TEXT,
  stack_tags_json TEXT NOT NULL DEFAULT '[]',
  path_globs_json TEXT NOT NULL DEFAULT '["**/*"]',
  trigger_text TEXT NOT NULL,
  rule_text TEXT NOT NULL,
  fix_pattern TEXT NOT NULL DEFAULT '',
  source_repo TEXT NOT NULL DEFAULT '',
  hit_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS brain_fts USING fts5(
  id UNINDEXED,
  stack_tags,
  trigger_text,
  rule_text,
  fix_pattern
);
`;

export function getGlobalBrainPath(): string {
  return path.join(getLatticeHome(), 'brain.sqlite');
}

function openGlobalBrainDb(): DatabaseSync {
  const brainPath = getGlobalBrainPath();
  fs.mkdirSync(path.dirname(brainPath), { recursive: true });
  const db = new DatabaseSync(brainPath);
  db.exec(BRAIN_DDL);
  return db;
}

/**
 * Fast zero-dependency tech-stack tag detector used to match cross-repo Global Craft Brain vaccines.
 */
export function detectStackTags(repoRoot: string): string[] {
  const tags = new Set<string>();

  const pkgPath = path.join(repoRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    tags.add('node');
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        type?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      if (pkg.type === 'module') tags.add('esm');
      const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
      const has = (name: string) =>
        Object.keys(allDeps).some(
          (k) => k === name || k.startsWith(`${name}/`) || k.includes(name),
        );
      if (has('typescript') || fs.existsSync(path.join(repoRoot, 'tsconfig.json'))) {
        tags.add('typescript');
      }
      if (has('@nestjs/core') || has('@nestjs/common')) tags.add('nestjs');
      if (has('react')) tags.add('react');
      if (has('vite')) tags.add('vite');
      if (has('next')) tags.add('nextjs');
      if (has('vitest')) tags.add('vitest');
      if (has('jest')) tags.add('jest');
      if (has('playwright') || has('@playwright/test')) tags.add('playwright');
      if (has('drizzle-orm')) tags.add('drizzle');
      if (has('prisma')) tags.add('prisma');
    } catch {
      // Ignore malformed package.json
    }
  }

  if (
    fs.existsSync(path.join(repoRoot, 'pnpm-lock.yaml')) ||
    fs.existsSync(path.join(repoRoot, 'pnpm-workspace.yaml'))
  ) {
    tags.add('pnpm');
  }
  if (
    fs.existsSync(path.join(repoRoot, 'pyproject.toml')) ||
    fs.existsSync(path.join(repoRoot, 'requirements.txt'))
  ) {
    tags.add('python');
  }
  if (fs.existsSync(path.join(repoRoot, 'go.mod'))) {
    tags.add('go');
    try {
      const gomod = fs.readFileSync(path.join(repoRoot, 'go.mod'), 'utf8');
      if (/github\.com\/gin-gonic\/gin/i.test(gomod)) tags.add('gin');
      if (/github\.com\/gofiber\/fiber/i.test(gomod)) tags.add('fiber');
      if (/github\.com\/labstack\/echo/i.test(gomod)) tags.add('echo');
    } catch {
      // ignore
    }
  }
  if (fs.existsSync(path.join(repoRoot, 'Cargo.toml'))) {
    tags.add('rust');
    try {
      const cargo = fs.readFileSync(path.join(repoRoot, 'Cargo.toml'), 'utf8');
      if (/\baxum\b/i.test(cargo)) tags.add('axum');
      if (/\bactix-web\b/i.test(cargo)) tags.add('actix');
      if (/\btokio\b/i.test(cargo)) tags.add('tokio');
    } catch {
      // ignore
    }
  }

  // Java / Kotlin (Maven & Gradle + Spring Boot)
  const pomPath = path.join(repoRoot, 'pom.xml');
  const gradlePath = ['build.gradle.kts', 'build.gradle']
    .map((f) => path.join(repoRoot, f))
    .find((p) => fs.existsSync(p));
  if (fs.existsSync(pomPath) || gradlePath) {
    tags.add('java');
    if (fs.existsSync(pomPath)) tags.add('maven');
    if (gradlePath) tags.add('gradle');
    try {
      const buildText =
        (fs.existsSync(pomPath) ? fs.readFileSync(pomPath, 'utf8') : '') +
        (gradlePath ? fs.readFileSync(gradlePath, 'utf8') : '');
      if (/spring-boot/i.test(buildText)) tags.add('spring-boot');
      if (/kotlin/i.test(buildText) || gradlePath?.endsWith('.kts')) tags.add('kotlin');
      if (/mybatis/i.test(buildText)) tags.add('mybatis');
    } catch {
      // ignore
    }
  }

  // C# / .NET
  try {
    const rootEntries = fs.readdirSync(repoRoot);
    const csproj = rootEntries.find((f) => f.endsWith('.csproj'));
    if (csproj || rootEntries.some((f) => f.endsWith('.sln'))) {
      tags.add('csharp');
      tags.add('dotnet');
      if (csproj) {
        const xml = fs.readFileSync(path.join(repoRoot, csproj), 'utf8');
        if (/Microsoft\.NET\.Sdk\.Web|AspNetCore/i.test(xml)) tags.add('aspnet');
      }
    }
  } catch {
    // ignore
  }

  // PHP / Ruby / Dart-Flutter / Swift
  const composerPath = path.join(repoRoot, 'composer.json');
  if (fs.existsSync(composerPath)) {
    tags.add('php');
    try {
      const comp = fs.readFileSync(composerPath, 'utf8');
      if (/laravel\/framework/i.test(comp)) tags.add('laravel');
      if (/symfony\//i.test(comp)) tags.add('symfony');
    } catch {
      // ignore
    }
  }
  const gemfilePath = path.join(repoRoot, 'Gemfile');
  if (fs.existsSync(gemfilePath)) {
    tags.add('ruby');
    try {
      if (/\brails\b/i.test(fs.readFileSync(gemfilePath, 'utf8'))) tags.add('rails');
    } catch {
      // ignore
    }
  }
  const pubspecPath = path.join(repoRoot, 'pubspec.yaml');
  if (fs.existsSync(pubspecPath)) {
    tags.add('dart');
    try {
      if (/\bflutter\s*:/i.test(fs.readFileSync(pubspecPath, 'utf8'))) tags.add('flutter');
    } catch {
      // ignore
    }
  }
  if (fs.existsSync(path.join(repoRoot, 'Package.swift'))) tags.add('swift');

  return [...tags].sort();
}

export function saveLessonToGlobalBrain(opts: {
  id?: string;
  topicKey?: string;
  stackTags: string[];
  pathGlobs?: string[];
  trigger: string;
  rule: string;
  fixPattern?: string;
  sourceRepo?: string;
  hitCount?: number;
}): BrainLessonEntry {
  const brainDb = openGlobalBrainDb();
  try {
    const id = opts.id ?? shortId('brn');
    const tags = [...new Set(opts.stackTags.map((t) => t.trim().toLowerCase()).filter(Boolean))];
    const globs = opts.pathGlobs && opts.pathGlobs.length > 0 ? opts.pathGlobs : ['**/*'];
    const createdAt = nowIso();

    if (opts.topicKey) {
      const existing = brainDb
        .prepare('SELECT id FROM brain_lessons WHERE topic_key = ?')
        .get(opts.topicKey) as { id: string } | undefined;
      if (existing) {
        brainDb.prepare('DELETE FROM brain_lessons WHERE id = ?').run(existing.id);
        brainDb.prepare('DELETE FROM brain_fts WHERE id = ?').run(existing.id);
      }
    }

    brainDb
      .prepare(
        `INSERT OR REPLACE INTO brain_lessons(
          id, topic_key, stack_tags_json, path_globs_json, trigger_text,
          rule_text, fix_pattern, source_repo, hit_count, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        opts.topicKey ?? null,
        JSON.stringify(tags),
        JSON.stringify(globs),
        opts.trigger,
        opts.rule,
        opts.fixPattern ?? '',
        opts.sourceRepo ?? '',
        opts.hitCount ?? 0,
        createdAt,
      );

    brainDb.prepare('DELETE FROM brain_fts WHERE id = ?').run(id);
    brainDb
      .prepare(
        'INSERT INTO brain_fts(id, stack_tags, trigger_text, rule_text, fix_pattern) VALUES (?, ?, ?, ?, ?)',
      )
      .run(id, tags.join(' '), opts.trigger, opts.rule, opts.fixPattern ?? '');

    return {
      id,
      topicKey: opts.topicKey,
      stackTags: tags,
      pathGlobs: globs,
      trigger: opts.trigger,
      rule: opts.rule,
      fixPattern: opts.fixPattern ?? '',
      sourceRepo: opts.sourceRepo ?? '',
      hitCount: opts.hitCount ?? 0,
      createdAt,
    };
  } finally {
    brainDb.close();
  }
}

export function listGlobalBrainLessons(stackFilter?: string[]): BrainLessonEntry[] {
  if (!fs.existsSync(getGlobalBrainPath())) return [];
  const brainDb = openGlobalBrainDb();
  try {
    const rows = brainDb
      .prepare('SELECT * FROM brain_lessons ORDER BY hit_count DESC, created_at DESC LIMIT 200')
      .all() as Array<Record<string, unknown>>;
    const filterSet =
      stackFilter && stackFilter.length > 0
        ? new Set(stackFilter.map((s) => s.toLowerCase()))
        : null;

    const results: BrainLessonEntry[] = [];
    for (const r of rows) {
      const stackTags = JSON.parse(String(r.stack_tags_json ?? '[]')) as string[];
      if (filterSet && !stackTags.some((t) => filterSet.has(t.toLowerCase()))) {
        continue;
      }
      results.push({
        id: String(r.id),
        topicKey: r.topic_key ? String(r.topic_key) : undefined,
        stackTags,
        pathGlobs: JSON.parse(String(r.path_globs_json ?? '["**/*"]')) as string[],
        trigger: String(r.trigger_text),
        rule: String(r.rule_text),
        fixPattern: String(r.fix_pattern ?? ''),
        sourceRepo: String(r.source_repo ?? ''),
        hitCount: Number(r.hit_count ?? 0),
        createdAt: String(r.created_at),
      });
    }
    return results;
  } finally {
    brainDb.close();
  }
}

/**
 * Stack-matched Auto-Inoculation:
 * Detects the current repository's technology stack and imports matching Pitfall Vaccines
 * from `~/.lattice/brain.sqlite` (skipping duplicates already present in the repository).
 */
export function inoculateRepoFromBrain(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: { stackTags?: string[]; actor: string; dryRun?: boolean },
): InoculateResult {
  const detectedStacks =
    opts.stackTags && opts.stackTags.length > 0
      ? opts.stackTags.map((s) => s.toLowerCase())
      : detectStackTags(paths.worktreeRoot);

  const candidates = listGlobalBrainLessons(detectedStacks);
  if (candidates.length === 0) {
    return { detectedStacks, matched: [], inoculatedCount: 0, dryRun: Boolean(opts.dryRun) };
  }

  const existingRows = db
    .prepare('SELECT topic_key, rule_text FROM lessons WHERE superseded_by IS NULL')
    .all() as Array<{ topic_key: string | null; rule_text: string }>;
  const existingTopics = new Set(existingRows.map((r) => r.topic_key).filter(Boolean));
  const existingRules = new Set(existingRows.map((r) => r.rule_text.trim().toLowerCase()));

  const fresh = candidates.filter(
    (c) =>
      (!c.topicKey || !existingTopics.has(c.topicKey)) &&
      !existingRules.has(c.rule.trim().toLowerCase()),
  );

  let inoculatedCount = 0;
  if (!opts.dryRun) {
    for (const c of fresh) {
      saveLesson(db, paths, config, {
        actor: opts.actor,
        topicKey: c.topicKey ?? `brain:${c.id}`,
        pathGlobs: c.pathGlobs,
        trigger: `${c.trigger} [inoculated:${c.stackTags.join(',')}]`,
        rule: c.rule,
        fixPattern: c.fixPattern,
        scope: 'repo',
      });
      inoculatedCount += 1;
    }
  }

  return {
    detectedStacks,
    matched: fresh,
    inoculatedCount,
    dryRun: Boolean(opts.dryRun),
  };
}

/**
 * Convenience helper to export a local repo LessonRecord into the Global Craft Brain with stack tags.
 */
export function promoteLessonToBrain(
  lesson: LessonRecord,
  repoRoot: string,
  extraTags: string[] = [],
): BrainLessonEntry {
  const tags = [...new Set([...detectStackTags(repoRoot), ...extraTags])];
  return saveLessonToGlobalBrain({
    topicKey: lesson.topicKey ?? `lesson:${lesson.id}`,
    stackTags: tags.length > 0 ? tags : ['general'],
    pathGlobs: lesson.pathGlobs,
    trigger: lesson.trigger,
    rule: lesson.rule,
    fixPattern: lesson.fixPattern,
    sourceRepo: path.basename(repoRoot),
    hitCount: lesson.hitCount,
  });
}
