import fs from 'node:fs';
import path from 'node:path';
import type { Item } from '../protocol/schema';
import { gitStatus } from '../git/service';
import { mergeInProgress } from '../git/run';
import { describeOverlap, pullBlockers } from '../git/sync';
import { contentWarnings, skillName, validateContent } from './content';
import type { Router } from './router';
import { withLibraryCopy } from './library-copy';
import { localSkillRoots, vendorSkills } from './skills-import';
import { contentKey } from './revision-facts';

/**
 * One thing wrong with the library or this machine's copies, for an agent (or a person) to act on. `fix` is the next command to run.
 * `automatic`: `kiln fix` does it, because nothing of the user's is at stake. Everything else needs their decision.
 */
export type Problem = {
  kind: string;
  /** blocking: something can't sync until it is dealt with. review: needs a decision. cleanup: harmless clutter. */
  level: 'blocking' | 'review' | 'cleanup';
  title: string; cause: string; items: { id: string; title: string; detail?: string }[]; fix: string; automatic: boolean;
};
export type Diagnosis = { library: string; blocking: number; review: number; cleanup: number; problems: Problem[] };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** A failed push that can never succeed: what it was publishing is gone, or is no longer approved. */
function deadJob(router: Router, job: { action: string; itemId: string; revision: string }) {
  if (job.action === 'organise') return false;
  let item: Item | undefined; try { item = router.wb.getItem(job.itemId); } catch { return true; }
  // A withdrawal still has to reach GitHub when the item is in the trash here.
  return job.action === 'approve' && (Boolean(item.deletedAt) || !router.wb.approvals().some(a => a.itemId === job.itemId && a.revision === job.revision));
}

/** `kiln items trash` for these, in commands short enough for cmd.exe (8,191 characters), one a line: no separator works in every shell. */
const trashCommand = (items: Item[]) => Array.from({ length: Math.ceil(items.length / 200) }, (_, i) => `kiln items trash ${items.slice(i * 200, (i + 1) * 200).map(item => item.id).join(' ')}`).join('\n');

/** `kiln doctor`: fetches, then lists what is wrong. On a copy (library-copy.ts), so it changes nothing. Offline, it answers from the last fetch. */
export function examine(root: string, localRoot: string): Promise<Diagnosis & { fetchError?: string }> {
  return withLibraryCopy(root, localRoot, async (router, linked) => {
    const fetchError = linked ? 'This library is a linked Git worktree, so GitHub was not checked. Run doctor in the main checkout for that.' : router.wb.repositoryState().ready ? (await router.fetcher.fetch()).error : '';
    return { ...(fetchError ? { fetchError } : {}), ...await diagnose(router), library: root };
  });
}
/** Everything Kiln can tell is wrong, worst first. Opening the library and looking at its copies can record what is found, so use `examine` to only look. */
export async function diagnose(router: Router): Promise<Diagnosis> {
  const { wb } = router, problems: Problem[] = [], add = (problem: Problem) => { if (problem.items.length || problem.kind.startsWith('github')) problems.push(problem); };
  const skills = wb.listItems().filter(i => i.kind === 'skill'), title = new Map(skills.map(i => [i.id, i.title]));
  const approved = new Map(wb.approvals().filter(a => a.trust === 'local').sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(a => [a.itemId, a.revision]));
  const everApproved = new Set(wb.approvals(true).map(a => a.itemId)), received = new Set(router.deployments.receipts().map(r => r.itemId));

  // GitHub: the pushes waiting here and how far this checkout is from it.
  const failed = router.publisher.list().filter(j => j.status === 'failed'), dead = failed.filter(j => deadJob(router, j)), retry = failed.filter(j => !dead.includes(j));
  add({ kind: 'push-failed', level: 'blocking', title: `${plural(retry.length, 'push', 'pushes')} to GitHub failed`, cause: 'Your other machines can’t get these until they are pushed.', items: retry.map(j => ({ id: j.itemId || j.id, title: j.title, detail: j.error })), fix: 'kiln fix', automatic: true });
  add({ kind: 'push-dead', level: 'cleanup', title: `${plural(dead.length, 'failed push', 'failed pushes')} can never succeed`, cause: 'The skill was deleted or its approval withdrawn since, so there is nothing left to push.', items: dead.map(j => ({ id: j.itemId, title: j.title, detail: `${j.startedAt.slice(0, 10)}: ${j.error ?? ''}` })), fix: 'kiln fix', automatic: true });
  if (wb.repositoryState().ready) {
    const state = await gitStatus(wb.root);
    if (mergeInProgress(wb.root)) add({ kind: 'github-merge', level: 'blocking', title: 'A merge from GitHub was started and not finished', cause: 'Nothing can be pulled or pushed until it is.', items: [], fix: 'Open Kiln and finish Merge from GitHub', automatic: false });
    if (state.behind) {
      const behind = `GitHub has ${plural(state.behind, 'commit')} this machine doesn’t`, message = (error: unknown) => error instanceof Error ? error.message : String(error);
      const blockers = await pullBlockers(wb).catch(message);
      if (typeof blockers === 'string') add({ kind: 'github-blocked', level: 'blocking', title: `${behind}, and Git can’t compare the two`, cause: blockers.slice(0, 600), items: [], fix: 'Settle this in Git in the library’s folder, then run doctor again', automatic: false });
      else if (blockers.items.length || blockers.paths.length) add({ kind: 'github-blocked', level: 'blocking', title: `${behind}, and can’t bring ${state.behind === 1 ? 'it' : 'them'} in`, cause: `GitHub changed ${describeOverlap(blockers)}, which also changed here without being approved. Nothing is pulled until that is settled.`, items: blockers.items, fix: 'Read this machine’s version with `kiln items read <id> --full` and ask the user which to keep. Then open Kiln → Merge from GitHub', automatic: false });
      else add({ kind: 'github-behind', level: 'review', title: behind, cause: 'Another machine approved or organised something.', items: [], fix: 'kiln sync --dry-run, then kiln sync', automatic: false });
    }
    if (state.ahead) add({ kind: 'github-ahead', level: 'blocking', title: `${plural(state.ahead, 'commit')} here ${state.ahead === 1 ? 'has' : 'have'} not reached GitHub`, cause: 'Your other machines can’t get these until they are pushed.', items: [], fix: 'kiln sync', automatic: false });
  }

  // Installed copies against what is approved.
  const copies = router.deployments.installations().filter(c => title.has(c.itemId)), installed = new Set(copies.map(c => c.itemId));
  const about = (list: typeof copies) => list.map(c => ({ id: c.itemId, title: title.get(c.itemId)!, detail: c.destination }));
  add({ kind: 'copy-edited', level: 'review', title: 'Installed copies were edited after Kiln installed them', cause: 'A sync skips these, and your other machines don’t have the edits.', items: about(copies.filter(c => c.state === 'drifted')), fix: 'Compare the folder with `kiln items read <id> --full`. To keep the edits, save them with `kiln items update` and have the user approve', automatic: false });
  add({ kind: 'approved-differs', level: 'review', title: 'The approved version isn’t the one installed here', cause: 'Kiln doesn’t manage these folders, so work done in them never reached the library. Other machines get the approved version, which may be older.', items: about(copies.filter(c => c.state === 'external' && !c.matches && approved.has(c.itemId))).map(c => fs.existsSync(path.join(c.detail, '.git')) ? { ...c, detail: `${c.detail} (has its own Git history, which alone makes it differ)` } : c), fix: 'Compare the folder with `kiln items read <id> --full` before any other machine syncs', automatic: false });
  add({ kind: 'copy-outdated', level: 'review', title: 'Installed copies are behind the approved version', cause: 'A newer version was approved since.', items: about(copies.filter(c => c.outdated)), fix: 'kiln sync. It covers the Claude, Codex, Copilot and shared Agents folders; for any other, `kiln skills install --input` with { itemId, targetId, confirm: true }', automatic: false });

  // Text that can't be approved or installed, and links that won't work. Drafts installed nowhere can wait.
  const names = new Map<string, Item[]>(), broken: Problem['items'] = [], drafts: Problem['items'] = [], links: Problem['items'] = [];
  for (const item of skills) {
    try {
      const revision = wb.getRevision(item.id), name = (() => { try { return skillName(revision); } catch { return ''; } })() || item.title;
      names.set(name, [...(names.get(name) ?? []), item]);
      if (!approved.has(item.id) && !installed.has(item.id)) continue;
      // Other machines get the approved revision; a newer draft that isn't ready holds nothing up.
      const good = approved.get(item.id), shared = good && good !== item.revision ? wb.getRevision(item.id, good) : revision;
      const errors = good ? validateContent(shared) : [], unready = shared === revision && good ? [] : validateContent(revision), warnings = contentWarnings(shared);
      if (errors.length) broken.push({ id: item.id, title: item.title, detail: errors.join(' ') });
      if (unready.length) drafts.push({ id: item.id, title: item.title, detail: unready.join(' ') });
      if (warnings.length) links.push({ id: item.id, title: item.title, detail: warnings.join(' ') });
    } catch (error) { broken.push({ id: item.id, title: item.title, detail: error instanceof Error ? error.message : String(error) }); }
  }
  add({ kind: 'invalid', level: 'blocking', title: `${plural(broken.length, 'approved skill')} can’t be installed`, cause: 'The text breaks a rule agents need, such as a missing description.', items: broken, fix: 'Correct the text with `kiln items update <id> --file … --expect …`, then have the user approve', automatic: false });
  add({ kind: 'invalid-draft', level: 'review', title: `${plural(drafts.length, 'draft')} can’t be approved yet`, cause: 'The text breaks a rule agents need. An approved version, if there is one, still syncs.', items: drafts, fix: 'Correct the text with `kiln items update <id> --file … --expect …`', automatic: false });
  add({ kind: 'links', level: 'review', title: `${plural(links.length, 'skill links', 'skills link')} to files that won’t be there`, cause: 'They still install. The links lead nowhere on another machine.', items: links, fix: 'Name the file in the text instead of linking to it, or add it to the skill', automatic: false });

  // Drafts nobody made on purpose, and drafts that share a skill's folder name.
  const untouched = (item: Item) => !everApproved.has(item.id) && !received.has(item.id), vendor = vendorSkills();
  // The same name is not enough: a skill of the user's own can share it. It is the app's when the text matches, or when nothing here but the app has the name.
  const roots = [...new Set([...localSkillRoots(), ...copies.map(c => path.dirname(c.destination))])], ownFolder = (name: string) => roots.some(root => fs.existsSync(path.join(root, name)));
  const fromApp = (item: Item) => { const known = vendor.get(item.title); if (!known) return false; try { return known.has(contentKey(wb.getRevision(item.id))) || !ownFolder(item.title); } catch { return false; } };
  const theirs = skills.filter(i => untouched(i) && (i.source.startsWith('local-import:.replaced-') || (i.source.startsWith('local-import:') && fromApp(i))));
  add({ kind: 'vendor-drafts', level: 'cleanup', title: `${plural(theirs.length, 'draft')} of skills Claude or Codex install themselves`, cause: 'An import picked them up. The apps keep their own copies up to date, so the library doesn’t need these.', items: theirs.map(i => ({ id: i.id, title: i.title })), fix: trashCommand(theirs), automatic: false });
  const left = new Set(theirs.map(i => i.id)), clashes = [...names.values()].map(list => list.filter(i => !left.has(i.id))).filter(list => list.length > 1);
  const beside = clashes.flatMap(list => list.some(i => approved.has(i.id)) ? list.filter(untouched) : []);
  add({ kind: 'old-drafts', level: 'cleanup', title: `${plural(beside.length, 'draft')} beside an approved skill of the same name`, cause: 'Only one skill can use a folder name, and the approved one has it.', items: beside.map(i => ({ id: i.id, title: i.title, detail: `created ${i.createdAt.slice(0, 10)}` })), fix: trashCommand(beside), automatic: false });
  const undecided = clashes.filter(list => !list.some(i => approved.has(i.id)) || list.filter(i => approved.has(i.id)).length > 1).flat();
  add({ kind: 'same-name', level: 'review', title: 'Skills share a name', cause: 'Only one of each name can be installed.', items: undecided.map(i => ({ id: i.id, title: i.title, detail: `${i.status}, created ${i.createdAt.slice(0, 10)}, ${i.collection || 'no collection'}` })), fix: 'Compare them with `kiln items read <id> <id> --full`, ask which to keep, then `kiln items trash` the others', automatic: false });

  const order = { blocking: 0, review: 1, cleanup: 2 }, count = (level: Problem['level']) => problems.filter(p => p.level === level).length;
  problems.sort((a, b) => order[a.level] - order[b.level]);
  return { library: wb.root, blocking: count('blocking'), review: count('review'), cleanup: count('cleanup'), problems };
}

/** Does what `diagnose` marks automatic: clears pushes that can't succeed and retries the others. Then diagnoses again. */
export async function repair(router: Router) {
  const cleared: string[] = [], retried: string[] = [];
  for (const job of router.publisher.list().filter(j => j.status === 'failed')) {
    if (deadJob(router, job)) { router.publisher.dismiss(job.id); cleared.push(job.title); }
    else retried.push(router.publisher.retry(job.id).id);
  }
  await router.publisher.idle();
  return { cleared, retried: router.publisher.list().filter(j => retried.includes(j.id)).map(j => ({ title: j.title, status: j.status, ...(j.error ? { error: j.error } : {}) })), left: await diagnose(router) };
}
