/** Real device sessions, keys and trust over the in-memory Convex backend. No external services. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Doc } from '../convex/_generated/dataModel';
import { isolateLibrary } from '../convex/lifecycle';
import { DistributionClient, type DistributionMap, type DistributionRule } from '../packages/cloud/distribution';
import { cloudErrorCode } from '../packages/cloud/transport';
import { Vault } from '../packages/cloud/vault';
import { DISTRIBUTION_LIMITS, distributionHead } from '../packages/protocol/distribution';
import { releaseLibraryId } from '../packages/protocol/releases';
import { asToken, backend, call, clerkToken, enroll, newDevice, person, revoke, session, type Backend } from './cloud-fixture';
import { add, admit, CONFIG, connected, deskLocal, digest, machine, selfId, until, uuid, type Machine } from './cloud-machines';
import { TestCloud } from './cloud-transport';

const subject = 'user_distribution';
const core: DistributionRule = { scope: 'core', included: [], excluded: [], pending: true, variants: {} };
const choices = (deviceId: string): DistributionMap => ({
  [uuid(1)]: { ...core, excluded: [deviceId] },
  [uuid(2)]: { ...core, scope: 'selected', pending: false, included: [deviceId], variants: { [deviceId]: { base: digest('a'), revision: digest('b') } } },
  [uuid(3)]: { ...core, scope: 'removed', pending: false },
});
const empty = { version: 0, rules: {}, by: null };
const client = (m: Machine) => new DistributionClient({ cloud: m.service, folder: m.folder });
const rows = (db: Backend) => db.run(ctx => ctx.db.query('distributions').collect()) as Promise<Doc<'distributions'>[]>;
function request(row: Doc<'distributions'>) {
  const { write, signature, sealed, keys: [key] } = row;
  return { write, signature, sealed, key: { wrapped: key.wrapped, signature: key.signature } };
}
const denied = (code: string) => (error: unknown) => cloudErrorCode(error) === code;

async function world(t: TestContext) {
  const db = backend(), network = new TestCloud(db);
  async function join(label: string, owner = subject) {
    const m = machine(network, deskLocal());
    t.after(async () => { await m.service.close(); fs.rmSync(m.folder, { recursive: true, force: true }); });
    await add(network, db, m, label, owner);
    return m;
  }
  const a = await join('Desk');
  await until(network, () => connected(a).ready, 'the founding machine to open the library');
  const accountId = a.service.ownerSession()!.accountId;
  const libraryId = releaseLibraryId(accountId, 'f'.repeat(32));
  const peer = async () => {
    const b = await join('Peer');
    await admit(network, a, b);
    return b;
  };
  return { db, network, a, peer, join, accountId, libraryId, desk: client(a) };
}

test('trusted machines share only the encrypted choices, watch one library and reject racing writes and replay', async t => {
  const { a, desk, peer, db, network, libraryId } = await world(t);
  const b = await peer(), laptop = client(b), rules = choices(selfId(b));
  assert.deepEqual(await desk.read(libraryId), empty);
  assert.deepEqual(await laptop.read(libraryId), empty);
  let changes = 0;
  const stop = laptop.watch(libraryId, () => { changes++; });
  await until(network, () => changes > 0, 'initial version');
  const before = changes;
  const first = await desk.write(libraryId, 0, rules);
  assert.deepEqual(first, { version: 1, rules, by: selfId(a) });
  await until(network, () => changes > before, 'another machine’s change');
  stop();
  const stopped = changes;
  assert.deepEqual(await laptop.read(libraryId), first);
  assert.deepEqual(await laptop.read(digest('d')), empty);
  const [record] = await rows(db);
  for (const text of [...Object.keys(rules), selfId(b), digest('a'), digest('b'), 'selected', 'pending', a.folder, 'f'.repeat(32)]) {
    assert.equal(JSON.stringify(record).includes(text), false);
  }
  const retry = request(record);
  assert.deepEqual(await a.transport()!.mutation('distribution:set', retry), { version: 1, head: distributionHead(record.write) });
  const race = await Promise.allSettled([desk.write(libraryId, 1, {}), laptop.write(libraryId, 1, { [uuid(4)]: core })]);
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(race.find(r => r.status === 'rejected')?.reason.code, 'CONFLICT');
  await assert.rejects(a.transport()!.mutation('distribution:set', retry), denied('CONFLICT'));
  const latest = await laptop.read(libraryId);
  assert.equal(latest.version, 2);
  assert.deepEqual(await desk.read(libraryId), latest);
  await network.settle();
  assert.equal(changes, stopped);
  assert.equal((await rows(db)).length, 1);
  assert.deepEqual(await db.run(ctx => ctx.db.query('requestOps').collect()), []);
});

test('no reads for humans or pending devices, no cross-account access, forged writes, old keys or unsigned wraps', async t => {
  const { a, desk, db, join, network, libraryId } = await world(t);
  await desk.write(libraryId, 0, choices('otherdevice1'));
  const [original] = await rows(db), req = request(original);
  const untrusted = newDevice();
  await enroll(db, untrusted, subject);
  const pending = await session(db, untrusted);
  for (const name of ['distribution:current', 'distribution:version']) {
    await assert.rejects(call.query(person(db, subject), name, { libraryId }), denied('UNAUTHENTICATED'));
    await assert.rejects(call.query(pending, name, { libraryId }), denied('DEVICE_NOT_TRUSTED'));
  }
  await assert.rejects(call.mutation(pending, 'distribution:set', req), denied('DEVICE_NOT_TRUSTED'));
  const other = await join('Other', 'user_other');
  await until(network, () => connected(other).ready, 'the other account');
  assert.deepEqual(await client(other).read(libraryId), empty);
  await assert.rejects(other.transport()!.mutation('distribution:set', req), denied('INVALID_INPUT'));
  const send = (changes: Record<string, unknown>) => a.transport()!.mutation('distribution:set', { ...req, ...changes });
  await assert.rejects(send({ signature: 'A'.repeat(86) }), denied('INVALID_SIGNATURE'));
  await assert.rejects(send({ key: { ...req.key, signature: req.signature } }), denied('INVALID_SIGNATURE'));
  await assert.rejects(send({ sealed: req.sealed + 'a' }), denied('INVALID_INPUT'));
  await assert.rejects(send({ write: { ...req.write, version: 2.1 } }), denied('INVALID_INPUT'));
  await assert.rejects(send({ write: { ...req.write, libraryId: digest('c') } }), denied('INVALID_SIGNATURE'));
  await assert.rejects(send({ write: { ...req.write, keyGeneration: 2 } }), denied('CONFLICT'));
  await assert.rejects(send({ sealed: 'a'.repeat(DISTRIBUTION_LIMITS.sealedChars + 1) }), denied('INVALID_INPUT'));
  await assert.rejects(a.transport()!.mutation('distribution:rewrap', {
    libraryId, head: distributionHead(req.write), keyGeneration: 1, key: { ...req.key, signature: req.signature },
  }), denied('INVALID_SIGNATURE'));
  assert.deepEqual(await rows(db), [original]);
});

test('a revoked author loses access, old-key writes stop and the next trusted read renews only the wrapped key', async t => {
  const { desk, peer, a, db, network, libraryId } = await world(t);
  const b = await peer(), laptop = client(b), original = await laptop.write(libraryId, 0, choices(selfId(a)));
  const [before] = await rows(db);
  const removed = await asToken(db, (await b.service.ownerSession()!.token())!);
  await desk.read(libraryId);
  await revoke(db, subject, selfId(b));
  await assert.rejects(call.query(removed, 'distribution:current', { libraryId }), denied('DEVICE_REVOKED'));
  await assert.rejects(call.mutation(removed, 'distribution:set', request(before)), denied('DEVICE_REVOKED'));
  await assert.rejects(desk.write(libraryId, 1, {}), (error: { code: string }) => ['CONFLICT', 'NO_KEY'].includes(error.code));
  await until(network, () => Boolean(a.service.libraryAccess()?.keys(2)?.encrypt), 'key rotation');
  assert.deepEqual(await desk.read(libraryId), original);
  const [after] = await rows(db);
  assert.deepEqual(after.keys.map(k => k.keyGeneration), [1, 2]);
  assert.deepEqual({ ...after, keys: before.keys }, before);
  const fresh = await peer();
  assert.deepEqual(await client(fresh).read(libraryId), original);
  assert.equal((await desk.write(libraryId, 1, {})).version, 2);
  assert.equal((await rows(db))[0].write.keyGeneration, 2);
});

test('the upload switch and access epoch guard writes, missing entitlement denies reads and writes', async t => {
  const { db, desk, a, libraryId } = await world(t);
  await desk.write(libraryId, 0, {});
  const req = request((await rows(db))[0]);
  await call.mutation(db, 'operations:pause', { switch: 'uploads', note: 'test' });
  await assert.rejects(desk.write(libraryId, 1, {}), { code: 'PAUSED' });
  assert.equal((await client(a).read(libraryId)).version, 1);
  await call.mutation(db, 'operations:resume', { switch: 'uploads' });
  await assert.rejects(desk.write(libraryId, 1, {}), { code: 'EXPIRED' });
  await desk.read(libraryId);
  assert.equal((await desk.write(libraryId, 1, {})).version, 2);
  const previous = process.env.KILN_BILLING_FREE_DEVELOPMENT;
  try {
    delete process.env.KILN_BILLING_FREE_DEVELOPMENT;
    await assert.rejects(desk.read(libraryId), { code: 'PAYMENT_REQUIRED' });
    await assert.rejects(a.transport()!.mutation('distribution:set', req), denied('PAYMENT_REQUIRED'));
  } finally { process.env.KILN_BILLING_FREE_DEVELOPMENT = previous; }
});

test('only bounded rules are signed, with no metadata, malformed IDs or conflicting assignments', async t => {
  const { a, desk, db, libraryId } = await world(t);
  const device = selfId(a);
  for (const invalid of [
    { '/private/location': core },
    { [uuid(1)]: { ...core, path: '/secret' } },
    { [uuid(1)]: { ...core, included: [device, device] } },
    { [uuid(1)]: { ...core, included: [device], excluded: [device] } },
    { [uuid(1)]: { ...core, variants: { [device]: { base: 'x', revision: digest('b') } } } },
    { [uuid(1)]: { ...core, scope: 'removed' } },
  ]) await assert.rejects(desk.write(libraryId, 0, invalid as DistributionMap), { code: 'INVALID_INPUT' });
  await assert.rejects(desk.read('a'.repeat(32)), { code: 'INVALID_INPUT' });
  const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [uuid(i), choices(device)[uuid(2)]]));
  await assert.rejects(desk.write(libraryId, 0, many(DISTRIBUTION_LIMITS.skills + 1)), { code: 'LIMIT_REACHED' });
  await assert.rejects(desk.write(libraryId, 0, many(DISTRIBUTION_LIMITS.skills)), { code: 'LIMIT_REACHED' });
  assert.deepEqual(await rows(db), []);
  const rules = many(1000), sent = desk.write(libraryId, 0, rules);
  rules[uuid(0)].included = [];
  await sent;
  assert.deepEqual((await client(a).read(libraryId)).rules, many(1000));
});

test('read rejects tampered responses, omitted or replayed versions, and two valid signatures at the same version', async t => {
  const { a, desk, peer, db, libraryId } = await world(t);
  const b = await peer(), transport = a.transport()!;
  await desk.write(libraryId, 0, choices(selfId(b)));
  const access = b.service.libraryAccess()!;
  const unpinned = new DistributionClient({ folder: b.folder, cloud: {
    state: () => b.service.state(), ownerSession: () => b.service.ownerSession(),
    libraryAccess: () => ({ ...access, trust: () => ({
      accountId: access.device().accountId, pins: access.trust().pins.filter(p => p.deviceId === selfId(b)), removed: [],
    }) }),
  } });
  await assert.rejects(unpinned.read(libraryId), { code: 'UNVERIFIED' });
  const saved = await transport.query('distribution:current', { libraryId }) as {
    record: { signature: string; sealed: string; keys: { wrapped: string; signature: string }[] };
  };
  let answer: unknown = saved;
  const query = transport.query.bind(transport);
  transport.query = (name, args) => name === 'distribution:current' ? Promise.resolve(answer) : query(name, args);
  const { record } = saved;
  for (const change of [
    { accountId: 'differentaccount' }, { libraryId: digest('a') },
    { record: { ...record, sealed: record.sealed.slice(2) } },
    { record: { ...record, signature: record.keys[0].signature } },
    { record: { ...record, keys: [{ ...record.keys[0], wrapped: 'a'.repeat(80) }] } },
    { record: { ...record, keys: [...record.keys, ...record.keys] } },
  ]) {
    answer = { ...saved, ...change };
    await assert.rejects(client(a).read(libraryId), { code: 'UNVERIFIED' });
  }
  answer = { ...saved, record: null };
  await assert.rejects(client(a).read(libraryId), { code: 'ROLLBACK' });
  answer = { ...saved, libraryFrom: 2, keyGeneration: 2, record: null };
  await assert.rejects(client(a).read(libraryId), { code: 'ROLLBACK' });
  // Simulate a relay showing another machine an empty library and obtaining a second genuine v1.
  const [first] = await rows(db);
  await db.run(ctx => ctx.db.delete(first._id));
  await client(b).write(libraryId, 0, {});
  answer = await query('distribution:current', { libraryId });
  await assert.rejects(client(a).read(libraryId), { code: 'ROLLBACK' });
  const [fork] = await rows(db);
  await db.run(async ctx => {
    await ctx.db.delete(fork._id);
    const { _id, _creationTime, ...doc } = first;
    await ctx.db.insert('distributions', doc);
  });
  await desk.write(libraryId, 1, {});
  answer = saved;
  await assert.rejects(client(a).read(libraryId), { code: 'ROLLBACK' });
  const file = path.join(a.folder, fs.readdirSync(a.folder).find(name => name.startsWith('distribution-'))!);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(uuid(1)));
  fs.writeFileSync(file, '{');
  await assert.rejects(client(a).read(libraryId), { code: 'LOCAL_STORAGE' });
  await assert.rejects(desk.write(libraryId, 2, {}), { code: 'LOCAL_STORAGE' });
  assert.equal((await rows(db))[0].write.version, 2);
});

test('changes to the live session invalidate outstanding reads, watches and writes, and diagnostics never escape', async t => {
  const { a, db, libraryId, network } = await world(t);
  let session = 1;
  const cloud = {
    state: () => a.service.state(), libraryAccess: () => a.service.libraryAccess(),
    ownerSession: () => ({ ...a.service.ownerSession()!, session }),
  };
  const c = new DistributionClient({ cloud, folder: a.folder });
  let signals = 0;
  const stop = c.watch(libraryId, () => { signals++; });
  const pendingRead = c.read(libraryId);
  session++;
  await assert.rejects(pendingRead, { code: 'PREVIEW_STALE' });
  await network.settle();
  assert.equal(signals, 0);
  stop();
  assert.ok(!fs.readdirSync(a.folder).some(name => name.startsWith('distribution-')));
  await c.read(libraryId);
  session++;
  await assert.rejects(c.write(libraryId, 0, {}), { code: 'PREVIEW_STALE' });
  assert.deepEqual(await rows(db), []);
  const before = fs.readdirSync(a.folder).find(name => name.startsWith('distribution-'))!;
  const file = path.join(a.folder, before), data = fs.readFileSync(file, 'utf8');
  await c.read(libraryId);
  const inFlight = c.write(libraryId, 0, {});
  session++;
  await assert.rejects(inFlight, { code: 'PREVIEW_STALE' });
  assert.equal(fs.readFileSync(file, 'utf8'), data, 'a late acknowledgement cannot update another session');
  network.gate = async name => {
    if (name.startsWith('distribution:')) throw Object.assign(new Error('secret'), { data: { code: 'private device name', message: a.folder } });
  };
  await assert.rejects(c.read(libraryId), (error: Error & { code: string }) =>
    error.code === 'UNAVAILABLE' && !error.message.includes(a.folder) && !error.message.includes('secret'));
});

test('library limits, bounded fresh-start cleanup and account deletion are isolated by account and epoch', async t => {
  const { a, db, desk, libraryId, join, network } = await world(t);
  const other = await join('Other', 'user_other');
  await until(network, () => connected(other).ready, 'other account');
  await client(other).write(libraryId, 0, {});
  await desk.write(libraryId, 0, {});
  for (let i = 1; i < DISTRIBUTION_LIMITS.libraries; i++) await desk.write(i.toString(16).padStart(64, '0'), 0, {});
  await assert.rejects(desk.write(digest('a'), 0, {}), { code: 'LIMIT_REACHED' });
  const prior = (await rows(db)).find(row => row.author === selfId(a))!;
  const as = await asToken(db, (await a.service.ownerSession()!.token())!);
  await a.service.close();
  await db.run(async ctx => {
    await ctx.db.patch(prior.accountId, { keyGeneration: 2, libraryFrom: 2 });
    await isolateLibrary(ctx as never, (await ctx.db.get(prior.accountId))! as never, 2);
  });
  assert.equal((await call.query(as, 'distribution:current', { libraryId })).record, null);
  await assert.rejects(call.mutation(as, 'distribution:set', request(prior)), denied('CONFLICT'));
  await db.finishAllScheduledFunctions(() => {});
  assert.deepEqual((await rows(db)).map(row => row.author), [selfId(other)]);
  const confirmed = await call.action(person(db, 'user_other'), 'lifecycle:deleteAccount', { sessionToken: clerkToken('user_other'), confirm: 'DELETE' });
  assert.equal(confirmed.state, 'running');
  await db.finishAllScheduledFunctions(() => {});
  assert.deepEqual(await rows(db), []);
});

test('a confirmed library reset can reuse the same release library ID without restoring the previous choices', async t => {
  const { a, desk, db, network, libraryId, join } = await world(t);
  await desk.write(libraryId, 0, choices('otherdevice1'));
  // Still waiting for approval when the only linked machine is removed.
  await a.service.setApproval({ required: true });
  const waiting = await join('Replacement');
  const vault = new Vault(waiting.folder, waiting.box, CONFIG).load();
  assert.equal(vault.kind, 'ok');
  const deviceId = vault.record.deviceId;
  const lock = () => {
    const state = waiting.service.state();
    return state.status === 'pending' ? state.library : undefined;
  };
  await revoke(db, subject, selfId(a));
  await until(network, () => !!lock()?.locked, 'a locked account');
  await call.action(person(db, subject), 'recovery:authorize', { deviceId, purpose: 'reset', sessionToken: clerkToken(subject) });
  await until(network, () => lock()?.allowed === 'reset', 'reset authorization');
  waiting.io.confirmFreshStart = async () => true;
  await waiting.service.startFresh();
  await until(network, () => Boolean(waiting.service.libraryAccess()?.keys(2)?.encrypt), 'fresh library');
  // Reuse the old local version marks, as when a machine enrolls again in place.
  const reset = new DistributionClient({ cloud: waiting.service, folder: a.folder });
  assert.deepEqual(await reset.read(libraryId), empty);
  assert.equal((await reset.write(libraryId, 0, {})).version, 1);
  await db.finishAllScheduledFunctions(() => {});
  assert.deepEqual((await rows(db)).map(row => row.write.libraryFrom), [2]);
  assert.deepEqual(await reset.read(libraryId), { version: 1, rules: {}, by: selfId(waiting) });
});
