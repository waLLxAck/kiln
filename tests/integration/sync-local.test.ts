/**
 * Manual skill sync (docs/KILN_CLOUD_SYNC.md) between two desktops on a real, disposable Convex backend (opt-in):
 *
 *   KILN_CLOUD_LOCAL=1 node tests/integration/run-sync-local.mjs
 *
 * Each desktop is what the Electron main process runs, minus Electron: the real CloudService over the real transport
 * (ConvexClient's WebSocket with device sessions, live subscriptions), the real library worker (Workbench + Router with
 * cloudLocal.* behind it), and CloudSync with real HTTP to the deployment's part routes. Each has its own library, home folder,
 * private folders and stand-in keyring. The backend is Convex's local backend binary running the real convex/ functions
 * (cloud-local-backend.ts), with billing in its free development mode (test billing, no Stripe key) as a stand-in for a paying
 * account; the account site is a ConvexHttpClient signed in with a stand-in Clerk issuer on loopback.
 *
 * The story: the desk publishes and goes to sleep; the laptop, whose library is empty, finds the account library by itself,
 * reviews, approves and installs, verifies and undoes; it keeps a draft and edits an installed copy, which later publications
 * from the desk never replace; the laptop sees them live; a withdrawal is not undone by a publication prepared before it;
 * signing out forgets what waited. No live deployment, account, credential or external request.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { startLocalCloud, Unavailable, type LocalCloud } from './cloud-local-backend';
import { CloudService } from '../../packages/cloud/service';
import { convexTransport, type CloudTransport } from '../../packages/cloud/transport';
import type { SecretBox } from '../../packages/cloud/vault';
import type { CloudState } from '../../packages/cloud/view';
import { CloudSync, type SyncView } from '../../packages/cloud/sync';
import { Workbench } from '../../packages/domain/workbench';
import { Router } from '../../packages/domain/router';

const OPTED_IN = process.env.KILN_CLOUD_LOCAL === '1';
const ACCOUNT_URL = 'http://127.0.0.1:5175';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const skill = (name: string, body: string, extra = '') => `---\nname: ${name}\ndescription: Does ${name} with clear evidence.\n${extra}---\n\n# Procedure\n${body}\n`;
const b64 = (text: string) => Buffer.from(text).toString('base64');
const code = async (promise: Promise<unknown>) => { try { await promise; } catch (error) { return (error as { code?: string }).code ?? (error as Error).message; } return 'no error'; };
async function until(check: () => boolean | Promise<boolean>, what: string, ms = 30_000, detail?: () => string) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await check()) return; } catch { /* not there yet */ } await sleep(50); }
  assert.fail(`timed out after ${ms} ms waiting for ${what}${detail ? `\n${detail()}` : ''}`);
}
function testBox(): SecretBox {
  const key = randomBytes(32);
  return {
    unavailable: () => null,
    encrypt(text) { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv); const body = Buffer.concat([c.update(text, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), body]); },
    decrypt(data) { const d = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12)); d.setAuthTag(data.subarray(12, 28)); return Buffer.concat([d.update(data.subarray(28)), d.final()]).toString('utf8'); },
  };
}
function accountSite(cloud: LocalCloud, subject: string) {
  const client = new ConvexHttpClient(cloud.url), email = `${subject}@example.com`;
  return {
    approve: (request: string, code: string) => { const token = cloud.clerk.token(subject, { email }); client.setAuth(token); return client.action(makeFunctionReference<'action'>('enrollment:approve'), { request, code, sessionToken: token }) as Promise<{ ok: boolean; reason?: string }>; },
  };
}

/** The real transport, with the names of the mutations it carries recorded. */
function recorded(inner: CloudTransport, mutations: string[]): CloudTransport {
  return {
    call: (kind, name, args) => { if (kind === 'mutation') mutations.push(name); return inner.call(kind, name, args); },
    mutation: (name, args) => { mutations.push(name); return inner.mutation(name, args); },
    query: (name, args) => inner.query(name, args), watch: (name, args, onValue, onError) => inner.watch(name, args, onValue, onError),
    setAuth: (fetcher, onChange) => inner.setAuth(fetcher, onChange), onConnection: callback => inner.onConnection(callback), close: () => inner.close(),
  };
}

type Desktop = {
  mutations: string[];
  label: string; root: string; home: string; wb: Workbench; router: Router; service: CloudService; sync: CloudSync; urls: string[]; box: SecretBox;
  call<T = unknown>(method: string, args?: unknown): Promise<T>; row(itemId: string): SyncView['rows'][number];
  start(): void; stop(): Promise<void>; close(): Promise<void>;
};
function desktop(cloud: LocalCloud, label: string, fill?: (wb: Workbench) => void): Desktop {
  const root = path.join(cloud.root, 'machines', label), home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const wb = new Workbench(path.join(root, 'library'), path.join(root, 'private', 'kiln'));
  wb.enroll({ name: 'Codex', root: home, provider: 'codex', scope: 'personal', profile: 'Personal' });
  fill?.(wb);
  const router = new Router(wb, { composer: null }), folder = path.join(root, 'private', 'cloud');
  const d: Desktop = {
    label, root, home, wb, router, service: undefined as never, sync: undefined as never, urls: [], box: testBox(), mutations: [],
    call: (method, args = {}) => d.sync.call(method, args) as never,
    row: itemId => { const row = d.sync.view().rows.find(r => r.itemId === itemId); assert.ok(row, `${label} lists ${itemId}`); return row; },
    start() {
      d.service = new CloudService({
        config: { convexUrl: cloud.url, accountUrl: ACCOUNT_URL, httpUrl: cloud.siteUrl }, folder, box: d.box, transport: url => recorded(convexTransport(url), d.mutations),
        openUrl: async url => { d.urls.push(url); }, localInventory: async () => router.deployments.cloudInventory(),
        confirmTrust: async () => true, platform: 'linux', appVersion: '0.26.0-local',
        onChange: () => d.sync?.cloudChanged(),
        timing: { pollMs: 250, retryMs: 500, publishDelayMs: 50, syncRetryMs: 1000 },
      });
      d.sync = new CloudSync({
        entitlement: () => 'active',
        rpc: async (method, args) => router.call(method, args),
        cloud: d.service, folder, library: () => wb.canonical,
        saveExport: async () => null,
      });
      d.service.start();
    },
    async stop() { d.sync.close(); await d.service.close(); },
    async close() { await d.stop(); wb.close(); },
  };
  d.start();
  return d;
}
const ready = (d: Desktop) => { const s = d.service.state(); return s.status === 'connected' && s.ready && s.online; };
const approve = (wb: Workbench, id: string) => wb.approve({ id, revision: wb.getItem(id).revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
function edit(wb: Workbench, id: string, change: (value: { content: string; files: Record<string, string> }) => void) {
  const r = wb.getRevision(id);
  const value = { title: r.title, kind: r.kind, description: r.description, tags: r.tags, collection: r.collection, source: r.source, licence: r.licence, content: r.content, files: { ...r.files } };
  change(value);
  return wb.update({ id, expect: wb.getItem(id).revision, value });
}
async function publish(d: Desktop, itemId: string, options: Record<string, unknown> = {}) {
  const preview = await d.call<{ token: string; ready: boolean; blocked: string[] }>('cloudSync.publishPreview', { itemId });
  assert.equal(preview.ready, true, preview.blocked.join('; '));
  return d.call<{ state: string }>('cloudSync.publish', { token: preview.token, confirm: true, ...options });
}
async function syncHere(d: Desktop, itemIds?: string[]) {
  const preview = await d.call<{ token: string | null; installs: { itemId: string }[]; skipped: { itemId: string; reason: string }[] }>('cloudSync.syncPreview', itemIds ? { itemIds } : {});
  const applied = preview.token ? await d.call<{ results: { state: string; receiptId?: string }[] }>('cloudSync.syncApply', { token: preview.token, confirm: true }) : { results: [] };
  return { preview, results: applied.results };
}
const installed = (d: Desktop, name: string) => path.join(d.home, '.agents', 'skills', name);

// ---------------------------------------------------------------------------------------------------------------------------

test('manual skill sync between two desktops on a disposable local Convex backend', {
  skip: OPTED_IN ? false : 'opt-in: KILN_CLOUD_LOCAL=1 node tests/integration/run-sync-local.mjs (docs/KILN_CLOUD_SYNC.md)',
  timeout: 600_000,
}, async t => {
  let cloud: LocalCloud;
  try { cloud = await startLocalCloud(line => t.diagnostic(line), { env: { KILN_BILLING_FREE_DEVELOPMENT: '1' } }); }
  catch (error) { if (error instanceof Unavailable) { t.skip(error.message); return; } throw error; }
  if (process.env.KILN_CLOUD_LOCAL_NETNS === '1') t.diagnostic('running inside a private network namespace: loopback is the only network');
  let broken = '';
  const step = (name: string, fn: (t: TestContext) => Promise<void>) => t.test(name, broken ? { skip: `an earlier step failed (${broken})` } : { timeout: 120_000 }, async st => {
    try { await fn(st); } catch (error) { broken = name; throw error; }
  });
  const ids: Record<string, string> = {};
  const desk = desktop(cloud, 'desk', wb => {
    const review = wb.create({ title: 'Careful review', kind: 'skill', content: skill('careful-review', 'Read every changed line.'), files: { 'scripts/check.sh': b64('#!/bin/sh\necho checking\n') } });
    approve(wb, review.id); ids.review = review.id;
    const deploy = wb.create({ title: 'Safe deploy', kind: 'skill', content: skill('safe-deploy', 'Deploy behind a flag.') });
    approve(wb, deploy.id); ids.deploy = deploy.id;
  });
  const laptop = desktop(cloud, 'laptop');
  const site = accountSite(cloud, 'user_ada_local');
  const enroll = async (d: Desktop, name: string) => {
    const state = await d.service.enroll({ name }) as Extract<CloudState, { status: 'enrolling' }>;
    assert.ok(state.code);
    const request = new URL(d.urls.at(-1)!).searchParams.get('request')!;
    assert.equal((await site.approve(request, state.code)).ok, true);
  };

  try {
    await step('two desktops join one account and trust each other', async () => {
      await enroll(desk, 'Desk');
      await until(() => ready(desk), 'the desk to connect', 30_000, () => JSON.stringify(desk.service.state()).slice(0, 300));
      await enroll(laptop, 'Laptop');
      await until(() => { const s = desk.service.state(); return s.status === 'connected' && s.machines.some(m => m.status === 'pending'); }, 'the desk to see the laptop waiting');
      const waiting = (desk.service.state() as Extract<CloudState, { status: 'connected' }>).machines.find(m => m.status === 'pending')!;
      await desk.service.trust({ deviceId: waiting.id });
      await until(() => laptop.service.state().status === 'confirm', 'the laptop to ask for the desk’s fingerprint');
      await laptop.service.verify({ deviceId: (laptop.service.state() as Extract<CloudState, { status: 'confirm' }>).admitter.id });
      await until(() => ready(laptop), 'the laptop to use the library key');
    });

    await step('the desk publishes two approved skills, one with future approvals; nothing readable reaches the server', async () => {
      await desk.sync.refresh();
      assert.equal(desk.sync.view().status, 'ready', desk.sync.view().reason);
      assert.equal((await publish(desk, ids.review)).state, 'current');
      assert.equal((await publish(desk, ids.deploy, { follow: true })).state, 'current');
      assert.deepEqual([desk.row(ids.review).relation, desk.row(ids.deploy).relation, desk.row(ids.deploy).follow], ['same', 'same', true]);
      // One upload per publication: a refresh while the first try is on its way doesn't start another.
      await desk.sync.refresh();
      assert.deepEqual(desk.mutations.filter(n => n === 'releases:begin').length, 2, 'two publications, two uploads');
      const stored = JSON.stringify(await cloud.tables());
      for (const plain of ['careful-review', 'Careful review', 'Read every changed line', 'echo checking', 'Safe deploy', desk.sync.view().library.identity!, desk.root]) assert.equal(stored.includes(plain), false, `${plain} is not stored in the clear`);
    });

    await step('the desk sleeps; the laptop, with an empty library, finds the account library and joins it', async () => {
      await desk.stop();
      await laptop.sync.refresh();
      const view = laptop.sync.view();
      assert.deepEqual([view.status, view.library.identity, view.rows.length, view.library.adoptable.map(a => a.items)], ['ready', null, 0, [2]]);
      const joined = await laptop.call<SyncView>('cloudSync.adopt', { library: view.library.adoptable[0].library, confirm: true });
      assert.deepEqual(joined.rows.map(r => [r.title, r.relation]), [['Careful review', 'account-only'], ['Safe deploy', 'account-only']]);
    });

    await step('the laptop reviews (files, scripts, invocation), approves, installs, verifies and undoes', async () => {
      const incoming = await laptop.call<{ token: string; state: string; files: { path: string; status: string; script: boolean }[]; invocation: { after: { claude: boolean } } }>('cloudSync.incomingPreview', { itemId: ids.review });
      assert.equal(incoming.state, 'new');
      assert.deepEqual(incoming.files.map(f => [f.path, f.status, f.script]), [['SKILL.md', 'added', false], ['scripts/check.sh', 'added', true]]);
      await laptop.call('cloudSync.approve', { token: incoming.token, note: 'Read both files.', waivedChecks: 'Reviewed; no tests here.', confirm: true });
      assert.deepEqual([laptop.row(ids.review).relation, laptop.row(ids.review).local?.heldFromGitHub, laptop.row(ids.review).copies.length], ['same', true, 0]);
      await laptop.call('cloudSync.wanted', { itemId: ids.review, locations: ['agents'] });
      const { results } = await syncHere(laptop, [ids.review]);
      assert.deepEqual(results.map(r => r.state), ['installed']);
      assert.equal(fs.readFileSync(path.join(installed(laptop, 'careful-review'), 'scripts', 'check.sh'), 'utf8'), '#!/bin/sh\necho checking\n');
      assert.equal((await laptop.call<{ state: string }>('cloudSync.verify', { receiptId: results[0].receiptId })).state, 'verified');
      await laptop.call('cloudSync.rollback', { receiptId: results[0].receiptId, confirm: true });
      assert.equal(fs.existsSync(installed(laptop, 'careful-review')), false);
      assert.deepEqual((await syncHere(laptop, [ids.review])).results.map(r => r.state), ['installed']);
      assert.match(laptop.row(ids.review).can.publish ?? '', /came from Kiln Cloud/, 'nothing is echoed back');
    });

    let editedCopy = '', laptopDraft = '';
    await step('the laptop keeps a draft and edits an installed copy; the desk wakes and publishes new versions, the laptop sees them live', async () => {
      const deploy = await laptop.call<{ token: string }>('cloudSync.incomingPreview', { itemId: ids.deploy });
      await laptop.call('cloudSync.keepDraft', { token: deploy.token, confirm: true });
      laptopDraft = edit(laptop.wb, ids.deploy, v => { v.content = v.content.replace('flag.', 'flag, on the laptop.'); }).revision;
      fs.appendFileSync(path.join(installed(laptop, 'careful-review'), 'SKILL.md'), 'A note added on the laptop.\n');
      editedCopy = fs.readFileSync(path.join(installed(laptop, 'careful-review'), 'SKILL.md'), 'utf8');

      desk.start();
      await until(() => ready(desk), 'the desk to reconnect with its stored keys');
      edit(desk.wb, ids.review, v => { v.content = skill('careful-review', 'Read every changed line twice.', 'disable-model-invocation: true\n'); v.files['scripts/lint.sh'] = b64('#!/bin/sh\necho lint\n'); });
      approve(desk.wb, ids.review);
      edit(desk.wb, ids.deploy, v => { v.content = v.content.replace('flag.', 'flag, then watch.'); });
      approve(desk.wb, ids.deploy);
      // Safe deploy follows approvals: the refresh publishes it without a dialog. Careful review is published by hand.
      await desk.sync.refresh();
      await until(async () => { await desk.sync.refresh(); return desk.row(ids.deploy).relation === 'same'; }, 'the opted-in approval to be published');
      assert.equal((await publish(desk, ids.review)).state, 'current');
      // The laptop's live subscription brings both, without asking.
      await until(() => laptop.row(ids.review).relation === 'cloud-newer' && laptop.row(ids.deploy).cloud.current?.revision === desk.wb.getItem(ids.deploy).revision, 'the laptop to see both new versions live', 30_000, () => JSON.stringify(laptop.sync.view().rows.map(r => [r.title, r.relation])));
    });

    await step('the draft and the edited copy are never replaced; the update is reviewed with its script and invocation change', async () => {
      const deploy = await laptop.call<{ token: string; state: string; ready: boolean }>('cloudSync.incomingPreview', { itemId: ids.deploy });
      assert.deepEqual([deploy.state, deploy.ready], ['draft-conflict', false]);
      assert.equal(await code(laptop.call('cloudSync.keepDraft', { token: deploy.token, confirm: true })), 'LOCAL_DRAFT_CONFLICT');
      assert.equal(laptop.wb.getItem(ids.deploy).revision, laptopDraft);
      const update = await laptop.call<{ token: string; state: string; files: { path: string; status: string; script: boolean }[]; invocation: { before: { claude: boolean }; after: { claude: boolean } } }>('cloudSync.incomingPreview', { itemId: ids.review });
      assert.equal(update.state, 'update');
      assert.deepEqual(update.files.filter(f => f.status !== 'same').map(f => [f.path, f.status, f.script]), [['SKILL.md', 'changed', false], ['scripts/lint.sh', 'added', true]]);
      assert.deepEqual([update.invocation.before.claude, update.invocation.after.claude], [true, false]);
      await laptop.call('cloudSync.approve', { token: update.token, note: 'Reviewed the new script.', waivedChecks: 'Reviewed the diff.', confirm: true });
      const { preview } = await syncHere(laptop, [ids.review]);
      assert.deepEqual(preview.skipped.map(s => s.reason), ['Edited outside Kiln: left as it is.']);
      assert.equal(fs.readFileSync(path.join(installed(laptop, 'careful-review'), 'SKILL.md'), 'utf8'), editedCopy);
    });

    await step('a withdrawal stands against a publication prepared before it', async () => {
      edit(desk.wb, ids.review, v => { v.content = v.content.replace('twice.', 'twice, slowly.'); });
      approve(desk.wb, ids.review);
      await desk.sync.refresh();
      const prepared = await desk.call<{ token: string }>('cloudSync.publishPreview', { itemId: ids.review });
      const withdraw = await laptop.call<{ token: string }>('cloudSync.withdrawPreview', { itemId: ids.review });
      await laptop.call('cloudSync.withdraw', { token: withdraw.token, confirm: true });
      assert.equal((await desk.call<{ state: string }>('cloudSync.publish', { token: prepared.token, confirm: true })).state, 'candidate');
      await until(() => laptop.row(ids.review).cloud.state === 'withdrawn' && laptop.row(ids.review).cloud.candidates.length === 1, 'the laptop to see the withdrawal and the waiting version');
    });

    await step('signing out forgets waiting publications and refuses everything after', async () => {
      const own = laptop.wb.create({ title: 'Translate docs', kind: 'skill', content: skill('translate-docs', 'Keep the meaning.') });
      approve(laptop.wb, own.id);
      await laptop.call('cloudSync.follow', { itemId: own.id, follow: true });
      await laptop.service.signOut();
      await until(() => laptop.sync.view().status === 'off', 'the laptop’s sync to stop');
      const store = fs.readdirSync(path.join(laptop.root, 'private', 'cloud')).find(f => /^sync-[a-f0-9]{32}-[a-f0-9]{16}\.json$/.test(f))!;
      const kept = JSON.parse(fs.readFileSync(path.join(laptop.root, 'private', 'cloud', store), 'utf8')) as { libraries: Record<string, { queue: unknown[]; follow: object }> };
      assert.ok(Object.values(kept.libraries).every(l => l.queue.length === 0 && Object.keys(l.follow).length === 0));
      assert.equal(await code(laptop.call('cloudSync.publishPreview', { itemId: own.id })), 'NOT_CONNECTED');
      const digest = createHash('sha256').update(fs.readFileSync(path.join(installed(laptop, 'careful-review'), 'SKILL.md'))).digest('hex');
      assert.equal(digest, createHash('sha256').update(editedCopy).digest('hex'), 'installed copies stay as they are');
    });
  } finally {
    await desk.close().catch(() => {}); await laptop.close().catch(() => {});
    await cloud.close();
  }
});
