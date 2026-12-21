/**
 * Kiln Cloud keys on Linux desktops Chromium doesn't recognise (apps/desktop/password-store.ts): Kiln asks for the Secret Service
 * itself, so a start without the launcher's --password-store (an update's restart) still reads this machine's keys, and a saved
 * preference outlasts updates. And when kept keys can't be read, the sidebar says so instead of losing its Kiln Cloud button
 * (apps/desktop/src/CloudQuick.tsx).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { chromiumDefaultStore, desktopSettingsFile, linuxPasswordStore, readPasswordStorePreference } from '../apps/desktop/password-store';
import { electronSecretBox } from '../packages/cloud/vault';
import type { CloudState } from '../packages/cloud/view';

// The desktop renderer's modules expect the window Electron gives them, and import styles only the bundler reads;
// rendering to a string needs neither.
registerHooks({ load: (url, context, next) => url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context) });
(globalThis as { window?: unknown }).window ??= { addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; } };
const { CloudQuick } = await import('../apps/desktop/src/CloudQuick');

test('window managers Chromium leaves without a keyring get the Secret Service', () => {
  for (const env of [
    { XDG_CURRENT_DESKTOP: 'Hyprland', DESKTOP_SESSION: 'omarchy' },
    { XDG_CURRENT_DESKTOP: 'sway' },
    { XDG_CURRENT_DESKTOP: 'i3' },
    { XDG_CURRENT_DESKTOP: 'LXQt' },
    { DESKTOP_SESSION: 'default' },
    {},
  ]) {
    assert.equal(chromiumDefaultStore(env), 'basic', JSON.stringify(env));
    assert.deepEqual(linuxPasswordStore(env, null, 'auto'), { source: 'automatic', store: 'gnome-libsecret', append: 'gnome-libsecret' }, JSON.stringify(env));
  }
});

test('desktops Chromium recognises keep its own choice, KWallet included, so keys saved there stay readable', () => {
  const cases: [Record<string, string>, 'libsecret' | 'kwallet'][] = [
    [{ XDG_CURRENT_DESKTOP: 'GNOME' }, 'libsecret'],
    [{ XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }, 'libsecret'],
    [{ XDG_CURRENT_DESKTOP: 'sway:GNOME' }, 'libsecret'],
    [{ XDG_CURRENT_DESKTOP: 'X-Cinnamon' }, 'libsecret'],
    [{ XDG_CURRENT_DESKTOP: 'XFCE' }, 'libsecret'],
    [{ XDG_CURRENT_DESKTOP: 'COSMIC' }, 'libsecret'],
    [{ DESKTOP_SESSION: 'mate' }, 'libsecret'],
    [{ DESKTOP_SESSION: 'xfce4' }, 'libsecret'],
    [{ GNOME_DESKTOP_SESSION_ID: 'this-is-deprecated' }, 'libsecret'],
    [{ XDG_CURRENT_DESKTOP: 'KDE', KDE_SESSION_VERSION: '6' }, 'kwallet'],
    [{ DESKTOP_SESSION: 'kde-plasma' }, 'kwallet'],
    [{ KDE_FULL_SESSION: 'true' }, 'kwallet'],
  ];
  for (const [env, store] of cases) {
    assert.equal(chromiumDefaultStore(env), store, JSON.stringify(env));
    assert.deepEqual(linuxPasswordStore(env, null, 'auto'), { source: 'automatic', store: 'electron-default', append: null }, JSON.stringify(env));
  }
});

test('a --password-store at launch wins over the saved preference, which wins over the automatic choice', () => {
  const hyprland = { XDG_CURRENT_DESKTOP: 'Hyprland' }, kde = { XDG_CURRENT_DESKTOP: 'KDE', KDE_SESSION_VERSION: '6' };
  assert.deepEqual(linuxPasswordStore(hyprland, 'basic', 'kwallet6'), { source: 'command-line', store: 'basic', append: null });
  assert.deepEqual(linuxPasswordStore(hyprland, 'kwallet6', 'auto'), { source: 'command-line', store: 'kwallet6', append: null });
  // A KWallet user on Hyprland, and a Secret Service user on KDE: the saved choice outlasts an update's restart.
  assert.deepEqual(linuxPasswordStore(hyprland, null, 'kwallet6'), { source: 'setting', store: 'kwallet6', append: 'kwallet6' });
  assert.deepEqual(linuxPasswordStore(kde, null, 'gnome-libsecret'), { source: 'setting', store: 'gnome-libsecret', append: 'gnome-libsecret' });
});

test('the saved preference: only a known store counts, anything else is automatic', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-password-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = desktopSettingsFile(root);
  assert.equal(file, path.join(root, 'desktop-settings.json'));
  const saved = (text: string) => { fs.writeFileSync(file, text); return readPasswordStorePreference(file); };
  assert.equal(readPasswordStorePreference(file), 'auto', 'no file');
  for (const store of ['gnome-libsecret', 'kwallet', 'kwallet5', 'kwallet6']) assert.equal(saved(JSON.stringify({ linuxPasswordStore: store })), store);
  assert.equal(saved('{"linuxPasswordStore":"auto"}'), 'auto');
  assert.equal(saved('{"linuxPasswordStore":"basic"}'), 'auto', 'never a store without protection');
  assert.equal(saved('{"linuxPasswordStore":"Kwallet6"}'), 'auto');
  assert.equal(saved('{"linuxPasswordStore":'), 'auto', 'damaged');
  assert.equal(saved('null'), 'auto');
  assert.equal(saved(JSON.stringify({ linuxPasswordStore: 'kwallet6', padding: 'x'.repeat(5000) })), 'auto', 'too large');
  fs.rmSync(file); fs.mkdirSync(file);
  assert.equal(readPasswordStorePreference(file), 'auto', 'a folder');
});

test('the first keyring check says once which store Electron picked, and nothing is read before it', () => {
  const events: [string, Record<string, unknown>][] = [];
  let reads = 0;
  const box = electronSecretBox({ isEncryptionAvailable: () => { reads++; return true; }, encryptString: s => Buffer.from(s), decryptString: b => b.toString(),
    getSelectedStorageBackend: () => 'gnome_libsecret' }, 'linux', (event, fields) => events.push([event, fields]));
  assert.equal(reads, 0);
  assert.equal(box.unavailable(), null);
  assert.equal(box.unavailable(), null);
  assert.deepEqual(events, [['keyring.checked', { available: true, backend: 'gnome_libsecret' }]]);
  const locked: typeof events = [];
  electronSecretBox({ isEncryptionAvailable: () => false, encryptString: s => Buffer.from(s), decryptString: b => b.toString(), getSelectedStorageBackend: () => 'gnome_libsecret' },
    'linux', (event, fields) => locked.push([event, fields])).unavailable();
  assert.deepEqual(locked, [['keyring.checked', { available: false, backend: 'gnome_libsecret' }]]);
});

test('the sidebar keeps its Kiln Cloud button while this machine’s keys are kept but can’t be read', () => {
  const render = (state: CloudState | null) => renderToString(createElement(CloudQuick, { state, error: '', machines: () => {}, onSaved: async () => {} }));
  const locked = render({ status: 'unavailable', reason: 'No keyring was found.', stored: true });
  assert.match(locked, /aria-label="Kiln Cloud sync status: Keys locked\. Opens Machines"/, 'a screen reader hears the state too');
  assert.match(locked, /Keys locked/);
  assert.match(locked, /data-attention="true"/);
  assert.match(locked, /title="No keyring was found\."/);
  assert.doesNotMatch(locked, /aria-haspopup/, 'it opens Machines, where Try again and Forget… are');
  assert.match(render({ status: 'recovery', reason: 'Kiln couldn’t decrypt them.' }), /aria-label="Kiln Cloud sync status: Keys can’t be read\. Opens Machines"/);
  // Nothing is kept: the sidebar offers Connect to Kiln Cloud instead (Cloud.tsx canSignIn).
  assert.equal(render({ status: 'unavailable', reason: 'No keyring was found.', stored: false }), '');
  assert.equal(render({ status: 'signedOut' }), '');
  assert.equal(render(null), '');
});
