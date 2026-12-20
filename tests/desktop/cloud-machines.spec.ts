import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CloudMachine, CloudState } from '../../packages/cloud/view';
import type { SyncView } from '../../packages/cloud/sync';
import type { GuideScopeInput } from '../../packages/cloud/guided-contract';
import { desk, guideRows, guideState, mini, rule, self, skill } from '../guide-ui-fixture';
import { offlineEnv } from './offline';
import { comparisonFingerprint } from '../../packages/agent/compare';
import type { Comparison } from '../../packages/deployment/service';

// Built renderer with the local worker in a fresh home. Only the Cloud snapshots and replies are simulated.
test('guided Machines focuses linked machines and what each may do here, manages offline exceptions and compares only local conflicts', async ({}, info) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-machines-')), home = path.join(root, 'home');
  const env = offlineEnv(root, path.join(root, 'library'), {
    HOME: home, USERPROFILE: home, KILN_HOST_DATA: path.join(root, 'host'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
  });
  for (const name of ['ELECTRON_RUN_AS_NODE', 'GDK_SCALE', 'GDK_DPI_SCALE']) Reflect.deleteProperty(env, name);
  const backend = fork(path.resolve('tests/desktop/renderer-backend.ts'), { env, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const waiting = new Map<number, (reply: unknown) => void>();
  let next = 0, app: ElectronApplication | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    backend.on('message', (reply: { ready?: boolean; id: number }) => {
      if (reply.ready) return resolve();
      waiting.get(reply.id)?.(reply); waiting.delete(reply.id);
    });
    backend.once('exit', code => reject(new Error(`Backend exited (${code})`)));
  });
  const guide = guideState();
  guide.setup = 'complete';
  guide.rules.review.excluded = [mini];
  guide.rules.release.variants[desk] = { base: 'a'.repeat(64), revision: 'd'.repeat(64) };
  guide.rules.notes = rule({ scope: 'selected', included: [self] });
  guide.reports = {
    review: { seq: 1, devices: { [desk]: 'different' }, revisions: { [desk]: ['c'.repeat(64)] } },
    docker: { seq: 1, devices: { [desk]: 'attention' } },
  };
  guide.conflicts = ['notes'];
  const notes = skill('notes', 'Meeting notes', 'both');
  notes.relation = 'diverged'; notes.local!.revision = 'b'.repeat(64);
  const view: SyncView = {
    status: 'ready', reason: '', error: '', access: 'active', readOnly: false, targets: [], usage: null, github: false, holdWarnings: 0,
    library: { identity: 'fixture', adoptable: [], unavailable: 0 }, rows: [...guideRows(), notes], queue: [], refreshedAt: Date.now(),
  };
  const connected: Extract<CloudState, { status: 'connected' }> = {
    status: 'connected', name: 'Work laptop', account: 'fixture', keyId: self, ready: true, approval: false, online: true,
    machines: guide.devices.map(d => ({ id: d.id, keyId: d.id, self: d.id === self, name: d.label, platform: d.id === mini ? 'darwin' : 'linux',
      access: 'view', code: '0000-0000', appVersion: '0.27.0', status: 'trusted', online: d.online, lastSeenAt: Date.now() - (d.online ? 0 : 7200000), addedAt: 1, sharing: null })),
    sharing: { enabled: true, guided: true, locations: [], skills: [], excluded: [], later: false, sharedAt: Date.now(), status: 'shared', removalPending: false },
    comparison: { rows: [], totals: { rows: 0, drift: 0, matching: 0, incomplete: 0, accountOnly: 0 } },
    recoveryKey: { state: 'ready', recoveryId: 'recovery', createdAt: 1, removedSince: false, canMake: true },
  };
  let cloud: CloudState = connected;
  const chosen: [string, unknown][] = [];
  const calls: string[] = [], saves: GuideScopeInput[] = [], errors: string[] = [];
  let local = 'b', previews = 0, turns: Record<string, unknown>[] | undefined;
  const asked: string[] = [], files = (installed: string) => [{ path: 'SKILL.md', status: 'changed', text: true, library: 'a', installed, librarySize: 1, installedSize: 1 }];
  const ok = (data: unknown) => ({ ok: true, data });
  try {
    await ready;
    app = await electron.launch({ args: [path.resolve('tests/desktop/renderer-host.cjs')], env });
    const page = await app.firstWindow();
    page.on('pageerror', error => errors.push(error.message));
    const changed = () => page.evaluate(() => window.dispatchEvent(new Event('kiln:cloud-changed')));
    await page.exposeFunction('__kilnCall', (method: string, args: GuideScopeInput) => {
      calls.push(method);
      switch (method) {
        case 'cloud.state': return ok(cloud);
        case 'cloud.access': return ok(null);
        case 'cloud.setAccess': {
          const { deviceId, access } = args as unknown as { deviceId: string; access: CloudMachine['access'] };
          connected.machines.find(m => m.id === deviceId)!.access = access; chosen.push([method, args]); return ok(cloud);
        }
        case 'cloud.machinesSeen': for (const m of connected.machines) delete m.isNew; return ok(cloud);
        case 'cloud.setApproval': connected.approval = (args as unknown as { required: boolean }).required; chosen.push([method, args]); return ok(cloud);
        case 'cloud.trust': case 'cloud.dontApprove': case 'cloud.account': chosen.push([method, args]); return ok(cloud);
        case 'cloudRemote.view': return ok({ status: 'ready', incoming: [], issued: [], held: [], batches: [] });
        case 'cloudSync.state': return ok(view);
        case 'cloudGuide.state': case 'cloudGuide.refresh': return ok(guide);
        case 'cloudGuide.scope':
          saves.push(args); guide.version++; guide.rules.review.excluded = []; return ok(guide);
        case 'cloudSync.history': return ok({ tip: view.rows.find(r => r.itemId === args.itemId)?.cloud.current, history: [], candidates: [], problems: 0 });
        case 'cloudConflict.preview': {
          const version = (content: string) => ({ content, metadata: { title: 'Meeting notes' }, revision: content.repeat(64) });
          return ok({ token: `preview ${++previews}`, original: version('c'), cloud: version('a'), local: version(local), options: [], parts: ['Reviewed changes'], mergeBlocked: '', aiBlocked: 'Unavailable', askBlocked: '',
            comparison: { destination: '', revision: local, exists: true, installedHash: 'cloud:a', linkedTo: null, changedAt: null, savedAt: null, approved: false, wrote: null, same: null, cloud: { revision: 'a', by: '', changed: 'both' },
              files: files(local) } });
        }
        case 'cloudConflict.cancel': return ok(null);
        // Only the latest review can be used, as in the main process.
        case 'cloudConflict.ask':
          asked.push((args as unknown as { token: string }).token);
          turns = [{ id: 'asked', conversationId: 'asked', itemId: args.itemId, kind: 'compare', provider: 'codex', status: 'running', phase: 'Reading', steps: [],
            compare: { targetId: 'cloud', fingerprint: comparisonFingerprint({ revision: 'b', installedHash: 'cloud:a', files: files('b') } as unknown as Comparison) } }];
          return ok(turns[0]);
        // An edit by What changed? that was saved: this machine's version now.
        case 'agent.compareThread': return ok(turns ?? [{ id: 'edit', conversationId: 'edit', itemId: args.itemId, kind: 'compare', provider: 'codex', status: 'completed', steps: [],
          compare: { targetId: 'cloud', fingerprint: 'before the edit' }, proposal: { state: 'accepted', revision: 'b', changes: [] } }]);
      }
      return new Promise(resolve => { const id = ++next; waiting.set(id, resolve); backend.send({ id, method, args }); });
    });
    await page.addInitScript(`window.kiln = { platform: 'linux', call: async (method, args = {}) => {
      const reply = await window.__kilnCall(method, args);
      if (!reply.ok) throw new Error(reply.error.message);
      return reply.data;
    } };`);
    await page.goto('kiln://app/index.html');
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Machines' }).click();
    const cards = page.getByRole('group', { name: 'Linked machines' });
    const matrix = page.getByRole('table', { name: 'Skill assignments by machine' });
    const dialog = page.getByRole('dialog');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const card = (name: RegExp) => cards.getByRole('button', { name });
    const cell = (name: RegExp) => matrix.getByRole('button', { name });
    await expect(matrix.getByRole('columnheader')).toHaveCount(4);
    await expect(page.getByRole('table')).toHaveCount(1);
    await expect(card(/Work laptop/)).toContainText('This machine');
    await expect(card(/Desktop/)).toContainText('3 assigned');
    await expect(card(/Desktop/)).toContainText('1 issue');
    await expect(card(/Mac mini/)).toContainText('macOS');

    // A machine that joined is announced once, with what it may do. Each machine's access is chosen here, for this machine.
    await expect(card(/Desktop/)).toContainText('Can view');
    connected.machines.find(m => m.id === mini)!.isNew = true;
    guide.withheld = [{ itemId: 'docker', title: 'Docker', action: 'receive', by: desk }];
    await changed();
    await expect(page.locator('.joined-note')).toContainText('Mac mini joined your account. It can view this machine but not change it.');
    await expect(page.getByRole('region', { name: 'Cloud sync' })).toContainText('1 change from Desktop isn’t installed here');
    await page.screenshot({ path: info.outputPath('joined.png') });
    await page.locator('.joined-note').getByRole('button', { name: 'Access…' }).click();
    await expect(dialog).toContainText('Access to this machine');
    const access = (name: string) => dialog.getByRole('combobox', { name: `What ${name} can do to this machine` });
    await expect(access('Desktop')).toHaveValue('view');
    await expect(access('Work laptop')).toHaveCount(0);
    await access('Desktop').selectOption({ label: 'Can change' });
    await changed();
    await expect(dialog).toContainText('Its changes are installed here by themselves');
    await expect(dialog).toContainText('you confirm each one');
    await access('Mac mini').selectOption({ label: 'No access' });
    await changed();
    await expect(dialog).toContainText('Can’t see what’s installed here');
    await page.screenshot({ path: info.outputPath('access.png') });
    await expect(dialog).not.toContainText('don’t know this yet');
    connected.approvalUnsent = true; await changed();
    await expect(dialog.getByRole('status').filter({ hasText: 'Your other machines don’t know this yet' })).toBeVisible();
    delete connected.approvalUnsent; await changed();
    await dialog.getByRole('switch', { name: /Require approval for new machines/ }).click();
    await changed();
    await expect(dialog.getByRole('switch')).toBeChecked();
    await dialog.getByRole('button', { name: 'Remove…' }).first().click();
    await button('Done').click();
    expect(chosen.splice(0)).toEqual([['cloud.setAccess', { deviceId: desk, access: 'change' }], ['cloud.setAccess', { deviceId: mini, access: 'none' }],
      ['cloud.setApproval', { required: true }], ['cloud.account', {}]]);
    await expect(page.locator('.joined-note')).toHaveCount(0);
    await expect(card(/Desktop/)).toContainText('Can change');
    connected.approval = false; delete guide.withheld; await changed();
    await expect(card(/Mac mini/)).toContainText('Last seen 2 h ago');
    await expect(cell(/Careful review on Desktop, Update/)).toContainText('cccccccc');
    await expect(cell(/Release notes on Desktop, Customized/)).toBeVisible();
    await expect(matrix).not.toContainText('Working draft');
    await page.evaluate(() => document.documentElement.dataset.theme = 'light');
    await page.screenshot({ path: info.outputPath('machines-light.png'), animations: 'disabled' });
    await card(/Desktop/).press('Enter');
    await expect(matrix.getByRole('columnheader')).toHaveCount(2);
    await expect(page.getByText('Requests to Desktop')).toBeVisible();
    await cell(/Release notes on Desktop/).click();
    await expect(dialog).toContainText('Customized');
    await page.keyboard.press('Escape');
    await expect(cell(/Release notes on Desktop/)).toBeFocused();
    await button('Show all machines').click();
    expect(calls).not.toContain('cloudConflict.preview');
    expect(calls).not.toContain('cloudSync.refresh');

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 650));
    await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(1000);
    expect(await page.locator('.page-scroll').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.locator('.page-scroll').evaluate(el => el.scrollTop = 0);
    await page.screenshot({ path: info.outputPath('machines-narrow.png'), animations: 'disabled' });
    await page.getByRole('button', { name: /^Exceptions / }).click();
    await expect(matrix.getByRole('row')).toHaveCount(3);
    const excluded = cell(/Careful review on Mac mini, Excluded/);
    await excluded.press('Enter');
    const checkbox = dialog.getByRole('checkbox', { name: /Mac mini.*Offline/ });
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toBeFocused();
    await page.keyboard.press('Space');
    await expect(dialog).toContainText('stay pending');
    expect(saves).toEqual([]);
    await button('Save changes').click();
    await expect(dialog).toHaveCount(0);
    expect(saves).toEqual([{ itemId: 'review', scope: 'core', version: 4, deviceIds: [self, desk, mini], confirm: true }]);
    await page.getByRole('button', { name: /^All / }).click();
    await expect(cell(/Careful review on Mac mini, Pending, Assigned/)).toBeVisible();
    await cell(/Careful review on Mac mini/).click();
    await button('View history…').click();
    await expect(dialog).toContainText('History in Kiln Cloud');
    await button('Done').click();

    const conflict = cell(/Meeting notes on Work laptop, Conflict, Assigned, Compare changes/);
    await conflict.press('Enter');
    await expect(dialog).toContainText('Resolve changes to Meeting notes');
    await expect(dialog.getByRole('button', { name: 'What Kiln Cloud changed' })).toBeVisible();
    await expect(dialog.getByRole('region', { name: 'This machine' }).getByRole('button', { name: 'Keep this version' })).toBeVisible();
    // Approving it is what is left; Kiln Cloud's version is not offered as the edit.
    const panel = dialog.getByRole('complementary', { name: 'What changed?' });
    await expect(panel).toContainText('Your edited version is now this machine’s draft.');
    await expect(panel.getByRole('button', { name: 'Use this version' })).toHaveCount(0);
    // An answer about unchanged versions stays, and the review read again after it is the one used next.
    turns = []; await page.keyboard.press('Escape'); await conflict.press('Enter');
    const explain = panel.getByRole('button', { name: 'What changed?' });
    await explain.click(); await expect(panel).toContainText('Reading');
    const finish = () => { Object.assign(turns![0], { status: 'completed', result: { summary: 'Reworded.', recommendation: 'either', why: 'Both read well.', lose: '', differences: [] } }); };
    finish(); await expect(panel).toContainText('Reworded.');
    await expect.poll(() => previews).toBeGreaterThan(3);
    await panel.getByRole('button', { name: 'Explain again' }).click(); await expect(panel).toContainText('Reading');
    expect(asked[1]).not.toBe(asked[0]);
    // This machine's version changes while the agent reads: its answer is not passed off as being about the new one.
    local = 'n'; finish();
    await expect(panel).toContainText('The last explanation was about files that have changed since.');
    await expect(panel).not.toContainText('Reworded.');
    await page.keyboard.press('Escape');
    await expect(conflict).toBeFocused();
    expect(calls).not.toContain('cloudConflict.save');
    await card(/Work laptop/).click();
    await button('Manage local installs').click();
    await expect(button('Check drift')).toBeVisible();
    await page.getByRole('tab', { name: 'Local installs' }).press('ArrowRight');
    await expect(button('Export…')).toBeVisible();
    await page.getByRole('tab', { name: 'All machines' }).click();
    await expect(matrix).toBeVisible();
    await button('Kiln Cloud').click();
    await expect(page.getByRole('menuitem', { name: /Recovery key/ })).toBeVisible();
    await page.keyboard.press('Escape');

    // Losing write access still allows inspection. Going offline closes an open scope dialog.
    guide.readOnly = true; view.readOnly = true; await changed();
    await expect(page.getByText(/Cloud sync is read-only/)).toBeVisible();
    await cell(/Careful review on Desktop/).click();
    await expect(dialog.getByRole('checkbox', { name: /Desktop/ })).toBeDisabled();
    await expect(button('Save changes')).toBeDisabled();
    connected.online = false; await changed();
    await expect(dialog).toHaveCount(0);
    await expect(cell(/Careful review on Desktop/)).toBeDisabled();
    guide.readOnly = false; view.readOnly = false; connected.online = true;

    // If trust changes before a new guide arrives, the old assignment choices must disappear.
    connected.machines[2].status = 'unverified'; await changed();
    await expect(button('Check…')).toBeVisible();
    await expect(matrix).toHaveCount(0);
    connected.machines[2].status = 'trusted';
    connected.machines.push({ ...connected.machines[1], id: 'newdevice001', status: 'pending', name: 'New machine' });
    await changed();
    // It links by itself, so there is nothing to press. Only an account that requires approval asks, with the short code.
    await expect(page.locator('.cloud-waiting')).toContainText('Linking…');
    await expect(button('Approve…')).toHaveCount(0);
    // A machine that can't read yet what the account chose asks too, and the switch says why.
    connected.asking = true; await changed();
    await expect(button('Approve…')).toBeVisible();
    await expect(button('Don’t approve')).toHaveCount(0);
    connected.approval = true; await changed();
    await expect(page.locator('.cloud-waiting')).toContainText('shows 0000-0000');
    await expect(page.getByRole('button', { name: 'Kiln Cloud sync status' })).toContainText('A machine wants to join');
    await expect(page.locator('.cloud-waiting .fleet-machine-button')).toHaveCSS('opacity', '1');
    await page.screenshot({ path: info.outputPath('approve.png'), animations: 'disabled' });
    await button('Approve…').click();
    await button('Don’t approve').click();
    expect(chosen.splice(0).map(([m]) => m)).toEqual(['cloud.trust', 'cloud.dontApprove']);
    connected.approval = false; delete connected.asking; await changed();
    await expect(cards.getByRole('button')).toHaveCount(3);
    await cell(/Careful review on Desktop/).click();
    await expect(dialog).toContainText('Manage machines');
    guide.version++; await changed();
    await expect(dialog).toContainText('Reopen to review');
    await expect(button('Save changes')).toBeDisabled();
    await page.keyboard.press('Escape');

    // The matrix, not the page, scrolls horizontally. A long device name stays inside its column.
    for (let i = 0; i < 3; i++) {
      const id = 'trustedextra' + i, name = i === 2 ? 'Studio-' + 'longname'.repeat(6) : 'Studio ' + i;
      guide.devices.push({ id, label: name, online: false });
      connected.machines.push({ ...connected.machines[1], id, name, keyId: id });
    }
    await changed();
    await expect(matrix.getByRole('columnheader')).toHaveCount(7);
    expect(await matrix.evaluate(el => el.scrollWidth > el.parentElement!.clientWidth)).toBe(true);
    expect(await page.locator('.page-scroll').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.getByRole('textbox', { name: 'Filter skills by name' }).fill('Careful');
    await expect(matrix.getByRole('row')).toHaveCount(2);
    await cell(/Careful review on Studio-longname/).press('Enter');
    await expect(dialog).toContainText('Manage machines');
    cloud = { status: 'signedOut' }; await changed();
    await expect(dialog).toHaveCount(0);
    await expect(matrix).toHaveCount(0);
    expect(saves).toHaveLength(1);
    expect(errors).toEqual([]);
    expect(await app.evaluate(() => Reflect.get(globalThis, 'blockedRequests'))).toEqual([]);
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
