import type { SyncEntry } from '../fleet/service';
import { pullFetched, type PullResult } from '../git/sync';
import { invariant } from './errors';
import { withLibraryCopy } from './library-copy';

export type SyncPreview = { dryRun: true; fetchError: string; warning?: string; pull: PullResult | { status: 'unavailable'; reason: string }; installs: (SyncEntry & { title: string })[] };

/**
 * What `kiln sync` would do here, without doing it: the real fetch, pull and install decisions run on a copy of the library
 * (library-copy.ts), so the preview follows the same rules as a sync. Skill folders are read where they are and never written (`dryRun`).
 */
export function previewSync(root: string, localRoot: string, options: { force: boolean }): Promise<SyncPreview> {
  return withLibraryCopy(root, localRoot, async (router, linked) => {
    invariant(!linked, 'COPY_UNSUPPORTED', 'This library is a linked Git worktree, so a copy of it would share its branch. Preview from the main checkout.');
    const { wb } = router;
    let pull: SyncPreview['pull'], fetchError = '';
    if (wb.repositoryState().ready) {
      fetchError = (await router.fetcher.fetch()).error;
      try { pull = await router.gitQueue.run(() => pullFetched(wb)); }
      catch (error) { pull = { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) }; }
    } else pull = { status: 'unavailable', reason: 'This library is not a Git repository on GitHub; installing what it already has.' };
    const warning = router.fleet.seenWarning();
    // Titles come along: a skill this machine hasn't pulled yet is only in the copy.
    const title = (id: string) => { try { return wb.getItem(id).title; } catch { return id; } };
    const installs = (await router.fleet.sync({ force: options.force, newApprovals: true, dryRun: true })).map(e => ({ ...e, title: title(e.itemId) }));
    return { dryRun: true, fetchError, ...(warning ? { warning } : {}), pull, installs };
  });
}
