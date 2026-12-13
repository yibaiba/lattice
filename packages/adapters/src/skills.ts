export const LATTICE_MARKER_START = '<!-- lattice:start -->';
export const LATTICE_MARKER_END = '<!-- lattice:end -->';

export const AGENTS_MD_SNIPPET = `${LATTICE_MARKER_START}
## Lattice Harness

This repository uses **Lattice** for deterministic gates, memory, and multi-agent coordination.
- Inspect real code before guessing: \`lt map\` / \`lt slice <file#symbol>\` (or MCP \`ground\`).
- Check ready/active work: \`lt task ready\` / \`lt status\` (or MCP \`task\`).
- Follow micro-steps, never leave stubs/TODOs/skipped or tautological tests, and pass \`lt gate <id>\` before finishing.
- On repeated identical errors, stop blind edits and use \`lt mem search\` / \`lt diff\` / \`lt rollback\`.
- Skills: \`lattice-spec\` (explore, draft & validate specs), \`lattice-dev\` (implement, debug, gate), and \`lattice-audit\` (independent review & verify).
${LATTICE_MARKER_END}`;

export const LATTICE_SPEC_SKILL_MD = `---
name: lattice-spec
description: Explore real code, clarify ambiguous requirements, author grounded OpenSpec Living Specs and Change Specs (REQ-* deltas, atomic micro-steps, runnable ACs), and mechanically validate against hallucination and laziness before coding.
---

# Lattice Spec Authoring (OpenSpec + Anti-Hallucination)

Use this skill whenever designing a feature, refactoring a module, bootstrapping domain specs, or refining a task proposal before implementation:

1. **Explore & Ground First (Zero Guessing)**
   - Inspect existing specs via \`spec(action="list")\` / \`spec(action="show")\` and recall durable project truths via \`memory(action="facts")\` and \`memory(action="search")\`.
   - Run \`ground(action="map")\`, \`ground(action="slice", ref="file#symbol")\`, and \`ground(action="blast", ref="file#symbol")\` to verify real paths, exported symbols, and downstream callers (auto-suggests \`allow\` globs & \`context\` slices) BEFORE naming any file or API in a spec.
2. **Clarify Before Drafting**
   - If scope, edge cases, acceptance criteria, or architectural trade-offs are ambiguous, ask focused questions first instead of silently guessing or writing \`TODO\`/\`TBD\` placeholders.
3. **Author Grounded Specs (Baseline Living Spec or Change Proposal)**
   - **Existing undocumented module**: bootstrap its Living Spec baseline via \`spec(action="init", domain="...", tracks=["src/.../**"], requirements=[...])\`.
   - **New change (L1 default, L2 for risky/cross-module/multi-agent work)**: call \`task(action="create", ...)\` with:
     - Concrete \`goal\` and explicit \`nonGoals\` (never leave placeholders).
     - Exact \`allow\` / \`deny\` path globs (\`strictBoundary: true\` for L2).
     - Verified \`context\` role slices (\`common\`, \`implement\`, \`review\`, \`debug\`) referencing real \`file#symbol\` or \`file#heading\` locations.
     - 2–8 atomic sequential \`steps\`.
     - Concrete \`acs\` with objective runnable \`verify\` commands whenever possible.
     - Structured OpenSpec \`deltaMarkdown\` using \`### ADDED\` / \`### MODIFIED\` / \`### REMOVED\` with \`#### REQ-<DOMAIN>-NN: <title>\` and **Given / When / Then** scenarios (verify any \`MODIFIED\`/\`REMOVED\` \`REQ-*\` exists in the Living Spec).
   - **Multi-task DAG plan**: when breaking work into 2+ coordinated tasks, author a declarative YAML plan and validate/create atomically via \`lt plan apply <plan.yaml>\` (or \`task(action="plan", planYaml="...")\`), which rejects dependency cycles and previews conflict-free parallel waves.
   - If you directly edit \`.lattice/specs/changes/<taskId>.md\` on disk while drafting, ALWAYS run \`spec(action="sync", taskId=...)\` to refresh SQLite and \`specHash\`.
4. **Mechanically Validate & Lock**
   - Run \`spec(action="validate", taskId=...)\` (checks schema, anti-laziness placeholders, AC verifiability, Delta consistency against Living Specs, and \`ground\` symbol/path existence). Fix every \`block\` issue.
   - For L2 changes, finalize via \`spec(action="ready", taskId=...)\` to atomically sync, validate, and lock the spec for implementation.
`;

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
   - **L1 Change** (default): draft & validate change spec (\`lattice-spec\`) with \`allow/deny\` globs, atomic \`steps\`, and runnable \`acs\`; claim via \`task(action="claim")\`.
   - **L2 Rigorous**: architect authors change + OpenSpec delta (\`lattice-spec\`), locks via \`spec(action="ready")\`, then implementer claims in an isolated worktree (\`wt(action="create")\`).
3. **Execute Micro-Steps Cleanly**
   - Work one step at a time (\`task(action="step")\`). Never write truncation placeholders (\`// ... existing code\`), unimplemented stubs, \`.skip()\` tests, or tautological assertions.
   - Run long builds/tests via \`exec(action="run")\` so full logs stay in SQLite FTS5 instead of polluting context.
   - If the same error occurs twice, STOP blind edits: check \`memory(action="search")\` for vaccines, inspect real symbols with \`ground(action="slice")\`, or inspect/restore via \`checkpoint(action="diff"|"rollback")\`. Record the root cause with \`memory(action="save_lesson")\` once fixed.
4. **Gate & Finish**
   - Run \`gate(action="run")\` until green on current \`HEAD\`, then \`task(action="submit")\` (or \`directPush: true\` for cross-machine audit).
   - **Multi-task Parallel Waves**: inspect conflict-free waves via \`lt wave plan\` (or \`task(action="waves")\`), dispatch parallel isolated worktrees via \`lt wave run --target <client> --auto-merge\`, drain finished branches safely via \`lt merge-queue\`, and gracefully return stalled work via \`lt task release <id>\` / \`lt task reap\`.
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
