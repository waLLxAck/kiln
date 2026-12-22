import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SyncEntry } from '../fleet/service';
import { git, gitSync } from '../git/run';
import { pullFetched, type PullResult } from '../git/sync';
import { digest } from '../storage/files';
import { invariant } from './errors';
import { Router } from './router';
import { Workbench } from './workbench';

export type SyncPreview = { dryRun: true; fetchError: string; pull: PullResult | { status: 'unavailable'; reason: string }; installs: (SyncEntry & { title: string })[] };
/** Private folders a sync never reads: account data, caches, and copies kept of replaced folders. */
const NOT_NEEDED = new Set(['agent-jobs', 'cache', 'cloud', 'publish', 'replaced', 'runs', 'search.sqlite', 'search.sqlite-shm', 'search.sqlite-wal', 'usage']);

/**
 * What `kiln sync` would do here, without doing it. The library and Kiln's private records are copied to a temporary folder and the
 * real pull and install decisions run on that copy, so the preview follows the same rules as a sync. Skill folders are read where they
 * are and never written (`dryRun`). The caller has fetched already: that is the one thing a preview changes in the real library, and
 * it only updates what Git knows of GitHub.
 */
export async function previewSync(wb: Workbench, options: { force: boolean; fetchError: string; ready: boolean }): Promise<SyncPreview> {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-sync-preview-'));
  let copy: Workbench | undefined;
  try {
    const root = path.join(folder, 'library'), privateRoot = path.join(folder, 'private'), mode = fs.constants.COPYFILE_FICLONE;
    if (options.ready) invariant(fs.lstatSync(path.join(wb.root, '.git')).isDirectory(), 'PREVIEW_UNSUPPORTED', 'This library is a linked Git worktree, so a copy of it would share its branch. Preview from the main checkout.');
    fs.cpSync(wb.root, root, { recursive: true, mode, verbatimSymlinks: true, filter: source => path.basename(source) !== '.mutation.lock' });
    fs.cpSync(wb.local, path.join(privateRoot, digest(path.resolve(root)).slice(0, 24)), { recursive: true, mode, filter: source => path.dirname(source) !== wb.local || !NOT_NEEDED.has(path.basename(source)) });
    if (options.ready) {
      // Nothing done to the copy may reach the real repository: its own Git folder, no hooks, and no remote to push to.
      const own = (await git(root, ['rev-parse', '--absolute-git-dir'])).trim();
      invariant(fs.realpathSync(own) === fs.realpathSync(path.join(root, '.git')), 'PREVIEW_UNSUPPORTED', 'This library keeps its Git data elsewhere, so it can’t be previewed on a copy.');
      gitSync(root, ['config', 'core.hooksPath', path.join(folder, 'no-hooks')]);
      for (const remote of gitSync(root, ['remote']).split('\n').filter(Boolean)) gitSync(root, ['config', `remote.${remote}.pushurl`, path.join(folder, 'nowhere')]);
    }
    copy = new Workbench(root, privateRoot);
    const router = new Router(copy, { composer: null });
    let pull: SyncPreview['pull'];
    if (options.ready) {
      try { pull = await router.gitQueue.run(() => pullFetched(copy!)); }
      catch (error) { pull = { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) }; }
    } else pull = { status: 'unavailable', reason: 'This library is not a Git repository on GitHub; installing what it already has.' };
    // Titles come along: a skill this machine hasn't pulled yet is only in the copy.
    const title = (id: string) => { try { return copy!.getItem(id).title; } catch { return id; } };
    const installs = (await router.fleet.sync({ force: options.force, newApprovals: true, dryRun: true })).map(e => ({ ...e, title: title(e.itemId) }));
    return { dryRun: true, fetchError: options.fetchError, pull, installs };
  } finally {
    copy?.close();
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}
