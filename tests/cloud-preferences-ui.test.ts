/**
 * Settings → Sync settings without a browser (apps/desktop/src/CloudPreferencesView.tsx): the card and the choice show only what
 * each state allows, say what is sent and what never is before anything is, offer both values in a conflict, and carry nothing but
 * display text and tokens from the main process (packages/cloud/preferences.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import type { PreferenceFieldView, PreferencesPreview, PreferencesView } from '../packages/cloud/preferences';

// The desktop renderer's modules expect the window Electron gives them; rendering to a string needs only its shape.
(globalThis as { window?: unknown }).window ??= { addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; } };
const { CloudPreferencesChoice, CloudPreferencesPanel, NEVER_SYNCED } = await import('../apps/desktop/src/CloudPreferencesView');

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, '’').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map(m => ({ label: text(m[1]).trim(), disabled: /\sdisabled=""/.test(m[0]) })).filter(b => b.label);
const actions = { open() {}, stop() {}, resolve() {}, remove() {}, dismiss() {}, refresh() {} };
const field = (over: Partial<PreferenceFieldView>): PreferenceFieldView => ({ field: 'theme', label: 'Theme', state: 'off', local: 'Dark', account: null, since: null, detail: '', stopToken: null, resolveToken: null, removeToken: null, ...over });
const panel = (view: Partial<PreferencesView>, busy = false) => renderToString(createElement(CloudPreferencesPanel, { view: { status: 'ready', reason: '', fields: [], notices: [], ...view }, busy, error: '', actions }));

test('the card: hidden without Kiln Cloud, a hint when signed out, and says what syncs and what never does', () => {
  assert.equal(panel({ status: 'hidden' }), '');
  let html = panel({ status: 'signedOut', reason: 'Sign in to Kiln Cloud (Machines) to sync your theme and distillation types between your machines.' });
  assert.match(text(html), /Sign in to Kiln Cloud/);
  assert.deepEqual(buttons(html), [], 'nothing to choose before signing in');
  assert.match(text(html), /Only the theme and which distillation types/);
  for (const never of ['local paths', 'quick-search shortcut', 'launch at login', 'agents, models', 'YouTube', 'credentials and permissions']) assert.ok(NEVER_SYNCED.includes(never) && text(html).includes(never), never);
  assert.match(text(html), /Signing in never turns syncing on/);
  html = panel({ status: 'waiting', reason: 'Waiting for Kiln Cloud.' });
  assert.deepEqual(buttons(html), []);
});

test('the card: each field’s state with only the actions it allows; a conflict offers both values and three choices', () => {
  let html = panel({ fields: [field({}), field({ field: 'distillOff', label: 'Distillation types', local: 'All types' })] });
  assert.deepEqual(buttons(html).map(b => b.label), ['Choose what to sync…'], 'nothing is synced, so only the choice is offered');
  assert.match(text(html), /This machine: Dark/);
  assert.equal(text(html).includes('Kiln Cloud: '), false, 'no account value is read before syncing is turned on');

  html = panel({ fields: [field({ state: 'synced', account: 'Dark', since: 1, removeToken: 'a'.repeat(32) })] });
  assert.deepEqual(buttons(html).map(b => b.label), ['Stop syncing here', 'Remove from Kiln Cloud…', 'Choose what to sync…']);
  assert.match(text(html), /Synced/);

  html = panel({ fields: [field({ state: 'conflict', local: 'Light', account: 'Follow system', detail: 'Changed here and on another machine. Nothing was overwritten: choose which to keep.', resolveToken: 'b'.repeat(32), removeToken: 'a'.repeat(32) })] });
  assert.match(text(html), /This machine: Light/); assert.match(text(html), /Kiln Cloud: Follow system/);
  assert.deepEqual(buttons(html).map(b => b.label).slice(0, 4), ['Keep this machine’s', 'Use Kiln Cloud’s', 'Keep them different', 'Stop syncing here']);
  assert.equal(html.includes('b'.repeat(32)), false, 'tokens stay in the handlers, never in the page');

  html = panel({ fields: [field({ state: 'kept', account: 'Light' })] });
  assert.deepEqual(buttons(html).map(b => b.label), ['Sync again…', 'Stop syncing here', 'Choose what to sync…']);
  html = panel({ fields: [field({ state: 'problem', detail: 'Kiln Cloud shows an older version of this setting than this machine has seen, so nothing was changed.' })] });
  assert.match(text(html), /older version/);
  html = panel({ fields: [field({ state: 'synced' })], notices: ['Theme was removed from Kiln Cloud on another machine, so this machine stopped syncing it and kept its own.'] });
  assert.match(text(html), /stopped syncing it and kept its own/);
  assert.ok(buttons(html).some(b => b.label === 'Dismiss'));
  assert.deepEqual(buttons(panel({ fields: [field({ state: 'conflict', resolveToken: 'b'.repeat(32) })] }, true)).filter(b => !b.disabled).map(b => b.label), ['Stop syncing here']);
});

test('waiting shows local controls for synced and kept settings even while busy, with no hosted values or actions', () => {
  const html = panel({ status: 'waiting', reason: 'Waiting for Kiln Cloud.', fields: [
    field({ state: 'waiting', stopToken: 'c'.repeat(32) }),
    field({ state: 'kept', field: 'distillOff', label: 'Distillation types', local: 'All types', stopToken: 'd'.repeat(32) }),
  ] }, true);
  assert.match(text(html), /Theme Waiting This machine: Dark/);
  assert.match(text(html), /Distillation types Kept different here This machine: All types/);
  assert.deepEqual(buttons(html), Array(2).fill({ label: 'Stop syncing here', disabled: false }));
  assert.doesNotMatch(html, /[cd]{32}|Kiln Cloud: |Check Kiln Cloud again/);
});

test('the choice: both values side by side per setting, explicit buttons for whose value wins, and removal asks first', () => {
  const preview: PreferencesPreview = { token: 'c'.repeat(32), expiresAt: 0, fields: [
    { field: 'theme', label: 'Theme', local: 'Dark', account: 'Light', accountState: 'value', detail: '', same: false, mode: 'off', removeToken: 'd'.repeat(32) },
    { field: 'distillOff', label: 'Distillation types', local: 'All types', account: null, accountState: 'none', detail: 'Not in Kiln Cloud yet. Turning it on sends this machine’s value.', same: false, mode: 'off', removeToken: null },
  ] };
  const render = (p: PreferencesPreview, confirmRemove: string | null = null, busy = false) => renderToString(createElement(CloudPreferencesChoice, {
    preview: p, choices: p.fields.map(f => field({ field: f.field, state: f.mode === 'off' ? 'off' : 'synced' })),
    busy, error: '', confirmRemove, onEnable() {}, onStop() {}, onRemove() {}, onAskRemove() {}, onClose() {},
  }));
  // The Modal renders its dialog closed on the server; its content is what matters here.
  let html = render(preview);
  assert.match(text(html), /This machine: Dark Kiln Cloud: Light/);
  assert.match(text(html), /This machine: All types Kiln Cloud: Nothing yet/);
  assert.deepEqual(buttons(html).map(b => b.label), ['Use this machine’s everywhere', 'Use Kiln Cloud’s here', 'Remove from Kiln Cloud…', 'Turn on and send this machine’s']);
  assert.match(text(html), /this machine and this library only/);
  html = render(preview, 'theme');
  assert.match(text(html), /Every machine stops syncing it and keeps its own value/);
  assert.deepEqual(buttons(html).map(b => b.label).slice(0, 4), ['Use this machine’s everywhere', 'Use Kiln Cloud’s here', 'Cancel', 'Remove']);
  html = render({ ...preview, fields: [{ ...preview.fields[0], same: true, mode: 'off' }, { ...preview.fields[1], mode: 'sync' }] }, null, true);
  assert.deepEqual(buttons(html).map(b => b.label), ['Turn on', 'Remove from Kiln Cloud…', 'Stop syncing here']);
  assert.deepEqual(buttons(html).filter(b => !b.disabled).map(b => b.label), ['Stop syncing here']);
  html = render({ ...preview, fields: [{ ...preview.fields[0], account: null, accountState: 'removed', removeToken: null }] });
  assert.match(text(html), /Kiln Cloud: Removed/);
  assert.equal(html.includes('c'.repeat(32)), false, 'the choice’s token stays in the handler');
});
