/**
 * A Kiln Cloud backend for tests: the real Convex functions (convex/) on convex-test's in-memory runtime, with a test Clerk
 * issuer, a fresh device-session signing key, and device tokens verified the way Convex verifies them (JWKS signature, issuer,
 * audience, expiry). No network and no live service is involved.
 *
 * Hosted operations are allowed by free development access (KILN_BILLING_FREE_DEVELOPMENT), set for this test process only unless
 * a test set billing variables itself first.
 *
 * People look the way Convex shows a Clerk sign-in: `getUserIdentity()` has the subject, email and Clerk session ID (`sid`) but
 * never `fva`, which Convex drops. Sensitive actions get a real RS256 Clerk session token instead, signed here with the test
 * issuer's key and served from a stubbed `<issuer>/.well-known/jwks.json` (`clerkToken`, `approve`, `revoke`).
 */
import { createSign, generateKeyPairSync, randomUUID, webcrypto, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { convexTest } from 'convex-test';
import { makeFunctionReference } from 'convex/server';
import schema from '../convex/schema';
import { CLOUD_LIMITS, CLOUD_PROTOCOL, DEVICE_AUDIENCE, deviceIssuer, fromBase64Url, utf8 } from '../packages/protocol/cloud';
import { createDeviceSecrets, signStatement, type DeviceSecrets } from '../packages/cloud/crypto';

export const CLERK = 'https://clerk.kiln.test';
export const SITE = 'https://kiln-test.convex.site';

/** Every module in convex/, found on disk, so functions other modules schedule (lifecycle, billing) are there too. */
const here = path.dirname(fileURLToPath(import.meta.url));
export function convexModules() {
  const root = path.join(here, '..', 'convex'), out: Record<string, () => Promise<unknown>> = {};
  for (const entry of fs.readdirSync(root, { recursive: true }) as string[]) {
    const file = entry.split(path.sep).join('/');
    const generated = file === '_generated/api.js' || file === '_generated/server.js';
    if (!generated && (file.startsWith('_generated/') || !file.endsWith('.ts') || file.endsWith('.d.ts'))) continue;
    out[`../convex/${file}`] = () => import(pathToFileURL(path.join(root, file)).href);
  }
  return out;
}

/** An RS256 signing key like Clerk's instance keys. */
export type ClerkKey = { privateKey: KeyObject; kid: string; jwk: JsonWebKey & { kid: string } };
export function clerkKey(): ClerkKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = `ins_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  return { privateKey, kid, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}
/** The test Clerk instance's key, published at `${CLERK}/.well-known/jwks.json`. */
export let CLERK_KEY: ClerkKey;
/** How many times the backend fetched the test issuer's JWKS. */
export const jwksFetches = { count: 0 };

let configured = false;
function configure() {
  if (configured) return;
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  process.env.KILN_DEVICE_JWT_KEY = JSON.stringify({ ...privateKey.export({ format: 'jwk' }), kid: `test-${randomUUID().slice(0, 8)}` });
  process.env.CONVEX_SITE_URL = SITE;
  process.env.CLERK_JWT_ISSUER_DOMAIN = CLERK;
  // Hosted operations need paid access (convex/lib/policy.ts). These tests aren't about billing, so this disposable test process
  // opts into free development access, with room for the protocol's device limit. Billing enforcement tests (cloud-billing*,
  // cloud-lifecycle) remove both and set up their own; production never sets either by default.
  process.env.KILN_BILLING_FREE_DEVELOPMENT ??= '1';
  process.env.KILN_BILLING_DEVICE_ALLOWANCE ??= String(CLOUD_LIMITS.maxDevices);
  CLERK_KEY = clerkKey();
  // The functions fetch Clerk's public keys like they would from the real Frontend API; nothing else is stubbed.
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === `${CLERK}/.well-known/jwks.json`) { jwksFetches.count++; return new Response(JSON.stringify({ keys: [CLERK_KEY.jwk] }), { headers: { 'Content-Type': 'application/json' } }); }
    if (url.startsWith(CLERK)) return new Response('not found', { status: 404 });
    return original(input, init);
  }) as typeof fetch;
  configured = true;
}

export type Backend = ReturnType<typeof convexTest>;
export function backend(): Backend { configure(); return convexTest(schema, convexModules()); }

type Caller = { query: Backend['query']; mutation: Backend['mutation']; action: Backend['action'] };
/** Calls a function by name ("module:function"), as the desktop does. */
export const call = {
  query: <T = any>(t: Caller, name: string, args: Record<string, unknown> = {}) => (t.query as any)(makeFunctionReference<'query'>(name), args) as Promise<T>,
  mutation: <T = any>(t: Caller, name: string, args: Record<string, unknown> = {}) => (t.mutation as any)(makeFunctionReference<'mutation'>(name), args) as Promise<T>,
  action: <T = any>(t: Caller, name: string, args: Record<string, unknown> = {}) => (t.action as any)(makeFunctionReference<'action'>(name), args) as Promise<T>,
};

/**
 * A person signed in to the account site, as Convex's identity shows a Clerk sign-in: no `fva` (Convex drops it). `session` is
 * the Clerk session ID (`sid`), `sess_<subject>` unless given.
 */
export function person(t: Backend, subject: string, options: { session?: string; email?: string } = {}) {
  return t.withIdentity({ issuer: CLERK, subject, tokenIdentifier: `${CLERK}|${subject}`, email: options.email ?? `${subject}@example.com`, sid: options.session ?? `sess_${subject}` } as never);
}

export type TokenOptions = {
  /** The Clerk session (`sid`), `sess_<subject>` unless given. */
  session?: string;
  /** Minutes since the first and second factor were verified, -1 for none set up. Default: first factor just now. */
  fva?: unknown;
  /** Seconds relative to now. */
  issuedAgo?: number; expiresIn?: number;
  claims?: Record<string, unknown>; omit?: string[];
  key?: ClerkKey; header?: Record<string, unknown>;
};
const b64json = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** A Clerk session token as Clerk's Convex integration issues it (audience `convex`), RS256-signed by the test instance. */
export function clerkToken(subject: string, options: TokenOptions = {}) {
  const key = options.key ?? CLERK_KEY, now = Math.floor(Date.now() / 1000), iat = now - (options.issuedAgo ?? 1);
  const claims: Record<string, unknown> = { azp: 'https://account.kiln.test', exp: iat + (options.expiresIn ?? 60), fva: options.fva ?? [0, -1], iat, iss: CLERK, jti: randomUUID().replace(/-/g, '').slice(0, 20), nbf: iat - 10, sid: options.session ?? `sess_${subject}`, sub: subject, v: 2, aud: 'convex', ...options.claims };
  for (const name of options.omit ?? []) delete claims[name];
  const input = `${b64json({ alg: 'RS256', kid: key.kid, typ: 'JWT', ...options.header })}.${b64json(claims)}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(key.privateKey).toString('base64url')}`;
}
/** Approves on the account site as `subject`, with a session token fetched just now (a factor verified unless `fva` says not). */
export function approve(t: Backend, subject: string, request: { request: string; code: string }, options: TokenOptions & { token?: string } = {}) {
  return call.action(person(t, subject, { session: options.session }), 'enrollment:approve', { request: request.request, code: request.code, sessionToken: options.token ?? clerkToken(subject, options) });
}
/** Removes a device on the account site as `subject`. */
export function revoke(t: Backend, subject: string, deviceId: string, options: TokenOptions & { token?: string } = {}) {
  return call.action(person(t, subject, { session: options.session }), 'account:revoke', { deviceId, sessionToken: options.token ?? clerkToken(subject, options) });
}

/** Verifies a device token as Convex would and returns the backend acting as that device. */
export async function asToken(t: Backend, token: string) {
  const [head, body, signature] = token.split('.');
  const header = JSON.parse(new TextDecoder().decode(fromBase64Url(head))), payload = JSON.parse(new TextDecoder().decode(fromBase64Url(body)));
  const jwks = await (await t.fetch('/.well-known/jwks.json')).json() as { keys: (JsonWebKey & { kid: string })[] };
  const jwk = jwks.keys.find(k => k.kid === header.kid);
  if (!jwk || header.alg !== 'ES256') throw new Error('Could not decode token');
  const key = await webcrypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, fromBase64Url(signature), utf8(`${head}.${body}`));
  if (!ok || payload.iss !== deviceIssuer(SITE) || payload.aud !== DEVICE_AUDIENCE || payload.exp * 1000 <= Date.now()) throw new Error('Could not verify token claim');
  return t.withIdentity({ issuer: payload.iss, subject: payload.sub, tokenIdentifier: `${payload.iss}|${payload.sub}` });
}

/** A device that holds its own keys, as the desktop does. */
export type TestDevice = { secrets: DeviceSecrets; id?: string; accountId?: string };
export const newDevice = (): TestDevice => ({ secrets: createDeviceSecrets() });

/** What `enrollment:start` answers: the request as issued (its text) and its code. */
export type Started = { request: string; code: string; expiresAt: number };
export async function startEnrollment(t: Backend, device: TestDevice) {
  return call.action<Started>(t, 'enrollment:start', { protocol: CLOUD_PROTOCOL, signingKey: device.secrets.signing.x, encryptionKey: device.secrets.encryption.x });
}
/** Polls a request as the desktop does: signed with `device`'s key over the request's text. */
export async function redeem(t: Backend, device: TestDevice, request: { request: string }) {
  const signature = signStatement(device.secrets.signing, 'enroll.redeem', { request: request.request });
  const result = await call.mutation(t, 'enrollment:redeem', { request: request.request, signature });
  if (result.state === 'enrolled') { device.id = result.deviceId; device.accountId = result.accountId; }
  return result;
}
/** Start, approve as `subject`, redeem: the whole enrollment. */
export async function enroll(t: Backend, device: TestDevice, subject: string) {
  const request = await startEnrollment(t, device);
  const approval = await approve(t, subject, request);
  if (!approval.ok) throw new Error(`approval failed: ${JSON.stringify(approval)}`);
  return redeem(t, device, request);
}
/**
 * Asks for a session challenge as the desktop does: with proof of the device key over its ID, the time and the audience. A test
 * can sign with another key (`signer`), at another time (`issuedAt`), or for another ID (`deviceId`).
 */
export function challenge(t: Backend, device: TestDevice, options: { issuedAt?: number; signer?: DeviceSecrets; deviceId?: string } = {}) {
  const deviceId = options.deviceId ?? device.id!, issuedAt = options.issuedAt ?? Date.now();
  const proof = signStatement((options.signer ?? device.secrets).signing, 'session.request', { deviceId, issuedAt, audience: DEVICE_AUDIENCE });
  return call.mutation<{ challengeId: string; nonce: string }>(t, 'sessions:challenge', { deviceId, issuedAt, proof });
}
export async function session(t: Backend, device: TestDevice) {
  const { challengeId, nonce } = await challenge(t, device);
  const signature = signStatement(device.secrets.signing, 'session.open', { challengeId, nonce, deviceId: device.id!, audience: DEVICE_AUDIENCE });
  const { token } = await call.action<{ token: string }>(t, 'sessions:open', { challengeId, signature });
  return asToken(t, token);
}
/** Every stored document, for checking what the server can see. */
export async function everything(t: Backend) {
  return t.run(async ctx => {
    const tables = ['accounts', 'enrollments', 'devices', 'presence', 'keyEnvelopes', 'challenges', 'inventories', 'inventoryChunks', 'audit', 'rateLimits', 'confirmations'] as const;
    const out: Record<string, unknown[]> = {};
    for (const table of tables) out[table] = await ctx.db.query(table).collect();
    return out;
  });
}
