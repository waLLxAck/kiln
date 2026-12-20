import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GuideBulkInput, GuideBulkPreview } from '../../packages/cloud/guided-contract';
import { desk, guideState, rule, self, skill } from '../guide-ui-fixture';
import { offlineEnv } from './offline';

test('Library bulk assignment reviews removal and offline effects, discards stale tokens and keeps Local only separate', async ({}, info) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-bulk-ui-')), home = path.join(root, 'home');
  const env = offlineEnv(root, path.join(root, 'library'), {
    HOME: home, USERPROFILE: home, KILN_HOST_DATA: path.join(root, 'host'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
  });
  const worker = fork(path.resolve('tests/desktop/renderer-backend.ts'), { env, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const waiting = new Map<number, (reply: unknown) => void>();
  let id = 0, app: ElectronApplication | undefined;
  const state = guideState();
  state.setup = 'complete';
  const cloud = { status: 'connected', account: 'test', keyId: self, name: 'Work laptop', ready: true, online: true,
    machines: state.devices.map(d => ({ ...d, self: d.id === self, name: d.label, platform: 'linux', status: 'trusted', access: 'change', code: '0000-0000', sharing: null })),
    sharing: { status: 'off', locations: [], skills: [], excluded: [] }, comparison: { rows: [], totals: {} } };
  const rows = [skill('review', 'Review notes', 'cloud'), skill('release', 'Release logs', 'cloud')];
  const view = { status: 'ready', access: 'active', readOnly: false, reason: '', error: '', rows, queue: [],
    library: { identity: 'library', adoptable: [], unavailable: 0 }, usage: null, github: false, holdWarnings: 0, targets: [], refreshedAt: 1 };
  const previews: GuideBulkInput[] = [], confirmations: unknown[] = [], cancelled: unknown[] = [], errors: string[] = [];
  let plan: GuideBulkPreview;
  try {
    await once(worker, 'message');
    worker.on('message', (reply: { id: number }) => { waiting.get(reply.id)?.(reply); waiting.delete(reply.id); });
    Reflect.deleteProperty(env, 'ELECTRON_RUN_AS_NODE');
    app = await electron.launch({ args: [path.resolve('tests/desktop/renderer-host.cjs')], env });
    const page = await app.firstWindow();
    page.on('pageerror', e => errors.push(e.message));
    const ok = (data: unknown) => ({ ok: true, data });
    await page.exposeFunction('__kilnCall', async (method: string, args: unknown) => {
      switch (method) {
        case 'cloud.state': return ok(cloud);
        case 'cloud.access': case 'cloudRemote.view': return ok(null);
        case 'cloudSync.state': return ok(view);
        case 'cloudGuide.state': case 'cloudGuide.refresh': return ok(state);
        case 'cloudGuide.cancel': cancelled.push(args); return ok(state);
        case 'cloudGuide.bulkPreview': {
          const input = args as GuideBulkInput;
          previews.push(input);
          const local = input.action === 'local';
          plan = { ...state, token: 'review-' + previews.length, expiresAt: Date.now() + 60_000, before: state.rules,
            rules: { review: local ? rule({ excluded: [self] }) : rule({ scope: 'selected', included: [desk] }) },
            steps: input.itemIds.map(itemId => {
              const row = rows.find(r => r.itemId === itemId)!;
              const problem = !local && itemId === 'release' ? 'Resolve the competing Cloud versions first.' : '';
              return { itemId, action: local || problem ? 'skip' : 'assign', title: row.title, revision: row.cloud.current!.revision,
                targetIds: [], problem, detail: local ? 'Stop syncing here.' : 'Use the published revision.' };
            }) };
          return ok(plan);
        }
        case 'cloudGuide.apply':
          confirmations.push(args);
          if (confirmations.length === 1) return { ok: false, error: { message: 'Review the latest changes and try again.' } };
          state.outcomes = plan.steps.map(s => ({ ...s, ok: !s.problem, detail: s.problem || 'Assignments saved.' }));
          return ok(state);
      }
      return new Promise(resolve => { waiting.set(++id, resolve); worker.send({ id, method, args }); });
    });
    await page.addInitScript(`window.kiln = { platform: 'linux', call: async (method, args = {}) => {
      const reply = await window.__kilnCall(method, args);
      if (!reply.ok) throw new Error(reply.error.message);
      return reply.data;
    } };`);
    await page.goto('kiln://app/index.html');
    const dialog = page.getByRole('dialog'), toolbar = page.getByRole('toolbar');
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const select = async () => {
      for (const row of rows) await page.getByRole('checkbox', { name: 'Select ' + row.title }).check();
      await expect(toolbar).toContainText('2 selected');
    };
    await select();
    await toolbar.getByRole('button', { name: 'Assign to machines' }).click();
    await expect(button('Review changes')).toBeDisabled();
    await dialog.getByRole('checkbox', { name: /Desktop.*Offline/ }).check();
    await button('Review changes').click();
    await expect(dialog).toContainText('1 ready · 1 skipped');
    await expect(dialog).toContainText('No longer assigned to Work laptop');
    await expect(dialog).toContainText('Desktop (offline)');
    await expect(dialog).toContainText('Resolve the competing Cloud versions first.');
    await dialog.screenshot({ path: info.outputPath('assign.png') });
    expect(previews[0]).toMatchObject({ action: 'selected', deviceIds: [desk], version: state.version });
    expect([...previews[0].itemIds].sort()).toEqual(['release', 'review']);
    expect(confirmations).toEqual([]);
    await button('Back').click();
    await button('Review changes').click();
    await button('Confirm changes').click();
    await expect(dialog.getByRole('alert')).toContainText('Review the latest changes');
    await expect(button('Confirm changes')).toHaveCount(0);
    await button('Check again').click();
    await button('Confirm changes').click();
    await expect(dialog).toContainText('Assignments saved.');
    await expect(dialog).toContainText('1 saved');
    await button('Done').click();
    await select();
    await toolbar.getByRole('button', { name: 'Make local only' }).click();
    await expect(dialog).toContainText('Keep files on this machine');
    await expect(dialog).toContainText('queued uploads');
    await expect(dialog).toContainText('other machines’ assignments and files stay in place');
    await dialog.screenshot({ path: info.outputPath('local-only.png') });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => cancelled).toEqual([{ token: 'review-1' }, { token: 'review-4' }]);
    expect(confirmations).toEqual([{ token: 'review-2', confirm: true }, { token: 'review-3', confirm: true }]);
    expect(errors).toEqual([]);
    expect(await app.evaluate(() => Reflect.get(globalThis, 'blockedRequests'))).toEqual([]);
  } finally {
    await app?.close();
    if (worker.connected) { const ended = once(worker, 'exit'); worker.disconnect(); await ended; }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
