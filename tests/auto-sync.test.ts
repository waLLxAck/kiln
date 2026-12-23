import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import { initialiseRepository } from '../packages/git/standard';
import { conflicts, finishMerge, mergeFetched, resolveItemConflict } from '../packages/git/conflicts';
import { pullFetched, type PullResult } from '../packages/git/sync';
import type { Item } from '../packages/protocol/schema';

process.env.KILN_ORGANISE_DELAY_MS = '20';
const skill = (name: string, extra = '') => `---\nname: ${name}\ndescription: Review a change for correctness and clear evidence.\n---\n\n# Procedure\nRead the diff. Verify claims.${extra}\n`;
const approveArgs = (item: { id: string; revision: string }) => ({ id: item.id, revision: item.revision, reviewer: 'Human', scope: 'Test', note: 'Reviewed', waivedChecks: 'Fixture' });
const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
type Side = ReturnType<typeof open>;
function open(library: string, local: string) {
  const wb = new Workbench(library, local);
  const router = new Router(wb, { composer: null, describer: null });
  return { wb, router, library, git: (...args: string[]) => run(library, ...args) };
}
/** One library pushed to a bare local "GitHub", and a second machine that cloned it. */
function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Kiln sync '));
  const created = initialiseRepository({ parent: root, name: 'library' }); assert.ok(created.committed, created.message);
  const origin = path.join(root, 'origin.git'); execFileSync('git', ['init', '--bare', '--initial-branch=main', origin], { windowsHide: true });
  run(created.root, 'config', 'core.autocrlf', 'false'); run(created.root, 'remote', 'add', 'origin', origin); run(created.root, 'push', '-u', 'origin', 'HEAD');
  const a = open(created.root, path.join(root, 'private-a'));
  const other = path.join(root, 'other'); execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, other], { windowsHide: true });
  const b = open(other, path.join(root, 'private-b'));
  return { root, origin, a, b, close() { a.wb.close(); b.wb.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}
async function publish(side: Side, title: string, name: string, collection = 'Personal') {
  const item = side.wb.create({ title, kind: 'skill', content: skill(name), collection });
  side.router.approve(approveArgs(item)); await side.router.publisher.idle();
  const job = side.router.publisher.list()[0]; assert.equal(job.status, 'done', job.error);
  return side.wb.getItem(item.id);
}
async function edit(side: Side, item: Item, extra: string) {
  return side.router.call('items.update', { id: item.id, expect: side.wb.getItem(item.id).revision, summary: 'Draft', value: { ...side.wb.authoring(item.id), content: skill(side.wb.getRevision(item.id).content.match(/name: (\S+)/)![1], extra) } }) as Item;
}
async function catchUp(side: Side) { await side.router.fetcher.fetch(); return await side.router.call('sync.pull') as PullResult; }
/** Every byte and modification time under an item folder, to prove a draft was not touched. */
function folderState(dir: string) {
  const state: Record<string, string> = {};
  const walk = (folder: string) => { for (const entry of fs.readdirSync(folder, { withFileTypes: true })) { const full = path.join(folder, entry.name); if (entry.isDirectory()) walk(full); else state[path.relative(dir, full)] = `${fs.readFileSync(full).toString('base64')}@${fs.statSync(full).mtimeMs}`; } };
  walk(dir); return state;
}

test('behind counts commits another machine pushed, after a background fetch', async () => {
  const w = world();
  try {
    assert.equal(w.a.wb.snapshot().git.behind, 0);
    await publish(w.b, 'From the laptop', 'from-the-laptop');
    assert.equal(w.a.wb.snapshot().git.behind, 0, 'nothing is known before a fetch');
    const status = await w.a.router.call('sync.fetch', { maxAgeMs: 0 }) as { error: string; fetchedAt: string | null };
    assert.equal(status.error, ''); assert.ok(status.fetchedAt);
    assert.equal(w.a.wb.snapshot().git.behind, 1);
    assert.equal(w.a.wb.snapshot().git.ahead, 0);
    // A recent attempt is not repeated.
    const again = await w.a.router.call('sync.fetch', { maxAgeMs: 60_000 }) as { checkedAt: string };
    assert.equal(again.checkedAt, (w.a.router.call('sync.status') as { checkedAt: string }).checkedAt);
  } finally { w.close(); }
});

test('an unreachable GitHub is recorded quietly and never throws', async () => {
  const w = world();
  try {
    w.a.git('remote', 'set-url', 'origin', path.join(w.root, 'missing.git'));
    const status = await w.a.router.call('sync.fetch') as { error: string; fetching: boolean };
    assert.ok(status.error, 'the failure is kept for the top bar'); assert.equal(status.fetching, false);
  } finally { w.close(); }
});

test('a pull beside drafts of other items keeps every draft byte-identical', async () => {
  const w = world();
  try {
    const published = await publish(w.a, 'Published here', 'published-here');
    assert.equal((await catchUp(w.b)).status, 'pulled');
    const draft = w.a.wb.create({ title: 'Brand new draft', kind: 'prompt', content: 'Only on this machine' });
    await edit(w.a, published, '\nA local edit.');
    const before = { draft: folderState(w.a.wb.itemDir(draft.id)), edited: folderState(w.a.wb.itemDir(published.id)) };
    const incoming = await publish(w.b, 'Made on the laptop', 'made-on-the-laptop');
    const result = await catchUp(w.a);
    assert.deepEqual(result, { status: 'pulled', count: 1 });
    assert.deepEqual(folderState(w.a.wb.itemDir(draft.id)), before.draft);
    assert.deepEqual(folderState(w.a.wb.itemDir(published.id)), before.edited);
    assert.ok(w.a.wb.snapshot().items.some(i => i.id === incoming.id), 'the pulled item shows at once');
    assert.equal(w.a.wb.getItem(published.id).status, 'captured', 'the local edit is still a draft');
    assert.equal(w.a.wb.snapshot().git.behind, 0);
  } finally { w.close(); }
});

test('a pull that would touch an item with a draft here is refused and names it', async () => {
  const w = world();
  try {
    const shared = await publish(w.a, 'Shared skill', 'shared-skill');
    await catchUp(w.b);
    await edit(w.a, shared, '\nEdited on the desktop.');
    const before = folderState(w.a.wb.itemDir(shared.id)), head = w.a.git('rev-parse', 'HEAD');
    const theirs = await edit(w.b, w.b.wb.getItem(shared.id), '\nEdited on the laptop.');
    w.b.router.approve(approveArgs(theirs)); await w.b.router.publisher.idle();
    const result = await catchUp(w.a);
    assert.equal(result.status, 'blocked');
    assert.deepEqual(result.status === 'blocked' && result.items, [{ id: shared.id, title: 'Shared skill' }]);
    assert.deepEqual(folderState(w.a.wb.itemDir(shared.id)), before);
    assert.equal(w.a.git('rev-parse', 'HEAD'), head);
    await assert.rejects(() => mergeFetched(w.a.wb), (error: Error & { code?: string }) => error.code === 'GIT_DIRTY' && /“Shared skill”/.test(error.message));
    assert.throws(() => w.a.git('rev-parse', '-q', '--verify', 'MERGE_HEAD'), 'no merge was started');
    assert.deepEqual(folderState(w.a.wb.itemDir(shared.id)), before);
  } finally { w.close(); }
});

test('an item that already holds what GitHub brings never holds up a pull, and nothing kept only here is lost', async () => {
  const w = world();
  try {
    const known = await publish(w.a, 'Known', 'known'); await catchUp(w.b);
    // The laptop publishes two newer versions with a new file, a brand-new skill, and one more the desktop has nothing of.
    const versions: Item[] = [];
    for (const text of ['\nSecond.', '\nThird.']) {
      const value = { ...w.b.wb.authoring(known.id), content: skill('known', text), files: { 'notes.md': Buffer.from(text).toString('base64') } };
      versions.push(w.b.wb.update({ id: known.id, expect: w.b.wb.getItem(known.id).revision, summary: 'Newer', value }));
      w.b.router.approve(approveArgs(versions.at(-1)!)); await w.b.router.publisher.idle();
    }
    const other = await publish(w.b, 'Other', 'other');
    const arrive = (revision: string) => w.a.wb.update({ id: known.id, expect: w.a.wb.getItem(known.id).revision, summary: 'Arrived another way', value: { ...w.a.wb.authoring(known.id), content: w.b.wb.getRevision(known.id, revision).content, files: w.b.wb.getRevision(known.id, revision).files } });

    // An edit of the user's own, then the laptop's second version: behind GitHub, but nothing in it is only here.
    const mine = await edit(w.a, known, '\nTried something.');
    assert.equal(arrive(versions[0].revision).revision, versions[0].revision);
    // Edited in a text editor since: that is a draft, and it stays exactly as it is.
    const content = path.join(w.a.wb.itemDir(known.id), 'content.md'), saved = fs.readFileSync(content);
    await w.a.router.fetcher.fetch(); fs.appendFileSync(content, 'Not saved yet.\n');
    const before = folderState(w.a.wb.itemDir(known.id));
    assert.equal((await pullFetched(w.a.wb)).status, 'blocked'); assert.deepEqual(folderState(w.a.wb.itemDir(known.id)), before);
    fs.writeFileSync(content, saved);
    // A file Git may not overwrite elsewhere refuses the merge: everything taken out of its way comes back.
    const strange = path.join(w.a.wb.itemDir(other.id), 'revisions', `${other.revision}.json`); fs.mkdirSync(path.dirname(strange), { recursive: true }); fs.writeFileSync(strange, '{}');
    const bytes = () => Object.fromEntries(Object.entries(folderState(w.a.wb.itemDir(known.id))).map(([file, state]) => [file, state.split('@')[0]])), untouched = bytes();
    assert.equal((await pullFetched(w.a.wb)).status, 'blocked'); assert.deepEqual(bytes(), untouched);
    fs.rmSync(w.a.wb.itemDir(other.id), { recursive: true });

    assert.equal((await pullFetched(w.a.wb)).status, 'pulled');
    assert.equal(w.a.wb.getItem(known.id).revision, versions[1].revision); assert.equal(w.a.wb.getItem(known.id).status, 'approved');
    assert.ok(w.a.wb.getItem(other.id)); assert.ok(w.a.wb.isSaved(known.id));
    assert.match(w.a.wb.getRevision(known.id, mine.revision).content, /Tried something/, 'the user’s own version stays in the history');
    assert.doesNotMatch(w.a.git('status', '--porcelain'), /items\/[^/]+\/(item|content|files)/);

    // Exactly GitHub's version here already, moved to a collection here: GitHub's files, this machine's place.
    const next = w.b.wb.update({ id: known.id, expect: versions[1].revision, summary: 'Newest', value: { ...w.b.wb.authoring(known.id), content: skill('known', '\nFourth.') } });
    w.b.router.approve(approveArgs(next)); await w.b.router.publisher.idle();
    arrive(next.revision); w.a.wb.moveItems({ ids: [known.id], collection: 'Mine' });
    assert.equal((await catchUp(w.a)).status, 'pulled');
    assert.deepEqual([w.a.wb.getItem(known.id).revision, w.a.wb.getItem(known.id).status, w.a.wb.getItem(known.id).collection], [next.revision, 'approved', 'Mine']);
  } finally { w.close(); }
});

test('a version GitHub only recorded again holds up neither a draft here nor this machine’s own note of it', async () => {
  const w = world();
  try {
    const drafted = await publish(w.a, 'Drafted', 'drafted'), kept = await publish(w.a, 'Kept', 'kept'), third = await publish(w.a, 'Third', 'third'); await catchUp(w.b);
    // The laptop's repair saved the same versions again, under its own name and time, and approved something else.
    const file = (side: Side, item: Item) => path.join(side.wb.itemDir(item.id), 'revisions', `${item.revision}.json`);
    const record = (side: Side, item: Item, author: string) => fs.writeFileSync(file(side, item), JSON.stringify({ ...JSON.parse(fs.readFileSync(file(side, item), 'utf8')), author }, null, 2) + '\n');
    for (const item of [drafted, kept, third]) record(w.b, item, 'laptop');
    w.b.git('add', '-A'); w.b.git('-c', 'user.name=Laptop', '-c', 'user.email=laptop@example.com', 'commit', '-qm', 'Record again'); w.b.git('push', '-q');
    const fresh = await publish(w.b, 'Fresh', 'fresh');

    const draft = await edit(w.a, drafted, '\nNot approved yet.'); record(w.a, kept, 'desktop');
    // Bytes that are not that version are a real difference, and stay in the way.
    const good = fs.readFileSync(file(w.a, third)); fs.writeFileSync(file(w.a, third), JSON.stringify({ ...JSON.parse(good.toString('utf8')), content: 'Something else' }));
    await w.a.router.fetcher.fetch();
    const refused = await pullFetched(w.a.wb); assert.deepEqual(refused.status === 'blocked' && refused.items.map(i => i.title), ['Third']);
    assert.match(fs.readFileSync(file(w.a, kept), 'utf8'), /desktop/, 'nothing was touched');
    fs.writeFileSync(file(w.a, third), good);

    assert.equal((await pullFetched(w.a.wb)).status, 'pulled');
    assert.ok(w.a.wb.getItem(fresh.id));
    assert.equal(w.a.wb.getItem(drafted.id).revision, draft.revision); assert.match(w.a.wb.getRevision(drafted.id).content, /Not approved yet/); assert.ok(w.a.wb.isSaved(drafted.id));
    for (const item of [drafted, kept, third]) assert.match(fs.readFileSync(file(w.a, item), 'utf8'), /"laptop"/);
  } finally { w.close(); }
});

test('an approval withdrawn here holds the pull, and files put aside come back when one can’t be written', async () => {
  const w = world();
  try {
    const known = await publish(w.a, 'Known', 'known'); await catchUp(w.b);
    const next = w.b.wb.update({ id: known.id, expect: known.revision, summary: 'Newer', value: { ...w.b.wb.authoring(known.id), content: skill('known', '\nSecond.'), files: { 'docs/a.md': 'YQ==', 'more/b.md': 'Yg==' } } });
    w.b.router.approve(approveArgs(next)); await w.b.router.publisher.idle();
    const here = w.a.wb.update({ id: known.id, expect: known.revision, summary: 'Arrived', value: { ...w.a.wb.authoring(known.id), content: w.b.wb.getRevision(known.id).content, files: w.b.wb.getRevision(known.id).files } });
    assert.equal(here.revision, next.revision);
    await w.a.router.fetcher.fetch();
    const bytes = () => Object.fromEntries(Object.entries(folderState(w.a.wb.itemDir(known.id))).map(([file, state]) => [file, state.split('@')[0]])), before = bytes();
    const locked = path.join(w.a.wb.itemDir(known.id), 'files', 'more');
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      fs.chmodSync(locked, 0o555);
      try { await assert.rejects(pullFetched(w.a.wb), /EACCES/); } finally { fs.chmodSync(locked, 0o755); }
      assert.deepEqual(bytes(), before);
    }
    w.a.wb.approve(approveArgs(here)); w.a.wb.unapprove({ id: known.id, revision: here.revision });
    assert.equal((await pullFetched(w.a.wb)).status, 'blocked', 'GitHub’s approval doesn’t undo the withdrawal');
    w.a.wb.approve(approveArgs(here));
    assert.equal((await pullFetched(w.a.wb)).status, 'pulled', 'approved again since');
  } finally { w.close(); }
});

test('an item in the trash here stays there and lets GitHub’s newer version in; going back to an old version is still the user’s', async () => {
  const w = world();
  try {
    const thrown = await publish(w.a, 'Thrown away', 'thrown-away'), reverted = await publish(w.a, 'Reverted', 'reverted'), first = reverted.revision;
    await catchUp(w.b);
    const newer = async (item: Item, text: string) => { const next = await edit(w.b, item, text); w.b.router.approve(approveArgs(next)); await w.b.router.publisher.idle(); return next; };
    const second = await newer(reverted, '\nSecond.'); await catchUp(w.a);
    w.a.wb.setMeta({ id: thrown.id, expect: thrown.revision, deleted: true });
    const latest = await newer(thrown, '\nNewer.');
    assert.deepEqual(await catchUp(w.a), { status: 'pulled', count: 1 });
    assert.equal(w.a.wb.getItem(thrown.id).revision, latest.revision); assert.ok(w.a.wb.getItem(thrown.id).deletedAt, 'still in the trash');

    const back = w.a.wb.update({ id: reverted.id, expect: second.revision, summary: 'Back', value: { ...w.a.wb.authoring(reverted.id), content: w.a.wb.getRevision(reverted.id, first).content } });
    assert.equal(back.revision, first); await newer(reverted, '\nThird.');
    assert.equal((await catchUp(w.a)).status, 'blocked'); assert.equal(w.a.wb.getItem(reverted.id).revision, first);
  } finally { w.close(); }
});

test('an item approved here still pulls: bookkeeping-only changes to item.json are not drafts', async () => {
  const w = world();
  try {
    const shared = await publish(w.a, 'Approved here', 'approved-here');
    await catchUp(w.b);
    assert.ok(w.a.git('status', '--porcelain').includes(`${shared.id}/item.json`), 'approving leaves item.json differing from the published copy');
    const theirs = await edit(w.b, w.b.wb.getItem(shared.id), '\nImproved on the laptop.');
    w.b.router.approve(approveArgs(theirs)); await w.b.router.publisher.idle();
    assert.deepEqual(await catchUp(w.a), { status: 'pulled', count: 1 });
    assert.equal(w.a.wb.getItem(shared.id).revision, theirs.revision);
    assert.equal(w.a.wb.getItem(shared.id).status, 'approved');
  } finally { w.close(); }
});

test('a pull merges by itself beside drafts when no item changed on both sides, then pushes what was waiting', async () => {
  const w = world();
  try {
    w.a.git('remote', 'set-url', 'origin', path.join(w.root, 'missing.git'));
    await w.a.router.approve(approveArgs(w.a.wb.create({ title: 'Local approval', kind: 'skill', content: skill('local-approval') }))); await w.a.router.publisher.idle();
    assert.equal(w.a.router.publisher.list()[0].status, 'failed');
    w.a.git('remote', 'set-url', 'origin', w.origin);
    const incoming = await publish(w.b, 'From GitHub', 'from-github');
    const draft = w.a.wb.create({ title: 'Secret draft', kind: 'prompt', content: 'Private working notes' });
    const before = folderState(w.a.wb.itemDir(draft.id));
    const result = await catchUp(w.a);
    assert.deepEqual(result, { status: 'merged', count: 1 });
    assert.deepEqual(folderState(w.a.wb.itemDir(draft.id)), before);
    const merged = w.a.git('diff', '--name-only', 'HEAD^1', 'HEAD');
    assert.match(merged, new RegExp(incoming.id));
    assert.doesNotMatch(merged, new RegExp(draft.id));
    assert.ok(w.a.wb.snapshot().items.some(i => i.id === incoming.id), 'the merged item shows at once');
    assert.equal(run(w.origin, 'rev-parse', 'HEAD'), w.a.git('rev-parse', 'HEAD'), 'the merge and the waiting approval reached GitHub');
    assert.ok(w.a.router.publisher.list().every(j => j.status === 'done'), 'the failed approval is done now that GitHub has it');
    const tracked = w.a.git('ls-files', 'workbench/activity').split('\n').filter(Boolean);
    assert.ok(tracked.every(file => JSON.parse(fs.readFileSync(path.join(w.a.library, file), 'utf8')).itemId !== draft.id), 'draft activity stays local');
    assert.match(w.a.git('status', '--porcelain'), new RegExp(draft.id), 'the draft is still uncommitted');
  } finally { w.close(); }
});

test('an approval whose push GitHub refuses fetches, merges and pushes again by itself', async () => {
  const w = world();
  try {
    const incoming = await publish(w.b, 'From the laptop', 'from-the-laptop');
    // This machine has not fetched: it approves on top of an older commit, and GitHub refuses the first push.
    const ours = await publish(w.a, 'From the desktop', 'from-the-desktop');
    assert.equal(run(w.origin, 'rev-parse', 'HEAD'), w.a.git('rev-parse', 'HEAD'));
    for (const id of [incoming.id, ours.id]) assert.ok(run(w.origin, 'show', `HEAD:workbench/items/${id}/item.json`));
    assert.ok(w.a.wb.snapshot().items.some(i => i.id === incoming.id));
    // When the last fetch already knew, the approval is built on GitHub's commits instead: no merge commit.
    const third = await publish(w.b, 'Third', 'third-skill'), github = run(w.origin, 'rev-parse', 'HEAD');
    await w.a.router.fetcher.fetch();
    await publish(w.a, 'Fourth', 'fourth-skill');
    assert.equal(w.a.git('rev-parse', 'HEAD^@'), github, 'one parent: GitHub’s commit');
    assert.equal(run(w.origin, 'rev-parse', 'HEAD'), w.a.git('rev-parse', 'HEAD'));
    assert.ok(w.a.wb.snapshot().items.some(i => i.id === third.id));
  } finally { w.close(); }
});

test('a waiting approval never replaces a newer version of its item that another machine pushed', async () => {
  const w = world();
  try {
    const shared = await publish(w.a, 'Shared', 'shared-skill');
    await catchUp(w.b);
    const theirs = await edit(w.b, w.b.wb.getItem(shared.id), '\nImproved on the laptop.');
    w.b.router.approve(approveArgs(theirs)); await w.b.router.publisher.idle();
    await w.a.router.fetcher.fetch();
    // This machine withdraws its approval of the older revision, knowing GitHub has a newer one of the same item.
    w.a.router.unapprove({ id: shared.id, revision: shared.revision, reason: 'Withdrawn' }); await w.a.router.publisher.idle();
    const published = JSON.parse(run(w.origin, 'show', `HEAD:workbench/items/${shared.id}/item.json`)) as Item;
    assert.equal(published.revision, theirs.revision, 'GitHub keeps the laptop’s revision');
    assert.equal(published.status, 'approved');
  } finally { w.close(); }
});

test('desired installs and collections changed on both machines are merged, not called drafts', async () => {
  const w = world();
  try {
    const one = await publish(w.a, 'One', 'one-skill'), two = await publish(w.a, 'Two', 'two-skill');
    await catchUp(w.b);
    const installs = (side: Side) => path.join(side.wb.canonical, 'installs.json');
    // The laptop publishes an install of One and a new collection.
    w.b.wb.setInstall(one.id, 'claude', true); w.b.wb.createCollection({ name: 'Laptop' });
    w.b.git('add', '--', 'workbench/installs.json', 'workbench/workbench.json'); w.b.git('commit', '-q', '-m', 'Laptop organisation'); w.b.git('push', '-q');
    // This machine has unpublished edits to the same files: an install of Two and its own collection.
    w.a.wb.setInstall(two.id, 'codex', true); w.a.wb.createCollection({ name: 'Desktop' });
    const result = await catchUp(w.a);
    assert.deepEqual(result, { status: 'pulled', count: 1 });
    assert.deepEqual(JSON.parse(fs.readFileSync(installs(w.a), 'utf8')), { [one.id]: ['claude'], [two.id]: ['codex'] }, 'both installs are wanted');
    const collections = (JSON.parse(fs.readFileSync(path.join(w.a.wb.canonical, 'workbench.json'), 'utf8')) as { collections: string[] }).collections;
    assert.ok(collections.includes('Laptop') && collections.includes('Desktop'), collections.join(', '));
    assert.deepEqual(JSON.parse(w.a.git('show', 'HEAD:workbench/installs.json')), { [one.id]: ['claude'] }, 'this machine’s edit is still only local');
    // The same when both sides committed them: the merge combines the manifests key by key.
    w.a.git('add', '--', 'workbench/installs.json', 'workbench/workbench.json'); w.a.git('commit', '-q', '-m', 'Desktop organisation');
    w.b.wb.setInstall(two.id, 'claude', true); w.b.git('add', '--', 'workbench/installs.json'); w.b.git('commit', '-q', '-m', 'Laptop install'); w.b.git('push', '-q');
    const second = await catchUp(w.a);
    assert.equal(second.status, 'merged');
    assert.deepEqual(JSON.parse(run(w.origin, 'show', 'HEAD:workbench/installs.json')), { [one.id]: ['claude'], [two.id]: ['claude', 'codex'] });
  } finally { w.close(); }
});

test('Merge from GitHub merges manifests by itself and leaves only the contested item to choose', async () => {
  const w = world();
  try {
    const { id } = await divergedApprovals(w, async shared => {
      w.a.wb.setInstall(shared, 'codex', true);
      w.b.wb.setInstall(shared, 'claude', true); w.b.git('add', '--', 'workbench/installs.json'); w.b.git('commit', '-q', '-m', 'Laptop install'); w.b.git('push', '-q');
    });
    const listed = conflicts(w.a.wb);
    assert.deepEqual(listed.otherPaths, []);
    resolveItemConflict(w.a.wb, { id, choice: 'theirs' });
    await w.a.router.call('git.finishMerge');
    assert.equal(run(w.origin, 'rev-parse', 'HEAD'), w.a.git('rev-parse', 'HEAD'), 'the finished merge is pushed');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.a.wb.canonical, 'installs.json'), 'utf8'))[id], ['claude', 'codex'], 'GitHub’s install and the one waiting here');
    assert.deepEqual(JSON.parse(w.a.git('show', 'HEAD:workbench/installs.json'))[id], ['claude'], 'the one waiting here is not in the merge commit');
  } finally { w.close(); }
});

test('organisation of published items is committed alone: never drafts, never draft content', async () => {
  const w = world();
  try {
    const first = await publish(w.a, 'First', 'first-skill'), second = await publish(w.a, 'Second', 'second-skill'), edited = await publish(w.a, 'Edited', 'edited-skill');
    const draft = w.a.wb.create({ title: 'Draft only', kind: 'prompt', content: 'Draft words' });
    await edit(w.a, edited, '\nUnapproved change.');
    const head = w.a.git('rev-parse', 'HEAD');
    // A reorder touching every row, a move of several items and a new collection in quick succession make one commit.
    w.a.router.call('items.reorder', { ids: [second.id, draft.id, first.id, edited.id] });
    w.a.router.call('items.move', { ids: [first.id, draft.id, edited.id], collection: 'Reviews' });
    w.a.router.call('collections.create', { name: 'Later' });
    await new Promise(resolve => setTimeout(resolve, 80));
    await w.a.router.publisher.idle();
    const jobs = w.a.router.publisher.list().filter(j => j.action === 'organise');
    assert.equal(jobs.length, 1); assert.equal(jobs[0].status, 'done', jobs[0].error);
    assert.equal(w.a.git('rev-list', '--count', `${head}..HEAD`), '1', 'one commit');
    const files = w.a.git('show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort();
    assert.deepEqual(files, [`workbench/items/${first.id}/item.json`, `workbench/items/${second.id}/item.json`, 'workbench/workbench.json'].sort());
    assert.match(w.a.git('log', '-1', '--format=%s'), /^Organise library: 2 items, collections$/);
    assert.equal(JSON.parse(w.a.git('show', `HEAD:workbench/items/${first.id}/item.json`)).collection, 'Reviews');
    assert.equal(run(w.origin, 'rev-parse', 'HEAD'), w.a.git('rev-parse', 'HEAD'), 'pushed');
    const status = w.a.git('status', '--porcelain');
    assert.doesNotMatch(status, new RegExp(`${first.id}/item.json`), 'the committed file matches the working one');
    assert.match(status, new RegExp(draft.id)); assert.match(status, new RegExp(`${edited.id}/content.md`));
    assert.equal(JSON.parse(w.a.git('show', `HEAD:workbench/items/${edited.id}/item.json`)).revision, edited.revision, 'the draft revision stays local');
    // Nothing new to publish: no further job.
    w.a.router.call('items.move', { ids: [first.id], collection: 'Reviews' });
    assert.equal(w.a.router.flushOrganisation(), null);
  } finally { w.close(); }
});

test('an organisation push that fails offline shows as failed until a later one reaches GitHub', async () => {
  const w = world();
  try {
    const item = await publish(w.a, 'Moved offline', 'moved-offline');
    w.a.git('remote', 'set-url', 'origin', path.join(w.root, 'missing.git'));
    w.a.router.call('items.move', { ids: [item.id], collection: 'Travel' });
    assert.ok(w.a.router.flushOrganisation()); await w.a.router.publisher.idle();
    const [failed] = w.a.router.publisher.list();
    assert.equal(failed.action, 'organise'); assert.equal(failed.status, 'failed'); assert.ok(failed.commit, 'committed locally');
    w.a.git('remote', 'set-url', 'origin', w.origin);
    w.a.router.call('items.move', { ids: [item.id], collection: 'Home' });
    assert.ok(w.a.router.flushOrganisation()); await w.a.router.publisher.idle();
    assert.ok(w.a.router.publisher.list().every(j => j.status === 'done'), 'the earlier failure is superseded');
    assert.equal(run(w.origin, 'rev-parse', 'HEAD'), w.a.git('rev-parse', 'HEAD'));
    assert.equal(JSON.parse(run(w.origin, 'show', `HEAD:workbench/items/${item.id}/item.json`)).collection, 'Home');
  } finally { w.close(); }
});

test('desired installs of published items are published by themselves', async () => {
  const w = world();
  try {
    const item = await publish(w.a, 'Installed skill', 'installed-skill');
    const home = path.join(w.root, 'agent home'); fs.mkdirSync(home);
    const target = w.a.wb.enroll({ name: 'Codex', root: home, provider: 'codex', scope: 'personal', profile: 'Personal' });
    const head = w.a.git('rev-parse', 'HEAD');
    w.a.router.call('skills.install', { itemId: item.id, targetId: target.id, confirm: true });
    assert.ok(w.a.router.flushOrganisation());
    await w.a.router.publisher.idle();
    assert.equal(w.a.git('rev-list', '--count', `${head}..HEAD`), '1');
    assert.deepEqual(w.a.git('show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean), ['workbench/installs.json']);
    assert.deepEqual(Object.keys(JSON.parse(w.a.git('show', 'HEAD:workbench/installs.json'))), [item.id]);
  } finally { w.close(); }
});

test('Approve & install after keeping publishes the desired install when the kept revision was already approved', async () => {
  const w = world();
  try {
    const item = await publish(w.a, 'Kept skill', 'kept-skill');
    const home = path.join(w.root, 'agent home'); fs.mkdirSync(home);
    const target = w.a.wb.enroll({ name: 'Claude', root: home, provider: 'claude', scope: 'personal', profile: 'Personal' });
    const folder = path.join(home, '.claude', 'skills', 'kept-skill'); fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'SKILL.md'), skill('kept-skill', '\nWritten by hand.'));
    const kept = w.a.router.call('deploy.keepCopy', { itemId: item.id, targetId: target.id, expect: item.revision }) as { revision: string };
    w.a.router.approve(approveArgs({ id: item.id, revision: kept.revision })); await w.a.router.publisher.idle();
    const head = w.a.git('rev-parse', 'HEAD');
    const adopted = w.a.router.call('deploy.approveKept', { itemId: item.id, targetId: target.id, expect: kept.revision }) as { approved: boolean };
    assert.equal(adopted.approved, false, 'already approved, so no approve job carries installs.json');
    assert.ok(w.a.router.flushOrganisation());
    await w.a.router.publisher.idle();
    assert.equal(w.a.git('rev-list', '--count', `${head}..HEAD`), '1');
    assert.deepEqual(w.a.git('show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean), ['workbench/installs.json']);
    assert.deepEqual(Object.keys(JSON.parse(w.a.git('show', 'HEAD:workbench/installs.json'))), [item.id]);
  } finally { w.close(); }
});

/** Both machines approve different revisions of one item; this machine's approval never reached GitHub. */
async function divergedApprovals(w: ReturnType<typeof world>, before?: (id: string) => Promise<void>) {
  const shared = await publish(w.a, 'Contested', 'contested');
  await catchUp(w.b);
  w.a.git('remote', 'set-url', 'origin', path.join(w.root, 'missing.git'));
  const ours = await edit(w.a, shared, '\nDesktop wording.');
  w.a.router.approve(approveArgs(ours)); await w.a.router.publisher.idle();
  w.a.git('remote', 'set-url', 'origin', w.origin);
  const theirs = await edit(w.b, w.b.wb.getItem(shared.id), '\nLaptop wording.');
  w.b.router.approve(approveArgs(theirs)); await w.b.router.publisher.idle();
  await before?.(shared.id);
  assert.equal((await catchUp(w.a)).status, 'diverged');
  const result = await mergeFetched(w.a.wb);
  assert.ok(result.items.some(i => i.id === shared.id), 'the item conflicts');
  return { id: shared.id, ours, theirs };
}

test('resolving a conflict with an approved side keeps its trusted approval', async () => {
  const w = world();
  try {
    const { id, theirs } = await divergedApprovals(w);
    resolveItemConflict(w.a.wb, { id, choice: 'theirs' });
    const item = w.a.wb.getItem(id);
    assert.equal(item.revision, theirs.revision); assert.equal(item.status, 'approved');
    assert.ok(w.a.wb.approvals().some(a => a.itemId === id && a.revision === theirs.revision && a.trust === 'local'));
    assert.equal(conflicts(w.a.wb).items.length, 0);
  } finally { w.close(); }
});

test('finishing a merge commits only the conflict records about the items it conflicted on', async () => {
  const w = world();
  try {
    const { id } = await divergedApprovals(w);
    // A record left behind by an earlier, abandoned merge, about an item this merge never touched.
    const other = w.a.wb.create({ title: 'Untouched draft', kind: 'prompt', content: 'Working notes' });
    w.a.wb.record('conflict_resolved', 'Selected ours after comparing diverging revisions', other.id);
    resolveItemConflict(w.a.wb, { id, choice: 'theirs' });
    finishMerge(w.a.wb);
    const committed = w.a.git('diff', '--name-only', 'HEAD^1', 'HEAD', '--', 'workbench/activity').split('\n').filter(Boolean).map(file => JSON.parse(fs.readFileSync(path.join(w.a.library, file), 'utf8')) as { kind: string; itemId: string | null });
    assert.deepEqual(committed.filter(r => r.kind === 'conflict_resolved').map(r => r.itemId), [id]);
    assert.ok(committed.every(r => r.itemId !== other.id), 'the stray record stays local');
    assert.match(w.a.git('status', '--porcelain', '--untracked-files=all', '--', 'workbench/activity'), /\?\? workbench\/activity\//, 'and uncommitted');
  } finally { w.close(); }
});

test('an approval that is not trusted here is not kept', async () => {
  const w = world();
  try {
    const { id, theirs } = await divergedApprovals(w);
    // Treat GitHub's approval as imported: shown as history, never trusted.
    for (const approval of w.a.wb.approvals().filter(a => a.revision === theirs.revision)) fs.writeFileSync(path.join(w.a.wb.canonical, 'approvals', `${approval.id}.json`), JSON.stringify({ ...approval, trust: 'imported' }, null, 2) + '\n');
    resolveItemConflict(w.a.wb, { id, choice: 'theirs' });
    assert.equal(w.a.wb.getItem(id).status, 'captured');
  } finally { w.close(); }
});

