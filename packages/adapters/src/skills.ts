export const LATTICE_MARKER_START = '<!-- lattice:start -->';
export const LATTICE_MARKER_END = '<!-- lattice:end -->';

export const AGENTS_MD_SNIPPET = `${LATTICE_MARKER_START}
## Lattice Harness

This repository uses **Lattice** for deterministic gates, memory, and multi-agent coordination.
- Inspect real code before guessing: \`lt map\` / \`lt slice <file#symbol>\` (or MCP \`ground\`).
- Check ready/active work: \`lt task ready\` / \`lt status\` (or MCP \`task\`).
- Follow micro-steps, never leave stubs/TODOs/skipped or tautological tests, and pass \`lt gate <id>\` before finishing.
- On repeated identical errors, stop blind edits and use \`lt mem search\` / \`lt diff\` / \`lt rollback\`.
- Skills: \`lattice-dev\` (plan, implement, debug, gate) and \`lattice-audit\` (independent review & verify).
${LATTICE_MARKER_END}`;

export const LATTICE_DEV_SKILL_MD = `---
name: lattice-dev
description: Plan, ground, implement, debug, and deterministically verify tasks using Lattice harness (L0/L1/L2, OpenSpec delta changes, anti-laziness gates, FTS5 logs, and memory).
---

# Lattice Development Workflow

Follow this disciplined loop for any feature, refactor, or bugfix:

1. **Ground First (Zero Hallucination)**
   - Run \`ground(action="map")\` or \`lt map\` to inspect real paths and exported symbols before writing specs or code.
   - Recall relevant history via 3-layer progressive disclosure: \`memory(action="search")\` → \`memory(action="timeline")\` → \`memory(action="get")\`, and pin durable project truths with \`memory(action="set_fact")\`.
2. **Right-Size Rigor (No Over-Ceremony)**
   - **L0 Quick**: tiny hotfix; skip spec creation, still run \`gate(action="run")\`.
   - **L1 Change** (default): create change spec with \`allow/deny\` globs, atomic \`steps\`, and runnable \`acs\`; claim via \`task(action="claim")\`.
   - **L2 Rigorous**: architect drafts change + delta requirements, verifies grounding (\`gate(action="ground")\`), transitions to \`ready\`, then implementer claims in an isolated worktree (\`wt(action="create")\`).
3. **Execute Micro-Steps Cleanly**
   - Work one step at a time (\`task(action="step")\`). Never write truncation placeholders (\`// ... existing code\`), unimplemented stubs, \`.skip()\` tests, or tautological assertions.
   - Run long builds/tests via \`exec(action="run")\` so full logs stay in SQLite FTS5 instead of polluting context.
   - If the same error occurs twice, STOP blind edits: check \`memory(action="search")\` for vaccines, inspect real symbols with \`ground(action="slice")\`, or inspect/restore via \`checkpoint(action="diff"|"rollback")\`. Record the root cause with \`memory(action="save_lesson")\` once fixed.
4. **Gate & Finish**
   - Run \`gate(action="run")\` until green on current \`HEAD\`, then \`task(action="submit")\` (or \`directPush: true\` for cross-machine audit).
   - Call \`handoff(action="finish")\` to save a clean session breakpoint and \`task(action="archive")\` once done/merged to fold delta specs into \`.lattice/specs/\`.
`;

export const LATTICE_AUDIT_SKILL_MD = `---
name: lattice-audit
description: Independently review and verify Lattice tasks with strict RBAC separation, SHA-bound gate checks, structured findings, and circuit-breaker governance.
---

# Lattice Independent Audit (Review & Verify)

Use this skill when acting as **reviewer** or **verifier** (distinct from the implementer):

1. **Inspect Handoff & Context Slices**
   - Call \`handoff(action="get", taskId=...)\` to inspect commit range, touched files, gate status, and open findings.
   - Read only targeted slices via \`ground(action="slice")\` rather than loading entire directories.
   - Verify the latest deterministic gate passed for the exact \`HEAD\` commit SHA and inspect any \`// lattice-allow\` escapes reported by \`gate\`.
2. **Review Role (\`role="reviewer"\`)**
   - Check architecture boundaries, security (injection, authz, secret exposure), AC coverage, and code correctness.
   - Record verdict via \`verdict(action="review", decision="approve"|"reject", findings=[...])\`. Every \`reject\` MUST cite severity (\`blocker|major|minor|nit\`), AC/rule, and file:line.
3. **Verify Role (\`role="verifier"\`)**
   - Confirm review is approved (or task is in \`audit_pending\` post-push audit mode).
   - Run verification commands via \`exec(action="run")\` and verify every AC objectively.
   - Record verdict via \`verdict(action="verify", decision="approve"|"reject", findings=[...])\`. Note: 3rd rejection automatically escalates to \`escalated\` for architect/human decision.
`;
