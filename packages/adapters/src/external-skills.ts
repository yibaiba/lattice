import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from '@lattice/core';
import type { AdapterTarget } from './installer.js';

const BUILTIN_LATTICE_SKILLS = new Set(['lattice-spec', 'lattice-dev', 'lattice-audit']);

export interface InstalledSkillInfo {
  name: string;
  description: string;
  builtin: boolean;
  locations: string[];
}

export interface InstallSkillResult {
  name: string;
  description: string;
  source: string;
  installedPaths: string[];
}

export interface RemoveSkillResult {
  name: string;
  removedPaths: string[];
}

function sanitizeSkillName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('..')) {
    throw new Error(`Invalid skill name: '${raw}'`);
  }
  return cleaned;
}

function parseSkillMarkdown(
  raw: string,
  fallbackName?: string,
): { name: string; description: string; content: string } {
  const { data, body } = parseFrontmatter<Record<string, unknown>>(raw);
  const rawName = typeof data.name === 'string' && data.name.trim() ? data.name : fallbackName;
  if (!rawName) {
    throw new Error('SKILL.md frontmatter is missing required `name:` field (or pass --name).');
  }
  const description =
    typeof data.description === 'string' && data.description.trim() ? data.description.trim() : '';
  if (!description) {
    throw new Error('SKILL.md frontmatter is missing required `description:` field.');
  }
  if (!body.trim()) {
    throw new Error('SKILL.md body is empty.');
  }
  return {
    name: sanitizeSkillName(rawName),
    description,
    content: raw.endsWith('\n') ? raw : `${raw}\n`,
  };
}

function resolveClientSkillRoots(repoRoot: string, targets?: AdapterTarget[]): string[] {
  const roots = new Set<string>();
  // Standard portable cross-agent skill root (Antigravity, Codex, Cursor, OpenCode, etc.)
  roots.add(path.join(repoRoot, '.agents', 'skills'));

  const targetSet = targets && targets.length > 0 ? new Set(targets) : null;
  if (
    (targetSet ? targetSet.has('claude') : false) ||
    fs.existsSync(path.join(repoRoot, '.claude'))
  ) {
    roots.add(path.join(repoRoot, '.claude', 'skills'));
  }
  if (
    (targetSet ? targetSet.has('antigravity') : false) ||
    fs.existsSync(path.join(repoRoot, '.agents', 'plugins', 'lattice'))
  ) {
    roots.add(path.join(repoRoot, '.agents', 'plugins', 'lattice', 'skills'));
  }
  if ((targetSet ? targetSet.has('pi') : false) || fs.existsSync(path.join(repoRoot, '.pi'))) {
    roots.add(path.join(repoRoot, '.pi', 'skills'));
  }

  return [...roots];
}

function copyDirShallowSafe(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.git') || entry.name === 'node_modules') continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirShallowSafe(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

export function listInstalledSkills(repoRoot: string): InstalledSkillInfo[] {
  const roots = [
    path.join(repoRoot, '.agents', 'skills'),
    path.join(repoRoot, '.claude', 'skills'),
    path.join(repoRoot, '.agents', 'plugins', 'lattice', 'skills'),
    path.join(repoRoot, '.pi', 'skills'),
  ];
  const byName = new Map<string, InstalledSkillInfo>();

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(root, entry.name, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      const relLoc = path.relative(repoRoot, skillFile).replace(/\\/g, '/');
      const existing = byName.get(entry.name);
      if (existing) {
        if (!existing.locations.includes(relLoc)) existing.locations.push(relLoc);
        continue;
      }
      let description = '';
      try {
        const parsed = parseFrontmatter<Record<string, unknown>>(
          fs.readFileSync(skillFile, 'utf8'),
        );
        description = typeof parsed.data.description === 'string' ? parsed.data.description : '';
      } catch {
        // ignore malformed frontmatter
      }
      byName.set(entry.name, {
        name: entry.name,
        description,
        builtin: BUILTIN_LATTICE_SKILLS.has(entry.name),
        locations: [relLoc],
      });
    }
  }

  return [...byName.values()].sort(
    (a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name),
  );
}

/**
 * Installs an external portable Agent Skill (`SKILL.md` file, skill directory, or HTTPS raw URL)
 * across all active client skill directories in the repository without bloating Lattice core.
 */
export async function installExternalSkill(
  repoRoot: string,
  source: string,
  opts: { name?: string; targets?: AdapterTarget[] } = {},
): Promise<InstallSkillResult> {
  const trimmed = source.trim();
  let raw: string;
  let localDirSource: string | null = null;
  let inferredName: string | undefined;

  if (/^https?:\/\//i.test(trimmed)) {
    const parsedUrl = new URL(trimmed);
    if (
      parsedUrl.protocol !== 'https:' &&
      parsedUrl.hostname !== '127.0.0.1' &&
      parsedUrl.hostname !== 'localhost'
    ) {
      throw new Error('Remote skills must use https:// (or localhost for local testing).');
    }
    const resp = await fetch(trimmed, { signal: AbortSignal.timeout(15_000) });
    if (!resp.ok) {
      throw new Error(`Failed to fetch skill from ${trimmed} (HTTP ${resp.status})`);
    }
    raw = await resp.text();
  } else {
    const abs = path.resolve(repoRoot, trimmed);
    if (!fs.existsSync(abs)) {
      throw new Error(`Skill source not found: ${abs}`);
    }
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      const skillMd = path.join(abs, 'SKILL.md');
      if (!fs.existsSync(skillMd)) {
        throw new Error(`Directory '${abs}' does not contain a SKILL.md file.`);
      }
      raw = fs.readFileSync(skillMd, 'utf8');
      localDirSource = abs;
      inferredName = path.basename(abs);
    } else {
      raw = fs.readFileSync(abs, 'utf8');
      const parentName = path.basename(path.dirname(abs));
      if (path.basename(abs).toUpperCase() === 'SKILL.MD' && parentName) {
        inferredName = parentName;
      }
    }
  }

  const parsed = parseSkillMarkdown(raw, opts.name ?? inferredName);
  const finalName = opts.name ? sanitizeSkillName(opts.name) : parsed.name;
  if (BUILTIN_LATTICE_SKILLS.has(finalName)) {
    throw new Error(
      `Skill name '${finalName}' is reserved for a built-in Lattice skill. Pass --name <custom> to install alongside it.`,
    );
  }

  const skillRoots = resolveClientSkillRoots(repoRoot, opts.targets);
  const installedPaths: string[] = [];

  for (const root of skillRoots) {
    const destDir = path.join(root, finalName);
    fs.mkdirSync(destDir, { recursive: true });
    if (localDirSource) {
      copyDirShallowSafe(localDirSource, destDir);
    }
    const skillMdDest = path.join(destDir, 'SKILL.md');
    fs.writeFileSync(skillMdDest, parsed.content, 'utf8');
    installedPaths.push(skillMdDest);
  }

  return {
    name: finalName,
    description: parsed.description,
    source: trimmed,
    installedPaths,
  };
}

export function removeExternalSkill(
  repoRoot: string,
  name: string,
  opts: { force?: boolean } = {},
): RemoveSkillResult {
  const safeName = sanitizeSkillName(name);
  if (BUILTIN_LATTICE_SKILLS.has(safeName) && !opts.force) {
    throw new Error(
      `Refusing to remove built-in Lattice skill '${safeName}'. Use 'lt uninstall' or pass --force.`,
    );
  }

  const roots = [
    path.join(repoRoot, '.agents', 'skills'),
    path.join(repoRoot, '.claude', 'skills'),
    path.join(repoRoot, '.agents', 'plugins', 'lattice', 'skills'),
    path.join(repoRoot, '.pi', 'skills'),
  ];

  const removedPaths: string[] = [];
  for (const root of roots) {
    const target = path.join(root, safeName);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
      removedPaths.push(target);
    }
  }

  return { name: safeName, removedPaths };
}
