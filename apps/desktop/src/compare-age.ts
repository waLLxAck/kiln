import type { Comparison } from '../../../packages/deployment/service';

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/**
 * Which side of a comparison is newer, said in one sentence, from what Kiln knows: the copy is an earlier revision of the item
 * (an older version, nothing lost by replacing it), an edit of what Kiln installed (newer), both changed since the install, or,
 * for a copy Kiln didn't write, which changed last. Null when the files are identical or there is nothing to go on.
 */
export function compareAge(c: Pick<Comparison, 'files' | 'changedAt' | 'savedAt' | 'wrote' | 'same' | 'revision'>, format = when): { newer: 'copy' | 'approved'; title: string; detail: string } | null {
  if (!c.files.some(f => f.status !== 'same')) return null;
  const { changedAt, savedAt, wrote, same } = c;
  if (same && same.revision !== c.revision) return { newer: 'approved', title: 'The installed copy is an older version.',
    detail: `It holds the version saved${same.savedAt ? ` ${format(same.savedAt)}` : ' earlier'}${same.approved ? ', approved before' : ''}. `
      + `Replacing it loses nothing: that version stays in this skill’s history.` };
  if (!changedAt) return null;
  if (wrote && wrote.revision === c.revision) return { newer: 'copy', title: 'The installed copy is newer.',
    detail: `Kiln installed this version here ${format(wrote.at)}, and the copy was edited after that, last ${format(changedAt)}. Keep these changes to save the edits as a new draft.` };
  if (!savedAt) return null;
  const copyLast = Date.parse(changedAt) > Date.parse(savedAt);
  if (wrote) return { newer: copyLast ? 'copy' : 'approved', title: `Both changed since Kiln installed it. ${copyLast ? 'The copy’s edit is newer.' : 'The approved version is newer.'}`,
    detail: `Kiln installed the version${wrote.savedAt ? ` saved ${format(wrote.savedAt)}` : ''} here ${format(wrote.at)}. Since then the copy was edited, last ${format(changedAt)}, and the approved version was saved ${format(savedAt)}.` };
  return copyLast
    ? { newer: 'copy', title: 'The installed copy changed more recently.', detail: `Its files last changed ${format(changedAt)}, after the approved version was saved ${format(savedAt)}. Kiln didn’t install it, so it may be another installer’s newer release or your edit. Keep these changes to save it as a new draft.` }
    : { newer: 'approved', title: 'The approved version is newer.', detail: `It was saved ${format(savedAt)}, after the copy’s files last changed ${format(changedAt)}. Kiln didn’t install this copy.` };
}
