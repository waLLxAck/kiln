import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildEnv, buildFixture } from './build-fixture';
import { CloudConfigError, accountSiteConfig, checkCloudOrigin, recordedCloudConfig } from '../packages/cloud/origins.mjs';
import { cloudConfig } from '../apps/desktop/cloud-config';

// Kiln Cloud's configured addresses at build time (scripts/build.mjs, apps/account/vite.config.ts) and at run time
// (apps/desktop/cloud-config.ts): one set of rules, refusals that never repeat a value, and nothing written before the check.

const MARKER = 'synthetic_QA_marker';
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-cloud-build-config-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const repo = buildFixture(scratch);

const CUSTOM = { KILN_CLOUD_CONVEX_URL: 'https://api.kiln.example', KILN_CLOUD_HTTP_URL: 'https://site.kiln.example', KILN_CLOUD_ACCOUNT_URL: 'https://site.kiln.example' };
const GOOD = { KILN_CLOUD_CONVEX_URL: 'https://happy-otter-123.convex.cloud', KILN_CLOUD_ACCOUNT_URL: 'https://account.example.com' };
/** Addresses no build may record, each carrying the marker where the URL allows one. */
const dotted = ['https://localhost.', 'https://app.localhost.', 'https://intranet.', 'https://test.convex.site.', 'https://test.convex.site.:8443'];
const UNSAFE: [string, string][] = [
  ...dotted.map((value): [string, string] => [value, 'not-origin']),
  ['https://*.convex.cloud', 'not-origin'],
  ['https://bad..example', 'not-origin'],
  ['https://a;b.example', 'not-origin'],
  ['https://test.example:0', 'not-origin'],
  [`https://user:${MARKER}@account.example.com`, 'credentials'],
  [`https://${MARKER}@account.example.com`, 'credentials'],
  [`https://account.example.com/?credential=${MARKER}`, 'not-origin'],
  [`https://account.example.com/${MARKER}`, 'not-origin'],
  [`https://account.example.com/#${MARKER}`, 'not-origin'],
  ['https://account.example.com/', 'not-origin'],
  ['https://Account.Example.com', 'not-origin'],
  ['https://account.example.com:443', 'not-origin'],
  [' https://account.example.com', 'not-origin'],
  ['https://account.example\n.com', 'not-origin'],
  [`http://${MARKER}.example.com`, 'scheme'],
  ['ftp://account.example.com', 'scheme'],
  [`javascript:alert("${MARKER}")`, 'scheme'],
  [`not a url ${MARKER}`, 'malformed'],
  [' ', 'malformed'],
];
/** Fine for a local build and at run time; refused by a public build. */
const LOCAL_ONLY = ['http://127.0.0.1:3210', 'http://localhost:5175', 'http://[::1]:3210', 'https://localhost', 'https://kiln.localhost', 'https://10.0.0.7', 'https://[fd00::1]', 'https://intranet'];

const assertSanitized = (text: string, value: string) => {
  assert.equal(text.includes(MARKER), false, 'the private marker leaked');
  if (value.trim().length > 3) assert.equal(text.includes(value.trim()), false, 'the rejected value leaked');
};
const refusal = (run: () => unknown) => {
  try { run(); } catch (error) { assert.ok(error instanceof CloudConfigError, String(error)); return (error as Error).message; }
  assert.fail('expected a refusal');
};

test('a desktop build without Kiln Cloud addresses records none: Cloud stays off', () => {
  assert.equal(recordedCloudConfig({}), null);
  assert.equal(recordedCloudConfig({ KILN_CLOUD_CONVEX_URL: '', KILN_CLOUD_ACCOUNT_URL: '' }), null, 'empty, as an unset CI variable is');
  assert.equal(recordedCloudConfig({ KILN_PUBLIC_BUILD: '1' }), null);
  assert.equal(cloudConfig({}, undefined, () => assert.fail('unconfigured is not an error')), null);
});

test('a desktop build records exactly the configured origins; loopback only in a local build', () => {
  assert.deepEqual(recordedCloudConfig({ ...GOOD, KILN_PUBLIC_BUILD: '1' }), { convexUrl: GOOD.KILN_CLOUD_CONVEX_URL, accountUrl: GOOD.KILN_CLOUD_ACCOUNT_URL });
  assert.deepEqual(recordedCloudConfig({ KILN_CLOUD_CONVEX_URL: 'http://127.0.0.1:3210', KILN_CLOUD_ACCOUNT_URL: 'http://localhost:5175' }),
    { convexUrl: 'http://127.0.0.1:3210', accountUrl: 'http://localhost:5175' }, 'a local build for development and tests');
  assert.deepEqual(recordedCloudConfig({ KILN_CLOUD_CONVEX_URL: 'https://self-hosted.example.com:8443', KILN_CLOUD_HTTP_URL: 'https://actions.example.com', KILN_CLOUD_ACCOUNT_URL: 'https://xn--kln-sna.example', KILN_PUBLIC_BUILD: '1' }),
    { convexUrl: 'https://self-hosted.example.com:8443', httpUrl: 'https://actions.example.com', accountUrl: 'https://xn--kln-sna.example' }, 'a port and a punycode name are canonical');
});

test('custom deployments require all origins, including an explicit HTTP actions origin, on the desktop and account site', () => {
  const { KILN_CLOUD_HTTP_URL: httpUrl, KILN_CLOUD_CONVEX_URL: convexUrl, KILN_CLOUD_ACCOUNT_URL: accountUrl } = CUSTOM;
  const expected = { convexUrl, accountUrl, httpUrl };
  assert.deepEqual(recordedCloudConfig(CUSTOM), expected);
  assert.deepEqual(cloudConfig(CUSTOM, undefined, () => assert.fail()), expected);
  assert.deepEqual(cloudConfig({}, expected, () => assert.fail()), expected);
  assert.deepEqual(accountSiteConfig({ VITE_CONVEX_URL: convexUrl, VITE_CONVEX_HTTP_URL: httpUrl }), { convexUrl, httpUrl });
  assert.match(refusal(() => recordedCloudConfig({ ...CUSTOM, KILN_CLOUD_HTTP_URL: '' })), /KILN_CLOUD_HTTP_URL is required/);
  assert.match(refusal(() => accountSiteConfig({ VITE_CONVEX_URL: convexUrl })), /VITE_CONVEX_HTTP_URL is required/);
  assert.match(refusal(() => accountSiteConfig({ VITE_CONVEX_HTTP_URL: httpUrl })), /requires VITE_CONVEX_URL/);
  assert.match(refusal(() => recordedCloudConfig({ KILN_CLOUD_HTTP_URL: httpUrl })), /requires KILN_CLOUD_CONVEX_URL/);
  assert.equal(cloudConfig({ KILN_CLOUD_HTTP_URL: httpUrl }, expected, () => {}), null);
  for (const value of [...UNSAFE.map(([v]) => v), ...LOCAL_ONLY]) {
    const env = { ...GOOD, KILN_CLOUD_HTTP_URL: value, KILN_PUBLIC_BUILD: '1' };
    const problem = refusal(() => recordedCloudConfig(env));
    assert.match(problem, /^KILN_CLOUD_HTTP_URL /);
    assertSanitized(problem, value);
    assert.equal(cloudConfig(env, expected, () => {}), null, 'no fallback to recorded values');
    assert.equal(cloudConfig({ KILN_PUBLIC_BUILD: '1' }, { ...expected, httpUrl: value }, () => {}), null);
    const accountProblem = refusal(() => accountSiteConfig({ VITE_CONVEX_URL: convexUrl, VITE_CONVEX_HTTP_URL: value }, { publicBuild: true }));
    assert.match(accountProblem, /^VITE_CONVEX_HTTP_URL /);
    assertSanitized(accountProblem, value);
  }
});

test('a desktop build refuses a partial pair, unsafe addresses and, when public, local hosts, without repeating the value', () => {
  for (const [present, absent] of [['KILN_CLOUD_CONVEX_URL', 'KILN_CLOUD_ACCOUNT_URL'], ['KILN_CLOUD_ACCOUNT_URL', 'KILN_CLOUD_CONVEX_URL']]) {
    const message = refusal(() => recordedCloudConfig({ [present]: GOOD[present as keyof typeof GOOD], KILN_PUBLIC_BUILD: '1' }));
    assert.match(message, new RegExp(`${present} is set but ${absent} is not`));
    assertSanitized(message, GOOD[present as keyof typeof GOOD]);
  }
  for (const publicBuild of ['1', undefined]) {
    for (const [value, problem] of UNSAFE) {
      for (const variable of ['KILN_CLOUD_CONVEX_URL', 'KILN_CLOUD_ACCOUNT_URL'] as const) {
        const message = refusal(() => recordedCloudConfig({ ...GOOD, [variable]: value, KILN_PUBLIC_BUILD: publicBuild }));
        assert.ok(message.startsWith(`${variable} `), message);
        assertSanitized(message, value);
        assert.deepEqual(checkCloudOrigin(value), { problem }, JSON.stringify(value));
      }
    }
  }
  for (const value of LOCAL_ONLY) {
    const message = refusal(() => recordedCloudConfig({ ...GOOD, KILN_CLOUD_ACCOUNT_URL: value, KILN_PUBLIC_BUILD: '1' }));
    assert.match(message, /^KILN_CLOUD_ACCOUNT_URL must name a public host in a public build/);
    assertSanitized(message, value);
  }
  assert.match(refusal(() => recordedCloudConfig({ ...GOOD, KILN_CLOUD_CONVEX_URL: 'https://happy-otter-123.convex.site' })), /HTTP actions address/);
  // The reported case: both wrong, both named, neither repeated.
  const message = refusal(() => recordedCloudConfig({ KILN_PUBLIC_BUILD: '1', KILN_CLOUD_ACCOUNT_URL: `https://example.test/?credential=${MARKER}`, KILN_CLOUD_CONVEX_URL: `https://user:${MARKER}@test.convex.cloud` }));
  assert.match(message, /KILN_CLOUD_CONVEX_URL must not contain a user name or password\. KILN_CLOUD_ACCOUNT_URL must be exactly an origin/);
  assertSanitized(message, 'example.test');
});

test('the desktop at run time accepts exactly what a local build records, and logs only the kind of problem', () => {
  const values = [GOOD.KILN_CLOUD_ACCOUNT_URL, 'https://happy-otter-123.convex.cloud', ...LOCAL_ONLY, ...UNSAFE.map(([value]) => value), 'https://a.convex.site'];
  for (const value of values) for (const variable of ['KILN_CLOUD_CONVEX_URL', 'KILN_CLOUD_ACCOUNT_URL'] as const) {
    const env = { ...GOOD, [variable]: value }, logged: unknown[] = [];
    let built: unknown;
    try { built = recordedCloudConfig(env); } catch { built = null; }
    const fromEnv = cloudConfig(env, undefined, (event, fields) => logged.push(event, fields));
    const fromRecord = cloudConfig({}, { convexUrl: env.KILN_CLOUD_CONVEX_URL, accountUrl: env.KILN_CLOUD_ACCOUNT_URL }, () => {});
    assert.deepEqual(fromEnv, built, `${variable}=${JSON.stringify(value)}`);
    assert.deepEqual(fromRecord, built, `recorded ${variable}=${JSON.stringify(value)}`);
    assertSanitized(JSON.stringify(logged), value);
    let publicBuilt: unknown = null;
    try { publicBuilt = recordedCloudConfig({ ...env, KILN_PUBLIC_BUILD: '1' }); } catch { /* refused */ }
    assert.deepEqual(cloudConfig({ ...env, KILN_PUBLIC_BUILD: '1' }, undefined, () => {}), publicBuilt, 'public runtime checks match the build');
  }
});

/** Pass only the environment needed to run the local build tools, with synthetic private values as leak detectors. */
const cleanEnv = (extra: Record<string, string>) => ({
  ...buildEnv(scratch), KILN_SOURCE_ROOT: path.join(scratch, MARKER),
  CLERK_SECRET_KEY: MARKER, STRIPE_API_KEY: MARKER, KILN_RELEASE_SIGNING_KEY: MARKER, ...extra,
});
const checkArtifacts = (dir: string) => {
  for (const name of fs.readdirSync(dir, { recursive: true }) as string[]) {
    const file = path.join(dir, name);
    if (!fs.statSync(file).isFile()) continue;
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.includes(MARKER), false, 'a private value was bundled');
    assert.equal(bytes.includes(scratch), false, 'the build folder was bundled');
  }
};

test('scripts/build.mjs refuses unsafe Cloud addresses before it writes anything', () => {
  for (const env of [
    { ...GOOD, KILN_CLOUD_HTTP_URL: `https://example.test/?credential=${MARKER}` },
    ...dotted.map(value => ({ ...GOOD, KILN_PUBLIC_BUILD: '1', KILN_CLOUD_CONVEX_URL: value })),
    { KILN_PUBLIC_BUILD: '1', KILN_CLOUD_ACCOUNT_URL: `https://example.test/?credential=${MARKER}`, KILN_CLOUD_CONVEX_URL: `https://user:${MARKER}@test.convex.cloud` },
    { KILN_PUBLIC_BUILD: '1', KILN_CLOUD_CONVEX_URL: 'http://127.0.0.1:3210', KILN_CLOUD_ACCOUNT_URL: 'http://localhost:5175' },
    { KILN_CLOUD_CONVEX_URL: `https://${MARKER}.convex.cloud` },
  ] as Record<string, string>[]) {
    // An empty folder as the working directory: the build writes dist/ there, so anything written would show.
    const cwd = fs.mkdtempSync(path.join(scratch, 'desktop-'));
    const run = spawnSync(process.execPath, [path.join(repo, 'scripts', 'build.mjs')], { cwd, env: cleanEnv(env), encoding: 'utf8', timeout: 60_000 });
    assertSanitized(run.stdout + run.stderr, '');
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /^Build refused: KILN_CLOUD_(CONVEX|ACCOUNT|HTTP)_URL /m);
    assert.equal(run.stdout, '', 'nothing ran before the check');
    assert.deepEqual(fs.readdirSync(cwd), [], 'no build output');
  }
});

test('public desktop artifacts record exactly the deployment pair or no Cloud config, never private values or build folders', () => {
  for (const configured of [true, false]) {
    const run = spawnSync(process.execPath, ['scripts/build.mjs'], {
      cwd: repo, env: cleanEnv({ KILN_PUBLIC_BUILD: '1', ...(configured ? GOOD : {}) }), encoding: 'utf8', timeout: 120_000,
    });
    assertSanitized(run.stdout + run.stderr, '');
    assert.equal(run.status, 0, run.stderr);
    const dist = path.join(repo, 'dist');
    checkArtifacts(dist);
    const { builtAt, commit, ...rest } = JSON.parse(fs.readFileSync(path.join(dist, 'build-info.json'), 'utf8'));
    assert.equal(new Date(builtAt).toISOString(), builtAt);
    assert.match(commit, /^(?:[a-f0-9]{40})?$/);
    assert.deepEqual(rest, configured ? { cloud: { convexUrl: GOOD.KILN_CLOUD_CONVEX_URL, accountUrl: GOOD.KILN_CLOUD_ACCOUNT_URL } } : {});
  }
});

const pk = (host: string, kind = 'test') => `pk_${kind}_${Buffer.from(`${host}$`).toString('base64')}`;

test('the account site takes only a safe Convex origin, a Clerk publishable key and nothing else', () => {
  assert.deepEqual(accountSiteConfig({}), {}, 'no configuration: the "not configured" page');
  assert.deepEqual(accountSiteConfig({ VITE_CONVEX_URL: '', VITE_CLERK_PUBLISHABLE_KEY: '' }), {});
  assert.deepEqual(accountSiteConfig({ VITE_CONVEX_URL: 'http://127.0.0.1:3210' }), { convexUrl: 'http://127.0.0.1:3210' }, 'a guest-only local build for the share page test');
  assert.deepEqual(accountSiteConfig({ VITE_CONVEX_URL: 'https://happy-otter-123.convex.cloud' }, { publicBuild: true }), { convexUrl: 'https://happy-otter-123.convex.cloud' }, 'guest-only: no Clerk key needed');
  const key = pk('verb-noun-12.clerk.accounts.dev');
  assert.deepEqual(accountSiteConfig({ VITE_CONVEX_URL: 'https://happy-otter-123.convex.cloud', VITE_CLERK_PUBLISHABLE_KEY: key, VITE_USER_NODE_ENV: 'production' }, { publicBuild: true }),
    { convexUrl: 'https://happy-otter-123.convex.cloud', clerkKey: key });
  assert.deepEqual(accountSiteConfig({ VITE_CLERK_PUBLISHABLE_KEY: pk('clerk.kiln.example', 'live') }), { clerkKey: pk('clerk.kiln.example', 'live') });

  for (const [env, publicBuild, expected] of [
    [{ VITE_CONVEX_URL: `https://user:${MARKER}@test.convex.cloud` }, false, /^VITE_CONVEX_URL must not contain a user name or password/],
    [{ VITE_CONVEX_URL: `https://test.convex.cloud/?${MARKER}` }, false, /^VITE_CONVEX_URL must be exactly an origin/],
    [{ VITE_CONVEX_URL: 'https://test.convex.cloud/' }, false, /^VITE_CONVEX_URL must be exactly an origin/],
    [{ VITE_CONVEX_URL: 'https://test.convex.site' }, false, /^VITE_CONVEX_URL is the deployment's HTTP actions address/],
    [{ VITE_CONVEX_URL: 'http://127.0.0.1:3210' }, true, /^VITE_CONVEX_URL must name a public host in a public build/],
    [{ VITE_CLERK_PUBLISHABLE_KEY: `sk_test_${MARKER}` }, false, /holds a Clerk secret key/],
    [{ VITE_CLERK_PUBLISHABLE_KEY: `sk_live_${MARKER}` }, false, /holds a Clerk secret key/],
    [{ VITE_CLERK_PUBLISHABLE_KEY: `pk_test_${MARKER}` }, false, /is not a Clerk publishable key/],
    [{ VITE_CLERK_PUBLISHABLE_KEY: `pk_live_${Buffer.from(MARKER).toString('base64')}` }, false, /is not a Clerk publishable key/],
    [{ VITE_CLERK_PUBLISHABLE_KEY: `${pk('verb-noun-12.clerk.accounts.dev')} ` }, false, /is not a Clerk publishable key/],
    [{ VITE_CLERK_SECRET_KEY: MARKER, VITE_CONVEX_URL: 'https://happy-otter-123.convex.cloud' }, false, /reads only VITE_CLERK_PUBLISHABLE_KEY, VITE_CONVEX_URL and VITE_CONVEX_HTTP_URL, but VITE_CLERK_SECRET_KEY is also set/],
    [{ VITE_STRIPE_KEY: MARKER, VITE_ANALYTICS: MARKER }, false, /but VITE_ANALYTICS, VITE_STRIPE_KEY are also set/],
  ] as [Record<string, string>, boolean, RegExp][]) {
    const message = refusal(() => accountSiteConfig(env, { publicBuild }));
    assert.match(message, expected);
    for (const value of Object.values(env)) assertSanitized(message, value);
  }
});

// The account site build itself: refusals before Vite writes, and the share page's policy from a good origin or none.
const vite = (env: Record<string, string>, outDir: string) => spawnSync(process.execPath, [path.join(repo, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '-c', 'apps/account/vite.config.ts', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'error'],
  { cwd: repo, env: cleanEnv(env), encoding: 'utf8', timeout: 180_000 });

test('the account site build stops before writing when a value is unsafe, and never prints it', { timeout: 300_000 }, () => {
  for (const env of [
    { VITE_CONVEX_URL: CUSTOM.KILN_CLOUD_CONVEX_URL, VITE_CONVEX_HTTP_URL: `https://example.test/?credential=${MARKER}` },
    ...dotted.map(value => ({ KILN_PUBLIC_BUILD: '1', VITE_CONVEX_URL: value })),
    { VITE_CONVEX_URL: `https://user:${MARKER}@test.convex.cloud` },
    { VITE_CONVEX_URL: 'https://happy-otter-123.convex.cloud', VITE_CLERK_PUBLISHABLE_KEY: `sk_live_${MARKER}` },
    { VITE_CONVEX_URL: 'https://happy-otter-123.convex.cloud', VITE_CLERK_SECRET_KEY: `sk_live_${MARKER}` },
    { KILN_PUBLIC_BUILD: '1', VITE_CONVEX_URL: 'http://127.0.0.1:3210' },
  ] as Record<string, string>[]) {
    const out = path.join(scratch, 'account-refused');
    const run = vite(env, out);
    assertSanitized(run.stdout + run.stderr, '');
    assert.notEqual(run.status, 0);
    assert.match(run.stdout + run.stderr, /Account site build refused: /);
    assert.equal(fs.existsSync(out), false, 'nothing written');
  }
});

test('public guest artifacts allow only the configured deployment or no connections, without private build values', { timeout: 300_000 }, () => {
  const url = 'https://synthetic-qa.convex.cloud';
  for (const configured of [true, false]) {
    const out = path.join(scratch, configured ? 'guest' : 'bare');
    const run = vite({ KILN_PUBLIC_BUILD: '1', ...(configured ? { VITE_CONVEX_URL: url } : {}) }, out);
    assertSanitized(run.stdout + run.stderr, '');
    assert.equal(run.status, 0, run.stderr);
    checkArtifacts(out);
    const html = fs.readFileSync(path.join(out, 'share', 'index.html'), 'utf8');
    const policies = [...html.matchAll(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/g)];
    assert.equal(policies.length, 1);
    const connect = configured ? `${url} https://synthetic-qa.convex.site` : "'none'";
    assert.deepEqual(policies[0][1].split('; '), [
      "default-src 'none'", "script-src 'self'", "style-src 'self'", `connect-src ${connect}`,
      ...['img', 'font', 'media', 'frame', 'worker', 'manifest', 'object'].map(type => `${type}-src 'none'`),
      "base-uri 'none'", "form-action 'none'", "require-trusted-types-for 'script'", "trusted-types 'none'",
    ]);
    assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<script'));
    assert.match(html, /name="referrer" content="no-referrer"/);
    const sources = [...html.matchAll(/<script\b[^>]* src="([^"]+)"/g)].map(match => match[1]);
    assert.equal(sources.length, 1);
    assert.match(sources[0], /^\/assets\/[a-zA-Z0-9_-]+\.js$/);
    const guest = fs.readFileSync(path.join(out, sources[0]), 'utf8');
    assert.equal(guest.includes(url), configured, 'check the guest entry, not the account bundle');
    assert.doesNotMatch(guest, /@clerk|pk_(?:test|live)_/);
  }
});

test('public desktop, guest CSP and guest client use the same explicit origins, including a shared HTTP and account site', () => {
  const { KILN_CLOUD_HTTP_URL: httpUrl, KILN_CLOUD_CONVEX_URL: convexUrl, KILN_CLOUD_ACCOUNT_URL: accountUrl } = CUSTOM;
  const desktop = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: repo, env: cleanEnv({ KILN_PUBLIC_BUILD: '1', ...CUSTOM }), encoding: 'utf8', timeout: 120_000 });
  assert.equal(desktop.status, 0, desktop.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, 'dist/build-info.json'), 'utf8')).cloud, { convexUrl, httpUrl, accountUrl });
  const out = path.join(scratch, 'guest-custom');
  const run = vite({ KILN_PUBLIC_BUILD: '1', VITE_CONVEX_URL: convexUrl, VITE_CONVEX_HTTP_URL: httpUrl }, out);
  assert.equal(run.status, 0, run.stderr);
  checkArtifacts(out);
  const html = fs.readFileSync(path.join(out, 'share/index.html'), 'utf8');
  assert.equal(html.match(/connect-src ([^;]+)/)?.[1], `${convexUrl} ${httpUrl}`);
  const guest = fs.readFileSync(path.join(out, html.match(/<script\b[^>]* src="([^"]+)"/)![1]), 'utf8');
  assert.ok(guest.includes(convexUrl) && guest.includes(httpUrl));
});
