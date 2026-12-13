#!/usr/bin/env node

// Line-1 ultra-fast hook router: skips Commander, MCP SDK, and Adapters for minimal cold start.
if (process.argv[2] === 'hook' && process.argv[3] && process.argv[3] !== 'test') {
  const { runHookCliFast } = await import('./hook-entry.js');
  await runHookCliFast(process.argv.slice(3));
} else {
  const { runMainCli } = await import('./cli-entry.js');
  await runMainCli(process.argv);
}
