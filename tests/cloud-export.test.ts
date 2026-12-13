/** Export with the desktop worker and the real release functions on convex-test. No deployment or external transport. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Backend } from '../apps/desktop/backend';
import { CloudSync, type ExportBatchResult, type SyncDeps } from '../packages/cloud/sync';
import { headMemoryKey, MapHeadMemory, NO_PRIOR, ReleaseClient, type ReleaseHttp, type ServedHead } from '../packages/cloud/releases';
import { sealBundle, type PortableBundle } from '../packages/cloud/bundles';
import { releaseItemKey, releaseLibraryId } from '../packages/protocol/releases';
import { EXPORT_LIMITS, exportBytesBound, exportFileName, planExportBatches } from '../packages/cloud/export-plan';
import { ExportText, exportEntry, writeNewFile } from '../packages/domain/cloud-export';
import type { Item } from '../packages/protocol/schema';
import { asToken, backend } from './cloud-fixture';
import { add, admit, digest, machine, until, uuid, type Machine } from './cloud-machines';
import { TestCloud } from './cloud-transport';
import { skill } from './cloud-sync-desk';

type Plan = Awaited<ReturnType<CloudSync['exportPreview']>>;
const temporary = () => fs.mkdtempSync(path.join(process.env.KILN_TEST_TMP ?? os.tmpdir(), 'kiln-export-'));
const worker = (root: string, name: string) => new Backend(path.join(root, name), path.join(root, 'private'), () => {}, { node: process.execPath, script: '' }, { workerFile: path.resolve('apps/desktop/backend-worker.ts') });

async function fixture(t: TestContext, count: number) {
  const root = temporary(), db = backend(), cloud = new TestCloud(db);
  const device = (name: string) => machine(cloud, { scope: digest('1'), library: null, locations: [], copies: [], skills: [] }, { folder: path.join(root, name) });
  const a = device('first'), b = device('second');
  let local = worker(root, 'library');
  let sync: CloudSync | undefined;
  t.after(async () => {
    sync?.close();
    await Promise.all([a.service.close(), b.service.close(), local.close()]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  await add(cloud, db, a, 'First', 'user_export');
  await until(cloud, () => Boolean(a.service.libraryAccess()?.keys(1)), 'the first library key');
  if (count > 60) { await add(cloud, db, b, 'Second', 'user_export'); await admit(cloud, a, b); }
  const rpc = (method: string, args: unknown = {}) => local.call('rpc', method, args);
  const item: Item = await rpc('items.create', { kind: 'skill', title: 'Archived skill', collection: 'Examples', content: skill('archive', 'Read the notes.'), files: { 'notes.txt': Buffer.from('Ä plain attachment').toString('base64') } });
  await rpc('approvals.approve', { id: item.id, revision: item.revision, reviewer: 'private-reviewer', scope: 'here', note: 'private-note', waivedChecks: 'private-waiver' });
  const ref = { itemId: item.id, revision: item.revision };
  const { bundle }: { bundle: PortableBundle } = await rpc('cloudLocal.freeze', { ...ref, expect: (await rpc('cloudLocal.previewFreeze', ref)).digest, confirm: true });
  const failed = new Set<string>(), suggestions: string[] = [], logs: string[] = [];
  let downloads = 0;
  const http = (_site: string, token: () => Promise<string | null>): ReleaseHttp => async request => {
    if (request.method === 'GET') {
      downloads++;
      if (failed.has(request.query.release)) return new Response(null, { status: 404 });
    }
    const bearer = await token();
    assert.ok(bearer);
    return (await asToken(db, bearer)).fetch(request.path + '?' + new URLSearchParams(request.query), { method: request.method, ...(request.body ? { body: request.body as unknown as BodyInit } : {}) });
  };
  const client = (m: Machine) => {
    const owner = m.service.ownerSession()!;
    return new ReleaseClient({ ...m.service.libraryAccess()!, transport: owner.transport, http: http('', owner.token) });
  };
  const clients = count > 60 ? [client(a), client(b)] : [client(a)];
  const accountId = a.service.ownerSession()!.accountId;
  const publish = async (n: number, library = bundle.library) => {
    const author = clients[n % clients.length], item = uuid(n);
    const prepared = author.prepare({ library: releaseLibraryId(accountId, library), itemKey: releaseItemKey(accountId, library, item) });
    const ciphertext = sealBundle({ ...bundle, library, item }, prepared.contentKey, prepared.context);
    const revision = { schemaVersion: 1 as const, library, item, revision: bundle.revision, hashVersion: bundle.hashVersion, rendered: bundle.rendered, name: bundle.name, title: bundle.authoring.title };
    return author.publish(prepared, { ciphertext, revision, prior: NO_PRIOR });
  };
  const ids: string[] = [];
  for (let n = 0; n < count; n++) ids.push((await publish(n)).releaseId);
  const deps: SyncDeps = {
    cloud: a.service, folder: a.folder, library: () => path.join(root, 'library', 'workbench'), rpc, http, entitlement: () => 'readOnly',
    log: (event, fields) => logs.push(JSON.stringify({ event, fields })),
    saveExport: async ({ fileName }) => { suggestions.push(fileName); return path.join(root, fileName); },
  };
  sync = new CloudSync(deps);
  return {
    db, root, a, ids, deps, accountId, local: (await local.call('paths')).local, logs, failed, bundle, suggestions, rpc, publish, client: clients[0],
    downloads: () => downloads, get sync() { return sync!; },
    restart() { sync!.close(); sync = new CloudSync(deps); },
    async restartWorker() { await local.close(); local = worker(root, 'library'); await local.opened; },
    preview: (selection = {}) => sync!.call('cloudSync.exportPreview', selection) as Promise<Plan>,
    save: (plan: Plan, batch: number, together = false, allowMissing = false) => sync!.call('cloudSync.exportBatch', { token: plan.token, batch, together, allowMissing, confirm: true }) as Promise<ExportBatchResult>,
  };
}

test('discovery counts every page, finds late readable revisions and rejects invalid or changing listings', async t => {
  const f = await fixture(t, 61);
  const owner = f.a.service.ownerSession()!, transport = owner.transport, query = transport.query.bind(transport);
  const memory = new MapHeadMemory(), access = f.a.service.libraryAccess()!;
  let opens = 0;
  const client = new ReleaseClient({ ...access, transport, memory, keys: generation => { opens++; return access.keys(generation); }, http: async () => assert.fail('no bundle downloads') });
  const libraryId = releaseLibraryId(f.accountId, f.bundle.library);
  let mode = '', last!: ServedHead;
  t.mock.method(transport, 'query', async (name: string, args: Record<string, unknown>) => {
    const result = await query(name, args);
    if (name !== 'releases:heads') return result;
    const page = result as { seq: number; heads: ServedHead[]; next: string | null };
    last = page.heads.at(-1)!;
    if (mode === 'late' && !args.after) for (const h of page.heads) h.releases[0].keys = [];
    if (mode === 'bad signature') for (const h of page.heads) h.releases[0].signature = 'A'.repeat(86);
    if (mode === 'changed' && args.after) page.seq++;
    if (mode === 'duplicate' && args.after) page.heads[0].itemKey = args.after as string;
    if (mode === 'cursor' && page.next) page.next = page.heads[0].itemKey;
    return page;
  });
  const [found] = await client.discover();
  assert.equal(found.items, 61);
  assert.equal(opens, 2, 'once the example titles are read, the rest only need counting');
  mode = 'late';
  assert.deepEqual(await client.discover(), [found]);
  assert.deepEqual(found.examples, ['Archived skill']);
  mode = 'bad signature';
  assert.deepEqual(await client.discover(), []);
  for (mode of ['changed', 'duplicate', 'cursor']) {
    await assert.rejects(client.discover(), { code: mode === 'changed' ? 'CONFLICT' : 'UNVERIFIED' });
  }
  mode = '';
  await client.discover();
  assert.deepEqual(memory.toJSON(), {}, 'discovery never writes rollback marks');
  memory.set(headMemoryKey(libraryId, last.itemKey), { seq: last.seq + 1, tip: last.tip, withdrawn: true, superseded: [] });
  assert.deepEqual(await client.discover(), [], 'a remembered rollback on the last page blocks joining even with readable examples');
});

test('same-sized libraries with identical titles match Export, and stale choices never join another session or local library', async t => {
  const f = await fixture(t, 1), other = 'd'.repeat(32);
  await f.publish(2, other);
  const fresh = worker(f.root, 'fresh');
  // Close this worker before the fixture removes its library. Windows locks the open database.
  let connection: CloudSync | undefined;
  try {
    const { canonical } = await fresh.call('paths');
    let session = 1, library = canonical;
    const sync = new CloudSync({
      ...f.deps, folder: path.join(f.root, 'new-sync'), library: () => library,
      rpc: (method, args) => fresh.call('rpc', method, args),
      cloud: { state: () => f.a.service.state(), libraryAccess: () => f.a.service.libraryAccess(), ownerSession: () => ({ ...f.a.service.ownerSession()!, session }) },
    });
    connection = sync;
    const choices = async () => { await sync.refresh(); return sync.view().library.adoptable; };
    const join = (library: string) => sync.call('cloudSync.adopt', { library, confirm: true });
    const first = await choices();
    assert.equal(first.length, 2);
    assert.ok(first.every(c => c.items === 1 && c.examples[0] === 'Archived skill'));
    assert.notEqual(first[0].code, first[1].code);
    assert.ok(!JSON.stringify(first).includes(f.root) && !JSON.stringify(first).includes(other));
    const plan = await sync.exportPreview();
    assert.deepEqual(plan.libraries.map(c => [c.code, c.items, c.examples]), first.map(c => [c.code, c.items, c.examples]));
    const selected = plan.libraries.find(c => c.libraryId === releaseLibraryId(f.accountId, other))!;
    const pick = async () => (await choices()).find(c => c.code === selected.code)!.library;
    const old = await pick();
    session++;
    await choices();
    await assert.rejects(join(old), { code: 'NOT_FOUND' });
    const previous = await pick();
    sync.libraryChanging(); sync.libraryChanged();
    await choices();
    await assert.rejects(join(previous), { code: 'NOT_FOUND' });
    const fromHere = await pick();
    library = path.join(f.root, 'somewhere-else');
    await assert.rejects(join(fromHere), { code: 'PREVIEW_STALE' });
    await assert.rejects(join(await pick()), { code: 'PREVIEW_STALE' }, 'the worker must still have the expected library open');
    library = canonical;
    const changed = await pick();
    await f.publish(3, other);
    await assert.rejects(join(changed), { code: 'PREVIEW_STALE' });
    const late = await pick(), summarize = ReleaseClient.prototype.librarySummary;
    const delayed = t.mock.method(ReleaseClient.prototype, 'librarySummary', async function (this: ReleaseClient, ...args: Parameters<typeof summarize>) {
      const answer = await summarize.apply(this, args);
      session++;
      return answer;
    });
    await assert.rejects(join(late), { code: 'PREVIEW_STALE' });
    delayed.mock.restore();
    assert.equal((await fresh.call('rpc', 'cloudLocal.identity', {})).library, null);
    await join(await pick());
    assert.equal((await fresh.call('rpc', 'cloudLocal.identity', {})).library, other);
  } finally {
    connection?.close();
    await fresh.close();
  }
});

test('read-only export pages through 101 signed, encrypted releases and restores every draft through a clean desktop worker', { timeout: 180_000 }, async t => {
  const f = await fixture(t, 101);
  const plan = await f.preview();
  assert.deepEqual(plan.batches.map(b => b.skills), [50, 50, 1]);
  assert.equal(f.downloads(), 0);
  assert.equal(plan.skills, 101);
  assert.deepEqual(plan.skipped, []);
  assert.equal(f.sync.view().readOnly, true);
  const received = await f.rpc('cloudLocal.stage', { bundle: { ...f.bundle, item: uuid(0) }, releaseId: f.ids[0] });
  const files: string[] = [];
  for (const batch of plan.batches) {
    const result = await f.save(plan, batch.index, true);
    assert.equal(result.saved, true);
    assert.equal(result.exported, batch.skills);
    assert.deepEqual(result.missing, []);
    assert.match(result.file!, new RegExp('-' + (batch.index + 1) + '-of-3.json$'));
    const destination = path.join(f.root, result.file!);
    const stat = fs.statSync(destination);
    assert.equal(result.bytes, stat.size);
    assert.ok(stat.size < EXPORT_LIMITS.importBytes);
    if (process.platform !== 'win32') assert.equal(stat.mode & 0o077, 0);
    files.push(destination);
    const text = fs.readFileSync(destination, 'utf8');
    for (const secret of [f.root, f.accountId, f.bundle.library, f.ids[0], 'private-reviewer', 'private-waiver', 'private-note']) assert.ok(!text.includes(secret));
    assert.ok(!JSON.stringify([plan, result, f.logs]).includes(f.root));
    assert.deepEqual(JSON.parse(text).items.map((e: { item: Item }) => e.item.order), Array.from({ length: batch.skills }, (_, n) => batch.index * 50 + n));
  }
  assert.equal(f.suggestions.length, 1);
  assert.equal(f.downloads(), 101);
  assert.ok((await f.rpc('cloudLocal.previewIncoming', { stageId: received.stageId })).ready, 'an open review survives the export');
  assert.deepEqual(fs.readdirSync(path.join(f.local, 'cloud', 'incoming')), [received.stageId + '.json']);
  assert.deepEqual((await f.preview()).batches.map(b => b.saved), files.map(file => path.basename(file)));
  const restored = worker(f.root, 'restored');
  try {
    for (const file of files.reverse()) {
      const result = await restored.call('importLibrary', file);
      assert.deepEqual(result.conflicts, []);
      assert.equal(result.imported, file === files[0] ? 1 : 50);
    }
    assert.equal((await restored.call('importLibrary', files[0])).imported, 0);
    const snapshot = await restored.call('rpc', 'snapshot');
    assert.equal(snapshot.approvals.length, 0);
    assert.deepEqual(snapshot.items.map((i: Item) => i.id).sort(), Array.from({ length: 101 }, (_, n) => uuid(n)));
    assert.ok(snapshot.items.every((i: Item) => i.status === 'captured' && i.revision === f.bundle.revision));
    assert.deepEqual((await restored.call('getRevision', uuid(100))).files, f.bundle.authoring.files);
    assert.ok((await restored.call('rpc', 'cloudLocal.previewFreeze', { itemId: uuid(0), revision: f.bundle.revision })).received);
  } finally { await restored.close(); }
});

test('simulated 180 MB account splits by signed size, survives collision, partial failures, cancellation and restart', async t => {
  const f = await fixture(t, 6);
  // Exercise the production planner with six simulated 30 MB releases. The real encrypted transfers stay small.
  const heads = ReleaseClient.prototype.heads;
  t.mock.method(ReleaseClient.prototype, 'heads', async function (this: ReleaseClient, library: string) {
    const result = await heads.call(this, library);
    for (const h of result) h.current!.manifest.size = 30_000_000;
    return result;
  });
  const first = await f.preview();
  assert.deepEqual(first.batches.map(b => b.skills), [3, 3]);
  assert.ok(first.bytes > EXPORT_LIMITS.importBytes);
  assert.ok(first.batches.every(b => b.bytes <= EXPORT_LIMITS.planBytes));
  await assert.rejects(f.sync.exportTo(first.token!), { code: 'EXPORT_IN_FILES' });
  const taken = path.join(f.root, 'account-1-of-2.json');
  fs.writeFileSync(taken, 'original');
  f.deps.saveExport = async () => path.join(f.root, 'account.json');
  await assert.rejects(f.save(first, 0, true), { code: 'FILE_EXISTS' });
  assert.equal(fs.readFileSync(taken, 'utf8'), 'original');
  f.deps.saveExport = async () => null;
  assert.ok((await f.save(first, 0, true)).cancelled);
  f.deps.saveExport = async ({ fileName }) => { f.suggestions.push(fileName); return path.join(f.root, fileName); };
  f.failed.add(f.ids[1]);
  const incomplete = await f.save(first, 0, false, true);
  assert.equal(incomplete.saved, false, 'no blind consent to omissions');
  assert.deepEqual(incomplete.missing.map(m => m.itemId), [uuid(1)]);
  f.failed.clear(); f.failed.add(f.ids[0]);
  assert.equal((await f.save(first, 0, false, true)).saved, false, 'a different failed item needs fresh consent');
  assert.equal(f.suggestions.length, 0);
  const partial = await f.save(first, 0, false, true);
  assert.equal(partial.exported, 2);
  assert.match(f.suggestions[0], /-1-of-2\.json$/);
  assert.equal((await f.save(first, 1)).exported, 3, 'another batch is independent');
  assert.match(f.suggestions[1], /-2-of-2\.json$/);
  const again = await f.preview();
  assert.deepEqual(again.batches.map(b => b.saved), [null, f.suggestions[1]]);
  await assert.rejects(f.save(first, 1), { code: 'PREVIEW_STALE' });
  await f.sync.call('cloudSync.cancelExport', { token: again.token });
  await assert.rejects(f.save(again, 0), { code: 'PREVIEW_STALE' });
  f.failed.clear();
  f.restart();
  const fresh = await f.preview();
  assert.deepEqual(fresh.batches.map(b => b.saved), [null, null]);
  await assert.rejects(f.save(fresh, 0), { code: 'FILE_EXISTS' });
  f.deps.saveExport = async () => path.join(f.root, 'resumed.json');
  let clock = Date.now();
  f.deps.now = () => clock;
  const download = ReleaseClient.prototype.download;
  t.mock.method(ReleaseClient.prototype, 'download', async function (this: ReleaseClient, ...args: Parameters<typeof download>) {
    clock += 6 * 60_000;
    return download.apply(this, args);
  });
  const full = await f.save(fresh, 0);
  assert.equal(full.exported, 3);
  clock += 16 * 60_000;
  await assert.rejects(f.save(fresh, 1), { code: 'PREVIEW_STALE' }, 'active downloads can exceed 15 minutes, idle plans expire');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, partial.file!), 'utf8')).items.length, 2);
  const restore = worker(f.root, 'restore');
  try {
    for (const file of [full.file!, f.suggestions[1]]) assert.equal((await restore.call('importLibrary', path.join(f.root, file))).imported, 3);
    const snapshot = await restore.call('rpc', 'snapshot');
    assert.equal(snapshot.approvals.length, 0);
    assert.equal(snapshot.items.length, 6);
    assert.ok(snapshot.items.every((i: Item) => i.status === 'captured'));
  } finally { await restore.close(); }
});

test('closing a pending preview stops after the download in flight and never populates the incoming cache', async t => {
  const f = await fixture(t, 3), requestId = uuid(800);
  const download = ReleaseClient.prototype.download;
  t.mock.method(ReleaseClient.prototype, 'download', async function (this: ReleaseClient, ...args: Parameters<typeof download>) {
    const result = await download.apply(this, args);
    await f.sync.call('cloudSync.cancelExport', { requestId });
    return result;
  });
  await assert.rejects(f.preview({ requestId }), { code: 'PREVIEW_STALE' });
  assert.equal(f.downloads(), 1);
  assert.deepEqual(f.suggestions, []);
  assert.equal(fs.existsSync(path.join(f.local, 'cloud', 'incoming')), false);
});

test('one-file export retries after worker loss, hides filesystem errors and stops on cancellation or sign-out in the picker', async t => {
  const f = await fixture(t, 2);
  const p = await f.preview();
  assert.ok(p.verified && p.token);
  await f.restartWorker();
  await assert.rejects(f.sync.exportTo(p.token), { code: 'STAGE_NOT_FOUND' });
  const file = path.join(f.root, 'chosen.json');
  f.deps.saveExport = async () => path.join(f.root, 'missing', 'private-name.json');
  await assert.rejects(f.sync.exportTo(p.token), (error: Error) => !error.message.includes(f.root) && !error.message.includes('private-name'));
  f.deps.saveExport = async () => { await f.sync.call('cloudSync.cancelExport', { token: p.token }); return file; };
  await assert.rejects(f.sync.exportTo(p.token), { code: 'PREVIEW_STALE' });
  assert.equal(fs.existsSync(file), false);
  const next = await f.preview();
  f.deps.saveExport = async () => { await f.a.service.signOut(); return file; };
  await assert.rejects(f.sync.exportTo(next.token!), { code: 'PREVIEW_STALE' });
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(f.local, 'cloud', 'incoming')), false);
});

test('an empty linked library still offers the only populated account library for export', async t => {
  const f = await fixture(t, 0);
  const other = 'c'.repeat(32);
  await f.publish(2, other);
  const preview = await f.preview();
  assert.equal(preview.libraryId, releaseLibraryId(f.accountId, other));
  assert.equal((await f.sync.exportTo(preview.token!)).exported, 1);
  assert.equal((await f.rpc('cloudLocal.catalog')).library, f.bundle.library);
});

test('a populated library older than the 100 most recent account libraries is still selectable', async t => {
  const f = await fixture(t, 1), other = 'c'.repeat(32);
  await f.publish(2, other);
  await f.db.run(async ctx => {
    const account = await ctx.db.query('accounts').unique();
    assert.ok(account);
    for (let n = 0; n < 100; n++) await ctx.db.insert('releaseFeeds', {
      accountId: account._id, library: n.toString(16).padStart(64, '0'), seq: 1, updatedAt: Date.now() + n + 1,
    });
  });
  const plan = await f.preview();
  assert.equal(plan.libraries.length, 102);
  const libraryId = releaseLibraryId(f.accountId, other);
  assert.ok(plan.libraries.slice(100).some(l => l.libraryId === libraryId));
  const old = await f.preview({ libraryId });
  assert.equal((await f.sync.exportTo(old.token!)).exported, 1);
});

test('read-only export includes other libraries and retained versions without joining or lifting a withdrawal', async t => {
  const f = await fixture(t, 1);
  const other = 'c'.repeat(32);
  await f.publish(2, other);
  const library = releaseLibraryId(f.accountId, f.bundle.library);
  const [head] = await f.client.heads(library);
  await f.client.withdraw(head);
  const waiting = await f.publish(0);
  assert.equal(waiting.state, 'candidate');
  const plan = await f.preview();
  assert.equal(plan.skills, 0);
  assert.deepEqual(plan.versions.map(v => v.label).sort(), ['waiting', 'withdrawn']);
  for (const version of plan.versions) {
    const preview = await f.preview({ releaseId: version.releaseId });
    assert.equal(preview.skills, 1);
    f.deps.saveExport = async () => path.join(f.root, version.label + '.json');
    assert.equal((await f.sync.exportTo(preview.token!)).exported, 1);
  }
  assert.equal((await f.client.heads(library))[0].withdrawn, true);
  await f.client.resolve((await f.client.heads(library))[0], waiting.releaseId);
  const earlier = (await f.preview()).versions.find(v => v.label === 'earlier');
  assert.equal(earlier?.releaseId, f.ids[0]);
  const history = await f.preview({ releaseId: earlier!.releaseId });
  f.deps.saveExport = async () => path.join(f.root, 'history.json');
  assert.equal((await f.sync.exportTo(history.token!)).exported, 1);
  assert.equal((await f.client.heads(library))[0].current?.releaseId, waiting.releaseId);
  const second = await f.preview({ libraryId: plan.libraries.find(l => !l.here)!.libraryId });
  f.deps.saveExport = async () => path.join(f.root, 'second.json');
  assert.equal((await f.sync.exportTo(second.token!)).exported, 1);
  assert.equal((await f.rpc('cloudLocal.catalog')).library, f.bundle.library);
});

test('export sizes are byte-accurate and the writer never replaces a racing destination or retains a failed copy', async t => {
  const f = await fixture(t, 0);
  const at = new Date().toISOString(), text = new ExportText(at);
  const entry = exportEntry(f.bundle, 0, at);
  text.add(entry);
  const { parts, bytes } = text.parts();
  assert.equal(bytes, Buffer.byteLength(parts.join('')));
  assert.ok(bytes < exportBytesBound(1000));
  const limited = new ExportText(at, bytes - 1);
  limited.add(entry);
  assert.throws(() => limited.parts(), { code: 'EXPORT_TOO_LARGE' });
  assert.deepEqual(planExportBatches([{ title: 'a', itemId: '1', bytes: 5 }, { title: 'A', itemId: '0', bytes: 6 }], { skills: 3, planBytes: 10 }).map(b => b.entries[0].itemId), ['0', '1']);
  assert.equal(exportFileName('2026-01-01', 2, 17), 'kiln-cloud-export-2026-01-01-03-of-17.json');
  const destination = path.join(f.root, 'new.json');
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (temp: string, dest: string) => { fs.writeFileSync(dest, 'raced'); link(temp, dest); });
  assert.throws(() => writeNewFile(destination, parts, bytes), { code: 'FILE_EXISTS' });
  assert.equal(fs.readFileSync(destination, 'utf8'), 'raced');
  t.mock.restoreAll();
  fs.unlinkSync(destination);
  assert.throws(() => writeNewFile(destination, parts, bytes - 1), { code: 'EXPORT_WRITE_FAILED' });
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' }); });
  const flush = fs.fsyncSync;
  let calls = 0;
  t.mock.method(fs, 'fsyncSync', (fd: number) => { if (++calls === 2) throw new Error('out of space'); flush(fd); });
  assert.throws(() => writeNewFile(destination, parts, bytes), /out of space/);
  assert.equal(fs.existsSync(destination), false);
  writeNewFile(destination, parts, bytes);
  assert.equal(fs.readFileSync(destination, 'utf8'), parts.join(''));
  assert.equal(fs.readdirSync(f.root).some(name => name.endsWith('.partial')), false);
});
