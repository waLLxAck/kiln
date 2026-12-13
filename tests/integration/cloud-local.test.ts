/**
 * Kiln Cloud phase 1 end to end on a real, disposable Convex backend (opt-in; docs/KILN_CLOUD_LOCAL_TEST.md):
 *
 *   KILN_CLOUD_LOCAL=1 node tests/integration/run-cloud-local.mjs
 *
 * Two independent desktops, each with its own library, home folder, private data and stand-in keyring, run the real CloudService
 * over the real transport (packages/cloud/transport.ts: ConvexHttpClient for enrollment and session challenges, ConvexClient's
 * WebSocket for device sessions and live subscriptions). The backend is Convex's local backend binary running the real convex/
 * functions (tests/integration/cloud-local-backend.ts); the "account site" is a ConvexHttpClient signed in with RS256 session
 * tokens from a stand-in Clerk issuer on loopback, which the backend verifies itself through OIDC discovery and JWKS.
 *
 * What it covers that convex-test can't: Convex's own token verification (Clerk-style and device ES256 through the deployment's
 * JWKS route), ConvexError data surviving actions and live queries, WebSocket re-authentication, one device session per connect
 * and its renewal by the real Convex client before it expires, subscriptions failing on revocation, codegen and the CLI type
 * check, and the exact bytes of encrypted inventories surviving a real round trip.
 *
 * No live deployment, account, credential or external request: see the safeguards in cloud-local-backend.ts and the network
 * namespace in run-cloud-local.mjs.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { REPO, startLocalCloud, Unavailable, type ClerkTokenOptions, type LocalCloud } from './cloud-local-backend';
import { CloudService, type TrustCheck } from '../../packages/cloud/service';
import { cloudErrorCode, convexTransport, type CloudTransport } from '../../packages/cloud/transport';
import { connectionKey, type SecretBox } from '../../packages/cloud/vault';
import { signStatement } from '../../packages/cloud/crypto';
import { CLOUD_LIMITS, DEVICE_AUDIENCE, readEnrollmentRequest } from '../../packages/protocol/cloud';
import { fingerprintOf } from '../../packages/cloud/trust';
import type { CloudState } from '../../packages/cloud/view';
import type { CloudRow } from '../../packages/fleet/cloud-compare';
import { Workbench } from '../../packages/domain/workbench';
import { DeploymentService } from '../../packages/deployment/service';

const OPTED_IN = process.env.KILN_CLOUD_LOCAL === '1';
const ACCOUNT_URL = 'http://127.0.0.1:5175';
const PERSON = 'user_ada_local', EMAIL = 'ada.local@example.com';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const ref = {
  query: (name: string) => makeFunctionReference<'query'>(name),
  mutation: (name: string) => makeFunctionReference<'mutation'>(name),
  action: (name: string) => makeFunctionReference<'action'>(name),
};

// ---------------------------------------------------------------------------------------------------------------------------
// The account site, as a person signed in with Clerk

/** What apps/account does for a signed-in person: identify with the Clerk session token, and send a fresh one with sensitive actions. */
function accountSite(cloud: LocalCloud, subject: string, email: string) {
  const client = new ConvexHttpClient(cloud.url);
  const signIn = (options: ClerkTokenOptions = {}) => { const token = cloud.clerk.token(subject, { email, ...options }); client.setAuth(token); return token; };
  return {
    signIn,
    forApproval: (request: string) => { signIn(); return client.query(ref.query('enrollment:forApproval'), { request }) as Promise<{ keyId: string; founder: boolean; attemptsLeft: number } | null>; },
    /** Approves with `token` (default: a token minted just now, first factor verified just now). */
    approve: (request: string, code: string, token = signIn()) => { client.setAuth(token); return client.action(ref.action('enrollment:approve'), { request, code, sessionToken: token }) as Promise<{ ok: boolean; role?: string; keyId?: string; accountHint?: string; reason?: string; attemptsLeft?: number }>; },
    revoke: (deviceId: string) => { const token = signIn(); return client.action(ref.action('account:revoke'), { deviceId, sessionToken: token }); },
    overview: () => { signIn(); return client.query(ref.query('account:overview'), {}) as Promise<{ account: { hint: string; keyGeneration?: number } | null; devices: { id: string; keyId: string; status: string; lastSeenAt: number | null }[] }>; },
  };
}
async function codeOf(promise: Promise<unknown>) {
  try { await promise; } catch (error) { return cloudErrorCode(error) ?? `untyped: ${(error as Error).message.slice(0, 200)}`; }
  return 'no error';
}

// ---------------------------------------------------------------------------------------------------------------------------
// Two desktops

/** A stand-in for Electron safeStorage: real AES-256-GCM under a key that exists only in this test process. */
function testBox(): SecretBox & { reads: number } {
  const key = randomBytes(32);
  return {
    reads: 0,
    unavailable: () => null,
    encrypt(text) { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv); const body = Buffer.concat([c.update(text, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), body]); },
    decrypt(data) { this.reads++; const d = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12)); d.setAuthTag(data.subarray(12, 28)); return Buffer.concat([d.update(data.subarray(28)), d.final()]).toString('utf8'); },
  };
}
/**
 * What went over one desktop's transports: call names, the device sessions handed to Convex, each time Convex asked for a session
 * (`fetches`: [transport, whether it forced a new one]) and each authentication change it reported (`auth`: [transport, value]).
 * Transports are numbered from 1 in the order they were made.
 */
type Wire = { calls: { kind: string; name: string }[]; tokens: string[]; handedAt: number[]; fetches: [number, boolean][]; auth: [number, boolean][]; transports: number; log: string[] };
/** The real transport, with the names of the calls it carries and the device sessions it was handed recorded on the way. */
function recorded(inner: CloudTransport, wire: Wire): CloudTransport {
  const index = ++wire.transports;
  return {
    call: (kind, name, args) => { wire.calls.push({ kind, name }); return inner.call(kind, name, args); },
    query: (name, args) => { wire.calls.push({ kind: 'query', name }); return inner.query(name, args); },
    mutation: (name, args) => { wire.calls.push({ kind: 'mutation', name }); return inner.mutation(name, args); },
    watch: (name, args, onValue, onError) => { wire.calls.push({ kind: 'watch', name }); return inner.watch(name, args, onValue, onError); },
    setAuth: (fetcher, onChange) => inner.setAuth(async options => {
      const at = Date.now(); wire.fetches.push([index, options.forceRefreshToken]);
      const token = await fetcher(options);
      wire.log.push(`${at} #${index} fetch(force=${options.forceRefreshToken}) -> ${token ? `session ${wire.tokens.length + 1}` : 'none'}`);
      if (token) { wire.tokens.push(token); wire.handedAt.push(Date.now()); }
      return token;
    }, authenticated => { wire.log.push(`${Date.now()} #${index} auth ${authenticated}`); wire.auth.push([index, authenticated]); onChange(authenticated); }),
    onConnection: callback => inner.onConnection(callback),
    close: () => inner.close(),
  };
}

const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: Does ${name} with clear evidence.\n---\n\n# Procedure\n${body}\n`;
type Desktop = {
  label: string; root: string; home: string; library: string; folder: string;
  wb: Workbench; deployment: DeploymentService; box: ReturnType<typeof testBox>;
  service: CloudService; wire: Wire; urls: string[]; checks: TrustCheck[]; answer: boolean; events: string[];
  /** For the next restart: renew device sessions this long before they expire (Convex's leeway) and send presence this often. */
  live: { refreshLeewaySeconds?: number; heartbeatMs?: number };
  restart(): void; close(): Promise<void>;
};
function desktop(cloud: LocalCloud, label: string, library: string, setUp: (d: Pick<Desktop, 'wb' | 'deployment' | 'home'>) => void): Desktop {
  const root = path.join(cloud.root, 'machines', label.toLowerCase().replace(/\W+/g, '-'));
  const home = path.join(root, 'home'), folder = path.join(root, 'private', 'cloud');
  fs.mkdirSync(home, { recursive: true });
  const wb = new Workbench(library, path.join(root, 'private', 'kiln'));
  const deployment = new DeploymentService(wb);
  setUp({ wb, deployment, home });
  const self: Desktop = {
    label, root, home, library, folder, wb, deployment, box: testBox(), service: undefined as never,
    wire: { calls: [], tokens: [], handedAt: [], fetches: [], auth: [], transports: 0, log: [] }, urls: [], checks: [], answer: true, events: [], live: {},
    restart() { void self.service.close(); self.service = make(); self.service.start(); },
    async close() { await self.service.close(); wb.close(); },
  };
  const make = () => new CloudService({
    config: { convexUrl: cloud.url, accountUrl: ACCOUNT_URL },
    folder, box: self.box,
    transport: url => recorded(convexTransport(url, { refreshLeewaySeconds: self.live.refreshLeewaySeconds }), self.wire),
    openUrl: async url => { self.urls.push(url); },
    localInventory: async () => deployment.cloudInventory(),
    confirmTrust: async check => { self.checks.push(check); return self.answer; },
    platform: 'linux', appVersion: '0.26.0-local',
    log: (event, fields) => { self.events.push(fields ? `${event} ${JSON.stringify(fields)}` : event); },
    timing: { pollMs: 250, retryMs: 500, publishDelayMs: 50, syncRetryMs: 1000, ...(self.live.heartbeatMs ? { heartbeatMs: self.live.heartbeatMs } : {}) },
  });
  self.service = make();
  return self;
}

const state = (d: Desktop) => d.service.state();
const status = (d: Desktop) => state(d).status;
type Connected = Extract<CloudState, { status: 'connected' }>;
const connected = (d: Desktop) => { const s = state(d); assert.equal(s.status, 'connected', `${d.label}: expected connected, got ${JSON.stringify(s).slice(0, 400)}`); return s as Connected; };
const ready = (d: Desktop) => { const s = state(d); return s.status === 'connected' && s.ready && s.online; };
const keyIdOf = (d: Desktop) => (state(d) as { keyId: string }).keyId;
const selfId = (d: Desktop) => connected(d).machines.find(m => m.self)!.id;
async function until(check: () => boolean | Promise<boolean>, what: string, ms = 30_000, detail?: () => string) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await check()) return; } catch { /* not there yet */ } await sleep(50); }
  assert.fail(`timed out after ${ms} ms waiting for ${what}${detail ? `\n${detail()}` : ''}`);
}

/** Every file under these folders with its content digest: proof that nothing was installed, removed or rewritten. */
function snapshot(...folders: string[]) {
  const out: Record<string, string> = {};
  const walk = (folder: string, base: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name), rel = path.join(base, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(full)}`;
      else out[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };
  for (const folder of folders) walk(folder, folder);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------

test('Kiln Cloud phase 1 between two desktops on a disposable local Convex backend', {
  skip: OPTED_IN ? false : 'opt-in: KILN_CLOUD_LOCAL=1 node tests/integration/run-cloud-local.mjs (docs/KILN_CLOUD_LOCAL_TEST.md)',
  timeout: 600_000,
}, async t => {
  let cloud: LocalCloud;
  try { cloud = await startLocalCloud(line => t.diagnostic(line), { env: { KILN_BILLING_FREE_DEVELOPMENT: '1' } }); }
  catch (error) { if (error instanceof Unavailable) { t.skip(error.message); return; } throw error; }
  if (process.env.KILN_CLOUD_LOCAL_NETNS === '1') t.diagnostic('running inside a private network namespace: loopback is the only network');
  const generated = path.join(REPO, 'convex', '_generated'), generatedBefore = snapshot(generated);

  let broken = '';
  /** Sequential steps of one story: once a step fails, the later ones are reported as skipped instead of failing for the same reason. */
  const step = (name: string, fn: (t: TestContext) => Promise<void> | void) => t.test(name, broken ? { skip: `an earlier step failed (${broken})` } : { timeout: 120_000 }, async st => {
    try { await fn(st); } catch (error) { broken = name; throw error; }
  });

  // Two clones of one library (same identity and item IDs), each with its own private data and home folder.
  const repositoryId = randomUUID();
  const deskLibrary = path.join(cloud.root, 'machines', 'desk-library'), laptopLibrary = path.join(cloud.root, 'machines', 'laptop-library');
  fs.mkdirSync(deskLibrary, { recursive: true });
  fs.writeFileSync(path.join(deskLibrary, 'kiln.json'), JSON.stringify({ format: 'kiln-library', schemaVersion: 1, infrastructureVersion: 2, repositoryId, library: 'workbench' }));
  const approve = (wb: Workbench, id: string) => wb.approve({ id, revision: wb.getItem(id).revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
  const create = (wb: Workbench, name: string, title: string) => { const item = wb.create({ title, kind: 'skill', content: skill(name, `Steps for ${title}.`) }); approve(wb, item.id); return item; };
  const install = (d: Pick<Desktop, 'deployment'>, itemId: string, targetId: string) => d.deployment.installSkill({ itemId, targetId, confirm: true });
  const ids: Record<string, string> = {};
  let editedFile = '';

  const desk = desktop(cloud, 'Integration Desk', deskLibrary, d => {
    for (const [name, title] of [['careful-review', 'Careful review'], ['safe-deploy', 'Safe deploy'], ['private-notes', 'Private notes']]) ids[name] = create(d.wb, name, title).id;
    // The laptop's library is a clone made now, before anything is installed anywhere.
    fs.cpSync(deskLibrary, laptopLibrary, { recursive: true, filter: source => !['.mutation.lock', '.transactions'].includes(path.basename(source)) });
    const agents = d.wb.enroll({ name: 'Codex', root: d.home, provider: 'codex', scope: 'personal', profile: 'Personal' }) as { id: string };
    const claude = d.wb.enroll({ name: 'Claude', root: d.home, provider: 'claude', scope: 'personal', profile: 'Personal' }) as { id: string };
    install(d, ids['careful-review'], agents.id); install(d, ids['careful-review'], claude.id); install(d, ids['safe-deploy'], agents.id); install(d, ids['private-notes'], claude.id);
    // Edited outside Kiln on the desk.
    editedFile = path.join(d.deployment.installations().find(c => c.itemId === ids['safe-deploy'])!.destination, 'SKILL.md');
    fs.appendFileSync(editedFile, 'A local note added outside Kiln.\n');
  });
  const laptop = desktop(cloud, 'Integration Laptop', laptopLibrary, d => {
    // Only the laptop's clone has this skill: from the desk it is account-only.
    ids['translate-docs'] = create(d.wb, 'translate-docs', 'Translate docs').id;
    const agents = d.wb.enroll({ name: 'Codex', root: d.home, provider: 'codex', scope: 'personal', profile: 'Personal' }) as { id: string };
    for (const name of ['careful-review', 'safe-deploy', 'translate-docs']) install(d, ids[name], agents.id);
  });
  const desktops = [desk, laptop];
  const files = () => snapshot(desk.home, laptop.home, deskLibrary, laptopLibrary);
  const filesBefore = files();
  const site = accountSite(cloud, PERSON, EMAIL);
  let laptopDeviceId = '', laptopToken = '', previewTokenSeen: boolean | null = null;

  try {
    await t.test('the checked-in convex/_generated matches what Convex 1.51 generates for convex/', () => {
      assert.deepEqual(cloud.generatedDrift, [], 'run `npx convex dev --once` (or codegen) against a backend and commit convex/_generated');
    });

    await step('start: a configured but signed-out desktop makes no Cloud call and reads no keys', async () => {
      for (const d of desktops) { d.service.start(); assert.equal(status(d), 'signedOut'); }
      await desk.service.refresh().catch(() => {});
      await sleep(300);
      for (const d of desktops) { assert.equal(d.wire.transports, 0, `${d.label} made no transport`); assert.equal(d.box.reads, 0); }
    });

    await step('signed human approval: the account site approves the desk with a fresh, recently verified Clerk session token', async () => {
      const enrolling = await desk.service.enroll({ name: 'Integration Desk' });
      assert.equal(enrolling.status, 'enrolling');
      const { code, keyId } = enrolling as Extract<CloudState, { status: 'enrolling' }>;
      assert.ok(code);
      const url = new URL(desk.urls.at(-1)!);
      assert.equal(url.origin + url.pathname, `${ACCOUNT_URL}/enroll`, 'only the fixed account page is opened');
      const request = url.searchParams.get('request')!;
      // Starting stored nothing: the request is public data under the deployment's MAC, and the code isn't in the link.
      assert.deepEqual((await cloud.tables()).enrollments ?? [], [], 'no request is stored before a person approves it');
      assert.equal([code, code.replace('-', '')].some(form => url.href.includes(form)), false, 'the code is not in the link');
      const issued = readEnrollmentRequest(request);
      assert.equal(issued?.signingKey !== undefined && issued.encryptionKey !== undefined && fingerprintOf({ signingKey: issued.signingKey, encryptionKey: issued.encryptionKey }), keyId, 'the link names the desk’s own keys');
      // The account site shows the fingerprint the desk shows, derived by the server from the same keys.
      const shown = await site.forApproval(request);
      assert.equal(shown?.keyId, keyId);
      assert.equal(shown?.founder, true);
      assert.ok((cloud.clerk.requests.get('/.well-known/openid-configuration') ?? 0) + (cloud.clerk.requests.get('/.well-known/jwks.json') ?? 0) > 0, 'Convex verified the person’s token against the stand-in issuer');

      const wrong = await site.approve(request, code.replace(/^./, c => (c === 'A' ? 'B' : 'A')));
      assert.deepEqual([wrong.ok, wrong.reason, wrong.attemptsLeft], [false, 'code', 4], 'a wrong code is counted, not thrown');
      assert.deepEqual((await cloud.tables()).enrollments ?? [], [], 'a wrong code stores no request either');
      assert.equal(await codeOf(site.approve(request, code, site.signIn({ fva: [30, -1] }))), 'REVERIFICATION_REQUIRED', 'a factor verified 30 minutes ago is not recent');
      assert.equal(await codeOf(site.approve(request, code, site.signIn({ claims: { act: { sub: 'user_admin' } } }))), 'UNAUTHENTICATED', 'nobody impersonating the person');
      const token = site.signIn();
      const approved = await site.approve(request, code, token);
      assert.deepEqual([approved.ok, approved.role, approved.keyId, approved.accountHint], [true, 'founder', keyId, 'a•••@example.com']);
      assert.equal(await codeOf(site.approve(request, code, token)), 'EXPIRED', 'one session token confirms one action');

      await until(() => ready(desk), 'the desk to redeem, open a device session and establish the library key', 30_000, () => JSON.stringify(state(desk)).slice(0, 400));
      assert.equal(connected(desk).account, 'a•••@example.com');
      assert.ok(fs.existsSync(path.join(desk.folder, `device-${connectionKey({ convexUrl: cloud.url, accountUrl: ACCOUNT_URL })}.bin`)), 'the keys are stored through the (stand-in) keyring');
      // Device sessions are ES256 tokens from this deployment's own issuer, checked by Convex against its JWKS route.
      const [head, body] = desk.wire.tokens.at(-1)!.split('.');
      assert.equal(JSON.parse(Buffer.from(head, 'base64url').toString()).alg, 'ES256');
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
      assert.deepEqual([claims.iss, claims.aud], [`${cloud.siteUrl}/device`, 'kiln-device']);
      assert.ok(claims.exp - claims.iat <= 600, 'short sessions');
      // One device session per connection: Convex's cache-only first request is answered "none" by the transport, so the desktop is
      // asked once, forced, for a fresh session, and Convex renews it only shortly before it expires (the refresh step below).
      assert.deepEqual([desk.wire.calls.filter(c => c.name === 'sessions:challenge').length, desk.wire.calls.filter(c => c.name === 'sessions:open').length, desk.wire.fetches], [1, 1, [[desk.wire.transports, true]]], 'one challenge and one session to connect once');
      assert.deepEqual(desk.wire.auth, [[desk.wire.transports, true]]);
    });

    await step('enroll: a second, independent desktop joins the same account and waits to be trusted', async () => {
      const enrolling = await laptop.service.enroll({ name: 'Integration Laptop' });
      const { code, keyId } = enrolling as Extract<CloudState, { status: 'enrolling' }>;
      assert.ok(code);
      const request = new URL(laptop.urls.at(-1)!).searchParams.get('request')!;
      assert.equal((await site.forApproval(request))?.founder, false);
      const approved = await site.approve(request, code);
      assert.deepEqual([approved.ok, approved.role, approved.keyId], [true, 'member', keyId]);
      await until(() => status(laptop) === 'pending' && (state(laptop) as { online: boolean }).online, 'the laptop to wait for trust, online', 30_000, () => JSON.stringify(state(laptop)).slice(0, 300));
      assert.deepEqual([laptop.wire.calls.filter(c => c.name === 'sessions:open').length, laptop.wire.fetches], [1, [[laptop.wire.transports, true]]], 'one device session for the laptop too');
      const stored = (await cloud.tables()).enrollments as { status: string }[];
      assert.deepEqual(stored.map(r => r.status).sort(), ['redeemed', 'redeemed'], 'only approved requests were ever stored, one each');
      await until(() => connected(desk).machines.some(m => m.status === 'pending' && m.keyId === keyIdOf(laptop)), 'the desk to see the waiting laptop live');
      const overview = await site.overview();
      assert.deepEqual(overview.devices.map(d => [d.status, d.keyId]).sort(), [['pending', keyIdOf(laptop)], ['trusted', keyIdOf(desk)]].sort(), 'the account site lists both with the fingerprints each desktop shows');
      // Each desktop reports presence once its session is confirmed (the next heartbeat is minutes away, so this can't be a later one).
      const asked = Date.now();
      await until(async () => (await site.overview()).devices.every(d => d.lastSeenAt !== null), 'both desktops to report presence', 5000, () => `heartbeats sent: desk ${desk.wire.calls.filter(c => c.name === 'devices:heartbeat').length}, laptop ${laptop.wire.calls.filter(c => c.name === 'devices:heartbeat').length}`);
      t.diagnostic(`the laptop's presence reached the account site ${Date.now() - asked} ms after it showed itself online`);
      laptopDeviceId = overview.devices.find(d => d.status === 'pending')!.id;
    });

    await step('confirmation by both peers: the desk trusts the laptop’s fingerprint and the laptop confirms the desk’s', async () => {
      const waiting = connected(desk).machines.find(m => m.status === 'pending')!;
      await desk.service.trust({ deviceId: waiting.id });
      assert.deepEqual(desk.checks.at(-1), { kind: 'admit', keyId: keyIdOf(laptop), addedAt: waiting.addedAt, selfKeyId: keyIdOf(desk) });
      await until(() => status(laptop) === 'confirm', 'the laptop to ask for the desk’s fingerprint', 30_000, () => JSON.stringify(state(laptop)).slice(0, 300));
      const asked = state(laptop) as Extract<CloudState, { status: 'confirm' }>;
      assert.equal(asked.admitter.keyId, keyIdOf(desk), 'the laptop shows the desk’s fingerprint as the desk shows it');
      assert.equal(laptop.wire.calls.some(c => c.name === 'devices:setProfile' || c.name.startsWith('inventories:')), false, 'nothing encrypted is sent before the confirmation');
      await laptop.service.verify({ deviceId: asked.admitter.id });
      assert.equal(laptop.checks.at(-1)!.kind, 'admitter');
      await until(() => ready(laptop), 'the laptop to use the library key', 30_000, () => JSON.stringify(state(laptop)).slice(0, 300));
      await until(() => connected(desk).machines.find(m => !m.self)?.name === 'Integration Laptop' && connected(laptop).machines.find(m => !m.self)?.name === 'Integration Desk', 'each to decrypt the other’s name');
      for (const [d, other] of [[desk, laptop], [laptop, desk]] as const) {
        const seen = connected(d).machines.find(m => !m.self)!;
        assert.deepEqual([seen.status, seen.keyId, seen.platform, seen.appVersion, seen.permission], ['trusted', keyIdOf(other), 'linux', '0.26.0-local', 'view']);
      }
      assert.deepEqual((await site.overview()).devices.map(d => d.status).sort(), ['trusted', 'trusted']);
    });

    await step('one encrypted inventory per machine: each shares what it chose after a preview, and nothing readable reaches the server', async () => {
      const deskPreview = await desk.service.preview(), laptopPreview = await laptop.service.preview();
      // The sharing consent may be bound to its preview (an opaque token from cloud.preview handed back to cloud.share).
      const tokenOf = (preview: unknown) => { const token = (preview as { token?: unknown }).token; return typeof token === 'string' ? { token } : {}; };
      previewTokenSeen = 'token' in tokenOf(deskPreview);
      t.diagnostic(previewTokenSeen ? 'cloud.preview returned a consent token; it is passed to cloud.share' : 'cloud.preview returned no consent token: running against the contract without it');
      assert.deepEqual(deskPreview.locations, ['agents', 'claude']);
      assert.deepEqual(deskPreview.skills.map(s => `${s.name}:${s.locations.join('+')}`).sort(), ['careful-review:agents+claude', 'private-notes:claude', 'safe-deploy:agents']);
      // The desk shares only its agents location (so its Claude-only private notes stay home); the laptop shares everything.
      const deskShared = await desk.service.share({ enabled: true, locations: ['agents'], skills: ['careful-review', 'safe-deploy'], excluded: [], later: false, ...tokenOf(deskPreview) });
      assert.equal(deskShared.status === 'connected' && deskShared.sharing.status, 'shared', `shared means Kiln Cloud confirmed it; state ${JSON.stringify({ online: (deskShared as Connected).online, ready: (deskShared as Connected).ready, error: (deskShared as Connected).error })}; desk log: ${desk.events.slice(-15).join(' | ')}`);
      await laptop.service.share({ enabled: true, locations: ['agents'], skills: laptopPreview.skills.map(s => s.name), excluded: [], later: false, ...tokenOf(laptopPreview) });
      const deskId = selfId(desk), laptopId = selfId(laptop);
      await until(() => connected(desk).comparison.rows.some(r => r.cells[laptopId]?.copies.length) && connected(laptop).comparison.rows.some(r => r.cells[deskId]?.copies.length), 'each to read and decrypt the other’s inventory');

      const tables = await cloud.tables();
      const account = tables.accounts[0] as { keyGeneration: number; rotationNeeded: boolean };
      assert.equal(tables.accounts.length, 1);
      const complete = tables.inventories.filter(i => i.status === 'complete') as { deviceId: string; keyGeneration: number; _id: string }[];
      assert.deepEqual(complete.map(i => i.deviceId).sort(), [deskId, laptopId].sort(), 'exactly one readable inventory per machine');
      assert.equal(tables.inventories.length, 2, 'no abandoned uploads');
      assert.ok(complete.every(i => i.keyGeneration === account.keyGeneration), 'both under the current library key');
      assert.ok(tables.inventoryChunks.length >= 2);
      const stored = JSON.stringify(tables);
      for (const plain of ['Integration Desk', 'Integration Laptop', 'careful-review', 'safe-deploy', 'translate-docs', 'private-notes', 'Careful review', 'Translate docs', 'Private notes', EMAIL, repositoryId, cloud.root, 'A local note'])
        assert.equal(stored.includes(plain), false, `${plain} is not stored in the clear`);
    });

    await step('same displayed drift and remote-only item on both machines', async () => {
      const deskId = selfId(desk), laptopId = selfId(laptop);
      const rowsOf = (d: Desktop) => Object.fromEntries(connected(d).comparison.rows.map(r => [r.key, r])) as Record<string, CloudRow>;
      const onDesk = rowsOf(desk), onLaptop = rowsOf(laptop);
      assert.deepEqual(Object.keys(onDesk).sort(), ['careful-review', 'safe-deploy', 'translate-docs'], 'the desk’s unshared Claude location is not compared anywhere');
      assert.deepEqual(Object.keys(onLaptop).sort(), Object.keys(onDesk).sort());
      for (const rows of [onDesk, onLaptop]) {
        const cells = (key: string) => [rows[key].cells[deskId]?.state, rows[key].cells[laptopId]?.state];
        assert.deepEqual(cells('careful-review'), ['matching', 'matching']);
        assert.equal(rows['careful-review'].drift, false);
        assert.equal(rows['careful-review'].joinedBy, 'identity', 'clones of one library join by item');
        assert.deepEqual(cells('safe-deploy'), ['edited', 'matching'], 'the edit outside Kiln shows on both machines');
        assert.equal(rows['safe-deploy'].drift, true);
        assert.deepEqual(cells('translate-docs'), ['missing', 'matching'], 'the desk lacks the laptop’s skill in the location both share');
        assert.equal(rows['translate-docs'].drift, true);
      }
      assert.equal(onDesk['translate-docs'].inLibrary, false, 'remote-only: not in the desk’s library');
      assert.equal(onLaptop['translate-docs'].inLibrary, true);
      assert.equal(connected(desk).comparison.totals.accountOnly, 1);
      // Apart from which library each machine holds, both machines display exactly the same comparison.
      const neutral = (rows: Record<string, CloudRow>) => Object.fromEntries(Object.entries(rows).map(([k, r]) => [k, { ...r, inLibrary: null }]));
      assert.deepEqual(neutral(onLaptop), neutral(onDesk));
      const totals = (d: Desktop) => ({ ...connected(d).comparison.totals, accountOnly: null });
      assert.deepEqual(totals(laptop), totals(desk));
      assert.deepEqual(connected(laptop).machines.find(m => !m.self)!.sharing?.complete, true, 'the desk shared everything in the location it chose');
    });

    await step('start again: the desk picks up its stored keys and reconnects over a new session without approval', async () => {
      const before = connected(desk).comparison, sessions = desk.wire.tokens.length, challenges = desk.wire.calls.filter(c => c.name === 'sessions:challenge').length;
      desk.restart();
      await until(() => ready(desk) && connected(desk).machines.find(m => !m.self)?.name === 'Integration Laptop' && connected(desk).comparison.rows.some(r => r.cells[selfId(laptop)]?.copies.length), 'the restarted desk to be ready with the laptop’s inventory');
      assert.equal(desk.wire.tokens.length, sessions + 1, 'one new device session');
      assert.equal(desk.wire.calls.filter(c => c.name === 'sessions:challenge').length, challenges + 1);
      assert.equal(desk.wire.calls.filter(c => c.name === 'enrollment:start').length, 1, 'no new enrollment');
      assert.deepEqual(connected(desk).comparison, before);
      assert.equal(connected(desk).sharing.status, 'shared');
    });

    await step('session renewal: Convex renews the device session before it expires, on the same connection, and the desk stays signed in', async () => {
      // Convex renews a session its leeway before it expires: normally 10 seconds before the end of its ten minutes. Here the desk
      // asks for that 4 seconds after each session opens, and sends presence every second, so renewing and using the renewed
      // session both happen within the test.
      desk.live = { refreshLeewaySeconds: CLOUD_LIMITS.sessionTtlSeconds - 4, heartbeatMs: 1000 };
      const from = desk.wire.tokens.length, eventsFrom = desk.events.length;
      desk.restart();
      await until(() => ready(desk), 'the desk to connect', 30_000);
      const index = desk.wire.transports, fetches = () => desk.wire.fetches.filter(([i]) => i === index).map(([, force]) => force);
      await until(() => fetches().length >= 2 && desk.wire.tokens.length >= from + 2, 'Convex to renew the device session', 20_000, () => JSON.stringify({ fetches: fetches(), events: desk.events.slice(-8) }));
      const renewedAt = Date.now(), [first, renewed] = desk.wire.tokens.slice(from, from + 2);
      assert.deepEqual(fetches().slice(0, 2), [true, true], 'one session to connect, then a renewal when Convex asked for it');
      assert.notEqual(renewed, first);
      // Renewed when asked (4 seconds after the first session was confirmed), not late: Convex's cached-session path would time it
      // from a clock skew that counts from process start and renew tens of seconds, or minutes, too late.
      const waited = desk.wire.handedAt[from + 1] - desk.wire.handedAt[from];
      assert.ok(waited >= 3_000 && waited <= 9_000, `renewed ${waited} ms after the first session, about 4 s expected`);
      t.diagnostic(`session renewed ${waited} ms after the first (4 s requested)`);
      const claims = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { sub: string; iat: number; exp: number };
      assert.equal(claims(renewed).sub, claims(first).sub, 'the same device and generation');
      assert.ok(claims(renewed).exp >= claims(first).exp);
      // The renewed session carries the desk's live calls: its presence keeps arriving after the renewal.
      const deskId = selfId(desk);
      await until(async () => ((await site.overview()).devices.find(d => d.id === deskId)?.lastSeenAt ?? 0) > renewedAt, 'a heartbeat over the renewed session', 15_000);
      // Authenticated from the first session on, and never reported lost while renewing. Convex 1.51 reports `true` again each
      // time the server confirms a renewed token (its `hadAuth` check reads the state after scheduling the next refetch), so a
      // renewal can add a `true`; any `false` would mean the desk was signed out in between.
      const reported = desk.wire.auth.filter(([i]) => i === index).map(([, value]) => value);
      assert.ok(reported[0] === true && reported.every(value => value), `authenticated, and never lost across renewals:\n${desk.wire.log.filter(l => l.includes(` #${index} `)).join('\n')}\n${desk.events.slice(eventsFrom).join('\n')}`);
      assert.equal(ready(desk), true);
      assert.equal(desk.events.slice(eventsFrom).some(e => e.startsWith('cloud.session.failed')), false, 'no session request failed');
      // Back to the usual pace for the remaining steps.
      desk.live = {};
      desk.restart();
      await until(() => ready(desk) && connected(desk).comparison.rows.some(r => r.cells[selfId(laptop)]?.copies.length), 'the desk to reconnect at the usual pace');
    });

    await step('revoke an online peer: removing the laptop on the account site signs it out at once, even while connected', async () => {
      assert.equal(ready(laptop), true, 'the laptop is online with a live subscription');
      laptopToken = laptop.wire.tokens.at(-1)!;
      const laptopVault = path.join(laptop.folder, `device-${connectionKey({ convexUrl: cloud.url, accountUrl: ACCOUNT_URL })}.bin`);
      const laptopKeys = JSON.parse(laptop.box.decrypt(fs.readFileSync(laptopVault))) as { deviceId: string; secrets: { signing: Parameters<typeof signStatement>[0] } };
      assert.equal(laptopKeys.deviceId, laptopDeviceId);
      await site.revoke(laptopDeviceId);
      await until(() => status(laptop) === 'signedOut', 'the laptop’s live subscription to report the revocation', 30_000, () => JSON.stringify(state(laptop)).slice(0, 300));
      assert.match((state(laptop) as { notice?: string }).notice ?? '', /removed from your Kiln Cloud account/);
      assert.equal(fs.existsSync(laptopVault), false, 'its keys are deleted');
      assert.equal(fs.existsSync(path.join(laptop.folder, `settings-${connectionKey({ convexUrl: cloud.url, accountUrl: ACCOUNT_URL })}.json`)), false);
      // Its last session, still unexpired, no longer works, and it can't get another.
      const client = new ConvexHttpClient(cloud.url);
      client.setAuth(laptopToken);
      assert.equal(await codeOf(client.query(ref.query('devices:me'), {})), 'DEVICE_REVOKED');
      // Even a correctly signed session request (with the keys it had) gets no new challenge.
      const issuedAt = Date.now(), proof = signStatement(laptopKeys.secrets.signing, 'session.request', { deviceId: laptopDeviceId, issuedAt, audience: DEVICE_AUDIENCE });
      assert.equal(await codeOf(new ConvexHttpClient(cloud.url).mutation(ref.mutation('sessions:challenge'), { deviceId: laptopDeviceId, issuedAt, proof })), 'DEVICE_REVOKED');
    });

    await step('key rotation: the remaining machine renews the library key without the removed one and shares again under it', async () => {
      await until(async () => {
        const tables = await cloud.tables(), account = tables.accounts[0] as { keyGeneration: number; rotationNeeded: boolean };
        const mine = tables.inventories.filter(i => i.status === 'complete') as { keyGeneration: number }[];
        return account.keyGeneration === 2 && !account.rotationNeeded && mine.length === 1 && mine[0].keyGeneration === 2;
      }, 'the desk to rotate the key and re-share under it', 30_000);
      const tables = await cloud.tables(), deskId = selfId(desk);
      assert.deepEqual(tables.keyEnvelopes.filter(e => e.keyGeneration === 2).map(e => e.deviceId), [deskId], 'the new key is wrapped for the desk only');
      assert.equal(tables.keyEnvelopes.some(e => e.deviceId === laptopDeviceId), false, 'the removed machine’s envelopes are gone');
      assert.equal(tables.inventories.some(i => i.deviceId === laptopDeviceId), false, 'and its inventory');
      assert.equal((tables.devices.find(d => d._id === laptopDeviceId) as { status: string }).status, 'revoked');
      const record = JSON.parse(desk.box.decrypt(fs.readFileSync(path.join(desk.folder, `device-${connectionKey({ convexUrl: cloud.url, accountUrl: ACCOUNT_URL })}.bin`))));
      assert.equal(record.keyGeneration, 2, 'the desk keeps the newest generation (rollback protection)');
      await until(() => connected(desk).machines.length === 1 && Object.keys(connected(desk).comparison.rows[0]?.cells ?? {}).length === 1, 'the desk to show itself alone');
      assert.equal(connected(desk).sharing.status, 'shared');
      assert.ok(desk.events.some(e => e.startsWith('cloud.library.rotated')));
    });

    await step('edits untouched: nothing in either library or home folder was installed, removed or rewritten', async () => {
      assert.deepEqual(files(), filesBefore);
      assert.match(fs.readFileSync(editedFile, 'utf8'), /A local note added outside Kiln/);
      const names = [...new Set(desktops.flatMap(d => d.wire.calls.map(c => c.name)))];
      // Recovery continuity is read on connect (its status, live, and its signed history); this test never sets recovery up, so
      // nothing of it is written, and no release (skill sync) function is called at all.
      const reads = new Set(['recovery:status', 'recovery:history']);
      assert.deepEqual(names.filter(n => !/^(enrollment|sessions|devices|inventories):/.test(n) && !reads.has(n)), [], 'the desktops only called Cloud functions');
      assert.deepEqual([...new Set(desktops.flatMap(d => d.wire.calls.filter(c => reads.has(c.name) && c.kind !== 'query' && c.kind !== 'watch').map(c => `${c.kind} ${c.name}`)))], [], 'recovery state was only read');
    });
  } finally {
    for (const d of desktops) await d.close().catch(() => {});
    await sleep(100);
    t.diagnostic(`preview consent token: ${previewTokenSeen === null ? 'not reached' : previewTokenSeen ? 'present (new contract)' : 'absent (old contract)'}`);
    await cloud.close();
  }
  assert.deepEqual(snapshot(generated), generatedBefore, 'the repository’s convex/_generated was not touched');
  assert.deepEqual(globalThis.__kilnLoopbackRefused ?? [], [], 'no connection left this computer');
});
