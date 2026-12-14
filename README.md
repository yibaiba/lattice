# Lattice

> **Next-generation, zero-bloat AI coding harness** — OpenSpec Living Specs, 7-Client Unified Hooks, Anti-Laziness & Diff Mutation Gates, AutoDream Memory, Cross-Model Relay/Arena, and a zero-dependency local War Room UI.

[中文文档 (README.zh-CN.md)](./README.zh-CN.md)

---

## Why Lattice?

Most legacy AI coding harnesses (like Trellis) suffer from template sprawl, hundreds of markdown files polluting Git, slow multi-second hooks, blind context dumping, and zero defense against models that write `// ... existing code`, `.skip()` tests, or hallucinated imports.

| Dimension                          | Legacy Harnesses (e.g. Trellis)                         | **Lattice**                                                                                                      |
| :--------------------------------- | :------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------- |
| **Git Footprint**                  | Dozens of prompts, commands, `index.md` merge conflicts | **3 tracked concepts**: `.lattice/{lattice.yaml, specs/, stream.jsonl}` (`merge=union`, zero conflicts)          |
| **Runtime & Storage**              | Python / native SQLite compilation issues               | **Pure TypeScript (Node ≥ 22.13)** + built-in `node:sqlite` WAL & FTS5                                           |
| **Tool & Skill Surface**           | 10+ slash commands & bloated tool schemas               | **Zero-MCP progressive default (~180 always-on tokens: Hooks + 3 Skills + CLI)**; opt-in `--with-mcp` (11 tools) |
| **Anti-Laziness & Anti-Fake-Test** | Prompt reminders easily ignored by LLMs                 | **Deterministic Pre/Post Hooks + Symbol-Level Import Probe + Worktree Diff Mutation Probe** (`lt gate --mutate`) |
| **Multi-Client Sync**              | Siloed per IDE / CLI                                    | **7 native clients sharing one memory & task stream**                                                            |
| **Hook Latency**                   | Multi-second scripts                                    | **Single-file esbuild fast-path** (`~13ms` engine, `~25ms` JS overhead)                                          |

---

## Supported Clients (All Synced via One Shared Brain)

| Client                | Hooks                                                                                                       | Opt-in MCP (`--with-mcp`)                          | Skills / Plugin                           |
| :-------------------- | :---------------------------------------------------------------------------------------------------------- | :------------------------------------------------- | :---------------------------------------- |
| **Claude Code**       | `SessionStart`, `PreToolUse`, `PostToolUse`, `Subagent*`, `PreCompact`, `Stop`                              | `.mcp.json` (11 tools, opt-in)                     | `.claude/skills/lattice-{spec,dev,audit}` |
| **Antigravity (AGY)** | Strict `protojson` `SessionStart`, `PreToolUse`, `PostToolUse → PreInvocation`, `Stop`                      | `.agents/plugins/lattice/mcp_config.json` (opt-in) | Native `.agents/plugins/lattice/` bundle  |
| **Gemini CLI**        | `SessionStart` (`startup/resume/clear`), `BeforeTool`, `AfterTool`, **`PreCompress`**, `AfterAgent`         | `.gemini/settings.json` `mcpServers` (opt-in)      | `.agents/skills/lattice-{spec,dev,audit}` |
| **Codex CLI**         | `SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`                                                         | `.codex/config.toml` (opt-in)                      | `.agents/skills/lattice-{spec,dev,audit}` |
| **Pi Coding Agent**   | Native `.pi/extensions/lattice.ts` (`tool_call`, `tool_result`, `session_before_compact/tree`, `agent_end`) | Native `pi.registerTool` + `.pi/mcp.json` (opt-in) | `.pi/skills/` + `/lattice-*` TUI commands |
| **Cursor**            | `beforeShellExecution`, `afterFileEdit`, `stop`                                                             | `.cursor/mcp.json` (opt-in)                        | `.agents/skills/lattice-{spec,dev,audit}` |
| **OpenCode**          | Git `pre-commit` safety net + CLI                                                                           | `opencode.json` (opt-in)                           | `.agents/skills/lattice-{spec,dev,audit}` |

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

`lt init --auto` automatically detects your installed AI clients, package scripts, monorepo workspaces, and inoculates matching stack lessons from `~/.lattice/brain.sqlite`:

```bash
cd /path/to/your-repo
lt init --auto --dry-run                             # preview planned changes first
lt init --auto --git-hooks --pack ts-esm-strict      # zero-MCP progressive default (~180 always-on tokens)
# Need 11-tool MCP server configs for restricted/non-shell clients? Add --with-mcp:
lt init --auto --with-mcp --all --git-hooks --pack nestjs-layered -u your-name
lt doctor
```

Cleanly uninstall at any time (restores `AGENTS.md` and strips only Lattice entries):

```bash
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
lt task create "Add token rotation" --rigor L2 --domain auth \
  --goal "Rotate expired refresh tokens atomically" \
  --allow "src/auth/**" --strict \
  --step "Add rotateToken helper" --step "Add unit tests" \
  --ac "AC-1:Rotation tests pass::pnpm test" \
  --context-common "src/auth/token.ts#verifyToken"
lt spec validate <taskId>
lt spec ready <taskId>

# 4. Implement cleanly (hooks guard every edit), run gate + isolated diff mutation probe
lt task claim <taskId>
lt task step <taskId> S1
lt gate <taskId> --mutate

# 5. Generate intent-level PR brief, audit (or cross-model relay), and fold Delta into Living Spec
lt explain <taskId>
lt relay <taskId> --to claude --mode review
lt archive <taskId>

# 6. Open the zero-dependency local War Room Control Plane (http://127.0.0.1:4173)
lt ui
```

---

## Core Command Reference

- **OpenSpec Authoring**: `lt spec init|list|show|sync|validate|ready|blast|stale`
- **Task & DAG Orchestration**: `lt task create|list|ready|show|claim|release|reap|step|transition`, `lt plan preview|apply <plan.yaml>`, `lt wave plan|run [--max-repair-rounds 2] [--mutate] [--auto-merge]`, `lt merge-queue [--resolve-with <client>]`
- **Grounding & Impact (Personalized PageRank)**: `lt map [query] [--no-seed]`, `lt slice <file#symbol|file#heading|file:line>`, `lt blast <file[#symbol]>`
- **Deterministic Gates**: `lt ground <id>`, `lt gate [id] [--quick|--staged|--mutate]` (symbol-level import probe + detached-worktree mutation sandbox)
- **Review & Cross-Model**: `lt explain [id] [--trailers]`, `lt submit <id> [--direct-push]`, `lt review`, `lt verify`, `lt relay <id> --to <client>`, `lt arena run [--concurrency <n>]|pick`, `lt archive <id>`
- **FTS5 Log Sandbox (Auto-Redacted)**: `lt run <cmd...>`, `lt log search|read`
- **Unified Memory & Brain (FTS5 + CJK + Aliases + Optional Pure-JS Vector RRF)**: `lt mem set|facts|search|timeline|get|export|recall|note|lesson|graduate|inoculate|compact [--llm]|stale`
- **Worktrees, Leases & GC-Safe Time-Travel**: `lt wt create|list|clean`, `lt lock acquire|renew|release|list`, `lt ckpt [--list|prune]`, `lt diff`, `lt replay [id]`, `lt fork <ckpt> --reason "..."`, `lt rollback <ckpt> --apply`
- **Team Rule Packs**: `lt pack list|apply <ts-esm-strict|nestjs-layered|python-pytest|custom.yaml>`
- **Autopilot, Cost ROI & War Room v2**: `lt next`, `lt status [--all]`, `lt stats [--all|--by-model]`, `lt doctor [--fix]`, `lt ui [--port 4173]` (live SSE, inline diff review & worker log stream), `lt mcp`

---

## Emergency Bypass & Hook Debugging

- Dry-run any hook rule: `lt hook test pre_tool --client claude --payload '{"tool_name":"Write",...}'`
- Auditable emergency bypass: `LATTICE_BYPASS=1` or `LATTICE_HOOK_MODE=warn` (recorded in Flight Recorder and surfaced in `lt explain`).

## License

MIT
