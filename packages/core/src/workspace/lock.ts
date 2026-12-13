import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from '../store/index.js';
import { nowIso } from '../util/index.js';

export interface LeaseRecord {
  resource: string;
  holder: string;
  pid: number | null;
  reason: string;
  acquiredAt: string;
  expiresAt: string;
}

function rowToLease(r: Record<string, unknown>): LeaseRecord {
  return {
    resource: String(r.resource),
    holder: String(r.holder),
    pid: r.pid !== null && r.pid !== undefined ? Number(r.pid) : null,
    reason: String(r.reason ?? ''),
    acquiredAt: String(r.acquired_at),
    expiresAt: String(r.expires_at),
  };
}

export function pruneExpiredLeases(db: DatabaseSync): number {
  const res = db.prepare('DELETE FROM leases WHERE expires_at <= ?').run(nowIso());
  return Number(res.changes);
}

export function acquireLease(
  db: DatabaseSync,
  opts: { resource: string; holder: string; ttlSec?: number; reason?: string; pid?: number },
): { acquired: boolean; lease: LeaseRecord; conflictHolder?: string } {
  const ttlSec = opts.ttlSec ?? 600;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlSec * 1000).toISOString();
  const acquiredAt = now.toISOString();

  return withTransaction(db, () => {
    db.prepare('DELETE FROM leases WHERE expires_at <= ?').run(acquiredAt);
    const existing = db.prepare('SELECT * FROM leases WHERE resource = ?').get(opts.resource) as
      Record<string, unknown> | undefined;

    if (existing && String(existing.holder) !== opts.holder) {
      return {
        acquired: false,
        lease: rowToLease(existing),
        conflictHolder: String(existing.holder),
      };
    }

    db.prepare(
      `INSERT OR REPLACE INTO leases(resource, holder, pid, reason, acquired_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      opts.resource,
      opts.holder,
      opts.pid ?? process.pid,
      opts.reason ?? '',
      acquiredAt,
      expiresAt,
    );

    return {
      acquired: true,
      lease: {
        resource: opts.resource,
        holder: opts.holder,
        pid: opts.pid ?? process.pid,
        reason: opts.reason ?? '',
        acquiredAt,
        expiresAt,
      },
    };
  });
}

export function renewLease(
  db: DatabaseSync,
  resource: string,
  holder: string,
  ttlSec = 600,
): LeaseRecord {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlSec * 1000).toISOString();
  return withTransaction(db, () => {
    db.prepare('DELETE FROM leases WHERE expires_at <= ?').run(now.toISOString());
    const existing = db.prepare('SELECT * FROM leases WHERE resource = ?').get(resource) as
      Record<string, unknown> | undefined;
    if (!existing) throw new Error(`Lease '${resource}' does not exist or has expired.`);
    if (String(existing.holder) !== holder) {
      throw new Error(
        `Lease '${resource}' is held by '${String(existing.holder)}', not '${holder}'.`,
      );
    }
    db.prepare('UPDATE leases SET expires_at = ? WHERE resource = ?').run(expiresAt, resource);
    return { ...rowToLease(existing), expiresAt };
  });
}

export function releaseLease(
  db: DatabaseSync,
  resource: string,
  holder: string,
  force = false,
): { released: boolean; reason?: string } {
  return withTransaction(db, () => {
    const existing = db.prepare('SELECT * FROM leases WHERE resource = ?').get(resource) as
      Record<string, unknown> | undefined;
    if (!existing) return { released: false, reason: 'not_found' };
    if (!force && String(existing.holder) !== holder) {
      throw new Error(
        `Cannot release '${resource}': held by '${String(existing.holder)}' (pass --force to override).`,
      );
    }
    db.prepare('DELETE FROM leases WHERE resource = ?').run(resource);
    return { released: true };
  });
}

export function listLeases(db: DatabaseSync): LeaseRecord[] {
  pruneExpiredLeases(db);
  const rows = db.prepare('SELECT * FROM leases ORDER BY resource ASC').all() as Array<
    Record<string, unknown>
  >;
  return rows.map(rowToLease);
}

export function getActiveLease(db: DatabaseSync, resource: string): LeaseRecord | null {
  pruneExpiredLeases(db);
  const row = db.prepare('SELECT * FROM leases WHERE resource = ?').get(resource) as
    Record<string, unknown> | undefined;
  return row ? rowToLease(row) : null;
}
