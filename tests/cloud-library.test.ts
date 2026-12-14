import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SyncView } from '../packages/cloud/sync';
import { desk, guideRows, guideState, mini, skill } from './guide-ui-fixture';

(globalThis as { window?: unknown }).window ??= {};
const { cloudOnlyRows, filterCloudRows, libraryGuide, matchesDistribution, SkillBadges, SkillMachines } = await import('../apps/desktop/src/LibraryCloud');

test('All skills retains non-skills and unclassified rows. Specific scopes use only matched skill IDs.', () => {
  const guide = guideState();
  const rows = new Map(guideRows().map(r => [r.itemId, r]));
  const local = (id: string) => ({ id, kind: 'skill' as const });
  const prompt = { id: 'private', kind: 'prompt' as const };
  assert.ok(matchesDistribution('all', guide, rows, prompt));
  assert.ok(matchesDistribution('all', guide, rows, local('unknown')));
  assert.ok(!matchesDistribution('local', guide, rows, prompt));
  assert.ok(!matchesDistribution('local', guide, rows, local('unknown')));
  assert.ok(matchesDistribution('local', guide, rows, local('private')));
  assert.ok(matchesDistribution('core', guide, rows, local('review')));
  assert.ok(!matchesDistribution('selected', guide, rows, local('review')));
  assert.ok(!matchesDistribution('selected', guide, rows, local('docker')));
  assert.match(renderToStaticMarkup(createElement(SkillBadges, { guide })), /Status unknown/);
});

test('Cloud-only discovery combines verified scope with terms, kind and copy filters without duplicating a local ID', () => {
  const guide = guideState(), blocked = skill('blocked', 'Blocked', 'cloud'), unreadable = skill('unreadable', 'Unreadable', 'cloud');
  blocked.can.review = 'Unavailable';
  unreadable.cloud.current!.readable = false;
  const rows = new Map([...guideRows(), blocked, unreadable, skill('legacy', 'Legacy', 'cloud')].map(r => [r.itemId, r]));
  assert.deepEqual(filterCloudRows(guide, cloudOnlyRows(rows, [{ id: 'docker' }]), 'all', [], '').map(r => r.itemId), ['release', 'legacy']);
  assert.deepEqual(filterCloudRows(guide, cloudOnlyRows(rows, []), 'selected', [{ facet: 'kind', value: 'skill' }, { facet: 'state', value: 'none' }], 'NOTES rel').map(r => r.itemId), ['release']);
  assert.equal(filterCloudRows(guide, cloudOnlyRows(rows, []), 'core', [], '').length, 0);
  assert.equal(filterCloudRows(guide, cloudOnlyRows(rows, []), 'local', [], '').length, 0);
  for (const facet of ['tag', 'status', 'collection', 'is', 'kind', 'state'] as const)
    assert.equal(filterCloudRows(guide, cloudOnlyRows(rows, []), 'all', [{ facet, value: 'other' }], '').length, 0);
});

test('device details separate confirmed versions, saved customizations and unreported or stale copies', () => {
  const guide = guideState(), row = skill('review', 'Review', 'both');
  guide.rules.review.variants[mini] = { revision: 'b'.repeat(64), base: 'c'.repeat(64) };
  guide.reports = { review: { seq: row.cloud.seq, devices: { [desk]: 'current' }, revisions: { [desk]: ['a'.repeat(64)] } } };
  const render = () => renderToStaticMarkup(createElement(SkillMachines, { guide, row }));
  const html = render();
  assert.match(html, /Work laptop.*Desktop.*Mac mini/);
  assert.match(html, /Desktop.*Reported .*aaaaaaaa/);
  assert.match(html, /Saved customization .*bbbbbbbb.*based on .*cccccccc/);
  guide.reports.review.seq++;
  assert.doesNotMatch(render(), /Reported <code/);
  assert.match(render(), /Desktop.*Version unknown/);
  assert.match(renderToStaticMarkup(createElement(SkillBadges, { guide, row, revision: 'changed' })), /Status unknown/);
});

test('unknown or closed access hides the catalog while read-only accounts can still inspect it', () => {
  const guide = guideState(), view = { status: 'ready', readOnly: true, access: 'active' } as SyncView;
  assert.equal(libraryGuide({ guide, view }), guide);
  for (const access of ['unknown', 'closed'] as const) assert.equal(libraryGuide({ guide, view: { ...view, access } }), null);
  assert.equal(libraryGuide({ guide, view: null }), null);
  assert.equal(libraryGuide({ guide: { ...guide, setup: 'unavailable' }, view }), null);
});
