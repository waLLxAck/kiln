import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import { examine, type Diagnosis } from '../packages/domain/doctor';
import { withLibraryCopy } from '../packages/domain/library-copy';
import { previewSync, type SyncPreview } from '../packages/domain/sync-preview';
import type { PublishJob } from '../packages/protocol/schema';
import { initialiseRepository } from '../packages/git/standard';

process.env.KILN_ORGANISE_DELAY_MS = '3600000';
const skill = (name: string, body = 'Read the diff.') => `---\nname: ${name}\ndescription: Review a change.\n---\n\n${body}\n`;
const approve = (router: Router, item: { id: string; revision: string }) => router.approve({ id: item.id, revision: item.revision, reviewer: 'Human', scope: 'Test', note: 'Reviewed', waivedChecks: 'Fixture' });
/** Every file under a folder with its bytes, to prove nothing changed. */
function contents(folder: string, skip = /^$/) {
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
    for (const m of machines) { await m.router.publisher.idle(); await m.router.gitQueue.idle(); try { m.wb.close(); } catch { /* Closed by the test. */ } }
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

    // An open library saves its private caches by itself a few seconds after a change, which can fall between two looks.
    const caches = /^[0-9a-f]{24}\/((library|records)-cache|revisions-checked)\.json(\.[0-9a-f-]+\.tmp)?$/, look = () => [contents(b.library), contents(b.local, caches), contents(b.home)];
    const before = look();
    const preview = await b.router.call('library.previewSync', {}) as SyncPreview;
    assert.deepEqual(look(), before, 'the library, Kiln’s records and the skill folders are untouched');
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

test('doctor says when nothing can be pulled, and which skill is in the way', async () => {
  const f = pair();
  try {
    const { a } = f, b = f.clone(); let item = a.wb.create({ title: 'shared', kind: 'skill', content: skill('shared') });
    approve(a.router, item); await a.router.publisher.idle(); await b.router.call('library.sync', {});
    item = a.wb.update({ id: item.id, expect: item.revision, summary: 'Newer', value: { ...a.wb.authoring(item.id), content: skill('shared', 'Newer.') } });
    approve(a.router, item); await a.router.publisher.idle();
    assert.deepEqual(kinds(await examine(b.library, b.local)).filter(k => k.includes('github')), ['review:github-behind']);
    b.wb.update({ id: item.id, expect: b.wb.getItem(item.id).revision, summary: 'Mine', value: { ...b.wb.authoring(item.id), content: skill('shared', 'Tried here.') } });
    const found = await examine(b.library, b.local), blocked = found.problems.find(p => p.kind === 'github-blocked')!;
    assert.equal(found.blocking, 1); assert.deepEqual(blocked.items.map(i => i.id), [item.id]); assert.match(blocked.title, /can’t bring it in/);
    assert.equal(found.problems.some(p => p.kind === 'github-behind'), false);
    // GitHub's history replaced by an unrelated one: doctor says so, and still reports the rest.
    const git = (...args: string[]) => execFileSync('git', ['-C', b.library, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('push', '-q', '--force', 'origin', `${git('commit-tree', 'HEAD^{tree}', '-m', 'Unrelated')}:refs/heads/main`);
    const unrelated = await examine(b.library, b.local); assert.match(unrelated.problems.find(p => p.kind === 'github-blocked')!.title, /Git can’t compare/);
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

test('doctor and a dry run change nothing even for a library with edits Kiln has not saved, and see what this machine was asked to install', async () => {
  const f = pair();
  try {
    const { a } = f, b = f.clone();
    const item = a.wb.create({ title: 'shared', kind: 'skill', content: skill('shared') }); approve(a.router, item); await a.router.publisher.idle();
    await b.router.call('library.sync', {}); b.router.flushOrganisation(); await b.router.publisher.idle(); await b.router.fleet.idle();
    // A skill's own files may look like locks and temporary files, and are in the copy.
    const files = { 'notes.tmp': 'YQ==', 'index.lock': 'Yg==' }, odd = b.wb.create({ title: 'odd', kind: 'skill', content: skill('odd'), files });
    assert.deepEqual(await withLibraryCopy(b.library, b.local, async copy => copy.wb.getRevision(odd.id).files), files);
    // Closed, as when only the CLI runs, with its text edited in a text editor.
    b.wb.close();
    fs.appendFileSync(path.join(b.library, 'workbench/items', item.id, 'content.md'), 'Edited outside Kiln.\n');
    const before = [b.library, b.local, b.home].map(folder => contents(folder));
    const found = await examine(b.library, b.local); assert.equal(found.library, b.library);
    await previewSync(b.library, b.local, { force: true });
    assert.deepEqual([b.library, b.local, b.home].map(folder => contents(folder)), before, 'closed, so not even a cache');

    // The copy is this machine, not a new one: what was asked of it here is in its plan.
    const id = b.router.fleet.identity().id;
    assert.equal(await withLibraryCopy(b.library, b.local, async copy => copy.fleet.identity().id), id);

    // A damaged record of approvals is said in the preview too.
    fs.writeFileSync(path.join(b.wb.local, 'fleet', 'seen-approved.json'), '{');
    assert.match((await previewSync(b.library, b.local, { force: false })).warning ?? '', /can't be read/);
    // Git settings that point the copy back at the real files are refused before anything is pulled.
    execFileSync('git', ['-C', b.library, 'config', 'core.worktree', b.library], { windowsHide: true });
    await assert.rejects(previewSync(b.library, b.local, { force: false }), /elsewhere/);
    execFileSync('git', ['-C', b.library, 'config', '--unset', 'core.worktree'], { windowsHide: true });
    if (process.platform !== 'win32') {
      const refs = path.join(b.library, '.git', 'refs'); fs.renameSync(refs, `${refs}-real`); fs.symlinkSync(`${refs}-real`, refs);
      await assert.rejects(examine(b.library, b.local), /elsewhere/);
    }
  } finally { await f.close(); }
});

test('two approved skills for one folder: a dry run installs the first and skips the second, as a sync does', async () => {
  const f = pair();
  try {
    const { a } = f, b = f.clone();
    for (const [title, body] of [['one', 'First.'], ['two', 'Second.']]) approve(a.router, a.wb.create({ title, kind: 'skill', content: skill('same-folder', body) }));
    await a.router.publisher.idle();
    const outcome = (list: { result: string }[]) => list.map(e => e.result.replace('would install the', 'installed')).sort();
    const preview = await b.router.call('library.previewSync', {}) as SyncPreview;
    assert.deepEqual(outcome(preview.installs), ['installed approved revision', 'skipped: a different folder of this name is already there']);
    assert.deepEqual(outcome((await b.router.call('library.sync', {}) as { installs: { result: string }[] }).installs), outcome(preview.installs));
  } finally { await f.close(); }
});

test('doctor keeps a withdrawal that has not reached GitHub, tells a bad draft from a bad approval, and does not take a skill of one’s own for an app’s', async () => {
  const f = pair();
  try {
    const { a } = f, git = (...args: string[]) => execFileSync('git', ['-C', a.library, ...args], { encoding: 'utf8', windowsHide: true }).trim();
    a.wb.enroll({ name: 'Claude', provider: 'claude', root: a.home, scope: 'personal' });
    const kept = a.wb.create({ title: 'kept', kind: 'skill', content: skill('kept') }), withdrawn = a.wb.create({ title: 'withdrawn', kind: 'skill', content: skill('withdrawn') });
    approve(a.router, kept); approve(a.router, withdrawn); await a.router.publisher.idle();
    const url = git('remote', 'get-url', 'origin'); git('remote', 'set-url', 'origin', path.join(f.root, 'missing.git'));
    await a.router.call('approvals.unapprove', { id: withdrawn.id, revision: withdrawn.revision }); await a.router.publisher.idle();
    const [job] = a.router.publisher.list(); assert.deepEqual([job.action, job.status], ['unapprove', 'failed']);
    a.wb.setMeta({ id: withdrawn.id, expect: withdrawn.revision, deleted: true });
    a.wb.update({ id: kept.id, expect: kept.revision, summary: 'Half done', value: { ...a.wb.authoring(kept.id), content: '---\nname: kept\n---\n' } });

    const home = process.env.KILN_HOME!, vendor = path.join(home, '.claude/skills/synced/0c6f/docx'), own = path.join(home, '.agents/skills/docx');
    for (const folder of [vendor, own]) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(vendor, 'SKILL.md'), skill('docx')); fs.writeFileSync(path.join(own, 'SKILL.md'), skill('docx', 'My own.'));
    const theirs = a.wb.create({ title: 'docx', kind: 'skill', content: skill('docx'), source: 'local-import:docx' }), mine = a.wb.create({ title: 'docx', kind: 'skill', content: skill('docx', 'My own.'), source: 'local-import:docx' });

    const found = await a.router.call('library.doctor', {}) as Diagnosis;
    assert.deepEqual(found.problems.find(p => p.kind === 'push-failed')?.items.map(i => i.title), ['withdrawn']);
    assert.equal(found.problems.some(p => ['push-dead', 'invalid'].includes(p.kind)), false);
    assert.deepEqual(found.problems.find(p => p.kind === 'invalid-draft')?.items.map(i => i.id), [kept.id]);
    assert.deepEqual(found.problems.find(p => p.kind === 'vendor-drafts')?.items.map(i => i.id), [theirs.id]);
    assert.ok(mine);

    git('remote', 'set-url', 'origin', url);
    const fixed = await a.router.call('library.fix', {}) as { cleared: string[]; retried: { title: string; status: string }[] };
    assert.deepEqual([fixed.cleared, fixed.retried], [[], [{ title: 'withdrawn', status: 'done' }]]);
    assert.equal(JSON.parse(git('show', `origin/main:workbench/items/${withdrawn.id}/item.json`)).status, 'captured');
  } finally { await f.close(); }
});

test('the trash takes all or none, even when one item turns out damaged', async () => {
  const f = pair();
  try {
    // A push under way in this process is not a failed one to doctor.
    approve(f.a.router, f.a.wb.create({ title: 'pushing', kind: 'skill', content: skill('pushing') }));
    assert.deepEqual((await f.a.router.call('library.doctor', {}) as Diagnosis).problems.filter(p => p.kind.startsWith('push')), []);
    await f.a.router.publisher.idle();
    const { wb, router } = f.a, good = wb.create({ title: 'good', kind: 'prompt', content: 'Good.' }), damaged = wb.create({ title: 'damaged', kind: 'prompt', content: 'Damaged.' });
    fs.rmSync(path.join(wb.itemDir(damaged.id), 'content.md'));
    assert.throws(() => router.call('items.trash', { ids: [good.id, damaged.id] }));
    assert.equal(wb.getItem(good.id).deletedAt, null);
  } finally { await f.close(); }
});

test('a retry of an old push counts from the retry, and a failure settled by another Kiln goes away here', async () => {
  const f = pair(), other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true });
  try {
    const folder = path.join(f.a.wb.local, 'publish', 'jobs'); fs.mkdirSync(folder, { recursive: true });
    const old = new Date(Date.now() - 86_400_000).toISOString(), write = (id: string, extra: Partial<PublishJob>) => fs.writeFileSync(path.join(folder, `${id}.json`), JSON.stringify({ id, itemId: '', revision: '', title: 'Library organisation', action: 'organise', status: 'failed', message: '', composer: '', commit: '', startedAt: old, error: 'Offline', ...extra }));
    const [retried, gone] = ['6f0c4b2e-6d1f-4c0c-9a55-2f1f6a3f9b11', '6f0c4b2e-6d1f-4c0c-9a55-2f1f6a3f9b12'];
    write(retried, { status: 'pushing', pid: other.pid, attemptedAt: new Date().toISOString(), error: undefined }); write(gone, {});
    const { publisher } = new Router(f.a.wb, { composer: null });
    assert.deepEqual([publisher.list().find(j => j.id === retried)?.status, publisher.list().find(j => j.id === gone)?.status], ['pushing', 'failed']);
    fs.rmSync(path.join(folder, `${gone}.json`));
    assert.equal(publisher.list().some(j => j.id === gone), false); assert.throws(() => publisher.retry(gone), /no longer exists/);
  } finally { other.kill(); await f.close(); }
});
