/**
 * Kiln Cloud remote requests, protocol version 1 (docs/KILN_CLOUD_REQUESTS.md): one of the person's machines (the **sender**)
 * asks another (the **target**) to do exactly one of two things, through Kiln Cloud, never directly:
 *
 * - `inventory.refresh`: report its personal-location inventory again, exactly as the person already chose to share it;
 * - `skill.install`: install one exact published skill revision into one personal location, with the expected prior state.
 *
 * Nothing else exists: no command, path, router method, setting, approval, deletion or update. The target confirms every request
 * on its own screen before anything happens, and only then claims it online. Like ./cloud.ts this module is shared byte for byte
 * by the Convex functions (convex/requests.ts) and the desktop (packages/cloud/requests.ts), so it uses no Node or browser-only API.
 *
 * Three signed statements (Ed25519, ./cloud.ts statement format, purposes `request.*` reserved for this module):
 * - `request.grant`: the target lets one named sender (exact device and keys) send some actions until an expiry, optionally only
 *   for some items and locations. One-way: it gives the target nothing over the sender, and the sender nothing to pass on.
 * - `request.envelope`: the sender asks for one action, bound to the account, the library epoch, both devices' key IDs, the
 *   target's current connection lease, the grant and its generation, an opaque scope, the expected prior state, an issue time and
 *   a short expiry. The details are sealed to the target (HPKE, ./cloud.ts suite) under a context of their own.
 * - `request.result`: the target answers exactly that envelope (its digest) with an outcome; the details are sealed to the sender.
 *
 * What the server can read: account, device IDs and key IDs, the lease, the grant's actions and generation, random request,
 * batch and grant IDs, opaque digests (scope, expected state, sealed payloads), coarse states and outcomes, sizes and times. Skill
 * identities, revisions, locations, names, reasons and receipts are only ever in sealed payloads. Scope and expected-state digests
 * are keyed with a random 32-byte **scope key** the target makes per grant and seals to the sender, so the server can check that a
 * request is inside a grant's restrictions without being able to tell which item or location either names.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { CLOUD_PROTOCOL, canonical, fromBase64Url, isBase64UrlOf, sha256Hex, utf8, type CanonicalValue } from './cloud';

export const REQUEST_PROTOCOL = 1;
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

export const REQUEST_ACTIONS = ['inventory.refresh', 'skill.install'] as const;
export type RequestAction = (typeof REQUEST_ACTIONS)[number];
export const isRequestAction = (value: unknown): value is RequestAction => typeof value === 'string' && (REQUEST_ACTIONS as readonly string[]).includes(value);

/** Personal skill locations a request may name (packages/cloud/schemas.ts `skillLocations`; a test keeps the two equal). */
export const REQUEST_LOCATIONS = ['agents', 'claude', 'codex', 'copilot'] as const;
export type RequestLocation = (typeof REQUEST_LOCATIONS)[number];

/**
 * How a target answers. `installed`: written, re-read and recorded in a receipt. `current`: the location already held exactly that
 * revision (re-read, nothing written). `refreshed`: a new inventory generation was reported. `skipped`: a precondition didn't hold
 * (changed copy, missing mapping, withdrawn, not current, unverified...). `declined`: the person said no. `failed`: applying failed.
 */
export const REQUEST_OUTCOMES = ['installed', 'current', 'refreshed', 'skipped', 'declined', 'failed'] as const;
export type RequestOutcome = (typeof REQUEST_OUTCOMES)[number];
/** The only outcomes that can ever be shown as success, per action. */
export const SUCCESS_OUTCOMES: Record<RequestAction, readonly RequestOutcome[]> = { 'inventory.refresh': ['refreshed'], 'skill.install': ['installed', 'current'] };
/** Outcomes a target may give without claiming: it changed nothing. */
export const UNCLAIMED_OUTCOMES: readonly RequestOutcome[] = ['skipped', 'declined'];
/** Outcomes after a claim (the person confirmed and the server rechecked everything). */
export const CLAIMED_OUTCOMES: Record<RequestAction, readonly RequestOutcome[]> = { 'inventory.refresh': ['refreshed', 'skipped', 'failed'], 'skill.install': ['installed', 'current', 'skipped', 'failed'] };
export const outcomeAllowed = (action: RequestAction, outcome: RequestOutcome, claimed: boolean) => (claimed ? CLAIMED_OUTCOMES[action] : UNCLAIMED_OUTCOMES).includes(outcome);
export const isSuccess = (action: RequestAction, outcome: RequestOutcome) => SUCCESS_OUTCOMES[action].includes(outcome);

/**
 * A request as the relay tracks it. `sent`: waiting for the target's current connection. `received`: the target has it (shown,
 * awaiting confirmation). `claimed`: the person confirmed and the server's fresh checks passed; the target applies it. `completed`:
 * a signed result is stored. The rest are ends without a result.
 */
export const REQUEST_STATES = ['sent', 'received', 'claimed', 'completed', 'cancelled', 'expired', 'revoked'] as const;
export type RequestState = (typeof REQUEST_STATES)[number];
export const PENDING_STATES: readonly RequestState[] = ['sent', 'received'];
export const OPEN_STATES: readonly RequestState[] = ['sent', 'received', 'claimed'];
/**
 * Why the relay ended a request without a result. Coarse on purpose: details stay on the machines.
 * `reconnected`: the target opened a new connection lease; `offline`: its lease lapsed; `unanswered`: claimed but no result within
 * `resultWindowMs`; `grant`: the grant was revoked or expired; `replaced`: a newer grant replaced it; `removed`: a device left the
 * account; `reset`: a new library was started.
 */
export const END_REASONS = ['cancelled', 'expired', 'reconnected', 'offline', 'unanswered', 'grant', 'replaced', 'removed', 'reset'] as const;
export type EndReason = (typeof END_REASONS)[number];

export const REQUEST_LIMITS = {
  /** A grant lives at least this long and at most this long (the desktop offers a few choices in between). */
  minGrantMs: 10 * MINUTE,
  maxGrantMs: 30 * DAY,
  defaultGrantMs: 7 * DAY,
  /** Restrictions per grant: item scopes and location scopes. */
  maxGrantItems: 100,
  maxGrantLocations: REQUEST_LOCATIONS.length,
  grantWritesPerMinute: 20,
  /** A connection lease lapses this long after it was opened or last renewed; the desktop renews it every `leaseRenewMs`. */
  leaseTtlMs: 2 * MINUTE,
  leaseRenewMs: 40_000,
  leaseOpensPerMinute: 20,
  leaseRenewsPerMinute: 10,
  /** A request lives between these, from its issue time; the desktop uses the default. */
  minTtlMs: MINUTE,
  maxTtlMs: 15 * MINUTE,
  defaultTtlMs: 10 * MINUTE,
  /** How far a signed time may be from the server's clock. Desktops sign with the server's time (offset from lease answers). */
  skewMs: 2 * MINUTE,
  /** Requests per `requests:send` call (one batch). */
  maxBatch: 50,
  /** Requests one device may send per minute. */
  sendsPerMinute: 120,
  /** Requests waiting (sent or received) per target and per sender, and claimed without a result per target. */
  maxPendingPerTarget: 100,
  maxPendingPerSender: 200,
  maxClaimedPerTarget: 50,
  claimsPerMinute: 60,
  answersPerMinute: 120,
  /** Sealed payloads (base64url characters of the HPKE ciphertext). */
  payloadChars: 4_096,
  resultChars: 4_096,
  /** After a claim, the target has this long to store its signed result (it resubmits the same one after a lost answer or a crash). */
  resultWindowMs: DAY,
  /** Ended requests (and grants no longer active) are kept this long for both machines' history, then deleted. */
  keepMs: 7 * DAY,
  /** Requests `requests:outbox` lists, newest first. */
  outboxLimit: 200,
} as const;

// ---------------------------------------------------------------------------------------------------------------------------
// Identifiers

const HEX32 = /^[a-f0-9]{32}$/, HEX64 = /^[a-f0-9]{64}$/, DEVICE = /^[a-z0-9]{10,64}$/, KEY_ID = /^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/;
/** A request, batch, grant or lease ID: 128 random bits as lowercase hex, chosen by the device that makes it. */
export const isRequestId = (value: unknown): value is string => typeof value === 'string' && HEX32.test(value);
export const isDigest = (value: unknown): value is string => typeof value === 'string' && HEX64.test(value);
/** A Convex document ID of an account or device, as the other Cloud records name them. */
export const isDeviceRef = (value: unknown): value is string => typeof value === 'string' && DEVICE.test(value);
/** A device's key ID: its key fingerprint (./cloud.ts `keyFingerprint`), which each side computes from the pinned keys. */
export const isKeyId = (value: unknown): value is string => typeof value === 'string' && KEY_ID.test(value);
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isPositive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
const sortedUnique = (list: readonly string[]) => list.every((value, i) => i === 0 || list[i - 1] < value);

// ---------------------------------------------------------------------------------------------------------------------------
// Statements

/** Signed by the target. `items` and `locations` restrict `skill.install` (null: any); both are lists of scope digests, sorted. */
export type GrantStatement = {
  protocol: number;
  accountId: string;
  /** The account's library epoch (`accounts.libraryFrom`, 1 before any fresh start): a new library voids every grant. */
  libraryEpoch: number;
  grantId: string;
  /** Counts the grants this target issued to this sender; a newer one replaces the older at once. */
  generation: number;
  target: string;
  targetKeyId: string;
  sender: string;
  senderKeyId: string;
  /** Sorted, unique, at least one. */
  actions: RequestAction[];
  items: string[] | null;
  locations: string[] | null;
  /** `sealedDigest('grant', ...)` of the scope key sealed to the sender. */
  sealed: string;
  issuedAt: number;
  expiresAt: number;
};
/** Signed by the sender. `item` and `location` are scope digests for `skill.install`, null for `inventory.refresh`. */
export type RequestEnvelope = {
  protocol: number;
  accountId: string;
  libraryEpoch: number;
  op: string;
  batch: string;
  sender: string;
  senderKeyId: string;
  target: string;
  targetKeyId: string;
  /** The target's connection lease the request is for: a later connection never receives it. */
  lease: string;
  grantId: string;
  grantGeneration: number;
  action: RequestAction;
  item: string | null;
  location: string | null;
  /** `expectScope`: the prior state the sender's preview was made against, keyed so the server can't read it. */
  expect: string;
  /** `sealedDigest('request', ...)` of the sealed details. */
  payload: string;
  issuedAt: number;
  expiresAt: number;
};
/** Signed by the target. */
export type ResultStatement = {
  protocol: number;
  accountId: string;
  libraryEpoch: number;
  op: string;
  /** `requestDigest` of the envelope it answers. */
  request: string;
  sender: string;
  target: string;
  action: RequestAction;
  outcome: RequestOutcome;
  /** `sealedDigest('result', ...)` of the details sealed to the sender. */
  payload: string;
  completedAt: number;
};
export type RequestStatements = { 'request.grant': GrantStatement; 'request.envelope': RequestEnvelope; 'request.result': ResultStatement };
export type RequestPurpose = keyof RequestStatements;

export const requestStatement = <P extends RequestPurpose>(purpose: P, payload: RequestStatements[P]) =>
  utf8(`kiln-cloud/${CLOUD_PROTOCOL}\n${purpose}\n${canonical(payload as unknown as CanonicalValue)}`);
/** Strict RFC 8032 verification, like ./cloud.ts `verifyStatement`. Any malformed input is simply not a valid signature. */
export function verifyRequestStatement<P extends RequestPurpose>(signingKey: string, purpose: P, payload: RequestStatements[P], signature: string): boolean {
  try {
    if (!isBase64UrlOf(signingKey, 32) || !isBase64UrlOf(signature, 64)) return false;
    return ed25519.verify(fromBase64Url(signature), requestStatement(purpose, payload), fromBase64Url(signingKey), { zip215: false });
  } catch { return false; }
}
/** The digest a result names for the envelope it answers. */
export const requestDigest = (envelope: RequestEnvelope) => sha256Hex(requestStatement('request.envelope', envelope));
export const grantDigest = (grant: GrantStatement) => sha256Hex(requestStatement('request.grant', grant));

/** A sealed payload: HPKE base mode, X25519 encapsulated key and AES-256-GCM ciphertext, both base64url. */
export type Sealed = { enc: string; ciphertext: string };
/** The digest a statement names for a sealed payload, so it can't be swapped under the signature. Separate per kind. */
export const sealedDigest = (kind: 'grant' | 'request' | 'result', sealed: Sealed) => sha256Hex(`kiln-cloud/${CLOUD_PROTOCOL} request-sealed-${kind}\n${sealed.enc}.${sealed.ciphertext}`);
/** The ciphertext of a sealed scope key: 32 bytes and a 16-byte tag. */
export const SCOPE_KEY_CIPHERTEXT_BYTES = 48;
/** Whether a sealed payload is well formed: a 32-byte encapsulated key and 1..`maxChars` characters of ciphertext. */
export function sealedProblem(sealed: Sealed, maxChars: number, exactBytes?: number): string | null {
  if (!sealed || typeof sealed !== 'object' || !isBase64UrlOf(sealed.enc, 32)) return 'The sealed payload is malformed.';
  if (exactBytes !== undefined) return isBase64UrlOf(sealed.ciphertext, exactBytes) ? null : 'The sealed payload is malformed.';
  if (typeof sealed.ciphertext !== 'string' || sealed.ciphertext.length < 22 || sealed.ciphertext.length > maxChars || !/^[A-Za-z0-9_-]+$/.test(sealed.ciphertext)) return 'The sealed payload is malformed or too large.';
  try { fromBase64Url(sealed.ciphertext); } catch { return 'The sealed payload is malformed.'; }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------
// HPKE contexts: each sealed payload is bound to what it belongs to, under a label of its own

/** The scope key sealed to the sender for one grant. */
export const grantKeyInfo = (g: Pick<GrantStatement, 'accountId' | 'libraryEpoch' | 'grantId' | 'generation' | 'target' | 'sender' | 'senderKeyId'>) =>
  utf8(`kiln-cloud/${CLOUD_PROTOCOL} request-grant-key ${canonical({ protocol: REQUEST_PROTOCOL, accountId: g.accountId, libraryEpoch: g.libraryEpoch, grantId: g.grantId, generation: g.generation, target: g.target, sender: g.sender, senderKeyId: g.senderKeyId })}`);
/** A request's details sealed to the target. */
export const requestPayloadInfo = (e: Pick<RequestEnvelope, 'accountId' | 'libraryEpoch' | 'op' | 'batch' | 'sender' | 'target' | 'targetKeyId' | 'action' | 'grantId' | 'grantGeneration'>) =>
  utf8(`kiln-cloud/${CLOUD_PROTOCOL} request-payload ${canonical({ protocol: REQUEST_PROTOCOL, accountId: e.accountId, libraryEpoch: e.libraryEpoch, op: e.op, batch: e.batch, sender: e.sender, target: e.target, targetKeyId: e.targetKeyId, action: e.action, grantId: e.grantId, grantGeneration: e.grantGeneration })}`);
/** A result's details sealed to the sender. */
export const resultPayloadInfo = (r: Pick<ResultStatement, 'accountId' | 'libraryEpoch' | 'op' | 'request' | 'sender' | 'target' | 'action' | 'outcome'>) =>
  utf8(`kiln-cloud/${CLOUD_PROTOCOL} request-result ${canonical({ protocol: REQUEST_PROTOCOL, accountId: r.accountId, libraryEpoch: r.libraryEpoch, op: r.op, request: r.request, sender: r.sender, target: r.target, action: r.action, outcome: r.outcome })}`);

// ---------------------------------------------------------------------------------------------------------------------------
// Keyed scope digests

const keyed = (scopeKey: Uint8Array, label: string, fields: CanonicalValue) => {
  if (scopeKey.length !== 32) throw new Error('A scope key is 32 bytes.');
  return Array.from(hmac(sha256, scopeKey, utf8(`kiln-cloud/${CLOUD_PROTOCOL} request-${label}\n${canonical(fields)}`)), b => b.toString(16).padStart(2, '0')).join('');
};
/** One published item, as a grant restriction and a request's `item`: the release library ID and item key the server sees. */
export const itemScope = (scopeKey: Uint8Array, f: { accountId: string; grantId: string; libraryId: string; itemKey: string }) =>
  keyed(scopeKey, 'item', { accountId: f.accountId, grantId: f.grantId, libraryId: f.libraryId, itemKey: f.itemKey });
/** One personal location, as a grant restriction and a request's `location`. */
export const locationScope = (scopeKey: Uint8Array, f: { accountId: string; grantId: string; location: RequestLocation }) =>
  keyed(scopeKey, 'location', { accountId: f.accountId, grantId: f.grantId, location: f.location });
/** The expected prior state a request names, keyed and bound to the request ID so equal states don't look equal. */
export const expectScope = (scopeKey: Uint8Array, f: { accountId: string; grantId: string; op: string; expected: CanonicalValue }) =>
  keyed(scopeKey, 'expect', { accountId: f.accountId, grantId: f.grantId, op: f.op, expected: f.expected });

// ---------------------------------------------------------------------------------------------------------------------------
// Shape checks, shared by the server and the desktop. Matching a statement to accounts, devices and records is the caller's job.

const NEWER = 'This request was made by another version of Kiln. Update Kiln on both machines.';
export function grantProblem(g: GrantStatement): string | null {
  if (!g || typeof g !== 'object') return 'Malformed permission.';
  if (g.protocol !== REQUEST_PROTOCOL) return NEWER;
  if (!isDeviceRef(g.accountId) || !isDeviceRef(g.target) || !isDeviceRef(g.sender) || g.target === g.sender) return 'The permission names invalid devices.';
  if (!isKeyId(g.targetKeyId) || !isKeyId(g.senderKeyId) || !isPositive(g.libraryEpoch) || !isRequestId(g.grantId) || !isPositive(g.generation)) return 'The permission is malformed.';
  if (!Array.isArray(g.actions) || !g.actions.length || !g.actions.every(isRequestAction) || !sortedUnique(g.actions)) return 'The permission names invalid actions.';
  for (const [list, max] of [[g.items, REQUEST_LIMITS.maxGrantItems], [g.locations, REQUEST_LIMITS.maxGrantLocations]] as const) {
    if (list === null) continue;
    if (!Array.isArray(list) || !list.length || list.length > max || !list.every(isDigest) || !sortedUnique(list)) return 'The permission’s restrictions are malformed.';
    if (!g.actions.includes('skill.install')) return 'Only installs can be restricted to items or locations.';
  }
  if (!isDigest(g.sealed) || !isTime(g.issuedAt) || !isTime(g.expiresAt)) return 'The permission is malformed.';
  const life = g.expiresAt - g.issuedAt;
  if (life < REQUEST_LIMITS.minGrantMs || life > REQUEST_LIMITS.maxGrantMs) return 'The permission’s lifetime is out of range.';
  return null;
}
export function envelopeProblem(e: RequestEnvelope): string | null {
  if (!e || typeof e !== 'object') return 'Malformed request.';
  if (e.protocol !== REQUEST_PROTOCOL) return NEWER;
  if (!isDeviceRef(e.accountId) || !isDeviceRef(e.sender) || !isDeviceRef(e.target) || e.sender === e.target) return 'The request names invalid devices.';
  if (!isKeyId(e.senderKeyId) || !isKeyId(e.targetKeyId) || !isPositive(e.libraryEpoch)) return 'The request is malformed.';
  if (!isRequestId(e.op) || !isRequestId(e.batch) || !isRequestId(e.lease) || !isRequestId(e.grantId) || !isPositive(e.grantGeneration)) return 'The request is malformed.';
  if (!isRequestAction(e.action)) return 'Kiln Cloud doesn’t relay that kind of request.';
  const scoped = e.action === 'skill.install';
  if (scoped ? !isDigest(e.item) || !isDigest(e.location) : e.item !== null || e.location !== null) return 'The request’s scope is malformed.';
  if (!isDigest(e.expect) || !isDigest(e.payload) || !isTime(e.issuedAt) || !isTime(e.expiresAt)) return 'The request is malformed.';
  const life = e.expiresAt - e.issuedAt;
  if (life < REQUEST_LIMITS.minTtlMs || life > REQUEST_LIMITS.maxTtlMs) return 'The request’s lifetime is out of range.';
  return null;
}
export function resultProblem(r: ResultStatement): string | null {
  if (!r || typeof r !== 'object') return 'Malformed result.';
  if (r.protocol !== REQUEST_PROTOCOL) return NEWER;
  if (!isDeviceRef(r.accountId) || !isDeviceRef(r.sender) || !isDeviceRef(r.target) || r.sender === r.target || !isPositive(r.libraryEpoch)) return 'The result names invalid devices.';
  if (!isRequestId(r.op) || !isDigest(r.request) || !isRequestAction(r.action) || !(REQUEST_OUTCOMES as readonly string[]).includes(r.outcome)) return 'The result is malformed.';
  if (!outcomeAllowed(r.action, r.outcome, true) && !outcomeAllowed(r.action, r.outcome, false)) return 'That outcome doesn’t exist for this request.';
  if (!isDigest(r.payload) || !isTime(r.completedAt)) return 'The result is malformed.';
  return null;
}
