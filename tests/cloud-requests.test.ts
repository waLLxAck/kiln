/**
 * Kiln Cloud remote requests (docs/KILN_CLOUD_REQUESTS.md) against the real Convex functions on convex-test: the desktop's
 * RequestClient (packages/cloud/requests.ts) on each machine talks to convex/requests.ts through the test transport
 * (tests/cloud-transport.ts), with real device sessions. Each machine has its own keys, pins and request ledger.
 *
 * Machines: Alice's desk A (sender), laptop B (target) and spare D, all trusted; Bob's C, another account.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPrivateKey, randomBytes, randomUUID, sign } from 'node:crypto';
import { convexTest } from 'convex-test';
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core';
import schema from '../convex/schema';
import { backend as configure, call, challenge, clerkToken, enroll, newDevice, person, revoke, type Backend, type TestDevice } from './cloud-fixture';
import { TestCloud, type TestTransport } from './cloud-transport';
import { newLibraryKey, signEnvelope, signStatement, unwrapLibraryKey, wrapLibraryKey, type KeyPair } from '../packages/cloud/crypto';
import { DEVICE_AUDIENCE, envelopeDigest, fromBase64Url, keyFingerprint, toBase64Url, utf8 } from '../packages/protocol/cloud';
import { skillLocations } from '../packages/cloud/schemas';
import {
  REQUEST_LIMITS, REQUEST_LOCATIONS, REQUEST_PROTOCOL, envelopeProblem, grantKeyInfo, grantProblem, locationScope, requestDigest, requestPayloadInfo, requestStatement,
  resultPayloadInfo, resultProblem, sealedDigest, type RequestEnvelope, type RequestPurpose, type RequestStatements, type ResultStatement, type Sealed,
} from '../packages/protocol/requests';
import {
  RequestClient, RequestError, RequestLedger, confirmationFor, receiptDigest, type IncomingRequest, type InstallOffer, type LedgerData, type ReceiverState,
  type RefreshOffer, type RefusedRequest, type ReleaseRef, type SenderView,
} from '../packages/cloud/requests';
import { dropLibraryRequests } from '../convex/lib/requestTables';
import type { Pin } from '../packages/cloud/trust';
import type { Id } from '../convex/_generated/dataModel';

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

const code = (error: unknown) => error instanceof RequestError ? error.code : (error as { data?: { code?: string } }).data?.code ?? (error instanceof Error ? error.message : String(error));
async function rejects(promise: Promise<unknown>, expected: string) {
  try { await promise; } catch (error) { assert.equal(code(error), expected, String((error as Error)?.message)); return; }
  assert.fail(`expected ${expected}`);
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const hex = (bytes: number) => randomBytes(bytes).toString('hex');

// ---------------------------------------------------------------------------------------------------------------------------
// Machines

type World = { t: Backend; cloud: TestCloud };
type Machine = {
  label: string; device: TestDevice; transport: TestTransport; pins: Pin[]; epoch: number;
  /** This machine's clock, relative to the real one (and so to the server's). */
  skew: number;
  saved: LedgerData | null; client: RequestClient;
  keys: Map<number, string>; keyGeneration: number;
  received: IncomingRequest[]; refused: RefusedRequest[]; states: ReceiverState[]; errors: RequestError[]; stop: (() => void) | null;
};
const pinOf = (device: TestDevice): Pin => ({ deviceId: device.id!, signingKey: device.secrets.signing.x, encryptionKey: device.secrets.encryption.x });
const keyIdOf = (device: TestDevice) => keyFingerprint(device.secrets.signing.x, device.secrets.encryption.x);

async function tokenFor(t: Backend, device: TestDevice) {
  const { challengeId, nonce } = await challenge(t, device);
  const signature = signStatement(device.secrets.signing, 'session.open', { challengeId, nonce, deviceId: device.id!, audience: DEVICE_AUDIENCE });
  return (await call.action<{ token: string }>(t, 'sessions:open', { challengeId, signature })).token;
}
/** A fresh client for `m` from its saved ledger, as the desktop makes one at start: a restart, when called again. */
function restart(m: Machine) {
  const d = m.device, owner = { accountId: d.accountId!, deviceId: d.id! };
  const ledger = m.saved ? RequestLedger.from(JSON.parse(JSON.stringify(m.saved)), owner) : RequestLedger.empty(owner);
  m.client = new RequestClient({
    transport: m.transport, ledger, renewMs: 60_000, now: () => Date.now() + m.skew,
    device: () => ({ accountId: d.accountId!, deviceId: d.id!, keyId: keyIdOf(d), signing: d.secrets.signing, encryption: d.secrets.encryption }),
    libraryEpoch: () => m.epoch, pins: () => m.pins,
    persist: async data => { m.saved = data; },
  });
  return m.client;
}
async function machine(w: World, device: TestDevice, label: string): Promise<Machine> {
  const token = await tokenFor(w.t, device);
  const transport = w.cloud.factory(`https://${label}.convex.cloud`) as TestTransport;
  transport.setAuth(async () => token, () => {});
  await transport.authenticate(false);
  const m: Machine = { label, device, transport, pins: [pinOf(device)], epoch: 1, skew: 0, saved: null, client: undefined as never, keys: new Map(), keyGeneration: 0, received: [], refused: [], states: [], errors: [], stop: null };
  restart(m);
  return m;
}
async function openKeys(w: World, m: Machine) {
  const me = await m.transport.query('devices:me', {}) as { keyGeneration: number; envelopes: { keyGeneration: number; enc: string; ciphertext: string; signature: string }[] };
  for (const envelope of me.envelopes) m.keys.set(envelope.keyGeneration, await unwrapLibraryKey(envelope, m.device.secrets.encryption, { accountId: m.device.accountId!, deviceId: m.device.id!, keyGeneration: envelope.keyGeneration }));
  m.keyGeneration = me.keyGeneration;
}
async function establish(w: World, m: Machine) {
  const key = newLibraryKey(), d = m.device;
  const envelope = await wrapLibraryKey(key, { accountId: d.accountId!, deviceId: d.id!, encryptionKey: d.secrets.encryption.x, keyGeneration: 1 });
  const signature = signEnvelope(d.secrets.signing, envelope, { accountId: d.accountId!, deviceId: d.id!, encryptionKey: d.secrets.encryption.x, keyGeneration: 1, by: d.id! });
  await m.transport.mutation('devices:establish', { keyGeneration: 1, ...envelope, signature });
  await openKeys(w, m);
}
/** `admitter` admits `target` after both compared fingerprints: each pins the other (packages/cloud/trust.ts). */
async function admit(w: World, admitter: Machine, target: Machine) {
  const a = admitter.device, d = target.device, g = admitter.keyGeneration, key = admitter.keys.get(g)!;
  const envelope = await wrapLibraryKey(key, { accountId: a.accountId!, deviceId: d.id!, encryptionKey: d.secrets.encryption.x, keyGeneration: g });
  const signature = signEnvelope(a.secrets.signing, envelope, { accountId: a.accountId!, deviceId: d.id!, encryptionKey: d.secrets.encryption.x, keyGeneration: g, by: a.id! });
  const admission = signStatement(a.secrets.signing, 'device.admit', { accountId: a.accountId!, deviceId: d.id!, signingKey: d.secrets.signing.x, encryptionKey: d.secrets.encryption.x, keyGeneration: g, envelope: envelopeDigest(envelope), by: a.id! });
  await admitter.transport.mutation('devices:admit', { deviceId: d.id, keyGeneration: g, ...envelope, signature, admission });
  admitter.pins.push(pinOf(d)); target.pins.push(pinOf(a));
  await openKeys(w, target);
}
async function fleet(options: { bob?: boolean } = {}) {
  configure();
  const t = convexTest(schema, modules()), w: World = { t, cloud: new TestCloud(t) };
  const a = newDevice(), b = newDevice(), d = newDevice();
  await enroll(t, a, 'alice');
  const A = await machine(w, a, 'desk');
  await establish(w, A);
  await enroll(t, b, 'alice');
  const B = await machine(w, b, 'laptop');
  await admit(w, A, B);
  await enroll(t, d, 'alice');
  const D = await machine(w, d, 'spare');
  await admit(w, A, D);
  let C: Machine | null = null;
  if (options.bob) {
    const c = newDevice();
    await enroll(t, c, 'bob');
    C = await machine(w, c, 'stranger');
    await establish(w, C);
  }
  return { w, t, A, B, C, D };
}
type Fleet = Awaited<ReturnType<typeof fleet>>;

/** Starts `m` receiving: what it shows is in `m.received`, what it refused in `m.refused`. */
function receive(m: Machine) {
  m.stop = m.client.startReceiving({
    onRequests: (requests, refused) => { m.received = requests; m.refused = refused; },
    onState: s => m.states.push(s), onError: e => m.errors.push(e),
  });
}
async function until(w: World, check: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 150; i++) { if (await check()) return; await w.cloud.settle(1); await sleep(5); }
  assert.fail(`timed out waiting for ${what}`);
}
async function receiving(f: Fleet, m: Machine) {
  receive(m);
  await until(f.w, () => m.client.lease !== null && m.states.at(-1)?.state === 'receiving', `${m.label} receiving`);
}
const release = (): ReleaseRef => ({ libraryId: hex(32), itemKey: hex(32), releaseId: hex(16), library: hex(16), item: randomUUID(), revision: hex(32), hashVersion: 2, rendered: hex(32) });
const install = (target: Machine, rel: ReleaseRef, location: InstallOffer['location'] = 'claude', expected: InstallOffer['expected'] = { kind: 'absent' }): InstallOffer =>
  ({ action: 'skill.install', target: pinOf(target.device), location, release: rel, expected, inventory: 3 });
const refresh = (target: Machine, inventory: number | null = 3): RefreshOffer => ({ action: 'inventory.refresh', target: pinOf(target.device), inventory });
async function viewOf(m: Machine, op: string): Promise<SenderView> {
  const view = (await m.client.outbox()).find(v => v.op === op);
  assert.ok(view, `no outbox entry for ${op}`);
  return view!;
}
async function ops(t: Backend) { return t.run(ctx => ctx.db.query('requestOps').collect()); }
async function opRow(t: Backend, op: string) { return (await ops(t)).find(r => r.op === op)!; }
const sweep = (t: Backend) => call.mutation(t, 'requestMaintenance:sweep', {});
/** Grants B gives A, receiving first. */
async function granted(f: Fleet, options: Partial<Parameters<RequestClient['issueGrant']>[0]> = {}) {
  await receiving(f, f.B);
  return f.B.client.issueGrant({ sender: pinOf(f.A.device), actions: ['inventory.refresh', 'skill.install'], ...options });
}
/** A sends B the offers; B shows them. */
async function sendAndShow(f: Fleet, offers: (InstallOffer | RefreshOffer)[]) {
  const batch = await f.A.client.prepare(offers);
  assert.deepEqual(batch.skipped, []);
  const sent = await f.A.client.send(batch);
  assert.ok(sent.every(s => s.accepted), JSON.stringify(sent));
  await until(f.w, () => batch.requests.every(r => f.B.received.some(x => x.op === r.op)), 'B shows the requests');
  return { batch, shown: batch.requests.map(r => f.B.received.find(x => x.op === r.op)!) };
}

// Signing and sealing as a misbehaving machine or server would, outside the client.
function signAs<P extends RequestPurpose>(signing: KeyPair, purpose: P, payload: RequestStatements[P]) {
  const key = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: signing.d, x: signing.x }, format: 'jwk' });
  return toBase64Url(new Uint8Array(sign(null, requestStatement(purpose, payload), key)));
}
const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
async function sealTo(recipient: string, info: Uint8Array, plaintext: Uint8Array): Promise<Sealed> {
  const sealed = await suite.seal({ recipientPublicKey: await suite.kem.deserializePublicKey(fromBase64Url(recipient)), info }, plaintext);
  return { enc: toBase64Url(new Uint8Array(sealed.enc)), ciphertext: toBase64Url(new Uint8Array(sealed.ct)) };
}
async function openWith(secret: KeyPair, info: Uint8Array, sealed: Sealed) {
  return new Uint8Array(await suite.open({ recipientKey: await suite.kem.deserializePrivateKey(fromBase64Url(secret.d)), enc: fromBase64Url(sealed.enc), info }, fromBase64Url(sealed.ciphertext)));
}
/** Makes `transport`'s answers to `name` pass through `change` first, as a server serving something else would. */
function rewrite(transport: TestTransport, name: string, change: (value: any) => any) {
  const query = transport.query.bind(transport), watch = transport.watch.bind(transport);
  transport.query = async (n, args) => { const value = await query(n, args); return n === name ? change(structuredClone(value)) : value; };
  transport.watch = (n, args, onValue, onError) => watch(n, args, value => onValue(n === name ? change(structuredClone(value)) : value), onError);
  return () => { transport.query = query; transport.watch = watch; };
}

// ---------------------------------------------------------------------------------------------------------------------------
// The protocol

test('the protocol names exactly the personal skill locations, refuses old protocols and unknown fields, and keeps each sealed context apart', async () => {
  assert.deepEqual([...REQUEST_LOCATIONS], [...skillLocations]);
  const f = await fleet();
  const grant = await granted(f);
  assert.equal(grantProblem(grant.grant), null);
  assert.notEqual(grantProblem({ ...grant.grant, protocol: REQUEST_PROTOCOL + 1 }), null);
  assert.notEqual(grantProblem({ ...grant.grant, protocol: 0 }), null);
  assert.equal(grantProblem({ ...grant.grant, actions: ['inventory.refresh'] }), null);
  assert.notEqual(grantProblem({ ...grant.grant, actions: ['inventory.refresh'], locations: [hex(32)] }), null, 'restrictions only for installs');
  assert.notEqual(grantProblem({ ...grant.grant, expiresAt: grant.grant.issuedAt + REQUEST_LIMITS.maxGrantMs + 1 }), null);
  const batch = await f.A.client.prepare([install(f.B, release()), refresh(f.B)]);
  const [ins, ref] = batch.requests;
  assert.equal(envelopeProblem(ins.envelope), null);
  assert.notEqual(envelopeProblem({ ...ins.envelope, protocol: 0 }), null);
  assert.notEqual(envelopeProblem({ ...ins.envelope, location: null }), null, 'an install names a location');
  assert.notEqual(envelopeProblem({ ...ref.envelope, location: ins.envelope.location }), null, 'a refresh names none');
  assert.notEqual(envelopeProblem({ ...ins.envelope, expiresAt: ins.envelope.issuedAt + REQUEST_LIMITS.maxTtlMs + 1 }), null);
  // The relay refuses an old protocol and any field it doesn't know, before anything is stored.
  const old = { ...ins.envelope, protocol: 0 };
  await rejects(f.A.transport.mutation('requests:send', { batch: ins.batch, ops: [{ envelope: old, signature: signAs(f.A.device.secrets.signing, 'request.envelope', old), sealed: ins.sealed }] }), 'INVALID_INPUT');
  await assert.rejects(f.A.transport.mutation('requests:send', { batch: ins.batch, ops: [{ envelope: { ...ins.envelope, command: 'rm -rf ~' }, signature: ins.signature, sealed: ins.sealed }] }));
  await assert.rejects(f.A.transport.mutation('requests:send', { batch: ins.batch, ops: [{ envelope: { ...ins.envelope, path: '/home' }, signature: ins.signature, sealed: ins.sealed }] }));
  await assert.rejects(f.A.transport.mutation('requests:send', { batch: ins.batch, ops: [{ envelope: ins.envelope, signature: ins.signature, sealed: { ...ins.sealed, note: 'x' } }] }));
  await assert.rejects(f.A.transport.mutation('requests:send', { batch: ins.batch, ops: [{ envelope: { ...ins.envelope, action: 'shell.run' }, signature: ins.signature, sealed: ins.sealed }] }));
  assert.equal((await ops(f.t)).length, 0);
  // The sealed details open only under their own request's context: not another request's, not a grant's or a result's.
  const plain = await openWith(f.B.device.secrets.encryption, requestPayloadInfo(ins.envelope), ins.sealed);
  assert.equal(JSON.parse(new TextDecoder().decode(plain)).action, 'skill.install');
  await assert.rejects(openWith(f.B.device.secrets.encryption, requestPayloadInfo(ref.envelope), ins.sealed));
  await assert.rejects(openWith(f.B.device.secrets.encryption, requestPayloadInfo({ ...ins.envelope, targetKeyId: keyIdOf(f.D.device) }), ins.sealed));
  await assert.rejects(openWith(f.B.device.secrets.encryption, grantKeyInfo({ ...grant.grant }), ins.sealed));
  const result: ResultStatement = { protocol: REQUEST_PROTOCOL, accountId: ins.envelope.accountId, libraryEpoch: 1, op: ins.op, request: requestDigest(ins.envelope), sender: ins.envelope.sender, target: ins.envelope.target, action: 'skill.install', outcome: 'installed', payload: hex(32), completedAt: Date.now() };
  assert.equal(resultProblem(result), null);
  assert.notEqual(resultProblem({ ...result, outcome: 'refreshed' }), null, 'an install is never "refreshed"');
  await assert.rejects(openWith(f.B.device.secrets.encryption, resultPayloadInfo(result), ins.sealed));
  f.B.stop?.();
});

test('end to end: a target grants, a sender proposes one exact revision and a refresh, the target confirms each, and only signed matching results show as verified', async () => {
  const f = await fleet(), { A, B } = f;
  const grant = await granted(f);
  assert.equal(grant.confirmed, true);
  const received = await A.client.receivedGrants();
  assert.equal(received.length, 1);
  assert.equal(received[0].grant.grantId, grant.grant.grantId);
  assert.equal(received[0].lease?.lease, B.client.lease?.lease);
  const rel = release();
  const { batch, shown: [ins, ref] } = await sendAndShow(f, [install(B, rel, 'claude', { kind: 'owned', rendered: hex(32) }), refresh(B, 3)]);
  assert.equal(ins.payload.action, 'skill.install');
  assert.deepEqual(ins.payload.action === 'skill.install' && ins.payload.release, rel);
  assert.equal(ins.payload.action === 'skill.install' && ins.payload.location, 'claude');
  assert.equal(ins.sender.deviceId, A.device.id);
  // Each request is its own: progress and cancellation per item.
  assert.deepEqual((await A.client.outbox()).filter(v => v.batch === batch.batch).map(v => v.status).sort(), ['sent', 'sent']);
  assert.equal((await B.client.acknowledge(ins)).state, 'received');
  assert.equal((await viewOf(A, ins.op)).status, 'received');
  assert.equal((await viewOf(A, ref.op)).status, 'sent');
  // The confirmation must name exactly this request's destination and revision.
  await rejects(B.client.claim(ins, { ...confirmationFor(ins, Date.now()), location: 'codex' }), 'CONFIRMATION');
  await rejects(B.client.claim(ins, { ...confirmationFor(ins, Date.now()), revision: hex(32) }), 'CONFIRMATION');
  await rejects(B.client.claim(ins, { ...confirmationFor(ref, Date.now()) }), 'CONFIRMATION');
  const claim = await B.client.claim(ins, confirmationFor(ins, Date.now()));
  assert.equal(claim.claimed, true);
  if (!claim.claimed) return;
  assert.equal((await viewOf(A, ins.op)).status, 'applying');
  await rejects(A.client.cancel(ins.op), 'CONFLICT');
  await rejects(B.client.claim(ins, confirmationFor(ins, Date.now())), 'CONFLICT');
  // An install can only be reported for exactly the requested revision.
  await rejects(B.client.answer(claim.request, { outcome: 'installed', revision: hex(32), rendered: rel.rendered, receipt: 'r-1' }), 'INVALID_INPUT');
  const done = await B.client.answer(claim.request, { outcome: 'installed', revision: rel.revision, rendered: rel.rendered, receipt: 'receipt-1' });
  assert.equal(done.accepted, true);
  const view = await viewOf(A, ins.op);
  assert.equal(view.status, 'verified');
  assert.equal(view.result?.success, true);
  assert.equal(view.result?.payload.action === 'skill.install' && view.result.payload.receipt, receiptDigest(ins.op, 'receipt-1'));
  assert.equal(view.result?.payload.action === 'skill.install' && view.result.payload.location, 'claude');
  // The refresh: the result must report a newer inventory than the one the request was based on.
  const refClaim = await B.client.claim(ref, confirmationFor(ref, Date.now()));
  assert.equal(refClaim.claimed, true);
  if (!refClaim.claimed) return;
  await rejects(B.client.answer(refClaim.request, { outcome: 'refreshed', generation: 3 }), 'INVALID_INPUT');
  await rejects(B.client.answer(refClaim.request, { outcome: 'installed', revision: rel.revision, rendered: rel.rendered, receipt: 'x' }), 'INVALID_INPUT');
  await B.client.answer(refClaim.request, { outcome: 'refreshed', generation: 4 });
  // Each participant can read the state; nobody else can (checked in the spoofing test).
  assert.deepEqual([(await A.client.status(ins.op)).role, (await A.client.status(ins.op)).state, (await B.client.status(ins.op)).role], ['sender', 'completed', 'target']);
  assert.equal((await B.client.status(ins.op)).result?.statement.outcome, 'installed');
  // Live, through the subscription.
  let live: SenderView[] = [];
  const stop = A.client.watchOutbox(views => { live = views; }, error => assert.fail(error.message));
  await until(f.w, () => live.find(v => v.op === ref.op)?.status === 'verified', 'the refresh verified, live');
  stop();
  // The same answer again (a lost acknowledgement) is accepted again and changes nothing.
  assert.equal((await B.client.submit(B.saved!.results[ins.op])).accepted, true);
  assert.equal((await opRow(f.t, ins.op)).state, 'completed');
  assert.equal((await opRow(f.t, ins.op)).outcome, 'installed');
  B.stop?.();
});

test('a batch succeeds item by item: offline targets, cancelled items and refusals never hold back the others', async () => {
  const f = await fleet(), { A, B, D } = f;
  await granted(f);
  // D grants A too, then goes offline before A sends.
  await receiving(f, D);
  await D.client.issueGrant({ sender: pinOf(A.device), actions: ['skill.install'] });
  const rel = release();
  const batch = await A.client.prepare([install(B, rel, 'claude'), install(B, rel, 'codex'), install(D, rel, 'claude'), refresh(D)]);
  assert.deepEqual(batch.skipped.map(s => s.reason), ['not-allowed'], 'D allowed installs only');
  assert.equal(batch.requests.length, 3);
  D.stop!();
  await until(f.w, async () => (await A.client.receivedGrants()).find(g => g.target.deviceId === D.device.id)?.lease === null, 'D offline');
  const sent = await A.client.send(batch);
  assert.deepEqual(sent.map(s => s.accepted ? 'sent' : s.refused), ['sent', 'sent', 'OFFLINE']);
  assert.equal(A.saved!.sent[batch.requests[2].op].refused, 'OFFLINE');
  // A fresh preview now skips D: not connected.
  assert.deepEqual((await A.client.prepare([install(D, rel)])).skipped.map(s => s.reason), ['offline']);
  await until(f.w, () => B.received.length === 2, 'B shows two');
  const [first, second] = batch.requests;
  assert.equal((await A.client.cancel(second.op)).state, 'cancelled');
  await until(f.w, () => B.received.length === 1, 'the cancelled one is gone from B');
  const shown = B.received[0];
  assert.equal(shown.op, first.op);
  const claim = await B.client.claim(shown, confirmationFor(shown, Date.now()));
  assert.equal(claim.claimed, true);
  if (claim.claimed) await B.client.answer(claim.request, { outcome: 'current', revision: rel.revision, rendered: rel.rendered, receipt: 'existing' });
  const views = await A.client.outbox();
  assert.equal(views.find(v => v.op === first.op)?.status, 'verified');
  assert.equal(views.find(v => v.op === second.op)?.status, 'cancelled');
  assert.equal(views.find(v => v.op === batch.requests[2].op), undefined, 'refused requests were never stored');
  // A cancelled request can't be claimed afterwards.
  const late = await B.transport.mutation('requests:claim', { op: second.op, request: requestDigest(second.envelope), lease: B.client.lease!.lease }) as { claimed: boolean; state: string };
  assert.deepEqual([late.claimed, late.state], [false, 'cancelled']);
  B.stop?.();
});

test('another account, a wrong target, a spoofed sender and non-participants get nothing; tampered requests and results are refused', async () => {
  const f = await fleet({ bob: true }), { A, B, C, D } = f;
  const grant = await granted(f);
  const rel = release();
  const { batch, shown: [shown] } = await sendAndShow(f, [install(B, rel)]);
  const r = batch.requests[0], e = r.envelope;
  // Bob's machine: every request, grant and state of Alice's reads as missing.
  for (const [name, args] of [['requests:status', { op: r.op }], ['requests:cancel', { op: r.op }], ['requests:receive', { op: r.op, request: requestDigest(e) }], ['requests:claim', { op: r.op, request: requestDigest(e), lease: e.lease }]] as const) {
    await rejects(name === 'requests:status' ? C!.transport.query(name, args) : C!.transport.mutation(name, args), 'NOT_FOUND');
  }
  assert.deepEqual(await C!.transport.query('requests:grants', {}), { issued: [], received: [] });
  assert.equal((await C!.transport.query('requests:outbox', {}) as { ops: unknown[] }).ops.length, 0);
  await rejects(C!.client.issueGrant({ sender: pinOf(A.device), actions: ['inventory.refresh'] }), 'NOT_ALLOWED');
  C!.pins.push(pinOf(A.device));
  await rejects(C!.client.issueGrant({ sender: pinOf(A.device), actions: ['inventory.refresh'] }), 'NOT_FOUND');
  // D, same account but not a participant: nothing either.
  await rejects(D.transport.query('requests:status', { op: r.op }), 'NOT_FOUND');
  await rejects(D.transport.mutation('requests:claim', { op: r.op, request: requestDigest(e), lease: e.lease }), 'NOT_FOUND');
  // The sender can't act as the target, nor the target as the sender.
  await rejects(A.transport.mutation('requests:claim', { op: r.op, request: requestDigest(e), lease: e.lease }), 'NOT_FOUND');
  await rejects(B.transport.mutation('requests:cancel', { op: r.op }), 'NOT_FOUND');
  // Forged sends: another account's target, a spoofed sender, another machine's signature, another grant generation.
  const forged = (change: Partial<RequestEnvelope>, signer: KeyPair = A.device.secrets.signing) => {
    const envelope = { ...e, op: hex(16), ...change };
    return { envelope, signature: signAs(signer, 'request.envelope', envelope), sealed: r.sealed };
  };
  const wrongTarget = forged({ target: C!.device.id!, targetKeyId: keyIdOf(C!.device) });
  assert.deepEqual((await A.transport.mutation('requests:send', { batch: e.batch, ops: [wrongTarget] }) as any).ops.map((o: any) => o.refused), ['TARGET']);
  const wrongKey = forged({ targetKeyId: keyIdOf(D.device) });
  assert.deepEqual((await A.transport.mutation('requests:send', { batch: e.batch, ops: [wrongKey] }) as any).ops.map((o: any) => o.refused), ['TARGET']);
  const otherGeneration = forged({ grantGeneration: grant.grant.generation + 1 });
  assert.deepEqual((await A.transport.mutation('requests:send', { batch: e.batch, ops: [otherGeneration] }) as any).ops.map((o: any) => o.refused), ['GRANT']);
  await rejects(A.transport.mutation('requests:send', { batch: e.batch, ops: [forged({ sender: D.device.id!, senderKeyId: keyIdOf(D.device) }, D.device.secrets.signing)] }), 'INVALID_INPUT');
  await rejects(A.transport.mutation('requests:send', { batch: e.batch, ops: [forged({}, D.device.secrets.signing)] }), 'INVALID_SIGNATURE');
  const fromD = forged({ sender: D.device.id!, senderKeyId: keyIdOf(D.device) }, D.device.secrets.signing);
  assert.deepEqual((await D.transport.mutation('requests:send', { batch: e.batch, ops: [fromD] }) as any).ops.map((o: any) => o.refused), ['GRANT'], 'the grant names one sender');
  // A target served tampered requests (by a misbehaving relay) refuses them, and never answers what it can't verify.
  const verdict = async (change: (row: any) => void) => {
    const undo = rewrite(B.transport, 'requests:inbox', value => { if (value.accepting) for (const row of value.requests) change(row); return value; });
    try { return (await B.client.inbox()).refused.map(x => [x.reason, x.answerable]); } finally { undo(); }
  };
  assert.deepEqual(await verdict(row => { row.envelope.location = hex(32); }), [['signature', false]]);
  assert.deepEqual(await verdict(row => { row.envelope.lease = hex(16); }), [['lease', false]]);
  assert.deepEqual(await verdict(row => { row.envelope.accountId = C!.device.accountId; }), [['not-for-me', false]]);
  assert.deepEqual(await verdict(row => { row.envelope.protocol = 0; }), [['malformed', false]]);
  const other = (await A.client.prepare([install(B, release())])).requests[0];
  assert.deepEqual(await verdict(row => { row.sealed = other.sealed; }), [['payload', true]]);
  // The same request ID with other signed contents (a replay or reuse) is never shown or answered.
  const reused = { ...e, expiresAt: e.expiresAt - 1 };
  assert.deepEqual(await verdict(row => { row.envelope = reused; row.signature = signAs(A.device.secrets.signing, 'request.envelope', reused); }), [['replay', false]]);
  B.pins = B.pins.filter(p => p.deviceId !== A.device.id);
  assert.deepEqual(await verdict(() => {}), [['unknown-sender', false]]);
  B.pins.push(pinOf(A.device));
  B.epoch = 2;
  assert.deepEqual(await verdict(() => {}), [['epoch', false]]);
  B.epoch = 1;
  assert.deepEqual((await B.client.inbox()).requests.map(x => x.op), [shown.op]);
  // Results tampered on the way to the sender never show as success.
  const claim = await B.client.claim(shown, confirmationFor(shown, Date.now()));
  assert.equal(claim.claimed, true);
  if (claim.claimed) await B.client.answer(claim.request, { outcome: 'installed', revision: rel.revision, rendered: rel.rendered, receipt: 'ok' });
  assert.equal((await viewOf(A, r.op)).status, 'verified');
  const sentView = async (change: (row: any) => void) => {
    const undo = rewrite(A.transport, 'requests:outbox', value => { for (const row of value.ops) if (row.op === r.op) change(row); return value; });
    try { return await viewOf(A, r.op); } finally { undo(); }
  };
  for (const change of [
    (row: any) => { row.result.statement.outcome = 'current'; row.outcome = 'current'; },
    (row: any) => { row.result.sealed = other.sealed; },
    (row: any) => { row.result.statement.request = hex(32); },
    (row: any) => { row.result.signature = signAs(D.device.secrets.signing, 'request.result', row.result.statement); },
    (row: any) => { row.envelope.location = hex(32); },
    (row: any) => { row.outcome = 'failed'; },
  ]) {
    const view = await sentView(change);
    assert.equal(view.status, 'unverified', view.problem ?? '');
    assert.equal(view.result, null);
  }
  B.stop?.();
});

test('a pinned target that signs a result for something else than was asked is never shown as success', async () => {
  const f = await fleet(), { A, B } = f;
  await granted(f);
  const rel = release();
  const { shown: [shown] } = await sendAndShow(f, [install(B, rel, 'claude')]);
  const claim = await B.client.claim(shown, confirmationFor(shown, Date.now()));
  assert.equal(claim.claimed, true);
  // B's keys, but its own result: another location and revision, sealed and signed correctly.
  const head = { accountId: A.device.accountId!, libraryEpoch: 1, op: shown.op, request: shown.request, sender: A.device.id!, target: B.device.id!, action: 'skill.install' as const, outcome: 'installed' as const };
  const details = { v: 1, action: 'skill.install', outcome: 'installed', reason: null, location: 'codex', revision: hex(32), rendered: rel.rendered, receipt: hex(32), inventory: null };
  const sealed = await sealTo(A.device.secrets.encryption.x, resultPayloadInfo(head), utf8(JSON.stringify(details)));
  const statement: ResultStatement = { protocol: REQUEST_PROTOCOL, ...head, payload: sealedDigest('result', sealed), completedAt: Date.now() };
  const answer = await B.transport.mutation('requests:complete', { op: shown.op, result: statement, signature: signAs(B.device.secrets.signing, 'request.result', statement), sealed }) as { accepted: boolean };
  assert.equal(answer.accepted, true, 'the relay can’t tell: it never sees the details');
  const view = await viewOf(A, shown.op);
  assert.equal(view.status, 'unverified');
  assert.equal(view.problem, 'result doesn’t match the request');
  // And a sender that lost its own record of the request never shows success, whatever the result says.
  A.saved = { ...A.saved!, sent: {} };
  restart(A);
  assert.equal((await viewOf(A, shown.op)).status, 'unverified');
  B.stop?.();
});

test('unclaimed requests can only be declined or skipped; success needs a claim', async () => {
  const f = await fleet(), { A, B } = f;
  await granted(f);
  const rel = release();
  const { shown: [one, two] } = await sendAndShow(f, [install(B, rel, 'claude'), install(B, rel, 'agents')]);
  await rejects(B.client.answer(one, { outcome: 'installed', revision: rel.revision, rendered: rel.rendered, receipt: 'x' }), 'INVALID_INPUT');
  // Forged directly: the relay refuses a success that was never claimed.
  const head = { accountId: A.device.accountId!, libraryEpoch: 1, op: one.op, request: one.request, sender: A.device.id!, target: B.device.id!, action: 'skill.install' as const, outcome: 'installed' as const };
  const sealed = await sealTo(A.device.secrets.encryption.x, resultPayloadInfo(head), utf8('{}'));
  const statement: ResultStatement = { protocol: REQUEST_PROTOCOL, ...head, payload: sealedDigest('result', sealed), completedAt: Date.now() };
  await rejects(B.transport.mutation('requests:complete', { op: one.op, result: statement, signature: signAs(B.device.secrets.signing, 'request.result', statement), sealed }), 'CONFLICT');
  await B.client.answer(one, { outcome: 'declined', reason: 'declined' });
  const view = await viewOf(A, one.op);
  assert.deepEqual([view.status, view.reason, view.retryable], ['declined', 'declined', false]);
  // A different answer to an answered request is refused.
  const otherStatement: ResultStatement = { ...statement, outcome: 'skipped' };
  const otherSealed = await sealTo(A.device.secrets.encryption.x, resultPayloadInfo({ ...head, outcome: 'skipped' }), utf8(JSON.stringify({ v: 1, action: 'skill.install', outcome: 'skipped', reason: 'changed', location: 'claude', revision: null, rendered: null, receipt: null, inventory: null })));
  const resigned = { ...otherStatement, payload: sealedDigest('result', otherSealed) };
  await rejects(B.transport.mutation('requests:complete', { op: one.op, result: resigned, signature: signAs(B.device.secrets.signing, 'request.result', resigned), sealed: otherSealed }), 'CONFLICT');
  await B.client.answer(two, { outcome: 'skipped', reason: 'changed' });
  assert.deepEqual([(await viewOf(A, two.op)).status, (await viewOf(A, two.op)).reason], ['skipped', 'changed']);
  B.stop?.();
});

test('restrictions: a grant can limit installs to some items and locations, and the relay checks them without learning either', async () => {
  const f = await fleet(), { A, B } = f;
  const allowed = release(), other = release();
  const grant = await granted(f, { actions: ['skill.install'], items: [{ libraryId: allowed.libraryId, itemKey: allowed.itemKey }], locations: ['claude'] });
  assert.equal(grant.grant.items?.length, 1);
  assert.equal(grant.grant.locations?.length, 1);
  const stored = JSON.stringify(await f.t.run(ctx => ctx.db.query('requestGrants').collect()));
  for (const secret of [allowed.libraryId, allowed.itemKey, '"claude"', grant.scopeKey]) assert.equal(stored.includes(secret), false, secret);
  const batch = await A.client.prepare([install(B, allowed, 'claude'), install(B, allowed, 'codex'), install(B, other, 'claude'), refresh(B)]);
  assert.deepEqual(batch.skipped.map(s => s.reason), ['scope', 'scope', 'not-allowed']);
  // A sender that computes a scope outside the grant (it holds the scope key) is refused by the relay.
  const r = batch.requests[0], [g] = await A.client.receivedGrants();
  const envelope = { ...r.envelope, op: hex(16), location: locationScope(g.scopeKey, { accountId: A.device.accountId!, grantId: g.grant.grantId, location: 'codex' }) };
  const answer = await A.transport.mutation('requests:send', { batch: r.batch, ops: [{ envelope, signature: signAs(A.device.secrets.signing, 'request.envelope', envelope), sealed: r.sealed }] }) as any;
  assert.deepEqual(answer.ops.map((o: any) => o.refused), ['SCOPE']);
  // Restrictions only for installs, never for a refresh-only grant.
  await rejects(B.client.issueGrant({ sender: pinOf(A.device), actions: ['inventory.refresh'], locations: ['claude'] }), 'INVALID_INPUT');
  B.stop?.();
});

test('revoking: during confirmation, on the server only, offline, and by replacing; a claimed request can still report', async () => {
  const f = await fleet(), { A, B } = f;
  let grant = await granted(f);
  const rel = release();
  let { shown: [shown] } = await sendAndShow(f, [install(B, rel)]);
  // While the dialog is open, the person revokes: nothing can be claimed, here or on the server.
  assert.deepEqual(await B.client.revokeGrant(grant.grant.grantId), { local: true, server: true });
  await rejects(B.client.claim(shown, confirmationFor(shown, Date.now())), 'NOT_ALLOWED');
  const view = await viewOf(A, shown.op);
  assert.deepEqual([view.status, view.reason], ['revoked', 'grant']);
  assert.deepEqual(await A.client.receivedGrants(), []);
  assert.deepEqual((await A.client.prepare([install(B, rel)])).skipped.map(s => s.reason), ['no-grant']);
  // Revoked on the server by another path, while this ledger still allows it: the online claim refuses it.
  grant = await B.client.issueGrant({ sender: pinOf(A.device), actions: ['skill.install'] });
  ({ shown: [shown] } = await sendAndShow(f, [install(B, rel)]));
  await B.transport.mutation('requests:revokeGrant', { grantId: grant.grant.grantId });
  assert.deepEqual(await B.client.claim(shown, confirmationFor(shown, Date.now())), { claimed: false, state: 'revoked', reason: 'grant' });
  // A new grant replaces the old at once; requests under the old end.
  const first = await B.client.issueGrant({ sender: pinOf(A.device), actions: ['skill.install'] });
  ({ shown: [shown] } = await sendAndShow(f, [install(B, rel)]));
  const second = await B.client.issueGrant({ sender: pinOf(A.device), actions: ['skill.install'] });
  assert.ok(second.grant.generation > first.grant.generation);
  assert.deepEqual([(await opRow(f.t, shown.op)).state, (await opRow(f.t, shown.op)).reason], ['revoked', 'replaced']);
  assert.notEqual(B.saved!.issued.find(g => g.grant.grantId === first.grant.grantId)?.revokedAt, null);
  // Claimed, then revoked: the result can still arrive and be verified.
  ({ shown: [shown] } = await sendAndShow(f, [install(B, rel)]));
  const claim = await B.client.claim(shown, confirmationFor(shown, Date.now()));
  assert.equal(claim.claimed, true);
  await B.client.revokeGrant(second.grant.grantId);
  if (claim.claimed) await B.client.answer(claim.request, { outcome: 'installed', revision: rel.revision, rendered: rel.rendered, receipt: 'r' });
  assert.equal((await viewOf(A, shown.op)).status, 'verified');
  // Offline: revoked here at once, told to the server when it can be.
  const third = await B.client.issueGrant({ sender: pinOf(A.device), actions: ['skill.install'] });
  B.stop!();
  await B.transport.setOnline(false);
  assert.deepEqual(await B.client.revokeGrant(third.grant.grantId), { local: true, server: false });
  assert.equal(B.client.issuedGrants().length, 0);
  await B.transport.setOnline(true);
  assert.equal(await B.client.syncRevocations(), 1);
  assert.deepEqual(await A.client.receivedGrants(), []);
});

test('reconnecting: a new connection ends everything sent to the old one, which is never shown, even if it arrives late', async () => {
  const f = await fleet(), { A, B } = f;
  await granted(f);
  const rel = release();
  const { shown: [old] } = await sendAndShow(f, [install(B, rel)]);
  const firstLease = B.client.lease!.lease;
  await B.transport.setOnline(false);
  assert.equal(B.client.lease, null);
  assert.deepEqual(B.received, []);
  await rejects(B.client.claim(old, confirmationFor(old, Date.now())), 'LEASE_CHANGED');
  // Sent while B is unreachable but its old lease hasn't lapsed: accepted, and never delivered.
  const late = await A.client.prepare([install(B, rel, 'codex')]);
  assert.deepEqual((await A.client.send(late)).map(s => s.accepted), [true]);
  await B.transport.setOnline(true);
  await until(f.w, () => B.client.lease !== null && B.client.lease.lease !== firstLease, 'a new lease');
  await until(f.w, () => B.states.at(-1)?.state === 'receiving', 'receiving again');
  assert.deepEqual(B.received, []);
  for (const op of [old.op, late.requests[0].op]) {
    const view = await viewOf(A, op);
    assert.deepEqual([view.status, view.reason, view.retryable], ['expired', 'reconnected', false]);
  }
  // Claiming under the old lease, or the new one, is refused by the relay too.
  for (const lease of [firstLease, B.client.lease!.lease]) {
    const answer = await B.transport.mutation('requests:claim', { op: old.op, request: old.request, lease }) as { claimed: boolean };
    assert.equal(answer.claimed, false);
  }
  // A request signed for the old lease is refused as offline; one prepared now arrives.
  const stale = { ...late.requests[0].envelope, op: hex(16) };
  const refused = await A.transport.mutation('requests:send', { batch: stale.batch, ops: [{ envelope: stale, signature: signAs(A.device.secrets.signing, 'request.envelope', stale), sealed: late.requests[0].sealed }] }) as any;
  assert.deepEqual(refused.ops.map((o: any) => o.refused), ['OFFLINE']);
  const again = await A.client.prepare([install(B, rel)]);
  assert.deepEqual((await A.client.send(again)).map(s => s.accepted), [true]);
  await until(f.w, () => B.received.length === 1, 'the fresh request');
  // A lease ID is never reused: not the open one, nor one requests were addressed to.
  await rejects(B.transport.mutation('requests:openLease', { lease: firstLease }), 'CONFLICT');
  await rejects(B.transport.mutation('requests:openLease', { lease: B.client.lease!.lease }), 'CONFLICT');
  B.stop?.();
});

test('replays and reused IDs: the same send, grant, claim or answer again changes nothing; a different one under the same ID is refused', async () => {
  const f = await fleet(), { A, B } = f;
  const grant = await granted(f);
  const rel = release();
  const batch = await A.client.prepare([install(B, rel)]);
  const first = await A.client.send(batch), again = await A.client.send(batch);
  assert.deepEqual(first, again);
  assert.equal((await ops(f.t)).length, 1);
  const r = batch.requests[0];
  const reused = { ...r.envelope, location: r.envelope.location, expiresAt: r.envelope.expiresAt - 5 };
  const answer = await A.transport.mutation('requests:send', { batch: r.batch, ops: [{ envelope: reused, signature: signAs(A.device.secrets.signing, 'request.envelope', reused), sealed: r.sealed }] }) as any;
  assert.deepEqual(answer.ops.map((o: any) => o.refused), ['DUPLICATE']);
  await rejects(A.transport.mutation('requests:send', { batch: r.batch, ops: [{ envelope: r.envelope, signature: r.signature, sealed: r.sealed }, { envelope: r.envelope, signature: r.signature, sealed: r.sealed }] }), 'INVALID_INPUT');
  // The same grant again is accepted; another under its ID is refused.
  const sealed = (await f.t.run(ctx => ctx.db.query('requestGrants').collect()))[0].sealed;
  assert.equal((await B.transport.mutation('requests:issueGrant', { grant: grant.grant, signature: grant.signature, sealed }) as any).status, 'active');
  const changed = { ...grant.grant, expiresAt: grant.grant.expiresAt - 1 };
  await rejects(B.transport.mutation('requests:issueGrant', { grant: changed, signature: signAs(B.device.secrets.signing, 'request.grant', changed), sealed }), 'CONFLICT');
  B.stop?.();
});

test('lost answers: a send, a claim and an answer lost on the way are recovered without sending, claiming or applying twice', async () => {
  const f = await fleet(), { A, B, w } = f;
  await granted(f);
  const rel = release();
  let lost = 0;
  const loseOnce = (name: string) => { lost = 0; w.cloud.lose = n => n === name && lost++ === 0; };
  loseOnce('requests:send');
  const batch = await A.client.prepare([install(B, rel, 'claude'), install(B, rel, 'codex'), install(B, rel, 'agents')]);
  assert.deepEqual((await A.client.send(batch)).map(s => s.accepted), [true, true, true]);
  w.cloud.lose = null;
  assert.equal(lost, 2, 'the first answer was lost, the retry answered');
  assert.equal((await ops(f.t)).length, 3, 'sent once');
  await until(w, () => B.received.length === 3, 'all shown');
  const [one, two, three] = batch.requests.map(r => B.received.find(x => x.op === r.op)!);
  const claims = () => w.cloud.calls.filter(c => c.name === 'requests:claim').length;
  loseOnce('requests:claim');
  const claim = await B.client.claim(one, confirmationFor(one, Date.now()));
  w.cloud.lose = null;
  assert.equal(claim.claimed, true);
  assert.equal(claims(), 2, 'the lost claim was asked again, and answered as the same claim');
  // The answer reaches the relay but its acknowledgement is lost: kept, sent again later, never re-signed.
  loseOnce('requests:complete');
  if (claim.claimed) await rejects(B.client.answer(claim.request, { outcome: 'installed', revision: rel.revision, rendered: rel.rendered, receipt: 'one' }), 'UNAVAILABLE');
  w.cloud.lose = null;
  const kept = B.saved!.results[one.op];
  assert.equal(kept.acknowledged, false);
  assert.equal((await viewOf(A, one.op)).status, 'verified');
  // The answer never reaches the relay (a crash, a dropped connection).
  const claim2 = await B.client.claim(two, confirmationFor(two, Date.now()));
  w.cloud.gate = async name => { if (name === 'requests:complete') throw new Error('fetch failed: network unreachable'); };
  if (claim2.claimed) await rejects(B.client.answer(claim2.request, { outcome: 'installed', revision: rel.revision, rendered: rel.rendered, receipt: 'two' }), 'UNAVAILABLE');
  w.cloud.gate = null;
  assert.equal((await viewOf(A, two.op)).status, 'applying');
  // Claimed, then the machine stops before anything was answered.
  const claim3 = await B.client.claim(three, confirmationFor(three, Date.now()));
  assert.equal(claim3.claimed, true);
  const before = claims();
  // Restart from the saved ledger: kept answers go again unchanged; the unanswered claim is handed back to decide from the journal.
  B.stop!();
  restart(B);
  const reconciled = await B.client.reconcile();
  assert.deepEqual(reconciled.resubmitted.sort(), [one.op, two.op].sort());
  assert.deepEqual(reconciled.needsAnswer.map(r => r.op), [three.op]);
  assert.deepEqual(reconciled.unverifiable, []);
  assert.equal(B.saved!.results[one.op].signature, kept.signature, 'the same signed answer');
  assert.equal(claims(), before, 'nothing claimed again');
  await B.client.answer(reconciled.needsAnswer[0], { outcome: 'failed', reason: 'interrupted' });
  const views = await A.client.outbox();
  assert.deepEqual([one.op, two.op, three.op].map(op => views.find(v => v.op === op)?.status), ['verified', 'verified', 'failed']);
  assert.equal(views.find(v => v.op === three.op)?.reason, 'interrupted');
  assert.equal(views.find(v => v.op === three.op)?.retryable, true);
  assert.deepEqual((await B.client.reconcile()), { resubmitted: [], needsAnswer: [], unverifiable: [] });
});

test('a lapse or a pause stops sending, receiving and claiming; work queued before access resumed never runs afterwards', async () => {
  const f = await fleet(), { A, B, w, t } = f;
  const grant = await granted(f);
  const rel = release();
  const { shown: [queued, other] } = await sendAndShow(f, [install(B, rel, 'claude'), install(B, rel, 'codex')]);
  await call.mutation(t, 'operations:pause', { switch: 'commands' });
  await rejects(A.client.send(await A.client.prepare([install(B, rel, 'agents')])), 'PAUSED');
  await until(w, () => B.states.some(s => s.state === 'blocked' && s.reason === 'PAUSED'), 'B blocked');
  assert.deepEqual(B.received, []);
  await rejects(B.client.claim(queued, confirmationFor(queued, Date.now())), 'PAUSED');
  // Cancelling and revoking never depend on billing or the switch.
  assert.equal((await A.client.cancel(other.op)).state, 'cancelled');
  await sleep(5);
  await call.mutation(t, 'operations:resume', { switch: 'commands' });
  await until(w, () => B.states.at(-1)?.state === 'receiving', 'B receiving again');
  assert.deepEqual(B.received, [], 'requests queued before the resume are not shown');
  await rejects(B.client.claim(queued, confirmationFor(queued, Date.now())), 'EXPIRED');
  // Paid access lapses: nothing is sent, granted or claimed; revoking still works.
  const free = process.env.KILN_BILLING_FREE_DEVELOPMENT;
  delete process.env.KILN_BILLING_FREE_DEVELOPMENT;
  try {
    await rejects(A.client.send(await A.client.prepare([install(B, rel, 'agents')])), 'PAYMENT_REQUIRED');
    await rejects(B.client.issueGrant({ sender: pinOf(A.device), actions: ['inventory.refresh'] }), 'PAYMENT_REQUIRED');
    await until(w, () => B.states.some(s => s.state === 'blocked' && s.reason === 'PAYMENT_REQUIRED'), 'B blocked by billing');
    assert.deepEqual(await B.client.revokeGrant(grant.grant.grantId), { local: true, server: true });
  } finally { process.env.KILN_BILLING_FREE_DEVELOPMENT = free; }
  B.stop?.();
});

test('removing a machine ends everything it sent or was sent, deletes its grants, and refuses its calls', async () => {
  const f = await fleet(), { A, B, D, t } = f;
  await granted(f);
  await receiving(f, D);
  await D.client.issueGrant({ sender: pinOf(A.device), actions: ['inventory.refresh'] });
  const rel = release();
  const { shown: [waiting, toClaim] } = await sendAndShow(f, [install(B, rel, 'claude'), install(B, rel, 'codex')]);
  const claim = await B.client.claim(toClaim, confirmationFor(toClaim, Date.now()));
  assert.equal(claim.claimed, true);
  await revoke(t, 'alice', A.device.id!);
  for (const op of [waiting.op, toClaim.op]) assert.deepEqual([(await opRow(t, op)).state, (await opRow(t, op)).reason], ['revoked', 'removed']);
  const grants = await t.run(ctx => ctx.db.query('requestGrants').collect());
  assert.deepEqual(grants.filter(g => g.sender === A.device.id || g.target === A.device.id), []);
  await rejects(A.client.outbox(), 'DEVICE_REVOKED');
  await rejects(A.transport.query('requests:grants', {}), 'DEVICE_REVOKED');
  // The claimed request's answer is no longer taken; the target keeps its receipt locally.
  if (claim.claimed) assert.deepEqual((await B.client.answer(claim.request, { outcome: 'installed', revision: rel.revision, rendered: rel.rendered, receipt: 'r' })), { op: toClaim.op, accepted: false, state: 'revoked', reason: 'removed' });
  await until(f.w, () => B.received.length === 0, 'B shows nothing');
  // Removing a target: its lease goes, and so does every grant it issued.
  await revoke(t, 'alice', D.device.id!);
  assert.equal((await t.run(ctx => ctx.db.query('requestLeases').collect())).some(l => l.deviceId === D.device.id), false);
  assert.equal((await t.run(ctx => ctx.db.query('requestGrants').collect())).length, 0);
  B.stop?.(); D.stop?.();
});

test('expiry: requests, claims, leases and grants end on time by the server’s clock, and ended records are purged', async () => {
  const f = await fleet(), { A, B, t } = f;
  const grant = await granted(f);
  const rel = release();
  const { shown: [a1, a2, a3] } = await sendAndShow(f, [install(B, rel, 'claude'), install(B, rel, 'codex'), install(B, rel, 'agents')]);
  // This machine's clock says the request expired: refused here, nothing asked of the server.
  B.skew = REQUEST_LIMITS.maxTtlMs + 60_000;
  await rejects(B.client.claim(a1, confirmationFor(a1, Date.now())), 'EXPIRED');
  B.skew = 0;
  const patchOp = (op: string, change: Record<string, number>) => t.run(async ctx => { const row = (await ctx.db.query('requestOps').collect()).find(r => r.op === op)!; await ctx.db.patch(row._id, change); });
  // The server's clock says so: refused there.
  await patchOp(a1.op, { expiresAt: Date.now() - 1, deadline: Date.now() - 1 });
  assert.deepEqual(await B.client.claim(a1, confirmationFor(a1, Date.now())), { claimed: false, state: 'expired', reason: 'expired' });
  // Claimed without a result by its deadline, and waiting past its expiry: the sweep ends both.
  assert.equal((await B.client.claim(a2, confirmationFor(a2, Date.now()))).claimed, true);
  await patchOp(a2.op, { deadline: Date.now() - 1 });
  await patchOp(a3.op, { deadline: Date.now() - 1 });
  await sweep(t);
  assert.deepEqual([(await opRow(t, a2.op)).state, (await opRow(t, a2.op)).reason], ['expired', 'unanswered']);
  assert.deepEqual([(await opRow(t, a3.op)).state, (await opRow(t, a3.op)).reason], ['expired', 'expired']);
  // A grant past its expiry stops at once, before any sweep: not shown, not claimable, not usable for sending.
  const { shown: [a4, a4b] } = await sendAndShow(f, [refresh(B), install(B, rel, 'claude')]);
  await t.run(async ctx => { for (const g of await ctx.db.query('requestGrants').collect()) await ctx.db.patch(g._id, { expiresAt: Date.now() - 1 }); });
  assert.deepEqual((await B.client.inbox()).requests, []);
  assert.deepEqual(await B.client.claim(a4b, confirmationFor(a4b, Date.now())), { claimed: false, state: 'revoked', reason: 'grant' });
  assert.deepEqual(await A.client.receivedGrants(), []);
  const forged = { ...a4.envelope, op: hex(16) };
  const late = await A.transport.mutation('requests:send', { batch: forged.batch, ops: [{ envelope: forged, signature: signAs(A.device.secrets.signing, 'request.envelope', forged), sealed: (await ops(t)).find(r => r.op === a4.op)!.sealed }] }) as any;
  assert.deepEqual(late.ops.map((o: any) => o.refused), ['GRANT']);
  // The sweep makes it visible and ends what still waits.
  await sweep(t);
  assert.equal((await t.run(ctx => ctx.db.query('requestGrants').collect()))[0].status, 'expired');
  assert.deepEqual([(await opRow(t, a4.op)).state, (await opRow(t, a4.op)).reason], ['revoked', 'grant']);
  // By this machine's clock the grant expired too: refused here.
  B.skew = REQUEST_LIMITS.defaultGrantMs + 60_000;
  await rejects(B.client.claim(a4, confirmationFor(a4, Date.now())), 'NOT_ALLOWED');
  B.skew = 0;
  // The machine vanishes without closing its lease: nobody renews it, it lapses, and what waits for it ends.
  await B.client.issueGrant({ sender: pinOf(A.device), actions: ['inventory.refresh'] });
  const { shown: [a5] } = await sendAndShow(f, [refresh(B)]);
  await B.transport.setOnline(false);
  assert.equal((await t.run(ctx => ctx.db.query('requestLeases').collect())).length, 1);
  await t.run(async ctx => { for (const l of await ctx.db.query('requestLeases').collect()) await ctx.db.patch(l._id, { expiresAt: Date.now() - 1 }); });
  await sweep(t);
  assert.equal((await t.run(ctx => ctx.db.query('requestLeases').collect())).length, 0);
  assert.deepEqual([(await opRow(t, a5.op)).state, (await opRow(t, a5.op)).reason], ['expired', 'offline']);
  // Ended records and grants no longer active are deleted after `keepMs`.
  await t.run(async ctx => {
    for (const row of await ctx.db.query('requestOps').collect()) await ctx.db.patch(row._id, { purgeAt: Date.now() - 1 });
    for (const g of await ctx.db.query('requestGrants').collect()) if (g.status !== 'active') await ctx.db.patch(g._id, { changedAt: Date.now() - REQUEST_LIMITS.keepMs - 1 });
  });
  await sweep(t);
  assert.equal((await ops(t)).length, 0);
  assert.deepEqual((await t.run(ctx => ctx.db.query('requestGrants').collect())).map(g => g.status), ['active']);
  void grant;
});

test('a fresh library ends every grant and request of the old one; deleting the account deletes every request record', async () => {
  const f = await fleet({ bob: true }), { A, B, C, t } = f;
  await granted(f);
  const rel = release();
  const { shown: [waiting, toClaim] } = await sendAndShow(f, [install(B, rel, 'claude'), install(B, rel, 'codex')]);
  const claim = await B.client.claim(toClaim, confirmationFor(toClaim, Date.now()));
  assert.equal(claim.claimed, true);
  const stale = await A.client.prepare([install(B, rel, 'agents')]);
  // What recovery.ts `reset` does for requests, after moving the library epoch.
  const accountId = A.device.accountId as Id<'accounts'>;
  await t.run(async ctx => { await ctx.db.patch(accountId, { libraryFrom: 2 }); await dropLibraryRequests(ctx, accountId); });
  for (const op of [waiting.op, toClaim.op]) assert.deepEqual([(await opRow(t, op)).state, (await opRow(t, op)).reason], ['revoked', 'reset']);
  assert.equal((await t.run(ctx => ctx.db.query('requestGrants').collect())).length, 0);
  assert.deepEqual((await A.client.send(stale)).map(s => s.accepted ? s.state : s.refused), ['STALE']);
  // A machine that hasn't caught up with the new library can't grant for the old one; once it has, it can.
  await rejects(B.client.issueGrant({ sender: pinOf(A.device), actions: ['inventory.refresh'] }), 'CONFLICT');
  A.epoch = 2; B.epoch = 2;
  const fresh = await B.client.issueGrant({ sender: pinOf(A.device), actions: ['inventory.refresh'] });
  assert.equal(fresh.grant.libraryEpoch, 2);
  // Bob's machine grants Bob's nothing; then Alice deletes her account: none of her request records remain, Bob's do.
  await receiving(f, C!);
  const started = await call.action<{ state: string }>(person(t, 'alice'), 'lifecycle:deleteAccount', { sessionToken: clerkToken('alice'), confirm: 'DELETE' });
  assert.equal(started.state, 'running');
  B.stop?.(); C!.stop = null;
  await t.finishAllScheduledFunctions(() => {});
  const left = await t.run(async ctx => ({ ops: await ctx.db.query('requestOps').collect(), grants: await ctx.db.query('requestGrants').collect(), leases: await ctx.db.query('requestLeases').collect() }));
  assert.deepEqual(left.ops.filter(r => r.accountId === accountId), []);
  assert.deepEqual(left.grants.filter(r => r.accountId === accountId), []);
  assert.deepEqual(left.leases.map(l => l.deviceId), [C!.device.id], 'only the other account’s lease remains');
});

test('switching remote requests off on the target refuses everything at once, even offline, and ends what is waiting', async () => {
  const f = await fleet(), { A, B, w } = f;
  await granted(f);
  const rel = release();
  const { shown: [shown] } = await sendAndShow(f, [install(B, rel)]);
  await B.client.setDisabled(true);
  assert.equal(B.client.lease, null);
  await until(w, () => B.states.at(-1)?.state === 'disabled', 'disabled');
  assert.deepEqual([(await opRow(f.t, shown.op)).state, (await opRow(f.t, shown.op)).reason], ['expired', 'offline']);
  await rejects(B.client.claim(shown, confirmationFor(shown, Date.now())), 'LEASE_CHANGED');
  await rejects(B.client.openLease(), 'DISABLED');
  assert.deepEqual((await A.client.prepare([install(B, rel)])).skipped.map(s => s.reason), ['offline']);
  // Offline, the switch still takes effect and is kept.
  await B.transport.setOnline(false);
  await B.client.setDisabled(false);
  await B.client.setDisabled(true);
  assert.equal(B.saved!.disabled, true);
  await B.transport.setOnline(true);
  await until(w, () => B.states.at(-1)?.state === 'disabled', 'still disabled after reconnecting');
  assert.equal(B.client.lease, null);
  await B.client.setDisabled(false);
  await until(w, () => B.client.lease !== null && B.states.at(-1)?.state === 'receiving', 'receiving again');
  const again = await sendAndShow(f, [install(B, rel)]);
  assert.equal(again.shown.length, 1);
  B.stop?.();
});

test('the ledger belongs to one account and machine; malformed entries are dropped; another account stops the client', async () => {
  const f = await fleet(), { A, B } = f;
  const grant = await granted(f);
  const data = B.saved!;
  const owner = { accountId: B.device.accountId!, deviceId: B.device.id! };
  assert.equal(RequestLedger.from(data, owner).issued.length, 1);
  assert.equal(RequestLedger.from(data, { ...owner, deviceId: A.device.id! }).issued.length, 0, 'another machine’s ledger is not used');
  assert.equal(RequestLedger.from({ ...data, version: 2 }, owner).issued.length, 0);
  assert.equal(RequestLedger.from('{', owner).issued.length, 0);
  const broken = JSON.parse(JSON.stringify(data)) as LedgerData;
  broken.issued.push({ ...broken.issued[0], scopeKey: 'short' });
  (broken.seen as Record<string, unknown>)['not-an-id'] = { request: hex(32), grantId: hex(16), expiresAt: 1, state: 'shown', claimedAt: null };
  (broken.seen as Record<string, unknown>)[hex(16)] = { request: 'x', grantId: hex(16), expiresAt: 1, state: 'shown', claimedAt: null };
  const loaded = RequestLedger.from(broken, owner).toJSON();
  assert.equal(loaded.issued.length, 1);
  assert.deepEqual(Object.keys(loaded.seen), []);
  // A ledger whose grant was dropped refuses requests under it.
  const { shown: [shown] } = await sendAndShow(f, [refresh(B)]);
  B.saved = { ...B.saved!, issued: [] };
  B.stop!();
  restart(B);
  await receiving(f, B);
  const { batch } = { batch: await A.client.prepare([refresh(B)]) };
  await A.client.send(batch);
  await until(f.w, () => B.refused.some(r => r.op === batch.requests[0].op), 'refused locally');
  const refused = B.refused.find(r => r.op === batch.requests[0].op)!;
  assert.deepEqual([refused.reason, refused.answerable], ['no-grant', true]);
  await B.client.refuse(refused);
  const view = await viewOf(A, refused.op);
  assert.deepEqual([view.status, view.reason], ['declined', 'not-allowed']);
  void shown; void grant;
  // A client bound to one account refuses to work for another.
  const other = { ...owner, accountId: 'x'.repeat(20) };
  assert.throws(() => new RequestClient({ transport: B.transport, ledger: RequestLedger.empty(other), persist: async () => {}, libraryEpoch: () => 1, pins: () => [], device: () => ({ accountId: owner.accountId, deviceId: owner.deviceId, keyId: keyIdOf(B.device), signing: B.device.secrets.signing, encryption: B.device.secrets.encryption }) }), (e: unknown) => code(e) === 'ACCOUNT_CHANGED');
  let account = owner.accountId;
  const client = new RequestClient({ transport: B.transport, ledger: RequestLedger.empty(owner), persist: async () => {}, libraryEpoch: () => 1, pins: () => B.pins, device: () => ({ accountId: account, deviceId: owner.deviceId, keyId: keyIdOf(B.device), signing: B.device.secrets.signing, encryption: B.device.secrets.encryption }) });
  account = 'y'.repeat(20);
  await rejects(client.outbox(), 'ACCOUNT_CHANGED');
  await rejects(client.issueGrant({ sender: pinOf(A.device), actions: ['inventory.refresh'] }), 'ACCOUNT_CHANGED');
  B.stop?.();
});

test('the relay stores and logs nothing it could read: no items, revisions, locations, receipts, reasons or keys', async () => {
  const printed: string[] = [];
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  for (const name of Object.keys(original) as (keyof typeof original)[]) console[name] = (...args: unknown[]) => { printed.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')); };
  try {
    const f = await fleet(), { A, B, t } = f;
    const rel = release();
    const grant = await granted(f, { items: [{ libraryId: rel.libraryId, itemKey: rel.itemKey }], locations: ['copilot'] });
    const { shown: [ins, ref] } = await sendAndShow(f, [install(B, rel, 'copilot', { kind: 'owned', rendered: hex(32) }), refresh(B, 41)]);
    const claim = await B.client.claim(ins, confirmationFor(ins, Date.now()));
    if (claim.claimed) await B.client.answer(claim.request, { outcome: 'installed', revision: rel.revision, rendered: rel.rendered, receipt: 'receipt-7c1f' });
    await B.client.answer(ref, { outcome: 'skipped', reason: 'incompatible' });
    assert.equal((await viewOf(A, ins.op)).status, 'verified');
    const stored = JSON.stringify(await t.run(async ctx => {
      const out: Record<string, unknown[]> = {};
      for (const name of Object.keys((schema as unknown as { tables: Record<string, unknown> }).tables)) out[name] = await (ctx.db.query as (table: string) => { collect(): Promise<unknown[]> })(name).collect();
      return out;
    }));
    const secrets = [rel.libraryId, rel.itemKey, rel.releaseId, rel.library, rel.item, rel.revision, rel.rendered, 'receipt-7c1f', receiptDigest(ins.op, 'receipt-7c1f'), grant.scopeKey, 'copilot', 'incompatible', '"inventory":41'];
    for (const secret of secrets) {
      assert.equal(stored.includes(secret), false, `stored: ${secret}`);
      assert.equal(printed.some(line => line.includes(secret)), false, `printed: ${secret}`);
    }
    for (const id of [ins.op, ref.op, ins.batch, grant.grant.grantId, ins.request]) assert.equal(printed.some(line => line.includes(id)), false, 'requests log nothing');
    B.stop?.();
  } finally { Object.assign(console, original); }
});

for (const event of ['disabled', 'revoked', 'paused', 'billing', 'reconnected', 'expired', 'grant expired', 'epoch', 'unpinned']) {
  test(`a committed claim with a lost reply cannot start after ${event}`, async () => {
    const f = await fleet(), { A, B, t, w } = f;
    const grant = await granted(f), free = process.env.KILN_BILLING_FREE_DEVELOPMENT;
    try {
      const { shown: [one] } = await sendAndShow(f, [refresh(B)]);
      let lost = false, interrupted = false;
      w.cloud.lose = name => name === 'requests:claim' && !lost && (lost = true);
      w.cloud.gate = async name => {
        if (name !== 'requests:claim' || !lost || interrupted) return;
        interrupted = true;
        if (event === 'disabled') await B.client.setDisabled(true);
        if (event === 'revoked') await B.transport.mutation('requests:revokeGrant', { grantId: grant.grant.grantId });
        if (event === 'paused') await call.mutation(t, 'operations:pause', { switch: 'commands' });
        if (event === 'billing') delete process.env.KILN_BILLING_FREE_DEVELOPMENT;
        if (event === 'reconnected') await B.transport.mutation('requests:openLease', { lease: hex(16) });
        if (event === 'expired') await t.run(async ctx => { const row = (await ctx.db.query('requestOps').first())!; await ctx.db.patch(row._id, { expiresAt: Date.now() - 1 }); });
        if (event === 'grant expired') await t.run(async ctx => { const row = (await ctx.db.query('requestGrants').first())!; await ctx.db.patch(row._id, { expiresAt: Date.now() - 1 }); });
        if (event === 'epoch') B.epoch++;
        if (event === 'unpinned') B.pins = B.pins.filter(pin => pin.deviceId !== A.device.id);
      };
      const result = await B.client.claim(one, confirmationFor(one, Date.now())).catch(error => ({ claimed: false, error: code(error) }));
      assert.ok(interrupted);
      assert.equal(result.claimed, false);
      assert.equal((await opRow(t, one.op)).state, 'claimed', 'the result slot must survive a denied replay');
      if (event === 'revoked' || event === 'reconnected' || event === 'expired') {
        const recovered = await B.client.reconcile();
        assert.equal(recovered.needsAnswer.length, 1);
        await B.client.answer(recovered.needsAnswer[0], { outcome: 'refreshed', generation: 9 });
        assert.equal((await viewOf(A, one.op)).status, 'verified');
      }
    } finally { process.env.KILN_BILLING_FREE_DEVELOPMENT = free; B.stop?.(); }
  });
}

test('authorization is checked again after durable recording', async () => {
  const f = await fleet(), { B, w, t } = f;
  await granted(f);
  try {
    const { shown: [one, two] } = await sendAndShow(f, [refresh(B), install(B, release())]);
    let interrupt = true;
    w.cloud.gate = async name => {
      if (name !== 'requests:authorize' || !interrupt) return;
      interrupt = false;
      await call.mutation(t, 'operations:pause', { switch: 'commands' });
    };
    await rejects(B.client.claim(one, confirmationFor(one, Date.now())), 'PAUSED');
    assert.equal(interrupt, false);
    assert.equal((await opRow(t, one.op)).state, 'claimed');
    assert.equal((await opRow(t, two.op)).state, 'sent');
  } finally { B.stop?.(); }
});

for (const action of ['inventory.refresh', 'skill.install']) {
  test(`a late authorize reply for ${action} cannot outlive local disable`, async () => {
    const f = await fleet(), { B, w, t } = f;
    await granted(f);
    try {
      const { shown: [one] } = await sendAndShow(f, [action === 'inventory.refresh' ? refresh(B) : install(B, release())]);
      let closing: Promise<void> | undefined;
      w.cloud.lose = name => {
        if (name === 'requests:authorize' && !closing) closing = B.client.setDisabled(true);
        return false;
      };
      await rejects(B.client.claim(one, confirmationFor(one, Date.now())), 'LEASE_CHANGED');
      assert.ok(closing); await closing;
      assert.equal(B.client.lease, null);
      assert.equal((await opRow(t, one.op)).state, 'claimed');
    } finally { B.stop?.(); }
  });
}

test('a late openLease reply cannot restore a closed receiver', async () => {
  const { B, w } = await fleet();
  w.cloud.lose = name => { if (name === 'requests:openLease') void B.client.setDisabled(true); return false; };
  await rejects(B.client.openLease(), 'LEASE_CHANGED');
  assert.equal(B.client.lease, null);
  assert.equal(B.client.disabled, true);
});
