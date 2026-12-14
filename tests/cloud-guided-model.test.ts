import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guideChoices, guideItems, initialPicks } from '../apps/desktop/src/guided-model';
import { guideRows, guideState, desk, mini, rule, self, skill } from './guide-ui-fixture';

test('setup preselects exact approvals, matching copies, Core and existing assignments, and excludes private work', () => {
  const state = guideState(), rows = guideRows();
  rows.push(skill('legacy', 'Already shared', 'cloud'));
  const items = guideItems(rows, state);
  assert.deepEqual(items.filter(item => item.checked).map(i => i.row.itemId), ['plan', 'review', 'docker', 'legacy']);
  assert.deepEqual(items.filter(item => item.matching).map(i => i.row.itemId), ['review']);
  assert.deepEqual(items.filter(item => item.group === 'private').map(i => i.row.itemId), ['draft', 'private']);
  assert.deepEqual(items.filter(item => item.group === 'blocked').map(i => i.row.itemId), ['edited']);
  assert.deepEqual(items.filter(item => item.group === 'approval').map(i => i.row.itemId), ['installed']);
  const picks = initialPicks(items, state);
  picks.review.checked = false;
  picks.release = { checked: true, peers: [desk, mini] };
  assert.deepEqual(guideChoices(items, picks, state), [
    { itemId: 'plan', action: 'core' }, { itemId: 'review', action: 'skip' },
    { itemId: 'release', action: 'selected', deviceIds: [self, desk, mini] }, { itemId: 'docker', action: 'receive' },
    { itemId: 'legacy', action: 'core' },
  ]);
  assert.deepEqual(guideChoices(items, initialPicks(items, state, true), state),
    ['plan', 'review', 'release', 'docker', 'legacy'].map(itemId => ({ itemId, action: 'skip' })));
});

test('do not publish over local drafts, deleted copies, unverifiable releases, conflicts or customizations', () => {
  const state = guideState();
  const rows = ['draft', 'missing', 'unverified', 'diverged', 'local', 'unmanaged', 'identical'].map(id => skill(id, id, 'both'));
  rows[0].local!.revision = 'draft';
  rows[1].missing.push({ targetId: 'a', folder: 'one', location: 'claude', receiptId: 'missing' });
  rows[2].cloud.state = 'rollback';
  rows[3].relation = 'diverged';
  state.rules.local = rule({ variants: { [self]: { base: 'abc', revision: 'custom' } } });
  const copy = guideRows().find(r => r.itemId === 'installed')!.copies[0];
  rows[5].copies.push(copy);
  rows[6].copies.push({ ...copy, matchesCurrent: true });
  const items = guideItems(rows, state);
  assert.deepEqual(items.filter(i => i.checked).map(i => i.row.itemId), ['identical']);
  assert.equal(items.filter(i => i.group === 'blocked').length, 6);
});

test('a linked folder that already holds the shared or approved version needs no review', () => {
  const state = guideState();
  const link = { targetId: 'claude', location: 'claude' as const, folder: 'x', state: 'external' as const, linked: true, revision: null, receiptId: null, current: false };
  const shared = skill('shared', 'Shared', 'both'), first = skill('first', 'Not shared yet'), behind = skill('behind', 'Behind Cloud', 'both');
  shared.copies.push({ ...link, matchesCurrent: true });
  first.copies.push({ ...link, matchesApproved: true });
  // Only the approved files: once a Cloud version exists, a link must hold that one.
  behind.copies.push({ ...link, matchesApproved: true });
  const items = guideItems([shared, first, behind], state);
  assert.deepEqual(items.filter(i => i.group === 'blocked').map(i => i.row.itemId), ['behind']);
  assert.equal(items.find(i => i.row.itemId === 'shared')!.matching, true);
});

test('Manage sync preserves previous exclusions and only sends requested local changes', () => {
  const state = guideState();
  state.setup = 'complete';
  state.rules.review.excluded.push(self);
  const held = { itemId: 'docker', title: 'Docker', action: 'receive' as const, detail: 'Review an update.', problem: 'Local confirmation required', targetIds: [], revision: 'abc' };
  state.needsReview = [held, { ...held, itemId: 'release', action: 'remove' }];
  const items = guideItems(guideRows(), state), picks = initialPicks(items, state);
  assert.equal(picks.review.checked, false);
  assert.deepEqual(guideChoices(items, picks, state), []);
  picks.docker.checked = true;
  picks.release.checked = true;
  picks.review.checked = true;
  assert.deepEqual(guideChoices(items, picks, state), [
    { itemId: 'review', action: 'receive' }, { itemId: 'release', action: 'removeHere' }, { itemId: 'docker', action: 'receive' },
  ]);
});
