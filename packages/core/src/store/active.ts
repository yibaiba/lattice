import type { DatabaseSync } from 'node:sqlite';
import type { TaskRecord, TaskStatus } from '../schema/index.js';
import { getTaskById } from './stream.js';

type TaskLocation = Pick<TaskRecord, 'id' | 'branch' | 'worktreePath' | 'assignee'>;
type Reservation = Pick<TaskRecord, 'id' | 'title' | 'assignee' | 'allowGlobs'>;

function slots(statuses: ReadonlySet<TaskStatus>) {
  return Array.from(statuses, () => '?').join(',');
}

// Keep location selection and loading the winner in one read snapshot, including
// when a caller already owns a transaction. Unrelated tasks need no JSON decoding.
export function selectActiveTask(
  db: DatabaseSync,
  statuses: ReadonlySet<TaskStatus>,
  select: (locations: TaskLocation[]) => TaskLocation | undefined,
): TaskRecord | null {
  db.exec('SAVEPOINT active_task_lookup');
  try {
    const rows = db
      .prepare(
        `SELECT id, branch, worktree_path AS worktreePath, assignee FROM tasks
       WHERE status IN (${slots(statuses)}) ORDER BY updated_at DESC`,
      )
      .all(...statuses) as TaskLocation[];
    const match = rows.length ? select(rows) : undefined;
    return match ? getTaskById(db, match.id) : null;
  } finally {
    db.exec('RELEASE active_task_lookup');
  }
}

export function* otherReservations(
  db: DatabaseSync,
  statuses: ReadonlySet<TaskStatus>,
  currentTaskId: string | null,
): Generator<Reservation> {
  const rows = db
    .prepare(
      `SELECT id, title, assignee, allow_globs_json FROM tasks
     WHERE status IN (${slots(statuses)}) AND id IS NOT ? AND allow_globs_json <> '[]'
     ORDER BY updated_at DESC`,
    )
    .iterate(...statuses, currentTaskId);
  for (const row of rows) {
    yield {
      id: String(row.id),
      title: String(row.title),
      assignee: row.assignee ? String(row.assignee) : null,
      allowGlobs: JSON.parse(String(row.allow_globs_json)) as string[],
    };
  }
}

type TimedClaim = Pick<TaskRecord, 'id' | 'title' | 'status' | 'assignee' | 'claimExpiresAt'>;

export function timedClaims(db: DatabaseSync, statuses: ReadonlySet<TaskStatus>) {
  return db
    .prepare(
      `SELECT id, title, status, assignee, claim_expires_at AS claimExpiresAt
     FROM tasks WHERE status IN (${slots(statuses)}) AND claim_expires_at IS NOT NULL
     ORDER BY updated_at DESC, rowid`,
    )
    .all(...statuses) as TimedClaim[];
}
