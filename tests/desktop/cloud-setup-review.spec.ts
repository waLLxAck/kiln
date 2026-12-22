import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SyncView } from '../../packages/cloud/sync';
import type { GuideApprovalInput, GuidePreview, GuidePreviewInput, GuideStep } from '../../packages/cloud/guided-contract';
import type { Item } from '../../packages/protocol/schema';
import { guideState, rule, self, skill } from '../guide-ui-fixture';
import { offlineEnv } from './offline';

type Reply = { id: number; ok: boolean; data?: unknown; error?: { message: string } };

// The desktop's actual library routes and folders. Only the account, its guide and its Cloud versions are simulated.
test('setup’s review offers the step that settles each skill it leaves out, and makes the plan again once that is done', async ({}, info) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-setup-review-')), home = path.join(root, 'home');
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
  state.devices = state.devices.slice(0, 1);
  state.rules = {};
  const cloud = { status: 'connected', account: 'test', keyId: self, name: 'Work laptop', ready: true, online: true,
    machines: state.devices.map(d => ({ ...d, self: true, name: d.label, platform: 'linux', status: 'trusted', access: 'change', code: '0000-0000', sharing: null })),
    sharing: { status: 'off', locations: [], skills: [], excluded: [] }, comparison: { rows: [], totals: {} } };
  const view: SyncView = { status: 'ready', access: 'active', readOnly: false, reason: '', error: '', rows: [], queue: [],
    library: { identity: 'library', adoptable: [], unavailable: 0 }, usage: null, github: false, holdWarnings: 0, targets: [], refreshedAt: 1 };
  const calls: { method: string; args: unknown }[] = [], errors: string[] = [];
  const scripts = 'Review scripts and executable files before publishing it.';
  const sameName = 'Another skill here holds this folder name. Consolidate them in Library, or rename one.';
  try {
    await new Promise<void>((resolve, reject) => {
      backend.on('message', (reply: Reply & { ready?: boolean }) => {
        if (reply.ready) return resolve();
        waiting.get(reply.id)?.(reply); waiting.delete(reply.id);
      });
      backend.once('exit', code => reject(new Error(`Library worker exited (${code})`)));
    });
    const create = async (title: string, name: string, files: Record<string, string> = {}) => (await local('items.create', { title, kind: 'skill',
      content: `---\nname: ${name}\ndescription: ${title}.\n---\n\nRead the entire file.\n`, files })).data as Item;
    // Approved here and not in Kiln Cloud yet. One bundles a script, so it waits for its own Publish review.
    const video = await create('Video breakdown', 'video-breakdown', { 'scripts/probe.py': Buffer.from('print("probe")\n').toString('base64') });
    const notes = await create('Meeting notes', 'meeting-notes');
    // In Kiln Cloud, and another approved skill here installs under the same folder name.
    const standup = await create('Standup notes', 'standup-notes');
    const row = (item: Item, source: 'local' | 'both') => {
      const r = skill(item.id, item.title, source);
      r.local!.revision = r.local!.approved = item.revision;
      if (r.cloud.current) r.cloud.current.revision = r.cloud.current.rendered = item.revision;
      return r;
    };
    // Only in Kiln Cloud, and the meeting notes here hold its folder name.
    const remote = skill('remote-notes', 'Shared notes', 'cloud');
    view.rows.push(row(video, 'local'), row(notes, 'local'), row(standup, 'both'), remote);
    state.rules[standup.id] = rule(); state.rules[remote.itemId] = rule();
    const problems = new Map<string, Pick<GuideStep, 'problem' | 'review' | 'holder'>>([
      [video.id, { problem: scripts, review: 'publish' }], [standup.id, { problem: sameName }],
      [remote.itemId, { problem: sameName, holder: notes.id }],
    ]);
    const previews: GuidePreviewInput[] = [];
    const publishPreview = () => ({ itemId: video.id, token: 'f'.repeat(32), ready: true, blocked: [], title: video.title, name: 'video-breakdown',
      revision: video.revision, current: true, invocation: { claude: true, codex: true }, findings: [], scrub: [], follow: false, risk: 'Review scripts and executable files individually.',
      files: [{ path: 'SKILL.md', size: 96, script: false }, { path: 'scripts/probe.py', size: 15, script: true }], fileCount: 2, totalBytes: 111,
      head: { state: 'none', withdrawn: false, candidates: 0, current: null } });
    Reflect.deleteProperty(env, 'ELECTRON_RUN_AS_NODE');
    app = await electron.launch({ args: [path.resolve('tests/desktop/renderer-host.cjs')], env });
    const page = await app.firstWindow();
    page.on('pageerror', error => errors.push(error.message));
    const ok = (data: unknown) => ({ ok: true, data });
    await page.exposeFunction('__kilnCall', async (method: string, args: unknown) => {
      if (method.startsWith('cloudGuide.') || method === 'cloudSync.publishPreview') calls.push({ method, args });
      switch (method) {
        case 'cloud.state': return ok(cloud);
        case 'cloud.access': case 'cloudRemote.view': return ok(null);
        case 'cloudSync.state': case 'cloudSync.refresh': return ok(view);
        case 'cloudSync.publishPreview': return ok(publishPreview());
        case 'cloudGuide.state': case 'cloudGuide.refresh': return ok(state);
        case 'cloudGuide.defer': state.setup = 'later'; return ok(state);
        case 'targets.prepareDestinations': {
          const result = await local(method, args);
          if (result.ok) view.targets = (result.data as string[]).map((targetId, i) => {
            const place = (args as { destinations: { place: string }[] }).destinations[i].place, location = place.includes('claude') ? 'claude' : 'codex';
            return { targetId, place, location, profile: '', name: location, label: location, shared: false };
          });
          return result;
        }
        case 'cloudGuide.preview': {
          const request = args as GuidePreviewInput;
          previews.push(request);
          const plan: GuidePreview = { token: `plan ${previews.length}`, expiresAt: Date.now() + 60_000, settings: request.settings, rules: state.rules,
            steps: request.choices.map(choice => {
              const r = view.rows.find(x => x.itemId === choice.itemId)!;
              const action = choice.action === 'skip' ? 'skip' : choice.action === 'core' ? 'publish' : 'receive';
              return { action, itemId: r.itemId, title: r.title, revision: r.local?.revision ?? null, targetIds: request.settings.targetIds,
                problem: '', detail: 'Checked the exact revision.', ...problems.get(r.itemId) };
            }) };
          return ok(plan);
        }
        case 'cloudGuide.afterApproval': {
          // Published from its own review: in Kiln Cloud and in Core now, nothing left to review.
          const r = view.rows.find(x => x.itemId === video.id)!;
          r.cloud = row(video, 'both').cloud; r.relation = 'same';
          state.rules[video.id] = rule(); state.version++; problems.delete(video.id);
          return ok({ ...state, outcomes: [{ itemId: video.id, title: video.title, ok: true, detail: 'Publish the approved version (2 files).' }] });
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
    const setup = page.getByRole('dialog', { name: /Set up Cloud sync/ });
    const button = (name: string) => setup.getByRole('button', { name, exact: true });
    await expect(setup.getByRole('checkbox', { name: video.title, exact: true })).toBeChecked();
    await button('Continue').click();
    await button('Review changes').click();
    const results = setup.getByRole('list', { name: 'Changes to confirm' });
    const entry = (title: string) => results.getByRole('listitem').filter({ hasText: title });
    await expect(entry(video.title)).toContainText(scripts);
    await page.screenshot({ path: info.outputPath('review.png'), animations: 'disabled' });

    // What it leaves out is named for what it needs, with the step that settles it. The rest can be confirmed meanwhile.
    await expect(setup).toContainText('1 ready · 3 to review first · 0 skipped');
    await expect(setup).toContainText('Confirm and sync applies what’s ready.');
    await expect(setup).not.toContainText('Blocked');
    await expect(entry(video.title).locator('.guide-warning').first()).toHaveText('Review first');
    await expect(entry(video.title).getByRole('button')).toHaveText(['Review and publish…']);
    await expect(entry(standup.title)).toContainText(sameName);
    await expect(entry(standup.title).getByRole('button')).toHaveText(['Open in Library']);
    await expect(entry(remote.title).getByRole('button')).toHaveText(['Open in Library']);
    await expect(entry(notes.title).getByRole('button')).toHaveCount(0);
    await expect(button('Confirm and sync')).toBeVisible();
    await setup.locator('.guide-body').screenshot({ path: info.outputPath('review-actions.png'), animations: 'disabled' });

    // The Publish review opens over setup. Once it publishes, setup makes the plan again in place.
    await entry(video.title).getByRole('button', { name: 'Review and publish…' }).click();
    const review = page.getByRole('dialog', { name: /Publish to Kiln Cloud/ });
    await expect(review.locator('.share-files li', { hasText: 'scripts/probe.py' })).toContainText('script');
    await review.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(review).toHaveCount(0);
    await expect(setup).toContainText('2 ready · 2 to review first · 0 skipped');
    await expect(entry(video.title)).not.toContainText(scripts);
    await expect(entry(video.title).getByRole('button')).toHaveCount(0);
    expect(previews).toHaveLength(2);
    expect(previews[1].choices).toContainEqual({ itemId: video.id, action: 'receive' });
    expect(calls.filter(c => c.method === 'cloudGuide.afterApproval').map(c => (c.args as GuideApprovalInput).reviewed))
      .toEqual([{ token: 'f'.repeat(32), acknowledgeFindings: false }]);
    await expect(button('Confirm and sync')).toBeVisible();
    await setup.locator('.guide-body').screenshot({ path: info.outputPath('review-after-publish.png'), animations: 'disabled' });

    // Open in Library leaves setup for later. For a skill only in Kiln Cloud it shows the one here that holds the folder name.
    await entry(remote.title).getByRole('button', { name: 'Open in Library' }).click();
    await expect(setup).toHaveCount(0);
    await expect(page.getByRole('heading', { name: notes.title, level: 1 })).toBeVisible();
    expect(state.setup).toBe('later');
    expect(calls.map(c => c.method)).not.toContain('cloudGuide.apply');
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
