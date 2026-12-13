#!/usr/bin/env node
/**
 * Runs the local Kiln Cloud integration test (tests/integration/cloud-local.test.ts, docs/KILN_CLOUD_LOCAL_TEST.md):
 *
 *   KILN_CLOUD_LOCAL=1 node tests/integration/run-cloud-local.mjs [--no-netns] [-- <extra node --test arguments>]
 *
 * On Linux it runs the test inside a private network namespace (`unshare --net --map-root-user`, no root needed) whose only
 * interface is loopback, so neither the test, the Convex CLI nor the local backend binary can reach anything off this computer,
 * whatever they try. Where that isn't available (macOS, or user namespaces disabled) it says so and runs with the in-process
 * loopback guard alone. Nothing here needs network access, an account or credentials.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), split = args.indexOf('--');
const own = split === -1 ? args : args.slice(0, split), extra = split === -1 ? [] : args.slice(split + 1);
const netns = !own.includes('--no-netns');
for (const arg of own) if (arg !== '--no-netns') { console.error(`Unknown argument ${arg}.`); process.exit(2); }
if (process.env.KILN_CLOUD_LOCAL !== '1') {
  console.error('The local Kiln Cloud test is opt-in: run it as KILN_CLOUD_LOCAL=1 node tests/integration/run-cloud-local.mjs (see docs/KILN_CLOUD_LOCAL_TEST.md).');
  process.exit(2);
}

const test = [process.execPath, '--import', 'tsx', '--test', '--test-force-exit', '--test-timeout=600000', '--test-reporter=spec', ...extra, path.join('tests', 'integration', 'cloud-local.test.ts')];
const isolated = netns && process.platform === 'linux'
  && spawnSync('unshare', ['--net', '--map-root-user', 'ip', 'link', 'set', 'lo', 'up'], { stdio: 'ignore' }).status === 0;
if (netns && !isolated) console.error('Note: no private network namespace here (needs Linux `unshare` and `ip`); relying on the in-process loopback guard.');

const result = isolated
  // `ip link set lo up` inside the new namespace, then the test; "$0" "$@" keep every argument as it is, without a shell re-parse.
  ? spawnSync('unshare', ['--net', '--map-root-user', 'sh', '-c', 'ip link set lo up && exec "$0" "$@"', ...test], { cwd: repo, stdio: 'inherit', env: { ...process.env, KILN_CLOUD_LOCAL_NETNS: '1' } })
  : spawnSync(test[0], test.slice(1), { cwd: repo, stdio: 'inherit', env: process.env });
process.exit(result.status ?? 1);
