import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { MessageChannel } from 'node:worker_threads';
import { Backend, type BackendOptions } from '../apps/desktop/backend';
import { deadline, longCalls, pureReads, READ_DEADLINE_MS, scanPolls } from '../apps/desktop/backend-routes';
import { initialiseRepository } from '../packages/git/standard';
import { Workbench } from '../packages/domain/workbench';
import { skill } from './cloud-sync-desk';

/**
 * A stand-in worker speaking the backend protocol. `queued` is left waiting (never started) by the first worker only; `hang`
 * starts and never answers; `block` holds the thread; `crash` ends the worker. Each start is counted in `<local>/spawns`.
 */
const fake = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs'), path = require('node:path');
const counter = path.join(workerData.local, 'spawns'); fs.appendFileSync(counter, 'x');
const spawn = fs.readFileSync(counter, 'utf8').length;
if (workerData.root === 'unopenable') { parentPort.postMessage({ fatal: { code: 'LIBRARY_BUSY', message: 'Another process is updating this library.' } }); process.exit(1); }
setInterval(() => parentPort.postMessage({ heartbeat: true }), 30).unref();
setTimeout(() => parentPort.postMessage({ ready: true }), workerData.root === 'slow' ? 300 : 0);
parentPort.on('message', ({ id, method, args }) => {
  const name = method === 'rpc' ? args[0] : method;
  if (name === 'queued' && spawn === 1) return;
  parentPort.postMessage({ started: id });
  if (name === 'hang') return;
  if (name === 'crash') process.exit(3);
  if (name === 'block') { const until = Date.now() + args[1]; while (Date.now() < until); }
  if (name === 'late') { setTimeout(() => parentPort.postMessage({ id, data: 'late' }), args[1]); return; }
  parentPort.postMessage({ id, data: { name, spawn, root: workerData.root } });
});`;
function harness(root = 'library', options: BackendOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-backend-')), workerFile = path.join(dir, 'worker.cjs');
  fs.writeFileSync(workerFile, fake);
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  const backend = new Backend(root, dir, (event, fields) => events.push({ event, fields }), { node: '', script: '' }, { workerFile, tickMs: 20, stallMs: 200, restartDelays: [20, 20, 20], ...options });
  const spawns = () => fs.readFileSync(path.join(dir, 'spawns'), 'utf8').length;
  return { backend, events, spawns, async close() { await backend.close(); await fs.promises.rm(dir, { recursive: true, force: true }); } };
}
const until = async (check: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!check()) { assert.ok(Date.now() < end, 'timed out waiting'); await new Promise(resolve => setTimeout(resolve, 10)); } };
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;

test('backend deadlines: reads get 30 s, long Git and network calls none, everything else two minutes', () => {
  assert.equal(deadline('items.read'), READ_DEADLINE_MS); assert.equal(deadline('snapshot'), READ_DEADLINE_MS);
  assert.equal(deadline('sync.pull'), null); assert.equal(deadline('repos.import'), null);
  assert.equal(deadline('items.update'), 120_000);
  for (const name of pureReads) assert.ok(!longCalls.has(name), name);
});

test('a call past its deadline fails with TIMEOUT and frees its slot; a late answer is only logged', async () => {
  const h = harness('library', { deadline: name => name === 'hang' || name === 'late' ? 150 : null });
  try {
    await h.backend.opened;
    const started = Date.now();
    await assert.rejects(h.backend.call('rpc', 'hang'), (error: Error & { code?: string }) => error.code === 'TIMEOUT' && error.message === 'Kiln took too long to answer');
    assert.ok(Date.now() - started < 1500);
    assert.equal(h.backend.status().pending, 0);
    assert.ok(h.events.some(e => e.event === 'backend.timeout' && e.fields?.method === 'hang' && e.fields?.started === true));
    await assert.rejects(h.backend.call('rpc', 'late', 300), code('TIMEOUT'));
    await until(() => h.events.some(e => e.event === 'backend.late'));
    assert.deepEqual(await h.backend.call('rpc', 'items.read'), { name: 'items.read', spawn: 1, root: 'library' });
  } finally { await h.close(); }
});

test('a worker crash fails the calls it had begun, resends the rest and restarts the worker', async () => {
  const h = harness();
  try {
    await h.backend.opened;
    const hung = h.backend.call('rpc', 'hang'), waiting = h.backend.call('rpc', 'queued');
    await until(() => h.backend.status().running?.method === 'hang');
    const crashed = h.backend.call('rpc', 'crash');
    await assert.rejects(hung, code('BACKEND_RESTARTING'));
    await assert.rejects(crashed, code('BACKEND_RESTARTING'));
    assert.equal(h.backend.status().restarting, true);
    // Asked while the worker restarts: delivered to the new one.
    const during = h.backend.call('rpc', 'items.read');
    assert.deepEqual(await waiting, { name: 'queued', spawn: 2, root: 'library' });
    assert.deepEqual(await during, { name: 'items.read', spawn: 2, root: 'library' });
    assert.equal(h.spawns(), 2);
    assert.ok(h.events.some(e => e.event === 'backend.restarting' && e.fields?.rejected === 2 && e.fields?.resent === 1));
    assert.equal(h.backend.status().restarting, undefined);
  } finally { await h.close(); }
});

test('a restarted worker opens the library attached last', async () => {
  const h = harness();
  try {
    await h.backend.opened;
    await h.backend.call('attach', '/other/library');
    await assert.rejects(h.backend.call('rpc', 'crash'), code('BACKEND_RESTARTING'));
    assert.deepEqual(await h.backend.call('rpc', 'items.read'), { name: 'items.read', spawn: 2, root: '/other/library' });
  } finally { await h.close(); }
});

test('restarts are bounded: a library that cannot be opened stops with its own reason', async () => {
  const h = harness('unopenable');
  try {
    await assert.rejects(h.backend.opened, (error: Error & { code?: string }) => error.code === 'LIBRARY_BUSY' && /Another process/.test(error.message));
    assert.equal(h.spawns(), 4);
    await assert.rejects(h.backend.call('rpc', 'items.read'), code('LIBRARY_BUSY'));
    assert.ok(h.events.some(e => e.event === 'backend.stopped'));
  } finally { await h.close(); }
});

test('backend.status names the running call, and startup while the library opens', async () => {
  const h = harness('slow');
  try {
    assert.equal(h.backend.status().running?.method, 'startup');
    // Calls made while the library opens are answered once it is open, and their deadlines start then.
    const early = h.backend.call('rpc', 'snapshot');
    await h.backend.opened;
    assert.equal((await early).name, 'snapshot');
    void h.backend.call('rpc', 'hang').catch(() => {});
    void h.backend.call('rpc', 'queued').catch(() => {});
    await until(() => h.backend.status().running?.method === 'hang');
    const status = h.backend.status();
    assert.equal(status.pending, 2); assert.ok(status.running!.ms >= 0); assert.equal(status.restarting, undefined);
    assert.ok(h.events.some(e => e.event === 'worker.ready'));
  } finally { await h.close(); }
});

test('a worker stuck in synchronous work is logged as a stall naming the call, then as recovered', async () => {
  const h = harness();
  try {
    await h.backend.opened;
    assert.equal((await h.backend.call('rpc', 'block', 700)).name, 'block');
    const stall = h.events.find(e => e.event === 'worker.stall');
    assert.equal(stall?.fields?.method, 'block');
    assert.ok(Number(stall?.fields?.silentMs) >= 200);
    assert.ok(h.events.some(e => e.event === 'worker.recovered' && e.fields?.method === 'block' && Number(e.fields?.durationMs) >= 400));
  } finally { await h.close(); }
});

/** A remote that accepts connections and never answers, so a fetch hangs until its timeout. */
async function silentRemote() {
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer(() => { /* Never answers. */ });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/library.git`, close() { for (const socket of sockets) socket.destroy(); server.close(); } };
}

test('real worker: identical reads asked together are read once, and reads do not wait behind a pull stuck on the network', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-backend-real-')), remote = await silentRemote();
  const created = initialiseRepository({ parent: root, name: 'library' }); assert.ok(created.committed, created.message);
  execFileSync('git', ['-C', created.root, 'remote', 'add', 'origin', remote.url], { windowsHide: true });
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  const backend = new Backend(created.root, path.join(root, 'private'), (event, fields) => events.push({ event, fields }), { node: process.execPath, script: '' }, { workerFile: path.resolve('apps/desktop/backend-worker.ts') });
  let fetching: Promise<unknown> | undefined, pulling: Promise<unknown> | undefined;
  try {
    // Sent while the worker opens the library, so they arrive together.
    const snapshots = await Promise.all(Array.from({ length: 6 }, () => backend.call('rpc', 'snapshot')));
    assert.equal(new Set(snapshots.map(s => JSON.stringify(s))).size, 1);
    assert.ok(events.some(e => e.event === 'backend.coalesced' && e.fields?.method === 'snapshot' && e.fields?.count === 6), JSON.stringify(events.filter(e => e.event === 'backend.coalesced')));
    const item = await backend.call('rpc', 'items.create', { title: 'Example', kind: 'prompt', content: 'Text', files: {} });
    // The fetch holds the Git queue; the pull waits for it in the ordered queue.
    fetching = backend.call('rpc', 'sync.fetch', { maxAgeMs: 0 }); pulling = backend.call('rpc', 'sync.pull');
    fetching.catch(() => {}); pulling.catch(() => {});
    await until(() => events.some(e => e.event === 'backend.started' && e.fields?.method === 'sync.pull'));
    const started = Date.now();
    const [detail, listed] = await Promise.all([backend.call('rpc', 'items.read', { id: item.id }), backend.call('rpc', 'items.list', {}), backend.call('rpc', 'snapshot'), backend.call('settings')]);
    const elapsed = Date.now() - started;
    assert.equal(detail.item.id, item.id); assert.equal(listed.length, 1);
    assert.ok(elapsed < 3000, `reads waited ${elapsed} ms behind the pull`);
    const status = backend.status();
    assert.ok(status.pending >= 2); assert.ok(['sync.fetch', 'sync.pull'].includes(status.running?.method ?? ''), JSON.stringify(status));
  } finally {
    // Let Git release the repository before terminating its owning worker.
    remote.close();
    await Promise.allSettled([fetching, pulling]);
    await backend.close();
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});

test('real worker: reads go between queued changes, and a change timed out before its turn is dropped, not made later', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-backend-abandon-'));
  const created = initialiseRepository({ parent: root, name: 'library' }); assert.ok(created.committed, created.message);
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  // Renaming gets a short deadline here; it waits behind a run of other changes and times out.
  const backend = new Backend(created.root, path.join(root, 'private'), (event, fields) => events.push({ event, fields }), { node: process.execPath, script: '' }, { workerFile: path.resolve('apps/desktop/backend-worker.ts'), tickMs: 20, deadline: method => method === 'items.update' ? 100 : deadline(method) });
  try {
    const item = await backend.call('rpc', 'items.create', { title: 'Original', kind: 'prompt', content: 'Text', files: {} });
    const busy = Array.from({ length: 90 }, (_, n) => backend.call('rpc', 'items.create', { title: `Busy ${n}`, kind: 'prompt', content: 'Text', files: {} }));
    let created = 0; for (const call of busy) void call.then(() => created++);
    const rename = assert.rejects(backend.call('rpc', 'items.update', { id: item.id, expectRevision: item.revision, title: 'Renamed', content: 'Text' }), code('TIMEOUT'));
    // A read asked now is answered between those changes, not after all of them.
    assert.ok((await backend.call('rpc', 'items.search', { query: 'Original' })).total >= 1);
    assert.ok(created < busy.length, `the search waited for all ${created} changes`);
    await rename;
    await Promise.all(busy);
    // The rename the caller was told failed never happens.
    await until(() => events.some(e => e.event === 'backend.skipped' && e.fields?.method === 'items.update'), 30_000);
    assert.equal((await backend.call('rpc', 'items.read', { id: item.id })).item.title, 'Original');
    assert.equal(events.some(e => e.event === 'backend.late'), false);
    // The worker said it dropped the rename, so the main process no longer waits for an answer to it.
    assert.equal((backend as unknown as { abandoned: Set<number> }).abandoned.size, 0);
  } finally {
    await backend.close();
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});

test('real worker: a scan answers nothing ahead of changes queued before it, so settings asked during it follow a library switch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-backend-switch-')), local = path.join(root, 'private');
  const first = initialiseRepository({ parent: root, name: 'first' }), second = initialiseRepository({ parent: root, name: 'second' });
  assert.ok(first.committed && second.committed);
  // Enough skills that the catalog scan is still running when the settings request arrives.
  const seed = new Workbench(first.root, local);
  try {
    for (let n = 0; n < 100; n++) seed.create({ title: `Skill ${n}`, kind: 'skill', content: skill(`skill-${n}`, 'Read the entire file.') });
    seed.saveSettings({ shortcut: 'Alt+1' });
  } finally { seed.close(); }
  const other = new Workbench(second.root, local);
  try { other.saveSettings({ shortcut: 'Alt+2' }); } finally { other.close(); }
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  const backend = new Backend(first.root, local, (event, fields) => events.push({ event, fields }), { node: process.execPath, script: '' }, { workerFile: path.resolve('apps/desktop/backend-worker.ts') });
  try {
    // Sent before the worker listens, so it reads them all at once and the changes are queued when the scan starts. Sent to a
    // listening worker, a slow wake-up can hand it the scan alone; the scan then rightly takes the first change, and the read
    // asked later runs beside the queue, ahead of the switch.
    const before = backend.call('settings');
    const scan = backend.call('rpc', 'cloudLocal.catalog', {});
    // A change that finishes without waiting on I/O, so the switch is queued by the time a message left in the port is read.
    const queued = [backend.call('saveSettings', { theme: 'dark' }), backend.call('attach', second.root)];
    assert.equal((await before).shortcut, 'Alt+1');
    await until(() => events.some(e => e.event === 'backend.started' && e.fields?.method === 'cloudLocal.catalog'));
    const settings = await backend.call('settings');
    await Promise.all([scan, ...queued]);
    assert.equal(settings.shortcut, 'Alt+2');
  } finally {
    await backend.close();
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});

test('a synchronous scan answers job polls, yields the first other message in order, and takes nothing while changes wait', async () => {
  const { port1, port2 } = new MessageChannel();
  try {
    // Job polls are dispatched during poll() itself; the first other message only once the scan's step returns.
    const received: number[] = [];
    let busy = false;
    const poll = scanPolls(port2, request => received.push(request.id), () => busy);
    for (const [id, method] of ['agent.jobs', 'settings', 'agent.jobs', 'items.update', 'agent.jobs'].entries())
      port1.postMessage({ id, method: method === 'settings' ? method : 'rpc', args: [method] });
    poll(); poll();
    assert.deepEqual(received, [0]);
    await Promise.resolve();
    assert.deepEqual(received, [0, 1]);
    poll();
    assert.deepEqual(received, [0, 1, 2]);
    await Promise.resolve();
    assert.deepEqual(received, [0, 1, 2, 3]);
    // The change just dispatched is in the ordered queue now, so the last poll stays behind it in the port.
    busy = true;
    poll();
    await Promise.resolve();
    assert.deepEqual(received, [0, 1, 2, 3]);
  } finally { port1.close(); port2.close(); }
});
