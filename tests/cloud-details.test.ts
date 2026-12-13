import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareInventories, rowStatus, type CloudColumn } from '../packages/fleet/cloud-compare';
import { inventorySchema, type InventoryPayload } from '../packages/cloud/schemas';

// What a skill's details in Machines (Cloud.tsx, SkillDetails) can show: each copy's own fingerprint and, separately, the
// fingerprint of the files its machine's library approves, exactly as that machine shared them, and nothing a cell must not
// carry. The states themselves are covered in cloud-local.test.ts; the details never change them.

const d = (c: string) => c.repeat(64);
const LIB = 'a'.repeat(32), OTHER = 'b'.repeat(32);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const inventory = (locations: InventoryPayload['locations'], skills: InventoryPayload['skills'], options: { library?: string | null; complete?: boolean; reportedAt?: number } = {}): InventoryPayload =>
  inventorySchema.parse({ schemaVersion: 2, reportedAt: options.reportedAt ?? 1, library: options.library ?? null, locations, complete: options.complete ?? true, skills });
const copy = (location: InventoryPayload['locations'][number], state: 'installed' | 'outdated' | 'changed' | 'external', digest: string | null) => ({ location, state, digest });
const entry = (name: string, approved: string | null, copies: ReturnType<typeof copy>[], item: string | null = null, title = name) => ({ item, name, title, approved, copies });
const noLibrary = { library: null, skills: [] };

test('each copy carries the approval of its own library, aligned with `copies`, without changing any state', () => {
  // The desk approves files 1 and has an edited Claude copy; the laptop's clone approves files 2 and is missing it in Claude.
  const desk = inventory(['agents', 'claude'], [entry('review', d('1'), [copy('agents', 'installed', d('1')), copy('claude', 'changed', d('9'))], uuid(1))], { library: LIB });
  const laptop = inventory(['agents', 'claude'], [entry('review', d('2'), [copy('agents', 'outdated', d('2'))], uuid(1))], { library: LIB });
  const view = compareInventories([{ id: 'desk', inventory: desk }, { id: 'laptop', inventory: laptop }], noLibrary);
  const row = view.rows[0];
  assert.equal(row.versions, 'differ');
  assert.deepEqual(row.cells.desk.copies.map(c => c.digest), [d('1'), d('9')]);
  assert.deepEqual(row.cells.desk.approved, [d('1'), d('1')], 'one per copy, in the order of `copies`');
  assert.deepEqual(row.cells.laptop.approved, [d('2')]);
  assert.deepEqual(row.cells.laptop.locations, { agents: 'outdated', claude: 'missing' }, 'states as before');
  assert.equal(rowStatus(row, ['desk', 'laptop']), 'drift');
});

test('a copy whose library approves nothing says so (null), and a name-joined row keeps each library’s own approval', () => {
  const desk = inventory(['agents'], [entry('notes', null, [copy('agents', 'external', d('3'))])]);
  const laptop = inventory(['agents'], [entry('notes', d('4'), [copy('agents', 'installed', d('4'))], uuid(7))], { library: OTHER });
  const row = compareInventories([{ id: 'desk', inventory: desk }, { id: 'laptop', inventory: laptop }], noLibrary).rows[0];
  assert.equal(row.joinedBy, 'name', 'different libraries: matched by folder name only');
  assert.deepEqual(row.cells.desk.approved, [null]);
  assert.deepEqual(row.cells.laptop.approved, [d('4')], 'never borrowed across libraries');
});

test('cells without copies carry no approval, and nothing of another item, a left-out skill or an unreadable machine', () => {
  // One library, two items named `notes` (a collision); the desk holds item 2 in Claude, the laptop item 1 in both locations.
  const desk = inventory(['agents', 'claude'], [entry('notes', d('2'), [copy('claude', 'installed', d('2'))], uuid(2))], { library: LIB });
  const laptop = inventory(['agents', 'claude'], [entry('notes', d('1'), [copy('agents', 'installed', d('1')), copy('claude', 'installed', d('1'))], uuid(1))], { library: LIB });
  const columns: CloudColumn[] = [
    { id: 'desk', inventory: desk },
    { id: 'laptop', inventory: laptop },
    { id: 'mini', inventory: null, unreadable: true },
    { id: 'old', inventory: inventory(['agents'], [entry('notes', d('1'), [copy('agents', 'installed', d('1'))], uuid(1))], { library: LIB }), stale: true },
  ];
  const view = compareInventories(columns, noLibrary);
  const meeting = view.rows.find(r => r.cells.laptop.copies.length)!;
  assert.equal(meeting.collision, true);
  assert.deepEqual(meeting.cells.desk, { state: 'other', locations: { agents: 'missing', claude: 'other' }, copies: [] }, 'the other item’s copy and approval stay in its own row');
  assert.deepEqual(meeting.cells.mini, { state: 'unreadable', locations: {}, copies: [] });
  assert.deepEqual(meeting.cells.old.approved, [d('1')], 'a stale report still shows what it said');
  assert.equal(meeting.cells.old.stale, true);
  assert.equal(rowStatus(meeting, ['laptop', 'old']), 'incomplete', 'but never counts as matching');

  // This machine left `notes` out: its cell is empty wherever another machine shares it.
  const own: CloudColumn = { id: 'this', inventory: inventory(['agents'], [], { complete: false }), excluded: ['Notes'] };
  const withExcluded = compareInventories([own, { id: 'laptop', inventory: laptop }], noLibrary);
  assert.deepEqual(withExcluded.rows.map(r => r.cells.this), [{ state: 'excluded', locations: {}, copies: [] }]);
  // A machine that shares only Claude, for a skill only in the agents folder: not shared, with nothing in it.
  const claudeOnly = inventory(['claude'], [entry('other-skill', d('5'), [copy('claude', 'installed', d('5'))])]);
  const agentsOnly = inventory(['agents'], [entry('review', d('6'), [copy('agents', 'installed', d('6'))])]);
  const review = compareInventories([{ id: 'a', inventory: claudeOnly }, { id: 'b', inventory: agentsOnly }], noLibrary).rows.find(r => r.key === 'review')!;
  assert.deepEqual(review.cells.a, { state: 'notShared', locations: {}, copies: [] });
});
