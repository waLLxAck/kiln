/**
 * The desktop's side of Kiln Cloud remote requests (docs/KILN_CLOUD_REQUESTS.md), for the Electron main process only. It signs,
 * seals, sends, receives, verifies and answers requests; it never installs, refreshes or decides anything itself. The desktop
 * integration does that with the typed, verified data this module hands it, and reports back through `answer`.
 *
 * Wiring, all through options so tests run it against the real Convex functions:
 * - `transport`: the device's live Convex connection (packages/cloud/transport.ts);
 * - `device`: this device's account and device IDs, key ID and keys (read at every call: another account or device stops the
 *   client with ACCOUNT_CHANGED);
 * - `libraryEpoch`: the account's current library epoch (`recovery:status` `libraryFrom`);
 * - `pins`: the devices this one verified (packages/cloud/trust.ts). Only they can send to or receive from this device;
 * - `ledger` and `persist`: this device's local record of requests (below), saved before anything that depends on it is sent.
 *
 * Nothing the server says is taken on its word. Answers are parsed strictly; every grant, request and result must be signed by
 * a pinned device with exactly the pinned key and name exactly this account, library epoch, devices and key IDs; sealed details
 * must match their signed digests and open only under their own context; a target accepts requests only under grants in its
 * own ledger and only for its current lease; a sender shows success only for a signed result that matches the exact request it
 * kept in its ledger. Scope keys and sealed details are secrets: never log a `LedgerData`, `IssuedGrant` or `ReceivedGrant`.
 */
import { createPrivateKey, randomBytes, sign } from 'node:crypto';
import { z } from 'zod';
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core';
import type { KeyPair } from './crypto';
import { cloudErrorCode, cloudErrorMessage, type CloudTransport } from './transport';
import type { Pin } from './trust';
import type { VerifiedHead } from './releases';
import { canonical, fromBase64Url, keyFingerprint, sha256Hex, toBase64Url, utf8, type CanonicalValue } from '../protocol/cloud';
import {
  END_REASONS, REQUEST_ACTIONS, REQUEST_LIMITS, REQUEST_LOCATIONS, REQUEST_OUTCOMES, REQUEST_PROTOCOL, REQUEST_STATES, SCOPE_KEY_CIPHERTEXT_BYTES,
  envelopeProblem, expectScope, grantKeyInfo, grantProblem, isSuccess, itemScope, locationScope, outcomeAllowed, requestDigest, requestPayloadInfo,
  requestStatement, resultPayloadInfo, resultProblem, sealedDigest, verifyRequestStatement,
  type EndReason, type GrantStatement, type RequestAction, type RequestEnvelope, type RequestLocation, type RequestOutcome, type RequestPurpose,
  type RequestState, type RequestStatements, type ResultStatement, type Sealed,
} from '../protocol/requests';

// ---------------------------------------------------------------------------------------------------------------------------
// Shapes

const id = z.string().regex(/^[a-z0-9]{10,64}$/);
const hex32 = z.string().regex(/^[a-f0-9]{32}$/);
const hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const opaque = z.string().regex(/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/);
const keyId = z.string().regex(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/);
const time = z.number().int().nonnegative();
const positive = z.number().int().positive();
const B64 = /^[A-Za-z0-9_-]+$/;
const b64 = (bytes: number) => z.string().regex(B64).length(Math.ceil((bytes * 4) / 3));
const action = z.enum(REQUEST_ACTIONS);
const outcome = z.enum(REQUEST_OUTCOMES);
const state = z.enum(REQUEST_STATES);
const endReason = z.enum(END_REASONS);
const sealedOf = (maxChars: number) => z.strictObject({ enc: b64(32), ciphertext: z.string().regex(B64).min(22).max(maxChars) });
const scopeKeySealed = z.strictObject({ enc: b64(32), ciphertext: b64(SCOPE_KEY_CIPHERTEXT_BYTES) });

export const grantSchema = z.strictObject({
  protocol: z.number().int(), accountId: id, libraryEpoch: positive, grantId: hex32, generation: positive, target: id, targetKeyId: keyId, sender: id, senderKeyId: keyId,
  actions: z.array(action).min(1).max(REQUEST_ACTIONS.length), items: z.array(hex64).max(REQUEST_LIMITS.maxGrantItems).nullable(),
  locations: z.array(hex64).max(REQUEST_LIMITS.maxGrantLocations).nullable(), sealed: hex64, issuedAt: time, expiresAt: time,
});
export const envelopeSchema = z.strictObject({
  protocol: z.number().int(), accountId: id, libraryEpoch: positive, op: hex32, batch: hex32, sender: id, senderKeyId: keyId, target: id, targetKeyId: keyId,
  lease: hex32, grantId: hex32, grantGeneration: positive, action, item: hex64.nullable(), location: hex64.nullable(), expect: hex64, payload: hex64, issuedAt: time, expiresAt: time,
});
export const resultStatementSchema = z.strictObject({
  protocol: z.number().int(), accountId: id, libraryEpoch: positive, op: hex32, request: hex64, sender: id, target: id, action, outcome, payload: hex64, completedAt: time,
});
const grantRow = { grant: grantSchema, signature: b64(64), sealed: scopeKeySealed, createdAt: time };
const grantsAnswer = z.strictObject({
  issued: z.array(z.strictObject(grantRow)).max(200),
  received: z.array(z.strictObject({ ...grantRow, lease: z.strictObject({ lease: hex32, expiresAt: time }).nullable() })).max(200),
});
const leaseAnswer = z.strictObject({ lease: hex32, expiresAt: time, serverTime: time });
const grantStatus = z.enum(['active', 'revoked', 'replaced', 'expired']);
const issueAnswer = z.strictObject({ grantId: hex32, generation: positive, status: grantStatus, serverTime: time });
const revokeAnswer = z.strictObject({ grantId: hex32, status: grantStatus });
export const SEND_REFUSALS = ['DUPLICATE', 'STALE', 'CLOCK', 'EXPIRED', 'TARGET', 'GRANT', 'SCOPE', 'OFFLINE', 'BUSY'] as const;
export type SendRefusal = (typeof SEND_REFUSALS)[number];
const sendAnswer = z.strictObject({
  serverTime: time,
  ops: z.array(z.union([z.strictObject({ op: hex32, accepted: z.literal(true), state }), z.strictObject({ op: hex32, accepted: z.literal(false), refused: z.enum(SEND_REFUSALS) })])).max(REQUEST_LIMITS.maxBatch),
});
const endAnswer = z.strictObject({ op: hex32, state, reason: endReason.nullable() });
const storedResult = z.strictObject({ statement: resultStatementSchema, signature: b64(64), sealed: sealedOf(REQUEST_LIMITS.resultChars) });
const senderRowSchema = z.strictObject({
  op: hex32, batch: hex32, target: id, action, state, reason: endReason.nullable(), outcome: outcome.nullable(), envelope: envelopeSchema, signature: b64(64),
  result: storedResult.nullable(), createdAt: time, expiresAt: time, receivedAt: time.nullable(), claimedAt: time.nullable(), completedAt: time.nullable(), changedAt: time,
});
export type SenderRow = z.infer<typeof senderRowSchema>;
const outboxAnswer = z.strictObject({ ops: z.array(senderRowSchema).max(REQUEST_LIMITS.outboxLimit) });
const inboxRowSchema = z.strictObject({ op: hex32, batch: hex32, state: z.enum(['sent', 'received']), envelope: envelopeSchema, signature: b64(64), sealed: sealedOf(REQUEST_LIMITS.payloadChars), createdAt: time, expiresAt: time });
export type InboxRow = z.infer<typeof inboxRowSchema>;
const inboxAnswer = z.union([
  z.strictObject({ accepting: z.literal(true), lease: hex32, requests: z.array(inboxRowSchema).max(REQUEST_LIMITS.maxPendingPerTarget) }),
  z.strictObject({ accepting: z.literal(false), reason: z.string().max(40) }),
]);
const claimAnswer = z.union([
  z.strictObject({ op: hex32, claimed: z.literal(true), claimedAt: time, resultBy: time, serverTime: time, startBy: time }),
  z.strictObject({ op: hex32, claimed: z.literal(false), state, reason: endReason.nullable() }),
]);
const completeAnswer = z.union([
  z.strictObject({ op: hex32, accepted: z.literal(true), state: z.literal('completed'), outcome: outcome.nullable() }),
  z.strictObject({ op: hex32, accepted: z.literal(false), state, reason: endReason.nullable() }),
]);
const claimedRowSchema = z.strictObject({ op: hex32, batch: hex32, envelope: envelopeSchema, signature: b64(64), sealed: sealedOf(REQUEST_LIMITS.payloadChars), claimedAt: time, resultBy: time });
const claimedAnswer = z.strictObject({ ops: z.array(claimedRowSchema).max(REQUEST_LIMITS.maxClaimedPerTarget + 10) });
const statusAnswer = z.strictObject({ op: hex32, role: z.enum(['sender', 'target']), state, reason: endReason.nullable(), outcome: outcome.nullable(), changedAt: time, result: storedResult.nullable() });

// ---------------------------------------------------------------------------------------------------------------------------
// Sealed details: what only the two machines read

export const requestLocationSchema = z.enum(REQUEST_LOCATIONS);
/** The exact published revision a request names: the release (as the server files it) and the revision record it carries. */
export const releaseRefSchema = z.strictObject({
  libraryId: opaque, itemKey: opaque, releaseId: hex32,
  /** The library identity and stable item ID the release's revision record names (packages/cloud/releases.ts `ReleaseRevision`). */
  library: hex32, item: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  revision: hex64, hashVersion: z.union([z.literal(1), z.literal(2)]), rendered: hex64,
});
export type ReleaseRef = z.infer<typeof releaseRefSchema>;
/**
 * What the sender's preview saw at the target location, from the target's last verified inventory: no copy of the skill there, or
 * a Kiln-owned unchanged copy with this rendered digest. Anything else (edited, unmanaged, missing mapping) is never eligible.
 */
export const expectedInstallSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('absent') }),
  z.strictObject({ kind: z.literal('owned'), rendered: hex64 }),
]);
export type ExpectedInstall = z.infer<typeof expectedInstallSchema>;
export const installPayloadSchema = z.strictObject({
  v: z.literal(1), action: z.literal('skill.install'), release: releaseRefSchema, location: requestLocationSchema, expected: expectedInstallSchema,
  /** The target inventory generation the preview came from (null when it had none). */
  inventory: positive.nullable(),
});
export const refreshPayloadSchema = z.strictObject({ v: z.literal(1), action: z.literal('inventory.refresh'), inventory: positive.nullable() });
export const requestPayloadSchema = z.discriminatedUnion('action', [installPayloadSchema, refreshPayloadSchema]);
export type InstallPayload = z.infer<typeof installPayloadSchema>;
export type RefreshPayload = z.infer<typeof refreshPayloadSchema>;
export type RequestPayload = z.infer<typeof requestPayloadSchema>;

/** Why a target didn't do what was asked. Sealed to the sender; the server only sees the outcome. */
export const RESULT_REASONS = [
  'declined', 'disabled', 'not-allowed', 'expired', 'unverified', 'not-current', 'withdrawn', 'unmapped', 'changed', 'unmanaged', 'incompatible', 'interrupted', 'error',
] as const;
export type ResultReason = (typeof RESULT_REASONS)[number];
const resultReason = z.enum(RESULT_REASONS);
export const installResultSchema = z.strictObject({
  v: z.literal(1), action: z.literal('skill.install'), outcome, reason: resultReason.nullable(), location: requestLocationSchema.nullable(),
  /** What the target verified at the location after the outcome (success only). */
  revision: hex64.nullable(), rendered: hex64.nullable(),
  /** `receiptDigest` of the local receipt for that copy (success only); the receipt itself never leaves the target. */
  receipt: hex64.nullable(),
  /** The inventory generation the target reported afterwards, if it did. */
  inventory: positive.nullable(),
});
export const refreshResultSchema = z.strictObject({ v: z.literal(1), action: z.literal('inventory.refresh'), outcome, reason: resultReason.nullable(), generation: positive.nullable() });
export const resultPayloadSchema = z.discriminatedUnion('action', [installResultSchema, refreshResultSchema]);
export type ResultPayload = z.infer<typeof resultPayloadSchema>;

/** What the keyed `expect` digest covers for a request's details. */
export const expectedOf = (payload: RequestPayload): CanonicalValue => payload.action === 'skill.install'
  ? { action: payload.action, expected: payload.expected, inventory: payload.inventory }
  : { action: payload.action, inventory: payload.inventory };
/** The digest of a local receipt a result names: bound to the request, so it can't be matched across requests. */
export const receiptDigest = (op: string, receiptId: string) => sha256Hex(`kiln-cloud/1 request-receipt\n${canonical({ op, receipt: receiptId })}`);

// ---------------------------------------------------------------------------------------------------------------------------
// The ledger: what this device keeps locally (persisted by the desktop, never sent)

/** A grant this device issued. The authority for every request it receives: the server's copy is never consulted for that. */
export type IssuedGrant = {
  grant: GrantStatement; signature: string;
  /** Secret: the scope key (32 bytes, base64url) keying this grant's scope digests. */
  scopeKey: string;
  /** Exactly who it was issued to. */
  sender: Pin;
  /** The restrictions in plain form (null: any), for display and for checking requests. */
  items: { libraryId: string; itemKey: string }[] | null;
  locations: RequestLocation[] | null;
  /** Revoked (or replaced) locally: refused at once, even while the server can't be told. */
  revokedAt: number | null;
  /** The server confirmed it (false while issuing, or after a lost answer). */
  confirmed: boolean;
};
/** A request this device saw as target: its digest (a reused ID with another digest is refused) and how far it got. */
export type SeenRequest = { request: string; grantId: string; expiresAt: number; state: 'shown' | 'claimed' | 'answered'; claimedAt: number | null };
/** A signed answer, kept until the server acknowledged it, then for `keepMs`: resubmitted unchanged after a lost answer or a restart. */
export type SignedResult = { op: string; statement: ResultStatement; signature: string; sealed: Sealed; acknowledged: boolean; at: number };
/** A request this device sent: the exact envelope and details, the only basis for accepting its result as success. */
export type SentRequest = { op: string; batch: string; target: Pin; envelope: RequestEnvelope; signature: string; payload: RequestPayload; sentAt: number; refused: SendRefusal | null };
export type LedgerData = {
  version: 1; accountId: string; deviceId: string;
  /** The person's "Disable remote requests" switch on this machine: works offline, refuses everything while set. */
  disabled: boolean;
  issued: IssuedGrant[];
  seen: Record<string, SeenRequest>;
  results: Record<string, SignedResult>;
  sent: Record<string, SentRequest>;
};

const pinSchema = z.strictObject({ deviceId: id, signingKey: b64(32), encryptionKey: b64(32) });
const issuedSchema = z.strictObject({
  grant: grantSchema, signature: b64(64), scopeKey: b64(32), sender: pinSchema,
  items: z.array(z.strictObject({ libraryId: opaque, itemKey: opaque })).max(REQUEST_LIMITS.maxGrantItems).nullable(),
  locations: z.array(requestLocationSchema).max(REQUEST_LOCATIONS.length).nullable(), revokedAt: time.nullable(), confirmed: z.boolean(),
});
const seenSchema = z.strictObject({ request: hex64, grantId: hex32, expiresAt: time, state: z.enum(['shown', 'claimed', 'answered']), claimedAt: time.nullable() });
const signedSchema = z.strictObject({ op: hex32, statement: resultStatementSchema, signature: b64(64), sealed: sealedOf(REQUEST_LIMITS.resultChars), acknowledged: z.boolean(), at: time });
const sentSchema = z.strictObject({ op: hex32, batch: hex32, target: pinSchema, envelope: envelopeSchema, signature: b64(64), payload: requestPayloadSchema, sentAt: time, refused: z.enum(SEND_REFUSALS).nullable() });

/**
 * This device's local record of remote requests (`LedgerData`). Load it with `from` (bound to one account and device: a ledger of
 * another account or device, or a malformed one, starts empty, which refuses every request), save `toJSON()` when the client's
 * `persist` asks. Entries are pruned `keepMs` after they stop mattering.
 */
export class RequestLedger {
  private constructor(private data: LedgerData) {}
  static empty(owner: { accountId: string; deviceId: string }) { return new RequestLedger({ version: 1, accountId: owner.accountId, deviceId: owner.deviceId, disabled: false, issued: [], seen: {}, results: {}, sent: {} }); }
  static from(value: unknown, owner: { accountId: string; deviceId: string }) {
    const ledger = RequestLedger.empty(owner);
    if (!value || typeof value !== 'object') return ledger;
    const raw = value as Partial<Record<keyof LedgerData, unknown>>;
    if (raw.version !== 1 || raw.accountId !== owner.accountId || raw.deviceId !== owner.deviceId) return ledger;
    // Entry by entry: a malformed entry is dropped (a dropped grant refuses its requests; a dropped sent record never shows success).
    const d = ledger.data;
    d.disabled = raw.disabled === true;
    for (const entry of Array.isArray(raw.issued) ? raw.issued.slice(0, 1000) : []) { const p = issuedSchema.safeParse(entry); if (p.success) d.issued.push(p.data as IssuedGrant); }
    const each = <T>(source: unknown, schema: z.ZodType<T>, into: Record<string, T>) => {
      if (!source || typeof source !== 'object') return;
      for (const [key, entry] of Object.entries(source).slice(0, 20_000)) { const p = schema.safeParse(entry); if (p.success && /^[a-f0-9]{32}$/.test(key)) into[key] = p.data; }
    };
    each(raw.seen, seenSchema, d.seen); each(raw.results, signedSchema as z.ZodType<SignedResult>, d.results); each(raw.sent, sentSchema as z.ZodType<SentRequest>, d.sent);
    return ledger;
  }
  toJSON(): LedgerData { return structuredClone(this.data); }
  get owner() { return { accountId: this.data.accountId, deviceId: this.data.deviceId }; }
  get disabled() { return this.data.disabled; }
  set disabled(value: boolean) { this.data.disabled = value; }
  get issued(): readonly IssuedGrant[] { return this.data.issued; }
  addIssued(grant: IssuedGrant) { this.data.issued.push(grant); }
  removeIssued(grantId: string) { this.data.issued = this.data.issued.filter(g => g.grant.grantId !== grantId); }
  issuedGrant(grantId: string) { return this.data.issued.find(g => g.grant.grantId === grantId); }
  seen(op: string): SeenRequest | undefined { return this.data.seen[op]; }
  setSeen(op: string, entry: SeenRequest) { this.data.seen[op] = entry; }
  result(op: string): SignedResult | undefined { return this.data.results[op]; }
  setResult(signed: SignedResult) { this.data.results[signed.op] = signed; }
  get results(): readonly SignedResult[] { return Object.values(this.data.results); }
  sent(op: string): SentRequest | undefined { return this.data.sent[op]; }
  setSent(entry: SentRequest) { this.data.sent[entry.op] = entry; }
  get sentRequests(): readonly SentRequest[] { return Object.values(this.data.sent); }
  /** Drops what no longer matters: requests and results ended `keepMs` ago, grants expired or revoked `keepMs` ago. */
  prune(now: number) {
    const old = now - REQUEST_LIMITS.keepMs;
    this.data.issued = this.data.issued.filter(g => g.grant.expiresAt > old && (g.revokedAt === null || g.revokedAt > old));
    for (const [op, entry] of Object.entries(this.data.seen)) if (entry.expiresAt < old && entry.state !== 'claimed') delete this.data.seen[op];
    for (const [op, entry] of Object.entries(this.data.results)) if (entry.acknowledged && entry.at < old) delete this.data.results[op];
    for (const [op, entry] of Object.entries(this.data.sent)) if (entry.envelope.expiresAt < old - REQUEST_LIMITS.resultWindowMs) delete this.data.sent[op];
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// Errors and crypto

export type RequestErrorCode =
  /** The device's account or device changed under this client (sign-out, another account): make a new client. */
  | 'ACCOUNT_CHANGED'
  /** The connection lease changed (a reconnect) since the request was shown: it can't be claimed any more. */
  | 'LEASE_CHANGED'
  | 'NO_LEASE'
  /** Remote requests are switched off on this machine. */
  | 'DISABLED'
  /** A signature, digest, key or sealed payload failed a check, or the server's answer was malformed. */
  | 'UNVERIFIED'
  /** No grant allows this (revoked, replaced, expired, other action or scope), or the device isn't pinned. */
  | 'NOT_ALLOWED'
  /** The local confirmation doesn't name exactly this request, destination and revision. */
  | 'CONFIRMATION'
  | 'EXPIRED'
  | 'INVALID_INPUT'
  /** The network or the server failed; safe to retry. */
  | 'UNAVAILABLE'
  /** A Kiln Cloud refusal (lib/access.ts codes: CONFLICT, NOT_FOUND, DEVICE_REVOKED, PAYMENT_REQUIRED, PAUSED, RATE_LIMITED...). */
  | (string & {});
export class RequestError extends Error { constructor(readonly code: RequestErrorCode, message: string) { super(message); this.name = 'RequestError'; } }
export function asRequestError(error: unknown): RequestError {
  if (error instanceof RequestError) return error;
  if (error instanceof z.ZodError) return new RequestError('UNVERIFIED', 'Kiln Cloud sent an unexpected answer.');
  return new RequestError(cloudErrorCode(error) ?? 'UNAVAILABLE', cloudErrorMessage(error));
}

const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
async function seal(recipientKey: string, info: Uint8Array, plaintext: Uint8Array): Promise<Sealed> {
  const recipientPublicKey = await suite.kem.deserializePublicKey(fromBase64Url(recipientKey));
  const sealed = await suite.seal({ recipientPublicKey, info }, plaintext);
  return { enc: toBase64Url(new Uint8Array(sealed.enc)), ciphertext: toBase64Url(new Uint8Array(sealed.ct)) };
}
async function open(encryption: KeyPair, info: Uint8Array, sealed: Sealed): Promise<Uint8Array | null> {
  try {
    const recipientKey = await suite.kem.deserializePrivateKey(fromBase64Url(encryption.d));
    return new Uint8Array(await suite.open({ recipientKey, enc: fromBase64Url(sealed.enc), info }, fromBase64Url(sealed.ciphertext)));
  } catch { return null; }
}
const json = (bytes: Uint8Array | null) => { if (!bytes) return null; try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown; } catch { return null; } };
function signRequest<P extends RequestPurpose>(signing: KeyPair, purpose: P, payload: RequestStatements[P]) {
  const key = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: signing.d, x: signing.x }, format: 'jwk' });
  return toBase64Url(new Uint8Array(sign(null, requestStatement(purpose, payload), key)));
}
const randomId = () => randomBytes(16).toString('hex');
const sorted = (list: string[]) => [...new Set(list)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const samePin = (a: Pin, b: Pin) => a.deviceId === b.deviceId && a.signingKey === b.signingKey && a.encryptionKey === b.encryptionKey;
const keyIdOf = (pin: Pin) => keyFingerprint(pin.signingKey, pin.encryptionKey);

// ---------------------------------------------------------------------------------------------------------------------------
// Typed views handed to the desktop

/** What `issueGrant` takes: the sender (pinned), the actions, optional install restrictions, and the lifetime (default 7 days). */
export type GrantInput = { sender: Pin; actions: RequestAction[]; items?: { libraryId: string; itemKey: string }[] | null; locations?: RequestLocation[] | null; lifetimeMs?: number };
/** This device as the client needs it. `signing` and `encryption` hold private halves: main process only. */
export type RequestDevice = { accountId: string; deviceId: string; keyId: string; signing: KeyPair; encryption: KeyPair };

/** A grant another machine issued to this one, verified against that machine's pinned key, with its scope key opened. */
export type ReceivedGrant = {
  grant: GrantStatement; signature: string; target: Pin;
  /** Secret: keys the scope digests of requests under this grant. */
  scopeKey: Uint8Array;
  /** The target's current connection lease, or null while it isn't connected: requests can only be sent while it is. */
  lease: { lease: string; expiresAt: number } | null;
};
/**
 * One exact install the sender may propose, built from the comparison model's eligible rows (packages/fleet), never typed by
 * hand: the target, one personal location there, one verified current release with its revision record, and the prior state the
 * target's last verified inventory showed at that location (`inventory`: that inventory's generation).
 */
export type InstallOffer = { action: 'skill.install'; target: Pin; location: RequestLocation; release: ReleaseRef; expected: ExpectedInstall; inventory: number | null };
/** Asks the target to report its shared inventory again. `inventory`: the generation the sender last saw (null for none). */
export type RefreshOffer = { action: 'inventory.refresh'; target: Pin; inventory: number | null };
export type RequestOffer = InstallOffer | RefreshOffer;
/** Why an offer wasn't prepared: no grant from that target, not connected now, the grant doesn't cover it, or malformed. */
export type OfferSkip = { offer: RequestOffer; reason: 'no-grant' | 'offline' | 'not-allowed' | 'scope' | 'invalid' };
export type PreparedRequest = { op: string; batch: string; target: Pin; envelope: RequestEnvelope; signature: string; sealed: Sealed; payload: RequestPayload };
export type PreparedBatch = { batch: string; requests: PreparedRequest[]; skipped: OfferSkip[] };
export type SendResult = { op: string; accepted: true; state: RequestState } | { op: string; accepted: false; refused: SendRefusal };

/**
 * How the sender shows one request. `received`: on the target, awaiting confirmation; `applying`: confirmed and claimed;
 * `verified`: a signed result for exactly this request, success, matching what was asked; `unverified`: the server says it ended
 * with a result this device can't verify or match (never shown as success); `refused`: the relay refused to send it.
 */
export type SenderStatus = 'sent' | 'received' | 'applying' | 'verified' | 'skipped' | 'declined' | 'failed' | 'cancelled' | 'expired' | 'revoked' | 'unverified' | 'refused';
export type VerifiedResult = { statement: ResultStatement; signature: string; payload: ResultPayload; success: boolean };
export type SenderView = {
  op: string; batch: string; target: string; action: RequestAction; status: SenderStatus;
  /** The relay's end reason, or the target's sealed reason for skipped, declined and failed. */
  reason: EndReason | ResultReason | SendRefusal | null;
  /** This device's own record of what it asked (null when the ledger lost it: such a request never shows success). */
  sent: SentRequest | null;
  result: VerifiedResult | null;
  /** Problems found verifying the result, for diagnostics; never shown as detail to the server. */
  problem: string | null;
  cancellable: boolean;
  /** Retry from a fresh preview only (`prepare` again): never re-send this request. */
  retryable: boolean;
  createdAt: number; changedAt: number;
};

/** A request this device received, verified: from a pinned sender, under a grant in its ledger, for its current lease. */
export type IncomingRequest = {
  op: string; batch: string; request: string; lease: string; state: 'sent' | 'received';
  sender: Pin; grantId: string; grantGeneration: number; action: RequestAction; payload: RequestPayload;
  issuedAt: number; expiresAt: number; envelope: RequestEnvelope; signature: string;
};
export type ClaimedRequest = Omit<IncomingRequest, 'state' | 'lease'> & { lease: string | null; claimedAt: number; resultBy: number };
export type IncomingRefusalReason = 'malformed' | 'not-for-me' | 'epoch' | 'lease' | 'unknown-sender' | 'signature' | 'payload' | 'replay' | 'expired' | 'disabled' | 'no-grant' | 'grant-revoked' | 'grant-expired' | 'action' | 'scope';
/**
 * A request this device refused on its own. `answerable`: signed by a pinned sender and still open, so `refuse` can send it a
 * signed `declined`/`skipped` answer; otherwise it is left to expire (nothing from an unverified sender is answered).
 */
export type RefusedRequest = { op: string; reason: IncomingRefusalReason; answerable: boolean; sender: Pin | null; envelope: RequestEnvelope | null; request: string | null; payload: RequestPayload | null };
/**
 * What the person confirmed in the target's dialog, for exactly one request: its digest, action, destination and revision. Make
 * it with `confirmationFor` from the dialog's own confirm handler, never ahead of it.
 */
export type LocalConfirmation = { op: string; request: string; action: RequestAction; location: RequestLocation | null; releaseId: string | null; revision: string | null; rendered: string | null; confirmedAt: number };
export const confirmationFor = (request: IncomingRequest, confirmedAt: number): LocalConfirmation => ({
  op: request.op, request: request.request, action: request.action, confirmedAt,
  location: request.payload.action === 'skill.install' ? request.payload.location : null,
  releaseId: request.payload.action === 'skill.install' ? request.payload.release.releaseId : null,
  revision: request.payload.action === 'skill.install' ? request.payload.release.revision : null,
  rendered: request.payload.action === 'skill.install' ? request.payload.release.rendered : null,
});
/**
 * How the target answers. Successes state what was verified afterwards (an install: the revision and rendered digest re-read at
 * the location, and the local receipt's ID; a refresh: the inventory generation reported). Anything else names a reason.
 */
export type TargetOutcome =
  | { outcome: 'installed' | 'current'; revision: string; rendered: string; receipt: string; inventory?: number | null }
  | { outcome: 'refreshed'; generation: number }
  | { outcome: 'skipped' | 'declined' | 'failed'; reason: ResultReason };
export type ReceiverState =
  | { state: 'disabled' | 'offline' | 'opening' | 'stopped' }
  | { state: 'receiving'; lease: string }
  /** The server refuses requests to this machine now: `PAYMENT_REQUIRED`, `PAUSED`, `CONFLICT` (closing) or another code. */
  | { state: 'blocked'; reason: string };
export type ReceiverHandlers = {
  /** Every verified request waiting now (the full list, each time it changes) and the ones refused locally. */
  onRequests: (requests: IncomingRequest[], refused: RefusedRequest[]) => void;
  onState?: (state: ReceiverState) => void;
  onError?: (error: RequestError) => void;
};

/**
 * Whether a verified release head matches an install request exactly: the account's current release (verified, explained, no
 * rollback, not withdrawn) is the requested release, and its decrypted revision record names the requested library, item,
 * revision and rendered digest. Call it with `ReleaseClient.head(payload.release.libraryId, payload.release.itemKey)` before
 * showing the request, and again under the mutation lock before applying. Null when it matches; otherwise a result reason.
 */
export function installMatchesHead(payload: InstallPayload, head: VerifiedHead | null): ResultReason | null {
  const r = payload.release;
  if (!head || head.library !== r.libraryId || head.itemKey !== r.itemKey || head.rollback || head.conflict || !head.explained) return 'unverified';
  if (head.withdrawn) return 'withdrawn';
  if (!head.current || head.current.releaseId !== r.releaseId) return 'not-current';
  const rev = head.current.revision;
  if (!rev || rev.library !== r.library || rev.item !== r.item || rev.revision !== r.revision || rev.hashVersion !== r.hashVersion || rev.rendered !== r.rendered) return 'unverified';
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------
// The client

export type RequestClientOptions = {
  transport: Pick<CloudTransport, 'query' | 'mutation' | 'watch' | 'onConnection'>;
  device: () => RequestDevice;
  /** The account's current library epoch (`recovery:status` `libraryFrom`; 1 before any fresh start). */
  libraryEpoch: () => number;
  /** The devices this one verified (packages/cloud/trust.ts `TrustRecord.pins`), itself included or not. */
  pins: () => readonly Pin[];
  ledger: RequestLedger;
  /** Saves `ledger.toJSON()` durably (the desktop's Cloud settings, through OS-protected storage). Awaited before each send. */
  persist: (data: LedgerData) => Promise<void>;
  /** Session identity, including the transport, must survive each asynchronous step. */
  alive?: () => boolean;
  /** A withdrawal or kept answer needs another attempt, even if the socket stays up. */
  retry?: () => void;
  /** The server's clock minus this one's, when the desktop already knows it (session challenges); learned from answers too. */
  serverOffset?: () => number | null;
  now?: () => number;
  /** How often the lease is renewed (default `REQUEST_LIMITS.leaseRenewMs`). */
  renewMs?: number;
};

/** Install the promise before calling the transport, which may notify its listeners synchronously. */
function sharePending<T>(pending: Map<string, Promise<T>>, key: string, send: () => Promise<T>) {
  const current = pending.get(key);
  if (current) return current;
  const started = Promise.resolve().then(send).finally(() => pending.delete(key));
  pending.set(key, started);
  return started;
}

// A permanently refused answer must not prevent later answers from reaching the relay.
const retryableAnswer = (error: unknown) =>
  !['NOT_FOUND', 'INVALID_INPUT', 'INVALID_SIGNATURE', 'CONFLICT', 'EXPIRED'].includes(asRequestError(error).code);

export class RequestClient {
  private readonly now: () => number;
  private readonly owner: { accountId: string; deviceId: string };
  private offset: number | null = null;
  private current: { lease: string; expiresAt: number } | null = null;
  private leaseRound = 0;
  private blocked: string | null = null;
  private readonly claiming = new Set<string>();
  private readonly withdrawing = new Map<string, Promise<void>>();
  private readonly submitting = new Map<string, Promise<z.infer<typeof completeAnswer>>>();
  private restart: (() => void) | null = null;

  constructor(private options: RequestClientOptions) {
    this.now = options.now ?? Date.now;
    this.owner = options.ledger.owner;
    const device = options.device();
    if (device.accountId !== this.owner.accountId || device.deviceId !== this.owner.deviceId) throw new RequestError('ACCOUNT_CHANGED', 'This request ledger belongs to another account or machine.');
    // A previous process may have lost the reply after the server committed. Never revive a half-saved grant.
    for (const record of options.ledger.issued) if (!record.confirmed && record.revokedAt === null) record.revokedAt = this.now();
  }

  /** The server's time as this device best knows it: what every signed time uses. */
  serverNow() { return this.now() + (this.offset ?? this.options.serverOffset?.() ?? 0); }
  /** The current connection lease, or null while not receiving. */
  get lease() { return this.current ? { ...this.current } : null; }
  get disabled() { return this.options.ledger.disabled; }

  // ---- Grants -------------------------------------------------------------------------------------------------------------

  /**
   * Lets `sender` (a pinned device of this account) send this machine the given actions until `lifetimeMs` from now, optionally
   * only for some published items and personal locations (installs only). Replaces any earlier grant to the same sender. The grant
   * is in the ledger before the server hears of it, so a lost answer leaves nothing the ledger doesn't know.
   */
  issueGrant(input: GrantInput, valid: () => boolean = () => true): Promise<IssuedGrant> { return this.issue(input, true, valid); }
  private async issue(input: GrantInput, retryClock: boolean, valid: () => boolean): Promise<IssuedGrant> {
    const me = this.guard();
    const sender = this.pinned(input.sender.deviceId);
    if (!sender || !samePin(sender, input.sender) || sender.deviceId === me.deviceId) throw new RequestError('NOT_ALLOWED', 'Only a machine you verified can be given permissions.');
    const actions = sorted(input.actions) as RequestAction[];
    const items = input.items ? input.items.map(i => ({ libraryId: i.libraryId, itemKey: i.itemKey })) : null;
    const locations = input.locations ? sorted(input.locations) as RequestLocation[] : null;
    if (items && !items.every(i => opaque.safeParse(i.libraryId).success && opaque.safeParse(i.itemKey).success)) throw new RequestError('INVALID_INPUT', 'Invalid item.');
    if (locations && !locations.every(l => requestLocationSchema.safeParse(l).success)) throw new RequestError('INVALID_INPUT', 'Invalid location.');
    const scopeKey = new Uint8Array(randomBytes(32)), grantId = randomId(), issuedAt = this.serverNow();
    const previous = Math.max(0, ...this.options.ledger.issued.filter(g => g.sender.deviceId === sender.deviceId).map(g => g.grant.generation));
    const base = { accountId: me.accountId, libraryEpoch: this.options.libraryEpoch(), grantId, generation: Math.max(issuedAt, previous + 1), target: me.deviceId, sender: sender.deviceId, senderKeyId: keyIdOf(sender) };
    const check = () => {
      const current = this.guard(), pin = this.pinned(sender.deviceId);
      if (!valid() || this.disabled || this.options.libraryEpoch() !== base.libraryEpoch || !pin || !samePin(pin, sender) || current.keyId !== me.keyId)
        throw new RequestError('NOT_ALLOWED', 'Permission changed while you were confirming it. Try again.');
    };
    check();
    const sealed = await seal(sender.encryptionKey, grantKeyInfo(base), scopeKey);
    check();
    const scoped = (list: string[] | null) => list && list.length ? sorted(list) : null;
    const grant: GrantStatement = {
      protocol: REQUEST_PROTOCOL, ...base, targetKeyId: me.keyId, actions,
      items: scoped(items?.map(i => itemScope(scopeKey, { accountId: me.accountId, grantId, ...i })) ?? null),
      locations: scoped(locations?.map(location => locationScope(scopeKey, { accountId: me.accountId, grantId, location })) ?? null),
      sealed: sealedDigest('grant', sealed), issuedAt, expiresAt: issuedAt + (input.lifetimeMs ?? REQUEST_LIMITS.defaultGrantMs),
    };
    const problem = grantProblem(grant);
    if (problem) throw new RequestError('INVALID_INPUT', problem);
    const signature = signRequest(me.signing, 'request.grant', grant);
    const record: IssuedGrant = { grant, signature, scopeKey: toBase64Url(scopeKey), sender, items: items?.length ? items : null, locations: locations?.length ? locations : null, revokedAt: null, confirmed: false };
    this.options.ledger.addIssued(record);
    await this.save();
    let answer: z.infer<typeof issueAnswer>;
    try {
      check();
      answer = issueAnswer.parse(await this.options.transport.mutation('requests:issueGrant', { grant, signature, sealed }));
      check();
      if (record.revokedAt !== null || answer.status !== 'active' || answer.generation !== grant.generation || answer.grantId !== grantId)
        throw new RequestError('NOT_ALLOWED', 'This permission changed. Try again.');
    } catch (error) {
      const failure = asRequestError(error);
      // Fail closed even if the server committed. An unconfirmed grant never authorizes a local action.
      if (cloudErrorCode(error)) this.options.ledger.removeIssued(grantId);
      else record.revokedAt = this.now();
      await this.save();
      if (record.revokedAt !== null) void this.withdraw(grantId).catch(() => {});
      // This computer's clock is off: sign again once with the server's time, which the refusal carries.
      const serverTime = (error as { data?: { serverTime?: unknown } } | null)?.data?.serverTime;
      if (retryClock && failure.code === 'CLOCK_SKEW' && typeof serverTime === 'number' && Number.isSafeInteger(serverTime)) { this.learn(serverTime); return this.issue(input, false, valid); }
      throw failure;
    }
    this.learn(answer.serverTime);
    record.confirmed = true;
    for (const other of this.options.ledger.issued) if (other !== record && other.sender.deviceId === sender.deviceId && other.revokedAt === null) other.revokedAt = this.now();
    await this.save();
    try { check(); }
    catch (error) {
      if (this.options.alive?.() !== false) await this.revokeGrant(grantId);
      throw error;
    }
    return record;
  }

  /**
   * Takes a grant back. Effective on this machine at once and offline (the ledger refuses its requests from now on); the server is
   * told when it can be reached (`server: false` otherwise; `syncRevocations` retries).
   */
  async revokeGrant(grantId: string): Promise<{ local: true; server: boolean }> {
    this.guard();
    const record = this.options.ledger.issuedGrant(grantId);
    if (!record) throw new RequestError('NOT_FOUND', 'No such permission on this machine.');
    if (record.revokedAt === null) { record.revokedAt = this.now(); await this.save(); }
    try { await this.withdraw(grantId); return { local: true, server: true }; }
    catch { return { local: true, server: false }; }
  }
  /** A manual revoke, a late grant and a reconnect can all be withdrawing the same permission. */
  private withdraw(grantId: string) {
    return sharePending(this.withdrawing, grantId, async () => {
      this.guard();
      try {
        const answer = revokeAnswer.parse(await this.mutate('requests:revokeGrant', { grantId }));
        if (answer.grantId !== grantId || answer.status === 'active') throw new RequestError('UNVERIFIED', 'This permission is still active.');
      } catch (error) {
        if (asRequestError(error).code === 'NOT_FOUND') return;
        this.options.retry?.();
        throw error;
      }
    });
  }
  /** Tells the server about every grant revoked here that it still lists as active. */
  async syncRevocations(snapshot?: unknown) {
    this.guard();
    const active = grantsAnswer.parse(snapshot ?? await this.read('requests:grants', {})).issued.map(r => r.grant.grantId);
    let told = 0;
    for (const grantId of active) {
      this.guard();
      const record = this.options.ledger.issuedGrant(grantId);
      if (!record || record.revokedAt !== null) { await this.withdraw(grantId); told++; }
    }
    return told;
  }

  /** Intersect the subscription with locally signed grants. This feed can withdraw authority, never create it. */
  activeIssued(value: unknown) {
    const list = grantsAnswer.safeParse(value), active = new Set<string>();
    if (list.success) for (const row of list.data.issued) {
      const record = this.options.ledger.issuedGrant(row.grant.grantId);
      if (!record || record.revokedAt !== null) {
        // Issuance from a previous client can commit after the startup scan. Recheck against a fresh snapshot.
        if (!this.withdrawing.has(row.grant.grantId)) this.options.retry?.();
        continue;
      }
      if (record.signature === row.signature && record.grant.expiresAt > this.serverNow()
        && verifyRequestStatement(this.options.device().signing.x, 'request.grant', row.grant, row.signature))
        active.add(row.grant.grantId);
    }
    return active;
  }

  /** Grants this machine issued and that are in force here (not revoked, not expired, the newest per sender). */
  issuedGrants(): IssuedGrant[] {
    const now = this.serverNow();
    return this.options.ledger.issued.filter(g => g.revokedAt === null && g.grant.expiresAt > now && g.grant.libraryEpoch === this.options.libraryEpoch());
  }

  /** Grants other machines issued to this one, each verified against the issuer's pinned key, with each issuer's current lease. */
  async receivedGrants(snapshot?: unknown): Promise<ReceivedGrant[]> {
    const me = this.guard();
    const answer = grantsAnswer.parse(snapshot ?? await this.read('requests:grants', {}));
    const out: ReceivedGrant[] = [];
    for (const row of answer.received) {
      const verified = await this.verifyReceivedGrant(me, row);
      if (verified) out.push({ ...verified, lease: row.lease });
    }
    return out;
  }
  private async verifyReceivedGrant(me: RequestDevice, row: { grant: GrantStatement; signature: string; sealed: Sealed }): Promise<Omit<ReceivedGrant, 'lease'> | null> {
    const g = row.grant;
    if (grantProblem(g) || g.accountId !== me.accountId || g.libraryEpoch !== this.options.libraryEpoch() || g.sender !== me.deviceId || g.senderKeyId !== me.keyId) return null;
    const target = this.pinned(g.target);
    if (!target || keyIdOf(target) !== g.targetKeyId || !verifyRequestStatement(target.signingKey, 'request.grant', g, row.signature)) return null;
    if (sealedDigest('grant', row.sealed) !== g.sealed || g.expiresAt <= this.serverNow()) return null;
    const scopeKey = await open(me.encryption, grantKeyInfo(g), row.sealed);
    return scopeKey && scopeKey.length === 32 ? { grant: g, signature: row.signature, target, scopeKey } : null;
  }

  // ---- Sending ------------------------------------------------------------------------------------------------------------

  /**
   * Prepares one batch from exact offers: each is sealed to its target, signed, bound to that target's current lease and the
   * grant it issued to this machine. Offers no grant covers, or for a target not connected now, are skipped with a reason.
   * Prepare from a fresh preview, and send soon: requests expire after `ttlMs` (default `REQUEST_LIMITS.defaultTtlMs`).
   */
  async prepare(offers: RequestOffer[], options: { ttlMs?: number } = {}): Promise<PreparedBatch> {
    const me = this.guard();
    if (offers.length > REQUEST_LIMITS.maxBatch) throw new RequestError('INVALID_INPUT', `Send at most ${REQUEST_LIMITS.maxBatch} requests at a time.`);
    const ttl = options.ttlMs ?? REQUEST_LIMITS.defaultTtlMs;
    if (ttl < REQUEST_LIMITS.minTtlMs || ttl > REQUEST_LIMITS.maxTtlMs) throw new RequestError('INVALID_INPUT', 'Invalid request lifetime.');
    const grants = await this.receivedGrants(), batch = randomId(), requests: PreparedRequest[] = [], skipped: OfferSkip[] = [];
    for (const offer of offers) {
      const g = grants.filter(x => samePin(x.target, offer.target)).sort((a, b) => b.grant.generation - a.grant.generation)[0];
      if (!g) { skipped.push({ offer, reason: 'no-grant' }); continue; }
      if (!g.grant.actions.includes(offer.action)) { skipped.push({ offer, reason: 'not-allowed' }); continue; }
      if (!g.lease) { skipped.push({ offer, reason: 'offline' }); continue; }
      const payload = requestPayloadSchema.safeParse(offer.action === 'skill.install'
        ? { v: 1, action: offer.action, release: offer.release, location: offer.location, expected: offer.expected, inventory: offer.inventory }
        : { v: 1, action: offer.action, inventory: offer.inventory });
      if (!payload.success) { skipped.push({ offer, reason: 'invalid' }); continue; }
      const op = randomId(), scope = { accountId: me.accountId, grantId: g.grant.grantId };
      let item: string | null = null, location: string | null = null;
      if (payload.data.action === 'skill.install') {
        item = itemScope(g.scopeKey, { ...scope, libraryId: payload.data.release.libraryId, itemKey: payload.data.release.itemKey });
        location = locationScope(g.scopeKey, { ...scope, location: payload.data.location });
        if ((g.grant.items && !g.grant.items.includes(item)) || (g.grant.locations && !g.grant.locations.includes(location))) { skipped.push({ offer, reason: 'scope' }); continue; }
      }
      const issuedAt = this.serverNow();
      const head = {
        protocol: REQUEST_PROTOCOL, accountId: me.accountId, libraryEpoch: this.options.libraryEpoch(), op, batch, sender: me.deviceId, senderKeyId: me.keyId,
        target: g.target.deviceId, targetKeyId: keyIdOf(g.target), lease: g.lease.lease, grantId: g.grant.grantId, grantGeneration: g.grant.generation, action: payload.data.action,
      };
      const sealed = await seal(g.target.encryptionKey, requestPayloadInfo(head), utf8(JSON.stringify(payload.data)));
      if (sealed.ciphertext.length > REQUEST_LIMITS.payloadChars) { skipped.push({ offer, reason: 'invalid' }); continue; }
      const envelope: RequestEnvelope = { ...head, item, location, expect: expectScope(g.scopeKey, { ...scope, op, expected: expectedOf(payload.data) }), payload: sealedDigest('request', sealed), issuedAt, expiresAt: issuedAt + ttl };
      const problem = envelopeProblem(envelope);
      if (problem) { skipped.push({ offer, reason: 'invalid' }); continue; }
      requests.push({ op, batch, target: g.target, envelope, signature: signRequest(me.signing, 'request.envelope', envelope), sealed, payload: payload.data });
    }
    return { batch, requests, skipped };
  }

  /**
   * Sends a prepared batch. Every request is recorded in the ledger first, so its result can be verified whatever happens to the
   * answer; a lost answer is retried once with the identical signed batch (the server answers requests it already has with their
   * state). Calling `send` again with the same batch is always safe. Each request is accepted or refused on its own.
   */
  async send(prepared: PreparedBatch, valid: () => boolean = () => true): Promise<SendResult[]> {
    const me = this.guard();
    if (!prepared.requests.length) return [];
    for (const r of prepared.requests) {
      if (r.envelope.sender !== me.deviceId || r.envelope.accountId !== me.accountId) throw new RequestError('ACCOUNT_CHANGED', 'This batch was prepared for another account or machine.');
      if (!this.options.ledger.sent(r.op)) this.options.ledger.setSent({ op: r.op, batch: r.batch, target: r.target, envelope: r.envelope, signature: r.signature, payload: r.payload, sentAt: this.serverNow(), refused: null });
    }
    await this.save();
    const check = () => {
      this.guard();
      if (!valid() || prepared.requests.some(r => {
        const pin = this.pinned(r.target.deviceId);
        return r.envelope.libraryEpoch !== this.options.libraryEpoch() || !pin || !samePin(pin, r.target);
      }))
        throw new RequestError('ACCOUNT_CHANGED', 'The connection or permission changed. Preview again.');
    };
    check();
    const args = { batch: prepared.batch, ops: prepared.requests.map(r => ({ envelope: r.envelope, signature: r.signature, sealed: r.sealed })) };
    let answer: z.infer<typeof sendAnswer>;
    try { answer = sendAnswer.parse(await this.options.transport.mutation('requests:send', args)); }
    catch (error) {
      if (cloudErrorCode(error) || error instanceof z.ZodError) throw asRequestError(error);
      check();
      try { answer = sendAnswer.parse(await this.options.transport.mutation('requests:send', args)); } catch (again) { throw asRequestError(again); }
    }
    this.guard();
    this.learn(answer.serverTime);
    for (const result of answer.ops) {
      const entry = this.options.ledger.sent(result.op);
      if (entry && !result.accepted) entry.refused = result.refused;
      // A clock off by more than the allowed skew: the next preparation signs with the server's time.
    }
    await this.save();
    return answer.ops;
  }

  /** Cancels one request before the target claims it. Refused (CONFLICT) once it is being applied. */
  async cancel(op: string) {
    this.guard();
    return endAnswer.parse(await this.mutate('requests:cancel', { op }));
  }

  /** This machine's sent requests with their state and verified results, newest first. */
  async outbox(): Promise<SenderView[]> {
    const me = this.guard();
    const answer = outboxAnswer.parse(await this.read('requests:outbox', {}));
    return Promise.all(answer.ops.map(row => this.senderView(me, row)));
  }
  /** `outbox`, live. Returns the unsubscribe function. */
  watchOutbox(onViews: (views: SenderView[]) => void, onError: (error: RequestError) => void): () => void {
    let stopped = false, latest = 0;
    const me = this.guard();
    const stop = this.options.transport.watch('requests:outbox', {}, value => {
      const mine = ++latest;
      void (async () => {
        try {
          const answer = outboxAnswer.parse(value);
          const views = await Promise.all(answer.ops.map(row => this.senderView(me, row)));
          if (!stopped && mine === latest) onViews(views);
        } catch (error) { if (!stopped) onError(asRequestError(error)); }
      })();
    }, error => { if (!stopped) onError(asRequestError(error)); });
    return () => { if (stopped) return; stopped = true; stop(); };
  }

  /**
   * Checks one sent request and its result. Success only when: the server's envelope is the one this device signed and kept in
   * its ledger; the result is signed by the pinned target with the key ID the request named, for exactly that envelope, this
   * account, library epoch, devices and action; its sealed details open for this device under that result's own context and agree
   * with the signed outcome; the outcome is a success for the action; and the details match the request (an install: the same
   * location, revision and rendered digest, with a receipt; a refresh: a newer inventory generation than the one it was based on).
   */
  async senderView(me: RequestDevice, row: SenderRow): Promise<SenderView> {
    const sent = this.options.ledger.sent(row.op) ?? null;
    const base = { op: row.op, batch: row.batch, target: row.target, action: row.action, sent, result: null, problem: null as string | null, createdAt: row.createdAt, changedAt: row.changedAt };
    const ours = row.target === row.envelope.target && row.action === row.envelope.action && row.batch === row.envelope.batch && row.envelope.sender === me.deviceId && row.envelope.accountId === me.accountId && row.envelope.op === row.op && verifyRequestStatement(me.signing.x, 'request.envelope', row.envelope, row.signature)
      && (!sent || sent.signature === row.signature);
    if (!ours) return { ...base, status: 'unverified', reason: null, problem: 'not this device’s request', cancellable: false, retryable: false };
    const ended = { cancelled: 'cancelled', expired: 'expired', revoked: 'revoked' } as const;
    if (row.state === 'sent' || row.state === 'received') return { ...base, status: row.state, reason: null, cancellable: true, retryable: false };
    if (row.state === 'claimed') return { ...base, status: 'applying', reason: null, cancellable: false, retryable: false };
    if (row.state !== 'completed') return { ...base, status: ended[row.state], reason: row.reason, cancellable: false, retryable: false };
    const checked = await this.verifyResult(me, row, sent);
    if (!checked.ok) return { ...base, status: 'unverified', reason: null, problem: checked.problem, cancellable: false, retryable: false };
    const { result } = checked;
    const status: SenderStatus = result.success ? 'verified' : result.payload.outcome === 'skipped' ? 'skipped' : result.payload.outcome === 'declined' ? 'declined' : 'failed';
    return { ...base, result, status, reason: result.payload.reason, cancellable: false, retryable: status === 'failed' };
  }
  private async verifyResult(me: RequestDevice, row: SenderRow, sent: SentRequest | null): Promise<{ ok: true; result: VerifiedResult } | { ok: false; problem: string }> {
    if (!row.result) return { ok: false, problem: 'no result' };
    const { statement: r, signature, sealed } = row.result, e = sent?.envelope ?? row.envelope;
    if (resultProblem(r)) return { ok: false, problem: 'malformed result' };
    if (r.op !== row.op || r.request !== requestDigest(e) || r.accountId !== me.accountId || r.libraryEpoch !== e.libraryEpoch || r.sender !== me.deviceId || r.target !== e.target || r.action !== e.action || row.outcome !== r.outcome) return { ok: false, problem: 'result for another request' };
    const target = this.pinned(e.target);
    if (!target || keyIdOf(target) !== e.targetKeyId || !verifyRequestStatement(target.signingKey, 'request.result', r, signature)) return { ok: false, problem: 'result not signed by the target' };
    if (sealedDigest('result', sealed) !== r.payload) return { ok: false, problem: 'result details swapped' };
    const parsed = resultPayloadSchema.safeParse(json(await open(me.encryption, resultPayloadInfo(r), sealed)));
    if (!parsed.success || parsed.data.action !== r.action || parsed.data.outcome !== r.outcome) return { ok: false, problem: 'result details unreadable or inconsistent' };
    const payload = parsed.data;
    let success = false;
    if (isSuccess(r.action, r.outcome)) {
      if (!sent) return { ok: false, problem: 'no local record of this request' };
      const asked = sent.payload;
      if (asked.action === 'skill.install' && payload.action === 'skill.install') {
        success = payload.reason === null && payload.location === asked.location && payload.revision === asked.release.revision && payload.rendered === asked.release.rendered && payload.receipt !== null;
      } else if (asked.action === 'inventory.refresh' && payload.action === 'inventory.refresh') {
        success = payload.reason === null && payload.generation !== null && (asked.inventory === null || payload.generation > asked.inventory);
      }
      if (!success) return { ok: false, problem: 'result doesn’t match the request' };
    } else if (payload.reason === null) return { ok: false, problem: 'result without a reason' };
    return { ok: true, result: { statement: r, signature, payload, success } };
  }

  // ---- Receiving ----------------------------------------------------------------------------------------------------------

  /** Opens a new connection lease: requests waiting for any earlier one end on the server and are never shown here. */
  async openLease() {
    this.guard();
    if (this.options.ledger.disabled) throw new RequestError('DISABLED', 'Remote requests are switched off on this machine.');
    const lease = randomId(), round = ++this.leaseRound;
    const answer = leaseAnswer.parse(await this.mutate('requests:openLease', { lease }));
    if (answer.lease !== lease) throw new RequestError('UNVERIFIED', 'Kiln Cloud sent an unexpected answer.');
    if (round !== this.leaseRound || this.disabled || this.options.alive?.() === false) {
      void this.mutate('requests:closeLease', { lease }).catch(() => {});
      throw new RequestError('LEASE_CHANGED', 'This connection ended while opening its lease.');
    }
    this.guard();
    this.blocked = null;
    this.learn(answer.serverTime);
    this.current = { lease, expiresAt: answer.expiresAt };
    return { ...this.current };
  }
  async renewLease() {
    this.guard();
    const current = this.current;
    if (!current) throw new RequestError('NO_LEASE', 'This machine isn’t receiving requests.');
    try {
      const answer = leaseAnswer.parse(await this.mutate('requests:renewLease', { lease: current.lease }));
      this.guardLease(current);
      if (answer.lease !== current.lease || this.disabled) throw new RequestError('LEASE_CHANGED', 'This connection changed.');
      this.learn(answer.serverTime);
      this.current = { lease: current.lease, expiresAt: answer.expiresAt };
      return this.lease!;
    } catch (error) {
      if (asRequestError(error).code === 'EXPIRED') { if (this.current?.lease === current.lease) this.current = null; throw new RequestError('LEASE_CHANGED', 'This connection’s lease lapsed.'); }
      throw error;
    }
  }
  async closeLease() {
    this.leaseRound++;
    const current = this.current;
    this.current = null;
    if (current) await this.mutate('requests:closeLease', { lease: current.lease }).catch(() => {});
  }

  /**
   * Receives requests while connected: on every (re)connection it opens a new lease, then follows the inbox for exactly that lease
   * and renews it; on a disconnect it forgets the lease at once, so nothing addressed to the old connection is ever shown. Returns
   * the stop function (which also closes the lease). `setDisabled(true)` stops receiving until it is set back.
   */
  startReceiving(handlers: ReceiverHandlers): () => void {
    this.guard();
    let stopped = false, connected = false, round = 0, unwatch: (() => void) | null = null, timer: ReturnType<typeof setInterval> | null = null;
    let last = '', sequence = 0;
    const state = (s: ReceiverState) => { const key = JSON.stringify(s); if (!stopped && key !== last) { last = key; handlers.onState?.(s); } };
    const halt = () => { unwatch?.(); unwatch = null; if (timer) clearInterval(timer); timer = null; };
    const block = (error: unknown) => {
      const failure = asRequestError(error);
      this.blocked = failure.code;
      sequence++;
      state({ state: 'blocked', reason: failure.code });
      handlers.onRequests([], []);
      handlers.onError?.(failure);
    };
    const begin = async () => {
      const mine = ++round;
      halt();
      this.leaseRound++; this.current = null;
      if (stopped || !connected) return;
      if (this.options.ledger.disabled) { state({ state: 'disabled' }); handlers.onRequests([], []); return; }
      state({ state: 'opening' });
      let lease: string;
      try { lease = (await this.openLease()).lease; } catch (error) {
        if (mine !== round || stopped) return;
        const failure = asRequestError(error);
        if (failure.code === 'DISABLED') state({ state: 'disabled' });
        else if (failure.code === 'UNAVAILABLE') state({ state: 'offline' });
        else state({ state: 'blocked', reason: failure.code });
        handlers.onError?.(failure);
        if (mine === round && !stopped && !this.disabled) {
          timer = setInterval(() => { if (mine === round && connected && !stopped) void begin(); }, this.options.renewMs ?? REQUEST_LIMITS.leaseRenewMs);
          timer.unref?.();
        }
        return;
      }
      if (mine !== round || stopped) return;
      unwatch = this.options.transport.watch('requests:inbox', { lease }, value => {
        if (mine !== round || stopped) return;
        const change = ++sequence, current = () => mine === round && !stopped && sequence === change;
        void this.handleInbox(value, lease, handlers, () => { if (current()) void begin(); }, state, current).catch(error => { if (current()) block(error); });
      }, error => { if (mine === round && !stopped) block(error); });
      timer = setInterval(() => {
        void this.renewLease().then(() => {
          if (mine === round && !stopped && this.blocked) void begin();
        }, error => {
          if (mine !== round || stopped) return;
          if (asRequestError(error).code === 'LEASE_CHANGED') void begin();
          else block(error);
        });
      }, this.options.renewMs ?? REQUEST_LIMITS.leaseRenewMs);
      (timer as { unref?: () => void }).unref?.();
    };
    const offConnection = this.options.transport.onConnection(up => {
      if (stopped || up === connected) return;
      connected = up;
      if (up) void begin();
      else { round++; halt(); this.leaseRound++; this.current = null; state({ state: 'offline' }); handlers.onRequests([], []); }
    });
    this.restart = () => { if (!stopped) void begin(); };
    return () => {
      if (stopped) return;
      state({ state: 'stopped' });
      stopped = true; round++; halt(); offConnection(); this.restart = null;
      void this.closeLease();
    };
  }
  private async handleInbox(value: unknown, lease: string, handlers: ReceiverHandlers, reopen: () => void, state: (s: ReceiverState) => void, current: () => boolean) {
    const answer = inboxAnswer.parse(value);
    if (!answer.accepting) {
      if (answer.reason === 'LEASE') reopen();
      else { this.blocked = answer.reason; state({ state: 'blocked', reason: answer.reason }); handlers.onRequests([], []); }
      return;
    }
    if (answer.lease !== lease || this.current?.lease !== lease) throw new RequestError('UNVERIFIED', 'This connection changed.');
    this.blocked = null;
    state({ state: 'receiving', lease });
    const { requests, refused } = await this.verifyInbox(answer.requests);
    if (!current() || this.current?.lease !== lease || this.disabled) return;
    handlers.onRequests(requests, refused);
  }
  /** The inbox for the current lease, once (`startReceiving` follows it live). */
  async inbox(): Promise<{ requests: IncomingRequest[]; refused: RefusedRequest[] }> {
    this.guard();
    const current = this.current;
    if (!current) throw new RequestError('NO_LEASE', 'This machine isn’t receiving requests.');
    const answer = inboxAnswer.parse(await this.read('requests:inbox', { lease: current.lease }));
    if (!answer.accepting) {
      if (answer.reason === 'LEASE') { if (this.current?.lease === current.lease) this.current = null; throw new RequestError('LEASE_CHANGED', 'This connection’s lease lapsed.'); }
      throw new RequestError(answer.reason, 'Kiln Cloud isn’t taking requests for this machine now.');
    }
    if (answer.lease !== current.lease) throw new RequestError('UNVERIFIED', 'Kiln Cloud sent an unexpected answer.');
    return this.verifyInbox(answer.requests);
  }
  private async verifyInbox(rows: InboxRow[]) {
    const requests: IncomingRequest[] = [], refused: RefusedRequest[] = [];
    let changed = false;
    for (const row of rows) {
      const checked = await this.verifyIncoming(row, { lease: this.current?.lease ?? null });
      if (checked.seen) changed = true;
      if (checked.ok) requests.push(checked.request);
      else if (checked.resubmit) {
        if (!checked.resubmit.acknowledged) void this.submit(checked.resubmit).catch(() => {});
      } else refused.push(checked.refused);
    }
    this.options.ledger.prune(this.serverNow());
    if (changed) await this.save();
    return { requests, refused };
  }

  /**
   * Verifies one request this machine was sent. Refused unless: well formed, of the current protocol; for this account, library
   * epoch, machine and key ID; for the current lease (unless reconciling); signed by a pinned sender with exactly the key ID it
   * names; under a grant in this machine's ledger issued to exactly that sender, of that generation, not revoked or expired, that
   * covers the action and the scope (keyed digests recomputed from the opened details); with sealed details that match their
   * digest, open under this request's own context and agree with the envelope; unexpired by the server's clock; and not a reused
   * ID. Remote requests switched off refuse everything. Records the request as seen.
   */
  private async verifyIncoming(row: InboxRow | z.infer<typeof claimedRowSchema>, options: { lease: string | null; reconcile?: boolean }): Promise<
    | { ok: true; request: IncomingRequest; seen: boolean; resubmit?: undefined; refused?: undefined }
    | { ok: false; refused: RefusedRequest; seen: boolean; resubmit?: undefined }
    | { ok: false; resubmit: SignedResult; seen: boolean; refused?: undefined }> {
    const me = this.options.device(), e = row.envelope as RequestEnvelope, ledger = this.options.ledger;
    const refuse = (reason: IncomingRefusalReason, extra: Partial<RefusedRequest> = {}, seen = false) => ({ ok: false as const, seen, refused: { op: row.op, reason, answerable: false, sender: null, envelope: null, request: null, payload: null, ...extra } });
    if (envelopeProblem(e) || e.op !== row.op || e.batch !== row.batch) return refuse('malformed');
    if (e.accountId !== me.accountId || e.target !== me.deviceId || e.targetKeyId !== me.keyId) return refuse('not-for-me');
    if (e.libraryEpoch !== this.options.libraryEpoch()) return refuse('epoch');
    if (!options.reconcile && (options.lease === null || e.lease !== options.lease)) return refuse('lease');
    const sender = this.pinned(e.sender);
    if (!sender || sender.deviceId === me.deviceId || keyIdOf(sender) !== e.senderKeyId) return refuse('unknown-sender');
    if (!verifyRequestStatement(sender.signingKey, 'request.envelope', e, row.signature)) return refuse('signature');
    const request = requestDigest(e), seen = ledger.seen(row.op);
    // A request ID this machine saw with other contents: someone replays or reuses it. Never shown, never answered.
    if (seen && seen.request !== request) return refuse('replay');
    const stored = ledger.result(row.op);
    if (stored && !options.reconcile) return { ok: false, resubmit: stored, seen: false };
    const signedBy = { sender, envelope: e, request };
    let marked = false;
    if (!seen) { ledger.setSeen(row.op, { request, grantId: e.grantId, expiresAt: e.expiresAt, state: 'shown', claimedAt: null }); marked = true; }
    const relayExpiry = 'expiresAt' in row ? row.expiresAt : e.expiresAt;
    const open_ = !options.reconcile && Math.min(e.expiresAt, relayExpiry) > this.serverNow();
    const answerable = (reason: IncomingRefusalReason, payload: RequestPayload | null) => refuse(reason, { ...signedBy, payload, answerable: open_ }, marked);
    if (sealedDigest('request', row.sealed) !== e.payload) return answerable('payload', null);
    const parsed = requestPayloadSchema.safeParse(json(await open(me.encryption, requestPayloadInfo(e), row.sealed)));
    if (!parsed.success || parsed.data.action !== e.action) return answerable('payload', null);
    const payload = parsed.data;
    if (!options.reconcile && ledger.disabled) return answerable('disabled', payload);
    const grant = ledger.issuedGrant(e.grantId);
    if (!grant || grant.grant.generation !== e.grantGeneration || !samePin(grant.sender, sender) || grant.grant.sender !== sender.deviceId || grant.grant.libraryEpoch !== e.libraryEpoch) return answerable('no-grant', payload);
    // The keyed digests, recomputed from the opened details: the envelope's scope and expected state are exactly these.
    const key = fromBase64Url(grant.scopeKey), scope = { accountId: me.accountId, grantId: e.grantId };
    if (expectScope(key, { ...scope, op: e.op, expected: expectedOf(payload) }) !== e.expect) return answerable('payload', payload);
    if (payload.action === 'skill.install') {
      const item = itemScope(key, { ...scope, libraryId: payload.release.libraryId, itemKey: payload.release.itemKey });
      const location = locationScope(key, { ...scope, location: payload.location });
      if (e.item !== item || e.location !== location) return answerable('payload', payload);
      if ((grant.grant.items && !grant.grant.items.includes(item)) || (grant.grant.locations && !grant.grant.locations.includes(location))) return answerable('scope', payload);
    }
    if (!options.reconcile) {
      if (!grant.confirmed || grant.revokedAt !== null) return answerable('grant-revoked', payload);
      if (grant.grant.expiresAt <= this.serverNow()) return answerable('grant-expired', payload);
      if (!grant.grant.actions.includes(e.action)) return answerable('action', payload);
      if (!open_) return refuse('expired', signedBy, marked);
    }
    return {
      ok: true, seen: marked,
      request: {
        op: row.op, batch: row.batch, request, lease: e.lease, state: 'state' in row ? row.state : 'received', sender, grantId: e.grantId, grantGeneration: e.grantGeneration,
        action: e.action, payload, issuedAt: e.issuedAt, expiresAt: Math.min(e.expiresAt, relayExpiry), envelope: e, signature: row.signature,
      },
    };
  }

  /** Tells the sender this machine has the request and is showing it (`received`). */
  async acknowledge(request: IncomingRequest) {
    this.guardLease(request);
    return endAnswer.parse(await this.mutate('requests:receive', { op: request.op, request: request.request }));
  }

  /**
   * After the person confirmed exactly this request (`confirmation`, from `confirmationFor` in the dialog's confirm handler):
   * rechecks locally (switch, lease, grant, expiry, confirmation), then claims it online, where the server checks membership,
   * grant, lease, library, expiry and access again. Only `claimed: true` allows applying it; record the claim (`ClaimedRequest`,
   * with your plan ID) before writing anything. Nothing is ever claimed twice: a lost answer is resolved by asking the server.
   */
  async claim(request: IncomingRequest, confirmation: LocalConfirmation): Promise<{ claimed: true; request: ClaimedRequest; startBy: number } | { claimed: false; state: RequestState; reason: EndReason | null }> {
    this.guardLease(request);
    const expected = confirmationFor(request, confirmation.confirmedAt);
    if (canonical(expected as unknown as CanonicalValue) !== canonical(confirmation as unknown as CanonicalValue)) throw new RequestError('CONFIRMATION', 'The confirmation doesn’t match this request.');
    const { op } = request;
    if (this.claiming.has(op)) throw new RequestError('CONFLICT', 'This request is already being handled.');
    const args = { op, request: request.request, lease: request.lease };
    this.claiming.add(op);
    try {
      this.checkStart(request, 'shown');
      let answer: z.infer<typeof claimAnswer>;
      try { answer = claimAnswer.parse(await this.options.transport.mutation('requests:claim', args)); }
      catch (error) {
        if (cloudErrorCode(error) || error instanceof z.ZodError) throw asRequestError(error);
        this.checkStart(request, 'shown');
        answer = claimAnswer.parse(await this.mutate('requests:claim', args));
      }
      if (answer.op !== op) throw new RequestError('UNVERIFIED', 'Unexpected claim.');
      if (!answer.claimed) return { claimed: false, state: answer.state, reason: answer.reason };
      const seen = this.checkStart(request, 'shown');
      this.options.ledger.setSeen(op, { ...seen, state: 'claimed', claimedAt: answer.claimedAt });
      await this.save();
      // Recording may have blocked on protected storage. A committed claim alone is never a permit to start.
      const startBy = await this.authorize(request, answer.claimedAt);
      this.checkStart(request, 'claimed', startBy);
      const { state: _state, ...rest } = request;
      return { claimed: true, request: { ...rest, claimedAt: answer.claimedAt, resultBy: answer.resultBy }, startBy };
    } finally { this.claiming.delete(op); }
  }

  /** Only for the currently confirmed operation, never for recovered claims. Returns a deadline on this computer's clock. */
  async authorize(request: IncomingRequest, claimedAt: number) {
    if (this.checkStart(request, 'claimed').claimedAt !== claimedAt) throw new RequestError('CONFLICT', 'The original claim changed.');
    const began = this.now();
    const a = claimAnswer.parse(await this.mutate('requests:authorize', { op: request.op, request: request.request, lease: request.lease }));
    if (!a.claimed || a.op !== request.op || claimedAt !== a.claimedAt) throw new RequestError('NOT_ALLOWED', 'This request is no longer authorized.');
    // Charge the whole round trip against the remaining lifetime. A delayed reply must never move our clock backwards.
    const startBy = began + Math.min(15_000, a.startBy - a.serverTime, a.resultBy - a.serverTime);
    this.checkStart(request, 'claimed', startBy);
    return startBy;
  }

  checkStart(request: IncomingRequest, phase: 'shown' | 'claimed', startBy = Infinity) {
    const me = this.guardLease(request), e = request.envelope, now = this.serverNow();
    const grant = this.options.ledger.issuedGrant(request.grantId), pin = this.pinned(e.sender);
    if (this.disabled) throw new RequestError('DISABLED', 'Remote requests are off on this machine.');
    if (this.blocked) throw new RequestError(this.blocked, 'Remote requests are paused.');
    if (!grant || !grant.confirmed || grant.revokedAt !== null || grant.grant.expiresAt <= now || !pin || !samePin(pin, request.sender)
      || !samePin(grant.sender, pin) || !grant.grant.actions.includes(request.action) || grant.grant.generation !== request.grantGeneration
      || grant.grant.accountId !== me.accountId || grant.grant.target !== me.deviceId || grant.grant.targetKeyId !== me.keyId
      || grant.grant.sender !== pin.deviceId || grant.grant.senderKeyId !== keyIdOf(pin) || grant.grant.libraryEpoch !== e.libraryEpoch
      || !verifyRequestStatement(me.signing.x, 'request.grant', grant.grant, grant.signature)
      || e.accountId !== me.accountId || e.target !== me.deviceId || e.sender !== pin.deviceId || request.payload.action !== e.action
      || !verifyRequestStatement(pin.signingKey, 'request.envelope', e, request.signature)
      || e.libraryEpoch !== this.options.libraryEpoch() || e.targetKeyId !== me.keyId || e.senderKeyId !== keyIdOf(pin)
      || e.op !== request.op || e.grantId !== request.grantId || e.grantGeneration !== request.grantGeneration || e.lease !== request.lease
      || e.action !== request.action || requestDigest(e) !== request.request) throw new RequestError('NOT_ALLOWED', 'This machine no longer allows that request.');
    if (Math.min(e.expiresAt, request.expiresAt, this.current!.expiresAt) <= now || this.now() >= startBy) throw new RequestError('EXPIRED', 'This request expired. Ask for it again.');
    const seen = this.options.ledger.seen(request.op);
    if (!seen || seen.request !== request.request || seen.state !== phase || this.options.ledger.result(request.op)) throw new RequestError('CONFLICT', 'This request was already handled here.');
    return seen;
  }

  /**
   * Answers a request: claimed ones with any outcome of their action, unclaimed ones only `declined` or `skipped`. The answer is
   * signed, sealed to the sender, and kept in the ledger before it is sent; after a lost answer or a restart `reconcile` sends the
   * identical answer again. An install success must name exactly the requested revision and rendered digest, as re-read at the
   * location: anything else is a failure, never a success. A request answered before keeps its first answer (sent again).
   */
  async answer(request: IncomingRequest | ClaimedRequest | RefusedRequest, result: TargetOutcome) {
    const me = this.guard();
    const claimed = 'claimedAt' in request;
    const e = request.envelope, sender = request.sender, op = request.op, digest = request.request;
    if (!e || !sender || !digest) throw new RequestError('NOT_ALLOWED', 'That request can’t be answered: its sender isn’t verified.');
    const payload = request.payload;
    if (!outcomeAllowed(e.action, result.outcome, claimed)) throw new RequestError('INVALID_INPUT', claimed ? 'That outcome doesn’t exist for this request.' : 'Claim a request before reporting it applied.');
    const existing = this.options.ledger.result(op);
    if (existing) return this.submit(existing);
    let details: ResultPayload;
    if (e.action === 'skill.install') {
      const location = payload?.action === 'skill.install' ? payload.location : null;
      if (result.outcome === 'installed' || result.outcome === 'current') {
        if (payload?.action !== 'skill.install' || result.revision !== payload.release.revision || result.rendered !== payload.release.rendered || !result.receipt) throw new RequestError('INVALID_INPUT', 'An install can only be reported for exactly the requested revision. Report it as failed.');
        details = { v: 1, action: 'skill.install', outcome: result.outcome, reason: null, location, revision: result.revision, rendered: result.rendered, receipt: receiptDigest(op, result.receipt), inventory: result.inventory ?? null };
      } else if ('reason' in result) details = { v: 1, action: 'skill.install', outcome: result.outcome, reason: result.reason, location, revision: null, rendered: null, receipt: null, inventory: null };
      else throw new RequestError('INVALID_INPUT', 'That outcome doesn’t exist for this request.');
    } else {
      if (result.outcome === 'refreshed') {
        if (!Number.isSafeInteger(result.generation) || result.generation < 1 || (payload?.action === 'inventory.refresh' && payload.inventory !== null && result.generation <= payload.inventory)) throw new RequestError('INVALID_INPUT', 'A refresh reports the new inventory generation.');
        details = { v: 1, action: 'inventory.refresh', outcome: 'refreshed', reason: null, generation: result.generation };
      } else if ('reason' in result) details = { v: 1, action: 'inventory.refresh', outcome: result.outcome, reason: result.reason, generation: null };
      else throw new RequestError('INVALID_INPUT', 'That outcome doesn’t exist for this request.');
    }
    resultPayloadSchema.parse(details);
    const head = { accountId: me.accountId, libraryEpoch: e.libraryEpoch, op, request: digest, sender: e.sender, target: me.deviceId, action: e.action, outcome: details.outcome };
    const sealed = await seal(sender.encryptionKey, resultPayloadInfo(head), utf8(JSON.stringify(details)));
    this.guard();
    const concurrent = this.options.ledger.result(op);
    if (concurrent) return this.submit(concurrent);
    const statement: ResultStatement = { protocol: REQUEST_PROTOCOL, ...head, payload: sealedDigest('result', sealed), completedAt: this.serverNow() };
    const signed: SignedResult = { op, statement, signature: signRequest(me.signing, 'request.result', statement), sealed, acknowledged: false, at: this.now() };
    this.options.ledger.setResult(signed);
    const seen = this.options.ledger.seen(op);
    this.options.ledger.setSeen(op, { request: digest, grantId: e.grantId, expiresAt: e.expiresAt, claimedAt: seen?.claimedAt ?? null, state: 'answered' });
    await this.save();
    return this.submit(signed);
  }
  /** A signed `declined` (switched off, not allowed) or `skipped` (unreadable) answer to a request refused locally. */
  async refuse(refused: RefusedRequest) {
    if (!refused.answerable) throw new RequestError('NOT_ALLOWED', 'That request isn’t from a verified machine, or it ended.');
    const reason: ResultReason = refused.reason === 'disabled' ? 'disabled' : refused.reason === 'payload' ? 'unverified' : 'not-allowed';
    return this.answer(refused, { outcome: refused.reason === 'payload' ? 'skipped' : 'declined', reason });
  }
  /** Sends a kept answer (again). Safe to repeat: the server accepts the identical answer once and acknowledges it every time. */
  async submit(signed: SignedResult) {
    this.guard();
    return sharePending(this.submitting, signed.op + '/' + signed.signature, async () => {
      this.guard();
      try {
        const answer = completeAnswer.parse(await this.mutate('requests:complete', { op: signed.op, result: signed.statement, signature: signed.signature, sealed: signed.sealed }));
        this.guard();
        if (answer.op !== signed.op) throw new RequestError('UNVERIFIED', 'Kiln Cloud answered another request.');
        const kept = this.options.ledger.result(signed.op);
        if (kept?.signature === signed.signature && !kept.acknowledged) { kept.acknowledged = true; kept.at = this.now(); await this.save(); }
        return answer;
      } catch (error) {
        if (retryableAnswer(error)) this.options.retry?.();
        throw error;
      }
    });
  }

  /**
   * After a restart or lost answers: sends every kept answer the server hasn't acknowledged, and lists the requests the server has
   * as claimed by this machine without a kept answer (`needsAnswer`, verified as far as possible without a lease). For those the
   * desktop looks at its own journal: if writing started, finish or recover it and answer with what it verified; if not, answer
   * `failed` with `interrupted`. Nothing is claimed or applied again here.
   */
  async reconcile(): Promise<{ resubmitted: string[]; needsAnswer: ClaimedRequest[]; unverifiable: string[] }> {
    this.guard();
    const resubmitted: string[] = [], needsAnswer: ClaimedRequest[] = [], unverifiable: string[] = [];
    for (const signed of this.options.ledger.results) {
      if (signed.acknowledged) continue;
      try { await this.submit(signed); resubmitted.push(signed.op); } catch (error) { if (retryableAnswer(error)) throw asRequestError(error); }
    }
    this.guard();
    const answer = claimedAnswer.parse(await this.read('requests:claimed', {}));
    this.guard();
    for (const row of answer.ops) {
      if (this.options.ledger.result(row.op)) continue;
      const checked = await this.verifyIncoming(row, { lease: null, reconcile: true });
      if (this.options.ledger.result(row.op)) continue;
      if (!checked.ok) { unverifiable.push(row.op); continue; }
      const seen = this.options.ledger.seen(row.op);
      const { state: _state, lease: _lease, ...rest } = checked.request;
      needsAnswer.push({ ...rest, lease: null, expiresAt: checked.request.expiresAt, claimedAt: seen?.claimedAt ?? row.claimedAt, resultBy: row.resultBy });
    }
    this.guard();
    await this.save();
    return { resubmitted, needsAnswer, unverifiable };
  }

  /** The person's "Disable remote requests" switch. Off: no lease, nothing shown or claimed, even offline. */
  async setDisabled(disabled: boolean) {
    this.guard();
    this.options.ledger.disabled = disabled;
    const closing = disabled ? this.closeLease() : null;
    this.restart?.();
    await this.save();
    await closing;
  }

  /** One request's state as the server has it, for either side. */
  async status(op: string) {
    this.guard();
    return statusAnswer.parse(await this.read('requests:status', { op }));
  }

  // -------------------------------------------------------------------------------------------------------------------------

  private guard(): RequestDevice {
    const device = this.options.device();
    if (this.options.alive?.() === false || device.accountId !== this.owner.accountId || device.deviceId !== this.owner.deviceId) throw new RequestError('ACCOUNT_CHANGED', 'This machine’s Kiln Cloud account changed.');
    return device;
  }
  private guardLease(request: { lease: string }) {
    const me = this.guard();
    if (!this.current || this.current.lease !== request.lease) throw new RequestError('LEASE_CHANGED', 'The connection changed since this request arrived. Ask for it again.');
    return me;
  }
  private pinned(deviceId: string) { return this.options.pins().find(p => p.deviceId === deviceId) ?? null; }
  private learn(serverTime: number) { this.offset = serverTime - this.now(); }
  private save() { return this.options.persist(this.options.ledger.toJSON()); }
  private async read(name: string, args: Record<string, unknown>) {
    try { return await this.options.transport.query(name, args); } catch (error) { throw asRequestError(error); }
  }
  private async mutate(name: string, args: Record<string, unknown>) {
    try { return await this.options.transport.mutation(name, args); } catch (error) { throw asRequestError(error); }
  }
}
