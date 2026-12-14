/** KILN_CLOUD_LOCAL=1 node --import tsx --test --test-force-exit tests/integration/distribution-local.test.ts */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { DistributionClient, type DistributionMap } from '../../packages/cloud/distribution';
import { CloudService } from '../../packages/cloud/service';
import { convexTransport } from '../../packages/cloud/transport';
import { releaseLibraryId } from '../../packages/protocol/releases';
import { deskLocal, testBox } from '../cloud-machines';
import { startLocalCloud, Unavailable, type LocalCloud } from './cloud-local-backend';

async function until(check: () => boolean) {
  const end = Date.now() + 30_000;
  while (!check()) {
    if (Date.now() > end) assert.fail('Timed out waiting for the local Cloud connection.');
    await delay(40);
  }
}

test('signed sync choices across two live device sessions on disposable loopback Convex', {
  skip: process.env.KILN_CLOUD_LOCAL !== '1', timeout: 300_000,
}, async t => {
  let local: LocalCloud;
  try { local = await startLocalCloud(message => t.diagnostic(message), { env: { KILN_BILLING_FREE_DEVELOPMENT: '1' } }); }
  catch (error) { if (error instanceof Unavailable) return t.skip(error.message); throw error; }
  const site = new ConvexHttpClient(local.url), services: CloudService[] = [];
  async function enroll(name: string) {
    const folder = path.join(local.root, name);
    let request = '';
    const cloud = new CloudService({
      config: { convexUrl: local.url, httpUrl: local.siteUrl, accountUrl: 'http://127.0.0.1:5175' },
      folder, box: testBox(), transport: convexTransport, platform: 'linux', appVersion: '0.26.1-local', confirmTrust: async () => true,
      openUrl: async link => { request = new URL(link).searchParams.get('request')!; },
      localInventory: async () => deskLocal(), timing: { pollMs: 200 },
    });
    services.push(cloud);
    cloud.start();
    const state = await cloud.enroll({ name });
    assert.ok(state.status === 'enrolling' && state.code);
    const sessionToken = local.clerk.token('user_distribution');
    site.setAuth(sessionToken);
    const approval = await site.action(makeFunctionReference<'action'>('enrollment:approve'), { request, code: state.code, sessionToken });
    assert.equal(approval.ok, true);
    return { cloud, client: new DistributionClient({ cloud, folder }) };
  }

  try {
    assert.deepEqual(local.generatedDrift, []);
    const a = await enroll('Desk');
    await until(() => Boolean(a.cloud.libraryAccess()?.keys(1)?.encrypt));
    const b = await enroll('Laptop');
    const pending = () => {
      const state = a.cloud.state();
      return state.status === 'connected' && state.machines.find(m => m.status === 'pending');
    };
    await until(() => Boolean(pending()));
    const laptop = pending();
    assert.ok(laptop);
    await a.cloud.trust({ deviceId: laptop.id });
    await until(() => b.cloud.state().status === 'confirm');
    const confirm = b.cloud.state();
    assert.ok(confirm.status === 'confirm');
    await b.cloud.verify({ deviceId: confirm.admitter.id });
    await until(() => Boolean(b.cloud.libraryAccess()?.keys(1)?.encrypt));

    const libraryId = releaseLibraryId(a.cloud.ownerSession()!.accountId, 'a'.repeat(32));
    const rules: DistributionMap = Object.fromEntries(Array.from({ length: 900 }, () =>
      [randomUUID(), { scope: 'selected', included: [laptop.id], excluded: [], pending: false, variants: {} }]));
    let changes = 0;
    const stop = b.client.watch(libraryId, () => { changes++; });
    await until(() => changes > 0);
    assert.deepEqual(await b.client.read(libraryId), { version: 0, rules: {} });
    const before = changes;
    assert.equal((await a.client.write(libraryId, 0, rules)).version, 1);
    await until(() => changes > before);
    stop();
    await assert.rejects(b.client.write(libraryId, 0, {}), { code: 'CONFLICT' });
    assert.deepEqual(await b.client.read(libraryId), { version: 1, rules });
    const rows = (await local.tables()).distributions;
    assert.equal(rows.length, 1);
    for (const value of [Object.keys(rules)[0], laptop.id, 'selected', 'a'.repeat(32)]) assert.ok(!JSON.stringify(rows).includes(value));
    await b.client.write(libraryId, 1, {});
    assert.deepEqual(await a.client.read(libraryId), { version: 2, rules: {} });
  } finally {
    await Promise.all(services.map(s => s.close()));
    await local.close();
  }
});
