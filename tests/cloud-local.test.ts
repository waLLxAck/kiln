import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import { DeploymentService } from '../packages/deployment/service';
import { buildInventory, compareInventories, rowStatus, type CloudColumn, type CloudRow, type SharingScope } from '../packages/fleet/cloud-compare';
import { inventorySchema, localInventorySchema, type InventoryPayload, type LocalInventory } from '../packages/cloud/schemas';
import { cloudConfig } from '../apps/desktop/cloud-config';
import type { Snapshot } from '../packages/protocol/schema';

// The local half of Kiln Cloud phase 1: what this machine would share, how inventories compare, using Kiln without GitHub, and
// which deployment a build talks to. The service and server halves are in cloud-service.test.ts and cloud-server.test.ts.

const d = (c: string) => c.repeat(64);
const LIB = 'a'.repeat(32), OTHER = 'b'.repeat(32);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const inventory = (locations: InventoryPayload['locations'], skills: InventoryPayload['skills'], options: { library?: string | null; complete?: boolean } = {}): InventoryPayload =>
  inventorySchema.parse({ schemaVersion: 2, reportedAt: 1, library: options.library ?? null, locations, complete: options.complete ?? true, skills });
const copy = (location: InventoryPayload['locations'][number], state: 'installed' | 'outdated' | 'changed' | 'external', digest: string | null) => ({ location, state, digest });
const entry = (name: string, approved: string | null, copies: ReturnType<typeof copy>[], item: string | null = null, title = name) => ({ item, name, title, approved, copies });
const states = (view: ReturnType<typeof compareInventories>, key: string) => Object.fromEntries(Object.entries(view.rows.find(r => r.key === key)!.cells).map(([id, c]) => [id, c.state]));
const noLibrary = { library: null, skills: [] };

test('a shared inventory holds only the chosen locations and skills: no library list, no left-out names, no paths', () => {
  const local: LocalInventory = {
    scope: d('5'), library: LIB, locations: ['agents', 'claude', 'codex'],
    copies: [
      { item: uuid(1), name: 'careful-review', title: 'Careful review', location: 'agents', state: 'installed', digest: d('a'), approved: d('a') },
      { item: uuid(1), name: 'careful-review', title: 'Careful review', location: 'claude', state: 'changed', digest: d('b'), approved: d('a') },
      { item: uuid(1), name: 'careful-review', title: 'Careful review', location: 'codex', state: 'installed', digest: d('a'), approved: d('a') },
      { item: uuid(2), name: 'Secret-Notes', title: 'Secret notes', location: 'agents', state: 'external', digest: d('c'), approved: null },
      { item: uuid(3), name: 'new-skill', title: '', location: 'agents', state: 'installed', digest: d('d'), approved: d('d') },
    ],
    skills: [{ item: uuid(1), name: 'careful-review', title: 'Careful review', approved: d('a') }, { item: uuid(4), name: 'never-installed', title: 'Never installed', approved: d('e') }],
  };
  localInventorySchema.parse(local);
  const shared = buildInventory(local, { locations: ['agents', 'claude', 'copilot'], skills: ['careful-review', 'secret-notes'], excluded: ['secret-notes'], later: false }, 1234);
  assert.deepEqual(shared, { ...inventory(['agents', 'claude'], [entry('careful-review', d('a'), [copy('agents', 'installed', d('a')), copy('claude', 'changed', d('b'))], uuid(1), 'Careful review')], { library: LIB, complete: false }), reportedAt: 1234 },
    'copilot is not a location this machine has; codex was not chosen; the left-out skill (any case) and the skill added since are not sent, and the inventory says it is incomplete');
  assert.equal(JSON.stringify(shared).includes('Secret'), false, 'a left-out skill is not named at all');
  assert.equal(JSON.stringify(shared).includes('never-installed'), false, 'the library list never leaves');
  assert.equal(JSON.stringify(shared).includes(d('5')), false, 'nor the scope');

  const later = buildInventory(local, { locations: ['agents'], skills: [], excluded: ['secret-notes'], later: true }, 1);
  assert.deepEqual(later.skills.map(s => s.name), ['careful-review', 'new-skill'], '`later` shares skills added since, unless they were left out');
  assert.equal(later.complete, false);
  assert.equal(buildInventory(local, { locations: ['agents', 'claude', 'codex'], skills: [], excluded: [], later: true }, 1).complete, true, 'everything shared: complete');
  assert.equal(buildInventory({ ...local, library: null }, { locations: ['agents'], skills: [], excluded: [], later: true }, 1).skills.every(s => s.item === null), true, 'item IDs only mean something with a library identity');
  assert.equal(buildInventory(local, { locations: [], skills: [], excluded: [], later: true }, 1).skills.length, 0, 'no locations chosen, nothing shared');
});

test('comparison: one shared reference, the same states whichever machine looks, per location, never "missing" for what was left out', () => {
  // Three clones of one library (LIB) and an unrelated library (OTHER).
  const desk = inventory(['agents', 'claude'], [
    entry('careful-review', d('a'), [copy('agents', 'installed', d('a')), copy('claude', 'changed', d('c'))], uuid(1)),
    entry('safe-deploy', d('d'), [copy('agents', 'installed', d('d'))], uuid(2)),
  ], { library: LIB });
  const laptop = inventory(['agents', 'claude'], [
    entry('careful-review', d('a'), [copy('agents', 'installed', d('a'))], uuid(1)),
    entry('safe-deploy', d('d'), [copy('agents', 'installed', d('d')), copy('claude', 'installed', d('d'))], uuid(2)),
  ], { library: LIB, complete: false });
  const mini = inventory(['agents'], [
    entry('careful-review', d('a'), [copy('agents', 'outdated', d('9'))], uuid(1)),
    entry('field-notes', null, [copy('agents', 'external', d('f'))], uuid(3)),
  ], { library: OTHER });
  const columns = (first: string): CloudColumn[] => {
    const all: CloudColumn[] = [{ id: 'desk', inventory: desk }, { id: 'laptop', inventory: laptop }, { id: 'mini', inventory: mini }, { id: 'tablet', inventory: null }, { id: 'broken', inventory: null, unreadable: true }];
    return [...all.filter(c => c.id === first), ...all.filter(c => c.id !== first)];
  };
  const library = { library: LIB, skills: [{ item: uuid(1), name: 'careful-review', title: 'Careful review', approved: d('a') }, { item: uuid(2), name: 'safe-deploy', title: 'Safe deploy', approved: d('d') }] };
  const view = compareInventories(columns('desk'), library);
  assert.deepEqual(states(view, 'careful-review'), { desk: 'edited', laptop: 'missing', mini: 'outdated', tablet: 'notShared', broken: 'unreadable' });
  const review = view.rows.find(r => r.key === 'careful-review')!;
  assert.deepEqual(review.cells.desk.locations, { agents: 'matching', claude: 'edited' }, 'each location keeps its own state');
  assert.deepEqual(review.cells.laptop.locations, { agents: 'matching', claude: 'missing' }, 'missing from a shared location another machine has it in');
  assert.equal(review.joinedBy, 'name', 'mini is another library: matched by folder name, and the row says so');
  assert.equal(review.versions, 'same');
  assert.deepEqual(states(view, 'safe-deploy'), { desk: 'missing', laptop: 'matching', mini: 'missing', tablet: 'notShared', broken: 'unreadable' });
  assert.equal(view.rows.find(r => r.key === 'safe-deploy')!.joinedBy, 'identity');
  // laptop left something out: a skill it doesn't list may be there, so it is unknown, never missing.
  assert.deepEqual(states(view, 'field-notes'), { desk: 'missing', laptop: 'unknown', mini: 'matching', tablet: 'notShared', broken: 'unreadable' });
  assert.equal(view.rows.find(r => r.key === 'field-notes')!.inLibrary, false, 'account-only row');
  assert.deepEqual(view.totals, { rows: 3, matching: 0, drift: 3, incomplete: 0, accountOnly: 1 });

  // The same states whichever machine builds the view, and whatever this machine's library approves.
  for (const first of ['laptop', 'mini']) {
    const other = compareInventories(columns(first), first === 'mini' ? { library: OTHER, skills: [{ item: uuid(3), name: 'field-notes', title: 'Field notes', approved: null }] } : library);
    for (const key of ['careful-review', 'safe-deploy', 'field-notes']) assert.deepEqual(states(other, key), states(view, key), `${key} seen from ${first}`);
  }
  assert.equal(rowStatus(view.rows.find(r => r.key === 'safe-deploy')!, ['laptop']), 'incomplete', 'one machine alone is never "matching"');
  assert.equal(rowStatus(review, ['laptop']), 'drift', 'missing from one shared location is a difference');
  assert.equal(rowStatus(view.rows.find(r => r.key === 'field-notes')!, ['laptop', 'mini']), 'incomplete', 'an unknown cell is not a match');
});

test('comparison: different approvals, collisions, left-out and stale inputs are disclosed and never count as matching', () => {
  // Two libraries approving different revisions: no reference, each current copy "differs".
  const differ = compareInventories([
    { id: 'a', inventory: inventory(['agents'], [entry('x', d('1'), [copy('agents', 'installed', d('1'))], uuid(1))], { library: LIB }) },
    { id: 'b', inventory: inventory(['agents'], [entry('x', d('2'), [copy('agents', 'installed', d('2'))], uuid(9))], { library: OTHER }) },
    { id: 'c', inventory: inventory(['agents'], [entry('x', d('2'), [copy('agents', 'installed', d('2'))], uuid(9))], { library: OTHER }) },
  ], noLibrary);
  assert.deepEqual(states(differ, 'x'), { a: 'differs', b: 'differs', c: 'differs' }, 'no majority vote and no local precedence');
  assert.equal(differ.rows[0].versions, 'differ');

  // One library, two items under one folder name: a row each, and the other item shows as `other`.
  const collision = compareInventories([
    { id: 'a', inventory: inventory(['agents'], [entry('notes', d('1'), [copy('agents', 'installed', d('1'))], uuid(1), 'Meeting notes')], { library: LIB }) },
    { id: 'b', inventory: inventory(['agents'], [entry('notes', d('2'), [copy('agents', 'installed', d('2'))], uuid(2), 'Field notes')], { library: LIB }) },
  ], { library: LIB, skills: [{ item: uuid(1), name: 'notes', title: 'Meeting notes', approved: d('1') }] });
  assert.equal(collision.rows.length, 2);
  assert.ok(collision.rows.every(r => r.collision));
  const meeting = collision.rows.find(r => r.title === 'Meeting notes')!, field = collision.rows.find(r => r.title === 'Field notes')!;
  assert.deepEqual(Object.fromEntries(Object.entries(meeting.cells).map(([id, c]) => [id, c.state])), { a: 'matching', b: 'other' });
  assert.deepEqual(Object.fromEntries(Object.entries(field.cells).map(([id, c]) => [id, c.state])), { a: 'other', b: 'matching' });
  assert.equal(meeting.inLibrary, true); assert.equal(field.inLibrary, false);

  // This machine left `private-notes` out: shown as left out where another machine shares it, never as missing elsewhere.
  const same = (digest: string) => entry('careful-review', null, [copy('agents', 'external', digest)]);
  const left = compareInventories([
    { id: 'this', excluded: ['Private-Notes', 'only-here'], inventory: inventory(['agents'], [same(d('1'))], { complete: false }) },
    { id: 'old', stale: true, inventory: inventory(['agents'], [same(d('1')), entry('private-notes', null, [copy('agents', 'external', d('7'))])]) },
  ], noLibrary);
  assert.deepEqual(states(left, 'private-notes'), { this: 'excluded', old: 'matching' });
  assert.equal(left.rows.some(r => r.key === 'only-here'), false, 'a left-out skill no other machine shares gets no row: its name isn’t compared at all');
  const review = left.rows.find(r => r.key === 'careful-review')!;
  assert.equal(review.cells.old.stale, true);
  assert.equal(rowStatus(review, ['this', 'old']), 'incomplete', 'a stale report never makes a match');
  assert.equal(rowStatus(left.rows.find(r => r.key === 'private-notes')!, ['this', 'old']), 'incomplete', 'a left-out copy is not compared');
  const fresh = compareInventories([{ id: 'this', inventory: inventory(['agents'], [same(d('1'))]) }, { id: 'other', inventory: inventory(['agents'], [same(d('1'))]) }], noLibrary);
  assert.equal(rowStatus(fresh.rows[0], ['this', 'other']), 'same', 'identical copies without any approval match');
  assert.deepEqual(fresh.totals, { rows: 1, matching: 1, drift: 0, incomplete: 0, accountOnly: 1 });
});

const everything: SharingScope = { locations: ['agents', 'claude'], skills: [], excluded: [], later: true };
const cellStates = (row: CloudRow) => Object.fromEntries(Object.entries(row.cells).map(([id, c]) => [id, c.state]));

test('two items of one library under one folder name stay apart: on the device that has both, and in every comparison', () => {
  // A clone of LIB holds item 1 as `notes` in the agents folder and item 2 as `notes` in Claude's.
  const desk: LocalInventory = {
    scope: d('5'), library: LIB, locations: ['agents', 'claude'],
    copies: [
      { item: uuid(2), name: 'notes', title: 'Field notes', location: 'claude', state: 'installed', digest: d('2'), approved: d('2') },
      { item: uuid(1), name: 'notes', title: 'Meeting notes', location: 'agents', state: 'installed', digest: d('1'), approved: d('1') },
    ],
    skills: [{ item: uuid(1), name: 'notes', title: 'Meeting notes', approved: d('1') }, { item: uuid(2), name: 'notes', title: 'Field notes', approved: d('2') }],
  };
  const shared = buildInventory(desk, everything, 1);
  assert.deepEqual(shared.skills, [
    entry('notes', d('1'), [copy('agents', 'installed', d('1'))], uuid(1), 'Meeting notes'),
    entry('notes', d('2'), [copy('claude', 'installed', d('2'))], uuid(2), 'Field notes'),
  ], 'each copy keeps its own item and approval instead of joining the first item under that name');
  const anonymous = buildInventory({ ...desk, library: null }, everything, 1);
  assert.deepEqual(anonymous.skills.map(s => [s.item, s.approved, s.copies.map(c => c.location)]), [[null, d('1'), ['agents']], [null, d('2'), ['claude']]], 'without an identity too: no item IDs, but no borrowed approval either');

  // Another clone has item 1 in both locations.
  const laptop = inventory(['agents', 'claude'], [entry('notes', d('1'), [copy('agents', 'installed', d('1')), copy('claude', 'installed', d('1'))], uuid(1), 'Meeting notes')], { library: LIB });
  const view = compareInventories([{ id: 'desk', inventory: shared }, { id: 'laptop', inventory: laptop }], { library: LIB, skills: [{ item: uuid(1), name: 'notes', title: 'Meeting notes', approved: d('1') }] });
  assert.equal(view.rows.length, 2);
  const meeting = view.rows.find(r => r.title === 'Meeting notes')!, field = view.rows.find(r => r.title === 'Field notes')!;
  assert.ok(meeting.collision && field.collision);
  assert.deepEqual(meeting.cells.desk.locations, { agents: 'matching', claude: 'other' }, 'the desk’s Claude folder holds the other item: not "missing"');
  assert.deepEqual(meeting.cells.desk.copies, [copy('agents', 'installed', d('1'))], 'only item 1’s own copy');
  assert.deepEqual(meeting.cells.laptop.locations, { agents: 'matching', claude: 'matching' });
  assert.deepEqual(field.cells.desk.locations, { claude: 'matching' }, 'item 2 is in no machine’s agents folder, so what is there takes no part in its row');
  assert.deepEqual(field.cells.laptop.locations, { claude: 'other' });
  assert.deepEqual([cellStates(meeting), cellStates(field)], [{ desk: 'other', laptop: 'matching' }, { desk: 'matching', laptop: 'other' }]);
  assert.equal(meeting.inLibrary, true);
  assert.equal(field.inLibrary, false, 'the same folder name, but an item this clone doesn’t have');
});

test('a renamed item stays one row: clones of one library are joined by item, whatever its folder is called', () => {
  // The laptop pulled the rename of item 1 (review → careful-review) and reinstalled it; the desk hasn't pulled it yet.
  const desk = inventory(['agents'], [entry('review', d('1'), [copy('agents', 'installed', d('1'))], uuid(1), 'Review')], { library: LIB });
  const laptop = inventory(['agents'], [entry('careful-review', d('2'), [copy('agents', 'installed', d('2'))], uuid(1), 'Careful review')], { library: LIB });
  const columns: CloudColumn[] = [{ id: 'desk', inventory: desk }, { id: 'laptop', inventory: laptop }];
  const renamed = { library: LIB, skills: [{ item: uuid(1), name: 'careful-review', title: 'Careful review', approved: d('2') }] };
  const fromLaptop = compareInventories(columns, renamed);
  assert.equal(fromLaptop.rows.length, 1, 'not two unrelated rows, each "missing" on the other machine');
  const row = fromLaptop.rows[0];
  assert.deepEqual([row.key, row.name, row.title, row.inLibrary, row.joinedBy, row.collision, row.versions], ['careful-review', 'careful-review', 'Careful review', true, 'identity', false, 'differ']);
  assert.deepEqual(cellStates(row), { desk: 'differs', laptop: 'differs' });
  assert.deepEqual(row.cells.desk.names, ['review'], 'the folder name the desk still uses is disclosed');
  assert.equal('names' in row.cells.laptop, false);
  // The desk shows the same states, under the name its own library still uses.
  const fromDesk = compareInventories(columns, { library: LIB, skills: [{ item: uuid(1), name: 'review', title: 'Review', approved: d('1') }] });
  assert.deepEqual(fromDesk.rows.map(r => [r.key, r.title, r.inLibrary]), [['review', 'Review', true]]);
  assert.deepEqual(cellStates(fromDesk.rows[0]), cellStates(row));

  // An independent library's careful-review is still matched by folder name, and the row says so.
  const mini = inventory(['agents'], [entry('careful-review', null, [copy('agents', 'external', d('2'))], uuid(7))], { library: OTHER });
  const byName = compareInventories([...columns, { id: 'mini', inventory: mini }], renamed);
  assert.equal(byName.rows.length, 1);
  assert.equal(byName.rows[0].joinedBy, 'name');
  assert.deepEqual(cellStates(byName.rows[0]), { desk: 'differs', laptop: 'differs', mini: 'differs' });

  // A third clone gave the old folder name to another item: that is a collision, and each item keeps its own row.
  const tablet = inventory(['agents'], [entry('review', d('3'), [copy('agents', 'installed', d('3'))], uuid(2), 'Review checklist')], { library: LIB });
  const split = compareInventories([...columns, { id: 'tablet', inventory: tablet }], renamed);
  assert.equal(split.rows.length, 2);
  assert.ok(split.rows.every(r => r.collision));
  const item1 = split.rows.find(r => r.title === 'Careful review')!, item2 = split.rows.find(r => r.title === 'Review checklist')!;
  assert.deepEqual(cellStates(item1), { desk: 'differs', laptop: 'differs', tablet: 'other' }, 'the tablet’s review folder is the other item');
  assert.deepEqual(cellStates(item2), { desk: 'other', laptop: 'missing', tablet: 'matching' }, 'the laptop’s careful-review is not the other item’s folder name');
  assert.deepEqual([item1.inLibrary, item2.inLibrary], [true, false]);
});

test('"in this library" goes by item for clones of one library, by folder name only for independent libraries', () => {
  const library = { library: LIB, skills: [{ item: uuid(1), name: 'notes', title: 'Meeting notes', approved: d('1') }] };
  const one = (lib: string | null, item: string | null) => compareInventories([{ id: 'desk', inventory: inventory(['agents'], [entry('notes', d('2'), [copy('agents', 'installed', d('2'))], item, 'Field notes')], { library: lib }) }], library).rows[0];
  assert.deepEqual([one(LIB, uuid(1)).inLibrary, one(LIB, uuid(1)).title], [true, 'Meeting notes']);
  assert.deepEqual([one(LIB, uuid(2)).inLibrary, one(LIB, uuid(2)).title], [false, 'Field notes'], 'another clone’s item 2 under the folder name of this clone’s item 1 is a different skill');
  assert.deepEqual([one(OTHER, uuid(2)).inLibrary, one(OTHER, uuid(2)).title], [true, 'Meeting notes'], 'an independent library is matched by folder name');
  assert.equal(one(null, null).inLibrary, true, 'and so is a library without an identity');
  assert.equal(compareInventories([{ id: 'desk', inventory: inventory(['agents'], [entry('notes', d('1'), [copy('agents', 'installed', d('1'))], uuid(1))], { library: LIB }) }], { library: null, skills: [{ ...library.skills[0], item: uuid(9) }] }).rows[0].inLibrary, true,
    'this library has no identity, so it can only go by folder name');

  // Clones of LIB disagree on what `notes` is, and a machine without an identity has a `notes` that could be either.
  const collision = compareInventories([
    { id: 'desk', inventory: inventory(['agents'], [entry('notes', d('1'), [copy('agents', 'installed', d('1'))], uuid(1))], { library: LIB }) },
    { id: 'laptop', inventory: inventory(['agents'], [entry('notes', d('2'), [copy('agents', 'installed', d('2'))], uuid(2))], { library: LIB }) },
    { id: 'mini', inventory: inventory(['agents'], [entry('notes', null, [copy('agents', 'external', d('1'))])]) },
  ], library);
  assert.deepEqual(collision.rows.map(r => [r.key, r.inLibrary]).sort(), [[`notes#${LIB}/${uuid(1)}`, true], [`notes#${LIB}/${uuid(2)}`, false], ['notes#name', false]],
    'the copy without an identity gets its own row, and this library’s item 1 is not claimed for it a second time');
  assert.deepEqual(cellStates(collision.rows.find(r => r.key === 'notes#name')!), { desk: 'other', laptop: 'other', mini: 'matching' });
});

test('a skill only in locations another machine doesn’t share is "not shared" there, never "missing" from nowhere', () => {
  const desk = inventory(['agents', 'claude'], [entry('notes', d('1'), [copy('claude', 'installed', d('1'))], uuid(1))], { library: LIB });
  const view = compareInventories([
    { id: 'desk', inventory: desk },
    { id: 'laptop', inventory: inventory(['agents'], [entry('other-skill', d('2'), [copy('agents', 'installed', d('2'))], uuid(2))], { library: LIB }) },
    { id: 'partial', inventory: inventory(['agents'], [], { library: LIB, complete: false }) },
    { id: 'self', excluded: [], inventory: inventory(['codex'], [], { library: LIB }) },
  ], noLibrary);
  const row = view.rows.find(r => r.key === 'notes')!;
  assert.deepEqual(cellStates(row), { desk: 'matching', laptop: 'notShared', partial: 'notShared', self: 'notShared' });
  assert.deepEqual(row.cells.laptop.locations, {});
  assert.equal(row.drift, false);
  assert.equal(rowStatus(row, ['desk', 'laptop']), 'incomplete', 'nothing is missing, and one machine alone is never matching');
  // Once the laptop shares Claude's folder, the skill is missing there.
  const sharing = compareInventories([{ id: 'desk', inventory: desk }, { id: 'laptop', inventory: inventory(['agents', 'claude'], [], { library: LIB }) }], noLibrary);
  assert.deepEqual(sharing.rows[0].cells.laptop, { state: 'missing', locations: { claude: 'missing' }, copies: [] });
});

const skill = (name: string, body = 'Do it carefully.') => `---\nname: ${name}\ndescription: Does ${name} with clear evidence.\n---\n\n# Procedure\n${body}\n`;
function machine() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-cloud-local-'));
  const home = path.join(root, 'home'), project = path.join(root, 'work', 'shop');
  for (const folder of [home, project]) fs.mkdirSync(folder, { recursive: true });
  const wb = new Workbench(path.join(root, 'library'), path.join(root, 'private'));
  let open = true;
  return { root, home, project, wb, closeWorkbench() { if (open) wb.close(); open = false; }, close() { this.closeWorkbench(); fs.rmSync(root, { recursive: true, force: true }); } };
}
const approve = (wb: Workbench, id: string) => wb.approve({ id, revision: wb.getItem(id).revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });

test('the local inventory covers personal copies of library skills with their state and digest, a title only when approved, and no paths', () => {
  const f = machine();
  try {
    const deployment = new DeploymentService(f.wb);
    const codex = f.wb.enroll({ name: 'Codex', root: f.home, provider: 'codex', scope: 'personal', profile: 'Personal' });
    const claude = f.wb.enroll({ name: 'Claude', root: f.home, provider: 'claude', scope: 'personal', profile: 'Personal' });
    const shop = f.wb.enroll({ name: 'Shop', root: f.project, provider: 'claude', scope: 'project', profile: 'Personal' });
    const create = (name: string, title = name) => { const item = f.wb.create({ title, kind: 'skill', content: skill(name) }); approve(f.wb, item.id); return item; };
    const review = create('careful-review'), deploy = create('safe-deploy'), notes = create('field-notes'), unused = create('never-installed'), drafty = create('drafty', 'Approved title');
    for (const [item, target] of [[review, codex], [review, shop], [deploy, claude], [notes, codex], [drafty, codex]] as const) deployment.installSkill({ itemId: item.id, targetId: target.id, confirm: true });
    // Edited outside Kiln; behind a newer approval; and a folder Kiln didn't write.
    fs.appendFileSync(path.join(f.home, '.claude', 'skills', 'safe-deploy', 'SKILL.md'), 'A local note.\n');
    f.wb.update({ id: notes.id, expect: notes.revision, summary: 'Second', value: { ...f.wb.authoring(notes.id), content: skill('field-notes', 'Second version.') } }); approve(f.wb, notes.id);
    const external = path.join(f.home, '.claude', 'skills', 'careful-review'); fs.mkdirSync(external, { recursive: true }); fs.writeFileSync(path.join(external, 'SKILL.md'), skill('careful-review'));
    // A draft (not approved) with a new title: its title must not leave this machine.
    f.wb.update({ id: drafty.id, expect: drafty.revision, summary: 'Draft', value: { ...f.wb.authoring(drafty.id), title: 'Unreleased plan', content: skill('drafty', 'Draft.') } });

    const local = localInventorySchema.parse(deployment.cloudInventory());
    const approved = (name: string) => local.skills.find(s => s.name === name)!.approved;
    assert.deepEqual(local.copies.map(c => `${c.name} ${c.location} ${c.state}`).sort(), [
      'careful-review agents installed', 'careful-review claude external', 'drafty agents installed', 'field-notes agents outdated', 'safe-deploy claude changed',
    ], 'the project copy is not a personal location and is left out');
    for (const c of local.copies) assert.equal(c.approved, approved(c.name));
    assert.equal(local.copies.find(c => c.name === 'careful-review')!.item, review.id, 'copies carry their library item');
    assert.equal(local.copies.find(c => c.name === 'drafty')!.title, '', 'a draft’s title is never part of what could be shared');
    assert.equal(local.copies.find(c => c.name === 'safe-deploy')!.title, 'safe-deploy');
    assert.equal(local.skills.find(s => s.name === 'drafty')!.title, 'Unreleased plan', 'the local-only library list keeps the full title for this machine’s own view');
    const digest = (name: string, location: string) => local.copies.find(c => c.name === name && c.location === location)!.digest;
    assert.equal(digest('careful-review', 'agents'), approved('careful-review'), 'a copy of the approved revision carries its digest');
    assert.equal(digest('careful-review', 'claude'), approved('careful-review'), 'an identical folder Kiln did not write matches too');
    assert.notEqual(digest('safe-deploy', 'claude'), approved('safe-deploy'));
    assert.notEqual(digest('field-notes', 'agents'), approved('field-notes'));
    assert.deepEqual(local.skills.map(s => s.name).sort(), ['careful-review', 'drafty', 'field-notes', 'never-installed', 'safe-deploy']);
    assert.ok(approved(unused.title));
    assert.deepEqual(local.locations, ['agents', 'claude']);
    assert.equal(local.library, null, 'a library without kiln.json has no shared identity');
    const shared = JSON.stringify(buildInventory(local, { locations: ['agents', 'claude'], skills: [], excluded: [], later: true }, 1));
    for (const secret of [f.root, f.home, f.project, path.sep + 'skills', 'Unreleased plan', 'never-installed', local.scope]) assert.equal(shared.includes(secret), false, `no ${secret} in what is shared`);
    assert.equal(shared.includes(review.id), false, 'item IDs mean nothing without a library identity, so they aren’t sent');

    // A library with an identity its clones share: the same reference and item IDs on every clone; the scope is per folder.
    fs.writeFileSync(path.join(f.wb.root, 'kiln.json'), JSON.stringify({ format: 'kiln-library', schemaVersion: 1, infrastructureVersion: 2, repositoryId: '6f1d1c1e-6c7b-4f63-9d55-0c0b7b0e2a11', library: 'workbench' }));
    const identified = localInventorySchema.parse(deployment.cloudInventory());
    assert.match(identified.library ?? '', /^[a-f0-9]{32}$/);
    assert.notEqual(identified.scope, local.scope, 'consent given for one library never applies to another');
    assert.equal(buildInventory(identified, { locations: ['agents'], skills: [], excluded: [], later: true }, 1).skills.find(s => s.name === 'careful-review')!.item, review.id);
    assert.equal(JSON.stringify(identified).includes('6f1d1c1e'), false, 'the repository ID itself is not sent, only its digest');
  } finally { f.close(); }
});

test('each folder belongs to the item that wrote it: a same-name draft never takes it, and two items under one name stay apart', () => {
  const f = machine();
  try {
    const deployment = new DeploymentService(f.wb);
    const codex = f.wb.enroll({ name: 'Codex', root: f.home, provider: 'codex', scope: 'personal', profile: 'Personal' });
    const claude = f.wb.enroll({ name: 'Claude', root: f.home, provider: 'claude', scope: 'personal', profile: 'Personal' });
    const create = (name: string, title: string, body: string, approved = true) => { const item = f.wb.create({ title, kind: 'skill', content: skill(name, body) }); if (approved) approve(f.wb, item.id); return item; };
    // A draft reusing the folder name of an approved, installed skill; two approved items sharing a folder name, each installed
    // in another location. The draft and the second journal are listed first, so "the first one found" would pick them.
    const draft = create('notes', 'Unreleased notes', 'Draft.', false), owner = create('notes', 'Meeting notes', 'Take notes.');
    const daily = create('journal', 'Daily journal', 'Daily.'), weekly = create('journal', 'Weekly journal', 'Weekly.');
    f.wb.reorderItems({ ids: [draft.id, weekly.id, owner.id, daily.id] });
    for (const [item, target] of [[owner, codex], [daily, claude], [weekly, codex]] as const) deployment.installSkill({ itemId: item.id, targetId: target.id, confirm: true });
    // A folder Kiln didn't write, holding the owner's approved revision: both notes items find it.
    const external = path.join(f.home, '.claude', 'skills', 'notes'); fs.mkdirSync(external, { recursive: true }); fs.writeFileSync(path.join(external, 'SKILL.md'), skill('notes', 'Take notes.'));

    const local = localInventorySchema.parse(deployment.cloudInventory());
    assert.deepEqual(local.copies.map(c => `${c.name} ${c.location} ${c.item} ${c.state}`).sort(), [
      `journal agents ${weekly.id} installed`, `journal claude ${daily.id} installed`, `notes agents ${owner.id} installed`, `notes claude ${owner.id} external`,
    ].sort(), 'the receipt decides; a folder Kiln didn’t write goes to the item whose approved revision it holds');
    for (const c of local.copies.filter(c => c.name === 'notes')) assert.deepEqual([c.title, c.approved], ['Meeting notes', c.digest], `${c.location}: the owner’s title and approval, not the draft’s`);

    fs.writeFileSync(path.join(f.wb.root, 'kiln.json'), JSON.stringify({ format: 'kiln-library', schemaVersion: 1, infrastructureVersion: 2, repositoryId: '6f1d1c1e-6c7b-4f63-9d55-0c0b7b0e2a11', library: 'workbench' }));
    const identified = localInventorySchema.parse(deployment.cloudInventory());
    const shared = buildInventory(identified, everything, 1);
    assert.deepEqual(shared.skills.map(s => `${s.name} ${s.item} ${s.copies.map(c => c.location).join(',')}`).sort(), [`journal ${daily.id} claude`, `journal ${weekly.id} agents`, `notes ${owner.id} agents,claude`].sort());
    for (const secret of ['Unreleased notes', draft.id, f.home]) assert.equal(JSON.stringify(shared).includes(secret), false, `no ${secret} in what is shared`);

    // Another clone of the library has the daily journal in both locations and the notes in one.
    const approvedOf = (id: string) => identified.skills.find(s => s.item === id)!.approved!;
    const laptop = inventory(['agents', 'claude'], [
      entry('journal', approvedOf(daily.id), [copy('agents', 'installed', approvedOf(daily.id)), copy('claude', 'installed', approvedOf(daily.id))], daily.id, 'Daily journal'),
      entry('notes', approvedOf(owner.id), [copy('agents', 'installed', approvedOf(owner.id))], owner.id, 'Meeting notes'),
    ], { library: identified.library });
    const view = compareInventories([{ id: 'this', inventory: shared, excluded: [] }, { id: 'laptop', inventory: laptop }], identified);
    const dailyRow = view.rows.find(r => r.title === 'Daily journal')!, weeklyRow = view.rows.find(r => r.title === 'Weekly journal')!, notesRow = view.rows.find(r => r.key === 'notes')!;
    assert.deepEqual(dailyRow.cells.this.locations, { agents: 'other', claude: 'matching' });
    assert.deepEqual(dailyRow.cells.laptop.locations, { agents: 'matching', claude: 'matching' });
    assert.deepEqual(weeklyRow.cells.this.locations, { agents: 'matching' });
    assert.equal(weeklyRow.cells.laptop.state, 'other');
    assert.deepEqual([dailyRow.inLibrary, weeklyRow.inLibrary, notesRow.inLibrary, notesRow.joinedBy, notesRow.title], [true, true, true, 'identity', 'Meeting notes']);
    assert.deepEqual(notesRow.cells.this.locations, { agents: 'matching', claude: 'matching' });
    assert.deepEqual(notesRow.cells.laptop.locations, { agents: 'matching', claude: 'missing' });
  } finally { f.close(); }
});

test('a new user can start with a local library: approvals are reviewed locally and nothing is published', async () => {
  const f = machine();
  try {
    const router = new Router(f.wb, { composer: null });
    const before = (router.call('snapshot') as Snapshot).repository;
    assert.equal(before.ready, false); assert.equal(before.local, undefined);
    assert.throws(() => router.call('repository.useLocally', {}), 'the choice must be confirmed');
    const state = router.call('repository.useLocally', { confirm: true }) as Snapshot['repository'];
    assert.deepEqual(state, { ...before, local: true });
    assert.equal((router.call('snapshot') as Snapshot).repository.local, true);
    assert.equal(fs.existsSync(path.join(f.root, 'library', 'library-mode.json')), false, 'the choice is machine-private, not part of the library');

    const item = f.wb.create({ title: 'careful-review', kind: 'skill', content: skill('careful-review') });
    router.call('approvals.approve', { id: item.id, revision: item.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
    assert.equal(f.wb.approvals().some(a => a.itemId === item.id), true);
    assert.deepEqual(router.publisher.list(), [], 'no commit or push is queued without GitHub');
    await router.publisher.idle();

    // The choice survives a restart.
    f.closeWorkbench();
    const again = new Workbench(path.join(f.root, 'library'), path.join(f.root, 'private'));
    try { assert.equal(again.repositoryState().local, true); } finally { again.close(); }
  } finally { f.close(); }
});

test('a build talks to a Cloud deployment only when both URLs are valid', () => {
  const events: string[] = [];
  const log = (event: string) => { events.push(event); };
  assert.equal(cloudConfig({}, undefined, log), null, 'unconfigured');
  assert.deepEqual(events, [], 'unconfigured is not an error');
  assert.deepEqual(cloudConfig({ KILN_CLOUD_CONVEX_URL: 'https://happy-otter-123.convex.cloud', KILN_CLOUD_ACCOUNT_URL: 'https://account.example.com' }, undefined, log),
    { convexUrl: 'https://happy-otter-123.convex.cloud', accountUrl: 'https://account.example.com' });
  assert.deepEqual(cloudConfig({}, { convexUrl: 'https://a.convex.cloud', accountUrl: 'https://account.example.com' }, log),
    { convexUrl: 'https://a.convex.cloud', accountUrl: 'https://account.example.com' }, 'recorded at build time');
  assert.deepEqual(cloudConfig({ KILN_CLOUD_CONVEX_URL: 'http://127.0.0.1:3210', KILN_CLOUD_ACCOUNT_URL: 'http://localhost:5175' }, { convexUrl: 'https://a.convex.cloud', accountUrl: 'https://b.example.com' }, log),
    { convexUrl: 'http://127.0.0.1:3210', accountUrl: 'http://localhost:5175' }, 'the environment wins; loopback may use http');
  assert.deepEqual(events, []);
  for (const [convex, account] of [
    ['http://a.convex.cloud', 'https://account.example.com'],
    ['https://a.convex.cloud', 'https://user:pass@account.example.com'],
    ['https://a.convex.cloud?x=1', 'https://account.example.com'],
    ['https://a.convex.cloud', 'https://account.example.com/#x'],
    ['https://a.convex.cloud', 'https://example.com/kiln', 'the account site is served at the root of its origin'],
    ['https://a.convex.cloud/', 'https://account.example.com', 'exactly an origin, as a build records it (tests/cloud-build-config.test.ts)'],
    ['javascript:alert(1)', 'https://account.example.com'],
    ['https://a.convex.cloud', undefined],
    ['not a url', 'https://account.example.com'],
  ]) {
    events.length = 0;
    assert.equal(cloudConfig({ KILN_CLOUD_CONVEX_URL: convex, KILN_CLOUD_ACCOUNT_URL: account }, undefined, log), null, `${convex} ${account}`);
    assert.deepEqual(events, ['cloud.config.invalid']);
  }
  assert.equal(cloudConfig({}, { convexUrl: 42, accountUrl: 'https://account.example.com' }, () => {}), null);
});
