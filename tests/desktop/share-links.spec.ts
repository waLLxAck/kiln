import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { parseShareLink } from '../../packages/protocol/shares';
import { offlineEnv } from './offline';

/**
 * Guest share links in the real built renderer (docs/KILN_CLOUD_SHARING.md): sharing an approved skill from its page, the links
 * list with revoking, and opening links someone else made (pasted anywhere, typed in Settings, restricted to an address, turned
 * off), down to saving an independent draft. The renderer talks to Kiln's real backend and the main process's real share module
 * on the real Convex functions (share-backend.ts, in a child process); the window is the bare host (renderer-host.cjs) that
 * blocks every network request, so nothing here needs a deployment, an account, email or a network.
 */
type Reply = { ok: boolean; data?: unknown; error?: { code: string; message: string } };

test('Share links: share an approved skill, see and revoke links, open links from others by paste or Settings, save a draft', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-share-links-'));
  const library = path.join(root, 'library'), home = path.join(root, 'home');
  const env = offlineEnv(root, library, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex') });
  const child = fork(path.resolve('tests', 'desktop', 'share-backend.ts'), { execArgv: ['--import', 'tsx'], env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const waiting = new Map<number, (reply: Reply) => void>();
  let next = 0;
  const ready = new Promise<void>((resolve, reject) => {
    child.on('message', (reply: any) => { if (reply.ready) resolve(); else { waiting.get(reply.id)?.(reply); waiting.delete(reply.id); } });
    child.once('exit', code => reject(new Error(`The backend exited (${code})`)));
  });
  const send = (method: string, args: unknown, testCall = false) => new Promise<Reply>(resolve => { const id = ++next; waiting.set(id, resolve); child.send({ id, method, args, test: testCall }); });
  const backend = async <T = any>(method: string, args: unknown = {}) => { const reply = await send(method, args, true); if (!reply.ok) throw new Error(reply.error!.message); return reply.data as T; };
  const methods: string[] = [];
  // Hold a real result at the bridge, including results that create a new main-process handle.
  let hold: { method: string; arrived: (reply: Reply) => void; wait: Promise<void> } | undefined;
  const holdReply = (method: string) => {
    let arrived!: (reply: Reply) => void, release!: () => void;
    const result = new Promise<Reply>(resolve => { arrived = resolve; });
    hold = { method, arrived, wait: new Promise<void>(resolve => { release = resolve; }) };
    return { result, release };
  };

  const hostEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && key !== 'ELECTRON_RUN_AS_NODE') hostEnv[key] = value;
  let app: ElectronApplication | undefined, page: Page;
  try {
    await ready;
    await backend('test.seed');
    app = await electron.launch({ args: [path.resolve('tests', 'desktop', 'renderer-host.cjs')], env: { ...hostEnv, KILN_HOST_DATA: path.join(root, 'host') } });
    page = await app.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    // The page's bridge reaches only what the preload exposes: never the test's own calls.
    await page.exposeFunction('__kilnCall', async (method: string, args: unknown) => {
      methods.push(method);
      const reply = await send(method, args);
      if (hold?.method === method) {
        const pending = hold;
        hold = undefined;
        pending.arrived(reply);
        await pending.wait;
      }
      return reply;
    });
    await page.addInitScript('window.kiln = { platform: "linux", call: async (method, args = {}) => { const result = await window.__kilnCall(method, args); if (!result.ok) throw new Error(result.error.code + ": " + result.error.message); return result.data; } };');
    await page.goto('kiln://app/index.html');

    // Sharing: the skill's own page offers it; the dialog shows exactly what goes, and makes and copies the link in main.
    await page.locator('.item-list .item-card .item-title', { hasText: 'Careful review' }).click();
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    let dialog = page.getByRole('dialog', { name: /Share/ });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('scripts/check.sh');
    await expect(dialog.locator('.share-flag', { hasText: 'script' })).toBeVisible();
    await expect(dialog.getByLabel('Link works for')).toHaveValue('7');
    await expect(dialog.getByRole('radiogroup', { name: 'Who can open it' })).toBeVisible();
    await dialog.getByRole('radio', { name: 'Only this email address' }).check();
    await expect(dialog.getByLabel('Their email address')).toHaveAccessibleDescription(/briefly processes the address and one-time code.*queues them encrypted.*keyed address fingerprint.*Resend.*receives the address and code.*no link, key or skill/);
    await dialog.getByRole('radio', { name: 'Anyone with the link' }).check();
    await expect(dialog.getByRole('note').last()).toContainText('anyone who gets the link can open it until it expires or you revoke it. Revoking stops it at once, but copies people already saved stay with them. Later changes to this skill are not shared.');
    // Every detail that goes with the files, and the account that will own the link.
    await expect(dialog.getByLabel('Details shared with the files')).toContainText('Careful review');
    await expect(dialog.getByLabel('Details shared with the files')).toContainText('Source');
    await expect(dialog).toContainText('The link will belong to the Kiln Cloud account d•••@example.com');
    await page.screenshot({ path: 'test-results/share-dialog.png' });
    await dialog.getByLabel('Link works for').selectOption('3');
    await dialog.getByRole('button', { name: 'Create link and copy' }).click();
    await expect(dialog.getByRole('status').first()).toContainText(/copied/i);
    await expect(dialog.getByLabel('The link, with its secret part hidden')).toHaveText('https://account.kiln.test/share/#••••••••');
    const copied = await backend<string>('test.clipboard');
    expect(parseShareLink(copied)?.origin).toBe('https://account.kiln.test');
    expect(await page.content()).not.toContain('#k1.');
    await page.screenshot({ path: 'test-results/share-made.png' });
    await backend('test.clipboard');

    // Your links: the link, its state, revoking with a confirmation.
    await dialog.getByRole('tab', { name: 'Your links' }).click();
    const row = dialog.locator('li', { hasText: 'Careful review' }).first();
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: 'Revoke' }).click();
    await expect(dialog.getByRole('group', { name: 'Confirm revoking' })).toContainText('Saved copies stay with whoever saved them.');
    await dialog.getByRole('group', { name: 'Confirm revoking' }).getByRole('button', { name: 'Revoke' }).click();
    await expect(row).toContainText(/revoked/i);
    await page.screenshot({ path: 'test-results/share-links.png' });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // Your links from Settings: a link whose skill was since deleted from the library, on a plan that can't make links (revoking
    // never needs one). It is listed with this machine's note and revoked there; the earlier one shows in the history.
    const retired = await backend<{ id: string; revision: string }>('test.seed', { title: 'Retired helper' });
    const consent = (await send('share.preview', { itemId: retired.id, revision: retired.revision })).data as { token: string };
    expect((await send('share.create', { token: consent.token, lifetimeDays: 7, email: null, confirm: true })).ok).toBe(true);
    await backend('test.purge', { id: retired.id });
    await backend('test.plan', { paid: false });
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Settings' }).click();
    await page.getByRole('button', { name: 'Your share links…' }).click();
    dialog = page.getByRole('dialog', { name: 'Your share links' });
    await expect(dialog).toContainText('d•••@example.com');
    const working = dialog.getByRole('region', { name: 'Working links' });
    const kept = working.locator('li', { hasText: 'Retired helper' });
    await expect(kept).toContainText('Stopped');
    await expect(dialog.getByRole('region', { name: 'Ended links' })).toContainText('Careful review');
    await kept.getByRole('button', { name: 'Revoke' }).click();
    await dialog.getByRole('group', { name: 'Confirm revoking' }).getByRole('button', { name: 'Revoke' }).click();
    await expect(working).toContainText('No working links.');
    await expect(dialog.getByRole('region', { name: 'Ended links' }).locator('li', { hasText: 'Retired helper' })).toContainText('Revoked');
    await page.screenshot({ path: 'test-results/share-links-settings.png' });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await backend('test.plan', { paid: true });

    // Someone else's link pasted onto the window: read here, opened only on request, previewed as text, saved as a draft.
    const theirs = (await backend<{ link: string }>('test.link', { title: 'Release check' })).link;
    const before = await backend<number>('test.guestCalls');
    await page.evaluate(text => { const data = new DataTransfer(); data.setData('text/plain', text); window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); }, `Here you go: ${theirs} - enjoy`);
    dialog = page.getByRole('dialog', { name: 'Open a shared skill' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('account.kiln.test');
    expect(await backend<number>('test.guestCalls')).toBe(before);
    await dialog.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(dialog.getByRole('heading', { name: 'Release check' })).toBeVisible();
    await expect(dialog).toContainText('It includes a file that can run on a computer');
    await expect(dialog.locator('pre.share-text')).toContainText('<script>window.pwned = 1</script>');
    expect(await page.evaluate(() => (window as { pwned?: number }).pwned)).toBeUndefined();
    await page.screenshot({ path: 'test-results/share-received.png' });
    const items = (await backend<{ id: string }[]>('test.items')).length;
    await dialog.getByRole('button', { name: 'Save as draft' }).click();
    await expect(dialog.getByRole('status')).toContainText('Shared with me');
    await dialog.getByRole('button', { name: 'Open it' }).click();
    await expect(dialog).toHaveCount(0);
    const saved = (await backend<{ title: string; status: string; collection: string }[]>('test.items')).filter(i => i.title === 'Release check');
    expect(saved).toEqual([{ id: expect.any(String), title: 'Release check', status: 'captured', collection: 'Shared with me' }]);
    expect((await backend<unknown[]>('test.items')).length).toBe(items + 1);
    expect(await backend<number>('test.approvals')).toBe(1);

    // A restricted link typed in Settings: the email code, then the preview; Cancel saves nothing.
    const restricted = (await backend<{ link: string }>('test.link', { title: 'Private check', email: 'lin@example.com' })).link;
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Settings' }).click();
    await page.getByRole('button', { name: 'Open a shared skill…' }).click();
    dialog = page.getByRole('dialog', { name: 'Open a shared skill' });
    await dialog.getByLabel('Share link').fill(restricted);
    await dialog.getByRole('button', { name: 'Read link' }).click();
    await dialog.getByRole('button', { name: 'Open', exact: true }).click();
    await dialog.getByLabel('Your email address').fill('lin@example.com');
    const requested = holdReply('share.requestCode');
    await dialog.getByRole('button', { name: 'Email me a code' }).click();
    await requested.result;
    await expect(dialog.getByLabel('Your email address')).toBeDisabled();
    requested.release();
    await expect(dialog.getByRole('status')).toContainText('If lin@example.com is the address this link is for');
    const emails = await backend<string[]>('test.emails');
    expect(emails).toHaveLength(1);
    const code = /([0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4})/.exec(emails[0])![1];
    await dialog.getByLabel('Code from the email').fill('AAAA-AAAA');
    await dialog.getByRole('button', { name: 'Confirm' }).click();
    await expect(dialog.getByRole('alert')).toContainText('That code isn’t right');
    await dialog.getByLabel('Code from the email').fill(code);
    await backend('test.corruptNextPart');
    const verified = holdReply('share.verifyCode');
    await dialog.getByRole('button', { name: 'Confirm' }).click();
    const reply = await verified.result;
    expect(Object.keys(reply.data as object).sort()).toEqual(['handle', 'state']);
    await expect(dialog.getByRole('button', { name: 'Use another address' })).toBeDisabled();
    await expect(dialog.getByLabel('Code from the email')).toBeDisabled();
    verified.release();
    await expect(dialog.getByRole('alert')).toContainText('arrived changed');
    await expect(dialog.locator('input, pre')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Save as draft' })).toHaveCount(0);
    for (const text of [code, 'lin@example.com', 'Private check', restricted]) expect((await dialog.innerText()).includes(text)).toBe(false);
    const checks = methods.filter(method => method === 'share.verifyCode').length;
    await dialog.getByRole('button', { name: 'Retry download' }).click();
    await expect(dialog.getByRole('heading', { name: 'Private check' })).toBeVisible();
    expect(methods.filter(method => method === 'share.verifyCode')).toHaveLength(checks);
    expect(await backend<string[]>('test.emails')).toHaveLength(1);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    expect((await backend<{ title: string }[]>('test.items')).some(i => i.title === 'Private check')).toBe(false);

    // A delayed handle from either entry point must be discarded without touching the replacement dialog.
    for (const entry of ['settings', 'paste']) {
      const late = holdReply('share.inspect');
      if (entry === 'settings') {
        await page.getByRole('button', { name: 'Open a shared skill…' }).click();
        await dialog.getByLabel('Share link').fill(restricted);
        await dialog.getByRole('button', { name: 'Read link' }).click();
      } else {
        await page.evaluate(text => { const data = new DataTransfer(); data.setData('text/plain', text); window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); }, restricted);
        await expect(dialog.getByRole('status')).toContainText('Reading the link');
      }
      const handle = ((await late.result).data as { handle: string }).handle;
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await page.getByRole('button', { name: 'Open a shared skill…' }).click();
      const discards = methods.filter(method => method === 'share.discard').length;
      late.release();
      await expect.poll(() => methods.filter(method => method === 'share.discard').length).toBe(discards + 1);
      expect((await send('share.open', { handle })).error?.code).toBe('NOT_FOUND');
      await expect(dialog.getByLabel('Share link')).toHaveValue('');
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    }

    // A link that was turned off says so.
    const off = (await backend<{ link: string }>('test.link', { title: 'Gone', revoke: true })).link;
    await page.evaluate(text => { const data = new DataTransfer(); data.setData('text/plain', text); window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); }, off);
    dialog = page.getByRole('dialog', { name: 'Open a shared skill' });
    await dialog.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('The person who shared this link turned it off.');
    await dialog.getByRole('button', { name: 'Close' }).last().click();

    // Nothing stored a link, nothing reached a network, the page never held a key, and nothing logged one.
    expect(await page.content()).not.toContain('#k1.');
    expect(methods.filter(m => !m.startsWith('share.')).some(m => /^(items\.create|items\.update|capture)/.test(m))).toBe(false);
    // Pasted links went to the main process at once (share.inspect), never into a capture.
    expect(methods).toContain('share.inspect');
    const logs = (await backend<string[]>('test.logs')).join('\n');
    expect(logs.includes('lin@example.com') || logs.includes(code)).toBe(false);
    for (const link of [copied, theirs, restricted, off]) { const s = parseShareLink(link)!.secrets; expect(logs).not.toContain(s.key); expect(logs).not.toContain(s.capability); }
    expect(await app.evaluate(() => (globalThis as { blockedRequests?: string[] }).blockedRequests ?? [])).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await app?.close().catch(() => {});
    child.disconnect();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
