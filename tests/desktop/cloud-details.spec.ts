import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fork } from 'node:child_process';
import { compareInventories, type CloudColumn } from '../../packages/fleet/cloud-compare';
import { inventorySchema, type InventoryPayload } from '../../packages/cloud/schemas';
import type { CloudMachine, CloudPreview, CloudSharing, CloudState } from '../../packages/cloud/view';
import type { AccessView } from '../../packages/cloud/access';
import { offlineEnv } from './offline';

/**
 * Kiln Cloud's Machines comparison in the real built renderer, connected to Kiln's real backend (Router on an isolated local library,
 * in a child process: renderer-backend.ts) with a simulated, connected Kiln Cloud: four machines, built from inventories by the
 * real comparison. The window
 * is a bare Electron host (renderer-host.cjs) that serves dist/renderer (or KILN_RENDERER_DIR) and blocks every network request;
 * the app's main process and Kiln Cloud service are not involved, so nothing here needs a deployment, keys or a network.
 */
const fp = (text: string) => createHash('sha256').update(text).digest('hex');
const LIB = fp('library').slice(0, 32), OTHER = fp('other library').slice(0, 32);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const REVIEW = fp('careful-review approved'), EDITED = fp('careful-review edited'), PLAN = fp('plan-first v2'), PLAN_OLD = fp('planning v1'), NOTES = fp('notes'), RELEASE = fp('release-notes'), PRIVATE = fp('private-skill');
const DESK = 'deskdevice0001', LAPTOP = 'laptopdevice01', MINI = 'minidevice0001', STUDIO = 'studiodevice01';
type Copy = InventoryPayload['skills'][number]['copies'][number];
const copy = (location: Copy['location'], state: Copy['state'], digest: string): Copy => ({ location, state, digest });
const skill = (item: number, name: string, title: string, approved: string | null, copies: Copy[]) => ({ item: uuid(item), name, title, approved, copies });
const inventory = (library: string, locations: InventoryPayload['locations'], complete: boolean, reportedAt: number, skills: InventoryPayload['skills']) =>
  inventorySchema.parse({ schemaVersion: 2, reportedAt, library, locations, complete, skills });

/** The connected state the renderer reads from `cloud.state`: this machine (Desk), a laptop, a stale mini and an unreadable studio. */
function connected(sharing: CloudSharing): CloudState {
  const now = Date.now(), hour = 3_600_000, day = 24 * hour;
  // Desk: one approved skill with an edited Claude copy (the plan's first milestone), a renamed one, and `private-skill` left out.
  const desk = inventory(LIB, ['agents', 'claude'], false, now, [
    skill(1, 'careful-review', 'Careful review', REVIEW, [copy('agents', 'installed', REVIEW), copy('claude', 'changed', EDITED)]),
    skill(3, 'notes', 'Meeting notes', NOTES, [copy('agents', 'installed', NOTES), copy('claude', 'installed', NOTES)]),
    skill(2, 'plan-first', 'Plan first', PLAN, [copy('agents', 'installed', PLAN)]),
    skill(4, 'release-notes', 'Release notes', RELEASE, [copy('agents', 'installed', RELEASE)]),
  ]);
  // Laptop: a clone of the same library that hasn't pulled the rename of item 2 (still `planning`) and left some skills out.
  const laptop = inventory(LIB, ['agents', 'claude'], false, now - 2 * hour, [
    skill(1, 'careful-review', 'Careful review', REVIEW, [copy('agents', 'installed', REVIEW)]),
    skill(2, 'planning', 'Planning', PLAN_OLD, [copy('agents', 'installed', PLAN_OLD)]),
    skill(5, 'private-skill', 'Private skill', PRIVATE, [copy('agents', 'installed', PRIVATE)]),
  ]);
  // Mini: another library entirely, sharing only Claude, last heard from ten days ago.
  const mini = inventory(OTHER, ['claude'], true, now - 10 * day, [skill(9, 'notes', 'Notes', NOTES, [copy('claude', 'installed', NOTES)])]);
  const columns: CloudColumn[] = [
    { id: DESK, inventory: desk, excluded: ['private-skill'] },
    { id: LAPTOP, inventory: laptop }, { id: MINI, inventory: mini, stale: true }, { id: STUDIO, inventory: null, unreadable: true },
  ];
  const library = { library: LIB, skills: [
    { item: uuid(1), name: 'careful-review', title: 'Careful review', approved: REVIEW }, { item: uuid(2), name: 'plan-first', title: 'Plan first', approved: PLAN },
    { item: uuid(3), name: 'notes', title: 'Meeting notes', approved: NOTES }, { item: uuid(4), name: 'release-notes', title: 'Release notes', approved: RELEASE },
    { item: uuid(5), name: 'private-skill', title: 'Private skill', approved: PRIVATE },
  ] };
  const machine = (m: Partial<CloudMachine> & Pick<CloudMachine, 'id' | 'name'>): CloudMachine => ({ self: false, platform: 'linux', appVersion: '0.26.0', status: 'trusted', keyId: '0000-0000-0000-0000', online: true, lastSeenAt: now, addedAt: now - 30 * day, access: 'view', code: '0000-0000', sharing: null, ...m });
  return {
    status: 'connected', account: 'p•••@example.com', keyId: 'DESK-0000-0000-0001', name: 'Desk', online: true, sharing, ready: true, approval: false,
    machines: [
      machine({ id: DESK, self: true, name: 'Desk', keyId: 'DESK-0000-0000-0001', sharing: sharing.status === 'shared' ? { locations: sharing.locations, reportedAt: sharing.sharedAt!, complete: false } : null }),
      machine({ id: LAPTOP, name: 'Laptop', platform: 'darwin', keyId: 'LPTP-0000-0000-0002', sharing: { locations: ['agents', 'claude'], reportedAt: now - 2 * hour, complete: false } }),
      machine({ id: MINI, name: 'Mini', keyId: 'MINI-0000-0000-0003', online: false, lastSeenAt: now - 10 * day, sharing: { locations: ['claude'], reportedAt: now - 10 * day, complete: true } }),
      machine({ id: STUDIO, name: 'Studio', platform: 'win32', keyId: 'STDO-0000-0000-0004', status: 'unverified', online: false, lastSeenAt: now - day, sharing: { locations: [], reportedAt: now - day, complete: false, unreadable: true } }),
    ],
    comparison: compareInventories(columns, library),
  };
}
const shared: CloudSharing = { enabled: true, locations: ['agents', 'claude'], skills: ['careful-review', 'plan-first', 'notes', 'release-notes'], excluded: ['private-skill'], later: false, sharedAt: Date.now() - 300_000, status: 'shared', removalPending: false };
/** The sharing dialog's list; the second one (after a refused, stale choice) also lists a skill added meanwhile. */
function preview(round: number): CloudPreview {
  let sequence = 0;
  const listed = (name: string, title: string, locations: CloudPreview['locations'], isShared: boolean) => ({ key: `pick-${round}-${++sequence}`, name, title, locations, shared: isShared });
  return {
    token: `token-${round}`, locations: ['agents', 'claude'], otherLibrary: false,
    skills: [
      listed('careful-review', 'Careful review', ['agents', 'claude'], true), listed('notes', 'Meeting notes', ['agents', 'claude'], true),
      listed('plan-first', 'Plan first', ['agents'], true), listed('private-skill', 'Private skill', ['agents'], false), listed('release-notes', 'Release notes', ['agents'], true),
      ...(round > 1 ? [listed('private-skill', 'Private skill', ['claude'], false)] : []),
    ],
  };
}
const coded = (code: string, message: string) => Object.assign(new Error(message), { code });
/** `cloud.access` for an account in billing's development mode: everything allowed, so the Machines view says nothing about it. */
const development = (): AccessView => ({ status: 'ok', notice: null, checkedAt: Date.now(), access: { state: 'development', reason: 'development', paid: false, paidThrough: null, graceEndsAt: null, deletesAt: null, can: { publish: true, report: true, request: true, enroll: true, read: true, export: true, revoke: true, delete: true }, allowance: { devices: 10, storageBytes: 1024 ** 3 }, usage: { devices: 4, storageBytes: 0 }, paused: [], closing: false, accessSince: null } });

test('Kiln Cloud: a compared skill’s details show what each machine shared, by keyboard and pointer; sharing keeps the list it showed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-cloud-details-'));
  const library = path.join(root, 'library'), home = path.join(root, 'home');
  // Kiln's backend reads only the isolated home and library, with no GitHub CLI or tokens (offline.ts).
  const env = offlineEnv(root, library, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex') });
  const child = fork(path.resolve('tests', 'desktop', 'renderer-backend.ts'), { execArgv: ['--import', 'tsx'], env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const waiting = new Map<number, (reply: { ok: boolean; data?: unknown; error?: { code: string; message: string } }) => void>();
  let next = 0;
  const ready = new Promise<void>((resolve, reject) => {
    child.on('message', (reply: any) => { if (reply.ready) resolve(); else { waiting.get(reply.id)?.(reply); waiting.delete(reply.id); } });
    child.once('exit', code => reject(new Error(`The backend exited (${code})`)));
  });
  const kiln = (method: string, args: unknown) => new Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }>(resolve => { const id = ++next; waiting.set(id, resolve); child.send({ id, method, args }); });

  let cloud = connected(shared), previews = 0, refuseOnce = true, page: Page | undefined;
  const calls: { method: string; args: any }[] = [];
  // What main.ts does when Kiln Cloud's state changes: the renderer reads `cloud.state` again.
  const changed = () => setTimeout(() => void page?.evaluate(() => window.dispatchEvent(new Event('kiln:cloud-changed'))).catch(() => {}), 20);
  function cloudCall(method: string, args: any) {
    calls.push({ method, args });
    switch (method) {
      case 'cloud.state': return cloud;
      // Read-only, like the state: the Machines view reads what this account may do when it connects.
      case 'cloud.access': return development();
      case 'cloud.preview': {
        const list = preview(++previews);
        if (cloud.status === 'connected' && cloud.sharing.needsReview) for (const s of list.skills) s.shared = false;
        return list;
      }
      case 'cloud.share': {
        if (!args.enabled) { cloud = connected({ ...shared, enabled: false, locations: [], status: 'off', removalPending: true }); changed(); return cloud; }
        if (args.token !== `token-${previews}`) throw coded('PREVIEW_STALE', 'This list isn’t the latest one shown. Nothing was changed; review the list again.');
        // The first choice comes from a list that changed meanwhile (a skill was added): refused, as the main process does.
        if (refuseOnce) { refuseOnce = false; throw coded('PREVIEW_STALE', 'What this machine would share changed since the list was shown. Nothing was changed; review the list again.'); }
        const labels = (picks: { key: string }[]) => picks.map(pick => preview(previews).skills.find(s => s.key === pick.key)!.name);
        cloud = connected({ ...shared, skills: labels(args.skills), excluded: labels(args.excluded), later: args.later, sharedAt: Date.now() }); changed(); return cloud;
      }
    }
    throw coded('UNKNOWN_METHOD', `Not simulated in this test: ${method}`);
  }

  const hostEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && key !== 'ELECTRON_RUN_AS_NODE') hostEnv[key] = value;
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
    // The same bridge the preload gives the app (apps/desktop/preload.ts). A string: the test's TypeScript helpers don't exist in the page.
    await page.addInitScript('window.kiln = { platform: "linux", call: async (method, args = {}) => { const result = await window.__kilnCall(method, args); if (!result.ok) throw new Error(result.error.code + ": " + result.error.message); return result.data; } };');
    await page.goto('kiln://app/index.html');

    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Machines' }).click();
    await page.getByRole('tab', { name: /All machines/ }).click();
    const grid = page.getByRole('table', { name: 'All machines' });
    await expect(grid.getByRole('row')).toHaveCount(6);
    const before = calls.length;

    // Keyboard: the skill's title opens its details; Escape closes them and returns to the title.
    const review = grid.getByRole('button', { name: 'Careful review', exact: true });
    await review.focus();
    await page.keyboard.press('Enter');
    let dialog = page.getByRole('dialog', { name: 'Careful review' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(`Compared with the files of the approved revision, the same in every library that shares it: ${REVIEW}`);
    await expect(dialog).toContainText('Matched by library item');
    const desk = dialog.getByRole('region', { name: 'This machine' });
    await expect(desk).toContainText('Edited · live · shared');
    await expect(desk.getByRole('listitem').filter({ hasText: 'Agents · Matching · Kiln’s copy, unchanged since Kiln wrote it' })).toContainText(`Files ${REVIEW}same as its approved revision`);
    await expect(desk.getByRole('listitem').filter({ hasText: 'Claude · Edited · changed since Kiln wrote it' })).toContainText(`Files ${EDITED}`);
    await expect(desk).toContainText(`Approved revision’s files ${REVIEW}`);
    const laptop = dialog.getByRole('region', { name: 'Laptop' });
    await expect(laptop).toContainText('Missing · reported 2 h ago');
    await expect(laptop).toContainText('Claude · Missing · no copy, though it shares this location');
    const mini = dialog.getByRole('region', { name: 'Mini' });
    await expect(mini).toContainText('Old report');
    await expect(mini).toContainText('Claude · Missing');
    await expect(dialog.getByRole('region', { name: 'Studio' })).toContainText('This machine can’t decrypt Studio’s report yet, so nothing from it is shown.');
    await expect(dialog.locator('code.cloud-digest', { hasText: EDITED })).toHaveText(EDITED);
    await expect(dialog).toContainText('Fingerprints are digests of the names and contents of a folder’s files');
    await expect(dialog).toContainText('They don’t identify a revision or show what changed, and file contents never leave a machine.');
    await page.screenshot({ path: 'test-results/cloud-details.png' });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(review).toBeFocused();

    // Pointer: a cell opens the same details with its machine marked. The laptop still uses the item's old folder name.
    const notShared = grid.getByRole('button', { name: 'Plan first on Mini: Not shared' });
    await expect(notShared).toHaveAttribute('title', /Mini doesn’t share Agents, where this skill is \(it shares Claude\)/);
    await grid.getByRole('button', { name: 'Plan first on Laptop: Different version (Agents: Different version)' }).click();
    dialog = page.getByRole('dialog', { name: 'Plan first' });
    await expect(dialog.getByRole('region', { name: 'Laptop' })).toHaveClass(/current/);
    await expect(dialog.getByRole('region', { name: 'Laptop' })).toContainText('Folder name there: planning (this row: plan-first)');
    await expect(dialog.getByRole('region', { name: 'Laptop' })).toContainText(`Files ${PLAN_OLD}same as its approved revision`);
    await expect(dialog.getByRole('region', { name: 'This machine' })).toContainText(`Approved revision’s files ${PLAN}`);
    await expect(dialog).toContainText('No single reference: your libraries approve different revisions of this skill');
    await expect(dialog.getByRole('region', { name: 'Mini' })).toContainText('Not shared · reported 10 days ago');
    await expect(dialog.getByRole('region', { name: 'Mini' })).toContainText('Not compared: Mini doesn’t share Agents, where this skill is (it shares Claude).');
    await dialog.getByRole('button', { name: 'Close dialog' }).click();
    await expect(dialog).toHaveCount(0);

    // Matched by name across libraries: equal fingerprints, but not presented as the same skill. The laptop left skills out.
    await grid.getByRole('button', { name: 'Meeting notes', exact: true }).click();
    dialog = page.getByRole('dialog', { name: 'Meeting notes' });
    await expect(dialog).toContainText('Matched by folder name only. These copies come from different libraries, or one without a shared identity. Equal fingerprints mean identical files, not that they are the same skill.');
    await expect(dialog.getByRole('region', { name: 'Laptop' })).toContainText('Laptop left some skills out of what it shares and doesn’t list this one, so it may or may not have it.');
    await expect(dialog.getByRole('region', { name: 'Laptop' }).locator('code')).toHaveCount(0);
    await expect(dialog.getByRole('region', { name: 'Mini' })).toContainText(`Files ${NOTES}`);
    await page.keyboard.press('Escape');

    // Left out here: nothing about this machine's copy is shown, while the laptop's shared copy is.
    await grid.getByRole('button', { name: 'Private skill', exact: true }).click();
    dialog = page.getByRole('dialog', { name: 'Private skill' });
    await expect(dialog.getByRole('region', { name: 'This machine' })).toContainText('Left out · live · not shared');
    await expect(dialog.getByRole('region', { name: 'This machine' })).toContainText('You left this skill out of what this machine shares, so nothing about it here is compared or shown.');
    await expect(dialog.getByRole('region', { name: 'This machine' }).locator('code')).toHaveCount(0);
    await expect(dialog.getByRole('region', { name: 'Laptop' })).toContainText(`Files ${PRIVATE}`);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(calls.slice(before).map(c => c.method).filter(m => m !== 'cloud.state' && m !== 'cloud.access'), 'the details are read-only: at most the state and access are read again').toEqual([]);

    // Sharing: a choice made from a list that changed is refused; the dialog reads the list again, and the next choice carries
    // the new list's token and exactly what it showed.
    await page.getByRole('button', { name: 'Kiln Cloud', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Share this machine’s skills…' }).click();
    const share = page.getByRole('dialog', { name: 'Share this machine’s skills' });
    await expect(share.getByRole('checkbox', { name: /Private skill/ })).not.toBeChecked();
    await share.getByRole('button', { name: 'Share 4 skills' }).click();
    await expect(share.getByRole('alert')).toContainText('What this machine would share changed since the list was shown. Nothing was changed; review the list again.');
    // Same folder and title, different items. The location distinguishes them even with identical labels.
    const original = share.getByRole('checkbox', { name: /Private skill.*Agents/ });
    const added = share.getByRole('checkbox', { name: /Private skill.*Claude/ });
    await expect(added).not.toBeChecked();
    await added.check();
    await expect(original).not.toBeChecked();
    await share.getByRole('checkbox', { name: 'Claude', exact: true }).uncheck();
    await expect(added).toHaveCount(0);
    await expect(share.getByRole('button', { name: 'Share 4 skills' })).toBeVisible();
    await share.getByRole('checkbox', { name: 'Claude', exact: true }).check();
    await expect(added).toBeChecked();
    await expect(original).not.toBeChecked();
    await share.getByRole('button', { name: 'Share 5 skills' }).click();
    await expect(share).toHaveCount(0);
    await expect(page.getByText('Shared with your linked machines')).toBeVisible();
    const writes = calls.filter(c => c.method === 'cloud.share');
    expect(writes.map(c => c.args.token)).toEqual(['token-1', 'token-2']);
    expect(writes[1].args).toEqual({ enabled: true, locations: ['agents', 'claude'], skills: [1, 2, 3, 5, 6].map(n => ({ key: `pick-2-${n}` })), excluded: [{ key: 'pick-2-4' }], later: false, token: 'token-2' });

    // Stopping needs no list, and says when Kiln Cloud couldn't be reached to delete what was shared.
    await page.getByRole('button', { name: 'Kiln Cloud', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Stop sharing' }).click();
    await expect(page.getByText('Stopped sharing. Kiln Cloud couldn’t be reached, so what was shared is deleted as soon as it can be.')).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Not sharing · what was shared is deleted once Kiln Cloud can be reached' })).toBeVisible();
    expect(calls.filter(c => c.method === 'cloud.share').at(-1)!.args).toEqual({ enabled: false, locations: [] });
    // An upgrade cannot reconstruct an old name-only choice. The review starts with no guessed selections.
    cloud = connected({ ...shared, skills: [], excluded: [], sharedAt: null, status: 'paused', needsReview: true });
    changed();
    await expect(page.getByRole('status').filter({ hasText: 'Sharing paused · choose which skills to share again' })).toBeVisible();
    await page.getByRole('button', { name: 'Share…', exact: true }).click();
    await expect(share).toContainText('Your previous choice used folder names.');
    await expect(share.getByRole('button', { name: 'Share 0 skills' })).toBeDisabled();
    const later = share.getByRole('checkbox', { name: /Also share skills added/ });
    await expect(later).not.toBeChecked();
    await later.check();
    await expect(share).toContainText('even before installation');
    await share.getByRole('button', { name: 'Cancel' }).click();
    expect(calls.filter(c => c.method === 'cloud.share')).toHaveLength(3);
    expect([...new Set(calls.map(c => c.method))].sort()).toEqual(['cloud.access', 'cloud.preview', 'cloud.share', 'cloud.state']);
    expect(calls.filter(c => c.method === 'cloud.access').map(c => c.args), 'access is only read, never forced unasked').toEqual(calls.filter(c => c.method === 'cloud.access').map(() => ({ force: false })));
    expect(await app.evaluate(() => (globalThis as unknown as { blockedRequests: string[] }).blockedRequests), 'no request left the window').toEqual([]);
  } finally {
    await app?.close().catch(() => {});
    if (child.connected) child.disconnect();
    if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => child.once('exit', resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
