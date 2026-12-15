import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function measureStartup(invokeHook, { measure, metric }) {
  const probe = fileURLToPath(new URL('./hook-load-bench.mjs', import.meta.url));
  const rounds = 50;
  const cold = [];
  const empty = [];
  const processes = [];
  const loads = [];
  const options = { timeout: 15000, encoding: 'utf8' };
  const runHook = () => cold.push(measure(invokeHook));
  const runEmpty = () =>
    empty.push(measure(() => execFileSync(process.execPath, ['-e', ''], options)));
  const runProbe = () => {
    const start = performance.now();
    const stdout = execFileSync(process.execPath, [probe], options);
    processes.push(performance.now() - start);
    const { wallMs, cpuMs } = JSON.parse(stdout);
    assert.ok(Number.isFinite(wallMs) && wallMs > 0);
    assert.ok(Number.isFinite(cpuMs) && cpuMs >= 0);
    loads.push({ wallMs, cpuMs });
  };
  // Keep controls adjacent to the CLI samples and balance order under changing load.
  const forward = [runEmpty, runHook, runProbe, runHook];
  const reverse = forward.toReversed();
  for (let i = 0; i < rounds; i++) {
    for (const run of i % 2 === 0 ? forward : reverse) run();
  }
  metric('hook-cold', cold);
  metric('startup-empty-node', empty);
  metric('startup-bundle-process', processes);
  metric(
    'startup-bundle-import',
    loads.map((load) => load.wallMs),
    {
      rawCpuMs: loads.map((load) => load.cpuMs),
    },
  );
}
