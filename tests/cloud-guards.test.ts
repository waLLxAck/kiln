/**
 * What the Convex functions enforce for device trust, sessions and sharing (convex/devices.ts, inventories.ts, sessions.ts),
 * whatever a desktop sends: nothing is written under a library key that is old or that a removed device may know, statements
 * about devices must be signed by the device making them, and a session challenge needs a fresh proof of the device key: a device
 * ID alone neither uses up the device's allowance nor reveals whether the device was removed.
 * Enrollment and the account site are covered in cloud-server.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backend, call, challenge, enroll, everything, newDevice, revoke, session, type Backend, type TestDevice } from './cloud-fixture';
import { CLOUD_LIMITS, envelopeDigest, sha256Hex } from '../packages/protocol/cloud';
import { newLibraryKey, signEnvelope, signStatement, wrapLibraryKey } from '../packages/cloud/crypto';

const code = (error: unknown) => (error as { data?: { code?: string } }).data?.code ?? (error instanceof Error ? error.message : String(error));
async function rejects(promise: Promise<unknown>, expected: string) {
  try { await promise; } catch (error) { assert.equal(code(error), expected); return; }
  assert.fail(`expected ${expected}`);
}
async function wrap(by: TestDevice, to: TestDevice, key: string, keyGeneration: number) {
  const fields = { accountId: by.accountId!, deviceId: to.id!, encryptionKey: to.secrets.encryption.x, keyGeneration };
  const envelope = await wrapLibraryKey(key, fields);
  return { envelope, signature: signEnvelope(by.secrets.signing, envelope, { ...fields, by: by.id! }) };
}
async function founder(t: Backend, subject = 'ada') {
  const desk = newDevice(); await enroll(t, desk, subject);
  const key = newLibraryKey(), { envelope, signature } = await wrap(desk, desk, key, 1);
  await call.mutation(await session(t, desk), 'devices:establish', { keyGeneration: 1, ...envelope, signature });
  return { desk, key };
}
async function member(t: Backend, admitter: TestDevice, key: string, keyGeneration = 1, subject = 'ada') {
  const device = newDevice(); await enroll(t, device, subject);
  const { envelope, signature } = await wrap(admitter, device, key, keyGeneration);
  const admission = signStatement(admitter.secrets.signing, 'device.admit', { accountId: admitter.accountId!, deviceId: device.id!, signingKey: device.secrets.signing.x, encryptionKey: device.secrets.encryption.x, keyGeneration, envelope: envelopeDigest(envelope), by: admitter.id! });
  await call.mutation(await session(t, admitter), 'devices:admit', { deviceId: device.id, keyGeneration, ...envelope, signature, admission });
  return device;
}
const profile = (as: Awaited<ReturnType<typeof session>>, keyGeneration: number) => call.mutation(as, 'devices:setProfile', { ciphertext: 'A'.repeat(40), keyGeneration });
const data = 'B'.repeat(1000);
const begin = (as: Awaited<ReturnType<typeof session>>, generation: number, keyGeneration: number) =>
  call.mutation<{ inventoryId: string }>(as, 'inventories:begin', { generation, keyGeneration, chunks: 1, size: data.length, digest: sha256Hex(data) });

test('profiles and inventory uploads are refused under an old key, or the current one once a removed device may know it', async () => {
  const t = backend();
  const { desk, key } = await founder(t);
  const laptop = await member(t, desk, key), mini = await member(t, desk, key);
  const as = await session(t, desk);
  await profile(as, 1);
  await rejects(profile(as, 2), 'CONFLICT');

  // An upload under way when a device that held the key is removed can't go on: its next piece and its completion are refused.
  const { inventoryId } = await begin(as, 10, 1);
  await revoke(t, 'ada', mini.id!);
  await rejects(call.mutation(as, 'inventories:put', { inventoryId, index: 0, data }), 'CONFLICT');
  await rejects(call.mutation(as, 'inventories:complete', { inventoryId }), 'CONFLICT');
  await rejects(profile(as, 1), 'CONFLICT');
  await rejects(begin(as, 11, 1), 'CONFLICT');

  // After the renewal only the new generation is accepted.
  const next = newLibraryKey(), envelopes = [];
  for (const device of [desk, laptop]) { const { envelope, signature } = await wrap(desk, device, next, 2); envelopes.push({ deviceId: device.id!, ...envelope, signature }); }
  await call.mutation(as, 'devices:rotate', { keyGeneration: 2, envelopes });
  await rejects(profile(as, 1), 'CONFLICT');
  await profile(as, 2);

  // A renewal between the start and the end of an upload: the upload under the older key never becomes readable.
  const upload = await begin(as, 12, 2);
  await call.mutation(as, 'inventories:put', { inventoryId: upload.inventoryId, index: 0, data });
  const laptopAs = await session(t, laptop), newest = newLibraryKey(), renewed = [];
  for (const device of [desk, laptop]) { const { envelope, signature } = await wrap(laptop, device, newest, 3); renewed.push({ deviceId: device.id!, ...envelope, signature }); }
  await call.mutation(laptopAs, 'devices:rotate', { keyGeneration: 3, envelopes: renewed });
  await rejects(call.mutation(as, 'inventories:complete', { inventoryId: upload.inventoryId }), 'CONFLICT');
  assert.equal(await call.query(laptopAs, 'inventories:read', { deviceId: desk.id }), null);
});

test('a session challenge needs a fresh proof of the device key: without one nothing is counted, written or revealed', async () => {
  const t = backend();
  const { desk, key } = await founder(t);
  const laptop = await member(t, desk, key), stranger = newDevice().secrets;
  const written = async () => { const all = await everything(t); return { challenges: all.challenges.length, limits: (all.rateLimits as { key: string; count: number }[]).filter(r => r.key.startsWith('challenge')).map(r => `${r.key}=${r.count}`).sort() }; };
  const before = await written();

  // No proof at all is not a request the function takes.
  await assert.rejects(call.mutation(t, 'sessions:challenge', { deviceId: desk.id }));
  // Someone who knows only the device ID: refused every time, well past the device's allowance, and nothing is stored.
  for (let i = 0; i < CLOUD_LIMITS.challengesPerMinute + 5; i++) await rejects(challenge(t, desk, { signer: stranger }), 'INVALID_SIGNATURE');
  await rejects(call.mutation(t, 'sessions:challenge', { deviceId: desk.id, issuedAt: Date.now(), proof: 'not-a-signature' }), 'INVALID_SIGNATURE');
  await rejects(call.mutation(t, 'sessions:challenge', { deviceId: desk.id, issuedAt: Date.now() + 0.5, proof: 'x' }), 'INVALID_SIGNATURE');
  // An unknown ID, or another table's, looks exactly like a wrong key: whether a device exists is not revealed either.
  await rejects(challenge(t, desk, { deviceId: 'nosuchdevice0000' }), 'INVALID_SIGNATURE');
  await rejects(challenge(t, desk, { deviceId: desk.accountId! }), 'INVALID_SIGNATURE');
  // The device's own proof, at a time too far from the server's: CLOCK_SKEW with the server's time, still nothing counted.
  for (const offset of [CLOUD_LIMITS.requestSkewMs + 60_000, -(CLOUD_LIMITS.requestSkewMs + 60_000)]) {
    const issuedAt = Date.now() - offset;
    try { await challenge(t, desk, { issuedAt }); assert.fail('expected CLOCK_SKEW'); }
    catch (error) {
      const data = (error as { data?: { code?: string; serverTime?: number } }).data;
      assert.equal(data?.code, 'CLOCK_SKEW');
      assert.ok(Math.abs((data?.serverTime ?? 0) - (issuedAt + offset)) < 5_000, 'the server says what time it is');
    }
  }
  assert.deepEqual(await written(), before, 'none of these wrote anything or drew from any allowance');

  // The device itself gets the rest of its allowance (its sessions so far drew from it too), then is limited like before.
  const counted = async () => ((await everything(t)).rateLimits as { key: string; count: number }[]).find(r => r.key === `challenge:${desk.id}`)?.count ?? 0;
  const used = await counted();
  let granted = 0, limited = false;
  while (!limited && granted <= CLOUD_LIMITS.challengesPerMinute) await challenge(t, desk).then(() => granted++, error => { assert.equal(code(error), 'RATE_LIMITED'); limited = true; });
  assert.equal(granted, CLOUD_LIMITS.challengesPerMinute - used);
  assert.equal(limited, true);

  // A removed device learns it only from a request signed with its own key, even with its clock off; nobody else learns it.
  await revoke(t, 'ada', laptop.id!);
  await rejects(challenge(t, laptop, { signer: stranger }), 'INVALID_SIGNATURE');
  await rejects(challenge(t, laptop), 'DEVICE_REVOKED');
  await rejects(challenge(t, laptop, { issuedAt: Date.now() - CLOUD_LIMITS.requestSkewMs * 4 }), 'DEVICE_REVOKED');
});

test('devices vouch only for other trusted devices of their account, with their own signature; a removed device’s word counts for nothing', async () => {
  const t = backend();
  const { desk, key } = await founder(t);
  const laptop = await member(t, desk, key);
  const waiting = newDevice(); await enroll(t, waiting, 'ada');
  const statement = (by: TestDevice, about: TestDevice, signer = by) => signStatement(signer.secrets.signing, 'device.vouch', { accountId: by.accountId!, deviceId: about.id!, signingKey: about.secrets.signing.x, encryptionKey: about.secrets.encryption.x, by: by.id! });
  const laptopAs = await session(t, laptop);

  // The new device's envelope names its signer's keys, so the desktop can check them against what it verified.
  const me = await call.query(laptopAs, 'devices:me');
  assert.deepEqual(me.envelopes.map((e: { bySigningKey: string; byEncryptionKey: string }) => [e.bySigningKey, e.byEncryptionKey]), [[desk.secrets.signing.x, desk.secrets.encryption.x]]);

  await call.mutation(laptopAs, 'devices:vouch', { deviceId: desk.id, signature: statement(laptop, desk) });
  await rejects(call.mutation(laptopAs, 'devices:vouch', { deviceId: laptop.id, signature: statement(laptop, laptop) }), 'CONFLICT');
  await rejects(call.mutation(laptopAs, 'devices:vouch', { deviceId: waiting.id, signature: statement(laptop, waiting) }), 'CONFLICT');
  await rejects(call.mutation(laptopAs, 'devices:vouch', { deviceId: desk.id, signature: statement(laptop, desk, waiting) }), 'INVALID_SIGNATURE');
  await rejects(call.mutation(await session(t, waiting), 'devices:vouch', { deviceId: desk.id, signature: statement(waiting, desk) }), 'DEVICE_NOT_TRUSTED');
  const stranger = await founder(t, 'grace');
  await rejects(call.mutation(await session(t, stranger.desk), 'devices:vouch', { deviceId: desk.id, signature: statement(stranger.desk, desk) }), 'NOT_FOUND');

  const deskAs = await session(t, desk);
  const vouches = async () => (await call.query(deskAs, 'devices:fleet')).devices.find((d: { id: string }) => d.id === desk.id).vouches;
  assert.deepEqual((await vouches()).map((v: { by: string }) => v.by), [laptop.id]);
  await call.mutation(laptopAs, 'devices:vouch', { deviceId: desk.id, signature: statement(laptop, desk) });
  assert.equal((await vouches()).length, 1, 'a later statement replaces the earlier one');
  await revoke(t, 'ada', laptop.id!);
  assert.deepEqual(await vouches(), [], 'statements by a removed device are no longer listed');
});
