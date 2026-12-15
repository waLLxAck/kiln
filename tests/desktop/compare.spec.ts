import { test, expect, _electron as electron } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { desktopEnv } from './fixture';

test('comparing a CRLF folder copy shows only the real change, with the differing words marked', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Kiln compare '));
  const target = path.join(root, 'agent project'); fs.mkdirSync(target);
  const app = await electron.launch({ args: ['.'], env: desktopEnv(root) });
  const page = await app.firstWindow(); const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await expect(page.getByRole('button', { name: 'Capture your first item', exact: true })).toBeVisible();
    const lines = ['---', 'name: desktop-review', 'description: Review a supplied change for defects.', '---', '', '# Procedure', ...Array.from({ length: 30 }, (_, i) => `Step ${i + 1}: read the supplied diff and verify every claim.`), 'Present the parent execution proof and pause for human approval.', 'Complete when the human decision is recorded.'];
    const library = lines.join('\n') + '\n';
    const folder = lines.map(l => l.startsWith('Present') ? 'Present the parent execution proof and wait for human approval.' : l).join('\r\n') + '\r\n';
    await page.evaluate(async content => { await (window as any).kiln.call('items.create', { kind: 'skill', title: 'Desktop review skill', content, collection: 'Personal', tags: [], files: {}, source: '', licence: 'Unknown' }); }, library);
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Machines' }).click();
    // Add project… adds the folder for the shared Agents location (a Codex project target) without writing into it.
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog; }, target);
    await page.getByRole('button', { name: 'Add project…' }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: 'Choose folder…' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Add project', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const destination = path.join(target, '.agents', 'skills', 'desktop-review'); fs.mkdirSync(destination, { recursive: true });
    fs.writeFileSync(path.join(destination, 'SKILL.md'), folder);
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Library', exact: true }).click();
    await page.getByRole('button', { name: 'Refresh library' }).click();
    await page.locator('.item-card', { hasText: /Desktop review skill/ }).click();
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('1 of 1 file differ')).toBeVisible();
    // Side by side: the copy's line on the left, the library's on the right, each with the differing word marked.
    const diff = dialog.locator('.split-diff');
    await expect(diff.locator('.split-text.left.changed')).toHaveCount(1);
    await expect(diff.locator('.split-text.right.changed')).toHaveCount(1);
    await expect(diff.locator('.split-text.left.changed mark')).toHaveText(['wait']);
    await expect(diff.locator('.split-text.right.changed mark')).toHaveText(['pause']);
    // The item was only created, never approved, so the comparison names its side as the library draft, not the approved version.
    await expect(diff.locator('.diff-note')).toContainText('the installed copy CRLF, the library draft LF');
    await expect(dialog.getByRole('region', { name: 'The library draft' })).toContainText('A draft in your library, not approved yet.');
    await expect(diff.locator('.split-head.right')).toHaveText('The library draft');
    const collapsed = diff.locator('.split-collapsed');
    await expect(collapsed).toHaveText(/33 unchanged lines/);
    await page.screenshot({ path: 'test-results/compare-crlf.png' });
    await collapsed.click();
    await expect(diff.locator('.split-collapsed')).toHaveCount(0);
    await expect(diff.locator('.split-text.left', { hasText: 'Step 1: read the supplied diff and verify every claim.' })).toBeVisible();
    // A copy that differs only by line endings says so instead of showing an empty or all-red diff.
    fs.writeFileSync(path.join(destination, 'SKILL.md'), library.replace(/\n/g, '\r\n'));
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Refresh library' }).click();
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await expect(page.getByRole('dialog').locator('.diff-note')).toContainText('Only line endings differ: the installed copy uses CRLF, the library draft uses LF.');
    await expect(page.getByRole('dialog').locator('.split-text.changed')).toHaveCount(0);
    await page.screenshot({ path: 'test-results/compare-line-endings.png' });
    expect(errors).toEqual([]);
  } finally { await app.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
