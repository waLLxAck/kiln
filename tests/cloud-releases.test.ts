/**
 * Kiln Cloud releases (docs/KILN_CLOUD_RELEASES.md) against the real Convex functions on convex-test: the desktop's
 * ReleaseClient (packages/cloud/releases.ts) talks to convex/releases.ts through the test transport (tests/cloud-transport.ts)
 * and to the authenticated part routes (convex/releaseHttp.ts) with real device session tokens, verified the way Convex
 * verifies them (tests/cloud-fixture.ts `asToken`). Real Convex file storage (convex-test's) holds the parts.
 *
 * Bundles are sealed here with a stand-in for packages/cloud/bundles.ts (AES-256-GCM under the content key, the context as
 * additional data); the interop test at the end uses the real one once it exists.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { convexTest } from 'convex-test';
import { makeFunctionReference } from 'convex/server';
import schema from '../convex/schema';
import { asToken, backend as configure, call, challenge, enroll, newDevice, person, revoke, type Backend, type TestDevice } from './cloud-fixture';
import { TestCloud, type TestTransport } from './cloud-transport';
import { newLibraryKey, signEnvelope, signStatement, unwrapLibraryKey, wrapLibraryKey } from '../packages/cloud/crypto';
import { DEVICE_AUDIENCE, canonical, envelopeDigest, fromBase64Url, sha256Hex, utf8 } from '../packages/protocol/cloud';
import {
  RELEASE_LIMITS, RELEASE_PART_TYPE, ciphertextDigest, contentKeyCheck, layoutProblem, partSizes, releaseItemKey, releaseLibraryId, releaseStatement,
  keyStatement, manifestDigest, storageShaHex, verifyReleaseStatement, wrapDigest, type ReleaseManifest,
} from '../packages/protocol/releases';
import {
  MapHeadMemory, NO_PRIOR, ReleaseClient, ReleaseError, priorOf, signerAccepted, verifyHead, verifyRelease, type PriorState, type ReleaseHttp, type ReleaseHttpRequest, type ReleaseRevision,
  type ServedHead, type ServedRelease, type VerifiedHead,
} from '../packages/cloud/releases';
import type { Pin, Removed } from '../packages/cloud/trust';
import type { KeyPair } from '../packages/cloud/crypto';
import { createPrivateKey, sign } from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const MiB = 1024 * 1024;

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
function releaseBackend(): Backend { configure(); return convexTest(schema, modules()); }

const code = (error: unknown) => error instanceof ReleaseError ? error.code : (error as { data?: { code?: string } }).data?.code ?? (error instanceof Error ? error.message : String(error));
async function rejects(promise: Promise<unknown>, expected: string) {
  try { await promise; } catch (error) { assert.equal(code(error), expected, String((error as Error)?.message)); return; }
  assert.fail(`expected ${expected}`);
}

// ---------------------------------------------------------------------------------------------------------------------------
// Stand-in for packages/cloud/bundles.ts

function seal(bundle: Uint8Array, key: string, context: object) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', fromBase64Url(key), iv);
  cipher.setAAD(utf8(`stand-in bundle ${canonical(context as never)}`));
  return new Uint8Array(Buffer.concat([iv, cipher.update(bundle), cipher.final(), cipher.getAuthTag()]));
}
function open(ciphertext: Uint8Array, key: string, context: object) {
  const bytes = Buffer.from(ciphertext), decipher = createDecipheriv('aes-256-gcm', fromBase64Url(key), bytes.subarray(0, 12));
  decipher.setAAD(utf8(`stand-in bundle ${canonical(context as never)}`)); decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  return new Uint8Array(Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]));
}

// ---------------------------------------------------------------------------------------------------------------------------
// Machines

type World = { t: Backend; cloud: TestCloud };
type Machine = {
  label: string; device: TestDevice; token: string; transport: TestTransport; client: ReleaseClient; memory: MapHeadMemory;
  keys: Map<number, { key: string; encrypt: boolean }>; keyGeneration: number; pins: Pin[]; removed: Removed[];
  /** Rewrites a part transfer's response, to play a server that serves something else. */
  tamper: ((request: ReleaseHttpRequest, response: Response) => Promise<Response>) | null;
  transfers: number;
};
const world = (): World => { const t = releaseBackend(); return { t, cloud: new TestCloud(t) }; };

async function tokenFor(t: Backend, device: TestDevice) {
  const { challengeId, nonce } = await challenge(t, device);
  const signature = signStatement(device.secrets.signing, 'session.open', { challengeId, nonce, deviceId: device.id!, audience: DEVICE_AUDIENCE });
  return (await call.action<{ token: string }>(t, 'sessions:open', { challengeId, signature })).token;
}
const pinOf = (device: TestDevice): Pin => ({ deviceId: device.id!, signingKey: device.secrets.signing.x, encryptionKey: device.secrets.encryption.x });

async function machine(w: World, device: TestDevice, label: string): Promise<Machine> {
  const token = await tokenFor(w.t, device);
  const transport = w.cloud.factory(`https://${label}.convex.cloud`) as TestTransport;
  transport.setAuth(async () => token, () => {});
  await transport.authenticate(false);
  const m: Machine = { label, device, token, transport, client: undefined as never, memory: new MapHeadMemory(), keys: new Map(), keyGeneration: 0, pins: [pinOf(device)], removed: [], tamper: null, transfers: 0 };
  const http: ReleaseHttp = async request => {
    m.transfers++;
    const as = await asToken(w.t, m.token);
    const response = await as.fetch(`${request.path}?${new URLSearchParams(request.query)}`, { method: request.method, ...(request.body ? { body: request.body as unknown as BodyInit } : {}) });
    return m.tamper ? m.tamper(request, response) : response;
  };
  m.client = new ReleaseClient({
    transport, http, memory: m.memory, retryMs: 1,
    device: () => ({ accountId: device.accountId!, deviceId: device.id!, signing: device.secrets.signing }),
    keys: g => m.keys.get(g), keyGeneration: () => m.keyGeneration,
    trust: () => ({ accountId: device.accountId!, pins: m.pins, removed: m.removed }),
  });
  return m;
}
/** A device's own view of its envelopes: the library keys it opens itself, as the desktop does from `devices:me`. */
async function openKeys(w: World, m: Machine) {
  const me = await call.query(await asToken(w.t, m.token), 'devices:me', {});
  for (const envelope of me.envelopes) m.keys.set(envelope.keyGeneration, { key: await unwrapLibraryKey(envelope, m.device.secrets.encryption, { accountId: m.device.accountId!, deviceId: m.device.id!, keyGeneration: envelope.keyGeneration }), encrypt: true });
  m.keyGeneration = me.keyGeneration;
}
async function establish(w: World, m: Machine) {
  const key = newLibraryKey(), d = m.device;
  const envelope = await wrapLibraryKey(key, { accountId: d.accountId!, deviceId: d.id!, encryptionKey: d.secrets.encryption.x, keyGeneration: 1 });
  const signature = signEnvelope(d.secrets.signing, envelope, { accountId: d.accountId!, deviceId: d.id!, encryptionKey: d.secrets.encryption.x, keyGeneration: 1, by: d.id! });
  await m.transport.mutation('devices:establish', { keyGeneration: 1, ...envelope, signature });
  await openKeys(w, m);
}
async function admit(w: World, admitter: Machine, target: Machine) {
  const a = admitter.device, d = target.device, g = admitter.keyGeneration, key = admitter.keys.get(g)!.key;
  const envelope = await wrapLibraryKey(key, { accountId: a.accountId!, deviceId: d.id!, encryptionKey: d.secrets.encryption.x, keyGeneration: g });
  const signature = signEnvelope(a.secrets.signing, envelope, { accountId: a.accountId!, deviceId: d.id!, encryptionKey: d.secrets.encryption.x, keyGeneration: g, by: a.id! });
  const admission = signStatement(a.secrets.signing, 'device.admit', { accountId: a.accountId!, deviceId: d.id!, signingKey: d.secrets.signing.x, encryptionKey: d.secrets.encryption.x, keyGeneration: g, envelope: envelopeDigest(envelope), by: a.id! });
  await admitter.transport.mutation('devices:admit', { deviceId: d.id, keyGeneration: g, ...envelope, signature, admission });
  // Mutual admission: each pinned the other after comparing fingerprints (packages/cloud/trust.ts).
  admitter.pins.push(pinOf(d)); target.pins.push(pinOf(a));
  await openKeys(w, target);
}
/** A renews the library key for exactly `holders` after a removal (devices:rotate), as packages/cloud/service.ts does. */
async function rotate(w: World, m: Machine, holders: Machine[]) {
  const key = newLibraryKey(), g = m.keyGeneration + 1, a = m.device;
  const envelopes = [];
  for (const h of holders) {
    const envelope = await wrapLibraryKey(key, { accountId: a.accountId!, deviceId: h.device.id!, encryptionKey: h.device.secrets.encryption.x, keyGeneration: g });
    envelopes.push({ deviceId: h.device.id!, ...envelope, signature: signEnvelope(a.secrets.signing, envelope, { accountId: a.accountId!, deviceId: h.device.id!, encryptionKey: h.device.secrets.encryption.x, keyGeneration: g, by: a.id! }) });
  }
  await m.transport.mutation('devices:rotate', { keyGeneration: g, envelopes });
  for (const h of holders) { for (const entry of h.keys.values()) entry.encrypt = false; await openKeys(w, h); }
}

/** Alice's founder A and her second machine B (admitted by A), and optionally Bob's unrelated founder C. */
async function fleet(options: { bob?: boolean } = {}) {
  const w = world();
  const a = newDevice(), b = newDevice();
  await enroll(w.t, a, 'alice');
  const A = await machine(w, a, 'desk');
  await establish(w, A);
  await enroll(w.t, b, 'alice');
  const B = await machine(w, b, 'laptop');
  await admit(w, A, B);
  let C: Machine | null = null;
  if (options.bob) {
    const c = newDevice();
    await enroll(w.t, c, 'bob');
    C = await machine(w, c, 'stranger');
    await establish(w, C);
  }
  const libraryRef = randomBytes(16).toString('hex');
  const library = releaseLibraryId(a.accountId!, libraryRef);
  return { w, A, B, C, libraryRef, library };
}
type Fleet = Awaited<ReturnType<typeof fleet>>;

function revisionFor(library: string, item: string, name = 'code-review'): ReleaseRevision {
  return { schemaVersion: 1, library, item, revision: sha256Hex(`revision of ${name} ${randomUUID()}`), hashVersion: 2, rendered: sha256Hex(`rendered ${name}`), name, title: `Review code (${name})` };
}
/** Seals `bundle` for a new release of `item` and publishes it from `m`, naming `prior` as the head seen (none by default). */
async function publish(f: Fleet, m: Machine, item: string, options: { bundle?: Uint8Array; prior?: PriorState; name?: string } = {}) {
  const itemKey = releaseItemKey(f.A.device.accountId!, f.libraryRef, item);
  const prepared = m.client.prepare({ library: f.library, itemKey });
  const bundle = options.bundle ?? utf8(`{"skill":"${options.name ?? 'code-review'}","note":"${randomUUID()}"}`);
  const ciphertext = seal(bundle, prepared.contentKey, prepared.context), revision = revisionFor(f.libraryRef, item, options.name);
  const result = await m.client.publish(prepared, { ciphertext, revision, prior: options.prior ?? NO_PRIOR });
  return { ...result, itemKey, bundle, ciphertext, revision, prepared };
}
async function headOf(m: Machine, f: Fleet, itemKey: string) { const head = await m.client.head(f.library, itemKey); assert.ok(head); return head!; }
/** The head `m` sees now, as a publication names it. */
async function seen(m: Machine, f: Fleet, itemKey: string) { return priorOf(await headOf(m, f, itemKey))!; }

/** Every document of every table, Convex's record of every stored file, and the files' bytes. */
async function stored(t: Backend) {
  // Convex values carry bytes as ArrayBuffer, not Uint8Array.
  const found = await t.run(async ctx => {
    const tables: Record<string, unknown[]> = {};
    for (const name of Object.keys((schema as unknown as { tables: Record<string, unknown> }).tables)) tables[name] = await (ctx.db.query as (table: string) => { collect(): Promise<unknown[]> })(name).collect();
    const files = await ctx.db.system.query('_storage').collect();
    const blobs: ArrayBuffer[] = [];
    for (const file of files) { const blob = await ctx.storage.get(file._id); if (blob) blobs.push(await blob.arrayBuffer()); }
    return { tables, files, blobs };
  });
  return { ...found, blobs: found.blobs.map(blob => new Uint8Array(blob)) };
}
const contains = (haystack: Uint8Array, needle: string) => Buffer.from(haystack).includes(Buffer.from(needle));
const sweep = (t: Backend) => (t.mutation as any)(makeFunctionReference<'mutation'>('releaseMaintenance:sweep'), {}) as Promise<{ expired: number; deleted: number; more: boolean }>;

// ---------------------------------------------------------------------------------------------------------------------------

test('protocol: the layout, digests and statements are fixed and domain-separated', () => {
  assert.deepEqual(partSizes(1), [1]);
  assert.deepEqual(partSizes(RELEASE_LIMITS.partBytes), [RELEASE_LIMITS.partBytes]);
  assert.deepEqual(partSizes(RELEASE_LIMITS.partBytes + 1), [RELEASE_LIMITS.partBytes, 1]);
  assert.equal(partSizes(RELEASE_LIMITS.maxBytes)!.length, RELEASE_LIMITS.maxParts);
  for (const bad of [0, -1, 1.5, RELEASE_LIMITS.maxBytes + 1, Number.NaN]) assert.equal(partSizes(bad), null);
  const parts = [sha256Hex('a'), sha256Hex('b')], size = RELEASE_LIMITS.partBytes + 5, digest = ciphertextDigest(size, parts);
  assert.equal(layoutProblem(size, parts, digest), null);
  assert.ok(layoutProblem(size, [...parts].reverse(), digest), 'order matters');
  assert.ok(layoutProblem(size + 1, parts, digest), 'size is bound');
  assert.ok(layoutProblem(size, parts.slice(1), ciphertextDigest(size, parts.slice(1))), 'part count follows size');
  assert.equal(storageShaHex(Buffer.from(fromBase64Url(toB64(sha256Bytes('x')))).toString('base64')), sha256Hex('x'), 'Convex reports SHA-256 as base64');
  assert.equal(storageShaHex('not base64!'), null);
  // A signature for one purpose is never valid for another, even over the same fields.
  const signer = newDevice().secrets.signing;
  const withdraw = { accountId: 'a'.repeat(32), library: 'b'.repeat(64), itemKey: 'c'.repeat(64), releaseId: 'd'.repeat(32), seq: 1, keyGeneration: 1, by: 'e'.repeat(32) };
  const signature = signWith(signer, releaseStatement('release.withdraw', withdraw));
  assert.equal(verifyReleaseStatement(signer.x, 'release.withdraw', withdraw, signature), true);
  assert.equal(verifyReleaseStatement(signer.x, 'release.withdraw', { ...withdraw, seq: 2 }, signature), false);
  assert.equal(verifyReleaseStatement(signer.x, 'release.resolve', { accountId: withdraw.accountId, library: withdraw.library, itemKey: withdraw.itemKey, seq: 1, choose: withdraw.releaseId, dismiss: [], keyGeneration: 1, by: withdraw.by }, signature), false);
  // Item keys are bound to the account and library, and say nothing of the item without its UUID.
  const item = randomUUID();
  assert.notEqual(releaseItemKey('acct1aaaaaaaa', 'lib', item), releaseItemKey('acct2aaaaaaaa', 'lib', item));
  assert.notEqual(releaseItemKey('acct1aaaaaaaa', 'lib', item), releaseItemKey('acct1aaaaaaaa', 'lib2', item));
  assert.equal(releaseItemKey('acct1aaaaaaaa', 'lib', item).includes(item.replace(/-/g, '')), false);
});
function sha256Bytes(text: string) { return Buffer.from(sha256Hex(text), 'hex'); }
function toB64(bytes: Uint8Array) { return Buffer.from(bytes).toString('base64url'); }
function signWith(signing: KeyPair, bytes: Uint8Array) {
  return Buffer.from(sign(null, bytes, createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: signing.d, x: signing.x }, format: 'jwk' }))).toString('base64url');
}

test('A publishes a 25 MiB bundle; B, which was not connected meanwhile, lists, verifies and opens the identical bytes; the server holds only ciphertext', async () => {
  const f = await fleet(), { A, B } = f, item = randomUUID();
  const marker = `skill-name-${randomUUID()}`;
  // A bundle at Kiln's attachment ceiling, with readable text in it, so the stored files can be searched for plaintext.
  const bundle = new Uint8Array(25 * MiB);
  bundle.set(randomBytes(bundle.length));
  bundle.set(utf8(`{"name":"${marker}","files":{"big.bin":"`));
  const published = await publish(f, A, item, { bundle, name: marker });
  assert.equal(published.state, 'current');
  assert.equal(published.ciphertext.length, 25 * MiB + 28);
  const expectedParts = Math.ceil(published.ciphertext.length / RELEASE_LIMITS.partBytes);
  assert.equal(expectedParts, 7);

  const heads = await B.client.heads(f.library);
  assert.equal(heads.length, 1);
  const head = heads[0];
  assert.equal(head.itemKey, published.itemKey);
  assert.equal(head.current?.releaseId, published.releaseId);
  assert.deepEqual(head.current?.revision, published.revision, 'B decrypts the exact revision identity without downloading');
  assert.equal(head.conflict, false); assert.equal(head.rollback, false); assert.deepEqual(head.problems, []);

  const downloaded = await B.client.download(head.current!);
  assert.equal(Buffer.compare(Buffer.from(downloaded.ciphertext), Buffer.from(published.ciphertext)), 0, 'identical ciphertext');
  assert.deepEqual(downloaded.context, published.prepared.context);
  assert.equal(downloaded.contentKey, published.prepared.contentKey);
  assert.equal(Buffer.compare(Buffer.from(open(downloaded.ciphertext, downloaded.contentKey, downloaded.context)), Buffer.from(bundle)), 0, 'B opens the identical bundle');
  assert.equal(B.transfers, expectedParts, 'one authenticated request per part');

  const usage = await A.client.usage();
  assert.deepEqual({ ...usage, allowanceBytes: 0 }, { storedBytes: published.ciphertext.length, reservedBytes: 0, releases: 1, uploads: 0, allowanceBytes: 0 });

  const { tables, files, blobs } = await stored(f.w.t);
  assert.equal(files.length, expectedParts);
  assert.ok(files.every(file => file.contentType === RELEASE_PART_TYPE));
  assert.equal(files.reduce((sum, file) => sum + file.size, 0), published.ciphertext.length);
  // Nothing readable: not the name, title, item ID, library, revision hash or content key, in any document or stored file.
  const secrets = [marker, published.revision.title, item, item.replace(/-/g, ''), f.libraryRef, published.revision.revision, published.revision.rendered!, published.prepared.contentKey];
  const documents = JSON.stringify(tables);
  for (const secret of secrets) {
    assert.equal(documents.includes(secret), false, `documents contain ${secret}`);
    for (const blob of blobs) assert.equal(contains(blob, secret), false, `a stored file contains ${secret}`);
  }
  // Accounts keep their Clerk issuer; nothing about a release names a URL.
  const releaseDocuments = JSON.stringify(Object.fromEntries(Object.entries(tables).filter(([name]) => name.startsWith('release'))));
  assert.equal(/https?:\/\/|[?&](token|sig|signature|expires)=/i.test(releaseDocuments), false, 'no storage URL is stored or handed out');
});

test('another account can’t read, list, download, withdraw, resolve, re-wrap or upload into a release by its ID', async () => {
  const f = await fleet({ bob: true }), { A, B } = f, C = f.C!, item = randomUUID();
  const r = await publish(f, A, item);
  const t = f.w.t;
  assert.equal(await C.transport.query('releases:release', { releaseId: r.releaseId }), null);
  assert.equal(await C.transport.query('releases:head', { library: f.library, itemKey: r.itemKey }), null);
  assert.deepEqual((await C.transport.query('releases:heads', { library: f.library })) as { heads: unknown[] }, { seq: 0, heads: [], next: null });
  assert.deepEqual(await C.client.heads(f.library), []);
  await rejects(C.client.download({ library: f.library, itemKey: r.itemKey, releaseId: r.releaseId }), 'NOT_FOUND');
  // By ID over HTTP: the same answer as for a release that doesn't exist.
  const asC = await asToken(t, C.token);
  for (const releaseId of [r.releaseId, randomBytes(16).toString('hex')]) {
    const response = await asC.fetch(`/releases/part?release=${releaseId}&index=0`);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { code: 'NOT_FOUND', message: 'No such release in this account.' });
  }
  const head = await headOf(A, f, r.itemKey);
  await rejects(C.transport.mutation('releases:withdraw', { library: f.library, itemKey: r.itemKey, releaseId: r.releaseId, seq: head.seq, keyGeneration: 1, signature: 'x'.repeat(86) }), 'NOT_FOUND');
  await rejects(C.transport.mutation('releases:resolve', { library: f.library, itemKey: r.itemKey, seq: head.seq, choose: r.releaseId, dismiss: [], keyGeneration: 1, signature: 'x'.repeat(86) }), 'NOT_FOUND');
  await rejects(C.transport.mutation('releases:rewrap', { keyGeneration: 1, entries: [{ releaseId: r.releaseId, wrapped: 'A'.repeat(80), signature: 'A'.repeat(86) }] }), 'NOT_FOUND');

  // An upload belongs to the device that began it: not to another account, nor to another device of the same account.
  const parts = [sha256Hex(new Uint8Array(10))], digest = ciphertextDigest(10, parts);
  const { uploadId } = await A.transport.mutation('releases:begin', { library: f.library, itemKey: r.itemKey, releaseId: randomBytes(16).toString('hex'), keyGeneration: 1, size: 10, parts, digest }) as { uploadId: string };
  for (const other of [C, B]) {
    const response = await (await asToken(t, other.token)).fetch(`/releases/part?upload=${uploadId}&index=0`, { method: 'PUT', body: new Uint8Array(10) });
    assert.equal(response.status, 404, other.label);
    await rejects(other.transport.mutation('releases:abandon', { uploadId }).then(x => { if (!(x as { ok: boolean }).ok) throw new ReleaseError('NOT_FOUND', 'refused'); }), 'NOT_FOUND');
  }
  // A manifest naming another account is refused, whatever the upload.
  const prepared = C.client.prepare({ library: f.library, itemKey: r.itemKey });
  const ciphertext = seal(utf8('x'), prepared.contentKey, prepared.context);
  const chunks = [sha256Hex(ciphertext)];
  const begun = await C.transport.mutation('releases:begin', { library: f.library, itemKey: r.itemKey, releaseId: prepared.releaseId, keyGeneration: 1, size: ciphertext.length, parts: chunks, digest: ciphertextDigest(ciphertext.length, chunks) }) as { uploadId: string };
  assert.equal((await asC.fetch(`/releases/part?upload=${begun.uploadId}&index=0`, { method: 'PUT', body: ciphertext as unknown as BodyInit })).status, 200);
  const manifest = manifestFor(C, prepared, ciphertext, { accountId: A.device.accountId! });
  await rejects(C.transport.mutation('releases:publish', { uploadId: begun.uploadId, manifest, signature: signWith(C.device.secrets.signing, releaseStatement('release.manifest', manifest)), key: keyFor(C, manifest) }), 'INVALID_INPUT');
  // B's head is untouched by all of it.
  assert.equal((await headOf(B, f, r.itemKey)).current?.releaseId, r.releaseId);

  // People and unauthenticated callers are not devices; a device waiting to be trusted reads nothing.
  await rejects(call.query(person(t, 'alice'), 'releases:heads', { library: f.library }), 'UNAUTHENTICATED');
  await rejects(call.query(t, 'releases:heads', { library: f.library }), 'UNAUTHENTICATED');
  const anonymous = await t.fetch(`/releases/part?release=${r.releaseId}&index=0`);
  assert.equal(anonymous.status, 401);
  const pending = newDevice();
  await enroll(t, pending, 'alice');
  const P = await machine(f.w, pending, 'pending');
  await rejects(P.transport.query('releases:heads', { library: f.library }), 'DEVICE_NOT_TRUSTED');
  assert.equal((await (await asToken(t, P.token)).fetch(`/releases/part?release=${r.releaseId}&index=0`)).status, 403);
});

/** A manifest for `prepared` and `ciphertext`, signed by nobody yet; `change` overrides fields. */
function manifestFor(m: Machine, prepared: ReturnType<ReleaseClient['prepare']>, ciphertext: Uint8Array, change: Partial<ReleaseManifest> = {}): ReleaseManifest {
  const sizes = partSizes(ciphertext.length)!, parts = sizes.map((s, i) => sha256Hex(ciphertext.subarray(i * RELEASE_LIMITS.partBytes, i * RELEASE_LIMITS.partBytes + s)));
  return {
    protocol: 1, accountId: m.device.accountId!, library: prepared.library, itemKey: prepared.itemKey, releaseId: prepared.releaseId, prior: null, priorSeq: 0, priorWithdrawn: false, keyGeneration: prepared.keyGeneration,
    keyCheck: contentKeyCheck(prepared.releaseId, fromBase64Url(prepared.contentKey)), revision: 'AAAA', size: ciphertext.length, parts, digest: ciphertextDigest(ciphertext.length, parts),
    author: m.device.id!, createdAt: Date.now(), ...change,
  };
}
function keyFor(m: Machine, manifest: ReleaseManifest, signer: KeyPair = m.device.secrets.signing) {
  const wrapped = 'A'.repeat(80);
  return { wrapped, signature: signWith(signer, releaseStatement('release.key', keyStatement(manifest, manifest.keyGeneration, wrapped, m.device.id!))) };
}

test('a removed device is refused at its next read, on its open subscription and with an unexpired session; nothing is encrypted under its key; re-wrapping keeps releases readable', async () => {
  const f = await fleet(), { A, B, w } = f;
  const fromB = await publish(f, B, randomUUID(), { name: 'from-laptop' });
  const r1 = await publish(f, A, randomUUID());
  const seen: VerifiedHead[][] = [], errors: string[] = [];
  const stop = B.client.watch(f.library, heads => seen.push(heads), error => errors.push(error.code));
  await w.cloud.settle();
  await waitFor(() => seen.length > 0 && seen.at(-1)!.length === 2, 'B’s live listing');
  // A publishes; B's open subscription hears it.
  const r2 = await publish(f, A, randomUUID(), { name: 'second' });
  await w.cloud.settle();
  await waitFor(() => seen.at(-1)!.length === 3, 'B sees the new release live');
  assert.ok(seen.at(-1)!.some(h => h.current?.releaseId === r2.releaseId));

  // Alice removes B on the account site while B is connected.
  await revoke(w.t, 'alice', B.device.id!);
  await w.cloud.settle();
  await waitFor(() => errors.includes('DEVICE_REVOKED'), 'B’s subscription fails');
  stop();
  // B's session token has not expired, and its signature is still valid: every request is refused anyway.
  await rejects(B.transport.query('releases:heads', { library: f.library }), 'DEVICE_REVOKED');
  await rejects(B.client.download({ library: f.library, itemKey: r1.itemKey, releaseId: r1.releaseId }), 'DEVICE_REVOKED');
  const part = await (await asToken(w.t, B.token)).fetch(`/releases/part?release=${r1.releaseId}&index=0`);
  assert.equal(part.status, 401);
  assert.equal(((await part.json()) as { code: string }).code, 'DEVICE_REVOKED');
  await rejects(publish(f, B, randomUUID()), 'DEVICE_REVOKED');

  // B held the library key: until A renews it, nothing new is encrypted under it — not an upload, not a re-wrap.
  await rejects(publish(f, A, randomUUID()), 'CONFLICT');
  assert.equal((await A.client.usage()).uploads, 0, 'the refused upload left no reservation');
  await rejects(A.transport.mutation('releases:rewrap', { keyGeneration: 1, entries: [{ releaseId: r1.releaseId, wrapped: 'A'.repeat(80), signature: 'A'.repeat(86) }] }), 'CONFLICT');
  const sealedBefore = A.client.prepare({ library: f.library, itemKey: r1.itemKey });

  // A renews the key for itself (B is gone) and remembers B as removed after generation 1.
  A.pins = A.pins.filter(p => p.deviceId !== B.device.id);
  A.removed.push({ signingKey: B.device.secrets.signing.x, keyGeneration: 1 });
  await rotate(w, A, [A]);
  assert.equal(A.keyGeneration, 2);
  // A bundle sealed under generation 1 before the rotation is never published.
  await rejects(A.client.publish(sealedBefore, { ciphertext: seal(utf8('late'), sealedBefore.contentKey, sealedBefore.context), revision: revisionFor(f.libraryRef, randomUUID()), prior: { releaseId: r1.releaseId, seq: 1, withdrawn: false } }), 'NO_KEY');
  const parts = [sha256Hex(new Uint8Array(4))];
  await rejects(A.transport.mutation('releases:begin', { library: f.library, itemKey: r1.itemKey, releaseId: randomBytes(16).toString('hex'), keyGeneration: 1, size: 4, parts, digest: ciphertextDigest(4, parts) }), 'CONFLICT');

  // Every release still has only a generation-1 wrap. A re-wraps the content keys (32 bytes each), never the bundles.
  const before = await stored(w.t);
  assert.equal((await A.transport.query('releases:stale', { paginationOpts: { numItems: 50, cursor: null } }) as { releases: unknown[] }).releases.length, 3);
  assert.deepEqual(await A.client.rewrap(), { rewrapped: 3, unreadable: 0 });
  assert.equal((await A.transport.query('releases:stale', { paginationOpts: { numItems: 50, cursor: null } }) as { releases: unknown[] }).releases.length, 0);
  const after = await stored(w.t);
  assert.deepEqual(after.files.map(x => x._id), before.files.map(x => x._id), 'no part was stored again');

  // A, holding only the new key, reads all of them, including the one B published while it was trusted.
  A.keys.delete(1);
  const heads = await A.client.heads(f.library);
  assert.equal(heads.length, 3);
  const laptops = heads.find(h => h.itemKey === fromB.itemKey)!;
  assert.equal(laptops.current?.revision?.name, 'from-laptop', 'B’s release from before its removal stays verified and readable');
  const again = await A.client.download(laptops.current!);
  assert.deepEqual(open(again.ciphertext, again.contentKey, again.context), fromB.bundle);
  // And A publishes under generation 2.
  assert.equal((await publish(f, A, randomUUID(), { name: 'after' })).state, 'current');

  // A desk admitted now never knew B and holds only generation 2. B's release verifies anyway: A's re-wrap signed for exactly
  // that manifest vouches for it.
  const d = newDevice();
  await enroll(w.t, d, 'alice');
  const D = await machine(w, d, 'new-desk');
  await admit(w, A, D);
  assert.deepEqual([...D.keys.keys()], [2]);
  const viaVouch = (await D.client.heads(f.library)).find(h => h.itemKey === fromB.itemKey)!;
  assert.deepEqual(viaVouch.problems, []);
  assert.equal(viaVouch.current?.revision?.name, 'from-laptop');
  const onD = await D.client.download(viaVouch.current!);
  assert.deepEqual(open(onD.ciphertext, onD.contentKey, onD.context), fromB.bundle);
  const servedB = await D.transport.query('releases:release', { releaseId: fromB.releaseId }) as ServedRelease;
  const trustD = { accountId: d.accountId!, pins: D.pins, removed: D.removed };
  // Without a wrap by a device D accepts, an unknown author is not accepted.
  assert.deepEqual(verifyRelease(trustD, { ...servedB, keys: servedB.keys.filter(k => k.by === B.device.id) }, { library: f.library }), { ok: false, reason: 'author not verified' });
  // A vouch covers exactly the manifest it names: the same wraps beside a changed manifest re-signed by B vouch for nothing.
  const altered = { ...servedB.manifest, createdAt: servedB.manifest.createdAt + 1 } as ReleaseManifest;
  assert.equal(verifyRelease(trustD, { ...servedB, manifest: altered, signature: signWith(B.device.secrets.signing, releaseStatement('release.manifest', altered)) }, { library: f.library }).ok, false);
  // An author this device knows as removed after generation 1 can't be vouched into generation 2, even by a wrap from A.
  const late = { ...servedB.manifest, keyGeneration: 2 } as ReleaseManifest, lateWrap = 'B'.repeat(80);
  const lateServed = {
    ...servedB, manifest: late, signature: signWith(B.device.secrets.signing, releaseStatement('release.manifest', late)),
    keys: [{ keyGeneration: 2, wrapped: lateWrap, by: A.device.id!, bySigningKey: A.device.secrets.signing.x, signature: signWith(A.device.secrets.signing, releaseStatement('release.key', keyStatement(late, 2, lateWrap, A.device.id!))) }],
  };
  assert.equal(verifyRelease(trustD, lateServed, { library: f.library }).ok, true, 'D never heard of B: the vouch counts');
  assert.deepEqual(verifyRelease({ ...trustD, removed: [{ signingKey: B.device.secrets.signing.x, keyGeneration: 1 }] }, lateServed, { library: f.library }), { ok: false, reason: 'author not verified' });
  assert.equal(manifestDigest(late) === manifestDigest(servedB.manifest as ReleaseManifest), false);
});

async function waitFor(check: () => boolean, what: string) {
  for (let i = 0; i < 200; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail(`timed out waiting for ${what}`);
}

test('a signed withdrawal blocks new installs without deleting the release; stale or replayed withdrawals are refused; a new publication replaces it', async () => {
  const f = await fleet(), { A, B } = f, item = randomUUID();
  const r1 = await publish(f, A, item);
  let head = await headOf(B, f, r1.itemKey);
  assert.equal(head.current?.releaseId, r1.releaseId);
  // Signed for a state the item isn't in: refused.
  await rejects(A.client.withdraw({ ...head, seq: head.seq + 1 }), 'CONFLICT');
  const withdrawn = await A.client.withdraw(await headOf(A, f, r1.itemKey));
  head = await headOf(B, f, r1.itemKey);
  assert.equal(head.seq, withdrawn.seq);
  assert.equal(head.withdrawn, true); assert.equal(head.withdrawalVerified, true);
  assert.equal(head.current, null, 'nothing is offered for a new install');
  assert.equal(head.tip?.releaseId, r1.releaseId);
  // Still stored: B can compare against it.
  const copy = await B.client.download(head.tip!);
  assert.deepEqual(open(copy.ciphertext, copy.contentKey, copy.context), r1.bundle);
  await rejects(A.client.withdraw(head), 'CONFLICT');
  // The withdrawal statement, sent again: it names an older seq.
  const served = await A.transport.query('releases:head', { library: f.library, itemKey: r1.itemKey }) as ServedHead;
  await rejects(A.transport.mutation('releases:withdraw', { library: f.library, itemKey: r1.itemKey, releaseId: r1.releaseId, seq: served.withdrawal!.seq, keyGeneration: 1, signature: served.withdrawal!.signature }), 'CONFLICT');
  // A device can't sign for another.
  await rejects(B.transport.mutation('releases:withdraw', { library: f.library, itemKey: r1.itemKey, releaseId: r1.releaseId, seq: served.seq, keyGeneration: 1, signature: served.withdrawal!.signature }), 'CONFLICT');

  // A publication prepared before the withdrawal names the head as it was then: it can't undo the withdrawal, and waits as a
  // candidate for an explicit choice. So does one prepared before a withdrawal that was then undone by a choice of the same tip.
  const beforeWithdrawal: PriorState = { releaseId: r1.releaseId, seq: 1, withdrawn: false };
  const queued = await publish(f, B, item, { prior: beforeWithdrawal, name: 'queued-before-withdrawal' });
  assert.equal(queued.state, 'candidate');
  head = await headOf(A, f, r1.itemKey);
  assert.deepEqual([head.withdrawn, head.current, head.candidates.map(c => c.releaseId)], [true, null, [queued.releaseId]], 'still withdrawn');
  await A.client.resolve(head, r1.releaseId, [queued.releaseId]);
  head = await headOf(B, f, r1.itemKey);
  assert.deepEqual([head.withdrawn, head.current?.releaseId, head.explained], [false, r1.releaseId, true], 'the explicit choice restored r1');
  const sameTipLater = await publish(f, B, item, { prior: beforeWithdrawal, name: 'still-queued' });
  assert.equal(sameTipLater.state, 'candidate', 'the same tip, re-chosen since, is not the state that publication saw');
  head = await headOf(A, f, r1.itemKey);
  await A.client.resolve(head, r1.releaseId, [sameTipLater.releaseId]);

  // Replacing a withdrawn release takes a publication made after seeing the withdrawal: it becomes current and lifts it.
  head = await headOf(A, f, r1.itemKey);
  await A.client.withdraw(head);
  const fresh = await seen(B, f, r1.itemKey);
  assert.equal(fresh.withdrawn, true);
  const r2 = await publish(f, B, item, { prior: fresh });
  assert.equal(r2.state, 'current');
  head = await headOf(A, f, r1.itemKey);
  assert.equal(head.current?.releaseId, r2.releaseId); assert.equal(head.withdrawn, false); assert.equal(head.explained, true);
  assert.equal(head.history[0], r1.releaseId);
});

test('concurrent publications are both kept, an explicit signed choice resolves them, stale choices are refused, and nothing is lost', async () => {
  const f = await fleet(), { A, B, w } = f, item = randomUUID();
  const r1 = await publish(f, A, item);
  // A and B both edit from r1 and publish at the same time.
  const atR1 = await seen(A, f, r1.itemKey);
  const [a2, b2] = await Promise.all([publish(f, A, item, { prior: atR1, name: 'desk-edit' }), publish(f, B, item, { prior: atR1, name: 'laptop-edit' })]);
  assert.deepEqual([a2.state, b2.state].sort(), ['candidate', 'current']);
  const [first, second] = a2.state === 'current' ? [a2, b2] : [b2, a2];
  // A third, from a stale prior, is kept too.
  const late = await publish(f, A, item, { prior: atR1, name: 'late-edit' });
  assert.equal(late.state, 'candidate');
  // Even one that names the current tip waits while others wait.
  const onTop = await publish(f, B, item, { prior: await seen(B, f, r1.itemKey), name: 'on-top' });
  assert.equal(onTop.state, 'candidate');

  let head = await headOf(B, f, first.itemKey);
  assert.equal(head.conflict, true);
  assert.equal(head.current?.releaseId, first.releaseId);
  assert.deepEqual(head.candidates.map(c => c.releaseId), [second.releaseId, late.releaseId, onTop.releaseId]);
  assert.deepEqual(head.candidates.map(c => c.revision?.name), [second.revision.name, 'late-edit', 'on-top'], 'B reads every candidate’s revision before downloading');
  // Every candidate's bytes are intact.
  for (const candidate of [...head.candidates, head.current!]) {
    const copy = await A.client.download(candidate);
    assert.equal(copy.revision.name, candidate.revision!.name);
  }

  // A choice made on an older view is refused; so is choosing something that isn't waiting, or setting aside the choice.
  await rejects(A.client.resolve({ ...head, seq: head.seq - 1 }, second.releaseId), 'CONFLICT');
  await rejects(A.client.resolve(head, r1.releaseId), 'NOT_FOUND');
  await rejects(A.client.resolve(head, second.releaseId, [second.releaseId]), 'INVALID_INPUT');
  await rejects(A.client.resolve(head, first.releaseId), 'CONFLICT');
  await A.client.resolve(head, second.releaseId, [late.releaseId]);
  head = await headOf(B, f, first.itemKey);
  assert.equal(head.current?.releaseId, second.releaseId);
  assert.deepEqual(head.candidates.map(c => c.releaseId), [onTop.releaseId], 'an undismissed candidate keeps waiting');
  assert.deepEqual(head.history, [first.releaseId, late.releaseId, r1.releaseId]);
  assert.equal(head.rollback, false);
  await A.client.resolve(head, second.releaseId, [onTop.releaseId]);
  head = await headOf(B, f, first.itemKey);
  assert.equal(head.conflict, false);
  // History keeps three superseded releases; older ones are deleted with their files.
  assert.deepEqual(head.history, [onTop.releaseId, first.releaseId, late.releaseId]);
  const before = await stored(w.t);
  const gone = await A.transport.query('releases:release', { releaseId: r1.releaseId });
  assert.equal(gone, null, 'r1 is being deleted');
  await rejects(B.client.download({ library: f.library, itemKey: r1.itemKey, releaseId: r1.releaseId }), 'NOT_FOUND');
  const swept = await sweep(w.t);
  assert.equal(swept.deleted, 1);
  const after = await stored(w.t);
  assert.equal(before.files.length - after.files.length, 1);
  const usage = await A.client.usage();
  assert.equal(usage.releases, 4); assert.equal(usage.storedBytes, after.files.reduce((s, x) => s + x.size, 0));

  // Waiting candidates are capped: the next publication is refused (and its upload abandoned) until a choice is made.
  head = await headOf(A, f, first.itemKey);
  const waiting = [];
  for (let i = 0; i < RELEASE_LIMITS.maxCandidates; i++) waiting.push(await publish(f, A, item, { prior: atR1, name: `w${i}` }));
  assert.ok(waiting.every(x => x.state === 'candidate'));
  await rejects(publish(f, A, item, { prior: atR1, name: 'one-too-many' }), 'CONFLICT');
  const full = await A.client.usage();
  assert.equal(full.uploads, 0); assert.equal(full.reservedBytes, 0);
});

test('uploads are checked before anything is published: layout, part sizes and digests, ownership, signatures, quota, abandonment and orphaned files', async () => {
  const f = await fleet({ bob: true }), { A, w } = f, C = f.C!, t = w.t;
  const itemKey = releaseItemKey(A.device.accountId!, f.libraryRef, randomUUID());
  const begin = (fields: Record<string, unknown>) => A.transport.mutation('releases:begin', { library: f.library, itemKey, releaseId: randomBytes(16).toString('hex'), keyGeneration: 1, ...fields });
  const two = [sha256Hex('a'), sha256Hex('b')];
  await rejects(begin({ size: 10, parts: [sha256Hex('a')], digest: sha256Hex('x') }), 'INVALID_INPUT');
  await rejects(begin({ size: 10, parts: two, digest: ciphertextDigest(10, two) }), 'INVALID_INPUT');
  await rejects(begin({ size: RELEASE_LIMITS.maxBytes + 1, parts: two, digest: ciphertextDigest(RELEASE_LIMITS.maxBytes + 1, two) }), 'INVALID_INPUT');
  await rejects(begin({ library: 'not-a-library', size: 1, parts: [sha256Hex('a')], digest: ciphertextDigest(1, [sha256Hex('a')]) }), 'INVALID_INPUT');

  const prepared = A.client.prepare({ library: f.library, itemKey });
  const ciphertext = seal(randomBytes(RELEASE_LIMITS.partBytes + 1000), prepared.contentKey, prepared.context);
  const manifest = manifestFor(A, prepared, ciphertext);
  const { uploadId } = await A.transport.mutation('releases:begin', { library: f.library, itemKey, releaseId: prepared.releaseId, keyGeneration: 1, size: manifest.size, parts: manifest.parts, digest: manifest.digest }) as { uploadId: string };
  await rejects(A.transport.mutation('releases:begin', { library: f.library, itemKey, releaseId: prepared.releaseId, keyGeneration: 1, size: manifest.size, parts: manifest.parts, digest: manifest.digest }), 'CONFLICT');
  const asA = await asToken(t, A.token);
  const put = (index: number, body: Uint8Array) => asA.fetch(`/releases/part?upload=${uploadId}&index=${index}`, { method: 'PUT', body: body as unknown as BodyInit });
  const first = ciphertext.subarray(0, RELEASE_LIMITS.partBytes), last = ciphertext.subarray(RELEASE_LIMITS.partBytes);
  const filesBefore = (await stored(t)).files.length;
  const flipped = new Uint8Array(first); flipped[100] ^= 1;
  for (const [index, body, status] of [[0, flipped, 400], [0, first.subarray(1), 400], [1, first, 400], [2, last, 400], [7, last, 400]] as const) {
    const response = await put(index, body);
    assert.equal(response.status, status, `part ${index}`);
  }
  assert.equal((await asA.fetch(`/releases/part?upload=${uploadId}&index=01`, { method: 'PUT', body: last as unknown as BodyInit })).status, 400);
  assert.equal((await stored(t)).files.length, filesBefore, 'nothing was stored for a refused part');

  const sign = (m: ReleaseManifest, signer: KeyPair = A.device.secrets.signing) => signWith(signer, releaseStatement('release.manifest', m));
  const publishWith = (m: ReleaseManifest, signature = sign(m), key = keyFor(A, m)) => A.transport.mutation('releases:publish', { uploadId, manifest: m, signature, key });
  assert.equal((await put(0, first)).status, 200);
  await rejects(publishWith(manifest), 'INVALID_INPUT');
  // Sent twice: the second copy replaces the first file.
  assert.equal((await put(1, last)).status, 200);
  assert.equal((await put(1, last)).status, 200);
  assert.equal((await stored(t)).files.length, filesBefore + 2);

  await rejects(publishWith(manifest, sign(manifest, C.device.secrets.signing)), 'INVALID_SIGNATURE');
  await rejects(publishWith(manifest, sign(manifest), keyFor(A, manifest, C.device.secrets.signing)), 'INVALID_SIGNATURE');
  for (const change of [{ size: manifest.size - 1 }, { digest: sha256Hex('other') }, { itemKey: sha256Hex('other item') }, { author: C.device.id! }, { keyGeneration: 2 }, { prior: prepared.releaseId }, { priorSeq: -1 }, { priorWithdrawn: true }, { prior: sha256Hex('x').slice(0, 32) }, { protocol: 2 }]) {
    const changed = { ...manifest, ...change };
    await rejects(publishWith(changed), 'INVALID_INPUT');
  }
  const published = await publishWith(manifest) as { state: string };
  assert.equal(published.state, 'current');
  await rejects(publishWith(manifest), 'NOT_FOUND');
  assert.equal((await put(0, first)).status, 404, 'a published upload takes no more parts');

  // Quota: reserved bytes count, so two publications can't overfill the allowance together.
  process.env.KILN_RELEASE_QUOTA_BYTES = String(manifest.size + 3 * MiB);
  try {
    const sized = (size: number) => begin({ size, parts: partSizes(size)!.map((_, i) => sha256Hex(`p${i}`)), digest: ciphertextDigest(size, partSizes(size)!.map((_, i) => sha256Hex(`p${i}`))) });
    const held = await sized(2 * MiB) as { uploadId: string };
    await rejects(sized(2 * MiB), 'LIMIT_REACHED');
    assert.deepEqual(await A.transport.mutation('releases:abandon', { uploadId: held.uploadId }), { ok: true });
    await sized(2 * MiB);
  } finally { delete process.env.KILN_RELEASE_QUOTA_BYTES; }
  // Uploads in progress are capped per account.
  const open: string[] = [];
  for (let i = (await A.client.usage()).uploads; i < RELEASE_LIMITS.maxOpenUploads; i++) open.push(((await begin({ size: 1, parts: [sha256Hex('z')], digest: ciphertextDigest(1, [sha256Hex('z')]) })) as { uploadId: string }).uploadId);
  await rejects(begin({ size: 1, parts: [sha256Hex('z')], digest: ciphertextDigest(1, [sha256Hex('z')]) }), 'LIMIT_REACHED');

  // An upload abandoned halfway (the desktop went away): after it expires the sweep deletes its part and frees the reservation.
  const halfway = A.client.prepare({ library: f.library, itemKey });
  const bytes = seal(randomBytes(RELEASE_LIMITS.partBytes + 10), halfway.contentKey, halfway.context), m2 = manifestFor(A, halfway, bytes);
  for (const id of open) await A.transport.mutation('releases:abandon', { uploadId: id });
  const begun = await A.transport.mutation('releases:begin', { library: f.library, itemKey, releaseId: halfway.releaseId, keyGeneration: 1, size: m2.size, parts: m2.parts, digest: m2.digest }) as { uploadId: string };
  assert.equal((await asA.fetch(`/releases/part?upload=${begun.uploadId}&index=0`, { method: 'PUT', body: bytes.subarray(0, RELEASE_LIMITS.partBytes) as unknown as BodyInit })).status, 200);
  const holding = await A.client.usage();
  assert.ok(holding.reservedBytes >= m2.size);
  const filesHalfway = (await stored(t)).files.length;
  assert.equal((await sweep(t)).expired, 0, 'not before it expires');
  await t.run(async ctx => { await ctx.db.patch(begun.uploadId as never, { expiresAt: Date.now() - 1 } as never); });
  assert.equal((await sweep(t)).expired >= 1, true);
  assert.equal((await stored(t)).files.length, filesHalfway - 1, 'its part is deleted');
  const freed = await A.client.usage();
  assert.equal(freed.reservedBytes, holding.reservedBytes - m2.size);
  await rejects(publishWith({ ...m2 }), 'NOT_FOUND');

  // A part file stored but never recorded (the route stopped in between) is deleted once it is an hour old; other files stay.
  const orphan = await t.run(ctx => ctx.storage.store(new Blob([new Uint8Array([1, 2, 3])], { type: RELEASE_PART_TYPE })));
  const unrelated = await t.run(ctx => ctx.storage.store(new Blob([new Uint8Array([4, 5, 6])], { type: 'image/png' })));
  await sweep(t);
  assert.ok((await stored(t)).files.some(x => x._id === orphan), 'not while it is fresh');
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * 60 * 60_000;
  try { await sweep(t); } finally { Date.now = realNow; }
  const files = (await stored(t)).files;
  assert.equal(files.some(x => x._id === orphan), false);
  assert.equal(files.some(x => x._id === unrelated), true);
  const parts = (await stored(t)).tables.releaseParts as { storageId: string }[];
  assert.ok(parts.every(p => files.some(x => x._id === p.storageId)), 'recorded parts are untouched');
  // The release above carried a placeholder wrapped key, so no machine can open it, but its stored bytes are intact.
  const download = await A.client.download({ library: f.library, itemKey, releaseId: prepared.releaseId }).catch(error => error);
  assert.equal(code(download), 'NO_KEY');
  const served: Buffer[] = [];
  for (const index of [0, 1]) {
    const response = await asA.fetch(`/releases/part?release=${prepared.releaseId}&index=${index}`);
    assert.equal(response.status, 200);
    served.push(Buffer.from(await response.arrayBuffer()));
  }
  assert.equal(Buffer.compare(Buffer.concat(served), Buffer.from(ciphertext)), 0);
});

test('the desktop accepts nothing the server can forge: substituted authors, swapped keys, altered parts, other items and rollbacks', async () => {
  const f = await fleet({ bob: true }), { A, B } = f, C = f.C!;
  const item = randomUUID();
  const r1 = await publish(f, A, item);
  const other = await publish(f, A, randomUUID(), { name: 'other' });
  const trust = { accountId: B.device.accountId!, pins: B.pins, removed: B.removed };
  const served = await B.transport.query('releases:head', { library: f.library, itemKey: r1.itemKey }) as ServedHead;
  const release = served.releases[0];
  assert.equal(verifyRelease(trust, release, { library: f.library, itemKey: r1.itemKey }).ok, true);

  // A manifest re-signed by a device B never verified (here Bob's), with the server listing that device's key as the author's.
  const forged = { ...release, authorSigningKey: C.device.secrets.signing.x, signature: signWith(C.device.secrets.signing, releaseStatement('release.manifest', release.manifest as ReleaseManifest)) };
  assert.deepEqual(verifyRelease(trust, forged, { library: f.library, itemKey: r1.itemKey }), { ok: false, reason: 'author not verified' });
  // The same manifest claiming another author ID.
  const renamed = { ...release, manifest: { ...release.manifest, author: C.device.id! } };
  assert.equal(verifyRelease(trust, renamed, { library: f.library, itemKey: r1.itemKey }).ok, false);
  // Served under another item, another library or another release ID.
  assert.equal(verifyRelease(trust, release, { library: f.library, itemKey: other.itemKey }).ok, false);
  assert.equal(verifyRelease(trust, release, { library: sha256Hex('another library') }).ok, false);
  assert.equal(verifyRelease(trust, { ...release, releaseId: other.releaseId }, { library: f.library }).ok, false);
  // Unknown fields are refused, not passed on.
  assert.equal(verifyRelease(trust, { ...release, url: 'https://example.com' }, { library: f.library }).ok, false);
  // A removed device's signature counts only for generations it held.
  const removedTrust = { accountId: trust.accountId, pins: [] as Pin[], removed: [{ signingKey: A.device.secrets.signing.x, keyGeneration: 1 }] };
  assert.equal(signerAccepted(removedTrust, A.device.id!, A.device.secrets.signing.x, 1), true);
  assert.equal(signerAccepted(removedTrust, A.device.id!, A.device.secrets.signing.x, 2), false);
  assert.equal(signerAccepted(trust, A.device.id!, C.device.secrets.signing.x, 1), false, 'a pinned ID with another key');

  // A wrapped key taken from another release: it doesn't open (bound to its release) and the download is refused.
  const otherServed = await B.transport.query('releases:release', { releaseId: other.releaseId }) as typeof release;
  B.transport.query = wrapQuery(B.transport, 'releases:release', value => value && (value as typeof release).releaseId === r1.releaseId ? { ...(value as typeof release), keys: otherServed.keys } : value);
  await rejects(B.client.download({ library: f.library, itemKey: r1.itemKey, releaseId: r1.releaseId }), 'NO_KEY');
  B.transport.query = Object.getPrototypeOf(B.transport).query.bind(B.transport);

  // A part altered in storage or on the way: refused, whatever the server says about it.
  B.tamper = async (request, response) => {
    if (request.method !== 'GET' || request.query.index !== '0') return response;
    const bytes = new Uint8Array(await response.arrayBuffer()); bytes[0] ^= 0xff;
    return new Response(bytes, { status: 200, headers: response.headers });
  };
  await rejects(B.client.download({ library: f.library, itemKey: r1.itemKey, releaseId: r1.releaseId }), 'UNVERIFIED');
  B.tamper = null;

  // Rollback. B saw r1 current at seq 1; A publishes r2 and B sees it; the server then serves the old state again.
  const first = verifyHead(trust, f.library, served, B.memory);
  assert.equal(first.rollback, false);
  const r2 = await publish(f, A, item, { prior: { releaseId: r1.releaseId, seq: 1, withdrawn: false } });
  const newer = await B.transport.query('releases:head', { library: f.library, itemKey: r1.itemKey }) as ServedHead;
  assert.equal(verifyHead(trust, f.library, newer, B.memory).current?.releaseId, r2.releaseId);
  const replay = verifyHead(trust, f.library, served, B.memory);
  assert.equal(replay.rollback, true); assert.equal(replay.current, null);
  // An old tip served with an invented higher seq: r1 was superseded, and no signed choice brought it back.
  const relabelled = verifyHead(trust, f.library, { ...served, seq: newer.seq + 5 }, B.memory);
  assert.equal(relabelled.rollback, true); assert.equal(relabelled.current, null);
  // A withdrawal that disappears.
  await A.client.withdraw(await headOf(A, f, r1.itemKey));
  const withdrawn = await B.transport.query('releases:head', { library: f.library, itemKey: r1.itemKey }) as ServedHead;
  assert.equal(verifyHead(trust, f.library, withdrawn, B.memory).withdrawn, true);
  const hidden = verifyHead(trust, f.library, { ...withdrawn, seq: withdrawn.seq + 1, withdrawn: false, withdrawal: null }, B.memory);
  assert.equal(hidden.rollback, true); assert.equal(hidden.current, null);
  // A forged withdrawal still blocks (it can only suppress, which a relay can do anyway), but is reported as unverified.
  const fake = verifyHead(trust, f.library, { ...withdrawn, seq: withdrawn.seq + 2, withdrawal: { ...withdrawn.withdrawal!, signature: withdrawn.withdrawal!.signature.replace(/^./, c => c === 'A' ? 'B' : 'A') } });
  assert.equal(fake.withdrawn, true); assert.equal(fake.withdrawalVerified, false); assert.equal(fake.current, null);
  // The real current state is accepted after all that.
  assert.equal(verifyHead(trust, f.library, withdrawn, B.memory).rollback, false);
  // Memory survives a restart of the desktop.
  const restored = MapHeadMemory.from(JSON.parse(JSON.stringify(B.memory)));
  assert.equal(verifyHead(trust, f.library, served, restored).rollback, true);
});
function wrapQuery(transport: TestTransport, name: string, change: (value: unknown) => unknown) {
  const original = transport.query.bind(transport);
  return async (called: string, args: Record<string, unknown>) => { const value = await original(called, args); return called === name ? change(value) : value; };
}

test('interop: a real 25 MiB bundle sealed by packages/cloud/bundles.ts round-trips through a release and opens as exactly the published revision', async () => {
  const bundles = await import(pathToFileURL(path.join(here, '..', 'packages', 'cloud', 'bundles.ts')).href);
  const { revisionHash } = await import(pathToFileURL(path.join(here, '..', 'packages', 'domain', 'content.ts')).href);
  const { renderedDigest } = await import(pathToFileURL(path.join(here, '..', 'packages', 'domain', 'portable.ts')).href);
  const f = await fleet(), { A, B } = f, item = randomUUID();
  const skill = '---\nname: careful-review\ndescription: Reviews changes with evidence.\n---\n\n# Procedure\nRead the diff, then the tests.\n';
  const authoring = { title: 'Careful review', description: 'Reviews changes with evidence.', tags: ['review'], collection: 'Personal', source: 'local-import:careful-review', licence: 'MIT', content: skill, files: { 'assets/model.bin': randomBytes(25 * MiB).toString('base64') } };
  const bundle = { format: 'kiln-cloud-bundle', version: 1, library: f.libraryRef, item, kind: 'skill', name: 'careful-review', hashVersion: 2, revision: revisionHash({ ...authoring, kind: 'skill' }, 2), rendered: renderedDigest(authoring.content, authoring.files), authoring };
  const itemKey = releaseItemKey(A.device.accountId!, f.libraryRef, item);
  const prepared = A.client.prepare({ library: f.library, itemKey });
  // The bundle is sealed with the release's own content key, for the release's context.
  const ciphertext: Uint8Array = bundles.sealBundle(bundle, prepared.contentKey, prepared.context);
  assert.ok(ciphertext.length > 25 * MiB && ciphertext.length < 25 * MiB + 64 * 1024);
  const revision: ReleaseRevision = { schemaVersion: 1, library: bundle.library, item, revision: bundle.revision, hashVersion: 2, rendered: bundle.rendered, name: bundle.name, title: authoring.title };
  assert.equal((await A.client.publish(prepared, { ciphertext, revision, prior: NO_PRIOR })).state, 'current');

  const head = await headOf(B, f, itemKey);
  assert.deepEqual(head.current?.revision, revision);
  const copy = await B.client.download(head.current!);
  const opened = bundles.expectBundle(bundles.openBundle(copy.ciphertext, copy.contentKey, copy.context), copy.revision);
  assert.equal(opened.revision, bundle.revision);
  assert.equal(opened.authoring.files['assets/model.bin'], authoring.files['assets/model.bin'], 'the 25 MiB attachment arrives byte for byte');
  // Sealed for this release only: the same ciphertext doesn't open as another release, item or generation, nor with the library key.
  for (const context of [{ ...copy.context, releaseId: randomBytes(16).toString('hex') }, { ...copy.context, itemKey: sha256Hex('other') }, { ...copy.context, keyGeneration: 2 }]) {
    assert.throws(() => bundles.openBundle(copy.ciphertext, copy.contentKey, context), (error: { code?: string }) => error.code === 'BUNDLE_DECRYPT_FAILED');
  }
  assert.throws(() => bundles.openBundle(copy.ciphertext, B.keys.get(1)!.key, copy.context), (error: { code?: string }) => error.code === 'BUNDLE_DECRYPT_FAILED');
});

test('a tip counts only when signed data explains it: no promoted candidate, unverified or replayed choice, or inconsistent state is offered', async () => {
  const f = await fleet(), { A, B } = f, item = randomUUID();
  const trust = { accountId: B.device.accountId!, pins: B.pins, removed: B.removed };
  const r1 = await publish(f, A, item);
  const atR1 = await seen(A, f, r1.itemKey);
  const current = await publish(f, A, item, { prior: atR1, name: 'current' });
  const waiting = await publish(f, B, item, { prior: atR1, name: 'waiting' });
  assert.deepEqual([current.state, waiting.state], ['current', 'candidate']);
  const real = await B.transport.query('releases:head', { library: f.library, itemKey: r1.itemKey }) as ServedHead;
  const memory = new MapHeadMemory();
  const accepted = verifyHead(trust, f.library, real, memory);
  assert.deepEqual([accepted.current?.releaseId, accepted.explained, accepted.rollback], [current.releaseId, true, false]);
  assert.deepEqual(memory.get(`${f.library}/${r1.itemKey}`)?.candidates, [waiting.releaseId], 'the waiting candidate is remembered');

  // The relay promotes the known candidate without a signed choice, at any seq: against memory it is a rollback; without memory
  // the seq doesn't match the candidate's own publication, so nothing is offered either.
  const promoted = (seq: number): ServedHead => ({ ...real, seq, tip: waiting.releaseId, candidates: [], history: [current.releaseId, ...real.history] });
  for (const seq of [real.seq, real.seq + 1, real.seq + 5]) {
    const head = verifyHead(trust, f.library, promoted(seq), MapHeadMemory.from(memory.toJSON()));
    assert.deepEqual([head.rollback, head.current], [true, null], `promoted at seq ${seq}, remembered`);
  }
  for (const seq of [real.seq + 1, real.seq + 5]) assert.deepEqual([verifyHead(trust, f.library, promoted(seq)).explained, verifyHead(trust, f.library, promoted(seq)).current], [false, null], `promoted at seq ${seq}, fresh device`);

  // A choice that fails verification (altered signature, or naming another release) explains nothing, and isn't remembered.
  await A.client.resolve(await headOf(A, f, r1.itemKey), waiting.releaseId, []);
  const chosen = await B.transport.query('releases:head', { library: f.library, itemKey: r1.itemKey }) as ServedHead;
  const flipped = chosen.resolution!.signature.replace(/^./, c => c === 'A' ? 'B' : 'A');
  const unsigned = verifyHead(trust, f.library, { ...chosen, resolution: { ...chosen.resolution!, signature: flipped } }, MapHeadMemory.from(memory.toJSON()));
  assert.deepEqual([unsigned.explained, unsigned.current, unsigned.problems.includes('resolution: not verified')], [false, null, true]);
  const fresh = MapHeadMemory.from(memory.toJSON());
  verifyHead(trust, f.library, { ...chosen, resolution: { ...chosen.resolution!, signature: flipped } }, fresh);
  assert.equal(fresh.get(`${f.library}/${r1.itemKey}`)?.seq, real.seq, 'an unexplained state is not remembered');
  const accepted2 = verifyHead(trust, f.library, chosen, memory);
  assert.deepEqual([accepted2.current?.releaseId, accepted2.explained], [waiting.releaseId, true], 'the real choice counts');

  // A later publication becomes current; the old choice, replayed with the chosen release as tip again, is a rollback.
  const r3 = await publish(f, A, item, { prior: await seen(A, f, r1.itemKey), name: 'later' });
  assert.equal(r3.state, 'current');
  const later = await B.transport.query('releases:head', { library: f.library, itemKey: r1.itemKey }) as ServedHead;
  assert.equal(verifyHead(trust, f.library, later, memory).current?.releaseId, r3.releaseId);
  const replayed = verifyHead(trust, f.library, { ...chosen, seq: later.seq + 1 }, memory);
  assert.deepEqual([replayed.rollback, replayed.current], [true, null], 'a replayed old choice');

  // Inconsistent states offer nothing: a withdrawal record on a head that isn't withdrawn; a resolution on a head with no tip.
  await A.client.withdraw(await headOf(A, f, r1.itemKey));
  const withdrawn = await B.transport.query('releases:head', { library: f.library, itemKey: r1.itemKey }) as ServedHead;
  assert.deepEqual([verifyHead(trust, f.library, { ...withdrawn, withdrawn: false }).explained, verifyHead(trust, f.library, { ...withdrawn, withdrawn: false }).current], [false, null]);
  assert.equal(verifyHead(trust, f.library, { ...chosen, tip: null, releases: [] }).explained, false);
  // A malformed memory entry is ignored rather than trusted.
  assert.equal(MapHeadMemory.from({ [`${f.library}/${r1.itemKey}`]: { seq: 'x' } }).get(`${f.library}/${r1.itemKey}`), undefined);
});
