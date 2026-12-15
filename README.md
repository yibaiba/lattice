# Lattice

> **A lightweight safety guardrail, shared memory, and task runner for AI coding agents** — works with Claude Code, Codex, Cursor, Pi, Gemini CLI, Antigravity, and OpenCode. Zero prompt bloat, clean Git, zero MCP by default.

**English** | [简体中文](./README.zh-CN.md)

---

## What Problem Does Lattice Solve?

If you code with AI agents every day, you have probably run into these four frustrations:

1. **Agents get lazy, touch the wrong files, or write fake tests**
   Think `// ... existing code`, deleted assertions, `.skip()`, or hallucinated imports.
   → **How Lattice helps**: Real-time hooks block bad edits as they happen, and one command (`lt gate`) runs typecheck, lint, tests, secret scan, anti-laziness, and import checks. Add `--mutate` to inject a deliberate bug into your diff and expose tests that pass no matter what.

2. **Switching tools or starting a new chat wipes out all context**
   The bug you fixed yesterday happens again today; moving from Claude Code to Codex or Cursor starts from zero.
   → **How Lattice helps**: All 7 AI clients share one local SQLite brain. Mistakes become **Pitfall Vaccines** that automatically warn the agent the next time a matching error or file path shows up—and after 3 hits, you can graduate them into deterministic hard rules.

3. **Strict prompts dumb down frontier models, while loose rules let smaller models go off the rails**
   A bloated `AGENTS.md` hurts both sides.
   → **How Lattice helps**: Adaptive guardrails automatically stay quiet for strong frontier models, and tighten automatically (with pre-sliced context packs via `lt brief`) for local/smaller models or after repeated failures.

4. **Running multiple tasks in parallel usually ends in merge chaos**
   → **How Lattice helps**: Define clear task boundaries, then run `lt wave`. Lattice spins up isolated Git worktrees in parallel, routes simple vs. complex tasks to the right models, runs cross-model review with automatic repair loops, and merges finished branches safely in dependency order.

---

## 30-Second Quickstart

### 1. Install (Requires Node ≥ 22.13, Git, pnpm — pure TypeScript, no Python or native SQLite build)

**macOS / Linux / WSL2:**

```bash
curl -fsSL https://raw.githubusercontent.com/yibaiba/lattice/main/install.sh | bash
```

**Windows (PowerShell, no admin rights needed):**

```powershell
irm https://raw.githubusercontent.com/yibaiba/lattice/main/install.ps1 | iex
```

<details>
<summary>Alternative: Clone from source & enable shell tab-completion</summary>

```bash
# Install from source and register `lattice` + `lt` globally
git clone https://github.com/yibaiba/lattice.git
cd lattice
pnpm install
pnpm build
pnpm link:global

# Optional: shell tab-completion (zsh | bash | pwsh)
lt completion zsh
```

</details>

### 2. Enable in Any Repo (Non-Destructive & Cleanly Removable)

```bash
cd /path/to/your-project

# Preview every planned change without writing anything
lt init --auto --dry-run

# Auto-detect installed AI clients, tech stack, test commands, and project rules
lt init --auto --git-hooks
```

> **Minimal Git footprint**: Only 3 things under `.lattice/` are tracked in Git (`lattice.yaml`, `specs/`, and a merge-conflict-free `stream.jsonl`). The local SQLite database, logs, and caches stay gitignored.

---

## 90% of Daily Use = Just 4 Commands

When you chat normally in Claude Code, Codex, Cursor, or Pi, **Lattice hooks protect you automatically in the background**. When you want to steer things directly, you only need four commands:

| Command   | When to run it                                                                                    |
| :-------- | :------------------------------------------------------------------------------------------------ |
| `lt next` | **Not sure what to do next?** Shows the single highest-priority next command                      |
| `lt gate` | **Before committing** — runs all checks in one shot (add `--mutate` to catch weak tests)          |
| `lt pr`   | **Ready to open a PR** — exports a clean PR body with spec diff, gate proof, and verdicts         |
| `lt ui`   | **Want a visual view** — opens the local web dashboard (`http://127.0.0.1:4173`) for diffs & logs |

---

## 4 Everyday Workflows

### 1. Check Blast Radius Before Touching Legacy Code

```bash
# 1. Find the key files and symbols around a module
lt map auth

# 2. Trace what actually depends on a symbol (supports TS/JS aliases, monorepos & 10+ languages)
lt blast src/auth/token.ts#verifyToken

# 3. Create a scoped task directly from the blast radius (auto-fills allowed files & context)
lt task create "Add refresh token rotation" --from-blast src/auth/token.ts#verifyToken

# 4. Claim & implement -> verify with mutation probe -> export PR description
lt task claim <taskId>
lt gate <taskId> --mutate
lt pr <taskId> --out pr.md
```

### 2. Stop Your AI From Repeating the Same Mistake

```bash
# Pin a durable project fact (updating it supersedes the old value while keeping history)
lt mem set auth.token "Store refresh tokens in HttpOnly cookies, never localStorage"

# Save a Pitfall Vaccine that auto-injects when matching errors or files appear
lt mem lesson "Never run real DB migrations inside unit tests" --trigger "migration" --paths "test/**"

# Search across sessions, facts, and lessons (English + CJK supported)
lt mem search "refresh token"

# After a lesson triggers 3 times, promote it into a deterministic hard rule
lt mem graduate --apply
```

> Add `--global` to save a lesson to your personal cross-repo brain (`~/.lattice/brain.sqlite`). Future repos running `lt init --auto` automatically inherit matching lessons for their tech stack.

### 3. Run Multiple Tasks in Parallel (Mix Frontier & Local Ollama Models)

Configure your preferred model split once, then run `lt wave` with zero flags in any repo:

```bash
# 1. One-time routing setup (interactive wizard; or skip it for zero-config auto-detection)
lt route

# Optional: route routine L1 tasks to a local Ollama model while keeping L2 on frontier models
lt route add-driver local-qwen --ollama qwen2.5-coder:14b --set-l1

# 2. Preview conflict-free parallel waves, then run
lt wave --dry-run
lt wave
```

Monitor or recover anytime:

```bash
lt wave status      # inspect current stage & worktrees
lt wave resume      # resume from the last checkpoint after an interruption
lt wave cancel <id> # stop dispatch while keeping worktrees intact for inspection
```

### 4. Experiment Safely & Roll Back in One Command

Lattice records invisible Git shadow checkpoints (no commit-history clutter, protected from `git gc`):

```bash
lt ckpt list                                          # list checkpoints
lt diff                                               # inspect current diff
lt fork <ckptId> --reason "try a simpler design"      # record dead-end and branch back
lt rollback <ckptId> --apply                          # restore a clean checkpoint
```

---

## Supported AI Clients & Languages

**7 AI coding clients work out of the box and share one brain:**

| Client              | Native Integration                                         | Default Footprint     |
| :------------------ | :--------------------------------------------------------- | :-------------------- |
| **Claude Code**     | Full lifecycle hooks (incl. `PreCompact`) + 3 skills       | ~180 tokens, zero MCP |
| **Codex CLI**       | `.codex/config.toml` + `.codex/hooks.json` + 3 skills      | ~180 tokens, zero MCP |
| **Gemini CLI**      | Full lifecycle hooks (incl. `PreCompress`) + 3 skills      | ~180 tokens, zero MCP |
| **Cursor**          | Shell/file hooks + 3 skills                                | ~180 tokens, zero MCP |
| **Pi Coding Agent** | Native `.pi/extensions/lattice.ts` + `/lattice-*` commands | ~180 tokens, zero MCP |
| **Antigravity**     | Native `.agents/plugins/lattice/` workspace plugin         | ~180 tokens, zero MCP |
| **OpenCode**        | Git `pre-commit` safety net + 3 skills                     | ~180 tokens, zero MCP |

> **Why zero MCP by default?** Dumping dozens of MCP tool schemas into every prompt wastes context and hurts prompt caching. Lattice defaults to fast Hooks + CLI + 3 on-demand skills. If you use a restricted client without shell access, opt in with `lt init --auto --with-mcp` (11 tools).

**Polyglot code intelligence & rule packs (`lt pack scan`)**: TypeScript / JavaScript (including React, Vue, Svelte, `tsconfig` path aliases & monorepos), Python, Go, Rust, Java, Kotlin, C#, Ruby, PHP, Dart, and Swift. Install or share pluggable external skills with `lt skill add <path|url>`.

---

## Staying Out of Frontier Models' Way

Not every model needs the same level of hand-holding. Lattice adapts automatically (default: `auto`):

```bash
lt mode           # inspect current harness mode
lt mode auto      # default: quiet for frontier models, tighter for local/small models or after 2 failures
lt mode quiet     # minimal intervention (still keeps a safety floor on sensitive paths)
lt mode strict    # full guardrails + mutation proofing
```

`lt doctor` also audits your `AGENTS.md` / `CLAUDE.md` for bloated or contradictory prompt rules that can degrade strong models.

---

## Maintenance, Upgrades & Clean Uninstall

```bash
lt doctor --fix   # diagnose & auto-fix configs, event sync, orphaned worktrees & bloated AGENTS.md
lt self-update    # update global Lattice CLI + shims (--check to inspect first)
lt upgrade        # refresh repo-managed hooks & skills
lt uninstall      # cleanly remove only Lattice entries without touching your own configs
```

---

## Deep-Dive Reference (Expand as Needed)

<details>
<summary>Full Command Cheatsheet</summary>

| Group               | Commands                                                                                                              | Purpose                                              |
| :------------------ | :-------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------- |
| **Daily**           | `lt init`, `lt next`, `lt status [--all]`, `lt gate`, `lt explain [--pr]`, `lt pr`, `lt ui`                           | 90% of day-to-day usage                              |
| **Specs**           | `lt spec init\|list\|show\|sync\|validate\|ready\|blast\|stale`                                                       | Living specs & delta validation                      |
| **Tasks & Waves**   | `lt task create\|list\|ready\|show\|claim\|step\|release\|cancel\|reap`, `lt plan apply`, `lt wave`, `lt merge-queue` | Tasks, YAML DAG plans, parallel waves & serial merge |
| **Review & Ship**   | `lt submit`, `lt review`, `lt verify`, `lt relay --to <client>`, `lt arena run\|pick`, `lt archive`                   | Cross-model review, handoffs & multi-model races     |
| **Code & Logs**     | `lt map`, `lt slice`, `lt blast`, `lt run <cmd>`, `lt log search\|read`                                               | Repo map, symbol slicing, blast radius & log search  |
| **Memory**          | `lt mem set\|facts\|search\|timeline\|get\|export\|lesson\|graduate\|inoculate\|compact`                              | Facts, pitfall vaccines, global brain & compaction   |
| **Routing & Rules** | `lt mode`, `lt route`, `lt brief`, `lt gate list\|add\|rm`, `lt pack`, `lt skill`                                     | Adaptive mode, model routing, rule packs & skills    |
| **Time-Travel**     | `lt wt create\|list\|clean`, `lt lock`, `lt ckpt`, `lt diff`, `lt replay`, `lt fork`, `lt rollback`                   | Isolated worktrees, TTL locks & shadow checkpoints   |
| **Ops & Debug**     | `lt doctor`, `lt stats [--by-model]`, `lt sync`, `lt hook test`, `lt mcp`, `lt completion`                            | Diagnostics, model ROI stats, hook dry-runs          |

Run `lt <command> --help` for full flags on any command.

</details>

<details>
<summary>Recovery, Merge Conflicts & Safety Guarantees</summary>

- **Interrupted wave runs**: Run `lt wave status [runId]` to inspect every task stage and worktree, then `lt wave resume [runId]` to continue from the saved checkpoint. If an external model call ended with an unknown outcome, inspect the worktree (`git status`), logs, and `lt replay <taskId>` before completing it manually.
- **Partial merge conflicts**: If one branch conflicts, `lt wave` exits with code 1 and reports `merge_failed`. Dependent tasks pause while unrelated tasks keep running. Inspect waiting tasks with `lt wave plan` and `lt merge-queue --dry-run`, resolve the conflict inside that task's worktree, then run `lt merge-queue` and `lt wave`.
- **No silent commits or branch switches**: Workers must commit their own changes; if a reused worktree already has uncommitted edits, `lt wave` stops and reports the exact path instead of overwriting or auto-committing your work. `lt merge-queue` requires the target branch to be checked out in the main worktree and never switches branches for you.
- **Revision-bound approvals**: L2 Review/Verify approvals bind to the exact submitted revision. A clean rebase keeps approvals only when changed paths, file modes, and before/after Git objects still match; after conflict resolution or code edits, follow `lt next` to re-run gate, submit, review, and verify.
- **Non-code deliverables**: Use `--delivery research` for committed report tasks or `--delivery verification` for executable acceptance checks (`--ac`) with captured logs.
- **Auditable emergency bypass**: Set `LATTICE_BYPASS=1` or `LATTICE_HOOK_MODE=warn` to bypass hooks temporarily—every bypass is recorded in the event stream and surfaced in `lt explain` / `lt pr`.
- **State sync & rebuild**: Run `lt sync --check` to compare local SQLite state against `.lattice/stream.jsonl`, `lt sync` to publish queued events and replay additions, and `lt sync --rebuild` only after inspecting and backing up a rewritten history.

</details>

<details>
<summary>Verified Performance & Reliability Benchmarks</summary>

Measured on a temporary repository with 10,000 Git files, 10,000 tasks, 10,000 sessions, 100,000 log lines, and 100,000 state events (Node v24):

| Check                                 | Verified Result                                 | Reproduce with               |
| :------------------------------------ | :---------------------------------------------- | :--------------------------- |
| Point lookup (10k tasks)              | P50 **0.08 ms**                                 | `pnpm run bench:reliability` |
| FTS5 search (10k tasks / 100k logs)   | P50 **0.03 ms**                                 | `pnpm run bench:reliability` |
| Warm hook fast-path                   | P50 **1.78 ms** (0 failed calls, clean state)   | `pnpm run bench:reliability` |
| Full SQLite rebuild from 100k events  | **~7 s** (6-table digest verified every pass)   | `pnpm run bench:reliability` |
| Concurrent multi-process claim stress | **100 / 100 rounds passed** (zero double-claim) | `pnpm run test:claims`       |
| Local CI suite                        | **48 test files / 258 tests passed**            | `pnpm run ci:local`          |

> Run `pnpm build && pnpm --silent bench:reliability` for full JSON metrics (including empty-Node vs. hook-bundle cold-start controls), or add `--active` to benchmark 10,000 tasks with 1,000 active claims.

</details>

---

## License

MIT
