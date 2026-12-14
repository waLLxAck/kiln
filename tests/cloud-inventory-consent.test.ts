import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildInventory, compareInventories, sharedUnder } from '../packages/fleet/cloud-compare';
import type { LocalInventory } from '../packages/cloud/schemas';
import type { FactSource } from '../packages/cloud/remote-inventory';
import { releaseItemKey, releaseLibraryId } from '../packages/protocol/releases';
import { backend, everything } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { add, admit, connected, deskLocal, digest, extraCopy, holdReads, laptopLocal, machine, selfId, settingsFile, share, status, until, uuid } from './cloud-machines';

const original = deskLocal().copies[0];
const other = { ...extraCopy(), name: 'review', title: 'Private review', location: 'claude' as const };
const catalog = ({ item, name, title, approved }: typeof original) => ({ item, name, title, approved });
const both = (): LocalInventory => ({ ...deskLocal(), copies: [original, other], skills: [catalog(other), catalog(original)] });
const pick = ({ key }: { key: string }) => ({ key });
const stale = { code: 'PREVIEW_STALE' };

test('the report filters local IDs before redaction, and an excluded namesake cannot mask a selected item', () => {
  const local = both();
  const selected = { locations: local.locations, items: new Set([original.item]) };
  assert.equal(sharedUnder(selected, original), true);
  assert.equal(sharedUnder(selected, other), false);
  assert.equal(sharedUnder(selected, original.name), false);
  const named = buildInventory(local, { locations: local.locations, skills: ['REVIEW'], excluded: [], later: false }, 1);
  assert.deepEqual(named.skills, [], 'a one-off ambiguous name cannot select either item');
  for (const library of [local.library, null]) {
    const inventory = buildInventory({ ...local, library }, selected, 1);
    assert.equal(inventory.complete, false);
    assert.deepEqual(inventory.skills.map(s => [s.item, s.title, s.copies.map(c => c.location)]), [[library ? original.item : null, original.title, ['agents']]]);
    const laptop = buildInventory(local, { locations: local.locations, items: new Set([other.item]) }, 1);
    const { rows } = compareInventories([{ id: 'desk', inventory, excluded: [other] }, { id: 'laptop', inventory: laptop }], { ...local, library });
    assert.equal(rows.find(r => r.cells.desk.copies.length)?.title, original.title);
    assert.equal(rows.find(r => r.cells.desk.copies.length)?.inLibrary, true);
    if (library) assert.equal(rows.find(r => r.title === other.title)?.cells.desk.state, 'excluded');
  }
  const renamed = buildInventory({ ...local, copies: [{ ...other, name: 'another-name' }] }, { locations: local.locations, items: new Set([other.item]) }, 1);
  const own = buildInventory(local, selected, 1);
  const view = compareInventories([{ id: 'desk', inventory: own, excluded: [other] }, { id: 'laptop', inventory: renamed }], local);
  assert.equal(view.rows.find(r => r.name === 'another-name')!.cells.desk.state, 'excluded', 'an exclusion follows the same item across a rename');
});

async function pair(t: TestContext, local: LocalInventory, facts?: FactSource[]) {
  const db = backend(), cloud = new TestCloud(db);
  const desk = machine(cloud, local, { requestFacts: () => facts ?? null }), laptop = machine(cloud, laptopLocal());
  t.after(async () => {
    for (const m of [desk, laptop]) { await m.service.close(); fs.rmSync(m.folder, { recursive: true, force: true }); }
  });
  await add(cloud, db, desk, 'Desk', 'user_report');
  await add(cloud, db, laptop, 'Laptop', 'user_report');
  await admit(cloud, desk, laptop);
  const id = selfId(desk);
  const report = () => laptop.service.machineInventory(id);
  const received = async (after = 0) => {
    await until(cloud, () => (report()?.generation ?? 0) > after && !report()?.stale, 'a new decrypted report');
    return report()!;
  };
  return { db, cloud, desk, laptop, id, report, received };
}

test('guided setup replaces manual sharing with exact approved items and never grants remote install facts', async t => {
  const local = both();
  const draft = { ...other, item: uuid(9), name: 'private-draft', approved: null };
  const unmanaged = { ...original, name: 'external-folder', state: 'external' as const };
  local.copies.push(draft, unmanaged, deskLocal().copies[3]);
  local.skills.push(catalog(draft), deskLocal().skills[2]);
  const facts: FactSource[] = local.skills.map(s => ({ item: s.item, wanted: ['agents'], owned: ['agents'], removed: [], revision: s.approved }));
  const { desk, laptop, received, cloud, db, id } = await pair(t, local, facts);
  await share(desk, { locations: local.locations, later: true });
  const manual = await received(), offer = await desk.service.preview();
  assert.ok(manual.inventory.requests);
  desk.service.reportGuided([original.item, draft.item]);
  await assert.rejects(desk.service.share({ enabled: true, locations: local.locations, later: true, token: offer.token }), { code: 'CLOUD_STATE' });
  await assert.rejects(desk.service.preview(), { code: 'CLOUD_STATE' });
  const guided = await received(manual.generation);
  const key = releaseItemKey(desk.service.ownerSession()!.accountId, local.library!, original.item);
  assert.deepEqual(guided.inventory.skills.map(s => [s.item, s.name, s.title, s.copies.map(c => c.location)]), [[key, original.name, original.title, ['agents']]]);
  assert.equal(guided.inventory.complete, false);
  assert.equal(guided.inventory.requests, undefined);
  const row = connected(laptop).comparison.rows.find(r => r.cells[id].copies.length)!;
  assert.equal(row.joinedBy, 'identity');
  assert.equal(row.inLibrary, true);
  assert.equal(row.collision, false);
  const saved = fs.readFileSync(settingsFile(desk.folder), 'utf8');
  for (const value of [original.item, draft.item, draft.name, other.item, other.title, unmanaged.name, 'private-notes', local.scope]) {
    assert.equal(JSON.stringify(guided.inventory).includes(value), false, value);
    assert.equal(saved.includes(value), false, value);
  }
  assert.equal(JSON.parse(saved).sharing.enabled, false, 'older clients cannot load the managed selection as a manual opt-in');
  assert.equal(JSON.stringify(await everything(db)).includes(key), false);
  assert.equal(connected(desk).sharing.guided, true);
  const begins = () => cloud.calls.filter(c => c.name === 'inventories:begin').length, before = begins();
  desk.service.reportGuided([draft.item, original.item, original.item]);
  desk.service.localChanged(); await cloud.settle(8);
  assert.equal(begins(), before, 'identical reports and local reads do not restart uploads');
  desk.local.copies.push({ ...original, location: 'codex' }); desk.local.locations.push('codex');
  desk.service.localChanged();
  const installed = await received(guided.generation);
  assert.deepEqual(installed.inventory.skills[0].copies.map(c => c.location), ['agents', 'codex']);
  desk.local.copies = [other]; desk.service.localChanged();
  assert.deepEqual((await received(installed.generation)).inventory.skills, [], 'removing the managed copy never selects its namesake');
});

test('guided changes, opt-outs and cleared reports survive disconnection without reviving legacy consent', async t => {
  const { desk, cloud, report, received } = await pair(t, both());
  desk.service.reportGuided([original.item]);
  const first = await received();
  const transport = desk.transport()!;
  await transport.setOnline(false);
  desk.service.reportGuided([other.item]);
  await cloud.settle();
  assert.equal(report()?.generation, first.generation);
  assert.equal(connected(desk).sharing.removalPending, true);
  await transport.setOnline(true);
  const changed = await received(first.generation);
  assert.deepEqual(changed.inventory.skills.map(s => s.title), [other.title]);
  await transport.setOnline(false);
  desk.service.reportGuided([]);
  assert.equal(connected(desk).sharing.guided, true);
  assert.equal(connected(desk).sharing.enabled, false);
  await transport.setOnline(true);
  await until(cloud, () => !report() && !connected(desk).sharing.removalPending, 'obsolete inventory withdrawn');
  await assert.rejects(desk.service.preview(), { code: 'CLOUD_STATE' });
  desk.service.reportGuided(null);
  assert.equal(connected(desk).sharing.guided, undefined);
  assert.equal(connected(desk).sharing.enabled, false);
  await share(desk, { locations: ['agents'], skills: [original.name] });
  assert.deepEqual((await received()).inventory.skills.map(s => s.item), [original.item]);
  desk.service.reportGuided(null);
  assert.equal(connected(desk).sharing.enabled, true, 'a guide reset with no setup never changes manual consent');
});

test('delayed guided reports cannot cross library changes, damaged settings or sign-out', async t => {
  const { desk, cloud, report, received } = await pair(t, both());
  desk.service.reportGuided([original.item]);
  await received();
  const starts = () => cloud.calls.filter(c => c.name === 'inventories:begin').length;
  const release = holdReads(desk), before = starts();
  desk.service.reportGuided([other.item]);
  await until(cloud, () => desk.reading > 0, 'pending inventory read');
  desk.service.libraryChanging();
  desk.local = { ...both(), scope: digest('5'), library: '7'.repeat(32) };
  desk.service.reportGuided([original.item, other.item]);
  desk.service.libraryChanged(); release();
  await until(cloud, () => !report(), 'withdrawal after switching');
  assert.equal(starts(), before);
  assert.equal(connected(desk).sharing.enabled, false);
  desk.service.reportGuided([other.item]);
  await received();
  const again = desk.restart(); t.after(() => again.service.close());
  const file = settingsFile(desk.folder), data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.sharing = { ...data.sharing, enabled: true, later: true, scope: desk.local.scope, library: desk.local.library, locations: desk.local.locations };
  fs.writeFileSync(file, JSON.stringify(data));
  const prior = starts();
  again.service.start();
  await until(cloud, () => status(again) === 'connected' && connected(again).ready && !report(), 'withdrawal without a validated guide selection');
  assert.equal(starts(), prior);
  const resume = holdReads(again);
  again.service.reportGuided([other.item]);
  await until(cloud, () => again.reading > 0, 'an upload waiting for the worker');
  await again.service.signOut();
  again.service.reportGuided([other.item]); resume(); await cloud.settle();
  assert.equal(starts(), prior);
  assert.equal(fs.existsSync(file), false);
});

test('a guided selection follows the reviewed library identity even if the first inventory read returns another library', async t => {
  const { desk, cloud, report } = await pair(t, both());
  const expected = releaseLibraryId(desk.service.ownerSession()!.accountId, desk.local.library!);
  const release = holdReads(desk);
  desk.service.reportGuided([original.item], expected);
  await until(cloud, () => desk.reading > 0, 'first read of the guided inventory');
  desk.local = { ...both(), library: '8'.repeat(32) };
  release(); await desk.service.refresh(); await cloud.settle();
  assert.equal(connected(desk).sharing.status, 'paused');
  assert.equal(report(), null);
  assert.equal(cloud.calls.some(c => c.name === 'inventories:begin'), false);
});

test('a new guided exclusion stops an in-flight upload and withdrawal never waits for a local folder read', async t => {
  const { desk, cloud, report, received } = await pair(t, both());
  desk.service.reportGuided([original.item]);
  await received(); await cloud.settle();
  const completed = () => cloud.calls.filter(c => c.name === 'inventories:complete').length, before = completed();
  let releaseChunk: (() => void) | undefined;
  cloud.gate = async name => {
    if (name === 'inventories:put') await new Promise<void>(resolve => { releaseChunk = resolve; });
  };
  desk.service.reportGuided([other.item, original.item]);
  await until(cloud, () => !!releaseChunk, 'a chunk in flight');
  const releaseRead = holdReads(desk);
  try {
    desk.service.reportGuided([]);
    releaseChunk!();
    await until(cloud, () => !report() && !connected(desk).sharing.removalPending, 'withdrawal with a blocked worker');
    assert.equal(completed(), before, 'the obsolete upload did not complete');
  } finally { releaseRead(); }
});

test('one preview key per item, even for identical names, with the same filter on refresh and remote install facts', async t => {
  const local = both();
  const unseen = { ...original, item: uuid(8), title: 'Catalog only' };
  local.skills.push(catalog(unseen));
  const facts: FactSource[] = local.skills.map(s => ({ item: s.item, wanted: ['agents', 'codex'], owned: ['agents'], removed: ['codex'], revision: s.approved }));
  const { desk, received, db } = await pair(t, local, facts);
  const first = await desk.service.preview(), preview = await desk.service.preview();
  assert.deepEqual(preview.skills.map(s => [s.title, s.locations]), [[original.title, ['agents']], [other.title, ['claude']]]);
  assert.equal(new Set(preview.skills.map(s => s.key)).size, 2);
  for (const item of local.skills) assert.equal(JSON.stringify(preview).includes(item.item), false);
  const [yes, no] = preview.skills.map(pick);
  const args = { enabled: true, token: preview.token, locations: local.locations, skills: [yes], excluded: [no], later: false };
  for (const bad of [{ skills: ['Review'] }, { excluded: ['review'] }, { skills: [pick(first.skills[0])] }, { excluded: [yes] }, { locations: ['agents'] }]) {
    await assert.rejects(desk.service.share({ ...args, ...bad }), stale);
  }
  assert.equal(connected(desk).sharing.enabled, false);
  await desk.service.share(args);
  const sent = await received();
  assert.equal(sent.inventory.complete, false);
  assert.deepEqual(sent.inventory.skills.map(s => s.item), [original.item]);
  assert.deepEqual(sent.inventory.requests?.wanted, [{ item: original.item, wanted: ['agents'], owned: ['agents'], removed: [], revision: original.approved }]);
  const serialized = JSON.stringify(sent.inventory);
  for (const value of [other.item, other.title, other.approved!, unseen.item, local.scope, yes.key, no.key]) assert.equal(serialized.includes(value), false);
  const server = JSON.stringify(await everything(db));
  for (const value of [original.item, original.title, other.item, other.title, local.library!, local.scope]) assert.equal(server.includes(value), false);
  assert.deepEqual((await desk.service.preview()).skills.map(s => s.shared), [true, false]);
  assert.ok(await desk.service.shareNow());
  const refreshed = await received(sent.generation);
  assert.deepEqual(refreshed.inventory.requests, sent.inventory.requests);
  const changed = await desk.service.preview();
  await desk.service.share({ ...args, token: changed.token, later: true, skills: [pick(changed.skills[1])], excluded: [pick(changed.skills[0])] });
  const latest = await received(refreshed.generation);
  assert.deepEqual(latest.inventory.skills.map(s => s.item), [other.item]);
  assert.deepEqual(latest.inventory.requests?.wanted.map(f => f.item), [other.item]);
});

test('an addition or substitution during preview requires review, while updates and renames after consent follow only that item', async t => {
  const local = { ...both(), copies: [original] };
  const { desk, received, cloud, report } = await pair(t, local);
  for (const copies of [[original, other], [{ ...original, item: other.item }]]) {
    const preview = await desk.service.preview();
    desk.local = { ...local, copies };
    await assert.rejects(desk.service.share({ token: preview.token, enabled: true, locations: local.locations, skills: [pick(preview.skills[0])], later: true }), stale);
    desk.local = local;
  }
  assert.equal(cloud.calls.some(c => c.name === 'inventories:begin'), false);
  const preview = await desk.service.preview();
  desk.local = { ...local, copies: [{ ...original, digest: digest('3'), state: 'changed' }] };
  await desk.service.share({ token: preview.token, enabled: true, locations: local.locations, skills: ['REVIEW'] });
  const first = await received();
  assert.equal(first.inventory.skills[0].copies[0].digest, digest('3'));
  desk.local = both(); desk.service.localChanged();
  const second = await received(first.generation);
  assert.equal(second.inventory.complete, false);
  assert.deepEqual(second.inventory.skills.map(s => s.item), [original.item]);
  desk.local.copies = [{ ...original, name: 'renamed-review', title: 'Revision two' }, other];
  desk.service.localChanged();
  const third = await received(second.generation);
  assert.deepEqual(third.inventory.skills.map(s => [s.item, s.name, s.title]), [[original.item, 'renamed-review', 'Revision two']]);
  desk.local.copies = [other];
  const restarted = desk.restart(); t.after(() => restarted.service.close());
  restarted.service.start();
  const fourth = await received(third.generation);
  assert.deepEqual(fourth.inventory.skills, [], 'the remaining namesake never inherits the old choice');
  assert.equal(fourth.inventory.complete, false);
  assert.equal((await restarted.service.preview()).skills[0].shared, false);
  restarted.local = { ...local, library: 'f'.repeat(32) };
  await restarted.service.refresh();
  await until(cloud, () => !report(), 'report removal after a library replacement in the same directory');
  assert.equal(connected(restarted).sharing.status, 'paused');
  assert.equal(await restarted.service.shareNow(), null);
});

test('anonymous libraries retain item choices locally, including omitted items and exclusions across edits and restarts', async t => {
  const local = { ...both(), library: null };
  const { desk, cloud, report, received } = await pair(t, local, [{ item: original.item, wanted: ['agents'], owned: [], removed: [], revision: null }]);
  const preview = await desk.service.preview();
  await desk.service.share({ token: preview.token, enabled: true, locations: local.locations, skills: [pick(preview.skills[0])], later: true });
  const first = await received();
  assert.deepEqual(first.inventory.skills.map(s => [s.item, s.title]), [[null, original.title]], 'omitting an item also leaves it out under later');
  assert.equal(first.inventory.requests, undefined);
  for (const item of local.skills) {
    assert.equal(JSON.stringify(first.inventory).includes(item.item), false);
    assert.equal(fs.readFileSync(settingsFile(desk.folder), 'utf8').includes(item.item), false);
  }
  desk.local.copies = [original];
  await share(desk, { locations: local.locations, skills: ['review'], later: true });
  const edited = await received(first.generation);
  const fresh = { ...extraCopy(), item: uuid(17) };
  desk.local.copies = [{ ...other, name: 'hidden-rename' }, original, fresh];
  const restarted = desk.restart(); t.after(() => restarted.service.close());
  restarted.service.start();
  const next = await received(edited.generation);
  assert.deepEqual(next.inventory.skills.map(s => [s.item, s.name]), [[null, 'new-skill'], [null, 'review']]);
  assert.equal(JSON.stringify(next.inventory).includes('hidden-rename'), false);
  assert.equal(next.inventory.complete, false);
  assert.equal((await restarted.service.preview()).skills.find(s => s.name === 'hidden-rename')?.shared, false);
  await restarted.service.share({ enabled: false, locations: [] });
  await until(cloud, () => !report(), 'opt-out removes the report');
  assert.equal(await restarted.service.shareNow(), null);
});

test('a name can select one item in a single location, and its other folder names belong to that choice', async t => {
  const local = both();
  const { desk, received } = await pair(t, local);
  await share(desk, { locations: ['agents'], skills: ['review'], later: true });
  const initial = await received();
  assert.equal(initial.inventory.complete, true, 'the other copy is outside the reported location');
  assert.deepEqual(initial.inventory.skills.map(s => s.item), [original.item]);
  desk.local.copies = [
    { ...other, location: 'agents', name: 'moved-private' }, original,
    { ...original, name: 'renamed-review', location: 'claude' },
  ];
  desk.service.localChanged();
  const moved = await received(initial.generation);
  assert.equal(moved.inventory.complete, false);
  assert.deepEqual(moved.inventory.skills.map(s => s.item), [original.item], 'moving a known unselected item does not turn it into a new item');
  const preview = await desk.service.preview();
  assert.equal(preview.skills.length, 2);
  const chosen = preview.skills.find(s => s.shared)!;
  assert.deepEqual(chosen.folders, [{ name: 'review', location: 'agents' }, { name: 'renamed-review', location: 'claude' }]);
  await desk.service.share({ enabled: true, token: preview.token, locations: local.locations, skills: [pick(chosen)] });
  const aliases = await received(moved.generation);
  assert.deepEqual(aliases.inventory.skills.map(s => [s.item, s.name]), [[original.item, 'renamed-review'], [original.item, 'review']]);
});

for (const schemaVersion of [1, 2]) test(`version ${schemaVersion} name-only consent is paused and its report removed before any re-selection`, async t => {
  const { desk, cloud, report, received } = await pair(t, { ...both(), copies: [original] });
  await share(desk, { locations: ['agents'], skills: ['review'], later: true });
  await received();
  await desk.service.close();
  const file = settingsFile(desk.folder);
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { enabled, scope, locations, skills, excluded, later, sharedAt } = old.sharing;
  fs.writeFileSync(file, JSON.stringify({ ...old, schemaVersion, sharing: schemaVersion === 1
    ? { enabled, locations, excluded, sharedAt } : { enabled, scope, locations, skills, excluded, later, sharedAt } }));
  const begins = () => cloud.calls.filter(c => c.name === 'inventories:begin').length, before = begins();
  desk.local.copies = [{ ...other, location: 'agents' }];
  const upgraded = desk.restart(); t.after(() => upgraded.service.close());
  upgraded.service.start();
  await until(cloud, () => status(upgraded) === 'connected' && connected(upgraded).ready && !report(), 'old report to be withdrawn on upgrade');
  const state = connected(upgraded);
  assert.equal(state.name, 'Desk');
  assert.equal(state.sharing.status, 'paused');
  assert.equal(state.sharing.needsReview, true);
  assert.equal(state.sharing.later, false);
  assert.equal(await upgraded.service.shareNow(), null);
  const preview = await upgraded.service.preview();
  assert.equal(preview.otherLibrary, false);
  assert.equal(preview.skills[0].shared, false, 'even a unique name might have been reused');
  assert.equal(begins(), before);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.schemaVersion, 3);
  assert.equal(saved.inventoryGeneration, old.inventoryGeneration);
  await upgraded.service.share({ enabled: true, locations, skills: [pick(preview.skills[0])], token: preview.token });
  assert.deepEqual((await received()).inventory.skills.map(s => s.item), [other.item]);
  assert.equal(connected(upgraded).sharing.needsReview, undefined);
});
