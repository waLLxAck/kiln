/** Linux only. Run via run-electron-local.sh so even a test failure cannot reach the user's desktop or network. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import { ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import type { AccessView } from '../../packages/cloud/access';
import type { PreferencesPreview, PreferencesView } from '../../packages/cloud/preferences';
import type { SyncView } from '../../packages/cloud/sync';
import type { CloudPreview, CloudState } from '../../packages/cloud/view';
import { Workbench } from '../../packages/domain/workbench';
import type { Item, Snapshot } from '../../packages/protocol/schema';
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
  async ready(keyId: string) {
    await check.poll(async () => {
      const state = await this.state();
      return state.status === 'connected' && state.ready && state.online ? state.keyId : state.status;
    }, { message: this.label + ' reconnects with its original fingerprint and library key' }).toBe(keyId);
  }
  click(name: string) { return this.page.getByRole('button', { name, exact: true }).click(); }
}

async function enroll(d: Desktop, cloud: LocalCloud) {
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
  const client = new ConvexHttpClient(cloud.url), sessionToken = cloud.clerk.token('user_kiln_electron');
  client.setAuth(sessionToken);
  const approval = await client.action(makeFunctionReference<'action'>('enrollment:approve'), { request, code: state.code, sessionToken });
  assert.equal(approval.ok, true, approval.reason);
  return state.keyId;
}

/** Click the renderer control, but accept the native question only if it names both endpoints in the correct roles. */
async function confirmPeer(d: Desktop, button: 'Trust' | 'Confirm', own: string, peer: string) {
  const prompt = await d.app.evaluateHandle(({ dialog }, expected) => {
    const result = { accepted: false };
    dialog.showMessageBox = async (...args: [Electron.BaseWindow, Electron.MessageBoxOptions] | [Electron.MessageBoxOptions]) => {
      const options = args.length === 2 ? args[1] : args[0];
      result.accepted = options.buttons?.[1] === expected.button && options.message.includes(expected.peer)
        && !!options.detail?.includes(expected.own) && options.cancelId === 0;
      return { response: result.accepted ? 1 : 0, checkboxChecked: false };
    };
    return result;
  }, { button, own, peer });
  await d.click(button + '…');
  await check.poll(async () => (await prompt.jsonValue()).accepted, { message: button + ' showed matching fingerprints' }).toBe(true);
}

async function publish(desk: Desktop) {
  const item = await desk.call<Item>('items.create', { title: 'Careful review', kind: 'skill', content });
  await desk.call('approvals.approve', { id: item.id, revision: item.revision, reviewer: 'Desk', scope: 'test', note: 'Reviewed', waivedChecks: 'Fixture' });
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
  const desk = new Desktop('Desk', cwd, cloud), laptop = new Desktop('Laptop', cwd, cloud);
  try {
    const deskKey = await enroll(desk, cloud);
    await desk.ready(deskKey);
    const laptopKey = await enroll(laptop, cloud);
    assert.notEqual(laptopKey, deskKey);
    await confirmPeer(desk, 'Trust', deskKey, laptopKey);
    await confirmPeer(laptop, 'Confirm', laptopKey, deskKey);
    await laptop.ready(laptopKey);
    t.diagnostic('Both machines enrolled and confirmed matching fingerprints.');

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
    const verification = await laptop.call<{ verified: boolean }>('cloudSync.verify', { receiptId });
    assert.ok(verification.verified);
    await check.poll(() => copies(laptop)).toBe(1);
    await laptop.call('cloudSync.rollback', { receiptId, confirm: true });
    assert.equal(fs.existsSync(folder), false);
    await check.poll(() => copies(laptop)).toBe(0);
    t.diagnostic('Restarted with protected keys, verified and undid the install. Inventory updated without a manual refresh.');

    await desk.launch();
    await desk.ready(deskKey);
    await offlineStop(cloud, desk, laptop, laptopKey);
    await laptop.call('cloud.signOut');
    assert.equal((await laptop.state()).status, 'signedOut');
    t.diagnostic('Offline Stop persisted across reconnect and restart. No GitHub calls.');
    assert.deepEqual(globalThis.__kilnLoopbackRefused, []);
  } finally {
    try { await Promise.all([desk.close(), laptop.close()]); }
    finally { await cloud.close(); }
  }
});
