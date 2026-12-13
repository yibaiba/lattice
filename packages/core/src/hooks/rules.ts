import type { DatabaseSync } from 'node:sqlite';
import type { CustomRule, LatticeConfig } from '../schema/index.js';
import { matchGlobList, normalizeRelPath } from '../util/index.js';
import { getActiveLease } from '../workspace/lock.js';

export interface RuleMatch {
  ruleId: string;
  action: 'block' | 'warn' | 'remind';
  message: string;
  failClosed: boolean;
}

export function evaluateCustomRules(
  db: DatabaseSync,
  config: LatticeConfig,
  opts: {
    when: 'pre_edit' | 'post_edit' | 'pre_bash';
    relPath?: string;
    content?: string;
    command?: string;
    actor: string;
  },
): RuleMatch[] {
  const matches: RuleMatch[] = [];

  for (const rule of config.rules) {
    if (rule.when !== opts.when) continue;
    if (!matchesRule(db, rule, opts)) continue;
    matches.push({
      ruleId: rule.id,
      action: rule.action,
      message: rule.message,
      failClosed: rule.failClosed,
    });
  }

  return matches;
}

function matchesRule(
  db: DatabaseSync,
  rule: CustomRule,
  opts: {
    relPath?: string;
    content?: string;
    command?: string;
    actor: string;
  },
): boolean {
  if (opts.relPath) {
    const norm = normalizeRelPath(opts.relPath);
    if (rule.paths && rule.paths.length > 0 && !matchGlobList(norm, rule.paths)) {
      return false;
    }
    if (
      rule.excludePaths &&
      rule.excludePaths.length > 0 &&
      matchGlobList(norm, rule.excludePaths)
    ) {
      return false;
    }
  } else if (rule.paths && rule.paths.length > 0) {
    return false;
  }

  if (rule.forbidRegex) {
    if (!opts.content) return false;
    try {
      const re = new RegExp(rule.forbidRegex, 'm');
      if (!re.test(opts.content)) return false;
    } catch {
      return false;
    }
  }

  if (rule.commandRegex) {
    if (!opts.command) return false;
    try {
      const re = new RegExp(rule.commandRegex, 'i');
      if (!re.test(opts.command)) return false;
    } catch {
      return false;
    }
  }

  if (rule.requireLock) {
    const lease = getActiveLease(db, rule.requireLock);
    if (lease && lease.holder === opts.actor) {
      return false; // Lock properly held
    }
    return true;
  }

  return true;
}
