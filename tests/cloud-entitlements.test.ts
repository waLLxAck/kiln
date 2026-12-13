/** Exercise real server functions against the in-memory backend, with no payment provider or network. */
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import schema from '../convex/schema';
import { HOSTED_DATA, isolateLibrary } from '../convex/lifecycle';
import { OPERATIONS, requireStorageRoom } from '../convex/lib/policy';
import { CAN, CAPABILITIES, configuredEntitlement, entitlementForOwner } from '../convex/lib/entitlements';
import { freeDevelopment } from '../convex/lib/accessConfig';
import { envelopeDigest, sha256Hex } from '../packages/protocol/cloud';
import { ciphertextDigest } from '../packages/protocol/releases';
import { newLibraryKey, signEnvelope, signStatement, wrapLibraryKey } from '../packages/cloud/crypto';
import {
  approve, backend, call, clerkToken, enroll, newDevice, person, redeem, revoke, session, startEnrollment, CLERK, type Backend, type TestDevice,
} from './cloud-fixture';

const DAY = 86_400_000, MiB = 1024 * 1024;
const A = 'user_Ada123', B = 'user_Bob456';
const modes = [['KILN_SELF_HOST_USERS', 'self-managed'], ['KILN_PILOT_USERS', 'pilot']] as const;
const conflicts = [
  'KILN_BILLING_LIVE', 'STRIPE_API_KEY', 'STRIPE_WEBHOOK_SECRET', 'KILN_BILLING_PRICE_ID',
  'KILN_BILLING_ACCEPTED_PRICE_IDS', 'KILN_BILLING_PORTAL_CONFIGURATION', 'KILN_BILLING_FREE_DEVELOPMENT',
];
const variables = [...modes.map(([name]) => name), ...conflicts, 'KILN_BILLING_DEVICE_ALLOWANCE', 'KILN_BILLING_STORAGE_BYTES',
  'RESEND_API_KEY', 'KILN_SHARE_EMAIL_FROM'];
const saved = variables.map(name => [name, process.env[name]] as const);
beforeEach(() => {
  backend(); // Initialize the shared fixture once, then remove its free development override.
  for (const name of variables) delete process.env[name];
});
after(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function world() {
  process.env.KILN_SELF_HOST_USERS = [A, B].join(',');
  return backend();
}

const code = (error: unknown) => (error as { data?: { code?: string } }).data?.code ?? (error instanceof Error ? error.message : String(error));
async function rejects(promise: Promise<unknown>, expected: string) {
  try { await promise; } catch (error) { assert.equal(code(error), expected, String((error as Error)?.message)); return; }
  assert.fail(`expected ${expected}`);
}
const owner = (subject: string) => `${CLERK}|${subject}`;
const status = (t: Backend, subject: string) => call.query(person(t, subject), 'billing:status');

async function wrap(by: TestDevice, to: TestDevice, key: string, keyGeneration: number) {
  const fields = { accountId: by.accountId!, deviceId: to.id!, encryptionKey: to.secrets.encryption.x, keyGeneration };
  const envelope = await wrapLibraryKey(key, fields);
  return { envelope, signature: signEnvelope(by.secrets.signing, envelope, { ...fields, by: by.id! }) };
}
async function founder(t: Backend, subject: string) {
  const desk = newDevice(); await enroll(t, desk, subject);
  const key = newLibraryKey(), { envelope, signature } = await wrap(desk, desk, key, 1);
  await call.mutation(await session(t, desk), 'devices:establish', { keyGeneration: 1, ...envelope, signature });
  return { desk, key };
}
async function member(t: Backend, admitter: TestDevice, key: string, subject: string) {
  const device = newDevice(); await enroll(t, device, subject);
  const { envelope, signature } = await wrap(admitter, device, key, 1);
  const admission = signStatement(admitter.secrets.signing, 'device.admit', { accountId: admitter.accountId!, deviceId: device.id!, signingKey: device.secrets.signing.x, encryptionKey: device.secrets.encryption.x, keyGeneration: 1, envelope: envelopeDigest(envelope), by: admitter.id! });
  await call.mutation(await session(t, admitter), 'devices:admit', { deviceId: device.id, keyGeneration: 1, ...envelope, signature, admission });
  return device;
}
type As = Awaited<ReturnType<typeof session>>;
const data = 'B'.repeat(1000);
const inventory = async (as: As, generation: number) => {
  const { inventoryId } = await call.mutation<{ inventoryId: string }>(as, 'inventories:begin', { generation, keyGeneration: 1, chunks: 1, size: data.length, digest: sha256Hex(data) });
  return {
    inventoryId,
    put: () => call.mutation(as, 'inventories:put', { inventoryId, index: 0, data }),
    complete: () => call.mutation(as, 'inventories:complete', { inventoryId }),
  };
};
const hex = (n: number, width = 32) => n.toString(16).padStart(width, '0');
let releases = 0;
/** Starts a release upload of `size` bytes (parts declared, none sent). */
function beginRelease(as: As, size: number, keyGeneration = 1) {
  const count = Math.ceil(size / (4 * MiB)), parts = Array.from({ length: count }, (_, i) => sha256Hex(`part ${releases} ${i}`));
  return call.mutation<{ uploadId: string }>(as, 'releases:begin', { library: hex(1), itemKey: hex(2), releaseId: hex(1000 + ++releases), keyGeneration, size, parts, digest: ciphertextDigest(size, parts) });
}
type Standing = { state: string; reason: string; paid: boolean; can: Record<string, boolean>; usage: { devices: number; storageBytes: number }; paused: string[]; closing: boolean; accessSince: number | null; deletesAt: number | null; graceEndsAt: number | null };
const standing = (as: As) => call.query<Standing>(as, 'access:status');

/** Every row in every table, as JSON per table. */
const tables = (t: Backend) => t.run(async ctx => {
  const out: Record<string, string> = {};
  for (const name of Object.keys(HOSTED_DATA)) out[name] = JSON.stringify(await ctx.db.query(name as never).collect());
  return out;
});

test('no implicit access and no anonymous account status', async () => {
  const t = backend();
  await rejects(call.query(t, 'billing:status'), 'UNAUTHENTICATED');
  await rejects(call.query(t, 'access:status'), 'UNAUTHENTICATED');
  const missing = await status(t, A);
  assert.deepEqual([missing.state, missing.paid, missing.canSubscribe, missing.canManage], ['none', false, false, false]);
  await rejects(approve(t, A, await startEnrollment(t, newDevice())), 'PAYMENT_REQUIRED');
  assert.equal(await t.run(ctx => ctx.db.query('accounts').first()), null);
});

test('development access is explicit, isolated and disabled on production or live settings', () => {
  const dev = { KILN_BILLING_FREE_DEVELOPMENT: '1' };
  assert.equal(freeDevelopment({}), false);
  assert.equal(freeDevelopment({ KILN_BILLING_FREE_DEVELOPMENT: 'true' }), false);
  assert.equal(configuredEntitlement(owner(A), dev)?.state, 'development');
  for (const extra of [{ KILN_BILLING_LIVE: '1' }, { STRIPE_API_KEY: 'rk_live_invalid' }, { CONVEX_DEPLOYMENT: 'prod:test' },
    { CONVEX_DEPLOYMENT_TYPE: 'production' }, { CONVEX_DEPLOYMENT_TYPE: 'prod' }, { KILN_PILOT_USERS: '' }, { KILN_SELF_HOST_USERS: A }]) {
    assert.equal(freeDevelopment({ ...dev, ...extra }), false);
  }
});

test('every state keeps revocation and deletion, only read-only states preserve export without writes', () => {
  for (const state of Object.keys(CAN) as (keyof typeof CAN)[]) { assert.equal(CAN[state].revoke, true); assert.equal(CAN[state].delete, true); }
  for (const state of ['active', 'past_due', 'development'] as const) assert.ok(CAPABILITIES.every(c => CAN[state][c]));
  for (const state of ['suspended', 'grace'] as const) assert.deepEqual(CAPABILITIES.filter(c => CAN[state][c]), ['connect', 'read', 'export', 'revoke', 'delete']);
  for (const state of ['none', 'expired'] as const) assert.deepEqual(CAPABILITIES.filter(c => CAN[state][c]), ['revoke', 'delete']);
});

for (const [name, reason] of modes) {
  test(`${reason} fails closed on malformed lists and conflicting configuration`, async () => {
    const t = backend();
    for (const invalid of ['', '  ', '*', 'user_', 'user_Ada*', 'ada@example.test', owner(A), `${A},`, `,${A}`, `${A},,${B}`, `${A},*`, `${A} ${B}`]) {
      process.env[name] = invalid;
      const current = await status(t, A);
      assert.deepEqual([current.reason, current.state, current.paid], ['access-not-configured', 'none', false]);
    }
    process.env[name] = A;
    for (const conflict of [...conflicts, name === 'KILN_PILOT_USERS' ? 'KILN_SELF_HOST_USERS' : 'KILN_PILOT_USERS']) {
      process.env[conflict] = conflict.endsWith('_USERS') ? A : '1';
      const current = await status(t, A);
      assert.deepEqual([current.reason, current.paid, current.canSubscribe, current.canManage], ['access-not-configured', false, false, false]);
      delete process.env[conflict];
    }
  });

  test(`${reason} checks exact Clerk identity on approval, redemption and every device operation`, async () => {
    const t = backend();
    process.env[name] = `${A}, ${B}`;
    const request = await startEnrollment(t, newDevice());
    for (const subject of [A.toLowerCase(), A.slice(0, -1), A + 'b', 'user_Other']) {
      const other = person(t, subject, { email: `${A}@example.com` });
      const denied = await call.query(other, 'billing:status');
      assert.deepEqual([denied.state, denied.reason, denied.paid, denied.canSubscribe], ['none', reason + '-denied', false, false]);
      const { access } = await call.query(other, 'enrollment:forApproval', { request: request.request });
      assert.equal(access.code, 'PAYMENT_REQUIRED');
      assert.doesNotMatch(access.message, /subscri|payment|user_/i);
      await rejects(approve(t, subject, request), 'PAYMENT_REQUIRED');
    }
    assert.equal(await t.run(ctx => ctx.db.query('accounts').first()), null);
    for (const wrong of [A, 'https://another.test|' + A, owner('extra|' + A)]) {
      assert.equal(configuredEntitlement(wrong)?.can.publish, false);
    }
    for (const subject of [A, B]) {
      const grant = await status(t, subject);
      assert.deepEqual([grant.state, grant.reason, grant.paid, grant.usage], ['active', reason, true, null]);
      assert.deepEqual([grant.billing.checkout, grant.billing.manage, grant.billing.development, grant.canSubscribe, grant.canManage, grant.renews], Array(6).fill(false));
      assert.deepEqual([grant.paidThrough, grant.recheckAt, grant.graceEndsAt, grant.deletesAt, grant.checkout, grant.syncedAt], Array(6).fill(null));
      assert.doesNotMatch(JSON.stringify(grant), /user_|example.com|clerk.kiln.test/);
    }
    await rejects(approve(t, A, request, { fva: [45, -1] }), 'REVERIFICATION_REQUIRED');
    const { desk } = await founder(t, A), as = await session(t, desk);
    await rejects(call.query(as, 'billing:status'), 'UNAUTHENTICATED');
    await rejects(call.query(person(t, A), 'access:status'), 'UNAUTHENTICATED');
    const current = await standing(as);
    assert.equal(current.reason, reason);
    assert.deepEqual(current.usage, (await status(t, A)).usage);
    const pending = newDevice();
    await enroll(t, pending, A);
    await rejects(call.query(await session(t, pending), 'devices:fleet'), 'DEVICE_NOT_TRUSTED');
    const laptop = newDevice(), next = await startEnrollment(t, laptop);
    assert.equal((await approve(t, A, next)).ok, true);
    const started = await inventory(as, 1);
    process.env[name] = B;
    await rejects(redeem(t, laptop, next), 'PAYMENT_REQUIRED');
    await rejects(started.put(), 'PAYMENT_REQUIRED');
    await rejects(beginRelease(as, 1024), 'PAYMENT_REQUIRED');
    await rejects(call.mutation(as, 'devices:heartbeat'), 'PAYMENT_REQUIRED');
    const blocked = await standing(as);
    assert.deepEqual([blocked.reason, blocked.can.read, blocked.can.revoke, blocked.can.delete], [reason + '-denied', false, true, true]);
    assert.equal((await call.query(as, 'shares:settings')).canShare, false);
    await revoke(t, A, pending.id!);
    assert.equal((await status(t, A)).usage.devices, 1);
  });
}

test('pilot always pauses remote commands and email delivery, including after an operator resume', async () => {
  const t = backend();
  process.env.KILN_PILOT_USERS = A;
  process.env.RESEND_API_KEY = 're_FakeForTestsOnly';
  process.env.KILN_SHARE_EMAIL_FROM = 'codes@example.test';
  const { desk } = await founder(t, A), as = await session(t, desk);
  assert.equal((await call.query(as, 'shares:settings')).emailCodes, false);
  assert.equal((await call.mutation(t, 'operations:resume', { switch: 'commands' })).paused, true);
  assert.deepEqual((await standing(as)).paused, ['commands']);
  assert.deepEqual(await call.query(as, 'requests:inbox', { lease: 'test' }), { accepting: false, reason: 'PAUSED' });
  await call.mutation(t, 'operations:pause', { switch: 'uploads' });
  await rejects(beginRelease(as, 1000), 'PAUSED');
  await call.mutation(t, 'operations:pause', { switch: 'enrollment' });
  await rejects(approve(t, A, await startEnrollment(t, newDevice())), 'PAUSED');
});

test('policy: the plan’s allowances hold for machines and for storage across releases and links, also for uploads at once', async () => {
  const t = world();
  process.env.KILN_BILLING_DEVICE_ALLOWANCE = '2';
  process.env.KILN_BILLING_STORAGE_BYTES = String(16 * MiB);
  const { desk, key } = await founder(t, A);
  await member(t, desk, key, A);
  const third = newDevice(), request = await startEnrollment(t, third);
  const offered = await call.query<{ full: boolean }>(person(t, A), 'enrollment:forApproval', { request: request.request });
  assert.equal(offered.full, true);
  await rejects(approve(t, A, request), 'LIMIT_REACHED');

  const as = await session(t, desk), accountId = desk.accountId!;
  // A guest link holds 8 MiB: a 10 MiB release doesn't fit beside it, a 4 MiB one does.
  await t.run(ctx => ctx.db.insert('shareUsage', { accountId: accountId as never, storedBytes: 8 * MiB, reservedBytes: 0, live: 1, uploads: 0 }));
  await rejects(beginRelease(as, 10 * MiB), 'LIMIT_REACHED');
  await beginRelease(as, 4 * MiB);
  assert.equal((await standing(as)).usage.storageBytes, 12 * MiB);
  // Two 3 MiB uploads at once with room for one: exactly one is refused.
  const both = await Promise.allSettled([beginRelease(as, 3 * MiB), beginRelease(as, 3 * MiB)]);
  assert.deepEqual(both.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(code((both.find(r => r.status === 'rejected') as PromiseRejectedResult).reason), 'LIMIT_REACHED');
  assert.equal((await standing(as)).usage.storageBytes, 15 * MiB);
  // The same rule for links (shares.ts calls it in its reservation).
  const room = (bytes: number) => t.run(async ctx => {
    const entitlement = await entitlementForOwner(ctx as never, owner(A));
    try { await requireStorageRoom(ctx as never, accountId as never, entitlement, bytes); return 'ok'; } catch (error) { return code(error); }
  });
  assert.deepEqual([await room(MiB), await room(MiB + 1)], ['ok', 'LIMIT_REACHED']);
});

// ---------------------------------------------------------------------------------------------------------------------------
// Operator switches and the access epoch

test('operator switches: uploads, commands and enrollment pause separately; reads go on; work started before a pause is refused after it', async () => {
  const t = world();
  const { desk } = await founder(t, A);
  const as = await session(t, desk);
  const started = await inventory(as, 1);
  await call.mutation(t, 'operations:pause', { switch: 'uploads', note: 'storage incident' });
  assert.deepEqual((await standing(as)).paused, ['uploads']);
  await rejects(started.put(), 'PAUSED');
  await rejects(inventory(as, 2), 'PAUSED');
  await rejects(beginRelease(as, 1000), 'PAUSED');
  await call.mutation(as, 'devices:heartbeat');
  const put = await as.fetch(`/releases/part?upload=${'a'.repeat(20)}&index=0`, { method: 'PUT', body: new Uint8Array(10) as unknown as BodyInit });
  assert.ok([404, 503].includes(put.status));
  const { controls } = await call.query<{ controls: { switch: string; paused: boolean; note: string | null }[] }>(t, 'operations:controls');
  const uploads = controls.find(c => c.switch === 'uploads')!;
  assert.deepEqual([uploads.paused, uploads.note, controls.filter(c => c.paused).length], [true, 'storage incident', 1]);

  await wait(5);
  await call.mutation(t, 'operations:resume', { switch: 'uploads' });
  // The upload started before the pause doesn't continue after it: the desktop starts it again.
  await rejects(started.put(), 'EXPIRED');
  await rejects(started.complete(), 'EXPIRED');
  const again = await inventory(as, 2); await again.put(); await again.complete();

  // Enrollment pauses on its own; an approval given before the pause can't be redeemed after it.
  const laptop = newDevice(), request = await startEnrollment(t, laptop);
  assert.equal((await approve(t, A, request)).ok, true);
  await wait(5);
  await call.mutation(t, 'operations:pause', { switch: 'enrollment' });
  const other = newDevice(), second = await startEnrollment(t, other);
  await rejects(approve(t, A, second), 'PAUSED');
  await call.mutation(t, 'operations:resume', { switch: 'enrollment' });
  assert.equal((await redeem(t, laptop, request)).state, 'expired', 'approved again under the new access');
  assert.equal((await approve(t, A, second)).ok, true);
  assert.equal((await redeem(t, other, second)).state, 'enrolled');

  // Remote requests have their own switch and policy entries, for convex/requests.ts.
  assert.deepEqual([OPERATIONS['request.send'].pause, OPERATIONS['request.run'].pause, OPERATIONS['request.send'].capability], ['commands', 'commands', 'request']);
});

test('deleting: only the caller’s own data, after typing DELETE and verifying again; machines are cut off at once, every hosted table emptied', async context => {
  // Hold scheduled cleanup until the checks on the immediate cutoff and the repeated request have both completed.
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const t = world();
  const { desk, key } = await founder(t, A);
  const laptop = await member(t, desk, key, A);
  const bob = await founder(t, B);
  const as = await session(t, desk), asBob = await session(t, bob.desk);
  await call.mutation(as, 'devices:heartbeat');
  const shared = await inventory(as, 1); await shared.put(); await shared.complete();
  await beginRelease(as, 1000);
  const bobShared = await inventory(asBob, 1); await bobShared.put(); await bobShared.complete();
  const pendingApproval = newDevice(), request = await startEnrollment(t, pendingApproval);
  assert.equal((await approve(t, A, request)).ok, true);

  const del = (subject: string, confirm: string, token = clerkToken(subject)) => call.action<{ state: string }>(person(t, subject), 'lifecycle:deleteAccount', { sessionToken: token, confirm });
  await rejects(del(A, 'delete'), 'INVALID_INPUT');
  await rejects(del(A, 'DELETE', clerkToken(A, { fva: [45, -1] })), 'REVERIFICATION_REQUIRED');
  await rejects(del(A, 'DELETE', clerkToken(B)), 'UNAUTHENTICATED');
  assert.equal(await t.run(ctx => ctx.db.query('cleanupJobs').first()), null, 'nothing started');

  const started = await del(A, 'DELETE');
  assert.equal(started.state, 'running');
  // At once: no machine of the account works, the approval can't be used.
  await rejects(call.mutation(as, 'devices:heartbeat'), 'DEVICE_REVOKED');
  await assert.rejects(session(t, laptop));
  assert.notEqual((await redeem(t, pendingApproval, request)).state, 'enrolled');
  // Asking twice is the same deletion.
  assert.equal((await del(A, 'DELETE')).state, 'running');
  assert.equal((await t.run(ctx => ctx.db.query('cleanupJobs').collect())).length, 1);

  await t.finishAllScheduledFunctions(() => context.mock.timers.tick(1));
  const status = await call.query<{ deletion: { state: string; reason: string; billing: string } }>(person(t, A), 'lifecycle:status');
  assert.deepEqual([status.deletion.state, status.deletion.reason, status.deletion.billing], ['done', 'requested', 'none']);
  // Nothing of Ada's account is left in any table whose rows are deleted; Bob's data is all there.
  const rows = await tables(t);
  const ada = [desk.accountId!, desk.id!, laptop.id!];
  for (const [name, { fate }] of Object.entries(HOSTED_DATA)) {
    if (fate !== 'deleted') continue;
    for (const id of ada) assert.equal(rows[name].includes(id), false, `${name} still holds ${id}`);
  }
  assert.ok(rows.accounts.includes(bob.desk.accountId!) && rows.inventories.includes(bob.desk.id!));
  assert.equal(JSON.parse(rows.inventoryChunks).length, 1, 'only Bob’s inventory chunk');
  await call.mutation(asBob, 'devices:heartbeat');
  assert.equal((await call.query<{ closing: boolean }>(person(t, A), 'billing:status')).closing, false);
  // The job keeps only a digest of the owner once finished.
  const job = (await t.run(ctx => ctx.db.query('cleanupJobs').first()))!;
  assert.equal(job.owner, null); assert.equal(job.accountId !== null, true);
  assert.ok(!JSON.stringify(job).includes(A));
});

test('fresh start: the old library’s releases and uploads go, their storage is freed and heads forget them; the new library stays', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const t = world();
  const { desk } = await founder(t, A);
  const as = await session(t, desk);
  const old = await beginRelease(as, 1000);
  const accountId = desk.accountId! as never, deviceId = desk.id! as never;
  // Two published releases of one item, made directly: one wrapped only under the old library (generation 1), one under the new (3).
  const planted = await t.run(async ctx => {
    const make = async (n: number, wrappedThrough: number) => {
      const releaseId = hex(n), size = 600, file = await ctx.storage.store(new Blob([new Uint8Array(size)]));
      const uploadId = await ctx.db.insert('releaseUploads', { accountId, deviceId, library: hex(1), itemKey: hex(2), releaseId, keyGeneration: wrappedThrough, size, parts: [sha256Hex(String(n))], digest: sha256Hex('d' + n), status: 'published', createdAt: Date.now(), expiresAt: Date.now() + DAY });
      await ctx.db.insert('releaseParts', { uploadId, index: 0, storageId: file, size });
      const manifest = { protocol: 1, accountId: String(accountId), library: hex(1), itemKey: hex(2), releaseId, prior: null, priorSeq: 0, priorWithdrawn: false, keyGeneration: wrappedThrough, keyCheck: sha256Hex('k'), revision: 'AA', size, parts: [sha256Hex(String(n))], digest: sha256Hex('d' + n), author: String(deviceId), createdAt: Date.now() };
      await ctx.db.insert('releases', { accountId, library: hex(1), itemKey: hex(2), releaseId, uploadId, manifest, signature: 'sig', author: deviceId, keys: [], wrappedThrough, status: 'live', publishedAt: Date.now() });
      return { releaseId, file };
    };
    const a = await make(501, 1), b = await make(502, 3);
    const usage = (await ctx.db.query('releaseUsage').first())!;
    await ctx.db.patch(usage._id, { storedBytes: usage.storedBytes + 1200, releases: usage.releases + 2 });
    await ctx.db.insert('releaseHeads', { accountId, library: hex(1), itemKey: hex(2), seq: 4, tip: a.releaseId, withdrawn: false, withdrawal: null, resolution: null, candidates: [b.releaseId], history: [a.releaseId], updatedAt: Date.now() });
    return { a, b };
  });
  const before = await t.run(async ctx => (await ctx.db.query('releaseUsage').first())!);
  assert.deepEqual([before.storedBytes, before.reservedBytes, before.releases, before.uploads], [1200, 1000, 2, 1]);

  // The fresh start (recovery.ts `reset` calls this in its transaction): the new library's keys start at generation 3.
  await t.run(async ctx => { const account = (await ctx.db.get(accountId))!; await isolateLibrary(ctx as never, account as never, 3); });
  await t.finishAllScheduledFunctions(() => context.mock.timers.tick(1));
  const after = await t.run(async ctx => ({
    usage: (await ctx.db.query('releaseUsage').first())!,
    releases: (await ctx.db.query('releases').collect()).map(r => r.releaseId),
    uploads: (await ctx.db.query('releaseUploads').collect()).map(u => u.releaseId),
    head: (await ctx.db.query('releaseHeads').first())!,
    oldFile: (await ctx.storage.get(planted.a.file)) !== null, newFile: (await ctx.storage.get(planted.b.file)) !== null,
    feed: await ctx.db.query('releaseFeeds').first(),
    job: (await ctx.db.query('cleanupJobs').first())!,
  }));
  assert.deepEqual(after.releases, [planted.b.releaseId]);
  assert.deepEqual(after.uploads, [planted.b.releaseId], 'the old library’s unfinished upload went too');
  assert.deepEqual([after.usage.storedBytes, after.usage.reservedBytes, after.usage.releases, after.usage.uploads], [600, 0, 1, 0], 'quota reclaimed');
  assert.deepEqual([after.oldFile, after.newFile], [false, true], 'the old release’s file is deleted, the new one’s kept');
  assert.deepEqual([after.head.tip, after.head.candidates, after.head.history, after.head.seq], [null, [planted.b.releaseId], [], 5]);
  assert.ok(after.feed && after.feed.seq >= 1, 'machines watching the library hear of it');
  assert.deepEqual([after.job.kind, after.job.reason, after.job.state], ['library', 'fresh-start', 'done']);
  void old;
  // The account and its machines are untouched.
  await call.mutation(as, 'devices:heartbeat');
});

test('the lifecycle registry names every table, so a new table must decide what deleting an account does with it', () => {
  const tables = Object.keys((schema as unknown as { tables: Record<string, unknown> }).tables).sort();
  assert.deepEqual(Object.keys(HOSTED_DATA).sort(), tables);
  for (const [name, entry] of Object.entries(HOSTED_DATA)) if (entry.fate !== 'deleted') assert.ok(entry.note.length > 0, `${name} says why it isn’t deleted`);
});
