/** A failed local delete can't extend a Cloud session, even while the old connection is retiring. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { backend, everything, revoke } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { add, CONFIG, connected, deskLocal, holdReads, linksFile, machine, selfId, settingsFile, share, until, vaultFile, type Machine } from './cloud-machines';
import { remotePair } from './cloud-remote-fixture';

function block(t: TestContext, ...files: string[]) {
  const rm = fs.rmSync;
  const failure = t.mock.method(fs, 'rmSync', (file: fs.PathLike, options?: fs.RmOptions) => {
    if (files.includes(String(file))) throw Object.assign(new Error('denied ' + file), { code: 'EACCES' });
    return rm(file, options);
  });
  return () => failure.mock.restore();
}

async function enrolled(t: TestContext) {
  const db = backend(), cloud = new TestCloud(db);
  const m = machine(cloud, deskLocal());
  t.after(async () => { await m.service.close(); fs.rmSync(m.folder, { recursive: true, force: true }); });
  await add(cloud, db, m, 'Desk', 'ada');
  await until(cloud, () => connected(m).ready && connected(m).online, 'device keys');
  await share(m, { locations: ['agents'], skills: ['review'] });
  return { db, cloud, m, keys: vaultFile(m.folder), settings: settingsFile(m.folder) };
}

function signedOut(m: Machine) {
  const state = m.service.state();
  assert.equal(state.status, 'signedOut');
  assert.equal(JSON.stringify(state).includes(m.folder), false);
  assert.equal(m.service.ownerSession(), null);
  assert.equal(m.service.libraryAccess(), null);
  assert.equal(m.service.remoteAccess(), null);
  return state;
}

for (const failed of ['none', 'keys', 'settings', 'links', 'both']) test('sign-out clears authority and retires the device, denied deletions: ' + failed, async t => {
  const { db, cloud, m, keys, settings } = await enrolled(t), links = linksFile(m.folder);
  const denied = { none: [], keys: [keys], settings: [settings], links: [links], both: [keys, settings] }[failed]!;
  // The list of other machines is cleaned up on its own, also when the settings beside it are gone already.
  if (failed === 'links') fs.rmSync(settings);
  const other = { ...CONFIG, convexUrl: 'https://another.convex.cloud' };
  const untouched = [vaultFile(m.folder, other), settingsFile(m.folder, other), path.join(m.folder, 'work.txt')];
  for (const file of untouched) fs.writeFileSync(file, 'keep');
  const owner = m.service.ownerSession()!, remote = m.service.remoteAccess()!, library = m.service.libraryAccess()!;
  const generation = library.keyGeneration(), release = holdReads(m);
  const preview = m.service.preview();
  const cached = owner.token();
  const restore = block(t, ...denied);
  const out = m.service.signOut();
  signedOut(m);
  assert.equal(remote.alive(), false); assert.equal(remote.online(), false); assert.deepEqual(remote.pins(), []);
  assert.throws(() => remote.device.signing, { code: 'CLOUD_STATE' });
  assert.equal(library.keys(generation), null); assert.throws(library.device, { code: 'CLOUD_STATE' });
  assert.throws(library.trust, { code: 'CLOUD_STATE' });
  release();
  await assert.rejects(preview, { code: 'CLOUD_STATE' });
  assert.equal(await cached, null);
  assert.equal(await owner.token(), null);
  await assert.rejects(owner.transport.mutation('devices:heartbeat', {}), { code: 'CLOUD_STATE' });
  await out;
  const { cleanupToken, notice } = signedOut(m);
  assert.equal(m.transport()!.closed, true);
  assert.equal(cloud.calls.filter(c => c.name === 'devices:retire').length, 1);
  assert.equal((await everything(db)).inventories.length, 0);
  assert.match(notice!, /removed from your Kiln Cloud account/);
  assert.deepEqual([keys, settings, links].filter(file => fs.existsSync(file)), denied);
  assert.equal(Boolean(cleanupToken), denied.length !== 0);
  if (denied.length) {
    assert.match(notice!, /couldn’t delete.*retry cleanup/);
    assert.equal(m.service.dismissNotice().status, 'signedOut');
    assert.equal(signedOut(m).cleanupToken, cleanupToken);
    await assert.rejects(m.service.enroll({ name: 'Another' }), { code: 'CLOUD_STATE' });
    m.service.retryCleanup(cleanupToken!);
    assert.equal(signedOut(m).cleanupToken, cleanupToken);
  }
  restore();
  const calls = cloud.calls.length, reads = m.box.reads;
  const next = m.restart(); t.after(() => next.service.close());
  next.service.start();
  assert.equal(signedOut(next).cleanupToken, cleanupToken);
  assert.equal(next.box.reads, reads); assert.equal(cloud.calls.length, calls);
  if (cleanupToken) next.service.retryCleanup(cleanupToken);
  assert.equal(signedOut(next).cleanupToken, undefined);
  assert.deepEqual(fs.readdirSync(m.folder).sort(), untouched.map(file => path.basename(file)).sort());
  for (const file of untouched) assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
});

for (const mode of ['locked', 'unreadable', 'revoked', 'offline']) test('both deletes fail on ' + mode + ', restart stays offline until explicit cleanup', async t => {
  const { m, db, cloud, keys, settings } = await enrolled(t);
  const id = selfId(m);
  const restore = block(t, keys, settings);
  if (mode === 'revoked') {
    await revoke(db, 'ada', id);
    await until(cloud, () => m.service.state().status === 'signedOut', 'revocation');
    assert.match(signedOut(m).notice!, /removed from your Kiln Cloud account/);
  } else if (mode === 'offline') {
    await m.transport()!.setOnline(false);
    await m.service.signOut();
    assert.match(signedOut(m).notice!, /account site/);
  } else {
    if (mode === 'locked') m.box.locked = true;
    else fs.writeFileSync(keys, 'damaged');
    const locked = m.restart(); t.after(() => locked.service.close());
    locked.service.start();
    assert.equal(locked.service.state().status, mode === 'locked' ? 'unavailable' : 'recovery');
    const reads = m.box.reads;
    await locked.service.signOut();
    assert.equal(m.box.reads, reads);
    assert.match(signedOut(locked).notice!, /account site/);
    m.box.locked = false;
  }
  restore();
  assert.equal(cloud.calls.filter(c => c.name === 'devices:retire').length, mode === 'offline' ? 1 : 0);
  const calls = cloud.calls.length;
  const next = m.restart(); t.after(() => next.service.close());
  next.service.start();
  const { cleanupToken, notice } = signedOut(next);
  assert.ok(cleanupToken); assert.match(notice!, /device keys and sharing settings/);
  assert.equal(cloud.calls.length, calls);
  next.service.retryCleanup(cleanupToken);
  assert.deepEqual(fs.readdirSync(m.folder), []);
});

test('no local change is possible and retirement fails: explain the risk, never reconnect in this process, allow retry', async t => {
  const { m, cloud, keys, settings } = await enrolled(t);
  const restore = block(t, keys, settings);
  const open = fs.openSync;
  const writes = t.mock.method(fs, 'openSync', (file: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
    if (String(file).startsWith(m.folder) && flags !== 'r') throw new Error('read only ' + file);
    return open(file, flags, mode);
  });
  cloud.gate = async name => { if (name === 'devices:retire') throw new Error('private ' + keys); };
  await m.service.signOut();
  const { notice, cleanupToken } = signedOut(m);
  assert.match(notice!, /Restarting may reconnect.*previous permissions.*account site/);
  assert.ok(cleanupToken);
  const count = cloud.calls.length;
  m.service.start();
  assert.equal(cloud.calls.length, count); signedOut(m);
  restore(); writes.mock.restore();
  m.service.retryCleanup(cleanupToken);
  assert.equal(signedOut(m).cleanupToken, undefined);
  assert.match(signedOut(m).notice!, /account site/);
  assert.deepEqual(fs.readdirSync(m.folder), []);
});

test('a delayed retirement, stale cleanup token and queued inventory read cannot affect a new enrollment', async t => {
  const { m, db, cloud, keys, settings } = await enrolled(t);
  const restore = block(t, settings);
  let release!: () => void;
  cloud.gate = async name => { if (name === 'devices:retire') await new Promise<void>(resolve => { release = resolve; }); };
  const owner = m.service.ownerSession()!, old = m.transport()!;
  const allowRead = holdReads(m), refresh = m.service.refresh();
  const out = m.service.signOut();
  const token = signedOut(m).cleanupToken!;
  await assert.rejects(owner.transport.query('devices:me', {}), { code: 'CLOUD_STATE' });
  restore();
  m.service.retryCleanup(token);
  await add(cloud, db, m, 'New', 'grace');
  allowRead(); release(); await Promise.all([out, refresh]);
  await until(cloud, () => connected(m).ready, 'new account');
  assert.equal(old.closed, true);
  assert.throws(() => m.service.retryCleanup(token), { code: 'CLOUD_STATE' });
  assert.equal(connected(m).sharing.enabled, false);
  assert.equal(connected(m).name, 'New');
  assert.equal(fs.existsSync(keys), true); assert.equal(fs.existsSync(settings), true);
  assert.equal(m.transport()!.calls.some(c => c.name.startsWith('inventories:')), false);
});

test('failed sign-out cleanup still withdraws a remote ticket already queued in the worker', async t => {
  const f = await remotePair(), { B } = f;
  t.after(f.close); await f.installs();
  await f.sendInstall(); const args = await f.review();
  let attempted = false;
  B.controls.before = async method => {
    if (method !== 'cloudLocal.remoteApply') return;
    attempted = true;
    const restore = block(t, vaultFile(B.folder), settingsFile(B.folder));
    await B.m.service.signOut(); restore();
    assert.ok(signedOut(B.m).cleanupToken);
    assert.equal(B.gate.epoch, 0);
  };
  await B.call('confirm', args);
  assert.ok(attempted);
  assert.equal(fs.existsSync(path.join(B.home, '.agents', 'skills', 'careful-review')), false);
  assert.deepEqual(fs.readdirSync(B.folder).filter(file => file.startsWith('remote-')), []);
});

test('a retry skips replaced files and cannot erase a new enrollment, even from another service instance', async t => {
  const { m, db, cloud, keys, settings } = await enrolled(t);
  const restore = block(t, keys, settings);
  await m.service.signOut();
  restore();
  const token = signedOut(m).cleanupToken!;
  const next = machine(cloud, deskLocal(), { folder: m.folder, box: m.box });
  t.after(() => next.service.close());
  next.service.start();
  fs.writeFileSync(settings, 'a different file');
  next.service.retryCleanup(token);
  assert.equal(fs.existsSync(keys), false, 'the matching file was removed independently');
  assert.equal(fs.readFileSync(settings, 'utf8'), 'a different file');
  assert.match(signedOut(next).notice!, /files changed/);
  fs.rmSync(settings);
  next.service.retryCleanup(token);
  await add(cloud, db, next, 'New', 'grace');
  await until(cloud, () => connected(next).ready, 'new enrollment is active');
  const before = [keys, settings].map(f => fs.readFileSync(f));
  m.service.retryCleanup(token);
  assert.deepEqual([keys, settings].map(f => fs.readFileSync(f)), before);
  assert.equal(connected(next).name, 'New');
});

test('a leftover report choice never re-enables reporting on a new enrollment or migrates another deployment’s settings', async t => {
  const { db, cloud, m, keys, settings } = await enrolled(t);
  const previous = fs.readFileSync(settings);
  const old = path.join(m.folder, 'settings.json');
  fs.writeFileSync(old, previous);
  await m.service.signOut();
  await add(cloud, db, m, 'New', 'grace');
  await until(cloud, () => connected(m).ready, 'new device');
  await m.service.close();
  fs.writeFileSync(settings, previous);
  const next = m.restart(); t.after(() => next.service.close());
  next.service.start();
  await until(cloud, () => next.service.state().status === 'connected' && connected(next).ready, 'new device again');
  assert.equal(connected(next).sharing.enabled, false);
  assert.deepEqual(fs.readFileSync(old), previous);
  assert.ok(fs.existsSync(keys));
  assert.equal(next.transport()!.calls.some(c => c.name.startsWith('inventories:')), false);
});

test('a failing change listener cannot stop local cleanup, retirement or transport shutdown', async t => {
  const db = backend(), cloud = new TestCloud(db);
  const m = machine(cloud, deskLocal(), { onChange: () => {
    if (m.service.state().status === 'signedOut') throw new Error('private ' + m.folder);
  } });
  t.after(async () => { await m.service.close(); fs.rmSync(m.folder, { recursive: true, force: true }); });
  await add(cloud, db, m, 'Desk', 'ada');
  await until(cloud, () => connected(m).ready, 'online');
  await m.service.signOut();
  signedOut(m);
  assert.equal(m.transport()!.closed, true);
  assert.equal(cloud.calls.filter(c => c.name === 'devices:retire').length, 1);
  assert.deepEqual(fs.readdirSync(m.folder), []);
});

test('an inventory upload and subscription already waiting when local deletion fails cannot continue', async t => {
  const { m, cloud, keys, settings } = await enrolled(t);
  const owner = m.service.ownerSession()!;
  let releaseUpload!: () => void, releaseRetire!: () => void, notifications = 0;
  const off = owner.transport.onConnection(() => { notifications++; });
  cloud.gate = async name => {
    if (name === 'inventories:put') await new Promise<void>(resolve => { releaseUpload = resolve; });
    if (name === 'devices:retire') await new Promise<void>(resolve => { releaseRetire = resolve; });
  };
  const completed = () => cloud.calls.filter(c => c.name === 'inventories:complete').length;
  const before = completed();
  const upload = m.service.shareNow();
  await until(cloud, () => !!releaseUpload, 'pending chunk');
  const restore = block(t, keys, settings);
  const out = m.service.signOut();
  restore();
  signedOut(m);
  m.transport()!.notifyConnection();
  assert.equal(notifications, 1, 'only the initial connection was delivered');
  off();
  const contents = fs.readFileSync(settings);
  releaseUpload();
  assert.equal(await upload, null);
  assert.equal(completed(), before);
  assert.deepEqual(fs.readFileSync(settings), contents);
  releaseRetire(); await out;
  signedOut(m);
});

test('migrating legacy keys leaves no extra copy to bring back after sign-out', async t => {
  const { m, cloud, keys, settings } = await enrolled(t);
  await m.service.close();
  const oldKeys = path.join(m.folder, 'device.bin');
  fs.renameSync(keys, oldKeys);
  fs.renameSync(settings, path.join(m.folder, 'settings.json'));
  const restore = block(t, oldKeys);
  const next = m.restart(); t.after(() => next.service.close());
  next.service.start();
  await until(cloud, () => next.service.state().status === 'connected' && connected(next).ready, 'migrated device');
  assert.equal(connected(next).name, 'Desk');
  assert.equal(connected(next).sharing.enabled, true);
  await next.service.signOut();
  restore();
  assert.deepEqual(fs.readdirSync(m.folder), []);
  const again = next.restart(); t.after(() => again.service.close());
  again.service.start();
  signedOut(again);
  assert.equal(again.transport(), undefined);
});
