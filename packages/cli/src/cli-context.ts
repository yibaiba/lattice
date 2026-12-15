import {
  ensureSynced,
  loadConfig,
  loadLocalIdentity,
  openStateDb,
  resolveRepoPaths,
} from '@lattice/core';

export interface CliGlobals {
  globalCwd: () => string;
  globalJson: () => boolean;
}

export function printOut(data: unknown, asJson: boolean, humanText?: string): void {
  const output = asJson || humanText === undefined ? JSON.stringify(data, null, 2) : humanText;
  process.stdout.write(output + '\n');
}

export function openCtx(cwd?: string, sync = true) {
  const paths = resolveRepoPaths(cwd ?? process.cwd());
  const config = loadConfig(paths);
  const identity = loadLocalIdentity(paths);
  const db = openStateDb(paths.stateDbPath);
  if (sync && config.syncMode === 'git') {
    ensureSynced(db, paths.streamPath);
  }
  return { paths, config, identity, db };
}
