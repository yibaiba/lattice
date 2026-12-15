// Measure only the import in a fresh Node process using the same compile cache as bin.ts.
import { enableCompileCache } from 'node:module';

enableCompileCache();
const start = performance.now();
const hook = await import('../packages/cli/dist/hook-fast.mjs');
const elapsed = performance.now() - start;
if (typeof hook.runHookCliFast !== 'function') throw new Error('Invalid hook bundle');
process.stdout.write(String(elapsed));
