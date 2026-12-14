import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desk, guideRows, guideState, rule, self, skill } from './guide-ui-fixture';

(globalThis as { window?: unknown }).window ??= {};
const { cloudActivity, readyBatch } = await import('../apps/desktop/src/cloud-activity');
const { guideItems } = await import('../apps/desktop/src/guided-model');
const { deviceStatus, skillScope } = await import('../apps/desktop/src/cloud-overview');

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
