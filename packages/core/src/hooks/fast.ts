import fs from 'node:fs';
import { openStateDb } from '../store/db.js';
import { loadConfig, loadLocalIdentity } from '../util/config-io.js';
import { resolveRepoPaths } from '../util/git.js';
import { evaluateHookEvent } from './engine.js';
import {
  logHookErrorFailOpen,
  normalizeHookStdin,
  serializeHookDecision,
  type HookClient,
  type SerializedHookResponse,
} from './protocol.js';

export type { HookClient, SerializedHookResponse };

export interface RunHookFastOptions {
  event: string;
  client: HookClient;
  stdinText: string;
  cwd?: string;
}

/**
 * Ultra-lean fast-path hook runner (<100ms cold start).
 * Defaults to fail-open on unexpected internal errors so a harness bug never locks out the developer.
 */
export function runHookFast(opts: RunHookFastOptions): SerializedHookResponse {
  const input = normalizeHookStdin(
    opts.event,
    opts.client,
    opts.stdinText,
    opts.cwd ?? process.cwd(),
  );
  const paths = resolveRepoPaths(input.cwd);

  // If repo is not initialized with Lattice, stay completely silent & transparent
  if (!fs.existsSync(paths.configPath) && !fs.existsSync(paths.stateDbPath)) {
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  let db: ReturnType<typeof openStateDb> | null = null;
  try {
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    db = openStateDb(paths.stateDbPath);
    const decision = evaluateHookEvent(db, paths, config, identity, input);
    return serializeHookDecision(opts.client, input.event, decision);
  } catch (err) {
    logHookErrorFailOpen(paths.localDir, err);
    return { exitCode: 0, stdout: '{}', stderr: '' };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
