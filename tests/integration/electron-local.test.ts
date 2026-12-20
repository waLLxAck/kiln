/** Linux only. Run via run-electron-local.sh so even a test failure cannot reach the user's desktop or network. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import { ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import type { AccessView } from '../../packages/cloud/access';
import type { GuidePreview, GuideState } from '../../packages/cloud/guided-contract';
import type { PreferencesPreview, PreferencesView } from '../../packages/cloud/preferences';
import type { SyncView } from '../../packages/cloud/sync';
import type { CloudPreview, CloudState } from '../../packages/cloud/view';
import { Workbench } from '../../packages/domain/workbench';
import type { Item, ItemDetail, Snapshot } from '../../packages/protocol/schema';
import { buildEnv, buildFixture } from '../build-fixture';
import type { Preview, Results } from '../cloud-sync-desk';
import { ghCalls, offlineEnv } from '../desktop/offline';
import { startLocalCloud, type LocalCloud } from './cloud-local-backend';

const account = 'http://127.0.0.1:5175';
const content = '---\nname: careful-review\ndescription: Review a change for correctness and clear evidence.\n---\n\n# Procedure\nCheck the diff — every line.\n';
const wait = { timeout: 30_000 };
const check = expect.configure(wait);

function build() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-'));
  const cwd = buildFixture(root, ['vite.config.ts', 'assets']);
  const options = { cwd, env: buildEnv(root), stdio: 'pipe' as const };
  execFileSync(process.execPath, ['scripts/build.mjs'], options);
  execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--configLoader', 'runner'], options);
  return cwd;
}

/** Seed only the local-library choice and a real personal target. Relaunch the same profiles without reseeding. */
class Desktop {
  private readonly env;
  private readonly root;
  readonly home;
  app!: ElectronApplication;
  page!: Page;

  constructor(readonly label: string, private cwd: string, cloud: LocalCloud) {
    this.root = path.join(cloud.root, label);
    this.home = path.join(this.root, 'home');
    this.env = offlineEnv(this.root, path.join(this.root, 'library'), {
      HOME: this.home, KILN_CLOUD_CONVEX_URL: cloud.url, KILN_CLOUD_ACCOUNT_URL: account,
    });
    const wb = new Workbench(this.env.KILN_LIBRARY, this.env.KILN_LOCAL);
    try {
      wb.useLocally();
      wb.enroll({ name: 'Codex', root: this.home, provider: 'codex', scope: 'personal', profile: 'Personal' });
    } finally { wb.close(); }
  }

  async launch() {
    // Playwright's default loader appends --password-store=basic. Launch the installed binary directly.
    this.app = await electron.launch({
      executablePath: createRequire(import.meta.url)('electron'), args: ['--password-store=gnome-libsecret', '.'],
      cwd: this.cwd, env: this.env, ...wait,
    });
    const storage = await this.app.evaluate(({ safeStorage }) => ({
      backend: safeStorage.getSelectedStorageBackend(), available: safeStorage.isEncryptionAvailable(),
    }));
    assert.deepEqual(storage, { backend: 'gnome_libsecret', available: true }, 'requires an unlocked GNOME Secret Service');
    this.page = await this.app.firstWindow(wait);
    this.page.setDefaultTimeout(wait.timeout);
    await check(this.page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  }

  async close() {
    if (this.app?.process().exitCode === null) await this.app.close();
    assert.deepEqual(ghCalls(this.root), []);
  }

  call<T = unknown>(method: string, args: unknown = {}) {
    return this.page.evaluate(({ method, args }) => window.kiln.call<T>(method, args), { method, args });
  }
  state() { return this.call<CloudState>('cloud.state'); }
  guide() { return this.call<GuideState>('cloudGuide.state'); }
  snapshot() { return this.call<Snapshot>('snapshot'); }
  async ready(keyId: string) {
    await check.poll(async () => {
      const state = await this.state();
      return state.status === 'connected' && state.ready && state.online ? state.keyId : state.status;
    }, { message: this.label + ' reconnects with its original fingerprint and library key' }).toBe(keyId);
  }
  click(name: string) { return this.page.getByRole('button', { name, exact: true }).click(); }
}

async function enroll(d: Desktop, cloud: LocalCloud, subject: string) {
  await d.launch();
  assert.equal((await d.state()).status, 'signedOut');
  // Only intercept the OS browser handoff. The app creates the request and Convex verifies the issuer and the code.
  const handoff = await d.app.evaluateHandle(({ shell }) => {
    const opened = { url: '' };
    shell.openExternal = async url => { opened.url = url; };
    return opened;
  });
  await d.click('Machines');
  await d.page.getByRole('button', { name: /Add this machine to Kiln Cloud/ }).click();
  await d.page.getByRole('textbox', { name: /Name this machine/ }).fill(d.label);
  await d.click('Continue in browser');
  const dialog = d.page.getByRole('dialog', { name: 'Approve this machine in your browser' });
  await check(dialog).toBeVisible();
  const state = await d.state();
  assert.equal(state.status, 'enrolling');
  assert.ok(state.code);
  await check(dialog).toContainText(state.code);
  await check(dialog).toContainText(state.keyId);
  const url = new URL((await handoff.jsonValue()).url);
  assert.equal(url.origin + url.pathname, account + '/enroll');
  const request = url.searchParams.get('request');
  assert.ok(request);
  const client = new ConvexHttpClient(cloud.url), sessionToken = cloud.clerk.token(subject);
  client.setAuth(sessionToken);
  const approval = await client.action(makeFunctionReference<'action'>('enrollment:approve'), { request, code: state.code, sessionToken });
  assert.equal(approval.ok, true, approval.reason);
  return state.keyId;
}

/** The second machine signs in to the same account: it links by itself, and neither machine asks a native question. */
async function linkLaptop(desk: Desktop, deskKey: string, laptop: Desktop, cloud: LocalCloud, subject: string) {
  const asked = (d: Desktop) => d.app.evaluateHandle(({ dialog }) => {
    const result = { questions: 0 };
    dialog.showMessageBox = async () => { result.questions++; return { response: 0, checkboxChecked: false }; };
    return result;
  });
  const onDesk = await asked(desk);
  const laptopKey = await enroll(laptop, cloud, subject), onLaptop = await asked(laptop);
  assert.notEqual(laptopKey, deskKey);
  await laptop.ready(laptopKey);
  for (const [d, own, peer] of [[desk, deskKey, laptopKey], [laptop, laptopKey, deskKey]] as const) {
    await check.poll(async () => {
      const state = await d.state();
      return state.status === 'connected' ? state.machines.map(m => [m.keyId, m.status]).sort() : state.status;
    }, { message: d.label + ' lists both machines as linked' }).toEqual([[own, 'trusted'], [peer, 'trusted']].sort());
  }
  // The new one can be seen but can't change anything on the machine that was here first.
  const state = await desk.state();
  assert.ok(state.status === 'connected');
  assert.equal(state.machines.find(m => m.keyId === laptopKey)?.access, 'view');
  assert.deepEqual([await onDesk.jsonValue(), await onLaptop.jsonValue()], [{ questions: 0 }, { questions: 0 }]);
  return laptopKey;
}

async function deferGuide(d: Desktop) {
  const dialog = d.page.getByRole('dialog', { name: 'Set up Cloud sync' });
  await check(dialog).toBeVisible();
  assert.equal((await d.guide()).setup, 'offer');
  await dialog.getByRole('button', { name: 'Later', exact: true }).click();
  await check(dialog).toBeHidden();
  await check.poll(async () => (await d.guide()).setup).toBe('later');
}

/** A first manual publication or join gives the same local library an identity. Neither opts back into setup. */
async function stillDeferred(d: Desktop) {
  await check.poll(async () => (await d.guide()).setup).not.toBe('unavailable');
  assert.equal((await d.guide()).setup, 'later', d.label + ' remembers Later after getting its first library identity');
  await check(d.page.getByRole('dialog', { name: 'Set up Cloud sync' })).toBeHidden();
}

async function approvedSkill(desk: Desktop) {
  const item = await desk.call<Item>('items.create', { title: 'Careful review', kind: 'skill', content });
  await desk.call('approvals.approve', { id: item.id, revision: item.revision, reviewer: 'Desk', scope: 'test', note: 'Reviewed', waivedChecks: 'Fixture' });
  return item;
}

async function publish(desk: Desktop) {
  const item = await approvedSkill(desk);
  const access = await desk.call<AccessView>('cloud.access', { force: true });
  assert.equal(access.status, 'ok');
  assert.equal(access.access.state, 'development');
  await desk.call('cloudSync.refresh');
  const preview = await desk.call<{ ready: boolean; token: string; blocked: string[] }>('cloudSync.publishPreview', { itemId: item.id });
  assert.ok(preview.ready, preview.blocked.join(', '));
  const publication = await desk.call<{ state: string; reason: string }>('cloudSync.publish', { token: preview.token, confirm: true });
  assert.equal(publication.state, 'current', publication.reason);
  return item;
}

async function receive(laptop: Desktop, item: Item) {
  const itemId = item.id, folder = path.join(laptop.home, '.agents', 'skills', 'careful-review');
  const view = await laptop.call<SyncView>('cloudSync.refresh');
  assert.deepEqual(view.library.adoptable.map(a => a.items), [1]);
  const joined = await laptop.call<SyncView>('cloudSync.adopt', { library: view.library.adoptable[0].library, confirm: true });
  assert.deepEqual(joined.rows.map(row => [row.itemId, row.relation]), [[itemId, 'account-only']]);
  const incoming = await laptop.call<{ state: string; revision: string; token: string }>('cloudSync.incomingPreview', { itemId });
  assert.equal(incoming.state, 'new');
  assert.equal(incoming.revision, item.revision);
  assert.equal((await laptop.call<Snapshot>('snapshot')).approvals.length, 0);
  await laptop.call('cloudSync.approve', { token: incoming.token, note: 'Reviewed locally', waivedChecks: 'Fixture', confirm: true });
  const local = await laptop.call<Snapshot>('snapshot');
  assert.deepEqual(local.approvals.map(a => [a.itemId, a.revision, a.trust]), [[itemId, item.revision, 'local']]);
  await laptop.call('cloudSync.wanted', { itemId, locations: ['agents'] });
  const plan = await laptop.call<Preview>('cloudSync.syncPreview', { itemIds: [itemId] });
  assert.deepEqual(plan.installs.map(i => [i.itemId, i.location]), [[itemId, 'agents']]);
  assert.equal(fs.existsSync(folder), false, 'review, approval and preview do not install');
  const { results } = await laptop.call<Results>('cloudSync.syncApply', { token: plan.token, confirm: true });
  assert.deepEqual(results.map(r => r.state), ['installed']);
  assert.deepEqual(fs.readFileSync(path.join(folder, 'SKILL.md')), Buffer.from(content));
  const receiptId = results[0].receiptId;
  assert.ok(receiptId);
  return { receiptId, folder };
}

async function copies(laptop: Desktop) {
  const state = await laptop.state();
  assert.equal(state.status, 'connected');
  const self = state.machines.find(m => m.self);
  assert.ok(self);
  return state.comparison.rows.filter(r => r.name === 'careful-review').flatMap(r => r.cells[self.id]?.copies ?? []).length;
}

async function enableTheme(d: Desktop, choice: RegExp) {
  await d.click('Settings & repository');
  await d.click('Choose what to sync…');
  const dialog = d.page.getByRole('dialog', { name: 'Sync settings with Kiln Cloud' });
  const row = dialog.getByRole('listitem').filter({ hasText: 'Theme' });
  await row.getByRole('button', { name: choice }).click();
  await check(row.getByText('Synced', { exact: true })).toBeVisible();
  await d.page.keyboard.press('Escape');
  await check(dialog).toBeHidden();
}

const theme = (d: Desktop, value: string) => check(d.page.locator('html')).toHaveAttribute('data-theme', value);
const preference = async (d: Desktop) => (await d.call<PreferencesView>('cloudPrefs.state')).fields.find(f => f.field === 'theme')?.state;
async function stopped(laptop: Desktop) {
  // Read the actual account value after reconnect, without opting back in or sleeping for an arbitrary interval.
  const preview = await laptop.call<PreferencesPreview>('cloudPrefs.preview');
  const field = preview.fields.find(f => f.field === 'theme');
  assert.equal(field?.mode, 'off');
  assert.equal(field.accountState, 'value');
  assert.equal(field.same, false);
}

async function offlineStop(cloud: LocalCloud, desk: Desktop, laptop: Desktop, laptopKey: string) {
  const initial = (await laptop.call<Snapshot>('snapshot')).settings;
  const first = initial.theme === 'dark' ? 'light' : 'dark', next = first === 'light' ? 'dark' : 'light';
  await desk.call('desktop.theme', { theme: first });
  await enableTheme(desk, /Turn on and send/);
  await enableTheme(laptop, /Use Kiln Cloud’s here/);
  await theme(laptop, first);
  assert.deepEqual((await laptop.call<Snapshot>('snapshot')).settings, { ...initial, theme: first });
  await desk.call('desktop.theme', { theme: next });
  await theme(laptop, next);
  await laptop.close();

  await cloud.whileOffline(async () => {
    await laptop.launch();
    assert.equal((await laptop.state()).status, 'connecting');
    await laptop.click('Settings & repository');
    await laptop.call('desktop.theme', { theme: first });
    await theme(laptop, first);
    await laptop.click('Stop syncing here');
    await check.poll(() => preference(laptop)).toBe('off');
    assert.equal((await laptop.state()).status, 'connecting');
  });
  await laptop.ready(laptopKey);
  await stopped(laptop);
  await theme(desk, next);
  await theme(laptop, first);
  await laptop.call('desktop.theme', { theme: next });
  await desk.call('desktop.theme', { theme: first });
  await check.poll(() => preference(desk)).toBe('synced');
  await stopped(laptop);
  await theme(laptop, next);
  await laptop.close();
  await laptop.launch();
  await laptop.ready(laptopKey);
  await stopped(laptop);
  await theme(laptop, next);
}

async function manualSync(t: TestContext, cwd: string, cloud: LocalCloud) {
  const subject = 'user_kiln_electron';
  const desk = new Desktop('Desk', cwd, cloud), laptop = new Desktop('Laptop', cwd, cloud);
  try {
    const deskKey = await enroll(desk, cloud, subject);
    await desk.ready(deskKey);
    await deferGuide(desk);
    const laptopKey = await linkLaptop(desk, deskKey, laptop, cloud, subject);
    await deferGuide(laptop);
    t.diagnostic('Both machines enrolled and linked by themselves.');

    await laptop.close();
    const item = await publish(desk);
    await desk.close();
    await laptop.launch();
    await laptop.ready(laptopKey);
    const { receiptId, folder } = await receive(laptop, item);
    t.diagnostic('Received, approved and installed identical bytes with the publisher closed.');

    const preview = await laptop.call<CloudPreview>('cloud.preview');
    assert.deepEqual(preview.skills.map(s => s.name), ['careful-review']);
    const shared = await laptop.call<CloudState>('cloud.share', {
      token: preview.token, enabled: true, skills: [{ key: preview.skills[0].key }], locations: ['agents'],
    });
    assert.equal(shared.status, 'connected');
    assert.equal(shared.sharing.status, 'shared');
    await laptop.close();
    await laptop.launch();
    await laptop.ready(laptopKey);
    await stillDeferred(laptop);
    const verification = await laptop.call<{ verified: boolean }>('cloudSync.verify', { receiptId });
    assert.ok(verification.verified);
    await check.poll(() => copies(laptop)).toBe(1);
    await laptop.call('cloudSync.rollback', { receiptId, confirm: true });
    assert.equal(fs.existsSync(folder), false);
    await check.poll(() => copies(laptop)).toBe(0);
    t.diagnostic('Restarted with protected keys, verified and undid the install. Inventory updated without a manual refresh.');

    await desk.launch();
    await desk.ready(deskKey);
    await stillDeferred(desk);
    await offlineStop(cloud, desk, laptop, laptopKey);
    await laptop.call('cloud.signOut');
    assert.equal((await laptop.state()).status, 'signedOut');
    t.diagnostic('Offline Stop persisted across reconnect and restart. No GitHub calls.');
  } finally {
    await Promise.all([desk.close(), laptop.close()]);
  }
}

/** Use the normal approval dialog. A Cloud choice alone must never approve a draft. */
async function approveInLibrary(d: Desktop, item: Item, choice: 'Local only' | 'Update Core') {
  await d.page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Library', exact: true }).click();
  await d.click('Refresh library');
  await d.page.locator('.item-card', { hasText: item.title }).click();
  const rail = d.page.getByRole('complementary', { name: 'Item status and organisation' });
  await rail.getByRole('button', { name: 'Approve', exact: true }).click();
  const dialog = d.page.getByRole('dialog', { name: 'Approve skill' });
  await dialog.getByRole('radio', { name: choice }).check();
  const approved = async () => (await d.snapshot()).approvals.some(a => a.itemId === item.id && a.revision === item.revision && a.trust === 'local');
  assert.equal(await approved(), false);
  await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
  await check.poll(approved).toBe(true);
  await d.page.getByRole('toolbar', { name: 'Item navigation' }).getByRole('button', { name: 'Library', exact: true }).click();
}

const skillFile = (d: Desktop, folder: string, name = 'careful-review') => path.join(d.home, folder, 'skills', name, 'SKILL.md');

async function setupGuide(d: Desktop, item: Item, role: 'publisher' | 'receiver') {
  const joining = role === 'receiver', folder = joining ? '.claude' : '.agents';
  if (joining) {
    const join = d.page.getByRole('dialog', { name: 'Join your Cloud library' });
    await check(join.getByRole('radio', { name: /1 skill/ })).toBeChecked();
    const view = await d.call<SyncView>('cloudSync.state');
    assert.deepEqual(view.library.adoptable.map(a => a.items), [1]);
    await join.getByRole('button', { name: 'Join library' }).click();
  }
  const dialog = d.page.getByRole('dialog', { name: 'Set up Cloud sync' });
  const skill = dialog.getByRole('region', { name: 'Core' }).getByRole('checkbox', { name: item.title });
  await check(skill).toBeChecked();
  if (joining) {
    const view = await d.call<SyncView>('cloudSync.state');
    assert.deepEqual(view.rows.map(r => [r.itemId, r.relation]), [[item.id, 'account-only']]);
  } else {
    await dialog.getByText(/^Left unchanged/).click();
    await check(dialog.getByText('Private notes', { exact: true })).toBeVisible();
    await check(dialog.getByRole('checkbox', { name: 'Private notes' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Choose individually' }).click();
    await check(skill).not.toBeChecked();
    await skill.check();
    await check(dialog.getByRole('combobox', { name: 'Availability of ' + item.title })).toHaveValue('core');
  }
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog.getByText(/^More tools/).click();
  const agents = dialog.getByRole('checkbox', { name: 'Shared Agents' });
  await check(agents).toBeChecked();
  if (joining) {
    await agents.uncheck();
    await dialog.getByRole('checkbox', { name: 'Claude Code' }).check();
    await dialog.getByRole('checkbox', { name: /Apply removals/ }).uncheck();
  }
  await check(dialog.getByRole('checkbox', { name: /Automatically update/ })).toBeChecked();
  await check(dialog).toContainText('you’ll confirm updates, installs and removals here');
  await check(dialog).toContainText('encrypted status report');
  await dialog.getByRole('button', { name: 'Review changes' }).click();
  const confirm = dialog.getByRole('button', { name: 'Confirm and sync' });
  await check(confirm).toBeEnabled();
  await check(dialog).toContainText('1 ready · 0 blocked');
  const change = dialog.getByRole('listitem').filter({ hasText: item.title });
  await check(change).toContainText(joining ? 'Receive' : 'Publish');
  await check(change).toContainText('~/' + folder + '/skills');
  await check(change).toContainText(item.revision.slice(0, 8));
  assert.equal(fs.existsSync(skillFile(d, folder)), false, 'setup preview must not install');
  if (joining) assert.deepEqual((await d.snapshot()).approvals, [], 'preview must not approve the Cloud release');
  await confirm.click();
  const result = d.page.getByRole('dialog', { name: 'Cloud sync results' });
  await check(result).toContainText(item.title);
  const { outcomes } = await d.guide();
  assert.deepEqual(outcomes.map(o => [o.itemId, o.ok]), [[item.id, true]], JSON.stringify(outcomes));
  await result.getByRole('button', { name: 'Done' }).click();
  await check(result).toBeHidden();
}

/** Check the report decrypted by the peer. The live local column alone cannot prove what left this machine. */
async function checkReport(observer: Desktop, peer: Desktop, location: string) {
  await check.poll(async () => {
    const state = await observer.state();
    if (state.status !== 'connected') return state.status;
    const machine = state.machines.find(m => !m.self && m.name === peer.label);
    if (!machine?.sharing) return 'waiting for peer inventory';
    return state.comparison.rows.flatMap(row => row.cells[machine.id]?.copies.map(copy => [row.name, copy.location]) ?? []);
  }, { message: observer.label + ' sees only the managed copy on ' + peer.label }).toEqual([['careful-review', location]]);
}

async function checkSetup(d: Desktop, item: Item, folder: string) {
  await check.poll(() => d.guide()).toMatchObject({ setup: 'complete', busy: false });
  const guide = await d.guide(), view = await d.call<SyncView>('cloudSync.state');
  assert.equal(guide.problem, '');
  assert.equal(guide.writeTrust, false, 'the unpackaged build requires local confirmation');
  assert.deepEqual(Object.keys(guide.rules), [item.id]);
  assert.equal(guide.rules[item.id].scope, 'core');
  const target = view.targets.find(t => t.place === '~/' + folder + '/skills');
  assert.ok(target, 'the selected personal folder is enrolled on ' + d.label);
  assert.deepEqual(guide.settings.targetIds, [target.targetId]);
  assert.equal(guide.settings.updates, true);
  const local = await d.snapshot();
  assert.ok(local.approvals.some(a => a.itemId === item.id && a.revision === item.revision && a.trust === 'local'));
  assert.deepEqual(local.receipts.filter(r => r.itemId === item.id).map(r => [r.targetId, r.revision, r.status]),
    [[target.targetId, item.revision, 'applied']]);
  assert.deepEqual(fs.readFileSync(skillFile(d, folder)), Buffer.from(content));
  await check.poll(async () => {
    const state = await d.state();
    return state.status === 'connected' && state.sharing;
  }).toMatchObject({ guided: true, status: 'shared' });
  return guide;
}

async function updateCore(desk: Desktop, laptop: Desktop, item: Item) {
  const id = item.id, file = skillFile(laptop, '.claude'), before = await laptop.snapshot();
  const { revision } = await desk.call<ItemDetail>('items.read', { id });
  const revised = content + 'Check the regression tests as well.\n';
  const next = await desk.call<Item>('items.update', {
    id, expect: item.revision, summary: 'Review tests', value: { ...revision, collection: item.collection, content: revised },
  });
  await approveInLibrary(desk, next, 'Update Core');

  // Wait for the receiver to observe this exact release. An immediate file check could pass before delivery.
  await check.poll(async () => (await laptop.guide()).needsReview).toMatchObject([
    { itemId: id, revision: next.revision, action: 'receive', problem: expect.stringMatching(/local review/i) },
  ]);
  const { settings, version, thisDeviceId } = await laptop.guide();
  await check.poll(async () => (await desk.guide()).reports?.[id]?.devices[thisDeviceId],
    { message: 'the laptop still reports the previous approved copy while waiting for consent' }).toBe('different');
  assert.deepEqual((await desk.guide()).reports?.[id]?.revisions?.[thisDeviceId], [item.revision]);
  const preview = () => laptop.call<GuidePreview>('cloudGuide.preview', {
    version, settings, setup: false, choices: [{ itemId: id, action: 'receive' }],
  });
  const refused = await preview();
  await assert.rejects(laptop.call('cloudGuide.apply', { token: refused.token, confirm: false }), /INVALID_INPUT/);
  const plan = await preview();
  assert.deepEqual(plan.steps.map(s => [s.itemId, s.revision, s.action, s.problem, s.targetIds]),
    [[id, next.revision, 'receive', '', settings.targetIds]]);
  const waiting = await laptop.snapshot();
  assert.deepEqual(waiting.items, before.items);
  assert.deepEqual(waiting.approvals, before.approvals);
  assert.deepEqual(waiting.receipts, before.receipts);
  assert.deepEqual(fs.readFileSync(file), Buffer.from(content));

  const applied = await laptop.call<GuideState>('cloudGuide.apply', { token: plan.token, confirm: true });
  assert.deepEqual(applied.outcomes.map(o => [o.itemId, o.ok]), [[id, true]], JSON.stringify(applied.outcomes));
  assert.deepEqual(fs.readFileSync(file), Buffer.from(revised));
  assert.equal(fs.existsSync(skillFile(laptop, '.agents')), false);
  const after = await laptop.snapshot();
  assert.ok(after.approvals.some(a => a.itemId === id && a.revision === next.revision && a.trust === 'local'));
  assert.ok(after.receipts.some(r => r.itemId === id && r.revision === next.revision && r.targetId === settings.targetIds[0]));
  await check.poll(async () => (await desk.guide()).reports?.[id]?.revisions?.[thisDeviceId]).toEqual([next.revision]);
  await assert.rejects(laptop.call('cloudGuide.apply', { token: plan.token, confirm: true }), /PREVIEW_STALE/);
}

async function guidedSync(t: TestContext, cwd: string, cloud: LocalCloud) {
  const subject = 'user_kiln_guided';
  const desk = new Desktop('Studio', cwd, cloud), laptop = new Desktop('Portable', cwd, cloud);
  try {
    const deskKey = await enroll(desk, cloud, subject);
    await desk.ready(deskKey);
    // A connected profile that never answered setup must get the offer again on launch.
    await check(desk.page.getByRole('dialog', { name: 'Set up Cloud sync' })).toBeVisible();
    await desk.close();
    await desk.launch();
    await desk.ready(deskKey);
    await deferGuide(desk);
    const item = await approvedSkill(desk);
    const privateContent = content.replace('careful-review', 'private-notes');
    const privateSkill = await desk.call<Item>('items.create', { title: 'Private notes', kind: 'skill', content: privateContent });
    await approveInLibrary(desk, privateSkill, 'Local only');
    await check.poll(async () => (await desk.guide()).localOnly).toEqual([privateSkill.id]);
    const targetId = (await desk.snapshot()).targets[0].id;
    await desk.call('skills.install', { itemId: privateSkill.id, targetId, confirm: true });
    const privateFile = skillFile(desk, '.agents', 'private-notes');
    assert.equal(fs.readFileSync(privateFile, 'utf8'), privateContent);
    await desk.close();

    await desk.launch();
    await desk.ready(deskKey);
    await check.poll(async () => (await desk.guide()).setup).toBe('later');
    await desk.click('Machines');
    await desk.click('Set up Cloud sync');
    await setupGuide(desk, item, 'publisher');
    const first = await checkSetup(desk, item, '.agents');
    assert.deepEqual(first.localOnly, [privateSkill.id]);
    assert.deepEqual(first.pending, [], 'with one machine there is nothing to hold back');
    assert.equal(fs.existsSync(skillFile(desk, '.claude')), false);
    t.diagnostic('Reopened setup after Later, kept an installed skill private and shared one approved Core skill.');

    const laptopKey = await linkLaptop(desk, deskKey, laptop, cloud, subject);
    await setupGuide(laptop, item, 'receiver');
    const second = await checkSetup(laptop, item, '.claude');
    assert.notDeepEqual(second.settings.targetIds, first.settings.targetIds);
    assert.equal(second.settings.removals, false);
    assert.equal(fs.existsSync(skillFile(laptop, '.agents')), false);
    assert.deepEqual((await laptop.snapshot()).items.map(i => i.id), [item.id]);
    await checkReport(laptop, desk, 'agents');
    await checkReport(desk, laptop, 'claude');

    await laptop.close();
    await laptop.launch();
    await laptop.ready(laptopKey);
    assert.deepEqual((await checkSetup(laptop, item, '.claude')).settings, second.settings);
    await checkReport(desk, laptop, 'claude');
    t.diagnostic('Joined the account library, installed in a different folder and verified managed reports across restart.');
    const delivery = async () => (await desk.guide()).reports?.[item.id]?.devices[second.thisDeviceId];
    await check.poll(delivery).toBe('current');
    await updateCore(desk, laptop, item);
    await check.poll(delivery).toBe('current');
    t.diagnostic('The unsigned receiver waited for local consent before updating. It rejected a declined and a reused token.');

    // Approving and sharing the update on the desktop also installed it there, without a second local review.
    // Removal should recognize that receipt while protecting a new, unreviewed edit on the laptop.
    const original = skillFile(desk, '.agents'), edited = skillFile(laptop, '.claude');
    await check.poll(() => fs.readFileSync(original, 'utf8')).toBe(content + 'Check the regression tests as well.\n');
    fs.appendFileSync(edited, 'A private machine edit.\n');
    const expected = fs.readFileSync(edited);
    await laptop.call('cloud.refresh');
    await check.poll(delivery).toBe('attention');
    await laptop.call('cloudGuide.refresh');
    const { version, settings } = await desk.guide();
    const removal = await desk.call<GuidePreview>('cloudGuide.preview', {
      version, settings, setup: false, choices: [{ action: 'removeCore', itemId: item.id }],
    });
    assert.equal(removal.steps[0].problem, '');
    assert.equal(fs.existsSync(original), true);
    const result = await desk.call<GuideState>('cloudGuide.apply', { token: removal.token, confirm: true });
    assert.equal(result.rules[item.id].scope, 'removed', JSON.stringify(result.outcomes));
    assert.equal(fs.existsSync(original), false);
    await check.poll(async () => (await laptop.guide()).needsReview.some(step =>
      step.action === 'remove' && step.itemId === item.id)).toBe(true);
    assert.deepEqual(fs.readFileSync(edited), expected);
    assert.equal(fs.readFileSync(privateFile, 'utf8'), privateContent);
    t.diagnostic('Recognized the managed copy, removed it after confirmation and preserved the edited laptop copy.');
  } finally {
    await Promise.all([desk.close(), laptop.close()]);
  }
}

test('Kiln desktop through Electron, Secret Service and loopback Convex', {
  skip: process.env.KILN_ELECTRON_LOCAL ? false : 'use KILN_CLOUD_LOCAL=1 bash tests/integration/run-electron-local.sh',
  timeout: 300_000,
}, async t => {
  const root = process.env.KILN_ELECTRON_LOCAL!;
  assert.match(root, /^\/tmp\/kiln-electron\.[a-zA-Z0-9]{8}$/);
  assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
  assert.equal(os.homedir(), path.join(root, 'home'));
  assert.equal(os.tmpdir(), path.join(root, 'tmp'));
  assert.equal(process.env.XAUTHORITY, path.join(root, 'xauth'));
  assert.equal(process.env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=' + path.join(root, 'runtime', 'bus'));
  const cwd = build();
  const cloud = await startLocalCloud(line => t.diagnostic(line), { port: 3210, env: { KILN_BILLING_FREE_DEVELOPMENT: '1' } });
  try {
    await t.test('manual sync, inventory, rollback and offline stop after Later', t => manualSync(t, cwd, cloud));
    await t.test('guided sync across two machines', t => guidedSync(t, cwd, cloud));
    assert.deepEqual(globalThis.__kilnLoopbackRefused, []);
  } finally { await cloud.close(); }
});
