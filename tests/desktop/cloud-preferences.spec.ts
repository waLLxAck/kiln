import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { Workbench } from '../../packages/domain/workbench';
import type { Snapshot } from '../../packages/protocol/schema';
import type { PreferenceFieldView, PreferencesView } from '../../packages/cloud/preferences';
import { offlineEnv } from './offline';

async function windows(app: ElectronApplication) {
  const main = await app.firstWindow();
  await expect(main.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  const opened = app.waitForEvent('window');
  await main.evaluate(() => window.kiln.call('desktop.palette'));
  const palette = await opened;
  await expect(palette.getByRole('combobox', { name: 'Quick search' })).toBeVisible();
  return { main, palette };
}
const theme = (page: Page, value: string) => expect(page.locator('html')).toHaveAttribute('data-theme', value);
const snapshot = (page: Page) => page.evaluate(() => window.kiln.call<Snapshot>('snapshot'));

test('offline Stop stays actionable during a long call and older replies cannot put the choice back', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-preference-controls-')), home = path.join(root, 'home');
  const env = offlineEnv(root, path.join(root, 'library'), { HOME: home, USERPROFILE: home, KILN_HOST_DATA: path.join(root, 'host') });
  const backend = fork(path.resolve('tests/desktop/renderer-backend.ts'), { execArgv: ['--import', 'tsx'], env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const replies = new Map<number, (reply: unknown) => void>();
  let sequence = 0, app: ElectronApplication | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    backend.on('message', (reply: { ready?: boolean; id: number }) => {
      if (reply.ready) resolve();
      else { replies.get(reply.id)?.(reply); replies.delete(reply.id); }
    });
    backend.once('exit', code => reject(new Error(`Backend exited (${code})`)));
  });
  const theme: PreferenceFieldView = { field: 'theme', label: 'Theme', local: 'Light', state: 'waiting', since: 1, detail: '', account: null, stopToken: 'a'.repeat(32), resolveToken: null, removeToken: null };
  let view: PreferencesView = { status: 'waiting', reason: 'Waiting for Kiln Cloud.', fields: [theme], notices: [] };
  const stops: unknown[] = [];
  try {
    await ready;
    app = await electron.launch({ args: [path.resolve('tests/desktop/renderer-host.cjs')], env });
    const page = await app.firstWindow();
    await page.exposeFunction('__kilnCall', (method: string, args: unknown) => {
      if (method === 'cloud.state') return { ok: true, data: { status: 'unconfigured' } };
      if (method === 'cloudPrefs.state' || method === 'cloudPrefs.resolve') return { ok: true, data: view };
      if (method === 'cloudPrefs.stop') {
        stops.push(args);
        view = { ...view, fields: [{ ...theme, state: 'off', since: null, stopToken: null }] };
        return { ok: true, data: view };
      }
      return new Promise(resolve => { const id = ++sequence; replies.set(id, resolve); backend.send({ id, method, args }); });
    });
    // Hold the reply in the window so we can release it and flush the renderer deterministically.
    await page.addInitScript(`window.kiln = { platform: 'linux', call: async (method, args = {}) => {
      const reply = await window.__kilnCall(method, args);
      if (method === 'cloudPrefs.resolve' || (method === 'cloudPrefs.state' && window.holdState)) {
        window.holdState = false;
        await new Promise(resolve => window.addEventListener('release', resolve, { once: true }));
      }
      if (!reply.ok) throw new Error(reply.error.message);
      return reply.data;
    } };`);
    await page.goto('kiln://app/index.html');
    await page.getByRole('button', { name: 'Settings & repository' }).click();
    const card = page.getByRole('region', { name: 'Sync settings' });
    const stop = card.getByRole('button', { name: 'Stop syncing here' });
    await expect(card).toContainText('Waiting for Kiln Cloud.');
    await expect(card.getByRole('button')).toHaveCount(1);
    await stop.click();
    await expect(card).toContainText('Not synced');
    expect(stops).toEqual([{ field: 'theme', token: theme.stopToken }]);

    view = { ...view, status: 'ready', reason: '', fields: [{ ...theme, state: 'conflict', account: 'Dark', resolveToken: 'b'.repeat(32) }] };
    await page.evaluate(() => window.dispatchEvent(new Event('kiln:cloud-changed')));
    const resolve = card.getByRole('button', { name: 'Use Kiln Cloud’s' });
    await resolve.click();
    await expect(resolve).toBeDisabled();
    await page.evaluate(() => { Object.assign(window, { holdState: true }); window.dispatchEvent(new Event('kiln:cloud-changed')); });
    await page.waitForFunction(() => Reflect.get(window, 'holdState') === false);
    await stop.click();
    await expect(card).toContainText('Not synced');
    await page.evaluate(async () => {
      window.dispatchEvent(new Event('release'));
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    });
    await expect(card).toContainText('Not synced');
    await expect(stop).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Choose what to sync…' })).toBeEnabled();
    expect(stops).toHaveLength(2);
    expect(await app.evaluate(() => Reflect.get(globalThis, 'blockedRequests'))).toEqual([]);
  } finally {
    await app?.close();
    if (backend.connected) backend.disconnect();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('both windows follow the current library after a local toggle, attach and restart, even with an old global theme', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-library-theme-'));
  const first = path.join(root, 'first'), second = path.join(root, 'second'), home = path.join(root, 'home');
  const env = offlineEnv(root, first, { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'), XDG_DATA_HOME: path.join(home, '.local/share') });
  let app: ElectronApplication | undefined;
  try {
    for (const library of [first, second]) {
      const wb = new Workbench(library, env.KILN_LOCAL);
      try { wb.useLocally(); wb.saveSettings({ theme: 'light' }); } finally { wb.close(); }
    }
    app = await electron.launch({ args: ['.', '--password-store=basic'], env });
    const { main, palette } = await windows(app);
    await theme(palette, 'light');
    await main.getByRole('button', { name: 'Toggle theme', exact: true }).click();
    await theme(main, 'dark');
    await theme(palette, 'dark');
    // A profile from an earlier release. Neither window should use it for the second library.
    await main.evaluate(() => localStorage.setItem('kiln-theme', 'dark'));
    await main.evaluate(root => window.kiln.call('desktop.attach', { root }), second);
    await theme(main, 'light');
    await theme(palette, 'light');
    await main.getByRole('button', { name: 'Settings & repository' }).click();
    await expect(main.locator('select[name=theme]')).toHaveValue('light');
    await app.close(); app = undefined;

    // Let the normal saved library selection decide which library opens this time.
    app = await electron.launch({ args: ['.', '--password-store=basic'], env: { ...env, KILN_LIBRARY: '' } });
    const restarted = await windows(app);
    expect((await snapshot(restarted.main)).root).toBe(second);
    await theme(restarted.main, 'light');
    await theme(restarted.palette, 'light');
    await restarted.main.evaluate(root => window.kiln.call('desktop.attach', { root }), first);
    await theme(restarted.main, 'dark');
    await theme(restarted.palette, 'dark');

    // All local writers must merge their own changes in the worker.
    await restarted.main.evaluate(() => Promise.all([
      window.kiln.call('desktop.theme', { theme: 'light' }),
      window.kiln.call('settings.distill', { types: ['prompt', 'tool', 'technique', 'resource', 'instruction'] }),
      window.kiln.call('desktop.agentSettings', { codexModel: 'fixture-model', codexEffort: 'high' }),
      window.kiln.call('settings.youtube', { youtubeBrowser: 'firefox', youtubeBrowserProfile: 'fixture' }),
    ]));
    expect((await snapshot(restarted.main)).settings).toMatchObject({ theme: 'light', distillOff: ['insight'], codexModel: 'fixture-model', youtubeBrowserProfile: 'fixture' });
    await theme(restarted.main, 'light');
    await theme(restarted.palette, 'light');

    // Updating the theme replaces only its control. A draft shortcut must survive the refresh.
    await restarted.main.getByRole('button', { name: 'Settings & repository' }).click();
    const shortcut = restarted.main.locator('input[name=shortcut]');
    await shortcut.fill('Alt+Shift+K');
    await restarted.main.evaluate(() => window.kiln.call('desktop.theme', { theme: 'system' }));
    await expect(restarted.main.locator('select[name=theme]')).toHaveValue('system');
    await expect(shortcut).toHaveValue('Alt+Shift+K');
    for (const colorScheme of ['dark', 'light'] as const) {
      for (const page of [restarted.main, restarted.palette]) {
        await page.emulateMedia({ colorScheme });
        await theme(page, colorScheme);
      }
    }
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
