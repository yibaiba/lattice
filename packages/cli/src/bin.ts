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
// Supports both `lt hook <event> ...` and `lt --cwd <dir> hook <event> ...`.
const rawArgs = process.argv.slice(2);
let hookIdx = -1;
let leadingCwd: string | null = null;
for (let i = 0; i < rawArgs.length; i += 1) {
  const a = rawArgs[i]!;
  if (a === 'hook') {
    hookIdx = i;
    break;
  }
  if (a === '--cwd' && rawArgs[i + 1]) {
    leadingCwd = rawArgs[i + 1]!;
    i += 1;
    continue;
  }
  if (a.startsWith('--cwd=')) {
    leadingCwd = a.slice('--cwd='.length);
    continue;
  }
  if (a === '--json') continue;
  break;
}
const hookSubArgs = hookIdx >= 0 ? rawArgs.slice(hookIdx + 1) : [];
const isHookHelp = hookIdx >= 0 && (hookSubArgs.includes('--help') || hookSubArgs.includes('-h'));
if (hookIdx >= 0 && hookSubArgs[0] && hookSubArgs[0] !== 'test' && !isHookHelp) {
  const forwardArgs =
    leadingCwd && !hookSubArgs.includes('--cwd')
      ? [...hookSubArgs, '--cwd', leadingCwd]
      : hookSubArgs;
  const bundledUrl = new URL('./hook-fast.mjs', import.meta.url);
  if (fs.existsSync(bundledUrl)) {
    const mod = (await import(bundledUrl.href)) as {
      runHookCliFast: (args: string[]) => Promise<void>;
    };
    await mod.runHookCliFast(forwardArgs);
  } else {
    const { runHookCliFast } = await import('./hook-entry.js');
    await runHookCliFast(forwardArgs);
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
    let message = err instanceof Error ? err.message : String(err);
    if (
      err &&
      typeof err === 'object' &&
      (err as { name?: string }).name === 'ZodError' &&
      Array.isArray((err as { issues?: unknown[] }).issues)
    ) {
      const issues = (err as { issues: Array<{ path?: Array<string | number>; message?: string }> })
        .issues;
      message = issues
        .map((iss) => {
          const field = Array.isArray(iss.path) && iss.path.length > 0 ? iss.path.join('.') : '';
          return field
            ? `Invalid '${field}': ${iss.message ?? 'invalid value'}`
            : (iss.message ?? 'invalid value');
        })
        .join('; ');
    }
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
