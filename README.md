# Lattice

Next-generation, zero-bloat AI coding harness (**CLI + MCP + OpenSpec Living Specs + Unified 4-Client Hooks + AutoDream Memory**).

- **Zero native compilation**: Pure TypeScript (ESM, Node `>= 22.13`) powered by built-in `node:sqlite` + FTS5.
- **Minimal Git footprint**: Only `.lattice/{lattice.yaml, specs/, stream.jsonl}` live in Git (`merge=union` zero-conflict across machines & worktrees). All runtime state, SQLite indexes, and worktrees live in `.lattice/.local/` (`.gitignore`d).
- **11 MCP Tools & 3 Skills**: Tight schema overhead (`lattice-spec`, `lattice-dev`, `lattice-audit`) for high routing accuracy and stable Prompt Cache across **Claude Code, Gemini CLI, Antigravity (native plugin), Codex CLI, Cursor, OpenCode, and Pi coding agent**.
- **Built-in Anti-Laziness & Anti-Hallucination**: Real-time `PreToolUse` blocking of truncation placeholders (`// ... existing code`), `test.skip`, `@ts-ignore`, and tautological tests; `<5ms` `PostToolUse` import hallucination probe; SHA-bound deterministic gates; Doom-Loop error fingerprint breaker; and 3-retry Stop circuit breaker.

## Quick Start

```bash
pnpm install
pnpm build
pnpm link:global   # registers `lattice` and `lt` globally
```

Initialize any repository (non-destructive, auto-detects scripts & workspaces):

```bash
cd /path/to/your-repo
lt init --auto --all --git-hooks -u your-name   # wires Claude, Gemini CLI, Antigravity plugin, Codex, Cursor, OpenCode & Pi
lt doctor
```

Preview without modifying files (`--dry-run`) or remove cleanly (`lt uninstall`):

```bash
lt init --auto --all --dry-run
lt uninstall
```

## Core Commands

- `lt spec init|list|show|sync|validate|ready|stale` — OpenSpec Living Specs baseline, RBAC draft sync, anti-laziness/anti-hallucination spec linter, and atomic `ready` lock
- `lt task create|list|ready|show|claim|step|transition` — L0/L1/L2 task lifecycle & sequential micro-steps
- `lt ground <id>` / `lt gate [id]` — Pre-code grounding & 7-in-1 zero-token deterministic gate
- `lt submit <id> [--direct-push]` / `lt review` / `lt verify` — RBAC separation, cross-model enforcement & 3-round escalation
- `lt archive <id>` — Merge OpenSpec `ADDED/MODIFIED/REMOVED` delta into `.lattice/specs/<domain>.md`
- `lt map [query]` / `lt slice <file#heading|file:line|file#symbol>` — Incremental symbol Repo Map & targeted slicing
- `lt run <cmd...>` / `lt log search|read` — FTS5 log sandbox + multi-language error digest
- `lt mem set|facts|search|timeline|get|export|recall|note|lesson|compact|stale` — Bi-temporal facts, 3-layer progressive disclosure (`search → timeline → get`), on-demand `MEMORY.md` digest export, decay-ranked vaccines, and passive AutoDream consolidation
- `lt wt create|list|clean` / `lt lock acquire|renew|release|list` — Worktree management & atomic TTL leases
- `lt ckpt` / `lt diff` / `lt rollback <id> --apply` — Invisible `git write-tree` shadow checkpoints (100% reversible)
- `lt status [--all]` / `lt stats [--all]` / `lt doctor` — Single-repo & cross-repo (`~/.lattice/registry.json`) observability
- `lt mcp` — Start stdio MCP server (`11` tools + `3` resources)

## Emergency Bypass & Hook Debugging

- Dry-run any hook rule: `lt hook test pre_tool --client claude --payload '{"tool_name":"Write",...}'`
- Auditable emergency bypass: `LATTICE_BYPASS=1` or `LATTICE_HOOK_MODE=warn` (recorded in Flight Recorder)
