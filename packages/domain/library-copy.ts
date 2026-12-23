import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activeJobs } from '../git/publish';
import { git, gitSync } from '../git/run';
import { digest, removeFolder } from '../storage/files';
import { invariant } from './errors';
import { Router } from './router';
import { Workbench } from './workbench';

/** Private folders neither a diagnosis nor a preview reads: account data, caches, and copies kept of replaced folders. */
const NOT_NEEDED = new Set(['agent-jobs', 'cache', 'cloud', 'publish/runs', 'publish/snapshots', 'replaced', 'runs', 'search.sqlite', 'search.sqlite-shm', 'search.sqlite-wal', 'usage']);
/** Locks and half-written files (storage/files.ts) of a Kiln or Git at work right now, by path inside the library. A skill's own files can end in .lock or .tmp. */
const inFlight = (file: string) => file === 'workbench/.mutation.lock' || /^\.git\/.*\.lock$/.test(file) || /\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/.test(file);
/** Whether a Git folder has links in it, which would lead a copy back to the original. Hooks may be linked: a copy runs none. */
const hasLinks = (folder: string): boolean => fs.readdirSync(folder, { withFileTypes: true }).some(e => e.isSymbolicLink() || (e.isDirectory() && e.name !== 'hooks' && hasLinks(path.join(folder, e.name))));

const inside = (root: string, file: string) => path.relative(root, file).split(path.sep).join('/');

/**
 * Runs `use` on a temporary copy of a library and of Kiln's private records for it, for answers that must not change either: merely
 * opening a library saves edits made outside Kiln, and looking at installed copies records what it finds. Skill folders are not
 * copied; `use` may read them and must not write them. Nothing done to the copy can reach the real repository or GitHub.
 *
 * `linked`: the library is a linked Git worktree, whose Git data the copy would share, so the copy is left without Git.
 */
export async function withLibraryCopy<T>(root: string, localRoot: string, use: (router: Router, linked: boolean) => Promise<T>): Promise<T> {
  root = path.resolve(root);
  invariant(fs.existsSync(path.join(root, 'workbench')), 'NOT_FOUND', `There is no Kiln library at ${root}.`);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-library-copy-'));
  let copy: Workbench | undefined;
  try {
    const to = path.join(folder, 'library'), privateRoot = path.join(folder, 'private'), mode = fs.constants.COPYFILE_FICLONE;
    const dotGit = fs.lstatSync(path.join(root, '.git'), { throwIfNoEntry: false }), linked = Boolean(dotGit && !dotGit.isDirectory());
    fs.cpSync(root, to, { recursive: true, mode, verbatimSymlinks: true, filter: source => { const file = inside(root, source); return !inFlight(file) && !(linked && file === '.git'); } });
    fs.mkdirSync(privateRoot, { recursive: true });
    // A push this very process has under way would look abandoned in the copy, and there is nothing to say about it yet.
    const running = new Set([...activeJobs].map(id => `publish/jobs/${id}.json`));
    const local = path.join(localRoot, digest(root).slice(0, 24)), identity = path.join(localRoot, 'machine.json');
    if (fs.existsSync(local)) fs.cpSync(local, path.join(privateRoot, digest(path.resolve(to)).slice(0, 24)), { recursive: true, mode, filter: source => { const file = inside(local, source); return !inFlight(file) && !NOT_NEEDED.has(file) && !running.has(file); } });
    // What this machine was asked to install is recorded under its own ID.
    if (fs.existsSync(identity)) fs.copyFileSync(identity, path.join(privateRoot, 'machine.json'));
    if (dotGit && !linked) {
      // Its own Git folder and its own files (core.worktree can name others), no hooks, and no remote to push to.
      const real = (file: string) => fs.realpathSync.native(file), [own, files] = (await git(to, ['rev-parse', '--absolute-git-dir', '--show-toplevel'])).trim().split(/\r?\n/);
      invariant(real(own) === real(path.join(to, '.git')) && real(files) === real(to) && !hasLinks(path.join(to, '.git')), 'COPY_UNSUPPORTED', 'This library’s Git settings keep its files or Git data elsewhere, so it can’t be checked on a copy.');
      gitSync(to, ['config', 'core.hooksPath', path.join(folder, 'no-hooks')]);
      for (const remote of gitSync(to, ['remote']).split('\n').filter(Boolean)) gitSync(to, ['config', `remote.${remote}.pushurl`, path.join(folder, 'nowhere')]);
    }
    copy = new Workbench(to, privateRoot);
    return await use(new Router(copy, { composer: null }), linked);
  } finally {
    copy?.close();
    // The answer is worth having even when something holds the copy open; say where the copy is, because it holds private data.
    await removeFolder(folder).catch(error => console.error(JSON.stringify({ schemaVersion: 1, warning: `Kiln could not remove its temporary copy at ${folder}: ${error instanceof Error ? error.message : error}` })));
  }
}
