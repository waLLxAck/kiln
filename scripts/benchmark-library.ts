import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

type Stats = { warmup: number; median: number; p90: number; samples: number[] };
type Results = { commit: string; iterations: number; scenarios: Record<string, Stats> };
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  out: { type: 'string', default: 'artifacts/benchmark.json' }, iterations: { type: 'string', default: '5' }, compare: { type: 'boolean' }, merge: { type: 'boolean' },
} });
/** Median and nearest-rank p90 of the measured samples, in the order they were taken. */
const stats = (warmup: number, samples: number[]): Stats => {
  const sorted = [...samples].sort((a, b) => a - b), n = samples.length;
  return { warmup, median: +((sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2).toFixed(2), p90: sorted[Math.ceil(n * .9) - 1], samples };
};
const write = (result: unknown) => {
  fs.mkdirSync(path.dirname(values.out), { recursive: true });
  fs.writeFileSync(values.out, JSON.stringify(result, null, 2) + '\n');
};
if (values.compare) {
  assert.equal(positionals.length, 2, 'Use --compare before.json after.json');
  const [before, after] = positionals.map(file => (JSON.parse(fs.readFileSync(file, 'utf8')) as Results).scenarios);
  console.table(Object.fromEntries(Object.entries(before).map(([name, a]) => {
    const b = after[name];
    return [name, { medianBefore: a.median, medianAfter: b.median, p90Before: a.p90, p90After: b.p90 }];
  })));
} else if (values.merge) {
  // Runs of one commit, taken in turn with another commit's runs, so drift on a shared machine reaches both alike.
  assert(positionals.length >= 2, 'Use --merge run1.json run2.json … --out merged.json');
  // Probes that overlap record their names in the order they finish, so compare the sets.
  const runs = positionals.map(file => JSON.parse(fs.readFileSync(file, 'utf8')) as Results), names = Object.keys(runs[0].scenarios);
  const same = (r: Results) => Object.keys(r.scenarios).sort().join() === [...names].sort().join();
  assert(runs.every(r => r.commit === runs[0].commit && same(r)), 'Merge runs of one commit with the same scenarios');
  const scenarios = Object.fromEntries(names.map(name => [name, stats(runs[0].scenarios[name].warmup, runs.flatMap(r => r.scenarios[name].samples))]));
  write({ ...runs[0], iterations: runs.reduce((sum, r) => sum + r.iterations, 0), runs: runs.length, scenarios });
  console.log(values.out);
} else {
  assert.equal(positionals.length, 0);
  const iterations = Number(values.iterations);
  // Each round installs a different one of 17 setup skills, the warmup included. Pool several runs (--merge) for more samples.
  assert(Number.isInteger(iterations) && iterations >= 1 && iterations <= 16, 'Use 1 to 16 iterations');
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-bench-')));
  // `finally` does not run when the run is stopped, so remove the fixture here too. `npm run bench` starts this with
  // `node --import tsx`: the tsx command kills a script that doesn't answer a signal within 30 ms, as during the seed.
  const stopped = (signal: NodeJS.Signals) => {
    try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); } catch { console.error(`Remove ${temp} by hand.`); }
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  // Keep listening: npm passes the signal on as well, and with no listener left the second one would end the process mid-removal.
  process.on('SIGINT', stopped).on('SIGTERM', stopped);
  try {
    // Set these before importing any application or test code, including the worker's inherited environment.
    for (const key of Object.keys(process.env)) if (/^(KILN_|GIT_|GH_|GITHUB_|CODEX_|CLAUDE_|COPILOT_|XDG_)/i.test(key)) delete process.env[key];
    const home = path.join(temp, 'home'), local = path.join(temp, 'private'), root = path.join(temp, 'library');
    fs.mkdirSync(home);
    Object.assign(process.env, { HOME: home, USERPROFILE: home, KILN_LOCAL: local, KILN_LIBRARY: root, KILN_TEST_TMP: temp,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(temp, 'gitconfig'), GIT_ALLOW_PROTOCOL: 'file',
      GIT_AUTHOR_NAME: 'Benchmark', GIT_AUTHOR_EMAIL: 'bench@example.test', GIT_COMMITTER_NAME: 'Benchmark', GIT_COMMITTER_EMAIL: 'bench@example.test' });
    assert.equal(os.homedir(), home);
    const workerFile = path.join(temp, 'backend-worker.cjs');
    await build({ entryPoints: ['apps/desktop/backend-worker.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: workerFile, target: 'node22' });
    const { seed, run } = await import('./benchmark-scenarios');
    const fixture = seed(temp, root, home, local);
    const samples: Record<string, number[]> = {};
    const measure = async <T>(name: string, action: () => Promise<T>) => {
      const start = performance.now(), result = await action();
      (samples[name] ??= []).push(Math.round((performance.now() - start) * 10) / 10);
      return result;
    };
    for (let i = 0; i <= iterations; i++) {
      await run({ workerFile, root, local, fixture, index: i, measure });
      console.log(i ? `Iteration ${i}/${iterations}` : 'Warmup', Object.fromEntries(Object.entries(samples).map(([name, times]) => [name, times.at(-1)])));
    }
    const scenarios: Results['scenarios'] = {};
    for (const [name, [warmup, ...times]] of Object.entries(samples)) {
      assert.equal(times.length, iterations);
      scenarios[name] = stats(warmup, times);
    }
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const result = { commit, platform: process.platform, node: process.version, cpu: os.cpus()[0].model, iterations, unit: 'ms', size: fixture.size, scenarios };
    write(result);
    console.table(Object.fromEntries(Object.entries(scenarios).map(([name, { warmup, median, p90 }]) => [name, { warmup, median, p90 }])));
    console.log(values.out);
  } finally { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); }
}
