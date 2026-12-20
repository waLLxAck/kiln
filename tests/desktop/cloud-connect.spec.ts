import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CloudState } from '../../packages/cloud/view';
import { offlineEnv } from './offline';

// Real renderer and local library. The test stands in for the Cloud IPC methods, never for a web sign-in.
test('hosted Cloud starts only on Connect, survives delayed replies and retries, and shows this machine linking by itself', async ({}, info) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-connect-')), home = path.join(root, 'home');
  const env = offlineEnv(root, path.join(root, 'library'), {
    HOME: home, USERPROFILE: home, KILN_HOST_DATA: path.join(root, 'host'), KILN_TEST_WELCOME: '1',
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
  });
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
  try {
    await ready;
    app = await electron.launch({ args: [path.resolve('tests/desktop/renderer-host.cjs')], env });
    const page = await app.firstWindow();
    const calls: string[] = [], starts: unknown[] = [];
    const server = { active: { convexUrl: 'https://api.example', httpUrl: 'https://http.example', accountUrl: 'https://account.example' }, hostedPilot: true, custom: false, restart: false };
    const keyId = 'ABCD-EFGH-JKMN-PQRS', name = 'Linux machine';
    let cloud: CloudState = { status: 'signedOut' };
    const changed = () => page.evaluate(() => window.dispatchEvent(new Event('kiln:cloud-changed')));
    await page.exposeFunction('__kilnCall', (method: string, args: unknown) => {
      calls.push(method);
      if (method === 'cloud.state') return { ok: true, data: { ...cloud, server } };
      if (method === 'cloud.enroll') {
        starts.push(args);
        if (starts.length === 1) return { ok: false, message: 'Late failure after Cancel' };
        if (starts.length === 2) return { ok: false, message: 'Couldn’t reach Kiln Cloud.' };
        cloud = { status: 'enrolling', handoff: 'browser', name, keyId, expiresAt: Date.now() + 600_000 };
        return { ok: true, data: cloud };
      }
      if (method === 'cloud.useCode') {
        expect(args).toEqual({ name, keyId });
        cloud = { status: 'enrolling', code: 'ABCD-5678', name, keyId, expiresAt: Date.now() + 600_000 };
        return { ok: true, data: cloud };
      }
      if (method === 'cloud.cancel') { cloud = { status: 'signedOut' }; return { ok: true, data: cloud }; }
      if (method === 'cloud.reopen') return { ok: true, data: cloud };
      return new Promise(resolve => { const id = ++sequence; replies.set(id, resolve); backend.send({ id, method, args }); });
    });
    // Hold the first start and one state read in the window. Release after cancellation and a new click.
    await page.addInitScript(`window.kiln = { platform: 'linux', call: async (method, args = {}) => {
      const reply = await window.__kilnCall(method, args);
      if (reply.message === 'Late failure after Cancel' || (method === 'cloud.state' && window.holdState)) {
        window.holdState = false;
        await new Promise(resolve => window.addEventListener('release', resolve, { once: true }));
      }
      if (!reply.ok) throw new Error(reply.message);
      return reply.data;
    } };`);
    await page.goto('kiln://app/index.html');
    const welcome = page.getByRole('region', { name: 'Local library' });
    const action = { name: 'Connect to Kiln Cloud', exact: true };
    await expect(welcome).toContainText(/invite only.*Google.*non-sensitive test data/);
    await expect(welcome.getByRole('button', { name: 'Start with a local library' })).toBeEnabled();
    expect(calls.filter(m => /^(github|cloud)\./.test(m) && m !== 'cloud.state')).toEqual([]);
    const twice = (button: HTMLElement) => { button.click(); button.click(); };
    await welcome.getByRole('button', action).evaluate(twice);
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Opening your browser');
    await expect.poll(() => starts).toEqual([{ name }]);
    expect(calls.filter(m => m === 'repository.useLocally')).toHaveLength(1);
    expect(calls.indexOf('repository.useLocally')).toBeLessThan(calls.indexOf('cloud.enroll'));
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    const connect = nav.getByRole('button', action);
    await expect(connect).toContainText('Invite only');
    await expect(page.getByRole('button', { name: 'Connect to your own server' })).toBeVisible();
    await nav.getByRole('button', { name: 'Library', exact: true }).click();
    await connect.evaluate(twice);
    await expect(dialog.getByRole('alert')).toContainText('Couldn’t reach Kiln Cloud');
    expect(starts).toHaveLength(2);
    await dialog.getByRole('button', { name: 'Try again' }).click();
    const fallback = dialog.getByRole('button', { name: 'Use a code instead' });
    await expect(fallback).toBeVisible();
    await expect(dialog).toContainText(/Google account.*this computer.*comes back to the front/i);
    await expect(dialog).not.toContainText(/ABCD|one-time code|fingerprint|https:|Approve|Name this machine/);
    expect(calls).not.toContain('cloud.useCode');
    await fallback.evaluate(twice);
    await expect(dialog.getByLabel('Code ABCD-5678')).toBeVisible();
    expect(calls.filter(m => m === 'cloud.useCode')).toHaveLength(1);
    await expect(dialog).toContainText(/rename.*invited Google account.*one-time code.*Approve.*ABCD-EFGH-JKMN-PQRS.*non-sensitive test data/);
    await expect(dialog).not.toContainText(/https:|Continue in browser|Name this machine/);
    await dialog.getByText('What connecting shares').click();
    await expect(dialog).toContainText(/public keys.*links to your other machines by itself.*encrypted library and synced settings.*can’t change another machine until you allow that there.*Remote requests and email delivery are unavailable/);
    await dialog.getByRole('button', { name: 'Open the page again' }).click();
    await expect.poll(() => calls.filter(m => m === 'cloud.reopen')).toHaveLength(1);
    expect(starts).toHaveLength(3);
    await page.evaluate(() => { Object.assign(window, { holdState: true }); window.dispatchEvent(new Event('kiln:cloud-changed')); });
    await page.waitForFunction(() => Reflect.get(window, 'holdState') === false);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await nav.getByRole('button', { name: 'Library', exact: true }).click();
    await page.evaluate(async () => {
      window.dispatchEvent(new Event('release'));
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    });
    await expect(dialog).toHaveCount(0);
    await expect(nav.getByRole('button', { name: 'Library', exact: true })).toHaveClass(/active/);
    expect(calls.filter(m => m === 'cloud.cancel')).toHaveLength(2);
    // A saved server choice always gets explicit review, even if it happens to name this very pilot.
    server.custom = true;
    await changed();
    await expect(connect).toContainText('Review server details');
    await connect.click();
    for (const address of Object.values(server.active)) await expect(dialog).toContainText(address);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect(starts).toHaveLength(3);
    server.custom = false;
    await changed();
    await expect(connect).toContainText('Invite only');
    await connect.click();
    await expect(fallback).toBeVisible();
    cloud = { status: 'signedOut', notice: 'Adding this machine timed out. Start again when you’re ready.' };
    await changed();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(/Adding this machine timed out/)).toBeVisible();
    await connect.click();
    await expect(fallback).toBeVisible();
    cloud = { status: 'enrolling', handoff: 'confirming', name, keyId, expiresAt: Date.now() + 120_000 };
    await changed();
    await expect(fallback).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Add this machine' })).toHaveCount(0);
    cloud = { ...cloud, handoff: 'adding' };
    await changed();
    await expect(dialog).toContainText('Adding this machine');
    await expect(dialog).not.toContainText(/code|ABCD/);
    await expect(dialog).not.toContainText(/confirm/i);
    cloud = { status: 'pending', code: 'ABCD-EFGH', name, keyId, account: 'i•••@example.com', online: true,
      sharing: { enabled: false, locations: [], skills: [], excluded: [], later: false, sharedAt: null, status: 'off', removalPending: false } };
    await changed();
    // Nothing left to confirm: it says which account, what it waits for and that there is nothing to do here.
    await expect(dialog).toContainText('Linking this machine');
    await expect(dialog).toContainText('i•••@example.com');
    await expect(dialog).toContainText(/Open Kiln on one of your other machines.*links by itself.*nothing to do here/);
    await expect(dialog).toContainText('ABCD-EFGH');
    await expect(dialog.getByRole('button', { name: 'Use another account' })).toBeVisible();
    await expect(dialog).not.toContainText(/Trust|Confirm/);
    await page.screenshot({ path: info.outputPath('linking.png'), animations: 'disabled' });
    await dialog.getByRole('button', { name: 'Continue in the background' }).click();
    await changed();
    await expect(dialog).toHaveCount(0);
    await expect(connect).toHaveCount(0);
    await expect(page.locator('.cloud-linking')).toContainText('This one links by itself');
    await page.getByRole('button', { name: 'Kiln Cloud sync status' }).click();
    await expect(dialog).toContainText('Linking this machine…');
    await expect(dialog).toContainText('Open Kiln on one of your other machines');
    await page.screenshot({ path: info.outputPath('linking-status.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    cloud = { ...cloud, status: 'connecting' };
    await changed();
    await expect(page.locator('.fleet-share-state')).toContainText('Connecting');
    await page.getByRole('button', { name: 'Kiln Cloud', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'Rename this machine…' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Remote requests…' })).toHaveCount(0);
    expect(calls.filter(m => m.startsWith('cloudRemote.'))).toEqual([]);
    expect(starts).toEqual(Array(5).fill({ name }));
    expect(calls.filter(m => m.startsWith('github.'))).toEqual([]);
    expect(await app.evaluate(() => Reflect.get(globalThis, 'blockedRequests'))).toEqual([]);
  } finally {
    await app?.close();
    if (backend.connected) backend.disconnect();
    if (backend.exitCode === null && backend.signalCode === null) await new Promise(resolve => backend.once('exit', resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
