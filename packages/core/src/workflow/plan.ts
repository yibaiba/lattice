import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import YAML from 'yaml';
import { z } from 'zod';
import {
  AcceptanceCriterionSchema,
  DeliverySchema,
  RigorSchema,
  RoleContextManifestSchema,
  type LatticeConfig,
  type Role,
  type TaskRecord,
} from '../schema/index.js';

import type { RepoPaths } from '../util/index.js';
import { computeExecutionWaves, validateTaskDag, type ExecutionWavePlan } from './dag.js';
import { listWorkflowTasks, getMergeTargetBranch } from './merge-plan.js';
import { checkNewId, createLocked, createBatch } from './creation.js';

export const PlanTaskItemSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  rigor: RigorSchema.optional(),
  delivery: DeliverySchema.optional(),
  domain: z.string().optional(),
  dependsOn: z.array(z.string()).default([]),
  allow: z.array(z.string()).default([]),
  deny: z.array(z.string()).default([]),
  strictBoundary: z.boolean().default(false),
  allowRules: z.array(z.string()).default([]),
  steps: z
    .array(
      z.union([
        z.string().min(1),
        z.object({ id: z.string().trim().min(1).optional(), title: z.string().min(1) }),
      ]),
    )
    .default([]),
  acs: z.array(AcceptanceCriterionSchema).default([]),
  goal: z.string().optional(),
  nonGoals: z.array(z.string()).default([]),
  deltaMarkdown: z.string().optional(),
  context: RoleContextManifestSchema.optional(),
});

export const TaskPlanSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  defaultRigor: RigorSchema.optional(),
  tasks: z.array(PlanTaskItemSchema).min(1),
});

export type TaskPlan = z.infer<typeof TaskPlanSchema>;

export interface PlanPreviewResult {
  valid: boolean;
  name?: string;
  taskCount: number;
  errors: string[];
  warnings: string[];
  wavePlan: ExecutionWavePlan;
}

export interface PlanApplyResult {
  dryRun: boolean;
  preview: PlanPreviewResult;
  created: TaskRecord[];
}

export function parseTaskPlanContent(raw: string): TaskPlan {
  const trimmed = raw.trim();
  const parsed: unknown = trimmed.startsWith('{') ? JSON.parse(trimmed) : YAML.parse(trimmed);
  return TaskPlanSchema.parse(parsed);
}

export function parseTaskPlanFile(filePath: string): TaskPlan {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Plan file not found: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  return parseTaskPlanContent(raw);
}

/**
 * Validates a declarative multi-task DAG plan against existing repo tasks without writing anything:
 * checks duplicate IDs, existing ID collisions, dependency cycles, missing dependencies, and
 * previews conflict-aware parallel execution waves.
 */
export function previewTaskPlan(
  db: DatabaseSync,
  config: LatticeConfig,
  plan: TaskPlan,
  paths?: RepoPaths,
): PlanPreviewResult {
  const existing = listWorkflowTasks(db, paths);
  const existingIds = new Set(existing.map((t) => t.id));
  const errors: string[] = [];
  const warnings: string[] = [];

  const seenInPlan = new Set<string>();
  for (const t of plan.tasks) {
    if (seenInPlan.has(t.id)) {
      errors.push(`Duplicate task id in plan: '${t.id}'`);
    }
    seenInPlan.add(t.id);
    const ids = t.steps.map((s, i) =>
      typeof s === 'string' ? 'S' + (i + 1) : (s.id ?? 'S' + (i + 1)),
    );
    if (new Set(ids).size !== ids.length || ids.some((id) => !id.trim()))
      errors.push('Invalid or duplicate step ID in ' + t.id);
    const error = paths && checkNewId(paths, t.id);
    if (error && !existingIds.has(t.id)) errors.push(error);
    if (existingIds.has(t.id)) {
      errors.push(`Task '${t.id}' already exists in this repository`);
    }
  }

  const combined = [
    ...existing.map((t) => ({
      id: t.id,
      title: t.title,
      rigor: t.rigor,
      status: t.status,
      branch: t.branch,
      integrated: t.integrated,
      dependsOn: t.dependsOn,
      allowGlobs: t.allowGlobs,
    })),
    ...plan.tasks.map((t) => {
      const rigor = t.rigor ?? plan.defaultRigor ?? config.defaultRigor;
      return {
        id: t.id,
        title: t.title,
        rigor,
        status: (rigor === 'L2' ? 'draft' : 'open') as TaskRecord['status'],
        dependsOn: t.dependsOn,
        allowGlobs: t.allow,
      };
    }),
  ];

  const dagCheck = validateTaskDag(combined);
  if (!dagCheck.valid) {
    for (const cycle of dagCheck.cycles) {
      errors.push(`Dependency cycle detected: ${cycle.join(' -> ')}`);
    }
  }
  for (const miss of dagCheck.missingDeps) {
    if (seenInPlan.has(miss.taskId)) {
      errors.push(
        `Task '${miss.taskId}' depends on unknown task '${miss.missingDepId}' (not in plan or repo)`,
      );
    }
  }

  // Warn if tasks have no allowGlobs (cannot verify file-scope parallelism)
  for (const t of plan.tasks) {
    if (t.allow.length === 0) {
      warnings.push(
        `Task '${t.id}' has empty allow globs; file-collision wave splitting will treat it as unconstrained`,
      );
    }
  }

  const wavePlan = computeExecutionWaves(combined, {
    includeDraft: true,
    targetBranch: paths ? getMergeTargetBranch(paths) : undefined,
  });
  return {
    valid: errors.length === 0 && wavePlan.valid,
    name: plan.name,
    taskCount: plan.tasks.length,
    errors,
    warnings,
    wavePlan,
  };
}

/**
 * Atomically validates and creates all tasks (and OpenSpec change docs) declared in a TaskPlan.
 * Rejects the entire plan before creating any task if cycles, duplicate IDs, or missing deps exist.
 */
export function applyTaskPlan(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  plan: TaskPlan,
  opts: { actor: string; role?: Role; dryRun?: boolean },
): PlanApplyResult {
  return createBatch({ db, paths, config }, (batch) => {
    const preview = previewTaskPlan(db, config, plan, paths);
    if (!preview.valid) {
      throw new Error(`Invalid task plan:\n- ${preview.errors.join('\n- ')}`);
    }

    if (opts.dryRun) {
      return { dryRun: true, preview, created: [] };
    }

    // Create tasks in topological wave order so dependencies always exist before dependents
    const byId = new Map(plan.tasks.map((t) => [t.id, t]));
    const orderedIds: string[] = [];
    for (const wave of preview.wavePlan.waves) {
      for (const wt of wave.tasks) {
        if (byId.has(wt.id)) orderedIds.push(wt.id);
      }
    }
    for (const t of plan.tasks) {
      if (!orderedIds.includes(t.id)) orderedIds.push(t.id);
    }

    const created: TaskRecord[] = [];
    for (const id of orderedIds) {
      const item = byId.get(id)!;
      const rigor = item.rigor ?? plan.defaultRigor ?? config.defaultRigor;
      const steps = item.steps.map((s) => (typeof s === 'string' ? { title: s } : s));
      const task = createLocked(
        { db, paths, config, batch },
        {
          id: item.id,
          delivery: item.delivery,
          title: item.title,
          rigor,
          domain: item.domain,
          dependsOn: item.dependsOn,
          allow: item.allow,
          deny: item.deny,
          strictBoundary: item.strictBoundary,
          allowRules: item.allowRules,
          steps,
          acs: item.acs,
          goal: item.goal,
          nonGoals: item.nonGoals,
          deltaMarkdown: item.deltaMarkdown,
          context: item.context,
          actor: opts.actor,
          role: opts.role,
        },
      );
      created.push(task);
    }

    return { dryRun: false, preview, created };
  });
}
