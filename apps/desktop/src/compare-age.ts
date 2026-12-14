import type { Comparison } from '../../../packages/deployment/service';

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/**
 * Which side of a comparison is newer, said in one sentence, from what Kiln knows: the copy is an earlier revision of the item
 * (an older version: replacing it loses no file content), an edit of what Kiln installed (newer), both changed since the install,
 * or, for a copy Kiln didn't write, which changed last. The other side is the item's current revision, named as a draft when it
 * isn't approved. Null when the files are identical or there is nothing to go on.
 */
export function compareAge(c: Pick<Comparison, 'files' | 'changedAt' | 'savedAt' | 'approved' | 'wrote' | 'same' | 'revision'>, format = when): { newer: 'copy' | 'library'; title: string; detail: string } | null {
  if (!c.files.some(f => f.status !== 'same')) return null;
  const { changedAt, savedAt, wrote, same } = c;
  const name = c.approved ? 'the approved version' : 'the library version (a draft, not approved yet)';
  const Name = c.approved ? 'The approved version' : 'The library version';
  if (same && same.revision !== c.revision) return { newer: 'library', title: 'The installed copy is an older version.',
    detail: `Its files are the version saved${same.savedAt ? ` ${format(same.savedAt)}` : ' earlier'}${same.approved ? ', approved before' : ''}, `
      + `which stays in this skill’s history, so replacing it loses no file content.` };
  if (!changedAt) return null;
  if (wrote && wrote.revision === c.revision) return { newer: 'copy', title: 'The installed copy is newer.',
    detail: `Kiln installed this version here ${format(wrote.at)}, and the copy was edited after that, last ${format(changedAt)}. Keep these changes to save the edits as a new draft.` };
  if (!savedAt) return null;
  const copyLast = Date.parse(changedAt) > Date.parse(savedAt);
  if (wrote) return { newer: copyLast ? 'copy' : 'library', title: `Both changed since Kiln installed it. ${copyLast ? 'The copy’s edit is newer.' : `${Name} is newer.`}`,
    detail: `Kiln installed the version${wrote.savedAt ? ` saved ${format(wrote.savedAt)}` : ''} here ${format(wrote.at)}. Since then the copy was edited, last ${format(changedAt)}, and ${name} was saved ${format(savedAt)}.` };
  return copyLast
    ? { newer: 'copy', title: 'The installed copy changed more recently.', detail: `Its files last changed ${format(changedAt)}, after ${name} was saved ${format(savedAt)}. Kiln didn’t install it, so it may be another installer’s newer release or your edit. Keep these changes to save it as a new draft.` }
    : { newer: 'library', title: `${Name} is newer.`, detail: `It was saved ${format(savedAt)}, after the copy last changed ${format(changedAt)}. Kiln didn’t install this copy.` };
}
