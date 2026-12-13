import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  applyRuleGraduations,
  archiveTask,
  buildTaskExplainBrief,
  buildTaskReplay,
  computeExecutionWaves,
  computeNextAction,
  ensureSynced,
  forkFromCheckpoint,
  getAllRegisteredRepoStatuses,
  getLatestWaveRun,
  getModelTelemetryStats,
  getRepoStats,
  getRepoStatus,
  getTaskById,
  listAllTasks,
  listCheckpoints,
  listLeases,
  listManagedWorktrees,
  listSpecs,
  listStaleClaims,
  listStateFacts,
  listVaccineCandidates,
  loadConfig,
  loadLocalIdentity,
  openStateDb,
  proposeRuleGraduations,
  reapStaleClaims,
  recordVerdict,
  releaseTask,
  repairRepoDoctor,
  resolveRepoPaths,
  runRepoDoctor,
  searchMemory,
  type Role,
  type VerdictFinding,
} from '@lattice/core';
import { renderWarRoomHtml } from './html.js';

export interface WarRoomServerHandle {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function buildSnapshotForRepo(targetCwd: string) {
  const paths = resolveRepoPaths(targetCwd);
  const config = loadConfig(paths);
  const db = openStateDb(paths.stateDbPath);
  try {
    if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
    const status = getRepoStatus(db, paths);
    const stats = getRepoStats(db, paths);
    const modelTelemetry = getModelTelemetryStats(db);
    const tasks = listAllTasks(db);
    const specs = listSpecs(db, paths);
    const worktrees = listManagedWorktrees(db);
    const leases = listLeases(db);
    const facts = listStateFacts(db, 30);
    const checkpoints = listCheckpoints(db, undefined, 25);
    const graduationCandidates = proposeRuleGraduations(db, config, { minHits: 3 });
    const vaccineCandidates = listVaccineCandidates(db, 10);
    const wavePlan = computeExecutionWaves(tasks, { includeDraft: true });
    const staleClaims = listStaleClaims(db);
    const activeWaveRun = getLatestWaveRun(db);
    const doctor = runRepoDoctor(db, paths);
    const identity = loadLocalIdentity(paths);
    const nextAction = computeNextAction(db, paths, config, identity.actor);

    const registered = getAllRegisteredRepoStatuses();
    const repos = registered.some((r) => r.repoRoot === status.repoRoot)
      ? registered
      : [status, ...registered];

    return {
      repos,
      activeRepo: {
        repoRoot: paths.mainRepoRoot,
        status,
        stats,
        modelTelemetry,
        tasks,
        wavePlan,
        staleClaims,
        activeWaveRun,
        specs,
        worktrees,
        leases,
        facts,
        checkpoints,
        graduationCandidates,
        vaccineCandidates,
        doctor,
        nextAction,
      },
    };
  } finally {
    db.close();
  }
}

/**
 * Starts the zero-dependency local Lattice War Room Control Plane (`node:http` + SSE),
 * bound strictly to loopback (`127.0.0.1`) by default.
 */
export async function startWarRoomServer(opts: {
  cwd: string;
  host?: string;
  port?: number;
}): Promise<WarRoomServerHandle> {
  const defaultCwd = opts.cwd;
  const host = opts.host ?? '127.0.0.1';
  const requestedPort = opts.port ?? 4173;
  const html = renderWarRoomHtml();
  const sseTimers = new Set<ReturnType<typeof setInterval>>();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${host}`);
      const repoParam = url.searchParams.get('repo') || defaultCwd;

      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy':
            "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'",
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/GetSnapshot') {
        sendJson(res, 200, buildSnapshotForRepo(repoParam));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/SearchMemory') {
        const q = (url.searchParams.get('q') ?? '').trim();
        const paths = resolveRepoPaths(repoParam);
        const config = loadConfig(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
          const hits = q ? searchMemory(db, paths, q, 20, config) : [];
          sendJson(res, 200, { query: q, hits });
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/WavePlan') {
        const paths = resolveRepoPaths(repoParam);
        const config = loadConfig(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
          const tasks = listAllTasks(db);
          sendJson(res, 200, {
            wavePlan: computeExecutionWaves(tasks, { includeDraft: true }),
            staleClaims: listStaleClaims(db),
            activeWaveRun: getLatestWaveRun(db),
          });
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/GetTaskDetail') {
        const taskId = url.searchParams.get('taskId');
        if (!taskId) {
          sendJson(res, 400, { error: 'taskId query parameter is required' });
          return;
        }
        const paths = resolveRepoPaths(repoParam);
        const config = loadConfig(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
          const task = getTaskById(db, taskId);
          if (!task) {
            sendJson(res, 404, { error: `Task not found: ${taskId}` });
            return;
          }
          const explain = buildTaskExplainBrief(db, paths, config, taskId);
          const replay = buildTaskReplay(db, taskId, 80);
          sendJson(res, 200, { task, explain, replay });
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/SubscribeEvents') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write('event: connected\ndata: {"ok":true}\n\n');
        let lastSig = '';
        const timer = setInterval(() => {
          try {
            const paths = resolveRepoPaths(repoParam);
            const db = openStateDb(paths.stateDbPath);
            try {
              const row = db
                .prepare('SELECT COUNT(*) AS cnt, MAX(ts) AS last_ts FROM events')
                .get() as { cnt: number; last_ts: string | null };
              const sig = `${row.cnt}:${row.last_ts ?? ''}`;
              if (sig !== lastSig) {
                lastSig = sig;
                res.write(`data: ${JSON.stringify({ sig })}\n\n`);
              }
            } finally {
              db.close();
            }
          } catch {
            // Keep stream alive
          }
        }, 2000);
        sseTimers.add(timer);
        req.on('close', () => {
          clearInterval(timer);
          sseTimers.delete(timer);
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/RecordVerdict') {
        const body = await readJsonBody(req);
        const targetRepo = typeof body.repo === 'string' ? body.repo : defaultCwd;
        const paths = resolveRepoPaths(targetRepo);
        const config = loadConfig(paths);
        const identity = loadLocalIdentity(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
          const result = recordVerdict(db, paths, config, {
            taskId: String(body.taskId ?? ''),
            kind: body.kind === 'verify' ? 'verify' : 'review',
            decision: body.decision === 'reject' ? 'reject' : 'approve',
            actor: typeof body.actor === 'string' ? body.actor : identity.actor,
            role: (typeof body.role === 'string' ? body.role : 'admin') as Role,
            modelFamily: identity.modelFamily,
            summary: typeof body.summary === 'string' ? body.summary : '',
            findings: Array.isArray(body.findings) ? (body.findings as VerdictFinding[]) : [],
          });
          sendJson(res, 200, result);
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/ForkCheckpoint') {
        const body = await readJsonBody(req);
        const targetRepo = typeof body.repo === 'string' ? body.repo : defaultCwd;
        const paths = resolveRepoPaths(targetRepo);
        const config = loadConfig(paths);
        const identity = loadLocalIdentity(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          const result = forkFromCheckpoint(db, paths, config, {
            checkpointId: String(body.checkpointId ?? ''),
            actor: identity.actor,
            reason: String(body.reason ?? 'Forked via War Room UI'),
            lessonRule: typeof body.lessonRule === 'string' ? body.lessonRule : undefined,
          });
          sendJson(res, 200, result);
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/ArchiveTask') {
        const body = await readJsonBody(req);
        const targetRepo = typeof body.repo === 'string' ? body.repo : defaultCwd;
        const paths = resolveRepoPaths(targetRepo);
        const config = loadConfig(paths);
        const identity = loadLocalIdentity(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          const result = archiveTask(
            db,
            paths,
            config,
            String(body.taskId ?? ''),
            identity.actor,
            Boolean(body.force),
          );
          sendJson(res, 200, result);
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/GraduateVaccines') {
        const body = await readJsonBody(req);
        const targetRepo = typeof body.repo === 'string' ? body.repo : defaultCwd;
        const paths = resolveRepoPaths(targetRepo);
        const config = loadConfig(paths);
        const identity = loadLocalIdentity(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          const result = applyRuleGraduations(db, paths, config, {
            minHits: typeof body.minHits === 'number' ? body.minHits : 3,
            actor: identity.actor,
          });
          sendJson(res, 200, result);
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/DoctorFix') {
        const body = await readJsonBody(req);
        const targetRepo = typeof body.repo === 'string' ? body.repo : defaultCwd;
        const paths = resolveRepoPaths(targetRepo);
        const config = loadConfig(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          const result = repairRepoDoctor(db, paths, config);
          sendJson(res, 200, result);
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/ReleaseTask') {
        const body = await readJsonBody(req);
        const targetRepo = typeof body.repo === 'string' ? body.repo : defaultCwd;
        const paths = resolveRepoPaths(targetRepo);
        const config = loadConfig(paths);
        const identity = loadLocalIdentity(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
          const task = releaseTask(db, paths, config, {
            taskId: String(body.taskId ?? ''),
            actor: identity.actor,
            role: 'admin',
            reason: typeof body.reason === 'string' ? body.reason : 'Released via War Room UI',
            force: true,
          });
          sendJson(res, 200, { task });
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/ReapClaims') {
        const body = await readJsonBody(req);
        const targetRepo = typeof body.repo === 'string' ? body.repo : defaultCwd;
        const paths = resolveRepoPaths(targetRepo);
        const config = loadConfig(paths);
        const identity = loadLocalIdentity(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
          const result = reapStaleClaims(db, paths, config, {
            actor: identity.actor,
            dryRun: Boolean(body.dryRun),
          });
          sendJson(res, 200, result);
        } finally {
          db.close();
        }
        return;
      }

      sendJson(res, 404, { error: `Not found: ${url.pathname}` });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const url = `http://${host}:${port}`;

  return {
    server,
    host,
    port,
    url,
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const t of sseTimers) clearInterval(t);
        sseTimers.clear();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
