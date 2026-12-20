import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareSides } from '../packages/deployment/compare-sides';

// Which side is newer and what each side's card says, from the comparison's dates and the skill's history. Dates print as given.
const format = (iso: string) => iso.slice(0, 10);
const changed = [{ path: 'SKILL.md', status: 'changed' as const, text: true, library: 'a', installed: 'b', librarySize: 1, installedSize: 1 }];
const base = { files: changed, revision: 'r3', changedAt: '2026-12-13T10:00:00Z', savedAt: '2026-12-12T10:00:00Z', approved: true, wrote: null, same: null, linkedTo: null };

test('beside Kiln Cloud, the side that changed since both were the same is newer, whatever the dates say', () => {
  const cloud = (changed: 'installed' | 'library' | 'both' | 'unknown', dates = {}) => compareSides({ ...base, ...dates, cloud: { revision: 'c1', by: '', changed } }, format);
  // Published after the local edit was saved, yet the edit was made from it.
  assert.equal(cloud('installed', { changedAt: '2026-12-01T10:00:00Z' }).newer, 'copy');
  assert.equal(cloud('library').newer, 'library');
  assert.equal(cloud('unknown').newer, 'copy', 'saved here after the publication');
  assert.equal(cloud('both', { changedAt: '2026-12-01T10:00:00Z' }).newer, null, 'a later publication can carry an older text');
  assert.deepEqual([cloud('both').copyName, cloud('both').libraryName, cloud('both').library.verb], ['this machine’s version', 'the Kiln Cloud version', 'Published']);
  assert.equal(compareSides(base, format).copyName, 'the installed copy');
});

test('an identical copy has no newer side', () => {
  const sides = compareSides({ ...base, files: [{ ...changed[0], status: 'same' }] }, format);
  assert.equal(sides.newer, null);
  assert.equal(sides.copy.note, 'Identical to the approved version.');
});

test('a copy that is an earlier revision is older, and replacing it loses no file content', () => {
  const sides = compareSides({ ...base, same: { revision: 'r1', savedAt: '2026-12-01T00:00:00Z', approved: true } }, format);
  assert.equal(sides.newer, 'library');
  assert.deepEqual([sides.copy.verb, sides.copy.at], ['Same files as the version saved', '2026-12-01T00:00:00Z']);
  assert.match(sides.copy.note, /An older version of this skill, approved before\. It stays in the skill’s history, so replacing it loses no file content\./);
});

test('an edit of the version Kiln installed is newer', () => {
  const sides = compareSides({ ...base, wrote: { revision: 'r3', savedAt: '2026-12-12T10:00:00Z', at: '2026-12-12T11:00:00Z' } }, format);
  assert.equal(sides.newer, 'copy');
  assert.deepEqual([sides.copy.verb, sides.copy.at, sides.copy.note], ['Edited', '2026-12-13T10:00:00Z', 'Kiln installed this version here 2026-12-12; the copy was edited after that.']);
  assert.deepEqual([sides.library.verb, sides.library.at, sides.library.note], ['Saved', '2026-12-12T10:00:00Z', 'Approved in your library.']);
});

test('when both changed since the install, the later change is newer', () => {
  const wrote = { revision: 'r2', savedAt: '2026-12-10T00:00:00Z', at: '2026-12-10T01:00:00Z' };
  assert.equal(compareSides({ ...base, wrote }, format).newer, 'copy');
  assert.equal(compareSides({ ...base, wrote, savedAt: '2026-12-14T00:00:00Z' }, format).newer, 'library');
  assert.equal(compareSides({ ...base, wrote }, format).copy.note, 'Kiln installed the version saved 2026-12-10 here 2026-12-10; both sides changed since.');
});

test('for a copy Kiln did not write, whichever changed last is newer, and a link says so', () => {
  assert.equal(compareSides(base, format).newer, 'copy');
  assert.equal(compareSides({ ...base, changedAt: '2026-12-11T00:00:00Z' }, format).newer, 'library');
  assert.equal(compareSides({ ...base, linkedTo: '/elsewhere/skill' }, format).copy.note, 'A link to another folder. Kiln didn’t install this copy: it may be another installer’s release or your own edit.');
});

test('a draft is never called the approved version', () => {
  const sides = compareSides({ ...base, approved: false }, format);
  assert.equal(sides.libraryName, 'the library draft');
  assert.equal(sides.library.note, 'A draft in your library, not approved yet.');
});
