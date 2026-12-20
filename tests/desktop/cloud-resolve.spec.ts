import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CloudState } from '../../packages/cloud/view';
import type { SyncRow, SyncView } from '../../packages/cloud/sync';
import type { Installation } from '../../packages/protocol/schema';
import { guideState, rule, self, skill as makeSkill } from '../guide-ui-fixture';
import { offlineEnv } from './offline';

type Reply = { id?: number; ok: boolean; data?: unknown; error?: { code: string; message: string } };
const content = (body: string) => `---\nname: careful-review\ndescription: Review a change for correctness and clear evidence.\n---\n\n# Procedure\n${body}\n`;

// A real library, install and hand edit, with deterministic local Cloud replies that read the copy's state from disk.
// Resolve opens the copy where it is listed, and the list checks again once the copy's dialog closes.
test('Resolve opens an edited or deleted copy from Kiln Cloud and from setup, and each list checks again in place', async ({}, info) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-resolve-')), home = path.join(root, 'home');
  const env = offlineEnv(root, path.join(root, 'library'), {
    HOME: home, USERPROFILE: home, KILN_HOST_DATA: path.join(root, 'host'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
  });
  const copy = path.join(home, '.claude', 'skills', 'careful-review', 'SKILL.md');
  const backend = fork(path.resolve('tests/desktop/renderer-backend.ts'), { execArgv: ['--import', 'tsx'], env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const waiting = new Map<number, (reply: Reply) => void>();
  let next = 0, app: ElectronApplication | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    backend.on('message', (reply: Reply & { ready?: boolean }) => {
      if (reply.ready) return resolve();
      waiting.get(reply.id!)?.(reply); waiting.delete(reply.id!);
    });
    backend.once('exit', code => reject(new Error(`Backend exited (${code})`)));
  });
  const local = (method: string, args: unknown) => new Promise<Reply>(resolve => {
    const id = ++next; waiting.set(id, resolve); backend.send({ id, method, args });
  });

  // Only this machine is trusted, and setup is complete.
  const state = guideState();
  state.setup = 'complete'; state.devices = state.devices.filter(d => d.id === self);
  const cloud: CloudState = {
    status: 'connected', name: 'Work laptop', keyId: 'local-key', account: 'w•••@example.com', ready: true, approval: false, online: true,
    machines: state.devices.map(d => ({ ...d, self: true, name: d.label, platform: 'linux', appVersion: '0.27.1', keyId: d.id,
      lastSeenAt: 1, addedAt: 1, access: 'view', code: '0000-0000', sharing: null, status: 'trusted' })),
    sharing: { enabled: true, guided: true, locations: [], skills: [], excluded: [], later: false, sharedAt: null, status: 'off', removalPending: false },
    comparison: { rows: [], totals: { rows: 0, drift: 0, matching: 0, incomplete: 0, accountOnly: 0 } },
  };
  const view: SyncView = {
    status: 'ready', reason: '', error: '', usage: null, access: 'active', readOnly: false, github: false, holdWarnings: 0, targets: [], rows: [], queue: [], refreshedAt: Date.now(),
    library: { identity: 'library', unavailable: 0, adoptable: [] },
  };
  let row: SyncRow | undefined, itemId = '', targetId = '', checks = 0;
  // The catalog, as Kiln Cloud would read it: this machine's copy as it is on disk now, or the folder Kiln wrote that is gone.
  const read = async () => {
    if (!row) return;
    const copies = (await local('deploy.installations', {})).data as Installation[];
    const found = copies.find(c => c.itemId === itemId && c.targetId === targetId);
    row.copies = found ? [{ targetId, location: 'claude', folder: 'careful-review', state: found.state === 'drifted' ? 'drifted' : 'installed', linked: false,
      revision: row.local!.revision, receiptId: found.receiptId, current: found.state === 'installed', matchesCurrent: found.matches }] : [];
    const owned = (await local('deploy.drift', {})).data as { id: string; itemId: string; targetId: string; destination: string }[];
    row.missing = owned.filter(r => r.itemId === itemId && r.targetId === targetId && !fs.existsSync(r.destination))
      .map(r => ({ targetId, location: 'claude', folder: 'careful-review', receiptId: r.id }));
  };
  const errors: string[] = [];
  const ok = (data: unknown) => ({ ok: true, data });
  try {
    await ready;
    app = await electron.launch({ args: [path.resolve('tests/desktop/renderer-host.cjs')], env });
    const page = await app.firstWindow();
    const changed = () => page.evaluate(() => window.dispatchEvent(new Event('kiln:cloud-changed')));
    page.on('pageerror', error => errors.push(error.message));
    await page.exposeFunction('__kilnCall', async (method: string, args: unknown) => {
      switch (method) {
        case 'cloud.state': return ok(cloud);
        case 'cloud.access': case 'cloudRemote.view': return ok(null);
        case 'cloudSync.state': return ok(view);
        case 'cloudGuide.refresh': checks++; await read(); return ok(state);
        case 'cloudGuide.state': return ok(state);
        case 'cloudGuide.defer': return ok(state);
      }
      return local(method, args);
    });
    await page.addInitScript(`window.kiln = { platform: 'linux', call: async (method, args = {}) => {
      const reply = await window.__kilnCall(method, args);
      if (!reply.ok) throw new Error(reply.error.code + ': ' + reply.error.message);
      return reply.data;
    } };`);
    await page.goto('kiln://app/index.html');
    await expect(page.getByRole('button', { name: 'Refresh library', exact: true })).toBeVisible();

    // The approved skill installed in Claude by Kiln, then edited by hand.
    const target = (await local('targets.enroll', { name: 'claude', provider: 'claude', root: home, scope: 'personal' })).data as { id: string };
    const item = (await local('items.create', { title: 'Careful review', kind: 'skill', content: content('Version one.') })).data as { id: string; revision: string };
    await local('approvals.approve', { id: item.id, revision: item.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
    expect((await local('skills.install', { itemId: item.id, targetId: target.id, confirm: true })).ok).toBe(true);
    itemId = item.id; targetId = target.id;
    const original = fs.readFileSync(copy, 'utf8');
    fs.appendFileSync(copy, 'Edited by hand.\n');
    row = makeSkill(itemId, 'Careful review', 'both');
    row.name = 'careful-review';
    view.rows = [row];
    state.rules = { [itemId]: rule() };
    await read();
    await page.getByRole('button', { name: 'Refresh library', exact: true }).click();
    await changed();

    // Kiln Cloud lists the copy first, says where it is and what changed, and offers no batch with one machine.
    await page.getByRole('button', { name: 'Kiln Cloud sync status' }).click();
    const quick = page.getByRole('dialog', { name: 'Kiln Cloud', exact: true });
    await expect(quick.locator('section').first()).toContainText('Needs attention');
    await expect(quick).toContainText('Edited in the Claude folder after Kiln installed it.');
    await expect(quick.getByRole('button', { name: 'Sync all machines' })).toHaveCount(0);
    await quick.screenshot({ path: info.outputPath('resolve-quick.png') });

    // Resolve opens the copy's dialog over the panel, with the file comparison already open.
    const before = checks;
    await quick.getByRole('button', { name: 'Resolve…' }).click();
    const edited = page.getByRole('dialog', { name: 'Edited copy in Claude' });
    await expect(edited).toContainText('1 of 1 file differ');
    // It says which side is newer: Kiln installed the approved version here, and the copy was edited after that.
    await expect(edited.getByRole('region', { name: 'Installed copy' }).locator('.pill.newer')).toHaveText('Newer');
    await expect(edited.getByRole('button', { name: 'Keep this version' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('resolve-dialog.png') });
    await edited.getByRole('button', { name: 'Use this version' }).click();
    await expect(edited).toHaveCount(0);
    expect(fs.readFileSync(copy, 'utf8')).toBe(original);

    // The panel is still open, checked again, and has nothing left to resolve.
    await expect(quick).toBeVisible();
    await expect.poll(() => checks).toBeGreaterThan(before);
    await expect(quick).not.toContainText('Needs attention');
    await expect(quick.getByRole('button', { name: 'Resolve…' })).toHaveCount(0);

    // Setup lists the same copy first, open, and checks again in place after its dialog closes.
    fs.appendFileSync(copy, 'Edited again.\n');
    await quick.getByRole('button', { name: 'Sync settings' }).click();
    const setup = page.getByRole('dialog', { name: 'Manage sync' });
    const attention = setup.getByRole('region', { name: 'Needs attention' });
    await expect(attention).toContainText('Edited in the Claude folder after Kiln installed it.');
    await expect(setup.locator('.guide-section').first()).toHaveAttribute('aria-label', 'Needs attention');
    await setup.screenshot({ path: info.outputPath('resolve-setup.png') });
    const opened = checks;
    await attention.getByRole('button', { name: 'Resolve…' }).click();
    await page.getByRole('dialog', { name: 'Edited copy in Claude' }).getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => checks).toBeGreaterThan(opened);
    await expect(setup).toBeVisible();
    await expect(attention).toContainText('Careful review');
    await setup.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(setup).toHaveCount(0);

    // A copy deleted outside Kiln can be installed again, or forgotten when it was removed on purpose.
    fs.rmSync(path.dirname(copy), { recursive: true });
    await page.getByRole('button', { name: 'Kiln Cloud sync status' }).click();
    await quick.getByRole('button', { name: 'Check for changes' }).click();
    await expect(quick).toContainText('The copy in the Claude folder was moved or deleted.');
    await quick.getByRole('button', { name: 'Resolve…' }).click();
    const gone = page.getByRole('dialog', { name: 'Missing copy in Claude' });
    await gone.getByRole('button', { name: 'Install again' }).click();
    await expect(gone).toHaveCount(0);
    expect(fs.readFileSync(copy, 'utf8')).toBe(original);
    await expect(quick).not.toContainText('Needs attention');
    fs.rmSync(path.dirname(copy), { recursive: true });
    await quick.getByRole('button', { name: 'Check for changes' }).click();
    await quick.getByRole('button', { name: 'Resolve…' }).click();
    await page.getByRole('dialog', { name: 'Missing copy in Claude' }).getByRole('button', { name: 'Forget it' }).click();
    await expect(quick).not.toContainText('Needs attention');
    expect(fs.existsSync(copy)).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await app?.close();
    backend.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
