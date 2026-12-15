/**
 * Renders the zero-dependency local Lattice War Room Control Plane HTML page.
 * Uses native CSS `color-scheme: light dark` + `light-dark()` tokens with fallbacks,
 * native `<dialog>` modals via `showModal()`, and strict textContent DOM rendering (zero XSS sinks).
 */
export function renderWarRoomHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>Lattice War Room</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg-light: #f6f7f9;
      --bg-dark: #0d1117;
      --panel-light: #ffffff;
      --panel-dark: #161b22;
      --border-light: #d0d7de;
      --border-dark: #30363d;
      --text-light: #1f2328;
      --text-dark: #e6edf3;
      --muted-light: #59636e;
      --muted-dark: #8b949e;
      --accent-light: #0969da;
      --accent-dark: #58a6ff;
      --ok-light: #1a7f37;
      --ok-dark: #3fb950;
      --warn-light: #9a6700;
      --warn-dark: #d29922;
      --bad-light: #cf222e;
      --bad-dark: #f85149;

      --bg: var(--bg-light);
      --panel: var(--panel-light);
      --border: var(--border-light);
      --text: var(--text-light);
      --muted: var(--muted-light);
      --accent: var(--accent-light);
      --ok: var(--ok-light);
      --warn: var(--warn-light);
      --bad: var(--bad-light);
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: var(--bg-dark);
        --panel: var(--panel-dark);
        --border: var(--border-dark);
        --text: var(--text-dark);
        --muted: var(--muted-dark);
        --accent: var(--accent-dark);
        --ok: var(--ok-dark);
        --warn: var(--warn-dark);
        --bad: var(--bad-dark);
      }
    }

    @supports (color: light-dark(white, black)) {
      :root {
        --bg: light-dark(var(--bg-light), var(--bg-dark));
        --panel: light-dark(var(--panel-light), var(--panel-dark));
        --border: light-dark(var(--border-light), var(--border-dark));
        --text: light-dark(var(--text-light), var(--text-dark));
        --muted: light-dark(var(--muted-light), var(--muted-dark));
        --accent: light-dark(var(--accent-light), var(--accent-dark));
        --ok: light-dark(var(--ok-light), var(--ok-dark));
        --warn: light-dark(var(--warn-light), var(--warn-dark));
        --bad: light-dark(var(--bad-light), var(--bad-dark));
      }
    }

    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      font-size: 14px;
      line-height: 1.5;
    }
    code, pre {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
    }
    .shell {
      display: grid;
      grid-template-columns: 240px 1fr;
      min-height: 100vh;
    }
    aside {
      background: var(--panel);
      border-right: 1px solid var(--border);
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .brand {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-weight: 700;
      font-size: 15px;
      letter-spacing: -0.01em;
    }
    .live-dot {
      display: inline-block;
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: var(--ok);
    }
    .repo-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .repo-btn {
      text-align: left;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: transparent;
      color: var(--text);
      cursor: pointer;
    }
    .repo-btn[aria-current="true"] {
      border-color: var(--accent);
      background: color-mix(in srgb, var(--accent) 12%, transparent);
    }
    .repo-meta {
      font-size: 11px;
      color: var(--muted);
      margin-top: 2px;
    }
    main {
      padding: 20px 24px;
      display: flex;
      flex-direction: column;
      gap: 16px;
      min-width: 0;
    }
    .kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
      gap: 10px;
    }
    .kpi {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
    }
    .kpi-label { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-val { font-size: 20px; font-weight: 700; margin-top: 2px; }
    .tabs {
      display: flex;
      gap: 8px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 8px;
    }
    .tab-btn {
      padding: 6px 12px;
      border-radius: 6px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted);
      cursor: pointer;
      font-weight: 600;
    }
    .tab-btn[aria-selected="true"] {
      color: var(--text);
      border-color: var(--border);
      background: var(--panel);
    }
    .grid-2 {
      display: grid;
      grid-template-columns: minmax(300px, 1fr) minmax(360px, 1.3fr);
      gap: 16px;
      align-items: start;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px;
    }
    .card h2 {
      margin: 0 0 10px;
      font-size: 14px;
      font-weight: 700;
    }
    .task-item {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
      margin-bottom: 8px;
      cursor: pointer;
      display: block;
      width: 100%;
      text-align: left;
      background: transparent;
      color: var(--text);
    }
    .task-item[aria-selected="true"] {
      border-color: var(--accent);
      background: color-mix(in srgb, var(--accent) 10%, transparent);
    }
    .pill {
      display: inline-block;
      padding: 1px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--border);
      margin-right: 4px;
    }
    .pill-ok { color: var(--ok); border-color: var(--ok); }
    .pill-warn { color: var(--warn); border-color: var(--warn); }
    .pill-bad { color: var(--bad); border-color: var(--bad); }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin: 10px 0;
    }
    button.btn {
      padding: 6px 12px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--panel);
      color: var(--text);
      cursor: pointer;
      font-weight: 600;
    }
    button.btn-primary { background: var(--accent); color: #fff; border-color: var(--accent); }
    button.btn-danger { color: var(--bad); border-color: var(--bad); }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .control-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
      padding: 10px 14px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--panel);
    }
    .control-group {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
    }
    .mode-group {
      display: inline-flex;
      border: 1px solid var(--border);
      border-radius: 7px;
      overflow: hidden;
    }
    .mode-btn {
      padding: 5px 10px;
      border: 0;
      border-right: 1px solid var(--border);
      background: transparent;
      color: var(--muted);
      cursor: pointer;
      font: inherit;
      font-size: 12px;
      font-weight: 600;
    }
    .mode-btn:last-child { border-right: 0; }
    .mode-btn[aria-pressed="true"] {
      background: var(--accent);
      color: #fff;
    }
    .check-row {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 10px;
    }
    .check-row input[type="checkbox"] {
      width: auto;
      min-width: 16px;
      min-height: 16px;
      accent-color: var(--accent);
    }
    .check-row label {
      margin: 0;
      color: var(--text);
      font-size: 13px;
    }
    pre.box {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
      overflow-x: auto;
      white-space: pre-wrap;
      max-height: 360px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }
    th, td {
      text-align: left;
      padding: 7px 8px;
      border-bottom: 1px solid var(--border);
    }
    th { color: var(--muted); font-weight: 600; }
    .muted { color: var(--muted); }
    .status-banner {
      font-size: 12px;
      padding: 8px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--panel);
    }
    .next-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      padding: 10px 14px;
      border-radius: 10px;
      border: 1px solid var(--accent);
      background: color-mix(in srgb, var(--accent) 8%, var(--panel));
    }
    .search-row {
      display: flex;
      gap: 8px;
      margin-bottom: 10px;
    }
    .search-input {
      flex: 1;
      padding: 6px 10px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font: inherit;
    }
    .dag-wrap {
      overflow-x: auto;
      padding: 6px 0 10px;
      margin-bottom: 10px;
      border-bottom: 1px solid var(--border);
    }
    .kbd {
      display: inline-block;
      padding: 0 5px;
      font-size: 11px;
      border: 1px solid var(--border);
      border-radius: 4px;
      color: var(--muted);
    }
    dialog {
      background: var(--panel);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px;
      max-width: 480px;
      width: 92vw;
    }
    dialog:modal { overscroll-behavior: contain; }
    dialog::backdrop {
      background: rgba(0, 0, 0, 0.55);
      overflow: hidden;
      overscroll-behavior: contain;
    }
    dialog h1 { margin: 0 0 10px; font-size: 16px; }
    dialog label { display: block; font-size: 12px; color: var(--muted); margin: 8px 0 4px; }
    dialog input, dialog select, dialog textarea {
      width: 100%;
      padding: 7px 9px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font: inherit;
    }
    .dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
    .diff-file { border: 1px solid var(--border); border-radius: 8px; margin: 8px 0; overflow: hidden; }
    .diff-file-hdr { padding: 6px 10px; background: var(--bg); font-weight: 600; font-size: 12px; border-bottom: 1px solid var(--border); }
    .diff-line { display: flex; gap: 8px; padding: 1px 8px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; white-space: pre-wrap; word-break: break-all; }
    .diff-add { background: color-mix(in srgb, var(--ok) 14%, transparent); cursor: pointer; }
    .diff-add:hover { background: color-mix(in srgb, var(--ok) 24%, transparent); }
    .diff-del { background: color-mix(in srgb, var(--bad) 12%, transparent); }
    .diff-hunk { color: var(--accent); background: color-mix(in srgb, var(--accent) 8%, transparent); }
    .diff-ln { min-width: 36px; text-align: right; color: var(--muted); user-select: none; }
    .hidden { display: none; }
    @media (max-width: 860px) {
      .shell { grid-template-columns: 1fr; }
      .grid-2 { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <aside>
      <div class="brand">
        <span>Lattice War Room</span>
        <span class="live-dot" id="sse-dot" title="Live SSE connected"></span>
      </div>
      <div class="muted" style="font-size:12px;">Registered Repositories</div>
      <div class="repo-list" id="repo-list"></div>
      <button type="button" class="btn" id="refresh-btn">Refresh Now</button>
    </aside>

    <main>
      <div id="toast" class="status-banner hidden" role="status" aria-live="polite"></div>
      <section id="control-bar" class="control-bar" aria-label="Mode, Route, and Wave Controls"></section>
      <section id="wave-preview-bar" class="status-banner hidden" role="status" aria-live="polite"></section>
      <section id="next-bar" class="next-bar"></section>
      <section class="kpis" id="kpis"></section>

      <nav class="tabs" role="tablist" aria-label="War Room views">
        <button type="button" class="tab-btn" data-tab="tasks" aria-selected="true">Tasks &amp; DAG <span class="kbd">1</span></button>
        <button type="button" class="tab-btn" data-tab="specs" aria-selected="false">Specs &amp; Worktrees <span class="kbd">2</span></button>
        <button type="button" class="tab-btn" data-tab="memory" aria-selected="false">Memory &amp; Radar <span class="kbd">3</span></button>
      </nav>

      <section id="panel-tasks" class="grid-2">
        <div class="card">
          <h2>Task DAG &amp; Queue</h2>
          <div id="dag-box" class="dag-wrap"></div>
          <div id="task-list"></div>
        </div>
        <div class="card">
          <h2>Intent Review &amp; Flight Replay</h2>
          <div id="task-detail"><p class="muted">Select a task to inspect Explain Brief, Flight Replay, or record an Approve/Reject verdict.</p></div>
        </div>
      </section>

      <section id="panel-specs" class="grid-2 hidden">
        <div class="card">
          <h2>Living &amp; Change Specs</h2>
          <div id="specs-box"></div>
        </div>
        <div class="card">
          <h2>Worktrees, Locks &amp; Checkpoints</h2>
          <div id="ws-box"></div>
        </div>
      </section>

      <section id="panel-memory" class="grid-2 hidden">
        <div class="card">
          <h2>FTS5 Memory &amp; Spec Search <span class="kbd">/</span></h2>
          <form class="search-row" id="mem-search-form">
            <input id="mem-search-input" class="search-input" type="search" placeholder="Search sessions, vaccines, facts, living specs..." aria-label="Search memory" />
            <button type="submit" class="btn">Search</button>
          </form>
          <div id="mem-search-results"></div>
          <h2 style="margin-top:14px;">Model Telemetry Radar</h2>
          <div id="telemetry-box"></div>
          <h2 style="margin-top:16px;">Vaccine Graduation Queue</h2>
          <div id="grad-box"></div>
        </div>
        <div class="card">
          <h2>Pinned Bi-Temporal Facts &amp; Doctor</h2>
          <div id="facts-box"></div>
        </div>
      </section>
    </main>
  </div>

  <dialog id="route-dialog" aria-labelledby="route-title">
    <h1 id="route-title">Configure Execution Route</h1>
    <form method="dialog" id="route-form">
      <datalist id="worker-options"></datalist>
      <label for="route-l1">L1 / Default Worker</label>
      <input id="route-l1" name="l1Worker" type="text" list="worker-options" required autofocus autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="e.g. pi, local-qwen, claude" />
      <label for="route-l2">L2 Core Worker</label>
      <input id="route-l2" name="l2Worker" type="text" list="worker-options" required autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="e.g. codex, claude" />
      <label for="route-reviewer">L2 Cross-Model Reviewer (leave blank or 'none' to disable)</label>
      <input id="route-reviewer" name="reviewer" type="text" list="worker-options" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="e.g. claude, codex, or none" />
      <label for="route-concurrency">Max Concurrent Worktrees</label>
      <input id="route-concurrency" name="concurrency" type="text" inputmode="numeric" pattern="[1-9][0-9]*" value="3" />
      <div class="check-row">
        <input id="route-automerge" name="autoMerge" type="checkbox" checked />
        <label for="route-automerge">Auto-merge passed branches through serial merge-queue</label>
      </div>
      <label for="route-scope">Save Scope</label>
      <select id="route-scope" name="scope">
        <option value="global">Global (~/.lattice/routing.yaml — all repos)</option>
        <option value="local">Repo-local (.lattice/.local/routing.yaml)</option>
      </select>
      <div class="dialog-actions">
        <button type="submit" value="cancel" formnovalidate class="btn">Cancel</button>
        <button type="submit" value="confirm" class="btn btn-primary">Save Route</button>
      </div>
    </form>
  </dialog>

  <dialog id="reject-dialog" aria-labelledby="reject-title">
    <h1 id="reject-title">Record Rejection Verdict</h1>
    <form method="dialog" id="reject-form">
      <label for="reject-kind">Verdict Kind</label>
      <select id="reject-kind">
        <option value="review">review</option>
        <option value="verify">verify</option>
      </select>
      <label for="reject-sev">Severity</label>
      <select id="reject-sev">
        <option value="major">major</option>
        <option value="blocker">blocker</option>
        <option value="minor">minor</option>
        <option value="nit">nit</option>
      </select>
      <label for="reject-msg">Finding Reason</label>
      <textarea id="reject-msg" rows="3" required placeholder="Describe concrete defect or missing AC..."></textarea>
      <div class="dialog-actions">
        <button type="submit" value="cancel" formnovalidate class="btn" autofocus>Cancel</button>
        <button type="submit" value="confirm" class="btn btn-danger">Submit Reject</button>
      </div>
    </form>
  </dialog>

  <script type="module">
    const state = { repo: null, tab: 'tasks', selectedTaskId: null, snapshot: null, sse: null, workerSse: null, wavePoll: null, toastTimer: null, draftFindings: [] };

    const $ = (id) => document.getElementById(id);
    const el = (tag, attrs = {}, children = []) => {
      const node = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'className') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else node.setAttribute(k, String(v));
      }
      for (const c of children) {
        node.append(typeof c === 'string' ? document.createTextNode(c) : c);
      }
      return node;
    };

    function showToast(msg) {
      const t = $('toast');
      t.textContent = msg;
      t.classList.remove('hidden');
      if (typeof document.ariaNotify === 'function') {
        try { document.ariaNotify(msg); } catch {}
      }
      if (state.toastTimer) clearTimeout(state.toastTimer);
      state.toastTimer = setTimeout(() => {
        t.classList.add('hidden');
        state.toastTimer = null;
      }, 4000);
    }

    async function apiGet(url) {
      const r = await fetch(url);
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'Request failed');
      return data;
    }

    async function apiPost(url, body) {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'Action failed');
      return data;
    }

    function pillClass(status) {
      if (['done', 'merged', 'archived', 'gated', 'merge_ready', 'FRESH', 'OK'].includes(status)) return 'pill pill-ok';
      if (['escalated', 'rework', 'STALE', 'FAIL'].includes(status)) return 'pill pill-bad';
      return 'pill pill-warn';
    }

    function renderTaskDagSvg(tasks, wavePlan) {
      const box = $('dag-box');
      if (!tasks || tasks.length === 0) {
        box.replaceChildren();
        return;
      }
      const SVG_NS = 'http://www.w3.org/2000/svg';
      const svgEl = (tag, attrs = {}) => {
        const n = document.createElementNS(SVG_NS, tag);
        for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
        return n;
      };
      const byId = new Map(tasks.map((t) => [t.id, t]));
      const waveMap = new Map();
      const conflictSet = new Set();
      if (wavePlan && Array.isArray(wavePlan.waves)) {
        for (const w of wavePlan.waves) {
          for (const wt of w.tasks || []) {
            waveMap.set(wt.id, w.waveIndex);
            if (wt.deferredByConflictWith && wt.deferredByConflictWith.length > 0) {
              conflictSet.add(wt.id);
            }
          }
        }
      }
      const depthMemo = new Map();
      const getDepth = (id, seen = new Set()) => {
        if (depthMemo.has(id)) return depthMemo.get(id);
        if (seen.has(id)) return 0;
        seen.add(id);
        const t = byId.get(id);
        const deps = (t?.dependsOn || []).filter((d) => byId.has(d));
        const d = deps.length === 0 ? 0 : 1 + Math.max(...deps.map((x) => getDepth(x, seen)));
        depthMemo.set(id, d);
        return d;
      };
      const cols = new Map();
      for (const t of tasks.slice(0, 14)) {
        const wIdx = waveMap.get(t.id);
        const col = typeof wIdx === 'number' ? wIdx : getDepth(t.id);
        if (!cols.has(col)) cols.set(col, []);
        cols.get(col).push(t);
      }
      const sortedCols = [...cols.keys()].sort((a, b) => a - b);
      const nodeW = 152, nodeH = 44, gapX = 36, gapY = 14, pad = 10, headerH = 18;
      const maxRows = Math.max(...[...cols.values()].map((a) => a.length), 1);
      const width = pad * 2 + sortedCols.length * nodeW + Math.max(0, sortedCols.length - 1) * gapX;
      const height = pad * 2 + headerH + maxRows * nodeH + (maxRows - 1) * gapY;
      const svg = svgEl('svg', { width, height, viewBox: '0 0 ' + width + ' ' + height, role: 'img', 'aria-label': 'Task dependency wave graph' });
      const pos = new Map();
      sortedCols.forEach((colKey, cIdx) => {
        const x = pad + cIdx * (nodeW + gapX);
        const hdr = svgEl('text', { x: x + 4, y: pad + 11, fill: 'var(--muted)', 'font-size': '10', 'font-weight': '700' });
        hdr.textContent = waveMap.size > 0 && colKey > 0 ? 'WAVE ' + colKey : (colKey === 0 ? 'DONE / BASE' : 'STAGE ' + colKey);
        svg.append(hdr);
        cols.get(colKey).forEach((t, r) => {
          pos.set(t.id, { x, y: pad + headerH + r * (nodeH + gapY) });
        });
      });
      for (const t of tasks.slice(0, 14)) {
        const to = pos.get(t.id);
        if (!to) continue;
        for (const depId of t.dependsOn || []) {
          const from = pos.get(depId);
          if (!from) continue;
          svg.append(svgEl('path', {
            d: 'M ' + (from.x + nodeW) + ' ' + (from.y + nodeH / 2) + ' C ' + (from.x + nodeW + 18) + ' ' + (from.y + nodeH / 2) + ', ' + (to.x - 18) + ' ' + (to.y + nodeH / 2) + ', ' + to.x + ' ' + (to.y + nodeH / 2),
            fill: 'none',
            stroke: 'var(--muted)',
            'stroke-width': '1.5',
          }));
        }
      }
      for (const [id, p] of pos.entries()) {
        const t = byId.get(id);
        const isDeferred = conflictSet.has(id);
        const stroke = ['done', 'merged', 'archived', 'gated', 'merge_ready'].includes(t.status)
          ? 'var(--ok)'
          : ['escalated', 'rework'].includes(t.status)
            ? 'var(--bad)'
            : isDeferred
              ? 'var(--warn)'
              : 'var(--accent)';
        const g = svgEl('g', { style: 'cursor:pointer;' });
        g.addEventListener('click', () => selectTask(id));
        g.append(svgEl('rect', {
          x: p.x, y: p.y, width: nodeW, height: nodeH, rx: 8,
          fill: id === state.selectedTaskId ? 'color-mix(in srgb, var(--accent) 18%, var(--panel))' : 'var(--bg)',
          stroke,
          'stroke-width': id === state.selectedTaskId ? '2' : '1.2',
          ...(isDeferred ? { 'stroke-dasharray': '4 2' } : {}),
        }));
        const lbl = svgEl('text', { x: p.x + 8, y: p.y + 18, fill: 'var(--text)', 'font-size': '11', 'font-weight': '600' });
        lbl.textContent = (t.title || t.id).slice(0, 18);
        const sub = svgEl('text', { x: p.x + 8, y: p.y + 34, fill: 'var(--muted)', 'font-size': '10' });
        sub.textContent = t.rigor + ' · ' + t.status + (isDeferred ? ' · split' : '');
        g.append(lbl, sub);
        svg.append(g);
      }
      box.replaceChildren(svg);
    }

    function renderSnapshot(snap) {
      state.snapshot = snap;
      if (!state.repo) state.repo = snap.activeRepo.repoRoot;

      const nxt = snap.activeRepo.nextAction;
      const staleClaims = snap.activeRepo.staleClaims || [];
      renderControlBar(snap.activeRepo);
      if (nxt) {
        $('next-bar').replaceChildren(
          el('div', {}, [
            el('span', { className: pillClass(nxt.priority === 'urgent' ? 'FAIL' : nxt.priority === 'idle' ? 'OK' : 'WARN'), text: nxt.priority.toUpperCase() }),
            el('strong', { text: nxt.headline }),
            el('div', { className: 'repo-meta', text: nxt.reason + ' — run: ' + nxt.command }),
          ]),
          el('div', { className: 'actions', style: 'margin:0;' }, [
            ...(staleClaims.length > 0
              ? [el('button', {
                  type: 'button',
                  className: 'btn btn-danger',
                  text: 'Reap ' + staleClaims.length + ' Zombie Claim(s)',
                  onClick: async () => {
                    try {
                      const res = await apiPost('/api/ReapClaims', { repo: state.repo });
                      showToast('Reaped ' + res.reaped.length + ' expired claim(s)');
                      await loadSnapshot();
                    } catch (e) { showToast('Error: ' + e.message); }
                  },
                })]
              : []),
            ...(nxt.taskId ? [el('button', { type: 'button', className: 'btn btn-primary', text: 'Inspect ' + nxt.taskId, onClick: () => { switchTab('tasks'); selectTask(nxt.taskId); } })] : []),
          ])
        );
      }

      const repoList = $('repo-list');
      repoList.replaceChildren(
        ...snap.repos.map((r) =>
          el('button', {
            type: 'button',
            className: 'repo-btn',
            'aria-current': r.repoRoot === snap.activeRepo.repoRoot ? 'true' : 'false',
            onClick: () => {
              if (state.repo === r.repoRoot) return;
              state.repo = r.repoRoot;
              state.selectedTaskId = null;
              state.draftFindings = [];
              if (state.workerSse) {
                state.workerSse.close();
                state.workerSse = null;
              }
              if (state.wavePoll) {
                clearInterval(state.wavePoll);
                state.wavePoll = null;
              }
              const previewEl = $('wave-preview-bar');
              previewEl.textContent = '';
              previewEl.classList.add('hidden');
              $('mem-search-results').replaceChildren();
              $('task-detail').replaceChildren(
                el('p', { className: 'muted', text: 'Select a task to inspect Explain Brief, Flight Replay, or record an Approve/Reject verdict.' })
              );
              loadSnapshot().catch((e) => showToast('Error: ' + e.message));
              connectSse();
            },
          }, [
            el('div', { text: r.repoName }),
            el('div', { className: 'repo-meta', text: r.branch + ' · active:' + r.activeTasks + ' esc:' + r.escalatedTasks + ' stale:' + r.staleSpecs }),
          ])
        )
      );

      const st = snap.activeRepo.status;
      const stats = snap.activeRepo.stats;
      $('kpis').replaceChildren(
        ...[
          ['Active', String(st.activeTasks)],
          ['Ready', String(st.readyTasks)],
          ['Escalated', String(st.escalatedTasks)],
          ['Gate Pass', stats.gatePassRate + '%'],
          ['Hook Avg', stats.avgHookLatencyMs + 'ms'],
          ['Saved Logs', Math.round(stats.savedLogBytes / 1024) + 'KB'],
        ].map(([label, val]) =>
          el('div', { className: 'kpi' }, [
            el('div', { className: 'kpi-label', text: label }),
            el('div', { className: 'kpi-val', text: val }),
          ])
        )
      );

      const tasks = snap.activeRepo.tasks || [];
      renderTaskDagSvg(tasks, snap.activeRepo.wavePlan);
      const taskList = $('task-list');
      if (tasks.length === 0) {
        taskList.replaceChildren(el('p', { className: 'muted', text: 'No tasks yet. Use lt task create or lattice-spec.' }));
      } else {
        taskList.replaceChildren(
          ...tasks.map((t) => {
            const doneSteps = (t.steps || []).filter((s) => s.done).length;
            return el('button', {
              type: 'button',
              className: 'task-item',
              'aria-selected': t.id === state.selectedTaskId ? 'true' : 'false',
              onClick: () => selectTask(t.id),
            }, [
              el('div', {}, [
                el('span', { className: 'pill', text: t.rigor }),
                el('span', { className: pillClass(t.status), text: t.status }),
                el('strong', { text: t.title }),
              ]),
              el('div', {
                className: 'repo-meta',
                text: t.id + (t.assignee ? ' · @' + t.assignee : '') + (t.steps?.length ? ' · steps ' + doneSteps + '/' + t.steps.length : ''),
              }),
            ]);
          })
        );
      }

      // Specs & Worktrees
      const specs = snap.activeRepo.specs;
      const specsBox = $('specs-box');
      specsBox.replaceChildren(
        el('h3', { text: 'Living Specs (' + specs.living.length + ')', style: 'margin:0 0 6px;font-size:13px;' }),
        specs.living.length === 0
          ? el('p', { className: 'muted', text: 'None' })
          : el('table', {}, [
              el('thead', {}, [el('tr', {}, ['Domain', 'Status', 'Reqs', 'Commits'].map((h) => el('th', { text: h })))]),
              el('tbody', {}, specs.living.map((s) =>
                el('tr', {}, [
                  el('td', { text: s.domain }),
                  el('td', {}, [el('span', { className: pillClass(s.stale ? 'STALE' : 'FRESH'), text: s.stale ? 'STALE' : 'FRESH' })]),
                  el('td', { text: String(s.requirementCount) }),
                  el('td', { text: '+' + s.commitsSinceVerified + '/' + s.threshold }),
                ])
              )),
            ]),
        el('h3', { text: 'Active Change Specs (' + specs.changes.length + ')', style: 'margin:14px 0 6px;font-size:13px;' }),
        specs.changes.length === 0
          ? el('p', { className: 'muted', text: 'None' })
          : el('table', {}, [
              el('thead', {}, [el('tr', {}, ['Task', 'Status', 'Sync', 'Delta'].map((h) => el('th', { text: h })))]),
              el('tbody', {}, specs.changes.map((c) =>
                el('tr', {}, [
                  el('td', { text: c.taskId }),
                  el('td', { text: c.status }),
                  el('td', { text: c.dirty ? 'DIRTY' : 'SYNCED' }),
                  el('td', { text: '+' + c.deltaCounts.added + '/~' + c.deltaCounts.modified + '/-' + c.deltaCounts.removed }),
                ])
              )),
            ])
      );

      const wsBox = $('ws-box');
      wsBox.replaceChildren(
        el('p', { className: 'muted', text: 'Worktrees: ' + snap.activeRepo.worktrees.length + ' · Leases: ' + snap.activeRepo.leases.length + ' · Checkpoints: ' + snap.activeRepo.checkpoints.length }),
        ...snap.activeRepo.checkpoints.slice(0, 8).map((c) =>
          el('div', { className: 'task-item', style: 'cursor:default;' }, [
            el('div', { text: c.id + ' [' + c.label + '] tree=' + c.treeSha.slice(0, 8) }),
            el('div', { className: 'actions' }, [
              el('button', {
                type: 'button',
                className: 'btn',
                text: 'Time-Travel Fork Here',
                onClick: async () => {
                  try {
                    const res = await apiPost('/api/ForkCheckpoint', {
                      repo: state.repo,
                      checkpointId: c.id,
                      reason: 'Forked via War Room UI',
                    });
                    showToast('Forked back to ' + res.rollback.target.id + ' (backup: ' + (res.rollback.safetyCheckpoint?.id || 'n/a') + ')');
                    await loadSnapshot();
                  } catch (e) {
                    showToast('Error: ' + e.message);
                  }
                },
              }),
            ]),
          ])
        )
      );

      // Memory & Telemetry (Quality + Token/Cost ROI)
      const tel = snap.activeRepo.modelTelemetry || [];
      $('telemetry-box').replaceChildren(
        tel.length === 0
          ? el('p', { className: 'muted', text: 'No hook telemetry recorded yet.' })
          : el('table', {}, [
              el('thead', {}, [el('tr', {}, ['Model', 'Hooks', 'Blocked', 'Halluc', 'Lazy', 'Tasks', 'Tokens', 'Cost'].map((h) => el('th', { text: h })))]),
              el('tbody', {}, tel.map((r) =>
                el('tr', {}, [
                  el('td', { text: r.modelFamily }),
                  el('td', { text: String(r.totalHookEvents) }),
                  el('td', { text: String(r.blockedCount) }),
                  el('td', { text: String(r.hallucinationCount) }),
                  el('td', { text: String(r.antiLazinessCount) }),
                  el('td', { text: String(r.tasksHandled) }),
                  el('td', { text: String((r.inputTokens || 0) + (r.outputTokens || 0)) }),
                  el('td', { text: '$' + Number(r.totalCostUsd || 0).toFixed(4) }),
                ])
              )),
            ])
      );

      const grads = snap.activeRepo.graduationCandidates || [];
      const vacCands = snap.activeRepo.vaccineCandidates || [];
      $('grad-box').replaceChildren(
        grads.length === 0
          ? el('p', { className: 'muted', text: 'No recurring vaccines ready for graduation (>= 3 hits).' })
          : el('div', {}, [
              ...grads.map((g) => el('div', { className: 'task-item', style: 'cursor:default;' }, [
                el('strong', { text: g.proposedRule.id + ' (' + g.proposedRule.action + ')' }),
                el('div', { className: 'repo-meta', text: g.rationale + ' — ' + g.lesson.rule }),
              ])),
              el('button', {
                type: 'button',
                className: 'btn btn-primary',
                text: 'Graduate All to lattice.yaml Hard Rules',
                onClick: async () => {
                  try {
                    const res = await apiPost('/api/GraduateVaccines', { repo: state.repo, minHits: 3 });
                    showToast('Graduated ' + res.graduated.length + ' rule(s) into lattice.yaml');
                    await loadSnapshot();
                  } catch (e) {
                    showToast('Error: ' + e.message);
                  }
                },
              }),
            ]),
        ...(vacCands.length > 0
          ? [
              el('h3', { text: 'Cured Doom-Loop Vaccine Candidates (' + vacCands.length + ')', style: 'margin:14px 0 6px;font-size:13px;' }),
              ...vacCands.map((vc) =>
                el('div', { className: 'task-item', style: 'cursor:default;' }, [
                  el('span', { className: 'pill pill-warn', text: vc.failCount + 'x cured' }),
                  el('strong', { text: vc.errorFingerprint }),
                  el('div', { className: 'repo-meta', text: (vc.command || 'recurring error') + (vc.taskId ? ' · task ' + vc.taskId : '') }),
                ])
              ),
            ]
          : [])
      );

      const facts = snap.activeRepo.facts || [];
      const doc = snap.activeRepo.doctor || [];
      $('facts-box').replaceChildren(
        facts.length === 0
          ? el('p', { className: 'muted', text: 'No pinned bi-temporal facts yet.' })
          : el('table', {}, [
              el('thead', {}, [el('tr', {}, ['Key', 'Value', 'Actor'].map((h) => el('th', { text: h })))]),
              el('tbody', {}, facts.map((f) => el('tr', {}, [el('td', { text: f.topicKey }), el('td', { text: f.value }), el('td', { text: '@' + f.actor })]))),
            ]),
        el('h3', { text: 'Doctor Checks', style: 'margin:14px 0 6px;font-size:13px;' }),
        el('div', { className: 'actions' }, [
          el('button', {
            type: 'button',
            className: 'btn',
            text: 'Run Doctor --fix',
            onClick: async () => {
              try {
                const res = await apiPost('/api/DoctorFix', { repo: state.repo });
                showToast(res.repairs.length > 0 ? 'Repaired: ' + res.repairs.join('; ') : 'Doctor: everything healthy.');
                await loadSnapshot();
              } catch (e) { showToast('Error: ' + e.message); }
            },
          }),
        ]),
        ...doc.map((d) =>
          el('div', { style: 'margin-bottom:4px;' }, [
            el('span', { className: pillClass(d.ok ? 'OK' : 'FAIL'), text: d.ok ? 'OK' : 'FAIL' }),
            el('span', { text: d.name + ': ' + d.detail }),
          ])
        )
      );
    }

    async function selectTask(taskId) {
      state.selectedTaskId = taskId;
      state.draftFindings = [];
      if (state.workerSse) {
        state.workerSse.close();
        state.workerSse = null;
      }
      if (state.snapshot) renderSnapshot(state.snapshot);
      try {
        const detail = await apiGet('/api/GetTaskDetail?repo=' + encodeURIComponent(state.repo) + '&taskId=' + encodeURIComponent(taskId));
        const box = $('task-detail');
        const diffContainer = el('div', { id: 'diff-review-box' });
        const draftBar = el('div', { id: 'draft-findings-bar' });
        const workerLogPre = el('pre', { className: 'box hidden', id: 'worker-log-box' });

        const renderDraftBar = () => {
          if (state.draftFindings.length === 0) {
            draftBar.replaceChildren();
            return;
          }
          draftBar.replaceChildren(
            el('div', { className: 'status-banner', style: 'margin:8px 0;' }, [
              el('strong', { text: 'Inline Review Findings (' + state.draftFindings.length + ')' }),
              ...state.draftFindings.map((f, idx) =>
                el('div', { className: 'repo-meta', text: (idx + 1) + '. [' + f.severity + '] ' + f.file + ':' + f.line + ' — ' + f.message })
              ),
              el('div', { className: 'actions' }, [
                el('button', {
                  type: 'button',
                  className: 'btn btn-danger',
                  text: 'Submit Reject (' + state.draftFindings.length + ' findings)',
                  onClick: async () => {
                    try {
                      await apiPost('/api/RecordVerdict', {
                        repo: state.repo,
                        taskId,
                        kind: 'review',
                        decision: 'reject',
                        actor: 'war-room-admin',
                        role: 'admin',
                        summary: state.draftFindings.length + ' inline diff finding(s)',
                        findings: state.draftFindings,
                      });
                      state.draftFindings = [];
                      showToast('Submitted inline diff rejection on ' + taskId);
                      await loadSnapshot();
                      await selectTask(taskId);
                    } catch (e) { showToast('Error: ' + e.message); }
                  },
                }),
                el('button', {
                  type: 'button',
                  className: 'btn',
                  text: 'Clear Drafts',
                  onClick: () => { state.draftFindings = []; renderDraftBar(); },
                }),
              ]),
            ])
          );
        };

        const costInfo = detail.cost && (detail.cost.runs > 0 || detail.cost.totalCostUsd > 0)
          ? ' · Tokens: ' + (detail.cost.inputTokens + detail.cost.outputTokens) + ' · Cost: $' + Number(detail.cost.totalCostUsd || 0).toFixed(4)
          : '';

        box.replaceChildren(
          el('div', { className: 'repo-meta', text: 'Task ' + taskId + ' (' + detail.task.status + ')' + costInfo }),
          el('div', { className: 'actions' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-primary',
              text: 'Approve Review',
              onClick: async () => {
                try {
                  await apiPost('/api/RecordVerdict', {
                    repo: state.repo,
                    taskId,
                    kind: 'review',
                    decision: 'approve',
                    actor: 'war-room-admin',
                    role: 'admin',
                    summary: 'Approved via Lattice War Room',
                  });
                  showToast('Approved ' + taskId);
                  await loadSnapshot();
                  await selectTask(taskId);
                } catch (e) { showToast('Error: ' + e.message); }
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-danger',
              text: 'Reject...',
              onClick: () => openRejectDialog(taskId),
            }),
            el('button', {
              type: 'button',
              className: 'btn',
              text: 'Inspect Diff & Comment',
              onClick: async () => {
                try {
                  const diffData = await apiGet('/api/GetTaskDiff?repo=' + encodeURIComponent(state.repo) + '&taskId=' + encodeURIComponent(taskId));
                  if (!diffData.files || diffData.files.length === 0) {
                    diffContainer.replaceChildren(el('p', { className: 'muted', text: 'No code diff found against ' + diffData.baseRef + '.' }));
                    return;
                  }
                  diffContainer.replaceChildren(
                    el('p', { className: 'muted', text: 'Click any green (+) line to attach an inline review finding:' }),
                    ...diffData.files.map((df) =>
                      el('div', { className: 'diff-file' }, [
                        el('div', { className: 'diff-file-hdr', text: df.file }),
                        ...df.lines.map((ln) => {
                          const cls = ln.kind === 'add' ? 'diff-line diff-add' : ln.kind === 'del' ? 'diff-line diff-del' : ln.kind === 'hunk' ? 'diff-line diff-hunk' : 'diff-line';
                          return el('div', {
                            className: cls,
                            ...(ln.kind === 'add' && ln.newLine ? {
                              title: 'Click to comment on ' + df.file + ':' + ln.newLine,
                              onClick: () => {
                                const msg = window.prompt('Inline review finding for ' + df.file + ':' + ln.newLine + ':');
                                if (msg && msg.trim()) {
                                  state.draftFindings.push({ severity: 'major', file: df.file, line: ln.newLine, message: msg.trim() });
                                  renderDraftBar();
                                }
                              },
                            } : {}),
                          }, [
                            el('span', { className: 'diff-ln', text: ln.newLine ? String(ln.newLine) : '' }),
                            el('span', { text: ln.text }),
                          ]);
                        }),
                      ])
                    )
                  );
                } catch (e) { showToast('Diff error: ' + e.message); }
              },
            }),
            ...(detail.hasWorkerLog
              ? [el('button', {
                  type: 'button',
                  className: 'btn',
                  text: 'Stream Worker Log',
                  onClick: () => {
                    workerLogPre.classList.remove('hidden');
                    workerLogPre.textContent = '';
                    if (state.workerSse) state.workerSse.close();
                    const es = new EventSource('/api/StreamWorkerLog?repo=' + encodeURIComponent(state.repo) + '&taskId=' + encodeURIComponent(taskId));
                    es.onmessage = (ev) => {
                      try {
                        const d = JSON.parse(ev.data);
                        if (d.chunk) workerLogPre.textContent += d.chunk;
                      } catch {}
                    };
                    state.workerSse = es;
                  },
                })]
              : []),
            el('button', {
              type: 'button',
              className: 'btn',
              text: 'Archive & Merge Spec',
              onClick: async () => {
                try {
                  await apiPost('/api/ArchiveTask', { repo: state.repo, taskId, force: false });
                  showToast('Archived ' + taskId);
                  await loadSnapshot();
                } catch (e) { showToast('Error: ' + e.message); }
              },
            }),
            ...(['claimed', 'in_progress', 'rework', 'gated'].includes(detail.task.status)
              ? [el('button', {
                  type: 'button',
                  className: 'btn',
                  text: 'Release Claim',
                  onClick: async () => {
                    try {
                      await apiPost('/api/ReleaseTask', { repo: state.repo, taskId });
                      showToast('Released claim on ' + taskId);
                      await loadSnapshot();
                      await selectTask(taskId);
                    } catch (e) { showToast('Error: ' + e.message); }
                  },
                })]
              : []),
            ...(!['archived', 'cancelled'].includes(detail.task.status)
              ? [el('button', {
                  type: 'button',
                  className: 'btn bad',
                  text: 'Cancel Task',
                  onClick: async () => {
                    const reason = window.prompt('Reason for cancelling ' + taskId + ' (optional):', '');
                    if (reason === null) return;
                    try {
                      await apiPost('/api/CancelTask', {
                        repo: state.repo,
                        taskId,
                        reason: reason.trim() || 'Cancelled via War Room',
                        force: true,
                      });
                      showToast('Cancelled ' + taskId);
                      await loadSnapshot();
                      await selectTask(taskId);
                    } catch (e) { showToast('Error: ' + e.message); }
                  },
                })]
              : []),
            el('button', {
              type: 'button',
              className: 'btn',
              text: 'Copy PR Summary',
              onClick: async () => {
                const md = (detail.explain && (detail.explain.prMarkdown || detail.explain.markdown)) || '';
                if (!md) { showToast('No PR summary available'); return; }
                try {
                  if (navigator.clipboard && navigator.clipboard.writeText) {
                    await navigator.clipboard.writeText(md);
                    showToast('Copied PR Markdown for ' + taskId);
                  } else {
                    window.prompt('Copy PR Markdown:', md);
                  }
                } catch {
                  window.prompt('Copy PR Markdown:', md);
                }
              },
            }),
          ]),
          draftBar,
          workerLogPre,
          diffContainer,
          el('h3', { text: 'Intent Review Brief (lt explain)', style: 'margin:8px 0 4px;font-size:13px;' }),
          el('pre', { className: 'box', text: detail.explain.markdown }),
          el('h3', { text: 'Flight Replay (' + detail.replay.anomalies.length + ' anomalies)', style: 'margin:10px 0 4px;font-size:13px;' }),
          el('pre', { className: 'box', text: detail.replay.summaryText })
        );
      } catch (e) {
        showToast('Error: ' + e.message);
      }
    }

    function renderControlBar(activeRepo) {
      const bar = $('control-bar');
      const prof = activeRepo.profile || { mode: 'auto', profile: 'balanced', source: 'default:balanced', aimd: { strikes: 0, escalated: false } };
      const route = activeRepo.route || { l1Worker: 'claude', l2Worker: 'claude', reviewer: undefined, autoMerge: true, concurrency: 3, detectedHeadlessClients: [], drivers: {} };
      const job = activeRepo.waveJob || { running: false };

      const modeGroup = el('div', { className: 'mode-group', role: 'group', 'aria-label': 'Harness Mode' },
        ['auto', 'quiet', 'strict'].map((m) =>
          el('button', {
            type: 'button',
            className: 'mode-btn',
            'aria-pressed': prof.mode === m ? 'true' : 'false',
            text: m[0].toUpperCase() + m.slice(1),
            onClick: async () => {
              const btns = [...modeGroup.querySelectorAll('button')];
              btns.forEach((b) => { b.disabled = true; });
              try {
                const res = await apiPost('/api/SetMode', { repo: state.repo, mode: m, scope: 'local' });
                showToast('Harness mode set to ' + res.mode + ' -> profile ' + res.profile.profile);
                await loadSnapshot();
              } catch (e) {
                btns.forEach((b) => { b.disabled = false; });
                showToast('Mode error: ' + e.message);
              }
            },
          })
        )
      );

      const routeDesc =
        route.l1Worker !== route.l2Worker
          ? 'L1:' + route.l1Worker + ' · L2:' + route.l2Worker
          : 'Worker:' + route.l1Worker;
      const revDesc = route.reviewer ? ' · Rev:' + route.reviewer : ' · Rev:off';
      const mergeDesc = route.autoMerge ? ' · Merge:auto' : ' · Merge:manual';

      const waveBtn = el('button', {
        type: 'button',
        className: 'btn btn-primary',
        text: job.running ? 'Wave Running…' : 'Run Wave',
        ...(job.running ? { disabled: 'true' } : {}),
        onClick: async () => {
          waveBtn.disabled = true;
          waveBtn.textContent = 'Starting…';
          try {
            const res = await apiPost('/api/RunWave', { repo: state.repo, dryRun: false });
            showToast('Wave dispatched (' + res.route.l1Worker + (res.route.l2Worker !== res.route.l1Worker ? '/' + res.route.l2Worker : '') + ')');
            startWavePolling();
            await loadSnapshot();
          } catch (e) {
            waveBtn.disabled = false;
            waveBtn.textContent = 'Run Wave';
            showToast('Wave error: ' + e.message);
          }
        },
      });

      const previewBtn = el('button', {
        type: 'button',
        className: 'btn',
        text: 'Preview Wave',
        onClick: async () => {
          previewBtn.disabled = true;
          previewBtn.textContent = 'Previewing…';
          try {
            const res = await apiPost('/api/RunWave', { repo: state.repo, dryRun: true });
            const w0 = res.result?.wavesExecuted?.[0];
            const previewEl = $('wave-preview-bar');
            if (!w0 || !w0.outcomes || w0.outcomes.length === 0) {
              previewEl.textContent = 'Wave Preview: ' + (res.result?.stoppedReason || 'no runnable tasks');
            } else {
              previewEl.textContent =
                'Wave 1 Preview (' + w0.outcomes.length + ' task(s), merge=' + (res.route.autoMerge ? 'auto' : 'off') + '): ' +
                w0.outcomes.map((o) => o.taskId + ' [' + o.rigor + ' -> ' + (o.target || '?') + '/' + (o.profile || 'balanced') + ']').join('  |  ');
            }
            previewEl.classList.remove('hidden');
          } catch (e) {
            showToast('Preview error: ' + e.message);
          } finally {
            previewBtn.disabled = false;
            previewBtn.textContent = 'Preview Wave';
          }
        },
      });

      const waveStatusBadges = [];
      if (job.running) {
        waveStatusBadges.push(el('span', { className: 'pill pill-warn', text: 'RUNNING' }));
      } else if (job.lastError) {
        waveStatusBadges.push(el('span', { className: 'pill pill-bad', text: 'LAST ERR: ' + job.lastError.slice(0, 48) }));
      } else if (job.lastResult) {
        waveStatusBadges.push(
          el('span', {
            className: 'pill pill-ok',
            text: 'LAST: ' + job.lastResult.stoppedReason + ' (' + (job.lastResult.wavesExecuted?.length || 0) + 'w)',
          })
        );
      }

      bar.replaceChildren(
        el('div', { className: 'control-group' }, [
          el('span', { className: 'muted', text: 'Mode:' }),
          modeGroup,
          el('span', { className: pillClass(prof.profile === 'guided' ? 'WARN' : 'OK'), text: 'profile: ' + prof.profile }),
          ...(prof.aimd?.escalated ? [el('span', { className: 'pill pill-bad', text: 'AIMD ' + prof.aimd.strikes + 'x' })] : []),
        ]),
        el('div', { className: 'control-group' }, [
          el('span', { className: 'repo-meta', style: 'margin:0;', text: routeDesc + revDesc + mergeDesc }),
          el('button', {
            type: 'button',
            className: 'btn',
            text: 'Route…',
            onClick: () => openRouteDialog(route),
          }),
          previewBtn,
          waveBtn,
          ...waveStatusBadges,
        ])
      );

      if (job.running) startWavePolling();
    }

    function startWavePolling() {
      if (state.wavePoll) return;
      state.wavePoll = setInterval(async () => {
        try {
          const q = state.repo ? '?repo=' + encodeURIComponent(state.repo) : '';
          const st = await apiGet('/api/GetWaveStatus' + q);
          if (!st.waveJob?.running) {
            clearInterval(state.wavePoll);
            state.wavePoll = null;
            if (st.waveJob?.lastError) {
              showToast('Wave failed: ' + st.waveJob.lastError);
            } else if (st.waveJob?.lastResult) {
              showToast('Wave finished: ' + st.waveJob.lastResult.stoppedReason);
            }
            await loadSnapshot();
          }
        } catch {
          // Keep polling quietly until next tick
        }
      }, 1500);
    }

    function openRouteDialog(route) {
      const dlg = $('route-dialog');
      const datalist = $('worker-options');
      const options = [...new Set([...(route.detectedHeadlessClients || []), ...Object.keys(route.drivers || []), 'claude', 'codex', 'pi', 'gemini', 'opencode'])];
      datalist.replaceChildren(...options.map((o) => el('option', { value: o })));
      $('route-l1').value = route.l1Worker || 'claude';
      $('route-l2').value = route.l2Worker || 'claude';
      $('route-reviewer').value = route.reviewer || '';
      $('route-concurrency').value = String(route.concurrency || 3);
      $('route-automerge').checked = route.autoMerge !== false;
      $('route-scope').value = route.sources?.localExists ? 'local' : 'global';
      dlg.returnValue = '';
      dlg.onclose = async () => {
        const choice = dlg.returnValue;
        dlg.returnValue = '';
        if (choice !== 'confirm') return;
        const l1Worker = $('route-l1').value.trim();
        const l2Worker = $('route-l2').value.trim();
        const reviewer = $('route-reviewer').value.trim();
        const concurrency = Number.parseInt($('route-concurrency').value.trim(), 10) || 3;
        const autoMerge = Boolean($('route-automerge').checked);
        const scope = $('route-scope').value === 'local' ? 'local' : 'global';
        if (!l1Worker || !l2Worker) return;
        try {
          await apiPost('/api/SetRoute', {
            repo: state.repo,
            l1Worker,
            l2Worker,
            reviewer: reviewer || 'none',
            concurrency,
            autoMerge,
            scope,
          });
          showToast('Saved ' + scope + ' route (L1=' + l1Worker + ', L2=' + l2Worker + ')');
          await loadSnapshot();
        } catch (e) { showToast('Route error: ' + e.message); }
      };
      dlg.showModal();
    }

    function openRejectDialog(taskId) {
      const dlg = $('reject-dialog');
      $('reject-msg').value = '';
      dlg.returnValue = '';
      dlg.onclose = async () => {
        const choice = dlg.returnValue;
        dlg.returnValue = '';
        if (choice !== 'confirm') return;
        const msg = $('reject-msg').value.trim();
        if (!msg) return;
        try {
          await apiPost('/api/RecordVerdict', {
            repo: state.repo,
            taskId,
            kind: $('reject-kind').value,
            decision: 'reject',
            actor: 'war-room-admin',
            role: 'admin',
            summary: msg,
            findings: [{ severity: $('reject-sev').value, message: msg }],
          });
          showToast('Recorded reject verdict on ' + taskId);
          await loadSnapshot();
          await selectTask(taskId);
        } catch (e) { showToast('Error: ' + e.message); }
      };
      dlg.showModal();
    }

    async function loadSnapshot() {
      const q = state.repo ? '?repo=' + encodeURIComponent(state.repo) : '';
      const snap = await apiGet('/api/GetSnapshot' + q);
      renderSnapshot(snap);
    }

    function connectSse() {
      if (state.sse) state.sse.close();
      const q = state.repo ? '?repo=' + encodeURIComponent(state.repo) : '';
      const es = new EventSource('/api/SubscribeEvents' + q);
      es.onmessage = () => { loadSnapshot().catch(() => {}); };
      es.onerror = () => { $('sse-dot').style.background = 'var(--warn)'; };
      es.onopen = () => { $('sse-dot').style.background = 'var(--ok)'; };
      state.sse = es;
    }

    function switchTab(tabName) {
      state.tab = tabName;
      for (const b of document.querySelectorAll('.tab-btn')) {
        b.setAttribute('aria-selected', b.dataset.tab === state.tab ? 'true' : 'false');
      }
      $('panel-tasks').classList.toggle('hidden', state.tab !== 'tasks');
      $('panel-specs').classList.toggle('hidden', state.tab !== 'specs');
      $('panel-memory').classList.toggle('hidden', state.tab !== 'memory');
    }

    for (const btn of document.querySelectorAll('.tab-btn')) {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    }

    $('mem-search-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const q = $('mem-search-input').value.trim();
      if (!q) { $('mem-search-results').replaceChildren(); return; }
      try {
        const res = await apiGet('/api/SearchMemory?repo=' + encodeURIComponent(state.repo) + '&q=' + encodeURIComponent(q));
        const box = $('mem-search-results');
        if (!res.hits || res.hits.length === 0) {
          box.replaceChildren(el('p', { className: 'muted', text: 'No memory matches for "' + q + '".' }));
          return;
        }
        box.replaceChildren(
          ...res.hits.slice(0, 10).map((h) =>
            el('div', { className: 'task-item', style: 'cursor:default;' }, [
              el('span', { className: 'pill', text: h.source }),
              ...(h.matchMode ? [el('span', { className: 'pill pill-ok', text: h.matchMode.toUpperCase() })] : []),
              el('strong', { text: h.title }),
              el('div', { className: 'repo-meta', text: h.snippet }),
            ])
          )
        );
      } catch (e) { showToast('Search error: ' + e.message); }
    });

    document.addEventListener('keydown', (e) => {
      if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
      if (e.key === '1') switchTab('tasks');
      else if (e.key === '2') switchTab('specs');
      else if (e.key === '3') switchTab('memory');
      else if (e.key === 'r') loadSnapshot().catch((err) => showToast(err.message));
      else if (e.key === '/') {
        e.preventDefault();
        switchTab('memory');
        $('mem-search-input').focus();
      }
    });

    $('refresh-btn').addEventListener('click', () => loadSnapshot().catch((e) => showToast(e.message)));

    loadSnapshot().then(() => connectSse()).catch((e) => showToast(e.message));
  </script>
</body>
</html>
`;
}
