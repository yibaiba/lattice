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
lt init --auto --all --git-hooks --pack ts-esm-strict -u your-name   # wires all 7 clients + optional team rule pack
lt doctor
lt ui   # optional local zero-dependency War Room Control Plane (http://127.0.0.1:4173)
```

Preview without modifying files (`--dry-run`) or remove cleanly (`lt uninstall`):

```bash
lt init --auto --all --dry-run
lt uninstall
```

## Core Commands

- `lt spec init|list|show|sync|validate|ready|blast|stale` — OpenSpec Living Specs baseline, RBAC draft sync, anti-laziness/anti-hallucination spec linter, symbol blast radius, and atomic `ready` lock
- `lt task create|list|ready|show|claim|step|transition` — L0/L1/L2 task lifecycle & sequential micro-steps
- `lt ground <id>` / `lt gate [id] [--mutate]` — Pre-code grounding, 7-in-1 deterministic gate, optional TDD Red-Green proof, and isolated diff mutation probe against weak/fake tests
- `lt explain [id]` / `lt replay [id]` / `lt fork <ckpt> --reason "..."` — Intent-level PR review brief, Flight Recorder anomaly replay, and reversible time-travel fork with dead-end pitfall vaccine
- `lt relay <id> --to claude|codex|gemini|pi` / `lt arena run|pick` — Cross-model headless handoff relay (diagnose/review/verify) and multi-model isolated worktree race
- `lt submit <id> [--direct-push]` / `lt review` / `lt verify` — RBAC separation, cross-model enforcement & 3-round escalation
- `lt archive <id>` — Merge OpenSpec `ADDED/MODIFIED/REMOVED` delta into `.lattice/specs/<domain>.md`
- `lt map [query]` / `lt slice <file#heading|file:line|file#symbol>` / `lt blast <file[#symbol]>` — Incremental symbol Repo Map, targeted slicing & multi-hop Blast Radius impact radar
- `lt run <cmd...>` / `lt log search|read` — FTS5 log sandbox + multi-language error digest
- `lt mem set|facts|search|timeline|get|export|recall|note|lesson|graduate|inoculate|compact|stale` — Bi-temporal facts, 3-layer progressive disclosure, `MEMORY.md` export, vaccine-to-hard-rule graduation, stack-matched `~/.lattice/brain.sqlite` auto-inoculation & passive AutoDream
- `lt pack list|apply <name>` — Reusable declarative Team Rule Packs (`ts-esm-strict`, `nestjs-layered`, `python-pytest`, or custom `.lattice/packs/*.yaml`)
- `lt wt create|list|clean` / `lt lock acquire|renew|release|list` — Worktree management & atomic TTL leases
- `lt ckpt` / `lt diff` / `lt rollback <id> --apply` — Invisible `git write-tree` shadow checkpoints (100% reversible)
- `lt status [--all]` / `lt stats [--all|--by-model]` / `lt doctor` — Single-repo, cross-repo & per-model telemetry radar
- `lt ui [--port 4173]` — Zero-dependency local War Room Control Plane (`127.0.0.1` + live SSE + 1-click Approve/Reject/Fork/Graduate)
- `lt mcp` — Start stdio MCP server (`11` tools + `3` resources; zero tool bloat)

## Emergency Bypass & Hook Debugging

- Dry-run any hook rule: `lt hook test pre_tool --client claude --payload '{"tool_name":"Write",...}'`
- Auditable emergency bypass: `LATTICE_BYPASS=1` or `LATTICE_HOOK_MODE=warn` (recorded in Flight Recorder)
