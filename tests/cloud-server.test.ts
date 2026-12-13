import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { approve, asToken, backend, call, challenge, CLERK, clerkKey, clerkToken, enroll, everything, newDevice, person, redeem, revoke, session, SITE as SITE_URL, startEnrollment, type Backend, type Started, type TestDevice } from './cloud-fixture';
import { CLOUD_LIMITS, CLOUD_PROTOCOL, DEVICE_AUDIENCE, ENROLLMENT_REQUEST, enrollmentRequestPayload, enrollmentRequestText, fromBase64Url, keyFingerprint, payloadAad, readEnrollmentRequest, sha256Hex, toBase64Url } from '../packages/protocol/cloud';
import * as enrollmentModule from '../convex/enrollment';
import { WRONG_CODES_PER_HOUR } from '../convex/enrollment';
import { SWEEP_BATCH } from '../convex/maintenance';
import { acceptedUntil } from '../convex/lib/clerk';
import { issueRequest, issuedRequest } from '../convex/lib/requests';
import { encryptPayload, newLibraryKey, signEnvelope, signStatement, unwrapLibraryKey, wrapLibraryKey } from '../packages/cloud/crypto';
import { envelopeDigest } from '../packages/protocol/cloud';

const code = (error: unknown) => (error as { data?: { code?: string } }).data?.code ?? (error instanceof Error ? error.message : String(error));
async function rejects(promise: Promise<unknown>, expected: string) {
  try { await promise; } catch (error) { assert.equal(code(error), expected); return; }
  assert.fail(`expected ${expected}`);
}

/** The founder establishes the library key, as the desktop does right after enrolling. */
async function establish(t: Backend, device: TestDevice, keyGeneration = 1) {
  const key = newLibraryKey(), me = await session(t, device);
  const envelope = await wrapLibraryKey(key, { accountId: device.accountId!, deviceId: device.id!, encryptionKey: device.secrets.encryption.x, keyGeneration });
  const signature = signEnvelope(device.secrets.signing, envelope, { accountId: device.accountId!, deviceId: device.id!, encryptionKey: device.secrets.encryption.x, keyGeneration, by: device.id! });
  await call.mutation(me, 'devices:establish', { keyGeneration, ...envelope, signature });
  return key;
}
async function admit(t: Backend, admitter: TestDevice, target: TestDevice, libraryKey: string, keyGeneration = 1) {
  const as = await session(t, admitter);
  const envelope = await wrapLibraryKey(libraryKey, { accountId: admitter.accountId!, deviceId: target.id!, encryptionKey: target.secrets.encryption.x, keyGeneration });
  const fields = { accountId: admitter.accountId!, deviceId: target.id!, encryptionKey: target.secrets.encryption.x, keyGeneration, by: admitter.id! };
  const signature = signEnvelope(admitter.secrets.signing, envelope, fields);
  const admission = signStatement(admitter.secrets.signing, 'device.admit', { accountId: admitter.accountId!, deviceId: target.id!, signingKey: target.secrets.signing.x, encryptionKey: target.secrets.encryption.x, keyGeneration, envelope: envelopeDigest(envelope), by: admitter.id! });
  return call.mutation(as, 'devices:admit', { deviceId: target.id, keyGeneration, ...envelope, signature, admission });
}
async function upload(as: Awaited<ReturnType<typeof session>>, data: string, generation: number, keyGeneration = 1) {
  const chunks = data.match(/.{1,250000}/g)!;
  const { inventoryId } = await call.mutation(as, 'inventories:begin', { generation, keyGeneration, chunks: chunks.length, size: data.length, digest: sha256Hex(data) });
  for (const [index, chunk] of chunks.entries()) await call.mutation(as, 'inventories:put', { inventoryId, index, data: chunk });
  return call.mutation(as, 'inventories:complete', { inventoryId });
}

/** The record a request gets when a person approves it, or null: nothing is stored about a request before that. */
const recordOf = async (t: Backend, request: { request: string }) => ((await everything(t)).enrollments as { _id: string; request: string; status: string; expiresAt: number }[]).find(r => r.request === readEnrollmentRequest(request.request)!.id) ?? null;
const patchRecord = async (t: Backend, request: { request: string }, fields: Record<string, unknown>) => {
  const row = await recordOf(t, request);
  await t.run(async ctx => { await ctx.db.patch(row!._id as never, fields as never); });
};
const forApproval = (t: Backend, subject: string, request: { request: string }) => call.query(person(t, subject), 'enrollment:forApproval', { request: request.request });

test('a founder enrolls with a typed code and proof of key possession, and the request is single use', async () => {
  const t = backend(), desktop = newDevice(), empty = await everything(t);
  const request = await startEnrollment(t, desktop);
  const issued = readEnrollmentRequest(request.request)!;
  assert.deepEqual([issued.signingKey, issued.encryptionKey, issued.expiresAt], [desktop.secrets.signing.x, desktop.secrets.encryption.x, request.expiresAt], 'the request names the desktop’s keys and its own lifetime');
  assert.deepEqual(await everything(t), empty, 'starting stored nothing');
  const shown = await forApproval(t, 'alice', request);
  assert.equal(shown.keyId, keyFingerprint(desktop.secrets.signing.x, desktop.secrets.encryption.x));
  assert.equal(shown.founder, true);
  assert.equal(shown.createdAt, issued.issuedAt);
  assert.equal('code' in shown, false, 'the site never reveals the code');

  assert.deepEqual(await redeem(t, desktop, request), { state: 'waiting' });
  const wrong = await approve(t, 'alice', { request: request.request, code: 'ZZZZ-ZZZZ' });
  assert.deepEqual(wrong, { ok: false, reason: 'code', attemptsLeft: CLOUD_LIMITS.codeAttempts - 1 });
  assert.equal(await recordOf(t, request), null, 'a wrong code stores no request');
  const approved = await approve(t, 'alice', { request: request.request, code: request.code.toLowerCase().replace('-', ' ') });
  assert.equal(approved.ok, true); assert.equal(approved.role, 'founder'); assert.equal(approved.accountHint, 'a•••@example.com', 'the site can say which account Kiln will show');
  assert.equal((await recordOf(t, request))?.status, 'approved', 'approving is what stores it');

  // Someone who saw the link but holds no private key cannot redeem it.
  const thief = newDevice();
  await rejects(call.mutation(t, 'enrollment:redeem', { request: request.request, signature: signStatement(thief.secrets.signing, 'enroll.redeem', { request: request.request }) }), 'INVALID_SIGNATURE');
  const enrolled = await redeem(t, desktop, request);
  assert.equal(enrolled.state, 'enrolled'); assert.equal(enrolled.status, 'trusted'); assert.equal(enrolled.accountHint, 'a•••@example.com');
  // Until the device's first session the same answer can be read again, never used again (the redelivery tests below).
  assert.deepEqual(await redeem(t, desktop, request), enrolled);
  await session(t, desktop);
  assert.deepEqual(await redeem(t, desktop, request), { state: 'used' });
  // Keys are single use: a new request for them can be started (nothing is stored), but never approved or used.
  const again = await startEnrollment(t, desktop);
  assert.equal(await forApproval(t, 'alice', again), null);
  assert.deepEqual(await approve(t, 'alice', again), { ok: false, reason: 'gone' });
  assert.deepEqual(await redeem(t, desktop, again), { state: 'used' });
  assert.equal((await everything(t)).devices.length, 1);
});

// ---------------------------------------------------------------------------------------------------------------------------
// Use and redelivery. The first poll after approval uses the request: it makes the device. If that answer is lost, the same
// signed poll reads it again, read only, until the device's first session; nothing else can read it, and nothing is made twice.

test('an “enrolled” answer lost after the server committed it is read again by the same key, without a second use, until the device’s first session', async () => {
  const t = backend(), desktop = newDevice(), request = await startEnrollment(t, desktop);
  assert.equal((await approve(t, 'alice', request)).ok, true);
  const answer = await redeem(t, desktop, request);
  assert.equal(answer.state, 'enrolled'); assert.equal(answer.status, 'trusted');
  const committed = await everything(t);
  assert.equal(committed.devices.length, 1);
  assert.deepEqual(committed.audit.map((a: any) => a.kind).sort(), ['device.enrolled', 'enrollment.approved']);

  // The answer never reached the desktop. It polls again, twice at once and once more, and reads the same answer each time.
  const again = [...await Promise.all([redeem(t, desktop, request), redeem(t, desktop, request)]), await redeem(t, desktop, request)];
  for (const read of again) assert.deepEqual(read, answer, 'the same device, account and status');
  assert.deepEqual(await everything(t), committed, 'reading it again wrote nothing: no device, audit record, poll or place');

  // Nobody else reads it: another key, a signature over another request, or the right signature sent for another request.
  const thief = newDevice();
  const send = (text: string, signer: TestDevice, signed: string) => call.mutation(t, 'enrollment:redeem', { request: text, signature: signStatement(signer.secrets.signing, 'enroll.redeem', { request: signed }) });
  await rejects(send(request.request, thief, request.request), 'INVALID_SIGNATURE');
  const theirs = await startEnrollment(t, thief);
  await rejects(send(request.request, desktop, theirs.request), 'INVALID_SIGNATURE');
  await rejects(send(theirs.request, desktop, request.request), 'INVALID_SIGNATURE');
  assert.deepEqual(await redeem(t, thief, theirs), { state: 'waiting' }, 'the thief’s own request knows nothing of the desktop');
  await rejects(call.mutation(t, 'enrollment:redeem', { request: request.request, signature: 'x' }), 'INVALID_SIGNATURE');

  // The first session shows the desktop stored its keys: from then on the request reads `used`, and later sessions change nothing.
  await session(t, desktop);
  assert.deepEqual(await redeem(t, desktop, request), { state: 'used' });
  const ended = (await recordOf(t, request))!.expiresAt;
  assert.ok(ended <= Date.now(), 'the session ended the request');
  await session(t, desktop);
  assert.equal((await recordOf(t, request))!.expiresAt, ended);
  const closed = await everything(t);
  assert.equal(closed.devices.length, 1);
  assert.equal(closed.audit.filter((a: any) => a.kind === 'device.enrolled').length, 1);
});

test('a spent request’s answer is not read again after it expires, once its device was removed or retired, or for another device, and it adds no trust', async () => {
  const t = backend(), founder = newDevice();
  await enroll(t, founder, 'alice'); const key = await establish(t, founder);
  const join = async () => {
    const device = newDevice(), request = await startEnrollment(t, device);
    assert.equal((await approve(t, 'alice', request)).ok, true);
    const answer = await redeem(t, device, request);
    assert.equal(answer.state, 'enrolled');
    return { device, request, answer };
  };

  // A member reads `pending` again. Another device's session (the founder's, to admit it) leaves its request open; once admitted
  // it reads what the admission made it, never more than the device record says.
  const member = await join();
  assert.equal(member.answer.status, 'pending');
  assert.deepEqual(await redeem(t, member.device, member.request), member.answer);
  await admit(t, founder, member.device, key);
  assert.deepEqual(await redeem(t, member.device, member.request), { ...member.answer, status: 'trusted' });

  // Expired: gone with the request, though nothing else changed.
  const late = await join();
  assert.deepEqual(await redeem(t, late.device, late.request), late.answer);
  await patchRecord(t, late.request, { expiresAt: Date.now() - 1 });
  assert.deepEqual(await redeem(t, late.device, late.request), { state: 'used' });

  // Removed on the account site before the desktop read its answer.
  const removed = await join();
  await revoke(t, 'alice', removed.device.id!);
  assert.deepEqual(await redeem(t, removed.device, removed.request), { state: 'used' });

  // Retired: that takes a session, which already ends redelivery, so the request is reopened here to show removal alone does.
  const retired = await join();
  await call.mutation(await session(t, retired.device), 'devices:retire');
  await patchRecord(t, retired.request, { expiresAt: Date.now() + 60_000 });
  assert.deepEqual(await redeem(t, retired.device, retired.request), { state: 'used' });

  // A request never answers with another device, even if its record named one: its own key reads `used`.
  const mixed = await join();
  await patchRecord(t, mixed.request, { deviceId: late.device.id });
  assert.deepEqual(await redeem(t, mixed.device, mixed.request), { state: 'used' });
  await patchRecord(t, mixed.request, { deviceId: mixed.device.id, accountId: (await enroll(t, newDevice(), 'mallory')).accountId });
  assert.deepEqual(await redeem(t, mixed.device, mixed.request), { state: 'used' });

  // Each device was made once and recorded once.
  const stored = await everything(t), devices = stored.devices as { _id: string; accountId: string; status: string }[];
  const enrolled = stored.audit.filter((a: any) => a.kind === 'device.enrolled');
  assert.equal(devices.length, 7);
  assert.equal(enrolled.length, devices.length);
  assert.equal(new Set(enrolled.map((a: any) => a.deviceId)).size, devices.length);
  const mallorys = devices.find(d => d.accountId !== founder.accountId)!._id;
  assert.deepEqual(devices.filter(d => d.status === 'trusted').map(d => d._id).sort(), [founder.id, member.device.id, mallorys].sort(), 'only the two founders and the admitted member are trusted');
});

test('approving needs a fresh sign-in by a person, never a device token, and too many wrong codes lock that person out of the request', async () => {
  const t = backend(), founder = newDevice();
  await enroll(t, founder, 'alice');
  const laptop = newDevice(), request = await startEnrollment(t, laptop);
  await rejects(approve(t, 'alice', request, { fva: [45, -1] }), 'REVERIFICATION_REQUIRED');
  await rejects(call.action(await session(t, founder), 'enrollment:approve', { request: request.request, code: request.code, sessionToken: clerkToken('alice') }), 'UNAUTHENTICATED');
  await rejects(call.action(t, 'enrollment:approve', { request: request.request, code: request.code, sessionToken: clerkToken('alice') }), 'UNAUTHENTICATED');
  await rejects(call.query(t, 'enrollment:forApproval', { request: request.request }), 'UNAUTHENTICATED');
  await rejects(call.query(await session(t, founder), 'enrollment:forApproval', { request: request.request }), 'UNAUTHENTICATED');
  for (let i = 1; i <= CLOUD_LIMITS.codeAttempts; i++) assert.deepEqual(await approve(t, 'alice', { request: request.request, code: '0000-0000' }), { ok: false, reason: 'code', attemptsLeft: CLOUD_LIMITS.codeAttempts - i });
  // Out of attempts, even the right code is no longer checked for her; the request itself stays open until it expires.
  assert.deepEqual(await approve(t, 'alice', request), { ok: false, reason: 'code', attemptsLeft: 0 });
  assert.equal((await forApproval(t, 'alice', request)).attemptsLeft, 0);
  assert.deepEqual(await redeem(t, laptop, request), { state: 'waiting' });
  assert.equal((await everything(t)).devices.length, 1, 'nothing was added');
});

test('someone else who has the link can neither close the request nor use up its owner’s attempts', async () => {
  const t = backend(), desktop = newDevice();
  await enroll(t, desktop, 'alice');
  const laptop = newDevice(), request = await startEnrollment(t, laptop);
  // There is no public way to cancel a request: the account site can't, and only the desktop holding the key has any say.
  assert.equal('reject' in enrollmentModule, false);
  await assert.rejects(call.mutation(person(t, 'mallory'), 'enrollment:reject', { request: request.request }));

  // Mallory, signed in and recently verified, sees the fingerprint and her own attempts, and guesses until she is locked out.
  const seen = await forApproval(t, 'mallory', request);
  assert.equal(seen.attemptsLeft, CLOUD_LIMITS.codeAttempts); assert.equal(seen.devices, 0, 'counts are her own account’s');
  for (let i = 0; i < CLOUD_LIMITS.codeAttempts; i++) await approve(t, 'mallory', { request: request.request, code: '0000-0000' });
  assert.deepEqual(await approve(t, 'mallory', request), { ok: false, reason: 'code', attemptsLeft: 0 }, 'locked out, so even the right code fails for her');
  assert.deepEqual(await redeem(t, laptop, request), { state: 'waiting' });

  // Alice's attempts are untouched and she approves; the laptop joins her account, and Mallory never got one.
  assert.equal((await forApproval(t, 'alice', request)).attemptsLeft, CLOUD_LIMITS.codeAttempts);
  const approved = await approve(t, 'alice', request);
  assert.equal(approved.ok, true); assert.equal(approved.role, 'member');
  const enrolled = await redeem(t, laptop, request);
  assert.equal(enrolled.state, 'enrolled'); assert.equal(enrolled.accountId, desktop.accountId);
  const stored = await everything(t);
  assert.equal(stored.accounts.length, 1);
  assert.deepEqual(stored.audit.map((a: any) => a.kind).sort(), ['device.enrolled', 'device.enrolled', 'enrollment.approved', 'enrollment.approved']);
  assert.equal(stored.audit.every((a: any) => a.accountId === desktop.accountId), true, 'nothing is recorded against another account');
});

test('a request someone else starts for a machine’s public keys gains them nothing: approvals belong to requests, not keys', async () => {
  const t = backend(), laptop = newDevice();
  const real = await startEnrollment(t, laptop);
  // Mallory saw the laptop's link, so she knows its public keys. She starts her own request for them and is told its code.
  const keys = readEnrollmentRequest(real.request)!;
  const hers = await call.action<Started>(t, 'enrollment:start', { protocol: CLOUD_PROTOCOL, signingKey: keys.signingKey, encryptionKey: keys.encryptionKey });
  assert.notEqual(hers.request, real.request);
  // Her code doesn't approve the laptop's request. Her own request she can approve, into her own account only.
  assert.deepEqual(await approve(t, 'mallory', { request: real.request, code: hers.code }), { ok: false, reason: 'code', attemptsLeft: CLOUD_LIMITS.codeAttempts - 1 });
  assert.equal((await approve(t, 'mallory', hers)).ok, true);
  // The laptop polls only its own request: it waits, and joins Alice's account once she types the code the laptop shows.
  assert.deepEqual(await redeem(t, laptop, real), { state: 'waiting' });
  assert.equal((await forApproval(t, 'alice', real)).founder, true, 'Mallory’s approval took nothing from Alice');
  assert.equal((await approve(t, 'alice', real)).ok, true);
  const enrolled = await redeem(t, laptop, real);
  assert.equal(enrolled.state, 'enrolled'); assert.equal(enrolled.accountHint, 'a•••@example.com');
  // Mallory's approval never makes a device: only the laptop's key can redeem it, and that key is spent now.
  await rejects(redeem(t, newDevice(), hers), 'INVALID_SIGNATURE');
  assert.deepEqual(await redeem(t, laptop, hers), { state: 'used' });
  const stored = await everything(t), devices = stored.devices as { accountId: string }[];
  assert.deepEqual(devices.map(d => d.accountId), [enrolled.accountId], 'one device, in Alice’s account');
  assert.equal(stored.accounts.length, 2, 'Mallory has only her own, empty account');
});

test('wrong codes are limited per person per hour across requests, and a full allowance blocks nobody else', async () => {
  const t = backend(), desktop = newDevice();
  await enroll(t, desktop, 'alice');
  const requests = [];
  for (let i = 0; i <= Math.ceil(WRONG_CODES_PER_HOUR / CLOUD_LIMITS.codeAttempts); i++) requests.push(await startEnrollment(t, newDevice()));
  let typed = 0;
  for (const request of requests.slice(0, -1)) for (let i = 0; i < CLOUD_LIMITS.codeAttempts && typed < WRONG_CODES_PER_HOUR; i++, typed++) await approve(t, 'mallory', { request: request.request, code: '0000-0000' });
  assert.equal(typed, WRONG_CODES_PER_HOUR);
  const last = requests.at(-1)!;
  await rejects(approve(t, 'mallory', last), 'RATE_LIMITED');
  assert.equal((await approve(t, 'alice', last)).ok, true, 'alice is not affected');
  // The allowance is a fixed window: once it ends, Mallory may try again.
  await t.run(async ctx => { for (const row of await ctx.db.query('rateLimits').collect()) if (row.key.startsWith('enroll.wrong:')) await ctx.db.patch(row._id, { expiresAt: Date.now() - 1 }); });
  const fresh = await startEnrollment(t, newDevice());
  assert.deepEqual(await approve(t, 'mallory', { request: fresh.request, code: '0000-0000' }), { ok: false, reason: 'code', attemptsLeft: CLOUD_LIMITS.codeAttempts - 1 });
});

// ---------------------------------------------------------------------------------------------------------------------------
// Starting a request. It is anonymous, so it must neither store anything nor draw on an allowance one caller could use up.

test('starting requests stores nothing and draws on no shared allowance: a flood of starts and polls keeps nobody out', async () => {
  const t = backend(), desktop = newDevice(), before = await everything(t);
  assert.equal((enrollmentModule.start as unknown as { isAction?: boolean }).isAction, true, 'an action: it has no database to write to');
  // More than the old service-wide ceiling allowed in a minute, all at once, as if from as many clients.
  const flood = await Promise.all(Array.from({ length: 650 }, () => startEnrollment(t, newDevice())));
  assert.equal(new Set(flood.map(r => r.request)).size, flood.length);
  assert.deepEqual(await everything(t), before, 'not one record or counter');
  // Polls before approval, and polls with made-up or broken requests, write nothing either.
  const waiting = await startEnrollment(t, desktop);
  for (let i = 0; i < 50; i++) assert.deepEqual(await redeem(t, desktop, waiting), { state: 'waiting' });
  for (const text of ['', 'x', 'A'.repeat(ENROLLMENT_REQUEST.chars), waiting.request.slice(1)]) assert.deepEqual(await call.mutation(t, 'enrollment:redeem', { request: text, signature: 'x' }), { state: 'expired' });
  await rejects(call.action(t, 'enrollment:start', { protocol: CLOUD_PROTOCOL + 1, signingKey: desktop.secrets.signing.x, encryptionKey: desktop.secrets.encryption.x }), 'INVALID_INPUT');
  await rejects(call.action(t, 'enrollment:start', { protocol: CLOUD_PROTOCOL, signingKey: 'short', encryptionKey: desktop.secrets.encryption.x }), 'INVALID_INPUT');
  await rejects(call.action(t, 'enrollment:start', { protocol: CLOUD_PROTOCOL, signingKey: desktop.secrets.signing.x, encryptionKey: desktop.secrets.signing.x }), 'INVALID_INPUT');
  assert.deepEqual(await everything(t), before);
  // The flood took nothing from anyone: the real request is approved and redeemed at once.
  assert.equal((await approve(t, 'alice', waiting)).ok, true);
  assert.equal((await redeem(t, desktop, waiting)).state, 'enrolled');
});

test('a request is exactly what this deployment issued: altered or foreign requests are refused, and its code isn’t in it', async () => {
  const t = backend(), desktop = newDevice(), mallory = newDevice();
  const request = await startEnrollment(t, desktop), issued = readEnrollmentRequest(request.request)!;
  const nonce = issued.payload.slice(73, 89);
  const forge = (fields: Partial<{ signingKey: string; encryptionKey: string; issuedAt: number }>, mac = issued.mac) => enrollmentRequestText(enrollmentRequestPayload({ signingKey: issued.signingKey, encryptionKey: issued.encryptionKey, issuedAt: issued.issuedAt, nonce, ...fields }), mac);
  assert.equal(forge({}), request.request, 'the format reads back exactly');
  const forged: [string, string, TestDevice][] = [
    ['Mallory’s keys under the desktop’s MAC', forge({ signingKey: mallory.secrets.signing.x, encryptionKey: mallory.secrets.encryption.x }), mallory],
    ['a later issue time, for a longer life', forge({ issuedAt: issued.issuedAt + 3_600_000 }), desktop],
    ['another MAC', forge({}, issued.mac.map(b => b ^ 1)), desktop],
  ];
  const other = new Uint8Array(fromBase64Url(request.request)); other[0] = 2;
  forged.push(['another format version', toBase64Url(other), desktop]);
  for (const [what, text, signer] of forged) {
    assert.equal(await forApproval(t, 'alice', { request: text }), null, what);
    assert.deepEqual(await approve(t, 'alice', { request: text, code: request.code }), { ok: false, reason: 'gone' }, what);
    assert.deepEqual(await redeem(t, signer, { request: text }), { state: 'expired' }, what);
  }
  assert.equal((await everything(t)).enrollments.length, 0);

  // The code comes from the deployment's own key: the request (the link) holds neither it nor a way to work it out.
  assert.equal(issuedRequest(request.request)?.code, request.code);
  assert.equal(request.request.includes(request.code.replace('-', '')), false);
  const saved = process.env.KILN_DEVICE_JWT_KEY;
  try {
    // Another deployment (or this one after rotating its key) has another key: it neither accepts the request nor knows its code.
    process.env.KILN_DEVICE_JWT_KEY = JSON.stringify({ ...generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }), kid: 'elsewhere' });
    assert.equal(issuedRequest(request.request), null);
    assert.equal(await forApproval(t, 'alice', request), null);
    assert.deepEqual(await redeem(t, desktop, request), { state: 'expired' });
  } finally { process.env.KILN_DEVICE_JWT_KEY = saved; }
  // Two requests for the same keys have their own codes.
  const second = await startEnrollment(t, desktop);
  assert.notEqual(second.code, request.code);
  assert.deepEqual(await approve(t, 'alice', { request: second.request, code: request.code }), { ok: false, reason: 'code', attemptsLeft: CLOUD_LIMITS.codeAttempts - 1 });
  assert.equal((await approve(t, 'alice', request)).ok, true);
});

test('rotating the deployment key ends requests nobody approved, while an approved one is still redeemed', async () => {
  const t = backend(), desk = newDevice(), laptop = newDevice();
  const approved = await startEnrollment(t, desk), open = await startEnrollment(t, laptop);
  assert.equal((await approve(t, 'alice', approved)).ok, true);
  const saved = process.env.KILN_DEVICE_JWT_KEY;
  try {
    process.env.KILN_DEVICE_JWT_KEY = JSON.stringify({ ...generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }), kid: 'rotated' });
    assert.equal(await forApproval(t, 'alice', open), null);
    assert.deepEqual(await approve(t, 'alice', open), { ok: false, reason: 'gone' });
    assert.deepEqual(await redeem(t, laptop, open), { state: 'expired' }, 'the desktop starts again');
    const enrolled = await redeem(t, desk, approved);
    assert.equal(enrolled.state, 'enrolled', 'read from the record its approval made');
    assert.deepEqual(await redeem(t, desk, approved), enrolled, 'and delivered again');
    const fresh = await startEnrollment(t, laptop);
    assert.equal((await approve(t, 'alice', fresh)).ok, true);
    assert.equal((await redeem(t, laptop, fresh)).state, 'enrolled');
  } finally { process.env.KILN_DEVICE_JWT_KEY = saved; }
});

test('expired requests cannot be approved or redeemed', async () => {
  const t = backend(), laptop = newDevice();
  // Issued by this deployment a lifetime ago: its MAC is good, its time is up.
  const stale = issueRequest(laptop.secrets.signing.x, laptop.secrets.encryption.x, Date.now() - CLOUD_LIMITS.enrollmentTtlMs - 1);
  assert.ok(issuedRequest(stale.request));
  assert.equal(await forApproval(t, 'alice', stale), null);
  assert.deepEqual(await approve(t, 'alice', stale), { ok: false, reason: 'gone' });
  assert.deepEqual(await redeem(t, laptop, stale), { state: 'expired' });
  // Approved, then out of time before the desktop redeemed it.
  const request = await startEnrollment(t, laptop);
  assert.equal((await approve(t, 'alice', request)).ok, true);
  await patchRecord(t, request, { expiresAt: Date.now() - 1 });
  assert.deepEqual(await redeem(t, laptop, request), { state: 'expired' });
  assert.equal((await everything(t)).devices.length, 0);
});

test('device sessions need a single-use challenge signed by the device key', async () => {
  const t = backend(), desktop = newDevice();
  await enroll(t, desktop, 'alice');
  const me = await call.query(await session(t, desktop), 'devices:me');
  assert.equal(me.status, 'trusted'); assert.equal(me.deviceId, desktop.id);

  const { challengeId, nonce } = await challenge(t, desktop);
  const signature = signStatement(desktop.secrets.signing, 'session.open', { challengeId, nonce, deviceId: desktop.id!, audience: DEVICE_AUDIENCE });
  await call.action(t, 'sessions:open', { challengeId, signature });
  await rejects(call.action(t, 'sessions:open', { challengeId, signature }), 'EXPIRED');
  const other = await challenge(t, desktop);
  await rejects(call.action(t, 'sessions:open', { challengeId: other.challengeId, signature: signStatement(newDevice().secrets.signing, 'session.open', { challengeId: other.challengeId, nonce: other.nonce, deviceId: desktop.id!, audience: DEVICE_AUDIENCE }) }), 'INVALID_SIGNATURE');
  // A token from Clerk is not a device session.
  await rejects(call.query(person(t, 'alice'), 'devices:me'), 'UNAUTHENTICATED');
});

test('a second device waits for explicit trust from a trusted device and then can open the library key', async () => {
  const t = backend(), desktop = newDevice(), laptop = newDevice();
  await enroll(t, desktop, 'alice');
  const key = await establish(t, desktop);
  const joined = await enroll(t, laptop, 'alice');
  assert.equal(joined.status, 'pending');
  const asLaptop = await session(t, laptop);
  await rejects(call.query(asLaptop, 'devices:fleet'), 'DEVICE_NOT_TRUSTED');
  await rejects(call.query(asLaptop, 'inventories:read', { deviceId: desktop.id }), 'DEVICE_NOT_TRUSTED');
  assert.deepEqual((await call.query(asLaptop, 'devices:me')).envelopes, []);

  const fleet = await call.query(await session(t, desktop), 'devices:fleet');
  const pending = fleet.devices.find((d: { id: string }) => d.id === laptop.id);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.keyId, keyFingerprint(laptop.secrets.signing.x, laptop.secrets.encryption.x), 'the trusted device shows the same fingerprint as the new one');

  // A forged admission (signed by a key that is not the admitter's) is refused.
  const asDesktop = await session(t, desktop);
  const envelope = await wrapLibraryKey(key, { accountId: desktop.accountId!, deviceId: laptop.id!, encryptionKey: laptop.secrets.encryption.x, keyGeneration: 1 });
  const stranger = newDevice().secrets.signing;
  await rejects(call.mutation(asDesktop, 'devices:admit', { deviceId: laptop.id, keyGeneration: 1, ...envelope, signature: signEnvelope(stranger, envelope, { accountId: desktop.accountId!, deviceId: laptop.id!, encryptionKey: laptop.secrets.encryption.x, keyGeneration: 1, by: desktop.id! }), admission: signStatement(stranger, 'device.admit', { accountId: desktop.accountId!, deviceId: laptop.id!, signingKey: laptop.secrets.signing.x, encryptionKey: laptop.secrets.encryption.x, keyGeneration: 1, envelope: envelopeDigest(envelope), by: desktop.id! }) }), 'INVALID_SIGNATURE');

  await admit(t, desktop, laptop, key);
  const me = await call.query(asLaptop, 'devices:me');
  assert.equal(me.status, 'trusted');
  const opened = await unwrapLibraryKey(me.envelopes[0], laptop.secrets.encryption, { accountId: me.accountId, deviceId: laptop.id!, keyGeneration: 1 });
  assert.equal(opened, key);
  await assert.rejects(unwrapLibraryKey(me.envelopes[0], newDevice().secrets.encryption, { accountId: me.accountId, deviceId: laptop.id!, keyGeneration: 1 }), 'another device cannot open it');
  await assert.rejects(unwrapLibraryKey(me.envelopes[0], laptop.secrets.encryption, { accountId: me.accountId, deviceId: laptop.id!, keyGeneration: 2 }), 'the generation is bound into the envelope');
});

test('inventories are chunked ciphertext, only complete newer generations count, and only the account’s trusted devices read them', async () => {
  const t = backend(), desktop = newDevice(), laptop = newDevice(), stranger = newDevice();
  await enroll(t, desktop, 'alice'); const key = await establish(t, desktop);
  await enroll(t, laptop, 'alice'); await admit(t, desktop, laptop, key);
  await enroll(t, stranger, 'mallory'); await establish(t, stranger);

  const asDesktop = await session(t, desktop);
  const big = encryptPayload(key, new Uint8Array(300_000).fill(7), payloadAad('inventory', { accountId: desktop.accountId!, deviceId: desktop.id!, keyGeneration: 1, generation: 1 }));
  assert.ok(big.length > CLOUD_LIMITS.chunkChars, 'needs more than one chunk');
  await upload(asDesktop, big, 1);
  await rejects(upload(asDesktop, big, 1), 'CONFLICT');
  const { inventoryId } = await call.mutation(asDesktop, 'inventories:begin', { generation: 2, keyGeneration: 1, chunks: 1, size: 8, digest: sha256Hex('abcdefgh') });
  await call.mutation(asDesktop, 'inventories:put', { inventoryId, index: 0, data: 'abcdefgX' });
  await rejects(call.mutation(asDesktop, 'inventories:complete', { inventoryId }), 'INVALID_INPUT');

  const read = await call.query(await session(t, laptop), 'inventories:read', { deviceId: desktop.id });
  assert.equal(read.data, big); assert.equal(read.generation, 1, 'the damaged generation 2 never became readable');
  const fleet = await call.query(await session(t, laptop), 'devices:fleet');
  assert.equal(fleet.devices.find((d: { id: string }) => d.id === desktop.id).inventory.generation, 1);

  // Another account's device cannot read or touch this account by ID.
  const asStranger = await session(t, stranger);
  await rejects(call.query(asStranger, 'inventories:read', { deviceId: desktop.id }), 'NOT_FOUND');
  await rejects(call.mutation(asStranger, 'inventories:put', { inventoryId, index: 0, data: 'abcdefgh' }), 'NOT_FOUND');
  assert.equal((await call.query(asStranger, 'devices:fleet')).devices.length, 1);
  await rejects(revoke(t, 'mallory', laptop.id!), 'NOT_FOUND');
  assert.equal((await call.query(person(t, 'mallory'), 'account:overview')).devices.length, 1);
});

test('revoking a device cuts off its existing session at once, deletes its data and makes the others rotate the key', async () => {
  const t = backend(), desktop = newDevice(), laptop = newDevice(), mini = newDevice();
  await enroll(t, desktop, 'alice'); const key = await establish(t, desktop);
  await enroll(t, laptop, 'alice'); await admit(t, desktop, laptop, key);
  const asLaptop = await session(t, laptop);
  const data = encryptPayload(key, new TextEncoder().encode('{}'), payloadAad('inventory', { accountId: laptop.accountId!, deviceId: laptop.id!, keyGeneration: 1, generation: 1 }));
  await upload(asLaptop, data, 1);

  await rejects(revoke(t, 'alice', laptop.id!, { fva: [45, -1] }), 'REVERIFICATION_REQUIRED');
  await revoke(t, 'alice', laptop.id!);
  // The token was issued before revocation and has not expired; the server still refuses it.
  await rejects(call.query(asLaptop, 'devices:me'), 'DEVICE_REVOKED');
  await rejects(call.mutation(asLaptop, 'devices:heartbeat'), 'DEVICE_REVOKED');
  // Its own key learns that it was removed; anyone else learns nothing (cloud-guards.test.ts).
  await rejects(challenge(t, laptop), 'DEVICE_REVOKED');
  await rejects(challenge(t, laptop, { signer: newDevice().secrets }), 'INVALID_SIGNATURE');
  const stored = await everything(t);
  assert.equal(stored.keyEnvelopes.filter((e: any) => e.deviceId === laptop.id).length, 0);
  assert.equal(stored.inventories.filter((i: any) => i.deviceId === laptop.id).length, 0);

  const asDesktop = await session(t, desktop);
  const fleet = await call.query(asDesktop, 'devices:fleet');
  assert.equal(fleet.rotationNeeded, true);
  assert.deepEqual(fleet.devices.map((d: { id: string }) => d.id), [desktop.id]);
  // Nobody is admitted under the key the removed device knew.
  await enroll(t, mini, 'alice');
  await rejects(admit(t, desktop, mini, key), 'CONFLICT');
  const next = newLibraryKey();
  const envelope = await wrapLibraryKey(next, { accountId: desktop.accountId!, deviceId: desktop.id!, encryptionKey: desktop.secrets.encryption.x, keyGeneration: 2 });
  await call.mutation(asDesktop, 'devices:rotate', { keyGeneration: 2, envelopes: [{ deviceId: desktop.id, ...envelope, signature: signEnvelope(desktop.secrets.signing, envelope, { accountId: desktop.accountId!, deviceId: desktop.id!, encryptionKey: desktop.secrets.encryption.x, keyGeneration: 2, by: desktop.id! }) }] });
  assert.equal((await call.query(asDesktop, 'devices:me')).keyGeneration, 2);
  await admit(t, desktop, mini, next, 2);
  const overview = await call.query(person(t, 'alice'), 'account:overview');
  assert.deepEqual(overview.devices.map((d: { status: string }) => d.status).sort(), ['revoked', 'trusted', 'trusted']);
});

test('signing out retires the device itself', async () => {
  const t = backend(), desktop = newDevice();
  await enroll(t, desktop, 'alice'); await establish(t, desktop);
  const as = await session(t, desktop);
  await call.mutation(as, 'devices:retire');
  await rejects(call.query(as, 'devices:me'), 'DEVICE_REVOKED');
  assert.equal((await call.query(person(t, 'alice'), 'account:overview')).devices[0].status, 'revoked');
});

test('a library is never started again by itself, not even once no trusted device holds its key', async () => {
  const t = backend(), desktop = newDevice(), laptop = newDevice();
  await enroll(t, desktop, 'alice'); const key = await establish(t, desktop);
  await rejects(establish(t, desktop, 2), 'CONFLICT');
  await enroll(t, laptop, 'alice');
  await revoke(t, 'alice', desktop.id!);
  // The only key holder is gone: the library is locked. A new machine waits like any other; it recovers the library or starts a
  // new one only with the person's permission (convex/recovery.ts, tests/cloud-recovery.test.ts), never by establishing.
  const again = newDevice(); const enrolled = await enroll(t, again, 'alice');
  assert.equal(enrolled.status, 'pending');
  await rejects(establish(t, again, 2), 'DEVICE_NOT_TRUSTED');
  assert.equal((await call.query(person(t, 'alice'), 'account:overview')).account.locked, true);
  void key;
});

test('the server stores no device names, skill names or paths in the clear', async () => {
  const t = backend(), desktop = newDevice();
  await enroll(t, desktop, 'alice'); const key = await establish(t, desktop);
  const as = await session(t, desktop);
  const secret = JSON.stringify({ name: 'Svetlana’s Studio PC', skills: [{ name: 'code-review' }], path: '/home/someone/.claude/skills' });
  await call.mutation(as, 'devices:setProfile', { ciphertext: encryptPayload(key, new TextEncoder().encode(secret), payloadAad('profile', { accountId: desktop.accountId!, deviceId: desktop.id!, keyGeneration: 1 })), keyGeneration: 1 });
  await upload(as, encryptPayload(key, new TextEncoder().encode(secret), payloadAad('inventory', { accountId: desktop.accountId!, deviceId: desktop.id!, keyGeneration: 1, generation: 1 })), 1);
  await call.mutation(as, 'devices:heartbeat');
  const dump = JSON.stringify(await everything(t));
  for (const plain of ['Svetlana', 'code-review', '/home/someone', '.claude', 'alice@example.com']) assert.equal(dump.includes(plain), false, `${plain} is not stored in the clear`);
});

test('the JWKS route publishes only the public key', async () => {
  const t = backend();
  const body = await (await t.fetch('/.well-known/jwks.json')).json() as { keys: Record<string, string>[] };
  assert.equal(body.keys.length, 1); assert.equal(body.keys[0].alg, 'ES256'); assert.equal('d' in body.keys[0], false);
  void asToken;
});

// ---------------------------------------------------------------------------------------------------------------------------
// Recent verification. Convex's identity for a Clerk sign-in never has `fva`; the sensitive actions read it from the person's
// own Clerk session token, which must be signed by the Clerk issuer and belong to the same person and session.

const wrongCodes = async (t: Backend) => (await everything(t)).rateLimits.filter((r: any) => r.key.startsWith('enroll.')).length;

test('a real Clerk identity, which has no fva, approves only with its own recently verified session token', async () => {
  const t = backend(), desktop = newDevice(), request = await startEnrollment(t, desktop);
  // What used to be trusted: an `fva` claim on the identity. Convex never puts one there, and the server ignores it if present.
  const claimed = t.withIdentity({ issuer: CLERK, subject: 'alice', tokenIdentifier: `${CLERK}|alice`, email: 'alice@example.com', sid: 'sess_alice', fva: [0, 0] } as never);
  await rejects(call.action(claimed, 'enrollment:approve', { request: request.request, code: request.code, sessionToken: clerkToken('alice', { fva: [45, -1] }) }), 'REVERIFICATION_REQUIRED');
  assert.equal(await recordOf(t, request), null, 'still not approved'); assert.equal(await wrongCodes(t), 0);
  // The second factor counts when the person has one, else the first (Clerk's `strict` reverification).
  for (const fva of [[11, -1], [3, 45], [-1, -1], [10, -1]]) await rejects(approve(t, 'alice', request, { fva }), 'REVERIFICATION_REQUIRED');
  const approved = await approve(t, 'alice', request, { fva: [45, 2] });
  assert.equal(approved.ok, true);
  assert.equal((await redeem(t, desktop, request)).state, 'enrolled');
});

test('session tokens that are not this person’s current, Clerk-signed token are refused before anything changes', async () => {
  const t = backend(), desktop = newDevice(), request = await startEnrollment(t, desktop);
  const forged = { ...clerkKey(), kid: (await import('./cloud-fixture')).CLERK_KEY.kid };
  const signed = clerkToken('alice', { fva: [45, -1] }), [head, , signature] = signed.split('.');
  const tampered = `${head}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(signed.split('.')[1], 'base64url').toString()), fva: [0, -1] })).toString('base64url')}.${signature}`;
  const refusedTokens: [string, string][] = [
    ['not a token', 'garbage'],
    ['another person’s token', clerkToken('bob')],
    ['another session of the same person', clerkToken('alice', { session: 'sess_other' })],
    ['a session token without a session', clerkToken('alice', { omit: ['sid'] })],
    ['signed by another key under Clerk’s key ID', clerkToken('alice', { key: forged })],
    ['signed by an unknown key', clerkToken('alice', { key: clerkKey() })],
    ['changed after signing', tampered],
    ['from another issuer', clerkToken('alice', { claims: { iss: 'https://clerk.attacker.test' } })],
    ['for another audience', clerkToken('alice', { claims: { aud: 'other-app' } })],
    ['without an audience', clerkToken('alice', { omit: ['aud'] })],
    ['expired', clerkToken('alice', { issuedAgo: 120, expiresIn: 60 })],
    ['issued minutes ago', clerkToken('alice', { issuedAgo: 300, expiresIn: 600 })],
    ['issued in the future', clerkToken('alice', { issuedAgo: -120 })],
    ['not yet valid', clerkToken('alice', { claims: { nbf: Math.floor(Date.now() / 1000) + 120 } })],
    ['for a session with pending tasks', clerkToken('alice', { claims: { sts: 'pending' } })],
    ['from someone impersonating the person', clerkToken('alice', { claims: { act: { iss: 'https://dashboard.clerk.com', sid: 'sess_456', sub: 'user_admin' } } })],
    ['claiming another algorithm', clerkToken('alice', { header: { alg: 'HS256' } })],
    ['unsigned', `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${signed.split('.')[1]}.`],
  ];
  for (const [what, token] of refusedTokens) {
    try { await approve(t, 'alice', request, { token }); assert.fail(`${what} was accepted`); }
    catch (error) { assert.equal(code(error), 'UNAUTHENTICATED', what); }
  }
  // A device session is never a person, whatever token it sends.
  const founder = newDevice(); await enroll(t, founder, 'carol');
  await rejects(call.action(await session(t, founder), 'enrollment:approve', { request: request.request, code: request.code, sessionToken: clerkToken('carol') }), 'UNAUTHENTICATED');
  // A Clerk token that carries no `fva` means Clerk is set up without the Convex integration: say so instead of looping.
  await rejects(approve(t, 'alice', request, { omit: ['fva'] }), 'NOT_CONFIGURED');
  await rejects(approve(t, 'alice', request, { fva: 'recent' }), 'NOT_CONFIGURED');
  assert.equal(await recordOf(t, request), null, 'still not approved'); assert.equal(await wrongCodes(t), 0, 'no attempt was counted');
  assert.equal((await everything(t)).confirmations.length, 1, 'only carol’s approval was confirmed');
});

test('one session token confirms one action and is never stored', async () => {
  const t = backend(), desktop = newDevice(), laptop = newDevice();
  await enroll(t, desktop, 'alice');
  const request = await startEnrollment(t, laptop), token = clerkToken('alice');
  assert.deepEqual(await approve(t, 'alice', { request: request.request, code: '0000-0000' }, { token }), { ok: false, reason: 'code', attemptsLeft: CLOUD_LIMITS.codeAttempts - 1 });
  await rejects(approve(t, 'alice', request, { token }), 'EXPIRED');
  await rejects(revoke(t, 'alice', desktop.id!, { token }), 'EXPIRED');
  assert.equal((await approve(t, 'alice', request)).ok, true);
  // A confirmation is bound to the person it was made for, even when handed to the internal mutation directly.
  const bob = clerkToken('bob');
  await rejects(call.mutation(person(t, 'alice'), 'account:revokeConfirmed', { deviceId: desktop.id, confirmation: { tokenIdentifier: `${CLERK}|bob`, proof: sha256Hex(fromBase64Url(bob.split('.')[2])), expiresAt: Date.now() + 60_000 } }), 'UNAUTHENTICATED');
  const dump = JSON.stringify(await everything(t));
  assert.equal(dump.includes(token.split('.')[2]), false, 'the token’s signature is not stored');
  assert.equal(dump.includes(token.split('.')[1]), false, 'nor its claims');
  assert.equal((await everything(t)).confirmations.length, 3);
});

/** The same signature with the unused low bits of its last base64url character set: other text, identical bytes. */
function reencoded(token: string) {
  const [head, body, signature] = token.split('.'), alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = alphabet.indexOf(signature.at(-1)!);
  assert.equal(signature.length % 4, 2, 'a 256-byte RS256 signature leaves four unused bits'); assert.equal(last % 16, 0);
  const variant = signature.slice(0, -1) + alphabet[last + 1];
  assert.deepEqual(fromBase64Url(variant), fromBase64Url(signature), 'decodes to the same signature');
  return `${head}.${body}.${variant}`;
}

test('re-encoding a spent token’s signature doesn’t make it a new confirmation', async () => {
  const t = backend(), desktop = newDevice(), laptop = newDevice();
  await enroll(t, desktop, 'alice');
  const request = await startEnrollment(t, laptop), token = clerkToken('alice');
  assert.equal((await approve(t, 'alice', { request: request.request, code: '0000-0000' }, { token })).ok, false);
  const spent = (await everything(t)).confirmations.at(-1) as { proof: string };
  assert.equal(spent.proof, sha256Hex(fromBase64Url(token.split('.')[2])), 'the record names the signature bytes, not its text');
  // Used as is, the token is spent; re-encoded, it is refused outright instead of passing as a new token.
  await rejects(approve(t, 'alice', request, { token }), 'EXPIRED');
  await rejects(approve(t, 'alice', request, { token: reencoded(token) }), 'UNAUTHENTICATED');
  await rejects(revoke(t, 'alice', desktop.id!, { token: reencoded(token) }), 'UNAUTHENTICATED');
  // An unspent token is refused re-encoded too, and nothing is recorded for it.
  const fresh = clerkToken('alice'), before = (await everything(t)).confirmations.length;
  await rejects(approve(t, 'alice', request, { token: reencoded(fresh) }), 'UNAUTHENTICATED');
  assert.equal((await everything(t)).confirmations.length, before);
  assert.equal((await approve(t, 'alice', request, { token: fresh })).ok, true);
  assert.equal((await redeem(t, laptop, request)).state, 'enrolled');
});

test('a spent confirmation is kept exactly as long as its token could pass the check, and honoured only until then', async () => {
  const t = backend(), desktop = newDevice();
  await enroll(t, desktop, 'alice');
  const claims = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { exp: number; iat: number };
  // A wrong code is recorded without throwing, so the spent confirmation stays.
  const spend = async (token: string) => {
    const request = await startEnrollment(t, newDevice());
    await approve(t, 'alice', { request: request.request, code: '0000-0000' }, { token });
    return ((await everything(t)).confirmations as { proof: string; expiresAt: number }[]).find(c => c.proof === sha256Hex(fromBase64Url(token.split('.')[2])))!;
  };
  // A short-lived token stops passing at `exp` plus the allowed skew; a long-lived one two minutes after it was issued.
  const short = clerkToken('alice', { expiresIn: 60 }), long = clerkToken('alice', { expiresIn: 3_600 });
  assert.equal((await spend(short)).expiresAt, (claims(short).exp + 5) * 1000);
  assert.equal((await spend(long)).expiresAt, (claims(long).iat + 121) * 1000);
  assert.equal(acceptedUntil(100.5, 50), 106_000, 'never early for fractional claims');
  assert.equal(acceptedUntil(1_000, 99.5), 220_000);
  // The internal mutation honours a confirmation strictly before that moment.
  const confirmation = (expiresAt: number) => ({ tokenIdentifier: `${CLERK}|alice`, proof: sha256Hex(randomUUID()), expiresAt });
  await rejects(call.mutation(person(t, 'alice'), 'account:revokeConfirmed', { deviceId: 'nothing', confirmation: confirmation(Date.now() - 1) }), 'REVERIFICATION_REQUIRED');
  await rejects(call.mutation(person(t, 'alice'), 'account:revokeConfirmed', { deviceId: 'nothing', confirmation: confirmation(Date.now() + 30_000) }), 'NOT_FOUND');
});

test('maintenance drains a backlog in batches and deletes only records that can no longer matter', async () => {
  const t = backend(), now = Date.now(), MINUTE = 60_000;
  const ids = await t.run(async ctx => {
    const accountId = await ctx.db.insert('accounts', { clerkToken: 'x', hint: 'x', keyGeneration: 0, rotationNeeded: false, createdAt: now });
    const request = (expiresAt: number) => ctx.db.insert('enrollments', { request: sha256Hex(randomUUID()), status: 'approved', signingKey: `k-${randomUUID()}`, encryptionKey: `e-${randomUUID()}`, createdAt: expiresAt - CLOUD_LIMITS.enrollmentTtlMs, expiresAt, accountId, role: 'member', approvedAt: expiresAt - CLOUD_LIMITS.enrollmentTtlMs });
    for (let i = 0; i < SWEEP_BATCH + 25; i++) await request(now - 11 * MINUTE);
    const recent = await request(now - MINUTE), open = await request(now + 5 * MINUTE);
    const counter = (key: string, expiresAt: number) => ctx.db.insert('rateLimits', { key, windowStart: expiresAt - MINUTE, count: 3, expiresAt });
    const ended = await counter('enroll.wrong:old', now - 1), running = await counter('enroll.wrong:new', now + MINUTE);
    const confirmation = (expiresAt: number) => ctx.db.insert('confirmations', { proof: randomUUID(), expiresAt });
    const done = await confirmation(now - 2 * MINUTE), justDone = await confirmation(now - 30_000), valid = await confirmation(now + 30_000);
    const deviceId = await ctx.db.insert('devices', { accountId, signingKey: 's', encryptionKey: 'e', keyId: 'k', status: 'trusted', generation: 1, protocol: 1, createdAt: now });
    const upload = (createdAt: number) => ctx.db.insert('inventories', { accountId, deviceId, generation: 1, keyGeneration: 1, status: 'uploading', chunks: 40, size: 40, digest: 'd', createdAt });
    const abandoned = await upload(now - 2 * 60 * MINUTE), current = await upload(now - MINUTE);
    for (let index = 0; index < 40; index++) { await ctx.db.insert('inventoryChunks', { inventoryId: abandoned, index, data: 'x' }); await ctx.db.insert('inventoryChunks', { inventoryId: current, index, data: 'y' }); }
    return { recent, open, ended, running, done, justDone, valid, abandoned, current };
  });
  await call.mutation(t, 'maintenance:sweep');
  await t.finishAllScheduledFunctions(() => {});
  const left = await everything(t), has = (table: string, id: string) => left[table].some((row: any) => row._id === id);
  assert.deepEqual(left.enrollments.map((r: any) => r._id).sort(), [ids.recent, ids.open].sort(), 'every long-expired request went, over more than one run');
  assert.equal(has('rateLimits', ids.ended), false); assert.equal(has('rateLimits', ids.running), true);
  assert.equal(has('confirmations', ids.done), false);
  assert.equal(has('confirmations', ids.justDone), true, 'kept a minute past the end, as margin'); assert.equal(has('confirmations', ids.valid), true);
  assert.equal(has('inventories', ids.abandoned), false); assert.equal(has('inventories', ids.current), true);
  assert.equal(left.inventoryChunks.length, 40, 'the abandoned upload’s chunks went, a bounded number per run');
});

test('the device limit holds against approvals that are waiting to be redeemed', async () => {
  const t = backend(), founder = newDevice();
  await enroll(t, founder, 'alice');
  const fill = (n: number) => t.run(async ctx => {
    const ids = [];
    for (let i = 0; i < n; i++) { const k = `filler-${randomUUID()}`; ids.push(await ctx.db.insert('devices', { accountId: founder.accountId as never, signingKey: k, encryptionKey: k, keyId: k, status: 'pending', generation: 1, protocol: 1, createdAt: Date.now() })); }
    return ids as string[];
  });
  const fillers = await fill(CLOUD_LIMITS.maxDevices - 3);
  const [a, b, c] = [newDevice(), newDevice(), newDevice()];
  const [ra, rb, rc] = [await startEnrollment(t, a), await startEnrollment(t, b), await startEnrollment(t, c)];
  assert.equal((await approve(t, 'alice', ra)).ok, true);
  assert.equal((await approve(t, 'alice', rb)).ok, true);
  // Two places are promised to requests nobody has redeemed yet; a third approval would overfill the account.
  assert.equal((await forApproval(t, 'alice', rc)).full, true);
  await rejects(approve(t, 'alice', rc), 'LIMIT_REACHED');
  assert.equal((await redeem(t, a, ra)).state, 'enrolled');
  assert.equal((await redeem(t, b, rb)).state, 'enrolled');

  // Redeeming checks again: a place taken in the meantime stops it, and freeing one lets the same request finish.
  await revoke(t, 'alice', fillers[0]);
  assert.equal((await approve(t, 'alice', rc)).ok, true);
  await fill(1);
  await rejects(redeem(t, c, rc), 'LIMIT_REACHED');
  assert.equal((await everything(t)).devices.filter((d: any) => d.signingKey === c.secrets.signing.x).length, 0);
  await revoke(t, 'alice', fillers[1]);
  assert.equal((await redeem(t, c, rc)).state, 'enrolled');
  assert.equal((await everything(t)).devices.filter((d: any) => d.status !== 'revoked').length, CLOUD_LIMITS.maxDevices);
});

test('the account overview reports when each device was last seen and leaves “online” to the site’s clock', async () => {
  const t = backend(), desktop = newDevice(), laptop = newDevice();
  await enroll(t, desktop, 'alice'); await enroll(t, laptop, 'alice');
  await call.mutation(await session(t, desktop), 'devices:heartbeat');
  await call.mutation(await session(t, laptop), 'devices:heartbeat');
  // The desktop went quiet ten minutes ago. Nothing it reads changes as time passes, so the server must not decide "online".
  await t.run(async ctx => { const row = (await ctx.db.query('presence').collect()).find(p => p.deviceId === desktop.id)!; await ctx.db.patch(row._id, { lastSeenAt: Date.now() - 10 * 60_000 }); });
  const overview = await call.query(person(t, 'alice'), 'account:overview');
  assert.equal(overview.offlineAfterMs, CLOUD_LIMITS.offlineAfterMs);
  for (const device of overview.devices) assert.equal('online' in device, false);
  const desk = overview.devices.find((d: { id: string }) => d.id === desktop.id);
  assert.ok(Date.now() - desk.lastSeenAt >= 10 * 60_000);
  await revoke(t, 'alice', laptop.id!);
  assert.equal((await call.query(person(t, 'alice'), 'account:overview')).devices.find((d: { id: string }) => d.id === laptop.id).lastSeenAt, null);
});

test('without a valid Clerk issuer people are refused as not configured', async () => {
  const t = backend(), saved = process.env.CLERK_JWT_ISSUER_DOMAIN;
  try {
    for (const value of [undefined, '', 'clerk.example.com', 'http://clerk.example.com', 'https://clerk.example.com/path']) {
      if (value === undefined) delete process.env.CLERK_JWT_ISSUER_DOMAIN; else process.env.CLERK_JWT_ISSUER_DOMAIN = value;
      await rejects(call.query(person(t, 'alice'), 'account:overview'), 'NOT_CONFIGURED');
      await rejects(call.action(person(t, 'alice'), 'account:revoke', { deviceId: 'x', sessionToken: clerkToken('alice') }), 'NOT_CONFIGURED');
    }
  } finally { process.env.CLERK_JWT_ISSUER_DOMAIN = saved; }
  // The auth config names the same issuer (trimmed) and this deployment's device issuer. It reads the variable directly: Convex
  // refuses to push it while the variable is unset, which docs/KILN_CLOUD_SETUP.md's order accounts for.
  const load = (env: Record<string, string>) => JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', 'const m = await import("./convex/auth.config.ts"); console.log(JSON.stringify(m.default));'], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' }));
  const config = load({ CONVEX_SITE_URL: `${SITE_URL}/`, CLERK_JWT_ISSUER_DOMAIN: ` ${CLERK}/ ` });
  assert.deepEqual(config.providers[0], { domain: CLERK, applicationID: 'convex' });
  assert.deepEqual(config.providers[1], { type: 'customJwt', applicationID: 'kiln-device', issuer: `${SITE_URL}/device`, jwks: `${SITE_URL}/.well-known/jwks.json`, algorithm: 'ES256' });
});

test('with KILN_ACCOUNT_ORIGINS set, only session tokens minted for the account site confirm anything', async () => {
  const t = backend(), desktop = newDevice(), request = await startEnrollment(t, desktop);
  process.env.KILN_ACCOUNT_ORIGINS = 'https://account.kiln.test, https://account.example.com/';
  try {
    await rejects(approve(t, 'alice', request, { claims: { azp: 'https://elsewhere.example.com' } }), 'UNAUTHENTICATED');
    await rejects(approve(t, 'alice', request, { omit: ['azp'] }), 'UNAUTHENTICATED');
    assert.equal((await approve(t, 'alice', request, { claims: { azp: 'https://account.example.com' } })).ok, true);
  } finally { delete process.env.KILN_ACCOUNT_ORIGINS; }
});
