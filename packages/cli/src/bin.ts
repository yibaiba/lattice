#!/usr/bin/env node
import fs from 'node:fs';
import { enableCompileCache } from 'node:module';

// Suppress Node 22's noisy `ExperimentalWarning: SQLite` on stderr so PowerShell
// ($ErrorActionPreference='Stop'), hook JSON parsers, and MCP stdio stay clean.
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
  const msg = typeof warning === 'string' ? warning : warning?.message;
  const type =
    typeof args[0] === 'string' ? args[0] : (args[0] as { type?: string } | undefined)?.type;
  if (
    (type === 'ExperimentalWarning' ||
      (warning instanceof Error && warning.name === 'ExperimentalWarning')) &&
    typeof msg === 'string' &&
    msg.includes('SQLite')
  ) {
    return;
  }
  return (origEmitWarning as (...a: unknown[]) => void)(warning, ...args);
}) as typeof process.emitWarning;

try {
  enableCompileCache();
} catch {
  // Ignore on older Node runtimes or read-only temp dirs
}

// Line-1 ultra-fast hook router: skips Commander, MCP SDK, and Adapters for minimal cold start.
const isHookHelp =
  process.argv[2] === 'hook' && (process.argv.includes('--help') || process.argv.includes('-h'));
if (process.argv[2] === 'hook' && process.argv[3] && process.argv[3] !== 'test' && !isHookHelp) {
  const bundledUrl = new URL('./hook-fast.mjs', import.meta.url);
  if (fs.existsSync(bundledUrl)) {
    const mod = (await import(bundledUrl.href)) as {
      runHookCliFast: (args: string[]) => Promise<void>;
    };
    await mod.runHookCliFast(process.argv.slice(3));
  } else {
    const { runHookCliFast } = await import('./hook-entry.js');
    await runHookCliFast(process.argv.slice(3));
  }
} else {
  try {
    const cliBundledUrl = new URL('./cli-bundle.mjs', import.meta.url);
    if (fs.existsSync(cliBundledUrl)) {
      const mod = (await import(cliBundledUrl.href)) as {
        runMainCli: (argv: string[]) => Promise<void>;
      };
      await mod.runMainCli(process.argv);
    } else {
      const { runMainCli } = await import('./cli-entry.js');
      await runMainCli(process.argv);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const wantsJson = process.argv.includes('--json');
    if (wantsJson) {
      process.stderr.write(JSON.stringify({ error: message }) + '\n');
    } else {
      process.stderr.write(`Error: ${message}\n`);
      if (process.env.LATTICE_DEBUG === '1' && err instanceof Error && err.stack) {
        process.stderr.write(`${err.stack}\n`);
      }
    }
    process.exitCode = 1;
  }
}
