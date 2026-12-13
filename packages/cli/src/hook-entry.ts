import fs from 'node:fs';
import { runHookFast, type HookClient } from '@lattice/core/hook-fast';

const VALID_CLIENTS = new Set<HookClient>([
  'claude',
  'gemini',
  'codex',
  'cursor',
  'pi',
  'antigravity',
]);

export async function runHookCliFast(args: string[]): Promise<void> {
  const event = args[0] ?? 'pre_tool';
  let client: HookClient = 'claude';
  let cwd = process.cwd();

  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if ((a === '--client' || a === '-c') && args[i + 1]) {
      const candidate = args[i + 1]!.toLowerCase() as HookClient;
      if (VALID_CLIENTS.has(candidate)) client = candidate;
      i += 1;
    } else if (a === '--cwd' && args[i + 1]) {
      cwd = args[i + 1]!;
      i += 1;
    }
  }

  let stdinText = '';
  try {
    if (!process.stdin.isTTY) {
      stdinText = fs.readFileSync(0, 'utf8');
    }
  } catch {
    stdinText = '';
  }

  const res = runHookFast({ event, client, stdinText, cwd });
  if (res.stdout) process.stdout.write(res.stdout + '\n');
  if (res.stderr) process.stderr.write(res.stderr + '\n');
  process.exitCode = res.exitCode;
}
