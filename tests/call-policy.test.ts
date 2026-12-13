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
    'cloud.state', 'cloud.configure', 'cloud.enroll', 'cloud.trust', 'cloud.verify', 'cloud.share', 'cloud.preview', 'cloud.signOut', 'cloud.access', 'cloud.billing', 'cloud.account',
    'cloud.recoveryKey', 'cloud.allowRecovery', 'cloud.recover', 'cloud.startFresh', 'cloud.refresh', 'cloud.rename',
    'cloudSync.syncApply', 'cloudSync.rollback', 'cloudSync.adopt', 'cloudSync.publish', 'cloudPrefs.set', 'cloudLocal.rollback', 'cloudLocal.inventory',
    'share.create', 'share.open', 'approvals.publishGitHub', 'approvals.approve', 'skills.install', 'deploy.apply', 'items.create', 'items.update',
    'desktop.settings', 'desktop.attach', 'desktop.export', 'desktop.updateRestart', 'desktop.palette', 'repository.sync',
  ]) assert.equal(paletteMayCall(method), false, method);
});

test('worker calls that change what this machine would share are told; reads are not', () => {
  for (const method of reportTriggers) assert.equal(changesInventory(method, {}), true, method);
  for (const method of ['cloudLocal.keepDraft', 'cloudLocal.approve', 'cloudLocal.applyInstall', 'cloudLocal.rollback', 'cloudLocal.saveCleanedDraft', 'items.create']) assert.equal(changesInventory(method, {}), true, method);
  // Joining the account library, or a library getting its own identity, changes the library the shared inventory names.
  assert.equal(changesInventory('cloudLocal.identity', { adopt: 'a'.repeat(32), confirm: true }), true);
  assert.equal(changesInventory('cloudLocal.identity', { create: true, confirm: true }), true);
  assert.equal(changesInventory('cloudLocal.identity', {}), false);
  assert.equal(changesInventory('cloudLocal.identity', undefined), false);
  for (const method of ['cloudLocal.inventory', 'cloudLocal.catalog', 'cloudLocal.previewFreeze', 'cloudLocal.freeze', 'cloudLocal.stage', 'cloudLocal.discard', 'cloudLocal.previewIncoming', 'cloudLocal.previewInstall', 'cloudLocal.verify', 'cloudLocal.export', 'cloudLocal.preferences', 'items.read', 'items.revision']) assert.equal(changesInventory(method, {}), false, method);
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
