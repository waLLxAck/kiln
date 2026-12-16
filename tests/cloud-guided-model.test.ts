import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyIssues, guideChoices, guideItems, initialPicks } from '../apps/desktop/src/guided-model';
import { guideRows, guideState, desk, mini, rule, self, skill } from './guide-ui-fixture';
import { bulkProblem } from '../packages/cloud/guided-policy';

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

test('each copy that blocks setup says where it is and what is wrong, and only a copy-blocked skill offers Resolve', () => {
  const state = guideState(), base = guideRows().find(r => r.itemId === 'review')!.copies[0];
  const make = (id: string, copy?: Partial<typeof base>) => {
    const row = skill(id, id, 'both');
    if (copy) row.copies.push({ ...base, receiptId: null, current: false, ...copy });
    return row;
  };
  const edited = make('edited', { state: 'drifted', receiptId: 'owned' }), different = make('different', { state: 'external' });
  const unmanaged = make('unmanaged', { state: 'external', matchesApproved: true }), linked = make('linked', { state: 'external', linked: true });
  const gone = make('gone'), drafted = make('drafted', { state: 'drifted', receiptId: 'owned' });
  gone.missing.push({ targetId: 'agents', location: 'agents', folder: 'gone', receiptId: 'old' });
  drafted.local!.revision = 'draft';
  assert.deepEqual([edited, different, unmanaged, linked, gone].map(row => copyIssues(row).map(i => [i.kind, i.text])), [
    [['edited', 'Edited in the Claude folder after Kiln installed it.']],
    [['different', 'The copy in the Claude folder differs from your approved version and wasn’t installed by Kiln.']],
    [['unmanaged', 'The copy in the Claude folder wasn’t installed by Kiln, so sync can’t update it.']],
    [['linked', 'A link in the Claude folder points to a copy Kiln doesn’t manage.']],
    [['missing', 'The copy in the Agents folder was moved or deleted.']],
  ]);
  const items = guideItems([edited, different, unmanaged, linked, gone, drafted], state);
  assert.deepEqual(items.map(i => [i.row.itemId, i.group, i.resolve?.targetId]), [
    ['edited', 'blocked', 'claude'], ['different', 'blocked', 'claude'], ['unmanaged', 'blocked', 'claude'],
    ['linked', 'blocked', 'claude'], ['gone', 'blocked', 'agents'],
    // A draft blocks first: the copy is not what the row asks about, so it opens in Library instead.
    ['drafted', 'blocked', undefined],
  ]);
  edited.copies.push({ ...base, targetId: 'agents', location: 'agents', state: 'drifted' });
  assert.equal(guideItems([edited], state)[0].detail, 'Edited in the Claude folder after Kiln installed it. (and 1 more)');
});

test('a link to another copy listed here is checked through that copy, even with an old receipt of its own', () => {
  const base = guideRows().find(r => r.itemId === 'review')!.copies[0];
  const row = skill('layered', 'Layered', 'both');
  row.copies.push({ ...base, targetId: 'agents', location: 'agents', state: 'external', receiptId: null, current: false });
  // Kiln once installed into Claude's folder, which is now a link to the Agents copy: the old receipt reads as edited.
  row.copies.push({ ...base, state: 'drifted', linked: true, via: 'agents', receiptId: 'old', current: false });
  assert.deepEqual(copyIssues(row).map(i => [i.kind, i.targetId]), [['different', 'agents']]);
  row.copies[0] = { ...row.copies[0], matchesCurrent: true };
  assert.deepEqual(copyIssues(row), []);
  assert.equal(bulkProblem(row, undefined, self), '');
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

test('a version approved here and newer than the shared one offers its Publish review, never "Open in Library" alone', () => {
  const state = guideState();
  const newer = skill('newer', 'Newer here', 'both'), unshared = skill('scripts', 'Has scripts', 'local');
  newer.relation = 'local-newer';
  state.rules.newer = rule({ scope: 'selected', included: [self] });
  state.needsReview = [{ itemId: 'scripts', title: 'Has scripts', action: 'publish', revision: null, targetIds: [],
    problem: 'Review scripts and executable files before publishing it.', detail: '', review: 'publish' }];
  const items = guideItems([newer, unshared], state);
  assert.deepEqual(items.map(i => [i.row.itemId, i.group, i.review, i.detail]), [
    ['newer', 'blocked', 'publish', 'Newer here than in Kiln Cloud. Publish it to update the shared version.'],
    ['scripts', 'blocked', 'publish', 'Review scripts and executable files before publishing it.'],
  ]);
  // Removed from Core: publishing would not bring it back.
  state.rules.newer.scope = 'removed';
  assert.equal(guideItems([newer], state)[0].review, undefined);
});
