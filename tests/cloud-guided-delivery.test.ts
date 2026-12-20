import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CloudSkillDelivery } from '../apps/desktop/src/CloudSkillDelivery';
import { GuidedSync } from '../packages/cloud/guided';
import type { GuidePreview, GuideState } from '../packages/cloud/guided-contract';
import { guidedDelivery } from '../packages/cloud/guided-delivery';
import { initialGuide } from '../packages/cloud/guided-policy';
import type { InventoryPayload } from '../packages/cloud/schemas';
import { releaseItemKey, releaseLibraryId } from '../packages/protocol/releases';
import { backend } from './cloud-fixture';
import { LIBRARY, digest, selfId, until, uuid } from './cloud-machines';
import { agentsCopy, approve, desk, skill, type Desk } from './cloud-sync-desk';
import { TestCloud } from './cloud-transport';
import { desk as peer, guideState, mini, rule, self, skill as uiSkill } from './guide-ui-fixture';

const accountId = 'testaccount', itemId = uuid(1), rendered = digest('b');
const key = releaseItemKey(accountId, LIBRARY, itemId);
const render = (guide: GuideState, row: ReturnType<typeof uiSkill>) => renderToStaticMarkup(createElement(CloudSkillDelivery, { guide, row }));

function fixture() {
  const now = Date.now(), row = uiSkill(itemId, 'Review', 'cloud'), guide = guideState();
  row.itemKey = key;
  row.cloud.current!.rendered = rendered;
  guide.rules = { [itemId]: rule() };
  const view = { rows: [row], status: 'ready' as const, error: '', library: { identity: LIBRARY, adoptable: [], unavailable: 0 } };
  const live = { device: self, distribution: guide, local: initialGuide(), libraryId: releaseLibraryId(accountId, LIBRARY) };
  const inventory: InventoryPayload = {
    schemaVersion: 2, library: LIBRARY, reportedAt: now, complete: false, locations: ['agents', 'claude'],
    skills: [{ item: key, name: 'review', title: 'Private label', approved: rendered, copies: [{ location: 'agents', state: 'installed', digest: rendered }] }],
  };
  const held = { inventory, stale: false, generation: 1 };
  const ownerSession = () => ({ accountId });
  const source = { ownerSession, machineInventory: (id: string) => id === peer ? held : null };
  const read = () => guidedDelivery(source, view, live, guide.devices, now);
  return { row, view, guide, live, inventory, held, read, ownerSession, now };
}

test('only fresh guided reports for this exact account, library, skill and verified release count', () => {
  const { row, view, guide, live, inventory, held, read, ownerSession, now } = fixture();
  assert.deepEqual(guidedDelivery({ ownerSession }, view, live, guide.devices, now), {});
  assert.deepEqual(read(), { [itemId]: { seq: row.cloud.seq, devices: { [peer]: 'current' } } });
  held.stale = true;
  assert.deepEqual(read(), {});
  held.stale = false;
  inventory.reportedAt -= 7 * 24 * 3_600_000 + 1;
  assert.deepEqual(read(), {});
  inventory.reportedAt = now;
  inventory.library = 'd'.repeat(32);
  assert.deepEqual(read(), {});
  inventory.library = LIBRARY;
  for (const item of [null, itemId, releaseItemKey('otheraccount', LIBRARY, itemId), releaseItemKey(accountId, LIBRARY, uuid(2))]) {
    inventory.skills[0].item = item;
    assert.deepEqual(read(), {});
  }
  inventory.skills[0].item = key;
  row.cloud.state = 'conflict';
  assert.deepEqual(read(), {});
  row.cloud.state = 'current';
  live.local.privateIds[itemId] = true;
  assert.deepEqual(read(), {});
  delete live.local.privateIds[itemId];
  live.libraryId = releaseLibraryId('otheraccount', LIBRARY);
  assert.deepEqual(read(), {});
});

test('approval and every reported copy must match, including copies listed separately after a rename', () => {
  const { inventory, read, guide } = fixture();
  const first = inventory.skills[0], copy = first.copies[0];
  const status = () => read()[itemId]?.devices[peer];
  first.approved = digest('a');
  assert.equal(status(), 'different');
  first.approved = rendered;
  first.copies.push({ ...copy, location: 'claude', digest: digest('c') });
  assert.equal(status(), 'different');
  first.copies[1].digest = rendered;
  assert.equal(status(), 'current');
  first.copies[1].state = 'changed';
  assert.equal(status(), 'attention');
  inventory.skills.push({ ...first, name: 'renamed', copies: [copy] });
  assert.equal(status(), 'attention');
  inventory.skills.reverse();
  assert.equal(status(), 'attention');
  guide.rules[itemId].excluded = [peer];
  assert.deepEqual(read(), {});
  guide.rules[itemId] = rule({ variants: { [peer]: { revision: digest('c'), base: digest('b') } } });
  assert.deepEqual(read(), {});
  guide.rules[itemId] = rule({ scope: 'removed' });
  assert.deepEqual(read(), {});
});

test('saved assignments stay pending without evidence and exceptions never imply a successful removal', () => {
  const { guide, row, read } = fixture();
  const html = () => render(guide, row);
  guide.devices.find(d => d.id === mini)!.online = true;
  guide.rules[itemId].pending = true;
  assert.match(html(), /Desktop.*Pending · Waiting for Sync all machines/);
  guide.rules[itemId].pending = false;
  assert.match(html(), /Desktop.*Pending · Offline.*Mac mini.*Pending · Waiting for a report/);
  guide.reports = read();
  assert.match(html(), /Desktop.*Reported copies match.*Mac mini.*Pending/);
  row.cloud.seq++;
  assert.doesNotMatch(html(), /Reported copies match/);
  guide.rules[itemId] = rule({ scope: 'selected', included: [mini] });
  assert.match(html(), /Desktop.*Not assigned.*Mac mini.*Pending/);
  guide.rules[itemId] = rule({ excluded: [peer], variants: { [mini]: { base: 'old', revision: 'custom' } } });
  assert.match(html(), /Desktop.*Excluded from Core.*Mac mini.*Customized/);
  assert.doesNotMatch(html(), /Pending/);
  guide.rules[itemId].scope = 'removed';
  assert.match(html(), /Local removal unconfirmed/);
  guide.localOnly.push(itemId);
  assert.equal(html(), '');
});

test('dispatch, local confirmation and encrypted copy reports are distinct on the originating desktop', async t => {
  const db = backend(), cloud = new TestCloud(db);
  function guided(d: Desk) {
    const { sync, m, wb } = d;
    Object.defineProperty(m, 'local', { get: () => d.router.call('cloudLocal.inventory', {}) });
    const guide = new GuidedSync({
      sync, cloud: m.service, folder: m.folder, library: () => wb.canonical, entitlement: () => 'active', writeTrust: () => false,
      rpc: async (method, args) => d.router.call(method, args), report: ids => m.service.reportGuided(ids, ids?.length ? sync.libraryId() : null),
    });
    t.after(() => { guide.close(); d.close(); });
    const call = <T = GuideState>(action: string, input = {}) => guide.call('cloudGuide.' + action, input) as Promise<T>;
    return { ...d, call };
  }
  const a = guided(await desk(() => {}, db, cloud)), b = guided(await desk(() => {}, db, cloud, a.m));
  b.m.service.setAccess({ deviceId: selfId(a.m), access: 'change' });
  const name = 'delivery-review', id = a.wb.create({ title: name, kind: 'skill', content: skill(name, 'Review the whole change.') }).id;
  approve(a.wb, id);
  const before = await a.call('state');
  const pending = await a.call('afterApproval', { itemId: id, revision: a.wb.getItem(id).revision, version: before.version, action: 'core', confirm: true });
  assert.match(render(pending, a.row(id)), /Waiting for Sync all machines/);
  await b.sync.refresh();
  await b.sync.call('cloudSync.adopt', { library: b.view().library.adoptable[0].library, confirm: true });
  async function confirm(setup: boolean) {
    const state = await b.call('refresh');
    if (!setup) assert.match(state.needsReview[0]?.problem, /local review/);
    const preview = await b.call<GuidePreview>('preview', { version: state.version, setup, choices: setup ? [] : [{ itemId: id, action: 'receive' }],
      settings: { ...state.settings, targetIds: b.view().targets.map(t => t.targetId) } });
    const result = await b.call('apply', { token: preview.token, confirm: true });
    assert.deepEqual(result.outcomes.filter(o => !o.ok), []);
  }
  await confirm(true);
  await b.m.transport()!.setOnline(false);
  const sent = await a.call('dispatch', { version: pending.version, confirm: true });
  assert.deepEqual(sent.pending, []);
  assert.match(render(sent, a.row(id)), /Pending/);
  await b.m.transport()!.setOnline(true);
  await b.call('refresh');
  assert.match(render(await a.call('state'), a.row(id)), /Pending · Waiting for a report/);
  await confirm(false);
  const machine = selfId(b.m);
  const status = async () => (await a.call('state')).reports?.[id]?.devices[machine];
  await until(cloud, async () => await status() === 'current', 'encrypted guided inventory to confirm current copies');
  assert.deepEqual((await a.call('state')).reports, {
    [id]: { seq: a.row(id).cloud.seq, devices: { [machine]: 'current' }, revisions: { [machine]: [a.wb.getItem(id).revision] } },
  });
  fs.appendFileSync(path.join(agentsCopy(b.home, name), 'SKILL.md'), '\nA local edit.\n');
  b.m.service.localChanged();
  await until(cloud, async () => await status() === 'attention', 'encrypted guided inventory to flag a local edit');
  assert.match(render(await a.call('state'), a.row(id)), /Needs attention/);
});
