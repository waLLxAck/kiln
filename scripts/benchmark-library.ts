import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

type Stats = { warmup: number; median: number; p90: number; samples: number[] };
type Results = { scenarios: Record<string, Stats> };
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  out: { type: 'string', default: 'artifacts/benchmark.json' }, iterations: { type: 'string', default: '5' }, compare: { type: 'boolean' },
} });
if (values.compare) {
  assert.equal(positionals.length, 2, 'Use --compare before.json after.json');
  const [before, after] = positionals.map(file => (JSON.parse(fs.readFileSync(file, 'utf8')) as Results).scenarios);
  console.table(Object.fromEntries(Object.entries(before).map(([name, a]) => {
    const b = after[name];
    return [name, { medianBefore: a.median, medianAfter: b.median, p90Before: a.p90, p90After: b.p90 }];
  })));
} else {
  assert.equal(positionals.length, 0);
  const iterations = Number(values.iterations);
  assert(Number.isInteger(iterations) && iterations >= 1 && iterations <= 30);
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-bench-')));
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
      const sorted = [...times].sort((a, b) => a - b);
      const median = (sorted[Math.floor((iterations - 1) / 2)] + sorted[Math.floor(iterations / 2)]) / 2;
      scenarios[name] = { warmup, median: +median.toFixed(2), p90: sorted[Math.ceil(iterations * .9) - 1], samples: times };
    }
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const result = { commit, platform: process.platform, node: process.version, cpu: os.cpus()[0].model, iterations, unit: 'ms', size: fixture.size, scenarios };
    fs.mkdirSync(path.dirname(values.out), { recursive: true });
    fs.writeFileSync(values.out, JSON.stringify(result, null, 2) + '\n');
    console.table(Object.fromEntries(Object.entries(scenarios).map(([name, { warmup, median, p90 }]) => [name, { warmup, median, p90 }])));
    console.log(values.out);
  } finally { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); }
}
