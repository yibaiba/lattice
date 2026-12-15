import { spawnSync } from 'node:child_process';
import { it, expect, vi } from 'vitest';
import {
  cancelWave,
  transitionTask,
  ensureSynced,
  computeNextAction,
  getTaskById,
  resumeWave,
  runExecutionWave,
  waveStatus,
} from '@lattice/core';
import { useRepo, bin } from './flow-fixture.js';
const use = useRepo();
function crash(repo: string, stage: string) {
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
 import {openStateDb,resolveRepoPaths,loadConfig,runExecutionWave,waveStatus} from '@lattice/core'
 const paths=resolveRepoPaths(process.argv[1])
 const db=openStateDb(paths.stateDbPath)
 const exec=db.exec.bind(db)
 db.exec=sql=>{
 exec(sql)
 if(sql==='COMMIT'&&(waveStatus(db)?.tasks[0]?.stage===process.argv[2]||db.prepare("SELECT status FROM tasks WHERE id='A'").get()?.status===process.argv[2]))process.exit(37)
 }
 process.env.LATTICE_RELAY_CMD_CLAUDE='git log -1 > output.txt && git add output.txt && git commit -m delivery'
 await runExecutionWave(db,paths,loadConfig(paths),{target:'claude',autoMerge:true,reviewTarget:'codex'})
 `,
      repo,
      stage,
    ],
    { timeout: 25000, encoding: 'utf8' },
  );
  expect(child.status, child.stderr).toBe(37);
}
it.each([
  'planned',
  'workspace_ready',
  'claimed',
  'worker_finished',
  'gated',
  'delivery_checked',
  'submitted',
  'merging',
  'merged',
  'archived',
])('resumes after process exit at %s without a second worker', async (stage) => {
  const { db, paths, config, create, repo } = use();
  create('A', { steps: [{ title: 'implement' }] });
  crash(repo, stage);
  const state = waveStatus(db)!;
  expect(state.state).toBe('interrupted');
  if (['gated', 'merged', 'archived'].includes(stage)) {
    expect(computeNextAction(db, paths, config, 'tester').command).toBe('lt sync');
    ensureSynced(db, paths.streamPath);
  }
  expect(computeNextAction(db, paths, config, 'tester').command).toContain('lt wave resume');
  vi.stubEnv(
    'LATTICE_RELAY_CMD_CLAUDE',
    'git log -1 > output.txt && git add output.txt && git commit -m delivery',
  );
  expect((await resumeWave(db, paths, config, state.runId)).state).toBe('completed');
  expect(getTaskById(db, 'A')?.status).toBe('archived');
  expect(db.prepare("SELECT * FROM usage_telemetry WHERE task_id='A'").all()).toHaveLength(1);
  expect(db.prepare("SELECT * FROM events WHERE type='task.submitted'").all()).toHaveLength(1);
  await expect(resumeWave(db, paths, config, state.runId)).rejects.toThrow(/completed/);
});
it.each(['worker_running', 'gate_running'])(
  'does not repeat uncertain calls at %s',
  async (stage) => {
    const { db, paths, config, create, repo } = use();
    create('A');
    crash(repo, stage);
    await expect(resumeWave(db, paths, config)).rejects.toThrow(/Unknown external result/);
    expect(getTaskById(db, 'A')?.status).toBe('in_progress');
    const status = spawnSync(process.execPath, [bin, '--json', 'wave', 'status'], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(status.status, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout).state).toBe('failed');
  },
);
it('excludes concurrent resume and cancels an owned run', async () => {
  const { db, paths, config, create } = use();
  create('A');
  const running = runExecutionWave(db, paths, config, {
    target: 'claude',
    commandOverride: 'node -e "setTimeout(()=>{},30000)"',
  });
  const { runId } = waveStatus(db)!;
  await expect(resumeWave(db, paths, config, runId)).rejects.toThrow(/running/);
  cancelWave(db, runId);
  await expect(running).rejects.toThrow(/cancelled/);
  expect(waveStatus(db, runId)?.state).toBe('cancelled');
  expect(getTaskById(db, 'A')?.steps.some((step) => step.done)).toBe(false);
});
it.each(['review_running', 'reviewed', 'merge_ready'])(
  'recovers L2 at %s without duplicating a verdict',
  async (stage) => {
    const { db, paths, config, create, repo } = use();
    create('A', { rigor: 'L2' });
    transitionTask(db, paths, config, 'A', 'ready', 'architect', 'architect');
    vi.stubEnv(
      'LATTICE_RELAY_CMD_CODEX',
      `printf '%s' '{"decision":"approve","summary":"Checked report","findings":[]}'`,
    );
    crash(repo, stage);
    if (stage === 'review_running') {
      await expect(resumeWave(db, paths, config)).rejects.toThrow(/Inspect review/);
      expect(getTaskById(db, 'A')?.status).toBe('reviewing');
      return;
    }
    expect((await resumeWave(db, paths, config)).state).toBe('completed');
    expect(
      db.prepare("SELECT verification_source FROM verdicts WHERE kind='verify'").all(),
    ).toEqual([{ verification_source: 'automatic' }]);
    expect(db.prepare("SELECT * FROM verdicts WHERE kind='review'").all()).toHaveLength(1);
  },
);
