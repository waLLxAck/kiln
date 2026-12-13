/**
 * Manual sync keeps this machine's Kiln Cloud inventory current (apps/desktop/call-policy.ts, wired in main.ts): every worker call
 * CloudSync makes that changes what this machine would share (joining the account library, approving, each install of a Sync
 * here batch, Undo) makes the Cloud service read its inventory again and share it, without the person pressing Refresh and
 * without uploading an unchanged inventory twice. Signed out, nothing is read or sent.
 *
 * Two desktops on the real Convex functions (convex-test), as in cloud-sync.test.ts, except that here the Cloud service reads the
 * real library worker's inventory (`cloudLocal.inventory`), as main.ts's `localInventory` does, and CloudSync's worker RPC is
 * main.ts's: `inventoryRpc(worker, () => cloud.localChanged())`. Billing runs in its free development mode.
 */
process.env.KILN_BILLING_FREE_DEVELOPMENT = '1';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { convexTest } from 'convex-test';
import schema from '../convex/schema';
import { asToken, backend as configure, type Backend } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { add, admit, connected, digest, machine, selfId, share, until, type Machine } from './cloud-machines';
import { CloudSync, type SyncView } from '../packages/cloud/sync';
import { ReleaseError, type ReleaseHttp } from '../packages/cloud/releases';
import type { LocalInventory } from '../packages/cloud/schemas';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import { inventoryRpc } from '../apps/desktop/call-policy';

const here = path.dirname(fileURLToPath(import.meta.url));
function modules() {
  const root = path.join(here, '..', 'convex'), out: Record<string, () => Promise<unknown>> = {};
  for (const entry of fs.readdirSync(root, { recursive: true }) as string[]) {
    const file = entry.split(path.sep).join('/');
    const generated = file === '_generated/api.js' || file === '_generated/server.js';
    if (!generated && (file.startsWith('_generated/') || !file.endsWith('.ts') || file.endsWith('.d.ts'))) continue;
    out[`../convex/${file}`] = () => import(pathToFileURL(path.join(root, file)).href);
  }
  return out;
}
const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: Does ${name} with clear evidence.\n---\n\n# Procedure\n${body}\n`;
const approve = (wb: Workbench, id: string) => wb.approve({ id, revision: wb.getItem(id).revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });

type Desktop = {
  root: string; home: string; wb: Workbench; router: Router; m: Machine; sync: CloudSync;
  /** Inventory reads by the Cloud service, and the last one's answer. */
  reads: number; last: LocalInventory | null;
  call<T = unknown>(method: string, args?: unknown): Promise<T>;
  close(): void;
};
function desktop(t: Backend, cloud: TestCloud, label: string, fill?: (wb: Workbench) => void): Desktop {
  const root = fs.mkdtempSync(path.join(process.env.KILN_TEST_TMP ?? os.tmpdir(), `kiln-sync-inventory-${label}-`));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const wb = new Workbench(path.join(root, 'library'), path.join(root, 'private', 'kiln'));
  wb.enroll({ name: 'Codex', root: home, provider: 'codex', scope: 'personal', profile: 'Personal' });
  fill?.(wb);
  const router = new Router(wb, { composer: null });
  const d: Desktop = {
    root, home, wb, router, m: undefined as never, sync: undefined as never, reads: 0, last: null,
    call: (method, args = {}) => d.sync.call(method, args) as never,
    close() { d.sync.close(); void d.m.service.close(); wb.close(); },
  };
  d.m = machine(cloud, { scope: digest('1'), library: null, locations: [], copies: [], skills: [] }, { folder: path.join(root, 'private', 'cloud'), onChange: () => d.sync?.cloudChanged() });
  // The Cloud service reads the worker's inventory, as main.ts's `localInventory` does (the stand-in's `local` is read per call).
  Object.defineProperty(d.m, 'local', { get: async () => { d.reads++; d.last = await router.call('cloudLocal.inventory', {}) as LocalInventory; return d.last; } });
  fs.mkdirSync(d.m.folder, { recursive: true });
  const http = (_site: string, token: () => Promise<string | null>): ReleaseHttp => async request => {
    if (!d.m.transport()?.online) throw new Error('fetch failed: network unreachable');
    const bearer = await token();
    if (!bearer) throw new ReleaseError('UNAUTHENTICATED', 'No session.');
    return (await asToken(t, bearer)).fetch(`${request.path}?${new URLSearchParams(request.query)}`, { method: request.method, ...(request.body ? { body: request.body as unknown as BodyInit } : {}) });
  };
  // As main.ts: the worker's RPC, telling the Cloud service after each call that changed what this machine would share.
  d.sync = new CloudSync({ entitlement: () => 'active', rpc: inventoryRpc(async (method, args) => router.call(method, args), () => d.m.service.localChanged()), cloud: d.m.service, folder: d.m.folder, library: () => wb.canonical, http });
  return d;
}
/** This machine's copies of `name` in its own comparison column (what the Machines view shows for it). */
function ownCopies(d: Desktop, name: string) {
  const state = connected(d.m), id = selfId(d.m);
  return state.comparison.rows.filter(r => r.name === name).reduce((n, r) => n + (r.cells[id]?.copies.length ?? 0), 0);
}
/** What `other` last read of the laptop's shared inventory: its library and per skill its copies. */
function sharedBy(other: Desktop, laptop: Desktop) {
  const held = other.m.service.machineInventory(selfId(laptop.m));
  return held && !held.stale ? { library: held.inventory.library, skills: Object.fromEntries(held.inventory.skills.map(s => [s.name, s.copies.length])) } : null;
}

test('manual sync tells the Cloud service about each change it makes here: no Refresh needed, nothing unchanged sent again', { timeout: 120_000 }, async t => {
  configure();
  const backend: Backend = convexTest(schema, modules()), cloud = new TestCloud(backend), ids: Record<string, string> = {}, step = stepper();
  const desk = desktop(backend, cloud, 'desk', wb => {
    for (const [key, name] of [['review', 'careful-review'], ['deploy', 'safe-deploy']]) {
      const item = wb.create({ title: name, kind: 'skill', content: skill(name, `Do ${name} carefully.`) });
      approve(wb, item.id); ids[key] = item.id;
    }
  });
  const laptop = desktop(backend, cloud, 'laptop');
  try {
    await add(cloud, backend, desk.m, 'Desk', 'user_ada');
    await add(cloud, backend, laptop.m, 'Laptop', 'user_ada');
    await admit(cloud, desk.m, laptop.m);
    let receipts: string[] = [], library = '';

    await step(t, 'the desk publishes two skills; the laptop shares its skills, including ones it adds later', async () => {
      await desk.sync.refresh();
      for (const id of [ids.review, ids.deploy]) {
        const preview = await desk.call<{ token: string; ready: boolean }>('cloudSync.publishPreview', { itemId: id });
        assert.equal((await desk.call<{ state: string }>('cloudSync.publish', { token: preview.token, confirm: true })).state, 'current');
      }
      await share(laptop.m, { locations: ['agents'], skills: [], later: true });
      await until(cloud, () => sharedBy(desk, laptop) !== null, 'the desk to read what the laptop shares');
      assert.deepEqual(sharedBy(desk, laptop), { library: null, skills: {} });
    });

    await step(t, 'joining the account library: read again and shared, so the shared inventory names the library', async () => {
      await laptop.sync.refresh();
      library = desk.sync.view().library.identity!;
      const choice = laptop.sync.view().library.adoptable[0];
      const reads = laptop.reads;
      await laptop.call<SyncView>('cloudSync.adopt', { library: choice.library, confirm: true });
      await until(cloud, () => laptop.reads > reads && laptop.last?.library === library, 'the laptop to read its inventory again after joining');
      await until(cloud, () => sharedBy(desk, laptop)?.library === library, 'the desk to see the laptop’s library', 4000, () => JSON.stringify(sharedBy(desk, laptop)));
    });

    await step(t, 'approving and one Sync here batch of two installs: both copies are compared and shared without Refresh', async () => {
      for (const id of [ids.review, ids.deploy]) {
        const incoming = await laptop.call<{ token: string; state: string }>('cloudSync.incomingPreview', { itemId: id });
        assert.equal(incoming.state, 'new');
        await laptop.call('cloudSync.approve', { token: incoming.token, note: 'Read it.', waivedChecks: 'Reviewed; no tests here.', confirm: true });
        await laptop.call('cloudSync.wanted', { itemId: id, locations: ['agents'] });
      }
      const preview = await laptop.call<{ token: string; installs: unknown[] }>('cloudSync.syncPreview', {});
      assert.equal(preview.installs.length, 2);
      const { results } = await laptop.call<{ results: { state: string; receiptId: string }[] }>('cloudSync.syncApply', { token: preview.token, confirm: true });
      assert.deepEqual(results.map(r => r.state), ['installed', 'installed']);
      receipts = results.map(r => r.receiptId);
      await until(cloud, () => ownCopies(laptop, 'careful-review') === 1 && ownCopies(laptop, 'safe-deploy') === 1, 'the laptop’s comparison to show both copies');
      await until(cloud, () => JSON.stringify(sharedBy(desk, laptop)?.skills) === JSON.stringify({ 'careful-review': 1, 'safe-deploy': 1 }), 'the desk to see both copies', 4000, () => JSON.stringify(sharedBy(desk, laptop)));
    });

    await step(t, 'Undo: the removed copy leaves this machine’s comparison and what it shares, without Refresh', async () => {
      await laptop.call('cloudSync.rollback', { receiptId: receipts[0], confirm: true });
      assert.equal(fs.existsSync(path.join(laptop.home, '.agents', 'skills', 'careful-review')), false);
      await until(cloud, () => ownCopies(laptop, 'careful-review') === 0 && ownCopies(laptop, 'safe-deploy') === 1, 'the laptop’s comparison to drop the removed copy');
      await until(cloud, () => JSON.stringify(sharedBy(desk, laptop)?.skills) === JSON.stringify({ 'safe-deploy': 1 }), 'the desk to see one copy', 4000, () => JSON.stringify(sharedBy(desk, laptop)));
    });

    await step(t, 'checks and previews tell nothing, and an unchanged inventory is never uploaded again', async () => {
      await cloud.settle();
      const begun = () => laptop.m.transport()!.calls.filter(c => c.name === 'inventories:begin').length;
      const reads = laptop.reads, sent = begun();
      assert.equal((await laptop.call<{ state: string }>('cloudSync.verify', { receiptId: receipts[1] })).state, 'verified');
      await laptop.call('cloudSync.syncPreview', {});
      await cloud.settle();
      assert.equal(laptop.reads, reads, 'reads make the Cloud service read nothing');
      laptop.m.service.localChanged();
      await until(cloud, () => laptop.reads > reads, 'the next read');
      await cloud.settle();
      assert.equal(begun(), sent, 'the same inventory is not uploaded twice');
    });

    await step(t, 'signed out, a change here reads and sends nothing', async () => {
      await laptop.m.service.signOut();
      await cloud.settle();
      const reads = laptop.reads, transport = laptop.m.transport(), calls = transport?.calls.length ?? 0;
      await laptop.router.call('cloudLocal.rollback', { receiptId: receipts[1], expectState: (await laptop.router.call('cloudLocal.verify', { receiptId: receipts[1] }) as { actual: string }).actual, confirm: true });
      // What main.ts does after it: tell the signed-out Cloud service.
      await inventoryRpc(async () => null, () => laptop.m.service.localChanged())('cloudLocal.rollback', {});
      await cloud.settle();
      assert.equal(laptop.reads, reads, 'nothing was read');
      assert.equal(laptop.m.transport(), transport, 'no connection was made');
      assert.equal(transport?.calls.length ?? 0, calls, 'nothing was sent');
    });
  } finally {
    desk.close(); laptop.close();
    for (const d of [desk, laptop]) fs.rmSync(d.root, { recursive: true, force: true });
  }
});

function stepper() {
  let broken = '';
  return (t: TestContext, name: string, fn: () => Promise<void>) => t.test(name, broken ? { skip: `an earlier step failed (${broken})` } : {}, async () => { try { await fn(); } catch (error) { broken = name; throw error; } });
}
