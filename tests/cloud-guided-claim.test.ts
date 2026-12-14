/** Guided creation on disposable library workers and the real Convex functions in memory. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test, type TestContext } from 'node:test';
import { GuidedSync } from '../packages/cloud/guided';
import type { GuidePreview, GuideState } from '../packages/cloud/guided-contract';
import { cloudErrorCode } from '../packages/cloud/transport';
import { ciphertextDigest } from '../packages/protocol/releases';
import { asToken, backend, call, enroll, newDevice, person, revoke, session, type Backend } from './cloud-fixture';
import { digest, selfId } from './cloud-machines';
import { agentsCopy, approve, desk, publish, skill, type Desk } from './cloud-sync-desk';
import { TestCloud } from './cloud-transport';

const claim = 'distribution:claimFirstLibrary';
const args = (libraryId: string, keyGeneration = 1) => ({ libraryId, keyGeneration, uploadsSince: 0 });
const denied = (code: string) => (error: unknown) => cloudErrorCode(error) === code;
const account = (db: Backend) => db.run(async ctx => (await ctx.db.query('accounts').unique())!);

function guided(t: TestContext, d: Desk, name: string) {
  const { sync, m, wb } = d;
  const reports: (string[] | null)[] = [];
  const guide = new GuidedSync({
    sync, cloud: m.service, folder: m.folder, library: () => wb.canonical, entitlement: () => 'active',
    writeTrust: () => false, rpc: async (method, input) => d.router.call(method, input),
    report: ids => { reports.push(ids); m.service.reportGuided(ids, ids?.length ? sync.libraryId() : null); },
  });
  t.after(() => { guide.close(); d.close(); });
  const itemId = wb.create({ title: name, kind: 'skill', content: skill(name, 'Check the results.') }).id;
  approve(wb, itemId);
  const run = <T = GuideState>(method: string, input = {}) => guide.call('cloudGuide.' + method, input) as Promise<T>;
  async function preview() {
    const state = await run('refresh');
    assert.equal(state.problem, '');
    const plan = await run<GuidePreview>('preview', {
      version: state.version, setup: true, choices: [{ itemId, action: 'core' }],
      settings: { ...state.settings, targetIds: d.view().targets.map(t => t.targetId) },
    });
    assert.deepEqual(plan.steps.filter(step => step.problem), []);
    return plan.token;
  }
  async function afterApproval() {
    const { version } = await run('refresh');
    return run('afterApproval', { version, itemId, revision: wb.getItem(itemId).revision, action: 'core', confirm: true });
  }
  return { ...d, itemId, run, reports, preview, afterApproval, installed: () => fs.existsSync(agentsCopy(d.home, name)),
    apply: (token: string) => run('apply', { token, confirm: true }) };
}

test('simultaneous first confirmations leave the loser untouched and able to join and publish', { timeout: 20_000 }, async t => {
  const db = backend(), cloud = new TestCloud(db);
  const a = guided(t, await desk(() => {}, db, cloud), 'desk-review');
  const b = guided(t, await desk(() => {}, db, cloud, a.m), 'laptop-review');
  const desktops = [a, b], tokens = await Promise.all(desktops.map(d => d.preview()));
  const reserved = desktops.map(d => d.sync.guidedScope());
  assert.notEqual(reserved[0].libraryId, reserved[1].libraryId);
  assert.equal((await account(db)).guidedClaim, undefined);

  // Neither mutation reaches Convex until both desktops have finished discovery for Apply.
  let arrivals = 0, release!: () => void;
  const both = new Promise<void>(resolve => { release = resolve; });
  cloud.gate = async name => {
    if (name !== claim) return;
    if (++arrivals === 2) release();
    await both;
  };
  const results = await Promise.allSettled(desktops.map((d, i) => d.apply(tokens[i])));
  cloud.gate = null;
  assert.equal(arrivals, 2);
  const i = results.findIndex(r => r.status === 'fulfilled');
  assert.ok(i >= 0);
  const winner = desktops[i], loser = desktops[1 - i], failure = results[1 - i];
  assert.equal(failure.status, 'rejected');
  assert.equal(failure.reason.code, 'JOIN_REQUIRED');
  assert.match(failure.reason.message, /refresh.*join/i);
  assert.equal(winner.view().library.identity, reserved[i].library);
  assert.equal(winner.installed(), true);
  assert.equal((await account(db)).guidedClaim?.libraryId, reserved[i].libraryId);
  assert.deepEqual(loser.router.call('cloudLocal.identity'), { library: null, origin: null });
  assert.deepEqual(loser.reports, []);
  assert.equal(loser.installed(), false);
  assert.equal(loser.view().queue.length, 0);
  assert.equal(fs.readdirSync(loser.m.folder).some(name => name.startsWith('guide-')), false);
  assert.equal(cloud.calls.filter(c => c.name === 'releases:begin').length, 1);
  assert.equal(cloud.calls.filter(c => c.name === 'distribution:set').length, 1);

  assert.equal((await loser.run('refresh')).setup, 'offer');
  const choices = loser.view().library.adoptable;
  assert.equal(choices.length, 1);
  assert.equal(loser.sync.libraryId(), null);
  await loser.call('cloudSync.adopt', { library: choices[0].library, confirm: true });
  assert.equal(loser.sync.libraryId(), winner.sync.libraryId());
  const joined = await loser.apply(await loser.preview());
  assert.deepEqual(joined.outcomes.filter(o => !o.ok), []);
  assert.deepEqual(Object.keys(joined.rules).sort(), [winner.itemId, loser.itemId].sort());
  assert.equal(loser.installed(), true);
  const feeds = await db.run(ctx => ctx.db.query('releaseFeeds').collect());
  assert.deepEqual(feeds.map(f => [f.library, f.seq]), [[reserved[i].libraryId, 2]]);
});

test('lost claim acknowledgement can be retried, including from a clone with the same identity', async t => {
  const db = backend(), cloud = new TestCloud(db);
  const a = guided(t, await desk(() => {}, db, cloud), 'first-approval');
  const b = guided(t, await desk(() => {}, db, cloud, a.m), 'clone-approval');
  const token = await a.preview(), scope = a.sync.guidedScope();
  cloud.lose = name => name === claim;
  await assert.rejects(a.apply(token), { code: 'UNAVAILABLE' });
  cloud.lose = null;
  assert.deepEqual(a.reports, []);
  assert.equal(a.sync.libraryId(), null);
  assert.equal((await account(db)).guidedClaim?.libraryId, scope.libraryId);
  assert.equal(await a.m.transport()!.mutation(claim, args(scope.libraryId)), 'claimed');
  // A distinct established folder cannot take over the reservation or have its identity replaced.
  const other = guided(t, await desk(() => {}, db, cloud, a.m), 'different-folder');
  const own = await other.sync.ensureLibrary(() => {});
  await assert.rejects(other.afterApproval(), { code: 'LIBRARY_MISMATCH' });
  assert.equal(other.sync.libraryId(), own);
  assert.deepEqual(other.reports, []);
  b.router.call('cloudLocal.identity', { adopt: scope.library, confirm: true });
  const result = await b.afterApproval();
  assert.equal(result.outcomes[0].ok, true);
  assert.equal(b.sync.libraryId(), scope.libraryId);
  assert.equal(await a.m.transport()!.mutation(claim, args(scope.libraryId)), 'existing');
  assert.equal(await a.m.transport()!.mutation(claim, args(digest('a'))), 'join');
  assert.equal(a.sync.libraryId(), null);
});

test('a visible manual publication takes precedence over a pending guided claim', async t => {
  const db = backend(), cloud = new TestCloud(db);
  const a = guided(t, await desk(() => {}, db, cloud), 'manual-review');
  const transport = a.m.transport()!;
  assert.equal(await transport.mutation(claim, args(digest('a'))), 'claimed');
  await publish(a, a.itemId);
  assert.equal(await transport.mutation(claim, args(digest('a'))), 'join');
  assert.equal(await transport.mutation(claim, args(a.sync.libraryId()!)), 'existing');
});

test('abandoned claims expire after in-flight uploads end and do not cross a reset', async t => {
  const db = backend(), d = await desk(() => {}, db);
  t.after(() => d.close());
  const as = await asToken(db, (await d.m.service.ownerSession()!.token())!);
  await d.m.service.close();
  const reserve = (id: string, generation = 1) => call.mutation(as, claim, args(digest(id), generation));
  assert.equal(await reserve('a'), 'claimed');
  const { _id, guidedClaim } = await account(db);
  assert.ok(guidedClaim && guidedClaim.expiresAt > Date.now() && guidedClaim.expiresAt <= Date.now() + 15 * 60_000);
  assert.equal(await reserve('b'), 'busy');
  const parts = [digest('d')];
  const { uploadId } = await call.mutation(as, 'releases:begin', {
    library: digest('a'), itemKey: digest('c'), releaseId: 'e'.repeat(32),
    keyGeneration: 1, size: 1, parts, digest: ciphertextDigest(1, parts),
  });
  await db.run(ctx => ctx.db.patch(_id, { guidedClaim: { ...guidedClaim, expiresAt: Date.now() - 1 } }));
  assert.equal(await reserve('b'), 'busy');
  await call.mutation(as, 'releases:abandon', { uploadId });
  assert.equal(await reserve('b'), 'claimed');
  await db.run(ctx => ctx.db.patch(_id, { keyGeneration: 2, libraryFrom: 2 }));
  await assert.rejects(reserve('c'), denied('CONFLICT'));
  assert.equal(await reserve('c', 2), 'claimed');
  assert.equal((await account(db)).guidedClaim?.libraryFrom, 2);
});

test('claim requires a current trusted writer, fresh upload access, no pending rotation and an opaque digest', async t => {
  const db = backend(), d = await desk(() => {}, db);
  t.after(() => d.close());
  const as = await asToken(db, (await d.m.service.ownerSession()!.token())!);
  const deviceId = selfId(d.m), pending = newDevice(), input = args(digest('a'));
  await enroll(db, pending, 'user_ada');
  await assert.rejects(call.mutation(person(db, 'user_ada'), claim, input), denied('UNAUTHENTICATED'));
  await assert.rejects(call.mutation(await session(db, pending), claim, input), denied('DEVICE_NOT_TRUSTED'));
  await assert.rejects(call.mutation(as, claim, args('a'.repeat(32))), denied('INVALID_INPUT'));
  await assert.rejects(call.mutation(as, claim, args(input.libraryId, 2)), denied('CONFLICT'));
  const { _id } = await account(db);
  await d.m.service.close();
  await db.run(ctx => ctx.db.patch(_id, { rotationNeeded: true }));
  await assert.rejects(call.mutation(as, claim, input), denied('CONFLICT'));
  await db.run(ctx => ctx.db.patch(_id, { rotationNeeded: false }));
  await call.mutation(db, 'operations:pause', { switch: 'uploads', note: 'test' });
  await assert.rejects(call.mutation(as, claim, input), denied('PAUSED'));
  await call.mutation(db, 'operations:resume', { switch: 'uploads' });
  await assert.rejects(call.mutation(as, claim, input), denied('EXPIRED'));
  const previous = process.env.KILN_BILLING_FREE_DEVELOPMENT;
  try {
    delete process.env.KILN_BILLING_FREE_DEVELOPMENT;
    await assert.rejects(call.mutation(as, claim, input), denied('PAYMENT_REQUIRED'));
  } finally { process.env.KILN_BILLING_FREE_DEVELOPMENT = previous; }
  await revoke(db, 'user_ada', deviceId);
  await assert.rejects(call.mutation(as, claim, input), denied('DEVICE_REVOKED'));
  assert.equal((await account(db)).guidedClaim, undefined);
});
