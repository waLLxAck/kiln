import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SyncView } from '../../packages/cloud/sync';
import type { GuideBulkInput, GuideBulkPreview } from '../../packages/cloud/guided-contract';
import type { Item } from '../../packages/protocol/schema';
import { desk, guideState, mini, rule, self, skill } from '../guide-ui-fixture';
import { offlineEnv } from './offline';

type Reply = { id: number; ok: boolean; data?: unknown; error?: { message: string } };

// The real renderer and local worker. The host blocks network requests and the account replies are deterministic.
test('Library combines scope, stages and search, reviews selected skills once and drops Cloud data when the account changes', async ({}, info) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-library-cloud-')), home = path.join(root, 'home');
  const env = offlineEnv(root, path.join(root, 'library'), {
    HOME: home, USERPROFILE: home, KILN_HOST_DATA: path.join(root, 'host'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
  });
  const backend = fork(path.resolve('tests/desktop/renderer-backend.ts'), { env, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const waiting = new Map<number, (reply: Reply) => void>();
  let next = 0, app: ElectronApplication | undefined;
  const local = (method: string, args: unknown) => new Promise<Reply>(resolve => {
    const id = ++next; waiting.set(id, resolve); backend.send({ id, method, args });
  });
  const state = guideState();
  state.setup = 'complete';
  const cloud = { status: 'connected', account: 'test', keyId: self, name: 'Work laptop', ready: true, online: true,
    machines: state.devices.map(d => ({ ...d, self: d.id === self, name: d.label, platform: 'linux', status: 'trusted', access: 'change', code: '0000-0000', sharing: null })),
    sharing: { status: 'off', locations: [], skills: [], excluded: [] }, comparison: { rows: [], totals: {} } };
  const remote = skill('docker', 'Container tools', 'cloud');
  const view: SyncView = { status: 'ready', access: 'active', readOnly: false, reason: '', error: '', rows: [remote], queue: [],
    library: { identity: 'library', adoptable: [], unavailable: 0 }, usage: null, github: false, holdWarnings: 0, targets: [], refreshedAt: 1 };
  const previews: GuideBulkInput[] = [], writes: unknown[] = [], errors: string[] = [];
  let plan: GuideBulkPreview;
  try {
    await new Promise<void>((resolve, reject) => {
      backend.on('message', (reply: Reply & { ready?: boolean }) => {
        if (reply.ready) return resolve();
        waiting.get(reply.id)?.(reply); waiting.delete(reply.id);
      });
      backend.once('exit', code => reject(new Error(`Library worker exited (${code})`)));
    });
    async function create(title: string, name: string, source: 'both' | 'local') {
      const item = (await local('items.create', { title, kind: 'skill',
        content: `---\nname: ${name}\ndescription: Test the Library.\n---\n\n# Notes\nReview changes.\n` })).data as Item;
      const row = skill(item.id, title, source);
      row.local!.revision = item.revision;
      if (row.cloud.current) row.local!.approved = row.cloud.current.revision = item.revision;
      else row.local!.approved = null;
      view.rows.push(row);
      return item;
    }
    const core = await create('Review changes', 'review', 'both');
    const assigned = await create('Release notes', 'release', 'both');
    const draft = await create('Personal notes', 'notes', 'local');
    await local('items.create', { title: 'Write an outline', kind: 'prompt', content: 'Outline the requested topic.' });
    state.rules[core.id] = rule({ variants: { [mini]: { revision: 'b'.repeat(64), base: 'c'.repeat(64) } } });
    state.rules[assigned.id] = rule({ scope: 'selected', included: [desk] });
    state.localOnly = [draft.id];
    state.reports = { [core.id]: { seq: 1, devices: { [desk]: 'current' }, revisions: { [desk]: [core.revision] } } };
    app = await electron.launch({ args: [path.resolve('tests/desktop/renderer-host.cjs')], env });
    const page = await app.firstWindow();
    page.on('pageerror', error => errors.push(error.message));
    const changed = () => page.evaluate(() => window.dispatchEvent(new Event('kiln:cloud-changed')));
    const ok = (data: unknown) => ({ ok: true, data });
    await page.exposeFunction('__kilnCall', async (method: string, args: unknown) => {
      switch (method) {
        case 'cloud.state': return ok(cloud);
        case 'cloud.access': case 'cloudRemote.view': return ok(null);
        case 'cloudSync.state': return ok(view);
        case 'cloudGuide.state': case 'cloudGuide.refresh': case 'cloudGuide.cancel': return ok(state);
        case 'cloudGuide.bulkPreview': {
          const request = args as GuideBulkInput;
          previews.push(request);
          const steps = request.itemIds.map(itemId => {
            const row = view.rows.find(r => r.itemId === itemId)!;
            return { itemId, action: 'assign' as const, title: row.title, revision: row.cloud.current!.revision, targetIds: [], problem: '', detail: 'Assign to Core.' };
          });
          plan = { ...state, token: 'review-token', expiresAt: Date.now() + 60_000, steps, before: state.rules,
            rules: Object.fromEntries(request.itemIds.map(id => [id, rule()])) };
          return ok(plan);
        }
        case 'cloudGuide.apply':
          writes.push(args);
          state.version++; Object.assign(state.rules, plan.rules);
          state.outcomes = plan.steps.map(s => ({ ...s, ok: true, detail: 'Saved' }));
          return ok(state);
      }
      return local(method, args);
    });
    await page.addInitScript(`window.kiln = { platform: 'linux', call: async (method, args = {}) => {
      const reply = await window.__kilnCall(method, args);
      if (!reply.ok) throw new Error(reply.error.message);
      return reply.data;
    } };`);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 940));
    await page.goto('kiln://app/index.html');
    const filters = page.locator('.distribution-filters'), bar = page.getByRole('toolbar'), dialog = page.getByRole('dialog');
    const filter = (name: string) => filters.getByRole('button', { name, exact: true }).click();
    const button = (name: string) => bar.getByRole('button', { name, exact: true });
    const titles = page.locator('.item-card .item-title');
    const remoteDetails = page.getByRole('button', { name: 'Machines and versions for Container tools' });
    const search = page.getByRole('combobox', { name: 'Search library' });
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    await expect(remoteDetails).toContainText('Selected machines');
    await expect(titles).toHaveCount(4);
    await expect(page.locator('.item-card:has-text("Write an outline") .skill-badges')).toHaveCount(0);
    await page.evaluate(() => document.documentElement.dataset.theme = 'light');
    await expect(nav.locator('.nav-item.active .nav-count')).toHaveText('5');
    await page.screenshot({ path: info.outputPath('library.png'), scale: 'css' });
    await filter('Core');
    await expect(titles).toHaveText([core.title]);
    await expect(remoteDetails).toHaveCount(0);
    await titles.first().click();
    const detail = page.getByRole('region', { name: 'Machines and versions' });
    await expect(detail).toContainText(`Reported ${core.revision.slice(0, 8)}`);
    await expect(detail).toContainText('Saved customization bbbbbbbb based on cccccccc');
    await detail.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('versions.png'), scale: 'css' });
    await page.keyboard.press('Escape');
    await filter('Local only');
    await expect(titles).toHaveText([draft.title]);
    await nav.getByRole('button', { name: /Drafts/ }).click();
    await expect(titles).toHaveText([draft.title]);
    await expect(remoteDetails).toHaveCount(0);
    await nav.getByRole('button', { name: /Library/ }).click();
    await filter('Selected machines');
    await expect(titles).toHaveText([assigned.title]);
    await search.fill('container');
    await expect(titles).toHaveCount(0);
    await search.press('Escape');
    await remoteDetails.click();
    await expect(dialog).toContainText('Version unknown');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await search.fill('');
    await search.press('Escape');
    await page.locator('.item-card').press('Control+a');
    await expect(bar).toContainText('2 selected');
    await expect(button('Make local only')).toBeEnabled();
    await expect(button('Assign to machines')).toBeEnabled();
    await expect(button('Move to trash')).toHaveCount(0);
    await button('Make Core').click();
    await expect(dialog.getByRole('listitem')).toHaveCount(2);
    expect(previews).toEqual([{ action: 'core', itemIds: [assigned.id, remote.itemId] }]);
    expect(writes).toEqual([]);
    await dialog.getByRole('button', { name: 'Confirm changes' }).click();
    await expect(dialog).toContainText('2 saved');
    await dialog.getByRole('button', { name: 'Done' }).click();
    expect(writes).toEqual([{ token: 'review-token', confirm: true }]);
    await expect(titles).toHaveCount(0);
    await expect(remoteDetails).toHaveCount(0);
    await filter('Core');
    await expect(titles).toHaveCount(2);
    await page.locator('.item-card').first().press('Shift+ArrowDown');
    await expect(button('Make Core')).toBeEnabled();
    await expect(button('Move to trash')).toBeEnabled();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 650));
    await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
    await expect(button('Assign to machines')).toBeInViewport();
    await page.locator('.item-list').evaluate(list => { list.scrollTop = 0; });
    await expect(bar).toBeInViewport();
    await page.screenshot({ path: info.outputPath('toolbar.png'), scale: 'css', animations: 'disabled' });
    await page.getByRole('checkbox', { name: 'Select Container tools' }).check();
    await expect(bar).toContainText('3 selected');
    await button('Assign to machines').click();
    await expect(dialog).toContainText('Desktop');
    cloud.account = 'other'; cloud.keyId = 'other-key'; view.rows = []; state.rules = {}; state.reports = {};
    await changed();
    await expect(dialog).toHaveCount(0);
    await expect(bar).toHaveCount(0);
    await expect(remoteDetails).toHaveCount(0);
    await expect(titles).toHaveCount(4);
    cloud.online = false; await changed();
    await expect(filters).toHaveCount(0);
    await expect(titles).toHaveCount(4);
    await expect(page.locator('.skill-badges')).toHaveCount(0);
    expect(errors).toEqual([]);
    expect(await app.evaluate(() => Reflect.get(globalThis, 'blockedRequests'))).toEqual([]);
  } finally {
    await app?.close();
    if (backend.connected) { const ended = once(backend, 'exit'); backend.disconnect(); await ended; }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
