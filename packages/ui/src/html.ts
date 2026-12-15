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
      gap: 8px;
      font-weight: 700;
      font-size: 15px;
      letter-spacing: -0.01em;
    }
    .brand-right {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .lang-group {
      display: inline-flex;
      border: 1px solid var(--border);
      border-radius: 6px;
      overflow: hidden;
    }
    .lang-btn {
      padding: 2px 6px;
      border: 0;
      border-right: 1px solid var(--border);
      background: transparent;
      color: var(--muted);
      cursor: pointer;
      font: inherit;
      font-size: 11px;
      font-weight: 600;
    }
    .lang-btn:last-child { border-right: 0; }
    .lang-btn[aria-pressed="true"] {
      background: var(--accent);
      color: #fff;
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
        <span data-i18n="brandTitle">Lattice War Room</span>
        <div class="brand-right">
          <div class="lang-group" role="group" aria-label="Language" id="lang-switch">
            <button type="button" class="lang-btn" data-lang="zh" aria-pressed="false">中文</button>
            <button type="button" class="lang-btn" data-lang="en" aria-pressed="true">EN</button>
          </div>
          <span class="live-dot" id="sse-dot" title="Live SSE connected"></span>
        </div>
      </div>
      <div class="muted" style="font-size:12px;" data-i18n="registeredRepos">Registered Repositories</div>
      <div class="repo-list" id="repo-list"></div>
      <button type="button" class="btn" id="refresh-btn" data-i18n="refreshNow">Refresh Now</button>
    </aside>

    <main>
      <div id="toast" class="status-banner hidden" role="status" aria-live="polite"></div>
      <section id="control-bar" class="control-bar" aria-label="Mode, Route, and Wave Controls"></section>
      <section id="wave-preview-bar" class="status-banner hidden" role="status" aria-live="polite"></section>
      <section id="next-bar" class="next-bar"></section>
      <section class="kpis" id="kpis"></section>

      <nav class="tabs" role="tablist" aria-label="War Room views">
        <button type="button" class="tab-btn" data-tab="tasks" aria-selected="true"><span data-i18n="tabTasks">Tasks &amp; DAG</span> <span class="kbd">1</span></button>
        <button type="button" class="tab-btn" data-tab="specs" aria-selected="false"><span data-i18n="tabSpecs">Specs &amp; Worktrees</span> <span class="kbd">2</span></button>
        <button type="button" class="tab-btn" data-tab="memory" aria-selected="false"><span data-i18n="tabMemory">Memory &amp; Radar</span> <span class="kbd">3</span></button>
      </nav>

      <section id="panel-tasks" class="grid-2">
        <div class="card">
          <h2 data-i18n="headingTaskDag">Task DAG &amp; Queue</h2>
          <div id="dag-box" class="dag-wrap"></div>
          <div id="task-list"></div>
        </div>
        <div class="card">
          <h2 data-i18n="headingIntentReview">Intent Review &amp; Flight Replay</h2>
          <div id="task-detail"><p class="muted" data-i18n="selectTaskPrompt">Select a task to inspect Explain Brief, Flight Replay, or record an Approve/Reject verdict.</p></div>
        </div>
      </section>

      <section id="panel-specs" class="grid-2 hidden">
        <div class="card">
          <h2 data-i18n="headingSpecs">Living &amp; Change Specs</h2>
          <div id="specs-box"></div>
        </div>
        <div class="card">
          <h2 data-i18n="headingWorktrees">Worktrees, Locks &amp; Checkpoints</h2>
          <div id="ws-box"></div>
        </div>
      </section>

      <section id="panel-memory" class="grid-2 hidden">
        <div class="card">
          <h2><span data-i18n="headingMemSearch">FTS5 Memory &amp; Spec Search</span> <span class="kbd">/</span></h2>
          <form class="search-row" id="mem-search-form">
            <input id="mem-search-input" class="search-input" type="search" placeholder="Search sessions, vaccines, facts, living specs..." aria-label="Search memory" />
            <button type="submit" class="btn" data-i18n="searchBtn">Search</button>
          </form>
          <div id="mem-search-results"></div>
          <h2 style="margin-top:14px;" data-i18n="headingTelemetry">Model Telemetry Radar</h2>
          <div id="telemetry-box"></div>
          <h2 style="margin-top:16px;" data-i18n="headingGraduation">Vaccine Graduation Queue</h2>
          <div id="grad-box"></div>
        </div>
        <div class="card">
          <h2 data-i18n="headingFactsDoctor">Pinned Bi-Temporal Facts &amp; Doctor</h2>
          <div id="facts-box"></div>
        </div>
      </section>
    </main>
  </div>

  <dialog id="route-dialog" aria-labelledby="route-title">
    <h1 id="route-title" data-i18n="routeDialogTitle">Configure Execution Route</h1>
    <form method="dialog" id="route-form">
      <datalist id="worker-options"></datalist>
      <label for="route-l1" data-i18n="routeL1Label">L1 / Default Worker</label>
      <input id="route-l1" name="l1Worker" type="text" list="worker-options" required autofocus autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="e.g. pi, local-qwen, claude" />
      <label for="route-l2" data-i18n="routeL2Label">L2 Core Worker</label>
      <input id="route-l2" name="l2Worker" type="text" list="worker-options" required autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="e.g. codex, claude" />
      <label for="route-reviewer" data-i18n="routeRevLabel">L2 Cross-Model Reviewer (leave blank or 'none' to disable)</label>
      <input id="route-reviewer" name="reviewer" type="text" list="worker-options" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="e.g. claude, codex, or none" />
      <label for="route-concurrency" data-i18n="routeConcurrencyLabel">Max Concurrent Worktrees</label>
      <input id="route-concurrency" name="concurrency" type="text" inputmode="numeric" pattern="[1-9][0-9]*" value="3" />
      <div class="check-row">
        <input id="route-automerge" name="autoMerge" type="checkbox" checked />
        <label for="route-automerge" data-i18n="routeAutoMergeLabel">Auto-merge passed branches through serial merge-queue</label>
      </div>
      <label for="route-scope" data-i18n="routeScopeLabel">Save Scope</label>
      <select id="route-scope" name="scope">
        <option value="global" data-i18n="routeScopeGlobal">Global (~/.lattice/routing.yaml — all repos)</option>
        <option value="local" data-i18n="routeScopeLocal">Repo-local (.lattice/.local/routing.yaml)</option>
      </select>
      <div class="dialog-actions">
        <button type="submit" value="cancel" formnovalidate class="btn" data-i18n="cancelBtn">Cancel</button>
        <button type="submit" value="confirm" class="btn btn-primary" data-i18n="saveRouteBtn">Save Route</button>
      </div>
    </form>
  </dialog>

  <dialog id="reject-dialog" aria-labelledby="reject-title">
    <h1 id="reject-title" data-i18n="rejectDialogTitle">Record Rejection Verdict</h1>
    <form method="dialog" id="reject-form">
      <label for="reject-kind" data-i18n="rejectKindLabel">Verdict Kind</label>
      <select id="reject-kind">
        <option value="review" data-i18n="rejectKindReview">review</option>
        <option value="verify" data-i18n="rejectKindVerify">verify</option>
      </select>
      <label for="reject-sev" data-i18n="rejectSevLabel">Severity</label>
      <select id="reject-sev">
        <option value="major" data-i18n="sevMajor">major</option>
        <option value="blocker" data-i18n="sevBlocker">blocker</option>
        <option value="minor" data-i18n="sevMinor">minor</option>
        <option value="nit" data-i18n="sevNit">nit</option>
      </select>
      <label for="reject-msg" data-i18n="rejectMsgLabel">Finding Reason</label>
      <textarea id="reject-msg" rows="3" required placeholder="Describe concrete defect or missing AC..."></textarea>
      <div class="dialog-actions">
        <button type="submit" value="cancel" formnovalidate class="btn" autofocus data-i18n="cancelBtn">Cancel</button>
        <button type="submit" value="confirm" class="btn btn-danger" data-i18n="submitRejectBtn">Submit Reject</button>
      </div>
    </form>
  </dialog>

  <script type="module">
    const I18N = {
      en: {
        pageTitle: 'Lattice War Room',
        brandTitle: 'Lattice War Room',
        sseConnected: 'Live SSE connected',
        registeredRepos: 'Registered Repositories',
        refreshNow: 'Refresh Now',
        tabTasks: 'Tasks & DAG',
        tabSpecs: 'Specs & Worktrees',
        tabMemory: 'Memory & Radar',
        headingTaskDag: 'Task DAG & Queue',
        headingIntentReview: 'Intent Review & Flight Replay',
        selectTaskPrompt: 'Select a task to inspect Explain Brief, Flight Replay, or record an Approve/Reject verdict.',
        headingSpecs: 'Living & Change Specs',
        headingWorktrees: 'Worktrees, Locks & Checkpoints',
        headingMemSearch: 'FTS5 Memory & Spec Search',
        searchPlaceholder: 'Search sessions, lessons, facts, living specs...',
        searchBtn: 'Search',
        headingTelemetry: 'Model Telemetry Radar',
        headingGraduation: 'Rule Graduation Queue',
        headingFactsDoctor: 'Pinned Facts & Doctor',
        routeDialogTitle: 'Configure Execution Route',
        routeL1Label: 'L1 / Default Worker',
        routeL2Label: 'L2 Core Worker',
        routeRevLabel: "L2 Cross-Model Reviewer (leave blank or 'none' to disable)",
        routeConcurrencyLabel: 'Max Concurrent Worktrees',
        routeAutoMergeLabel: 'Auto-merge passed branches through serial merge-queue',
        routeScopeLabel: 'Save Scope',
        routeScopeGlobal: 'Global (~/.lattice/routing.yaml — all repos)',
        routeScopeLocal: 'Repo-local (.lattice/.local/routing.yaml)',
        cancelBtn: 'Cancel',
        saveRouteBtn: 'Save Route',
        rejectDialogTitle: 'Record Rejection Verdict',
        rejectKindLabel: 'Verdict Kind',
        rejectKindReview: 'review',
        rejectKindVerify: 'verify',
        rejectSevLabel: 'Severity',
        sevMajor: 'major',
        sevBlocker: 'blocker',
        sevMinor: 'minor',
        sevNit: 'nit',
        rejectMsgLabel: 'Finding Reason',
        rejectMsgPlaceholder: 'Describe concrete defect or missing AC...',
        submitRejectBtn: 'Submit Reject',
        reqFailed: 'Request failed',
        actionFailed: 'Action failed',
        errorPrefix: 'Error: ',
        dagAria: 'Task dependency wave graph',
        dagWave: 'WAVE {n}',
        dagDoneBase: 'DONE / BASE',
        dagStage: 'STAGE {n}',
        dagSplit: ' · split',
        runPrefix: ' — run: ',
        reapZombie: 'Reap {n} Zombie Claim(s)',
        reapedClaims: 'Reaped {n} expired claim(s)',
        inspectTask: 'Inspect {id}',
        repoMeta: '{branch} · active:{active} esc:{esc} stale:{stale}',
        kpiActive: 'Active',
        kpiReady: 'Ready',
        kpiEscalated: 'Escalated',
        kpiGatePass: 'Gate Pass',
        kpiHookAvg: 'Hook Avg',
        kpiSavedLogs: 'Saved Logs',
        noTasksYet: 'No tasks yet. Use lt task create or lattice-spec.',
        stepsProgress: ' · steps {done}/{total}',
        livingSpecsTitle: 'Living Specs ({n})',
        activeChangesTitle: 'Active Change Specs ({n})',
        noneText: 'None',
        colDomain: 'Domain',
        colStatus: 'Status',
        colReqs: 'Reqs',
        colCommits: 'Commits',
        colTask: 'Task',
        colSync: 'Sync',
        colDelta: 'Delta',
        staleBadge: 'STALE',
        freshBadge: 'FRESH',
        dirtyBadge: 'DIRTY',
        syncedBadge: 'SYNCED',
        wsSummary: 'Worktrees: {wt} · Leases: {leases} · Checkpoints: {ckpts}',
        forkHereBtn: 'Time-Travel Fork Here',
        forkedToast: 'Forked back to {target} (backup: {backup})',
        noTelemetry: 'No hook telemetry recorded yet.',
        colModel: 'Model',
        colHooks: 'Hooks',
        colBlocked: 'Blocked',
        colHalluc: 'Halluc',
        colLazy: 'Lazy',
        colTasks: 'Tasks',
        colTokens: 'Tokens',
        colCost: 'Cost',
        noGradReady: 'No recurring lessons ready for graduation (>= 3 hits).',
        gradAllBtn: 'Graduate All to lattice.yaml Hard Rules',
        graduatedToast: 'Graduated {n} rule(s) into lattice.yaml',
        curedLoopsTitle: 'Cured Doom-Loop Candidates ({n})',
        curedPill: '{n}x cured',
        recurringError: 'recurring error',
        noFacts: 'No pinned facts yet.',
        colKey: 'Key',
        colValue: 'Value',
        colActor: 'Actor',
        doctorTitle: 'Doctor Checks',
        runDoctorBtn: 'Run Doctor --fix',
        repairedToast: 'Repaired: {list}',
        doctorHealthy: 'Doctor: everything healthy.',
        inlineFindingsTitle: 'Inline Review Findings ({n})',
        submitRejectFindings: 'Submit Reject ({n} findings)',
        inlineRejectToast: 'Submitted inline diff rejection on {id}',
        clearDraftsBtn: 'Clear Drafts',
        taskMeta: 'Task {id} ({status})',
        tokensCost: ' · Tokens: {tokens} · Cost: \${cost}',
        approveReviewBtn: 'Approve Review',
        approvedToast: 'Approved {id}',
        rejectBtn: 'Reject...',
        inspectDiffBtn: 'Inspect Diff & Comment',
        noDiffFound: 'No code diff found against {base}.',
        diffClickHint: 'Click any green (+) line to attach an inline review finding:',
        diffLineTitle: 'Click to comment on {file}:{line}',
        diffPrompt: 'Inline review finding for {file}:{line}:',
        diffErrorPrefix: 'Diff error: ',
        streamLogBtn: 'Stream Worker Log',
        archiveSpecBtn: 'Archive & Merge Spec',
        archivedToast: 'Archived {id}',
        releaseClaimBtn: 'Release Claim',
        releasedToast: 'Released claim on {id}',
        cancelTaskBtn: 'Cancel Task',
        cancelPrompt: 'Reason for cancelling {id} (optional):',
        cancelledToast: 'Cancelled {id}',
        copyPrBtn: 'Copy PR Summary',
        noPrSummary: 'No PR summary available',
        copiedPrToast: 'Copied PR Markdown for {id}',
        copyPrPrompt: 'Copy PR Markdown:',
        explainHeading: 'Intent Review Brief (lt explain)',
        replayHeading: 'Flight Replay ({n} anomalies)',
        modeLabel: 'Mode:',
        modeAuto: 'Auto',
        modeQuiet: 'Quiet',
        modeStrict: 'Strict',
        modeSetToast: 'Harness mode set to {mode} -> profile {profile}',
        modeErrPrefix: 'Mode error: ',
        profileLabel: 'profile: {profile}',
        workerLabel: 'Worker:{worker}',
        revLabel: ' · Rev:{rev}',
        revOff: ' · Rev:off',
        mergeAuto: ' · Merge:auto',
        mergeManual: ' · Merge:manual',
        routeBtn: 'Route…',
        previewWaveBtn: 'Preview Wave',
        previewingBtn: 'Previewing…',
        runWaveBtn: 'Run Wave',
        waveRunningBtn: 'Wave Running…',
        startingBtn: 'Starting…',
        waveDispatchedToast: 'Wave dispatched ({route})',
        waveErrPrefix: 'Wave error: ',
        previewEmpty: 'Wave Preview: {reason}',
        noRunnableTasks: 'no runnable tasks',
        previewSummary: 'Wave 1 Preview ({n} task(s), merge={merge}): {items}',
        previewErrPrefix: 'Preview error: ',
        runningPill: 'RUNNING',
        lastErrPill: 'LAST ERR: {err}',
        lastPill: 'LAST: {reason} ({w}w)',
        waveFailedToast: 'Wave failed: {err}',
        waveFinishedToast: 'Wave finished: {reason}',
        savedRouteToast: 'Saved {scope} route (L1={l1}, L2={l2})',
        routeErrPrefix: 'Route error: ',
        recordedRejectToast: 'Recorded reject verdict on {id}',
        noMemMatches: 'No memory matches for "{q}".',
        searchErrPrefix: 'Search error: ',
        priorityUrgent: 'URGENT',
        priorityAction: 'ACTION',
        priorityIdle: 'IDLE',
        statusMap: {
          draft: 'draft',
          ready: 'ready',
          claimed: 'claimed',
          in_progress: 'in_progress',
          gated: 'gated',
          reviewing: 'reviewing',
          rework: 'rework',
          verified: 'verified',
          merge_ready: 'merge_ready',
          merged: 'merged',
          done: 'done',
          archived: 'archived',
          cancelled: 'cancelled',
          escalated: 'escalated',
        },
        profileMap: {
          frontier: 'frontier',
          balanced: 'balanced',
          guided: 'guided',
        },
      },
      zh: {
        pageTitle: 'Lattice 控制台',
        brandTitle: 'Lattice 控制台',
        sseConnected: '实时 SSE 已连接',
        registeredRepos: '已注册仓库',
        refreshNow: '立即刷新',
        tabTasks: '任务与 DAG',
        tabSpecs: '规范与工作树',
        tabMemory: '记忆与雷达',
        headingTaskDag: '任务 DAG 与队列',
        headingIntentReview: '意图审阅与轨迹回放',
        selectTaskPrompt: '点击左侧任意任务，查看意图简报、执行轨迹或记录审批结论。',
        headingSpecs: '活体规范与变更规范',
        headingWorktrees: '工作树、租约与检查点',
        headingMemSearch: 'FTS5 记忆与规范检索',
        searchPlaceholder: '搜索会话、经验规则、项目事实、活体规范...',
        searchBtn: '搜索',
        headingTelemetry: '模型遥测雷达',
        headingGraduation: '规则晋升队列',
        headingFactsDoctor: '项目事实与健康自检',
        routeDialogTitle: '配置执行路由',
        routeL1Label: 'L1 / 默认执行模型',
        routeL2Label: 'L2 核心执行模型',
        routeRevLabel: 'L2 跨模型审查者（留空或填 none 关闭）',
        routeConcurrencyLabel: '最大并发 Worktree 数',
        routeAutoMergeLabel: '门禁与审查通过后自动通过串行队列合并',
        routeScopeLabel: '保存范围',
        routeScopeGlobal: '全局（~/.lattice/routing.yaml — 所有仓库生效）',
        routeScopeLocal: '仅当前仓库（.lattice/.local/routing.yaml）',
        cancelBtn: '取消',
        saveRouteBtn: '保存路由',
        rejectDialogTitle: '记录打回结论',
        rejectKindLabel: '评审类型',
        rejectKindReview: '审查 (review)',
        rejectKindVerify: '验证 (verify)',
        rejectSevLabel: '严重程度',
        sevMajor: '严重 (major)',
        sevBlocker: '阻塞 (blocker)',
        sevMinor: '一般 (minor)',
        sevNit: '建议 (nit)',
        rejectMsgLabel: '打回原因',
        rejectMsgPlaceholder: '请描述具体缺陷或未满足的验收条件...',
        submitRejectBtn: '提交打回',
        reqFailed: '请求失败',
        actionFailed: '操作失败',
        errorPrefix: '错误：',
        dagAria: '任务依赖波次图',
        dagWave: '波次 {n}',
        dagDoneBase: '已完成 / 基线',
        dagStage: '阶段 {n}',
        dagSplit: ' · 已拆分',
        runPrefix: ' — 建议命令：',
        reapZombie: '清理 {n} 条过期认领',
        reapedClaims: '已清理 {n} 条过期认领',
        inspectTask: '查看 {id}',
        repoMeta: '{branch} · 进行:{active} 升级:{esc} 过期:{stale}',
        kpiActive: '进行中',
        kpiReady: '就绪',
        kpiEscalated: '已升级',
        kpiGatePass: '门禁通过率',
        kpiHookAvg: 'Hook 均耗时',
        kpiSavedLogs: '日志节省',
        noTasksYet: '暂无任务。可通过 lt task create 创建任务。',
        stepsProgress: ' · 步骤 {done}/{total}',
        livingSpecsTitle: '活体规范 ({n})',
        activeChangesTitle: '活跃变更规范 ({n})',
        noneText: '暂无',
        colDomain: '模块',
        colStatus: '状态',
        colReqs: '需求数',
        colCommits: '提交数',
        colTask: '任务',
        colSync: '同步状态',
        colDelta: '变更量',
        staleBadge: '已过期',
        freshBadge: '最新',
        dirtyBadge: '待同步',
        syncedBadge: '已同步',
        wsSummary: '工作树: {wt} · 文件租约: {leases} · 检查点: {ckpts}',
        forkHereBtn: '回溯分叉至此',
        forkedToast: '已回溯到 {target}（备份点：{backup}）',
        noTelemetry: '暂无 Hook 遥测数据。',
        colModel: '模型',
        colHooks: 'Hook 次数',
        colBlocked: '拦截',
        colHalluc: '幻觉',
        colLazy: '防偷懒',
        colTasks: '任务数',
        colTokens: 'Tokens',
        colCost: '成本',
        noGradReady: '暂无达到晋升阈值（≥ 3 次命中）的经验规则。',
        gradAllBtn: '全部晋升为 lattice.yaml 硬规则',
        graduatedToast: '已晋升 {n} 条规则至 lattice.yaml',
        curedLoopsTitle: '已修复死循环候选 ({n})',
        curedPill: '修复 {n} 次',
        recurringError: '重复错误',
        noFacts: '暂无已记录的项目事实。',
        colKey: '键',
        colValue: '值',
        colActor: '记录人',
        doctorTitle: '健康检查',
        runDoctorBtn: '运行 Doctor --fix',
        repairedToast: '已修复：{list}',
        doctorHealthy: '健康检查全部通过。',
        inlineFindingsTitle: '行内审查批注 ({n})',
        submitRejectFindings: '提交打回（{n} 条意见）',
        inlineRejectToast: '已提交 {id} 的行内 Diff 打回意见',
        clearDraftsBtn: '清空草稿',
        taskMeta: '任务 {id}（{status}）',
        tokensCost: ' · Tokens: {tokens} · 成本: \${cost}',
        approveReviewBtn: '通过审查',
        approvedToast: '已通过 {id}',
        rejectBtn: '打回…',
        inspectDiffBtn: '查看 Diff 并批注',
        noDiffFound: '相对 {base} 暂无代码差异。',
        diffClickHint: '点击任意绿色（+）新增代码行即可添加行内审查批注：',
        diffLineTitle: '点击批注 {file}:{line}',
        diffPrompt: '为 {file}:{line} 添加行内审查意见：',
        diffErrorPrefix: 'Diff 加载失败：',
        streamLogBtn: '查看 Worker 实时日志',
        archiveSpecBtn: '归档并合并规范',
        archivedToast: '已归档 {id}',
        releaseClaimBtn: '释放认领',
        releasedToast: '已释放 {id} 的认领',
        cancelTaskBtn: '取消任务',
        cancelPrompt: '取消 {id} 的原因（可选）：',
        cancelledToast: '已取消 {id}',
        copyPrBtn: '复制 PR 摘要',
        noPrSummary: '暂无可用的 PR 摘要',
        copiedPrToast: '已复制 {id} 的 PR Markdown',
        copyPrPrompt: '复制 PR Markdown：',
        explainHeading: '意图审阅简报 (lt explain)',
        replayHeading: '执行轨迹回放（{n} 项异常）',
        modeLabel: '模式：',
        modeAuto: '自动',
        modeQuiet: '安静',
        modeStrict: '严格',
        modeSetToast: '模式已切换为 {mode} → 当前档位 {profile}',
        modeErrPrefix: '模式切换失败：',
        profileLabel: '档位：{profile}',
        workerLabel: '执行:{worker}',
        revLabel: ' · 审查:{rev}',
        revOff: ' · 审查:关闭',
        mergeAuto: ' · 合并:自动',
        mergeManual: ' · 合并:手动',
        routeBtn: '路由配置…',
        previewWaveBtn: '预览波次',
        previewingBtn: '预览中…',
        runWaveBtn: '运行波次',
        waveRunningBtn: '波次运行中…',
        startingBtn: '启动中…',
        waveDispatchedToast: '已派发并行波次（{route}）',
        waveErrPrefix: '波次启动失败：',
        previewEmpty: '波次预览：{reason}',
        noRunnableTasks: '暂无可执行任务',
        previewSummary: '波次 1 预览（{n} 个任务，合并={merge}）：{items}',
        previewErrPrefix: '预览失败：',
        runningPill: '运行中',
        lastErrPill: '上次错误: {err}',
        lastPill: '上次结果: {reason} ({w}轮)',
        waveFailedToast: '波次执行失败：{err}',
        waveFinishedToast: '波次执行完成：{reason}',
        savedRouteToast: '已保存 {scope} 路由（L1={l1}, L2={l2}）',
        routeErrPrefix: '路由保存失败：',
        recordedRejectToast: '已记录 {id} 的打回结论',
        noMemMatches: '未找到与 "{q}" 匹配的记忆。',
        searchErrPrefix: '检索失败：',
        priorityUrgent: '紧急',
        priorityAction: '建议处理',
        priorityIdle: '空闲',
        statusMap: {
          draft: '草稿',
          ready: '就绪',
          claimed: '已认领',
          in_progress: '进行中',
          gated: '已过门禁',
          reviewing: '审查中',
          rework: '需返工',
          verified: '已验证',
          merge_ready: '待合并',
          merged: '已合并',
          done: '已完成',
          archived: '已归档',
          cancelled: '已取消',
          escalated: '已升级',
        },
        profileMap: {
          frontier: '精简',
          balanced: '均衡',
          guided: '强护航',
        },
      },
    };

    function detectInitialLang() {
      try {
        const qp = new URLSearchParams(window.location.search).get('lang');
        if (qp === 'zh' || qp === 'en') return qp;
        const saved = window.localStorage.getItem('lattice.ui.lang');
        if (saved === 'zh' || saved === 'en') return saved;
      } catch {}
      return (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
    }

    const state = { lang: detectInitialLang(), repo: null, tab: 'tasks', selectedTaskId: null, snapshot: null, sse: null, workerSse: null, wavePoll: null, toastTimer: null, draftFindings: [] };

    function t(key, vars = {}) {
      const dict = I18N[state.lang] || I18N.en;
      let str = dict[key] ?? I18N.en[key] ?? key;
      for (const [k, v] of Object.entries(vars)) {
        str = str.replaceAll('{' + k + '}', String(v));
      }
      return str;
    }

    function tStatus(status) {
      const dict = I18N[state.lang] || I18N.en;
      return (dict.statusMap && dict.statusMap[status]) || status;
    }

    function tProfile(profile) {
      const dict = I18N[state.lang] || I18N.en;
      return (dict.profileMap && dict.profileMap[profile]) || profile;
    }

    function tPriority(priority) {
      if (priority === 'urgent') return t('priorityUrgent');
      if (priority === 'idle') return t('priorityIdle');
      return t('priorityAction');
    }

    function applyStaticI18n() {
      document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
      document.title = t('pageTitle');
      for (const node of document.querySelectorAll('[data-i18n]')) {
        const key = node.getAttribute('data-i18n');
        if (key) node.textContent = t(key);
      }
      const sseDot = $('sse-dot');
      if (sseDot) sseDot.title = t('sseConnected');
      const searchInput = $('mem-search-input');
      if (searchInput) {
        searchInput.placeholder = t('searchPlaceholder');
        searchInput.setAttribute('aria-label', t('searchBtn'));
      }
      const rejectMsg = $('reject-msg');
      if (rejectMsg) rejectMsg.placeholder = t('rejectMsgPlaceholder');
      for (const btn of document.querySelectorAll('#lang-switch .lang-btn')) {
        btn.setAttribute('aria-pressed', btn.dataset.lang === state.lang ? 'true' : 'false');
      }
    }

    function setLang(lang) {
      if (lang !== 'zh' && lang !== 'en') return;
      state.lang = lang;
      try { window.localStorage.setItem('lattice.ui.lang', lang); } catch {}
      applyStaticI18n();
      if (state.snapshot) renderSnapshot(state.snapshot);
      if (state.selectedTaskId) {
        selectTask(state.selectedTaskId).catch(() => {});
      } else {
        $('task-detail').replaceChildren(el('p', { className: 'muted', text: t('selectTaskPrompt') }));
      }
    }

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
      const tEl = $('toast');
      tEl.textContent = msg;
      tEl.classList.remove('hidden');
      if (typeof document.ariaNotify === 'function') {
        try { document.ariaNotify(msg); } catch {}
      }
      if (state.toastTimer) clearTimeout(state.toastTimer);
      state.toastTimer = setTimeout(() => {
        tEl.classList.add('hidden');
        state.toastTimer = null;
      }, 4000);
    }

    async function apiGet(url) {
      const r = await fetch(url);
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || t('reqFailed'));
      return data;
    }

    async function apiPost(url, body) {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || t('actionFailed'));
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
      const byId = new Map(tasks.map((task) => [task.id, task]));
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
        const task = byId.get(id);
        const deps = (task?.dependsOn || []).filter((d) => byId.has(d));
        const d = deps.length === 0 ? 0 : 1 + Math.max(...deps.map((x) => getDepth(x, seen)));
        depthMemo.set(id, d);
        return d;
      };
      const cols = new Map();
      for (const task of tasks.slice(0, 14)) {
        const wIdx = waveMap.get(task.id);
        const col = typeof wIdx === 'number' ? wIdx : getDepth(task.id);
        if (!cols.has(col)) cols.set(col, []);
        cols.get(col).push(task);
      }
      const sortedCols = [...cols.keys()].sort((a, b) => a - b);
      const nodeW = 152, nodeH = 44, gapX = 36, gapY = 14, pad = 10, headerH = 18;
      const maxRows = Math.max(...[...cols.values()].map((a) => a.length), 1);
      const width = pad * 2 + sortedCols.length * nodeW + Math.max(0, sortedCols.length - 1) * gapX;
      const height = pad * 2 + headerH + maxRows * nodeH + (maxRows - 1) * gapY;
      const svg = svgEl('svg', { width, height, viewBox: '0 0 ' + width + ' ' + height, role: 'img', 'aria-label': t('dagAria') });
      const pos = new Map();
      sortedCols.forEach((colKey, cIdx) => {
        const x = pad + cIdx * (nodeW + gapX);
        const hdr = svgEl('text', { x: x + 4, y: pad + 11, fill: 'var(--muted)', 'font-size': '10', 'font-weight': '700' });
        hdr.textContent = waveMap.size > 0 && colKey > 0 ? t('dagWave', { n: colKey }) : (colKey === 0 ? t('dagDoneBase') : t('dagStage', { n: colKey }));
        svg.append(hdr);
        cols.get(colKey).forEach((task, r) => {
          pos.set(task.id, { x, y: pad + headerH + r * (nodeH + gapY) });
        });
      });
      for (const task of tasks.slice(0, 14)) {
        const to = pos.get(task.id);
        if (!to) continue;
        for (const depId of task.dependsOn || []) {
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
        const task = byId.get(id);
        const isDeferred = conflictSet.has(id);
        const stroke = ['done', 'merged', 'archived', 'gated', 'merge_ready'].includes(task.status)
          ? 'var(--ok)'
          : ['escalated', 'rework'].includes(task.status)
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
        lbl.textContent = (task.title || task.id).slice(0, 18);
        const sub = svgEl('text', { x: p.x + 8, y: p.y + 34, fill: 'var(--muted)', 'font-size': '10' });
        sub.textContent = task.rigor + ' · ' + tStatus(task.status) + (isDeferred ? t('dagSplit') : '');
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
            el('span', { className: pillClass(nxt.priority === 'urgent' ? 'FAIL' : nxt.priority === 'idle' ? 'OK' : 'WARN'), text: tPriority(nxt.priority) }),
            el('strong', { text: nxt.headline }),
            el('div', { className: 'repo-meta', text: nxt.reason + t('runPrefix') + nxt.command }),
          ]),
          el('div', { className: 'actions', style: 'margin:0;' }, [
            ...(staleClaims.length > 0
              ? [el('button', {
                  type: 'button',
                  className: 'btn btn-danger',
                  text: t('reapZombie', { n: staleClaims.length }),
                  onClick: async () => {
                    try {
                      const res = await apiPost('/api/ReapClaims', { repo: state.repo });
                      showToast(t('reapedClaims', { n: res.reaped.length }));
                      await loadSnapshot();
                    } catch (e) { showToast(t('errorPrefix') + e.message); }
                  },
                })]
              : []),
            ...(nxt.taskId ? [el('button', { type: 'button', className: 'btn btn-primary', text: t('inspectTask', { id: nxt.taskId }), onClick: () => { switchTab('tasks'); selectTask(nxt.taskId); } })] : []),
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
                el('p', { className: 'muted', text: t('selectTaskPrompt') })
              );
              loadSnapshot().catch((e) => showToast(t('errorPrefix') + e.message));
              connectSse();
            },
          }, [
            el('div', { text: r.repoName }),
            el('div', { className: 'repo-meta', text: t('repoMeta', { branch: r.branch, active: r.activeTasks, esc: r.escalatedTasks, stale: r.staleSpecs }) }),
          ])
        )
      );

      const st = snap.activeRepo.status;
      const stats = snap.activeRepo.stats;
      $('kpis').replaceChildren(
        ...[
          [t('kpiActive'), String(st.activeTasks)],
          [t('kpiReady'), String(st.readyTasks)],
          [t('kpiEscalated'), String(st.escalatedTasks)],
          [t('kpiGatePass'), stats.gatePassRate + '%'],
          [t('kpiHookAvg'), stats.avgHookLatencyMs + 'ms'],
          [t('kpiSavedLogs'), Math.round(stats.savedLogBytes / 1024) + 'KB'],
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
        taskList.replaceChildren(el('p', { className: 'muted', text: t('noTasksYet') }));
      } else {
        taskList.replaceChildren(
          ...tasks.map((task) => {
            const doneSteps = (task.steps || []).filter((s) => s.done).length;
            return el('button', {
              type: 'button',
              className: 'task-item',
              'aria-selected': task.id === state.selectedTaskId ? 'true' : 'false',
              onClick: () => selectTask(task.id),
            }, [
              el('div', {}, [
                el('span', { className: 'pill', text: task.rigor }),
                el('span', { className: pillClass(task.status), text: tStatus(task.status) }),
                el('strong', { text: task.title }),
              ]),
              el('div', {
                className: 'repo-meta',
                text: task.id + (task.assignee ? ' · @' + task.assignee : '') + (task.steps?.length ? t('stepsProgress', { done: doneSteps, total: task.steps.length }) : ''),
              }),
            ]);
          })
        );
      }

      // Specs & Worktrees
      const specs = snap.activeRepo.specs;
      const specsBox = $('specs-box');
      specsBox.replaceChildren(
        el('h3', { text: t('livingSpecsTitle', { n: specs.living.length }), style: 'margin:0 0 6px;font-size:13px;' }),
        specs.living.length === 0
          ? el('p', { className: 'muted', text: t('noneText') })
          : el('table', {}, [
              el('thead', {}, [el('tr', {}, [t('colDomain'), t('colStatus'), t('colReqs'), t('colCommits')].map((h) => el('th', { text: h })))]),
              el('tbody', {}, specs.living.map((s) =>
                el('tr', {}, [
                  el('td', { text: s.domain }),
                  el('td', {}, [el('span', { className: pillClass(s.stale ? 'STALE' : 'FRESH'), text: s.stale ? t('staleBadge') : t('freshBadge') })]),
                  el('td', { text: String(s.requirementCount) }),
                  el('td', { text: '+' + s.commitsSinceVerified + '/' + s.threshold }),
                ])
              )),
            ]),
        el('h3', { text: t('activeChangesTitle', { n: specs.changes.length }), style: 'margin:14px 0 6px;font-size:13px;' }),
        specs.changes.length === 0
          ? el('p', { className: 'muted', text: t('noneText') })
          : el('table', {}, [
              el('thead', {}, [el('tr', {}, [t('colTask'), t('colStatus'), t('colSync'), t('colDelta')].map((h) => el('th', { text: h })))]),
              el('tbody', {}, specs.changes.map((c) =>
                el('tr', {}, [
                  el('td', { text: c.taskId }),
                  el('td', { text: tStatus(c.status) }),
                  el('td', { text: c.dirty ? t('dirtyBadge') : t('syncedBadge') }),
                  el('td', { text: '+' + c.deltaCounts.added + '/~' + c.deltaCounts.modified + '/-' + c.deltaCounts.removed }),
                ])
              )),
            ])
      );

      const wsBox = $('ws-box');
      wsBox.replaceChildren(
        el('p', { className: 'muted', text: t('wsSummary', { wt: snap.activeRepo.worktrees.length, leases: snap.activeRepo.leases.length, ckpts: snap.activeRepo.checkpoints.length }) }),
        ...snap.activeRepo.checkpoints.slice(0, 8).map((c) =>
          el('div', { className: 'task-item', style: 'cursor:default;' }, [
            el('div', { text: c.id + ' [' + c.label + '] tree=' + c.treeSha.slice(0, 8) }),
            el('div', { className: 'actions' }, [
              el('button', {
                type: 'button',
                className: 'btn',
                text: t('forkHereBtn'),
                onClick: async () => {
                  try {
                    const res = await apiPost('/api/ForkCheckpoint', {
                      repo: state.repo,
                      checkpointId: c.id,
                      reason: 'Forked via War Room UI',
                    });
                    showToast(t('forkedToast', { target: res.rollback.target.id, backup: res.rollback.safetyCheckpoint?.id || 'n/a' }));
                    await loadSnapshot();
                  } catch (e) {
                    showToast(t('errorPrefix') + e.message);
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
          ? el('p', { className: 'muted', text: t('noTelemetry') })
          : el('table', {}, [
              el('thead', {}, [el('tr', {}, [t('colModel'), t('colHooks'), t('colBlocked'), t('colHalluc'), t('colLazy'), t('colTasks'), t('colTokens'), t('colCost')].map((h) => el('th', { text: h })))]),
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
          ? el('p', { className: 'muted', text: t('noGradReady') })
          : el('div', {}, [
              ...grads.map((g) => el('div', { className: 'task-item', style: 'cursor:default;' }, [
                el('strong', { text: g.proposedRule.id + ' (' + g.proposedRule.action + ')' }),
                el('div', { className: 'repo-meta', text: g.rationale + ' — ' + g.lesson.rule }),
              ])),
              el('button', {
                type: 'button',
                className: 'btn btn-primary',
                text: t('gradAllBtn'),
                onClick: async () => {
                  try {
                    const res = await apiPost('/api/GraduateVaccines', { repo: state.repo, minHits: 3 });
                    showToast(t('graduatedToast', { n: res.graduated.length }));
                    await loadSnapshot();
                  } catch (e) {
                    showToast(t('errorPrefix') + e.message);
                  }
                },
              }),
            ]),
        ...(vacCands.length > 0
          ? [
              el('h3', { text: t('curedLoopsTitle', { n: vacCands.length }), style: 'margin:14px 0 6px;font-size:13px;' }),
              ...vacCands.map((vc) =>
                el('div', { className: 'task-item', style: 'cursor:default;' }, [
                  el('span', { className: 'pill pill-warn', text: t('curedPill', { n: vc.failCount }) }),
                  el('strong', { text: vc.errorFingerprint }),
                  el('div', { className: 'repo-meta', text: (vc.command || t('recurringError')) + (vc.taskId ? ' · ' + vc.taskId : '') }),
                ])
              ),
            ]
          : [])
      );

      const facts = snap.activeRepo.facts || [];
      const doc = snap.activeRepo.doctor || [];
      $('facts-box').replaceChildren(
        facts.length === 0
          ? el('p', { className: 'muted', text: t('noFacts') })
          : el('table', {}, [
              el('thead', {}, [el('tr', {}, [t('colKey'), t('colValue'), t('colActor')].map((h) => el('th', { text: h })))]),
              el('tbody', {}, facts.map((f) => el('tr', {}, [el('td', { text: f.topicKey }), el('td', { text: f.value }), el('td', { text: '@' + f.actor })]))),
            ]),
        el('h3', { text: t('doctorTitle'), style: 'margin:14px 0 6px;font-size:13px;' }),
        el('div', { className: 'actions' }, [
          el('button', {
            type: 'button',
            className: 'btn',
            text: t('runDoctorBtn'),
            onClick: async () => {
              try {
                const res = await apiPost('/api/DoctorFix', { repo: state.repo });
                showToast(res.repairs.length > 0 ? t('repairedToast', { list: res.repairs.join('; ') }) : t('doctorHealthy'));
                await loadSnapshot();
              } catch (e) { showToast(t('errorPrefix') + e.message); }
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
              el('strong', { text: t('inlineFindingsTitle', { n: state.draftFindings.length }) }),
              ...state.draftFindings.map((f, idx) =>
                el('div', { className: 'repo-meta', text: (idx + 1) + '. [' + f.severity + '] ' + f.file + ':' + f.line + ' — ' + f.message })
              ),
              el('div', { className: 'actions' }, [
                el('button', {
                  type: 'button',
                  className: 'btn btn-danger',
                  text: t('submitRejectFindings', { n: state.draftFindings.length }),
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
                      showToast(t('inlineRejectToast', { id: taskId }));
                      await loadSnapshot();
                      await selectTask(taskId);
                    } catch (e) { showToast(t('errorPrefix') + e.message); }
                  },
                }),
                el('button', {
                  type: 'button',
                  className: 'btn',
                  text: t('clearDraftsBtn'),
                  onClick: () => { state.draftFindings = []; renderDraftBar(); },
                }),
              ]),
            ])
          );
        };

        const costInfo = detail.cost && (detail.cost.runs > 0 || detail.cost.totalCostUsd > 0)
          ? t('tokensCost', { tokens: detail.cost.inputTokens + detail.cost.outputTokens, cost: Number(detail.cost.totalCostUsd || 0).toFixed(4) })
          : '';

        box.replaceChildren(
          el('div', { className: 'repo-meta', text: t('taskMeta', { id: taskId, status: tStatus(detail.task.status) }) + costInfo }),
          el('div', { className: 'actions' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-primary',
              text: t('approveReviewBtn'),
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
                  showToast(t('approvedToast', { id: taskId }));
                  await loadSnapshot();
                  await selectTask(taskId);
                } catch (e) { showToast(t('errorPrefix') + e.message); }
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-danger',
              text: t('rejectBtn'),
              onClick: () => openRejectDialog(taskId),
            }),
            el('button', {
              type: 'button',
              className: 'btn',
              text: t('inspectDiffBtn'),
              onClick: async () => {
                try {
                  const diffData = await apiGet('/api/GetTaskDiff?repo=' + encodeURIComponent(state.repo) + '&taskId=' + encodeURIComponent(taskId));
                  if (!diffData.files || diffData.files.length === 0) {
                    diffContainer.replaceChildren(el('p', { className: 'muted', text: t('noDiffFound', { base: diffData.baseRef }) }));
                    return;
                  }
                  diffContainer.replaceChildren(
                    el('p', { className: 'muted', text: t('diffClickHint') }),
                    ...diffData.files.map((df) =>
                      el('div', { className: 'diff-file' }, [
                        el('div', { className: 'diff-file-hdr', text: df.file }),
                        ...df.lines.map((ln) => {
                          const cls = ln.kind === 'add' ? 'diff-line diff-add' : ln.kind === 'del' ? 'diff-line diff-del' : ln.kind === 'hunk' ? 'diff-line diff-hunk' : 'diff-line';
                          return el('div', {
                            className: cls,
                            ...(ln.kind === 'add' && ln.newLine ? {
                              title: t('diffLineTitle', { file: df.file, line: ln.newLine }),
                              onClick: () => {
                                const msg = window.prompt(t('diffPrompt', { file: df.file, line: ln.newLine }));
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
                } catch (e) { showToast(t('diffErrorPrefix') + e.message); }
              },
            }),
            ...(detail.hasWorkerLog
              ? [el('button', {
                  type: 'button',
                  className: 'btn',
                  text: t('streamLogBtn'),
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
              text: t('archiveSpecBtn'),
              onClick: async () => {
                try {
                  await apiPost('/api/ArchiveTask', { repo: state.repo, taskId, force: false });
                  showToast(t('archivedToast', { id: taskId }));
                  await loadSnapshot();
                } catch (e) { showToast(t('errorPrefix') + e.message); }
              },
            }),
            ...(['claimed', 'in_progress', 'rework', 'gated'].includes(detail.task.status)
              ? [el('button', {
                  type: 'button',
                  className: 'btn',
                  text: t('releaseClaimBtn'),
                  onClick: async () => {
                    try {
                      await apiPost('/api/ReleaseTask', { repo: state.repo, taskId });
                      showToast(t('releasedToast', { id: taskId }));
                      await loadSnapshot();
                      await selectTask(taskId);
                    } catch (e) { showToast(t('errorPrefix') + e.message); }
                  },
                })]
              : []),
            ...(!['archived', 'cancelled'].includes(detail.task.status)
              ? [el('button', {
                  type: 'button',
                  className: 'btn bad',
                  text: t('cancelTaskBtn'),
                  onClick: async () => {
                    const reason = window.prompt(t('cancelPrompt', { id: taskId }), '');
                    if (reason === null) return;
                    try {
                      await apiPost('/api/CancelTask', {
                        repo: state.repo,
                        taskId,
                        reason: reason.trim() || 'Cancelled via War Room',
                        force: true,
                      });
                      showToast(t('cancelledToast', { id: taskId }));
                      await loadSnapshot();
                      await selectTask(taskId);
                    } catch (e) { showToast(t('errorPrefix') + e.message); }
                  },
                })]
              : []),
            el('button', {
              type: 'button',
              className: 'btn',
              text: t('copyPrBtn'),
              onClick: async () => {
                const md = (detail.explain && (detail.explain.prMarkdown || detail.explain.markdown)) || '';
                if (!md) { showToast(t('noPrSummary')); return; }
                try {
                  if (navigator.clipboard && navigator.clipboard.writeText) {
                    await navigator.clipboard.writeText(md);
                    showToast(t('copiedPrToast', { id: taskId }));
                  } else {
                    window.prompt(t('copyPrPrompt'), md);
                  }
                } catch {
                  window.prompt(t('copyPrPrompt'), md);
                }
              },
            }),
          ]),
          draftBar,
          workerLogPre,
          diffContainer,
          el('h3', { text: t('explainHeading'), style: 'margin:8px 0 4px;font-size:13px;' }),
          el('pre', { className: 'box', text: detail.explain.markdown }),
          el('h3', { text: t('replayHeading', { n: detail.replay.anomalies.length }), style: 'margin:10px 0 4px;font-size:13px;' }),
          el('pre', { className: 'box', text: detail.replay.summaryText })
        );
      } catch (e) {
        showToast(t('errorPrefix') + e.message);
      }
    }

    function renderControlBar(activeRepo) {
      const bar = $('control-bar');
      const prof = activeRepo.profile || { mode: 'auto', profile: 'balanced', source: 'default:balanced', aimd: { strikes: 0, escalated: false } };
      const route = activeRepo.route || { l1Worker: 'claude', l2Worker: 'claude', reviewer: undefined, autoMerge: true, concurrency: 3, detectedHeadlessClients: [], drivers: {} };
      const job = activeRepo.waveJob || { running: false };

      const modeLabels = { auto: t('modeAuto'), quiet: t('modeQuiet'), strict: t('modeStrict') };
      const modeGroup = el('div', { className: 'mode-group', role: 'group', 'aria-label': t('modeLabel') },
        ['auto', 'quiet', 'strict'].map((m) =>
          el('button', {
            type: 'button',
            className: 'mode-btn',
            'aria-pressed': prof.mode === m ? 'true' : 'false',
            text: modeLabels[m],
            onClick: async () => {
              const btns = [...modeGroup.querySelectorAll('button')];
              btns.forEach((b) => { b.disabled = true; });
              try {
                const res = await apiPost('/api/SetMode', { repo: state.repo, mode: m, scope: 'local' });
                showToast(t('modeSetToast', { mode: modeLabels[res.mode] || res.mode, profile: tProfile(res.profile.profile) }));
                await loadSnapshot();
              } catch (e) {
                btns.forEach((b) => { b.disabled = false; });
                showToast(t('modeErrPrefix') + e.message);
              }
            },
          })
        )
      );

      const routeDesc =
        route.l1Worker !== route.l2Worker
          ? 'L1:' + route.l1Worker + ' · L2:' + route.l2Worker
          : t('workerLabel', { worker: route.l1Worker });
      const revDesc = route.reviewer ? t('revLabel', { rev: route.reviewer }) : t('revOff');
      const mergeDesc = route.autoMerge ? t('mergeAuto') : t('mergeManual');

      const waveBtn = el('button', {
        type: 'button',
        className: 'btn btn-primary',
        text: job.running ? t('waveRunningBtn') : t('runWaveBtn'),
        ...(job.running ? { disabled: 'true' } : {}),
        onClick: async () => {
          waveBtn.disabled = true;
          waveBtn.textContent = t('startingBtn');
          try {
            const res = await apiPost('/api/RunWave', { repo: state.repo, dryRun: false });
            showToast(t('waveDispatchedToast', { route: res.route.l1Worker + (res.route.l2Worker !== res.route.l1Worker ? '/' + res.route.l2Worker : '') }));
            startWavePolling();
            await loadSnapshot();
          } catch (e) {
            waveBtn.disabled = false;
            waveBtn.textContent = t('runWaveBtn');
            showToast(t('waveErrPrefix') + e.message);
          }
        },
      });

      const previewBtn = el('button', {
        type: 'button',
        className: 'btn',
        text: t('previewWaveBtn'),
        onClick: async () => {
          previewBtn.disabled = true;
          previewBtn.textContent = t('previewingBtn');
          try {
            const res = await apiPost('/api/RunWave', { repo: state.repo, dryRun: true });
            const w0 = res.result?.wavesExecuted?.[0];
            const previewEl = $('wave-preview-bar');
            if (!w0 || !w0.outcomes || w0.outcomes.length === 0) {
              previewEl.textContent = t('previewEmpty', { reason: res.result?.stoppedReason || t('noRunnableTasks') });
            } else {
              previewEl.textContent = t('previewSummary', {
                n: w0.outcomes.length,
                merge: res.route.autoMerge ? 'auto' : 'off',
                items: w0.outcomes.map((o) => o.taskId + ' [' + o.rigor + ' -> ' + (o.target || '?') + '/' + (o.profile || 'balanced') + ']').join('  |  '),
              });
            }
            previewEl.classList.remove('hidden');
          } catch (e) {
            showToast(t('previewErrPrefix') + e.message);
          } finally {
            previewBtn.disabled = false;
            previewBtn.textContent = t('previewWaveBtn');
          }
        },
      });

      const waveStatusBadges = [];
      if (job.running) {
        waveStatusBadges.push(el('span', { className: 'pill pill-warn', text: t('runningPill') }));
      } else if (job.lastError) {
        waveStatusBadges.push(el('span', { className: 'pill pill-bad', text: t('lastErrPill', { err: job.lastError.slice(0, 48) }) }));
      } else if (job.lastResult) {
        waveStatusBadges.push(
          el('span', {
            className: 'pill pill-ok',
            text: t('lastPill', { reason: job.lastResult.stoppedReason, w: job.lastResult.wavesExecuted?.length || 0 }),
          })
        );
      }

      bar.replaceChildren(
        el('div', { className: 'control-group' }, [
          el('span', { className: 'muted', text: t('modeLabel') }),
          modeGroup,
          el('span', { className: pillClass(prof.profile === 'guided' ? 'WARN' : 'OK'), text: t('profileLabel', { profile: tProfile(prof.profile) }) }),
          ...(prof.aimd?.escalated ? [el('span', { className: 'pill pill-bad', text: 'AIMD ' + prof.aimd.strikes + 'x' })] : []),
        ]),
        el('div', { className: 'control-group' }, [
          el('span', { className: 'repo-meta', style: 'margin:0;', text: routeDesc + revDesc + mergeDesc }),
          el('button', {
            type: 'button',
            className: 'btn',
            text: t('routeBtn'),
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
              showToast(t('waveFailedToast', { err: st.waveJob.lastError }));
            } else if (st.waveJob?.lastResult) {
              showToast(t('waveFinishedToast', { reason: st.waveJob.lastResult.stoppedReason }));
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
          showToast(t('savedRouteToast', { scope, l1: l1Worker, l2: l2Worker }));
          await loadSnapshot();
        } catch (e) { showToast(t('routeErrPrefix') + e.message); }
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
          showToast(t('recordedRejectToast', { id: taskId }));
          await loadSnapshot();
          await selectTask(taskId);
        } catch (e) { showToast(t('errorPrefix') + e.message); }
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
    for (const btn of document.querySelectorAll('#lang-switch .lang-btn')) {
      btn.addEventListener('click', () => setLang(btn.dataset.lang));
    }

    $('mem-search-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const q = $('mem-search-input').value.trim();
      if (!q) { $('mem-search-results').replaceChildren(); return; }
      try {
        const res = await apiGet('/api/SearchMemory?repo=' + encodeURIComponent(state.repo) + '&q=' + encodeURIComponent(q));
        const box = $('mem-search-results');
        if (!res.hits || res.hits.length === 0) {
          box.replaceChildren(el('p', { className: 'muted', text: t('noMemMatches', { q }) }));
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
      } catch (e) { showToast(t('searchErrPrefix') + e.message); }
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

    applyStaticI18n();
    loadSnapshot().then(() => connectSse()).catch((e) => showToast(e.message));
  </script>
</body>
</html>
`;
}
