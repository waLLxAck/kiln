/**
 * Kiln Cloud releases (docs/KILN_CLOUD_RELEASES.md) end to end on a real, disposable Convex backend (opt-in):
 *
 *   KILN_CLOUD_LOCAL=1 node tests/integration/run-releases-local.mjs
 *
 * The backend is Convex's local backend binary running the real convex/ functions, started by tests/integration/cloud-local-backend.ts
 * (a temporary copy of convex/ and packages/protocol, a stand-in Clerk issuer on loopback, no live service or credential). Each
 * desktop is a ReleaseClient (packages/cloud/releases.ts) over the real transport (packages/cloud/transport.ts: ConvexClient's
 * WebSocket with device sessions, live subscriptions) and real authenticated HTTP to the deployment's HTTP actions for the
 * parts, stored in the backend's own file storage.
 *
 * What it covers that convex-test can't: Convex's real `_storage` (its SHA-256 and size, which publication is checked against),
 * HTTP action request and response bodies of a full part, the Authorization header through the real router, live queries
 * updating and failing on revocation over a WebSocket, an unexpired session token refused at the HTTP route once its device is
 * removed, and the code generation for the new modules.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { startLocalCloud, Unavailable, type LocalCloud } from './cloud-local-backend';
import { cloudErrorCode, convexTransport, type CloudTransport } from '../../packages/cloud/transport';
import { createDeviceSecrets, newLibraryKey, signEnvelope, signStatement, unwrapLibraryKey, wrapLibraryKey, type DeviceSecrets } from '../../packages/cloud/crypto';
import { CLOUD_PROTOCOL, DEVICE_AUDIENCE, envelopeDigest, sha256Hex, utf8 } from '../../packages/protocol/cloud';
import { RELEASE_LIMITS, ciphertextDigest, partSizes, releaseItemKey, releaseLibraryId } from '../../packages/protocol/releases';
import { MapHeadMemory, NO_PRIOR, ReleaseClient, ReleaseError, releaseHttp, type ReleaseRevision, type VerifiedHead } from '../../packages/cloud/releases';
import { expectBundle, openBundle, sealBundle, type PortableBundle } from '../../packages/cloud/bundles';
import { revisionHash } from '../../packages/domain/content';
import { renderedDigest } from '../../packages/domain/portable';
import type { Pin, Removed } from '../../packages/cloud/trust';

const OPTED_IN = process.env.KILN_CLOUD_LOCAL === '1';
const MiB = 1024 * 1024;
const ref = {
  query: (name: string) => makeFunctionReference<'query'>(name),
  mutation: (name: string) => makeFunctionReference<'mutation'>(name),
  action: (name: string) => makeFunctionReference<'action'>(name),
};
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
  try { await promise; } catch (error) { return error instanceof ReleaseError ? error.code : cloudErrorCode(error) ?? `untyped: ${(error as Error).message.slice(0, 200)}`; }
  return 'no error';
};

// ---------------------------------------------------------------------------------------------------------------------------
// Desktops, as far as releases need them: enrolled through the account site, a live device session, and the library key

type Desktop = {
  label: string; secrets: DeviceSecrets; id: string; accountId: string;
  transport: CloudTransport; token: string | null; authenticated: boolean;
  keys: Map<number, { key: string; encrypt: boolean }>; keyGeneration: number; pins: Pin[]; removed: Removed[];
  client: ReleaseClient; transfers: { method: string; status: number }[];
};
const pinOf = (d: Desktop): Pin => ({ deviceId: d.id, signingKey: d.secrets.signing.x, encryptionKey: d.secrets.encryption.x });

/** The account site's two calls for a signed-in person, each with a session token minted just now (first factor just verified). */
function accountSite(cloud: LocalCloud, subject: string) {
  const client = new ConvexHttpClient(cloud.url), email = `${subject}@example.com`;
  const fresh = () => { const token = cloud.clerk.token(subject, { email }); client.setAuth(token); return token; };
  return {
    approve: (request: string, code: string) => { const token = fresh(); return client.action(ref.action('enrollment:approve'), { request, code, sessionToken: token }) as Promise<{ ok: boolean }>; },
    revoke: (deviceId: string) => { const token = fresh(); return client.action(ref.action('account:revoke'), { deviceId, sessionToken: token }); },
  };
}

async function enrolled(cloud: LocalCloud, label: string, subject: string): Promise<Desktop> {
  const secrets = createDeviceSecrets(), transport = convexTransport(cloud.url);
  const started = await transport.call('action', 'enrollment:start', { protocol: CLOUD_PROTOCOL, signingKey: secrets.signing.x, encryptionKey: secrets.encryption.x }) as { request: string; code: string };
  assert.equal((await accountSite(cloud, subject).approve(started.request, started.code)).ok, true, `${label} approved`);
  const redeemed = await transport.call('mutation', 'enrollment:redeem', { request: started.request, signature: signStatement(secrets.signing, 'enroll.redeem', { request: started.request }) }) as { state: string; deviceId: string; accountId: string };
  assert.equal(redeemed.state, 'enrolled');
  const d: Desktop = {
    label, secrets, id: redeemed.deviceId, accountId: redeemed.accountId, transport, token: null, authenticated: false,
    keys: new Map(), keyGeneration: 0, pins: [], removed: [], client: undefined as never, transfers: [],
  };
  d.pins.push(pinOf(d));
  // A device session per connect, as packages/cloud/service.ts opens one: a signed challenge, then a signed answer.
  const openSession = async () => {
    try {
      const issuedAt = Date.now(), proof = signStatement(secrets.signing, 'session.request', { deviceId: d.id, issuedAt, audience: DEVICE_AUDIENCE });
      const { challengeId, nonce } = await transport.call('mutation', 'sessions:challenge', { deviceId: d.id, issuedAt, proof }) as { challengeId: string; nonce: string };
      const signature = signStatement(secrets.signing, 'session.open', { challengeId, nonce, deviceId: d.id, audience: DEVICE_AUDIENCE });
      d.token = (await transport.call('action', 'sessions:open', { challengeId, signature }) as { token: string }).token;
      return d.token;
    } catch { return null; }
  };
  transport.setAuth(async () => openSession(), ok => { d.authenticated = ok; });
  const counting: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    d.transfers.push({ method: init?.method ?? 'GET', status: response.status });
    return response;
  };
  d.client = new ReleaseClient({
    transport, memory: new MapHeadMemory(),
    http: releaseHttp(cloud.siteUrl, async () => d.token, counting),
    device: () => ({ accountId: d.accountId, deviceId: d.id, signing: secrets.signing }),
    keys: g => d.keys.get(g), keyGeneration: () => d.keyGeneration,
    trust: () => ({ accountId: d.accountId, pins: d.pins, removed: d.removed }),
  });
  return d;
}
/** The library keys this device opens itself from its envelopes, as the desktop does from `devices:me`. */
async function openKeys(d: Desktop) {
  const me = await d.transport.query('devices:me', {}) as { keyGeneration: number; envelopes: { keyGeneration: number; ephemeralKey: string; ciphertext: string }[] };
  for (const entry of d.keys.values()) entry.encrypt = false;
  for (const envelope of me.envelopes) d.keys.set(envelope.keyGeneration, { key: await unwrapLibraryKey(envelope as never, d.secrets.encryption, { accountId: d.accountId, deviceId: d.id, keyGeneration: envelope.keyGeneration }), encrypt: envelope.keyGeneration === me.keyGeneration });
  d.keyGeneration = me.keyGeneration;
}
async function establish(d: Desktop) {
  const key = newLibraryKey(), target = { accountId: d.accountId, deviceId: d.id, encryptionKey: d.secrets.encryption.x, keyGeneration: 1 };
  const envelope = await wrapLibraryKey(key, target);
  await d.transport.mutation('devices:establish', { keyGeneration: 1, ...envelope, signature: signEnvelope(d.secrets.signing, envelope, { ...target, by: d.id }) });
  await openKeys(d);
}
/** `a` admits `d` after both compared fingerprints (mutual pins), handing it the current library key. */
async function admit(a: Desktop, d: Desktop) {
  const g = a.keyGeneration, target = { accountId: a.accountId, deviceId: d.id, encryptionKey: d.secrets.encryption.x, keyGeneration: g };
  const envelope = await wrapLibraryKey(a.keys.get(g)!.key, target);
  const admission = signStatement(a.secrets.signing, 'device.admit', { accountId: a.accountId, deviceId: d.id, signingKey: d.secrets.signing.x, encryptionKey: d.secrets.encryption.x, keyGeneration: g, envelope: envelopeDigest(envelope), by: a.id });
  await a.transport.mutation('devices:admit', { deviceId: d.id, keyGeneration: g, ...envelope, signature: signEnvelope(a.secrets.signing, envelope, { ...target, by: a.id }), admission });
  a.pins.push(pinOf(d)); d.pins.push(pinOf(a));
  await openKeys(d);
}
/** `a` renews the library key for exactly `holders` (devices:rotate), as packages/cloud/service.ts does after a removal. */
async function rotate(a: Desktop, holders: Desktop[]) {
  const key = newLibraryKey(), g = a.keyGeneration + 1;
  const envelopes = [];
  for (const h of holders) {
    const target = { accountId: a.accountId, deviceId: h.id, encryptionKey: h.secrets.encryption.x, keyGeneration: g };
    const envelope = await wrapLibraryKey(key, target);
    envelopes.push({ deviceId: h.id, ...envelope, signature: signEnvelope(a.secrets.signing, envelope, { ...target, by: a.id }) });
  }
  await a.transport.mutation('devices:rotate', { keyGeneration: g, envelopes });
  for (const h of holders) await openKeys(h);
}

/** A portable skill bundle as packages/domain/portable.ts exports one, with its real revision and rendered digests. */
function skillBundle(library: string, item: string, name: string, content: string, files: Record<string, string>): { bundle: PortableBundle; revision: ReleaseRevision } {
  const authoring = { title: `Title ${name}`, description: `Describes ${name}.`, tags: ['release-test'], collection: 'Personal', source: `local-import:${name}`, licence: 'MIT', content, files };
  const bundle = { format: 'kiln-cloud-bundle', version: 1, library, item, kind: 'skill', name, hashVersion: 2, revision: revisionHash({ ...authoring, kind: 'skill' }, 2), rendered: renderedDigest(authoring.content, authoring.files), authoring } as PortableBundle;
  return { bundle, revision: { schemaVersion: 1, library, item, revision: bundle.revision, hashVersion: 2, rendered: bundle.rendered, name, title: authoring.title } };
}

function files(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return (fs.readdirSync(root, { recursive: true }) as string[]).map(entry => path.join(root, entry)).filter(file => fs.statSync(file).isFile());
}

// ---------------------------------------------------------------------------------------------------------------------------

test('Kiln Cloud releases between desktops on a disposable local Convex backend', {
  skip: OPTED_IN ? false : 'opt-in: KILN_CLOUD_LOCAL=1 node tests/integration/run-releases-local.mjs (docs/KILN_CLOUD_RELEASES.md)',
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
  const libraryRef = randomBytes(16).toString('hex');
  let library = '';
  const item = randomUUID(), marker = `kiln-release-marker-${randomUUID()}`;
  let itemKey = '', first: { releaseId: string; ciphertext: Uint8Array; contentKey: string; bundle: PortableBundle } | null = null;
  const seen: VerifiedHead[][] = [], watchErrors: string[] = [];
  let stopWatch: () => void = () => {};
  const latest = () => seen.at(-1)?.find(h => h.itemKey === itemKey);

  try {
    await step('the checked-in convex/_generated matches what Convex 1.51 generates for convex/ (releases included)', () => {
      assert.deepEqual(cloud.generatedDrift, []);
    });

    await step('three desktops enroll through the account site: two of one account, mutually admitted, and another account', async () => {
      A = await enrolled(cloud, 'desk', 'user_ada_releases'); desktops.push(A);
      await establish(A);
      B = await enrolled(cloud, 'laptop', 'user_ada_releases'); desktops.push(B);
      await admit(A, B);
      C = await enrolled(cloud, 'stranger', 'user_bob_releases'); desktops.push(C);
      await establish(C);
      assert.equal(A.accountId, B.accountId);
      assert.notEqual(A.accountId, C.accountId);
      assert.equal(B.keyGeneration, 1);
      library = releaseLibraryId(A.accountId, libraryRef);
      itemKey = releaseItemKey(A.accountId, libraryRef, item);
    });

    await step('the laptop subscribes; the desk publishes a 25 MiB bundle sealed by bundles.ts in 4 MiB parts over authenticated HTTP', async () => {
      stopWatch = B.client.watch(library, heads => seen.push(heads), error => watchErrors.push(error.code));
      await waitFor('the laptop’s first live listing', () => seen.length > 0);
      assert.deepEqual(seen.at(-1), []);

      // An attachment at Kiln's ceiling (MAX_ATTACHMENT_BYTES), with readable text in it to search the stored files for.
      const attachment = new Uint8Array(25 * MiB);
      attachment.set(randomBytes(attachment.length));
      attachment.set(utf8(marker), 1000);
      const { bundle, revision } = skillBundle(libraryRef, item, marker, `---\nname: ${marker}\ndescription: Describes ${marker}.\n---\n\n# ${marker}\n`, { 'assets/big.bin': Buffer.from(attachment).toString('base64') });
      const prepared = A.client.prepare({ library, itemKey });
      const ciphertext = sealBundle(bundle, prepared.contentKey, prepared.context);
      assert.ok(ciphertext.length > 25 * MiB, `${ciphertext.length} bytes sealed`);
      const started = Date.now();
      const published = await A.client.publish(prepared, { ciphertext, revision, prior: NO_PRIOR });
      t.diagnostic(`published ${(ciphertext.length / MiB).toFixed(1)} MiB in ${partSizes(ciphertext.length)!.length} parts in ${((Date.now() - started) / 1000).toFixed(1)} s`);
      assert.equal(published.state, 'current');
      assert.deepEqual(A.transfers.map(x => `${x.method} ${x.status}`), partSizes(ciphertext.length)!.map(() => 'PUT 200'));
      first = { releaseId: prepared.releaseId, ciphertext, contentKey: prepared.contentKey, bundle };

      const head = await waitFor('the laptop’s live listing to show the release', () => latest()?.current?.releaseId === prepared.releaseId && latest());
      assert.deepEqual(head.current!.revision, revision, 'the laptop decrypts the revision identity from the listing alone');
      assert.equal(head.conflict, false); assert.equal(head.rollback, false); assert.deepEqual(head.problems, []);
    });

    await step('the laptop downloads every part, verifies it and opens exactly the published bundle', async () => {
      const head = latest()!;
      const started = Date.now();
      const downloaded = await B.client.download(head.current!);
      t.diagnostic(`downloaded and verified in ${((Date.now() - started) / 1000).toFixed(1)} s`);
      assert.equal(Buffer.compare(Buffer.from(downloaded.ciphertext), Buffer.from(first!.ciphertext)), 0, 'identical ciphertext');
      const opened = expectBundle(openBundle(downloaded.ciphertext, downloaded.contentKey, downloaded.context), downloaded.revision);
      assert.deepEqual(opened, first!.bundle);
      assert.deepEqual(B.transfers.map(x => `${x.method} ${x.status}`), partSizes(first!.ciphertext.length)!.map(() => 'GET 200'));
    });

    await step('the HTTP routes take the session only in the Authorization header and never hand out a storage URL', async () => {
      const part = new URL('/releases/part', cloud.siteUrl);
      part.searchParams.set('release', first!.releaseId); part.searchParams.set('index', '0');
      const ok = await fetch(part, { headers: { Authorization: `Bearer ${B.token}` } });
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('cache-control'), 'no-store');
      assert.equal(ok.headers.get('location'), null);
      assert.equal((await ok.arrayBuffer()).byteLength, RELEASE_LIMITS.partBytes);
      assert.equal((await fetch(part)).status, 401, 'no session');
      const inQuery = new URL(part); inQuery.searchParams.set('token', B.token!);
      assert.equal((await fetch(inQuery)).status, 401, 'a token in the query string is ignored');
      assert.equal((await fetch(part, { headers: { Authorization: 'Bearer not-a-token' } })).status, 401);
    });

    await step('the server holds only ciphertext: no name, title, item, library, revision, content key or URL in any document or stored file', async () => {
      const tables = await cloud.tables();
      const documents = JSON.stringify(tables);
      const secrets = [marker, item, item.replace(/-/g, ''), libraryRef, first!.bundle.revision, first!.bundle.rendered!, first!.contentKey];
      for (const secret of secrets) assert.equal(documents.includes(secret), false, `documents contain ${secret}`);
      const releaseDocuments = JSON.stringify(Object.fromEntries(Object.entries(tables).filter(([name]) => name.startsWith('release'))));
      assert.equal(/https?:\/\/|[?&](token|sig|signature|expires)=/i.test(releaseDocuments), false);
      assert.equal(tables.releases.length, 1);
      assert.equal(tables.releaseParts.length, partSizes(first!.ciphertext.length)!.length);
      const stored = files(path.join(cloud.root, 'backend', 'storage'));
      assert.ok(stored.length >= tables.releaseParts.length, `${stored.length} stored files`);
      let bytes = 0;
      for (const file of stored) {
        const content = fs.readFileSync(file);
        bytes += content.length;
        for (const secret of [marker, first!.contentKey]) assert.equal(content.includes(Buffer.from(secret)), false, `${file} contains ${secret}`);
      }
      assert.ok(bytes >= first!.ciphertext.length);
    });

    await step('another account can’t read, list, download or upload into the release by its ID', async () => {
      assert.equal(await C.transport.query('releases:release', { releaseId: first!.releaseId }), null);
      assert.equal(await C.transport.query('releases:head', { library, itemKey }), null);
      assert.deepEqual((await C.transport.query('releases:heads', { library }) as { heads: unknown[] }).heads, []);
      const part = new URL('/releases/part', cloud.siteUrl);
      part.searchParams.set('release', first!.releaseId); part.searchParams.set('index', '0');
      assert.equal((await fetch(part, { headers: { Authorization: `Bearer ${C.token}` } })).status, 404);
      const body = randomBytes(10), parts = [sha256Hex(body)];
      const begun = await A.transport.mutation('releases:begin', { library, itemKey, releaseId: randomBytes(16).toString('hex'), keyGeneration: 1, size: 10, parts, digest: ciphertextDigest(10, parts) }) as { uploadId: string };
      const put = new URL('/releases/part', cloud.siteUrl);
      put.searchParams.set('upload', begun.uploadId); put.searchParams.set('index', '0');
      assert.equal((await fetch(put, { method: 'PUT', body, headers: { Authorization: `Bearer ${C.token}` } })).status, 404);
      assert.equal(await C.client.abandon(begun.uploadId), false, 'another account can’t give up the desk’s upload');
      assert.equal((await A.client.usage()).uploads, 1);
      assert.equal(await A.client.abandon(begun.uploadId), true);
      assert.equal((await A.client.usage()).reservedBytes, 0);
    });

    let candidate = '', byLaptop = '';
    await step('two desktops publish over the same release at once: one is current, the other waits as a candidate, an explicit signed choice resolves it', async () => {
      // Both name the head as it was when the first release became current.
      const atFirst = { releaseId: first!.releaseId, seq: 1, withdrawn: false };
      const both = [A, B].map(d => {
        const prepared = d.client.prepare({ library, itemKey });
        const { bundle, revision } = skillBundle(libraryRef, item, marker, `---\nname: ${marker}\ndescription: Edited on the ${d.label}.\n---\n\n# Edited on the ${d.label}\n`, {});
        return d.client.publish(prepared, { ciphertext: sealBundle(bundle, prepared.contentKey, prepared.context), revision, prior: atFirst });
      });
      const results = await Promise.all(both);
      byLaptop = results[1].releaseId;
      assert.deepEqual(results.map(r => r.state).sort(), ['candidate', 'current']);
      candidate = results.find(r => r.state === 'candidate')!.releaseId;
      const current = results.find(r => r.state === 'current')!.releaseId;
      const head = await waitFor('the laptop to see the conflict', () => latest()?.conflict && latest());
      assert.equal(head.current?.releaseId, current);
      assert.deepEqual(head.candidates.map(c => c.releaseId), [candidate]);

      // The person picks the candidate on the desk; a choice made against an older state is refused.
      const onDesk = (await A.client.head(library, itemKey))!;
      await A.client.resolve(onDesk, candidate);
      assert.equal(await codeOf(A.client.resolve(onDesk, current)), 'CONFLICT');
      const resolved = await waitFor('the laptop to see the choice', () => latest()?.current?.releaseId === candidate && latest());
      assert.equal(resolved.conflict, false);
      assert.ok(resolved.history.includes(current) && resolved.history.includes(first!.releaseId), 'nothing is lost');
    });

    await step('a signed withdrawal reaches the live listing: nothing is offered for a new install, the release stays stored', async () => {
      await A.client.withdraw((await A.client.head(library, itemKey))!);
      const head = await waitFor('the laptop to see the withdrawal', () => latest()?.withdrawn && latest());
      assert.equal(head.current, null);
      assert.equal(head.withdrawalVerified, true);
      assert.equal(head.tip?.releaseId, candidate);
      assert.ok(await B.transport.query('releases:release', { releaseId: candidate }));
    });

    let oldToken = '';
    await step('removing the laptop on the account site ends its live subscription, its unexpired session and its writes', async () => {
      oldToken = B.token!;
      assert.equal(watchErrors.length, 0);
      await accountSite(cloud, 'user_ada_releases').revoke(B.id);
      await waitFor('the laptop’s subscription to fail', () => watchErrors.length > 0);
      t.diagnostic(`the laptop's subscription failed with ${watchErrors.join(', ')}`);
      assert.ok(watchErrors.every(code => ['DEVICE_REVOKED', 'UNAUTHENTICATED'].includes(code)), watchErrors.join());
      const part = new URL('/releases/part', cloud.siteUrl);
      part.searchParams.set('release', first!.releaseId); part.searchParams.set('index', '0');
      const refused = await fetch(part, { headers: { Authorization: `Bearer ${oldToken}` } });
      assert.equal(refused.status, 401, 'the session token it already held is refused at once');
      assert.ok(['DEVICE_REVOKED', 'UNAUTHENTICATED'].includes(((await refused.json()) as { code: string }).code));
      assert.ok(['DEVICE_REVOKED', 'UNAUTHENTICATED'].includes(await codeOf(B.client.heads(library))));
      assert.ok(['DEVICE_REVOKED', 'UNAUTHENTICATED', 'NO_KEY'].includes(await codeOf(B.client.publish(B.client.prepare({ library, itemKey }), { ciphertext: randomBytes(10), revision: latest()!.tip!.revision!, prior: NO_PRIOR }))));
      stopWatch();
    });

    await step('until the desk renews the key nothing new is encrypted under the one the laptop knew; re-wrapping keeps every release readable', async () => {
      A.removed.push({ signingKey: B.secrets.signing.x, keyGeneration: 1 });
      A.pins = A.pins.filter(p => p.deviceId !== B.id);
      const feed = await A.transport.query('releases:feed', { library }) as { rotationNeeded: boolean };
      assert.equal(feed.rotationNeeded, true);
      const stale = A.client.prepare({ library, itemKey });
      assert.equal(await codeOf(A.client.publish(stale, { ciphertext: randomBytes(10), revision: latest()!.tip!.revision!, prior: { releaseId: candidate, seq: latest()!.seq, withdrawn: false } })), 'CONFLICT');

      await rotate(A, [A]);
      assert.equal(A.keyGeneration, 2);
      assert.equal(await codeOf(A.client.publish(stale, { ciphertext: randomBytes(10), revision: latest()!.tip!.revision!, prior: { releaseId: candidate, seq: latest()!.seq, withdrawn: false } })), 'NO_KEY', 'a release sealed under the old key is refused on the desk too');
      const rewrapped = await A.client.rewrap();
      assert.deepEqual(rewrapped, { rewrapped: 3, unreadable: 0 }, 'the first release and both concurrent ones');

      // A desktop admitted now holds only generation 2, yet opens the 25 MiB release published under generation 1.
      const D = await enrolled(cloud, 'new desk', 'user_ada_releases'); desktops.push(D);
      await admit(A, D);
      assert.deepEqual([...D.keys.keys()], [2]);
      assert.deepEqual(D.removed, [], 'the new desk never knew the laptop');
      const downloaded = await D.client.download({ library, itemKey, releaseId: first!.releaseId });
      assert.deepEqual(openBundle(downloaded.ciphertext, downloaded.contentKey, downloaded.context), first!.bundle);
      // What the removed laptop published while it was trusted verifies on the new desk through the desk's re-wrap, which
      // signed for exactly that manifest.
      const head = (await D.client.head(library, itemKey))!;
      assert.deepEqual(head.problems, []);
      const laptops = await D.client.download({ library, itemKey, releaseId: byLaptop });
      assert.equal(laptops.release.manifest.author, B.id);
      assert.equal(expectBundle(openBundle(laptops.ciphertext, laptops.contentKey, laptops.context), laptops.revision).authoring.content.includes('Edited on the laptop'), true);
    });
  } finally {
    stopWatch();
    for (const d of desktops) await d.transport.close().catch(() => {});
    await cloud.close();
  }
});
