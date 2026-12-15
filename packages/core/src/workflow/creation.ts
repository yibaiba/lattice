import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AcceptanceCriterion,
  LatticeConfig,
  Rigor,
  Role,
  RoleContextManifest,
  TaskRecord,
  TaskStatus,
  TaskStep,
} from '../schema/index.js';
import { getChangeFilePath, writeChangeDocument } from '../specs/index.js';
import { appendEvent, getTaskById, listAllTasks } from '../store/index.js';
import {
  getHeadSha,
  normalizeRelPath,
  shortId,
  withFileLock,
  type RepoPaths,
} from '../util/index.js';
import { validateTaskDag } from './dag.js';

export function checkNewId(paths: RepoPaths, id: string): string | null {
  if (!id.trim() || /[\\/\0]/.test(id)) return 'A task ID must be a nonempty filename component.';
  if (fs.existsSync(getChangeFilePath(paths, id))) return `Change spec for '${id}' already exists.`;
  return null;
}

export function withCreationLock<T>(paths: RepoPaths, fn: () => T): T {
  return withFileLock(path.join(paths.localDir, 'create-task.lock'), fn);
}
export interface CreateTaskParams {
  id?: string;
  title: string;
  rigor?: Rigor;
  domain?: string;
  dependsOn?: string[];
  allow?: string[];
  deny?: string[];
  strictBoundary?: boolean;
  allowRules?: string[];
  context?: Partial<RoleContextManifest>;
  steps?: Array<{ id?: string; title: string }>;
  acs?: AcceptanceCriterion[];
  goal?: string;
  nonGoals?: string[];
  deltaMarkdown?: string;
  actor: string;
  role?: Role;
}

export function createTask(
  db: DatabaseSync,
  paths: RepoPaths,
  config: LatticeConfig,
  params: CreateTaskParams,
): TaskRecord {
  return withCreationLock(paths, () => createLocked({ db, paths, config }, params));
}

export function createLocked(
  { db, paths, config }: { db: DatabaseSync; paths: RepoPaths; config: LatticeConfig },
  params: CreateTaskParams,
): TaskRecord {
  const id = params.id ?? shortId('lt');
  if (getTaskById(db, id)) throw new Error(`Task '${id}' already exists.`);
  const error = checkNewId(paths, id);
  if (error) throw new Error(error);
  const rigor = params.rigor ?? config.defaultRigor;
  const dependsOn = params.dependsOn ?? [];

  // Validate acyclic DAG before creating any spec file or stream event
  if (dependsOn.length > 0) {
    const existing = listAllTasks(db);
    const candidateNodes = [
      ...existing.filter((t) => t.id !== id),
      {
        id,
        title: params.title,
        rigor,
        status: (rigor === 'L2' ? 'draft' : 'open') as TaskStatus,
        dependsOn,
        allowGlobs: params.allow ?? [],
      },
    ];
    const dagCheck = validateTaskDag(candidateNodes);
    if (!dagCheck.valid) {
      const cycleStr = dagCheck.cycles.map((c) => c.join(' -> ')).join('; ');
      throw new Error(`Circular dependency detected when creating task '${id}': ${cycleStr}`);
    }
  }
  const steps: TaskStep[] = (params.steps ?? []).map((s, idx) => ({
    id: s.id ?? `S${idx + 1}`,
    title: s.title,
    done: false,
  }));
  const acs = params.acs ?? [];
  const allowGlobs = params.allow ?? [];
  const denyGlobs = params.deny ?? [];
  const context: RoleContextManifest = {
    common: params.context?.common ?? [],
    implement: params.context?.implement ?? [],
    review: params.context?.review ?? [],
    debug: params.context?.debug ?? [],
  };

  let specPath: string | null = null;
  let specHash: string | null = null;
  if (rigor !== 'L0') {
    const doc = writeChangeDocument(paths, {
      id,
      title: params.title,
      rigor,
      domain: params.domain,
      dependsOn: params.dependsOn,
      allow: allowGlobs,
      deny: denyGlobs,
      strictBoundary: params.strictBoundary,
      allowRules: params.allowRules,
      context,
      steps,
      acs,
      goal: params.goal,
      nonGoals: params.nonGoals,
      deltaMarkdown: params.deltaMarkdown,
    });
    specPath = normalizeRelPath(path.relative(path.dirname(paths.latticeDir), doc.filePath));
    specHash = doc.hash;
  }

  const initialStatus: TaskStatus = rigor === 'L2' ? 'draft' : 'open';
  const baseSha = paths.isGitRepo ? getHeadSha(paths.worktreeRoot) : null;

  appendEvent(db, paths.streamPath, config.syncMode, {
    type: 'task.created',
    taskId: id,
    actor: params.actor,
    role: params.role ?? (rigor === 'L2' ? 'architect' : 'implementer'),
    payload: {
      id,
      title: params.title,
      rigor,
      status: initialStatus,
      domain: params.domain ?? null,
      baseSha,
      specPath,
      specHash,
      allowGlobs,
      denyGlobs,
      strictBoundary: params.strictBoundary ?? false,
      allowRules: params.allowRules ?? [],
      dependsOn: params.dependsOn ?? [],
      steps,
      acs,
      context,
    },
  });

  const task = getTaskById(db, id);
  if (!task) throw new Error(`Failed to create task ${id}`);
  return task;
}
