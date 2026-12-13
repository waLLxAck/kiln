import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildInventory, compareInventories, sharedUnder } from '../packages/fleet/cloud-compare';
import type { LocalInventory } from '../packages/cloud/schemas';
import type { FactSource } from '../packages/cloud/remote-inventory';
import { backend, everything } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { add, admit, connected, deskLocal, digest, extraCopy, laptopLocal, machine, selfId, settingsFile, share, status, until, uuid } from './cloud-machines';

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
