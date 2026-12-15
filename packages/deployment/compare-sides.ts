import type { Comparison } from './service';

/**
 * What the comparison dialog says about each side of a comparison: when each side last changed, a short note on where it came from,
 * and which side is newer, from what Kiln knows. The copy may be an earlier revision of the item (older: replacing it loses no file
 * content), an edit of what Kiln installed (newer), changed on both sides since the install, or a copy Kiln didn't write (whichever
 * changed last). The library side is the item's current revision, named as a draft when it isn't approved. Pure, so the desktop and
 * the agent that explains a comparison say the same thing.
 */
export type SideFacts = {
  /** Null when the files are identical or there is nothing to go on. */
  newer: 'copy' | 'library' | null;
  copy: { /** "Edited", "Changed" or "Same files as". */ verb: string; at: string | null; note: string };
  library: { verb: string; at: string | null; note: string };
  /** The library side's name in a sentence: the approved version, or the library draft. */
  libraryName: string;
};
type Facts = Pick<Comparison, 'files' | 'changedAt' | 'savedAt' | 'approved' | 'wrote' | 'same' | 'revision' | 'linkedTo'>;
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function compareSides(c: Facts, format = when): SideFacts {
  const { changedAt, savedAt, wrote, same } = c;
  const libraryName = c.approved ? 'the approved version' : 'the library draft';
  const library = { verb: 'Saved', at: savedAt, note: c.approved ? 'Approved in your library.' : 'A draft in your library, not approved yet.' };
  const linked = c.linkedTo ? 'A link to another folder. ' : '';
  const facts = (newer: SideFacts['newer'], copy: SideFacts['copy']): SideFacts => ({ newer, copy: { ...copy, note: linked + copy.note }, library, libraryName });
  const differs = c.files.some(f => f.status !== 'same');
  if (!differs) return facts(null, { verb: 'Changed', at: changedAt, note: `Identical to ${libraryName}.` });
  if (same && same.revision !== c.revision) return facts('library', { verb: 'Same files as the version saved', at: same.savedAt,
    note: `An older version of this skill${same.approved ? ', approved before' : ''}. It stays in the skill’s history, so replacing it loses no file content.` });
  if (wrote && wrote.revision === c.revision) return facts(changedAt ? 'copy' : null, { verb: 'Edited', at: changedAt,
    note: `Kiln installed this version here ${format(wrote.at)}; the copy was edited after that.` });
  const copyLast = Boolean(changedAt && savedAt && Date.parse(changedAt) > Date.parse(savedAt));
  const newer = changedAt && savedAt ? copyLast ? 'copy' : 'library' : null;
  if (wrote) return facts(newer, { verb: 'Edited', at: changedAt,
    note: `Kiln installed the version${wrote.savedAt ? ` saved ${format(wrote.savedAt)}` : ''} here ${format(wrote.at)}; both sides changed since.` });
  return facts(newer, { verb: 'Changed', at: changedAt, note: 'Kiln didn’t install this copy: it may be another installer’s release or your own edit.' });
}
