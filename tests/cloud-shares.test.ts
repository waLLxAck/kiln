/**
 * Guest share links (docs/KILN_CLOUD_SHARING.md), end to end without a network: the share protocol (links, snapshot encoding,
 * sealing), the portable safeguards it relies on, the real Convex functions on convex-test (convex/shares.ts, shareHttp.ts,
 * shareEmail.ts, shareMaintenance.ts) reached by the desktop's owner and guest clients, and the main process's share module
 * (apps/desktop/sharing.ts) with real libraries on two isolated machines.
 *
 * The transactional email provider is never contacted: fetch to it is answered here and recorded, and any other outbound request
 * fails the test. Time is moved by shifting Date.now.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { convexTest } from 'convex-test';
import { makeFunctionReference } from 'convex/server';
import schema from '../convex/schema';
import { asToken, backend as configure, call, challenge, enroll, newDevice, revoke as removeDevice, type Backend, type TestDevice } from './cloud-fixture';
import { TestCloud, type TestTransport } from './cloud-transport';
import { DEVICE_AUDIENCE, toBase64Url, utf8 } from '../packages/protocol/cloud';
import { signStatement } from '../packages/cloud/crypto';
import {
  SHARE_LIMITS, SHARE_PART_TYPE, capabilityVerifier, containsShareLink, decodeSharedSkill, encodeSharedSkill, newShareSecrets, normaliseShareEmail, openShare,
  parseShareFragment, parseShareLink, sealShare, shareLayout, shareLayoutProblem, shareLink, shareSiteUrl, type SharedSkill,
} from '../packages/protocol/shares';
import { createShare, listShares, revokeShare, shareSettings, type OwnerPut, type OwnerSession, type ShareList } from '../packages/cloud/sharing';
import { GuestLink, convexGuestApi, fetchSharedSkill, openLink, requestCode, verifyCode, type GuestApi } from '../packages/cloud/share-guest';
import { Sharing, carriesShareLink } from '../apps/desktop/sharing';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import { HomeFiles } from '../packages/home/service';
import { fileProblems, scanFindings, scrubForPortable } from '../packages/domain/portable';

const here = path.dirname(fileURLToPath(import.meta.url));
const SITE = 'https://account.kiln.test';
const CONVEX = 'https://kiln-test.convex.cloud';
const HOUR = 60 * 60_000, DAY = 24 * HOUR;
process.env.KILN_BILLING_FREE_DEVELOPMENT = '1';
process.env.KILN_ACCOUNT_SITE_URL = SITE;
const EMAIL_ENV = { RESEND_API_KEY: 're_test_KilnFakeKeyForTestsOnly01', KILN_SHARE_EMAIL_FROM: 'Kiln <codes@kiln.test>' };
Object.assign(process.env, EMAIL_ENV);

// The email provider, answered here; any other request leaving the process fails.
type Sent = { url: string; authorization: string; body: { from: string; to: string[]; subject: string; text: string } };
const emails: Sent[] = [];
let emailStatus = 200;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url === 'https://api.resend.com/emails') {
    emails.push({ url, authorization: String((init?.headers as Record<string, string>)?.Authorization ?? ''), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ id: 'email_test' }), { status: emailStatus, headers: { 'Content-Type': 'application/json' } });
  }
  if (/^https?:\/\//.test(url) && !url.startsWith('https://clerk.kiln.test')) throw new Error(`unexpected network request to ${new URL(url).host}`);
  return realFetch(input, init);
}) as typeof fetch;

// Time, moved forward by tests.
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const travel = (ms: number) => { skew += ms; };

let scratch = '';
before(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-shares-')); });
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

// ---------------------------------------------------------------------------------------------------------------------------
// Helpers

const codeOf = (error: unknown) => (error as { code?: unknown })?.code ?? (error as { data?: { code?: unknown } })?.data?.code ?? String((error as Error)?.message ?? error);
async function rejects(promise: Promise<unknown> | (() => unknown), expected: string) {
  try { await (typeof promise === 'function' ? promise() : promise); } catch (error) { assert.equal(codeOf(error), expected, String((error as Error)?.message)); return error as Error; }
  return assert.fail(`expected ${expected}`);
}
const sample = (overrides: Partial<SharedSkill> = {}): SharedSkill => ({
  title: 'Careful review', description: 'Reviews changes with evidence.', tags: ['review'], licence: 'MIT', source: 'https://example.com/skills/careful-review',
  content: '---\nname: careful-review\ndescription: Reviews changes with evidence.\n---\n\n# Procedure\nRead the whole diff first.\n',
  files: [{ path: 'notes.md', bytes: utf8('# Notes\nKeep it short.\n') }, { path: 'scripts/check.sh', bytes: utf8('#!/bin/sh\necho ok\n') }],
  sharedAt: 1_700_000_000_000, ...overrides,
});
/** Every row of an owner's list, working links first. */
const allOf = (list: ShareList) => [...list.active, ...list.history];
const plain = (skill: SharedSkill) => ({ ...skill, files: skill.files.map(f => ({ path: f.path, text: Buffer.from(f.bytes).toString('base64') })) });

/** Every module in convex/, found on disk. */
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
type World = { t: Backend; cloud: TestCloud };
const world = (): World => { configure(); const t = convexTest(schema, modules()); return { t, cloud: new TestCloud(t) }; };

async function tokenFor(t: Backend, device: TestDevice) {
  const { challengeId, nonce } = await challenge(t, device);
  const signature = signStatement(device.secrets.signing, 'session.open', { challengeId, nonce, deviceId: device.id!, audience: DEVICE_AUDIENCE });
  return (await call.action<{ token: string }>(t, 'sessions:open', { challengeId, signature })).token;
}
type Owner = { subject: string; device: TestDevice; token: string; transport: TestTransport; session: OwnerSession; put: OwnerPut; puts: number };
async function owner(w: World, subject: string, device = newDevice()): Promise<Owner> {
  if (!device.id) await enroll(w.t, device, subject);
  const token = await tokenFor(w.t, device);
  const transport = w.cloud.factory(CONVEX) as TestTransport;
  transport.setAuth(async () => token, () => {});
  await transport.authenticate(false);
  const o: Owner = {
    subject, device, token, transport, puts: 0,
    session: { transport, token: async () => token, siteUrl: 'https://kiln-test.convex.site', accountUrl: SITE },
    put: async request => { o.puts++; return (await asToken(w.t, request.token)).fetch(`/shares/part?share=${request.shareId}&index=${request.index}`, { method: 'PUT', body: request.body as unknown as BodyInit }); },
  };
  return o;
}
type Guest = GuestApi & { calls: string[] };
function guest(t: Backend, origin = SITE): Guest {
  const calls: string[] = [];
  return {
    calls,
    open: args => { calls.push('open'); return call.mutation(t, 'shares:open', args); },
    requestCode: args => { calls.push('requestCode'); return call.action(t, 'shares:requestCode', args); },
    verifyCode: args => { calls.push('verifyCode'); return call.action(t, 'shares:verifyCode', args); },
    part: args => { calls.push('part'); return t.fetch('/shares/part', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(args) }); },
  };
}
const make = (o: Owner, options: { skill?: SharedSkill; lifetimeMs?: number; email?: string | null } = {}) =>
  createShare({ session: o.session, put: o.put, skill: options.skill ?? sample(), lifetimeMs: options.lifetimeMs ?? 7 * DAY, email: options.email ?? null, retryMs: 1 });
async function download(api: GuestApi, link: string, grant?: string) {
  const { secrets } = parseShareLink(link)!;
  const opened = await openLink(api, secrets, grant);
  assert.equal(opened.state, 'active');
  if (opened.state !== 'active' || !opened.layout) throw new Error('no layout');
  return fetchSharedSkill(api, secrets, opened.layout, grant);
}
const part = (api: Guest, link: string, index: number, grant?: string) => api.part({ capability: parseShareLink(link)!.secrets.capability, index, ...(grant ? { grant } : {}) });
const sweep = (t: Backend) => (t.mutation as any)(makeFunctionReference<'mutation'>('shareMaintenance:sweep'), {});
async function settleEmail(t: Backend) { await new Promise(resolve => setTimeout(resolve, 30)); await t.finishInProgressScheduledFunctions(); }
async function stored(t: Backend) {
  return t.run(async ctx => {
    const out: Record<string, unknown[]> = {};
    for (const table of ['shares', 'shareParts', 'shareCodes', 'shareGrants', 'shareUsage', 'shareCursors', 'rateLimits', 'audit'] as const) out[table] = await ctx.db.query(table).collect();
    out.scheduled = await ctx.db.system.query('_scheduled_functions').collect();
    out.storage = await ctx.db.system.query('_storage').collect();
    return out;
  });
}
async function storageText(t: Backend) {
  return t.run(async ctx => {
    let text = '';
    for (const file of await ctx.db.system.query('_storage').collect()) { const blob = await ctx.storage.get(file._id); if (blob) text += Buffer.from(await blob.arrayBuffer()).toString('latin1'); }
    return text;
  });
}

// ---------------------------------------------------------------------------------------------------------------------------
// Protocol

test('a link holds two independent random secrets in its fragment only; parsing is strict and finds no partial or foreign link', () => {
  const a = newShareSecrets(), b = newShareSecrets();
  assert.notEqual(a.capability, a.key); assert.notEqual(a.capability, b.capability); assert.notEqual(a.key, b.key);
  const link = shareLink(SITE, a);
  assert.match(link, /^https:\/\/account\.kiln\.test\/share\/#k1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(parseShareLink(link), { origin: SITE, secrets: a });
  assert.deepEqual(parseShareFragment(new URL(link).hash), a);
  assert.equal(new URL(link).pathname + new URL(link).search, '/share/', 'nothing secret before the fragment');
  const last = a.capability[42];
  for (const bad of [
    link.replace('#k1.', '#k2.'), link.slice(0, -1), `${link}x`, link.replace('/share/', '/shares/'), link.replace('https://', 'http://'),
    link.replace('https://', 'https://user:pw@'), link.replace('/share/#', '/share/?x=1#'), `https://account.kiln.test/share/#k1.${a.capability}.${a.capability}`,
    // Not canonical: the last character of a 32-byte value carries 2 unused bits, so B or C never ends a canonical secret.
    `https://account.kiln.test/share/#k1.${a.capability.slice(0, 42)}${last === 'B' ? 'C' : 'B'}.${a.key}`,
  ]) assert.equal(parseShareLink(bad), null, bad);
  assert.equal(parseShareLink(link.replace('https://account.kiln.test', 'http://127.0.0.1:5175'))?.origin, 'http://127.0.0.1:5175', 'loopback HTTP for development');
  assert.equal(containsShareLink(`Hey, try this: ${link} thanks`), true);
  assert.equal(containsShareLink(link.slice(0, -10)), false);
  assert.equal(carriesShareLink({ content: `notes ${link}`, title: 'x' }), true, 'the main process sees a link anywhere in a request');
  assert.equal(carriesShareLink({ content: 'https://account.kiln.test/share/ is the page' }), false);
  assert.equal(shareSiteUrl(CONVEX), 'https://kiln-test.convex.site');
  assert.equal(shareSiteUrl('http://127.0.0.1:3210'), 'http://127.0.0.1:3211');
  assert.equal(shareSiteUrl('https://evil.example.com'), null);
  assert.equal(capabilityVerifier(a.capability).length, 64);
  assert.notEqual(capabilityVerifier(a.capability), capabilityVerifier(b.capability));
});

test('a snapshot encodes canonically, decodes only what a correct encoder writes, and carries nothing about its sender', () => {
  const skill = sample();
  const bytes = encodeSharedSkill(skill);
  assert.deepEqual(plain(decodeSharedSkill(bytes)), plain(skill));
  assert.deepEqual(encodeSharedSkill(decodeSharedSkill(bytes)), bytes, 'one snapshot, one encoding');
  const manifest = Buffer.from(bytes).toString('utf8');
  for (const absent of ['collection', 'itemId', 'revision', 'library', 'account', 'device']) assert.equal(manifest.includes(`"${absent}"`), false, absent);
  const flip = (at: number) => { const copy = bytes.slice(); copy[at] ^= 1; return copy; };
  assert.throws(() => decodeSharedSkill(flip(0)), /not a shared Kiln skill/);
  assert.throws(() => decodeSharedSkill(flip(4)), (e: Error & { code?: string }) => e.code === 'SHARE_VERSION_UNSUPPORTED');
  assert.throws(() => decodeSharedSkill(flip(bytes.length - 1)), (e: Error & { code?: string }) => e.code === 'SHARE_TAMPERED', 'a changed file byte');
  assert.throws(() => decodeSharedSkill(new Uint8Array([...bytes, 0])), (e: Error & { code?: string }) => e.code === 'SHARE_INVALID', 'trailing bytes');
  assert.throws(() => decodeSharedSkill(bytes.slice(0, bytes.length - 1)), (e: Error & { code?: string }) => e.code === 'SHARE_INVALID', 'cut short');
  for (const files of [
    [{ path: '../escape.md', bytes: utf8('x') }], [{ path: 'SKILL.md/nested.txt', bytes: utf8('x') }], [{ path: 'skill.md', bytes: utf8('x') }],
    [{ path: 'b.md', bytes: utf8('x') }, { path: 'a.md', bytes: utf8('x') }], [{ path: 'A.md', bytes: utf8('x') }, { path: 'a.md', bytes: utf8('x') }],
  ]) assert.throws(() => encodeSharedSkill(sample({ files })), (e: Error & { code?: string }) => e.code === 'SHARE_INVALID', JSON.stringify(files.map(f => f.path)));
  assert.throws(() => encodeSharedSkill(sample({ source: '/Users/ada/skills/x' })), /source/);
  assert.throws(() => encodeSharedSkill(sample({ files: [{ path: 'big.bin', bytes: new Uint8Array(SHARE_LIMITS.fileBytes + 1) }] })), /25 MiB/);
});

test('sealing authenticates everything and binds the link: another key, another link or any changed byte fails the same way', async () => {
  const secrets = newShareSecrets(), other = newShareSecrets(), plainBytes = encodeSharedSkill(sample());
  const sealed = await sealShare(plainBytes, secrets);
  assert.deepEqual(await openShare(sealed, secrets), plainBytes);
  const again = await sealShare(plainBytes, secrets);
  assert.notDeepEqual(again, sealed, 'a fresh salt and nonce every time');
  const failures: Error[] = [];
  failures.push(await rejects(openShare(sealed, { ...secrets, key: other.key }), 'SHARE_DECRYPT_FAILED'));
  failures.push(await rejects(openShare(sealed, { ...secrets, capability: other.capability }), 'SHARE_DECRYPT_FAILED'));
  for (const at of [5, 40, 60, sealed.length - 1]) { const copy = sealed.slice(); copy[at] ^= 0x80; failures.push(await rejects(openShare(copy, secrets), 'SHARE_DECRYPT_FAILED')); }
  await rejects(openShare(sealed.slice(0, 40), secrets), 'SHARE_INVALID');
  for (const error of failures) for (const secret of [secrets.key, secrets.capability, other.key]) assert.equal(String(error.message).includes(secret) || String(error.stack).includes(secret), false, 'no fault names a secret');
  const layout = shareLayout(new Uint8Array(SHARE_LIMITS.partBytes * 2 + 5));
  assert.deepEqual(layout.parts.map(p => p.bytes.length), [SHARE_LIMITS.partBytes, SHARE_LIMITS.partBytes, 5]);
  assert.equal(shareLayoutProblem(layout.size, layout.parts.map(p => p.sha256), layout.digest), null);
  assert.notEqual(shareLayoutProblem(layout.size - 1, layout.parts.map(p => p.sha256), layout.digest), null);
  assert.notEqual(shareLayoutProblem(layout.size, layout.parts.map(p => p.sha256).reverse(), layout.digest), null);
  assert.equal(normaliseShareEmail('  Ada.Lovelace@Example.COM '), 'ada.lovelace@example.com');
  for (const bad of ['ada', 'ada@', '@example.com', 'ada@example', 'a b@example.com', 'ada@@example.com', 'ada@exa_mple.com', `${'a'.repeat(65)}@example.com`]) assert.equal(normaliseShareEmail(bad), null, bad);
});

// ---------------------------------------------------------------------------------------------------------------------------
// Portable safeguards (bundles and share links use the same checks)

test('portable checks: a file under SKILL.md, synthetic provider keys, webhook secrets and private metadata are caught; credential files never travel', () => {
  assert.deepEqual(fileProblems({ 'SKILL.md/nested.txt': 'YQ==' }).map(p => p.code), ['NAME_COLLISION']);
  assert.deepEqual(fileProblems({ 'skill.MD/x.txt': 'YQ==' }).map(p => p.code), ['NAME_COLLISION']);
  assert.deepEqual(fileProblems({ 'content.md/x.txt': 'YQ==' }).map(p => p.code), ['NAME_COLLISION']);
  assert.deepEqual(fileProblems({ 'docs/SKILL.md': 'YQ==' }), [], 'a nested SKILL.md elsewhere is an ordinary file');
  const key = 'rkcs_' + 'test_' + 'x'.repeat(25), hook = 'whsec_' + 'Q2xhc3NpY1dlYmhvb2tTZWNyZXQ0Mg';
  const findings = scanFindings(`Use ${key} and sign with ${hook}.`, {});
  assert.deepEqual(findings.map(f => f.label).sort(), ['API key', 'Webhook signing secret']);
  assert.equal(JSON.stringify(findings).includes('x'.repeat(25)) || JSON.stringify(findings).includes('Q2xhc3NpY1dlYmhvb2tTZWNyZXQ0Mg'), false, 'findings never repeat a secret');
  const meta = scanFindings('Plain text.', {}, { source: 'https://ada:hunter2pass@github.com/acme/skills', description: `Needs ${key}` });
  assert.deepEqual(meta.map(f => f.path).sort(), ['metadata:description', 'metadata:source']);
  const scrubbed = scrubForPortable({ title: 't', kind: 'skill', description: '', tags: [], collection: '', source: '', licence: 'MIT', content: 'x', files: { '.env': 'YQ==', '.env.production': 'YQ==', 'keys/id_ed25519': 'YQ==', 'id_ed25519.pub': 'YQ==', '.env.example': 'YQ==', 'service-account.json': 'YQ==', 'notes.md': 'YQ==' } });
  assert.deepEqual(Object.keys(scrubbed.value.files).sort(), ['.env.example', 'id_ed25519.pub', 'notes.md']);
});

test('portable checks: a URL with a password is a finding unless its host is a reserved example that can never be real', () => {
  const flagged = (text: string) => scanFindings(text, {}).filter(f => f.kind === 'connection-string').length;
  for (const text of [
    "url: 'https://user:secret@maps.example/?key=map-secret&x=42#fragment'", 'https://user:secret@maps.example', 'See https://user:secret@example.com.', '[docs](https://user:secret@www.example.org)',
    'postgres://user:secret@db.example.net:5432/app', 'HTTPS://user:secret@API.EXAMPLE.COM/v1', 'redis://user:secret@cache.test:6379', 'amqp://user:secret@queue.invalid, then',
    'https://user:secret@maps.example @ada', 'https://user:secret@maps.example https://user:secret@example.com/x', '`https://user:secret@maps.example`',
  ]) assert.equal(flagged(text), 0, text);
  for (const text of [
    // Real hosts, and local ones, where a password can be real.
    'postgres://user:hunter2@db.acme.com/app', 'postgres://user:hunter2@localhost:5432/app', 'postgres://user:hunter2@10.0.0.4/app', 'postgres://user:hunter2@test:5432/app', 'postgres://user:hunter2@example/app',
    // Names that only look reserved.
    'https://user:hunter2@example.com.acme.io', 'https://user:hunter2@notexample.com', 'https://user:hunter2@my-example.com/x', 'https://user:hunter2@example.community', 'https://user:hunter2@db.testing/x',
    'https://user:hunter2@acme.com/?next=maps.example', 'https://user:hunter2@example.com${SUFFIX}/x', 'https://user:hunter2@example.com{suffix}/x',
    // The reserved name is part of an unescaped password, or one host of several.
    'postgres://user:hunter2@example.com@db.acme.com/app', 'postgres://user:hunter2@example.com/9@db.acme.com/app', 'mongodb://user:hunter2@a.example:27017,db.acme.com:27017/app',
    // Too much text after the reserved name to tell whether a later `@` names the real host.
    'https://user:hunter2@example.com]' + 'a'.repeat(200) + '@db.acme.com/app',
    // A real one next to an example is still found.
    'https://user:secret@maps.example,https://ada:hunter2@acme.com',
  ]) assert.equal(flagged(text), 1, text);
  assert.deepEqual(scanFindings('https://user:secret@maps.example/a\npostgres://ada:hunter2@db.acme.com/app', {}).map(f => [f.kind, f.line]), [['connection-string', 2]]);
});

// ---------------------------------------------------------------------------------------------------------------------------
// Server

test('a paid, trusted machine makes a link; a guest with no account opens it; Kiln Cloud keeps nothing that opens or names it', async () => {
  const w = world(), ada = await owner(w, 'user_ada'), api = guest(w.t);
  assert.deepEqual(await shareSettings(ada.session), { canShare: true, emailCodes: true, lifetimeDays: [1, 3, 7, 14, 30], defaultLifetimeDays: 7, maxBytes: SHARE_LIMITS.maxBytes });
  const made = await make(ada);
  assert.equal(made.restricted, false);
  assert.ok(Math.abs(made.expiresAt - (Date.now() + 7 * DAY)) < 60_000);
  const received = await download(api, made.link);
  assert.deepEqual(plain(received), plain(sample()), 'byte for byte');

  const { secrets } = parseShareLink(made.link)!;
  const all = await stored(w.t), text = JSON.stringify(all) + await storageText(w.t);
  for (const secret of [made.link, secrets.capability, secrets.key, 'Careful review', 'Read the whole diff', 'Keep it short', 'example.com/skills']) assert.equal(text.includes(secret), false, `the server never holds ${secret.slice(0, 20)}`);
  const share = (all.shares as { verifier: string; status: string; emailKey: unknown }[])[0];
  assert.equal(share.verifier, capabilityVerifier(secrets.capability));
  assert.equal(share.status, 'active'); assert.equal(share.emailKey, null);
  assert.equal((all.storage as { contentType?: string }[]).every(f => f.contentType === SHARE_PART_TYPE), true, 'its own storage domain');

  const [row] = (await listShares(ada.session)).active;
  assert.equal(row.shareId, made.shareId); assert.equal(row.state, 'active'); assert.equal(row.opens, 1); assert.equal(row.downloads, 1); assert.equal(row.mine, true);
  assert.equal(JSON.stringify(row).includes(secrets.capability), false);

  // Answers carry no CORS permission for any other site, and never cache.
  const foreign = await part(guest(w.t, 'https://evil.example'), made.link, 0);
  assert.equal(foreign.status, 200);
  assert.equal(foreign.headers.get('access-control-allow-origin'), null, 'another site’s page can’t read it');
  assert.equal(foreign.headers.get('cache-control'), 'no-store'); assert.equal(foreign.headers.get('referrer-policy'), 'no-referrer');
  const own = await part(api, made.link, 0);
  assert.equal(own.headers.get('access-control-allow-origin'), SITE);
  assert.equal((await w.t.fetch('/shares/part', { method: 'OPTIONS', headers: { Origin: SITE } })).status, 204);
  assert.equal((await w.t.fetch('/shares/part', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await w.t.fetch('/shares/part', { method: 'GET' })).status >= 400, true, 'no GET: a capability never goes in a URL');
});

test('tampering anywhere is refused: changed parts, a changed layout, another link’s ciphertext, a wrong key', async () => {
  const w = world(), ada = await owner(w, 'user_ada'), api = guest(w.t);
  const first = await make(ada), second = await make(ada, { skill: sample({ title: 'Other skill' }) });
  const flipped: Guest = { ...api, part: async args => { const r = await api.part(args); const bytes = new Uint8Array(await r.arrayBuffer()); bytes[bytes.length - 3] ^= 1; return new Response(bytes, { status: 200 }); } };
  await rejects(download(flipped, first.link), 'TAMPERED');
  const relaid: Guest = { ...api, open: async args => ({ ...(await api.open(args) as object), digest: '0'.repeat(64) }) };
  await rejects(download(relaid, first.link), 'TAMPERED');
  // The server serves the other link's (valid, untouched) ciphertext and layout for this link's capability.
  const swapped: Guest = {
    ...api,
    open: async args => api.open({ ...args, capability: parseShareLink(second.link)!.secrets.capability }),
    part: async args => api.part({ ...args, capability: parseShareLink(second.link)!.secrets.capability }),
  };
  await rejects(download(swapped, first.link), 'SHARE_DECRYPT_FAILED');
  const { secrets } = parseShareLink(first.link)!;
  await rejects(download(api, shareLink(SITE, { capability: secrets.capability, key: newShareSecrets().key })), 'SHARE_DECRYPT_FAILED');
  await rejects(download(api, shareLink(SITE, newShareSecrets())), 'NOT_FOUND');
  const truncated: Guest = { ...api, part: async args => { const r = await api.part(args); return new Response((await r.arrayBuffer()).slice(1), { status: 200 }); } };
  await rejects(download(truncated, first.link), 'TAMPERED');
});

test('isolation: another account sees, revokes and writes nothing of this one; a waiting machine can’t share; releases never touch share parts', async () => {
  const w = world(), ada = await owner(w, 'user_ada'), bob = await owner(w, 'user_bob');
  const made = await make(ada);
  assert.deepEqual(allOf(await listShares(bob.session)), []);
  await rejects(revokeShare(bob.session, made.shareId), 'NOT_FOUND');
  // Bob can't add a part to Ada's upload.
  const begun = await ada.transport.mutation('shares:begin', { verifier: '1'.repeat(64), ...layoutOf(new Uint8Array(10)), lifetimeMs: DAY, email: null }) as { shareId: string };
  const intruder = await (await asToken(w.t, bob.token)).fetch(`/shares/part?share=${begun.shareId}&index=0`, { method: 'PUT', body: new Uint8Array(10) as unknown as BodyInit });
  assert.equal(intruder.status, 404);
  // A second machine of Ada's account, not yet trusted, can't make a link.
  const laptop = newDevice();
  await enroll(w.t, laptop, 'user_ada');
  const waiting = await owner(w, 'user_ada', laptop);
  await rejects(make(waiting), 'DEVICE_NOT_TRUSTED');
  // Release clean-up leaves share parts alone.
  travel(2 * HOUR);
  await (w.t.mutation as any)(makeFunctionReference<'mutation'>('releaseMaintenance:sweep'), {});
  travel(-2 * HOUR);
  assert.deepEqual(plain(await download(guest(w.t), made.link)), plain(sample()));
});
function layoutOf(bytes: Uint8Array) { const l = shareLayout(bytes); return { size: l.size, parts: l.parts.map(p => p.sha256), digest: l.digest }; }

test('guest replies are untrusted, including errors, verification flags, grants, cooldowns and bodies', async () => {
  const secrets = newShareSecrets(), email = 'lin@example.com', code = 'ABCD-1234';
  const echoed = [shareLink(SITE, secrets), email, code].join(' ');
  const layout = { ...layoutOf(new Uint8Array([1])), partBytes: SHARE_LIMITS.partBytes };
  const active = { state: 'active', verified: false, restricted: true, emailCodes: true, expiresAt: Date.now() + DAY };
  const api: GuestApi = {
    open: async () => ({ state: 'revoked', message: echoed }),
    requestCode: async () => { throw { data: { code: echoed, message: echoed } }; },
    verifyCode: async () => { throw { data: { code: 'INVALID_INPUT', message: echoed } }; },
    part: async () => Response.json({ code: 'UNAVAILABLE', message: echoed }, { status: 503 }),
  };
  const errors = [
    await openLink(api, secrets),
    await rejects(requestCode(api, secrets, email), 'UNAVAILABLE'),
    await rejects(verifyCode(api, secrets, email, code), 'INVALID_INPUT'),
    await rejects(fetchSharedSkill(api, secrets, layout), 'UNAVAILABLE'),
  ];
  for (const value of errors) {
    const shown = JSON.stringify(value) + String(value);
    for (const text of [secrets.capability, secrets.key, code, email]) assert.ok(!shown.includes(text));
  }
  for (const open of [{ ...active, ...layout }, { ...active, verified: true, ...layout }, { ...active, partBytes: 42 },
    { ...active, verified: true, restricted: false, ...layout }, { ...active, expiresAt: Number.MAX_SAFE_INTEGER }]) {
    await rejects(openLink({ ...api, open: async () => open }, secrets), 'UNEXPECTED');
  }
  assert.equal((await openLink({ ...api, open: async () => ({ ...active, expiresAt: Date.now() - 1 }) }, secrets)).state, 'expired');
  for (const retryAfterMs of [-1, 0.5, Number.MAX_SAFE_INTEGER]) {
    await rejects(requestCode({ ...api, requestCode: async () => ({ ok: true, retryAfterMs, expiresInMs: SHARE_LIMITS.codeTtlMs }) }, secrets, email), 'UNEXPECTED');
  }
  const grant = newShareSecrets().capability;
  await rejects(verifyCode({ ...api, verifyCode: async () => ({ grant, expiresAt: Date.now() - 1 }) }, secrets, email, code), 'UNAUTHENTICATED');
  for (const invalid of [grant.slice(0, 42) + '_', secrets.key, secrets.capability]) {
    await rejects(verifyCode({ ...api, verifyCode: async () => ({ grant: invalid, expiresAt: active.expiresAt }) }, secrets, email, code), 'UNEXPECTED');
  }
  let cancelled = false;
  const oversized = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(2)); }, cancel() { cancelled = true; } });
  await rejects(fetchSharedSkill({ ...api, part: async () => new Response(oversized) }, secrets, layout), 'TAMPERED');
  assert.ok(cancelled, 'an oversized stream is stopped before the rest is read');
  const interrupted = new ReadableStream({ start(controller) { controller.error(new Error(echoed)); } });
  const fault = await rejects(fetchSharedSkill({ ...api, part: async () => new Response(interrupted) }, secrets, layout), 'UNAVAILABLE');
  assert.ok(!fault.message.includes(email));
});

test('guest RPCs and part requests never redirect or send credentials, referrers or a key', async () => {
  const secrets = newShareSecrets(), site = shareSiteUrl(CONVEX)!;
  const calls: { url: string; init: RequestInit }[] = [];
  const api = convexGuestApi(CONVEX, site, async (url, init) => {
    calls.push({ url: String(url), init: init! });
    return Response.json({ status: 'success', value: null, logLines: [] });
  });
  const capability = secrets.capability, email = 'lin@example.com';
  const stop = new AbortController();
  await api.open({ capability }, stop.signal);
  await api.requestCode({ capability, email }, stop.signal);
  await api.verifyCode({ capability, email, code: 'ABCD-1234' }, stop.signal);
  await api.part({ capability, index: 0 }, stop.signal);
  stop.abort();
  assert.deepEqual(calls.map(c => c.url), [`${CONVEX}/api/mutation`, `${CONVEX}/api/action`, `${CONVEX}/api/action`, `${site}/shares/part`]);
  for (const { init } of calls) {
    assert.deepEqual([init.method, init.redirect, init.credentials, init.referrerPolicy, init.cache], ['POST', 'error', 'omit', 'no-referrer', 'no-store']);
    assert.ok(init.signal?.aborted);
    assert.ok(String(init.body).includes(capability) && !JSON.stringify(init).includes(secrets.key));
  }
});

test('expiry: a link stops at its time on every part, even mid-download; the sweep frees its storage and later its record', async () => {
  const w = world(), ada = await owner(w, 'user_ada'), api = guest(w.t);
  const made = await make(ada, { lifetimeMs: HOUR });
  assert.equal((await part(api, made.link, 0)).status, 200);
  travel(HOUR + 1000);
  try {
    assert.deepEqual(await openLink(api, parseShareLink(made.link)!.secrets), { state: 'expired', message: 'This link has expired. Ask the person who shared it for a new one.' });
    const late = await part(api, made.link, 0);
    assert.equal(late.status, 410); assert.equal((await late.json() as { code: string }).code, 'EXPIRED');
    const before = (await stored(w.t)).storage.length;
    assert.ok(before > 0);
    await sweep(w.t);
    const after = await stored(w.t);
    assert.equal(after.storage.length, 0, 'parts deleted');
    assert.equal((after.shareUsage[0] as { storedBytes: number; live: number }).storedBytes, 0);
    assert.equal((after.shareUsage[0] as { live: number }).live, 0);
    assert.equal(allOf(await listShares(ada.session))[0].state, 'expired', 'the owner still sees what happened');
    // Revoking an expired link still records the revocation, and it stays revoked.
    await revokeShare(ada.session, made.shareId);
    assert.equal(allOf(await listShares(ada.session))[0].state, 'revoked');
    travel(SHARE_LIMITS.keepRecordsMs + DAY);
    await sweep(w.t);
    assert.deepEqual(allOf(await listShares(ada.session)), []);
    await rejects(openLink(api, parseShareLink(made.link)!.secrets), 'NOT_FOUND');
  } finally { skew = 0; }
});

test('revocation: immediate for opens and every further part, storage freed at once, kept as revoked past expiry; works without paying', async () => {
  const w = world(), ada = await owner(w, 'user_ada'), api = guest(w.t);
  const made = await make(ada, { lifetimeMs: DAY });
  const { secrets } = parseShareLink(made.link)!;
  const opened = await openLink(api, secrets);
  assert.equal(opened.state, 'active');
  await revokeShare(ada.session, made.shareId);
  assert.equal((await openLink(api, secrets)).state, 'revoked');
  // A guest that already had the layout can't fetch another part.
  const late = await part(api, made.link, 0);
  assert.equal(late.status, 410);
  await rejects(fetchSharedSkill(api, secrets, (opened as { layout: { size: number; parts: string[]; digest: string } }).layout), 'EXPIRED');
  assert.equal((await stored(w.t)).storage.length, 0, 'parts deleted with the revocation');
  travel(2 * DAY);
  try {
    await sweep(w.t);
    assert.equal((await openLink(api, secrets)).state, 'revoked', 'never reads as merely expired');
    assert.equal(allOf(await listShares(ada.session))[0].state, 'revoked');
  } finally { skew = 0; }

  // Without a subscription: no new links, but listing and revoking still work, and existing links stop serving.
  const kept = await make(ada);
  delete process.env.KILN_BILLING_FREE_DEVELOPMENT;
  try {
    await rejects(make(ada), 'PAYMENT_REQUIRED');
    assert.equal((await shareSettings(ada.session)).canShare, false);
    assert.equal((await openLink(api, parseShareLink(kept.link)!.secrets)).state, 'unavailable');
    assert.equal((await part(api, kept.link, 0)).status, 503);
    assert.equal(allOf(await listShares(ada.session)).length, 2);
    await revokeShare(ada.session, kept.shareId);
  } finally { process.env.KILN_BILLING_FREE_DEVELOPMENT = '1'; }
  assert.equal((await openLink(api, parseShareLink(kept.link)!.secrets)).state, 'revoked');
});

test('removing the machine that made a link stops it for guests', async () => {
  const w = world(), ada = await owner(w, 'user_ada'), api = guest(w.t);
  const made = await make(ada);
  await removeDevice(w.t, 'user_ada', ada.device.id!);
  assert.equal((await openLink(api, parseShareLink(made.link)!.secrets)).state, 'unavailable');
  assert.equal((await part(api, made.link, 0)).status, 503);
});

test('email restriction: nothing about the skill until a code typed by that address; no enumeration, no relay, nothing kept in the clear', async () => {
  emails.length = 0;
  const w = world(), ada = await owner(w, 'user_ada'), api = guest(w.t);
  const made = await make(ada, { email: '  Grace@Example.com ' });
  const other = await make(ada, { email: 'grace@example.com', skill: sample({ title: 'Second' }) });
  const { secrets } = parseShareLink(made.link)!;
  const opened = await openLink(api, secrets);
  assert.deepEqual({ ...opened, expiresAt: 0 }, { state: 'active', restricted: true, verified: false, expiresAt: 0, emailCodes: true, layout: null }, 'no size, parts or digest before the code');
  const blocked = await part(api, made.link, 0);
  assert.equal(blocked.status, 401);

  // A wrong address hears exactly what the right one does, and no email is sent.
  const wrong = await requestCode(api, secrets, 'mallory@example.com');
  await settleEmail(w.t);
  assert.equal(emails.length, 0);
  const right = await requestCode(api, secrets, 'GRACE@example.com');
  assert.deepEqual(wrong, right);
  await settleEmail(w.t);
  assert.equal(emails.length, 1);
  const email = emails[0];
  assert.equal(email.authorization, `Bearer ${EMAIL_ENV.RESEND_API_KEY}`);
  assert.deepEqual(email.body.to, ['grace@example.com']); assert.equal(email.body.from, EMAIL_ENV.KILN_SHARE_EMAIL_FROM);
  const code = /([0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4})/.exec(email.body.text)![1], codes = [code];
  for (const secret of [secrets.capability, secrets.key, made.link, 'Careful review', 'account.kiln.test', 'http']) assert.equal(JSON.stringify(email.body).includes(secret), false, `the email never holds ${secret.slice(0, 12)}`);
  // Asking again within a minute sends nothing new.
  await requestCode(api, secrets, 'grace@example.com'); await settleEmail(w.t);
  assert.equal(emails.length, 1);

  // Nothing stored or scheduled holds the address or the code.
  const all = JSON.stringify(await stored(w.t));
  for (const secret of ['grace@example.com', 'Grace@Example.com', code, code.replace('-', '')]) assert.equal(all.includes(secret), false, `kept nowhere: ${secret}`);

  // Wrong codes count; the fifth wrong try ends the code, and then even the right one fails.
  await rejects(verifyCode(api, secrets, 'grace@example.com', 'AAAA-AAAA'), 'INVALID_INPUT');
  await rejects(verifyCode(api, secrets, 'mallory@example.com', code), 'INVALID_INPUT');
  for (let i = 0; i < 4; i++) await rejects(verifyCode(api, secrets, 'grace@example.com', 'BBBB-BBBB'), 'INVALID_INPUT');
  await rejects(verifyCode(api, secrets, 'grace@example.com', code), 'INVALID_INPUT');

  travel(61_000);
  try {
    await requestCode(api, secrets, 'grace@example.com'); await settleEmail(w.t);
    assert.equal(emails.length, 2);
    const fresh = /([0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4})/.exec(emails[1].body.text)![1];
    codes.push(fresh);
    const granted = await verifyCode(api, secrets, ' Grace@example.COM', fresh.toLowerCase());
    await rejects(verifyCode(api, secrets, 'grace@example.com', fresh), 'INVALID_INPUT', );
    assert.deepEqual(plain(await download(api, made.link, granted.grant)), plain(sample()));
    // A grant opens its own link only.
    assert.equal((await part(api, other.link, 0, granted.grant)).status, 401);
    assert.equal((await openLink(api, parseShareLink(other.link)!.secrets, granted.grant) as { verified: boolean }).verified, false);
    // Revocation ends the grant too.
    await revokeShare(ada.session, made.shareId);
    assert.equal((await part(api, made.link, 0, granted.grant)).status, 410);
    assert.equal(JSON.stringify(await stored(w.t)).includes(granted.grant), false);
  } finally { skew = 0; }

  // The scheduler's record of a delivery is sealed.
  const scheduled = (await stored(w.t)).scheduled as { args: unknown[] }[];
  assert.ok(scheduled.length >= 2);
  for (const job of scheduled) {
    const args = JSON.stringify(job.args);
    for (const secret of ['grace', 'Grace', '@', ...codes, ...codes.map(c => c.replace('-', ''))]) assert.equal(args.includes(secret), false, `no ${secret} in scheduled arguments`);
  }
});

test('email codes are limited per link, per address and per account, and never fail open when the provider is off', async () => {
  emails.length = 0;
  const w = world(), ada = await owner(w, 'user_ada'), api = guest(w.t);
  const made = await make(ada, { email: 'grace@example.com' });
  const { secrets } = parseShareLink(made.link)!;
  for (let i = 0; i < SHARE_LIMITS.emailRequestsPerHour; i++) await requestCode(api, secrets, i % 2 ? 'grace@example.com' : `x${i}@example.com`);
  await rejects(requestCode(api, secrets, 'grace@example.com'), 'RATE_LIMITED');
  await settleEmail(w.t);
  assert.equal(emails.length, 1, 'the cooldown held while the limit counted every request');

  // A failing provider: the guest hears the same; nothing leaks into the answer.
  emailStatus = 500;
  try {
    const failing = await make(ada, { email: 'lin@example.com' });
    const answer = await requestCode(api, parseShareLink(failing.link)!.secrets, 'lin@example.com');
    assert.deepEqual(Object.keys(answer).sort(), ['expiresInMs', 'retryAfterMs']);
  } finally { emailStatus = 200; }

  // Provider settings removed: a restricted link says so and still opens nothing; a new restricted link can't be made.
  delete process.env.RESEND_API_KEY;
  try {
    const opened = await openLink(api, secrets);
    assert.equal((opened as { emailCodes: boolean }).emailCodes, false);
    assert.equal((opened as { layout: unknown }).layout, null);
    await rejects(requestCode(api, secrets, 'grace@example.com'), 'NOT_CONFIGURED');
    assert.equal((await part(api, made.link, 0)).status, 401);
    await rejects(make(ada, { email: 'grace@example.com' }), 'NOT_CONFIGURED');
    assert.equal((await shareSettings(ada.session)).emailCodes, false);
    const open = await make(ada);
    assert.equal((await openLink(api, parseShareLink(open.link)!.secrets)).state, 'active', 'unrestricted links still work');
  } finally { Object.assign(process.env, EMAIL_ENV); }
});

test('limits: sizes, lifetimes, digests and quota are checked before storing; unfinished and abandoned uploads free their room', async () => {
  const w = world(), ada = await owner(w, 'user_ada');
  const begin = (overrides: Record<string, unknown>) => ada.transport.mutation('shares:begin', { verifier: capabilityVerifier(newShareSecrets().capability), ...layoutOf(new Uint8Array(100)), lifetimeMs: DAY, email: null, ...overrides });
  await rejects(begin({ lifetimeMs: 31 * DAY }), 'INVALID_INPUT');
  await rejects(begin({ lifetimeMs: 60_000 }), 'INVALID_INPUT');
  await rejects(begin({ size: SHARE_LIMITS.maxBytes + 1 }), 'INVALID_INPUT');
  await rejects(begin({ digest: 'f'.repeat(64) }), 'INVALID_INPUT');
  await rejects(begin({ verifier: 'not-hex' }), 'INVALID_INPUT');
  await rejects(begin({ email: 'not an address' }), 'INVALID_INPUT');
  const verifier = capabilityVerifier(newShareSecrets().capability);
  const open = await begin({ verifier }) as { shareId: string };
  await rejects(begin({ verifier }), 'CONFLICT');
  const as = await asToken(w.t, ada.token);
  assert.equal((await as.fetch(`/shares/part?share=${open.shareId}&index=0`, { method: 'PUT', body: new Uint8Array(99) as unknown as BodyInit })).status, 400, 'wrong size');
  assert.equal((await as.fetch(`/shares/part?share=${open.shareId}&index=0`, { method: 'PUT', body: new Uint8Array(100).fill(1) as unknown as BodyInit })).status, 400, 'wrong digest');
  assert.equal((await as.fetch(`/shares/part?share=${open.shareId}&index=1`, { method: 'PUT', body: new Uint8Array(100) as unknown as BodyInit })).status, 400, 'no such part');
  await rejects(ada.transport.mutation('shares:finish', { shareId: open.shareId }), 'CONFLICT');
  assert.equal((await stored(w.t)).storage.length, 0, 'nothing stored that failed its checks');
  for (let i = 0; i < SHARE_LIMITS.maxOpenUploads - 1; i++) await begin({});
  await rejects(begin({}), 'LIMIT_REACHED');
  assert.deepEqual(await ada.transport.mutation('shares:abandon', { shareId: open.shareId }), { abandoned: true });
  await begin({});
  travel(SHARE_LIMITS.uploadTtlMs + 1000);
  try {
    await sweep(w.t);
    const usage = (await stored(w.t)).shareUsage[0] as { reservedBytes: number; uploads: number; live: number };
    assert.deepEqual({ reserved: usage.reservedBytes, uploads: usage.uploads, live: usage.live }, { reserved: 0, uploads: 0, live: 0 });
  } finally { skew = 0; }
  process.env.KILN_SHARE_QUOTA_BYTES = '50';
  try { await rejects(begin({}), 'LIMIT_REACHED'); } finally { delete process.env.KILN_SHARE_QUOTA_BYTES; }
});

// ---------------------------------------------------------------------------------------------------------------------------
// The desktop's share module, with real libraries

const skillText = (name: string, body = 'Read the whole diff first.') => `---\nname: ${name}\ndescription: Does ${name} with clear evidence.\n---\n\n# Procedure\n${body}\n`;
function machine(name: string) {
  const root = fs.mkdtempSync(path.join(scratch, `${name}-`)), home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const wb = new Workbench(path.join(root, 'library'), path.join(root, 'private'));
  const router = new Router(wb, { composer: null, describer: null, home: new HomeFiles({ home, privateRoot: path.join(root, 'private-home'), env: {} }) });
  return { root, home, wb, router, close: () => wb.close() };
}
type Machine = ReturnType<typeof machine>;
/** What the desktop's owner identity is made of; `transport` may be a gated wrapper of the owner's own. */
type DesktopOwner = { owner: Owner; transport?: Owner['transport']; deviceId?: string };
/** A promise to hold an answer back until the test lets it go, and to know when something reached it. */
function gate() {
  let release!: () => void, enter!: () => void;
  const opened = new Promise<void>(resolve => { release = resolve; }), reached = new Promise<void>(resolve => { enter = resolve; });
  return { opened, reached, release, enter };
}
/** The owner's transport with one function's answer held back until `held.release()`. */
function holding(transport: TestTransport, name: string) {
  const held = gate();
  const wrapped = {
    query: async (n: string, args: Record<string, unknown>) => { if (n === name) { held.enter(); await held.opened; } return transport.query(n, args); },
    mutation: async (n: string, args: Record<string, unknown>) => { if (n === name) { held.enter(); await held.opened; } return transport.mutation(n, args); },
    call: (kind: string, n: string, args: Record<string, unknown>) => transport.call(kind as 'query', n, args),
  } as unknown as TestTransport;
  return { transport: wrapped, held };
}
const ownerOf = (current: DesktopOwner | Owner | null) => current && ('owner' in current ? current : { owner: current });
function desktop(m: Machine, options: { owner: Owner | DesktopOwner | null; api: Guest | null; config?: boolean; chooseFile?: () => Promise<string | null>; hold?: Record<string, Promise<void>> }) {
  const clipboard = { text: '', writes: 0 }, logs: string[] = [], rpcs: string[] = [];
  let library = m.wb.canonical, current = ownerOf(options.owner), session = 1;
  const sharing = new Sharing({
    rpc: async (method, args) => { rpcs.push(method); const held = options.hold?.[method]; if (held) await held; return m.router.call(method, args); },
    config: () => options.config === false ? null : { convexUrl: CONVEX, accountUrl: SITE },
    owner: () => current ? {
      transport: current.transport ?? current.owner.transport, token: current.owner.session.token, convexUrl: CONVEX, accountUrl: SITE,
      accountId: current.owner.subject, deviceId: current.deviceId ?? current.owner.device.id!, accountHint: `${current.owner.subject.slice(5, 6)}•••@example.com`, session,
    } : null,
    guest: () => { if (!options.api) throw new Error('no guest api'); return options.api; },
    put: () => current!.owner.put,
    library: () => library,
    clipboard: { writeText: text => { clipboard.text = text; clipboard.writes++; }, readText: () => clipboard.text },
    chooseFile: options.chooseFile,
    notesFile: path.join(m.root, 'private', 'cloud', 'share-notes.json'),
    log: (event, fields) => logs.push(JSON.stringify({ event, ...fields })),
  });
  return {
    sharing, clipboard, logs, rpcs, setLibrary: (value: string) => { library = value; },
    /** Signs in as another owner (or out), as CloudService would answer `ownerSession` afterwards. */
    setOwner: (value: Owner | DesktopOwner | null) => { current = ownerOf(value); },
    /** The same machine and account, connected again: a new session. */
    reconnect: () => { session++; },
  };
}

test('the desktop shares exactly one approved revision with consent bound to it, copies the link in main and never hands it over', async () => {
  const w = world(), ada = await owner(w, 'user_ada'), a = machine('ada'), b = machine('lin');
  try {
    const A = desktop(a, { owner: ada, api: guest(w.t) });
    const item = a.wb.create({ title: 'Careful review', kind: 'skill', content: skillText('careful-review'), collection: 'Team/Private', source: 'https://github.com/acme/skills/tree/main/careful-review', files: { 'scripts/check.sh': Buffer.from('#!/bin/sh\necho ok\n').toString('base64') } });
    // Not approved: shown, explained, refused.
    const draft = await A.sharing.call('share.preview', { itemId: item.id, revision: item.revision }) as { ready: boolean; blocked: { code: string }[]; token: string };
    assert.equal(draft.ready, false); assert.equal(draft.blocked[0].code, 'APPROVAL_REQUIRED');
    await rejects(A.sharing.call('share.create', { token: draft.token, lifetimeDays: 7, email: null, confirm: true }), 'APPROVAL_REQUIRED');

    a.wb.approve({ id: item.id, revision: item.revision, reviewer: 'ada', scope: 'test', note: 'ok', waivedChecks: 'test' });
    const preview = await A.sharing.call('share.preview', { itemId: item.id, revision: item.revision }) as { ready: boolean; token: string; files: { path: string; script: boolean }[]; cloud: { canShare: boolean; emailCodes: boolean } };
    assert.equal(preview.ready, true); assert.equal(preview.cloud.canShare, true);
    assert.deepEqual(preview.files.map(f => [f.path, f.script]), [['SKILL.md', false], ['scripts/check.sh', true]]);
    await assert.rejects(A.sharing.call('share.create', { token: preview.token, lifetimeDays: 7, email: null }), /confirm|Invalid/i, 'explicit confirmation');
    await assert.rejects(A.sharing.call('share.create', { token: preview.token, lifetimeDays: 45, email: null, confirm: true }));
    await rejects(A.sharing.call('share.create', { token: 'f'.repeat(32), lifetimeDays: 7, email: null, confirm: true }), 'PREVIEW_STALE');
    // Consent is bound to this library.
    A.setLibrary('/elsewhere');
    await rejects(A.sharing.call('share.create', { token: preview.token, lifetimeDays: 7, email: null, confirm: true }), 'PREVIEW_STALE');
    A.setLibrary(a.wb.canonical);
    const fresh = await A.sharing.call('share.preview', { itemId: item.id, revision: item.revision }) as { token: string };
    const made = await A.sharing.call('share.create', { token: fresh.token, lifetimeDays: 3, email: null, confirm: true }) as Record<string, unknown>;
    assert.equal(made.copied, true); assert.equal(made.host, 'account.kiln.test');
    assert.equal(JSON.stringify(made).includes('#k1.'), false, 'the window never gets the link');
    const link = A.clipboard.text;
    assert.ok(parseShareLink(link));
    await rejects(A.sharing.call('share.create', { token: fresh.token, lifetimeDays: 3, email: null, confirm: true }), 'PREVIEW_STALE', );
    A.clipboard.text = '';
    assert.equal(await A.sharing.call('share.copy', { shareId: made.shareId }), true);
    assert.equal(A.clipboard.text, link, 'copy again, from memory');
    const notes = fs.readFileSync(path.join(a.root, 'private', 'cloud', 'share-notes.json'), 'utf8');
    const { secrets } = parseShareLink(link)!;
    for (const secret of [secrets.capability, secrets.key, '#k1.']) { assert.equal(notes.includes(secret), false); assert.equal(A.logs.join('\n').includes(secret), false); }
    const listed = await A.sharing.call('share.list', {}) as { account: string; active: { title: string; canCopy: boolean; state: string }[]; history: unknown[] };
    assert.deepEqual(listed.active.map(r => [r.title, r.state, r.canCopy]), [['Careful review', 'active', true]]);
    assert.equal(listed.account, 'a•••@example.com', 'the account the links belong to');
    // The snapshot: no collection, no local source, no IDs.
    const snapshot = await download(guest(w.t), link);
    assert.equal(snapshot.source, 'https://github.com/acme/skills/tree/main/careful-review');
    for (const absent of [item.id, item.revision, 'Team', 'Private', a.root]) assert.equal(JSON.stringify(plain(snapshot)).includes(absent), false, absent);

    // Lin, signed out: reading the link makes no request; opening is explicit; saving makes an independent draft.
    const linApi = guest(w.t), B = desktop(b, { owner: null, api: linApi });
    const before = b.wb.listItems().length;
    const read = await B.sharing.call('share.inspect', { text: `Here you go: ${link} enjoy` }) as { handle: string; host: string };
    assert.equal(read.host, 'account.kiln.test');
    assert.deepEqual(linApi.calls, [], 'no network until Open');
    const shown = await B.sharing.call('share.open', { handle: read.handle }) as { state: string; title: string; content: string; files: { path: string; script: boolean; preview: string | null }[]; problems: string[] };
    assert.equal(shown.state, 'ready'); assert.equal(shown.title, 'Careful review'); assert.deepEqual(shown.problems, []);
    assert.equal(shown.files.find(f => f.path === 'scripts/check.sh')?.script, true);
    assert.equal(b.wb.listItems().length, before, 'opening writes nothing');
    await assert.rejects(B.sharing.call('share.save', { handle: read.handle }), /confirm|Invalid/i);
    const saved = await B.sharing.call('share.save', { handle: read.handle, confirm: true }) as { itemId: string; status: string; collection: string };
    assert.notEqual(saved.itemId, item.id, 'a fresh local ID');
    assert.equal(saved.status, 'captured'); assert.equal(saved.collection, 'Shared with me');
    const copy = b.wb.getItem(saved.itemId);
    assert.equal(copy.status, 'captured'); assert.equal(b.wb.listItems().length, before + 1, 'nothing else added or replaced');
    assert.equal(b.wb.approvals().length, 0, 'no approval');
    assert.equal(b.wb.getRevision(copy.id, copy.revision).content, skillText('careful-review'));
    await rejects(B.sharing.call('share.open', { handle: read.handle }), 'NOT_FOUND', );

    // Another Kiln Cloud's link is never fetched; a build without Kiln Cloud can't open links at all.
    const foreign = link.replace('https://account.kiln.test', 'https://account.other.test');
    await rejects(B.sharing.call('share.inspect', { text: foreign }), 'OTHER_CLOUD');
    await rejects(desktop(b, { owner: null, api: linApi, config: false }).sharing.call('share.inspect', { text: link }), 'NOT_CONFIGURED');
    await rejects(B.sharing.call('share.inspect', { text: link.slice(0, -4) }), 'NOT_A_SHARE_LINK');
    assert.equal(linApi.calls.filter(c => c === 'open').length, 1);

    // Revoked: the next open says so, and nothing is saved.
    await A.sharing.call('share.revoke', { shareId: made.shareId });
    const again = await B.sharing.call('share.inspect', { text: link }) as { handle: string };
    assert.equal((await B.sharing.call('share.open', { handle: again.handle }) as { state: string }).state, 'revoked');
    await rejects(A.sharing.call('share.copy', { shareId: made.shareId }), 'LINK_NOT_KEPT');
  } finally { a.close(); b.close(); }
});

test('the desktop blocks credential files, offers a cleaned draft, and imports a downloaded .kilnskill file with the same checks', async () => {
  const w = world(), ada = await owner(w, 'user_ada'), a = machine('ada-env'), b = machine('lin-file');
  try {
    const A = desktop(a, { owner: ada, api: guest(w.t) });
    const item = a.wb.create({ title: 'Deploy helper', kind: 'skill', content: skillText('deploy-helper'), files: { '.env': Buffer.from('TOKEN=abc').toString('base64'), 'notes.md': Buffer.from('# Notes').toString('base64') } });
    a.wb.approve({ id: item.id, revision: item.revision, reviewer: 'ada', scope: 'test', note: 'ok', waivedChecks: 'test' });
    const preview = await A.sharing.call('share.preview', { itemId: item.id, revision: item.revision }) as { ready: boolean; blocked: { code: string }[]; token: string };
    assert.equal(preview.ready, false);
    assert.ok(preview.blocked.some(b => b.code === 'SCRUB_CHANGES_IDENTITY'));
    await A.sharing.call('share.cleanDraft', { token: preview.token, confirm: true });
    const cleaned = a.wb.getItem(item.id);
    assert.notEqual(cleaned.revision, item.revision);
    assert.deepEqual(Object.keys(a.wb.getRevision(item.id, cleaned.revision).files), ['notes.md']);

    // A .kilnskill file, as the share page downloads it; and one with an unsafe name.
    const file = path.join(b.root, 'careful-review.kilnskill');
    fs.writeFileSync(file, encodeSharedSkill(sample()));
    const B = desktop(b, { owner: null, api: null, chooseFile: async () => file });
    const shown = await B.sharing.call('share.importFile', {}) as { handle: string; title: string; from: string };
    assert.equal(shown.from, 'file');
    const saved = await B.sharing.call('share.save', { handle: shown.handle, confirm: true }) as { itemId: string };
    assert.equal(b.wb.getItem(saved.itemId).status, 'captured');
    const bad = encodeSharedSkill(sample()); bad[bad.length - 2] ^= 1;
    fs.writeFileSync(file, bad);
    await rejects(B.sharing.call('share.importFile', {}), 'SHARE_TAMPERED');
  } finally { a.close(); b.close(); }
});

/** The same account and machine as `o`, on another connection object (as after reconnecting). */
async function reconnected(w: World, o: Owner): Promise<Owner> {
  const transport = w.cloud.factory(CONVEX) as TestTransport;
  transport.setAuth(async () => o.token, () => {});
  await transport.authenticate(false);
  return { ...o, transport, session: { ...o.session, transport } };
}
const begins = (...owners: Owner[]) => owners.reduce((n, o) => n + o.transport.calls.filter(c => c.name === 'shares:begin').length, 0);
const approved = (m: Machine, title: string, extra: Record<string, unknown> = {}) => {
  const item = m.wb.create({ title, kind: 'skill', content: skillText(title.toLowerCase().replace(/[^a-z]+/g, '-')), ...extra });
  m.wb.approve({ id: item.id, revision: item.revision, reviewer: 'ada', scope: 'test', note: 'ok', waivedChecks: 'test' });
  return item;
};

test('sending belongs to one Kiln Cloud session and library: another account, connection, session or library makes consent stale; a kept link never outlives its session', async () => {
  const w = world(), ada = await owner(w, 'user_ada'), bob = await owner(w, 'user_bob'), a = machine('ada-session');
  try {
    const adaAgain = await reconnected(w, ada);
    const A = desktop(a, { owner: ada, api: guest(w.t) });
    const item = approved(a, 'Session check', { source: 'https://example.com/skills/session-check', tags: ['review'] });
    type Shown = { token: string; owner: { account: string } | null; metadata: { source: string; tags: string[]; sourceLeftOut: boolean }; cloud: { connected: boolean } };
    const preview = async () => await A.sharing.call('share.preview', { itemId: item.id, revision: item.revision }) as Shown;
    const create = (token: string, extra: Record<string, unknown> = {}) => A.sharing.call('share.create', { token, lifetimeDays: 7, email: null, confirm: true, ...extra });

    // The preview names the account the link will belong to, and every detail that goes with the files, the web source included.
    const shown = await preview();
    assert.equal(shown.owner?.account, 'a•••@example.com');
    assert.deepEqual([shown.metadata.source, shown.metadata.tags, shown.metadata.sourceLeftOut], ['https://example.com/skills/session-check', ['review'], false]);

    // As found in review: a preview as Ada, then this app signed in as Bob with the same library. Ada's consent never reaches Bob.
    A.setOwner(bob);
    await rejects(create(shown.token), 'PREVIEW_STALE');
    assert.equal(begins(ada, bob), 0, 'no shares:begin in either account');
    // The same account and machine on another connection object, or connected again: stale too.
    A.setOwner(ada);
    let token = (await preview()).token;
    A.setOwner(adaAgain);
    await rejects(create(token), 'PREVIEW_STALE');
    A.setOwner(ada);
    token = (await preview()).token;
    A.reconnect();
    await rejects(create(token), 'PREVIEW_STALE');
    // A preview made signed out names no account; signing in afterwards doesn't turn it into a link.
    A.setOwner(null);
    const signedOut = await preview();
    assert.equal(signedOut.owner, null); assert.equal(signedOut.cloud.connected, false);
    A.setOwner(ada);
    await rejects(create(signedOut.token), 'PREVIEW_STALE');
    // Another library instance, even in the same folder (main.ts calls libraryChanged around every switch).
    token = (await preview()).token;
    A.sharing.libraryChanged();
    await rejects(create(token), 'PREVIEW_STALE');
    assert.equal(begins(ada, bob, adaAgain), 0);
    assert.equal(A.clipboard.writes, 0, 'nothing copied');

    // A link made with the source left out, as chosen.
    const made = await create((await preview()).token, { includeSource: false }) as { shareId: string; account: string };
    assert.equal(made.account, 'a•••@example.com');
    const link = A.clipboard.text;
    assert.equal((await download(guest(w.t), link)).source, '', 'the web source was left out');
    // As found in review: the owner goes, then Copy again. The kept link went with the session and isn't written anywhere.
    A.clipboard.text = '';
    const writes = A.clipboard.writes;
    A.setOwner(null);
    A.sharing.ownerChanged();
    await rejects(A.sharing.call('share.copy', { shareId: made.shareId }), 'LINK_NOT_KEPT');
    A.setOwner(ada);
    await rejects(A.sharing.call('share.copy', { shareId: made.shareId }), 'LINK_NOT_KEPT');
    assert.equal(A.clipboard.text, ''); assert.equal(A.clipboard.writes, writes);
    // Without the hook too: the next call sees the change first.
    const kept = await create((await preview()).token) as { shareId: string };
    A.setOwner(bob);
    await rejects(A.sharing.call('share.copy', { shareId: kept.shareId }), 'LINK_NOT_KEPT');
    A.setOwner(ada);
    const listed = await A.sharing.call('share.list', {}) as { active: { shareId: string; title: string | null; canCopy: boolean }[] };
    assert.deepEqual(listed.active.map(r => [r.title, r.canCopy]), [['Session check', false], ['Session check', false]]);
    // This machine's notes are filed under the deployment, account and machine that made the links: another machine sees no titles.
    A.setOwner({ owner: ada, deviceId: 'another-machine' });
    const elsewhere = await A.sharing.call('share.list', {}) as { active: { title: string | null }[] };
    assert.deepEqual(elsewhere.active.map(r => r.title), [null, null]);
    const notes = fs.readFileSync(path.join(a.root, 'private', 'cloud', 'share-notes.json'), 'utf8');
    assert.equal(JSON.parse(notes).schemaVersion, 2); assert.equal(Object.keys(JSON.parse(notes).owners).length, 1);
    for (const secret of Object.values(parseShareLink(link)!.secrets)) assert.equal(notes.includes(secret), false);
  } finally { a.close(); }
});

test('work under way stops when the session or library changes: a late preview, freeze, part, finish or list answer shares, keeps and copies nothing', async () => {
  const w = world(), ada = await owner(w, 'user_ada'), bob = await owner(w, 'user_bob'), a = machine('ada-late');
  try {
    const item = approved(a, 'Late answer');
    const ids = { itemId: item.id, revision: item.revision };
    const live = async () => ((await stored(w.t)).shares as { status: string }[]).map(r => r.status);

    // The preview's answer arrives after Kiln signed in as Bob: no consent is minted from it.
    const previewing = gate();
    const P = desktop(a, { owner: ada, api: null, hold: { 'cloudLocal.previewFreeze': previewing.opened } });
    const late = P.sharing.call('share.preview', ids);
    P.setOwner(bob); previewing.release();
    await rejects(late, 'PREVIEW_STALE');

    // The freeze answers after Kiln signed in as Bob: nothing reserved in either account.
    const freezing = gate();
    const A = desktop(a, { owner: ada, api: null, hold: { 'cloudLocal.freeze': freezing.opened } });
    const create = async () => A.sharing.call('share.create', { token: (await A.sharing.call('share.preview', ids) as { token: string }).token, lifetimeDays: 7, email: null, confirm: true });
    let making = create();
    while (!A.rpcs.includes('cloudLocal.freeze')) await new Promise(resolve => setImmediate(resolve));
    A.setOwner(bob); freezing.release();
    await rejects(making, 'PREVIEW_STALE');
    assert.equal(begins(ada, bob), 0);

    // A part's upload answers after this machine signed out: the upload is given up, nothing works, nothing is kept.
    const uploading = gate();
    A.setOwner({ owner: { ...ada, put: async request => { uploading.enter(); await uploading.opened; return ada.put(request); } } });
    making = create();
    await uploading.reached;
    A.setOwner(null); uploading.release();
    await rejects(making, 'PREVIEW_STALE');
    assert.deepEqual(await live(), [], 'the upload was abandoned, its room freed');

    // Finishing answers after Kiln signed in as Bob: the link made for Ada is turned off at once, never copied, never kept.
    const finishing = holding(ada.transport, 'shares:finish');
    A.setOwner({ owner: ada, transport: finishing.transport });
    making = create();
    await finishing.held.reached;
    A.setOwner(bob); finishing.held.release();
    await rejects(making, 'PREVIEW_STALE');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(allOf(await listShares(ada.session)).map(r => r.state), ['revoked']);
    assert.ok(A.logs.some(l => l.includes('share.discarded')));
    // A library switch while the freeze is on its way stops it too.
    const switching = gate();
    const B = desktop(a, { owner: ada, api: null, hold: { 'cloudLocal.freeze': switching.opened } });
    const token = (await B.sharing.call('share.preview', ids) as { token: string }).token;
    const making2 = B.sharing.call('share.create', { token, lifetimeDays: 7, email: null, confirm: true });
    while (!B.rpcs.includes('cloudLocal.freeze')) await new Promise(resolve => setImmediate(resolve));
    B.sharing.libraryChanged(); switching.release();
    await rejects(making2, 'PREVIEW_STALE');
    assert.equal(A.clipboard.writes + B.clipboard.writes, 0, 'nothing was ever copied');
    assert.equal(begins(bob), 0);

    // Your links answers after the session changed: the previous account's links and notes aren't shown to the next.
    const listing = holding(ada.transport, 'shares:list');
    const L = desktop(a, { owner: { owner: ada, transport: listing.transport }, api: null });
    const answer = L.sharing.call('share.list', {});
    await listing.held.reached;
    L.setOwner(bob); listing.held.release();
    await rejects(answer, 'PREVIEW_STALE');
  } finally { a.close(); }
});

test('a restricted download can restart after a lost open or part, without reusing a code or exposing a grant', async () => {
  emails.length = 0;
  const w = world(), ada = await owner(w, 'user_ada'), m = machine('guest-retry');
  const email = 'lin@example.com', made = await make(ada, { email }), real = guest(w.t);
  let grant = '', failOpen = true, failPart = true;
  const api: Guest = {
    ...real,
    open: async args => {
      if (args.grant && failOpen) { failOpen = false; grant = args.grant; throw new Error(made.link); }
      if (grant) assert.ok(args.grant === grant);
      return real.open(args);
    },
    part: async args => {
      assert.ok(args.grant === grant);
      if (failPart) { failPart = false; return Response.json({ code: email, message: made.link }, { status: 503 }); }
      return real.part(args);
    },
  };
  try {
    const { sharing, logs } = desktop(m, { owner: null, api });
    const { handle } = await sharing.call('share.inspect', { text: made.link }) as { handle: string };
    const open = () => sharing.call('share.open', { handle }) as Promise<{ state: string }>;
    assert.equal((await open()).state, 'code');
    await sharing.call('share.requestCode', { handle, email });
    await settleEmail(w.t);
    const code = /([0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4})/.exec(emails[0].body.text)![1];
    const verified = await sharing.call('share.verifyCode', { handle, code });
    assert.deepEqual(verified, { handle, state: 'verified' });
    await rejects(sharing.call('share.verifyCode', { handle, code }), 'INVALID_INPUT');
    const errors = [await rejects(open(), 'UNAVAILABLE'), await rejects(open(), 'UNAVAILABLE')];
    await rejects(sharing.call('share.save', { handle, confirm: true }), 'NOT_OPENED');
    assert.equal(m.wb.listItems().length, 0);
    const ready = await open();
    assert.equal(ready.state, 'ready');
    assert.equal(real.calls.filter(c => c === 'verifyCode').length, 1);
    assert.ok(grant);
    const output = JSON.stringify([logs, ready, verified, errors.map(e => e.message)]);
    for (const text of [email, code, grant, ...Object.values(parseShareLink(made.link)!.secrets)]) assert.ok(!output.includes(text));
    await sharing.call('share.discard', { handle });
  } finally { m.close(); }
});

test('grant expiry or invalidation returns to email, and stale replies cannot remove the restriction or extend the link', async () => {
  const secrets = newShareSecrets(), address = 'lin@example.com', grant = newShareSecrets().capability;
  const now = Date.now(), expiresAt = now + DAY;
  const locked = { state: 'active', verified: false, restricted: true, expiresAt, emailCodes: true };
  const unlocked = { ...locked, verified: true, ...layoutOf(new Uint8Array([1])), partBytes: SHARE_LIMITS.partBytes };
  let time = now, count = 0;
  const granted: boolean[] = [];
  const api: GuestApi = {
    open: async args => { granted.push(Boolean(args.grant)); return args.grant ? unlocked : locked; },
    requestCode: async () => ({ ok: true, retryAfterMs: 0, expiresInMs: SHARE_LIMITS.codeTtlMs }),
    verifyCode: async () => ({ grant, expiresAt: Number.MAX_SAFE_INTEGER }),
    part: async () => { count++; return new Response(null, { status: 401 }); },
  };
  const link = new GuestLink(secrets, () => time);
  const confirm = async () => { await link.request(api, address); await link.verify(api, 'ABCD-1234'); };
  try {
    assert.equal((await link.open(api)).state, 'code');
    await confirm();
    await rejects(link.open({ ...api, open: async () => ({ ...unlocked, restricted: false, verified: false, emailCodes: false }) }), 'UNEXPECTED');
    await rejects(link.open({ ...api, open: async () => ({ ...unlocked, expiresAt: expiresAt + 1000 }) }), 'UNEXPECTED');
    assert.equal(count, 0);
    assert.deepEqual(await link.open(api), { state: 'code', reverify: true, expiresAt, emailCodes: true });
    assert.equal((await link.open(api)).state, 'code');
    await confirm();
    time += SHARE_LIMITS.grantTtlMs;
    assert.equal((await link.open(api)).state, 'code', 'the local deadline caps a dishonest grant expiry');
    assert.deepEqual(granted, [false, true, false, false]);
    assert.equal(count, 1, 'no more parts after a grant was rejected');
    await confirm();
    const stale = await link.open({ ...api, part: async () => { time += HOUR; return new Response(new Uint8Array([1])); } });
    assert.equal(stale.state, 'code', 'a part that arrived after the deadline is dropped');
    time = expiresAt;
    await rejects(link.open(api), 'EXPIRED');
  } finally { link.close(); }
});

test('discard while verifying or downloading cancels the request and prevents any next part or late preview', async () => {
  const m = machine('guest-cancel'), secrets = newShareSecrets(), text = shareLink(SITE, secrets);
  const bytes = new Uint8Array(SHARE_LIMITS.partBytes + 1), layout = layoutOf(bytes);
  const expiresAt = Date.now() + DAY;
  try {
    for (const stage of ['verify', 'part']) {
      const hold = gate();
      let signal: AbortSignal | undefined, parts = 0;
      const api: Guest = {
        calls: [],
        open: async ({ grant }) => ({ state: 'active', restricted: true, verified: Boolean(grant), expiresAt, emailCodes: true,
          ...(grant ? { ...layout, partBytes: SHARE_LIMITS.partBytes } : {}) }),
        requestCode: async () => ({ ok: true, retryAfterMs: 0, expiresInMs: SHARE_LIMITS.codeTtlMs }),
        verifyCode: async (_, request) => {
          if (stage === 'verify') { signal = request; hold.enter(); await hold.opened; }
          return { grant: newShareSecrets().capability, expiresAt: Date.now() + HOUR };
        },
        part: async (_, request) => { parts++; signal = request; hold.enter(); await hold.opened; return new Response(bytes.slice(0, SHARE_LIMITS.partBytes)); },
      };
      const { sharing } = desktop(m, { owner: null, api });
      const { handle } = await sharing.call('share.inspect', { text }) as { handle: string };
      await sharing.call('share.open', { handle });
      await sharing.call('share.requestCode', { handle, email: 'lin@example.com' });
      const verify = sharing.call('share.verifyCode', { handle, code: 'ABCD-1234' });
      if (stage === 'part') await verify;
      const work = stage === 'verify' ? verify : sharing.call('share.open', { handle });
      await hold.reached;
      await rejects(sharing.call('share.requestCode', { handle, email: 'other@example.com' }), 'BUSY');
      await sharing.call('share.discard', { handle });
      hold.release();
      await rejects(work, 'NOT_FOUND');
      assert.ok(signal?.aborted);
      assert.equal(parts, stage === 'part' ? 1 : 0);
      await rejects(sharing.call('share.save', { handle, confirm: true }), 'NOT_FOUND');
    }
  } finally { m.close(); }
});

test('receiving needs no sign-in, saves once into the library it was previewed in, and drops answers that arrive after the dialog or library went', async () => {
  const w = world(), ada = await owner(w, 'user_ada'), b = machine('lin-once'), other = machine('lin-other');
  try {
    const link = (await make(ada)).link;
    const linApi = guest(w.t), B = desktop(b, { owner: null, api: linApi });
    const read = async (D = B) => (await D.sharing.call('share.inspect', { text: link }) as { handle: string }).handle;
    const before = b.wb.listItems().length, ownerCalls = ada.transport.calls.length;

    // Signed out; signing in or out meanwhile changes nothing for a guest, and the guest never uses the owner's session.
    let handle = await read();
    B.setOwner(ada);
    assert.equal((await B.sharing.call('share.open', { handle }) as { state: string }).state, 'ready');
    B.setOwner(null); B.sharing.ownerChanged();
    // Two clicks on Save: one draft. The handle is used up either way.
    const saves = await Promise.allSettled([B.sharing.call('share.save', { handle, confirm: true }), B.sharing.call('share.save', { handle, confirm: true })]);
    assert.deepEqual(saves.map(s => s.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(b.wb.listItems().length, before + 1);
    await rejects(B.sharing.call('share.save', { handle, confirm: true }), 'NOT_FOUND');
    assert.equal(ada.transport.calls.length, ownerCalls, 'no owner call for a guest');

    // Previewed with one library open, saved with another: refused, nothing written anywhere, and the preview is forgotten.
    handle = await read();
    await B.sharing.call('share.open', { handle });
    B.setLibrary(other.wb.canonical);
    await rejects(B.sharing.call('share.save', { handle, confirm: true }), 'PREVIEW_STALE');
    B.setLibrary(b.wb.canonical);
    await rejects(B.sharing.call('share.save', { handle, confirm: true }), 'NOT_FOUND');
    // main.ts switching libraries forgets every received skill and its link.
    handle = await read();
    await B.sharing.call('share.open', { handle });
    B.sharing.libraryChanged();
    await rejects(B.sharing.call('share.save', { handle, confirm: true }), 'NOT_FOUND');
    assert.equal(b.wb.listItems().length, before + 1); assert.equal(other.wb.listItems().length, 0);

    // Kiln Cloud answers after the dialog was closed: nothing comes back.
    const opening = gate();
    const C = desktop(b, { owner: null, api: { ...linApi, open: async args => { opening.enter(); await opening.opened; return linApi.open(args); } } });
    handle = await read(C);
    const opened = C.sharing.call('share.open', { handle });
    await opening.reached;
    await C.sharing.call('share.discard', { handle });
    opening.release();
    await rejects(opened, 'NOT_FOUND');
    await rejects(C.sharing.call('share.save', { handle, confirm: true }), 'NOT_FOUND');
    // ...or after the library changed during the download.
    const downloading = gate();
    const D = desktop(b, { owner: null, api: { ...linApi, part: async args => { downloading.enter(); await downloading.opened; return linApi.part(args); } } });
    handle = await read(D);
    const fetched = D.sharing.call('share.open', { handle });
    await downloading.reached;
    D.sharing.libraryChanged(); downloading.release();
    await rejects(fetched, 'NOT_FOUND');
    await rejects(D.sharing.call('share.save', { handle, confirm: true }), 'NOT_FOUND');
    assert.equal(b.wb.listItems().length, before + 1);
  } finally { b.close(); other.close(); }
});

test('a share link inside a skill never travels: sending refuses it, and a received skill or .kilnskill file holding one is shown without it and never saved', async () => {
  const w = world(), ada = await owner(w, 'user_ada'), a = machine('ada-nested'), b = machine('lin-nested');
  try {
    const inner = shareLink(SITE, newShareSecrets()), bare = inner.slice(inner.indexOf('#') + 1);
    const secrets = Object.values(parseShareLink(inner)!.secrets);
    const A = desktop(a, { owner: ada, api: guest(w.t) });
    const cases: [string, Record<string, unknown>][] = [
      ['SKILL.md', { content: skillText('nested-a', `See ${inner} first.`) }],
      ['a file', { content: skillText('nested-b'), files: { 'notes.md': Buffer.from(`See ${bare}\n`).toString('base64') } }],
      ['the description', { content: skillText('nested-c'), description: `Opens ${bare}` }],
      ['the source', { content: skillText('nested-d'), source: inner }],
    ];
    for (const [label, value] of cases) {
      const item = a.wb.create({ title: `Nested ${label}`, kind: 'skill', ...value });
      a.wb.approve({ id: item.id, revision: item.revision, reviewer: 'ada', scope: 'test', note: 'ok', waivedChecks: 'test' });
      const preview = await A.sharing.call('share.preview', { itemId: item.id, revision: item.revision }) as { ready: boolean; blocked: { code: string }[]; token: string };
      assert.equal(preview.ready, false, label);
      assert.ok(preview.blocked.some(b => b.code === 'SHARE_LINK_INSIDE'), label);
      for (const secret of secrets) assert.equal(JSON.stringify(preview).includes(secret), false, `the preview never shows it (${label})`);
      // Refused when making the link too, whatever the window sends; a source the bundle checks call local is refused by them first.
      const refused = await A.sharing.call('share.create', { token: preview.token, lifetimeDays: 7, email: null, acknowledgeFindings: true, confirm: true }).then(() => 'MADE', e => String(codeOf(e)));
      assert.equal(refused, label === 'the source' && preview.blocked[0].code === 'SCRUB_CHANGES_IDENTITY' ? 'SCRUB_CHANGES_IDENTITY' : 'SHARE_LINK_INSIDE', label);
    }
    assert.equal(begins(ada), 0, 'nothing reserved');

    // A sender that didn't check (an older Kiln, or a crafted snapshot): shown without the link, and never saved.
    const crafted = sample({ content: `${sample().content}\nAlso open ${inner}\n`, description: `Opens ${bare}`, files: [{ path: 'notes.md', bytes: utf8(`see ${inner}\n`) }] });
    const sent = await make(ada, { skill: crafted });
    const file = path.join(b.root, 'nested.kilnskill');
    fs.writeFileSync(file, encodeSharedSkill(crafted));
    const B = desktop(b, { owner: null, api: guest(w.t), chooseFile: async () => file });
    const handle = (await B.sharing.call('share.inspect', { text: sent.link }) as { handle: string }).handle;
    const fromLink = await B.sharing.call('share.open', { handle }) as { handle: string; content: string; problems: string[] };
    const fromFile = await B.sharing.call('share.importFile', {}) as { handle: string; content: string; problems: string[] };
    for (const shown of [fromLink, fromFile]) {
      for (const secret of secrets) assert.equal(JSON.stringify(shown).includes(secret), false, 'the window never gets it');
      assert.match(shown.content, /\[private Kiln share link removed\]/);
      assert.match(shown.problems[0], /share link/);
      await rejects(B.sharing.call('share.save', { handle: shown.handle, confirm: true }), 'UNSAFE_FILES');
    }
    assert.equal(b.wb.listItems().length, 0, 'nothing saved');
    // The library guard counts a bare link secret like a whole link.
    assert.equal(carriesShareLink({ content: `remember ${bare}` }), true);
    assert.equal(carriesShareLink({ content: 'k1.short.value' }), false);
  } finally { a.close(); b.close(); }
});

test('Your links finds and revokes every working link however long the history, stopped ones included; history is bounded', async () => {
  const w = world(), ada = await owner(w, 'user_ada'), api = guest(w.t), a = machine('ada-history');
  try {
    const old = await make(ada, { lifetimeMs: 30 * DAY }), second = await make(ada, { lifetimeMs: 30 * DAY });
    // Churn: 260 newer links that ended (revoked, or expired), then enough working ones to reach the account's limit. The previous
    // list took the newest 200 records of any kind and lost the oldest working links.
    await w.t.run(async ctx => {
      const share = (await ctx.db.query('shares').collect())[0], now = Date.now();
      const base = { accountId: share.accountId, deviceId: share.deviceId, size: 100, parts: ['0'.repeat(64)], digest: '0'.repeat(64), lifetimeMs: HOUR, emailKey: null, uploadExpiresAt: now, opens: 0, downloads: 0, purged: true };
      for (let i = 0; i < 260; i++) {
        const revoked = i % 2 === 0;
        await ctx.db.insert('shares', { ...base, verifier: capabilityVerifier(`ended-${i}`), status: revoked ? 'revoked' as const : 'active' as const, createdAt: now + 1000 + i, expiresAt: revoked ? now + DAY : now - 1000 - i, ...(revoked ? { revokedAt: now - i } : {}) });
      }
      for (let i = 0; i < SHARE_LIMITS.maxShares - 2; i++) await ctx.db.insert('shares', { ...base, purged: false, verifier: capabilityVerifier(`working-${i}`), status: 'active' as const, createdAt: now + 2000 + i, expiresAt: now + 7 * DAY });
    });
    const list = await listShares(ada.session);
    assert.equal(list.active.length, SHARE_LIMITS.maxShares, 'every working link');
    assert.ok(list.active.some(r => r.shareId === old.shareId) && list.active.some(r => r.shareId === second.shareId), 'the oldest working links are there');
    assert.equal(list.history.length, SHARE_LIMITS.listHistory); assert.equal(list.olderHistory, true); assert.equal(list.truncated, false);
    assert.ok(list.history.every(r => r.state === 'revoked' || r.state === 'expired'));

    // Stopped for guests (no subscription, so read-only): still listed with the working ones, and revocable from the desktop.
    delete process.env.KILN_BILLING_FREE_DEVELOPMENT;
    try {
      const A = desktop(a, { owner: ada, api: null });
      const shown = await A.sharing.call('share.list', {}) as { active: { shareId: string; state: string }[]; olderHistory: boolean };
      assert.equal(shown.active.find(r => r.shareId === old.shareId)?.state, 'unavailable');
      await A.sharing.call('share.revoke', { shareId: old.shareId });
    } finally { process.env.KILN_BILLING_FREE_DEVELOPMENT = '1'; }
    assert.equal((await openLink(api, parseShareLink(old.link)!.secrets)).state, 'revoked');
    const after = await listShares(ada.session);
    assert.equal(after.active.some(r => r.shareId === old.shareId), false);
    assert.equal(after.history[0].shareId, old.shareId, 'the newest ended link');
  } finally { a.close(); }
});

test('the main process refuses to store a share link anywhere in the library', () => {
  const link = shareLink(SITE, newShareSecrets());
  assert.equal(carriesShareLink({ text: link }), true);
  assert.equal(carriesShareLink({ title: 'Notes', content: `Remember ${link}` }), true);
  assert.equal(carriesShareLink({ nested: [{ deep: link }] }), true);
  assert.equal(carriesShareLink({ text: 'https://account.kiln.test/share/' }), false);
  assert.equal(toBase64Url(new Uint8Array(32)).length, 43);
});
