import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { desktopEnv } from './fixture';

/**
 * A stand-in `claude` on PATH. "What changed?" (its prompt names comparison.md and asks for a schema) gets a structured explanation
 * recommending the installed copy; a follow-up gets a short reply quoting the question. Like Claude Code, a new session saves its
 * transcript under CLAUDE_CONFIG_DIR and `--resume` continues one; each call is logged to claude-calls.jsonl beside bin/. Asked to
 * translate when the prompt lets it edit, it builds proposal/ from the installed copy with its first line in English. No real agent is
 * contacted.
 */
function fakeClaude(root: string) {
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  const file = path.join(bin, 'claude');
  fs.writeFileSync(file, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('9.9.9 (fake Claude Code)'); process.exit(0); }
let input = ''; process.stdin.on('data', d => input += d); process.stdin.on('end', () => {
  const emit = event => process.stdout.write(JSON.stringify(event) + '\\n');
  const fs = require('node:fs'), path = require('node:path');
  const resume = process.argv[process.argv.indexOf('--resume') + 1], session = process.argv.includes('--resume') ? resume : require('node:crypto').randomUUID();
  const transcript = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'), session + '.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true }); fs.appendFileSync(transcript, JSON.stringify({ type: 'user', message: input.slice(0, 200) }) + '\\n');
  fs.appendFileSync(path.join(__dirname, '..', 'claude-calls.jsonl'), JSON.stringify({ session, resume: process.argv.includes('--resume') ? resume : null, edit: process.argv.includes('acceptEdits') }) + '\\n');
  emit({ type: 'system', subtype: 'init', model: 'fake-model', session_id: session });
  const read = fs.existsSync('comparison.md') && fs.readFileSync('comparison.md', 'utf8');
  const structured = process.argv.includes('--json-schema') ? {
    summary: read && read.includes('preflight.sh') ? 'The installed copy adds a preflight script that checks ffmpeg and patches the speech model before each run. The library version starts straight away.' : 'Unexpected material.',
    differences: [
      { side: 'installed', title: 'A preflight step', detail: 'Before anything else the agent runs patches/preflight.sh, which checks ffmpeg and fixes UTF-8 output on Windows.' },
      { side: 'library', title: 'A simpler first step', detail: 'The library version only runs rea-video --help and installs from the setup guide when that fails.' },
    ],
    recommendation: 'installed',
    why: 'The preflight fixes failures this machine actually hit, and nothing in the library version is newer.',
    lose: 'Using the library version drops the preflight script and its notes.',
  } : undefined;
  const question = (input.match(/<question>\\n([\\s\\S]*?)\\n<\\/question>/) || [])[1] || '';
  if (question.startsWith('Translate') && input.includes('Build it in proposal/')) {
    fs.cpSync('installed', 'proposal', { recursive: true });
    fs.writeFileSync(path.join('proposal', 'SKILL.md'), fs.readFileSync(path.join('installed', 'SKILL.md'), 'utf8').replace('先跑', 'First run'));
  }
  setTimeout(() => emit({ type: 'result', is_error: false, result: structured ? '' : 'On macOS the **preflight** does nothing: you asked “' + question + '”.', structured_output: structured, usage: { input_tokens: 10, output_tokens: 5 } }), 300);
});
`, { mode: 0o755 });
  return bin;
}
const api = <T = unknown>(page: Page, method: string, args?: unknown) => page.evaluate(([m, a]) => (window as any).kiln.call(m, a), [method, args] as const) as Promise<T>;
const consent = (app: ElectronApplication) => app.evaluate(({ dialog }) => { dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as any; });
function useClaude(root: string) {
  const local = fs.readdirSync(path.join(root, 'private')).map(name => path.join(root, 'private', name)).find(dir => fs.existsSync(path.join(dir, 'agent-jobs')))!;
  const file = path.join(local, 'settings.json'), previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  fs.writeFileSync(file, JSON.stringify({ ...previous, agentProvider: 'claude' }));
}
const skill = (first: string) => `---\nname: rea-review\ndescription: 逆向拆解一条视频是怎么做出来的。\n---\n\n# 流程\n\n## 0. 环境\n\n${first}\n\nVLM (能看图的多模态模型) 建议配，不强制。\n\n## 1. 下载\n\n用 yt-dlp 下载视频。\n`;

test('an edited copy and the approved version side by side, each with its own button, and What changed? explains and recommends one', async () => {
  test.skip(process.platform === 'win32', 'The fake Claude Code CLI is a POSIX script');
  test.setTimeout(180_000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-choose-version-'));
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  const env = { ...desktopEnv(root), KILN_DESKTOP_DATA: path.join(root, 'desktop'), CLAUDE_CONFIG_DIR: path.join(root, 'claude-config'), PATH: `${fakeClaude(root)}${path.delimiter}${process.env.PATH}` };
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow(); const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 960));
    await expect(page.getByRole('button', { name: 'Refresh library', exact: true })).toBeVisible();
    await consent(app); useClaude(root);
    await page.evaluate(async ({ home, content, readme }) => {
      const call = window.kiln.call;
      const targets = [];
      for (const provider of ['codex', 'claude']) targets.push(await call<any>('targets.enroll', { name: provider, provider, root: home, scope: 'personal' }));
      const item = await call<any>('items.create', { title: 'Rea review', kind: 'skill', content, files: { 'references/setup.md': btoa(readme) } });
      await call('approvals.approve', { id: item.id, revision: item.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
      for (const target of targets) await call('skills.install', { itemId: item.id, targetId: target.id, confirm: true });
    }, { home, content: skill('先跑 `rea-video --help`。没装就按 `references/setup.md` 安装。'), readme: 'Install ffmpeg and Python 3.10.\n' });
    const claude = path.join(home, '.claude', 'skills', 'rea-review');
    fs.writeFileSync(path.join(claude, 'SKILL.md'), skill('先跑 `sh patches/preflight.sh`，它检查并补回本地修复。再跑 `rea-video --help`。没装就按 `references/setup.md` 安装。'));
    fs.mkdirSync(path.join(claude, 'patches'));
    fs.writeFileSync(path.join(claude, 'patches', 'preflight.sh'), '#!/bin/sh\ncommand -v ffmpeg || exit 1\n');
    await page.getByRole('button', { name: 'Refresh library', exact: true }).click();
    await page.locator('.item-card').filter({ hasText: 'Rea review' }).click();
    const claudeCopy = page.getByRole('region', { name: 'Installs', exact: true }).getByRole('group', { name: 'Installed for' }).getByRole('button', { name: /^Claude/ });
    await expect(claudeCopy).toContainText('edited');
    await claudeCopy.click();

    // Two cards, one per side: when each changed, which is newer, and the button that keeps it, with what it does.
    const dialog = page.getByRole('dialog', { name: 'Edited copy in Claude' });
    const copyCard = dialog.getByRole('region', { name: 'Installed copy' }), libraryCard = dialog.getByRole('region', { name: 'The approved version' });
    await expect(copyCard.locator('.pill.newer')).toHaveText('Newer');
    await expect(copyCard).toContainText(/Edited .*Kiln installed this version here .*; the copy was edited after that\./);
    await expect(copyCard).toContainText('1 file changed · 1 file only here');
    await expect(copyCard.getByRole('button', { name: 'Keep this version' })).toBeVisible();
    await expect(libraryCard).toContainText('Approved in your library.');
    await expect(libraryCard.locator('.pill.newer')).toHaveCount(0);
    await expect(libraryCard.getByRole('button', { name: 'Use this version' })).toBeVisible();
    await expect(libraryCard).toContainText('The edited copy is set aside (kept, not deleted) and this version is written in its place.');
    await expect(dialog.getByRole('button', { name: 'Reinstall approved version' })).toHaveCount(0);

    // The files that differ, side by side: the copy's lines on the left, the library's on the right, in normal text with the words that differ marked.
    const files = dialog.getByRole('region', { name: 'Files' });
    await expect(files).toContainText('2 of 3 files differ');
    const split = files.locator('.split-diff').first();
    await expect(split.locator('.split-head.left')).toHaveText('The installed copy');
    await expect(split.locator('.split-head.right')).toHaveText('The approved version');
    await expect(split.locator('.split-text.left.changed')).toContainText('先跑 `sh patches/preflight.sh`');
    await expect(split.locator('.split-text.right.changed')).toContainText('先跑 `rea-video --help`。');
    await expect(split.locator('.split-text.left.changed mark').first()).toBeVisible();
    expect(await split.locator('.split-text.left.changed').first().evaluate(el => getComputedStyle(el).textDecorationLine)).toBe('none');
    // A file only in the copy fills its column and says it is not in the approved version; identical files wait behind a toggle.
    await files.getByRole('button', { name: /patches\/preflight\.sh/ }).click();
    await expect(files.locator('.split-diff').nth(1).locator('.split-text.right.blank').first()).toHaveText('Not in the approved version');
    await expect(files.getByRole('button', { name: /references\/setup\.md/ })).toHaveCount(0);
    await files.getByRole('button', { name: 'Show 1 identical file' }).click();
    await expect(files.getByRole('button', { name: /references\/setup\.md/ })).toBeVisible();
    await page.screenshot({ path: 'test-results/choose-version.png' });

    // What changed? reads both versions and recommends one; the recommended card says so, and the verdict has the same button.
    const panel = dialog.getByRole('complementary', { name: 'What changed?' });
    await panel.getByRole('button', { name: 'What changed?' }).click();
    await expect(panel).toContainText('The installed copy adds a preflight script', { timeout: 30_000 });
    await expect(panel.locator('.explain-verdict.installed')).toContainText('Keep the installed copy');
    await expect(panel.locator('.explain-verdict')).toContainText('Using the library version drops the preflight script');
    await expect(panel.locator('.side-chip.installed')).toHaveText('Installed copy');
    await expect(copyCard.locator('.pill.recommended')).toHaveText('Recommended');
    await expect(libraryCard.locator('.pill.recommended')).toHaveCount(0);
    // A follow-up question is answered in the same conversation, as Markdown.
    await panel.getByRole('textbox', { name: 'Ask about these changes' }).fill('Does the preflight matter on macOS?');
    await panel.getByRole('button', { name: 'Ask', exact: true }).click();
    await expect(panel.locator('.explain-question')).toHaveText('Does the preflight matter on macOS?');
    await expect(panel.locator('.explain-turn strong')).toHaveText('preflight', { timeout: 30_000 });
    // It continued the explanation's own CLI session.
    const calls = fs.readFileSync(path.join(root, 'claude-calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls.length).toBe(2);
    expect(calls[1].resume).toBe(calls[0].session);
    await page.screenshot({ path: 'test-results/choose-version-explained.png' });
    await dialog.evaluate(el => { el.scrollTop = 0; });
    await page.screenshot({ path: 'test-results/choose-version-top.png' });
    const theme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    for (const other of ['light', 'dark']) { await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), other); await page.screenshot({ path: `test-results/choose-version-${other}.png` }); }
    await page.evaluate(t => t ? document.documentElement.setAttribute('data-theme', t) : document.documentElement.removeAttribute('data-theme'), theme);

    // Opening the dialog again shows the same conversation; once the copy changes (edited from Open folder, say), coming back to
    // Kiln reads both versions again and marks it out of date.
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await claudeCopy.click();
    await expect(panel.locator('.explain-question')).toHaveText('Does the preflight matter on macOS?');
    fs.appendFileSync(path.join(claude, 'patches', 'preflight.sh'), 'echo ok\n');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(panel).toContainText('The last explanation was about files that have changed since.');
    await expect(panel.getByRole('button', { name: 'Explain again' })).toBeVisible();
    await expect(copyCard.locator('.pill.recommended')).toHaveCount(0);
    await panel.getByRole('button', { name: 'Explain again' }).click();
    await expect(panel.locator('.explain-verdict.installed')).toBeVisible({ timeout: 30_000 });
    await expect(panel.locator('.explain-question')).toHaveCount(0);

    // The verdict's button keeps the copy: a new draft, then approving it installs it everywhere.
    await panel.getByRole('button', { name: 'Keep the installed copy' }).click();
    const kept = page.getByRole('dialog');
    await expect(kept.getByRole('heading', { name: 'Changes kept as a draft' })).toBeVisible();
    await kept.getByRole('button', { name: 'Approve & update installs' }).click();
    await expect(page.locator('.toast')).toContainText('the Claude copy is now the installed version, left exactly as it was');
    expect(fs.readFileSync(path.join(home, '.agents', 'skills', 'rea-review', 'patches', 'preflight.sh'), 'utf8')).toContain('echo ok');
    await expect(claudeCopy).toContainText('Installed');
    const runs = await api<{ kind: string; status: string }[]>(page, 'agent.jobs');
    expect(runs.filter(r => r.kind === 'compare').map(r => r.status)).toEqual(['completed', 'completed', 'completed']);
    expect(errors).toEqual([]);
  } finally { await app.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('with What changed? can edit on, it builds an edited version on request, which is reviewed, saved as a draft and installed', async () => {
  test.skip(process.platform === 'win32', 'The fake Claude Code CLI is a POSIX script');
  test.setTimeout(180_000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-choose-edit-'));
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  const env = { ...desktopEnv(root), KILN_DESKTOP_DATA: path.join(root, 'desktop'), CLAUDE_CONFIG_DIR: path.join(root, 'claude-config'), PATH: `${fakeClaude(root)}${path.delimiter}${process.env.PATH}` };
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow(); const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 960));
    await expect(page.getByRole('button', { name: 'Refresh library', exact: true })).toBeVisible();
    await consent(app); useClaude(root);
    await page.evaluate(async ({ home, content }) => {
      const call = window.kiln.call;
      const target = await call<any>('targets.enroll', { name: 'claude', provider: 'claude', root: home, scope: 'personal' });
      const item = await call<any>('items.create', { title: 'Rea review', kind: 'skill', content, files: {} });
      await call('approvals.approve', { id: item.id, revision: item.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
      await call('skills.install', { itemId: item.id, targetId: target.id, confirm: true });
    }, { home, content: skill('先跑 `rea-video --help`。') });
    const claude = path.join(home, '.claude', 'skills', 'rea-review');
    fs.writeFileSync(path.join(claude, 'SKILL.md'), skill('先跑 `sh patches/preflight.sh`。'));
    fs.mkdirSync(path.join(claude, 'patches'));
    fs.writeFileSync(path.join(claude, 'patches', 'fix.diff'), '--- a/tool.py\n+++ b/tool.py\n-print(x)\n+print(x, flush=True)\n');
    await page.getByRole('button', { name: 'Refresh library', exact: true }).click();
    await page.locator('.item-card').filter({ hasText: 'Rea review' }).click();
    const claudeCopy = page.getByRole('region', { name: 'Installs', exact: true }).getByRole('group', { name: 'Installed for' }).getByRole('button', { name: /^Claude/ });
    await claudeCopy.click();
    const dialog = page.getByRole('dialog', { name: 'Edited copy in Claude' });
    // A patch is text, whatever its extension: its lines show, not its size.
    await dialog.getByRole('region', { name: 'Files' }).getByRole('button', { name: /patches\/fix\.diff/ }).click();
    await expect(dialog.getByRole('region', { name: 'Files' })).toContainText('print(x, flush=True)');

    // Off by default: the panel says nothing changes. The switch under it turns editing on for this machine.
    const panel = dialog.getByRole('complementary', { name: 'What changed?' });
    await expect(panel).toContainText('Nothing is changed.');
    const editing = panel.getByRole('checkbox', { name: 'What changed? can edit' });
    await expect(editing).not.toBeChecked();
    await editing.check();
    await expect(panel).toContainText('Ask it to change something and it builds an edited version for you to review.');
    await panel.getByRole('button', { name: 'What changed?' }).click();
    await expect(panel.locator('.explain-verdict.installed')).toBeVisible({ timeout: 30_000 });
    await expect(panel.locator('.explain-edited')).toHaveCount(0);

    // Asked for changes, it builds the edited version; nothing is saved until it is reviewed.
    await panel.getByRole('textbox', { name: 'Ask about these changes' }).fill('Translate it to English.');
    await panel.getByRole('button', { name: 'Ask', exact: true }).click();
    const card = panel.locator('.explain-edited');
    await expect(card).toContainText('Edited version ready', { timeout: 30_000 });
    await expect(card).toContainText('2 files differ from the library version.');
    const calls = fs.readFileSync(path.join(root, 'claude-calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls.map(c => c.edit)).toEqual([true, true]);
    await page.screenshot({ path: 'test-results/choose-version-edited.png' });
    await card.getByRole('button', { name: 'Review and save as draft' }).click();
    const review = page.getByRole('dialog', { name: 'Review the edited version' });
    await expect(review).toContainText('2 of 2 files changed');
    await expect(review.locator('.compare-file').filter({ hasText: 'patches/fix.diff' })).toContainText('new');
    await expect(review.getByRole('textbox', { name: 'Revision note' })).toHaveValue('Edited with What changed?');
    await page.waitForTimeout(400);
    await page.screenshot({ path: 'test-results/choose-version-review.png' });
    await review.getByRole('button', { name: 'Accept as draft' }).click();
    await expect(review).toHaveCount(0);

    // Saved, the library side is the edited version: the panel says so and offers to install it here.
    await expect(dialog.getByRole('region', { name: 'The library draft' })).toBeVisible();
    await expect(panel).toContainText('Your edited version is now the library draft.');
    await expect(panel).not.toContainText('The last explanation was about files that have changed since.');
    await page.screenshot({ path: 'test-results/choose-version-saved.png' });
    await panel.locator('.explain-saved').getByRole('button', { name: 'Use this version' }).click();
    await expect(page.locator('.toast')).toContainText('Rea review');
    expect(fs.readFileSync(path.join(claude, 'SKILL.md'), 'utf8')).toContain('First run `sh patches/preflight.sh`。');
    expect(fs.readFileSync(path.join(claude, 'patches', 'fix.diff'), 'utf8')).toContain('flush=True');
    await expect(claudeCopy).toContainText('Installed');

    expect(errors).toEqual([]);
  } finally { await app.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
