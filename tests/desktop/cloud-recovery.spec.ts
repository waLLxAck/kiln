import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import type { CloudLibraryLock, CloudRecoveryKey, CloudSharing, CloudState } from '../../packages/cloud/view';
import type { AccessView } from '../../packages/cloud/access';
import { offlineEnv } from './offline';

/**
 * The recovery key's UI in the real built renderer (docs/KILN_CLOUD_RECOVERY.md): a waiting machine on a locked library
 * recovers it, step by step, then makes a recovery key. Like cloud-details.spec.ts, the window is a bare Electron host
 * (renderer-host.cjs) with Kiln's real backend on an isolated library and a simulated Kiln Cloud; the main process's native
 * dialogs and keys are not involved (tests/cloud-recovery.test.ts covers those), so the renderer can only ask for each step.
 */
const off: CloudSharing = { enabled: false, locations: [], skills: [], excluded: [], later: false, sharedAt: null, status: 'off', removalPending: false };
const member = { account: 'p•••@example.com', keyId: 'NEWM-0000-0000-0001', name: 'New machine', online: true, sharing: off };
const ID = 'ABCD-EFGH-JKMN-PQRS';
const locked = (library: Partial<CloudLibraryLock>): CloudState => ({ status: 'pending', code: '0000-0000', ...member, library: { locked: true, recoverable: true, recoveryId: ID, recoveryCreatedAt: Date.now() - 86_400_000, allowed: null, working: false, ...library } });
const connected = (recoveryKey: CloudRecoveryKey): CloudState => ({
  status: 'connected', ...member, ready: true, approval: false, recoveryKey,
  machines: [{ id: 'newmachine0001', self: true, name: 'New machine', platform: 'linux', appVersion: '0.26.0', status: 'trusted', keyId: member.keyId, online: true, lastSeenAt: Date.now(), addedAt: Date.now(), access: 'change', code: '0000-0000', sharing: null }],
  comparison: { rows: [], totals: { rows: 0, matching: 0, drift: 0, incomplete: 0, accountOnly: 0 } },
});
const coded = (code: string, message: string) => Object.assign(new Error(message), { code });
/** `cloud.access` for an account in billing's development mode: everything allowed, so the Machines view says nothing about it. */
const development = (): AccessView => ({ status: 'ok', notice: null, checkedAt: Date.now(), access: { state: 'development', reason: 'development', paid: false, paidThrough: null, graceEndsAt: null, deletesAt: null, can: { publish: true, report: true, request: true, enroll: true, read: true, export: true, revoke: true, delete: true }, allowance: { devices: 10, storageBytes: 1024 ** 3 }, usage: { devices: 1, storageBytes: 0 }, paused: [], closing: false, accessSince: null } });

test('Kiln Cloud: a locked library is recovered one allowed step at a time, then a new recovery key is made', async () => {
  const root = fs.mkdtempSync(path.join(process.env.KILN_TEST_TMP ?? os.tmpdir(), 'kiln-cloud-recovery-'));
  const library = path.join(root, 'library'), home = path.join(root, 'home');
  const env = offlineEnv(root, library, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex') });
  const child = fork(path.resolve('tests', 'desktop', 'renderer-backend.ts'), { execArgv: ['--import', 'tsx'], env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const waiting = new Map<number, (reply: { ok: boolean; data?: unknown; error?: { code: string; message: string } }) => void>();
  let next = 0;
  const ready = new Promise<void>((resolve, reject) => {
    child.on('message', (reply: any) => { if (reply.ready) resolve(); else { waiting.get(reply.id)?.(reply); waiting.delete(reply.id); } });
    child.once('exit', code => reject(new Error(`The backend exited (${code})`)));
  });
  const kiln = (method: string, args: unknown) => new Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }>(resolve => { const id = ++next; waiting.set(id, resolve); child.send({ id, method, args }); });

  let cloud: CloudState = locked({}), page: Page | undefined, wrongFileOnce = true;
  const calls: { method: string; args: any }[] = [];
  const changed = () => setTimeout(() => void page?.evaluate(() => window.dispatchEvent(new Event('kiln:cloud-changed'))).catch(() => {}), 20);
  const key = (k: Partial<CloudRecoveryKey>): CloudRecoveryKey => ({ state: 'none', recoveryId: null, createdAt: null, removedSince: false, canMake: true, ...k });
  function cloudCall(method: string, args: any) {
    calls.push({ method, args });
    switch (method) {
      case 'cloud.state': return cloud;
      // Read-only, like the state: once connected, the Machines view reads what this account may do.
      case 'cloud.access': return development();
      // The account site, where the person allows it, is simulated as allowing at once.
      case 'cloud.allowRecovery': cloud = locked({ allowed: args.purpose }); changed(); return locked({});
      case 'cloud.recover':
        if (wrongFileOnce) { wrongFileOnce = false; throw coded('RECOVERY_FILE', 'This recovery key file is damaged or was edited. Use an unchanged copy.'); }
        cloud = connected(key({ state: 'ready', recoveryId: ID, createdAt: Date.now() - 86_400_000, removedSince: true })); changed(); return cloud;
      case 'cloud.recoveryKey': cloud = connected(key({ state: 'ready', recoveryId: 'WXYZ-0000-1111-2222', createdAt: Date.now() })); changed(); return cloud;
      case 'cloud.signOut':
        cloud = cloud.status === 'connected'
          ? { status: 'signedOut', notice: 'Signed out here and removed from your Kiln Cloud account.' }
          : { status: 'signedOut', cleanupToken: 'failed-attempt', notice: 'Kiln couldn’t delete the local device keys. Check file permissions and retry cleanup.' };
        changed(); return cloud;
      case 'cloud.account': return true;
      case 'cloud.retryCleanup': cloud = { status: 'signedOut', notice: 'Signed out here.' }; changed(); return cloud;
      case 'cloud.enroll':
        cloud = { status: 'enrolling', name: args.name, keyId: member.keyId, code: '123456', expiresAt: Date.now() + 300_000 };
        changed(); return cloud;
      case 'cloud.cancel': cloud = { status: 'signedOut' }; changed(); return cloud;
    }
    throw coded('UNKNOWN_METHOD', `Not simulated in this test: ${method}`);
  }

  const hostEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && name !== 'ELECTRON_RUN_AS_NODE') hostEnv[name] = value;
  let app: ElectronApplication | undefined;
  try {
    await ready;
    app = await electron.launch({ args: [path.resolve('tests', 'desktop', 'renderer-host.cjs')], env: { ...hostEnv, KILN_HOST_DATA: path.join(root, 'host') } });
    page = await app.firstWindow();
    page.on('pageerror', error => console.error('pageerror', error.message));
    await page.exposeFunction('__kilnCall', async (method: string, args: unknown) => {
      if (!method.startsWith('cloud.')) return kiln(method, args);
      try { return { ok: true, data: JSON.parse(JSON.stringify(cloudCall(method, args) ?? null)) }; }
      catch (error) { return { ok: false, error: { code: (error as { code?: string }).code ?? 'OPERATION_FAILED', message: error instanceof Error ? error.message : String(error) } }; }
    });
    await page.addInitScript('window.kiln = { platform: "linux", call: async (method, args = {}) => { const result = await window.__kilnCall(method, args); if (!result.ok) throw new Error(result.error.code + ": " + result.error.message); return result.data; } };');
    await page.goto('kiln://app/index.html');
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Machines' }).click();

    // Locked: recovering needs the person's permission first; the only other way on is starting over, also allowed there.
    const tile = page.locator('.cloud-locked');
    await expect(tile).toContainText('Your library is locked');
    await expect(tile).toContainText(`Recover it with your recovery key (${ID}) · this machine is ${member.keyId}`);
    await expect(tile.getByRole('button', { name: 'Choose recovery key…' })).toHaveCount(0);
    await expect(tile.getByRole('button', { name: 'Start a new library…' })).toHaveCount(0);
    await tile.getByRole('button', { name: 'Allow recovery…' }).click();
    await expect(page.getByText('Opened the account site. Allow this machine there, then come back.')).toBeVisible();

    // Allowed: the file is chosen in the main process. A wrong one changes nothing and says why.
    await expect(tile).toContainText(`Allowed. Choose the recovery key file (${ID}).`);
    await tile.getByRole('button', { name: 'Choose recovery key…' }).click();
    await expect(page.getByText('This recovery key file is damaged or was edited. Use an unchanged copy.')).toBeVisible();
    await expect(tile).toBeVisible();
    await page.screenshot({ path: 'test-results/cloud-recovery-locked.png' });
    await tile.getByRole('button', { name: 'Choose recovery key…' }).click();
    await expect(page.getByText('Library recovered. New machines now need your approval; you can change that under “Access to this machine”. Make a new recovery key if the old file might be exposed.')).toBeVisible();
    await expect(page.locator('.cloud-locked')).toHaveCount(0);

    // Recovered: a machine was removed since the recovery key was made, so the card suggests a new one.
    const note = page.locator('.cloud-recovery-note');
    await expect(note).toContainText('A machine was removed since the recovery key was made. Make a new one and delete the old file.');
    await note.getByRole('button', { name: 'Recovery key…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Recovery key' });
    await expect(dialog).toContainText('A machine was removed since this recovery key was made. Make a new one, then delete the old file.');
    await page.screenshot({ path: 'test-results/cloud-recovery-key.png' });
    await dialog.getByRole('button', { name: 'Make a new recovery key…' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Recovery key WXYZ-0000-1111-2222 saved. Keep the file offline; it replaces any earlier one.')).toBeVisible();
    await expect(note).toHaveCount(0);
    await page.getByRole('button', { name: 'Kiln Cloud', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'Recovery key…' })).toHaveAttribute('title', /^WXYZ-0000-1111-2222 · made /);

    // The renderer only ever asked for steps: no key, file or path went either way.
    const writes = calls.filter(c => c.method !== 'cloud.state' && c.method !== 'cloud.access');
    expect(calls.filter(c => c.method === 'cloud.access').map(c => c.args), 'access is only read, never forced unasked').toEqual(calls.filter(c => c.method === 'cloud.access').map(() => ({ force: false })));
    expect(writes.map(c => [c.method, c.args])).toEqual([['cloud.allowRecovery', { purpose: 'recover' }], ['cloud.recover', {}], ['cloud.recover', {}], ['cloud.recoveryKey', {}]]);

    // A pending machine doesn't count as a second key holder. Recovery is offered before leaving and
    // returns to the decision. It never signs the machine out automatically.
    await page.keyboard.press('Escape');
    const last = connected(key({})) as Extract<CloudState, { status: 'connected' }>;
    last.machines.push({ ...last.machines[0], self: false, id: 'pending', status: 'pending' });
    cloud = last; changed();
    await expect(note).toContainText('No recovery key yet');
    const leave = page.getByRole('dialog', { name: 'Sign out of Kiln Cloud here?' });
    const openLeave = async () => {
      await page!.getByRole('button', { name: 'Kiln Cloud', exact: true }).click();
      await page!.getByRole('menuitem', { name: 'Sign out on this machine…' }).click();
    };
    await openLeave();
    await expect(leave.getByRole('alert')).toContainText(/last linked machine.*permanently.*no recovery key/);
    await expect(leave).toContainText(/report and permissions.*Guest links it created stop working.*Published skills, synced settings and downloaded copies remain/);
    await expect(leave.getByRole('button', { name: 'Sign out' })).toBeEnabled();
    await leave.getByRole('button', { name: 'Recovery key…' }).click();
    await dialog.getByRole('button', { name: 'Make a recovery key…' }).click();
    await expect(leave.getByRole('alert')).toContainText('recovery key file WXYZ-0000-1111-2222');
    await leave.getByRole('button', { name: 'Cancel' }).click();

    cloud = { status: 'connecting', ...member, online: false }; changed();
    await expect(page.locator('.fleet-share-state')).toContainText('Connecting');
    await openLeave();
    await expect(leave).toContainText(/may be your last linked machine.*Reconnect.*account site/);
    await expect(leave.getByRole('button', { name: 'Recovery key…' })).toHaveCount(0);
    await leave.getByRole('button', { name: 'Cancel' }).click();
    expect(calls.some(c => c.method === 'cloud.signOut')).toBe(false);

    last.machines[1].status = 'trusted';
    cloud = last; changed();
    await expect(page.getByRole('tab', { name: /All machines/ })).toBeVisible();
    await openLeave();
    await expect(leave).not.toContainText('last linked machine');
    await leave.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByText('Signed out here and removed from your Kiln Cloud account.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry cleanup' })).toHaveCount(0);

    cloud = { status: 'unavailable', reason: 'Locked for this test.', stored: true }; changed();
    await page.getByRole('button', { name: 'Forget…' }).click();
    const forget = page.getByRole('dialog', { name: /Forget this machine/ });
    await expect(forget).toContainText(/may be your last linked machine.*permanently.*unlocking.*account site/);
    await forget.getByRole('button', { name: 'Forget keys' }).click();
    const warning = page.getByRole('alert').filter({ hasText: 'local device keys' });
    await expect(warning).toBeVisible();
    const signIn = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Connect to Kiln Cloud' });
    await expect(signIn).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Add this machine to Kiln Cloud/ })).toHaveCount(0);
    await warning.getByRole('button', { name: 'Account site' }).click();
    await warning.getByRole('button', { name: 'Retry cleanup' }).click();
    await signIn.click();
    await expect(page.getByRole('dialog')).toContainText(/encrypted library and synced settings.*Remote requests are off by default.*separate permission.*confirm each refresh or install/);
    await page.getByRole('textbox', { name: /Name this machine/ }).fill('Work laptop');
    await page.getByRole('button', { name: 'Continue in browser' }).click();
    const approval = page.getByRole('dialog', { name: 'Approve this machine in your browser' });
    await expect(approval.getByLabel('Code 123456')).toBeVisible();
    await expect(approval).toContainText(member.keyId);
    await approval.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await signIn.click();
    await expect(page.getByRole('button', { name: 'Continue in browser' })).toBeEnabled();
    expect(calls.filter(c => c.method === 'cloud.enroll').map(c => c.args)).toEqual([{ name: 'Work laptop' }]);
    expect(calls.filter(c => c.method === 'cloud.cancel')).toHaveLength(1);
    expect(calls.filter(c => c.method === 'cloud.retryCleanup').map(c => c.args)).toEqual([{ token: 'failed-attempt' }]);
    expect(calls.filter(c => c.method === 'cloud.signOut')).toHaveLength(2);
    expect(calls.filter(c => c.method === 'cloud.account')).toHaveLength(1);
    expect(await app.evaluate(() => (globalThis as unknown as { blockedRequests: string[] }).blockedRequests), 'no request left the window').toEqual([]);
  } finally {
    await app?.close().catch(() => {});
    if (child.connected) child.disconnect();
    if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => child.once('exit', resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
