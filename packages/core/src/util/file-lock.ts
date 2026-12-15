import fs from 'node:fs';
import path from 'node:path';

export interface FileLockOptions {
  /** Max time to wait before throwing or proceeding (ms). Default: 3000. */
  timeoutMs?: number;
  /** Consider lock stale if older than this duration (ms). Default: 15000. */
  staleMs?: number;
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy wait if Atomics.wait is unavailable
    }
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

function tryReclaimStaleLock(lockPath: string, staleMs: number): boolean {
  try {
    const st = fs.statSync(lockPath);
    const ageMs = Date.now() - st.mtimeMs;
    if (ageMs >= staleMs && st.size === 0) {
      fs.unlinkSync(lockPath);
      return true;
    }
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (raw) {
      const parsed = JSON.parse(raw) as { pid?: number; ts?: number };
      if (typeof parsed.pid === 'number' && parsed.pid !== process.pid && !isPidAlive(parsed.pid)) {
        fs.unlinkSync(lockPath);
        return true;
      }
    }
  } catch {
    // Lock may have been released concurrently
  }
  return false;
}

/**
 * Zero-dependency cross-platform advisory file lock using atomic `O_CREAT | O_EXCL` (`wx`).
 * Protects concurrent `stream.jsonl` appends and `compactMemory` rewrites across parallel worktrees.
 */
export function withFileLock<T>(lockPath: string, fn: () => T, opts: FileLockOptions = {}): T {
  const timeoutMs = Math.max(100, opts.timeoutMs ?? 3000);
  const staleMs = Math.max(1000, opts.staleMs ?? 15_000);
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  const payload = JSON.stringify({ pid: process.pid, ts: Date.now(), token });

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  let acquired = false;
  let attempt = 0;

  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }
      if (tryReclaimStaleLock(lockPath, staleMs)) {
        continue;
      }
      attempt += 1;
      const jitter = Math.floor(Math.random() * 12);
      sleepSync(Math.min(50, 5 + attempt * 4) + jitter);
    }
  }

  if (!acquired) {
    throw new Error(`Timed out after ${timeoutMs}ms waiting for file lock: ${lockPath}`);
  }

  try {
    return fn();
  } finally {
    try {
      const current = fs.readFileSync(lockPath, 'utf8');
      if (current.includes(token)) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Already cleaned up
    }
  }
}
