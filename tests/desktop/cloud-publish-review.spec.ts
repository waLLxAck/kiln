import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SyncView } from '../../packages/cloud/sync';
import { approveText, type GuideApprovalInput, type GuideStep } from '../../packages/cloud/guided-contract';
import type { Item } from '../../packages/protocol/schema';
import { guideState, rule, self, skill } from '../guide-ui-fixture';
import { offlineEnv } from './offline';

type Reply = { id: number; ok: boolean; data?: unknown; error?: { message: string } };

// The desktop's actual approval and library routes. Only the account, its guide and its Cloud versions are simulated.
test('a shared skill with scripts: approving opens its Publish review, and the Library, Kiln Cloud’s panel and Sync settings offer it while it waits', async ({}, info) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-publish-review-')), home = path.join(root, 'home');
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
  state.devices = state.devices.slice(0, 1);
  const cloud = { status: 'connected', account: 'test', keyId: self, name: 'Work laptop', ready: true, online: true,
    machines: state.devices.map(d => ({ ...d, self: true, name: d.label, platform: 'linux', status: 'trusted', access: 'change', code: '0000-0000', sharing: null })),
    sharing: { status: 'off', locations: [], skills: [], excluded: [] }, comparison: { rows: [], totals: {} } };
  const view: SyncView = { status: 'ready', access: 'active', readOnly: false, reason: '', error: '', rows: [], queue: [],
    library: { identity: 'library', adoptable: [], unavailable: 0 }, usage: null, github: false, holdWarnings: 0, targets: [], refreshedAt: 1 };
  const calls: { method: string; args: unknown }[] = [], errors: string[] = [];
  const reason = 'Review scripts and executable files before publishing it.';
  try {
    await new Promise<void>((resolve, reject) => {
      backend.on('message', (reply: Reply & { ready?: boolean }) => {
        if (reply.ready) return resolve();
        waiting.get(reply.id)?.(reply); waiting.delete(reply.id);
      });
      backend.once('exit', code => reject(new Error(`Library worker exited (${code})`)));
    });
    const item = (await local('items.create', { title: 'Video breakdown', kind: 'skill',
      content: '---\nname: video-breakdown\ndescription: Break a reference video down shot by shot.\n---\n\n# Shots\nRun the probe first.\n',
      files: { 'scripts/probe.py': Buffer.from('print("probe")\n').toString('base64') } })).data as Item;
    // Shared with this machine. The version approved earlier is the one in Kiln Cloud; the library now holds a newer draft.
    const row = skill(item.id, item.title, 'both');
    const shared = row.cloud.current!.revision;
    row.local!.revision = item.revision; row.local!.approved = shared;
    view.rows.push(row);
    state.rules[item.id] = rule({ scope: 'selected', included: [self] });
    const newer: GuideStep = { itemId: item.id, title: item.title, action: 'receive', revision: shared, targetIds: [], detail: 'Install the assigned skill here.',
      problem: 'Newer here than in Kiln Cloud. Publish it to update the shared version.', review: 'publish' };
    // What the next Publish review reads. A guided publish that fails reads it again.
    const next = { token: 'f'.repeat(32), findings: [] as unknown[], withdrawn: false, fail: false };
    const preview = () => ({ itemId: item.id, token: next.token, ready: true, blocked: [], title: item.title, name: 'video-breakdown',
      revision: item.revision, current: true, invocation: { claude: true, codex: true }, findings: next.findings, scrub: [], follow: false, risk: 'Review scripts and executable files individually.',
      files: [{ path: 'SKILL.md', size: 128, script: false }, { path: 'scripts/probe.py', size: 15, script: true }], fileCount: 2, totalBytes: 143,
      head: { state: 'current', withdrawn: next.withdrawn, candidates: 0, current: { revision: shared, byThisMachine: true } } });
    Reflect.deleteProperty(env, 'ELECTRON_RUN_AS_NODE');
    app = await electron.launch({ args: [path.resolve('tests/desktop/renderer-host.cjs')], env });
    const page = await app.firstWindow();
    page.on('pageerror', error => errors.push(error.message));
    const changed = () => page.evaluate(() => window.dispatchEvent(new Event('kiln:cloud-changed')));
    const ok = (data: unknown) => ({ ok: true, data });
    await page.exposeFunction('__kilnCall', async (method: string, args: unknown) => {
      if (method.startsWith('cloudGuide.afterApproval') || method === 'cloudGuide.refresh' || method === 'cloudSync.publishPreview' || method === 'approvals.approve') calls.push({ method, args });
      switch (method) {
        case 'cloud.state': return ok(cloud);
        case 'cloud.access': case 'cloudRemote.view': return ok(null);
        case 'cloudSync.state': case 'cloudSync.refresh': return ok(view);
        case 'cloudSync.publishPreview': return ok(preview());
        case 'cloudGuide.state': case 'cloudGuide.refresh': return ok(state);
        case 'cloudGuide.afterApproval': {
          const reviewed = (args as { reviewed?: unknown }).reviewed;
          if (!reviewed) {
            row.local!.approved = item.revision; row.relation = 'local-newer'; state.needsReview = [newer];
            return ok({ ...state, outcomes: [{ itemId: item.id, title: item.title, ok: false, review: 'publish', detail: reason }] });
          }
          if (next.fail) { next.fail = false; return ok({ ...state, outcomes: [{ itemId: item.id, title: item.title, ok: false, detail: 'Kiln Cloud couldn’t be reached. Try again.' }] }); }
          row.cloud.current!.revision = item.revision; row.relation = 'same'; state.needsReview = [];
          return ok({ ...state, outcomes: [{ itemId: item.id, title: item.title, ok: true, detail: 'Publish the approved version (2 files).' }] });
        }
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

    // Approving updates the shared version. Its scripts send it to its own review instead of an error.
    await page.locator('.item-card .item-title', { hasText: item.title }).click();
    await expect(page.getByRole('heading', { name: item.title, level: 1 })).toBeVisible();
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(dialog.getByRole('radio', { name: 'Update shared version' })).toBeChecked();
    await button('Approve').click();
    const review = page.getByRole('dialog', { name: /Publish to Kiln Cloud/ });
    await expect(review).toContainText('Approved here. Check its files before it’s shared.');
    await expect(review).toContainText(reason);
    await expect(review.locator('.share-files li', { hasText: 'scripts/probe.py' })).toContainText('script');
    await expect(review).toContainText('Publishing updates the shared version.');
    await expect(page.locator('.notice.error, [role="alert"]', { hasText: 'couldn’t finish syncing' })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('approval-review.png'), animations: 'disabled' });
    await review.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(review).toHaveCount(0);
    await expect(page.getByText(`Published “${item.title}” to Kiln Cloud.`)).toBeVisible();
    const guided = calls.filter(c => c.method === 'cloudGuide.afterApproval').map(c => c.args);
    expect(guided).toEqual([
      { itemId: item.id, revision: item.revision, action: 'publish', version: 4, confirm: true },
      { itemId: item.id, revision: item.revision, action: 'publish', version: 4, confirm: true, reviewed: { token: 'f'.repeat(32), acknowledgeFindings: false } },
    ]);

    // Closed without publishing, the Library's machine panel offers the same review.
    row.cloud.current!.revision = shared; row.relation = 'local-newer'; state.needsReview = [newer];
    await changed();
    const panel = page.locator('.skill-machines');
    await expect(panel).toContainText('Newer here than in Kiln Cloud. Publish it to update the shared version.');
    // Withdrawn meanwhile: sync can't replace a withdrawal, so the review says where that's done instead of offering it.
    next.withdrawn = true;
    await panel.getByRole('button', { name: 'Review and publish…' }).click();
    await expect(review).toContainText('scripts/probe.py');
    await expect(review.locator('.publish-why')).toHaveCount(0);
    await expect(review).toContainText('This skill is withdrawn in Kiln Cloud, so sync can’t publish it.');
    await expect(review.getByRole('checkbox', { name: /replace the withdrawal/ })).toHaveCount(0);
    await expect(review.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
    await review.getByRole('button', { name: 'Not now', exact: true }).click();
    next.withdrawn = false;
    await expect(review).toHaveCount(0);
    await page.locator('#cloud').screenshot({ path: info.outputPath('library-panel.png'), animations: 'disabled' }).catch(() => panel.screenshot({ path: info.outputPath('library-panel.png'), animations: 'disabled' }));

    // Kiln Cloud's panel in the sidebar lists it as newer here, not as a conflict, and Publish… opens the same review.
    // The panel stays open underneath and checks again once the review closes.
    await page.getByRole('button', { name: 'Kiln Cloud sync status' }).click();
    const quick = page.getByRole('dialog', { name: 'Kiln Cloud' }), entry = quick.getByRole('listitem').filter({ hasText: item.title });
    await expect(entry).toContainText('Newer here than in Kiln Cloud. Publish it to update the shared version.');
    await expect(entry.getByRole('button')).toHaveText(['Publish…']);
    await expect(quick).not.toContainText('conflict');
    await quick.screenshot({ path: info.outputPath('cloud-panel.png'), animations: 'disabled' });
    const refreshes = calls.filter(c => c.method === 'cloudGuide.refresh').length;
    await entry.getByRole('button', { name: 'Publish…' }).click();
    await expect(review).toContainText('scripts/probe.py');
    await review.getByRole('button', { name: 'Not now', exact: true }).click();
    await expect(review).toHaveCount(0);
    await expect(quick).toBeVisible();
    await expect.poll(() => calls.filter(c => c.method === 'cloudGuide.refresh').length).toBeGreaterThan(refreshes);
    await page.keyboard.press('Escape');
    await expect(quick).toHaveCount(0);

    // And so does Sync settings, instead of only "Open in Library". It checks again after the review closes.
    await page.evaluate(() => window.dispatchEvent(new Event('kiln:guided-setup')));
    const manage = page.getByRole('dialog', { name: /Manage sync/ });
    const attention = manage.getByRole('region', { name: 'Needs attention' });
    await expect(attention).toContainText('Newer here than in Kiln Cloud. Publish it to update the shared version.');
    await expect(attention.getByRole('button', { name: 'Open in Library' })).toHaveCount(0);
    await manage.screenshot({ path: info.outputPath('sync-settings.png'), animations: 'disabled' });
    const reads = calls.filter(c => c.method === 'cloudSync.publishPreview').length;
    // Likely private details need acknowledging, and only for the preview they were shown in.
    Object.assign(next, { token: 'a'.repeat(32), findings: [{ id: 'f1', kind: 'personal-path', path: 'SKILL.md', line: 6, label: 'Personal path', excerpt: '/home/ada' }], fail: true });
    await attention.getByRole('button', { name: 'Review and publish…' }).click();
    await expect(review).toContainText('scripts/probe.py');
    expect(calls.filter(c => c.method === 'cloudSync.publishPreview')).toHaveLength(reads + 1);
    const publish = review.getByRole('button', { name: 'Publish', exact: true }), acknowledge = review.getByRole('checkbox', { name: /I reviewed these/ });
    await expect(publish).toBeDisabled();
    await acknowledge.check();
    next.token = 'b'.repeat(32);
    await publish.click();
    await expect(review).toContainText('Kiln Cloud couldn’t be reached. Try again.');
    await expect.poll(() => calls.filter(c => c.method === 'cloudSync.publishPreview').length).toBe(reads + 2);
    await expect(acknowledge).not.toBeChecked();
    await expect(publish).toBeDisabled();
    await acknowledge.check();
    await publish.click();
    await expect(review).toHaveCount(0);
    await expect(attention).toHaveCount(0);
    expect(calls.filter(c => c.method === 'cloudGuide.afterApproval').slice(-2).map(c => (c.args as GuideApprovalInput).reviewed)).toEqual([
      { token: 'a'.repeat(32), acknowledgeFindings: true }, { token: 'b'.repeat(32), acknowledgeFindings: true },
    ]);
    expect(errors).toEqual([]);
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

// The receiving side: a shared skill with scripts isn't installed on a machine that never approved it. Sync settings sends it to its review there.
test('a machine receiving a shared skill with scripts: Sync settings opens its review, and approving there settles sync. Using Kiln Cloud’s version in the Resolve window leads to the same review', async ({}, info) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-incoming-review-')), home = path.join(root, 'home');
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
  state.devices = state.devices.slice(0, 1);
  const cloud = { status: 'connected', account: 'test', keyId: self, name: 'Work laptop', ready: true, online: true,
    machines: state.devices.map(d => ({ ...d, self: true, name: d.label, platform: 'linux', status: 'trusted', access: 'change', code: '0000-0000', sharing: null })),
    sharing: { status: 'off', locations: [], skills: [], excluded: [] }, comparison: { rows: [], totals: {} } };
  const row = skill('videobreakdown', 'Video breakdown', 'cloud'), revision = row.cloud.current!.revision;
  const view: SyncView = { status: 'ready', access: 'active', readOnly: false, reason: '', error: '', rows: [row], queue: [],
    library: { identity: 'library', adoptable: [], unavailable: 0 }, usage: null, github: false, holdWarnings: 0, targets: [], refreshedAt: 1 };
  state.rules = { [row.itemId]: rule() };
  const reason = 'Review scripts and executable files individually.';
  state.needsReview = [{ itemId: row.itemId, title: row.title, action: 'receive', revision, targetIds: [], detail: 'Install the assigned skill here.', problem: reason, review: 'incoming' }];
  const file = (p: string, after: string, script: boolean) => ({ path: p, status: 'added', text: true, script, before: null, after, beforeSize: null, afterSize: after.length });
  const incoming = { token: 'e'.repeat(32), state: 'new', ready: true, blocked: [], title: row.title, name: row.name, revision,
    release: { releaseId: 'current', revision, publishedAt: 1, byThisMachine: false, current: true, candidate: false },
    local: null, library: { match: 'same' }, metadata: [], invocation: { before: null, after: { claude: true, codex: true } },
    files: [file('SKILL.md', '---\nname: videobreakdown\n---\n\nRun the probe first.\n', false), file('scripts/probe.py', 'print("probe")\n', true)],
    findings: [], problems: [], nameConflicts: [], evidence: [] };
  const calls: { method: string; args: unknown }[] = [], errors: string[] = [];
  // Changed here and in Kiln Cloud: Compare… in Kiln Cloud's panel.
  const notes = skill('meeting-notes', 'Meeting notes', 'both'), mine = 'b'.repeat(64);
  notes.relation = 'diverged'; notes.local!.revision = notes.local!.approved = mine;
  try {
    await new Promise<void>((resolve, reject) => {
      backend.on('message', (reply: Reply & { ready?: boolean }) => {
        if (reply.ready) return resolve();
        waiting.get(reply.id)?.(reply); waiting.delete(reply.id);
      });
      backend.once('exit', code => reject(new Error(`Library worker exited (${code})`)));
    });
    Reflect.deleteProperty(env, 'ELECTRON_RUN_AS_NODE');
    app = await electron.launch({ args: [path.resolve('tests/desktop/renderer-host.cjs')], env });
    const page = await app.firstWindow();
    page.on('pageerror', error => errors.push(error.message));
    const ok = (data: unknown) => ({ ok: true, data });
    await page.exposeFunction('__kilnCall', async (method: string, args: unknown) => {
      if (method.startsWith('cloudSync.') || method.startsWith('cloudConflict.') || ['cloudGuide.refresh', 'cloudGuide.afterApproval'].includes(method)) calls.push({ method, args });
      switch (method) {
        case 'cloud.state': return ok(cloud);
        case 'cloud.access': case 'cloudRemote.view': return ok(null);
        case 'cloudSync.state': case 'cloudSync.refresh': return ok(view);
        case 'cloudSync.incomingPreview': return ok(incoming);
        case 'cloudSync.approve': return ok({ itemId: row.itemId });
        case 'cloudGuide.refresh':
          // Sync installs the version approved here on its next pass.
          if (calls.some(c => c.method === 'cloudSync.approve')) { state.needsReview = []; row.relation = 'same'; }
          return ok(state);
        case 'cloudGuide.state': return ok(state);
        case 'cloudGuide.afterApproval':
          if ((args as { itemId: string }).itemId !== notes.itemId) break;
          Object.assign(notes, { approveIn: null, relation: 'same' }); notes.local!.approved = revision; state.needsReview = [];
          state.outcomes = [{ itemId: notes.itemId, title: notes.title, ok: true, detail: 'Installed.' }];
          return ok(state);
        case 'cloudConflict.preview': {
          const version = (hash: string, content: string) => ({ content, revision: hash, metadata: { title: notes.title } });
          return ok({ token: 'f'.repeat(32), original: null, local: version(mine, 'Mine'), cloud: version(revision!, 'Theirs'), variant: false, options: [], parts: [], copy: null, mergeBlocked: 'Other files differ.', aiBlocked: '', askBlocked: '', canEdit: false, releaseId: 'current',
            comparison: { destination: '', revision: mine, exists: true, installedHash: 'cloud:a', linkedTo: null, changedAt: null, savedAt: null, approved: true, wrote: null, same: null, cloud: { revision, by: '', changed: 'both' },
              files: [{ path: 'SKILL.md', status: 'changed', text: true, library: 'Theirs', installed: 'Mine', librarySize: 6, installedSize: 4 }] } });
        }
        case 'cloudConflict.cancel': return ok(null);
        case 'cloudConflict.save': {
          // What the main process reports next: Kiln Cloud's version is the draft here, and only its approval is missing.
          state.conflicts = []; notes.approveIn = 'review'; notes.local!.revision = revision!;
          state.needsReview = [{ itemId: notes.itemId, title: notes.title, action: 'receive', revision, targetIds: [], detail: 'Install the assigned skill here.', problem: approveText.review, review: 'incoming' }];
          Object.assign(incoming, { title: notes.title, name: notes.itemId, state: 'current', ready: false, local: { revision, status: 'draft', approved: false, incomingApproved: false } });
          return ok({ itemId: notes.itemId, revision });
        }
        case 'agent.compareThread': return ok([]);
      }
      return local(method, args);
    });
    await page.addInitScript(`window.kiln = { platform: 'linux', call: async (method, args = {}) => {
      const reply = await window.__kilnCall(method, args);
      if (!reply.ok) throw new Error(reply.error.message);
      return reply.data;
    } };`);
    await page.goto('kiln://app/index.html');
    await expect(page.getByRole('region', { name: 'Skills only in Kiln Cloud' })).toContainText(row.title);

    await page.evaluate(() => window.dispatchEvent(new Event('kiln:guided-setup')));
    const manage = page.getByRole('dialog', { name: /Manage sync/ });
    const attention = manage.getByRole('region', { name: 'Needs attention' });
    await expect(attention).toContainText(reason);
    await expect(attention.getByRole('button', { name: 'Open in Library' })).toHaveCount(0);
    await manage.screenshot({ path: info.outputPath('incoming-sync-settings.png'), animations: 'disabled' });
    await attention.getByRole('button', { name: 'Review…' }).click();
    const review = page.getByRole('dialog', { name: /Review “Video breakdown”/ });
    await expect(review).toContainText('New to this library');
    await expect(review.getByRole('button', { name: /scripts\/probe\.py/ })).toContainText('script');
    await expect(review).toContainText('Kiln Cloud sync then installs it in your sync folders');
    await page.screenshot({ path: info.outputPath('incoming-review.png'), animations: 'disabled' });
    await review.getByRole('button', { name: 'Approve here' }).click();
    await expect(review).toHaveCount(0);
    await expect(page.getByText('Approved “Video breakdown” here. Kiln Cloud sync can now install it.')).toBeVisible();
    await expect(attention).toHaveCount(0);
    expect(calls.find(c => c.method === 'cloudSync.approve')?.args).toMatchObject({ token: 'e'.repeat(32), confirm: true });

    await page.keyboard.press('Escape');
    await expect(manage).toHaveCount(0);
    view.rows.push(notes); state.rules[notes.itemId] = rule(); state.conflicts = [notes.itemId];
    await page.evaluate(() => window.dispatchEvent(new Event('kiln:cloud-changed')));
    const panel = page.getByRole('dialog', { name: 'Kiln Cloud' }), entry = panel.getByRole('listitem').filter({ hasText: 'Meeting notes' });
    await page.getByRole('button', { name: 'Kiln Cloud sync status' }).click();
    await entry.getByRole('button', { name: 'Compare…' }).click();
    const resolve = page.getByRole('dialog', { name: 'Resolve changes to Meeting notes' });
    await resolve.getByRole('button', { name: 'Use this version' }).click();
    const approval = page.getByRole('dialog', { name: /Review “Meeting notes”/ });
    await expect(approval).toContainText('Saved here, not approved yet');
    await expect(approval.getByRole('button', { name: 'Keep as draft' })).toHaveCount(0);
    await expect(resolve).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('after-use-this-version.png'), animations: 'disabled' });
    // Deciding later leaves the one thing to do, never another comparison of two equal versions.
    await approval.getByRole('button', { name: 'Close', exact: true }).last().click();
    await expect(entry).toContainText('Saved here from Kiln Cloud. Approve it to use it.');
    await expect(entry.getByRole('button')).toHaveText(['Approve…']);
    await page.screenshot({ path: info.outputPath('approve-later.png'), animations: 'disabled' });
    await entry.getByRole('button', { name: 'Approve…' }).click();
    await approval.getByRole('button', { name: 'Approve here' }).click();
    await expect(approval).toHaveCount(0);
    await expect(page.getByText('Approved “Meeting notes” and installed it here.')).toBeVisible();
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('heading', { name: 'Needs attention' })).toHaveCount(0);
    await expect(entry).toHaveCount(0);
    expect(calls.findLast(c => c.method === 'cloudGuide.afterApproval')?.args).toEqual({ itemId: notes.itemId, revision, action: 'receive', version: state.version, installHere: true, confirm: true });
    expect(calls.filter(c => c.method === 'cloudConflict.preview')).toHaveLength(1);
    expect(errors).toEqual([]);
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
