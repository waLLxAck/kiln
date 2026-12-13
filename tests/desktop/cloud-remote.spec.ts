import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { offlineEnv } from './offline';

test('Machines sends, reviews, retries only failures and verifies receipts between two local Cloud doubles', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-remote-ui-'));
  const env = offlineEnv(root, path.join(root, 'library'), { KILN_TEST_TMP: root, HOME: path.join(root, 'home') });
  const child = fork(path.resolve('tests/desktop/cloud-remote-backend.ts'), { execArgv: ['--import', 'tsx'], env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const waiting = new Map<number, (reply: any) => void>();
  let sequence = 0, app: ElectronApplication | undefined, currentPage: Page | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    child.on('message', (reply: any) => {
      if (reply.changed) void currentPage?.evaluate(() => window.dispatchEvent(new Event('kiln:cloud-changed'))).catch(() => {});
      else if (reply.ready) resolve();
      else { waiting.get(reply.id)?.(reply); waiting.delete(reply.id); }
    });
    child.once('exit', code => reject(new Error('Fixture exited with ' + code)));
  });
  const call = (method: string, args = {}) => new Promise<unknown>((resolve, reject) => {
    const id = ++sequence;
    waiting.set(id, reply => reply.ok ? resolve(reply.data) : reject(new Error(reply.error)));
    child.send({ id, method, args });
  });
  const errors: string[] = [], sends: string[][] = [], previews: any[] = [];
  try {
    await ready;
    app = await electron.launch({ args: [path.resolve('tests/desktop/renderer-host.cjs')], env: { ...env, KILN_HOST_DATA: path.join(root, 'host') } });
    const page = currentPage = await app.firstWindow();
    page.on('pageerror', e => errors.push(e.message));
    await page.exposeFunction('__kilnCall', (method: string, args: any) => {
      if (method.startsWith('fixture.')) throw new Error('Fixture controls are private');
      if (method === 'cloudRemote.send') sends.push(args.keys);
      if (method === 'cloudRemote.preview') previews.push(args);
      return call(method, args);
    });
    await page.addInitScript('window.kiln = { platform: "linux", call: (method, args = {}) => window.__kilnCall(method, args) };');
    const button = (name: string | RegExp) => page.getByRole('button', { name, exact: true });
    const visit = async (device: 'desk' | 'laptop') => {
      await page.goto('about:blank');
      await call('fixture.' + device);
      await page.goto('kiln://app/index.html');
      await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Machines' }).click();
      if (device === 'desk') await page.getByRole('tab', { name: /Laptop/ }).click();
    };
    const settings = async () => {
      await button('Kiln Cloud').click();
      await page.getByRole('menuitem', { name: 'Remote requests…' }).click();
    };
    const toggle = page.getByRole('checkbox', { name: /Allow remote requests/ });
    await visit('laptop'); await settings();
    await expect(toggle).not.toBeChecked();
    await expect(page.getByText(/Only inventory refreshes are available/)).toBeVisible();
    await toggle.click(); await expect(toggle).toBeChecked();
    await button('Give a machine permission…').click();
    const install = page.getByRole('checkbox', { name: /Ask to install/ });
    await expect(install).toBeDisabled();
    await button('Give permission…').click();
    await expect(button('Revoke')).toBeVisible();
    await button('Close').last().click();

    await visit('desk');
    await button('Request inventory refresh').click();
    await call('fixture.ready');
    await visit('laptop');
    await button('Review…').click();
    await button('Decline').click();
    await expect(button('Review…')).toHaveCount(0);
    await call('fixture.allowSigned');
    await settings();
    await expect(page.getByText(/declined/i).first()).toBeVisible();
    await button('Give a machine permission…').click();
    await install.check();
    await expect(button('Give permission…')).toBeDisabled();
    await page.getByRole('checkbox', { name: /Agents ·/ }).check();
    await button('Give permission…').click();
    await expect(install).toHaveCount(0);
    await call('fixture.eligible');
    await visit('desk');
    await expect(page.getByText('Declined', { exact: true })).toBeVisible();
    await button('Preview installs…').click();
    const choose = page.getByRole('checkbox', { name: /Install .* in Agents/ });
    await choose.check();
    const filter = page.getByRole('dialog').getByLabel('Filter by name');
    await filter.fill('hide-the-selection');
    await expect(button('Request all eligible (0)')).toBeDisabled();
    await expect(button('Request selected (0)')).toBeDisabled();
    await filter.clear();
    await button('Request selected (1)').click();
    await call('fixture.ready');
    await visit('laptop');
    await button('Review…').click();
    await page.getByRole('button', { name: /scripts\/check.sh/ }).click();
    await expect(page.getByText(/echo check/).first()).toBeVisible();
    await call('fixture.failOnce');
    await button('Install…').click();
    await expect(button('Review…')).toHaveCount(0);
    await visit('desk');
    await button('Retry failed (1)…').click();
    await expect(choose).toBeChecked();
    await expect(page.getByRole('dialog').getByRole('columnheader')).toHaveCount(3);
    await button('Request all eligible (1)').click();
    expect(previews.at(-1)?.retryBatch).toMatch(/^[a-f0-9]{32}$/);
    expect(sends).toHaveLength(2);
    expect(sends[0]).toHaveLength(1);
    expect(sends[1]).toEqual(sends[0]);
    await call('fixture.ready');
    await visit('laptop'); await button('Review…').click(); await button('Install…').click();
    await expect(button('Review…')).toHaveCount(0);
    await visit('desk');
    const verified = page.locator('.remote-entry.ok').first();
    await verified.getByText('Signed result').click();
    await expect(verified.getByText(/Receipt digest/)).toBeVisible();
    await visit('laptop'); await settings();
    await button('Revoke').click();
    await expect(button('Revoke')).toHaveCount(0);
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    expect(await call('fixture.prompts')).toEqual(['enable', 'grant', 'grant', 'install', 'install']);
    expect(errors).toEqual([]);
    expect(await app.evaluate(() => (globalThis as any).blockedRequests)).toEqual([]);
  } finally {
    await app?.close().catch(() => {});
    if (child.connected) child.disconnect();
    if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => child.once('exit', resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
