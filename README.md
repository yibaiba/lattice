# Lattice

[![Node](https://img.shields.io/badge/node-%3E%3D22.13-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Default Footprint](<https://img.shields.io/badge/default%20context-~180%20tokens%20(zero%20MCP)-0969da>)](#supported-clients--languages)
[![Clients](https://img.shields.io/badge/clients-7%20supported-1f2328)](#supported-clients--languages)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md)

**A unified local guardrail, shared memory, and parallel workflow layer for Claude Code, Codex CLI, Gemini CLI, Cursor, Pi, Antigravity, and OpenCode.**

Written in pure TypeScript on Node.js's built-in `node:sqlite`, Lattice runs with no background daemon, no Python runtime, and no native SQLite compilation. It defaults to lightweight hooks, CLI commands, and on-demand skills without injecting MCP tool schemas; MCP remains opt-in.

| Default Context Overhead     | Warm Hook Latency   | Client & Language Coverage       | Concurrency Stress                  |
| :--------------------------- | :------------------ | :------------------------------- | :---------------------------------- |
| **`~180 tokens`** (zero-MCP) | **`1.78 ms`** (P50) | **`7` clients / `11` languages** | **`100 / 100`** claim rounds passed |

![Lattice War Room local dashboard](./docs/assets/war-room.png)
_Local War Room (`lt ui`): multi-repo overview, wave DAG queue, adaptive mode & model routing, inline diff review, and intent brief (built-in EN/ZH toggle, zero external dependencies, loopback-only)._

---

## Comparison

| Dimension            | Raw AI Agents     | Prompt / MCP-Heavy Frameworks        | **Lattice**                                                          |
| :------------------- | :---------------- | :----------------------------------- | :------------------------------------------------------------------- |
| **Context Overhead** | 0                 | 2,000–10,000+ tokens (cache churn)   | **~180 tokens default** (zero MCP; opt-in `--with-mcp` for 11 tools) |
| **Enforcement**      | Manual review     | Prompt reminders, easily bypassed    | **Real-time hooks + deterministic gate + worktree mutation probe**   |
| **Shared Memory**    | Siloed per client | Manual Markdown files, goes stale    | **Shared local SQLite across 7 clients**, lessons graduate to rules  |
| **Model Adaptation** | None              | Static rules across all models       | **`auto/quiet/strict` adaptive profile** + L1/L2 & Ollama routing    |
| **Git Footprint**    | None              | Dozens of prompt templates & indexes | **3 tracked paths**: `.lattice/{lattice.yaml, specs/, stream.jsonl}` |

---

## In Action

Real CLI output from `lt blast`, `lt wave plan`, and `lt gate --mutate` on a TypeScript/Node service:

```text
$ lt blast src/auth/token.mjs#verifyToken
Blast Radius for src/auth/token.mjs#verifyToken (depth=2, impacted=3)
  [hop 1] src/auth/session.mjs <- src/auth/token.mjs (import: verifyToken, issueToken)
  [hop 1] src/routes/login.mjs <- src/auth/token.mjs (import: verifyToken)
  [hop 1/test] test/token.test.mjs <- src/auth/token.mjs (import: verifyToken, issueToken)
  Specs: auth
  Suggested allow: src/auth/session.mjs, src/auth/token.mjs, src/routes/login.mjs, test/token.test.mjs

$ lt wave plan
Wave 1 (2 parallel task(s)):
  ▶ AUTH-ROTATE [L2/ready] Rotate refresh tokens atomically
  ▶ AUTH-RATELIMIT [L1/ready] Add login rate limiter
Wave 2 (1 parallel task(s)):
  · AUTH-AUDIT [L1/ready] Record auth audit trail deps=[AUTH-ROTATE]

$ lt gate AUTH-ROTATE --mutate
PASS gate gate-fe73e714 (2558ms, 0 issue(s), 0 escape(s))
  Mutation Probe: 1/1 killed (100% kill score, sandbox=worktree)
```

---

## Features

- **Real-time hooks and deterministic gates**: Enforces edit-time guardrails and runs typecheck, tests, secret scans, placeholder/skipped-test detection, and symbol import checks via `lt gate`. Supports isolated diff mutation testing (`--mutate`) to verify test effectiveness.
- **Cross-client memory and rule graduation**: All 7 clients share one local SQLite store. Record durable project facts (`lt mem set`) and error-triggered lessons (`lt mem lesson`) that surface automatically on matching errors or file paths, and promote recurring lessons into deterministic `.lattice/lattice.yaml` rules (`lt mem graduate`).
- **Code intelligence and scoped tasks**: Polyglot symbol indexing and impact tracing (`lt map`, `lt blast`) with `tsconfig` path-alias and monorepo support, plus `--from-blast` task creation to auto-populate allowed paths and context slices.
- **Model routing and parallel execution**: Configure L1/L2 worker and reviewer models once via `lt route` (including local Ollama models), then run `lt wave` to execute independent tasks in isolated Git worktrees, run cross-model review, and merge sequentially through `lt merge-queue`.
- **Adaptive strictness**: `lt mode` supports `auto`, `quiet`, and `strict`. In `auto` mode, capable frontier models receive minimal intervention while smaller/local models or repeated failures automatically increase verification strictness, with a baseline safety floor on high-risk paths.

## Requirements & Installation

Requires **Node.js ≥ 22.13** and **Git** (`pnpm` is only required for source installs).

### npm (Recommended, zero runtime dependencies)

```bash
npm install -g @yibaiba/lattice
# Or run directly without a global install:
npx @yibaiba/lattice init --auto --dry-run
```

Registers `lattice` and `lt` globally.

### macOS / Linux / WSL2 (Source Installer)

```bash
curl -fsSL https://raw.githubusercontent.com/yibaiba/lattice/main/install.sh | bash
```

### Windows (PowerShell, Source Installer)

```powershell
irm https://raw.githubusercontent.com/yibaiba/lattice/main/install.ps1 | iex
```

The installer creates command shims under `%LOCALAPPDATA%\lattice\bin` and adds the directory to the current user's `Path` (no administrator privileges required).

### From Source

```bash
git clone https://github.com/yibaiba/lattice.git
cd lattice
pnpm install
pnpm build
pnpm link:global
```

Optional shell tab-completion (`zsh`, `bash`, `pwsh`):

```bash
lt completion zsh
```

## Quick Start

Initialize Lattice in any Git repository:

```bash
cd /path/to/your-repo

# Preview planned file changes without writing
lt init --auto --dry-run

# Auto-detect installed clients, stack, test scripts, and baseline rules
lt init --auto --git-hooks
```

Once initialized, **you do not need to memorize CLI commands or explicitly mention Lattice in every prompt**. Client hooks run automatically in the background, and the installed `AGENTS.md` snippet plus 3 on-demand skills (`lattice-spec`, `lattice-dev`, `lattice-audit`) let Antigravity, Codex, Claude Code, Cursor, Pi, and other clients match your normal requests by intent and invoke Lattice automatically:

- **Plan & trace impact**: `"Plan refresh token rotation and check which files are impacted first"`
- **Run parallel tasks**: `"Split the frontend and backend work into parallel tasks and merge once verified"`
- **Verify & draft PR**: `"Review these changes, run mutation checks, and draft a PR summary"`
- **Save a lesson**: `"Remember this pitfall across future projects so we do not hit it again"`

The everyday CLI loop compresses into **3 verbs** (agents run these automatically; humans can invoke them anytime):

```bash
lt start "Add token rotation"      # Create & claim a scoped L1 task (or pass an existing task ID / --from-diff / --wt)
lt done                            # Gate, submit, fold spec delta (L1), and save session memory (add --scoped on dirty WIP)
lt undo --apply                    # Instantly revert to the latest pre-edit or green-gate safety snapshot
```

Other handy commands (`lt ui` for the local dashboard, `lt next` for the single next action, `lt pr` for PR summaries):

```bash
lt next               # Show the single highest-priority next action
lt pr --out pr.md     # Export a PR description with spec delta, gate, and review trail
lt ui                 # Open the local dashboard (default http://127.0.0.1:4173)
```

## Core Workflows

### 1. Impact Analysis & Scoped Tasks

```bash
# Inspect key files and symbols in a module
lt map auth

# Trace references and cross-package impact for a symbol
lt blast src/auth/token.ts#verifyToken

# Create & claim a task directly from blast radius or an already-started diff
lt start "Add refresh token rotation" --from-blast src/auth/token.ts#verifyToken
lt start "Fix share race condition" --from-diff
lt done --mutate
```

### 2. Shared Memory & Lessons

```bash
# Pin a project fact (updating the same key preserves history)
lt mem set auth.token "Refresh tokens must be stored in HttpOnly cookies"

# Record a lesson that triggers on matching error patterns or file paths
lt mem lesson "Do not run real DB migrations in unit tests" --trigger "migration" --paths "test/**"

# Search sessions, facts, and lessons (English + CJK)
lt mem search "refresh token"

# Promote lessons triggered 3+ times into deterministic rules
lt mem graduate --apply
```

Pass `--global` to store a lesson in `~/.lattice/brain.sqlite`; future repositories initialized with `lt init --auto` automatically inherit lessons matching their detected stack.

### 3. Model Routing & Parallel Waves

```bash
# Configure global worker/reviewer routing (optional; auto-detects installed CLIs if omitted)
lt route

# Register a local Ollama model for routine L1 tasks
lt route add-driver local-qwen --ollama qwen2.5-coder:14b --set-l1

# Preview conflict-free parallel waves and execute
lt wave --dry-run
lt wave
```

Inspect or recover an active or interrupted run:

```bash
lt wave status [runId]   # Show task stages and worktree paths
lt wave resume [runId]   # Resume from the last saved checkpoint
lt wave cancel <runId>   # Stop dispatch and keep worktrees for inspection
```

### 4. Checkpoints & Rollback

Lattice stores shadow checkpoints under `refs/lattice/checkpoints/*`, keeping normal commit history clean and preventing `git gc` pruning:

```bash
lt ckpt list
lt diff
lt fork <ckptId> --reason "switch implementation approach"
lt rollback <ckptId> --apply
```

### 5. Adaptive Mode

```bash
lt mode           # Show current mode
lt mode auto      # Default: adjusts by model capability and recent failures
lt mode quiet     # Minimal intervention (keeps baseline floor on sensitive paths)
lt mode strict    # Full guardrails and mutation checks
```

## Supported Clients & Languages

### Client Integrations

| Client              | Integration                                                      |
| :------------------ | :--------------------------------------------------------------- |
| **Claude Code**     | Lifecycle hooks (including `PreCompact`) + 3 on-demand skills    |
| **Codex CLI**       | `.codex/config.toml`, `.codex/hooks.json` + 3 on-demand skills   |
| **Gemini CLI**      | Lifecycle hooks (including `PreCompress`) + 3 on-demand skills   |
| **Cursor**          | Shell and file-edit hooks + 3 on-demand skills                   |
| **Pi Coding Agent** | Native `.pi/extensions/lattice.ts` extension + `/lattice-*` cmds |
| **Antigravity**     | Native workspace plugin under `.agents/plugins/lattice/`         |
| **OpenCode**        | Git `pre-commit` gate + 3 on-demand skills                       |

The default installation uses lightweight hooks and skills (~180 tokens) with no MCP server. For clients without shell access, enable the 11-tool MCP server with `lt init --auto --with-mcp`.

### Languages

Code indexing, blast-radius analysis, and rule-pack scanning (`lt pack scan`) support TypeScript / JavaScript (including React, Vue, Svelte, `tsconfig` path aliases, and monorepos), Python, Go, Rust, Java, Kotlin, C#, Ruby, PHP, Dart, and Swift. External skills can be installed with `lt skill add <path|url>`.

## Repository Layout

Repository-level directory:

```text
.lattice/
├── lattice.yaml        # Repo config: gate commands, rules, mode (tracked in Git)
├── specs/              # Living specs and task change specs (tracked in Git)
├── stream.jsonl        # Append-only event stream with merge=union (tracked in Git)
└── .local/             # Local SQLite database, logs, runtime state (gitignored)
```

User-level directory (shared across repositories):

```text
~/.lattice/
├── routing.yaml        # Global model routing and default mode
└── brain.sqlite        # Cross-repository lessons store
```

### Compatibility With Existing Configs

Enabling Lattice in an existing repository preserves all pre-existing agent and editor configurations:

- **`AGENTS.md`**: Appends a 7-line `<!-- lattice:start --> ... <!-- lattice:end -->` block without touching existing content. `lt uninstall` removes only that block and restores the original file.
- **Existing skills and plugins**: Installed under isolated namespaces (`lattice-spec`, `lattice-dev`, `lattice-audit`, and `.agents/plugins/lattice/`) without modifying other skills or plugins.
- **Client and Git hook configs**: Incrementally merged into `.codex/`, `.claude/`, `.gemini/`, and `.git/hooks/pre-commit`; `lt uninstall` strips only Lattice-managed entries.
- **Local-only event stream**: Pass `lt init --auto --sync-mode local` to keep `stream.jsonl` untracked in Git, and use `--dry-run` first to preview every planned change.

## Maintenance & Uninstall

```bash
lt doctor --fix                  # Check and repair config, event sync, orphaned worktrees, and AGENTS.md bloat
npm i -g @yibaiba/lattice@latest # Update npm global install (or `lt self-update` for script installs)
lt upgrade                       # Refresh repository-managed hooks and skills
lt uninstall                     # Remove only Lattice-managed entries while preserving existing config
```

## Appendix

<details>
<summary>CLI Reference</summary>

| Group           | Commands                                                                                                              | Description                                            |
| :-------------- | :-------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------- |
| **Core**        | `lt init`, `lt next`, `lt status [--all]`, `lt gate`, `lt explain [--pr]`, `lt pr`, `lt ui`                           | Setup, guidance, gate checks, PR export, local UI      |
| **Specs**       | `lt spec init\|list\|show\|sync\|validate\|ready\|blast\|stale`                                                       | Living specs and change validation                     |
| **Tasks**       | `lt task create\|list\|ready\|show\|claim\|step\|release\|cancel\|reap`, `lt plan apply`, `lt wave`, `lt merge-queue` | Task lifecycle, YAML DAGs, parallel waves, merge queue |
| **Review**      | `lt submit`, `lt review`, `lt verify`, `lt relay --to <client>`, `lt arena run\|pick`, `lt archive`                   | Review, verification, handoff, multi-model race        |
| **Code & Logs** | `lt map`, `lt slice`, `lt blast`, `lt run <cmd>`, `lt log search\|read`                                               | Repo map, slicing, impact tracing, FTS5 log search     |
| **Memory**      | `lt mem set\|facts\|search\|timeline\|get\|export\|lesson\|graduate\|inoculate\|compact`                              | Facts, lessons, cross-repo sync, compaction            |
| **Config**      | `lt mode`, `lt route`, `lt brief`, `lt gate list\|add\|rm`, `lt pack`, `lt skill`                                     | Strictness, routing, briefings, rule packs, skills     |
| **Workspace**   | `lt wt create\|list\|clean`, `lt lock`, `lt ckpt`, `lt diff`, `lt replay`, `lt fork`, `lt rollback`                   | Worktrees, leases, checkpoints, replay                 |
| **Diagnostics** | `lt doctor`, `lt stats [--by-model]`, `lt sync`, `lt hook test`, `lt mcp`, `lt completion`                            | Diagnostics, per-model stats, sync, hook dry-runs      |

Run `lt <command> --help` for full options on any command.

</details>

<details>
<summary>Operational Notes, Conflicts & Recovery</summary>

- **Interrupted runs**: Run `lt wave status [runId]` to inspect task stages and worktrees, and `lt wave resume [runId]` to continue from the last checkpoint. If an external model call terminated with an unknown outcome, inspect the worktree (`git status`), logs, and `lt replay <taskId>` before proceeding manually.
- **Merge conflicts**: When a branch conflicts, `lt wave` exits with code `1` and reports `merge_failed`. Dependent tasks wait while independent tasks continue. Inspect state with `lt wave plan` and `lt merge-queue --dry-run`, resolve conflicts in the task worktree, then run `lt merge-queue` and `lt wave`.
- **Workspace boundaries**: Workers must commit their own changes. If a reused worktree contains uncommitted edits, `lt wave` stops and reports the path without committing or overwriting user changes. `lt merge-queue` requires the target branch to be checked out in the main worktree and never switches branches automatically.
- **Revision-bound approvals**: L2 Review/Verify approvals bind to the submitted revision. A clean rebase preserves approvals only when changed paths, file modes, and before/after Git objects match. After conflict resolution or code changes, follow `lt next` to re-run gate, submit, review, and verify.
- **Non-code deliverables**: Use `--delivery research` for committed report tasks or `--delivery verification` for executable acceptance checks (`--ac`).
- **Emergency bypass**: Set `LATTICE_BYPASS=1` or `LATTICE_HOOK_MODE=warn` to bypass hooks temporarily. All bypasses are recorded in the event stream and surfaced in `lt explain` and `lt pr`.
- **State sync and rebuild**: Run `lt sync --check` to verify local SQLite projections against `.lattice/stream.jsonl`, `lt sync` to publish queued events and replay additions, and `lt sync --rebuild` only after inspecting and backing up a rewritten history.

</details>

<details>
<summary>Benchmarks</summary>

Measured in a temporary repository with 10,000 Git files, 10,000 tasks, 10,000 sessions, 100,000 log lines, and 100,000 state events (Node v24):

| Benchmark                             | Result                               | Command                      |
| :------------------------------------ | :----------------------------------- | :--------------------------- |
| Point lookup (10k tasks)              | P50 `0.08 ms`                        | `pnpm run bench:reliability` |
| FTS5 search (10k tasks / 100k logs)   | P50 `0.03 ms`                        | `pnpm run bench:reliability` |
| Warm hook fast-path                   | P50 `1.78 ms` (0 failures)           | `pnpm run bench:reliability` |
| Full SQLite rebuild from 100k events  | ~`7 s` (6-table digest verified)     | `pnpm run bench:reliability` |
| Concurrent multi-process claim stress | `100 / 100` rounds passed            | `pnpm run test:claims`       |
| Local CI suite                        | `48` test files / `258` tests passed | `pnpm run ci:local`          |

Run `pnpm build && pnpm --silent bench:reliability` for full JSON metrics (including empty-Node vs. hook-bundle cold-start controls), or pass `--active` to benchmark 10,000 tasks with 1,000 active claims.

</details>

## License

MIT
