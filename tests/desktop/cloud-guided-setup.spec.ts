import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CloudState } from '../../packages/cloud/view';
import type { SyncView } from '../../packages/cloud/sync';
import type { GuidePreview, GuidePreviewInput } from '../../packages/cloud/guided-contract';
import { changeRule } from '../../packages/cloud/guided-policy';
import { guideRows, guideState, desk, mini, self, skill as makeSkill } from '../guide-ui-fixture';
import { offlineEnv } from './offline';

type Reply = { id?: number; ok: boolean; data?: unknown; error?: { code: string; message: string } };

// Real built renderer, library worker and destination enrollment, with deterministic local Cloud replies.
// No credentials or deployment. renderer-host.cjs blocks requests outside the renderer.
test('linked setup, Later, who may change this machine, joining, one batch review, local holds and pending Core dispatch', async ({}, info) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-guide-')), home = path.join(root, 'home');
  const env = offlineEnv(root, path.join(root, 'library'), {
    HOME: home, USERPROFILE: home, KILN_HOST_DATA: path.join(root, 'host'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
  });
  const custom = fs.mkdtempSync(path.join(home, 'extra-skills-'));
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

  const state = guideState();
  const connected: Extract<CloudState, { status: 'connected' }> = {
    status: 'connected', name: 'Work laptop', keyId: 'local-key', account: 'w•••@example.com', ready: true, approval: false, online: true,
    machines: state.devices.map(d => ({ ...d, self: d.id === self, name: d.label, platform: 'linux', appVersion: '0.26.1', keyId: d.id,
      lastSeenAt: 1, addedAt: 1, access: 'view', code: '0000-0000', sharing: null, status: 'trusted', ...(d.label === 'Mac mini' ? { later: true as const } : {}) })),
    sharing: { enabled: false, locations: [], skills: [], excluded: [], later: false, sharedAt: null, status: 'off', removalPending: false },
    comparison: { rows: [], totals: { rows: 0, drift: 0, matching: 0, incomplete: 0, accountOnly: 0 } },
  };
  const view: SyncView = {
    status: 'ready', reason: '', error: '', usage: null, access: 'active', readOnly: false, github: false, holdWarnings: 0, targets: [], rows: guideRows(), queue: [], refreshedAt: Date.now(),
    library: { identity: null, unavailable: 0, adoptable: [{ library: 'opaque-handle', code: 'fedcba98', examples: ['Careful review', 'Docker'], items: 3, updatedAt: Date.now() }] },
  };
  const access: unknown[] = [];
  const calls: string[] = [], errors: string[] = [], applied: unknown[] = [], adopted: unknown[] = [], dispatched: unknown[] = [];
  let cloud: CloudState = { ...connected, status: 'pending', code: '0000-0000' }, input: GuidePreviewInput | undefined, plan: GuidePreview, failNext = false;
  const ok = (data: unknown) => ({ ok: true, data });
  try {
    await ready;
    app = await electron.launch({ args: [path.resolve('tests/desktop/renderer-host.cjs')], env });
    const page = await app.firstWindow();
    const changed = () => page.evaluate(() => window.dispatchEvent(new Event('kiln:cloud-changed')));
    page.on('pageerror', error => errors.push(error.message));
    await page.exposeFunction('__kilnCall', async (method: string, args: any) => {
      calls.push(method);
      switch (method) {
        case 'desktop.chooseDirectory': return ok(custom);
        case 'cloud.state': return ok(cloud);
        case 'cloud.access': case 'cloudRemote.view': return ok(null);
        case 'cloudSync.state': return ok(view);
        case 'cloud.setAccess': access.push(args); connected.machines.find(m => m.id === args.deviceId)!.access = args.access; return ok(cloud);
        case 'cloudGuide.refresh':
          if (failNext) { failNext = false; return { ok: false, error: { code: 'UNAVAILABLE', message: 'Could not reach Kiln Cloud.' } }; }
          return ok(state);
        case 'cloudGuide.state': return ok(state);
        case 'cloudGuide.defer': state.setup = 'later'; return ok(state);
        case 'cloudSync.adopt':
          adopted.push(args); view.library = { identity: 'adopted', unavailable: 0, adoptable: [] };
          return ok(view);
        case 'targets.prepareDestinations': {
          const result = await local(method, args);
          if (result.ok) view.targets = (result.data as string[]).map((targetId, i) => {
            const place = args.destinations[i].place, location = place.includes('claude') ? 'claude' : 'codex';
            return { targetId, place, location, profile: '', name: location, label: location, shared: false };
          });
          return result;
        }
        case 'cloudGuide.preview': {
          const request: GuidePreviewInput = input = args;
          const rules = structuredClone(state.rules);
          plan = { token: 'one-time-token', expiresAt: Date.now() + 60_000, settings: request.settings, rules,
            steps: request.choices.map(choice => {
              const row = view.rows.find(r => r.itemId === choice.itemId)!;
              const rule = changeRule(rules[row.itemId], choice, self);
              if (rule) rules[row.itemId] = rule;
              const action = choice.action === 'skip' ? 'skip' : choice.action === 'core' ? 'publish' : 'receive';
              return { action, itemId: row.itemId, title: row.title, revision: row.local?.revision ?? null, targetIds: request.settings.targetIds,
                problem: row.itemId === 'docker' ? 'New script requires review' : '', detail: 'Checked the exact revision.' };
            }) };
          return ok(plan);
        }
        case 'cloudGuide.apply':
          applied.push(args);
          state.setup = 'complete'; state.version++; state.rules = plan.rules; state.settings = plan.settings; state.pending = ['plan'];
          state.outcomes = plan.steps.map(s => ({ itemId: s.itemId, title: s.title, ok: !s.problem, detail: s.problem || 'Saved' }));
          view.rows.find(r => r.itemId === 'plan')!.cloud = makeSkill('plan', 'Plan first', 'both').cloud;
          connected.sharing.guided = true;
          return ok(state);
        case 'cloudGuide.dispatch':
          dispatched.push(args); state.version++; state.rules.plan.pending = false; state.pending = [];
          return ok(state);
      }
      return local(method, args);
    });
    await page.addInitScript(`window.kiln = { platform: 'linux', call: async (method, args = {}) => {
      const reply = await window.__kilnCall(method, args);
      if (!reply.ok) throw new Error(reply.error.code + ': ' + reply.error.message);
      return reply.data;
    } };`);
    await page.goto('kiln://app/index.html');
    const machines = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Machines' });
    const dialog = page.getByRole('dialog'), button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const skill = (name: string) => dialog.getByRole('checkbox', { name, exact: true });
    await machines.click();
    await expect(page.locator('.cloud-linking')).toContainText('This one links by itself');
    expect(calls).not.toContain('cloudGuide.state');
    cloud = connected; await changed();
    await expect(dialog).toContainText('Library fedcba98');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(state.setup).toBe('later');
    expect(adopted).toEqual([]);
    await page.reload();
    await machines.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Share…', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Set up Cloud sync' }).click();
    await expect(dialog).toContainText('permanently');
    await button('Join library').click();
    await expect(skill('Plan first')).toBeChecked();
    expect(adopted).toEqual([{ library: 'opaque-handle', confirm: true }]);
    expect(calls.lastIndexOf('cloudGuide.refresh')).toBeGreaterThan(calls.indexOf('cloudSync.adopt'));
    await button('Continue').click();
    await button('Add custom location…').click();
    await expect(dialog).toContainText(path.basename(custom));
    await button('Later').click();
    await expect(dialog).toHaveCount(0);
    expect(calls).not.toContain('targets.prepareDestinations');
    expect(calls).not.toContain('cloudGuide.preview');
    failNext = true;
    await page.getByRole('button', { name: 'Set up Cloud sync' }).click();
    await expect(dialog).toContainText('Could not reach Kiln Cloud.');
    await button('Check again').click();
    await expect(skill('Careful review')).toBeChecked();
    await expect(dialog).toContainText('Already matches here');
    await expect(skill('Release notes')).not.toBeChecked();
    await expect(skill('Docker')).toBeChecked();
    await expect(dialog).toContainText('Desktop (offline)');
    await expect(dialog).toContainText('Installed without approval');
    await expect(skill('Local edits')).toHaveCount(0);
    await expect(skill('Personal notes')).toHaveCount(0);
    await expect(skill('Working draft')).toHaveCount(0);
    await button('Choose individually').click();
    await expect(skill('Plan first')).not.toBeChecked();
    await button('Use Core').click();
    await skill('Careful review').uncheck();
    await skill('Release notes').check();
    const release = dialog.locator('.guide-row').filter({ hasText: 'Release notes' });
    await release.locator('summary').click();
    await release.getByRole('checkbox', { name: /Mac mini/ }).check();
    await page.evaluate(() => document.documentElement.dataset.theme = 'light');
    await page.screenshot({ path: info.outputPath('skills.png') });
    await button('Continue').click();
    await expect(skill('Claude Code')).toBeChecked();
    await expect(dialog).not.toContainText(path.basename(custom));
    await expect(dialog.getByRole('checkbox', { name: /^Codex/ })).toBeChecked();
    await expect(dialog).toContainText('can’t change this machine by itself yet');
    await expect(dialog).toContainText('encrypted status report');
    await skill('Apply removals my other machines request').uncheck();
    // Machines linked before this one may change it unless the person says otherwise. One that joined later keeps the default.
    // Nothing is saved before confirming.
    const level = (name: string) => dialog.getByRole('combobox', { name: `What ${name} can do to this machine` });
    await expect(level('Desktop')).toHaveValue('change');
    await expect(level('Mac mini')).toHaveValue('view');
    await level('Mac mini').selectOption({ label: 'Can change' });
    await level('Mac mini').selectOption({ label: 'No access' });
    expect(access).toEqual([]);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 650));
    await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
    await expect(button('Review changes')).toBeInViewport();
    await level('Mac mini').scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('settings.png'), animations: 'disabled' });
    await button('Review changes').click();
    await expect(dialog).toContainText('New script requires review');
    await expect(dialog).toContainText('~/.claude/skills');
    await expect(dialog).toContainText('Desktop: Can change · Mac mini: No access');
    await expect(dialog).toContainText('Mac mini (offline)');
    await expect(button('Confirm and sync')).toBeInViewport();
    expect(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth)).toBe(true);
    expect(input?.settings.removals).toBe(false);
    expect(input?.choices).toEqual([
      { itemId: 'plan', action: 'core' }, { itemId: 'review', action: 'skip' },
      { itemId: 'release', action: 'selected', deviceIds: [self, desk, mini] }, { itemId: 'docker', action: 'receive' },
    ]);
    expect(applied).toEqual([]);
    await page.screenshot({ path: info.outputPath('review.png') });
    await button('Confirm and sync').click();
    await expect(dialog).toContainText('New script requires review');
    await button('Done').click();
    expect(applied).toEqual([{ token: 'one-time-token', confirm: true }]);
    // Taking access away comes first: the plan starts this machine's reports. Giving more waits until the plan is done.
    expect(access).toEqual([{ deviceId: mini, access: 'none' }, { deviceId: desk, access: 'change' }]);
    expect(calls.filter(c => c === 'cloud.setAccess' || c === 'cloudGuide.apply')).toEqual(['cloud.setAccess', 'cloudGuide.apply', 'cloud.setAccess']);
    await expect(page.getByRole('button', { name: 'Share…', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Kiln Cloud', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'Share this machine’s skills…' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByText('Review batch').click();
    await expect(page.getByRole('region', { name: 'Cloud sync' })).toContainText('Desktop · 1 pending · offline');
    state.conflicts = ['review'];
    await changed();
    await page.getByRole('button', { name: 'Kiln Cloud sync status' }).click();
    const quick = page.getByRole('dialog', { name: 'Kiln Cloud', exact: true });
    await expect(quick).toContainText('Needs attention');
    await expect(quick).toContainText('Careful review');
    await expect(quick).toContainText('Offline');
    await expect(quick).toContainText('Plan first');
    await quick.screenshot({ path: info.outputPath('quick.png') });
    await quick.getByRole('button', { name: 'Sync all machines' }).click();
    await expect(quick).toContainText('Batch sent');
    await page.keyboard.press('Escape');
    state.conflicts = [];
    await changed();
    await expect(page.getByRole('button', { name: 'Sync all machines' })).toHaveCount(0);
    expect(dispatched).toEqual([{ version: 5, confirm: true }]);

    state.needsReview = [{ action: 'receive', itemId: 'docker', title: 'Docker', revision: 'abc', targetIds: [], detail: 'Install here.', problem: 'Local confirmation required.' }];
    await changed();
    await page.getByRole('button', { name: /Review changes/ }).click();
    await expect(dialog).toContainText('Local confirmation required');
    await expect(skill('Docker')).not.toBeChecked();
    await skill('Docker').check();
    await button('Continue').click();
    await expect(skill('Apply removals my other machines request')).not.toBeChecked();
    await button('Review changes').click();
    await expect(button('Confirm and sync')).toBeVisible();
    expect(input?.choices).toEqual([{ itemId: 'docker', action: 'receive' }]);
    expect(input?.setup).toBe(false);
    state.version++; await changed();
    await expect(dialog).toContainText('Another machine changed');
    await expect(button('Confirm and sync')).toHaveCount(0);
    await button('Cancel').click();

    // A first publication from another device may require joining with the same account key.
    // Never interrupt comparison or expose write controls during a read-only interval.
    state.setup = 'offer'; state.readOnly = true;
    view.library = { identity: null, unavailable: 0, adoptable: [{ code: 'ab12cd34', library: 'new-handle', updatedAt: Date.now(), examples: ['First publication'], items: 1 }] };
    await changed();
    await expect(page.getByText(/Cloud sync is read-only/)).toBeVisible();
    await expect(page.getByRole('tab', { name: /Skills in Kiln Cloud/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Set up Cloud sync' })).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    state.readOnly = false;
    await changed();
    await expect(dialog).toContainText('First publication');
    await button('Later').click();
    await changed();
    await expect(dialog).toHaveCount(0);
    expect(adopted).toHaveLength(1);

    // An existing connection that has never answered setup gets the same offer at launch.
    view.library = { identity: 'adopted', unavailable: 0, adoptable: [] };
    state.setup = 'offer'; state.needsReview = []; await page.reload();
    await expect(skill('Plan first')).toBeVisible();
    await button('Start fresh').click();
    await button('Review changes').click();
    await expect(button('Confirm and sync')).toBeVisible();
    expect(input?.choices.every(c => c.action === 'skip')).toBe(true);
    expect(input?.choices).toContainEqual({ itemId: 'plan', action: 'skip' });
    cloud = { status: 'signedOut' }; await changed();
    await expect(dialog).toContainText('Cloud sync stopped');
    await expect(button('Confirm and sync')).toHaveCount(0);
    expect(applied).toHaveLength(1);
    expect(calls).not.toContain('cloud.share');
    expect(await app.evaluate(() => Reflect.get(globalThis, 'blockedRequests'))).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await app?.close();
    if (backend.connected) backend.disconnect();
    if (backend.exitCode === null && backend.signalCode === null) await new Promise(resolve => backend.once('exit', resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
