# Lattice

> **Next-generation, zero-bloat AI coding harness** — Adaptive AIMD Harness Profiles, OpenSpec Living Specs, 7-Client Unified Hooks, 10-Language Grounding & Anti-Laziness/Mutation Gates, AutoDream Memory, Zero-Flag Parallel Waves (`lt route` + `lt wave`), and an interactive zero-dependency local War Room UI.

[中文文档 (README.zh-CN.md)](./README.zh-CN.md)

---

## Why Lattice?

Most legacy AI coding harnesses (like Trellis) suffer from template sprawl, hundreds of markdown files polluting Git, slow multi-second hooks, blind context dumping, and zero defense against models that write `// ... existing code`, `.skip()` tests, or hallucinated imports.

| Dimension                          | Legacy Harnesses (e.g. Trellis)                         | **Lattice**                                                                                                        |
| :--------------------------------- | :------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------- |
| **Git Footprint**                  | Dozens of prompts, commands, `index.md` merge conflicts | **3 tracked concepts**: `.lattice/{lattice.yaml, specs/, stream.jsonl}` (`merge=union`, zero conflicts)            |
| **Runtime & Storage**              | Python / native SQLite compilation issues               | **Pure TypeScript (Node ≥ 22.13)** + built-in `node:sqlite` WAL & FTS5                                             |
| **Tool & Skill Surface**           | 10+ slash commands & bloated tool schemas               | **Zero-MCP progressive default (~180 always-on tokens: Hooks + 3 Skills + CLI)**; opt-in `--with-mcp` (11 tools)   |
| **Model Adaptation**               | Same noisy rules degrade frontier models                | **5-layer Adaptive AIMD Profiles (`frontier`/`balanced`/`guided`)** + `lt mode auto\|quiet\|strict` + Risk Floor   |
| **Anti-Laziness & Anti-Fake-Test** | Prompt reminders easily ignored by LLMs                 | **Deterministic Pre/Post Hooks + 10-Lang Symbol/Import Probe + Worktree Diff Mutation Probe** (`lt gate --mutate`) |
| **Multi-Client & Routing**         | Siloed per IDE; verbose per-run CLI flags               | **7 native clients sharing one brain + one-time `lt route` (L1/L2 split & `--ollama`) → zero-flag `lt wave`**      |
| **Hook Latency**                   | Multi-second scripts                                    | **Single-file esbuild fast-path** (`~13ms` engine, `~40ms` cold CLI)                                               |

---

## Supported Clients (All Synced via One Shared Brain)

| Client                | Hooks                                                                                                                       | Opt-in MCP (`--with-mcp`)                          | Skills / Plugin                           |
| :-------------------- | :-------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------- | :---------------------------------------- |
| **Claude Code**       | `SessionStart`, `PreToolUse`, `PostToolUse`, `Subagent*`, `PreCompact`, `Stop`                                              | `.mcp.json` (11 tools, opt-in)                     | `.claude/skills/lattice-{spec,dev,audit}` |
| **Antigravity (AGY)** | Strict `protojson` `SessionStart`, `PreToolUse`, `PostToolUse → PreInvocation`, `Stop`                                      | `.agents/plugins/lattice/mcp_config.json` (opt-in) | Native `.agents/plugins/lattice/` bundle  |
| **Gemini CLI**        | `SessionStart` (`startup/resume/clear`), `BeforeTool`, `AfterTool`, **`PreCompress`**, `AfterAgent`                         | `.gemini/settings.json` `mcpServers` (opt-in)      | `.agents/skills/lattice-{spec,dev,audit}` |
| **Codex CLI**         | `SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`                                                                         | `.codex/config.toml` (opt-in)                      | `.agents/skills/lattice-{spec,dev,audit}` |
| **Pi Coding Agent**   | Native `.pi/extensions/lattice.ts` (`model_select`, `tool_call`, `tool_result`, `session_before_compact/tree`, `agent_end`) | Native `pi.registerTool` + `.pi/mcp.json` (opt-in) | `.pi/skills/` + `/lattice-*` TUI commands |
| **Cursor**            | `beforeShellExecution`, `afterFileEdit`, `stop`                                                                             | `.cursor/mcp.json` (opt-in)                        | `.agents/skills/lattice-{spec,dev,audit}` |
| **OpenCode**          | Git `pre-commit` safety net + CLI                                                                                           | `opencode.json` (opt-in)                           | `.agents/skills/lattice-{spec,dev,audit}` |

---

## Architecture at a Glance

```mermaid
flowchart LR
  Spec["1. lattice-spec\nlt map / blast / spec validate\nlt spec ready"] --> Dev["2. lattice-dev\nlt task claim / step\nReal-time Hooks + Vaccines"]
  Dev --> Gate["3. Deterministic Gate\nAnti-Laziness + Import Probe\nlt gate --mutate + TDD Proof"]
  Gate --> Audit["4. lattice-audit / Relay\nlt explain / lt relay --to claude\nRBAC Review & Verify (3x Breaker)"]
  Audit --> Archive["5. Living Specs & Memory\nlt archive (REQ-* Delta Merge)\nAutoDream + Global Brain"]
```

---

## Quick Start

### Option A: One-Line Installer (Node ≥ 22.13 + git + pnpm)

**macOS / Linux / WSL2:**

```bash
curl -fsSL https://raw.githubusercontent.com/yibaiba/lattice/main/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/yibaiba/lattice/main/install.ps1 | iex
```

_(Generates native `lattice.ps1` + `lattice.cmd` + Git Bash shims in `%LOCALAPPDATA%\lattice\bin` and adds it to your User `Path` automatically — no administrator privileges required.)_

### Option B: Local Clone & Global Link

```bash
git clone https://github.com/yibaiba/lattice.git
cd lattice
pnpm install
pnpm build
pnpm link:global   # registers `lattice` and `lt` globally
```

### Initialize Any Repository (Non-Destructive)

`lt init --auto` automatically detects your installed AI clients, polyglot stack (TypeScript/JS, Python, Go, Rust, Java, Kotlin, C#, Ruby, PHP, Swift), project conventions (`lt pack scan`), and inoculates matching lessons from `~/.lattice/brain.sqlite`:

```bash
cd /path/to/your-repo
lt init --auto --dry-run                             # preview planned changes first
lt init --auto --git-hooks                           # zero-MCP progressive default (~180 always-on tokens) + auto-scanned rules
# Optional: configure cross-repo worker/reviewer routing once (or register a local Ollama model):
lt route                                             # interactive wizard (or zero-config auto-detect)
lt route add-driver local-qwen --ollama qwen2.5-coder:14b --set-l1
# Need 11-tool MCP server configs for restricted/non-shell clients? Add --with-mcp:
lt init --auto --with-mcp --all --git-hooks -u your-name
lt doctor                                            # includes AGENTS.md/CLAUDE.md prompt-bloat hygiene check
```

Cleanly upgrade or uninstall at any time (`lt self-update` updates the global CLI; `lt upgrade` refreshes repo hooks/skills; `lt uninstall` restores `AGENTS.md` and strips only Lattice entries):

```bash
lt self-update        # update global Lattice CLI + shims (--check to inspect first)
lt upgrade            # refresh repo-managed hooks & skills
lt uninstall
```

---

## 3-Minute End-to-End Walkthrough

```bash
# 1. Inspect real code & multi-hop monorepo blast radius before planning
lt map auth
lt blast packages/contracts/src/task.ts#CreateTask

# 2. Bootstrap a baseline Living Spec for an existing module
lt spec init auth --tracks "src/auth/**" --req "REQ-AUTH-01:Verify signed JWT tokens"

# 3. Draft a grounded L2 change spec, validate against laziness/hallucination, and lock it
lt task create "Add token rotation" --id AUTH-ROTATE --rigor L2 --domain auth \
  --goal "Rotate refresh tokens atomically" \
  --non-goal "Keep access token lifetimes unchanged" \
  --delta '### ADDED
#### REQ-AUTH-02: Rotate refresh tokens
After rotation succeeds, reusing the previous refresh token must fail.' \
  --allow "src/auth/**" --strict \
  --step "Add rotateToken helper" --step "Add unit tests" \
  --ac "AC-1:Rotation tests pass::pnpm test" \
  --context-common "src/auth/token.ts#verifyToken"
lt spec validate AUTH-ROTATE
lt spec ready AUTH-ROTATE

# 4. Implement cleanly (hooks guard every edit), run gate + isolated diff mutation probe
lt task claim AUTH-ROTATE
# Implement the helper and tests, then record each completed step.
lt task step AUTH-ROTATE S1
lt task step AUTH-ROTATE S2
# Commit the implementation and tests before the full gate.
lt gate AUTH-ROTATE --mutate
lt submit AUTH-ROTATE

# 5. Generate intent-level PR brief, audit (or cross-model relay), and fold Delta into Living Spec
lt explain AUTH-ROTATE
lt relay AUTH-ROTATE --to claude --mode review
# Continue only after approval at each stage. Use lt next to check progress.
lt relay AUTH-ROTATE --to codex --mode verify
lt archive AUTH-ROTATE

# 6. Dispatch multi-task DAG waves with zero flags (auto-splits L1/L2 models + auto-merge) or open the War Room UI
lt wave --dry-run
lt wave
lt ui
```

### Worktrees, approvals and recovery

- Inspect the latest run with `lt wave status [runId]` and continue with `lt wave resume [runId]`. If an external call has an unknown outcome, inspect the worktree, logs and `lt replay <taskId>` before completing it manually. Custom commands are never stored. `lt wave cancel <runId>` stops dispatch and asks the owning process to terminate active workers. Worktrees and claims remain available for inspection.
- Automated implementation tasks require a committed file change outside harness metadata. Use `--delivery research` for a committed report or `--delivery verification` for an executable acceptance check with a captured log. Plan items accept the same `delivery` field.
- Wave allows automatic L2 verification after successful gate and review by default. Set `requireIndependentVerify: true` in `.lattice/lattice.yaml` to require a verifier distinct from both implementer and reviewer.
- Use `lt sync --check` to compare projections with history and `lt sync` to publish queued events and replay additions. After a history rewrite, inspect and back up the stream before running `lt sync --rebuild`. Repair corrupt records first. Claim exclusion applies to processes sharing a database. Resolve conflicting offline histories during sync.
- Workers for `lt wave` and `lt arena run` must commit their changes, including workers launched through `--cmd-override`. Wave reports existing edits before starting a worker in a reused worktree. Find the directory with `lt wt list`, inspect it with `git status --short`, handle your edits there and run `lt next`.
- A `--resolve-cmd` script must stage its resolved files and any intended companion edits. The queue continues the rebase. For L1/L2 branches with missing worktrees the queue restores a worktree and runs the integration gate. Use `--no-cleanup` to keep it after a successful merge.
- L2 approvals apply to the submitted version. A clean rebase keeps approvals only when the changed paths, file modes and before/after Git objects match. After conflict resolution or changes to the implementation, follow `lt next` to gate, submit, review and verify again.
- Merge feature branches before archiving. Forcing an archive of unintegrated work leaves dependents blocked. Run `lt doctor` to check dependencies, approvals, worktrees, specs and task events. Creation stops if the ID or spec already exists. Inspect the existing task with `lt task show <id>`.

### When a wave only partially merges

If one branch conflicts, `lt wave` exits with code 1 and reports `merge_failed`. Workers that depend on the failed branch wait. Independent tasks can still run. Use `lt wave plan` to see which tasks are waiting and `lt merge-queue --dry-run` to inspect the queue.

Resolve the conflict in the task worktree, then run `lt merge-queue` and `lt wave`. The target branch must be checked out in the main worktree. The queue never switches it for you.

---

## Core Command Reference

- **Adaptive Harness & Global Routing**: `lt mode [auto|quiet|strict] [--global]`, `lt route [show|set|reset]`, `lt route add-driver <name> --ollama <model> [--via pi|opencode|ollama] [--set-l1|--set-l2|--set-worker]`, `lt route remove-driver <name>`, `lt brief [id]` (open-book Surgical Briefing Pack for guided/local workers)
- **OpenSpec Authoring**: `lt spec init|list|show|sync|validate|ready|blast|stale`
- **Task & DAG Orchestration**: `lt task create [--from-blast <ref>]|list|ready|show|claim|release|cancel|reap|step|transition`, `lt plan preview|apply <plan.yaml>`, `lt wave [--dry-run|--no-merge|--no-review|--mutate]` / `lt wave plan`, `lt merge-queue [--resolve-with <client>]`
- **Polyglot Grounding & Impact (10 Languages + Personalized PageRank)**: `lt map [query] [--no-seed]`, `lt slice <file#symbol|file#heading|file:line>`, `lt blast <file[#symbol]>`
- **Deterministic Gates**: `lt ground <id>`, `lt gate [id] [--quick|--staged|--mutate]` / `lt gate list|add|rm` (symbol-level import probe + detached-worktree mutation sandbox + automatic mutation proofing on `guided` profile)
- **Review & Cross-Model (Anti-Sycophancy Audit)**: `lt explain [id] [--trailers]`, `lt submit <id> [--direct-push]`, `lt review`, `lt verify`, `lt relay <id> --to <client>`, `lt arena run [--concurrency <n>]|pick`, `lt archive <id>`
- **FTS5 Log Sandbox (Auto-Redacted)**: `lt run <cmd...>`, `lt log search|read`
- **Unified Memory & Brain (FTS5 + CJK + Aliases + Optional Pure-JS Vector RRF)**: `lt mem set|facts|search|timeline|get|export|recall|note|lesson|graduate|inoculate|compact [--llm]|stale`
- **Worktrees, Leases & GC-Safe Time-Travel**: `lt wt create|list|clean`, `lt lock acquire|renew|release|list`, `lt ckpt [list|prune]`, `lt diff`, `lt replay [id]`, `lt fork <ckpt> --reason "..."`, `lt rollback <ckpt> --apply`
- **Rule Packs & Pluggable External Skills**: `lt pack scan|list|apply|add <path|url>`, `lt skill list|add <path|url>|remove <name>`
- **Autopilot, Cost ROI & Interactive War Room**: `lt next`, `lt status [--all]`, `lt stats [--all|--by-model]`, `lt doctor [--fix]` (includes `agents-md-hygiene` bloat audit), `lt ui [--port 4173]` (Mode switcher, Route modal, Preview/Run Wave, live SSE, inline diff review & worker log stream), `lt mcp`

---

## Emergency Bypass & Hook Debugging

- Dry-run any hook rule: `lt hook test pre_tool --client claude --payload '{"tool_name":"Write",...}'`
- Auditable emergency bypass: `LATTICE_BYPASS=1` or `LATTICE_HOOK_MODE=warn` (recorded in Flight Recorder and surfaced in `lt explain`).

## Reliability benchmarks

After `pnpm build`, run `pnpm --silent bench:reliability` for long histories or add `--active` for 10,000 tasks with 1,000 active claims. Both commands use temporary Git repositories and write JSON to stdout.

For each history size (10,000 and 100,000 events), the default benchmark runs three full rebuilds. Inspect `metrics["rebuild-100000"].passes` for elapsed and process CPU milliseconds per phase. Each pass validates in memory, resets projections, replays into SQLite, then restores leases and commits. The benchmark verifies a digest of six populated tables after each pass, outside the timed interval. Compare medians across runs on the same machine. Three samples cannot establish tail latency.

The cold-start benchmark runs 50 rounds, alternating forward and reverse order. Each round launches an empty Node process (`startup-empty-node`), the full CLI (`hook-cold`), a process that only imports the Hook bundle (`startup-bundle-process`), and the full CLI again. All three metrics include process creation and exit. Inside the import process, `startup-bundle-import` records elapsed time (`rawMs`) and CPU time (`rawCpuMs`) in milliseconds for the import alone. Control samples align by round, with two consecutive `hook-cold.rawMs` samples per round. Subtracting percentiles across metrics cannot isolate a phase's duration.

## License

MIT
