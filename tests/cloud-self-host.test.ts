import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CloudConnection } from '../apps/desktop/cloud-config';
import { Sharing } from '../apps/desktop/sharing';
import { cloudHttpOrigin, resolveCloudConfig } from '../packages/cloud/origins.mjs';
import { connectionKey, deploymentKey } from '../packages/cloud/vault';
import { convexTransport } from '../packages/cloud/transport';
import { releaseHttp } from '../packages/cloud/releases';
import { ownerPut } from '../packages/cloud/sharing';
import { convexGuestApi } from '../packages/cloud/share-guest';
import { newShareSecrets, shareLink } from '../packages/protocol/shares';
import { backend } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { add, connected, deskLocal, keyIdOf, machine, settingsFile, share, status, until, vaultFile } from './cloud-machines';

const origins = { convexUrl: 'https://api.test.example:8443', accountUrl: 'https://kiln.test.example', httpUrl: 'https://kiln.test.example' };
const custom = { mode: 'custom', ...origins };
const fallback = { convexUrl: 'https://default.convex.cloud', accountUrl: 'https://account.test.example' };
function scratch(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-connection-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the hosted pilot matches all three origins and never overrides a saved server choice', async t => {
  const folder = scratch(t);
  const pilot = resolveCloudConfig({ convexUrl: 'https://energized-chihuahua-510.convex.cloud', accountUrl: 'https://kiln-cloud-account.vercel.app' });
  const open = (recorded = pilot, env = {}) => new CloudConnection(folder, env, recorded, () => assert.fail());
  assert.ok(open().view()?.hostedPilot);
  for (const field of ['convexUrl', 'accountUrl', 'httpUrl']) {
    assert.equal(open({ ...pilot, [field]: 'https://other.example' }).view()?.hostedPilot, undefined);
  }
  assert.equal(open(pilot, { KILN_CLOUD_CONVEX_URL: pilot.convexUrl, KILN_CLOUD_ACCOUNT_URL: pilot.accountUrl,
    KILN_CLOUD_HTTP_URL: 'https://other.example' }).view()?.hostedPilot, undefined);
  const connection = open();
  await connection.choose({ mode: 'custom', ...pilot }, async () => {
    assert.ok(connection.changing);
    return true;
  });
  assert.ok(connection.changing);
  assert.equal(connection.view()?.restart, true);
  assert.deepEqual(open().view(), { custom: true, active: pilot, hostedPilot: true, restart: false });
});

test('selecting a server requires a review, pins exact origins across restarts and leaves the running session alone', async t => {
  const folder = scratch(t), file = path.join(folder, 'server.json');
  const open = () => new CloudConnection(folder, {}, fallback, () => assert.fail());
  const current = open();
  assert.deepEqual(current.active, resolveCloudConfig(fallback));
  assert.equal(await current.choose(custom, async review => {
    assert.ok(review.detail.includes(origins.convexUrl));
    assert.equal(review.detail.split(origins.httpUrl).length, 3, 'HTTP actions and account can share an origin');
    assert.match(review.detail, /session tokens/);
    return false;
  }), false);
  assert.deepEqual(fs.readdirSync(folder), []);
  const input = { ...custom };
  assert.equal(await current.choose(input, async () => {
    await assert.rejects(current.choose(custom, async () => assert.fail()), { code: 'CLOUD_STATE' });
    input.httpUrl = 'https://different.example';
    return true;
  }), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), origins);
  assert.equal(current.view()?.restart, true);
  assert.deepEqual(current.active, resolveCloudConfig(fallback));
  const restarted = open();
  assert.deepEqual(restarted.active, origins);
  assert.ok(Object.isFrozen(restarted.active));
  assert.equal(await restarted.choose({ mode: 'default' }, async review => {
    assert.ok(review.detail.includes('https://default.convex.site'));
    return true;
  }), true);
  assert.deepEqual(restarted.active, origins);
  assert.deepEqual(open().active, resolveCloudConfig(fallback));
  assert.equal(fs.existsSync(file), false);
});

test('an unconfigured desktop can connect, restore local use and refuses unsafe or ambiguous selections before review', async t => {
  const folder = scratch(t), file = path.join(folder, 'server.json'), events: string[] = [];
  const open = () => new CloudConnection(folder, { KILN_PUBLIC_BUILD: '1' }, undefined, e => events.push(e));
  const c = open();
  assert.equal(c.active, null);
  for (const invalid of [
    { ...custom, httpUrl: '' }, { ...custom, httpUrl: 'https://test.example/?private' },
    { ...custom, httpUrl: 'http://localhost:4242' }, { ...custom, accountUrl: 'https://private@test.example' },
    { ...custom, convexUrl: 'https://test.convex.site' }, { ...custom, mode: 'default' },
    { ...custom, confirm: true }, { ...custom, httpUrl: null },
  ]) await assert.rejects(c.choose(invalid, async () => assert.fail()), (e: Error) => !e.message.includes('private') && (e as { code?: string }).code === 'INVALID_INPUT');
  assert.deepEqual(fs.readdirSync(folder), []);
  await c.choose({ mode: 'custom', ...fallback, httpUrl: '' }, async review => review.detail.includes('https://default.convex.site'));
  assert.deepEqual(open().active, resolveCloudConfig(fallback));
  await open().choose({ mode: 'default' }, async review => review.message.includes('local'));
  assert.deepEqual(open().view(), undefined);
  for (const text of ['{', JSON.stringify(fallback), JSON.stringify({ ...origins, httpUrl: 'https://localhost' }), JSON.stringify({ ...origins, key: 'private' })]) {
    fs.writeFileSync(file, text);
    const bad = new CloudConnection(folder, { KILN_PUBLIC_BUILD: '1' }, fallback, e => events.push(e));
    assert.equal(bad.active, null, 'invalid saved selection never reverts to another server');
    assert.deepEqual(bad.view(), { custom: true, active: null, restart: false });
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
  assert.deepEqual(events, Array(4).fill('cloud.server.invalid'));
});

test('only known API addresses infer actions, and invalid explicit values never fall back', () => {
  assert.equal(cloudHttpOrigin('https://foo.convex.cloud'), 'https://foo.convex.site');
  assert.equal(cloudHttpOrigin('http://[::1]:4200'), 'http://[::1]:4201');
  assert.equal(cloudHttpOrigin('http://127.0.0.1:65535'), null);
  assert.equal(cloudHttpOrigin('https://foo.convex.cloud:444'), null);
  assert.equal(cloudHttpOrigin('https://foo.convex.cloud', 'https://bad.example/path'), null);
  assert.equal(cloudHttpOrigin('https://foo.convex.cloud/', origins.httpUrl), null);
  assert.equal(connectionKey(fallback), connectionKey(resolveCloudConfig(fallback)));
  assert.throws(() => machine(null, deskLocal(), { folder: 'unused', config: { ...origins, httpUrl: 'http://insecure.example' } }));
});

test('enrollment binds the API, account and actions. Changing any one cannot load keys, consent or API-only legacy files', async t => {
  const folder = scratch(t), db = backend(), cloud = new TestCloud(db);
  const mutable = { ...origins };
  const desk = machine(cloud, deskLocal(), { config: mutable, folder });
  t.after(() => desk.service.close());
  mutable.httpUrl = mutable.accountUrl = mutable.convexUrl = 'https://changed.example';
  await add(cloud, db, desk, 'Desk', 'user_ada');
  await until(cloud, () => connected(desk).ready, 'device ready');
  assert.equal(desk.transport()?.url, origins.convexUrl);
  const page = new URL(desk.urls[0]);
  assert.equal(page.origin + page.pathname, origins.accountUrl + '/enroll');
  assert.equal(desk.service.ownerSession()?.httpUrl, origins.httpUrl);
  assert.equal(desk.service.remoteAccess()?.httpUrl, origins.httpUrl);
  await share(desk, { locations: ['agents'], skills: ['review'] });
  const id = keyIdOf(desk);
  await desk.service.close();
  const keys = fs.readFileSync(vaultFile(folder, origins)), settings = fs.readFileSync(settingsFile(folder, origins));
  const legacy = JSON.parse(desk.box.decrypt(keys));
  delete legacy.httpUrl; delete legacy.accountUrl;
  const old = desk.box.encrypt(JSON.stringify(legacy));
  fs.writeFileSync(path.join(folder, 'device.bin'), old);
  fs.writeFileSync(path.join(folder, `device-${deploymentKey(origins.convexUrl)}.bin`), old);
  for (const field of ['convexUrl', 'httpUrl', 'accountUrl']) {
    const config = { ...origins, [field]: 'https://changed.example' };
    const other = machine(null, deskLocal(), { config, folder, box: desk.box });
    other.service.start();
    assert.equal(status(other), 'signedOut');
    assert.equal(other.transport(), undefined);
    assert.notEqual(connectionKey(origins), connectionKey(config));
    fs.writeFileSync(vaultFile(folder, config), keys);
    fs.writeFileSync(settingsFile(folder, config), settings);
    other.service.start();
    assert.equal(status(other), 'recovery', 'even a copied vault must name these exact origins');
    assert.equal(other.transport(), undefined);
    await other.service.close();
  }
  assert.deepEqual(fs.readFileSync(vaultFile(folder, origins)), keys);
  assert.deepEqual(fs.readFileSync(settingsFile(folder, origins)), settings);
  const back = machine(cloud, deskLocal(), { config: origins, folder, box: desk.box });
  t.after(() => back.service.close());
  back.service.start();
  await until(cloud, () => status(back) === 'connected', 'original connection');
  assert.equal(keyIdOf(back), id);
  assert.equal(connected(back).sharing.enabled, true);
});

test('authenticated transfers use only the reviewed actions site, and guest calls omit credentials', async t => {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fake: typeof fetch = async (input, init) => {
    calls.push({ url: new URL(String(input)), init: init! });
    return Response.json({ status: 'success', value: null, logLines: [] });
  };
  const { convexUrl, httpUrl } = origins;
  const transfer = releaseHttp(httpUrl, async () => 'test-device', fake);
  await transfer({ method: 'PUT', path: '/releases/part', query: {}, body: new Uint8Array(1) });
  await transfer({ method: 'GET', path: '/releases/part', query: {} });
  await ownerPut(httpUrl, fake)({ shareId: '1234567890', index: 0, token: 'test-device', body: new Uint8Array(1) });
  const guest = convexGuestApi(convexUrl, httpUrl, fake), capability = newShareSecrets().capability;
  await guest.open({ capability }); await guest.part({ capability, index: 0 });
  const original = globalThis.fetch;
  globalThis.fetch = fake;
  t.after(() => { globalThis.fetch = original; });
  const transport = convexTransport(convexUrl);
  await transport.call('action', 'enrollment:start', {});
  assert.equal(calls.at(-1)?.init.signal?.aborted, false);
  await transport.close();
  assert.equal(calls.at(-1)?.init.signal?.aborted, true, 'closing an enrollment also stops any in-flight HTTPS requests');
  assert.deepEqual(calls.map(({ url }) => url.origin + url.pathname), [
    httpUrl + '/releases/part', httpUrl + '/releases/part', httpUrl + '/shares/part', convexUrl + '/api/mutation', httpUrl + '/shares/part', convexUrl + '/api/action',
  ]);
  for (const [i, { init, url }] of calls.entries()) {
    assert.equal(new Headers(init.headers).get('Authorization'), i < 3 ? 'Bearer test-device' : null);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.ok(!url.href.includes('test-device') && !url.href.includes(capability));
  }
  for (const bad of ['http://other.example', 'https://a.example/path', 'https://user@other.example']) {
    assert.throws(() => releaseHttp(bad, async () => 'test-device', fake));
    assert.throws(() => ownerPut(bad, fake));
    assert.throws(() => convexGuestApi(convexUrl, bad, fake));
    assert.throws(() => convexTransport(bad));
  }
});

test('the desktop binds a pending guest link to the full deployment even if the account host stays the same', async () => {
  const config = { ...origins };
  const calls: string[][] = [];
  const sharing = new Sharing({
    config: () => config, owner: () => null, notesFile: 'unused', library: () => 'local',
    rpc: async () => assert.fail(), clipboard: { writeText: () => assert.fail(), readText: () => '' },
    guest: (api, site) => { calls.push([api, site]); return convexGuestApi(api, site, async () => Response.json({ status: 'success', value: { state: 'revoked' }, logLines: [] })); },
  });
  const text = shareLink(origins.accountUrl, newShareSecrets());
  const read = () => sharing.call('share.inspect', { text }) as Promise<{ handle: string }>;
  const pending = await read();
  config.httpUrl = 'https://other.example';
  await assert.rejects(sharing.call('share.open', pending), { code: 'NOT_FOUND' });
  assert.deepEqual(calls, []);
  config.httpUrl = origins.httpUrl;
  await sharing.call('share.open', await read());
  assert.deepEqual(calls, [[origins.convexUrl, origins.httpUrl]]);
});
