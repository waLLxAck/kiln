import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SyncView } from '../packages/cloud/sync';
import { guideRows, guideState, desk, mini, rule, self, skill } from './guide-ui-fixture';

(globalThis as { window?: unknown }).window ??= {};
const { machineSkills, canCompareSkill, canManageSkill } = await import('../apps/desktop/src/machine-skills');

test('machine counts separate assignment from delivery, stale reports, exclusions and customizations', () => {
  const guide = guideState();
  guide.setup = 'complete';
  const rows = guideRows();
  guide.rules.review.excluded = [mini];
  guide.rules.release.variants[desk] = { base: 'a'.repeat(64), revision: 'b'.repeat(64) };
  guide.reports = {
    review: { seq: 1, devices: { [desk]: 'different' }, revisions: { [desk]: ['d'.repeat(64)] } },
    docker: { seq: 0, devices: { [desk]: 'current' }, revisions: { [desk]: ['c'.repeat(64)] } },
  };
  const { counts, skills } = machineSkills(guide, rows);
  const cell = (itemId: string, id: string) => skills.find(s => s.row.itemId === itemId)!.cells.get(id)!;
  assert.deepEqual(counts.get(desk), { assigned: 3, pending: 2, issues: 0 });
  assert.deepEqual(counts.get(mini), { assigned: 0, pending: 0, issues: 0 });
  assert.equal(cell('review', self).kind, 'current');
  assert.equal(cell('review', desk).revision, 'd'.repeat(64));
  assert.equal(cell('review', mini).exception, true);
  assert.equal(cell('release', desk).kind, 'customized');
  assert.equal(cell('release', desk).exception, true);
  assert.equal(cell('release', mini).exception, false);
  assert.equal(cell('docker', desk).kind, 'pending');
  assert.equal(cell('docker', desk).revision, undefined);
  assert.equal(cell('private', desk).assigned, false);
  assert.ok(!skills.some(s => ['draft', 'installed'].includes(s.row.itemId)));
  guide.reports.docker.seq++;
  guide.reports.review.devices[desk] = 'attention';
  assert.deepEqual(machineSkills(guide, rows).counts.get(desk), { assigned: 3, pending: 0, issues: 1 });
});

test('a missing or stale peer never contributes a column by name and no update is inferred from assignment', () => {
  const guide = guideState();
  guide.devices = guide.devices.filter(d => d.id !== desk);
  guide.devices[1].label = 'Desktop';
  guide.reports = { review: { seq: 1, devices: { [desk]: 'current' } } };
  const { counts, skills } = machineSkills(guide, [skill('review', 'Review', 'both')]);
  assert.ok(!counts.has(desk));
  assert.equal(skills[0].cells.get(mini)?.kind, 'pending');
  assert.equal(skills[0].cells.get(mini)?.revision, undefined);
});

test('compare only verified incoming and local versions with writable access, keep read-only scope inspectable', () => {
  const guide = guideState(), row = skill('review', 'Review', 'both');
  const view: SyncView = { status: 'ready', access: 'active', readOnly: false, reason: '', error: '', rows: [row], queue: [],
    library: { identity: 'library', adoptable: [], unavailable: 0 }, usage: null, github: false, holdWarnings: 0, targets: [], refreshedAt: 1 };
  const compare = () => canCompareSkill(guide, view, row);
  assert.equal(compare(), false);
  guide.rules.review = rule({ variants: { [self]: { base: 'a', revision: 'b' } } });
  guide.conflicts = ['review'];
  assert.equal(compare(), false, 'the version here is already Kiln Cloud’s');
  row.cloud.candidates = [{ ...row.cloud.current!, releaseId: 'waiting', revision: 'c'.repeat(64) }];
  assert.equal(compare(), true, 'a waiting version still differs');
  row.cloud.candidates = []; guide.conflicts = [];
  row.local!.revision = 'b'.repeat(64);
  assert.equal(compare(), true);
  delete guide.rules.review.variants[self];
  assert.equal(compare(), true);
  row.cloud.current!.readable = false;
  assert.equal(compare(), false);
  row.cloud.current!.readable = true;
  view.readOnly = true;
  assert.equal(compare(), false);
  assert.equal(canManageSkill(guide, view, row), true);
  view.access = 'closed';
  assert.equal(canManageSkill(guide, view, row), false);
  view.access = 'active'; view.readOnly = false;
  row.local!.deleted = true;
  assert.equal(compare(), false);
  assert.equal(canManageSkill(guide, view, row), false);
  assert.equal(canManageSkill(guide, view, skill('local', 'Local')), true);
});
