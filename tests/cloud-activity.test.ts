import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desk, guideRows, guideState, rule, self, skill } from './guide-ui-fixture';

(globalThis as { window?: unknown }).window ??= {};
const { cloudActivity, readyBatch } = await import('../apps/desktop/src/cloud-activity');
const { guideItems } = await import('../apps/desktop/src/guided-model');
const { deviceStatus, skillScope, skillStatus } = await import('../apps/desktop/src/cloud-overview');

test('only verified Core publications are ready and a conflict does not hold the rest of the batch', () => {
  const guide = guideState();
  const rows = new Map(['ready', 'draft', 'fork', 'bad'].map(id => [id, skill(id, id, 'both')]));
  guide.pending = [...rows.keys(), 'gone'];
  for (const id of guide.pending) guide.rules[id] = rule({ pending: true });
  guide.conflicts = ['draft'];
  rows.get('fork')!.cloud.state = 'conflict';
  rows.get('bad')!.cloud.current!.readable = false;
  const activity = cloudActivity(guide, rows);
  assert.deepEqual([...readyBatch(guide, rows)], ['ready']);
  assert.deepEqual([...activity.pending], ['ready']);
  assert.deepEqual([...activity.conflicts], ['draft', 'fork']);
  assert.deepEqual([...activity.held], ['bad', 'gone']);
  assert.equal(activity.total, 5);
  assert.equal(activity.waiting.size, 0);
});

test('a draft that only needs approving says so wherever it is listed, and a skill whose updates are paused is listed nowhere', () => {
  const guide = guideState(); guide.setup = 'complete'; guide.devices = guide.devices.filter(d => d.id === self);
  const received = skill('received', 'Taken from Cloud', 'both'), combined = skill('combined', 'Combined', 'both'), paused = skill('paused', 'Kept here', 'both');
  for (const row of [received, combined, paused]) { guide.rules[row.itemId] = rule(); row.relation = 'diverged'; row.local!.approved = 'b'.repeat(64); }
  received.approveIn = 'review'; combined.approveIn = 'library'; combined.local!.revision = 'c'.repeat(64);
  paused.included = false; paused.local!.revision = 'b'.repeat(64);
  guide.rules.combined.variants[self] = { base: 'd'.repeat(64), revision: 'b'.repeat(64) };
  guide.needsReview = [{ itemId: 'received', title: 'Taken from Cloud', action: 'receive', revision: null, targetIds: [], detail: '', problem: 'Saved here from Kiln Cloud. Approve it to use it.', review: 'incoming' }];
  const pendingDraft = skill('pending-draft', 'Pending draft', 'both');
  guide.rules['pending-draft'] = rule({ pending: true }); pendingDraft.approveIn = 'review';
  guide.pending = ['pending-draft', 'ready'];
  const ready = skill('ready', 'Ready', 'both'); guide.rules.ready = rule({ pending: true });
  const rows = new Map([received, combined, paused, pendingDraft, ready].map(row => [row.itemId, row])), activity = cloudActivity(guide, rows);
  assert.deepEqual([...readyBatch(guide, rows)], ['ready']);
  assert.deepEqual([[...activity.held].sort(), activity.conflicts.size, activity.updates.size, [...activity.pending], activity.summary], [['combined', 'pending-draft', 'received'], 0, 0, ['ready'], '3 to review · 1 ready']);
  assert.deepEqual([received, combined, paused].map(row => deviceStatus(guide, row, self).label), ['To approve', 'To approve', 'Paused']);
  assert.deepEqual(guideItems([...rows.values()].slice(0, 3), guide).map(item => [item.row.itemId, item.group, item.review]), [['received', 'blocked', 'incoming'], ['combined', 'blocked', undefined], ['paused', 'private', undefined]]);
  guide.localOnly = ['received']; guide.needsReview = [];
  assert.ok(!cloudActivity(guide, rows).held.has('received'), 'Local only skills stay private');
});

test('only a matching report can identify the installed revision on an offline machine', () => {
  const guide = guideState(), row = skill('review', 'Review', 'cloud');
  const previous = 'b'.repeat(64);
  guide.reports = { review: { seq: row.cloud.seq, devices: { [desk]: 'different' }, revisions: { [desk]: [previous] } } };
  assert.equal(deviceStatus(guide, row, desk).revision, previous);
  assert.equal(deviceStatus(guide, row, desk).label, 'Update');
  row.cloud.seq++;
  assert.equal(deviceStatus(guide, row, desk).revision, undefined);
  assert.equal(deviceStatus(guide, row, desk).label, 'Pending');
  guide.rules.review.scope = 'removed';
  assert.equal(skillScope(guide, row), 'shared');
});

test('Kiln Cloud lists the same edited copies as setup, shared yet or not, and names the folder on this machine', () => {
  const guide = guideState(), base = guideRows().find(r => r.itemId === 'review')!.copies[0];
  const core = skill('review', 'Core skill', 'both'), unshared = skill('mine', 'Not shared yet'), kept = skill('private', 'Local only');
  for (const row of [core, unshared, kept]) row.copies.push({ ...base, state: 'drifted', current: false });
  const rows = new Map([core, unshared, kept].map(row => [row.itemId, row]));
  const setup = guideItems([...rows.values()], guide).filter(item => item.group === 'blocked').map(item => item.row.itemId);
  assert.deepEqual(setup.sort(), ['mine', 'review']);
  assert.deepEqual([...cloudActivity(guide, rows).held].sort(), setup);
  assert.equal(deviceStatus(guide, core, self).detail, 'Edited in the Claude folder after Kiln installed it.');
});

test('a change this machine doesn’t take isn’t shown as synced, or as work to do', () => {
  const guide = guideState(), row = skill('review', 'Review', 'both');
  guide.setup = 'complete'; guide.rules = { review: rule() };
  guide.reports = { review: { seq: row.cloud.seq, devices: Object.fromEntries(guide.devices.map(d => [d.id, 'current'])), revisions: {} } };
  row.copies.push({ targetId: 'claude', location: 'claude', folder: 'review', state: 'installed', linked: false, revision: 'b'.repeat(64), receiptId: 'owned', current: false });
  guide.withheld = [{ itemId: 'review', title: 'Review', action: 'receive', by: desk }];
  assert.equal(skillStatus(guide, row).label, 'Not applied');
  const shown = () => { const { total, summary, settled } = cloudActivity(guide, new Map([['review', row]])); return [total, summary, settled]; };
  // The sidebar and its panel show a green tick only when everything is settled.
  assert.deepEqual(shown(), [0, '1 change held back', false]);
  guide.withheld = [];
  assert.deepEqual(shown(), [1, '1 pending', false]);
  Object.assign(row.copies[0], { revision: row.cloud.current!.revision, current: true });
  assert.deepEqual(shown(), [0, 'All machines synced', true]);
});
