/** Two actual trusted desktops, worker routers and release HTTP routes on disposable storage and in-memory Convex. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CloudConflicts } from '../packages/cloud/conflicts';
import type { ConflictDecision, ConflictPreview } from '../packages/cloud/conflict-contract';
import { GuidedSync } from '../packages/cloud/guided';
import { attribute, destinations } from '../packages/cloud/guided-policy';
import type { MachineAccess } from '../packages/cloud/machine-access';
import type { GuideApprovalInput, GuideBulkPreview, GuideChoice, GuidePreview, GuideSettings, GuideState } from '../packages/cloud/guided-contract';
import { backend, revoke } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { approve, desk, edit, publish, skill, type Desk } from './cloud-sync-desk';
import { selfId, until } from './cloud-machines';

(globalThis as { window?: unknown }).window ??= {};
const { deviceStatus } = await import('../apps/desktop/src/cloud-overview');
const { copyIssues, guideItems } = await import('../apps/desktop/src/guided-model');
const { cloudActivity } = await import('../apps/desktop/src/cloud-activity');
const { canCompareSkill } = await import('../apps/desktop/src/machine-skills');

async function pair(t: TestContext) {
  const db = backend(), cloud = new TestCloud(db);
  const desktop = (d: Desk) => {
    const { wb, sync, m, home } = d, folder = m.folder;
    const notices: string[] = [], reports: (string[] | null)[] = [], writes: string[] = [];
    // `allowed`: live access and operator pauses, which bind an approval made here too. `signed`: build trust.
    // `uploads`: when uploads last resumed after a pause, read by the guide and by Kiln Cloud sync's scope checks.
    const controls = { signed: true, allowed: true, uploads: null as number | null, now: Date.now(), before: async (_method: string) => {} };
    (sync as unknown as { deps: { uploadsSince?: () => number | null } }).deps.uploadsSince = () => controls.uploads;
    const start = () => new GuidedSync({
      sync, cloud: m.service, folder, library: () => wb.canonical, entitlement: () => 'active',
      writeTrust: () => controls.signed && controls.allowed, approvalTrust: () => controls.allowed,
      notify: text => notices.push(text), now: () => controls.now, uploadsSince: () => controls.uploads,
      report: ids => { reports.push(ids); m.service.reportGuided(ids); },
      rpc: async (method, args) => {
        if (['cloudLocal.applyInstall', 'cloudLocal.guidedRemove'].includes(method)) writes.push(method);
        await controls.before(method);
        return d.router.call(method, args);
      },
    });
    let guide = start();
    t.after(() => { guide.close(); d.close(); });
    const call = <T = GuideState>(method: string, input = {}) => guide.call('cloudGuide.' + method, input) as Promise<T>;
    const refresh = () => call('refresh');
    async function preview(choices: GuideChoice[], setup = false, overrides: Partial<GuideSettings> = {}) {
      const state = await refresh();
      assert.equal(state.problem, '');
      const targetIds = setup ? sync.view().targets.map(x => x.targetId) : state.settings.targetIds;
      return call<GuidePreview>('preview', { version: state.version, setup, choices, settings: { ...state.settings, targetIds, ...overrides } });
    }
    const apply = (plan: GuidePreview) => call('apply', { token: plan.token, confirm: true });
    async function choose(choices: GuideChoice[], setup = false, overrides?: Partial<GuideSettings>) {
      const plan = await preview(choices, setup, overrides);
      assert.deepEqual(plan.steps.filter(s => s.problem), []);
      const state = await apply(plan);
      assert.deepEqual(state.outcomes.filter(s => !s.ok), []);
      return state;
    }
    function create(name: string, approved = true) {
      const item = wb.create({ title: name, kind: 'skill', content: skill(name, 'Read the entire file.') });
      if (approved) approve(wb, item.id);
      return item.id;
    }
    function change(itemId: string, text: string) {
      edit(wb, itemId, v => { v.content += '\n' + text + '\n'; });
      approve(wb, itemId);
      return wb.getItem(itemId).revision;
    }
    async function approved(itemId: string, action: GuideApprovalInput['action'], deviceIds?: string[]) {
      const state = await call('state');
      const result = await call('afterApproval', { itemId, revision: wb.getItem(itemId).revision, version: state.version, action, deviceIds, confirm: true });
      assert.deepEqual(result.outcomes.filter(s => !s.ok), []);
      return result;
    }
    async function join() {
      await sync.refresh();
      const [library] = sync.view().library.adoptable;
      assert.ok(library);
      await sync.call('cloudSync.adopt', { library: library.library, confirm: true });
      return refresh();
    }
    return {
      ...d, call, controls, notices, reports, writes, refresh, preview, apply, choose, create, change, approved, join,
      id: () => selfId(m), publish: (id: string) => publish(d, id),
      get guide() { return guide; }, restart() { guide.close(); guide = start(); },
      copy: (name: string) => path.join(home, '.agents', 'skills', name, 'SKILL.md'),
      row: (itemId: string) => sync.view().rows.find(r => r.itemId === itemId)!,
    };
  };
  const a = desktop(await desk(() => {}, db, cloud));
  const b = desktop(await desk(() => {}, db, cloud, a.m));
  // Linked machines can't change each other until the person allows it. Most of these tests are about what happens once they may.
  a.m.service.setAccess({ deviceId: b.id(), access: 'change' });
  b.m.service.setAccess({ deviceId: a.id(), access: 'change' });
  return { a, b, cloud };
}

test('existing connected desktop gets one offer, exact one-use setup publishes only chosen approvals, private decisions survive restarts', async t => {
  const { a } = await pair(t);
  const one = a.create('approved-one'), two = a.create('approved-two'), draft = a.create('draft-only', false), secret = a.create('private-skill');
  assert.equal((await a.call('state')).setup, 'offer');
  assert.equal((await a.call('defer')).setup, 'later');
  a.restart();
  assert.equal((await a.refresh()).setup, 'later');
  const choices: GuideChoice[] = [{ itemId: one, action: 'core' }, { itemId: two, action: 'selected', deviceIds: [a.id()] },
    { itemId: secret, action: 'skip' }, { itemId: draft, action: 'core' }];
  const stale = await a.preview(choices, true);
  assert.ok(stale.steps.find(s => s.itemId === draft)?.problem);
  assert.equal(a.sync.libraryId(), null);
  assert.deepEqual(a.reports, []);
  a.change(one, 'Approval changed after preview.');
  await assert.rejects(a.apply(stale), { code: 'PREVIEW_STALE' });
  const plan = await a.preview(choices, true);
  assert.equal(plan.rules[one].pending, true);
  assert.equal(plan.rules[two].pending, false);
  assert.deepEqual(Object.keys(plan.rules).sort(), [one, two].sort());
  plan.rules[secret] = plan.rules[one];
  plan.settings.targetIds = [];
  const state = await a.apply(plan);
  assert.equal(state.setup, 'complete');
  assert.deepEqual(state.pending, [one]);
  assert.equal(a.row(secret).cloud.state, 'none');
  assert.equal(a.row(draft).cloud.state, 'none');
  assert.equal(a.row(one).relation, 'same');
  assert.equal(a.row(two).relation, 'same');
  assert.deepEqual(a.reports, [[], [one, two].sort()]);
  assert.ok(fs.existsSync(a.copy('approved-one')));
  assert.ok(fs.existsSync(a.copy('approved-two')));
  await assert.rejects(a.apply(plan), { code: 'PREVIEW_STALE' });
  a.restart();
  const saved = await a.refresh();
  assert.equal(saved.setup, 'complete');
  assert.deepEqual(saved.localOnly, [secret]);
  assert.equal(saved.settings.targetIds.length, 1);
  assert.equal(a.writes.length, 2);
});

test('alone, a Core batch saved while another machine was trusted no longer waits for Sync all machines', async t => {
  const { a } = await pair(t);
  await a.choose([], true);
  const id = a.create('portable');
  assert.deepEqual((await a.approved(id, 'core')).pending, [id]);
  // The other machine leaves the trusted list. The service reads its own state too, so only the outermost call filters.
  const state = a.m.service.state.bind(a.m.service);
  let reading = false;
  a.m.service.state = () => {
    if (reading) return state();
    reading = true;
    try {
      const now = state();
      return now.status === 'connected' ? { ...now, machines: now.machines.filter(m => m.id === a.id()) } : now;
    } finally { reading = false; }
  };
  const alone = await a.refresh();
  assert.deepEqual(alone.pending, []);
  assert.equal(alone.rules[id].pending, false);
  assert.equal(alone.rules[id].scope, 'core');
});

test('alone, a machine installs a Core batch that another machine held before it left the trusted list', async t => {
  const { a, b, cloud } = await pair(t);
  await a.choose([], true);
  const id = a.create('portable');
  assert.deepEqual((await a.approved(id, 'core')).pending, [id]);
  await b.join();
  await b.choose([], true);
  await b.refresh();
  assert.equal(b.row(id).local, null);
  // A leaves B's trusted list without releasing its batch, so no Sync all machines button remains for it.
  const state = b.m.service.state.bind(b.m.service);
  let reading = false;
  b.m.service.state = () => {
    if (reading) return state();
    reading = true;
    try {
      const now = state();
      return now.status === 'connected' ? { ...now, machines: now.machines.filter(m => m.id === b.id()) } : now;
    } finally { reading = false; }
  };
  const alone = await b.refresh();
  assert.deepEqual(alone.pending, []);
  await until(cloud, () => fs.existsSync(b.copy('portable')), 'the remaining machine to install the held Core skill', 8000);
});

test('Core waits for dispatch. A peer reconnects, receives exactly once, updates in either direction, and keeps GitHub holds', async t => {
  const { a, b, cloud } = await pair(t);
  await a.choose([], true);
  const id = a.create('portable');
  const pending = await a.approved(id, 'core');
  assert.deepEqual(pending.pending, [id]);
  a.restart();
  assert.equal((await a.refresh()).settings.targetIds.length, 1);
  const offered = await b.join();
  assert.deepEqual(offered.pending, [id]);
  await b.choose([], true);
  await b.refresh();
  assert.equal(b.row(id).local, null);
  await b.m.transport()!.setOnline(false);
  b.guide.cloudChanged();
  await a.call('dispatch', { version: pending.version, confirm: true });
  assert.ok(!fs.existsSync(b.copy('portable')));
  await b.m.transport()!.setOnline(true);
  b.guide.cloudChanged();
  await until(cloud, () => b.notices.length === 1, 'offline peer to install after reconnect', 8000);
  assert.ok(fs.existsSync(b.copy('portable')));
  assert.equal(b.row(id).local?.heldFromGitHub, true);
  assert.deepEqual(b.reports.at(-1), [id]);
  await b.refresh(); await b.refresh();
  assert.equal(b.notices.length, 1);
  assert.equal(b.writes.length, 1);
  const update = a.change(id, 'Second edition.');
  await a.approved(id, 'publish');
  await until(cloud, () => b.notices.length === 2, 'release feed to update the second desktop', 8000);
  assert.equal(b.wb.getItem(id).revision, update);
  assert.match(fs.readFileSync(b.copy('portable'), 'utf8'), /Second edition/);
  const fromB = b.change(id, 'Third edition.');
  await b.approved(id, 'publish');
  await a.refresh();
  assert.equal(a.wb.getItem(id).revision, fromB);
  assert.match(fs.readFileSync(a.copy('portable'), 'utf8'), /Third edition/);
});

test('unsigned build requires a local review. Local customizations never echo or get replaced and can return to the shared version', async t => {
  const { a, b } = await pair(t);
  const id = a.create('custom-skill');
  const setup = await a.choose([{ itemId: id, action: 'core' }], true);
  await b.join();
  b.controls.signed = false;
  await b.choose([], true);
  await a.call('dispatch', { version: setup.version, confirm: true });
  const review = await b.refresh();
  assert.match(review.needsReview[0]?.problem, /local review/);
  assert.equal(b.row(id).local, null);
  await b.choose([{ itemId: id, action: 'receive' }]);
  const base = b.wb.getItem(id).revision, mine = b.change(id, 'Only on this machine.');
  const customized = await b.approved(id, 'customize');
  assert.deepEqual(customized.rules[id].variants[b.id()], { base, revision: mine });
  assert.ok(!customized.conflicts.includes(id));
  await a.refresh();
  assert.equal(a.row(id).cloud.current?.revision, base);
  const update = a.change(id, 'Shared improvement.');
  await a.approved(id, 'publish');
  b.controls.signed = true;
  b.restart();
  const state = await b.refresh();
  assert.ok(state.conflicts.includes(id));
  assert.equal(b.wb.getItem(id).revision, mine);
  assert.equal(b.row(id).cloud.current?.revision, update);
  const returned = await b.choose([{ itemId: id, action: 'returnCore' }]);
  assert.deepEqual(returned.rules[id].variants, {});
  assert.equal(b.wb.getItem(id).revision, update);
  assert.match(fs.readFileSync(b.copy('custom-skill'), 'utf8'), /Shared improvement/);
});

test('Later survives a legacy publish or adoption. Per-skill locations override defaults and legacy follow stops at setup', async t => {
  const { a, b, cloud } = await pair(t);
  const id = a.create('previously-shared');
  await a.call('defer'); await b.call('defer');
  await a.publish(id);
  a.restart();
  assert.equal((await a.refresh()).setup, 'later');
  await b.join();
  b.restart();
  assert.equal((await b.refresh()).setup, 'later');
  await a.sync.setFollow(id, true);
  a.wb.enroll({ name: 'Claude', root: a.home, provider: 'claude', scope: 'personal', profile: 'Local' });
  await a.sync.refresh();
  const target = a.sync.view().targets.find(x => x.location === 'claude')!;
  await a.sync.call('cloudSync.place', { itemId: id, targetId: target.targetId, wanted: true });
  const plan = await a.preview([{ itemId: id, action: 'core' }], true);
  assert.deepEqual(plan.steps[0].targetIds, [target.targetId]);
  const state = await a.apply(plan);
  assert.equal(a.row(id).follow, false);
  assert.equal(state.rules[id].pending, false);
  assert.ok(!fs.existsSync(a.copy('previously-shared')));
  assert.ok(fs.existsSync(path.join(a.home, '.claude', 'skills', 'previously-shared', 'SKILL.md')));
  assert.equal(cloud.calls.filter(c => c.name === 'releases:publish').length, 1);
  const base = a.wb.getItem(id).revision;
  edit(a.wb, id, v => { v.content += 'An unapproved change.\n'; });
  assert.ok((await a.refresh()).conflicts.includes(id));
  await a.sync.setFollow(id, true);
  await a.sync.refresh();
  a.change(id, 'This change stays local.');
  await a.approved(id, 'local');
  await a.refresh();
  assert.equal(a.row(id).follow, false);
  assert.equal(a.row(id).cloud.current?.revision, base);
  assert.deepEqual(a.reports.at(-1), []);
  assert.equal(cloud.calls.filter(c => c.name === 'releases:publish').length, 1);
});

test('only assigned machines receive a selected skill. A stale preview cannot override a new assignment or local permissions', async t => {
  const { a, b } = await pair(t);
  const id = a.create('machine-specific');
  const setup = await a.choose([{ itemId: id, action: 'selected', deviceIds: [a.id()] }], true);
  await b.join();
  await b.choose([], true, { installs: false, notifications: false });
  assert.equal(b.row(id).local, null);
  const stale = await b.preview([{ itemId: id, action: 'receive' }]);
  await a.call('scope', { version: setup.version, itemId: id, scope: 'selected', deviceIds: [a.id(), b.id()], confirm: true });
  await assert.rejects(b.apply(stale), { code: 'PREVIEW_STALE' });
  const review = await b.refresh();
  assert.match(review.needsReview[0].problem, /installations are off/);
  assert.equal(b.row(id).local, null);
  await b.choose([{ itemId: id, action: 'receive' }]);
  const first = await b.choose([{ itemId: id, action: 'removeHere' }]);
  assert.deepEqual(first.rules[id].included, [a.id()]);
  assert.ok(!fs.existsSync(b.copy('machine-specific')));
  b.restart();
  await b.refresh();
  assert.deepEqual(b.notices, []);
  assert.deepEqual(b.reports.at(-1), []);
  assert.ok(!fs.existsSync(b.copy('machine-specific')));
  assert.ok(fs.existsSync(a.copy('machine-specific')));
});

test('Remove from Core on an unsigned publisher removes an unchanged earlier install and protects an edited peer', async t => {
  const { a, b } = await pair(t);
  a.controls.signed = b.controls.signed = false;
  const id = a.create('behind'), first = a.wb.getRevision(id);
  // With automatic updates off, publishing an approval doesn't update the copy here either.
  const setup = await a.choose([{ itemId: id, action: 'core' }], true, { updates: false });
  await a.call('dispatch', { version: setup.version, confirm: true });
  await b.join();
  await b.choose([{ itemId: id, action: 'receive' }], true);
  const current = a.change(id, 'Second edition.');
  await a.approved(id, 'publish');
  await b.choose([{ itemId: id, action: 'receive' }]);
  assert.equal(fs.readFileSync(a.copy('behind'), 'utf8'), first.content);
  assert.equal(fs.readFileSync(b.copy('behind'), 'utf8'), a.wb.getRevision(id).content);
  fs.appendFileSync(b.copy('behind'), 'Private edit.\n');

  const plan = await a.preview([{ itemId: id, action: 'removeCore' }]);
  assert.equal(plan.steps[0].problem, '');
  assert.match(plan.steps[0].detail, /earlier/i);
  assert.equal(plan.steps[0].revision, current);
  const result = await a.apply(plan);
  assert.equal(result.rules[id].scope, 'removed');
  assert.ok(!fs.existsSync(path.dirname(a.copy('behind'))));
  assert.equal(a.row(id).local?.approved, current);
  assert.equal(a.row(id).cloud.current?.revision, current);
  assert.equal(a.wb.getRevision(id, first.hash).content, first.content);
  const review = await b.refresh();
  assert.ok(review.needsReview.some(s => s.itemId === id && s.action === 'remove'));
  assert.match(fs.readFileSync(b.copy('behind'), 'utf8'), /Private edit/);
  assert.equal(b.wb.getItem(id).revision, current);
});

test('removals keep history and variants, skip drift and never reinstall a deleted copy', async t => {
  const { a, b } = await pair(t);
  const plain = a.create('plain'), customized = a.create('customized'), drift = a.create('drift'), gone = a.create('gone');
  const ids = [plain, customized, drift, gone];
  const setup = await a.choose(ids.map(itemId => ({ itemId, action: 'core' })), true);
  await a.call('dispatch', { version: setup.version, confirm: true });
  await b.join();
  await b.choose(ids.map(itemId => ({ itemId, action: 'receive' })), true);
  const mine = b.change(customized, 'Keep these private edits.');
  await b.approved(customized, 'customize');
  fs.appendFileSync(b.copy('drift'), '\nAn external edit.\n');
  fs.rmSync(path.dirname(b.copy('gone')), { recursive: true });
  const state = await a.choose([plain, customized, drift].map(itemId => ({ itemId, action: 'removeCore' })));
  assert.equal(state.rules[customized].variants[b.id()].revision, mine);
  assert.equal(state.rules[plain].scope, 'removed');
  assert.equal(a.row(plain).cloud.state, 'current');
  await b.refresh();
  const reviewed = await b.refresh();
  assert.ok(!fs.existsSync(b.copy('plain')));
  assert.ok(fs.existsSync(b.copy('customized')));
  assert.match(fs.readFileSync(b.copy('drift'), 'utf8'), /external edit/);
  assert.ok(!fs.existsSync(b.copy('gone')));
  assert.deepEqual(reviewed.needsReview.map(x => x.itemId).sort(), [drift, gone].sort());
  assert.equal(b.wb.getItem(customized).revision, mine);
  assert.equal(b.wb.getItem(plain).revision, a.wb.getItem(plain).revision);
  assert.equal(b.writes.filter(w => w === 'cloudLocal.guidedRemove').length, 1);
});

test('late work and scoped confirmations expire. Neither filesystem diagnostics nor expired tickets escape to the renderer', async t => {
  const { a } = await pair(t);
  const id = a.create('reviewed');
  const plan = await a.preview([{ itemId: id, action: 'core' }], true);
  a.controls.now = plan.expiresAt;
  await assert.rejects(a.apply(plan), { code: 'PREVIEW_STALE' });
  const next = await a.preview([{ itemId: id, action: 'core' }], true);
  a.guide.libraryChanging();
  a.guide.libraryChanged();
  await assert.rejects(a.apply(next), { code: 'PREVIEW_STALE' });
  assert.equal(a.sync.libraryId(), null);
  assert.deepEqual(a.reports, []);
  // The guide reads the library through CloudSync's refresh, which calls the worker directly.
  const route = a.router.call.bind(a.router);
  const before = (hook: () => void) => {
    a.router.call = ((method: string, args?: unknown) => { if (method === 'cloudLocal.catalog') hook(); return route(method, args); }) as typeof a.router.call;
  };
  before(() => { throw new Error('private-path-and-data'); });
  const failed = await a.refresh();
  assert.ok(failed.problem);
  assert.doesNotMatch(JSON.stringify(failed), /private-path-and-data/);
  a.router.call = route;
  assert.equal((await a.call('defer')).setup, 'later');
  before(() => a.guide.libraryChanging());
  await assert.rejects(a.call('preview', { choices: [] }), { code: 'PREVIEW_STALE' });
  a.router.call = route;
  assert.equal((await a.call('state')).setup, 'unavailable');
  assert.equal(a.writes.length, 0);
});

test('the first publication wakes an empty peer and prevents a stale confirmation from creating another Cloud library', async t => {
  const { a, b, cloud } = await pair(t);
  await a.choose([], true);
  await b.choose([], true);
  const local = b.create('local-pending');
  const plan = await b.preview([{ itemId: local, action: 'core' }], true);
  assert.equal((await b.call('state')).setup, 'complete');
  const shared = a.create('first-library');
  await a.approved(shared, 'core');
  await until(cloud, async () => (await b.call('state')).setup === 'offer', 'new account library to appear on an empty desktop', 8000);
  await assert.rejects(b.apply(plan), { code: 'JOIN_REQUIRED' });
  assert.equal(b.sync.libraryId(), null);
  assert.equal(b.row(local).cloud.state, 'none');
  assert.equal(cloud.calls.filter(c => c.name === 'releases:publish').length, 1);
  assert.equal((await b.call('defer')).setup, 'later');
  b.restart();
  assert.equal((await b.refresh()).setup, 'later');
  await b.join();
  assert.equal(b.sync.libraryId(), a.sync.libraryId());
  assert.equal(b.row(shared).local, null);
  assert.deepEqual((await b.refresh()).settings.targetIds, []);
});

test('revoking an assignment during verification stops automatic approval and leaves the peer untouched', async t => {
  const { a, b } = await pair(t);
  const id = a.create('revoked-assignment');
  const setup = await a.choose([{ itemId: id, action: 'core' }], true);
  await b.join();
  await b.choose([{ itemId: id, action: 'receive' }], true);
  let revoked = false;
  b.controls.before = async method => {
    if (method !== 'cloudLocal.guidedDestinations' || revoked) return;
    revoked = true;
    const current = await a.refresh();
    await a.call('scope', { version: current.version, itemId: id, scope: 'selected', deviceIds: [a.id()], confirm: true });
  };
  await a.call('dispatch', { version: setup.version, confirm: true });
  await b.refresh();
  const state = await b.refresh();
  assert.ok(revoked);
  assert.equal(state.rules[id].scope, 'selected');
  assert.equal(b.row(id).local, null);
  assert.deepEqual(b.writes, []);
  assert.deepEqual(b.notices, []);
  assert.deepEqual(b.reports, [[]]);
});

test('a folder with an existing different identity remains unchanged when the account acquires its first publication', async t => {
  const { a, b } = await pair(t);
  const existing = await b.sync.ensureLibrary(() => {});
  const id = a.create('cloud-first');
  await a.choose([{ itemId: id, action: 'core' }], true);
  const state = await b.refresh();
  assert.match(state.problem, /different library/);
  assert.equal(b.sync.libraryId(), existing);
  assert.notEqual(a.sync.libraryId(), existing);
  assert.deepEqual(b.reports, []);
});

test('Library bulk review mixes approved and published skills with unsafe rows, binds exact approvals and never installs during assignment', async t => {
  const { a, b, cloud } = await pair(t);
  const published = a.create('published');
  await a.publish(published);
  await b.join();
  const local = b.create('approved-here'), draft = b.create('draft', false), other = b.create('other');
  const itemIds = [published, local, draft];
  const preview = () => b.call<GuideBulkPreview>('bulkPreview', { action: 'core', itemIds });
  const first = await preview();
  assert.deepEqual(first.steps.map(s => [s.action, s.targetIds]), [['assign', []], ['publish', []], ['skip', []]]);
  assert.match(first.steps[2].problem, /draft/i);
  assert.equal(b.wb.approvals().length, 2);
  approve(b.wb, local);
  await assert.rejects(b.apply(first), { code: 'PREVIEW_STALE' });
  assert.equal(b.row(local).cloud.state, 'none');
  const cancelled = await preview();
  await b.call('cancel', { token: cancelled.token });
  await assert.rejects(b.apply(cancelled), { code: 'PREVIEW_STALE' });
  const next = await preview();
  b.change(other, 'Unrelated edit.');
  next.rules[draft] = next.rules[local];
  next.steps[1].itemId = draft;
  const state = await b.apply(next);
  assert.deepEqual(state.outcomes.map(o => [o.itemId, o.ok]), [[published, true], [local, true], [draft, false]]);
  assert.deepEqual(state.pending.sort(), [published, local].sort());
  assert.equal(b.row(published).local, null);
  assert.equal(b.row(draft).local?.approved, null);
  assert.equal(b.row(draft).cloud.state, 'none');
  assert.deepEqual(b.writes, []);
  assert.equal(cloud.calls.filter(c => c.name === 'releases:publish').length, 2);
  await assert.rejects(b.apply(next), { code: 'PREVIEW_STALE' });
  await assert.rejects(preview().then(plan => b.call('apply', { token: plan.token, itemIds, confirm: true })), { code: 'INVALID_INPUT' });
  await assert.rejects(b.call('bulkPreview', { action: 'local', itemIds: [local, local] }), { code: 'INVALID_INPUT' });
  await assert.rejects(b.call('bulkPreview', { action: 'selected', itemIds, deviceIds: [], version: state.version }), { code: 'INVALID_INPUT' });
  await assert.rejects(b.call('bulkPreview', { action: 'selected', itemIds, deviceIds: ['unknownmachine'], version: state.version }), { code: 'INVALID_CHOICE' });
});

test('bulk assignment respects offline machines, stale assignments and edited or customized copies', async t => {
  const { a, b } = await pair(t);
  const first = a.create('one'), second = a.create('two'), edited = a.create('edited');
  const ids = [first, second, edited];
  const state = await a.choose(ids.map(itemId => ({ action: 'core', itemId })), true);
  await a.call('dispatch', { version: state.version, confirm: true });
  await b.join();
  await b.choose(ids.map(itemId => ({ action: 'receive', itemId })), true);
  const mine = b.change(second, 'Only here.');
  const custom = await b.approved(second, 'customize');
  const stale = await b.call<GuideBulkPreview>('bulkPreview', { action: 'selected', itemIds: ids, deviceIds: [a.id()], version: custom.version });
  await a.call('scope', { itemId: first, scope: 'core', deviceIds: [a.id()], version: custom.version, confirm: true });
  await assert.rejects(b.apply(stale), { code: 'PREVIEW_STALE' });
  assert.ok(custom.version > state.version);
  const core = await b.call<GuideBulkPreview>('bulkPreview', { action: 'core', itemIds: [first] });
  assert.deepEqual(core.rules[first].excluded, [b.id()]);
  await b.call('cancel', { token: core.token });
  await b.m.transport()!.setOnline(false);
  b.guide.cloudChanged();
  await assert.rejects(b.call('bulkPreview', { action: 'core', itemIds: ids }), { code: 'NOT_CONNECTED' });
  fs.appendFileSync(a.copy('edited'), '\nKeep my changes.');
  const next = await a.call<GuideBulkPreview>('bulkPreview', { action: 'selected', itemIds: ids, deviceIds: [b.id()], version: core.version });
  assert.match(next.steps[2].problem, /edited/);
  const saved = await a.apply(next);
  assert.deepEqual(saved.outcomes.map(o => o.ok), [true, true, false]);
  assert.deepEqual(saved.rules[first].included, [b.id()]);
  assert.deepEqual(saved.rules[second].included, [b.id()]);
  assert.equal(saved.rules[second].variants[b.id()].revision, mine);
  assert.deepEqual(saved.pending, []);
  assert.match(fs.readFileSync(a.copy('edited'), 'utf8'), /Keep my changes/);
  await b.m.transport()!.setOnline(true);
  b.guide.cloudChanged();
  const peer = await b.refresh();
  assert.deepEqual(peer.rules[first].included, [b.id()]);
  assert.equal(b.wb.getItem(second).revision, mine);
});

test('Make local only keeps files, Cloud history and peers, cancels manual and automatic uploads and survives reassignment', async t => {
  const { a, b, cloud } = await pair(t);
  const shared = a.create('shared'), queued = a.create('queued'), ids = [shared, queued];
  const setup = await a.choose(ids.map(itemId => ({ action: 'core', itemId })), true);
  await a.call('dispatch', { version: setup.version, confirm: true });
  await b.join();
  await b.choose(ids.map(itemId => ({ action: 'receive', itemId })), true);
  const base = a.row(shared).cloud.current!.revision, queueBase = a.row(queued).cloud.current!.revision;
  await a.sync.setFollow(shared, true);
  await a.sync.refresh();
  a.change(queued, 'Held for local review.');
  const manual = await a.sync.publishPreview(queued);
  cloud.gate = async name => { if (name === 'releases:begin') throw new Error('fetch failed'); };
  await a.sync.call('cloudSync.publish', { token: manual.token, confirm: true });
  assert.equal(a.row(queued).queued?.state, 'waiting');
  a.change(shared, 'A private edit after an old opt-in.');
  const plan = await a.call<GuideBulkPreview>('bulkPreview', { action: 'local', itemIds: ids });
  assert.match(plan.steps[1].detail, /Cancel queued/);
  cloud.gate = null;
  await a.sync.refresh();
  assert.ok(a.row(queued).queued);
  assert.ok(a.row(shared).follow);
  const state = await a.apply(plan);
  assert.deepEqual(state.localOnly.sort(), [...ids].sort());
  assert.deepEqual(state.rules[shared].excluded, [a.id()]);
  assert.ok(ids.every(id => !a.row(id).included && !a.row(id).follow && !a.row(id).queued));
  assert.deepEqual(a.reports.at(-1), []);
  a.restart();
  await a.refresh();
  assert.equal(a.row(shared).cloud.current!.revision, base);
  assert.equal(a.row(queued).cloud.current!.revision, queueBase);
  assert.equal(cloud.calls.filter(c => c.name === 'releases:publish').length, 2);
  assert.ok(fs.existsSync(a.copy('shared')) && fs.existsSync(b.copy('shared')));
  await b.refresh();
  await b.call('scope', { version: state.version, itemId: shared, scope: 'selected', deviceIds: [a.id(), b.id()], confirm: true });
  b.change(shared, 'Shared change.');
  await b.approved(shared, 'publish');
  const again = await a.refresh();
  assert.ok(again.localOnly.includes(shared));
  assert.ok(!again.needsReview.some(s => s.itemId === shared));
  assert.match(a.wb.getRevision(shared).content, /private edit/);
  assert.ok(fs.existsSync(a.copy('shared')) && fs.existsSync(b.copy('shared')));
});

test('dispatch sends safe Core skills and leaves conflicted and withdrawn releases pending', async t => {
  const { a, b, cloud } = await pair(t);
  const ready = a.create('ready'), draft = a.create('changed'), gone = a.create('withdrawn');
  const state = await a.choose([ready, draft, gone].map(itemId => ({ itemId, action: 'core' })), true);
  await b.join();
  await b.choose([], true);
  edit(a.wb, draft, v => { v.content += 'A local unapproved change.'; });
  const review = await a.sync.withdrawPreview(gone);
  await a.sync.withdraw(review.token);
  const saved = await a.call('dispatch', { version: state.version, confirm: true });
  assert.deepEqual(saved.pending.sort(), [draft, gone].sort());
  assert.ok(saved.conflicts.includes(draft));
  assert.equal(saved.rules[ready].pending, false);
  await until(cloud, () => fs.existsSync(b.copy('ready')), 'only the eligible assignment to install');
  assert.ok(!fs.existsSync(b.copy('changed')) && !fs.existsSync(b.copy('withdrawn')));
});

test('a failed bulk assignment reports the published revision and can retry without publishing again', async t => {
  const { a, cloud } = await pair(t);
  const fresh = a.create('fresh'), existing = a.create('existing');
  await a.publish(existing);
  const review = () => a.call<GuideBulkPreview>('bulkPreview', { action: 'core', itemIds: [fresh, existing] });
  const plan = await review();
  cloud.gate = async name => { if (name === 'distribution:set') throw new Error('private-path'); };
  const failed = await a.apply(plan);
  assert.ok(failed.outcomes.every(o => !o.ok));
  assert.match(failed.outcomes[0].detail, /Published.*unconfirmed/);
  assert.match(failed.outcomes[1].detail, /Assignment unconfirmed/);
  assert.doesNotMatch(JSON.stringify(failed.outcomes), /private-path/);
  assert.deepEqual(failed.rules, {});
  cloud.gate = null;
  const retry = await review();
  assert.ok(retry.steps.every(s => s.action === 'assign'));
  const saved = await a.apply(retry);
  assert.deepEqual(saved.pending.sort(), [fresh, existing].sort());
  assert.equal(cloud.calls.filter(c => c.name === 'releases:publish').length, 2);
});

test('on an unsigned build, an approval installs that exact version here without a second review. A peer’s version still waits', async t => {
  const { a, b, cloud } = await pair(t);
  await a.choose([], true);
  a.controls.signed = false;
  const id = a.create('approved-here');
  const installed = (text: string) => until(cloud, () => fs.existsSync(a.copy('approved-here')) && fs.readFileSync(a.copy('approved-here'), 'utf8').includes(text), text);
  const added = await a.approved(id, 'core');
  assert.deepEqual(added.needsReview.filter(s => s.itemId === id), []);
  await installed('Read the entire file.');
  a.change(id, 'Second edition.');
  const published = await a.approved(id, 'publish');
  assert.deepEqual(published.needsReview.filter(s => s.itemId === id), []);
  await installed('Second edition.');
  assert.equal((await a.refresh()).needsReview.length, 0);
  // A library read that fails just after publishing leaves the old Cloud version in view. The approval still holds.
  const route = a.router.call.bind(a.router), releases = () => cloud.calls.filter(c => c.name === 'releases:publish').length;
  const published2 = releases();
  let failed = false;
  a.router.call = (async (method: string, args: unknown) => {
    if (method === 'cloudLocal.catalog' && !failed && releases() > published2) { failed = true; throw new Error('The library is busy.'); }
    return route(method, args);
  }) as typeof a.router.call;
  a.change(id, 'Third edition.');
  await a.approved(id, 'publish').catch(() => {});
  assert.ok(failed);
  await until(cloud, async () => { await a.refresh().catch(() => {}); return fs.readFileSync(a.copy('approved-here'), 'utf8').includes('Third edition.'); }, 'the third edition');
  a.router.call = route;
  await b.join();
  await b.choose([], true);
  await a.call('dispatch', { version: (await a.refresh()).version, confirm: true });
  await until(cloud, async () => { await b.refresh(); return Boolean(b.row(id).local); }, 'the peer’s install');
  b.change(id, 'From the peer.');
  await b.approved(id, 'publish');
  const held = await a.refresh();
  assert.match(held.needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.doesNotMatch(fs.readFileSync(a.copy('approved-here'), 'utf8'), /From the peer/);
});

test('an approval here lets only its own install skip a revoked write check, never a removal', async t => {
  const { a, b, cloud } = await pair(t);
  await a.choose([], true, { updates: false, removals: true });
  const id = a.create('kept-here');
  await a.approved(id, 'core');
  await until(cloud, () => fs.existsSync(a.copy('kept-here')), 'the first install');
  a.change(id, 'Held by the update setting.');
  const held = await a.approved(id, 'publish');
  assert.match(held.needsReview.find(s => s.itemId === id)?.problem ?? '', /Automatic updates are off/);
  await b.join();
  let revoked = false;
  a.controls.before = async method => { if (method === 'cloudLocal.guidedDestinations' && !revoked) { revoked = true; a.controls.signed = false; } };
  const state = await a.refresh();
  await a.call('scope', { version: state.version, itemId: id, scope: 'selected', deviceIds: [b.id()], confirm: true });
  await until(cloud, async () => { await a.refresh(); return revoked; }, 'the removal check');
  await a.refresh();
  assert.ok(fs.existsSync(a.copy('kept-here')));
  assert.ok(!a.writes.includes('cloudLocal.guidedRemove'));
});

test('on an unsigned build, an approval here outlasts a failed destination check, and the retry installs it without review', async t => {
  const { a, cloud } = await pair(t);
  await a.choose([], true);
  a.controls.signed = false;
  const id = a.create('checked-here');
  // The guide reads the catalog itself only to check destinations just before writing.
  let failed = false;
  a.controls.before = async method => { if (method === 'cloudLocal.catalog' && !failed) { failed = true; throw new Error('The library is busy.'); } };
  const state = await a.call('state');
  await a.call('afterApproval', { itemId: id, revision: a.wb.getItem(id).revision, version: state.version, action: 'core', confirm: true });
  await until(cloud, () => failed, 'the failed destination check');
  assert.ok(!fs.existsSync(a.copy('checked-here')));
  a.guide.localChanged();
  await until(cloud, () => fs.existsSync(a.copy('checked-here')), 'the retried install');
  assert.deepEqual((await a.refresh()).needsReview.filter(s => s.itemId === id), []);
});

test('on an unsigned build, a receive confirmed here uses up the approval, so a folder it skipped still waits for review', async t => {
  const { a } = await pair(t);
  a.wb.enroll({ name: 'Claude', provider: 'claude', profile: 'Local', root: a.home, scope: 'personal' });
  await a.sync.refresh();
  const where = (location: string) => a.sync.view().targets.find(x => x.location === location)!.targetId;
  await a.choose([], true, { installs: false, targetIds: [where('agents'), where('claude')] });
  a.controls.signed = false;
  const id = a.create('received-here');
  // The approval covers both folders, and waits only for the installation setting.
  await a.approved(id, 'core');
  assert.ok(!fs.existsSync(a.copy('received-here')));
  // Confirmed in a review for the Agents folder alone.
  await a.sync.call('cloudSync.place', { itemId: id, targetId: where('agents'), wanted: true });
  await a.choose([{ itemId: id, action: 'receive' }]);
  assert.ok(fs.existsSync(a.copy('received-here')));
  await a.sync.call('cloudSync.place', { itemId: id, targetId: where('claude'), wanted: true });
  await a.choose([], true, { installs: true, targetIds: [where('agents'), where('claude')] });
  const held = await a.refresh();
  assert.match(held.needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.ok(!fs.existsSync(path.join(a.home, '.claude', 'skills', 'received-here', 'SKILL.md')));
});

test('on an unsigned build, an approval here covers the folders the skill itself syncs to, not the defaults', async t => {
  const { a, cloud } = await pair(t);
  a.wb.enroll({ name: 'Claude', provider: 'claude', profile: 'Local', root: a.home, scope: 'personal' });
  await a.sync.refresh();
  const where = (location: string) => a.sync.view().targets.find(x => x.location === location)!.targetId;
  const claude = (name: string) => path.join(a.home, '.claude', 'skills', name, 'SKILL.md');
  // Sharing a first skill puts the library in Kiln Cloud, so skills can choose their own folders.
  await a.choose([{ itemId: a.create('shared-first'), action: 'core' }], true, { targetIds: [where('agents')] });
  // A skill confirmed for Claude alone saves that folder for this machine.
  const first = a.create('claude-first');
  await a.sync.call('cloudSync.place', { itemId: first, targetId: where('claude'), wanted: true });
  await a.choose([{ itemId: first, action: 'core' }]);
  assert.ok(fs.existsSync(claude('claude-first')));
  a.controls.signed = false;
  // Synced to Claude only, though the default is Agents: approving installs it there.
  const only = a.create('claude-only');
  await a.sync.call('cloudSync.place', { itemId: only, targetId: where('claude'), wanted: true });
  assert.deepEqual((await a.approved(only, 'core')).needsReview.filter(s => s.itemId === only), []);
  await until(cloud, () => fs.existsSync(claude('claude-only')), 'the Claude install');
  assert.ok(!fs.existsSync(a.copy('claude-only')));
  // Synced to Agents only, though both are defaults, and held by the installation setting: Claude, added later, waits for review.
  await a.choose([], true, { installs: false, targetIds: [where('agents'), where('claude')] });
  const agents = a.create('agents-only');
  await a.sync.call('cloudSync.place', { itemId: agents, targetId: where('agents'), wanted: true });
  await a.approved(agents, 'core');
  await a.sync.call('cloudSync.place', { itemId: agents, targetId: where('claude'), wanted: true });
  await a.choose([], true, { installs: true, targetIds: [where('agents'), where('claude')] });
  const held = await a.refresh();
  assert.match(held.needsReview.find(s => s.itemId === agents)?.problem ?? '', /local review/);
  assert.ok(!fs.existsSync(claude('agents-only')));
});

test('on an unsigned build, an approval here covers the skill’s folders where they were when it was given', async t => {
  const { a } = await pair(t);
  a.wb.enroll({ name: 'Claude', provider: 'claude', profile: 'Local', root: a.home, scope: 'personal' });
  await a.sync.refresh();
  const where = (location: string) => a.sync.view().targets.find(x => x.location === location)!.targetId;
  const claude = where('claude');
  await a.choose([{ itemId: a.create('shared-first'), action: 'core' }], true, { targetIds: [where('agents'), claude] });
  // The Claude location points to another folder while the skill is approved there.
  const record = path.join(a.wb.local, 'targets', claude + '.json'), original = fs.readFileSync(record, 'utf8');
  // Target records are written once, so an edit in place is not read again: the record goes, then comes back changed.
  let at = Date.now() / 1000;
  const touch = () => { at += 10; fs.utimesSync(path.dirname(record), at, at); };
  const point = async (text: string) => {
    fs.rmSync(record); touch(); a.wb.targets();
    fs.writeFileSync(record, text); touch();
    await a.sync.refresh();
  };
  const moved = path.join(a.home, 'moved');
  fs.mkdirSync(moved);
  await point(JSON.stringify({ ...JSON.parse(original), root: moved }));
  assert.equal(a.wb.targets().find(x => x.id === claude)?.root, moved);
  a.controls.signed = false;
  const id = a.create('moved-claude');
  await a.sync.call('cloudSync.place', { itemId: id, targetId: claude, wanted: true });
  await a.approved(id, 'core');
  // Back to the folder confirmed at setup, and chosen for the skill again: that folder was not the one approved.
  await point(original);
  assert.equal(a.wb.targets().find(x => x.id === claude)?.root, a.home);
  await a.sync.call('cloudSync.place', { itemId: id, targetId: claude, wanted: true });
  const held = await a.refresh();
  assert.match(held.needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.ok(!fs.existsSync(path.join(a.home, '.claude', 'skills', 'moved-claude', 'SKILL.md')));
  assert.ok(!fs.existsSync(path.join(moved, '.claude', 'skills', 'moved-claude', 'SKILL.md')));
});

test('on an unsigned build, sharing with selected machines that leave this one out confirms nothing here', async t => {
  const { a, b, cloud } = await pair(t);
  await a.choose([{ itemId: a.create('shared-first'), action: 'core' }], true);
  await b.join();
  await b.choose([], true);
  a.controls.signed = false;
  const id = a.create('for-the-peer');
  await a.approved(id, 'selected', [b.id()]);
  assert.ok(!fs.existsSync(a.copy('for-the-peer')));
  // A peer then adds this machine.
  const state = await b.refresh();
  await b.call('scope', { version: state.version, itemId: id, scope: 'selected', deviceIds: [a.id(), b.id()], confirm: true });
  await until(cloud, async () => Boolean((await a.refresh()).needsReview.some(s => s.itemId === id)), 'the assignment here');
  assert.match((await a.refresh()).needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.ok(!fs.existsSync(a.copy('for-the-peer')));
});

test('on an unsigned build, an approval here covers only the folders synced when it was given, whatever installs it', async t => {
  const { a, cloud } = await pair(t);
  const where = (location: string) => a.sync.view().targets.find(x => x.location === location)!.targetId;
  await a.choose([], true, { updates: false });
  a.controls.signed = false;
  const id = a.create('synced-here');
  await a.approved(id, 'core');
  await until(cloud, () => fs.existsSync(a.copy('synced-here')), 'the first install');
  a.change(id, 'Second edition.');
  const held = await a.approved(id, 'publish');
  assert.match(held.needsReview.find(s => s.itemId === id)?.problem ?? '', /Automatic updates are off/);
  // Sync here installs the update outside the guide, which still holds the approval.
  const preview = await a.sync.call('cloudSync.syncPreview', { itemIds: [id] }) as { token: string | null };
  assert.ok(preview.token);
  const { results } = await a.sync.call('cloudSync.syncApply', { token: preview.token, confirm: true }) as { results: { state: string }[] };
  assert.deepEqual(results.map(r => r.state), ['installed']);
  assert.match(fs.readFileSync(a.copy('synced-here'), 'utf8'), /Second edition/);
  a.wb.enroll({ name: 'Claude', provider: 'claude', profile: 'Local', root: a.home, scope: 'personal' });
  await a.sync.refresh();
  await a.choose([], true, { updates: true, targetIds: [where('agents'), where('claude')] });
  const added = await a.refresh();
  assert.match(added.needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.ok(!fs.existsSync(path.join(a.home, '.claude', 'skills', 'synced-here', 'SKILL.md')));
});

test('on an unsigned build, an operator’s pause during an approved install stops it, and the approval waits for access to return', async t => {
  const { a, cloud } = await pair(t);
  await a.choose([], true);
  a.controls.signed = false;
  const id = a.create('paused-here');
  // Commands are paused while the destinations are checked, just before writing.
  let paused = false;
  a.controls.before = async method => { if (method === 'cloudLocal.catalog' && !paused) { paused = true; a.controls.allowed = false; } };
  const state = await a.call('state');
  await a.call('afterApproval', { itemId: id, revision: a.wb.getItem(id).revision, version: state.version, action: 'core', confirm: true });
  await until(cloud, () => paused, 'the pause');
  await until(cloud, async () => Boolean((await a.refresh()).needsReview.some(s => s.itemId === id)), 'the held install');
  assert.ok(!a.writes.includes('cloudLocal.applyInstall'));
  assert.ok(!fs.existsSync(a.copy('paused-here')));
  // The pause lifts. The desktop wakes the guide for that change of permission alone (main.ts wakeGuide).
  a.controls.allowed = true;
  a.guide.cloudChanged();
  await until(cloud, () => fs.existsSync(a.copy('paused-here')), 'the install once access returns');
  assert.deepEqual((await a.refresh()).needsReview.filter(s => s.itemId === id), []);
});

test('on an unsigned build, a folder chosen while an approval is prepared sends the install to review', async t => {
  const { a, cloud } = await pair(t);
  a.wb.enroll({ name: 'Claude', provider: 'claude', profile: 'Local', root: a.home, scope: 'personal' });
  await a.sync.refresh();
  const where = (location: string) => a.sync.view().targets.find(x => x.location === location)!.targetId;
  const claude = (name: string) => path.join(a.home, '.claude', 'skills', name, 'SKILL.md');
  await a.choose([{ itemId: a.create('shared-first'), action: 'core' }], true, { targetIds: [where('agents'), where('claude')] });
  a.controls.signed = false;
  // Synced to Agents alone, though both are defaults.
  const id = a.create('chosen-meanwhile');
  await a.sync.call('cloudSync.place', { itemId: id, targetId: where('agents'), wanted: true });
  await a.sync.refresh();
  // Claude is chosen for the skill while the approval reads the library.
  let chosen = false;
  cloud.gate = async name => {
    if (name === 'releases:heads' && !chosen) { chosen = true; await a.sync.call('cloudSync.place', { itemId: id, targetId: where('claude'), wanted: true }); }
  };
  const state = await a.call('state');
  await a.call('afterApproval', { itemId: id, revision: a.wb.getItem(id).revision, version: state.version, action: 'core', confirm: true });
  cloud.gate = null;
  assert.ok(chosen);
  // The approval covered Agents alone. An install into both folders waits for review.
  const held = await a.refresh();
  assert.match(held.needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.ok(!fs.existsSync(claude('chosen-meanwhile')));
  assert.ok(!fs.existsSync(a.copy('chosen-meanwhile')));
});

test('on an unsigned build, a folder chosen while an approval waits for a running check sends the install to review', async t => {
  const { a, cloud } = await pair(t);
  a.wb.enroll({ name: 'Claude', provider: 'claude', profile: 'Local', root: a.home, scope: 'personal' });
  await a.sync.refresh();
  const where = (location: string) => a.sync.view().targets.find(x => x.location === location)!.targetId;
  await a.choose([{ itemId: a.create('shared-first'), action: 'core' }], true, { targetIds: [where('agents'), where('claude')] });
  a.controls.signed = false;
  const id = a.create('chosen-while-waiting');
  await a.sync.call('cloudSync.place', { itemId: id, targetId: where('agents'), wanted: true });
  await a.sync.refresh();
  const state = await a.call('state');
  // A check holds the guide while the approval for Agents alone arrives. Claude is chosen before the check ends.
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let holding = false;
  cloud.gate = async name => { if (name === 'distribution:current' && !holding) { holding = true; await held; } };
  const checking = a.refresh();
  await until(cloud, () => holding, 'the running check');
  const approving = a.call('afterApproval', { itemId: id, revision: a.wb.getItem(id).revision, version: state.version, action: 'core', confirm: true });
  await a.sync.call('cloudSync.place', { itemId: id, targetId: where('claude'), wanted: true });
  release();
  cloud.gate = null;
  await checking;
  await approving;
  const review = await a.refresh();
  assert.match(review.needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.ok(!fs.existsSync(path.join(a.home, '.claude', 'skills', 'chosen-while-waiting', 'SKILL.md')));
  assert.ok(!fs.existsSync(a.copy('chosen-while-waiting')));
});

test('on an unsigned build, uploads paused and resumed during an approved install leave no stored failure', async t => {
  const { a, cloud } = await pair(t);
  await a.choose([], true);
  a.controls.signed = false;
  const id = a.create('resumed-uploads');
  // Uploads are paused and resumed while the destinations are checked, so the transfer's scope check stops it.
  let resumed = false;
  a.controls.before = async method => { if (method === 'cloudLocal.catalog' && !resumed) { resumed = true; a.controls.uploads = Date.now(); } };
  const state = await a.call('state');
  await a.call('afterApproval', { itemId: id, revision: a.wb.getItem(id).revision, version: state.version, action: 'core', confirm: true });
  await until(cloud, () => resumed, 'the resumed uploads');
  await until(cloud, async () => { await a.refresh(); return fs.existsSync(a.copy('resumed-uploads')); }, 'the install on the next check');
  assert.deepEqual((await a.refresh()).needsReview.filter(s => s.itemId === id), []);
});

test('on an unsigned build, a folder unchosen while an approved install is checked gets nothing', async t => {
  const { a, cloud } = await pair(t);
  await a.choose([{ itemId: a.create('shared-first'), action: 'core' }], true);
  const agents = a.sync.view().targets.find(x => x.location === 'agents')!.targetId;
  a.controls.signed = false;
  const id = a.create('unchosen-meanwhile');
  await a.sync.call('cloudSync.place', { itemId: id, targetId: agents, wanted: true });
  // The first install stops on a busy library, so the approval waits for the next check.
  let failed = false;
  a.controls.before = async method => { if (method === 'cloudLocal.catalog' && !failed) { failed = true; throw new Error('The library is busy.'); } };
  const state = await a.call('state');
  await a.call('afterApproval', { itemId: id, revision: a.wb.getItem(id).revision, version: state.version, action: 'core', confirm: true });
  await until(cloud, () => failed, 'the failed destination check');
  // The person unchecks Agents for the skill while that check reads the assignments.
  a.writes.length = 0;
  let unchosen = false;
  cloud.gate = async name => {
    if (name === 'distribution:current' && !unchosen) { unchosen = true; await a.sync.call('cloudSync.place', { itemId: id, targetId: agents, wanted: false }); }
  };
  a.guide.localChanged();
  await until(cloud, () => unchosen, 'the unchosen folder');
  cloud.gate = null;
  await until(cloud, async () => { const state = await a.refresh(); return !state.busy; }, 'the check');
  await a.refresh();
  assert.ok(!fs.existsSync(a.copy('unchosen-meanwhile')));
  assert.ok(!a.writes.includes('cloudLocal.applyInstall'));
});

test('on an unsigned build, an approval here covers the folders as they were when it was given, even if one moves while it publishes', async t => {
  const { a, cloud } = await pair(t);
  a.wb.enroll({ name: 'Claude', provider: 'claude', profile: 'Local', root: a.home, scope: 'personal' });
  await a.sync.refresh();
  const where = (location: string) => a.sync.view().targets.find(x => x.location === location)!.targetId;
  const claude = where('claude');
  await a.choose([{ itemId: a.create('shared-first'), action: 'core' }], true, { targetIds: [where('agents'), claude] });
  const record = path.join(a.wb.local, 'targets', claude + '.json'), original = fs.readFileSync(record, 'utf8');
  let at = Date.now() / 1000;
  const touch = () => { at += 10; fs.utimesSync(path.dirname(record), at, at); };
  const point = async (text: string) => {
    fs.rmSync(record); touch(); a.wb.targets();
    fs.writeFileSync(record, text); touch();
    await a.sync.refresh();
  };
  const moved = path.join(a.home, 'moved');
  fs.mkdirSync(moved);
  await point(JSON.stringify({ ...JSON.parse(original), root: moved }));
  a.controls.signed = false;
  const id = a.create('moved-while-publishing');
  await a.sync.call('cloudSync.place', { itemId: id, targetId: claude, wanted: true });
  // Approved while Claude points to the moved folder. It returns to the folder confirmed at setup during publication.
  let returned = false;
  cloud.gate = async name => { if (name === 'releases:publish' && !returned) { returned = true; await point(original); } };
  await a.approved(id, 'core');
  cloud.gate = null;
  assert.ok(returned);
  await a.sync.call('cloudSync.place', { itemId: id, targetId: claude, wanted: true });
  const held = await a.refresh();
  assert.match(held.needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.ok(!fs.existsSync(path.join(a.home, '.claude', 'skills', 'moved-while-publishing', 'SKILL.md')));
});

test('on an unsigned build, approving the same version again keeps the approval here when there is nothing to publish', async t => {
  const { a, cloud } = await pair(t);
  await a.choose([], true);
  a.controls.signed = false;
  const id = a.create('approved-twice');
  // The first install fails on a busy library, so the approval waits for a retry.
  let failed = false;
  a.controls.before = async method => { if (method === 'cloudLocal.catalog' && !failed) { failed = true; throw new Error('The library is busy.'); } };
  let state = await a.call('state');
  await a.call('afterApproval', { itemId: id, revision: a.wb.getItem(id).revision, version: state.version, action: 'core', confirm: true });
  await until(cloud, () => failed, 'the failed destination check');
  assert.ok(!fs.existsSync(a.copy('approved-twice')));
  // The same version, approved again, has nothing to publish.
  state = await a.call('state');
  const again = await a.call('afterApproval', { itemId: id, revision: a.wb.getItem(id).revision, version: state.version, action: 'publish', confirm: true });
  assert.match(again.outcomes.find(o => o.itemId === id && !o.ok)?.detail ?? '', /Already current/);
  a.guide.localChanged();
  await until(cloud, () => fs.existsSync(a.copy('approved-twice')), 'the retried install');
  assert.deepEqual((await a.refresh()).needsReview.filter(s => s.itemId === id), []);
});

test('on an unsigned build, an approval here is used up once its version is in place, however it got there', async t => {
  const { a, cloud } = await pair(t);
  await a.choose([], true, { updates: false });
  a.controls.signed = false;
  const id = a.create('in-place'), first = a.wb.getItem(id).revision;
  const content = () => fs.readFileSync(a.copy('in-place'), 'utf8');
  await a.approved(id, 'core');
  await until(cloud, () => fs.existsSync(a.copy('in-place')), 'the first install');
  a.change(id, 'Second edition.');
  assert.match((await a.approved(id, 'publish')).needsReview.find(s => s.itemId === id)?.problem ?? '', /Automatic updates are off/);
  // Sync here installs the approved version outside the guide, and a check sees it in place.
  const preview = await a.sync.call('cloudSync.syncPreview', { itemIds: [id] }) as { token: string | null };
  await a.sync.call('cloudSync.syncApply', { token: preview.token, confirm: true });
  assert.match(content(), /Second edition/);
  assert.deepEqual((await a.refresh()).needsReview.filter(s => s.itemId === id), []);
  // History installs the first edition. Installing the second one again needs its own confirmation.
  const agents = a.sync.view().targets.find(x => x.location === 'agents')!.targetId;
  const plan = await a.router.call('deploy.plan', { itemId: id, revision: first, targetId: agents }) as { id: string; expectedState: string };
  await a.router.call('deploy.apply', { planId: plan.id, expectState: plan.expectedState, confirm: true });
  assert.doesNotMatch(content(), /Second edition/);
  await a.choose([], true, { updates: true });
  const held = await a.refresh();
  assert.match(held.needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.doesNotMatch(content(), /Second edition/);
});

test('on an unsigned build, an approval here is used up once its version is in every folder it covers, while another folder still waits', async t => {
  const { a, cloud } = await pair(t);
  a.wb.enroll({ name: 'Claude', provider: 'claude', profile: 'Local', root: a.home, scope: 'personal' });
  await a.sync.refresh();
  const where = (location: string) => a.sync.view().targets.find(x => x.location === location)!.targetId;
  await a.choose([], true, { updates: false, targetIds: [where('agents')] });
  a.controls.signed = false;
  const id = a.create('covered-folders'), first = a.wb.getItem(id).revision;
  const content = () => fs.readFileSync(a.copy('covered-folders'), 'utf8');
  await a.approved(id, 'core');
  await until(cloud, () => fs.existsSync(a.copy('covered-folders')), 'the first install');
  a.change(id, 'Second edition.');
  assert.match((await a.approved(id, 'publish')).needsReview.find(s => s.itemId === id)?.problem ?? '', /Automatic updates are off/);
  // Claude becomes a default folder, so the skill has a folder still waiting for review.
  await a.choose([], true, { updates: false, targetIds: [where('agents'), where('claude')] });
  // Sync here installs the approved version into Agents, and a check sees it there.
  const preview = await a.sync.call('cloudSync.syncPreview', { itemIds: [id] }) as { token: string | null };
  await a.sync.call('cloudSync.syncApply', { token: preview.token, confirm: true });
  assert.match(content(), /Second edition/);
  assert.ok((await a.refresh()).needsReview.some(s => s.itemId === id));
  // History installs the first edition into Agents. Claude stops being a default and updates are turned on.
  const plan = await a.router.call('deploy.plan', { itemId: id, revision: first, targetId: where('agents') }) as { id: string; expectedState: string };
  await a.router.call('deploy.apply', { planId: plan.id, expectState: plan.expectedState, confirm: true });
  assert.doesNotMatch(content(), /Second edition/);
  await a.choose([], true, { updates: true, targetIds: [where('agents')] });
  const held = await a.refresh();
  assert.match(held.needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.doesNotMatch(content(), /Second edition/);
});

/** Unsigned, syncing to Agents and Claude: the first edition is in both, and the second, approved here, reaches Agents alone.
 * `landed`: Agents' install call fails after its files are written. `blind`: the library can't be read again just after.
 * `reviewed`: Confirm and sync runs it, not the guide. */
async function partly(t: TestContext, { landed = false, blind = false, reviewed = false } = {}) {
  const { a, cloud } = await pair(t);
  a.wb.enroll({ name: 'Claude', provider: 'claude', profile: 'Local', root: a.home, scope: 'personal' });
  await a.sync.refresh();
  const where = (location: string) => a.sync.view().targets.find(x => x.location === location)!.targetId;
  const both = [where('agents'), where('claude')];
  await a.choose([], true, { targetIds: both });
  a.controls.signed = false;
  const id = a.create('partly-written'), first = a.wb.getItem(id).revision;
  const agents = () => fs.readFileSync(a.copy('partly-written'), 'utf8');
  const claude = () => fs.readFileSync(path.join(a.home, '.claude', 'skills', 'partly-written', 'SKILL.md'), 'utf8');
  await a.approved(id, 'core');
  await until(cloud, () => fs.existsSync(a.copy('partly-written')) && fs.existsSync(path.join(a.home, '.claude', 'skills', 'partly-written', 'SKILL.md')), 'the first install');
  if (reviewed) await a.choose([], true, { targetIds: both, updates: false });
  const route = a.router.call.bind(a.router);
  let failed = false, unread = 0;
  a.router.call = (async (method: string, args: unknown) => {
    const target = (args as { targetId?: string }).targetId;
    if (method === 'cloudLocal.applyInstall' && !failed && target === where(landed ? 'agents' : 'claude')) {
      failed = true;
      if (landed) await route(method, args);
      throw new Error('The folder is busy.');
    }
    if (blind && failed && method === 'cloudLocal.catalog') { unread++; throw new Error('The library could not be read.'); }
    return route(method, args);
  }) as typeof a.router.call;
  a.change(id, 'Second edition.');
  await a.approved(id, 'publish');
  if (reviewed) {
    const plan = await a.preview([{ itemId: id, action: 'receive' }]);
    await a.apply(plan);
  }
  await until(cloud, () => failed && (!blind || unread > 0), 'the failed write');
  a.router.call = route;
  assert.match(agents(), /Second edition/);
  assert.doesNotMatch(claude(), /Second edition/);
  return { a, cloud, id, first, agents, claude, where, both };
}

test('on an unsigned build, an approval here retries a folder its transfer did not reach', async t => {
  const { a, cloud, id, claude } = await partly(t);
  a.guide.localChanged();
  await until(cloud, () => claude().includes('Second edition.'), 'the retried Claude install');
  assert.deepEqual((await a.refresh()).needsReview.filter(s => s.itemId === id), []);
});

test('on an unsigned build, an approval here never writes again into a folder it already updated', async t => {
  const { a, id, first, agents, claude, where } = await partly(t);
  // History installs the first edition into Agents before the retry.
  const plan = await a.router.call('deploy.plan', { itemId: id, revision: first, targetId: where('agents') }) as { id: string; expectedState: string };
  await a.router.call('deploy.apply', { planId: plan.id, expectState: plan.expectedState, confirm: true });
  a.guide.localChanged();
  const held = await a.refresh();
  assert.match(held.needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.doesNotMatch(agents(), /Second edition/);
  assert.doesNotMatch(claude(), /Second edition/);
});

test('on an unsigned build, an approval here never writes again into a folder whose install call failed after writing it', async t => {
  const { a, id, first, agents, where } = await partly(t, { landed: true });
  const plan = await a.router.call('deploy.plan', { itemId: id, revision: first, targetId: where('agents') }) as { id: string; expectedState: string };
  await a.router.call('deploy.apply', { planId: plan.id, expectState: plan.expectedState, confirm: true });
  a.guide.localChanged();
  const held = await a.refresh();
  assert.match(held.needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.doesNotMatch(agents(), /Second edition/);
});

test('on an unsigned build, an approval here never writes again into a folder whose install call failed after writing it, unread since', async t => {
  const { a, id, first, agents, where } = await partly(t, { landed: true, blind: true });
  const plan = await a.router.call('deploy.plan', { itemId: id, revision: first, targetId: where('agents') }) as { id: string; expectedState: string };
  await a.router.call('deploy.apply', { planId: plan.id, expectState: plan.expectedState, confirm: true });
  a.guide.localChanged();
  const held = await a.refresh();
  assert.match(held.needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.doesNotMatch(agents(), /Second edition/);
});

test('on an unsigned build, a reviewed transfer that stops partway uses up the approval in the folders it wrote', async t => {
  const { a, id, first, agents, where, both } = await partly(t, { reviewed: true });
  const plan = await a.router.call('deploy.plan', { itemId: id, revision: first, targetId: where('agents') }) as { id: string; expectedState: string };
  await a.router.call('deploy.apply', { planId: plan.id, expectState: plan.expectedState, confirm: true });
  await a.choose([], true, { targetIds: both, updates: true });
  const held = await a.refresh();
  assert.match(held.needsReview.find(s => s.itemId === id)?.problem ?? '', /local review/);
  assert.doesNotMatch(agents(), /Second edition/);
});

test('a linked folder that already holds the approved version stays synced after approval, without a review item', async t => {
  const { a } = await pair(t);
  await a.choose([], true);
  a.controls.signed = false;
  const id = a.create('linked-skill');
  // Another installer's folder, linked into the agents' skills folder (a junction on Windows).
  const elsewhere = path.join(a.home, 'installer', 'linked-skill'), link = path.dirname(a.copy('linked-skill'));
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(elsewhere, 'SKILL.md'), a.wb.getRevision(id).content);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(elsewhere, link, 'junction');
  await a.approved(id, 'core');
  const state = await a.refresh();
  assert.ok(a.row(id).copies.some(c => c.linked && c.matchesCurrent));
  assert.deepEqual(state.needsReview.filter(s => s.itemId === id), []);
  assert.equal(deviceStatus(state, a.row(id), state.thisDeviceId).kind, 'current');
});

test('a link to the Agents copy is not a second copy to resolve, and sync never needs to write through it', async t => {
  const { a } = await pair(t);
  await a.choose([], true);
  const id = a.create('layered');
  a.wb.enroll({ name: 'Claude', root: a.home, provider: 'claude', scope: 'personal', profile: 'Local' });
  // Another installer's layout: the copy in the Agents folder, and Claude's folder linking to it (a junction on Windows).
  const real = path.dirname(a.copy('layered')), link = path.join(a.home, '.claude', 'skills', 'layered');
  fs.mkdirSync(real, { recursive: true });
  fs.writeFileSync(path.join(real, 'SKILL.md'), a.wb.getRevision(id).content + '\nA newer upstream line.\n');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(real, link, 'junction');
  await a.sync.refresh();
  const row = a.row(id), agents = row.copies.find(c => c.location === 'agents')!;
  assert.deepEqual(row.copies.map(c => [c.location, c.linked, c.via ?? null]).sort(), [['agents', false, null], ['claude', true, agents.targetId]]);
  // One copy to resolve: the real one. Resolving it resolves what the link shows.
  assert.deepEqual(copyIssues(row).map(i => [i.kind, i.targetId]), [['different', agents.targetId]]);
  assert.deepEqual(destinations(row, row.copies.map(c => c.targetId)).targetIds, [agents.targetId]);
  // Only the exact copy it points to covers it: Claude alone still needs its own place.
  const claude = row.copies.find(c => c.location === 'claude')!.targetId;
  assert.deepEqual(destinations(row, [claude]).targetIds, [claude]);
});

test('a refused setup choice stays listed after other approvals, and offers its own Publish review', async t => {
  const { a } = await pair(t);
  const script = a.wb.create({ title: 'with-script', kind: 'skill', content: skill('with-script', 'Run it.'),
    files: { 'scripts/run.sh': Buffer.from('#!/bin/sh\necho hi\n').toString('base64') } } as Parameters<typeof a.wb.create>[0]);
  approve(a.wb, script.id);
  const plain = a.create('plain-skill');
  const plan = await a.preview([{ itemId: script.id, action: 'core' }, { itemId: plain, action: 'core' }], true);
  const refused = plan.steps.find(s => s.itemId === script.id)!;
  assert.deepEqual([refused.problem, refused.review], ['Review scripts and executable files before publishing it.', 'publish']);
  await a.apply(plan);
  const later = a.create('approved-later');
  await a.approved(later, 'core');
  const state = await a.refresh();
  assert.deepEqual(state.needsReview.map(s => [s.itemId, s.review]), [[script.id, 'publish']]);
  // Once kept local, it leaves the list.
  await a.call('afterApproval', { itemId: script.id, revision: a.wb.getItem(script.id).revision, version: state.version, action: 'local', confirm: true });
  assert.deepEqual((await a.refresh()).needsReview, []);
});

test('setup reads the library a fixed number of times, however many skills it shares', async t => {
  const { a } = await pair(t);
  const ids = Array.from({ length: 8 }, (_, i) => a.create('bulk-' + i));
  const route = a.router.call.bind(a.router);
  let reads = 0;
  a.router.call = ((method: string, args?: unknown) => { if (method === 'cloudLocal.catalog') reads++; return route(method, args); }) as typeof a.router.call;
  const plan = await a.preview(ids.map(itemId => ({ itemId, action: 'core' as const })), true);
  assert.ok(reads <= 2, `preview read the library ${reads} times`);
  reads = 0;
  const state = await a.apply(plan);
  assert.deepEqual(state.outcomes.filter(o => !o.ok), []);
  assert.ok(reads <= 4, `apply read the library ${reads} times`);
  a.router.call = route;
});

test('a shared skill with scripts: an approval asks for its own Publish review, which updates the shared version and settles sync', async t => {
  const { a, cloud } = await pair(t);
  const id = a.wb.create({ title: 'with-script', kind: 'skill', content: skill('with-script', 'Run it.'),
    files: { 'scripts/run.sh': Buffer.from('#!/bin/sh\necho hi\n').toString('base64') } } as Parameters<typeof a.wb.create>[0]).id;
  approve(a.wb, id);
  await a.publish(id);
  await a.choose([], true);
  let state = await a.refresh();
  state = await a.apply(await a.call<GuideBulkPreview>('bulkPreview', { action: 'selected', itemIds: [id], deviceIds: [a.id()], version: state.version }));
  // Approved here and shared: nothing changed locally, so it installs without a second review of its scripts.
  await until(cloud, () => fs.existsSync(a.copy('with-script')), 'the approved skill to install here', 8000);
  assert.deepEqual((await a.refresh()).needsReview, []);
  assert.match(fs.readFileSync(a.copy('with-script'), 'utf8'), /Run it/);

  const update = a.change(id, 'Second edition.');
  state = await a.call('state');
  const input = { itemId: id, revision: update, version: state.version, action: 'publish' as const, confirm: true as const };
  const refused = await a.call('afterApproval', input);
  assert.deepEqual(refused.outcomes.map(o => [o.ok, o.review]), [[false, 'publish']]);
  assert.equal(refused.outcomes[0].detail, 'Review scripts and executable files before publishing it.');
  state = await a.refresh();
  assert.deepEqual(state.needsReview.map(s => [s.itemId, s.review, s.problem]),
    [[id, 'publish', 'Newer here than in Kiln Cloud. Publish it to update the shared version.']]);

  // The Publish review's token publishes through the guide. It is used up, and only stands for what it showed.
  const review = await a.sync.call('cloudSync.publishPreview', { itemId: id }) as { token: string };
  const published = await a.call('afterApproval', { ...input, version: state.version, reviewed: { token: review.token, acknowledgeFindings: false } });
  assert.deepEqual(published.outcomes.filter(o => !o.ok), []);
  assert.deepEqual(published.rules[id], state.rules[id]);
  assert.equal(a.row(id).cloud.current?.revision, update);
  state = await a.refresh();
  assert.deepEqual(state.needsReview, []);
  assert.equal(a.row(id).relation, 'same');
  assert.match(fs.readFileSync(a.copy('with-script'), 'utf8'), /Second edition/);

  // A review is used up. Findings it showed must be acknowledged there.
  const third = a.change(id, 'See /home/ada/notes for more.');
  state = await a.call('state');
  const replayed = await a.call('afterApproval', { ...input, revision: third, version: state.version, reviewed: { token: review.token, acknowledgeFindings: true } });
  assert.deepEqual(replayed.outcomes.map(o => [o.ok, o.detail]), [[false, 'This preview expired. Open it again.']]);
  assert.equal(a.row(id).cloud.current?.revision, update);
  state = await a.call('state');
  const withFindings = await a.sync.call('cloudSync.publishPreview', { itemId: id }) as { token: string; findings: unknown[] };
  assert.equal(withFindings.findings.length, 1);
  const unacknowledged = await a.call('afterApproval', { ...input, revision: third, version: state.version, reviewed: { token: withFindings.token, acknowledgeFindings: false } });
  assert.match(unacknowledged.outcomes[0].detail, /secrets and personal paths/);
  state = await a.call('state');
  const confirm = await a.sync.call('cloudSync.publishPreview', { itemId: id }) as { token: string };
  const acknowledged = await a.call('afterApproval', { ...input, revision: third, version: state.version, reviewed: { token: confirm.token, acknowledgeFindings: true } });
  assert.deepEqual(acknowledged.outcomes.filter(o => !o.ok), []);
  assert.equal(a.row(id).cloud.current?.revision, third);
});

test('an approved edit that only changes how agents may start a shared skill asks for its Publish review too', async t => {
  const { a, cloud } = await pair(t);
  const id = a.create('quiet-start');
  await a.publish(id);
  await a.choose([], true);
  let state = await a.refresh();
  state = await a.apply(await a.call<GuideBulkPreview>('bulkPreview', { action: 'selected', itemIds: [id], deviceIds: [a.id()], version: state.version }));
  await until(cloud, () => fs.existsSync(a.copy('quiet-start')), 'the approved skill to install here', 8000);

  edit(a.wb, id, v => { v.content = v.content.replace('---\n', '---\ndisable-model-invocation: true\n'); });
  approve(a.wb, id);
  const update = a.wb.getItem(id).revision;
  state = await a.call('state');
  const input = { itemId: id, revision: update, version: state.version, action: 'publish' as const, confirm: true as const };
  const refused = await a.call('afterApproval', input);
  assert.deepEqual(refused.outcomes.map(o => [o.ok, o.review, o.detail]),
    [[false, 'publish', 'Review changes to model invocation, permissions or scripts before publishing it.']]);
  assert.notEqual(a.row(id).cloud.current?.revision, update);

  state = await a.call('state');
  const review = await a.sync.call('cloudSync.publishPreview', { itemId: id }) as { token: string };
  const published = await a.call('afterApproval', { ...input, version: state.version, reviewed: { token: review.token, acknowledgeFindings: false } });
  assert.deepEqual(published.outcomes.filter(o => !o.ok), []);
  assert.equal(a.row(id).cloud.current?.revision, update);
});

test('a machine receiving a shared skill with scripts is sent to its review, and approving it there installs it', async t => {
  const { a, b, cloud } = await pair(t);
  const id = a.wb.create({ title: 'with-script', kind: 'skill', content: skill('with-script', 'Run it.'),
    files: { 'scripts/run.sh': Buffer.from('#!/bin/sh\necho hi\n').toString('base64') } } as Parameters<typeof a.wb.create>[0]).id;
  approve(a.wb, id);
  await a.publish(id);
  await a.choose([], true);
  await b.join();
  await b.choose([], true);
  let state = await a.refresh();
  await a.apply(await a.call<GuideBulkPreview>('bulkPreview', { action: 'selected', itemIds: [id], deviceIds: [a.id(), b.id()], version: state.version }));
  await until(cloud, async () => (state = await b.refresh()).needsReview.length > 0, 'the assignment to reach the second machine', 8000,
    () => JSON.stringify([state.rules[id], b.row(id)?.cloud.state, state.outcomes]));
  assert.deepEqual(state.needsReview.map(s => [s.itemId, s.review, s.problem]), [[id, 'incoming', 'Review scripts and executable files individually.']]);
  assert.ok(!fs.existsSync(b.copy('with-script')));
  // Its review shows every file. Approving the exact version there is what the guide waited for.
  const review = await b.sync.call('cloudSync.incomingPreview', { itemId: id }) as { token: string; ready: boolean };
  assert.equal(review.ready, true);
  await b.sync.call('cloudSync.approve', { token: review.token, note: 'Read every file.', waivedChecks: 'Reviewed only.', confirm: true });
  b.guide.cloudChanged();
  await until(cloud, () => fs.existsSync(b.copy('with-script')), 'the reviewed skill to install', 8000);
  assert.deepEqual((await b.refresh()).needsReview, []);
});

type Pair = Awaited<ReturnType<typeof pair>>;
/** Two machines changed the same skills. The second one, `b`, opens each in the Resolve window (`resolve`) and looks at Kiln Cloud's panel and Machines again (`look`). */
async function disagree(t: TestContext, names: string[], { customized = false, signed = true } = {}) {
  const { a, b, cloud } = await pair(t), ids = names.map(name => a.create(name));
  const script = { 'scripts/run.py': Buffer.from('print(1)\n').toString('base64') };
  const setup = await a.choose(ids.map(itemId => ({ itemId, action: 'core' })), true);
  await b.join(); await b.choose([], true);
  await a.call('dispatch', { version: setup.version, confirm: true });
  await until(cloud, () => names.every(name => fs.existsSync(b.copy(name))), 'the first version to install on both');
  b.controls.signed = signed;
  for (const [i, id] of ids.entries()) {
    // Every version but the one to combine also differs in another file, as two versions of a real skill do.
    edit(b.wb, id, v => { v.content = v.content.replace('Read the entire file.', 'Mine. Read the entire file.'); }); approve(b.wb, id);
    if (customized) await b.approved(id, 'customize');
    edit(a.wb, id, v => { v.content += '\nTheirs.\n'; if (names[i] !== 'combine') v.files = script; }); approve(a.wb, id);
    await a.publish(id);
  }
  await a.refresh();
  const conflicts = new CloudConflicts({ sync: b.sync, guide: b.guide, cloud: b.m.service, folder: b.m.folder, library: () => b.wb.canonical, entitlement: () => 'active', rpc: async (method, args) => b.router.call(method, args) });
  t.after(() => conflicts.close());
  const open = (itemId: string) => conflicts.call('cloudConflict.preview', { itemId }) as Promise<ConflictPreview>;
  const look = async (itemId: string) => {
    const guide = await b.refresh(), view = b.sync.view(), rows = new Map(view.rows.map(row => [row.itemId, row])), row = rows.get(itemId)!, activity = cloudActivity(guide, rows);
    assert.equal(guide.problem, '');
    return { row, conflict: guide.conflicts.includes(itemId), listed: activity.conflicts.has(itemId) || activity.held.has(itemId) || activity.updates.has(itemId), toApprove: activity.held.has(itemId) && row.approveIn,
      compare: canCompareSkill(guide, view, row), status: deviceStatus(guide, row, b.id()).label, waiting: guide.needsReview.find(step => step.itemId === itemId), variant: guide.rules[itemId].variants[b.id()],
      setup: guideItems(view.rows, guide).find(item => item.row.itemId === itemId)!.group };
  };
  const save = async (itemId: string, decision: ConflictDecision) => {
    const { token } = await open(itemId);
    return await conflicts.call('cloudConflict.save', { token, decision, confirm: true }) as { itemId: string; revision: string };
  };
  const resolve = async (itemId: string, decision: ConflictDecision) => {
    const before = await look(itemId);
    assert.deepEqual([before.conflict, before.compare, before.status], [true, true, 'Conflict']);
    return save(itemId, decision);
  };
  return { a, b, cloud, ids, open, look, save, resolve };
}
/** Approves Kiln Cloud's version in its own review, as the window that opens after Use this version does. */
async function approveReceived(b: Pair['b'], itemId: string) {
  const review = await b.sync.call('cloudSync.incomingPreview', { itemId }) as { token: string; state: string; blocked: unknown[]; local: { approved: boolean }; files: { path: string; status: string }[] };
  assert.deepEqual([review.state, review.local.approved, review.blocked], ['current', false, []]);
  // Against the version approved here before, not against the draft itself.
  assert.deepEqual(review.files.map(f => [f.path, f.status]), [['SKILL.md', 'changed'], ['scripts/run.py', 'added']]);
  await b.sync.call('cloudSync.approve', { token: review.token, note: 'Read every file.', waivedChecks: 'Reviewed only.', confirm: true });
  return b.approved(itemId, 'receive');
}
const combined: ConflictDecision = { mode: 'merge', metadata: 'local', resolutions: [] };

for (const signed of [true, false]) test(`every choice in the Resolve window settles the skill${signed ? '' : ', also on a build that confirms installs itself'}`, async t => {
  const { a, b, cloud, ids: [take, keep, both, combine], open, look, resolve } = await disagree(t, ['take', 'keep', 'both', 'combine'], { signed });

  await resolve(take, { mode: 'cloud' });
  let now = await look(take);
  assert.deepEqual([now.conflict, now.compare, now.toApprove, now.status, now.waiting?.review, now.setup], [false, false, 'review', 'To approve', 'incoming', 'blocked'], 'only the approval is left');
  assert.match(now.waiting!.problem, /Saved here from Kiln Cloud/);
  assert.doesNotMatch(fs.readFileSync(b.copy('take'), 'utf8'), /Theirs/, 'a draft is not installed');
  const done = await approveReceived(b, take);
  assert.deepEqual(done.outcomes.map(o => [o.itemId, o.ok]), [[take, true]], 'approving it is the one confirmation');
  assert.match(fs.readFileSync(b.copy('take'), 'utf8'), /Theirs/);
  now = await look(take);
  assert.deepEqual([now.listed, now.compare, now.status, now.row.relation], [false, false, 'Synced', 'same']);

  await resolve(keep, { mode: 'local' });
  now = await look(keep);
  assert.deepEqual([now.listed, now.status, now.waiting, now.setup], [false, 'Paused', undefined, 'private']);
  assert.ok(now.compare, 'it can still be compared from the skill’s menu');
  assert.match(b.wb.getRevision(keep).content, /Mine/);
  await b.sync.call('cloudSync.include', { itemId: keep, included: true });
  assert.equal((await look(keep)).conflict, true, 'turning updates back on asks again');

  const { itemId: copy } = await resolve(both, { mode: 'copy' });
  now = await look(both);
  assert.deepEqual([now.listed, now.status], [false, 'Paused']);
  assert.match(b.wb.getRevision(copy).content, /Theirs/); assert.match(b.wb.getRevision(both).content, /Mine/);

  await resolve(combine, combined);
  now = await look(combine);
  assert.deepEqual([now.conflict, now.toApprove, now.status, now.setup], [false, 'library', 'To approve', 'blocked']);
  assert.equal((await open(combine)).comparison.cloud!.changed, 'installed', 'it was made from the Kiln Cloud version');
  approve(b.wb, combine);
  now = await look(combine);
  assert.deepEqual([now.conflict, now.row.relation, now.waiting?.review], [false, 'local-newer', 'publish'], 'approved here, it is simply newer');
  await b.approved(combine, 'publish');
  assert.equal((await look(combine)).listed, false);
  await until(cloud, () => /Mine[^]*Theirs/.test(fs.readFileSync(a.copy('combine'), 'utf8')), 'the combined version to reach the other machine');
});

test('every choice in the Resolve window settles a customized skill, until Kiln Cloud has a newer version', async t => {
  const { a, b, ids: [take, keep, both, combine], look, resolve } = await disagree(t, ['take', 'keep', 'both', 'combine'], { customized: true, signed: false });

  await resolve(take, { mode: 'cloud' });
  let now = await look(take);
  assert.deepEqual([now.conflict, now.toApprove, now.status], [false, 'review', 'To approve']);
  await approveReceived(b, take);
  now = await look(take);
  assert.deepEqual([now.listed, now.status, now.variant], [false, 'Synced', undefined], 'it follows the shared version again');
  assert.match(fs.readFileSync(b.copy('take'), 'utf8'), /Theirs/);

  await resolve(keep, { mode: 'local' });
  now = await look(keep);
  assert.deepEqual([now.listed, now.status, now.variant!.base], [false, 'Customized', now.row.cloud.current!.revision]);
  a.change(keep, 'Even newer.'); await a.publish(keep);
  assert.equal((await look(keep)).conflict, true, 'a newer shared version asks again');

  await resolve(both, { mode: 'copy' });
  now = await look(both);
  assert.deepEqual([now.listed, now.status, now.row.included], [false, 'Customized', true]);

  await resolve(combine, combined);
  assert.equal((await look(combine)).toApprove, 'library');
  approve(b.wb, combine); await b.approved(combine, 'customize');
  now = await look(combine);
  assert.deepEqual([now.listed, now.status], [false, 'Customized']);
});

test('taking Kiln Cloud’s version turns paused updates back on, and one approved outside the Resolve window leaves no customization stuck', async t => {
  const { b, ids: [paused, custom], look, save, resolve } = await disagree(t, ['paused', 'custom'], { customized: true });
  await b.approved(paused, 'receive').then(() => assert.fail('only Kiln Cloud’s own version is confirmed this way'), () => {});
  await b.sync.call('cloudSync.include', { itemId: paused, included: false });
  assert.deepEqual([(await look(paused)).listed, (await look(paused)).compare], [false, true]);
  await save(paused, { mode: 'cloud' });
  const now = await look(paused);
  assert.deepEqual([now.row.included, now.toApprove], [true, 'review']);

  // Approved from Review what's in Kiln Cloud, or by an earlier Kiln: there is nothing left to compare, and it can follow the shared version again.
  await resolve(custom, { mode: 'cloud' });
  approve(b.wb, custom);
  assert.deepEqual([(await look(custom)).listed, (await look(custom)).status], [false, 'Customized']);
  await b.choose([{ itemId: custom, action: 'returnCore' }]);
  assert.deepEqual([(await look(custom)).status, (await look(custom)).variant], ['Synced', undefined]);
  assert.match(fs.readFileSync(b.copy('custom'), 'utf8'), /Theirs/);
});

test('a machine that may only view this one can’t update, install or remove anything here; “ask” waits for review, “change” syncs', async t => {
  const { a, b } = await pair(t);
  const level = (access: MachineAccess) => { b.m.service.setAccess({ deviceId: a.id(), access }); return b.refresh(); };
  const id = a.create('shared-skill'), later = a.create('assigned-later');
  const setup = await a.choose([{ itemId: id, action: 'core' }], true);
  await a.call('dispatch', { version: setup.version, confirm: true });
  await b.join();
  await b.choose([{ itemId: id, action: 'receive' }], true);
  const first = fs.readFileSync(b.copy('shared-skill'), 'utf8');

  // An update and a new assignment, both from the other machine.
  await level('view');
  a.change(id, 'Second edition.');
  await a.approved(id, 'publish');
  const second = a.wb.getRevision(id).content;
  await a.approved(later, 'selected', [a.id(), b.id()]);
  const viewing = await b.refresh();
  assert.deepEqual(viewing.withheld?.map(w => [w.itemId, w.action, w.by]).sort(), [[id, 'receive', a.id()], [later, 'receive', a.id()]].sort());
  assert.deepEqual([viewing.needsReview, viewing.conflicts], [[], []]);
  assert.equal(fs.readFileSync(b.copy('shared-skill'), 'utf8'), first);
  assert.equal(b.row(later).local, null, 'not even added to the library here');
  b.restart();
  assert.equal((await b.refresh()).withheld?.length, 2, 'who assigned it is remembered across a restart');

  const asking = await level('ask');
  assert.deepEqual(asking.withheld, []);
  assert.equal(asking.needsReview.length, 2);
  for (const step of asking.needsReview) assert.match(step.problem, /^Desk changed this\. Review it/);
  // Confirming one here is enough for that one.
  await b.choose([{ itemId: id, action: 'receive' }]);
  assert.equal(fs.readFileSync(b.copy('shared-skill'), 'utf8'), second);

  await level('change');
  await b.refresh();
  assert.ok(fs.existsSync(b.copy('assigned-later')));

  // Unassigning is a change too.
  await level('view');
  const { version } = await a.refresh();
  await a.call('scope', { version, itemId: later, scope: 'selected', deviceIds: [a.id()], confirm: true });
  assert.deepEqual((await b.refresh()).withheld?.map(w => [w.itemId, w.action]), [[later, 'remove']]);
  assert.ok(fs.existsSync(b.copy('assigned-later')));
  await level('change');
  await b.refresh();
  assert.ok(!fs.existsSync(b.copy('assigned-later')));
});

test('a person’s approval isn’t taken for one Kiln made by following another machine, whatever its scope says', async t => {
  const { a } = await pair(t), id = a.create('own-words', false);
  a.wb.approve({ id, revision: a.wb.getItem(id).revision, reviewer: 'Ada', scope: 'Trusted account approval', note: 'Read it.', waivedChecks: 'Read it.' });
  await a.refresh();
  assert.deepEqual([a.row(id).local!.approved, a.row(id).local!.approvedByAccount], [a.wb.getItem(id).revision, false]);
});

test('taking access away between the review and confirming it keeps the reviewed plan, and holds back what comes later', async t => {
  const { a, b } = await pair(t), id = a.create('from-desk');
  const setup = await a.choose([{ itemId: id, action: 'core' }], true);
  await a.call('dispatch', { version: setup.version, confirm: true });
  await b.join();
  const plan = await b.preview([{ itemId: id, action: 'receive' }], true);
  // Setup saves it first, so nothing is reported to that machine or taken from it in between.
  b.m.service.setAccess({ deviceId: a.id(), access: 'none' });
  assert.deepEqual((await b.apply(plan)).outcomes.map(o => o.ok), [true]);
  const first = fs.readFileSync(b.copy('from-desk'), 'utf8');
  a.change(id, 'Second edition.');
  await a.approved(id, 'publish');
  assert.deepEqual((await b.refresh()).withheld?.map(w => [w.itemId, w.by]), [[id, a.id()]]);
  assert.equal(fs.readFileSync(b.copy('from-desk'), 'utf8'), first);
});

test('taking away “change” while an update is being prepared stops it before anything is written here', async t => {
  const { a, b, cloud } = await pair(t);
  const id = a.create('taken-away');
  const setup = await a.choose([{ itemId: id, action: 'core' }], true);
  await a.call('dispatch', { version: setup.version, confirm: true });
  await b.join();
  await b.choose([{ itemId: id, action: 'receive' }], true);
  const first = fs.readFileSync(b.copy('taken-away'), 'utf8'), writes = b.writes.length;
  // The person lowers the other machine's access while the destinations are checked, just before writing.
  let lowered = false;
  b.controls.before = async method => {
    if (method === 'cloudLocal.catalog' && !lowered && b.row(id).cloud.current?.revision === next) { lowered = true; b.m.service.setAccess({ deviceId: a.id(), access: 'view' }); }
  };
  const next = a.change(id, 'Second edition.');
  await a.approved(id, 'publish');
  await until(cloud, async () => { await b.refresh(); return lowered; }, 'the update to be prepared', 8000);
  await until(cloud, async () => Boolean((await b.refresh()).withheld?.some(w => w.itemId === id)), 'the update to be held back', 8000);
  assert.equal(fs.readFileSync(b.copy('taken-away'), 'utf8'), first);
  assert.equal(b.writes.length, writes);
  assert.deepEqual((await b.refresh()).needsReview, []);
});

test('a version Kiln approved for its publisher stays the publisher’s until it is written, unless the person approves it too', async t => {
  const { a, b, cloud } = await pair(t);
  const id = a.create('half-way');
  const setup = await a.choose([{ itemId: id, action: 'core' }], true);
  await a.call('dispatch', { version: setup.version, confirm: true });
  await b.join();
  await b.choose([{ itemId: id, action: 'receive' }], true);
  const first = fs.readFileSync(b.copy('half-way'), 'utf8');
  // Access is lowered between the two steps of an update: approving the version here, and writing it.
  let lowered = false;
  b.controls.before = async method => { if (method === 'cloudLocal.previewInstall' && !lowered) { lowered = true; b.m.service.setAccess({ deviceId: a.id(), access: 'view' }); } };
  const next = a.change(id, 'Second edition.');
  await a.approved(id, 'publish');
  await until(cloud, async () => { await b.refresh(); return lowered; }, 'the update to be approved here', 8000);
  await until(cloud, async () => Boolean((await b.refresh()).withheld?.some(w => w.itemId === id && w.by === a.id())), 'the rest to be held back', 8000);
  assert.deepEqual([b.row(id).local!.approved, b.row(id).local!.approvedByAccount], [next, true]);
  for (let i = 0; i < 3; i++) await b.refresh();
  assert.equal(fs.readFileSync(b.copy('half-way'), 'utf8'), first);
  // The person allows it again: the same update goes on from there.
  b.m.service.setAccess({ deviceId: a.id(), access: 'change' });
  await until(cloud, async () => { await b.refresh(); return /Second edition/.test(fs.readFileSync(b.copy('half-way'), 'utf8')); }, 'the update', 8000);
  // In place now, so lowering the access again doesn't take the version away from this machine.
  b.m.service.setAccess({ deviceId: a.id(), access: 'view' });
  assert.deepEqual((await b.refresh()).withheld, []);
});

test('what this machine does itself needs no access, and a version the other one published stays out of reach of “view” after its turn', async t => {
  const { a, b } = await pair(t);
  a.m.service.setAccess({ deviceId: b.id(), access: 'none' });
  const id = a.create('own-skill');
  await a.choose([{ itemId: id, action: 'core' }], true);
  assert.ok(fs.existsSync(a.copy('own-skill')));
  a.change(id, 'My own second edition.');
  const state = await a.approved(id, 'publish');
  assert.deepEqual([state.withheld, state.needsReview], [[], []]);
  await a.refresh();
  assert.match(fs.readFileSync(a.copy('own-skill'), 'utf8'), /My own second edition/);
  await a.call('dispatch', { version: (await a.refresh()).version, confirm: true });
  await b.join();
  await b.choose([{ itemId: id, action: 'receive' }], true);
  // The other machine publishes over it, then this one publishes again: only the version in between is its.
  b.change(id, 'From the laptop.');
  await b.approved(id, 'publish');
  const held = await a.refresh();
  assert.deepEqual(held.withheld?.map(w => w.by), [b.id()]);
  assert.match(fs.readFileSync(a.copy('own-skill'), 'utf8'), /My own second edition/);
});

for (const open of [true, false]) test(`changes by a machine that may only view this one don’t go through once it has left, read before or after that (${open ? 'read before' : 'read after'})`, async t => {
  const { a: guest, b: own, cloud } = await pair(t);
  const id = own.create('kept-here');
  const setup = await own.choose([{ itemId: id, action: 'core' }], true);
  await own.call('dispatch', { version: setup.version, confirm: true });
  await guest.join();
  await guest.choose([{ itemId: id, action: 'receive' }], true);
  const [guestId, ownId] = [guest.id(), own.id()];
  own.m.service.setAccess({ deviceId: guestId, access: 'view' });
  await own.refresh();
  // While Kiln is closed here, the other machine unassigns the skill here in two versions, so the first one is never read.
  own.guide.close();
  for (const deviceIds of [[guestId, ownId], [guestId]]) {
    const { version } = await guest.refresh();
    await guest.call('scope', { version, itemId: id, scope: 'selected', deviceIds, confirm: true });
  }
  if (open) {
    own.restart();
    assert.equal((await own.refresh()).needsReview.length, 1, 'nobody can be named, and the machine that may not change this one is still linked');
  }
  guest.guide.close();
  await revoke(cloud.t, 'user_ada', guestId);
  await until(cloud, () => { const s = own.m.service.state(); return s.status === 'connected' && s.ready && !s.machines.some(m => m.id === guestId); }, 'it to leave', 8000);
  if (!open) own.restart();
  for (let i = 0; i < 5; i++) { await cloud.settle(3); await own.refresh(); }
  const state = await own.refresh();
  assert.deepEqual(state.needsReview.map(s => [s.itemId, s.action]), [[id, 'remove']]);
  assert.match(state.needsReview[0].problem, /Another machine changed this/);
  assert.ok(fs.existsSync(own.copy('kept-here')), 'nothing is removed without the person');
  // Keeping that record apart from the sync choices lets an older Kiln read those.
  const files = fs.readdirSync(own.m.folder), guide = files.find(f => f.startsWith('guide-'))!;
  assert.ok(files.some(f => f.startsWith('authors-')));
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(own.m.folder, guide), 'utf8'))).sort(), ['managed', 'mappings', 'privateIds', 'settings', 'setup']);
});

test('a change nobody can be named for counts as every linked machine’s: attribution follows one version at a time', () => {
  const rule = (included: string[]) => ({ scope: 'selected' as const, included, excluded: [], pending: false, variants: {} });
  const all = { keyGeneration: 1, open: true };
  const one = attribute(undefined, { version: 4, by: 'desk', rules: { x: rule(['me']) } }, 'me', all);
  assert.deepEqual(one.rules.x, { effect: 'assigned', by: null }, 'assigned before this machine kept track');
  const two = attribute(one, { version: 5, by: 'laptop', rules: { x: rule(['me', 'desk']), y: rule(['me']) } }, 'me', all);
  assert.deepEqual([two.rules.x.by, two.rules.y.by], [null, 'laptop'], 'a change for another machine isn’t one here');
  const skipped = { version: 7, by: 'desk', rules: { x: rule([]), y: rule(['me']) } };
  const three = attribute(two, skipped, 'me', all);
  assert.deepEqual([three.rules.x, three.rules.y.by], [{ effect: 'not', by: null }, 'laptop'], 'version 6 was never read');
  assert.equal(attribute(three, { version: 7, by: 'desk', rules: {} }, 'me', all), three);

  // Anyone linked meanwhile may have made it. One that may not change this machine, or that left, means the person decides.
  for (const linked of [{ ...all, open: false }, { ...all, keyGeneration: 2 }]) {
    const doubted = attribute(two, skipped, 'me', linked);
    assert.equal(doubted.rules.x.ask, true);
    assert.equal(attribute(doubted, { ...skipped, version: 8 }, 'me', all).rules.x.ask, true, 'remembered until it changes again');
    assert.equal(attribute(two, { ...skipped, version: 6 }, 'me', linked).rules.x.ask, undefined, 'its author is known');
  }
  assert.equal(attribute(undefined, skipped, 'me', { ...all, lost: true }).rules.x.ask, true, 'a damaged record');
  // Read again after a machine left, and unchanged: from then on only the ones still linked count.
  const later = attribute(three, skipped, 'me', { ...all, keyGeneration: 2 });
  assert.equal(attribute(later, { ...skipped, version: 9, rules: { x: rule(['me']) } }, 'me', { ...all, keyGeneration: 2 }).rules.x.ask, undefined);
});

for (const signed of [true, false]) test(`approving a skill another machine assigned here, in its own review, installs it whatever that machine may do${signed ? '' : ', also on a build that confirms installs itself'}`, async t => {
  const { a, b } = await pair(t);
  b.controls.signed = signed;
  const seed = a.create('shared-first'), viewed = a.create('from-a-viewer'), asked = a.create('from-an-asker');
  const setup = await a.choose([{ itemId: seed, action: 'core' }], true);
  await a.call('dispatch', { version: setup.version, confirm: true });
  await b.join(); await b.choose([], true);
  for (const [itemId, access] of [[viewed, 'view'], [asked, 'ask']] as const) {
    b.m.service.setAccess({ deviceId: a.id(), access });
    await a.refresh();
    await a.approved(itemId, 'selected', [a.id(), b.id()]);
    const before = await b.refresh();
    assert.equal(before.withheld?.some(w => w.itemId === itemId) || before.needsReview.some(s => s.itemId === itemId), true, `${access}: waits for the person`);
    // The person opens Kiln Cloud's version, reads it and approves it here.
    const review = await b.sync.call('cloudSync.incomingPreview', { itemId }) as { token: string; blocked: unknown[] };
    assert.deepEqual(review.blocked, []);
    await b.sync.call('cloudSync.approve', { token: review.token, note: 'Read it.', waivedChecks: 'Reviewed only.', confirm: true });
    const receive = async (installHere?: true) => b.call('afterApproval', { itemId, revision: b.wb.getItem(itemId).revision, version: (await b.call('state')).version, action: 'receive', ...(installHere ? { installHere } : {}), confirm: true });
    // Approved the way Library does, whose dialog doesn't say it installs: that machine's access still applies.
    const library = await receive();
    assert.equal(library.withheld?.some(w => w.itemId === itemId) || library.needsReview.some(s => s.itemId === itemId), true, `${access}: Library leaves it waiting`);
    assert.equal(fs.existsSync(b.copy(a.wb.getItem(itemId).title)), false);
    // Approved in the version's own review, which says that installs it: that is the person's choice.
    const done = await receive(true);
    assert.deepEqual([done.withheld?.some(w => w.itemId === itemId), done.needsReview.some(s => s.itemId === itemId)], [false, false], `${access}: nothing left to confirm`);
    assert.ok(fs.existsSync(b.copy(a.wb.getItem(itemId).title)), `${access}: installed`);
  }
  // What it changes next is that machine's again.
  b.m.service.setAccess({ deviceId: a.id(), access: 'view' });
  a.change(viewed, 'Second edition.');
  await a.approved(viewed, 'publish');
  const later = await b.refresh();
  assert.deepEqual(later.withheld?.map(w => [w.itemId, w.action]), [[viewed, 'receive']]);
  assert.doesNotMatch(fs.readFileSync(b.copy('from-a-viewer'), 'utf8'), /Second edition/);
});

test('an edit approved here on top of the Kiln Cloud version is newer here, not a conflict, and publishing it settles it', async t => {
  const { a, b, cloud } = await pair(t), id = a.create('ahead');
  const setup = await a.choose([{ itemId: id, action: 'core' }], true);
  await b.join(); await b.choose([], true);
  await a.call('dispatch', { version: setup.version, confirm: true });
  await until(cloud, () => fs.existsSync(b.copy('ahead')), 'the first version to install on both');
  const shared = b.row(id).cloud.current!.revision;
  // This machine edits the version it has from Kiln Cloud and approves the edit. Nothing changed in Kiln Cloud since.
  edit(b.wb, id, v => { v.content = v.content.replace('Read the entire file.', 'Mine. Read the entire file.'); }); approve(b.wb, id);
  assert.equal(b.wb.getRevision(id).parent, shared);
  const guide = await b.refresh(), view = b.sync.view(), row = b.row(id), rows = new Map(view.rows.map(r => [r.itemId, r]));
  assert.deepEqual([row.relation, guide.conflicts.includes(id), cloudActivity(guide, rows).conflicts.has(id), canCompareSkill(guide, view, row)],
    ['local-newer', false, false, false], 'it was made from the shared version, so it is simply newer here');
  assert.deepEqual(guide.needsReview.map(s => [s.itemId, s.review]), [[id, 'publish']]);
  await b.approved(id, 'publish');
  assert.equal(b.row(id).relation, 'same');
  await until(cloud, () => /Mine/.test(fs.readFileSync(a.copy('ahead'), 'utf8')), 'the edit to reach the other machine');
});

test('a draft of the same skill never approved here holds no folder name: the approved one publishes and installs, and an approved one still waits', async t => {
  const { a, b, cloud } = await pair(t);
  await a.choose([], true);
  const id = a.create('shared-skill');
  // An older import of the same skill, never approved: Kiln can't install it, so it doesn't hold the folder.
  a.create('shared-skill', false);
  const pending = await a.approved(id, 'core');
  assert.equal(a.row(id).cloud.state, 'current');
  await b.join();
  const draft = b.create('shared-skill', false);
  await b.choose([], true);
  await a.call('dispatch', { version: pending.version, confirm: true });
  b.guide.cloudChanged();
  await until(cloud, () => fs.existsSync(b.copy('shared-skill')), 'the second machine to install it', 8000);
  // Approved here, the other skill could be installed under that name too: the two need sorting out first.
  approve(b.wb, draft);
  a.change(id, 'Read it twice.');
  await a.approved(id, 'publish');
  let state = await b.refresh();
  await until(cloud, async () => (state = await b.refresh()).needsReview.length > 0, 'the update to wait on the second machine', 8000);
  assert.deepEqual(state.needsReview.map(s => [s.itemId, s.problem]),
    [[id, 'Another approved skill here uses this folder name. Consolidate them in Library, or rename one.']]);
  assert.doesNotMatch(fs.readFileSync(b.copy('shared-skill'), 'utf8'), /Read it twice/);
});
