import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { offlineEnv } from './offline';

/**
 * Skills in Kiln Cloud (docs/KILN_CLOUD_SYNC.md) in the real built renderer: a new laptop with an empty library finds the
 * account library in Machines and joins it, reviews a skill another machine published (files, its script), approves it, chooses
 * where to install it, installs and undoes, publishes a skill of its own and exports the account library. The renderer talks to
 * the real library worker, Cloud service and CloudSync on the real Convex functions (sync-backend.ts, in a child process), routed
 * as main.ts routes them; the window is the bare host (renderer-host.cjs) that blocks every network request.
 */
type Reply = { ok: boolean; data?: unknown; error?: { code: string; message: string } };

test('Skills in Kiln Cloud: join the account library, review, approve, install, undo, publish and export', () => exerciseSync(false));
test('Join and Export distinguish two one-skill libraries and confirm the chosen one', () => exerciseSync(true));

async function exerciseSync(multiple: boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-cloud-sync-'));
  const library = path.join(root, 'library'), home = path.join(root, 'home');
  const env = offlineEnv(root, library, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'), KILN_TEST_MULTIPLE_LIBRARIES: multiple ? '1' : '0' });
  const child = fork(path.resolve('tests', 'desktop', 'sync-backend.ts'), { execArgv: ['--import', 'tsx'], env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const waiting = new Map<number, (reply: Reply) => void>();
  let next = 0, page: Page | undefined, notice: ReturnType<typeof setTimeout> | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    child.on('message', (reply: any) => {
      if (reply.ready) resolve();
      // What main.ts does with Kiln Cloud's change notices: tell the page, at most every 100 ms.
      else if (reply.event === 'cloud-changed') { clearTimeout(notice); notice = setTimeout(() => void page?.evaluate(() => window.dispatchEvent(new Event('kiln:cloud-changed'))).catch(() => {}), 100); }
      else { waiting.get(reply.id)?.(reply); waiting.delete(reply.id); }
    });
    child.once('exit', code => reject(new Error(`The backend exited (${code})`)));
  });
  const send = (method: string, args: unknown, testCall = false) => new Promise<Reply>(resolve => { const id = ++next; waiting.set(id, resolve); child.send({ id, method, args, test: testCall }); });
  const backend = async <T = any>(method: string) => { const reply = await send(method, {}, true); if (!reply.ok) throw new Error(reply.error!.message); return reply.data as T; };
  const methods: string[] = [];
  const hostEnv: Record<string, string> = {};
  // At the default scale: the window is Kiln's usual 1440 × 940, whatever this desktop's own scaling is.
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !['ELECTRON_RUN_AS_NODE', 'GH_TOKEN', 'GITHUB_TOKEN', 'GDK_SCALE', 'GDK_DPI_SCALE'].includes(key)) hostEnv[key] = value;
  let app: ElectronApplication | undefined;
  try {
    await ready;
    app = await electron.launch({ args: [path.resolve('tests', 'desktop', 'renderer-host.cjs')], env: { ...hostEnv, KILN_HOST_DATA: path.join(root, 'host') } });
    page = await app.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.exposeFunction('__kilnCall', async (method: string, args: unknown) => { methods.push(method); return send(method, args); });
    await page.addInitScript('window.kiln = { platform: "linux", call: async (method, args = {}) => { const result = await window.__kilnCall(method, args); if (!result.ok) throw new Error(result.error.code + ": " + result.error.message); return result.data; } };');
    await page.goto('kiln://app/index.html');

    // Machines shows the account library as a tab beside the machines.
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Machines' }).click();
    await page.getByRole('tab', { name: /Skills in Kiln Cloud/ }).click();

    if (multiple) {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 650));
      const choices = page.getByRole('list', { name: 'Libraries you can join' }).getByRole('listitem');
      await expect(choices).toHaveCount(2);
      const codes = new Set<string>();
      const confirm = page.getByRole('dialog', { name: 'Join your Kiln Cloud library?' });
      for (const title of ['Careful review', 'Safe deploy']) {
        const choice = choices.filter({ hasText: title });
        const code = (await choice.innerText()).match(/Library ([a-f0-9]+) · 1 skill/)![1];
        codes.add(code);
        await choice.getByRole('button', { name: `Join ${code}…` }).click();
        await expect(confirm).toContainText(title);
        await expect(confirm).toContainText(`Library ${code} · 1 skill`);
        await confirm.getByRole('button', { name: 'Cancel' }).click();
        await page.getByRole('button', { name: 'Export…' }).click();
        const exporting = page.getByRole('dialog', { name: 'Export from Kiln Cloud' });
        await expect(exporting.getByRole('option').filter({ hasText: title })).toContainText(`Library ${code} · 1 skill`);
        await exporting.getByRole('button', { name: 'Cancel' }).click();
      }
      expect(codes.size).toBe(2);
      await choices.filter({ hasText: 'Careful review' }).getByRole('button').click();
      await confirm.getByRole('button', { name: 'Join', exact: true }).click();
      const table = page.getByRole('table', { name: 'Skills in Kiln Cloud and this library' });
      await expect(table).toContainText('Careful review');
      await expect(table).not.toContainText('Safe deploy');
      expect(await app.evaluate(() => (globalThis as { blockedRequests?: string[] }).blockedRequests ?? [])).toEqual([]);
      expect(errors).toEqual([]);
      return;
    }

    // The library is empty and has no Kiln Cloud identity: Kiln found the account library itself and offers to join it.
    const banner = page.getByRole('note').filter({ hasText: 'Your account has a skill library in Kiln Cloud' });
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('Careful review');
    await expect(banner).toContainText('Safe deploy');
    await page.screenshot({ path: 'test-results/cloud-sync-join.png' });
    await banner.getByRole('button', { name: 'Join (2 skills)…' }).click();
    let dialog = page.getByRole('dialog', { name: 'Join your Kiln Cloud library?' });
    await expect(dialog).toContainText('Nothing is installed, approved or replaced by joining');
    await dialog.getByRole('button', { name: 'Join' }).click();
    const grid = page.getByRole('table', { name: 'Skills in Kiln Cloud and this library' });
    const careful = grid.getByRole('row').filter({ hasText: 'Careful review' });
    await expect(careful).toContainText('Only in Kiln Cloud');
    await expect(grid.getByRole('row').filter({ hasText: 'Safe deploy' })).toContainText('Not in this library');
    await page.screenshot({ path: 'test-results/cloud-sync-library.png' });
    // At Kiln's smallest window the table scrolls inside its card: the page itself never scrolls sideways.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 650));
    await expect.poll(() => page!.evaluate(() => innerWidth)).toBeLessThan(1001);
    // Nothing in the panel reaches past its right edge (the table's card scrolls instead).
    expect(await page.evaluate(() => {
      const panel = document.querySelector('.csync')!, right = panel.getBoundingClientRect().right + 1;
      return [...panel.querySelectorAll('*')].filter(e => !e.closest('.csync-card > *') && e.getBoundingClientRect().right > right).map(e => `${e.tagName.toLowerCase()}.${[...e.classList].join('.')} ${Math.round(e.getBoundingClientRect().right - right)}px`);
    })).toEqual([]);
    await expect(page.getByRole('button', { name: 'Sync here…' })).toBeInViewport();
    await page.screenshot({ path: 'test-results/cloud-sync-narrow.png' });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 940));

    // Review: every file, its script flagged and readable, then approve here: not published to GitHub, nothing installed.
    await careful.getByRole('button', { name: 'Review…' }).click();
    dialog = page.getByRole('dialog', { name: 'Review “Careful review”' });
    await expect(dialog).toContainText('New to this library');
    const files = dialog.getByRole('list', { name: 'Files' });
    await expect(files.getByRole('button', { name: /SKILL\.md/ })).toBeVisible();
    await files.getByRole('button', { name: /scripts\/check\.sh/ }).click();
    await expect(files.getByRole('button', { name: /scripts\/check\.sh/ })).toContainText('script');
    await expect(dialog.locator('.csync-lines')).toContainText('echo checking');
    await page.screenshot({ path: 'test-results/cloud-sync-review.png' });
    await dialog.getByRole('button', { name: 'Approve here' }).click();
    await expect(dialog).toContainText('Approved here. It isn’t published to GitHub, and isn’t installed until you choose where.');
    expect(await backend<string[]>('test.installed')).toEqual([]);

    // Install: choose where (none chosen yet), install exactly that revision, see it verified, and undo it.
    await dialog.getByRole('button', { name: 'Install…' }).click();
    dialog = page.getByRole('dialog', { name: 'Sync here' });
    await dialog.getByRole('group', { name: 'Where to install Careful review' }).getByRole('button', { name: 'Agents' }).click();
    await expect(dialog).toContainText('Will install');
    await expect(dialog).toContainText('careful-review');
    await page.screenshot({ path: 'test-results/cloud-sync-install.png' });
    await dialog.getByRole('button', { name: 'Install 1' }).click();
    await expect(dialog).toContainText('installed and verified');
    expect(await backend<string[]>('test.installed')).toEqual(['careful-review']);
    await dialog.getByRole('button', { name: 'Undo' }).click();
    await expect(dialog).toContainText('Undone');
    expect(await backend<string[]>('test.installed')).toEqual([]);
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(careful).toContainText('Up to date');

    // The row's menu: every other action, with the reason when it isn't available.
    await careful.getByRole('button', { name: 'More for Careful review' }).click();
    const menu = page.getByRole('menu');
    await expect(menu.getByRole('menuitem', { name: /Publish to Kiln Cloud/ })).toBeDisabled();
    await expect(menu.getByRole('menuitemcheckbox', { name: /Publish future approvals/ }).or(menu.getByRole('menuitem', { name: /Publish future approvals/ }))).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Withdraw from Kiln Cloud/ })).toBeVisible();
    await page.screenshot({ path: 'test-results/cloud-sync-menu.png' });
    await page.keyboard.press('Escape');

    // Publishing a skill of this machine's own: a preview of what goes, then Publish.
    await backend('test.seed');
    await page.getByRole('button', { name: 'Check again' }).click();
    const notes = grid.getByRole('row').filter({ hasText: 'Laptop notes' });
    await expect(notes).toContainText('Only in this library');
    await notes.getByRole('button', { name: 'Publish…' }).click();
    dialog = page.getByRole('dialog', { name: 'Publish to Kiln Cloud' });
    await expect(dialog).toContainText('SKILL.md');
    await expect(dialog).toContainText('Encrypted on this machine');
    await page.screenshot({ path: 'test-results/cloud-sync-publish.png' });
    await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(notes).toContainText('Up to date');

    // Export: every current skill, verified, to a file chosen in the save dialog.
    await page.getByRole('button', { name: 'Export…' }).click();
    dialog = page.getByRole('dialog', { name: 'Export from Kiln Cloud' });
    await expect(dialog).toContainText('3 skills verified');
    await dialog.getByRole('button', { name: 'Save…' }).click();
    await expect(dialog).toHaveCount(0);
    const exported = await backend<string | null>('test.exported');
    expect(exported).toContain('careful-review');
    expect(exported).toContain('laptop-notes');
    await page.screenshot({ path: 'test-results/cloud-sync-done.png' });

    await backend('test.largeExport');
    await page.getByRole('button', { name: 'Export…' }).click();
    await expect(dialog).toContainText('0 of 3 files saved');
    await dialog.getByRole('button', { name: 'Save all 3 files…' }).click();
    await expect(dialog).toContainText('3 of 3 files saved');
    expect(await backend('test.parts')).toEqual(['export.kiln-1-of-3.json', 'export.kiln-2-of-3.json', 'export.kiln-3-of-3.json']);
    expect(await backend('test.exported')).toEqual(exported);
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await page.getByRole('button', { name: 'Export…' }).click();
    await expect(dialog.getByText(/Saved earlier as/)).toHaveCount(3);
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();

    // The window used only CloudSync's fixed actions for Kiln Cloud, nothing reached a network, and nothing failed.
    expect(methods.filter(m => /^cloud/i.test(m) && !m.startsWith('cloudSync.') && !['cloud.state', 'cloud.refresh', 'cloud.access', 'cloudRemote.view', 'cloudGuide.state'].includes(m))).toEqual([]);
    expect(await app.evaluate(() => (globalThis as { blockedRequests?: string[] }).blockedRequests ?? [])).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    clearTimeout(notice);
    await app?.close().catch(() => {});
    child.disconnect();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
