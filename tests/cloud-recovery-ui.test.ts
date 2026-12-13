/**
 * Recovery in the interfaces, without a browser: the desktop's locked-library tile and recovery key note and dialog
 * (apps/desktop/src/CloudRecovery.tsx), and the account site's locked-library card (apps/account/src/Recovery.tsx). Each shows
 * only the actions the state allows, and nothing in them can carry a key, a secret or a path: they get display data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { LockedLibraryCard, LoseMachines, askedFrom, type LockedDevice } from '../apps/account/src/Recovery';
import type { CloudLibraryLock, CloudRecoveryKey } from '../packages/cloud/view';

// The desktop renderer's modules expect the window Electron gives them; rendering to a string needs only its shape.
(globalThis as { window?: unknown }).window ??= { addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; } };
const { LockedLibrary, RecoveryKeyDialog, RecoveryNote, recoveryHint, recoveryNeedsAttention } = await import('../apps/desktop/src/CloudRecovery');

const noop = async () => {};
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, '’').replace(/\s+/g, ' ');
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map(m => ({ label: text(m[1]).trim(), disabled: /\sdisabled=""/.test(m[0]) }));

test('desktop: a locked library offers recovery only with a recovery key, and each step only after the person allowed it', () => {
  const lock = (over: Partial<CloudLibraryLock>): CloudLibraryLock => ({ locked: true, recoverable: true, recoveryId: 'ABCD-EFGH-JKMN-PQRS', recoveryCreatedAt: 0, allowed: null, working: false, ...over });
  const render = (library: CloudLibraryLock) => renderToString(createElement(LockedLibrary, { library, keyId: 'WXYZ-0000-1111-2222', perform: noop, onMessage: () => {} }));

  let html = render(lock({}));
  assert.match(text(html), /Your library is locked/);
  assert.match(text(html), /ABCD-EFGH-JKMN-PQRS/);
  assert.match(text(html), /this machine is WXYZ-0000-1111-2222/);
  assert.deepEqual(buttons(html).map(b => b.label), ['Allow recovery…', 'Start over…'], 'nothing happens here before the account site allows it');

  html = render(lock({ allowed: 'recover' }));
  assert.deepEqual(buttons(html).map(b => b.label), ['Choose recovery key…', 'Start over…']);
  assert.match(text(html), /Allowed\. Choose the recovery key file/);

  html = render(lock({ allowed: 'reset' }));
  assert.deepEqual(buttons(html).map(b => b.label), ['Allow recovery…', 'Start a new library…']);
  assert.match(html, /button danger/);

  html = render(lock({ recoverable: false, recoveryId: null }));
  assert.match(text(html), /the account has no recovery key/);
  assert.deepEqual(buttons(html).map(b => b.label), ['Allow a new library…']);

  html = render(lock({ allowed: 'recover', working: true }));
  assert.match(text(html), /Working…/);
  assert.ok(buttons(html).every(b => b.disabled), 'nothing can be started twice');
});

test('desktop: the recovery key note and dialog follow its state, and never show a key or a file', () => {
  const key = (over: Partial<CloudRecoveryKey>): CloudRecoveryKey => ({ state: 'ready', recoveryId: 'ABCD-EFGH-JKMN-PQRS', createdAt: Date.UTC(2026, 11, 1), removedSince: false, canMake: true, ...over });
  assert.equal(recoveryNeedsAttention(key({})), false);
  assert.equal(recoveryNeedsAttention(key({ state: 'none', recoveryId: null })), true);
  assert.equal(recoveryNeedsAttention(key({ removedSince: true })), true);
  assert.equal(recoveryNeedsAttention(key({ state: 'unverified' })), true);
  assert.equal(recoveryNeedsAttention(key({ problem: 'Another machine made a recovery key at the same time.' })), true);
  assert.equal(recoveryNeedsAttention(undefined), false);
  assert.match(recoveryHint(key({ state: 'none' })), /None yet/);
  assert.match(recoveryHint(key({ removedSince: true })), /make a new one/);

  assert.match(text(renderToString(createElement(RecoveryNote, { recoveryKey: key({ state: 'none', recoveryId: null }), onOpen: () => {} }))), /No recovery key yet/);
  assert.match(text(renderToString(createElement(RecoveryNote, { recoveryKey: key({ removedSince: true }), onOpen: () => {} }))), /A machine was removed since the recovery key was made/);
  assert.match(text(renderToString(createElement(RecoveryNote, { recoveryKey: key({ problem: 'Another machine made a recovery key at the same time, so the file you just saved opens nothing.' }), onOpen: () => {} }))), /opens nothing/);

  const dialog = (k: CloudRecoveryKey) => renderToString(createElement(RecoveryKeyDialog, { recoveryKey: k, onClose: () => {}, perform: noop, onMessage: () => {} }));
  let html = dialog(key({ state: 'none', recoveryId: null, createdAt: null }));
  assert.match(text(html), /This account has no recovery key/);
  assert.deepEqual(buttons(html).filter(b => b.label !== '').map(b => b.label), ['Close', 'Make a recovery key…']);
  html = dialog(key({}));
  assert.match(text(html), /ABCD-EFGH-JKMN-PQRS/);
  assert.match(text(html), /The newest library key is sealed to it/);
  assert.ok(buttons(html).some(b => b.label === 'Make a new recovery key…' && !b.disabled));
  html = dialog(key({ state: 'saving', canMake: false }));
  assert.match(text(html), /Kiln Cloud doesn’t have it yet/);
  assert.ok(buttons(html).some(b => b.label === 'Make a new recovery key…' && b.disabled), 'one at a time');
  html = dialog(key({ removedSince: true }));
  assert.match(text(html), /A machine was removed since this recovery key was made/);
});

test('account site: a locked library lists waiting machines, with recovery only when a recovery key exists', () => {
  const now = Date.UTC(2026, 11, 12, 10);
  const devices: LockedDevice[] = [
    { id: 'pendingone', keyId: 'AAAA-BBBB-CCCC-DDDD', status: 'pending', createdAt: now - 60_000, allowed: null },
    { id: 'pendingtwo', keyId: 'EEEE-FFFF-GGGG-HHHH', status: 'pending', createdAt: now - 60_000, allowed: { purpose: 'recover', expiresAt: now + 300_000 } },
    { id: 'goneone', keyId: 'JJJJ-KKKK-MMMM-NNNN', status: 'revoked', createdAt: now - 86_400_000 },
  ];
  const card = (recovery: { recoveryId: string; createdAt: number; current: boolean } | null, asked: ReturnType<typeof askedFrom> = null) =>
    renderToString(createElement(LockedLibraryCard, { devices, recovery, now, asked, onAllow: () => {} }));
  let html = card({ recoveryId: 'ABCD-EFGH-JKMN-PQRS', createdAt: now - 86_400_000, current: true }, { device: 'pendingone', allow: 'recover' });
  assert.match(text(html), /Your library is locked/);
  assert.match(text(html), /ABCD-EFGH-JKMN-PQRS/);
  assert.equal((html.match(/<tr class="asked"/g) ?? []).length, 1, 'the machine Kiln asked from is marked');
  assert.match(text(html), /Kiln asked from this machine/);
  assert.match(text(html), /To recover until/);
  assert.doesNotMatch(text(html), /JJJJ-KKKK-MMMM-NNNN/, 'removed machines aren’t offered');
  assert.deepEqual(buttons(html).map(b => b.label), ['Allow recovery', 'Allow a new library…', 'Allow recovery', 'Allow a new library…']);
  html = card(null);
  assert.match(text(html), /no recovery key, so the library can’t be recovered/);
  assert.deepEqual(buttons(html).map(b => b.label), ['Allow a new library…', 'Allow a new library…']);
  // An expired permission isn't shown as one.
  assert.doesNotMatch(text(renderToString(createElement(LockedLibraryCard, { devices, recovery: null, now: now + 600_000, asked: null, onAllow: () => {} }))), /until/);

  assert.deepEqual(askedFrom('?device=abc123&allow=recover'), { device: 'abc123', allow: 'recover' });
  assert.equal(askedFrom('?device=abc123&allow=everything'), null);
  assert.equal(askedFrom('?device=../../x&allow=reset'), null);
  assert.match(text(renderToString(createElement(LoseMachines, { recovery: null }))), /no recovery key yet.*never starts a new library by itself/i);
  assert.match(text(renderToString(createElement(LoseMachines, { recovery: { recoveryId: 'ABCD-EFGH-JKMN-PQRS', createdAt: now, current: false } }))), /isn’t sealed to it yet/);
});
