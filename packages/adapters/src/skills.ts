export const LATTICE_MARKER_START = '<!-- lattice:start -->';
export const LATTICE_MARKER_END = '<!-- lattice:end -->';

export interface RenderedLatticeDocs {
  agentsMd: string;
  specSkill: string;
  devSkill: string;
  auditSkill: string;
}

const CLI_AGENTS_MD_SNIPPET = `${LATTICE_MARKER_START}
## Lattice Harness

This repository uses **Lattice** (progressive CLI + real-time Hooks + 3 Skills; zero always-on MCP overhead).
- 4-stage loop: **Clarify (restrained)** → **Spec** → **Build & Gate** → **Hindsight**.
  - Clarify silently first (\`lt map\` / \`lt spec list\` / \`lt mem search\`): ask **0 questions** on clear bugfixes/L0; on ambiguous L1/L2 features ask **at most 1 round (≤3 questions)** covering only direction-changing business/scope trade-offs, each with concise options + a \`(Recommended)\` default.
  - Plan & start in one command: \`lt start "<title>" --allow "<glob...>" --step "<s1>" --step "<s2>" --ac "AC-1:<criteria>[::<verifyCmd>]" [--decision "<trade-off>"]\` (or \`--from-diff\` to retroactively anchor edits, \`--wt\` for isolated worktree) → implement → \`lt done [--decision "<why>"] [--lesson "<pitfall>"] [--delta "REQ-ID:Title::Rule"]\` (runs gate + ACs, archives plan to \`.lattice/specs/archive/\`, persists decisions/lessons to Hindsight memory); instant rollback: \`lt undo --apply\`.
- Ground before editing: \`lt map [query]\` / \`lt slice <file#symbol>\` / \`lt blast <file#symbol>\`.
- Task sizing: tiny 1–2 file fixes stay L0 (no task needed); for features, refactors, or 3+ core source files, plan upfront with \`lt start --allow --step --ac\` (or load \`lattice-spec\` for multi-task DAGs / L2 specs).
- Follow micro-steps, honor injected Living Spec invariants, never leave stubs/TODOs/skipped or fake tests, and finish via \`lt done\` (never \`lt task cancel\` completed work).
- On repeated identical errors, stop blind edits: run \`lt mem search <query>\` / \`lt diff\` / \`lt undo\`.
- Load skills on demand: \`lattice-spec\` (restrained clarify, draft & validate specs/DAGs), \`lattice-dev\` (implement, wave, gate, record lessons), \`lattice-audit\` (independent review & verify).
${LATTICE_MARKER_END}`;

const MCP_AGENTS_MD_SNIPPET = `${LATTICE_MARKER_START}
## Lattice Harness

This repository uses **Lattice** for deterministic gates, memory, and multi-agent coordination.
- Inspect real code before guessing: \`lt map\` / \`lt slice <file#symbol>\` (or MCP \`ground\`).
- Task sizing: tiny 1–2 file fixes stay L0; for new features, refactors, or 3+ file changes, load \`lattice-spec\` to create/claim an L1 task before coding.
- Check ready/active work: \`lt next\` / \`lt task ready\` / \`lt status\` (or MCP \`task\`).
- Follow micro-steps, never leave stubs/TODOs/skipped or tautological tests, and pass \`lt gate <id>\` before finishing.
- On repeated identical errors, stop blind edits and use \`lt mem search\` / \`lt diff\` / \`lt rollback\`.
- Skills: \`lattice-spec\` (explore, draft & validate specs), \`lattice-dev\` (implement, debug, gate), and \`lattice-audit\` (independent review & verify).
${LATTICE_MARKER_END}`;

const CLI_SPEC_SKILL_MD = `---
name: lattice-spec
description: Trigger automatically whenever designing a feature, planning a refactor, checking blast radius, or breaking work into tasks in this repository (even if the user does not mention Lattice). Explores real code, drafts grounded specs/DAGs, and validates before coding.
---

# Lattice Spec Authoring (OpenSpec + Anti-Hallucination)

Use this skill whenever designing a feature, refactoring a module, bootstrapping domain specs, or refining a task proposal before implementation (pass \`--json\` on any \`lt\` command for structured output):

1. **Explore & Ground First (Zero Guessing)**
   - Inspect existing specs via \`lt spec list\` / \`lt spec show <target>\` and recall durable project truths via \`lt mem facts\` and \`lt mem search <query>\`.
   - Run \`lt map [query]\`, \`lt slice <file#symbol>\`, and \`lt blast <file#symbol>\` to verify real paths, exported symbols, and downstream callers BEFORE naming any file or API in a spec.
2. **Restrained Clarification (Grill Without Interrogation)**
   - **Never ask anything answerable from the repo** (codebase facts, existing Living Specs, or past decisions in \`lt mem\`).
   - **Right-size questioning**:
     - Clear bugfix / tiny L0 edit → ask **0 questions**, proceed directly.
     - Ambiguous L1 feature → ask **at most 1 round, max 3 questions** (skip if requirements are already clear).
     - High-risk / cross-module / schema L2 change → **at most 2 rounds, max 3 questions/round**.
   - **Filter ruthlessly**: Only ask questions whose answer changes business rules, user-visible behavior, failure/fallback semantics, data compatibility, or explicit Non-Goals — never low-level implementation trivia.
   - **Make answering effortless**: Every question MUST include concise A/B options with one marked \`(Recommended)\` so the user can reply \`"default"\` or \`"1A 2B"\`.
   - **Stop early & lock**: Once key ambiguities are resolved (or the user says "use defaults"), stop questioning immediately, summarize agreed decisions in 2–4 bullets, and pass them via \`--decision\` / \`--notes\` into the Change Spec (and Hindsight).
3. **Author Grounded Specs (Baseline Living Spec, Change Spec, or Multi-Task DAG)**
   - **Existing undocumented repository / module**: run \`lt spec bootstrap\` to auto-seed code-grounded module specs from the Repo Map, or \`lt spec init <domain> --tracks "src/..." --req "REQ-<DOMAIN>-01:<title>::<real Given/When/Then invariant>"\`.
   - **Single change (L1 default, L2 for risky/cross-module/multi-agent work)**: call \`lt start "<title>" --allow "..." --step "..." --ac "AC-1:<text>[::<verifyCmd>]" [--decision "<agreed trade-off>"]\` for fast L1 work, or \`lt task create "<title>" --rigor L1|L2 --domain <name> --goal "..." --allow "..." --step "..." --ac "AC-1:<text>::<verifyCmd>" --context-common "file#symbol"\` (add \`--strict\` for L2 and structured OpenSpec \`### ADDED\` / \`### MODIFIED\` / \`### REMOVED\` \`REQ-*\` deltas via \`--delta-file\`). If edits already started without a task, retroactively anchor them via \`lt start "<title>" --from-diff\`.
   - **Multi-task DAG plan**: when breaking work into 2+ coordinated tasks, write a declarative YAML plan and validate/apply atomically via \`lt plan preview <plan.yaml>\` → \`lt plan apply <plan.yaml>\` (rejects dependency cycles and previews conflict-free parallel waves).
   - If you directly edit \`.lattice/specs/changes/<taskId>.md\` on disk while drafting, ALWAYS run \`lt spec sync <taskId>\` to refresh SQLite and \`specHash\`.
4. **Mechanically Validate & Lock**
   - Run \`lt spec validate <taskId>\` (checks schema, anti-laziness placeholders, AC verifiability, Delta consistency against Living Specs, and \`ground\` symbol/path existence). Fix every \`block\` issue.
   - For L2 changes, finalize via \`lt spec ready <taskId>\` to atomically sync, validate, and lock the spec for implementation.
`;

const CLI_DEV_SKILL_MD = `---
name: lattice-dev
description: Trigger automatically whenever implementing features, fixing bugs, running parallel multi-task waves, debugging repeated errors, running gates, or recording lessons in this repository (even if the user does not mention Lattice).
---

# Lattice Development Workflow

Follow this disciplined loop for any feature, refactor, or bugfix (use \`lt next\` anytime to see the single highest-priority next action):

1. **Ground First (Zero Hallucination)**
   - Run \`lt map [query]\` and \`lt slice <file#symbol>\` to inspect real paths and exported symbols before writing code.
   - Recall relevant history via 3-layer progressive disclosure: \`lt mem search <query>\` → \`lt mem timeline <id>\` → \`lt mem get <id>\`, and pin durable project truths with \`lt mem set <key> <value>\`.
2. **Right-Size Rigor (3-Verb Golden Path)**
   - **L0 Quick**: tiny 1–2 file hotfix; skip spec creation, finish via \`lt done\`. If edits grow to 3+ core files, 120+ lines, or touch sensitive paths, Lattice auto-saves a pre-edit safety checkpoint (\`lt undo --apply\`) and you can promote anytime with \`lt start "<title>" --from-diff\`.
   - **L1 Change** (default): plan upfront in one command via \`lt start "<title>" --allow "<glob...>" --step "<s1>" --step "<s2>" --ac "AC-1:<criteria>[::<verifyCmd>]" [--decision "<agreed trade-off>"]\` (auto-matches Living Spec \`domain\` by tracks/title and recalls relevant Hindsight decisions/lessons; use \`--from-diff\` to retroactively anchor edits, \`--wt\` for isolated worktree) → implement while honoring auto-injected Living Spec invariants → \`lt done [--decision "<key trade-off>"] [--lesson "<trigger::rule::fix>"]\` (runs gate + AC checks, completes steps, submits, archives plan to \`.lattice/specs/archive/\`, and persists decisions/lessons into Hindsight memory; use \`--scoped\` if the branch has unrelated dirty WIP, or \`--delta "REQ-ID:Title::Rule"\` to fold new invariants into the Living Spec; \`lt spec verify <domain>\` refreshes staleness after confirming invariants still hold). Never use \`lt task cancel\` to bypass gates after committing real changes.
   - **L2 Rigorous**: architect locks spec via \`lt spec ready <id>\`, implementer starts via \`lt start <id> --wt\`, completes micro-steps, and runs \`lt done\` (gates + submits for independent \`lt review\` / \`lt relay\`).
3. **Execute Micro-Steps Cleanly**
   - Work one step at a time (\`lt task step <id> <stepId>\`). Never write truncation placeholders (\`// ... existing code\`), unimplemented stubs, \`.skip()\` tests, or tautological assertions.
   - Run long builds/tests via \`lt run <cmd...>\` so full logs stay in SQLite FTS5 instead of polluting context (\`lt log search <runId> <q>\` / \`lt log read <runId>\`).
   - If the same error occurs twice, STOP blind edits: check \`lt mem search <query>\` for vaccines, inspect real symbols via \`lt slice\`, or inspect/restore via \`lt diff\` / \`lt fork <ckpt>\` / \`lt rollback <ckpt> --apply\`. Record the root cause with \`lt mem lesson "<rule>" --trigger "..." --fix "..."\` once fixed.
4. **Gate, Parallel Waves & Finish**
   - Run \`lt gate <id>\` (or \`lt gate <id> --mutate\` for diff mutation proofing; if working on a branch with unrelated pre-existing dirty WIP instead of \`lt wt create <id>\`, use \`lt gate <id> --scoped\` + \`lt submit <id> --scoped\` rather than releasing completed work) until green on current \`HEAD\`, then \`lt submit <id>\` (or \`--direct-push\` for cross-machine audit).
   - **Multi-task Parallel Waves**: configure machine routing once via \`lt route\` (auto-detects installed CLIs and supports L1/L2 model splitting), inspect conflict-free waves via \`lt wave plan\`, dispatch parallel isolated worktrees with self-healing repair loops and auto-merge via zero-flag \`lt wave\` (or \`lt wave --dry-run\` / \`lt wave --no-merge\`), toggle local strictness via \`lt mode auto|quiet|strict\`, preview an open-book briefing via \`lt brief <id>\`, drain finished branches via \`lt merge-queue [--resolve-with <client>]\`, prune old checkpoints via \`lt ckpt prune\`, and gracefully return stalled work via \`lt task release <id>\` / \`lt task reap\`.
   - Save a clean session breakpoint via \`lt finish --summary "..." --next "..."\` and fold delta specs into \`.lattice/specs/\` via \`lt archive <id>\` once done/merged.
`;

const CLI_AUDIT_SKILL_MD = `---
name: lattice-audit
description: Trigger automatically whenever reviewing code or PRs, auditing diffs, verifying acceptance criteria, or generating a PR summary in this repository (even if the user does not mention Lattice).
---

# Lattice Independent Audit (Review & Verify)

Use this skill when acting as **reviewer** or **verifier** (distinct from the implementer):

1. **Inspect Handoff & Intent Brief**
   - Run \`lt handoff <taskId>\` and \`lt explain <taskId>\` (or \`--trailers\` for Git commit audit trailers) to inspect commit range, touched files, upstream decisions, gate status, and any \`// lattice-allow\` escapes.
   - Read only targeted slices via \`lt slice <file#symbol>\` rather than loading entire directories.
   - Verify the latest deterministic gate passed for the exact \`HEAD\` commit SHA.
2. **Review Role (\`role="reviewer"\`)**
   - Check architecture boundaries, security (injection, authz, secret exposure), AC coverage, and code correctness.
   - **Evidence Over Deference**: verify every claim directly against diffs, slices, and test output; never rubber-stamp or backtrack on a confirmed defect due to pushback, and never invent unverified nitpicks just to look thorough.
   - Record verdict via \`lt review <taskId> --approve --summary "..."\` or \`lt review <taskId> --reject --finding "major:file.ts:42:reason"\` (or delegate cross-model via \`lt relay <taskId> --to <client> --mode review\`).
3. **Verify Role (\`role="verifier"\`)**
   - Confirm review is approved (or task is in \`audit_pending\` post-push audit mode).
   - Run verification commands via \`lt run <cmd...>\` and verify every AC objectively.
   - Record verdict via \`lt verify <taskId> --approve --summary "..."\` or \`--reject --finding "..."\`. Note: 3rd rejection automatically escalates to \`escalated\` for architect/human decision.
`;

const MCP_SPEC_SKILL_MD = `---
name: lattice-spec
description: Trigger automatically whenever designing a feature, planning a refactor, checking blast radius, or breaking work into tasks in this repository (even if the user does not mention Lattice). Explores real code, drafts grounded specs/DAGs, and validates before coding.
---

# Lattice Spec Authoring (OpenSpec + Anti-Hallucination)

Use this skill whenever designing a feature, refactoring a module, bootstrapping domain specs, or refining a task proposal before implementation:

1. **Explore & Ground First (Zero Guessing)**
   - Inspect existing specs via \`spec(action="list")\` / \`spec(action="show")\` and recall durable project truths via \`memory(action="facts")\` and \`memory(action="search")\`.
   - Run \`ground(action="map")\`, \`ground(action="slice", ref="file#symbol")\`, and \`ground(action="blast", ref="file#symbol")\` to verify real paths, exported symbols, and downstream callers (auto-suggests \`allow\` globs & \`context\` slices) BEFORE naming any file or API in a spec.
2. **Restrained Clarification (Grill Without Interrogation)**
   - **Never ask anything answerable from the repo** (codebase facts, existing Living Specs, or past decisions in \`memory\`).
   - **Right-size questioning**: clear bugfix/L0 → **0 questions**; ambiguous L1 feature → **at most 1 round, max 3 questions**; high-risk/cross-module L2 → **at most 2 rounds, max 3 questions/round**.
   - **Filter ruthlessly**: Ask only direction-changing business rules, failure semantics, data compatibility, or Non-Goals — never low-level implementation trivia.
   - **Make answering effortless**: Every question MUST offer concise A/B options with one marked \`(Recommended)\`, and stop immediately once resolved or when the user chooses defaults.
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

const MCP_DEV_SKILL_MD = `---
name: lattice-dev
description: Trigger automatically whenever implementing features, fixing bugs, running parallel multi-task waves, debugging repeated errors, running gates, or recording lessons in this repository (even if the user does not mention Lattice).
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
   - **Multi-task Parallel Waves**: configure machine routing once via \`lt route\`, inspect conflict-free waves via \`lt wave plan\` (or \`task(action="waves")\`), dispatch parallel isolated worktrees with repair loops and auto-merge via zero-flag \`lt wave\` (or toggle strictness via \`lt mode auto|quiet|strict\`), drain finished branches safely via \`lt merge-queue [--resolve-with <client>]\`, and gracefully return stalled work via \`lt task release <id>\` / \`lt task reap\`.
   - Call \`handoff(action="finish")\` to save a clean session breakpoint and \`task(action="archive")\` once done/merged to fold delta specs into \`.lattice/specs/\`.
`;

const MCP_AUDIT_SKILL_MD = `---
name: lattice-audit
description: Trigger automatically whenever reviewing code or PRs, auditing diffs, verifying acceptance criteria, or generating a PR summary in this repository (even if the user does not mention Lattice).
---

# Lattice Independent Audit (Review & Verify)

Use this skill when acting as **reviewer** or **verifier** (distinct from the implementer):

1. **Inspect Handoff & Context Slices**
   - Call \`handoff(action="get", taskId=...)\` to inspect commit range, touched files, gate status, and open findings.
   - Read only targeted slices via \`ground(action="slice")\` rather than loading entire directories.
   - Verify the latest deterministic gate passed for the exact \`HEAD\` commit SHA and inspect any \`// lattice-allow\` escapes reported by \`gate\`.
2. **Review Role (\`role="reviewer"\`)**
   - Check architecture boundaries, security (injection, authz, secret exposure), AC coverage, and code correctness.
   - **Evidence Over Deference**: verify every claim directly against diffs, slices, and test output; never rubber-stamp or backtrack on a confirmed defect due to pushback, and never invent unverified nitpicks just to look thorough.
   - Record verdict via \`verdict(action="review", decision="approve"|"reject", findings=[...])\`. Every \`reject\` MUST cite severity (\`blocker|major|minor|nit\`), AC/rule, and file:line.
3. **Verify Role (\`role="verifier"\`)**
   - Confirm review is approved (or task is in \`audit_pending\` post-push audit mode).
   - Run verification commands via \`exec(action="run")\` and verify every AC objectively.
   - Record verdict via \`verdict(action="verify", decision="approve"|"reject", findings=[...])\`. Note: 3rd rejection automatically escalates to \`escalated\` for architect/human decision.
`;

export function renderLatticeDocs(withMcp = false): RenderedLatticeDocs {
  return withMcp
    ? {
        agentsMd: MCP_AGENTS_MD_SNIPPET,
        specSkill: MCP_SPEC_SKILL_MD,
        devSkill: MCP_DEV_SKILL_MD,
        auditSkill: MCP_AUDIT_SKILL_MD,
      }
    : {
        agentsMd: CLI_AGENTS_MD_SNIPPET,
        specSkill: CLI_SPEC_SKILL_MD,
        devSkill: CLI_DEV_SKILL_MD,
        auditSkill: CLI_AUDIT_SKILL_MD,
      };
}

// Default progressive CLI-native docs (zero always-on MCP tool schemas)
export const AGENTS_MD_SNIPPET = CLI_AGENTS_MD_SNIPPET;
export const LATTICE_SPEC_SKILL_MD = CLI_SPEC_SKILL_MD;
export const LATTICE_DEV_SKILL_MD = CLI_DEV_SKILL_MD;
export const LATTICE_AUDIT_SKILL_MD = CLI_AUDIT_SKILL_MD;
