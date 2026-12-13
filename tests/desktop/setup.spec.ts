import { test, expect, _electron as electron } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { readyLibrary } from './fixture';
import { ghCalls, offlineEnv } from './offline';

test('a library without a GitHub repository lands on setup; connecting a Kiln repository opens the workbench', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-setup-'));
  const plain = path.join(root, 'plain library');
  const app = await electron.launch({ ...(process.env.KILN_SETUP_EXE ? { executablePath: process.env.KILN_SETUP_EXE } : { args: ['.'] }), env: { ...process.env, KILN_LIBRARY: plain, KILN_LOCAL: path.join(root, 'private'), KILN_PLAIN_COMMITS: '1' } });
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole('heading', { name: 'Set up your Kiln repository' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Connect GitHub' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Your Kiln repository', exact: true })).toBeVisible();
    // The workbench itself is not reachable until a repository is connected, or a local library is chosen.
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Local library' }).getByRole('button', { name: 'Start with a local library' })).toBeVisible();
    const snapshot = await page.evaluate(async () => await (window as any).kiln.call('snapshot', {}));
    expect(snapshot.repository).toEqual({ standard: false, dedicated: false, git: false, remote: false, ready: false });

    const github = await page.evaluate(() => window.kiln.call<{ authenticated: boolean }>('github.status'));
    if (github.authenticated) {
      const found = await page.evaluate(() => window.kiln.call<{ dedicated: boolean; repo: { nameWithOwner: string } } | null>('github.defaultRepository'));
      if (found?.dedicated) {
        await expect(page.getByText('Your Kiln repository was found')).toBeVisible();
        await expect(page.getByRole('button', { name: 'Use this repository', exact: true })).toBeVisible();
        await expect(page.getByRole('tab', { name: 'Create new' })).toHaveCount(0);
        await page.screenshot({ path: 'artifacts/setup-existing-repository.png' });
        await page.getByRole('button', { name: 'Use something else' }).click();
        await expect(page.getByRole('tab', { name: 'Create new' })).toBeVisible();
        await expect(page.getByLabel('Repository name', { exact: true })).toHaveValue('my-kiln-2');
      }
    }

    // Attaching a ready repository (what "Open a folder here" does after the native picker) makes Kiln usable.
    const library = readyLibrary(root);
    await page.evaluate(async root => { await (window as any).kiln.call('desktop.attach', { root }); }, library);
    await page.reload();
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
    await page.getByRole('button', { name: 'Settings & repository' }).click();
    await expect(page.getByRole('heading', { name: 'Kiln repository' })).toBeVisible();
    // The fixture's initial commit was never pushed; the card says so and Push now sends it.
    await expect(page.getByText('1 commit not on GitHub yet')).toBeVisible();
    await page.getByRole('button', { name: 'Push now' }).click();
    await expect(page.locator('.connected-repo')).not.toContainText('not on GitHub yet');
    await expect(page.getByRole('button', { name: 'Push now' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Connect a different repository…' })).toBeVisible();
    await page.getByRole('button', { name: 'Connect a different repository…' }).click();
    await expect(page.getByRole('heading', { name: 'Your Kiln repository is ready' })).toBeVisible();
    // A connected repository is never offered as a local library.
    await expect(page.getByRole('region', { name: 'Local library' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Start using Kiln' }).click();
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  } finally { await app.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('without GitHub CLI, a new user starts with a local library: approvals, menus and Settings stay local, and Setup can be left again', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-setup-local-'));
  const plain = path.join(root, 'plain library'), env = offlineEnv(root, plain);
  const app = await electron.launch({ args: ['.'], env });
  try {
    const page = await app.firstWindow();
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    const local = page.getByRole('region', { name: 'Local library' });
    await expect(page.getByRole('heading', { name: 'Set up your Kiln repository' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Get GitHub CLI' })).toBeVisible();
    await expect(local).toContainText('No GitHub account, or not right now?');
    await expect(local).toContainText(plain);
    await local.getByRole('button', { name: 'Start with a local library' }).click();
    await expect(nav).toBeVisible();
    const repository = await page.evaluate(async () => (await window.kiln.call<{ repository: unknown }>('snapshot', {})).repository);
    expect(repository).toEqual({ standard: false, dedicated: false, git: false, remote: false, ready: false, local: true });
    // From here on nothing runs GitHub CLI unless asked: not the workbench, not approving, not Settings.
    const before = ghCalls(root).length;

    // Approve in the item's rail: approved on this machine, never "On GitHub" or waiting for a push.
    const content = '---\nname: careful-review\ndescription: Review a change for correctness and clear evidence.\n---\nRead the diff.';
    const home = env.KILN_HOME;
    await page.evaluate(async content => { await window.kiln.call('items.create', { kind: 'skill', title: 'Careful review', content, collection: 'Personal' }); }, content);
    await page.getByRole('button', { name: 'Refresh library' }).click();
    await page.locator('.item-card', { hasText: 'Careful review' }).click();
    await expect(page.getByRole('heading', { name: 'Careful review', level: 1 })).toBeVisible();
    const rail = page.getByRole('complementary', { name: 'Item status and organisation' });
    await expect(rail.getByRole('button', { name: 'Approve', exact: true })).toHaveAttribute('title', 'Approve this revision on this machine.');
    await rail.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByText('Approved on this machine. This library is local, so nothing is pushed.')).toBeVisible();
    await expect(page.locator('.item-state .badge')).toHaveText('approved locally');
    await expect(rail).toContainText('No · local library');
    await expect(rail).not.toContainText('On GitHub');
    await expect(page.getByLabel('On GitHub')).toHaveCount(0);
    expect(await page.evaluate(async () => (await window.kiln.call<{ publish: unknown[] }>('snapshot', {})).publish)).toEqual([]);

    // Installs work as usual.
    await page.evaluate(async home => {
      const snapshot = await window.kiln.call<{ items: { id: string }[] }>('snapshot', {});
      const target = await window.kiln.call<{ id: string }>('targets.enroll', { name: 'Claude skills', root: home, provider: 'claude', scope: 'personal', profile: 'Personal' });
      await window.kiln.call('skills.install', { itemId: snapshot.items[0].id, targetId: target.id, confirm: true });
    }, home);
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'careful-review', 'SKILL.md'))).toBe(true);

    // The library's menus and status bar have nothing for GitHub: no pull, push or publishing.
    await page.getByRole('toolbar', { name: 'Item navigation' }).getByRole('button', { name: 'Library', exact: true }).click();
    await page.getByRole('button', { name: 'Refresh library' }).click();
    const card = page.locator('.item-card', { hasText: 'Careful review' });
    await expect(card).toContainText('Approved');
    await card.click({ button: 'right' });
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(menu).not.toContainText('GitHub');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Local library' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^(Pull|Push now)$/ })).toHaveCount(0);

    // Without a default deployment, only explicit server setup is offered.
    await nav.getByRole('button', { name: 'Machines' }).click();
    await expect(page.getByRole('button', { name: 'Connect to your own server' })).toBeVisible();
    expect(await page.evaluate(() => window.kiln.call('cloud.state'))).toEqual({ status: 'unconfigured' });
    for (const role of ['button', 'link', 'tab'] as const) {
      await expect(page.getByRole(role, { name: /sign in|add (?:this |a )?machine|kiln cloud/i })).toHaveCount(0);
    }

    // Settings says what a local library is, offers GitHub, and checks nothing with GitHub by itself.
    await page.getByRole('button', { name: 'Settings & repository' }).click();
    const card2 = page.getByRole('region', { name: 'Kiln library' });
    await expect(card2.getByRole('heading', { name: 'Kiln library' })).toBeVisible();
    await expect(card2).toContainText('This library is used on this machine only.');
    await expect(card2).toContainText('Export library');
    await expect(page.getByText('This library is local, so Kiln doesn’t check GitHub for it.', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: /Fetch from GitHub|Pull from GitHub|Push now/ })).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(ghCalls(root).slice(before)).toEqual([]);

    // Connect GitHub… opens Setup for a local library, which checks GitHub CLI because it was asked to, and can be left again.
    await card2.getByRole('button', { name: 'Connect GitHub…' }).click();
    await expect(page.getByRole('heading', { name: 'Set up your Kiln repository' })).toBeVisible();
    await expect(local).toContainText('You’re using a local library');
    await expect(local).toContainText('Restore export');
    await expect(page.getByText('This folder is not a Kiln repository.')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Get GitHub CLI' })).toBeVisible();
    expect(ghCalls(root).length).toBeGreaterThan(before);
    await local.getByRole('button', { name: 'Keep using the local library' }).click();
    await expect(nav).toBeVisible();

    // The choice survives a restart.
    await page.reload();
    await expect(nav).toBeVisible();
  } finally { await app.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a library inside an unrelated Git repository is never used locally; a new local library folder is made instead', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-setup-repo-'));
  const project = path.join(root, 'project'), library = path.join(project, 'skills');
  fs.mkdirSync(library, { recursive: true }); fs.writeFileSync(path.join(project, 'README.md'), '# Somebody else’s project\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', project, '-c', 'user.name=Kiln Test', '-c', 'user.email=kiln-test@example.invalid', ...args], { encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q', '--initial-branch=main'); git('add', 'README.md'); git('commit', '-q', '-m', 'Project');
  const head = git('rev-parse', 'HEAD');
  const env = offlineEnv(root, library);
  const app = await electron.launch({ args: ['.'], env });
  try {
    const page = await app.firstWindow();
    const local = page.getByRole('region', { name: 'Local library' });
    await expect(page.getByRole('heading', { name: 'Set up your Kiln repository' })).toBeVisible();
    await expect(local).toContainText('is in a Git repository');
    await expect(local.getByRole('button', { name: 'Start with a local library' })).toHaveCount(0);
    // Asked directly, the backend refuses too.
    const refused = await page.evaluate(() => window.kiln.call('repository.useLocally', { confirm: true }).then(() => '', (error: Error) => error.message));
    expect(refused).toContain('LOCAL_LIBRARY_UNAVAILABLE');
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toHaveCount(0);

    await expect(local.getByLabel('Local library name', { exact: true })).toHaveValue('kiln-library');
    const parent = path.join(root, 'Local libraries');
    await local.getByLabel('Keep it under', { exact: true }).fill(parent);
    await local.getByRole('button', { name: 'Create a local library' }).click();
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
    const snapshot = await page.evaluate(async () => { const value = await window.kiln.call<{ root: string; repository: unknown }>('snapshot', {}); return { root: value.root, repository: value.repository }; });
    expect(snapshot).toEqual({ root: path.join(parent, 'kiln-library'), repository: { standard: false, dedicated: false, git: false, remote: false, ready: false, local: true } });
    // The project's history is untouched: no commit, branch or Kiln choice for it.
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('status', '--porcelain', '--', 'README.md')).toBe('');
    expect(ghCalls(root).every(call => call === '--version')).toBe(true);
  } finally { await app.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
