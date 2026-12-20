import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SyncView } from '../../packages/cloud/sync';
import type { GuidePreviewInput } from '../../packages/cloud/guided-contract';
import type { Item } from '../../packages/protocol/schema';
import { guideState, desk, mini, rule, self, skill } from '../guide-ui-fixture';
import { offlineEnv } from './offline';

type Reply = { id: number; ok: boolean; data?: unknown; error?: { message: string } };

// Use the desktop's actual approval and library routes. Only the account and its other machines are simulated.
test('discover, approve, assign, review removals and return a customization through the existing UI', async ({}, info) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-approve-')), home = path.join(root, 'home');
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
  const review = skill('review', 'Careful review', 'both'), remote = skill('docker', 'Container tools', 'cloud');
  const unshared = skill('unshared', 'Approved offline');
  const view: SyncView = { status: 'ready', access: 'active', readOnly: false, reason: '', error: '', rows: [review, remote, unshared], queue: [],
    library: { identity: 'library', adoptable: [], unavailable: 0 }, usage: null, github: false, holdWarnings: 0, targets: [], refreshedAt: 1 };
  const writes: { method: string; args: unknown }[] = [], errors: string[] = [];
  let plan: GuidePreviewInput;
  try {
    await new Promise<void>((resolve, reject) => {
      backend.on('message', (reply: Reply & { ready?: boolean }) => {
        if (reply.ready) return resolve();
        waiting.get(reply.id)?.(reply); waiting.delete(reply.id);
      });
      backend.once('exit', code => reject(new Error(`Library worker exited (${code})`)));
    });
    const item = (await local('items.create', { title: 'Local guide', kind: 'skill',
      content: '---\nname: local-guide\ndescription: Record local notes in the library.\n---\n\n# Notes\nReview changes.\n' })).data as Item;
    const draft = skill(item.id, item.title);
    draft.local!.revision = item.revision; draft.local!.approved = null; draft.follow = true;
    view.rows.push(draft);
    const exact = (await local('items.create', { title: 'Shared copy', kind: 'skill',
      content: '---\nname: shared-copy\ndescription: A previously shared copy.\n---\n\n# Copy\nReview changes.\n' })).data as Item;
    const same = skill(exact.id, exact.title, 'both');
    same.local!.revision = same.cloud.current!.revision = exact.revision;
    same.local!.approved = null; same.local!.receivedRevisions = [exact.revision]; same.follow = true;
    state.rules[exact.id] = rule({ variants: { [self]: { base: '11111111', revision: '22222222' } } });
    view.rows.push(same);
    Reflect.deleteProperty(env, 'ELECTRON_RUN_AS_NODE');
    app = await electron.launch({ args: [path.resolve('tests/desktop/renderer-host.cjs')], env });
    const page = await app.firstWindow();
    page.on('pageerror', error => errors.push(error.message));
    const changed = () => page.evaluate(() => window.dispatchEvent(new Event('kiln:cloud-changed')));
    const ok = (data: unknown) => ({ ok: true, data });
    await page.exposeFunction('__kilnCall', async (method: string, args: unknown) => {
      if (['approvals.approve', 'skills.install', 'cloudSync.follow', 'cloudGuide.afterApproval', 'cloudGuide.scope', 'cloudGuide.preview', 'cloudGuide.apply', 'approvals.publishGitHub'].includes(method)) writes.push({ method, args });
      switch (method) {
        case 'cloud.state': return ok(cloud);
        case 'cloud.access': case 'cloudRemote.view': return ok(null);
        case 'cloudSync.state': case 'cloudSync.refresh': return ok(view);
        case 'cloudSync.follow': draft.follow = false; return ok(draft);
        case 'cloudSync.incomingPreview': return ok({ state: 'new', ready: false, title: 'Container tools', revision: 'abc',
          release: { publishedAt: 1 }, library: { match: 'same' }, metadata: [], invocation: {}, files: [], evidence: [], findings: [], blocked: [], problems: [], nameConflicts: [] });
        case 'cloudGuide.state': case 'cloudGuide.refresh': case 'cloudGuide.afterApproval': return ok(state);
        case 'cloudGuide.scope': state.rules.review.excluded = [mini]; state.version++; return ok(state);
        case 'cloudGuide.preview': {
          plan = args as GuidePreviewInput;
          return ok({ token: 'review-token', expiresAt: Date.now() + 60_000, steps: [
            { itemId: plan.choices[0].itemId, detail: 'Only verified copies change.', problem: '', targetIds: [], revision: review.local!.revision },
          ] });
        }
        case 'cloudGuide.apply': state.outcomes = [{ itemId: review.itemId, title: review.title, ok: true, detail: 'Saved' }]; return ok(state);
      }
      return local(method, args);
    });
    await page.addInitScript(`window.kiln = { platform: 'linux', call: async (method, args = {}) => {
      const reply = await window.__kilnCall(method, args);
      if (!reply.ok) throw new Error(reply.error.message);
      return reply.data;
    } };`);
    await page.goto('kiln://app/index.html');
    const dialog = page.getByRole('dialog');
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const search = page.getByRole('combobox', { name: 'Search library' });
    const remoteReview = page.getByRole('button', { name: 'Review Container tools from Kiln Cloud' });
    await expect(remoteReview).toBeVisible();
    await search.fill('local');
    await expect(remoteReview).toHaveCount(0);
    await search.fill('container');
    await expect(page.locator('.item-card')).toHaveCount(0);
    await remoteReview.click();
    await expect(dialog).toContainText('New to this library');
    await button('Close').click();
    await search.fill('');
    await search.press('Escape');
    await page.locator('.item-card .item-title', { hasText: item.title }).click();
    await expect(page.getByRole('heading', { name: item.title, level: 1 })).toBeVisible();
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(dialog.getByRole('radio', { name: 'Core' })).toBeChecked();
    await dialog.getByRole('radio', { name: 'Selected machines' }).check();
    await dialog.getByRole('checkbox', { name: /Work laptop/ }).uncheck();
    await expect(button('Approve')).toBeDisabled();
    await dialog.getByRole('checkbox', { name: /Desktop.*Offline/ }).check();
    await dialog.screenshot({ path: info.outputPath('approval.png') });
    await button('Approve').click();
    await expect(page.locator('.item-state .badge')).toHaveText('approved locally');
    expect(writes.map(c => c.method)).toEqual(['cloudSync.follow', 'approvals.approve', 'cloudGuide.afterApproval']);
    expect(writes[0].args).toEqual({ itemId: item.id, follow: false });
    expect(writes[2].args).toEqual({ itemId: item.id, revision: item.revision, action: 'selected', version: 4, deviceIds: [desk], confirm: true });

    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: /Library/ }).click();
    await page.locator('.item-card .item-title', { hasText: exact.title }).click();
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(dialog).toContainText('Approve it here without publishing again');
    await expect(dialog.getByRole('radio')).toHaveCount(0);
    await button('Approve').click();
    await expect(page.locator('.item-state .badge')).toHaveText('approved locally');
    // Nothing is published. Sync hears that this exact version may be installed here.
    await expect.poll(() => writes.slice(3).map(c => [c.method, (c.args as { action?: string }).action])).toEqual([['approvals.approve', undefined], ['cloudGuide.afterApproval', 'receive']]);

    // An install can approve a draft too. Confirm the remembered private choice in the same dialog.
    const personal = (await local('items.create', { title: 'Private notes', kind: 'skill',
      content: '---\nname: private-notes\ndescription: Write notes here.\n---\n\n# Notes\nKeep local.\n' })).data as Item;
    const privateRow = skill(personal.id, personal.title);
    privateRow.local!.revision = personal.revision; privateRow.local!.approved = null;
    state.localOnly.push(personal.id);
    view.rows.push(privateRow);
    const target = await local('targets.enroll', { name: 'Claude', provider: 'claude', root: home, scope: 'personal' });
    expect(target.ok).toBe(true);
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: /Library/ }).click();
    await page.getByRole('button', { name: 'Refresh library', exact: true }).click();
    const card = page.locator('.item-card', { hasText: personal.title });
    await card.hover();
    await card.getByRole('button', { name: 'Install', exact: true }).click();
    await page.getByRole('menuitem', { name: /Claude/ }).click();
    await expect(dialog.getByRole('radio', { name: 'Local only' })).toBeChecked();
    await button('Install').click();
    await expect(dialog).toHaveCount(0);
    expect(writes.slice(5).map(c => c.method)).toEqual(['skills.install', 'cloudGuide.afterApproval']);
    expect(writes[5].args).toMatchObject({ itemId: personal.id, expectRevision: personal.revision });
    expect(writes[6].args).toEqual({ itemId: personal.id, revision: personal.revision, action: 'local', version: 4, confirm: true });

    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Machines' }).click();
    await page.getByRole('tab', { name: /Skills in Kiln Cloud/ }).click();
    const newRow = page.getByRole('row').filter({ hasText: unshared.title });
    await newRow.getByRole('button', { name: 'Manage…' }).click();
    await dialog.getByRole('checkbox', { name: /Desktop/ }).uncheck();
    await button('Review changes').click();
    await expect(dialog).toContainText('Only verified copies change.');
    expect(plan!.choices).toEqual([{ itemId: unshared.itemId, action: 'core', deviceIds: [self, mini] }]);
    await button('Back').click();
    await button('Cancel').click();
    const row = page.getByRole('row').filter({ hasText: review.title });
    const manage = row.getByRole('button', { name: 'Manage…' });
    const approved = review.local!.revision;
    review.local!.revision = 'd'.repeat(64);
    await changed();
    await expect(row.getByRole('button', { name: 'Compare changes…' })).toBeVisible();
    review.local!.revision = approved;
    await changed();
    await manage.click();
    await dialog.getByRole('checkbox', { name: /Mac mini/ }).uncheck();
    await button('Save changes').click();
    await expect(dialog).toHaveCount(0);
    expect(writes.at(-1)!.args).toEqual({ itemId: 'review', scope: 'core', version: 4, deviceIds: [self, desk], confirm: true });
    state.rules.review = rule({ excluded: [mini], variants: { [self]: { base: '11111111', revision: '22222222' } } });
    await changed();
    await expect(row).toContainText('Customized here');
    await manage.click();
    await expect(dialog).toContainText('11111111');
    await dialog.screenshot({ path: info.outputPath('manage.png') });
    await button('Return to Core…').click();
    await expect(dialog).toContainText('Only verified copies change.');
    expect(plan!.choices).toEqual([{ itemId: 'review', action: 'returnCore' }]);
    await button('Back').click();
    await button('Remove…').click();
    await dialog.getByRole('radio', { name: 'Remove from Core' }).check();
    await expect(dialog).toContainText('2 machines affected. 1 customized version preserved');
    await dialog.screenshot({ path: info.outputPath('removal.png') });
    await button('Review removal').click();
    await expect(button('Remove from Core')).toBeEnabled();
    expect(plan!.choices).toEqual([{ itemId: 'review', action: 'removeCore' }]);
    expect(writes.filter(c => c.method === 'cloudGuide.apply')).toHaveLength(0);
    await button('Remove from Core').click();
    await expect(dialog).toHaveCount(0);
    expect(writes.at(-1)!).toEqual({ method: 'cloudGuide.apply', args: { token: 'review-token', confirm: true } });
    await manage.click();
    cloud.status = 'signedOut'; await changed();
    await expect(dialog).toHaveCount(0);
    expect(errors).toEqual([]);
    expect(await app.evaluate(() => (globalThis as { blockedRequests?: string[] }).blockedRequests)).toEqual([]);
  } finally {
    await app?.close();
    if (backend.connected) {
      const ended = once(backend, 'exit');
      backend.disconnect();
      await ended;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
