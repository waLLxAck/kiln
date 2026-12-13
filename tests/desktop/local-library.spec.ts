import { test, expect, _electron as electron } from '@playwright/test';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import { Workbench } from '../../packages/domain/workbench';
import type { Snapshot } from '../../packages/protocol/schema';
import { ghCalls, offlineEnv } from './offline';

/** A loopback server that answers nothing and counts every request and connection upgrade it sees. */
async function listener() {
  const seen: string[] = [];
  const server = http.createServer((request, response) => { seen.push(`${request.method} ${request.url}`); response.statusCode = 503; response.end(); });
  server.on('upgrade', (request, socket) => { seen.push(`UPGRADE ${request.url}`); socket.destroy(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

test('fresh Cloud sign-in explicitly starts the eligible local library and opens Machines without GitHub or enrollment', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-welcome-cloud-'));
  const library = path.join(root, 'library'), site = await listener();
  const env = offlineEnv(root, library, { KILN_CLOUD_CONVEX_URL: site.url, KILN_CLOUD_HTTP_URL: site.url, KILN_CLOUD_ACCOUNT_URL: site.url });
  const app = await electron.launch({ args: ['.', '--password-store=basic'], env });
  try {
    const page = await app.firstWindow();
    const snapshot = () => page.evaluate(() => window.kiln.call<Snapshot>('snapshot'));
    const local = page.getByRole('region', { name: 'Local library' });
    const signIn = local.getByRole('button', { name: 'Sign in to Kiln Cloud' });
    await expect(signIn).toBeVisible();
    await expect(local).toContainText(library);
    await expect(local.getByRole('button', { name: 'Start with a local library' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Connect GitHub/ })).toBeVisible();
    expect((await snapshot()).repository.local).toBeUndefined();

    // The folder can become ineligible while the welcome screen is open. The domain still has the last word.
    const other = path.join(library, 'other.txt');
    fs.writeFileSync(other, 'unrelated');
    await signIn.click();
    await expect(local.getByRole('alert')).toContainText('holds other files');
    expect((await snapshot()).repository.local).toBeUndefined();
    fs.unlinkSync(other);
    await signIn.click();
    const dialog = page.getByRole('dialog', { name: 'Add this machine to Kiln Cloud' });
    await expect(dialog.getByRole('textbox', { name: /Name this machine/ })).toHaveValue(/^(Linux|Windows|macOS) machine$/);
    await expect(dialog.getByRole('button', { name: 'Continue in browser' })).toBeEnabled();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('heading', { name: 'Machines' })).toBeVisible();
    expect(await snapshot()).toMatchObject({ root: library, repository: { local: true, ready: false } });
    expect(ghCalls(root)).toEqual([]);
    expect(site.seen).toEqual([]);
  } finally {
    await app.close(); await site.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a local library in a build with Kiln Cloud, signed out: Machines offers adding this machine and contacts nothing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-local-cloud-'));
  const library = path.join(root, 'library');
  const env = offlineEnv(root, library);
  // Chosen earlier on this machine, as Setup's "Start with a local library" does.
  const wb = new Workbench(library, env.KILN_LOCAL); try { wb.useLocally(); } finally { wb.close(); }
  const convex = await listener(), account = await listener();
  // Basic password store: the system keyring is never touched; nothing is stored while signed out anyway.
  const app = await electron.launch({ args: ['.', '--password-store=basic'], env: { ...env, KILN_CLOUD_CONVEX_URL: convex.url, KILN_CLOUD_ACCOUNT_URL: account.url } });
  try {
    const page = await app.firstWindow();
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    await expect(nav).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Set up your Kiln repository' })).toHaveCount(0);
    const choice = path.join(wb.local, 'library-mode.json'), before = fs.readFileSync(choice, 'utf8');
    const dialog = page.getByRole('dialog', { name: 'Add this machine to Kiln Cloud' });
    await nav.getByRole('button', { name: 'Sign in to Kiln Cloud' }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    expect(fs.readFileSync(choice, 'utf8')).toBe(before);
    await expect(page.getByRole('tab', { name: /This machine/ })).toBeVisible();
    const add = page.getByRole('button', { name: /Add this machine to Kiln Cloud/ });
    await expect(add).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect to your own server' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Report now' })).toHaveCount(0);
    await expect(page.getByText(/Couldn’t reach GitHub|no GitHub remote/)).toHaveCount(0);
    // The dialog explains what joining means; closing it starts nothing (no browser, no enrollment).
    await add.click();
    await expect(dialog).toBeVisible();
    const actions = new URL(convex.url);
    actions.port = String(Number(actions.port) + 1);
    for (const address of [convex.url, actions.origin, account.url]) await expect(dialog).toContainText(address);
    await expect(dialog).toContainText('No GitHub needed');
    await dialog.getByRole('button', { name: 'Close dialog' }).click();
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => window.kiln.call<{ status: string }>('cloud.state').then(state => state.status))).toBe('signedOut');
    await page.waitForTimeout(1000);
    expect(convex.seen).toEqual([]);
    expect(account.seen).toEqual([]);
    expect(ghCalls(root)).toEqual([]);
  } finally {
    await app.close(); await convex.close(); await account.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Machines reviews a self-managed server offline, pins it until restart and can restore local use', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-own-server-'));
  const library = path.join(root, 'library'), env = offlineEnv(root, library);
  const wb = new Workbench(library, env.KILN_LOCAL); try { wb.useLocally(); } finally { wb.close(); }
  const api = await listener(), site = await listener();
  const file = path.join(env.KILN_LOCAL, 'cloud/server.json');
  const origins = { convexUrl: api.url, httpUrl: site.url, accountUrl: site.url };
  const launch = () => electron.launch({ args: ['.', '--password-store=basic'], env });
  let app = await launch();
  const show = async () => {
    const page = await app.firstWindow();
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Machines' }).click();
    await page.getByRole('button', { name: 'Connect to your own server', exact: true }).click();
    return page;
  };
  const review = (accept: boolean) => app.evaluateHandle(({ dialog }, yes) => {
    const calls: Electron.MessageBoxOptions[] = [];
    dialog.showMessageBox = async (...args: [Electron.BaseWindow, Electron.MessageBoxOptions] | [Electron.MessageBoxOptions]) => {
      calls.push(args.length === 2 ? args[1] : args[0]);
      return { response: yes ? 1 : 0, checkboxChecked: false };
    };
    return calls;
  }, accept);
  try {
    const page = await show(), prompt = await review(false);
    const form = page.getByRole('dialog', { name: 'Connect to your own server' });
    await form.getByLabel('API origin').fill(api.url);
    await form.getByLabel('HTTP actions origin').fill(site.url + '/bad');
    await form.getByLabel('Account origin').fill(site.url);
    const check = form.getByRole('button', { name: 'Review addresses…' });
    await check.click();
    await expect(form.getByRole('alert')).toContainText('HTTP actions origin');
    expect(await prompt.jsonValue()).toHaveLength(0);
    await form.getByLabel('HTTP actions origin').fill(site.url);
    await check.click();
    await expect.poll(async () => (await prompt.jsonValue()).length).toBe(1);
    const [options] = await prompt.jsonValue();
    expect(options.cancelId).toBe(0);
    expect(options.defaultId).toBe(0);
    expect(options.detail).toContain(api.url);
    expect(options.detail?.split(site.url)).toHaveLength(3);
    expect(fs.existsSync(file)).toBe(false);
    await review(true);
    await check.click();
    await expect(page.getByText('Server choice saved.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in to Kiln Cloud' })).toHaveCount(0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(origins);
    expect(await page.evaluate(() => window.kiln.call<{ status: string }>('cloud.state').then(s => s.status))).toBe('unconfigured');
    await app.close();
    app = await launch();
    const next = await show();
    await expect(next.getByLabel('API origin')).toHaveValue(api.url);
    await expect(next.getByLabel('HTTP actions origin')).toHaveValue(site.url);
    await next.getByRole('button', { name: 'Cancel', exact: true }).click();
    await next.getByRole('button', { name: /Add this machine to Kiln Cloud/ }).click();
    await expect(next.getByRole('dialog')).toContainText(api.url);
    await expect(next.getByRole('dialog')).toContainText(site.url);
    await next.getByRole('button', { name: 'Cancel', exact: true }).click();
    await next.getByRole('button', { name: 'Connect to your own server', exact: true }).click();
    await review(true);
    await next.getByRole('button', { name: 'Restore default…' }).click();
    await expect(next.getByText('Server choice saved.')).toBeVisible();
    await expect(next.getByRole('button', { name: 'Sign in to Kiln Cloud' })).toHaveCount(0);
    expect(fs.existsSync(file)).toBe(false);
    expect(await next.evaluate(() => window.kiln.call<{ status: string }>('cloud.state').then(s => s.status))).toBe('signedOut');
    expect(api.seen).toEqual([]);
    expect(site.seen).toEqual([]);
    expect(ghCalls(root)).toEqual([]);
  } finally {
    await app.close(); await api.close(); await site.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
