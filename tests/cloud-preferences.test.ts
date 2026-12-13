/**
 * Synced preferences on the server (convex/preferences.ts, docs/KILN_CLOUD_PREFERENCES.md) against the real Convex functions on
 * convex-test, and the library worker's settings contract (packages/domain/workbench.ts). Records are sealed and signed here with
 * the protocol's own functions (packages/protocol/preferences.ts) and Node's crypto, independently of the desktop's service, which
 * tests/cloud-preferences-sync.test.ts covers end to end.
 *
 * Billing runs in its free development mode (test billing, no Stripe key): a stand-in for a paying account.
 */
process.env.KILN_BILLING_FREE_DEVELOPMENT = '1';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPrivateKey, randomBytes, sign } from 'node:crypto';
import { convexTest } from 'convex-test';
import schema from '../convex/schema';
import { backend as configure, call, clerkToken, enroll, newDevice, person, revoke, session, type Backend, type TestDevice } from './cloud-fixture';
import { decryptPayload, encryptPayload, newLibraryKey, signEnvelope, signStatement, wrapLibraryKey, type KeyPair } from '../packages/cloud/crypto';
import { envelopeDigest, toBase64Url, utf8 } from '../packages/protocol/cloud';
import {
  PREFERENCE_LIMITS, PREFERENCE_PROTOCOL, preferenceAad, preferenceKeyCheck, preferenceKeyStatement, preferenceStatement, valueDigest, verifyPreferenceStatement, writeDigest, writeProblem,
  type PreferenceField, type PreferencePurpose, type PreferenceStatements, type PreferenceWrite,
} from '../packages/protocol/preferences';
import { HOSTED_DATA, isolateLibrary } from '../convex/lifecycle';
import { OPERATIONS } from '../convex/lib/policy';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Every module in convex/, found on disk, so functions added by other work are there too. */
function modules() {
  const root = path.join(here, '..', 'convex'), out: Record<string, () => Promise<unknown>> = {};
  for (const entry of fs.readdirSync(root, { recursive: true }) as string[]) {
    const file = entry.split(path.sep).join('/');
    const generated = file === '_generated/api.js' || file === '_generated/server.js';
    if (!generated && (file.startsWith('_generated/') || !file.endsWith('.ts') || file.endsWith('.d.ts'))) continue;
    out[`../convex/${file}`] = () => import(pathToFileURL(path.join(root, file)).href);
  }
  return out;
}
const world = (): Backend => { configure(); return convexTest(schema, modules()); };
const code = (error: unknown) => (error as { data?: { code?: string } }).data?.code ?? (error instanceof Error ? error.message : String(error));
async function rejects(promise: Promise<unknown>, expected: string | RegExp) {
  try { await promise; } catch (error) {
    if (typeof expected === 'string') assert.equal(code(error), expected, String((error as Error)?.message));
    else assert.match(String((error as Error)?.message ?? error), expected);
    return;
  }
  assert.fail(`expected ${expected}`);
}

// ---------------------------------------------------------------------------------------------------------------------------
// Machines with the library key, and records made the way the desktop makes them

type As = Awaited<ReturnType<typeof session>>;
type Dev = { device: TestDevice; as: As; keys: Map<number, string>; g: number };
async function wrap(by: TestDevice, to: TestDevice, key: string, keyGeneration: number) {
  const fields = { accountId: by.accountId!, deviceId: to.id!, encryptionKey: to.secrets.encryption.x, keyGeneration };
  const envelope = await wrapLibraryKey(key, fields);
  return { envelope, signature: signEnvelope(by.secrets.signing, envelope, { ...fields, by: by.id! }) };
}
async function founder(t: Backend, subject: string): Promise<Dev> {
  const device = newDevice(); await enroll(t, device, subject);
  const key = newLibraryKey(), { envelope, signature } = await wrap(device, device, key, 1), as = await session(t, device);
  await call.mutation(as, 'devices:establish', { keyGeneration: 1, ...envelope, signature });
  return { device, as, keys: new Map([[1, key]]), g: 1 };
}
async function member(t: Backend, admitter: Dev, subject: string): Promise<Dev> {
  const device = newDevice(); await enroll(t, device, subject);
  const a = admitter.device, key = admitter.keys.get(admitter.g)!, { envelope, signature } = await wrap(a, device, key, admitter.g);
  const admission = signStatement(a.secrets.signing, 'device.admit', { accountId: a.accountId!, deviceId: device.id!, signingKey: device.secrets.signing.x, encryptionKey: device.secrets.encryption.x, keyGeneration: admitter.g, envelope: envelopeDigest(envelope), by: a.id! });
  await call.mutation(admitter.as, 'devices:admit', { deviceId: device.id, keyGeneration: admitter.g, ...envelope, signature, admission });
  return { device, as: await session(t, device), keys: new Map([[admitter.g, key]]), g: admitter.g };
}
/** `by` renews the library key for exactly `holders` (devices:rotate), as packages/cloud/service.ts does after a removal. */
async function rotate(by: Dev, holders: Dev[]) {
  const key = newLibraryKey(), g = by.g + 1, a = by.device, envelopes = [];
  for (const h of holders) {
    const { envelope, signature } = await wrap(a, h.device, key, g);
    envelopes.push({ deviceId: h.device.id!, ...envelope, signature });
  }
  await call.mutation(by.as, 'devices:rotate', { keyGeneration: g, envelopes });
  for (const h of holders) { h.keys.set(g, key); h.g = g; }
}
function signWith<P extends PreferencePurpose>(signing: KeyPair, purpose: P, payload: PreferenceStatements[P]) {
  return toBase64Url(new Uint8Array(sign(null, preferenceStatement(purpose, payload), createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: signing.d, x: signing.x }, format: 'jwk' }))));
}
type Options = { libraryFrom?: number; keyGeneration?: number; accountId?: string; by?: string; signer?: KeyPair; plain?: unknown };
/** A `preferences:set` request for `value` as the version after `prior`, sealed and signed by `dev` (or as `options` say). */
function setRequest(dev: Dev, field: PreferenceField, value: unknown, prior: number, options: Options = {}) {
  const keyGeneration = options.keyGeneration ?? dev.g, libraryFrom = options.libraryFrom ?? 1, version = prior + 1;
  const accountId = options.accountId ?? dev.device.accountId!, by = options.by ?? dev.device.id!, signer = options.signer ?? dev.device.secrets.signing;
  const contentKey = new Uint8Array(randomBytes(32)), scope = { accountId, libraryFrom, field, version, keyGeneration };
  const sealed = encryptPayload(toBase64Url(contentKey), utf8(JSON.stringify(options.plain ?? { protocol: PREFERENCE_PROTOCOL, field, value })), preferenceAad('value', scope));
  const write: PreferenceWrite = { protocol: PREFERENCE_PROTOCOL, accountId, libraryFrom, field, version, prior, op: 'set', keyGeneration, keyCheck: preferenceKeyCheck(scope, contentKey), value: valueDigest(sealed), by, createdAt: Date.now() };
  const wrapped = encryptPayload(dev.keys.get(keyGeneration) ?? dev.keys.get(dev.g)!, contentKey, preferenceAad('content-key', scope));
  return { write, signature: signWith(signer, 'preference.write', write), sealed, key: { wrapped, signature: signWith(signer, 'preference.key', preferenceKeyStatement(write, keyGeneration, wrapped, by)) } };
}
function removeRequest(dev: Dev, field: PreferenceField, prior: number, options: Options = {}) {
  const write: PreferenceWrite = {
    protocol: PREFERENCE_PROTOCOL, accountId: options.accountId ?? dev.device.accountId!, libraryFrom: options.libraryFrom ?? 1, field, version: prior + 1, prior, op: 'delete',
    keyGeneration: options.keyGeneration ?? dev.g, keyCheck: null, value: null, by: options.by ?? dev.device.id!, createdAt: Date.now(),
  };
  return { write, signature: signWith(options.signer ?? dev.device.secrets.signing, 'preference.write', write) };
}
type Current = { accountId: string; libraryFrom: number; keyGeneration: number; rotationNeeded: boolean; records: { field: string; version: number; write: PreferenceWrite; signature: string; authorSigningKey: string; sealed: string | null; keys: { keyGeneration: number; wrapped: string; by: string; bySigningKey: string; signature: string }[] }[] };
const current = (dev: Dev) => call.query<Current>(dev.as, 'preferences:current');
/** Opens a served record with `dev`'s keys, as a desktop does: the wrap, the key commitment, then the value. */
function open(dev: Dev, record: Current['records'][number]) {
  const w = record.write;
  assert.equal(verifyPreferenceStatement(record.authorSigningKey, 'preference.write', w, record.signature), true);
  for (const k of record.keys) {
    const key = dev.keys.get(k.keyGeneration);
    if (!key) continue;
    assert.equal(verifyPreferenceStatement(k.bySigningKey, 'preference.key', preferenceKeyStatement(w, k.keyGeneration, k.wrapped, k.by), k.signature), true);
    const contentKey = decryptPayload(key, k.wrapped, preferenceAad('content-key', { ...w, keyGeneration: k.keyGeneration }));
    assert.equal(preferenceKeyCheck(w, contentKey), w.keyCheck);
    return JSON.parse(Buffer.from(decryptPayload(toBase64Url(contentKey), record.sealed!, preferenceAad('value', w))).toString('utf8'));
  }
  return assert.fail('no key opens this record');
}
const rows = (t: Backend) => t.run(ctx => ctx.db.query('preferences').collect());
/** Every document of every table, as text, for proving what the server never sees. */
const dump = (t: Backend) => t.run(async ctx => {
  const out: unknown[] = [];
  for (const name of Object.keys((schema as unknown as { tables: Record<string, unknown> }).tables)) out.push(await (ctx.db.query as (table: string) => { collect(): Promise<unknown[]> })(name).collect());
  return JSON.stringify(out);
});

// ---------------------------------------------------------------------------------------------------------------------------
// Protocol

test('protocol: a record names exactly one allowed field and version, and every statement is bound and domain-separated', () => {
  const base: PreferenceWrite = { protocol: 1, accountId: 'a'.repeat(32), libraryFrom: 1, field: 'theme', version: 1, prior: 0, op: 'set', keyGeneration: 1, keyCheck: 'b'.repeat(64), value: 'c'.repeat(64), by: 'd'.repeat(32), createdAt: 1 };
  assert.equal(writeProblem(base), null);
  for (const bad of [
    { field: 'shortcut' }, { field: 'launchAtLogin' }, { field: 'agentProvider' }, { field: 'youtubeBrowser' }, { protocol: 2 },
    { version: 2 }, { prior: 1 }, { version: 0, prior: -1 }, { keyGeneration: 0 }, { libraryFrom: 2 }, { keyCheck: null }, { value: 'x' }, { op: 'delete' }, { op: 'replace' },
    { accountId: 'A/../b' }, { by: '' }, { createdAt: -1 },
  ]) assert.ok(writeProblem({ ...base, ...bad } as PreferenceWrite), `refused: ${JSON.stringify(bad)}`);
  assert.equal(writeProblem({ ...base, op: 'delete', keyCheck: null, value: null }), null);
  const signer = newDevice().secrets.signing, signature = signWith(signer, 'preference.write', base);
  assert.equal(verifyPreferenceStatement(signer.x, 'preference.write', base, signature), true);
  for (const change of [{ version: 2, prior: 1 }, { field: 'distillOff' }, { libraryFrom: 2, keyGeneration: 2 }, { accountId: 'e'.repeat(32) }] as Partial<PreferenceWrite>[]) {
    assert.equal(verifyPreferenceStatement(signer.x, 'preference.write', { ...base, ...change }, signature), false, JSON.stringify(change));
  }
  // The same bytes never verify as another purpose; additional data differs per kind, field, version and generation.
  const wrapped = 'A'.repeat(80), key = preferenceKeyStatement(base, 1, wrapped, base.by);
  assert.equal(verifyPreferenceStatement(signer.x, 'preference.key', key, signature), false);
  assert.equal(key.write, writeDigest(base));
  const aads = new Set([preferenceAad('value', base), preferenceAad('content-key', base), preferenceAad('value', { ...base, version: 2 }), preferenceAad('value', { ...base, field: 'distillOff' }), preferenceAad('value', { ...base, keyGeneration: 2 })].map(a => Buffer.from(a).toString()));
  assert.equal(aads.size, 5);
  const contentKey = new Uint8Array(randomBytes(32));
  assert.notEqual(preferenceKeyCheck(base, contentKey), preferenceKeyCheck({ ...base, version: 2 }, contentKey));
});

// ---------------------------------------------------------------------------------------------------------------------------
// The server

test('a value goes in sealed and signed, comes back to another trusted machine that opens it, and the server holds no plaintext', async () => {
  const t = world(), A = await founder(t, 'alice'), B = await member(t, A, 'alice');
  assert.deepEqual((await current(A)).records, [], 'nothing synced until a machine sends something');
  assert.deepEqual(await call.mutation(A.as, 'preferences:set', setRequest(A, 'distillOff', ['resource', 'insight'], 0)), { version: 1, state: 'written' });
  assert.deepEqual(await call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'light', 0)), { version: 1, state: 'written' });
  const seen = await current(B);
  assert.equal(seen.accountId, A.device.accountId); assert.equal(seen.libraryFrom, 1); assert.equal(seen.keyGeneration, 1); assert.equal(seen.rotationNeeded, false);
  const byField = Object.fromEntries(seen.records.map(r => [r.field, r]));
  assert.deepEqual(open(B, byField.distillOff), { protocol: 1, field: 'distillOff', value: ['resource', 'insight'] });
  assert.deepEqual(open(B, byField.theme), { protocol: 1, field: 'theme', value: 'light' });
  assert.equal(byField.theme.authorSigningKey, A.device.secrets.signing.x);
  const all = await dump(t);
  for (const secret of ['"light"', 'insight', 'resource', A.keys.get(1)!]) assert.equal(all.includes(secret), false, `the server never holds ${secret}`);
  assert.equal((await rows(t)).length, 2);
});

test('compare-and-swap: a write that names an older version changes nothing; the same write again is answered, never applied twice', async () => {
  const t = world(), A = await founder(t, 'alice'), B = await member(t, A, 'alice');
  const first = setRequest(A, 'theme', 'light', 0);
  await call.mutation(A.as, 'preferences:set', first);
  // B changes it; A, which hasn't seen that, changes it too from version 1: refused, B's value stands.
  const fromB = setRequest(B, 'theme', 'dark', 1);
  assert.deepEqual(await call.mutation(B.as, 'preferences:set', fromB), { version: 2, state: 'written' });
  await rejects(call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'system', 1)), 'CONFLICT');
  // A second first write, from scratch, is a conflict too.
  await rejects(call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'system', 0)), 'CONFLICT');
  // A lost answer: B sends the identical request again and is told it is there; A replays its old version 1: refused.
  assert.deepEqual(await call.mutation(B.as, 'preferences:set', fromB), { version: 2, state: 'unchanged' });
  await rejects(call.mutation(A.as, 'preferences:set', first), 'CONFLICT');
  // Another machine can't replay B's record as its own.
  await rejects(call.mutation(A.as, 'preferences:set', fromB), 'INVALID_INPUT');
  const [row] = await rows(t);
  assert.deepEqual([row.version, row.author], [2, B.device.id]);
  assert.deepEqual(open(A, (await current(A)).records[0]), { protocol: 1, field: 'theme', value: 'dark' });
  // Fields are independent: distillOff starts at version 1 whatever the theme's version is.
  assert.deepEqual(await call.mutation(A.as, 'preferences:set', setRequest(A, 'distillOff', ['tool'], 0)), { version: 1, state: 'written' });
});

test('only the two settings, only well-formed, bound and signed records: everything else is refused before anything is stored', async () => {
  const t = world(), A = await founder(t, 'alice'), B = await member(t, A, 'alice'), bob = await founder(t, 'bob');
  const good = setRequest(A, 'theme', 'dark', 0);
  // Not allowlisted: other settings, and anything extra in the record, never pass the argument validators.
  for (const field of ['shortcut', 'launchAtLogin', 'agentProvider', 'codexModel', 'youtubeBrowser', 'updateSource', 'root']) {
    await rejects(call.mutation(A.as, 'preferences:set', { ...good, write: { ...good.write, field } }), /Validator|validator|literal|Value does not match/);
  }
  await rejects(call.mutation(A.as, 'preferences:set', { ...good, write: { ...good.write, path: '/home/alice/library' } }), /Validator|validator|extra field|Object contains extra field/);
  await rejects(call.mutation(A.as, 'preferences:set', { ...good, plaintext: 'dark' }), /Validator|validator|extra field|Object contains extra field/);
  // Bound to this account, this machine and this library.
  await rejects(call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'dark', 0, { accountId: bob.device.accountId })), 'INVALID_INPUT');
  await rejects(call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'dark', 0, { by: B.device.id, signer: B.device.secrets.signing })), 'INVALID_INPUT');
  await rejects(call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'dark', 0, { libraryFrom: 2, keyGeneration: 2 })), 'CONFLICT');
  await rejects(call.mutation(A.as, 'preferences:set', { ...good, write: { ...good.write, version: 3 } }), 'INVALID_INPUT');
  // Signed by this machine, over exactly what is stored.
  await rejects(call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'dark', 0, { signer: B.device.secrets.signing })), 'INVALID_SIGNATURE');
  await rejects(call.mutation(A.as, 'preferences:set', { ...good, signature: setRequest(A, 'theme', 'light', 0).signature }), 'INVALID_SIGNATURE');
  await rejects(call.mutation(A.as, 'preferences:set', { ...good, sealed: setRequest(A, 'theme', 'light', 0).sealed }), 'INVALID_INPUT');
  await rejects(call.mutation(A.as, 'preferences:set', { ...good, sealed: 'A'.repeat(PREFERENCE_LIMITS.sealedChars + 1) }), 'INVALID_INPUT');
  await rejects(call.mutation(A.as, 'preferences:set', { ...good, sealed: 'not base64!' }), 'INVALID_INPUT');
  await rejects(call.mutation(A.as, 'preferences:set', { ...good, key: { ...good.key, wrapped: 'A'.repeat(70) } }), 'INVALID_SIGNATURE');
  await rejects(call.mutation(A.as, 'preferences:set', { ...good, key: { ...good.key, signature: setRequest(A, 'theme', 'dark', 0).key.signature } }), 'INVALID_SIGNATURE');
  // A value isn't a removal and a removal isn't a value; only the current key generation.
  await rejects(call.mutation(A.as, 'preferences:remove', { write: good.write, signature: good.signature }), 'INVALID_INPUT');
  const removal = removeRequest(A, 'theme', 0);
  await rejects(call.mutation(A.as, 'preferences:set', { ...good, write: removal.write, signature: removal.signature }), 'INVALID_INPUT');
  await rejects(call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'dark', 0, { keyGeneration: 2 })), 'CONFLICT');
  await rejects(call.mutation(A.as, 'preferences:remove', removal), 'NOT_FOUND');
  assert.deepEqual(await rows(t), [], 'nothing was stored');
  // The server doesn't read values; a value no desktop accepts is refused by every desktop (tests/cloud-preferences-sync.test.ts).
  assert.deepEqual(await call.mutation(A.as, 'preferences:set', good), { version: 1, state: 'written' });
});

test('accounts are isolated: another account reads nothing of this one and can’t name, replace or remove its records', async () => {
  const t = world(), A = await founder(t, 'alice'), bob = await founder(t, 'bob');
  await call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'light', 0));
  assert.deepEqual((await current(bob)).records, []);
  await rejects(call.mutation(bob.as, 'preferences:set', setRequest(bob, 'theme', 'dark', 1, { accountId: A.device.accountId })), 'INVALID_INPUT');
  await rejects(call.mutation(bob.as, 'preferences:remove', removeRequest(bob, 'theme', 1, { accountId: A.device.accountId })), 'INVALID_INPUT');
  // Bob's own record starts at version 1 beside Alice's.
  assert.deepEqual(await call.mutation(bob.as, 'preferences:set', setRequest(bob, 'theme', 'dark', 0)), { version: 1, state: 'written' });
  assert.deepEqual(open(A, (await current(A)).records[0]), { protocol: 1, field: 'theme', value: 'light' });
  assert.equal((await current(bob)).records.length, 1);
  // Without a device session nothing is answered at all.
  await rejects(call.query(t, 'preferences:current'), 'UNAUTHENTICATED');
});

test('a removed machine is cut off; until the key is renewed nothing new is sealed; re-wrapping keeps the value readable under the new key', async () => {
  const t = world(), A = await founder(t, 'alice'), B = await member(t, A, 'alice');
  await call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'light', 0));
  await revoke(t, 'alice', B.device.id!);
  await rejects(current(B), 'DEVICE_REVOKED');
  await rejects(call.mutation(B.as, 'preferences:set', setRequest(B, 'theme', 'dark', 1)), 'DEVICE_REVOKED');
  assert.equal((await current(A)).rotationNeeded, true);
  // B knew generation 1: no new value under it, and no re-wrap under it either.
  await rejects(call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'dark', 1)), 'CONFLICT');
  const record = (await current(A)).records[0];
  const contentKey = decryptPayload(A.keys.get(1)!, record.keys[0].wrapped, preferenceAad('content-key', { ...record.write, keyGeneration: 1 }));
  const rewrapFor = (g: number, version = record.version) => {
    const wrapped = encryptPayload(A.keys.get(g) ?? A.keys.get(1)!, contentKey, preferenceAad('content-key', { ...record.write, keyGeneration: g }));
    return { field: 'theme', version, wrapped, signature: signWith(A.device.secrets.signing, 'preference.key', preferenceKeyStatement(record.write, g, wrapped, A.device.id!)) };
  };
  await rejects(call.mutation(A.as, 'preferences:rewrap', { keyGeneration: 1, entries: [rewrapFor(1)] }), 'CONFLICT');
  await rotate(A, [A]);
  assert.equal(A.g, 2);
  // Re-wrapping changes 60 bytes per generation and never the sealed value or its signature.
  await rejects(call.mutation(A.as, 'preferences:rewrap', { keyGeneration: 2, entries: [rewrapFor(2, 5)] }), 'CONFLICT');
  await rejects(call.mutation(A.as, 'preferences:rewrap', { keyGeneration: 2, entries: [{ ...rewrapFor(2), signature: rewrapFor(2).signature.replace(/^./, c => c === 'A' ? 'B' : 'A') }] }), 'INVALID_SIGNATURE');
  await rejects(call.mutation(A.as, 'preferences:rewrap', { keyGeneration: 2, entries: [rewrapFor(2), rewrapFor(2)] }), 'INVALID_INPUT');
  const before = (await rows(t))[0];
  assert.deepEqual(await call.mutation(A.as, 'preferences:rewrap', { keyGeneration: 2, entries: [rewrapFor(2)] }), { rewrapped: 1 });
  const after = (await rows(t))[0];
  assert.deepEqual([after.sealed, after.signature, after.version, after.wrappedThrough], [before.sealed, before.signature, before.version, 2]);
  assert.deepEqual(after.keys.map((k: { keyGeneration: number }) => k.keyGeneration), [1, 2]);
  // A machine holding only the new key opens it.
  const fresh: Dev = { ...A, keys: new Map([[2, A.keys.get(2)!]]) };
  assert.deepEqual(open(fresh, (await current(A)).records[0]), { protocol: 1, field: 'theme', value: 'light' });
  assert.deepEqual(await call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'dark', 1)), { version: 2, state: 'written' });
  // A value sealed under the old generation after the renewal is refused.
  await rejects(call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'system', 2, { keyGeneration: 1 })), 'CONFLICT');
});

test('a removal is a tombstone: nothing prepared before it lands after it, it can’t be removed twice, and only a write naming it starts again', async () => {
  const t = world(), A = await founder(t, 'alice'), B = await member(t, A, 'alice');
  await call.mutation(A.as, 'preferences:set', setRequest(A, 'distillOff', ['tool'], 0));
  const prepared = setRequest(A, 'distillOff', ['tool', 'insight'], 1);
  assert.deepEqual(await call.mutation(B.as, 'preferences:remove', removeRequest(B, 'distillOff', 1)), { version: 2, state: 'written' });
  await rejects(call.mutation(A.as, 'preferences:set', prepared), 'CONFLICT');
  await rejects(call.mutation(A.as, 'preferences:remove', removeRequest(A, 'distillOff', 2)), 'NOT_FOUND');
  const tomb = (await current(A)).records[0];
  assert.deepEqual([tomb.write.op, tomb.version, tomb.sealed, tomb.keys], ['delete', 2, null, []]);
  assert.equal(verifyPreferenceStatement(tomb.authorSigningKey, 'preference.write', tomb.write, tomb.signature), true);
  assert.deepEqual(await call.mutation(A.as, 'preferences:set', setRequest(A, 'distillOff', ['insight'], 2)), { version: 3, state: 'written' });
});

test('operator pause and billing: new values wait while uploads are paused; removals and reads go on', async () => {
  const t = world(), A = await founder(t, 'alice');
  await call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'light', 0));
  await call.mutation(t, 'operations:pause', { switch: 'uploads', note: 'test' });
  await rejects(call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'dark', 1)), 'PAUSED');
  assert.equal((await current(A)).records.length, 1);
  assert.deepEqual(await call.mutation(A.as, 'preferences:remove', removeRequest(A, 'theme', 1)), { version: 2, state: 'written' });
  await call.mutation(t, 'operations:resume', { switch: 'uploads' });
  assert.deepEqual(await call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'dark', 2)), { version: 3, state: 'written' });
  // A value is hosted content (paid access); a removal and a read never need it (lib/policy.ts).
  assert.deepEqual(OPERATIONS['preference.write'], { capability: 'publish', pause: 'uploads' });
  assert.deepEqual(OPERATIONS['preference.delete'], { capability: 'delete', pause: null });
  assert.deepEqual([OPERATIONS['preference.read'].capability, OPERATIONS['preference.rewrap'].capability], ['read', 'read']);
});

test('a fresh start of the library hides and then deletes the old library’s settings; deleting the account deletes them all', async () => {
  const t = world(), A = await founder(t, 'alice'), bob = await founder(t, 'bob');
  await call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'light', 0));
  await call.mutation(A.as, 'preferences:set', setRequest(A, 'distillOff', ['tool'], 0));
  await call.mutation(bob.as, 'preferences:set', setRequest(bob, 'theme', 'dark', 0));
  // The fresh start (recovery.ts `reset`): the account's library now starts at generation 3, with a new key A holds.
  const accountId = A.device.accountId! as never;
  await t.run(async ctx => { await ctx.db.patch(accountId, { libraryFrom: 3, keyGeneration: 3 } as never); await isolateLibrary(ctx as never, (await ctx.db.get(accountId))! as never, 3); });
  A.keys.set(3, newLibraryKey()); A.g = 3;
  assert.deepEqual((await current(A)).records, [], 'the old library’s settings never count in the new one');
  // A write for the old library is refused; the new library's first version replaces the old row.
  await rejects(call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'dark', 1, { keyGeneration: 3 })), 'CONFLICT');
  await t.finishAllScheduledFunctions(() => {});
  assert.deepEqual((await rows(t)).filter(r => r.accountId === accountId), [], 'the old library’s rows are deleted');
  assert.deepEqual(await call.mutation(A.as, 'preferences:set', setRequest(A, 'theme', 'dark', 0, { libraryFrom: 3, keyGeneration: 3 })), { version: 1, state: 'written' });
  assert.equal((await current(A)).records[0].write.libraryFrom, 3);

  const started = await call.action<{ state: string }>(person(t, 'alice'), 'lifecycle:deleteAccount', { sessionToken: clerkToken('alice'), confirm: 'DELETE' });
  assert.equal(started.state, 'running');
  await t.finishAllScheduledFunctions(() => {});
  const left = await rows(t);
  assert.deepEqual(left.map(r => r.accountId), [bob.device.accountId], 'only the other account’s settings remain');
  assert.equal(HOSTED_DATA.preferences.fate, 'deleted');
});

// ---------------------------------------------------------------------------------------------------------------------------
// The library worker's side: exactly two keys of this library's settings.json, nothing else ever touched

function library() {
  const root = fs.mkdtempSync(path.join(process.env.KILN_TEST_TMP ?? os.tmpdir(), 'kiln-prefs-'));
  const wb = new Workbench(path.join(root, 'library'), path.join(root, 'private'));
  return { root, wb, router: new Router(wb, { composer: null }), file: path.join(wb.local, 'settings.json') };
}

test('settings patches stay in the intended library and a cloud read never migrates other settings', () => {
  const { wb, file } = library();
  try {
    const stored = { theme: 'light', distillOff: ['hologram', 'tool'], future: { a: true } };
    fs.writeFileSync(file, JSON.stringify(stored));
    assert.deepEqual(wb.syncedPreferences(), { library: wb.canonical, theme: 'light', distillOff: ['tool'] });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), stored);
    assert.throws(() => wb.saveSettings({ theme: 'dark' }, '/another/library'), /library changed/);
    wb.saveSettings({ theme: 'system' }, wb.canonical);
    wb.saveSettings({ agentProvider: 'claude' }, wb.canonical);
    assert.equal(wb.settings().theme, 'system');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.agentProvider, 'claude');
    assert.deepEqual(saved.distillOff, stored.distillOff);
    assert.deepEqual(saved.future, stored.future);
  } finally { wb.close(); }
});

test('settings: saving keeps keys this build doesn’t know, and only Kiln Cloud’s two values are read or written for it', async () => {
  const { wb, router, file } = library();
  try {
    wb.saveSettings({ ...wb.settings(), theme: 'dark' });
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...written, futureSetting: { nested: [1, 2] }, distillOff: ['tool', 'hologram'], experiments: { old: true } }));
    // A save from Settings keeps the unknown key (the 0.22.0 experiments map is the one key dropped).
    wb.saveSettings({ ...wb.settings(), shortcut: 'CommandOrControl+Shift+K' });
    let stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(stored.futureSetting, { nested: [1, 2] });
    assert.equal(stored.experiments, undefined);
    assert.equal(stored.shortcut, 'CommandOrControl+Shift+K');
    assert.deepEqual(stored.distillOff, ['tool', 'hologram']);
    wb.saveYouTubeAuth({ youtubeBrowser: 'firefox' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).distillOff, ['tool', 'hologram']);
    wb.saveDistillTypes({ types: ['prompt'] });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).distillOff, ['tool', 'technique', 'resource', 'insight', 'instruction', 'hologram']);
    wb.saveSettings({ ...wb.settings(), distillOff: ['tool'] });

    const local = router.call('cloudLocal.preferences', {}) as { library: string; theme: string; distillOff: string[] };
    assert.deepEqual(Object.keys(local).sort(), ['distillOff', 'library', 'theme'], 'nothing else is ever read for Kiln Cloud');
    assert.equal(local.library, wb.canonical);
    assert.equal(local.theme, 'dark');
    const apply = async (args: unknown) => router.call('cloudLocal.applyPreferences', args);
    const before = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(await apply({ library: wb.canonical, values: { theme: 'light', distillOff: ['insight'] }, expect: { theme: 'dark', distillOff: ['tool'] } }), { library: wb.canonical, theme: 'light', distillOff: ['insight'] });
    stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual({ ...stored, theme: before.theme, distillOff: before.distillOff }, before, 'every other key is exactly as it was');
    assert.deepEqual(stored.distillOff, ['insight', 'hologram'], 'a type a newer build knows stays');
    // Compare-and-swap: a value changed here meanwhile is never overwritten.
    await rejects(apply({ library: wb.canonical, values: { theme: 'dark' }, expect: { theme: 'system' } }), /PREFERENCE_CHANGED|changed on this machine/);
    await rejects(apply({ library: wb.canonical, values: { theme: 'dark' }, expect: {} }), /PREFERENCE_CHANGED|changed on this machine/);
    // Another library, other keys and other values are refused.
    await rejects(apply({ library: '/somewhere/else', values: { theme: 'dark' }, expect: { theme: 'light' } }), /LIBRARY_CHANGED|library changed/);
    for (const values of [{ shortcut: 'X' }, { theme: 'neon' }, { distillOff: ['hologram'] }, { distillOff: ['tool', 'tool'] }, { distillOff: ['insight', 'tool'] }, { distillOff: ['prompt', 'tool', 'technique', 'resource', 'insight', 'instruction'] }, { agentProvider: 'claude' }]) {
      await rejects(apply({ library: wb.canonical, values, expect: { theme: 'light', distillOff: ['insight'] } }), /.+/);
    }
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).theme, 'light');
  } finally { wb.close(); }
});
