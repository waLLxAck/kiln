/** Manual sync must stop when the session, enrollment or destination that authorized it changes. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CloudSync } from '../packages/cloud/sync';
import { ReleaseClient } from '../packages/cloud/releases';
import { agentsCopy, approve, desk, publish, skill, type Preview, type Results } from './cloud-sync-desk';
import { backend } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { add, digest, machine, until } from './cloud-machines';

async function fixture(t: TestContext, count = 1) {
  const db = backend(), ids: string[] = [];
  const d = await desk(wb => {
    for (let i = 0; i < count; i++) {
      const item = wb.create({ title: 'Example ' + i, kind: 'skill', content: skill('example-' + i, 'Read the notes.') });
      approve(wb, item.id);
      ids.push(item.id);
    }
  }, db);
  t.after(() => d.close());
  return { db, d, ids, itemId: ids[0] };
}

test('sign-out during freeze cannot recreate an opt-in or pending publication', async t => {
  const { d, itemId } = await fixture(t);
  const { token } = await d.call<{ token: string }>('cloudSync.publishPreview', { itemId });
  const call = d.router.call.bind(d.router);
  t.mock.method(d.router, 'call', async (method: string, args: unknown) => {
    const result = await call(method, args);
    if (method === 'cloudLocal.freeze') await d.m.service.signOut();
    return result;
  });
  await assert.rejects(d.call('cloudSync.publish', { token, follow: true, confirm: true }), { code: 'PREVIEW_STALE' });
  assert.equal(d.view().status, 'off');
  for (const file of fs.readdirSync(d.m.folder).filter(f => f.startsWith('sync-'))) {
    assert.ok(!fs.readFileSync(path.join(d.m.folder, file), 'utf8').includes(itemId));
  }
});

test('a different account or deployment in the same private folder never inherits pending publications or opt-ins', async t => {
  const { db, d, itemId } = await fixture(t);
  const { token } = await d.call<{ token: string }>('cloudSync.publishPreview', { itemId });
  await d.m.transport()!.setOnline(false);
  assert.equal((await d.call<{ state: string }>('cloudSync.publish', { token, follow: true, confirm: true })).state, 'waiting');
  const [pending] = d.view().queue;
  assert.ok(pending && d.row(itemId).follow);
  const cloud = new TestCloud(db);
  const other = machine(cloud, { scope: digest('1'), library: null, locations: [], copies: [], skills: [] }, { folder: path.join(d.root, 'second') });
  t.after(() => other.service.close());
  await add(cloud, db, other, 'Second', 'user_second');
  await until(cloud, () => Boolean(other.service.libraryAccess()?.keys(1)), 'second account');
  assert.notEqual(d.m.service.ownerSession()!.accountId, other.service.ownerSession()!.accountId);

  let service = other.service;
  const sync = new CloudSync({
    folder: d.m.folder, library: () => d.wb.canonical, rpc: async (method, args) => d.router.call(method, args),
    entitlement: () => 'active', http: () => async () => assert.fail('no transfers'),
    cloud: {
      state: () => service.state(), libraryAccess: () => service.libraryAccess(),
      ownerSession: () => service === other.service ? service.ownerSession() : { ...service.ownerSession()!, convexUrl: 'https://other-deployment.convex.cloud' },
    },
  });
  t.after(() => sync.close());
  for (service of [other.service, d.m.service]) {
    assert.equal(sync.view().library.identity, null, 'no previous catalog in the first view of the new session');
    await sync.refresh();
    assert.deepEqual(sync.view().queue, []);
    assert.equal(sync.view().rows.find(r => r.itemId === itemId)?.follow, false);
    await assert.rejects(sync.retryQueued(pending.id), { code: 'NOT_FOUND' });
    await sync.setFollow(itemId, true);
  }
  service = other.service;
  await sync.refresh();
  assert.equal(sync.view().rows.find(r => r.itemId === itemId)?.follow, true);
  await other.service.signOut();
  sync.cloudChanged();
  assert.equal(d.view().queue[0].id, pending.id);
  const stores = () => fs.readdirSync(d.m.folder).filter(f => f.startsWith('sync-')).map(f => fs.readFileSync(path.join(d.m.folder, f), 'utf8'));
  assert.equal(stores().filter(s => s.includes(itemId)).length, 2, 'the original and other deployment still have their own choices');
  await d.m.service.signOut();
  assert.equal(stores().filter(s => s.includes(itemId)).length, 1, 'signing out only clears the bound deployment');
  assert.ok(stores().every(s => !s.includes(pending.id)));
});

test('a late head after a target change or sign-out cannot start an install', async t => {
  const { d, itemId } = await fixture(t);
  await publish(d, itemId);
  const head = ReleaseClient.prototype.head;
  for (const change of ['place', 'signOut']) {
    await d.call('cloudSync.wanted', { itemId, locations: ['agents'] });
    const { token } = await d.call<Preview>('cloudSync.syncPreview');
    assert.ok(token);
    const mock = t.mock.method(ReleaseClient.prototype, 'head', async function (this: ReleaseClient, library: string, itemKey: string) {
      const result = await head.call(this, library, itemKey);
      if (change === 'place') await d.call('cloudSync.wanted', { itemId, locations: [] });
      else await d.m.service.signOut();
      return result;
    });
    const { results } = await d.call<Results>('cloudSync.syncApply', { token, confirm: true });
    mock.mock.restore();
    assert.deepEqual(results.map(r => r.state), ['skipped']);
    assert.equal(fs.existsSync(agentsCopy(d.home, 'example-0')), false);
  }
});

test('one failed preview and one failed install leave the other target installable and verified', async t => {
  const { d, ids } = await fixture(t, 3);
  for (const itemId of ids) {
    await publish(d, itemId);
    await d.call('cloudSync.wanted', { itemId, locations: ['agents'] });
  }
  const call = d.router.call.bind(d.router);
  t.mock.method(d.router, 'call', async (method: string, args: { itemId?: string }) => {
    if ((method === 'cloudLocal.previewInstall' && args.itemId === ids[0]) || (method === 'cloudLocal.applyInstall' && args.itemId === ids[1])) throw new Error('unavailable');
    return call(method, args);
  });
  const preview = await d.call<Preview>('cloudSync.syncPreview');
  assert.deepEqual(preview.skipped.map(s => s.itemId), [ids[0]]);
  const { results } = await d.call<Results>('cloudSync.syncApply', { token: preview.token, confirm: true });
  assert.equal(results.find(r => r.itemId === ids[1])?.state, 'failed');
  const installed = results.find(r => r.itemId === ids[2]);
  assert.equal(installed?.state, 'installed');
  assert.equal((await d.call<{ verified: boolean }>('cloudSync.verify', { receiptId: installed?.receiptId })).verified, true);
});

test('the local-change fallback waits for a matching catalog read, retries failure and covers later changes separately', async t => {
  const { d } = await fixture(t);
  let changed!: () => void, reads = 0, hold: Promise<void> | undefined;
  const sync = new CloudSync({
    folder: d.m.folder, library: () => d.wb.canonical, entitlement: () => 'active',
    cloud: { state: () => d.m.service.state(), libraryAccess: () => d.m.service.libraryAccess(), ownerSession: () => d.m.service.ownerSession(),
      onLocalChange(listener) { changed = listener; return () => {}; } },
    rpc: async (method, args) => {
      assert.equal(method, 'cloudLocal.catalog');
      reads++;
      const catalog = d.router.call(method, args);
      await hold;
      return catalog;
    },
  });
  t.after(() => sync.close());
  const fallback = () => new Promise(resolve => setTimeout(resolve, 800));
  const block = async () => {
    changed();
    let release!: () => void, reject!: (error: Error) => void;
    hold = new Promise<void>((resolve, fail) => { release = resolve; reject = fail; });
    const done = sync.refreshLocal();
    hold = undefined;
    await fallback();
    return { done, release, reject };
  };
  const first = await block();
  assert.equal(reads, 1);
  first.release(); await first.done;
  const failed = await block();
  assert.equal(reads, 2);
  failed.reject(new Error('read failed'));
  await assert.rejects(failed.done, /read failed/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 3);
  const last = await block();
  assert.equal(reads, 4);
  d.wb.create({ kind: 'skill', title: 'New', content: skill('later', 'After the read began.') });
  changed(); last.release(); await last.done;
  await fallback();
  assert.equal(reads, 5);
  assert.equal(sync.catalogSnapshot()?.skills.length, 2);
});

test('a fresh guided read absorbs a pending wake but a change during the read schedules another', async t => {
  const { d } = await fixture(t);
  const { GuidedSync } = await import('../packages/cloud/guided');
  const guide = new GuidedSync({
    sync: d.sync, folder: d.m.folder, cloud: d.m.service, library: () => d.wb.canonical,
    entitlement: () => 'active', rpc: async (method, args) => d.router.call(method, args),
    writeTrust: () => false, report: () => {},
  });
  t.after(() => guide.close());
  t.mock.method(d.m.transport()!, 'watch', () => () => {});
  t.mock.method(d.sync, 'refresh', async () => {});
  const refresh = () => guide.call('cloudGuide.refresh', {});
  const calls = t.mock.method(guide, 'call');
  guide.cloudChanged();
  await refresh();
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(calls.mock.callCount(), 1);
  const running = refresh();
  guide.localChanged();
  await running;
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(calls.mock.callCount(), 3);
  await calls.mock.calls[2].result;
});
