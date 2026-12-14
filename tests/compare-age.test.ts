import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareAge } from '../apps/desktop/src/compare-age';

// Which side is newer, from the comparison's dates and the skill's history. Dates print as given so the sentences are exact.
const format = (iso: string) => iso.slice(0, 10);
const changed = [{ path: 'SKILL.md', status: 'changed' as const, text: true, library: 'a', installed: 'b', librarySize: 1, installedSize: 1 }];
const base = { files: changed, revision: 'r3', changedAt: '2026-12-13T10:00:00Z', savedAt: '2026-12-12T10:00:00Z', approved: true, wrote: null, same: null };

test('an identical copy has nothing to explain', () => {
  assert.equal(compareAge({ ...base, files: [{ ...changed[0], status: 'same' }] }, format), null);
});

test('a copy that is an earlier revision is older, and replacing it loses no file content', () => {
  const age = compareAge({ ...base, same: { revision: 'r1', savedAt: '2026-12-01T00:00:00Z', approved: true } }, format)!;
  assert.equal(age.newer, 'library');
  assert.equal(age.title, 'The installed copy is an older version.');
  assert.match(age.detail, /version saved 2026-12-01, approved before, which stays in this skill’s history, so replacing it loses no file content\./);
});

test('an edit of the version Kiln installed is newer', () => {
  const age = compareAge({ ...base, wrote: { revision: 'r3', savedAt: '2026-12-12T10:00:00Z', at: '2026-12-12T11:00:00Z' } }, format)!;
  assert.deepEqual([age.newer, age.title], ['copy', 'The installed copy is newer.']);
  assert.match(age.detail, /installed this version here 2026-12-12, and the copy was edited after that, last 2026-12-13/);
});

test('when both changed since the install, the later change wins', () => {
  const wrote = { revision: 'r2', savedAt: '2026-12-10T00:00:00Z', at: '2026-12-10T01:00:00Z' };
  assert.equal(compareAge({ ...base, wrote }, format)!.title, 'Both changed since Kiln installed it. The copy’s edit is newer.');
  assert.equal(compareAge({ ...base, wrote, savedAt: '2026-12-14T00:00:00Z' }, format)!.title, 'Both changed since Kiln installed it. The approved version is newer.');
});

test('for a copy Kiln did not write, whichever changed last is newer', () => {
  assert.equal(compareAge(base, format)!.title, 'The installed copy changed more recently.');
  assert.equal(compareAge({ ...base, changedAt: '2026-12-11T00:00:00Z' }, format)!.title, 'The approved version is newer.');
});

test('a newer draft is never called the approved version', () => {
  const draft = { ...base, approved: false, changedAt: '2026-12-11T00:00:00Z' };
  assert.equal(compareAge(draft, format)!.title, 'The library version is newer.');
  assert.match(compareAge({ ...base, approved: false }, format)!.detail, /after the library version \(a draft, not approved yet\) was saved/);
  const wrote = { revision: 'r2', savedAt: '2026-12-10T00:00:00Z', at: '2026-12-10T01:00:00Z' };
  assert.equal(compareAge({ ...draft, wrote }, format)!.title, 'Both changed since Kiln installed it. The library version is newer.');
});
