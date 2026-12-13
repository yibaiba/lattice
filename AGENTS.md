# Lattice Repository Guidelines

- Node `>= 22.13` (built-in `node:sqlite` + FTS5, zero native compilation).
- Strict TypeScript ESM with `.js` relative imports across `packages/{core,adapters,mcp,cli}`.
- Keep `packages/cli/src/bin.ts` hook fast-path free of heavy dependencies (Commander, MCP SDK, Adapters).
- Run `pnpm ci:local` (`format:check`, `lint`, `build`, `test`) before committing.
- Never mutate a target repo's git staging index or perform automatic `git commit` inside Lattice core engines.
