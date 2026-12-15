// Measure only the import in a fresh Node process using the same compile cache as bin.ts.
import { enableCompileCache } from 'node:module';

enableCompileCache();
const cpu = process.cpuUsage();
const start = performance.now();
const hook = await import('../packages/cli/dist/hook-fast.mjs');
const wallMs = performance.now() - start;
const { user, system } = process.cpuUsage(cpu);
if (typeof hook.runHookCliFast !== 'function') throw new Error('Invalid hook bundle');
process.stdout.write(JSON.stringify({ wallMs, cpuMs: (user + system) / 1000 }));
