import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import {
  claimTask,
  loadConfig,
  loadLocalIdentity,
  matchGlobList,
  resolveRepoPaths,
  saveConfig,
} from '@lattice/core';
import { runHookFast } from '@lattice/core/hook-fast';
import { actor, bin, useRepo } from './flow-fixture.js';

const fixture = useRepo();
const run = promisify(execFile);
const input = (file: string) =>
  JSON.stringify({ tool_name: 'Write', tool_input: { file_path: file, content: 'hello' } });

function decision(stdout: string): string {
  return JSON.parse(stdout).hookSpecificOutput.permissionDecision;
}

async function cli(file: string) {
  const child = run(
    process.execPath,
    [bin, 'hook', 'pre_tool', '--client', 'claude', '--cwd', fixture().repo],
    { timeout: 20000 },
  );
  child.child.stdin!.end(input(file));
  return decision((await child).stdout);
}

it('applies stock rules and immediately reloads same-size edits with identical mtimes', async () => {
  const { paths, repo } = fixture();
  expect(await cli('src/.env')).toBe('deny');
  expect(await cli('src/.env.example')).toBe('allow');
  const warm = (file: string) =>
    decision(
      runHookFast({ cwd: repo, client: 'claude', event: 'pre_tool', stdinText: input(file) })
        .stdout,
    );
  const edit = (name: string) => {
    fs.writeFileSync(paths.configPath, 'gates:\n  forbiddenPaths: [' + name + ']\n');
    fs.utimesSync(paths.configPath, 1000, 1000);
  };
  edit('alpha.txt');
  expect(warm('alpha.txt')).toBe('deny');
  loadConfig(paths).gates.forbiddenPaths.length = 0;
  expect(warm('alpha.txt')).toBe('deny');
  edit('bravo.txt');
  expect(warm('alpha.txt')).toBe('allow');
  expect(warm('bravo.txt')).toBe('deny');
  expect(await cli('bravo.txt')).toBe('deny');
  expect(await cli('alpha.txt')).toBe('allow');
});

it('preserves quoted YAML identity values and rechecks environment overrides on every read', () => {
  const { paths } = fixture();
  vi.stubEnv('LATTICE_ACTOR', undefined);
  vi.stubEnv('LATTICE_MODE', undefined);
  const write = (value: string) =>
    fs.writeFileSync(
      paths.localIdentityPath,
      'actor: ' + value + '\nclient: cli\nmodelFamily: other\nmode: strict\n',
    );
  write('dev_1');
  expect(loadLocalIdentity(paths)).toMatchObject({ actor: 'dev_1', mode: 'strict' });
  write('"研发 #1"');
  expect(loadLocalIdentity(paths).actor).toBe('研发 #1');
  vi.stubEnv('LATTICE_ACTOR', 'operator');
  vi.stubEnv('LATTICE_MODE', 'quiet');
  expect(loadLocalIdentity(paths)).toMatchObject({ actor: 'operator', mode: 'quiet' });
});

it('keeps last-match precedence, route groups and advanced patterns', () => {
  const patterns = ['**/*.{ts,js}', '!**/(auth)/**', '**/(auth)/public.[jt]s'];
  expect(matchGlobList('app/(auth)/secret.ts', patterns)).toBe(false);
  expect(matchGlobList('app/(auth)/public.js', patterns)).toBe(true);
  expect(matchGlobList('src/(payment-v2)/x.ts', ['**/(payment*)/**'])).toBe(true);
  expect(matchGlobList('src/001.sql', ['**/*.sql'])).toBe(true);
});

it('counts every concurrent CLI invocation and denies exactly those over budget', async () => {
  const { create, db, paths, config } = fixture();
  vi.stubEnv('LATTICE_ACTOR', actor);
  config.budget.maxToolCallsPerTask = 4;
  saveConfig(paths, config);
  create('A');
  claimTask(db, paths, config, { taskId: 'A', actor });
  const decisions = await Promise.all(Array.from({ length: 8 }, () => cli('initial.txt')));
  expect(decisions.filter((d) => d === 'allow')).toHaveLength(4);
  expect(decisions.filter((d) => d === 'deny')).toHaveLength(4);
  expect(
    db.prepare('SELECT value_int FROM runtime_counters WHERE scope_key=?').get('budget:A')
      ?.value_int,
  ).toBe(8);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM hook_events WHERE task_id='A' AND rule_id='budget-exceeded'",
      )
      .get()?.n,
  ).toBe(4);
});

it('keeps canonical state paths under a symlink even for a missing working directory', () => {
  const { root, repo, paths } = fixture();
  const alias = path.join(root, 'linked-repo');
  fs.symlinkSync(repo, alias, 'junction');
  expect(resolveRepoPaths(path.join(alias, 'missing'))).toEqual(paths);
});
