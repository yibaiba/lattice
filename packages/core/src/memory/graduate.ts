import type { DatabaseSync } from 'node:sqlite';
import type { CustomRule, LatticeConfig, LessonRecord } from '../schema/index.js';
import { appendEvent } from '../store/index.js';
import { saveConfig, type RepoPaths } from '../util/index.js';

export interface GraduationCandidate {
  lesson: LessonRecord;
  proposedRule: CustomRule;
  rationale: string;
}

export interface GraduationApplyResult {
  graduated: GraduationCandidate[];
  skipped: number;
  configPath: string;
}

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function slugifyId(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 36);
}

/**
 * Infers a deterministic zero-token CustomRule from a recurring Pitfall Vaccine.
 */
function deriveRuleFromLesson(lesson: LessonRecord): CustomRule {
  const combined = `${lesson.rule} ${lesson.fixPattern}`.trim();
  const baseId = `graduated-${slugifyId(lesson.topicKey || lesson.id)}`;
  const paths = lesson.pathGlobs.length > 0 ? lesson.pathGlobs : ['**/*'];

  // 1. Explicit regex literal `/pattern/` in rule text
  const explicitRegex = combined.match(/\/([^/\n]{2,80})\//);
  // 2. Backticked forbidden command or code token: e.g., "Never use `eval(`" or "Never run `prisma db push`"
  const backtick = lesson.rule.match(/`([^`\n]{2,64})`/);

  const isBashRule =
    /\b(?:never\s+run|do\s+not\s+run|avoid\s+running|forbid\s+command|bash|shell|cli)\b/i.test(
      lesson.rule,
    );

  if (isBashRule && (explicitRegex?.[1] || backtick?.[1])) {
    const pattern = explicitRegex?.[1] ?? escapeRegexLiteral(backtick![1]!);
    return {
      id: baseId,
      when: 'pre_bash',
      commandRegex: pattern,
      action: 'block',
      message: `[Graduated from ${lesson.id}] ${lesson.rule}`,
      failClosed: false,
    };
  }

  if (explicitRegex?.[1] || backtick?.[1]) {
    const pattern = explicitRegex?.[1] ?? escapeRegexLiteral(backtick![1]!);
    return {
      id: baseId,
      when: 'pre_edit',
      paths,
      forbidRegex: pattern,
      action: 'block',
      message: `[Graduated from ${lesson.id}] ${lesson.rule}`,
      failClosed: false,
    };
  }

  return {
    id: baseId,
    when: 'pre_edit',
    paths,
    action: 'remind',
    message: `[Graduated from ${lesson.id}] ${lesson.rule}${lesson.fixPattern ? ` -> ${lesson.fixPattern}` : ''}`,
    failClosed: false,
  };
}

/**
 * Scans active repo Pitfall Vaccines that repeatedly triggered (`hitCount >= minHits`)
 * or originated from blocker rejections and proposes graduating them into deterministic
 * `.lattice/lattice.yaml` rules.
 */
export function proposeRuleGraduations(
  db: DatabaseSync,
  config: LatticeConfig,
  opts: { minHits?: number; includeBlockers?: boolean } = {},
): GraduationCandidate[] {
  const minHits = opts.minHits ?? 3;
  const includeBlockers = opts.includeBlockers !== false;

  const rows = db
    .prepare(
      `SELECT * FROM lessons
       WHERE superseded_by IS NULL AND scope = 'repo'
       ORDER BY hit_count DESC, created_at DESC`,
    )
    .all() as Array<Record<string, unknown>>;

  const existingIds = new Set(config.rules.map((r) => r.id));
  const candidates: GraduationCandidate[] = [];

  for (const r of rows) {
    const lesson: LessonRecord = {
      id: String(r.id),
      topicKey: r.topic_key ? String(r.topic_key) : undefined,
      pathGlobs: JSON.parse(String(r.path_globs_json ?? '["**/*"]')) as string[],
      errorFingerprint: r.error_fingerprint ? String(r.error_fingerprint) : undefined,
      trigger: String(r.trigger_text),
      rule: String(r.rule_text),
      fixPattern: String(r.fix_pattern ?? ''),
      scope: 'repo',
      hitCount: Number(r.hit_count ?? 0),
      lastHitAt: r.last_hit_at ? String(r.last_hit_at) : undefined,
      createdAt: String(r.created_at),
    };

    const isBlockerReject = includeBlockers && /reject\s*\(blocker/i.test(lesson.trigger);
    if (lesson.hitCount < minHits && !isBlockerReject) continue;

    const proposedRule = deriveRuleFromLesson(lesson);
    if (existingIds.has(proposedRule.id)) continue;

    candidates.push({
      lesson,
      proposedRule,
      rationale:
        lesson.hitCount >= minHits
          ? `Triggered ${lesson.hitCount} times (>= ${minHits})`
          : `Auto-crystallized from blocker rejection (${lesson.trigger})`,
    });
  }

  return candidates;
}

/**
 * Promotes selected or all eligible Pitfall Vaccines into `.lattice/lattice.yaml` `rules[]`
 * and marks the superseded lessons so soft reminders evolve into zero-token hard gates.
 */
export function applyRuleGraduations(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  opts: { minHits?: number; lessonIds?: string[]; actor: string },
): GraduationApplyResult {
  const proposals = proposeRuleGraduations(db, config, { minHits: opts.minHits });
  const filterSet = opts.lessonIds && opts.lessonIds.length > 0 ? new Set(opts.lessonIds) : null;
  const selected = filterSet ? proposals.filter((p) => filterSet.has(p.lesson.id)) : proposals;

  if (selected.length === 0) {
    return {
      graduated: [],
      skipped: proposals.length,
      configPath: paths.configPath,
    };
  }

  const nextConfig: LatticeConfig = {
    ...config,
    // Prepend graduated team vaccines ahead of generic auto-scanned rules so team-specific messages win
    rules: [...selected.map((s) => s.proposedRule), ...config.rules],
  };
  saveConfig(paths, nextConfig);

  for (const item of selected) {
    appendEvent(db, paths.streamPath, config.syncMode, {
      type: 'memory.superseded',
      actor: opts.actor,
      role: 'architect',
      payload: {
        targetType: 'lesson',
        id: item.lesson.id,
        by: `rule:${item.proposedRule.id}`,
      },
    });
  }

  return {
    graduated: selected,
    skipped: proposals.length - selected.length,
    configPath: paths.configPath,
  };
}
