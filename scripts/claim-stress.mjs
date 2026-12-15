import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { initProject } from '@lattice/adapters';
import {
  createTask,
  loadConfig,
  openStateDb,
  resolveRepoPaths,
  inspectStream,
} from '@lattice/core';
const cli = path.resolve('packages/cli/dist/bin.js');
const cwd = mkdtempSync(path.join(os.tmpdir(), 'lt-claim-'));
process.env.LATTICE_HOME = path.join(cwd, '.home');
const git = (...args) => execFileSync('git', args, { cwd, timeout: 10000 });
const invoke = promisify(execFile);
async function compete(id, i) {
  try {
    await invoke(process.execPath, [cli, 'task', 'claim', id, '--actor', 'worker-' + i], {
      cwd,
      timeout: 15000,
    });
    return true;
  } catch (error) {
    if (!/already claimed/.test(error.stderr)) throw error;
    return false;
  }
}
try {
  git('init', '-b', 'main');
  git(
    '-c',
    'user.name=Tester',
    '-c',
    'user.email=test@example.org',
    'commit',
    '--allow-empty',
    '-m',
    'base',
  );
  initProject({ cwd, targets: ['claude'], actor: 'tester', syncMode: 'git' });
  const paths = resolveRepoPaths(cwd);
  const config = loadConfig(paths);
  const db = openStateDb(paths.stateDbPath);
  try {
    for (let round = 0; round < 100; round++) {
      const id = 'race-' + round;
      createTask(db, paths, config, { id, title: id, actor: 'tester', rigor: 'L0' });
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => compete(id, i)));
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal(
        db
          .prepare("SELECT COUNT(*) AS n FROM events WHERE task_id=? AND type='task.claimed'")
          .get(id).n,
        1,
      );
      if (round % 10 === 9) console.log('Passed rounds:', round + 1);
    }
    inspectStream(db, paths.streamPath);
  } finally {
    db.close();
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
