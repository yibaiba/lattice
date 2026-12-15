import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, vi } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  createTask,
  loadConfig,
  openStateDb,
  resolveRepoPaths,
  type CreateTaskParams,
} from '@lattice/core';

export const actor = 'tester';
export const bin = path.resolve('packages/cli/dist/bin.js');
export function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10000 }).trim();
}
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-flow-'));
  vi.stubEnv('LATTICE_HOME', path.join(root, 'home'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'tester@example.com');
  git(repo, 'config', 'user.name', 'Tester');
  fs.writeFileSync(path.join(repo, 'initial.txt'), 'base');
  initProject({ cwd: repo, targets: ['claude'], actor });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'initial');
  const paths = resolveRepoPaths(repo);
  const config = loadConfig(paths);
  const db = openStateDb(paths.stateDbPath);
  const create = (id: string, params: Partial<CreateTaskParams> = {}) =>
    createTask(db, paths, config, { actor, title: id, id, rigor: 'L1', ...params });
  return { root, repo, paths, config, db, create };
}
export function useRepo() {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => {
    ctx = setup();
  });
  afterEach(() => {
    ctx.db.close();
    vi.unstubAllEnvs();
    fs.rmSync(ctx.root, { recursive: true, force: true });
  });
  return () => ctx;
}
