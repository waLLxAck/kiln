/**
 * Kiln Cloud remote requests (docs/KILN_CLOUD_REQUESTS.md) end to end on a real, disposable Convex backend (opt-in):
 *
 *   KILN_CLOUD_LOCAL=1 node tests/integration/run-requests-local.mjs
 *
 * The backend is Convex's local backend binary running the real convex/ functions, started by tests/integration/cloud-local-backend.ts
 * (a temporary copy of convex/ and packages/protocol, a stand-in Clerk issuer on loopback, no live service or credential). Each
 * desktop is a RequestClient (packages/cloud/requests.ts) over the real transport (packages/cloud/transport.ts: ConvexClient's
 * WebSocket with device sessions and live subscriptions).
 *
 * What it covers that convex-test can't: the code generation and type check of the new modules, the validators and indexes on
 * the real database, the inbox and outbox as real live queries over a WebSocket, a dropped connection's requests ended by the next
 * one, and an account-site removal reaching both.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { startLocalCloud, Unavailable, type LocalCloud } from './cloud-local-backend';
import { cloudErrorCode, convexTransport, type CloudTransport } from '../../packages/cloud/transport';
import { createDeviceSecrets, newLibraryKey, signEnvelope, signStatement, unwrapLibraryKey, wrapLibraryKey, type DeviceSecrets } from '../../packages/cloud/crypto';
import { CLOUD_PROTOCOL, DEVICE_AUDIENCE, envelopeDigest, keyFingerprint } from '../../packages/protocol/cloud';
import {
  RequestClient, RequestError, RequestLedger, confirmationFor, type IncomingRequest, type LedgerData, type ReceiverState, type ReleaseRef, type SenderView,
} from '../../packages/cloud/requests';
import type { Pin } from '../../packages/cloud/trust';

const OPTED_IN = process.env.KILN_CLOUD_LOCAL === '1';
const action = (name: string) => makeFunctionReference<'action'>(name);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor<T>(what: string, check: () => T | undefined | null | false, ms = 30_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - started > ms) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(50);
  }
}
const codeOf = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return error instanceof RequestError ? error.code : cloudErrorCode(error) ?? `untyped: ${(error as Error).message.slice(0, 200)}`; }
  return 'no error';
};
const hex = (bytes: number) => randomBytes(bytes).toString('hex');

type Desktop = {
  label: string; secrets: DeviceSecrets; id: string; accountId: string; transport: CloudTransport;
  keys: Map<number, string>; keyGeneration: number; pins: Pin[];
  saved: LedgerData | null; client: RequestClient;
  received: IncomingRequest[]; states: ReceiverState[]; stop: (() => void) | null;
};
const pinOf = (d: Desktop): Pin => ({ deviceId: d.id, signingKey: d.secrets.signing.x, encryptionKey: d.secrets.encryption.x });

function accountSite(cloud: LocalCloud, subject: string) {
  const client = new ConvexHttpClient(cloud.url), email = `${subject}@example.com`;
  const fresh = () => { const token = cloud.clerk.token(subject, { email }); client.setAuth(token); return token; };
  return {
    approve: (request: string, code: string) => { const token = fresh(); return client.action(action('enrollment:approve'), { request, code, sessionToken: token }) as Promise<{ ok: boolean }>; },
    revoke: (deviceId: string) => { const token = fresh(); return client.action(action('account:revoke'), { deviceId, sessionToken: token }); },
  };
}
/** A live connection for `d` with a device session per connect, as packages/cloud/service.ts opens one. */
function connect(cloud: LocalCloud, d: Pick<Desktop, 'id' | 'secrets'>) {
  const transport = convexTransport(cloud.url);
  transport.setAuth(async () => {
    try {
      const issuedAt = Date.now(), proof = signStatement(d.secrets.signing, 'session.request', { deviceId: d.id, issuedAt, audience: DEVICE_AUDIENCE });
      const { challengeId, nonce } = await transport.call('mutation', 'sessions:challenge', { deviceId: d.id, issuedAt, proof }) as { challengeId: string; nonce: string };
      const signature = signStatement(d.secrets.signing, 'session.open', { challengeId, nonce, deviceId: d.id, audience: DEVICE_AUDIENCE });
      return (await transport.call('action', 'sessions:open', { challengeId, signature }) as { token: string }).token;
    } catch { return null; }
  }, () => {});
  return transport;
}
/** A fresh client from the saved ledger, as the desktop makes one at start. */
function clientFor(d: Desktop) {
  const owner = { accountId: d.accountId, deviceId: d.id };
  d.client = new RequestClient({
    transport: d.transport, renewMs: 30_000,
    ledger: d.saved ? RequestLedger.from(JSON.parse(JSON.stringify(d.saved)), owner) : RequestLedger.empty(owner),
    device: () => ({ accountId: d.accountId, deviceId: d.id, keyId: keyFingerprint(d.secrets.signing.x, d.secrets.encryption.x), signing: d.secrets.signing, encryption: d.secrets.encryption }),
    libraryEpoch: () => 1, pins: () => d.pins, persist: async data => { d.saved = data; },
  });
}
async function enrolled(cloud: LocalCloud, label: string, subject: string): Promise<Desktop> {
  const secrets = createDeviceSecrets(), anonymous = convexTransport(cloud.url);
  const started = await anonymous.call('action', 'enrollment:start', { protocol: CLOUD_PROTOCOL, signingKey: secrets.signing.x, encryptionKey: secrets.encryption.x }) as { request: string; code: string };
  assert.equal((await accountSite(cloud, subject).approve(started.request, started.code)).ok, true, `${label} approved`);
  const redeemed = await anonymous.call('mutation', 'enrollment:redeem', { request: started.request, signature: signStatement(secrets.signing, 'enroll.redeem', { request: started.request }) }) as { state: string; deviceId: string; accountId: string };
  assert.equal(redeemed.state, 'enrolled');
  await anonymous.close();
  const d: Desktop = { label, secrets, id: redeemed.deviceId, accountId: redeemed.accountId, transport: undefined as never, keys: new Map(), keyGeneration: 0, pins: [], saved: null, client: undefined as never, received: [], states: [], stop: null };
  d.transport = connect(cloud, d);
  d.pins.push(pinOf(d));
  clientFor(d);
  return d;
}
async function openKeys(d: Desktop) {
  const me = await d.transport.query('devices:me', {}) as { keyGeneration: number; envelopes: { keyGeneration: number }[] };
  for (const envelope of me.envelopes) d.keys.set(envelope.keyGeneration, await unwrapLibraryKey(envelope as never, d.secrets.encryption, { accountId: d.accountId, deviceId: d.id, keyGeneration: envelope.keyGeneration }));
  d.keyGeneration = me.keyGeneration;
}
async function establish(d: Desktop) {
  const key = newLibraryKey(), target = { accountId: d.accountId, deviceId: d.id, encryptionKey: d.secrets.encryption.x, keyGeneration: 1 };
  const envelope = await wrapLibraryKey(key, target);
  await d.transport.mutation('devices:establish', { keyGeneration: 1, ...envelope, signature: signEnvelope(d.secrets.signing, envelope, { ...target, by: d.id }) });
  await openKeys(d);
}
async function admit(a: Desktop, d: Desktop) {
  const g = a.keyGeneration, target = { accountId: a.accountId, deviceId: d.id, encryptionKey: d.secrets.encryption.x, keyGeneration: g };
  const envelope = await wrapLibraryKey(a.keys.get(g)!, target);
  const admission = signStatement(a.secrets.signing, 'device.admit', { accountId: a.accountId, deviceId: d.id, signingKey: d.secrets.signing.x, encryptionKey: d.secrets.encryption.x, keyGeneration: g, envelope: envelopeDigest(envelope), by: a.id });
  await a.transport.mutation('devices:admit', { deviceId: d.id, keyGeneration: g, ...envelope, signature: signEnvelope(a.secrets.signing, envelope, { ...target, by: a.id }), admission });
  a.pins.push(pinOf(d)); d.pins.push(pinOf(a));
  await openKeys(d);
}
function receive(d: Desktop) {
  d.stop = d.client.startReceiving({ onRequests: requests => { d.received = requests; }, onState: s => d.states.push(s) });
}
const release = (): ReleaseRef => ({ libraryId: hex(32), itemKey: hex(32), releaseId: hex(16), library: hex(16), item: randomUUID(), revision: hex(32), hashVersion: 2, rendered: hex(32) });

test('Kiln Cloud remote requests between desktops on a disposable local Convex backend', {
  skip: OPTED_IN ? false : 'opt-in: KILN_CLOUD_LOCAL=1 node tests/integration/run-requests-local.mjs (docs/KILN_CLOUD_REQUESTS.md)',
  timeout: 900_000,
}, async t => {
  let cloud: LocalCloud;
  try { cloud = await startLocalCloud(line => t.diagnostic(line), { env: { KILN_BILLING_FREE_DEVELOPMENT: '1' } }); }
  catch (error) { if (error instanceof Unavailable) { t.skip(error.message); return; } throw error; }
  if (process.env.KILN_CLOUD_LOCAL_NETNS === '1') t.diagnostic('running inside a private network namespace: loopback is the only network');

  let broken = '';
  const step = (name: string, fn: (t: TestContext) => Promise<void> | void) => t.test(name, broken ? { skip: `an earlier step failed (${broken})` } : { timeout: 300_000 }, async st => {
    try { await fn(st); } catch (error) { broken = name; throw error; }
  });
  const desktops: Desktop[] = [];
  let A: Desktop, B: Desktop, C: Desktop;
  const rel = release(), receipt = `receipt-${randomUUID()}`;
  let first: IncomingRequest | null = null;
  let views: SenderView[] = [];
  let stopOutbox: () => void = () => {};

  try {
    await step('the checked-in convex/_generated matches what Convex generates for convex/ (requests included)', () => {
      assert.deepEqual(cloud.generatedDrift, []);
    });

    await step('three desktops enroll: two of one account, mutually admitted, and another account', async () => {
      A = await enrolled(cloud, 'desk', 'user_ada_requests'); desktops.push(A);
      await establish(A);
      B = await enrolled(cloud, 'laptop', 'user_ada_requests'); desktops.push(B);
      await admit(A, B);
      C = await enrolled(cloud, 'stranger', 'user_bob_requests'); desktops.push(C);
      await establish(C);
    });

    await step('the laptop receives over a live connection and lets the desk ask it for installs and refreshes', async () => {
      receive(B);
      await waitFor('the laptop receiving', () => B.client.lease && B.states.at(-1)?.state === 'receiving');
      const grant = await B.client.issueGrant({ sender: pinOf(A), actions: ['inventory.refresh', 'skill.install'] });
      assert.equal(grant.confirmed, true);
      const granted = await A.client.receivedGrants();
      assert.deepEqual(granted.map(g => [g.grant.grantId, g.lease?.lease]), [[grant.grant.grantId, B.client.lease!.lease]]);
    });

    await step('the desk proposes one exact revision; the laptop shows it live, the person confirms, and the desk sees it verified live', async () => {
      stopOutbox = A.client.watchOutbox(v => { views = v; }, error => t.diagnostic(`outbox error ${error.code}`));
      const batch = await A.client.prepare([{ action: 'skill.install', target: pinOf(B), location: 'claude', release: rel, expected: { kind: 'absent' }, inventory: 2 }]);
      assert.deepEqual((await A.client.send(batch)).map(s => s.accepted), [true]);
      first = await waitFor('the laptop showing it', () => B.received.find(r => r.op === batch.requests[0].op));
      assert.deepEqual(first.payload.action === 'skill.install' && first.payload.release, rel);
      await B.client.acknowledge(first);
      await waitFor('received, live', () => views.find(v => v.op === first!.op)?.status === 'received');
      const claim = await B.client.claim(first, confirmationFor(first, Date.now()));
      assert.equal(claim.claimed, true);
      if (claim.claimed) await B.client.answer(claim.request, { outcome: 'installed', revision: rel.revision, rendered: rel.rendered, receipt });
      const view = await waitFor('verified, live', () => views.find(v => v.op === first!.op && v.status === 'verified'));
      assert.equal(view.result?.success, true);
      assert.equal(await codeOf(C.transport.query('requests:status', { op: first.op })), 'NOT_FOUND');
    });

    await step('a dropped connection: what was sent to it ends when the laptop reconnects, and is never shown', async () => {
      const batch = await A.client.prepare([{ action: 'inventory.refresh', target: pinOf(B), inventory: 1 }]);
      await A.client.send(batch);
      await waitFor('shown', () => B.received.some(r => r.op === batch.requests[0].op));
      // The connection drops without closing its lease (a crash, a lost network); the desktop comes back with a new one.
      const oldLease = B.client.lease!.lease;
      await B.transport.close();
      B.transport = connect(cloud, B);
      clientFor(B);
      B.received = []; B.states = [];
      receive(B);
      await waitFor('a new lease', () => B.client.lease && B.client.lease.lease !== oldLease && B.states.at(-1)?.state === 'receiving');
      const view = await waitFor('ended for the old connection', () => views.find(v => v.op === batch.requests[0].op && v.status === 'expired'));
      assert.equal(view.reason, 'reconnected');
      await sleep(300);
      assert.deepEqual(B.received, []);
      assert.deepEqual((await B.client.reconcile()), { resubmitted: [], needsAnswer: [], unverifiable: [] });
    });

    await step('the relay stored nothing it could read', async () => {
      const stored = JSON.stringify(await cloud.tables());
      for (const secret of [rel.libraryId, rel.itemKey, rel.releaseId, rel.library, rel.item, rel.revision, rel.rendered, receipt, '"claude"', B.saved!.issued[0].scopeKey]) {
        assert.equal(stored.includes(secret), false, `stored: ${secret.slice(0, 12)}`);
      }
    });

    await step('removing the desk on the account site ends its grants and calls', async () => {
      await accountSite(cloud, 'user_ada_requests').revoke(A.id);
      // A one-shot read can be answered from the live connection's cache for a moment; the refusal follows.
      let refused = '';
      for (let i = 0; i < 100 && refused !== 'DEVICE_REVOKED'; i++) { refused = await codeOf(A.client.outbox()); if (refused !== 'DEVICE_REVOKED') await sleep(100); }
      assert.equal(refused, 'DEVICE_REVOKED');
      assert.equal(await codeOf(A.transport.mutation('requests:cancel', { op: first!.op })), 'DEVICE_REVOKED');
      const tables = await cloud.tables();
      assert.equal((tables.requestGrants ?? []).length, 0);
    });
  } finally {
    stopOutbox();
    for (const d of desktops) { d.stop?.(); await d.transport.close().catch(() => {}); }
    await cloud.close();
  }
});
