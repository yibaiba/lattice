import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  appendEvent,
  compactMemory,
  createCheckpoint,
  ensureSynced,
  evaluateHookEvent,
  listCheckpointRefs,
  listOrphanCheckpointRefs,
  loadConfig,
  loadLocalIdentity,
  openStateDb,
  pruneCheckpoints,
  readLogLines,
  redactSecrets,
  repairRepoDoctor,
  resolveRepoPaths,
  rollbackToCheckpoint,
  runRepoDoctor,
  saveSessionMemory,
  storeLogOutput,
  withFileLock,
} from '@lattice/core';

const tempDirs: string[] = [];

function makeTempRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Tester',
    GIT_AUTHOR_EMAIL: 'tester@example.com',
    GIT_COMMITTER_NAME: 'Tester',
    GIT_COMMITTER_EMAIL: 'tester@example.com',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/app.ts'), 'export const version = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, env });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('P4-A: GC-Safe Checkpoints, Locked Incremental Stream Sync & Secret Redaction', () => {
  it('anchors shadow checkpoints under refs/lattice/checkpoints/* so they survive git gc --prune=now and prunes cleanly', () => {
    const repo = makeTempRepo('lattice-p4a-ckpt-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'alice', targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      // Modify file and create a shadow checkpoint (uncommitted working tree state)
      fs.writeFileSync(path.join(repo, 'src/app.ts'), 'export const version = 2;\n', 'utf8');
      const ckpt1 = createCheckpoint(db, paths, { label: 'v2-snapshot' });

      // Verify Git ref anchors treeSha without touching branches/staging
      const refs = listCheckpointRefs(repo);
      expect(refs.some((r) => r.id === ckpt1.id && r.sha === ckpt1.treeSha)).toBe(true);

      // Overwrite working tree and run aggressive `git gc --prune=now`
      fs.writeFileSync(path.join(repo, 'src/app.ts'), 'export const version = 999;\n', 'utf8');
      execFileSync('git', ['gc', '--prune=now'], { cwd: repo, stdio: 'ignore' });

      // Rollback to ckpt1 MUST succeed even after aggressive GC!
      const rb = rollbackToCheckpoint(db, paths, ckpt1.id, true);
      expect(rb.applied).toBe(true);
      expect(fs.readFileSync(path.join(repo, 'src/app.ts'), 'utf8')).toContain('version = 2');

      // Create an extra checkpoint + orphan ref, verify doctor detects and prune cleans both
      const ckpt2 = createCheckpoint(db, paths, { label: 'v3-snapshot' });
      execFileSync('git', ['update-ref', 'refs/lattice/checkpoints/ckpt-orphan', ckpt2.treeSha], {
        cwd: repo,
      });
      expect(listOrphanCheckpointRefs(db, paths)).toContain('refs/lattice/checkpoints/ckpt-orphan');
      const docBefore = runRepoDoctor(db, paths).find((c) => c.name === 'checkpoint-refs');
      expect(docBefore?.ok).toBe(false);

      const repair = repairRepoDoctor(db, paths, config);
      expect(repair.repairs.some((r) => r.includes('orphaned checkpoint'))).toBe(true);
      expect(listOrphanCheckpointRefs(db, paths)).toHaveLength(0);

      const pruned = pruneCheckpoints(db, paths, { keepLast: 1, maxAgeDays: 0 });
      expect(pruned.remainingCount).toBe(1);
      expect(pruned.prunedIds.length).toBeGreaterThanOrEqual(2);
      expect(listCheckpointRefs(repo)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('uses incremental byte-offset tail sync for append-only stream growth and locks stream compaction safely', () => {
    const repo = makeTempRepo('lattice-p4a-stream-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'alice', targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      // 1. Seed initial event
      saveSessionMemory(db, paths, config, {
        actor: 'alice',
        topicKey: 'topic:1',
        summary: 'First session event',
      });
      const firstSync = ensureSynced(db, paths.streamPath);
      expect(firstSync.skipped).toBe(true);

      // 2. Simulate an external writer appending a new line to stream.jsonl
      const externalEvt = {
        eventId: 'evt_external_tail_001',
        ts: new Date().toISOString(),
        type: 'memory.state',
        actor: 'bob',
        role: 'implementer',
        payload: { topicKey: 'tail.key', value: 'tail-value' },
      };
      fs.appendFileSync(paths.streamPath, JSON.stringify(externalEvt) + '\n', 'utf8');

      // Should hit incremental tail mode without full-file re-parse!
      const inc = ensureSynced(db, paths.streamPath);
      expect(inc.skipped).toBe(false);
      expect(inc.mode).toBe('incremental');
      expect(inc.replayed).toBe(1);

      const stateRow = db
        .prepare('SELECT value FROM memory_state WHERE topic_key = ?')
        .get('tail.key') as { value: string } | undefined;
      expect(stateRow?.value).toBe('tail-value');

      // 3. Supersede topic:1 and compact under file lock -> next sync skips cleanly
      saveSessionMemory(db, paths, config, {
        actor: 'alice',
        topicKey: 'topic:1',
        summary: 'Second session supersedes first',
      });
      const comp = compactMemory(db, paths, config);
      expect(comp.supersededSessionsPruned).toBeGreaterThanOrEqual(1);
      expect(ensureSynced(db, paths.streamPath).skipped).toBe(true);

      // 4. Verify stale lock reclamation in withFileLock
      const lockPath = path.join(repo, '.lattice/test.lock');
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, ts: 1 }), 'utf8');
      const ran = withFileLock(lockPath, () => 'acquired', { staleMs: 1000 });
      expect(ran).toBe('acquired');
      expect(fs.existsSync(lockPath)).toBe(false);

      // 5. Verify appendEvent works seamlessly after compaction
      const evt = appendEvent(db, paths.streamPath, config.syncMode, {
        type: 'memory.state',
        actor: 'alice',
        payload: { topicKey: 'post.compact', value: 'ok' },
      });
      expect(evt.eventId).toMatch(/^evt_/);
    } finally {
      db.close();
    }
  });

  it('redacts API keys, Bearer tokens, DB URLs and high-entropy secrets from logs & hook events and blocks .env shell redirection', () => {
    const repo = makeTempRepo('lattice-p4a-redact-');
    initProject({ cwd: repo, syncMode: 'git', actor: 'alice', targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);

    try {
      const fakeOpenAi = 'sk-proj-AbCdEf1234567890GhIjKlMnOpQrStUvWxYz';
      const fakeGithub = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';
      const fakeDb = 'postgres://admin:S3cr3tP4ssword99@db.internal:5432/prod';
      const rawLog = [
        'Line 1: starting build',
        `Line 2: OPENAI_API_KEY=${fakeOpenAi}`,
        `Line 3: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456`,
        `Line 4: connecting to ${fakeDb}`,
        `Line 5: gh token ${fakeGithub}`,
        'src/auth.ts(12,5): error TS2345: Type mismatch',
      ].join('\n');

      const { redacted, redactedCount } = redactSecrets(rawLog);
      expect(redactedCount).toBeGreaterThanOrEqual(4);
      expect(redacted).not.toContain(fakeOpenAi);
      expect(redacted).not.toContain(fakeGithub);
      expect(redacted).not.toContain('S3cr3tP4ssword99');
      // Line count must be preserved!
      expect(redacted.split('\n')).toHaveLength(rawLog.split('\n').length);

      const digest = storeLogOutput(db, {
        command: `TOKEN=${fakeOpenAi} pnpm test`,
        output: rawLog,
        exitCode: 1,
        durationMs: 120,
      });
      expect(digest.redactedSecretsCount).toBeGreaterThanOrEqual(4);
      expect(digest.command).not.toContain(fakeOpenAi);
      expect(digest.diagnostics.some((d) => d.code === 'TS2345')).toBe(true);

      const storedLines = readLogLines(db, digest.runId, 1, 10);
      const joined = storedLines.map((l) => l.text).join('\n');
      expect(joined).not.toContain(fakeOpenAi);
      expect(joined).not.toContain(fakeGithub);
      expect(joined).not.toContain('S3cr3tP4ssword99');
      expect(joined).toContain('[REDACTED:api-token]');

      // Shell redirection into .env must be blocked (fail-closed)
      const blockRes = evaluateHookEvent(db, paths, config, identity, {
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Bash',
        command: 'echo "SECRET=123" > .env',
      });
      expect(blockRes.decision).toBe('deny');
      expect(blockRes.ruleId).toBe('no-shell-secret-write');

      // .env.example redirection should NOT be falsely blocked
      const allowExample = evaluateHookEvent(db, paths, config, identity, {
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Bash',
        command: 'echo "SECRET=placeholder" > .env.example',
      });
      expect(allowExample.decision).toBe('allow');
    } finally {
      db.close();
    }
  });
});
