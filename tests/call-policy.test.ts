/**
 * The main process's call rules (apps/desktop/call-policy.ts): what quick search may ask for, and which worker calls made by
 * main-process Kiln Cloud services make the Cloud service read this machine's inventory again.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PALETTE_METHODS, changesInventory, inventoryRpc, paletteMayCall } from '../apps/desktop/call-policy';
import { approvedWritesAllowed, confirmSuggestion, DestinationChoices, guideBinding, guidedWritesAllowed } from '../apps/desktop/guided-policy';
import type { CloudAccess } from '../packages/cloud/access';
import type { CloudState } from '../packages/cloud/view';
import { inventorySchema, localInventorySchema, locationSchema } from '../packages/cloud/schemas';
import { REQUEST_LOCATIONS } from '../packages/protocol/requests';
import { reportTriggers } from '../packages/fleet/triggers';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'desktop', 'src');

/** Every module quick search's window loads for its own code: Palette.tsx, what it imports, and the shared start-up modules. */
function paletteModules() {
  const seen = new Set<string>(), queue = ['Palette.tsx', 'main.tsx', 'api.ts', 'diagnostics.ts', 'Loading.tsx'].map(f => path.join(src, f));
  while (queue.length) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8');
    for (const [, spec] of text.matchAll(/^import [^'"]*['"](\.\/[^'"]+)['"]/gm)) {
      // The main window's own code is loaded by main.tsx but never runs in quick search.
      if (path.basename(file) === 'main.tsx' && spec === './App') continue;
      const base = path.join(path.dirname(file), spec);
      const found = [base, `${base}.tsx`, `${base}.ts`].find(f => fs.existsSync(f) && fs.statSync(f).isFile() && /\.tsx?$/.test(f));
      if (found) queue.push(found);
    }
  }
  return [...seen];
}
function callsIn(files: string[]) {
  const methods = new Set<string>();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const [, method] of text.matchAll(/\bapi(?:<.*?>)?\(\s*['"`]([\w.]+)['"`]/g)) methods.add(method);
    for (const [, method] of text.matchAll(/\bkiln\.call(?:<.*?>)?\(\s*['"`]([\w.]+)['"`]/g)) methods.add(method);
  }
  return methods;
}

test('every call quick search’s code makes is one it may make', () => {
  const files = paletteModules();
  assert.ok(files.some(f => f.endsWith('Palette.tsx')) && files.some(f => f.endsWith('Markdown.tsx')), 'the scan follows the palette’s imports');
  const used = callsIn(files);
  for (const method of ['items.search', 'items.read', 'snapshot', 'desktop.copy', 'desktop.command', 'desktop.hide', 'desktop.openItem', 'desktop.ready', 'desktop.telemetry', 'desktop.openContentUrl']) assert.ok(used.has(method), `the scan finds ${method}`);
  assert.deepEqual([...used].filter(m => !paletteMayCall(m)), [], 'calls quick search makes but may not');
  // Nothing else is open to it: only `desktop.workbench` (bring the main window forward at an item) isn't used by it today.
  assert.deepEqual([...PALETTE_METHODS].filter(m => !used.has(m)).sort(), ['desktop.workbench']);
});

test('Kiln Cloud, share links, GitHub publishing and changes answer the main window only', () => {
  for (const method of [
    'cloud.state', 'cloud.configure', 'cloud.enroll', 'cloud.trust', 'cloud.verify', 'cloud.dontApprove', 'cloud.setApproval', 'cloud.setAccess', 'cloud.machinesSeen', 'cloud.share', 'cloud.preview', 'cloud.signOut', 'cloud.access', 'cloud.billing', 'cloud.account',
    'cloud.recoveryKey', 'cloud.allowRecovery', 'cloud.recover', 'cloud.startFresh', 'cloud.refresh', 'cloud.rename',
    'cloudSync.syncApply', 'cloudSync.rollback', 'cloudSync.adopt', 'cloudSync.publish', 'cloudPrefs.set', 'cloudLocal.rollback', 'cloudLocal.inventory',
    'cloudGuide.state', 'cloudGuide.apply', 'cloudGuide.scope', 'cloudGuide.afterApproval', 'cloudGuide.keep', 'cloudConflict.preview', 'cloudConflict.suggest', 'cloudConflict.ask', 'cloudConflict.accept', 'cloudConflict.save',
    'cloudLocal.guidedRemove', 'cloudLocal.guidedDestinations', 'cloudLocal.conflictDraft', 'cloudLocal.compare', 'cloudLocal.compareAccept', 'targets.prepareDestinations', 'targets.checkDestination',
    'share.create', 'share.open', 'approvals.publishGitHub', 'approvals.approve', 'skills.install', 'deploy.apply', 'items.create', 'items.update',
    'desktop.settings', 'desktop.attach', 'desktop.export', 'desktop.updateRestart', 'desktop.palette', 'repository.sync',
  ]) assert.equal(paletteMayCall(method), false, method);
});

test('worker calls that change what this machine would share are told; reads are not', () => {
  for (const method of reportTriggers) assert.equal(changesInventory(method, {}), true, method);
  for (const method of ['cloudLocal.keepDraft', 'cloudLocal.approve', 'cloudLocal.applyInstall', 'cloudLocal.rollback', 'cloudLocal.saveCleanedDraft', 'cloudLocal.guidedRemove', 'cloudLocal.conflictDraft', 'items.create']) assert.equal(changesInventory(method, {}), true, method);
  // Joining the account library, or a library getting its own identity, changes the library the shared inventory names.
  assert.equal(changesInventory('cloudLocal.identity', { adopt: 'a'.repeat(32), confirm: true }), true);
  assert.equal(changesInventory('cloudLocal.identity', { create: true, confirm: true }), true);
  assert.equal(changesInventory('cloudLocal.identity', {}), false);
  assert.equal(changesInventory('cloudLocal.identity', undefined), false);
  for (const method of ['cloudLocal.inventory', 'cloudLocal.catalog', 'cloudLocal.previewFreeze', 'cloudLocal.freeze', 'cloudLocal.stage', 'cloudLocal.discard', 'cloudLocal.previewIncoming', 'cloudLocal.previewInstall', 'cloudLocal.verify', 'cloudLocal.export', 'cloudLocal.preferences', 'items.read', 'items.revision']) assert.equal(changesInventory(method, {}), false, method);
});

test('a new custom destination must come from this library’s native chooser and the worker’s exact validation result', async () => {
  const choices = new DestinationChoices(), path = '/home/test/skills', place = '~/skills';
  const prepare = (place: string) => choices.prepare({ destinations: [{ place }] });
  const check = (input: string) => choices.check({ path: input }, async () => ({ place }));
  assert.doesNotThrow(() => prepare('~/.claude/skills'));
  assert.doesNotThrow(() => prepare('~/.config/opencode/skills'));
  assert.doesNotThrow(() => choices.prepare({ destinations: [{ place, targetId: '00000000-0000-4000-8000-000000000001' }] }));
  assert.throws(() => prepare(place), { code: 'INVALID_PATH' });
  await assert.rejects(check(path), { code: 'INVALID_PATH' });
  await choices.choose(async () => path);
  await assert.rejects(check(path + '/another'), { code: 'INVALID_PATH' });
  assert.deepEqual(await check(path), { place });
  await assert.rejects(check(path), { code: 'INVALID_PATH' });
  assert.doesNotThrow(() => prepare(place));
  assert.throws(() => prepare(path), { code: 'INVALID_PATH' });
  assert.throws(() => prepare(place + '/subfolder'), { code: 'INVALID_PATH' });
  assert.throws(() => choices.prepare({ destinations: [{ place, path }] }));
  choices.clear();
  assert.throws(() => prepare(place), { code: 'INVALID_PATH' });
  const pending = choices.choose(async () => path);
  choices.clear();
  assert.equal(await pending, null);
  await assert.rejects(check(path), { code: 'INVALID_PATH' });
  await choices.choose(async () => path);
  const checking = check(path);
  choices.clear();
  await assert.rejects(checking, { code: 'LIBRARY_CHANGED' });
  assert.throws(() => prepare(place), { code: 'INVALID_PATH' });
});

test('local custom locations are never valid remote install or cloud inventory locations', () => {
  assert.deepEqual([...REQUEST_LOCATIONS].sort(), ['agents', 'claude', 'codex', 'copilot']);
  for (const place of ['custom', '~/skills', '/home/test/skills']) {
    assert.equal(locationSchema.safeParse(place).success, false);
    assert.equal(inventorySchema.shape.locations.safeParse([place]).success, false);
    assert.equal(localInventorySchema.shape.locations.safeParse([place]).success, false);
  }
});

test('unattended guided writes require release trust and current operator approval, including outside the hosted pilot', () => {
  const quota = { devices: 1, storageBytes: 123 };
  const access: CloudAccess = {
    state: 'active', reason: 'self-managed', paid: true, closing: false, paused: [], accessSince: 1,
    paidThrough: null, graceEndsAt: null, deletesAt: null, allowance: quota, usage: quota,
    can: { read: true, publish: true, request: true, report: true, export: true, delete: true, revoke: true, enroll: true },
  };
  assert.equal(guidedWritesAllowed(true, false, 'active', access), true);
  assert.equal(guidedWritesAllowed(false, false, 'active', access), false);
  assert.equal(guidedWritesAllowed(true, true, 'active', access), false);
  for (const state of ['unknown', 'readOnly', 'paused', 'closed'] as const) assert.equal(guidedWritesAllowed(true, false, state, access), false);
  for (const blocked of [null, { ...access, reason: 'pilot' }, { ...access, closing: true },
    { ...access, paused: ['commands'] }, { ...access, paused: ['uploads'] },
    { ...access, can: { ...access.can, request: false } }, { ...access, can: { ...access.can, publish: false } }]) {
    assert.equal(guidedWritesAllowed(true, false, 'active', blocked), false);
  }
  // An approval made on the machine stands in for build trust and the pilot's local confirmation, never for live access or an
  // operator's pause. The hosted pilot never relays remote requests, so that standing pause is not one.
  const pilot = { ...access, reason: 'pilot', paused: ['commands'] };
  assert.equal(guidedWritesAllowed(true, true, 'active', pilot), false);
  assert.equal(approvedWritesAllowed('active', pilot), true);
  assert.equal(approvedWritesAllowed('active', access), true);
  for (const state of ['unknown', 'readOnly', 'paused', 'closed'] as const) assert.equal(approvedWritesAllowed(state, pilot), false);
  for (const blocked of [null, { ...access, paused: ['commands'] }, { ...pilot, paused: ['commands', 'uploads'] }, { ...pilot, closing: true },
    { ...pilot, can: { ...access.can, request: false } }, { ...pilot, can: { ...access.can, publish: false } }]) {
    assert.equal(approvedWritesAllowed('active', blocked), false);
  }
});

test('an agent suggestion needs fresh confirmation of just one section and cannot carry renderer text or files', async () => {
  const args = { token: 'a'.repeat(32), hunk: 3, confirm: true };
  let prompts = 0;
  const yes = async (message: string) => {
    prompts++;
    assert.match(message, /original, local and Kiln Cloud text for this section/);
    assert.equal(message.includes(args.token), false);
    return true;
  };
  for (const extra of [{ confirm: false }, { hunk: [0, 1] }, { hunk: -1 }, { files: ['secret'] }, { text: 'other content' }]) {
    await assert.rejects(confirmSuggestion({ ...args, ...extra }, yes));
  }
  assert.equal(prompts, 0);
  await assert.rejects(confirmSuggestion(args, async () => false), { code: 'AGENT_CANCELLED' });
  assert.deepEqual(await confirmSuggestion(args, yes), args);
  assert.deepEqual(await confirmSuggestion({ ...args, hunk: 4 }, yes), { ...args, hunk: 4 });
  assert.equal(prompts, 2);
});

test('reporting and heartbeat notices do not wake guided sync, while a changed trust or connection does', () => {
  const state: Extract<CloudState, { status: 'connected' }> = {
    status: 'connected', ready: true, approval: false, account: 'Test', name: 'Office', keyId: 'test', online: true,
    machines: [{ id: 'test-device', self: true, keyId: 'test', name: 'Office', platform: 'linux', appVersion: '1',
      online: true, access: 'change', code: 'test', status: 'trusted', sharing: null, addedAt: 1, lastSeenAt: 1 }],
    sharing: { enabled: true, guided: true, status: 'waiting', locations: ['agents'], skills: [], excluded: [],
      sharedAt: null, later: false, removalPending: false },
    comparison: { rows: [], totals: { rows: 0, matching: 0, incomplete: 0, drift: 0, accountOnly: 0 } },
  };
  const first = guideBinding(state, 1, 1, 'active', true, true);
  state.machines[0].lastSeenAt = 2;
  state.machines[0].sharing = { locations: ['agents'], reportedAt: 2, complete: true };
  state.sharing.status = 'shared'; state.sharing.sharedAt = 2;
  assert.equal(guideBinding(state, 1, 1, 'active', true, true), first);
  // Presence and renames are read live. Each wake used to rescan the whole library.
  assert.equal(guideBinding({ ...state, machines: state.machines.map(m => ({ ...m, online: false, name: 'Renamed' })) }, 1, 1, 'active', true, true), first);
  assert.notEqual(guideBinding(state, 2, 1, 'active', true, true), first);
  assert.notEqual(guideBinding(state, 1, 2, 'active', true, true), first);
  assert.notEqual(guideBinding(state, 1, 1, 'active', false, true), first);
  assert.notEqual(guideBinding({ ...state, online: false }, 1, 1, 'active', true, true), first);
  // An approval here may install once an operator's pause lifts, even on a build that can't write on its own.
  assert.notEqual(guideBinding(state, 1, 1, 'active', true, false), first);
  // Allowing another machine more or less here decides what is installed, so it has to be checked again at once.
  state.machines[0].access = 'view';
  assert.notEqual(guideBinding(state, 1, 1, 'active', true, true), first);
  state.machines[0].access = 'change';
  state.machines[0].status = 'unverified';
  assert.notEqual(guideBinding(state, 1, 1, 'active', true, true), first);
});

test('each successful change is told once, as it finishes; a failed call and a read are not', async () => {
  const told: string[] = [], calls: string[] = [];
  const rpc = inventoryRpc(async (method, args) => {
    calls.push(method);
    if ((args as { fail?: boolean }).fail) throw Object.assign(new Error('Changed meanwhile.'), { code: 'STATE_CHANGED' });
    told.push(`during ${method}`);
    return { ok: method };
  }, () => told.push('changed'));
  // A sync batch: the first install lands, the second fails; the first still counts.
  assert.deepEqual(await rpc('cloudLocal.previewInstall', {}), { ok: 'cloudLocal.previewInstall' });
  assert.deepEqual(await rpc('cloudLocal.applyInstall', {}), { ok: 'cloudLocal.applyInstall' });
  await assert.rejects(rpc('cloudLocal.applyInstall', { fail: true }), { code: 'STATE_CHANGED' });
  assert.deepEqual(await rpc('cloudLocal.verify', {}), { ok: 'cloudLocal.verify' });
  assert.deepEqual(await rpc('cloudLocal.rollback', {}), { ok: 'cloudLocal.rollback' });
  assert.deepEqual(told, ['during cloudLocal.previewInstall', 'during cloudLocal.applyInstall', 'changed', 'during cloudLocal.verify', 'during cloudLocal.rollback', 'changed']);
  assert.deepEqual(calls, ['cloudLocal.previewInstall', 'cloudLocal.applyInstall', 'cloudLocal.applyInstall', 'cloudLocal.verify', 'cloudLocal.rollback']);
});
