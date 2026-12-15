import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  applyRuleGraduations,
  archiveTask,
  buildTaskExplainBrief,
  buildTaskReplay,
  cancelTask,
  computeExecutionWaves,
  computeNextAction,
  detectInstalledHeadlessClients,
  ensureSynced,
  forkFromCheckpoint,
  getMergeTargetBranch,
  getAllRegisteredRepoStatuses,
  getGlobalRoutingPath,
  getHeadSha,
  getLatestWaveRun,
  getLocalRoutingPath,
  getModelTelemetryStats,
  getRepoStats,
  getRepoStatus,
  getTaskById,
  getTaskCostSummary,
  getWorkerLogPath,
  HarnessModeSchema,
  listWorkflowTasks,
  listCheckpoints,
  listLeases,
  listManagedWorktrees,
  listSpecs,
  listStaleClaims,
  listStateFacts,
  listVaccineCandidates,
  loadConfig,
  loadLocalIdentity,
  loadRoutingFile,
  openStateDb,
  proposeRuleGraduations,
  readRegistry,
  reapStaleClaims,
  recordVerdict,
  releaseTask,
  repairRepoDoctor,
  resolveActiveTask,
  resolveEffectiveProfile,
  resolveEffectiveRoute,
  validateWaveRouteReadiness,
  resolveRepoPaths,
  resolveTaskGitContext,
  runExecutionWave,
  runGit,
  runRepoDoctor,
  saveLocalIdentity,
  saveRoutingFile,
  searchMemoryHybrid,
  type RelayTarget,
  type Role,
  type VerdictFinding,
  type WaveRunSummary,
} from '@lattice/core';
import { renderWarRoomHtml } from './html.js';

interface ParsedDiffLine {
  kind: 'ctx' | 'add' | 'del' | 'hunk';
  newLine: number | null;
  text: string;
}

interface ParsedDiffFile {
  file: string;
  lines: ParsedDiffLine[];
}

function parseUnifiedDiff(raw: string): ParsedDiffFile[] {
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let newLineNo = 0;

  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      current = { file: m?.[2] ?? 'unknown', lines: [] };
      files.push(current);
      newLineNo = 0;
      continue;
    }
    if (!current) continue;
    if (line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('index ')) continue;
    const hunkM = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkM?.[1]) {
      newLineNo = Number.parseInt(hunkM[1], 10);
      current.lines.push({ kind: 'hunk', newLine: null, text: line });
      continue;
    }
    if (line.startsWith('+')) {
      current.lines.push({ kind: 'add', newLine: newLineNo, text: line });
      newLineNo += 1;
    } else if (line.startsWith('-')) {
      current.lines.push({ kind: 'del', newLine: null, text: line });
    } else if (line.startsWith(' ')) {
      current.lines.push({ kind: 'ctx', newLine: newLineNo, text: line });
      newLineNo += 1;
    }
    if (current.lines.length >= 250) break;
  }
  return files;
}

export interface WarRoomServerHandle {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface WaveJobState {
  running: boolean;
  startedAt?: string;
  finishedAt?: string;
  lastResult?: WaveRunSummary;
  lastError?: string;
}

function isLoopbackHostname(hostname: string, boundHost?: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]' || lower === '::1') {
    return true;
  }
  return Boolean(boundHost && lower === boundHost.toLowerCase());
}

function isAllowedHostHeader(hostHeader: string | undefined, boundHost: string): boolean {
  if (!hostHeader) return false;
  try {
    const u = new URL(`http://${hostHeader}`);
    return isLoopbackHostname(u.hostname, boundHost);
  } catch {
    return false;
  }
}

function isAllowedLoopbackOrigin(originHeader: string | undefined, boundHost: string): boolean {
  if (!originHeader) return true; // Non-browser clients / same-origin CLI tests
  try {
    const u = new URL(originHeader);
    return (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      isLoopbackHostname(u.hostname, boundHost)
    );
  } catch {
    return false;
  }
}

function resolveAllowedRepoPaths(requestedRepo: string | undefined, defaultCwd: string) {
  const defaultPaths = resolveRepoPaths(defaultCwd);
  const target =
    typeof requestedRepo === 'string' && requestedRepo.trim() ? requestedRepo.trim() : defaultCwd;
  const candidate = resolveRepoPaths(target);

  const isDefault = candidate.mainRepoRoot === defaultPaths.mainRepoRoot;
  if (!isDefault) {
    const registered = readRegistry().repos;
    const isRegistered = registered.some((r) => {
      try {
        return resolveRepoPaths(r.path).mainRepoRoot === candidate.mainRepoRoot;
      } catch {
        return false;
      }
    });
    if (!isRegistered) {
      throw new HttpError(403, `Forbidden repository path (not registered in Lattice): ${target}`);
    }
  }
  if (!fs.existsSync(candidate.latticeDir)) {
    throw new HttpError(
      400,
      `Repository is not initialized with Lattice (.lattice/ not found): ${candidate.mainRepoRoot}`,
    );
  }
  return candidate;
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

function buildSnapshotForRepo(
  targetCwd: string,
  defaultCwd: string,
  waveJobs: Map<string, WaveJobState>,
) {
  const paths = resolveAllowedRepoPaths(targetCwd, defaultCwd);
  const config = loadConfig(paths);
  const db = openStateDb(paths.stateDbPath);
  try {
    if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
    const status = getRepoStatus(db, paths);
    const stats = getRepoStats(db, paths);
    const modelTelemetry = getModelTelemetryStats(db);
    const tasks = listWorkflowTasks(db, paths);
    const specs = listSpecs(db, paths);
    const worktrees = listManagedWorktrees(db);
    const leases = listLeases(db);
    const facts = listStateFacts(db, 30);
    const checkpoints = listCheckpoints(db, undefined, 25);
    const graduationCandidates = proposeRuleGraduations(db, config, { minHits: 3 });
    const vaccineCandidates = listVaccineCandidates(db, 10);
    const wavePlan = computeExecutionWaves(tasks, {
      includeDraft: true,
      targetBranch: getMergeTargetBranch(paths),
    });
    const staleClaims = listStaleClaims(db);
    const activeWaveRun = getLatestWaveRun(db);
    const doctor = runRepoDoctor(db, paths);
    const identity = loadLocalIdentity(paths);
    const activeTask = resolveActiveTask(db, paths, identity.actor);
    const profile = resolveEffectiveProfile(db, paths, config, identity, activeTask, {
      client: identity.client,
    });
    const detectedClients = detectInstalledHeadlessClients();
    const route = resolveEffectiveRoute(paths, config, detectedClients, {
      localIdentityMode: identity.mode,
    });
    const waveJob = waveJobs.get(paths.mainRepoRoot) ?? { running: false };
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
        waveJob,
        profile,
        route,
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
  /** Test-only opt-in allowing commandOverride on POST /api/RunWave (disabled by default) */
  allowCommandOverride?: boolean;
}): Promise<WarRoomServerHandle> {
  const defaultCwd = opts.cwd;
  const host = opts.host ?? '127.0.0.1';
  const requestedPort = opts.port ?? 4173;
  const allowCommandOverride = Boolean(opts.allowCommandOverride);
  const html = renderWarRoomHtml();
  const sseCleanups = new Set<() => void>();
  const waveJobs = new Map<string, WaveJobState>();

  const server = http.createServer(async (req, res) => {
    try {
      // Defend against DNS rebinding on all GET/POST endpoints
      if (!isAllowedHostHeader(req.headers.host, host)) {
        sendJson(res, 403, { error: 'Forbidden non-loopback Host header' });
        return;
      }

      const url = new URL(req.url ?? '/', `http://${host}`);
      const repoParam = url.searchParams.get('repo') || defaultCwd;

      // Reject cross-site API or mutation requests from non-loopback origins
      if (
        (req.method === 'POST' || url.pathname.startsWith('/api/')) &&
        !isAllowedLoopbackOrigin(req.headers.origin, host)
      ) {
        sendJson(res, 403, { error: 'Forbidden cross-origin API request' });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy':
            "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/GetSnapshot') {
        sendJson(res, 200, buildSnapshotForRepo(repoParam, defaultCwd, waveJobs));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/GetWaveStatus') {
        const paths = resolveAllowedRepoPaths(repoParam, defaultCwd);
        const db = openStateDb(paths.stateDbPath);
        try {
          sendJson(res, 200, {
            repoRoot: paths.mainRepoRoot,
            waveJob: waveJobs.get(paths.mainRepoRoot) ?? { running: false },
            activeWaveRun: getLatestWaveRun(db),
          });
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/SearchMemory') {
        const q = (url.searchParams.get('q') ?? '').trim();
        const paths = resolveAllowedRepoPaths(repoParam, defaultCwd);
        const config = loadConfig(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
          const hits = q ? await searchMemoryHybrid(db, paths, q, 20, config) : [];
          sendJson(res, 200, { query: q, hits });
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/WavePlan') {
        const paths = resolveAllowedRepoPaths(repoParam, defaultCwd);
        const config = loadConfig(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
          const tasks = listWorkflowTasks(db, paths);
          sendJson(res, 200, {
            wavePlan: computeExecutionWaves(tasks, {
              includeDraft: true,
              targetBranch: getMergeTargetBranch(paths),
            }),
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
        const paths = resolveAllowedRepoPaths(repoParam, defaultCwd);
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
          const cost = getTaskCostSummary(db, taskId);
          const hasWorkerLog = fs.existsSync(getWorkerLogPath(paths, taskId));
          sendJson(res, 200, { task, explain, replay, cost, hasWorkerLog });
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/GetTaskDiff') {
        const taskId = url.searchParams.get('taskId');
        if (!taskId) {
          sendJson(res, 400, { error: 'taskId query parameter is required' });
          return;
        }
        const paths = resolveAllowedRepoPaths(repoParam, defaultCwd);
        const config = loadConfig(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
          const task = getTaskById(db, taskId);
          if (!task) {
            sendJson(res, 404, { error: `Task not found: ${taskId}` });
            return;
          }
          const gitCtx = resolveTaskGitContext(paths, task);
          let diffRes = { ok: false, stdout: '', stderr: '', status: 1 };
          if (paths.isGitRepo && gitCtx.touchedFiles.length > 0) {
            const cwdHead = getHeadSha(gitCtx.gitCwd);
            const useRange =
              gitCtx.headSha !== 'NO_GIT' &&
              gitCtx.headSha !== 'UNBORN' &&
              gitCtx.headSha !== cwdHead;
            diffRes = useRange
              ? runGit(gitCtx.gitCwd, [
                  'diff',
                  '-U3',
                  `${gitCtx.baseSha}..${gitCtx.headSha}`,
                  '--',
                  '.',
                  ':!.lattice',
                ])
              : runGit(gitCtx.gitCwd, ['diff', '-U3', gitCtx.baseSha, '--', '.', ':!.lattice']);
          }
          const files = diffRes.ok ? parseUnifiedDiff(diffRes.stdout) : [];
          sendJson(res, 200, { taskId, baseRef: gitCtx.baseSha, files });
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/StreamWorkerLog') {
        const taskId = url.searchParams.get('taskId');
        if (!taskId) {
          sendJson(res, 400, { error: 'taskId query parameter is required' });
          return;
        }
        const paths = resolveAllowedRepoPaths(repoParam, defaultCwd);
        const logPath = getWorkerLogPath(paths, taskId);

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });

        let offset = 0;
        const sendTail = () => {
          try {
            if (!fs.existsSync(logPath)) return;
            const st = fs.statSync(logPath);
            if (st.size < offset) offset = 0;
            if (st.size === offset) return;
            const delta = st.size - offset;
            const buf = Buffer.alloc(delta);
            const fd = fs.openSync(logPath, 'r');
            try {
              const n = fs.readSync(fd, buf, 0, delta, offset);
              offset += n;
              res.write(
                `data: ${JSON.stringify({ chunk: buf.subarray(0, n).toString('utf8') })}\n\n`,
              );
            } finally {
              fs.closeSync(fd);
            }
          } catch {
            // Keep stream alive
          }
        };

        res.write(
          `event: connected\ndata: ${JSON.stringify({ taskId, exists: fs.existsSync(logPath) })}\n\n`,
        );
        sendTail();

        const timer = setInterval(sendTail, 750);
        const cleanup = () => clearInterval(timer);
        sseCleanups.add(cleanup);
        req.on('close', () => {
          cleanup();
          sseCleanups.delete(cleanup);
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/SubscribeEvents') {
        const initPaths = resolveAllowedRepoPaths(repoParam, defaultCwd);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write('event: connected\ndata: {"ok":true}\n\n');
        let lastSig = '';
        let debounceTimer: ReturnType<typeof setTimeout> | null = null;
        const watchers: fs.FSWatcher[] = [];

        const checkAndPush = () => {
          try {
            const db = openStateDb(initPaths.stateDbPath);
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
        };

        const schedulePush = () => {
          if (debounceTimer) return;
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            checkAndPush();
          }, 250);
        };

        // Prefer event-driven fs.watch on .lattice/ and .lattice/.local/ with 5s fallback heartbeat
        for (const watchDir of [initPaths.latticeDir, initPaths.localDir]) {
          if (fs.existsSync(watchDir)) {
            try {
              watchers.push(fs.watch(watchDir, { persistent: false }, schedulePush));
            } catch {
              // Non-fatal on filesystems without fs.watch
            }
          }
        }
        const heartbeat = setInterval(checkAndPush, 5000);
        const cleanup = () => {
          clearInterval(heartbeat);
          if (debounceTimer) clearTimeout(debounceTimer);
          for (const w of watchers) {
            try {
              w.close();
            } catch {
              // Ignore
            }
          }
        };
        sseCleanups.add(cleanup);
        req.on('close', () => {
          cleanup();
          sseCleanups.delete(cleanup);
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/RecordVerdict') {
        const body = await readJsonBody(req);
        const targetRepo = typeof body.repo === 'string' ? body.repo : defaultCwd;
        const paths = resolveAllowedRepoPaths(targetRepo, defaultCwd);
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
        const paths = resolveAllowedRepoPaths(targetRepo, defaultCwd);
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
        const paths = resolveAllowedRepoPaths(targetRepo, defaultCwd);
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
        const paths = resolveAllowedRepoPaths(targetRepo, defaultCwd);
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
        const paths = resolveAllowedRepoPaths(targetRepo, defaultCwd);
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
        const paths = resolveAllowedRepoPaths(targetRepo, defaultCwd);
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

      if (req.method === 'POST' && url.pathname === '/api/CancelTask') {
        const body = await readJsonBody(req);
        const targetRepo = typeof body.repo === 'string' ? body.repo : defaultCwd;
        const paths = resolveAllowedRepoPaths(targetRepo, defaultCwd);
        const config = loadConfig(paths);
        const identity = loadLocalIdentity(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
          const task = cancelTask(db, paths, config, {
            taskId: String(body.taskId ?? ''),
            actor: identity.actor,
            role: 'admin',
            reason: typeof body.reason === 'string' ? body.reason : 'Cancelled via War Room UI',
            force: Boolean(body.force),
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
        const paths = resolveAllowedRepoPaths(targetRepo, defaultCwd);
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

      if (req.method === 'POST' && url.pathname === '/api/SetMode') {
        const body = await readJsonBody(req);
        const targetRepo = typeof body.repo === 'string' ? body.repo : defaultCwd;
        const parsedMode = HarnessModeSchema.safeParse(String(body.mode ?? '').toLowerCase());
        if (!parsedMode.success) {
          sendJson(res, 400, { error: "Invalid mode. Choose one of: 'auto', 'quiet', 'strict'." });
          return;
        }
        const scope = body.scope === 'global' ? 'global' : 'local';
        const paths = resolveAllowedRepoPaths(targetRepo, defaultCwd);
        if (scope === 'global') {
          const globalPath = getGlobalRoutingPath();
          const prev = loadRoutingFile(globalPath) ?? {};
          saveRoutingFile(globalPath, { ...prev, mode: parsedMode.data });
        } else {
          const identity = loadLocalIdentity(paths);
          saveLocalIdentity(paths, { ...identity, mode: parsedMode.data });
        }
        const config = loadConfig(paths);
        const identity = loadLocalIdentity(paths);
        const db = openStateDb(paths.stateDbPath);
        try {
          const task = resolveActiveTask(db, paths, identity.actor);
          const profile = resolveEffectiveProfile(db, paths, config, identity, task, {
            client: identity.client,
          });
          sendJson(res, 200, { scope, mode: parsedMode.data, profile });
        } finally {
          db.close();
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/SetRoute') {
        const body = await readJsonBody(req);
        const targetRepo = typeof body.repo === 'string' ? body.repo : defaultCwd;
        const paths = resolveAllowedRepoPaths(targetRepo, defaultCwd);
        const scope = body.scope === 'local' ? 'local' : 'global';
        const targetPath = scope === 'local' ? getLocalRoutingPath(paths) : getGlobalRoutingPath();
        const prev = loadRoutingFile(targetPath) ?? { version: 1, workerProfiles: {}, drivers: {} };

        const l1Worker =
          typeof body.l1Worker === 'string' && body.l1Worker.trim()
            ? body.l1Worker.trim()
            : prev.l1Worker;
        const l2Worker =
          typeof body.l2Worker === 'string' && body.l2Worker.trim()
            ? body.l2Worker.trim()
            : prev.l2Worker;
        const defaultWorker =
          typeof body.defaultWorker === 'string' && body.defaultWorker.trim()
            ? body.defaultWorker.trim()
            : (l1Worker ?? prev.defaultWorker);
        let reviewer = prev.reviewer;
        if (body.reviewer === null || body.reviewer === '' || body.reviewer === 'none') {
          reviewer = 'none';
        } else if (typeof body.reviewer === 'string' && body.reviewer.trim()) {
          reviewer = body.reviewer.trim();
        }
        const autoMerge = typeof body.autoMerge === 'boolean' ? body.autoMerge : prev.autoMerge;
        const concurrency =
          typeof body.concurrency === 'number' &&
          Number.isInteger(body.concurrency) &&
          body.concurrency > 0
            ? body.concurrency
            : prev.concurrency;

        const saved = saveRoutingFile(targetPath, {
          ...prev,
          defaultWorker,
          l1Worker,
          l2Worker,
          reviewer,
          autoMerge,
          concurrency,
        });
        const config = loadConfig(paths);
        const identity = loadLocalIdentity(paths);
        const resolved = resolveEffectiveRoute(paths, config, detectInstalledHeadlessClients(), {
          localIdentityMode: identity.mode,
        });
        sendJson(res, 200, { scope, path: targetPath, saved, resolved });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/RunWave') {
        const body = await readJsonBody(req);
        const targetRepo = typeof body.repo === 'string' ? body.repo : defaultCwd;
        const paths = resolveAllowedRepoPaths(targetRepo, defaultCwd);
        const rawCmdOverride =
          typeof body.commandOverride === 'string' && body.commandOverride.trim()
            ? body.commandOverride
            : undefined;
        const rawRevCmdOverride =
          typeof body.reviewCommandOverride === 'string' && body.reviewCommandOverride.trim()
            ? body.reviewCommandOverride
            : undefined;
        if ((rawCmdOverride || rawRevCmdOverride) && !allowCommandOverride) {
          sendJson(res, 403, {
            error:
              'Arbitrary commandOverride is disabled on the War Room HTTP API; configure a driver via `lt route add-driver` instead.',
          });
          return;
        }
        const config = loadConfig(paths);
        const identity = loadLocalIdentity(paths);
        const dryRun = Boolean(body.dryRun);
        const route = resolveEffectiveRoute(paths, config, detectInstalledHeadlessClients(), {
          target: typeof body.target === 'string' ? body.target : undefined,
          l1Target: typeof body.l1Target === 'string' ? body.l1Target : undefined,
          l2Target: typeof body.l2Target === 'string' ? body.l2Target : undefined,
          reviewTarget: typeof body.reviewTarget === 'string' ? body.reviewTarget : undefined,
          autoMerge: typeof body.autoMerge === 'boolean' ? body.autoMerge : undefined,
          concurrency: typeof body.concurrency === 'number' ? body.concurrency : undefined,
          localIdentityMode: identity.mode,
        });

        const readiness = validateWaveRouteReadiness(route, {
          dryRun,
          hasExplicitTarget: Boolean(body.target || body.l1Target || body.l2Target),
          hasCommandOverride: Boolean(rawCmdOverride),
        });
        if (!readiness.ok) {
          sendJson(res, 400, { error: readiness.error });
          return;
        }

        const waveOpts = {
          target: route.defaultWorker as RelayTarget,
          l1Target: route.l1Worker as RelayTarget,
          l2Target: route.l2Worker as RelayTarget,
          reviewTarget:
            body.noReview === true ? undefined : (route.reviewer as RelayTarget | undefined),
          workerProfiles: route.workerProfiles,
          actor: identity.actor,
          concurrency: route.concurrency,
          maxRepairRounds: route.maxRepairRounds,
          mutate: Boolean(body.mutate),
          autoMerge: route.autoMerge,
          commandOverride: rawCmdOverride,
          reviewCommandOverride: rawRevCmdOverride,
          dryRun,
        };

        if (dryRun) {
          const db = openStateDb(paths.stateDbPath);
          try {
            if (config.syncMode === 'git') ensureSynced(db, paths.streamPath);
            const result = await runExecutionWave(db, paths, config, waveOpts);
            sendJson(res, 200, { dryRun: true, result, route });
          } finally {
            db.close();
          }
          return;
        }

        const repoKey = paths.mainRepoRoot;
        const existingJob = waveJobs.get(repoKey);
        if (existingJob?.running) {
          sendJson(res, 409, { error: 'A wave run is already in progress for this repository.' });
          return;
        }

        const startedAt = new Date().toISOString();
        waveJobs.set(repoKey, { running: true, startedAt });

        void (async () => {
          const bgDb = openStateDb(paths.stateDbPath);
          try {
            if (config.syncMode === 'git') ensureSynced(bgDb, paths.streamPath);
            const result = await runExecutionWave(bgDb, paths, config, waveOpts);
            waveJobs.set(repoKey, {
              running: false,
              startedAt,
              finishedAt: new Date().toISOString(),
              lastResult: result,
            });
          } catch (err) {
            waveJobs.set(repoKey, {
              running: false,
              startedAt,
              finishedAt: new Date().toISOString(),
              lastError: err instanceof Error ? err.message : String(err),
            });
          } finally {
            bgDb.close();
          }
        })();

        sendJson(res, 202, { accepted: true, running: true, startedAt, route });
        return;
      }

      sendJson(res, 404, { error: `Not found: ${url.pathname}` });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 400;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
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
        for (const fn of sseCleanups) fn();
        sseCleanups.clear();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
