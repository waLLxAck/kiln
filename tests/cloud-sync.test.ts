/**
 * Manual skill sync (packages/cloud/sync.ts, docs/KILN_CLOUD_SYNC.md) between two desktops on the real Convex functions
 * (convex-test). Each desktop is what the Electron main process runs: the real CloudService (enrolled through the account site,
 * mutually trusted), the real library worker (Workbench + Router, with cloudLocal.* behind it), its own library, home folder and
 * private folders, and CloudSync on top with the same dependencies main.ts gives it. Part transfers go to the real HTTP routes
 * with the device's own session token.
 *
 * Billing runs in its free development mode (test billing, no Stripe key): a stand-in for a paying account.
 */
process.env.KILN_BILLING_FREE_DEVELOPMENT = '1';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { convexTest } from 'convex-test';
import schema from '../convex/schema';
import { asToken, backend as configure, call as convex, type Backend } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { add, admit, CONFIG, digest, machine, until, type Machine } from './cloud-machines';
import { Sharing } from '../apps/desktop/sharing';
import type { CloudConfig } from '../packages/cloud/origins.mjs';
import { CloudSync, type SyncView } from '../packages/cloud/sync';
import { ReleaseError, type ReleaseHttp } from '../packages/cloud/releases';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import type { LocalInventory } from '../packages/cloud/schemas';
import { initialiseRepository } from '../packages/git/standard';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Every module in convex/, found on disk, so functions added by other work are there too. */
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
const syncBackend = (): Backend => { configure(); return convexTest(schema, modules()); };
const nothingShared = (): LocalInventory => ({ scope: digest('1'), library: null, locations: [], copies: [], skills: [] });
const skill = (name: string, body: string, extra = '') => `---\nname: ${name}\ndescription: Does ${name} with clear evidence.\n${extra}---\n\n# Procedure\n${body}\n`;
const b64 = (text: string) => Buffer.from(text).toString('base64');
const code = async (promise: Promise<unknown>) => { try { await promise; } catch (error) { return (error as { code?: string }).code ?? (error as Error).message; } return 'no error'; };

// ---------------------------------------------------------------------------------------------------------------------------
// A desktop: Cloud service, library worker and CloudSync, as main.ts wires them

type Desktop = {
  label: string; root: string; home: string; library: string; wb: Workbench; router: Router; m: Machine; sync: CloudSync;
  exportTo: string | null; events: string[]; transfers: number;
  /** The account's entitlement as billing reports it: read-only while a lapsed subscription's export window is open. */
  readOnly: boolean;
  call<T = unknown>(method: string, args?: unknown): Promise<T>;
  view(): SyncView; row(itemId: string): SyncView['rows'][number];
  restart(): void; close(): void;
};
function desktop(t: Backend, cloud: TestCloud, label: string, fill?: (wb: Workbench) => void, config: CloudConfig = CONFIG): Desktop {
  const root = fs.mkdtempSync(path.join(process.env.KILN_TEST_TMP ?? os.tmpdir(), `kiln-sync-${label}-`));
  const home = path.join(root, 'home'), library = path.join(root, 'library');
  fs.mkdirSync(home, { recursive: true });
  const wb = new Workbench(library, path.join(root, 'private', 'kiln'));
  wb.enroll({ name: 'Codex', root: home, provider: 'codex', scope: 'personal', profile: 'Personal' });
  fill?.(wb);
  const router = new Router(wb, { composer: null });
  const d: Desktop = {
    label, root, home, library, wb, router, m: undefined as never, sync: undefined as never, exportTo: null, events: [], transfers: 0, readOnly: false,
    call: (method, args = {}) => d.sync.call(method, args) as never,
    view: () => d.sync.view(), row: itemId => { const row = d.sync.view().rows.find(r => r.itemId === itemId); assert.ok(row, `${label} lists ${itemId}`); return row; },
    restart() { d.sync.close(); d.m = d.m.restart(); d.sync = make(); d.m.service.start(); },
    close() { d.sync.close(); void d.m.service.close(); wb.close(); },
  };
  const http = (_site: string, token: () => Promise<string | null>): ReleaseHttp => async request => {
    assert.equal(_site, config.httpUrl ?? 'https://kiln-test.convex.site');
    if (!d.m.transport()?.online) throw new Error('fetch failed: network unreachable');
    const bearer = await token();
    if (!bearer) throw new ReleaseError('UNAUTHENTICATED', 'No session.');
    d.transfers++;
    return (await asToken(t, bearer)).fetch(`${request.path}?${new URLSearchParams(request.query)}`, { method: request.method, ...(request.body ? { body: request.body as unknown as BodyInit } : {}) });
  };
  const make = () => new CloudSync({
    rpc: async (method, args) => router.call(method, args),
    cloud: { state: () => d.m.service.state(), ownerSession: () => d.m.service.ownerSession(), libraryAccess: () => d.m.service.libraryAccess() },
    folder: d.m.folder, library: () => wb.canonical, http,
    saveExport: async () => d.exportTo,
    entitlement: () => d.readOnly ? 'readOnly' : 'active',
    log: (event, fields) => { d.events.push(fields ? `${event} ${JSON.stringify(fields)}` : event); },
  });
  d.m = machine(cloud, nothingShared(), { config, folder: path.join(root, 'private', 'cloud'), onChange: () => d.sync?.cloudChanged() });
  fs.mkdirSync(d.m.folder, { recursive: true });
  d.sync = make();
  return d;
}
/** Two trusted desktops of one account: the desk with a library of approved skills, the laptop with an empty library. */
async function pair(t: Backend, cloud: TestCloud, fill: (wb: Workbench) => void, config: CloudConfig = CONFIG) {
  const desk = desktop(t, cloud, 'desk', fill, config), laptop = desktop(t, cloud, 'laptop', undefined, config);
  await add(cloud, t, desk.m, 'Desk', 'user_ada');
  await add(cloud, t, laptop.m, 'Laptop', 'user_ada');
  await admit(cloud, desk.m, laptop.m);
  return { desk, laptop };
}
const approve = (wb: Workbench, id: string) => wb.approve({ id, revision: wb.getItem(id).revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
function edit(wb: Workbench, id: string, change: (value: { content: string; files: Record<string, string>; title: string }) => void) {
  const r = wb.getRevision(id);
  const value = { title: r.title, kind: r.kind, description: r.description, tags: r.tags, collection: r.collection, source: r.source, licence: r.licence, content: r.content, files: { ...r.files } };
  change(value);
  return wb.update({ id, expect: wb.getItem(id).revision, value });
}
/** Publishes the approved revision as the Publish dialog does: preview, then publish with the preview's token. */
async function publish(d: Desktop, itemId: string, options: { follow?: boolean; replaceWithdrawn?: boolean } = {}) {
  const preview = await d.call<{ token: string; ready: boolean; blocked: string[] }>('cloudSync.publishPreview', { itemId });
  assert.equal(preview.ready, true, `${d.label} can publish: ${preview.blocked.join('; ')}`);
  return d.call<{ state: string; reason: string }>('cloudSync.publish', { token: preview.token, confirm: true, ...options });
}
async function review(d: Desktop, itemId: string, releaseId?: string) {
  return d.call<{ token: string; state: string; ready: boolean; blocked: { code: string }[]; files: { path: string; status: string; script: boolean; before: string | null; after: string | null }[]; invocation: { before: { claude: boolean } | null; after: { claude: boolean } } }>('cloudSync.incomingPreview', { itemId, ...(releaseId ? { releaseId } : {}) });
}
async function syncHere(d: Desktop, itemIds?: string[]) {
  const preview = await d.call<{ token: string | null; installs: { itemId: string; location: string }[]; skipped: { itemId: string; location: string | null; reason: string }[] }>('cloudSync.syncPreview', itemIds ? { itemIds } : {});
  const applied = preview.token ? await d.call<{ results: { itemId: string; state: string; reason: string; receiptId?: string }[] }>('cloudSync.syncApply', { token: preview.token, confirm: true }) : { results: [] };
  return { preview, results: applied.results };
}
const installed = (d: Desktop, name: string) => path.join(d.home, '.agents', 'skills', name);

// ---------------------------------------------------------------------------------------------------------------------------

test('manual sync between two desktops: publish, sleep, discover on an empty library, review, approve, install, verify, undo, and nothing is echoed', { timeout: 120_000 }, async t => {
  const backend = syncBackend(), cloud = new TestCloud(backend), ids: Record<string, string> = {}, step = stepper();
  const { desk, laptop } = await pair(backend, cloud, wb => {
    const review = wb.create({ title: 'Careful review', kind: 'skill', content: skill('careful-review', 'Read every changed line.'), files: { 'scripts/check.sh': b64('#!/bin/sh\necho checking\n') } });
    approve(wb, review.id); ids.review = review.id;
    const deploy = wb.create({ title: 'Safe deploy', kind: 'skill', content: skill('safe-deploy', 'Deploy behind a flag.') });
    approve(wb, deploy.id); ids.deploy = deploy.id;
    ids.draft = wb.create({ title: 'Only a draft', kind: 'skill', content: skill('only-a-draft', 'Not approved.') }).id;
  });
  try {
    await step(t, 'the desk lists its library beside an empty account library, and can publish only approved skills', async () => {
      await desk.sync.refresh();
      const view = desk.view();
      assert.equal(view.status, 'ready', view.reason);
      assert.deepEqual(view.rows.map(r => [r.title, r.relation]), [['Careful review', 'local-only'], ['Only a draft', 'local-only'], ['Safe deploy', 'local-only']]);
      assert.equal(desk.row(ids.review).can.publish, null);
      assert.match(desk.row(ids.draft).can.publish ?? '', /Approve a revision/);
      assert.equal(await code(desk.call('cloudSync.publishPreview', { itemId: ids.draft })), 'APPROVAL_REQUIRED');
    });

    await step(t, 'publishing: a preview of files, sizes, scripts and invocation, then exactly that revision, encrypted', async () => {
      const preview = await desk.call<{ token: string; files: { path: string; size: number; script: boolean }[]; fileCount: number; totalBytes: number; invocation: { claude: boolean; codex: boolean }; findings: unknown[] }>('cloudSync.publishPreview', { itemId: ids.review });
      assert.deepEqual(preview.files.map(f => [f.path, f.script]), [['SKILL.md', false], ['scripts/check.sh', true]]);
      assert.equal(preview.fileCount, 2);
      assert.equal(preview.totalBytes, preview.files.reduce((n, f) => n + f.size, 0));
      assert.deepEqual([preview.invocation.claude, preview.invocation.codex], [true, true]);
      assert.deepEqual(preview.findings, []);
      assert.notEqual(await code(desk.call('cloudSync.publish', { token: preview.token })), 'no error', 'a publish needs confirm');
      const result = await desk.call<{ state: string }>('cloudSync.publish', { token: preview.token, confirm: true });
      assert.equal(result.state, 'current');
      assert.equal(await code(desk.call('cloudSync.publish', { token: preview.token, confirm: true })), 'PREVIEW_STALE', 'a preview publishes once');
      assert.equal((await publish(desk, ids.deploy)).state, 'current');
      assert.deepEqual([desk.row(ids.review).relation, desk.row(ids.deploy).relation], ['same', 'same']);
      await desk.sync.refresh();
      assert.equal(cloud.calls.filter(c => c.name === 'releases:begin').length, 2, 'one upload per publication');
      // Nothing readable reached the server: no names, titles, content or the library's identity.
      const stored = JSON.stringify(await backend.run(async ctx => Promise.all(['releases', 'releaseHeads', 'releaseFeeds'].map(table => ctx.db.query(table as never).collect()))));
      for (const plain of ['careful-review', 'Careful review', 'Read every changed line', 'checking', 'Safe deploy', desk.view().library.identity!]) assert.equal(stored.includes(plain), false, `${plain} is not stored in the clear`);
    });

    await step(t, 'the desk sleeps; the laptop, whose library is empty, finds the account library by itself and joins it', async () => {
      const identity = desk.view().library.identity;
      desk.sync.close(); await desk.m.service.close();
      await laptop.sync.refresh();
      const view = laptop.view();
      assert.equal(view.status, 'ready', view.reason);
      assert.equal(view.library.identity, null);
      assert.deepEqual(view.rows, []);
      assert.equal(view.library.adoptable.length, 1);
      assert.equal(view.library.adoptable[0].items, 2);
      assert.equal(await code(laptop.call('cloudSync.adopt', { library: 'f'.repeat(32), confirm: true })), 'NOT_FOUND', 'only a library it verified itself');
      const joined = await laptop.call<SyncView>('cloudSync.adopt', { library: view.library.adoptable[0].library, confirm: true });
      assert.equal(joined.library.identity, identity);
      assert.notEqual(view.library.adoptable[0].library, identity, 'the window only had a scoped preview handle');
      assert.deepEqual(joined.rows.map(r => [r.title, r.relation, r.local]), [['Careful review', 'account-only', null], ['Safe deploy', 'account-only', null]]);
      assert.equal(await code(laptop.call('cloudSync.adopt', { library: view.library.adoptable[0].library, confirm: true })), 'LIBRARY_MISMATCH', 'a library keeps its identity');
    });

    await step(t, 'reviewing an incoming skill shows every file, scripts and invocation; approving it here neither installs nor publishes it', async () => {
      const incoming = await review(laptop, ids.review);
      assert.equal(incoming.state, 'new');
      assert.deepEqual(incoming.files.map(f => [f.path, f.status, f.script]), [['SKILL.md', 'added', false], ['scripts/check.sh', 'added', true]]);
      assert.match(incoming.files[1].after ?? '', /echo checking/);
      assert.equal(incoming.invocation.after.claude, true);
      assert.equal(await code(laptop.call('cloudSync.approve', { token: incoming.token, note: '', confirm: true })), 'APPROVAL_REASON_REQUIRED');
      assert.equal(await code(laptop.call('cloudSync.approve', { token: incoming.token, note: 'Read both files.', confirm: true })), 'CHECKS_REQUIRED', 'the usual review rules: passing tests or a stated waiver');
      await laptop.call('cloudSync.approve', { token: incoming.token, note: 'Read both files.', waivedChecks: 'Reviewed the files; no tests on this machine.', confirm: true });
      assert.equal(await code(laptop.call('cloudSync.approve', { token: incoming.token, note: 'Again.', waivedChecks: 'x', confirm: true })), 'PREVIEW_STALE', 'a review approves once');
      const row = laptop.row(ids.review);
      assert.equal(row.relation, 'same');
      assert.equal(row.local?.approved, laptop.wb.getItem(ids.review).revision);
      assert.equal(row.local?.heldFromGitHub, true, 'a received approval waits for an explicit Publish to GitHub');
      assert.deepEqual(row.copies, [], 'approving installs nothing');
      assert.equal(fs.existsSync(installed(laptop, 'careful-review')), false);
      assert.match(row.can.publish ?? '', /came from Kiln Cloud/, 'no echo: a received revision is never published back');
      // Opting in to publishing approvals queues nothing for a received revision either.
      await laptop.call('cloudSync.follow', { itemId: ids.review, follow: true });
      await laptop.sync.refresh();
      assert.deepEqual(laptop.view().queue, []);
      await laptop.call('cloudSync.follow', { itemId: ids.review, follow: false });
    });

    await step(t, 'Sync here installs exactly the current revision where wanted, reads it back, and Undo removes it', async () => {
      assert.deepEqual((await syncHere(laptop, [ids.review])).preview.skipped.map(s => s.reason), ['Choose where to install it.']);
      await laptop.call('cloudSync.wanted', { itemId: ids.review, locations: ['agents'] });
      const { preview, results } = await syncHere(laptop);
      assert.deepEqual(preview.installs.map(i => [i.itemId, i.location]), [[ids.review, 'agents']]);
      assert.ok(preview.skipped.some(s => s.itemId === ids.deploy && /Review it first/.test(s.reason)), 'an unreviewed skill is skipped with a reason');
      assert.deepEqual(results.map(r => r.state), ['installed']);
      assert.equal(fs.readFileSync(path.join(installed(laptop, 'careful-review'), 'scripts', 'check.sh'), 'utf8'), '#!/bin/sh\necho checking\n');
      assert.equal(laptop.row(ids.review).copies[0].state, 'installed');
      assert.equal((await laptop.call<{ state: string }>('cloudSync.verify', { receiptId: results[0].receiptId })).state, 'verified');
      assert.deepEqual((await syncHere(laptop, [ids.review])).preview.skipped.map(s => s.reason), ['Up to date.']);
      await laptop.call('cloudSync.rollback', { receiptId: results[0].receiptId, confirm: true });
      assert.equal(fs.existsSync(installed(laptop, 'careful-review')), false, 'undone');
      assert.deepEqual(laptop.row(ids.review).copies, []);
      assert.deepEqual((await syncHere(laptop)).results.map(r => r.state), ['installed'], 'and installed again');
    });

    await step(t, 'a draft kept here and a copy edited outside Kiln are never replaced by what another machine publishes', async () => {
      // The laptop keeps Safe deploy as a draft and edits that draft; it edits its installed Careful review outside Kiln.
      const incoming = await review(laptop, ids.deploy);
      await laptop.call('cloudSync.keepDraft', { token: incoming.token, confirm: true });
      edit(laptop.wb, ids.deploy, v => { v.content = v.content.replace('Deploy behind a flag.', 'Deploy behind a flag, on the laptop.'); });
      const laptopDraft = laptop.wb.getItem(ids.deploy).revision;
      const copy = path.join(installed(laptop, 'careful-review'), 'SKILL.md');
      fs.appendFileSync(copy, 'A note added on the laptop.\n');
      const editedCopy = fs.readFileSync(copy, 'utf8');

      // The desk wakes and publishes new versions of both: Careful review with an invocation change and a new script.
      desk.restart();
      await until(cloud, () => desk.m.service.state().status === 'connected' && (desk.m.service.state() as { ready: boolean }).ready, 'the desk to reconnect');
      edit(desk.wb, ids.review, v => { v.content = skill('careful-review', 'Read every changed line twice.', 'disable-model-invocation: true\n'); v.files['scripts/lint.sh'] = b64('#!/bin/sh\necho lint\n'); });
      approve(desk.wb, ids.review);
      edit(desk.wb, ids.deploy, v => { v.content = v.content.replace('Deploy behind a flag.', 'Deploy behind a flag, then watch.'); });
      approve(desk.wb, ids.deploy);
      await desk.sync.refresh();
      assert.equal((await publish(desk, ids.review)).state, 'current');
      assert.equal((await publish(desk, ids.deploy)).state, 'current');

      await until(cloud, async () => { await laptop.sync.refresh(); return laptop.row(ids.review).relation === 'cloud-newer'; }, 'the laptop to see the new version');
      const deploy = await review(laptop, ids.deploy);
      assert.equal(deploy.state, 'draft-conflict');
      assert.equal(deploy.ready, false);
      assert.deepEqual(deploy.blocked.map(b => b.code), ['LOCAL_DRAFT_CONFLICT']);
      assert.equal(await code(laptop.call('cloudSync.keepDraft', { token: deploy.token, confirm: true })), 'LOCAL_DRAFT_CONFLICT');
      assert.equal(laptop.wb.getItem(ids.deploy).revision, laptopDraft, 'the laptop’s draft is untouched');

      const update = await review(laptop, ids.review);
      assert.equal(update.state, 'update');
      const changed = Object.fromEntries(update.files.map(f => [f.path, f]));
      assert.equal(changed['SKILL.md'].status, 'changed');
      assert.match(changed['SKILL.md'].before ?? '', /Read every changed line\./);
      assert.match(changed['SKILL.md'].after ?? '', /twice/);
      assert.deepEqual([changed['scripts/lint.sh'].status, changed['scripts/lint.sh'].script], ['added', true]);
      assert.deepEqual([update.invocation.before?.claude, update.invocation.after.claude], [true, false], 'the invocation change is shown');
      await laptop.call('cloudSync.approve', { token: update.token, note: 'Reviewed the new script.', waivedChecks: 'Reviewed the diff.', confirm: true });
      const { preview } = await syncHere(laptop, [ids.review]);
      assert.deepEqual(preview.installs, []);
      assert.deepEqual(preview.skipped.map(s => s.reason), ['Edited outside Kiln: left as it is.']);
      assert.equal(fs.readFileSync(copy, 'utf8'), editedCopy, 'the edited copy is untouched');
    });

    await step(t, 'export: the account library to a portable file through the save dialog, also while Kiln Cloud is read-only', async () => {
      laptop.readOnly = true;
      const own = laptop.wb.create({ title: 'Laptop notes', kind: 'skill', content: skill('laptop-notes', 'Write it down.') });
      approve(laptop.wb, own.id);
      await laptop.sync.refresh();
      assert.match(laptop.row(own.id).can.publish ?? '', /read-only/);
      assert.equal(await code(laptop.call('cloudSync.follow', { itemId: own.id, follow: true })), 'READ_ONLY');
      const preview = await laptop.call<{ token: string; skills: number; skipped: string[] }>('cloudSync.exportPreview');
      assert.deepEqual([preview.skills, preview.skipped], [2, []]);
      laptop.exportTo = null;
      assert.deepEqual(await laptop.call('cloudSync.export', { token: preview.token, confirm: true }), { saved: false }, 'cancelled in the dialog: nothing written');
      const again = await laptop.call<{ token: string }>('cloudSync.exportPreview');
      laptop.exportTo = path.join(laptop.root, 'export.kiln.json');
      const saved = await laptop.call<{ saved: boolean; file: string; exported: number }>('cloudSync.export', { token: again.token, confirm: true });
      assert.deepEqual(saved, { saved: true, file: 'export.kiln.json', exported: 2, skipped: 0 });
      const file = fs.readFileSync(laptop.exportTo, 'utf8');
      assert.match(file, /careful-review/);
      for (const privateThing of [laptop.home, laptop.root, 'Read both files.']) assert.equal(file.includes(privateThing), false, `${privateThing} is not exported`);
    });
    laptop.readOnly = false;
  } finally { desk.close(); laptop.close(); }
});

test('a fresh machine can send a guest snapshot and still join its account library', async t => {
  const backend = syncBackend(), cloud = new TestCloud(backend);
  const config = { convexUrl: 'https://api.kiln.test', accountUrl: 'https://site.kiln.test', httpUrl: 'https://site.kiln.test' };
  const { desk, laptop } = await pair(backend, cloud, () => {}, config);
  t.after(() => { desk.close(); laptop.close(); });
  const published = desk.wb.create({ kind: 'skill', title: 'Check changes', content: skill('check-changes', 'Check the diff.') });
  approve(desk.wb, published.id);
  await publish(desk, published.id);
  const local = laptop.wb.create({ kind: 'skill', title: 'Laptop notes', content: skill('laptop-notes', 'Keep notes.'), files: { 'note.txt': b64('Original notes') } });
  approve(laptop.wb, local.id);
  const ref = { itemId: local.id, revision: local.revision };
  let clipboard = '', attempt: 'fail' | 'cancel' | 'send' = 'fail';
  const sharing = new Sharing({
    rpc: async (method, args) => laptop.router.call(method, args), library: () => laptop.wb.canonical,
    config: () => config, owner: () => laptop.m.service.ownerSession(), notesFile: path.join(laptop.root, 'notes.json'),
    clipboard: { readText: () => clipboard, writeText: text => { clipboard = text; } },
    put: site => async request => {
      assert.equal(site, config.httpUrl);
      if (attempt === 'fail') return new Response(null, { status: 403 });
      if (attempt === 'cancel') sharing.libraryChanged();
      return (await asToken(backend, request.token)).fetch(`/shares/part?share=${request.shareId}&index=${request.index}`, { method: 'PUT', body: request.body as unknown as BodyInit });
    },
    guest: (api, site) => ({
      open: args => { assert.deepEqual([api, site], [config.convexUrl, config.httpUrl]); return convex.mutation(backend, 'shares:open', args); },
      requestCode: () => assert.fail('unrestricted link'), verifyCode: () => assert.fail('unrestricted link'),
      part: args => backend.fetch('/shares/part', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args) }),
    }),
  });
  const send = async () => {
    const preview = await sharing.call('share.preview', ref) as { ready: boolean; token: string; cloud: { canShare: boolean } };
    assert.ok(preview.ready && preview.cloud.canShare);
    return sharing.call('share.create', { token: preview.token, lifetimeDays: 7, email: null, confirm: true });
  };
  const identity = () => laptop.router.call('cloudLocal.identity', {});
  await assert.rejects(send(), { code: 'UNAVAILABLE' });
  assert.deepEqual(identity(), { library: null, origin: null });
  attempt = 'cancel';
  await assert.rejects(send(), { code: 'PREVIEW_STALE' });
  assert.deepEqual(identity(), { library: null, origin: null });
  assert.equal(clipboard, '');
  attempt = 'send';
  await send();
  assert.equal(new URL(clipboard).origin, config.accountUrl);
  const link = await sharing.call('share.fromClipboard', {}) as { handle: string };
  const guest = await sharing.call('share.open', { handle: link.handle }) as { title: string; content: string; files: { path: string; preview: string }[] };
  assert.equal(guest.title, local.title);
  assert.equal(guest.content, laptop.wb.getRevision(local.id).content);
  assert.equal(guest.files.find(f => f.path === 'note.txt')?.preview, 'Original notes');
  assert.deepEqual(identity(), { library: null, origin: null });
  await laptop.sync.refresh();
  const [choice] = laptop.view().library.adoptable;
  assert.deepEqual(choice.examples, ['Check changes']);
  const joined = await laptop.call<SyncView>('cloudSync.adopt', { library: choice.library, confirm: true });
  assert.equal(joined.library.identity, desk.view().library.identity);
  assert.equal(laptop.row(local.id).relation, 'local-only');
  assert.equal(laptop.row(published.id).relation, 'account-only');
  const configFile = path.join(laptop.wb.canonical, 'workbench.json'), before = fs.readFileSync(configFile);
  await send();
  assert.deepEqual(fs.readFileSync(configFile), before, 'sending from a joined library preserves its identity');
});

test('races: a withdrawal is never undone by a stale publication, previews expire with the item, offline publications wait, and signing out forgets them', { timeout: 120_000 }, async t => {
  const backend = syncBackend(), cloud = new TestCloud(backend), ids: Record<string, string> = {}, step = stepper();
  const { desk, laptop } = await pair(backend, cloud, wb => {
    const review = wb.create({ title: 'Careful review', kind: 'skill', content: skill('careful-review', 'Read every changed line.') });
    approve(wb, review.id); ids.review = review.id;
  });
  try {
    await desk.sync.refresh();
    await publish(desk, ids.review);
    await laptop.sync.refresh();
    await laptop.call('cloudSync.adopt', { library: laptop.view().library.adoptable[0].library, confirm: true });

    await step(t, 'withdrawal: a stale withdraw preview is refused; a publication prepared before the withdrawal waits as a candidate', async () => {
      // The laptop opens Withdraw; the desk publishes a new version first: the laptop's preview no longer counts.
      const stale = await laptop.call<{ token: string }>('cloudSync.withdrawPreview', { itemId: ids.review });
      edit(desk.wb, ids.review, v => { v.content = v.content.replace('line.', 'line, slowly.'); });
      approve(desk.wb, ids.review);
      await desk.sync.refresh();
      assert.equal((await publish(desk, ids.review)).state, 'current');
      assert.equal(await code(laptop.call('cloudSync.withdraw', { token: stale.token, confirm: true })), 'PREVIEW_STALE');

      // The desk prepares another publication; the laptop withdraws before the desk confirms it.
      edit(desk.wb, ids.review, v => { v.content = v.content.replace('slowly.', 'slowly and twice.'); });
      approve(desk.wb, ids.review);
      await desk.sync.refresh();
      const prepared = await desk.call<{ token: string; head: { withdrawn: boolean } }>('cloudSync.publishPreview', { itemId: ids.review });
      assert.equal(prepared.head.withdrawn, false);
      const fresh = await laptop.call<{ token: string }>('cloudSync.withdrawPreview', { itemId: ids.review });
      await laptop.call('cloudSync.withdraw', { token: fresh.token, confirm: true });
      await laptop.sync.refresh();
      assert.equal(laptop.row(ids.review).relation, 'withdrawn');
      const late = await desk.call<{ state: string }>('cloudSync.publish', { token: prepared.token, confirm: true });
      assert.equal(late.state, 'candidate', 'the withdrawal stands: the late publication waits for a choice');
      await laptop.sync.refresh();
      const row = laptop.row(ids.review);
      assert.deepEqual([row.cloud.state, row.cloud.candidates.length, row.relation], ['withdrawn', 1, 'withdrawn']);
      assert.match((await syncHere(laptop)).preview.skipped[0].reason, /Withdrawn/);

      // Replacing a withdrawal takes an explicit choice: a new publication confirmed as replacing it, or choosing a version.
      edit(desk.wb, ids.review, v => { v.content = v.content.replace('twice.', 'twice, really.'); });
      approve(desk.wb, ids.review);
      await desk.sync.refresh();
      const replacing = await desk.call<{ token: string; head: { withdrawn: boolean } }>('cloudSync.publishPreview', { itemId: ids.review });
      assert.equal(replacing.head.withdrawn, true);
      assert.equal(await code(desk.call('cloudSync.publish', { token: replacing.token, confirm: true })), 'WITHDRAWN');
      const choose = await laptop.call<{ token: string; options: { releaseId: string; tip: boolean; readable: boolean }[] }>('cloudSync.choosePreview', { itemId: ids.review });
      const candidate = choose.options.find(o => !o.tip)!;
      await laptop.call('cloudSync.choose', { token: choose.token, choose: candidate.releaseId, confirm: true });
      await laptop.sync.refresh();
      assert.deepEqual([laptop.row(ids.review).cloud.state, laptop.row(ids.review).cloud.current?.releaseId], ['current', candidate.releaseId]);
      const history = await laptop.call<{ history: { releaseId: string; readable: boolean }[] }>('cloudSync.history', { itemId: ids.review });
      assert.ok(history.history.length >= 2 && history.history.every(h => h.readable), 'earlier versions are listed and readable');
    });

    await step(t, 'disconnect and reconnect: a publication confirmed offline waits, then publishes once when Kiln Cloud is back', async () => {
      const own = laptop.wb.create({ title: 'Translate docs', kind: 'skill', content: skill('translate-docs', 'Keep the meaning.') });
      approve(laptop.wb, own.id);
      await laptop.sync.refresh();
      const preview = await laptop.call<{ token: string }>('cloudSync.publishPreview', { itemId: own.id });
      await laptop.m.transport()!.setOnline(false);
      const offline = await laptop.call<{ state: string }>('cloudSync.publish', { token: preview.token, confirm: true });
      assert.equal(offline.state, 'waiting');
      assert.deepEqual(laptop.view().queue.map(q => [q.itemId, q.state]), [[own.id, 'waiting']]);
      await laptop.m.transport()!.setOnline(true);
      await until(cloud, async () => { await laptop.sync.refresh(); return laptop.view().queue.length === 0 && laptop.row(own.id).relation === 'same'; }, 'the waiting publication to go out');
      const releases = await backend.run(async ctx => (await ctx.db.query('releases' as never).collect()).length);
      await laptop.sync.refresh();
      assert.equal(await backend.run(async ctx => (await ctx.db.query('releases' as never).collect()).length), releases, 'published once');
    });

    await step(t, 'previews belong to one library and account: switching libraries or signing out invalidates them and forgets waiting publications', async () => {
      const own = laptop.wb.create({ title: 'Offline only', kind: 'skill', content: skill('offline-only', 'Wait.') });
      approve(laptop.wb, own.id);
      await laptop.sync.refresh();
      const review = await laptop.call<{ token: string }>('cloudSync.publishPreview', { itemId: own.id });
      laptop.sync.libraryChanged();
      assert.equal(await code(laptop.call('cloudSync.publish', { token: review.token, confirm: true })), 'PREVIEW_STALE', 'a token from before a library switch');
      await laptop.call('cloudSync.follow', { itemId: own.id, follow: true });
      const preview = await laptop.call<{ token: string }>('cloudSync.publishPreview', { itemId: own.id });
      await laptop.m.transport()!.setOnline(false);
      assert.equal((await laptop.call<{ state: string }>('cloudSync.publish', { token: preview.token, confirm: true })).state, 'waiting');
      const store = fs.readdirSync(laptop.m.folder).find(f => /^sync-[a-f0-9]{32}-[a-f0-9]{16}\.json$/.test(f))!;
      assert.match(fs.readFileSync(path.join(laptop.m.folder, store), 'utf8'), new RegExp(own.id), 'waiting publications are kept privately');
      // Windows inherits the profile directory's ACL and does not expose POSIX permission bits.
      if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(laptop.m.folder, store)).mode & 0o077, 0, 'readable by this user only');
      const pending = await laptop.call<{ token: string }>('cloudSync.withdrawPreview', { itemId: ids.review }).catch(() => null);
      await laptop.m.service.signOut();
      assert.equal(laptop.view().status, 'off');
      const kept = JSON.parse(fs.readFileSync(path.join(laptop.m.folder, store), 'utf8'));
      assert.deepEqual(Object.values(kept.libraries as Record<string, { queue: unknown[]; follow: object }>).map(l => [l.queue.length, Object.keys(l.follow).length]), [[0, 0]], 'signing out forgets waiting publications and opt-ins');
      if (pending) assert.equal(await code(laptop.call('cloudSync.withdraw', { token: pending.token, confirm: true })), 'NOT_CONNECTED');
      assert.equal(await code(laptop.call('cloudSync.publishPreview', { itemId: own.id })), 'NOT_CONNECTED');
    });
  } finally { desk.close(); laptop.close(); }
});

test('a skill received from Kiln Cloud and approved in a GitHub library reaches GitHub only through Publish to GitHub', async () => {
  const root = fs.mkdtempSync(path.join(process.env.KILN_TEST_TMP ?? os.tmpdir(), 'kiln-sync-github-'));
  // Another machine's library freezes a bundle exactly as publishing does.
  const source = new Workbench(path.join(root, 'source'), path.join(root, 'source-private')), sourceRouter = new Router(source, { composer: null });
  // This machine's library is on "GitHub": a bare repository next to it, so pushes are real but local.
  const created = initialiseRepository({ parent: root, name: 'library' }); assert.ok(created.committed, created.message);
  const origin = path.join(root, 'origin.git'); execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', origin]);
  execFileSync('git', ['-C', created.root, 'remote', 'add', 'origin', origin]);
  const wb = new Workbench(created.root, path.join(root, 'private')), router = new Router(wb, { composer: null });
  const onGitHub = () => { try { return execFileSync('git', ['-C', origin, 'ls-tree', '-r', '--name-only', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
  try {
    assert.equal(wb.repositoryState().ready, true);
    const item = source.create({ title: 'Careful review', kind: 'skill', content: skill('careful-review', 'Read every changed line.') });
    approve(source, item.id);
    const preview = sourceRouter.call('cloudLocal.previewFreeze', { itemId: item.id, revision: item.revision }) as { digest: string };
    const { bundle } = sourceRouter.call('cloudLocal.freeze', { itemId: item.id, revision: item.revision, expect: preview.digest, acknowledgeFindings: false, confirm: true }) as { bundle: unknown };

    const { stageId } = router.call('cloudLocal.stage', { bundle, releaseId: null }) as { stageId: string };
    const incoming = router.call('cloudLocal.previewIncoming', { stageId }) as { digest: string };
    router.call('cloudLocal.keepDraft', { stageId, expect: incoming.digest, confirm: true });
    router.call('cloudLocal.approve', { itemId: item.id, revision: item.revision, reviewer: 'Local user', note: 'Reviewed', waivedChecks: 'Reviewed the files.', confirm: true });
    // Turning model invocation off makes a new revision that carries the approval: held as well.
    const flipped = router.call('skills.invocation', { itemId: item.id, model: false }) as { revision: string; approval: string };
    assert.equal(flipped.approval, 'carried');
    await router.publisher.idle();
    assert.deepEqual(router.publisher.list(), [], 'no commit or push was queued');
    assert.equal(onGitHub().includes(item.id), false, 'not on GitHub');
    assert.deepEqual((router.call('approvals.githubHeld') as { itemId: string; revision: string }[]).map(h => [h.itemId, h.revision]).sort(), [[item.id, item.revision], [item.id, flipped.revision]].sort());

    assert.throws(() => router.call('approvals.publishGitHub', { itemId: item.id, revision: flipped.revision }), 'the choice must be confirmed');
    router.call('approvals.publishGitHub', { itemId: item.id, revision: flipped.revision, confirm: true });
    await router.publisher.idle();
    const [job] = router.publisher.list();
    assert.equal(job.status, 'done', job.error);
    assert.ok(onGitHub().includes(item.id), 'on GitHub after the explicit choice');
    assert.deepEqual((router.call('approvals.githubHeld') as { revision: string }[]).map(h => h.revision), [item.revision], 'only the published revision is released');
  } finally { source.close(); wb.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

/** Sequential steps of one story: once one fails, the later ones are skipped instead of failing for the same reason. */
function stepper() {
  let broken = '';
  return (t: TestContext, name: string, fn: () => Promise<void>) => t.test(name, broken ? { skip: `an earlier step failed (${broken})` } : {}, async () => { try { await fn(); } catch (error) { broken = name; throw error; } });
}
