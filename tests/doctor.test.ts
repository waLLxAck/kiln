import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import type { Diagnosis } from '../packages/domain/doctor';
import type { SyncPreview } from '../packages/domain/sync-preview';
import type { PublishJob } from '../packages/protocol/schema';
import { initialiseRepository } from '../packages/git/standard';

process.env.KILN_ORGANISE_DELAY_MS = '3600000';
const skill = (name: string, body = 'Read the diff.') => `---\nname: ${name}\ndescription: Review a change.\n---\n\n${body}\n`;
const approve = (router: Router, item: { id: string; revision: string }) => router.approve({ id: item.id, revision: item.revision, reviewer: 'Human', scope: 'Test', note: 'Reviewed', waivedChecks: 'Fixture' });
/** Every file under a folder with its bytes, to prove nothing changed. Git's record of the last fetch is allowed to. */
function contents(folder: string, skip = /\.git\/(FETCH_HEAD|ORIG_HEAD|index|refs\/remotes|logs|objects)/) {
  const found: Record<string, string> = {};
  const visit = (at: string) => { for (const e of fs.readdirSync(at, { withFileTypes: true })) { const full = path.join(at, e.name), name = path.relative(folder, full).split(path.sep).join('/'); if (skip.test(name)) continue; if (e.isDirectory()) visit(full); else found[name] = fs.readFileSync(full).toString('base64'); } };
  if (fs.existsSync(folder)) visit(folder);
  return found;
}
/** Two machines sharing one bare repository; each has its own home and private data. */
function pair() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-doctor-')), origin = path.join(root, 'origin.git'), previous = process.env.KILN_HOME;
  process.env.KILN_HOME = path.join(root, 'vendor-home');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', origin], { windowsHide: true });
  const created = initialiseRepository({ parent: path.join(root, 'a'), name: 'library' }); assert.ok(created.committed, created.message);
  execFileSync('git', ['-C', created.root, 'remote', 'add', 'origin', origin], { windowsHide: true });
  execFileSync('git', ['-C', created.root, 'config', 'core.autocrlf', 'false'], { windowsHide: true });
  execFileSync('git', ['-C', created.root, 'push', '-q', '-u', 'origin', 'HEAD'], { windowsHide: true, stdio: 'ignore' });
  const machines: { wb: Workbench; router: Router }[] = [];
  const machine = (name: string, library: string) => {
    const home = path.join(root, name, 'home'), local = path.join(root, name, 'private'); fs.mkdirSync(home, { recursive: true });
    const wb = new Workbench(library, local), router = new Router(wb, { composer: null }); machines.push({ wb, router });
    return { home, library, local, wb, router, claude: (skillName: string) => path.join(home, '.claude', 'skills', skillName, 'SKILL.md') };
  };
  const a = machine('a', created.root);
  const clone = () => { const library = path.join(root, 'b', 'library'); execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, library], { windowsHide: true }); const b = machine('b', library); b.wb.enroll({ name: 'Claude', provider: 'claude', root: b.home, scope: 'personal' }); return b; };
  return { root, a, clone, async close() {
    if (previous === undefined) delete process.env.KILN_HOME; else process.env.KILN_HOME = previous;
    for (const m of machines) { await m.router.publisher.idle(); await m.router.gitQueue.idle(); m.wb.close(); }
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 });
  } };
}
const kinds = (d: Diagnosis) => d.problems.map(p => `${p.level}:${p.kind}`);

test('a dry run says what a sync would do, matches the sync that follows, and changes nothing', async () => {
  const f = pair();
  try {
    const { a } = f, b = f.clone();
    const fresh = a.wb.create({ title: 'fresh', kind: 'skill', content: skill('fresh') }), taken = a.wb.create({ title: 'taken', kind: 'skill', content: skill('taken') });
    let updated = a.wb.create({ title: 'updated', kind: 'skill', content: skill('updated') });
    approve(a.router, updated); await a.router.publisher.idle();
    await b.router.call('library.sync', {}); b.router.flushOrganisation(); await b.router.publisher.idle();
    updated = a.wb.update({ id: updated.id, expect: updated.revision, summary: 'Newer', value: { ...a.wb.getRevision(updated.id), content: skill('updated', 'Newer.') } });
    for (const item of [updated, fresh, taken]) approve(a.router, item);
    await a.router.publisher.idle();
    assert.deepEqual(a.router.publisher.list().filter(j => j.status !== 'done').map(j => [j.title, j.error]), []);
    fs.mkdirSync(path.dirname(b.claude('taken')), { recursive: true }); fs.writeFileSync(b.claude('taken'), skill('taken', 'Mine.'));

    const before = [b.library, b.local, b.home].map(folder => contents(folder));
    const preview = await b.router.call('library.previewSync', {}) as SyncPreview;
    assert.deepEqual([b.library, b.local, b.home].map(folder => contents(folder)), before, 'the library, Kiln’s records and the skill folders are untouched');
    assert.equal(preview.pull.status, 'pulled');
    const outcome = Object.fromEntries(preview.installs.map(e => [e.title, e.result]));
    assert.deepEqual(outcome, { fresh: 'would install the approved revision', taken: 'skipped: a different folder of this name is already there', updated: 'would update to the approved revision' });
    const forced = await b.router.call('library.previewSync', { force: true }) as SyncPreview;
    assert.equal(forced.installs.find(e => e.title === 'taken')!.result, 'would replace: a different folder of this name is already there');
    assert.equal(fs.readFileSync(b.claude('taken'), 'utf8'), skill('taken', 'Mine.'));

    const synced = await b.router.call('library.sync', {}) as { installs: { itemId: string; result: string }[] };
    assert.deepEqual(Object.fromEntries(synced.installs.map(e => [b.wb.getItem(e.itemId).title, e.result])), { fresh: 'installed approved revision', taken: outcome.taken, updated: 'installed approved revision' });
  } finally { await f.close(); }
});

test('doctor names what is wrong and its command; fix clears only what cannot matter', async () => {
  const f = pair();
  try {
    const { a } = f; a.wb.enroll({ name: 'Claude', provider: 'claude', root: a.home, scope: 'personal' });
    assert.deepEqual(await a.router.call('library.doctor', {}), { library: a.wb.root, blocking: 0, review: 0, cleanup: 0, problems: [] });

    // A push that failed for a skill since deleted, and the app's own skills picked up by an import.
    const gone = a.wb.create({ title: 'gone', kind: 'skill', content: skill('gone') });
    approve(a.router, gone); await a.router.publisher.idle();
    const [job] = a.router.publisher.list(), file = path.join(a.wb.local, 'publish', 'jobs', `${job.id}.json`);
    a.wb.unapprove({ id: gone.id, revision: gone.revision }); a.wb.setMeta({ id: gone.id, expect: gone.revision, deleted: true });
    fs.writeFileSync(file, JSON.stringify({ ...job, commit: '', status: 'failed', error: 'This item no longer exists.' }));
    fs.mkdirSync(path.join(process.env.KILN_HOME!, '.claude/skills/synced/0c6f/docx'), { recursive: true });
    fs.writeFileSync(path.join(process.env.KILN_HOME!, '.claude/skills/synced/0c6f/docx/SKILL.md'), skill('docx'));
    const docx = a.wb.create({ title: 'docx', kind: 'skill', content: skill('docx'), source: 'local-import:docx' }), mine = a.wb.create({ title: 'docx', kind: 'skill', content: skill('docx', 'My own.'), source: 'Personal' });
    // Approved, but the folder here was worked on since and Kiln never managed it.
    const older = a.wb.create({ title: 'older', kind: 'skill', content: skill('older', 'See [docs](../../docs/CLI.md).') });
    approve(a.router, older); await a.router.publisher.idle();
    fs.mkdirSync(path.dirname(a.claude('older')), { recursive: true }); fs.writeFileSync(a.claude('older'), skill('older', 'Improved here.'));
    const draft = a.wb.create({ title: 'older', kind: 'skill', content: skill('older', 'From long ago.') });

    const router = new Router(a.wb, { composer: null });
    const found = await router.call('library.doctor', {}) as Diagnosis, of = (kind: string) => found.problems.find(p => p.kind === kind)!;
    assert.deepEqual(kinds(found), ['review:approved-differs', 'review:links', 'cleanup:push-dead', 'cleanup:vendor-drafts', 'cleanup:old-drafts']);
    assert.deepEqual(of('approved-differs').items.map(i => i.detail), [path.dirname(a.claude('older'))]);
    assert.deepEqual(of('vendor-drafts').items.map(i => i.id), [docx.id], 'a skill of the user’s own with that name is not one of them');
    assert.equal(of('vendor-drafts').fix, `kiln items trash ${docx.id}`);
    assert.deepEqual(of('old-drafts').items.map(i => i.id), [draft.id]);

    const fixed = await router.call('library.fix', {}) as { cleared: string[]; retried: unknown[]; left: Diagnosis };
    assert.deepEqual([fixed.cleared, fixed.retried], [['gone'], []]);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(kinds(fixed.left), ['review:approved-differs', 'review:links', 'cleanup:vendor-drafts', 'cleanup:old-drafts'], 'whatever is the user’s stays for them to decide');

    assert.throws(() => router.call('items.trash', { ids: [docx.id, older.id] }), /“older” is approved/);
    assert.equal(a.wb.getItem(docx.id).deletedAt, null, 'all or none');
    assert.deepEqual(router.call('items.trash', { ids: [docx.id] }), [{ id: docx.id, title: 'docx', trashed: true }]);
    router.call('items.trash', { ids: [docx.id], restore: true });
    assert.equal(a.wb.getItem(docx.id).deletedAt, null); assert.equal(a.wb.getItem(mine.id).deletedAt, null);
  } finally { await f.close(); }
});

test('a push another running Kiln has under way is not taken for abandoned', async () => {
  const f = pair(), other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true });
  try {
    const jobs = path.join(f.a.wb.local, 'publish', 'jobs'), id = '6f0c4b2e-6d1f-4c0c-9a55-2f1f6a3f9b10', file = path.join(jobs, `${id}.json`);
    const job: PublishJob = { id, itemId: '', revision: '', title: 'Library organisation', action: 'organise', status: 'pushing', message: '', composer: '', commit: '', startedAt: new Date().toISOString(), pid: other.pid };
    fs.mkdirSync(jobs, { recursive: true }); fs.writeFileSync(file, JSON.stringify(job));
    const router = new Router(f.a.wb, { composer: null });
    assert.equal(router.publisher.list().find(j => j.id === id)!.status, 'pushing');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).status, 'pushing', 'the CLI starting does not fail the app’s push');
    const exited = new Promise(resolve => other.once('exit', resolve)); other.kill(); await exited;
    assert.equal(router.publisher.list().find(j => j.id === id)!.status, 'failed');
  } finally { other.kill(); await f.close(); }
});

test('an approval is pushed after another machine wrote installs.json, whether this machine has one of its own or not', async () => {
  const f = pair();
  try {
    const { a } = f, b = f.clone();
    const publish = async (m: { wb: Workbench; router: Router }, name: string) => { const item = m.wb.create({ title: name, kind: 'skill', content: skill(name) }); approve(m.router, item); await m.router.publisher.idle(); return item; };
    const failures = (m: { router: Router }) => m.router.publisher.list().filter(j => j.status !== 'done').map(j => j.error);
    const first = await publish(a, 'first');
    await b.router.call('library.sync', {}); b.router.flushOrganisation(); await b.router.publisher.idle();
    assert.equal(fs.existsSync(path.join(a.library, 'workbench/installs.json')), false, 'nothing was ever installed on A');
    const second = await publish(a, 'second');
    assert.deepEqual(failures(a), []);
    assert.deepEqual(a.wb.installs(), { [first.id]: ['claude'] }, 'A has B’s list now');

    // Both machines change the list before either pulls: both wishes survive.
    b.wb.setInstall(first.id, 'codex', true); await publish(b, 'third'); await b.router.call('library.sync', {}); b.router.flushOrganisation(); await b.router.publisher.idle();
    a.wb.setInstall(second.id, 'claude', true); await publish(a, 'fourth');
    assert.deepEqual(failures(a), []);
    assert.deepEqual([a.wb.installs()[first.id], a.wb.installs()[second.id]], [['claude', 'codex'], ['claude']]);
  } finally { await f.close(); }
});
