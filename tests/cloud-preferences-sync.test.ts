/**
 * Synced preferences between two desktops (packages/cloud/preferences.ts, docs/KILN_CLOUD_PREFERENCES.md) on the real Convex
 * functions (convex-test). Each desktop is what the Electron main process runs: the real CloudService (enrolled through the
 * account site, mutually trusted), the real library worker (Workbench + Router, with cloudLocal.preferences behind it), its own
 * library and private folders, and CloudPreferences on top with the dependencies main.ts gives it.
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
import { createPrivateKey, randomBytes, sign } from 'node:crypto';
import { convexTest } from 'convex-test';
import schema from '../convex/schema';
import { backend as configure, revoke, type Backend } from './cloud-fixture';
import { TestCloud, type TestTransport } from './cloud-transport';
import { add, admit, digest, machine, settingsFile, until, vaultFile, type Machine } from './cloud-machines';
import { CloudPreferences, type PreferenceFieldView, type PreferenceValues, type PreferencesPreview, type PreferencesView } from '../packages/cloud/preferences';
import { encryptPayload } from '../packages/cloud/crypto';
import { toBase64Url, utf8 } from '../packages/protocol/cloud';
import { PREFERENCE_PROTOCOL, preferenceAad, preferenceKeyCheck, preferenceKeyStatement, preferenceStatement, valueDigest, type PreferenceField, type PreferencePurpose, type PreferenceStatements, type PreferenceWrite } from '../packages/protocol/preferences';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import type { LocalInventory } from '../packages/cloud/schemas';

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
const world = () => { configure(); const t = convexTest(schema, modules()); return { t, cloud: new TestCloud(t) }; };
const nothingShared = (): LocalInventory => ({ scope: digest('1'), library: null, locations: [], copies: [], skills: [] });
const code = async (promise: Promise<unknown>) => { try { await promise; } catch (error) { return (error as { code?: string }).code ?? (error as Error).message; } return 'no error'; };
function stepper() {
  let broken = '';
  return (t: TestContext, name: string, fn: () => Promise<void>) => t.test(name, broken ? { skip: `an earlier step failed (${broken})` } : {}, async () => { try { await fn(); } catch (error) { broken = name; throw error; } });
}

// ---------------------------------------------------------------------------------------------------------------------------
// A desktop: Cloud service, library worker and CloudPreferences, as main.ts wires them

type Desktop = {
  label: string; root: string; wb: Workbench; router: Router; libraries: Workbench[]; m: Machine; prefs: CloudPreferences;
  applied: Partial<PreferenceValues>[]; events: string[];
  beforeApply?: () => Promise<void>;
  call<T = unknown>(method: string, args?: unknown): Promise<T>;
  view(): Promise<PreferencesView>; field(name: PreferenceField): Promise<PreferenceFieldView>;
  local(): { theme: string; distillOff: string[] };
  /** A change in Settings, as the main process sees it: saved by the worker, then `localChanged`. */
  set(values: Partial<{ theme: 'light' | 'dark' | 'system'; distillOff: string[] }>): void;
  /** Uses another library, as `desktop.attach` does. */
  switchTo(wb: Workbench): void;
  restart(): void; close(): void;
};
function desktop(cloud: TestCloud, label: string): Desktop {
  const root = fs.mkdtempSync(path.join(process.env.KILN_TEST_TMP ?? os.tmpdir(), `kiln-prefs-${label}-`));
  const first = new Workbench(path.join(root, 'library'), path.join(root, 'private', 'kiln'));
  const d: Desktop = {
    label, root, wb: first, router: new Router(first, { composer: null }), libraries: [first], m: undefined as never, prefs: undefined as never, applied: [], events: [],
    call: (method, args = {}) => d.prefs.call(method, args) as never,
    view: () => d.prefs.call('cloudPrefs.state', {}) as Promise<PreferencesView>,
    field: async name => (await d.view()).fields.find(f => f.field === name)!,
    local: () => { const { theme, distillOff } = d.wb.syncedPreferences(); return { theme, distillOff }; },
    set(values) {
      const current = d.wb.settings();
      d.wb.saveSettings({ ...current, ...values });
      d.prefs.localChanged();
    },
    switchTo(wb) {
      d.prefs.libraryChanging();
      d.wb = wb; d.router = new Router(wb, { composer: null });
      if (!d.libraries.includes(wb)) d.libraries.push(wb);
      d.prefs.libraryChanged();
    },
    restart() { d.prefs.close(); d.m = d.m.restart(); d.prefs = make(); d.m.service.start(); },
    close() { d.prefs.close(); void d.m.service.close(); for (const wb of d.libraries) wb.close(); },
  };
  const make = () => new CloudPreferences({
    rpc: async (method, args) => {
      const message = structuredClone(args);
      if (method === 'cloudLocal.applyPreferences' && d.beforeApply) await d.beforeApply();
      return d.router.call(method, message);
    },
    cloud: {
      state: () => d.m.service.state(), ownerSession: () => d.m.service.ownerSession(),
      libraryAccess: () => d.m.service.libraryAccess(), remoteAccess: () => d.m.service.remoteAccess(),
    },
    folder: d.m.folder, library: () => d.wb.canonical,
    onApplied: values => d.applied.push(values),
    log: (event, fields) => { d.events.push(fields ? `${event} ${JSON.stringify(fields)}` : event); },
    timing: { debounceMs: 5, retryMs: 20, maxRetryMs: 80, callMs: 3_000 },
  });
  d.m = machine(cloud, nothingShared(), { folder: path.join(root, 'private', 'cloud'), onChange: () => d.prefs?.cloudChanged() });
  fs.mkdirSync(d.m.folder, { recursive: true });
  d.prefs = make();
  return d;
}
async function pair(t: Backend, cloud: TestCloud) {
  const desk = desktop(cloud, 'desk'), laptop = desktop(cloud, 'laptop');
  await add(cloud, t, desk.m, 'Desk', 'user_ada');
  await add(cloud, t, laptop.m, 'Laptop', 'user_ada');
  await admit(cloud, desk.m, laptop.m);
  return { desk, laptop };
}
/** Calls any desktop made to the preference functions, and the live reads open now. */
const prefCalls = (cloud: TestCloud) => cloud.transports.flatMap(t => t.calls).filter(c => c.name.startsWith('preferences:'));
const prefWatches = (cloud: TestCloud) => cloud.transports.filter(t => !t.closed).flatMap(t => ((t as unknown as { watches: { name: string }[] }).watches)).filter(w => w.name.startsWith('preferences:')).length;
const preview = (d: Desktop) => d.call<PreferencesPreview>('cloudPrefs.preview');
/** Turns one field on as the dialog does: opens the choice, then sends it with the choice's token. */
async function turnOn(d: Desktop, field: PreferenceField, use: 'mine' | 'account') {
  const p = await preview(d);
  return d.call<PreferencesView>('cloudPrefs.enable', { token: p.token, field, use });
}
const synced = async (cloud: TestCloud, d: Desktop, field: PreferenceField) => until(cloud, async () => (await d.field(field)).state === 'synced', `${d.label} to show ${field} synced`, 4000, () => JSON.stringify(d.events.slice(-5)));
const rows = (t: Backend) => t.run(ctx => ctx.db.query('preferences').collect());
const offline = (d: Desktop, online: boolean) => (d.m.transport() as TestTransport).setOnline(online);
const storeFiles = (d: Desktop) => fs.readdirSync(d.m.folder).filter(name => name.startsWith('preferences-'));

// ---------------------------------------------------------------------------------------------------------------------------

test('nothing reaches Kiln Cloud while unconfigured, signed out or with nothing turned on; signing in turns nothing on', async () => {
  const { t, cloud } = world();
  // A build without Kiln Cloud: the card is hidden and every action is refused without a network.
  const bare = desktop(cloud, 'bare'); bare.m.service.close();
  bare.m = machine(null, nothingShared(), { config: null, folder: bare.m.folder });
  bare.prefs.cloudChanged();
  assert.equal((await bare.view()).status, 'hidden');
  assert.equal(await code(preview(bare)), 'NOT_CONFIGURED');
  const { desk, laptop } = await pair(t, cloud);
  try {
    const signedOut = desktop(cloud, 'out');
    assert.equal((await signedOut.view()).status, 'signedOut');
    assert.equal(await code(preview(signedOut)), 'NOT_CONNECTED');
    signedOut.close();
    // Signed in and trusted, with settings changed on both: nothing turned on, so nothing is read or sent.
    desk.set({ theme: 'light', distillOff: ['tool'] }); laptop.set({ theme: 'system' });
    desk.prefs.cloudChanged(); await laptop.call('cloudPrefs.refresh');
    await cloud.settle(); await new Promise(resolve => setTimeout(resolve, 50));
    const view = await desk.view();
    assert.equal(view.status, 'ready');
    assert.deepEqual(view.fields.map(f => [f.field, f.state, f.account]), [['theme', 'off', null], ['distillOff', 'off', null]]);
    assert.deepEqual(prefCalls(cloud), [], 'no call');
    assert.equal(prefWatches(cloud), 0, 'no live read');
    assert.deepEqual(storeFiles(desk), []);
    // Opening the choice is one read, and still sends nothing.
    const p = await preview(desk);
    assert.deepEqual(prefCalls(cloud).map(c => c.name), ['preferences:current']);
    assert.deepEqual(p.fields.map(f => [f.field, f.local, f.accountState, f.mode]), [['theme', 'Light', 'none', 'off'], ['distillOff', 'prompts, techniques, resources, insights, agent instructions', 'none', 'off']]);
    assert.deepEqual(await rows(t), []);
    // An unknown action, or anything but the documented arguments, is refused.
    assert.equal(await code(desk.call('cloudPrefs.set', { theme: 'dark' })), 'UNKNOWN_METHOD');
    assert.match(await code(desk.call('cloudPrefs.enable', { token: p.token, field: 'shortcut', use: 'mine' })), /Invalid|invalid/);
    assert.match(await code(desk.call('cloudPrefs.enable', { token: p.token, field: 'theme', use: 'mine', value: 'dark' })), /Unrecognized|unrecognized/);
  } finally { desk.close(); laptop.close(); bare.close(); }
});

test('two desktops: an explicit choice per setting, both values shown first, then changes both ways, each field on its own', { timeout: 120_000 }, async t => {
  const { t: backend, cloud } = world(), step = stepper();
  const { desk, laptop } = await pair(backend, cloud);
  try {
    // A key a newer Kiln wrote, which must survive every write.
    laptop.wb.saveSettings(laptop.wb.settings());
    const file = path.join(laptop.wb.local, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), futureSetting: 'kept' }));
    await step(t, 'the desk turns the theme on with its own value: only that is sent, sealed', async () => {
      desk.set({ theme: 'light' });
      await desk.call('cloudPrefs.enable', { token: (await preview(desk)).token, field: 'theme', use: 'mine' });
      const [row] = await rows(backend);
      assert.deepEqual([row.field, row.version, row.write.op], ['theme', 1, 'set']);
      assert.equal(JSON.stringify(row).includes('light'), false, 'the value is sealed');
      await synced(cloud, desk, 'theme');
      assert.equal((await desk.field('distillOff')).state, 'off');
    });
    await step(t, 'the laptop sees both values and chooses the account’s: applied at once, the windows told', async () => {
      const p = await preview(laptop);
      assert.deepEqual(p.fields.find(f => f.field === 'theme'), { field: 'theme', label: 'Theme', local: 'Dark', account: 'Light', accountState: 'value', detail: '', same: false, mode: 'off', removeToken: p.fields[0].removeToken });
      await laptop.call('cloudPrefs.enable', { token: p.token, field: 'theme', use: 'account' });
      assert.equal(laptop.local().theme, 'light');
      assert.deepEqual(laptop.applied, [{ theme: 'light' }]);
      await synced(cloud, laptop, 'theme');
      assert.equal((await rows(backend))[0].version, 1, 'choosing the account’s value sends nothing');
    });
    await step(t, 'a change on either machine reaches the other; distillation types stay put until turned on', async () => {
      desk.set({ theme: 'system', distillOff: ['insight'] });
      await until(cloud, () => laptop.local().theme === 'system', 'the laptop to follow the desk');
      assert.deepEqual(laptop.local().distillOff, [], 'not synced, not touched');
      laptop.set({ theme: 'dark' });
      await until(cloud, () => desk.local().theme === 'dark', 'the desk to follow the laptop');
      assert.deepEqual((await rows(backend)).map(r => [r.field, r.version]), [['theme', 3]]);
      // Now the distillation types, on both, the desk's way.
      await turnOn(desk, 'distillOff', 'mine');
      await turnOn(laptop, 'distillOff', 'account');
      assert.deepEqual(laptop.local().distillOff, ['insight']);
      laptop.set({ distillOff: ['tool', 'insight'] });
      await until(cloud, () => desk.local().distillOff.join() === 'tool,insight', 'the desk to follow');
      await synced(cloud, desk, 'distillOff'); await synced(cloud, laptop, 'distillOff');
      assert.equal(JSON.parse(fs.readFileSync(path.join(laptop.wb.local, 'settings.json'), 'utf8')).futureSetting, 'kept', 'unknown settings survive');
      assert.equal(desk.wb.settings().shortcut, laptop.wb.settings().shortcut);
    });
    await step(t, 'a choice is single-use and refused once either value changed since it was shown', async () => {
      await desk.call('cloudPrefs.stop', { field: 'theme' });
      const p = await preview(desk);
      desk.set({ theme: 'light' });
      assert.equal(await code(desk.call('cloudPrefs.enable', { token: p.token, field: 'theme', use: 'mine' })), 'PREVIEW_STALE');
      const again = await preview(desk);
      laptop.set({ theme: 'system' });
      await until(cloud, async () => (await rows(backend)).find(r => r.field === 'theme')!.version === 4, 'the laptop’s change to land');
      assert.equal(await code(desk.call('cloudPrefs.enable', { token: again.token, field: 'theme', use: 'mine' })), 'PREVIEW_STALE');
      const third = await preview(desk);
      await desk.call('cloudPrefs.enable', { token: third.token, field: 'theme', use: 'account' });
      assert.equal(await code(desk.call('cloudPrefs.enable', { token: third.token, field: 'theme', use: 'account' })), 'PREVIEW_STALE', 'used once');
      assert.equal(desk.local().theme, 'system');
    });
  } finally { desk.close(); laptop.close(); }
});

test('offline on one machine, changed on both: a conflict keeps both values until the person chooses; each choice holds', { timeout: 120_000 }, async t => {
  const { t: backend, cloud } = world(), step = stepper();
  const { desk, laptop } = await pair(backend, cloud);
  const version = async () => (await rows(backend)).find(r => r.field === 'theme')!.version;
  const conflict = async (laptopValue: 'light' | 'dark' | 'system', deskValue: 'light' | 'dark' | 'system') => {
    await offline(laptop, false);
    laptop.set({ theme: laptopValue });
    await until(cloud, async () => (await laptop.field('theme')).state === 'waiting', 'the laptop to wait for Kiln Cloud');
    const before = await version();
    desk.set({ theme: deskValue });
    await until(cloud, async () => (await version()) === before + 1, 'the desk’s change to land');
    await offline(laptop, true);
    await until(cloud, async () => (await laptop.field('theme')).state === 'conflict', 'the laptop to show a conflict', 4000, () => JSON.stringify(laptop.events.slice(-6)));
    const field = await laptop.field('theme');
    assert.equal(laptop.local().theme, laptopValue, 'nothing overwritten here');
    assert.equal(desk.local().theme, deskValue, 'nothing overwritten there');
    assert.equal(await version(), before + 1);
    return field;
  };
  try {
    await step(t, 'both turned on', async () => {
      desk.set({ theme: 'light' }); await turnOn(desk, 'theme', 'mine'); await turnOn(laptop, 'theme', 'account');
      await synced(cloud, laptop, 'theme');
    });
    await step(t, 'keep this machine’s: sent as the next version, the desk follows', async () => {
      const field = await conflict('dark', 'system');
      assert.equal(field.local, 'Dark'); assert.equal(field.account, 'Follow system');
      await laptop.call('cloudPrefs.resolve', { field: 'theme', token: field.resolveToken, choose: 'mine' });
      await until(cloud, () => desk.local().theme === 'dark', 'the desk to take the laptop’s value');
      await synced(cloud, laptop, 'theme');
    });
    await step(t, 'a stale choice is refused; use Kiln Cloud’s: written here', async () => {
      const field = await conflict('light', 'system');
      desk.set({ theme: 'dark' });
      await until(cloud, async () => (await laptop.field('theme')).resolveToken !== field.resolveToken, 'the laptop to see the newer value');
      assert.equal(await code(laptop.call('cloudPrefs.resolve', { field: 'theme', token: field.resolveToken, choose: 'mine' })), 'PREVIEW_STALE');
      await laptop.call('cloudPrefs.resolve', { field: 'theme', token: (await laptop.field('theme')).resolveToken, choose: 'account' });
      assert.equal(laptop.local().theme, 'dark');
      await synced(cloud, laptop, 'theme');
    });
    await step(t, 'keep them different: the laptop shows the account’s value and never applies or sends again', async () => {
      const field = await conflict('light', 'system');
      await laptop.call('cloudPrefs.resolve', { field: 'theme', token: field.resolveToken, choose: 'here' });
      const before = await version();
      desk.set({ theme: 'dark' });
      await until(cloud, async () => (await version()) === before + 1 && (await laptop.field('theme')).account === 'Dark', 'the laptop to see the desk’s value');
      laptop.set({ theme: 'system' });
      await cloud.settle(); await new Promise(resolve => setTimeout(resolve, 60));
      assert.equal((await laptop.field('theme')).state, 'kept');
      assert.equal(laptop.local().theme, 'system'); assert.equal(await version(), before + 1);
    });
  } finally { desk.close(); laptop.close(); }
});

test('Stop before the first session opens survives another offline restart and leaves independent choices syncing', { timeout: 15_000 }, async () => {
  const { t, cloud } = world(), { desk, laptop } = await pair(t, cloud);
  let reconnect!: () => void;
  const blocked = new Promise<void>(resolve => { reconnect = resolve; });
  try {
    for (const field of ['theme', 'distillOff'] as const) {
      await turnOn(desk, field, 'mine'); await turnOn(laptop, field, 'account');
      await synced(cloud, laptop, field);
    }
    cloud.gate = async name => { if (name === 'sessions:challenge') await blocked; };
    const calls = prefCalls(cloud).length;
    // An existing installation has the original account-only filename and a device ID inside it.
    const file = path.join(laptop.m.folder, storeFiles(laptop)[0]);
    fs.renameSync(file, file.replace(/-[a-f0-9]{16}\.json$/, '.json'));
    laptop.restart();
    assert.equal(laptop.m.service.state().status, 'connecting');
    laptop.set({ theme: 'light', distillOff: ['tool'] });
    const view = await laptop.view();
    assert.equal(view.status, 'waiting');
    assert.deepEqual(view.fields.map(f => [f.field, f.state, f.local]), [['theme', 'waiting', 'Light'], ['distillOff', 'waiting', 'prompts, techniques, resources, insights, agent instructions']]);
    assert.ok(view.fields.every(f => !f.account && !f.resolveToken && !f.removeToken));
    assert.deepEqual(view.notices, []);
    await laptop.call('cloudPrefs.stop', { field: 'theme' });
    laptop.restart();
    assert.equal((await laptop.field('theme')).state, 'off');
    assert.equal((await laptop.field('distillOff')).state, 'waiting');
    assert.equal(await code(preview(laptop)), 'NOT_CONNECTED');
    assert.equal(prefCalls(cloud).length, calls);
    assert.equal(prefWatches(cloud), 1, 'only the desk is watching');
    cloud.gate = null; reconnect();
    await until(cloud, () => desk.local().distillOff.join() === 'tool', 'the other edit to reach the desk');
    await synced(cloud, laptop, 'distillOff');
    assert.equal((await laptop.field('theme')).state, 'off');
    assert.equal(laptop.local().theme, 'light');
    assert.equal(desk.local().theme, 'dark');
    assert.equal((await rows(t)).find(r => r.field === 'theme')!.version, 1);
  } finally { cloud.gate = null; reconnect(); desk.close(); laptop.close(); }
});

test('an edit made offline survives a restart and is sent once; a lost answer is never sent twice', { timeout: 120_000 }, async () => {
  const { t, cloud } = world();
  const { desk, laptop } = await pair(t, cloud);
  try {
    laptop.set({ distillOff: ['prompt'] });
    await turnOn(laptop, 'distillOff', 'mine'); await turnOn(desk, 'distillOff', 'account');
    // Kiln Cloud unreachable for preference calls: the edit waits, then Kiln quits.
    cloud.gate = async name => { if (name === 'preferences:set') throw new Error('fetch failed: network unreachable'); };
    laptop.set({ distillOff: ['prompt', 'resource'] });
    await until(cloud, async () => (await laptop.field('distillOff')).state === 'waiting', 'the edit to wait');
    laptop.restart();
    await until(cloud, () => laptop.m.service.state().status === 'connected', 'the laptop to reconnect');
    assert.equal((await laptop.field('distillOff')).state !== 'off', true, 'the choice survived the restart');
    cloud.gate = null;
    await until(cloud, () => desk.local().distillOff.join() === 'prompt,resource', 'the desk to receive the edit made offline');
    assert.equal((await rows(t))[0].version, 2);
    // The answer to the next write is lost after the server stored it: the same signed write is not a second version.
    let lost = 0;
    cloud.lose = name => name === 'preferences:set' && lost++ === 0;
    laptop.set({ distillOff: ['resource'] });
    await until(cloud, async () => (await laptop.field('distillOff')).state === 'synced' && lost > 0, 'the laptop to settle after the lost answer');
    cloud.lose = null;
    assert.equal((await rows(t))[0].version, 3);
    await until(cloud, () => desk.local().distillOff.join() === 'resource', 'the desk to follow');
    assert.equal((await desk.field('distillOff')).state, 'synced');
  } finally { cloud.gate = null; cloud.lose = null; desk.close(); laptop.close(); }
});

test('removing a setting from Kiln Cloud stops it everywhere, keeps every machine’s value and never comes back by itself', { timeout: 120_000 }, async () => {
  const { t, cloud } = world();
  const { desk, laptop } = await pair(t, cloud);
  try {
    desk.set({ theme: 'light' });
    await turnOn(desk, 'theme', 'mine'); await turnOn(laptop, 'theme', 'account');
    await synced(cloud, desk, 'theme');
    const field = await desk.field('theme');
    assert.ok(field.removeToken);
    assert.match(await code(desk.call('cloudPrefs.remove', { field: 'theme', token: field.removeToken })), /Invalid|invalid|expected/i, 'needs confirmation');
    await desk.call('cloudPrefs.remove', { field: 'theme', token: field.removeToken, confirm: true });
    assert.equal((await desk.field('theme')).state, 'off');
    await until(cloud, async () => (await laptop.field('theme')).state === 'off', 'the laptop to stop syncing');
    const notices = (await laptop.view()).notices;
    assert.equal(notices.length, 1); assert.match(notices[0], /removed from Kiln Cloud on another machine/);
    assert.deepEqual([desk.local().theme, laptop.local().theme], ['light', 'light'], 'both keep their value');
    const sent = prefCalls(cloud).length;
    desk.set({ theme: 'dark' }); laptop.set({ theme: 'system' });
    await cloud.settle(); await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(prefCalls(cloud).length, sent, 'nothing is sent for a removed setting');
    const [tomb] = await rows(t);
    assert.deepEqual([tomb.write.op, tomb.version, tomb.sealed], ['delete', 2, null]);
    // Only a new explicit choice brings it back, and it is shown as removed first.
    const p = await preview(laptop);
    assert.equal(p.fields.find(f => f.field === 'theme')!.accountState, 'removed');
    await laptop.call('cloudPrefs.dismiss');
    assert.deepEqual((await laptop.view()).notices, []);
    await laptop.call('cloudPrefs.enable', { token: p.token, field: 'theme', use: 'mine' });
    assert.equal((await rows(t))[0].version, 3);
    assert.equal(desk.local().theme, 'dark', 'the desk, not syncing, keeps its own');
  } finally { desk.close(); laptop.close(); }
});

test('choices belong to one library and one sign-in: another library syncs nothing, signing out or being removed forgets every choice', { timeout: 120_000 }, async () => {
  const { t, cloud } = world();
  const { desk, laptop } = await pair(t, cloud);
  try {
    desk.set({ theme: 'light' });
    await turnOn(desk, 'theme', 'mine'); await turnOn(laptop, 'theme', 'account');
    // The laptop opens another library: it syncs nothing there, and a choice shown for the first one is refused.
    const p = await preview(laptop);
    const other = new Workbench(path.join(laptop.root, 'other-library'), path.join(laptop.root, 'private', 'kiln'));
    laptop.switchTo(other);
    assert.equal(await code(laptop.call('cloudPrefs.enable', { token: p.token, field: 'distillOff', use: 'mine' })), 'PREVIEW_STALE');
    assert.deepEqual((await laptop.view()).fields.map(f => f.state), ['off', 'off']);
    desk.set({ theme: 'system' });
    await until(cloud, async () => (await rows(t))[0].version === 2, 'the desk’s change to land');
    await cloud.settle(); await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(laptop.local().theme, 'dark', 'the other library is untouched');
    // Back in the first library, which still syncs: it catches up.
    laptop.switchTo(laptop.libraries[0]);
    await until(cloud, () => laptop.local().theme === 'system', 'the first library to catch up');
    assert.equal(other.settings().theme, 'dark');
    // Signing out deletes only this account's choices on this deployment.
    assert.equal(storeFiles(laptop).length, 1);
    const file = storeFiles(laptop)[0];
    const unrelated = [1, 2, 3].map(i => {
      const parts = file.split('-');
      parts[i] = parts[i].replace(/[a-f0-9]{16}/, '0123456789abcdef');
      return parts.join('-');
    });
    for (const other of unrelated) fs.copyFileSync(path.join(laptop.m.folder, file), path.join(laptop.m.folder, other));
    await laptop.m.service.signOut();
    assert.deepEqual(storeFiles(laptop).sort(), unrelated.sort());
    // The laptop held the library key: the desk renews it and wraps the setting's content key again, never the value.
    const sealedBefore = (await rows(t))[0].sealed;
    await until(cloud, async () => (await rows(t))[0].wrappedThrough === 2, 'the desk to re-wrap after the key renewal', 6000, () => desk.events.slice(-5).join('; '));
    assert.equal((await rows(t))[0].sealed, sealedBefore);
    assert.ok(desk.events.some(e => e.startsWith('cloud.preferences.rewrapped')));
    assert.equal((await laptop.view()).status, 'signedOut');
    const known = new Set(cloud.transports);
    const laptopCalls = () => cloud.transports.filter(x => !known.has(x) && x !== desk.m.transport()).flatMap(x => x.calls).filter(c => c.name.startsWith('preferences:'));
    await add(cloud, t, laptop.m, 'Laptop again', 'user_ada');
    await admit(cloud, desk.m, laptop.m);
    desk.set({ theme: 'dark' });
    await cloud.settle(); await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual((await laptop.view()).fields.map(f => f.state), ['off', 'off']);
    assert.equal(laptop.local().theme, 'system');
    assert.deepEqual(laptopCalls(), [], 'the signed-in-again laptop read and sent nothing');
    // The desk is removed on the account site: its choices go too.
    assert.equal(storeFiles(desk).length, 1);
    const deskId = (desk.m.service.libraryAccess()!.device()).deviceId;
    await revoke(t, 'user_ada', deskId);
    await until(cloud, () => desk.m.service.state().status === 'signedOut', 'the desk to learn it was removed');
    assert.deepEqual(storeFiles(desk), []);
  } finally { desk.close(); laptop.close(); }
});

// ---------------------------------------------------------------------------------------------------------------------------
// Hold an actual transport reply while the person changes a setting or stops syncing.
function holdReply(d: Desktop, method: 'query' | 'mutation', name: string) {
  const transport = d.m.transport()!, send = transport[method].bind(transport);
  let release!: () => void, ready!: () => void;
  const held = new Promise<void>(resolve => { ready = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  transport[method] = async (op, args) => {
    const result = await send(op, args);
    if (op === name) { transport[method] = send; ready(); await resume; }
    return result;
  };
  return { held, release };
}

test('Stop invalidates pending and queued choices for just that field, even before the first opt-in', { timeout: 15_000 }, async () => {
  const { t, cloud } = world(), { desk, laptop } = await pair(t, cloud);
  try {
    desk.set({ theme: 'light' }); await turnOn(desk, 'theme', 'mine');
    const { token } = await preview(laptop);
    const choice = (field: PreferenceField, use: 'account' | 'mine') => code(laptop.call('cloudPrefs.enable', { token, field, use }));
    const read = holdReply(laptop, 'query', 'preferences:current');
    const pending = choice('theme', 'account');
    await read.held;
    const queued = choice('theme', 'mine'), independent = choice('distillOff', 'mine');
    await laptop.call('cloudPrefs.stop', { field: 'theme' });
    read.release();
    assert.deepEqual(await Promise.all([pending, queued, independent]), ['PREVIEW_STALE', 'PREVIEW_STALE', 'no error']);
    assert.equal(laptop.local().theme, 'dark');
    assert.deepEqual(laptop.applied, []);
    assert.equal((await laptop.field('theme')).state, 'off');
    await synced(cloud, laptop, 'distillOff');
    const write = holdReply(laptop, 'mutation', 'preferences:set');
    const sending = code(turnOn(laptop, 'theme', 'mine'));
    await write.held;
    await laptop.call('cloudPrefs.stop', { field: 'theme' });
    write.release();
    assert.equal(await sending, 'PREVIEW_STALE');
    assert.equal((await laptop.field('theme')).state, 'off');
  } finally { desk.close(); laptop.close(); }
});

test('Stop during a conflict read keeps the local value and prevents a late apply or upload', { timeout: 15_000 }, async () => {
  const { t, cloud } = world(), { desk, laptop } = await pair(t, cloud);
  try {
    desk.set({ theme: 'light' }); await turnOn(desk, 'theme', 'mine'); await turnOn(laptop, 'theme', 'account');
    await synced(cloud, laptop, 'theme');
    await offline(laptop, false); laptop.set({ theme: 'dark' });
    await until(cloud, async () => (await laptop.field('theme')).state === 'waiting', 'offline edit');
    desk.set({ theme: 'system' });
    await until(cloud, async () => (await rows(t))[0].version === 2, 'change on the other machine');
    await offline(laptop, true);
    await until(cloud, async () => (await laptop.field('theme')).state === 'conflict', 'conflict');
    assert.equal(await code(turnOn(laptop, 'theme', 'mine')), 'PREVIEW_STALE', 'enabling again cannot bypass the conflict');
    const token = (await laptop.field('theme')).resolveToken;
    const read = holdReply(laptop, 'query', 'preferences:current');
    const resolving = code(laptop.call('cloudPrefs.resolve', { field: 'theme', token, choose: 'account' }));
    await read.held;
    const queued = code(laptop.call('cloudPrefs.resolve', { field: 'theme', token, choose: 'mine' }));
    await laptop.call('cloudPrefs.stop', { field: 'theme' });
    read.release();
    assert.equal(await resolving, 'PREVIEW_STALE');
    assert.equal(await queued, 'PREVIEW_STALE');
    assert.equal(laptop.local().theme, 'dark');
    assert.deepEqual(laptop.applied, [{ theme: 'light' }]);
    assert.equal((await rows(t))[0].version, 2);
    assert.equal((await laptop.field('theme')).state, 'off');
  } finally { desk.close(); laptop.close(); }
});

test('Stop also invalidates a pending removal and the token on its confirmation', { timeout: 15_000 }, async () => {
  const { t, cloud } = world(), { desk, laptop } = await pair(t, cloud);
  try {
    await turnOn(desk, 'theme', 'mine'); await synced(cloud, desk, 'theme');
    const token = (await desk.field('theme')).removeToken;
    const read = holdReply(desk, 'query', 'preferences:current');
    const remove = () => code(desk.call('cloudPrefs.remove', { token, field: 'theme', confirm: true }));
    const pending = remove();
    await read.held;
    await desk.call('cloudPrefs.stop', { field: 'theme' });
    read.release();
    assert.equal(await pending, 'PREVIEW_STALE');
    assert.equal(await remove(), 'PREVIEW_STALE');
    assert.equal((await rows(t))[0].write.op, 'set');
    assert.equal(prefWatches(cloud), 0);
  } finally { desk.close(); laptop.close(); }
});

test('a choice cannot outlive a local edit, a library or session change, or a sign-out', { timeout: 15_000 }, async () => {
  const { t, cloud } = world(), { desk, laptop } = await pair(t, cloud);
  try {
    desk.set({ theme: 'light' }); await turnOn(desk, 'theme', 'mine');
    for (const change of ['edit', 'switch', 'session', 'sign out']) {
      const { token } = await preview(laptop);
      const read = holdReply(laptop, 'query', 'preferences:current');
      const pending = code(laptop.call('cloudPrefs.enable', { token, field: 'theme', use: change === 'edit' ? 'mine' : 'account' }));
      await read.held;
      if (change === 'edit') laptop.set({ theme: 'system' });
      else if (change === 'switch') {
        laptop.switchTo(new Workbench(path.join(laptop.root, 'other'), path.join(laptop.root, 'private', 'kiln')));
        laptop.switchTo(laptop.libraries[0]);
      } else if (change === 'session') {
        const owner = laptop.m.service.ownerSession.bind(laptop.m.service);
        laptop.m.service.ownerSession = () => {
          const current = owner();
          return current && { ...current, session: current.session + 1 };
        };
        laptop.prefs.cloudChanged();
      } else await laptop.m.service.signOut();
      read.release();
      assert.equal(await pending, 'PREVIEW_STALE', change);
      assert.equal(laptop.local().theme, 'system');
      assert.deepEqual(laptop.applied, []);
      assert.equal((await rows(t))[0].version, 1);
    }
    assert.deepEqual(storeFiles(laptop), []);
  } finally { desk.close(); laptop.close(); }
});

test('Stop is local to the displayed enrollment and library even when its session or library access disappears', async () => {
  const { t, cloud } = world(), { desk, laptop } = await pair(t, cloud);
  try {
    const first = laptop.wb;
    await turnOn(laptop, 'theme', 'mine'); await synced(cloud, laptop, 'theme');
    const token = (await laptop.field('theme')).stopToken;
    assert.ok(token);
    const other = new Workbench(path.join(laptop.root, 'other'), path.join(laptop.root, 'private', 'kiln'));
    laptop.switchTo(other);
    await turnOn(laptop, 'theme', 'account'); await synced(cloud, laptop, 'theme');
    const svc = laptop.m.service, owner = svc.ownerSession.bind(svc), access = svc.libraryAccess.bind(svc);
    const read = holdReply(laptop, 'query', 'preferences:current');
    const pending = code(preview(laptop));
    await read.held;
    const calls = prefCalls(cloud).length;
    svc.libraryAccess = () => null;
    laptop.prefs.cloudChanged();
    const waiting = await laptop.view();
    assert.equal(waiting.status, 'waiting');
    assert.equal(waiting.fields[0].state, 'waiting');
    assert.equal(waiting.fields[0].account, null);
    assert.equal(waiting.fields[0].removeToken, null);
    assert.equal(await code(laptop.call('cloudPrefs.stop', { field: 'theme', token })), 'PREVIEW_STALE');
    assert.equal((await laptop.field('theme')).state, 'waiting');
    laptop.prefs.libraryChanging();
    assert.deepEqual((await laptop.view()).fields, []);
    assert.notEqual(await code(laptop.call('cloudPrefs.stop', { field: 'theme' })), 'no error');
    laptop.switchTo(first);
    laptop.prefs.libraryChanged();
    svc.libraryAccess = access;
    svc.ownerSession = () => null;
    laptop.prefs.cloudChanged();
    const remote = svc.remoteAccess.bind(svc), original = remote()!;
    for (const identity of [
      { ...original, convexUrl: 'https://other.convex.cloud' },
      { ...original, httpUrl: 'https://other-actions.example' },
      { ...original, accountUrl: 'https://other-account.example' },
      { ...original, device: { ...original.device, accountId: 'otheraccount' } },
      { ...original, device: { ...original.device, deviceId: 'otherdevice' } },
    ]) {
      svc.remoteAccess = () => identity;
      assert.ok((await laptop.view()).fields.every(f => f.state === 'off' && !f.stopToken));
      assert.equal(await code(laptop.call('cloudPrefs.stop', { field: 'theme', token })), 'PREVIEW_STALE');
    }
    svc.remoteAccess = remote;
    assert.equal((await laptop.field('theme')).stopToken, token, 'a reconnect leaves local Stop usable');
    await laptop.call('cloudPrefs.stop', { field: 'theme', token });
    assert.equal(prefCalls(cloud).length, calls);
    assert.equal(prefWatches(cloud), 0);
    svc.ownerSession = owner;
    laptop.prefs.cloudChanged();
    read.release();
    assert.equal(await pending, 'PREVIEW_STALE');
    assert.equal((await laptop.field('theme')).state, 'off');
    laptop.switchTo(other);
    await synced(cloud, laptop, 'theme');
    await offline(laptop, false);
    assert.equal((await laptop.view()).status, 'waiting');
    assert.equal((await laptop.field('theme')).account, null);
    await laptop.call('cloudPrefs.stop', { field: 'theme' });
    await offline(laptop, true);
    assert.equal((await laptop.field('theme')).state, 'off');
  } finally { desk.close(); laptop.close(); }
});

test('a locked keyring, damaged file or different enrollment never authorizes a local Stop or cleanup', async () => {
  const { t, cloud } = world(), { desk, laptop } = await pair(t, cloud);
  try {
    await turnOn(desk, 'theme', 'mine'); await turnOn(laptop, 'theme', 'account');
    const file = path.join(laptop.m.folder, storeFiles(laptop)[0]), original = fs.readFileSync(file);
    const other = fs.readFileSync(path.join(desk.m.folder, storeFiles(desk)[0]));
    const stop = () => code(laptop.call('cloudPrefs.stop', { field: 'theme' }));
    fs.writeFileSync(file, other);
    assert.notEqual(await stop(), 'no error', 'the live cache cannot authorize overwriting another enrollment');
    assert.deepEqual(fs.readFileSync(file), other);
    fs.writeFileSync(file, original);
    laptop.m.box.locked = true;
    laptop.restart();
    assert.deepEqual((await laptop.view()).fields, []);
    assert.notEqual(await stop(), 'no error');
    assert.deepEqual(fs.readFileSync(file), original);
    laptop.m.box.locked = false;
    fs.writeFileSync(file, '{');
    laptop.restart();
    await offline(laptop, false);
    assert.equal(await stop(), 'PREFERENCES_UNAVAILABLE');
    assert.equal(fs.readFileSync(file, 'utf8'), '{');
    fs.writeFileSync(file, other);
    assert.deepEqual((await laptop.view()).fields, []);
    assert.equal(await stop(), 'PREFERENCES_UNAVAILABLE');
    await laptop.m.service.signOut();
    assert.deepEqual(fs.readFileSync(file), other);
  } finally { desk.close(); laptop.close(); }
});

test('after a sign-out with locked keys a fresh enrollment manages its own choices without touching the previous ones', async () => {
  const { t, cloud } = world(), { desk, laptop } = await pair(t, cloud);
  try {
    await turnOn(laptop, 'theme', 'mine');
    const file = path.join(laptop.m.folder, storeFiles(laptop)[0]), original = fs.readFileSync(file);
    laptop.m.box.locked = true;
    laptop.restart();
    await laptop.m.service.signOut();
    laptop.m.box.locked = false;
    await add(cloud, t, laptop.m, 'New enrollment', 'user_ada');
    await admit(cloud, desk.m, laptop.m);
    assert.deepEqual((await laptop.view()).fields.map(f => f.state), ['off', 'off']);
    await turnOn(laptop, 'distillOff', 'mine');
    laptop.restart();
    await offline(laptop, false);
    assert.equal((await laptop.field('distillOff')).state, 'waiting');
    await laptop.call('cloudPrefs.stop', { field: 'distillOff' });
    await laptop.m.service.signOut();
    assert.deepEqual(fs.readFileSync(file), original);
    assert.deepEqual(storeFiles(laptop), [path.basename(file)]);
  } finally { desk.close(); laptop.close(); }
});

test('a failed Stop is visible and retriable, and keeps the field paused across a reconnect', async context => {
  const { t, cloud } = world(), { desk, laptop } = await pair(t, cloud);
  try {
    await turnOn(laptop, 'theme', 'mine'); await synced(cloud, laptop, 'theme');
    const token = (await laptop.field('theme')).stopToken;
    const file = path.join(laptop.m.folder, storeFiles(laptop)[0]);
    const rename = fs.renameSync;
    const failure = context.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (to === file) throw new Error('disk full');
      rename(from, to);
    });
    const stop = () => laptop.call('cloudPrefs.stop', { field: 'theme', token });
    assert.equal(await code(stop()), 'PREFERENCES_NOT_SAVED');
    failure.mock.restore();
    assert.equal((await laptop.field('theme')).state, 'problem');
    assert.equal(prefWatches(cloud), 0);
    await offline(laptop, false);
    laptop.set({ theme: 'light' });
    await offline(laptop, true);
    await cloud.settle();
    assert.equal((await laptop.field('theme')).state, 'problem');
    assert.equal(prefWatches(cloud), 0);
    assert.equal((await rows(t))[0].version, 1);
    await stop();
    laptop.restart();
    assert.equal((await laptop.field('theme')).state, 'off');
  } finally { desk.close(); laptop.close(); }
});

test('signing out during startup forgets this enrollment before its first connection', async () => {
  const { t, cloud } = world(), { desk, laptop } = await pair(t, cloud);
  try {
    await turnOn(laptop, 'theme', 'mine');
    assert.equal(storeFiles(laptop).length, 1);
    laptop.restart();
    assert.equal(laptop.m.service.state().status, 'connecting');
    await laptop.m.service.signOut();
    assert.deepEqual(storeFiles(laptop), []);
  } finally { desk.close(); laptop.close(); }
});

test('a stopped live apply cannot change the theme or discard a concurrent edit to another synced field', async () => {
  const { t, cloud } = world(), { desk, laptop } = await pair(t, cloud);
  try {
    for (const field of ['theme', 'distillOff'] as const) {
      await turnOn(desk, field, 'mine'); await turnOn(laptop, field, 'account');
      await synced(cloud, laptop, field);
    }
    laptop.beforeApply = async () => {
      laptop.beforeApply = undefined;
      laptop.set({ distillOff: ['insight'] });
      await laptop.call('cloudPrefs.stop', { field: 'theme' });
    };
    desk.set({ theme: 'light' });
    await until(cloud, () => desk.local().distillOff.join() === 'insight', 'independent edit to sync');
    await synced(cloud, laptop, 'distillOff');
    assert.equal((await laptop.field('theme')).state, 'off');
    assert.equal(laptop.local().theme, 'dark');
    assert.deepEqual(laptop.applied, []);
  } finally { desk.close(); laptop.close(); }
});

for (const denied of [false, true]) test(`Stop and sign-out cancel a queued worker apply with ${denied ? 'denied' : 'normal'} file cleanup`, { timeout: 15_000 }, async context => {
  const { t, cloud } = world(), { desk, laptop } = await pair(t, cloud);
  try {
    desk.set({ theme: 'light' }); await turnOn(desk, 'theme', 'mine');
    laptop.beforeApply = async () => { await laptop.call('cloudPrefs.stop', { field: 'theme' }); };
    assert.equal(await code(turnOn(laptop, 'theme', 'account')), 'PREVIEW_STALE');
    assert.equal(laptop.local().theme, 'dark');
    laptop.beforeApply = async () => {
      const rm = fs.rmSync;
      const blocked = [vaultFile(laptop.m.folder), settingsFile(laptop.m.folder)];
      const failure = denied && context.mock.method(fs, 'rmSync', (file: fs.PathLike, options?: fs.RmOptions) => {
        if (blocked.includes(String(file))) throw Object.assign(new Error('denied ' + file), { code: 'EACCES' });
        return rm(file, options);
      });
      try { await laptop.m.service.signOut(); }
      finally { if (failure) failure.mock.restore(); }
    };
    assert.equal(await code(turnOn(laptop, 'theme', 'account')), 'PREVIEW_STALE');
    assert.equal(laptop.local().theme, 'dark');
    assert.deepEqual(laptop.applied, []);
    assert.deepEqual(storeFiles(laptop), []);
    if (denied) {
      laptop.restart();
      assert.equal((await laptop.view()).status, 'signedOut');
      assert.equal(laptop.local().theme, 'dark');
    }
  } finally { desk.close(); laptop.close(); }
});

// What a desktop refuses from Kiln Cloud

function signWith<P extends PreferencePurpose>(signing: { d: string; x: string }, purpose: P, payload: PreferenceStatements[P]) {
  return toBase64Url(new Uint8Array(sign(null, preferenceStatement(purpose, payload), createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: signing.d, x: signing.x }, format: 'jwk' }))));
}
/** A record exactly as the desk would make it, but with any plaintext, signer or key: what a compromised server could serve. */
function forged(d: Desktop, field: PreferenceField, plain: unknown, prior: number, signing = d.m.service.libraryAccess()!.device().signing) {
  const access = d.m.service.libraryAccess()!, { accountId, deviceId } = access.device(), keyGeneration = access.keyGeneration(), version = prior + 1;
  const contentKey = new Uint8Array(randomBytes(32)), scope = { accountId, libraryFrom: 1, field, version, keyGeneration };
  const sealed = encryptPayload(toBase64Url(contentKey), utf8(JSON.stringify(plain)), preferenceAad('value', scope));
  const write: PreferenceWrite = { protocol: PREFERENCE_PROTOCOL, ...scope, prior, op: 'set', keyCheck: preferenceKeyCheck(scope, contentKey), value: valueDigest(sealed), by: deviceId, createdAt: Date.now() };
  const wrapped = encryptPayload(access.keys(keyGeneration)!.key, contentKey, preferenceAad('content-key', scope));
  return { write, signature: signWith(signing, 'preference.write', write), sealed, key: { wrapped, signature: signWith(signing, 'preference.key', preferenceKeyStatement(write, keyGeneration, wrapped, deviceId)) } };
}

test('a tampered, unknown, unsigned or rolled-back record is never applied; the machine says so and keeps its value', { timeout: 120_000 }, async t => {
  const { t: backend, cloud } = world(), step = stepper();
  const { desk, laptop } = await pair(backend, cloud);
  const patchRow = (field: PreferenceField, change: Record<string, unknown>) => backend.run(async ctx => { const row = (await ctx.db.query('preferences').collect()).find(r => r.field === field)!; await ctx.db.patch(row._id, change as never); });
  let last = '';
  const problem = async (field: PreferenceField, pattern: RegExp) => until(cloud, async () => { const f = await laptop.field(field); last = JSON.stringify(f); return f.state === 'problem' && pattern.test(f.detail); }, `the laptop to refuse: ${pattern}`, 4000, () => last);
  try {
    await step(t, 'both sync the theme', async () => {
      desk.set({ theme: 'light' }); await turnOn(desk, 'theme', 'mine'); await turnOn(laptop, 'theme', 'account');
      await synced(cloud, laptop, 'theme');
    });
    await step(t, 'a value no Kiln accepts (the server can’t read it, so it stores it): refused', async () => {
      const deskSession = desk.m.service.ownerSession()!;
      await deskSession.transport.mutation('preferences:set', forged(desk, 'theme', { protocol: 1, field: 'theme', value: 'neon' }, 1));
      await problem('theme', /doesn’t accept/);
      assert.equal(laptop.local().theme, 'light');
      await deskSession.transport.mutation('preferences:set', forged(desk, 'theme', { protocol: 1, field: 'theme', value: 'dark', path: '/home/ada' }, 2));
      await problem('theme', /doesn’t accept/);
      await deskSession.transport.mutation('preferences:set', forged(desk, 'theme', { protocol: 1, field: 'distillOff', value: 'dark' }, 3));
      await problem('theme', /doesn’t accept/);
      assert.equal(laptop.local().theme, 'light');
    });
    await step(t, 'a record re-signed by a key no machine trusts, or with its sealed value swapped: refused', async () => {
      const stranger = { d: '', x: '' };
      const { generateKeyPairSync } = await import('node:crypto');
      const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }) as { d: string; x: string };
      stranger.d = jwk.d; stranger.x = jwk.x;
      const good = forged(desk, 'theme', { protocol: 1, field: 'theme', value: 'dark' }, 4, stranger);
      await backend.run(async ctx => {
        const row = (await ctx.db.query('preferences').collect()).find(r => r.field === 'theme')!;
        await ctx.db.patch(row._id, { version: 5, write: good.write, signature: good.signature, sealed: good.sealed, keys: [{ keyGeneration: good.write.keyGeneration, wrapped: good.key.wrapped, by: good.write.by as never, signature: good.key.signature, at: Date.now() }] } as never);
      });
      await problem('theme', /isn’t signed by a machine this one trusts/);
      const real = forged(desk, 'theme', { protocol: 1, field: 'theme', value: 'dark' }, 5);
      await desk.m.service.ownerSession()!.transport.mutation('preferences:set', real);
      await until(cloud, () => laptop.local().theme === 'dark', 'a genuine record to apply again');
      await patchRow('theme', { sealed: forged(desk, 'theme', { protocol: 1, field: 'theme', value: 'system' }, 5).sealed });
      await problem('theme', /doesn’t match what was signed/);
      assert.equal(laptop.local().theme, 'dark');
    });
    await step(t, 'the record gone, an older version served again, or another value under the version already seen: refused', async () => {
      const insert = (record: ReturnType<typeof forged>) => backend.run(async ctx => {
        for (const row of await ctx.db.query('preferences').collect()) if (row.field === 'theme') await ctx.db.delete(row._id);
        await ctx.db.insert('preferences', { accountId: record.write.accountId as never, field: 'theme', libraryFrom: 1, version: record.write.version, write: record.write, signature: record.signature, author: record.write.by as never, sealed: record.sealed, keys: [{ keyGeneration: record.write.keyGeneration, wrapped: record.key.wrapped, by: record.write.by as never, signature: record.key.signature, at: Date.now() }], wrappedThrough: record.write.keyGeneration, updatedAt: Date.now() } as never);
      });
      await backend.run(async ctx => { for (const row of await ctx.db.query('preferences').collect()) if (row.field === 'theme') await ctx.db.delete(row._id); });
      await problem('theme', /older version/);
      await insert(forged(desk, 'theme', { protocol: 1, field: 'theme', value: 'system' }, 2));
      await problem('theme', /older version/);
      await insert(forged(desk, 'theme', { protocol: 1, field: 'theme', value: 'system' }, 5));
      await problem('theme', /different value for a version/);
      assert.equal(laptop.local().theme, 'dark', 'nothing was applied');
      // A genuine newer version is applied again.
      await insert(forged(desk, 'theme', { protocol: 1, field: 'theme', value: 'light' }, 6));
      await until(cloud, () => laptop.local().theme === 'light', 'a genuine newer record to apply');
      await synced(cloud, laptop, 'theme');
    });
  } finally { desk.close(); laptop.close(); }
});
