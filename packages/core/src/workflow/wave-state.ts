import type { DatabaseSync } from 'node:sqlite';
import { getTaskById, withTransaction } from '../store/index.js';
import { nowIso, shortId } from '../util/index.js';
import { redactSecrets } from '../gates/boundary.js';
import type { RunWaveOptions } from './wave.js';
import type { TaskRecord } from '../schema/index.js';

type Stage =
  | 'planned'
  | 'workspace_ready'
  | 'claimed'
  | 'worker_running'
  | 'worker_finished'
  | 'gate_running'
  | 'gated'
  | 'delivery_checked'
  | 'submitted'
  | 'review_running'
  | 'reviewed'
  | 'verified'
  | 'merging'
  | 'merged'
  | 'archived'
  | 'failed';
export interface WaveCheckpoint {
  taskId: string;
  stage: Stage;
  leaseId?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  baseSha?: string | null;
  headSha?: string | null;
  gateId?: string;
  evidence?: Record<string, unknown>;
  error?: string;
  target?: string;
}
export interface WaveProgress {
  runId: string;
  state: 'running' | 'interrupted' | 'waiting' | 'completed' | 'cancelled' | 'failed';
  pid: number;
  actor: string;
  startedAt: string;
  updatedAt: string;
  targetBranch?: string;
  options: Pick<
    RunWaveOptions,
    'target' | 'autoMerge' | 'reviewTarget' | 'mutate' | 'autoCompleteSteps' | 'timeoutSec'
  >;
  customWorker: boolean;
  customReview: boolean;
  tasks: WaveCheckpoint[];
  error?: string;
}
const key = (id: string) => 'wave_checkpoint:' + id;
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}
export function waveStatus(db: DatabaseSync, id?: string): WaveProgress | null {
  const row = id
    ? db.prepare('SELECT value_text FROM runtime_counters WHERE scope_key=?').get(key(id))
    : db
        .prepare(
          "SELECT value_text FROM runtime_counters WHERE scope_key GLOB 'wave_checkpoint:*' ORDER BY updated_at DESC,rowid DESC LIMIT 1",
        )
        .get();
  if (!row) {
    if (id) throw new Error('Unknown wave run ' + id);
    return null;
  }
  const run = JSON.parse(String(row.value_text)) as WaveProgress;
  if (run.state === 'running' && !alive(run.pid)) run.state = 'interrupted';
  return run;
}
function save(db: DatabaseSync, run: WaveProgress) {
  run.updatedAt = nowIso();
  db.prepare(
    'INSERT OR REPLACE INTO runtime_counters(scope_key,value_text,updated_at) VALUES (?,?,?)',
  ).run(key(run.runId), JSON.stringify(run), run.updatedAt);
}
export function cancelWave(db: DatabaseSync, id: string) {
  return withTransaction(db, () => {
    const run = waveStatus(db, id)!;
    if (run.state === 'completed') throw new Error('Wave already completed');
    run.state = 'cancelled';
    save(db, run);
    return run;
  });
}
export function startWave(db: DatabaseSync, opts: RunWaveOptions, targetBranch?: string) {
  const { target, reviewTarget, autoMerge, autoCompleteSteps, mutate, timeoutSec } = opts;
  const run: WaveProgress = {
    runId: shortId('wave'),
    state: 'running',
    startedAt: nowIso(),
    updatedAt: nowIso(),
    pid: process.pid,
    actor: opts.actor ?? 'wave-' + target,
    targetBranch,
    options: { target, reviewTarget, autoMerge, autoCompleteSteps, mutate, timeoutSec },
    customWorker: !!opts.commandOverride,
    customReview: !!opts.reviewCommandOverride,
    tasks: [],
  };
  if (!opts.dryRun) save(db, run);
  return new WaveJournal(db, run, opts.dryRun);
}
export function ownWave(db: DatabaseSync, id?: string) {
  return withTransaction(db, () => {
    const run = waveStatus(db, id);
    if (!run) throw new Error('No wave to resume');
    if (['running', 'cancelled', 'completed'].includes(run.state))
      throw new Error('Cannot resume ' + run.state + ' wave ' + run.runId);
    run.pid = process.pid;
    run.state = 'running';
    delete run.error;
    save(db, run);
    return new WaveJournal(db, run);
  });
}

export class WaveJournal {
  constructor(
    private readonly db: DatabaseSync,
    readonly run: WaveProgress,
    private readonly dry = false,
  ) {}
  cancelled = () => !this.dry && waveStatus(this.db, this.run.runId)?.state === 'cancelled';
  private persist() {
    if (this.dry) return;
    withTransaction(this.db, () => {
      if (this.cancelled()) throw new Error('Wave cancelled: ' + this.run.runId);
      save(this.db, this.run);
    });
  }
  mark(taskId: string, stage: Stage, patch: Partial<WaveCheckpoint> = {}) {
    const record = this.run.tasks.find((t) => t.taskId === taskId);
    const next = { ...record, taskId, stage, ...patch };
    if (record) Object.assign(record, next);
    else this.run.tasks.push(next);
    this.persist();
  }
  claimed(task: TaskRecord) {
    const { leaseId, worktreePath, branch, baseSha } = task;
    this.mark(task.id, 'claimed', { leaseId, worktreePath, branch, baseSha });
  }
  reconcile() {
    for (const item of this.run.tasks) {
      const task = getTaskById(this.db, item.taskId);
      if (!task) continue;
      if (task.status === 'archived' || task.status === 'merged') item.stage = task.status;
      else if (task.status === 'merge_ready') item.stage = 'verified';
      else if (task.status === 'verifying') item.stage = 'reviewed';
    }
    this.persist();
  }
  finish(error?: unknown) {
    if (this.dry || this.cancelled()) return;
    this.reconcile();
    if (error) this.run.error = redactSecrets(String(error)).redacted;
    const failed =
      error ||
      this.run.tasks.some((t) => t.stage === 'failed' || (t.stage === 'merging' && t.error));
    const complete = this.run.tasks.every((t) => ['merged', 'archived'].includes(t.stage));
    this.run.state = failed ? 'failed' : complete ? 'completed' : 'waiting';
    this.persist();
  }
}
