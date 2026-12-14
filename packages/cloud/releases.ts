/**
 * The desktop's side of Kiln Cloud releases (docs/KILN_CLOUD_RELEASES.md), for the Electron main process. It publishes a sealed
 * bundle, lists and watches heads, downloads and verifies a release, withdraws, resolves concurrent publications and re-wraps
 * content keys after a key rotation. It never decides what to install: it hands verified data to the caller.
 *
 * It is wired to the rest of the Cloud service only through options, so tests run it against the real Convex functions:
 * - `transport`: the device's live Convex connection (packages/cloud/transport.ts), for queries, mutations and subscriptions;
 * - `http`: authenticated part transfers (`releaseHttp(siteUrl, token)` over fetch, with the device's session token);
 * - `device`, `keys`, `keyGeneration`, `trust`: this device's identity and signing key, the library keys it opened (with
 *   whether it may encrypt under each), the account's current generation, and the devices it verified (packages/cloud/trust.ts).
 *
 * Nothing the server says is taken on its word. Every answer is parsed strictly; a manifest counts only when it is signed by a
 * device this one pinned (or by a removed device, for generations it held before removal); a content key only when its wrap is
 * signed the same way and it matches the author's commitment (`keyCheck`); every part is checked against the signed digests as
 * it arrives; and heads are checked against what this device saw before, so an older state can't be served again unnoticed.
 *
 * Bundles: `prepare` gives a fresh content key and the context to seal with — packages/cloud/bundles.ts
 * `sealBundle(bundle, prepared.contentKey, prepared.context)` — and `download` returns the same pair for `openBundle`.
 * Content keys are secrets: never log a `PreparedRelease` or a `DownloadedRelease`.
 */
import { checkCloudOrigin } from './origins.mjs';
import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto';
import { z } from 'zod';
import { decryptPayload, encryptPayload, type KeyPair } from './crypto';
import { cloudErrorCode, cloudErrorMessage, type CloudTransport } from './transport';
import type { Pin, Removed } from './trust';
import { fromBase64Url, sha256Hex, toBase64Url, utf8 } from '../protocol/cloud';
import { holdsShareSecret } from '../protocol/shares';
import { scanFindings } from '../domain/portable';
import {
  RELEASE_LIMITS, RELEASE_PROTOCOL, bundleContext, ciphertextDigest, contentKeyCheck, isOpaqueKey, isReleaseId, keyStatement, manifestProblem, partSizes,
  releaseAad, releaseItemKey, releaseLibraryId, releaseStatement, verifyReleaseStatement, type ReleaseManifest, type ReleasePurpose, type ReleaseStatements,
} from '../protocol/releases';

// ---------------------------------------------------------------------------------------------------------------------------
// What the server answers (convex/releases.ts), parsed strictly

const id = z.string().regex(/^[a-z0-9]{10,64}$/);
// Upload ids name a document in a camelCase table; Convex ids are lowercase, but other runtimes (convex-test) use the table name.
const uploadIdSchema = z.string().regex(/^[A-Za-z0-9]{10,64}$/);
const hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const opaque = z.string().regex(/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/);
const releaseIdSchema = z.string().regex(/^[a-f0-9]{32}$/);
const b64 = (length: number) => z.string().regex(/^[A-Za-z0-9_-]+$/).length(Math.ceil((length * 4) / 3));
const time = z.number().int().nonnegative();
const generation = z.number().int().positive();

export const manifestSchema = z.strictObject({
  protocol: z.number().int(), accountId: id, library: opaque, itemKey: opaque, releaseId: releaseIdSchema, prior: releaseIdSchema.nullable(),
  priorSeq: z.number().int().nonnegative(), priorWithdrawn: z.boolean(),
  keyGeneration: generation, keyCheck: hex64, revision: z.string().regex(/^[A-Za-z0-9_-]+$/).max(RELEASE_LIMITS.revisionChars),
  size: z.number().int().positive().max(RELEASE_LIMITS.maxBytes), parts: z.array(hex64).min(1).max(RELEASE_LIMITS.maxParts), digest: hex64,
  author: id, createdAt: time,
});
const servedKey = z.strictObject({ keyGeneration: generation, wrapped: b64(60), by: id, bySigningKey: b64(32), signature: b64(64) });
export const servedReleaseSchema = z.strictObject({
  releaseId: releaseIdSchema, status: z.enum(['live', 'superseded']), manifest: manifestSchema, signature: b64(64),
  authorSigningKey: z.union([b64(32), z.literal('')]), publishedAt: time, keys: z.array(servedKey).max(RELEASE_LIMITS.keptKeyGenerations + 1),
});
export type ServedRelease = z.infer<typeof servedReleaseSchema>;
const signedBy = { by: id, bySigningKey: z.union([b64(32), z.literal('')]), signature: b64(64), at: time };
export const servedHeadSchema = z.strictObject({
  itemKey: opaque, seq: z.number().int().positive(), tip: releaseIdSchema.nullable(), withdrawn: z.boolean(),
  withdrawal: z.strictObject({ releaseId: releaseIdSchema, seq: z.number().int().positive(), keyGeneration: generation, ...signedBy }).nullable(),
  resolution: z.strictObject({ seq: z.number().int().positive(), choose: releaseIdSchema, dismiss: z.array(releaseIdSchema).max(RELEASE_LIMITS.maxCandidates), keyGeneration: generation, ...signedBy }).nullable(),
  candidates: z.array(releaseIdSchema).max(RELEASE_LIMITS.maxCandidates), history: z.array(releaseIdSchema).max(RELEASE_LIMITS.keepSuperseded),
  updatedAt: time, releases: z.array(servedReleaseSchema).max(RELEASE_LIMITS.maxCandidates + 1),
});
export type ServedHead = z.infer<typeof servedHeadSchema>;
const headsAnswer = z.strictObject({ seq: z.number().int().nonnegative(), heads: z.array(servedHeadSchema).max(RELEASE_LIMITS.maxPageSize), next: opaque.nullable() });
const feedAnswer = z.strictObject({ seq: z.number().int().nonnegative(), updatedAt: time.nullable(), keyGeneration: z.number().int().nonnegative(), rotationNeeded: z.boolean() });
const beginAnswer = z.strictObject({ uploadId: uploadIdSchema, expiresAt: time, partBytes: z.literal(RELEASE_LIMITS.partBytes) });
const publishAnswer = z.strictObject({ releaseId: releaseIdSchema, state: z.enum(['current', 'candidate']), seq: z.number().int().positive() });
const staleAnswer = z.strictObject({ keyGeneration: z.number().int().nonnegative(), rotationNeeded: z.boolean(), releases: z.array(servedReleaseSchema).max(RELEASE_LIMITS.rewrapBatch), isDone: z.boolean(), continueCursor: z.string().max(4096) });
const librariesAnswer = z.array(z.strictObject({ library: opaque, seq: z.number().int().nonnegative(), updatedAt: time })).max(RELEASE_LIMITS.maxLibraries);
type ListedLibrary = z.infer<typeof librariesAnswer>[number];
export type LibrarySummary = {
  libraryId: string; library: string | null; items: number; examples: string[]; seq: number; updatedAt: number;
  /** Bind a pending join to the listed heads even if the server reuses a counter and the titles haven't changed. */
  headDigest: string | null;
};

/** A title is optional in a chooser. Leave out private-looking text and directional controls even in signed records. */
function exampleTitle(title: string) {
  const text = title.trim();
  if (!text || /[\\/\p{Cc}\p{Bidi_Control}]|[A-Za-z0-9_-]{40,}/u.test(text) || holdsShareSecret(text) || scanFindings(text, {}).length) return null;
  return text;
}
const usageAnswer = z.strictObject({ storedBytes: z.number().int().nonnegative(), reservedBytes: z.number().int().nonnegative(), releases: z.number().int().nonnegative(), uploads: z.number().int().nonnegative(), allowanceBytes: z.number().int().positive() });
export type ReleaseUsage = z.infer<typeof usageAnswer>;

/**
 * The exact revision a release carries, encrypted in its manifest (`revision`) under the content key. Written by the person's own
 * devices; parsed strictly when read. `revision` is Kiln's versioned revision hash (packages/domain/content.ts `revisionHash`,
 * version `hashVersion`) and `rendered` the digest of the rendered files. The opened bundle must be exactly this one:
 * `expectBundle(openBundle(...), { library, item, revision, rendered, name })` (packages/cloud/bundles.ts).
 */
export const releaseRevisionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** The library's identity (domain/library-identity.ts) and the item's stable ID, as the bundle names them. */
  library: z.string().regex(/^[a-f0-9]{32}$/),
  item: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  revision: hex64,
  /** packages/domain/content.ts `revisionHash` versions, as bundles name them. */
  hashVersion: z.union([z.literal(1), z.literal(2)]),
  rendered: hex64,
  /** SKILL.md's `name` (the folder it installs under) and the title, for listing before anything is downloaded. */
  name: z.string().min(1).max(100),
  title: z.string().max(200),
});
export type ReleaseRevision = z.infer<typeof releaseRevisionSchema>;
/**
 * Whether a revision record belongs to exactly the library and item the release is filed under for this account: the opaque IDs
 * the server sees are digests of the identities the record names. A record that names another library or item (copied from
 * another release, or another account's) is not this release's, whatever its encryption says.
 */
export const revisionBound = (revision: Pick<ReleaseRevision, 'library' | 'item'>, scope: { accountId: string; library: string; itemKey: string }) =>
  releaseLibraryId(scope.accountId, revision.library) === scope.library && releaseItemKey(scope.accountId, revision.library, revision.item) === scope.itemKey;

// ---------------------------------------------------------------------------------------------------------------------------
// Errors, HTTP and signing

export type ReleaseErrorCode =
  /** No library key this device may use for that: not yet opened, or one a removed device may know. */
  | 'NO_KEY'
  /** The server's answer, a signature, a digest or decrypted data failed a check: nothing from it is used. */
  | 'UNVERIFIED'
  /** The server served an older state of an item than this device already saw. */
  | 'ROLLBACK'
  | 'INVALID_INPUT'
  /** The network or the server failed; safe to retry. */
  | 'UNAVAILABLE'
  /** A Kiln Cloud refusal (lib/access.ts codes: CONFLICT, NOT_FOUND, DEVICE_REVOKED, LIMIT_REACHED, ...). */
  | (string & {});
export class ReleaseError extends Error { constructor(readonly code: ReleaseErrorCode, message: string) { super(message); this.name = 'ReleaseError'; } }

export type ReleaseHttpRequest = { method: 'GET' | 'PUT'; path: '/releases/part'; query: Record<string, string>; body?: Uint8Array };
export type ReleaseHttp = (request: ReleaseHttpRequest) => Promise<Response>;

export { cloudHttpOrigin as convexSiteUrl } from './origins.mjs';
/**
 * Part transfers over fetch: `token` returns the device's current session token (the one the live connection uses). The token
 * goes only in the Authorization header of a request to `siteUrl`; redirects are refused so it can't follow one elsewhere.
 */
export function releaseHttp(siteUrl: string, token: () => Promise<string | null | undefined>, fetchImpl: typeof fetch = fetch): ReleaseHttp {
  if (checkCloudOrigin(siteUrl).problem) throw new ReleaseError('INVALID_INPUT', 'Kiln Cloud’s site URL must be an HTTPS origin.');
  return async request => {
    const bearer = await token();
    if (!bearer) throw new ReleaseError('UNAUTHENTICATED', 'This device has no Kiln Cloud session.');
    const url = new URL('/releases/part', siteUrl);
    for (const [name, value] of Object.entries(request.query)) url.searchParams.set(name, value);
    return fetchImpl(url, {
      method: request.method, redirect: 'error', cache: 'no-store', credentials: 'omit',
      headers: { Authorization: `Bearer ${bearer}`, ...(request.body ? { 'Content-Type': 'application/octet-stream' } : {}) },
      ...(request.body ? { body: request.body as unknown as BodyInit } : {}),
    });
  };
}

function signRelease<P extends ReleasePurpose>(signing: KeyPair, purpose: P, payload: ReleaseStatements[P]) {
  const key = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: signing.d, x: signing.x }, format: 'jwk' });
  return toBase64Url(new Uint8Array(sign(null, releaseStatement(purpose, payload), key)));
}
export const newReleaseId = () => randomBytes(16).toString('hex');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------------------------------------
// Verification, without any network: what this device accepts from a listing

/** Who this device accepts signatures from: the devices it pinned, and the removed devices it remembers (trust.ts). */
export type ReleaseTrust = { accountId: string; pins: readonly Pin[]; removed: readonly Removed[] };
/**
 * Whether a statement signed by `deviceId` with `signingKey` counts. A pinned device counts with exactly its pinned key. A removed
 * device counts only for key generations it could have held before it was removed: what it signed while it was trusted stays
 * valid, nothing it signs afterwards for a newer generation does. Keys the server lists are only ever compared, never trusted.
 */
export function signerAccepted(trust: ReleaseTrust, deviceId: string, signingKey: string, keyGeneration: number) {
  if (!signingKey) return false;
  const pin = trust.pins.find(p => p.deviceId === deviceId);
  if (pin) return pin.signingKey === signingKey && !trust.removed.some(r => r.signingKey === signingKey && keyGeneration > r.keyGeneration);
  const removed = trust.removed.find(r => r.signingKey === signingKey);
  return Boolean(removed) && keyGeneration <= removed!.keyGeneration;
}

export type VerifiedRelease = {
  releaseId: string; status: 'live' | 'superseded'; manifest: ReleaseManifest; signature: string; publishedAt: number;
  /** Wrapped content keys whose signer this device accepts, newest generation first. */
  keys: ServedRelease['keys'];
  /** The decrypted revision record, when this device holds a key that opens one of `keys`; null otherwise. */
  revision: ReleaseRevision | null;
};
/**
 * A served release, checked: a valid manifest for this account, library and item, signed by an accepted author, or, when this
 * device never knew the author (removed before this device joined), vouched for by a wrap that an accepted device signed for
 * exactly this manifest. Only wraps signed by accepted devices for exactly this manifest are kept.
 */
export function verifyRelease(trust: ReleaseTrust, value: unknown, expect: { library: string; itemKey?: string; releaseId?: string }): { ok: true; release: VerifiedRelease } | { ok: false; reason: string } {
  const parsed = servedReleaseSchema.safeParse(value);
  if (!parsed.success) return { ok: false, reason: 'malformed' };
  const r = parsed.data, m = r.manifest as ReleaseManifest;
  if (manifestProblem(m)) return { ok: false, reason: 'invalid manifest' };
  if (m.releaseId !== r.releaseId || m.accountId !== trust.accountId || m.library !== expect.library || (expect.itemKey && m.itemKey !== expect.itemKey) || (expect.releaseId && m.releaseId !== expect.releaseId)) return { ok: false, reason: 'another release' };
  const keys = r.keys.filter(k => signerAccepted(trust, k.by, k.bySigningKey, k.keyGeneration) && verifyReleaseStatement(k.bySigningKey, 'release.key', keyStatement(m, k.keyGeneration, k.wrapped, k.by), k.signature))
    .sort((a, b) => b.keyGeneration - a.keyGeneration);
  const authored = signerAccepted(trust, m.author, r.authorSigningKey, m.keyGeneration) && verifyReleaseStatement(r.authorSigningKey, 'release.manifest', m, r.signature);
  // An author this device knows (pinned, or remembered as removed) must have signed it itself; only an unknown one can be vouched for.
  const known = trust.pins.some(p => p.deviceId === m.author) || trust.removed.some(x => x.signingKey === r.authorSigningKey);
  if (!authored && (known || !keys.length)) return { ok: false, reason: 'author not verified' };
  return { ok: true, release: { releaseId: r.releaseId, status: r.status, manifest: m, signature: r.signature, publishedAt: r.publishedAt, keys, revision: null } };
}

/**
 * What this device last accepted for one item, to detect a server serving an older state (rollback) or a tip nothing signed
 * explains. `candidates` is absent in marks recorded before it was kept.
 */
export type HeadMark = { seq: number; tip: string | null; withdrawn: boolean; superseded: string[]; candidates?: string[] };
export interface HeadMemory { get(key: string): HeadMark | undefined; set(key: string, mark: HeadMark): void }
const headMarkSchema = z.strictObject({ seq: z.number().int().nonnegative(), tip: releaseIdSchema.nullable(), withdrawn: z.boolean(), superseded: z.array(releaseIdSchema).max(64), candidates: z.array(releaseIdSchema).max(RELEASE_LIMITS.maxCandidates).optional() });
/** An in-memory HeadMemory. The desktop persists `toJSON()` with its Cloud settings and restores it with `from`. */
export class MapHeadMemory implements HeadMemory {
  private marks = new Map<string, HeadMark>();
  static from(value: unknown) {
    const memory = new MapHeadMemory();
    // Entry by entry: a malformed entry is dropped (that item is then checked as if first seen), the others are kept.
    if (!value || typeof value !== 'object' || Array.isArray(value)) return memory;
    for (const [key, raw] of Object.entries(value).slice(0, 100_000)) {
      const mark = headMarkSchema.safeParse(raw);
      if (key.length <= 200 && mark.success) memory.marks.set(key, mark.data);
    }
    return memory;
  }
  get(key: string) { return this.marks.get(key); }
  set(key: string, mark: HeadMark) { this.marks.set(key, mark); }
  toJSON() { return Object.fromEntries(this.marks); }
}
export const headMemoryKey = (library: string, itemKey: string) => `${library}/${itemKey}`;
function matchesMark(served: ServedHead, mark: HeadMark) {
  return served.seq === mark.seq && served.tip === mark.tip && served.withdrawn === mark.withdrawn
    && (!mark.candidates || (mark.candidates.length === served.candidates.length && mark.candidates.every(id => served.candidates.includes(id))));
}

export type VerifiedHead = {
  library: string; itemKey: string; seq: number;
  /** The release the account chose, when it is verified and not withdrawn: the only one to offer for a new install. */
  current: VerifiedRelease | null;
  tip: VerifiedRelease | null;
  withdrawn: boolean;
  /** The withdrawal is signed by a device this one accepts. An unverified withdrawal still blocks installs. */
  withdrawalVerified: boolean;
  /** Concurrent publications waiting for an explicit choice (`resolve`), verified ones only. */
  candidates: VerifiedRelease[];
  conflict: boolean;
  history: string[];
  /** The server served an older state than this device saw before: nothing here is offered (`current` is null). */
  rollback: boolean;
  /**
   * Signed data explains how the tip became current: its own publication (the head its author saw, moved on by exactly the
   * candidates and withdrawal listed since) or a verified choice (`resolve`). When false, nothing is offered (`current` is null).
   */
  explained: boolean;
  /** Releases or statements that failed verification, by release ID and reason, for diagnostics. */
  problems: string[];
};

/**
 * Checks one served head against this device's trust and its memory of the item, and records the new state when it is verified,
 * explained and no older than what was seen.
 *
 * Explained: a tip is current either by its own publication, made when the head was at its signed `priorSeq` (so the head has
 * moved on since by exactly one, plus each candidate listed and a withdrawal, which are the only changes that keep a tip), or by a
 * verified signed choice (`resolution`, after which only candidates and a withdrawal can follow). A resolution or withdrawal that
 * fails verification, or a state that doesn't add up, offers nothing.
 *
 * Rollback, against memory: a lower `seq`; a different state at the same `seq`; a release seen superseded coming back as tip, or a
 * withdrawal disappearing, without a resolution signed since; or a tip that changed since the remembered state without anything
 * made after it to explain the change (a resolution signed at or after it, choosing among what was seen when made at it, or the
 * tip's own publication made from the remembered state or a later one). So a known candidate can't be promoted, nor an old
 * resolution replayed, without a new signed choice.
 */
export function verifyHead(trust: ReleaseTrust, library: string, value: unknown, memory?: HeadMemory): VerifiedHead {
  const served = servedHeadSchema.parse(value);
  const problems: string[] = [], releases = new Map<string, VerifiedRelease>();
  for (const raw of served.releases) {
    const checked = verifyRelease(trust, raw, { library, itemKey: served.itemKey });
    if (checked.ok) releases.set(checked.release.releaseId, checked.release);
    else problems.push(`${(raw as { releaseId?: string }).releaseId ?? '?'}: ${checked.reason}`);
  }
  const tip = served.tip ? releases.get(served.tip) ?? null : null;
  if (served.tip && !tip && !problems.some(p => p.startsWith(served.tip!))) problems.push(`${served.tip}: not listed`);
  const statement = { accountId: trust.accountId, library, itemKey: served.itemKey };
  const w = served.withdrawal, r = served.resolution;
  const withdrawalVerified = Boolean(w) && w!.releaseId === served.tip && w!.seq < served.seq && signerAccepted(trust, w!.by, w!.bySigningKey, w!.keyGeneration)
    && verifyReleaseStatement(w!.bySigningKey, 'release.withdraw', { ...statement, releaseId: w!.releaseId, seq: w!.seq, keyGeneration: w!.keyGeneration, by: w!.by }, w!.signature);
  if (served.withdrawn && !withdrawalVerified) problems.push('withdrawal: not verified');
  const resolutionVerified = Boolean(r) && r!.choose === served.tip && r!.seq < served.seq && signerAccepted(trust, r!.by, r!.bySigningKey, r!.keyGeneration)
    && verifyReleaseStatement(r!.bySigningKey, 'release.resolve', { ...statement, seq: r!.seq, choose: r!.choose, dismiss: r!.dismiss, keyGeneration: r!.keyGeneration, by: r!.by }, r!.signature);
  if (r && !resolutionVerified) problems.push('resolution: not verified');

  // How the tip became current, from signed data alone.
  let explained = Boolean(w) === served.withdrawn && (!r || resolutionVerified);
  const withdrawals = served.withdrawn ? 1 : 0;
  if (!served.tip) explained &&= !r && !w && served.seq === served.candidates.length;
  else if (!tip) explained = false;
  else if (r) {
    explained &&= served.seq >= r.seq + 1 + withdrawals && served.seq <= r.seq + 1 + withdrawals + served.candidates.length && (!w || w.seq >= r.seq + 1);
  } else {
    const m = tip.manifest;
    explained &&= served.seq === m.priorSeq + 1 + served.candidates.length + withdrawals && (!w || w.seq >= m.priorSeq + 1);
  }
  if (!explained && !problems.length) problems.push(`tip: seq ${served.seq} not explained by what was signed`);

  const key = headMemoryKey(library, served.itemKey), mark = memory?.get(key);
  let rollback = false;
  if (mark) {
    const resolvedSince = resolutionVerified && r!.seq >= mark.seq;
    if (served.seq < mark.seq) rollback = true;
    else if (served.seq === mark.seq && !matchesMark(served, mark)) rollback = true;
    else if (served.tip && served.tip !== mark.tip && mark.superseded.includes(served.tip) && !resolvedSince) rollback = true;
    else if (mark.withdrawn && served.tip === mark.tip && !served.withdrawn && !resolvedSince) rollback = true;
    else if (served.tip && served.tip !== mark.tip) {
      if (resolutionVerified) {
        // A choice made before the remembered state, or made at it among releases that weren't there, explains nothing new.
        if (r!.seq < mark.seq || (r!.seq === mark.seq && mark.candidates && r!.choose !== mark.tip && !mark.candidates.includes(r!.choose))) rollback = true;
      } else if (tip) {
        // A publication current by itself: made from the remembered state (exactly as remembered, with nothing waiting) or later.
        const m = tip.manifest;
        if (m.priorSeq < mark.seq || (m.priorSeq === mark.seq && (m.prior !== mark.tip || m.priorWithdrawn !== mark.withdrawn || (mark.candidates?.length ?? 0) > 0))) rollback = true;
      }
    }
  }
  if (rollback) problems.push(`rollback: seq ${served.seq} after ${mark!.seq}`);
  else if (memory && explained) {
    const superseded = [...(mark?.tip && mark.tip !== served.tip ? [mark.tip] : []), ...served.history, ...(mark?.superseded ?? [])].filter((id, i, all) => id !== served.tip && all.indexOf(id) === i).slice(0, 64);
    memory.set(key, { seq: served.seq, tip: served.tip, withdrawn: served.withdrawn, superseded, candidates: [...served.candidates] });
  }
  const candidates = served.candidates.flatMap(id => releases.get(id) ?? []);
  return {
    library, itemKey: served.itemKey, seq: served.seq, tip, withdrawn: served.withdrawn, withdrawalVerified,
    current: !rollback && explained && tip && !served.withdrawn ? tip : null,
    candidates: rollback ? [] : candidates, conflict: served.candidates.length > 0, history: served.history, rollback, explained, problems,
  };
}

/**
 * The head a publication names as seen (`ReleaseManifest.prior`, `priorSeq`, `priorWithdrawn`): exactly the state the person
 * looked at when choosing to publish. Kept with a queued publication and never refreshed, so a publication retried after the
 * item changed (another release, a withdrawal, a choice) becomes a candidate instead of undoing that change.
 */
export type PriorState = { releaseId: string | null; seq: number; withdrawn: boolean };
export const NO_PRIOR: PriorState = { releaseId: null, seq: 0, withdrawn: false };
/** The prior state for a publication from a verified head (or none for an item with no head). Null when the head can't be trusted. */
export function priorOf(head: VerifiedHead | null): PriorState | null {
  if (!head) return NO_PRIOR;
  if (head.rollback) return null;
  return { releaseId: head.tip?.releaseId ?? null, seq: head.seq, withdrawn: head.tip ? head.withdrawn : false };
}
export const priorStateSchema = z.strictObject({ releaseId: releaseIdSchema.nullable(), seq: z.number().int().nonnegative(), withdrawn: z.boolean() });

// ---------------------------------------------------------------------------------------------------------------------------
// The client

/** A library key this device opened (packages/cloud/service.ts keeps them the same way): `encrypt` false for one a removed device may know. */
export type KeyRing = (keyGeneration: number) => { key: string; encrypt: boolean } | null | undefined;
export type ReleaseClientOptions = {
  transport: Pick<CloudTransport, 'query' | 'mutation' | 'watch'>;
  http: ReleaseHttp;
  device: () => { accountId: string; deviceId: string; signing: KeyPair };
  keys: KeyRing;
  /** The account's current library key generation, as this device last read it (`devices:me`). */
  keyGeneration: () => number;
  trust: () => ReleaseTrust;
  memory?: HeadMemory;
  now?: () => number;
  /** Attempts per part transfer on network errors, 429 and 5xx (default 4), with backoff from `retryMs` (default 500). */
  attempts?: number;
  retryMs?: number;
};

/** A release about to be sealed. `contentKey` is secret. */
export type PreparedRelease = {
  library: string; itemKey: string; releaseId: string; keyGeneration: number;
  /** The 32-byte content key, base64url: seal the bundle with it, never with the library key. */
  contentKey: string;
  /** What the bundle must be sealed for (`sealBundle(bundle, contentKey, context)`). */
  context: { accountId: string; itemKey: string; releaseId: string; keyGeneration: number };
};
export type PublishResult = { releaseId: string; state: 'current' | 'candidate'; seq: number };
export type DownloadedRelease = {
  release: VerifiedRelease; revision: ReleaseRevision;
  /** The sealed bundle, every byte checked against the signed digests. */
  ciphertext: Uint8Array;
  /** Secret: open the bundle with `openBundle(ciphertext, contentKey, context)`. */
  contentKey: string;
  context: PreparedRelease['context'];
};

export class ReleaseClient {
  private readonly now: () => number;
  /** When this client began its recent uploads. */
  private begun: number[] = [];
  constructor(private options: ReleaseClientOptions) { this.now = options.now ?? Date.now; }

  /**
   * A new release of one item: a fresh content key and release ID (or the given one) under the account's current key
   * generation. Seal the bundle for `context` with `contentKey`, then `publish` it. Throws NO_KEY when this device holds no key
   * it may encrypt with (not opened yet, or the account must rotate first).
   */
  prepare(input: { library: string; itemKey: string; releaseId?: string }): PreparedRelease {
    const { accountId } = this.options.device();
    const keyGeneration = this.options.keyGeneration(), key = this.options.keys(keyGeneration);
    if (keyGeneration < 1 || !key?.encrypt) throw new ReleaseError('NO_KEY', 'This machine can’t encrypt for Kiln Cloud yet. Wait until it holds the current library key.');
    const releaseId = input.releaseId ?? newReleaseId();
    if (!isOpaqueKey(input.library) || !isOpaqueKey(input.itemKey) || !isReleaseId(releaseId)) throw new ReleaseError('INVALID_INPUT', 'Invalid library, item or release ID.');
    return { library: input.library, itemKey: input.itemKey, releaseId, keyGeneration, contentKey: toBase64Url(new Uint8Array(randomBytes(32))), context: { accountId, itemKey: input.itemKey, releaseId, keyGeneration } };
  }

  /**
   * Publishes a sealed bundle. `prior` is the item's head as the person saw it when choosing to publish (`priorOf(head)`, or
   * `NO_PRIOR` for the first): if anything changed since (another publication, a withdrawal, a choice), this one is kept as a
   * candidate instead of replacing it. The bytes are reserved, sent part by part and published only once all of them are stored
   * and checked. Failed uploads are abandoned while authorized, otherwise they expire on the server.
   */
  async publish(prepared: PreparedRelease, input: { ciphertext: Uint8Array; revision: ReleaseRevision; prior: PriorState }, guard?: () => void): Promise<PublishResult> {
    const device = this.options.device(), key = this.options.keys(prepared.keyGeneration);
    if (!key?.encrypt || prepared.keyGeneration !== this.options.keyGeneration()) throw new ReleaseError('NO_KEY', 'The library key changed since this release was sealed. Seal it again.');
    const revision = releaseRevisionSchema.parse(input.revision);
    if (!revisionBound(revision, { accountId: device.accountId, library: prepared.library, itemKey: prepared.itemKey })) throw new ReleaseError('INVALID_INPUT', 'This revision belongs to another library or item.');
    const ciphertext = input.ciphertext, sizes = partSizes(ciphertext.length);
    if (!sizes) throw new ReleaseError('INVALID_INPUT', `A release holds 1 byte to ${RELEASE_LIMITS.maxBytes} bytes.`);
    const prior = priorStateSchema.safeParse(input.prior);
    if (!prior.success || prior.data.releaseId === prepared.releaseId || (prior.data.releaseId === null && prior.data.withdrawn) || (prior.data.seq === 0 && prior.data.releaseId !== null)) throw new ReleaseError('INVALID_INPUT', 'Invalid prior release.');
    const chunks = sizes.map((_, i) => ciphertext.subarray(i * RELEASE_LIMITS.partBytes, i * RELEASE_LIMITS.partBytes + sizes[i]));
    const parts = chunks.map(chunk => sha256Hex(chunk)), contentKey = fromBase64Url(prepared.contentKey);
    if (contentKey.length !== 32) throw new ReleaseError('INVALID_INPUT', 'Invalid content key.');
    const scope = { accountId: device.accountId, library: prepared.library, itemKey: prepared.itemKey, releaseId: prepared.releaseId, keyGeneration: prepared.keyGeneration };
    const manifest: ReleaseManifest = {
      protocol: RELEASE_PROTOCOL, ...scope, prior: prior.data.releaseId, priorSeq: prior.data.seq, priorWithdrawn: prior.data.withdrawn, keyCheck: contentKeyCheck(prepared.releaseId, contentKey),
      revision: encryptPayload(prepared.contentKey, utf8(JSON.stringify(revision)), releaseAad('revision', scope)),
      size: ciphertext.length, parts, digest: ciphertextDigest(ciphertext.length, parts), author: device.deviceId, createdAt: this.now(),
    };
    if (manifestProblem(manifest)) throw new ReleaseError('INVALID_INPUT', manifestProblem(manifest)!);
    const signature = signRelease(device.signing, 'release.manifest', manifest);
    const wrapped = encryptPayload(key.key, contentKey, releaseAad('content-key', scope));
    const keySignature = signRelease(device.signing, 'release.key', keyStatement(manifest, prepared.keyGeneration, wrapped, device.deviceId));

    guard?.();
    await this.pace(guard);
    const { uploadId } = beginAnswer.parse(await this.mutate('releases:begin', { library: scope.library, itemKey: scope.itemKey, releaseId: scope.releaseId, keyGeneration: scope.keyGeneration, size: manifest.size, parts, digest: manifest.digest }));
    try {
      for (const [index, chunk] of chunks.entries()) await this.transfer({ method: 'PUT', path: '/releases/part', query: { upload: uploadId, index: String(index) }, body: chunk }, guard);
      guard?.();
      try {
        return publishAnswer.parse(await this.options.transport.mutation('releases:publish', { uploadId, manifest, signature, key: { wrapped, signature: keySignature } }));
      } catch (error) {
        // The answer may have been lost after the server published: that release is then this one, and it stands.
        if (cloudErrorCode(error)) throw error;
        const found = servedReleaseSchema.safeParse(await this.options.transport.query('releases:release', { releaseId: prepared.releaseId }).catch(() => null));
        const ours = found.success && found.data.signature === signature && found.data.manifest.digest === manifest.digest;
        const head = ours ? await this.options.transport.query('releases:head', { library: prepared.library, itemKey: prepared.itemKey }).catch(() => null) : null;
        if (ours && head) {
          const h = servedHeadSchema.parse(head);
          return { releaseId: prepared.releaseId, state: h.tip === prepared.releaseId ? 'current' : 'candidate', seq: h.seq };
        }
        throw error;
      }
    } catch (error) {
      // A cancelled guided transfer must leave cleanup to expiry if it has lost write access.
      guard?.();
      await this.options.transport.mutation('releases:abandon', { uploadId }).catch(() => {});
      throw asReleaseError(error);
    }
  }

  private checkAccount(accountId: string) {
    if (this.options.device().accountId !== accountId || this.options.trust().accountId !== accountId) throw new ReleaseError('CONFLICT', 'The account changed. Check again.');
  }
  /** A listing must be one feed version, in strict item-key order. Never accept a partial count or loop on a bad cursor. */
  private async *headPages(library: string, seq?: number) {
    const { accountId } = this.options.device();
    let after: string | null = null, count = 0;
    for (let pages = 0; pages < Math.ceil(RELEASE_LIMITS.maxReleases / RELEASE_LIMITS.pageSize); pages++) {
      const page = headsAnswer.parse(await this.read('releases:heads', { library, after, limit: RELEASE_LIMITS.pageSize }));
      this.checkAccount(accountId);
      seq ??= page.seq;
      if (page.seq !== seq) throw new ReleaseError('CONFLICT', 'The library changed while Kiln was reading it. Check again.');
      count += page.heads.length;
      if (count > RELEASE_LIMITS.maxReleases || page.heads.length > RELEASE_LIMITS.pageSize
        || (after && !page.heads.length) || (page.next && (page.next !== page.heads.at(-1)?.itemKey || count >= RELEASE_LIMITS.maxReleases))) {
        throw new ReleaseError('UNVERIFIED', 'Kiln Cloud returned an invalid page of skills.');
      }
      for (const head of page.heads) {
        if (after && head.itemKey <= after) throw new ReleaseError('UNVERIFIED', 'Kiln Cloud returned skills out of order.');
        after = head.itemKey;
      }
      yield page.heads;
      if (!page.next) return;
    }
    throw new ReleaseError('UNVERIFIED', 'Kiln Cloud returned too many pages of skills.');
  }
  /** Every head of a library, verified, with revision records opened where a key allows. */
  async heads(library: string, seq?: number): Promise<VerifiedHead[]> {
    const out: VerifiedHead[] = [];
    for await (const page of this.headPages(library, seq)) {
      for (const served of page) out.push(this.openHead(verifyHead(this.options.trust(), library, served, this.options.memory)));
    }
    return out;
  }
  async head(library: string, itemKey: string): Promise<VerifiedHead | null> {
    const served = await this.read('releases:head', { library, itemKey });
    return served === null ? null : this.openHead(verifyHead(this.options.trust(), library, served, this.options.memory));
  }
  /**
   * Live heads: subscribes to the library's change counter and lists the heads again whenever it moves (one listing at a time,
   * the latest change always followed by a listing). `onError` gets subscription failures, such as DEVICE_REVOKED once this
   * device is removed, and listing failures. Returns the unsubscribe function.
   */
  watch(library: string, onHeads: (heads: VerifiedHead[]) => void, onError: (error: ReleaseError) => void): () => void {
    let seq = -1, running = false, again = false, stopped = false;
    const refresh = async () => {
      if (running) { again = true; return; }
      running = true;
      try { const heads = await this.heads(library); if (!stopped) onHeads(heads); }
      catch (error) { if (!stopped) onError(asReleaseError(error)); }
      finally { running = false; if (again && !stopped) { again = false; void refresh(); } }
    };
    const stop = this.options.transport.watch('releases:feed', { library }, value => {
      const parsed = feedAnswer.safeParse(value);
      if (!parsed.success) { onError(new ReleaseError('UNVERIFIED', 'Kiln Cloud sent an unexpected answer.')); return; }
      if (parsed.data.seq !== seq) { seq = parsed.data.seq; void refresh(); }
    }, error => { if (!stopped) onError(asReleaseError(error)); });
    // Safe to call more than once: Convex's client throws when a subscription is removed twice.
    return () => { if (stopped) return; stopped = true; stop(); };
  }

  /**
   * Downloads one release and verifies all of it: the signed manifest (by an accepted author, for this account, library and
   * item), a wrapped content key signed by an accepted device that opens with a key this device holds and matches the author's
   * commitment, the revision record, and every part against the signed digests. Pass a release from `heads` or a release ID.
   */
  async download(target: VerifiedRelease | { library: string; itemKey: string; releaseId: string }): Promise<DownloadedRelease> {
    const expect = 'manifest' in target ? { library: target.manifest.library, itemKey: target.manifest.itemKey, releaseId: target.releaseId } : target;
    const served = await this.read('releases:release', { releaseId: expect.releaseId });
    if (served === null) throw new ReleaseError('NOT_FOUND', 'That release isn’t in Kiln Cloud any more.');
    const checked = verifyRelease(this.options.trust(), served, expect);
    if (!checked.ok) throw new ReleaseError('UNVERIFIED', `Kiln Cloud’s copy of that release couldn’t be verified (${checked.reason}).`);
    const release = checked.release, m = release.manifest;
    const opened = this.openContentKey(release);
    if (!opened) throw new ReleaseError('NO_KEY', 'This machine holds no library key that opens this release yet.');
    const revision = this.openRevision(m, opened);
    if (!revision) throw new ReleaseError('UNVERIFIED', 'The release’s revision record couldn’t be decrypted.');
    const sizes = partSizes(m.size)!, ciphertext = new Uint8Array(m.size);
    for (const [index, size] of sizes.entries()) {
      const response = await this.transfer({ method: 'GET', path: '/releases/part', query: { release: m.releaseId, index: String(index) } });
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== size || sha256Hex(bytes) !== m.parts[index]) throw new ReleaseError('UNVERIFIED', 'A part of the release doesn’t match its signed digest.');
      ciphertext.set(bytes, index * RELEASE_LIMITS.partBytes);
    }
    if (ciphertextDigest(m.size, m.parts) !== m.digest) throw new ReleaseError('UNVERIFIED', 'The release doesn’t match its signed digest.');
    return { release: { ...release, revision }, revision, ciphertext, contentKey: opened, context: bundleContext(m) };
  }

  /** Withdraws the item's current release as `head` shows it: it stays stored, but no machine is offered it for a new install. */
  async withdraw(head: VerifiedHead) {
    if (!head.tip || head.withdrawn) throw new ReleaseError('CONFLICT', 'There is no current release to withdraw.');
    const device = this.options.device(), keyGeneration = this.options.keyGeneration();
    const payload = { accountId: device.accountId, library: head.library, itemKey: head.itemKey, releaseId: head.tip.releaseId, seq: head.seq, keyGeneration, by: device.deviceId };
    return z.strictObject({ seq: z.number().int().positive() }).parse(await this.mutate('releases:withdraw', { library: head.library, itemKey: head.itemKey, releaseId: payload.releaseId, seq: head.seq, keyGeneration, signature: signRelease(device.signing, 'release.withdraw', payload) }));
  }
  /**
   * The person's explicit choice for an item as `head` shows it: `choose` (the tip or a candidate) becomes current; `dismiss`
   * candidates are set aside (kept as history). Other candidates keep waiting.
   */
  async resolve(head: VerifiedHead, choose: string, dismiss: string[] = []) {
    const device = this.options.device(), keyGeneration = this.options.keyGeneration(), sorted = [...new Set(dismiss)].sort();
    const payload = { accountId: device.accountId, library: head.library, itemKey: head.itemKey, seq: head.seq, choose, dismiss: sorted, keyGeneration, by: device.deviceId };
    return z.strictObject({ seq: z.number().int().positive() }).parse(await this.mutate('releases:resolve', { library: head.library, itemKey: head.itemKey, seq: head.seq, choose, dismiss: sorted, keyGeneration, signature: signRelease(device.signing, 'release.resolve', payload) }));
  }

  /**
   * After the library key was renewed: wraps the content key of every release that has no wrap under the current generation
   * yet, using an older key this device still holds. Releases it can't open (no key, or nothing verified) are counted, not
   * guessed at; another trusted device that holds their key can re-wrap them.
   */
  async rewrap(): Promise<{ rewrapped: number; unreadable: number }> {
    const device = this.options.device(), keyGeneration = this.options.keyGeneration(), current = this.options.keys(keyGeneration);
    if (keyGeneration < 1 || !current?.encrypt) throw new ReleaseError('NO_KEY', 'This machine doesn’t hold the current library key yet.');
    let rewrapped = 0, unreadable = 0, cursor: string | null = null;
    for (let pages = 0; pages < 10_000; pages++) {
      const page = staleAnswer.parse(await this.read('releases:stale', { paginationOpts: { numItems: RELEASE_LIMITS.rewrapBatch, cursor } }));
      if (page.keyGeneration !== keyGeneration || page.rotationNeeded) throw new ReleaseError('CONFLICT', 'The library key changed meanwhile. Try again.');
      const entries = [];
      for (const raw of page.releases) {
        const checked = verifyRelease(this.options.trust(), raw, { library: (raw as ServedRelease).manifest.library });
        const contentKey = checked.ok ? this.openContentKey(checked.release) : null;
        if (!checked.ok || !contentKey) { unreadable++; continue; }
        const m = checked.release.manifest, scope = { accountId: device.accountId, library: m.library, itemKey: m.itemKey, releaseId: m.releaseId, keyGeneration };
        const wrapped = encryptPayload(current.key, fromBase64Url(contentKey), releaseAad('content-key', scope));
        entries.push({ releaseId: m.releaseId, wrapped, signature: signRelease(device.signing, 'release.key', keyStatement(m, keyGeneration, wrapped, device.deviceId)) });
      }
      if (entries.length) { await this.mutate('releases:rewrap', { keyGeneration, entries }); rewrapped += entries.length; }
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    return { rewrapped, unreadable };
  }

  /**
   * One release by ID, verified (for this library and item) with its revision record opened where a key allows, without its
   * parts; null when the account holds no such release. For history and for finding a release a lost answer already published.
   */
  async published(target: { library: string; itemKey: string; releaseId: string }): Promise<VerifiedRelease | null> {
    const served = await this.read('releases:release', { releaseId: target.releaseId });
    if (served === null) return null;
    const checked = verifyRelease(this.options.trust(), served, target);
    if (!checked.ok) throw new ReleaseError('UNVERIFIED', `Kiln Cloud’s copy of that release couldn’t be verified (${checked.reason}).`);
    const contentKey = this.openContentKey(checked.release);
    return { ...checked.release, revision: contentKey ? this.openRevision(checked.release.manifest, contentKey) : null };
  }
  async usage(): Promise<ReleaseUsage> { return usageAnswer.parse(await this.read('releases:usage', {})); }
  /** The account's libraries holding releases (opaque IDs), most recently changed first. */
  async libraries() {
    const { accountId } = this.options.device();
    const recent = librariesAnswer.parse(await this.read('releases:libraries', {}));
    this.checkAccount(accountId);
    if (new Set(recent.map(row => row.library)).size !== recent.length) throw new ReleaseError('UNVERIFIED', 'Kiln Cloud returned a duplicate library.');
    if (recent.length < RELEASE_LIMITS.maxLibraries) return recent;
    // A full recent list may hide older libraries. Page by stable library ID, then restore display order.
    const all: typeof recent = [];
    let after: string | null = null;
    while (all.length <= RELEASE_LIMITS.maxReleases) {
      const page = librariesAnswer.parse(await this.read('releases:libraries', { after }));
      this.checkAccount(accountId);
      for (const row of page) {
        if (after && row.library <= after) throw new ReleaseError('UNVERIFIED', 'Kiln Cloud returned an invalid library list.');
        all.push(row);
        after = row.library;
      }
      if (all.length > RELEASE_LIMITS.maxReleases) break;
      if (page.length < RELEASE_LIMITS.maxLibraries) {
        const versions = new Map(all.map(row => [row.library, row.seq]));
        if (recent.some(row => versions.get(row.library) !== row.seq)) throw new ReleaseError('CONFLICT', 'The library list changed. Check again.');
        return all.sort((a, b) => b.updatedAt - a.updatedAt);
      }
    }
    throw new ReleaseError('UNVERIFIED', 'Kiln Cloud returned too many library pages.');
  }
  /** Count all heads, even withdrawn or unreadable ones. Only verified, opened records may name the library or a skill.
   * Read existing rollback marks without changing them. Once two titles are known, unremembered heads need only counting.
   * Export can reuse the verified heads it already has. No bundle transfers. */
  async librarySummary(listed: ListedLibrary, verified?: readonly VerifiedHead[]): Promise<LibrarySummary> {
    const { library: libraryId, seq, updatedAt } = listed, { accountId } = this.options.device();
    const memory = this.options.memory;
    const readOnly = memory && { get: (key: string) => memory.get(key), set: () => {} };
    const digest = verified ? null : createHash('sha256');
    const examples: string[] = [];
    let items = 0, library: string | null = null, rollback = false;
    const inspect = (head: VerifiedHead) => {
      if (head.rollback) rollback = true;
      if (rollback || examples.length >= 2 || !head.explained || (head.withdrawn && !head.withdrawalVerified)) return;
      for (const release of [head.tip, ...head.candidates]) {
        const r = release?.revision;
        if (!r || !revisionBound(r, { accountId, library: libraryId, itemKey: head.itemKey })) continue;
        library = r.library;
        const title = exampleTitle(r.title);
        if (title) { examples.push(title); break; }
      }
    };
    if (verified) {
      items = verified.length;
      for (const head of verified) inspect(head);
    } else {
      for await (const page of this.headPages(libraryId, seq)) {
        items += page.length;
        for (const served of page) {
          digest!.update(JSON.stringify([served.itemKey, served.seq, served.tip, served.withdrawn, served.candidates]));
          if (rollback) continue;
          if (examples.length >= 2) {
            const mark = memory?.get(headMemoryKey(libraryId, served.itemKey));
            if (!mark || matchesMark(served, mark)) continue;
          }
          const head = verifyHead(this.options.trust(), libraryId, served, readOnly);
          inspect(examples.length < 2 ? this.openHead(head) : head);
        }
      }
    }
    return { libraryId, library: rollback ? null : library, items, examples: rollback ? [] : [...new Set(examples)], seq, updatedAt, headDigest: digest?.digest('hex') ?? null };
  }
  /** Include libraries without an openable record for Export. They are never offered for joining. */
  async librarySummaries() {
    const { accountId } = this.options.device();
    const out: LibrarySummary[] = [];
    let items = 0;
    for (const listed of await this.libraries()) {
      const summary = await this.librarySummary(listed);
      this.checkAccount(accountId);
      items += summary.items;
      if (items > RELEASE_LIMITS.maxReleases) throw new ReleaseError('UNVERIFIED', 'Kiln Cloud returned too many skills.');
      out.push(summary);
    }
    return out;
  }
  /** Find only the account libraries this device can identify without knowing any ID in advance. */
  async discover() {
    return (await this.librarySummaries()).filter((row): row is LibrarySummary & { library: string } => row.library !== null);
  }
  /** Gives up an upload this device started and didn't publish (publish does it on failure). False when there was none to give up. */
  async abandon(uploadId: string): Promise<boolean> { return z.strictObject({ ok: z.boolean() }).parse(await this.mutate('releases:abandon', { uploadId })).ok; }

  // -------------------------------------------------------------------------------------------------------------------------

  /** Fills in revision records where this device holds a key, on the tip and candidates. */
  private openHead(head: VerifiedHead): VerifiedHead {
    const open = (release: VerifiedRelease | null) => {
      if (!release) return null;
      const contentKey = this.openContentKey(release);
      return { ...release, revision: contentKey ? this.openRevision(release.manifest, contentKey) : null };
    };
    const tip = open(head.tip);
    return { ...head, tip, current: head.current ? tip : null, candidates: head.candidates.map(c => open(c)!) };
  }
  /** The content key, from the newest accepted wrap this device can open and that matches the author's commitment. */
  private openContentKey(release: VerifiedRelease): string | null {
    const m = release.manifest;
    for (const wrap of release.keys) {
      const key = this.options.keys(wrap.keyGeneration);
      if (!key) continue;
      try {
        const contentKey = decryptPayload(key.key, wrap.wrapped, releaseAad('content-key', { accountId: m.accountId, library: m.library, itemKey: m.itemKey, releaseId: m.releaseId, keyGeneration: wrap.keyGeneration }));
        if (contentKey.length === 32 && contentKeyCheck(m.releaseId, contentKey) === m.keyCheck) return toBase64Url(contentKey);
      } catch { /* Not this generation's key, or tampered with: try the next. */ }
    }
    return null;
  }
  private openRevision(m: ReleaseManifest, contentKey: string): ReleaseRevision | null {
    try {
      const plain = decryptPayload(contentKey, m.revision, releaseAad('revision', m));
      const parsed = releaseRevisionSchema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain)));
      return parsed.success && revisionBound(parsed.data, m) ? parsed.data : null;
    } catch { return null; }
  }
  /** The server refuses a device more than `beginsPerMinute` uploads a minute (in fixed windows), so a long batch
   * waits for room rather than failing its remaining skills. The margin covers uploads begun by other clients of the device. */
  private async pace(guard?: () => void) {
    for (;;) {
      const now = Date.now();
      this.begun = this.begun.filter(at => now - at < 60_000);
      if (this.begun.length < RELEASE_LIMITS.beginsPerMinute - 5) { this.begun.push(now); return; }
      await new Promise(resolve => setTimeout(resolve, this.begun[0] + 60_000 - now + 100));
      guard?.();
    }
  }
  private async read(name: string, args: Record<string, unknown>) {
    try { return await this.options.transport.query(name, args); } catch (error) { throw asReleaseError(error); }
  }
  private async mutate(name: string, args: Record<string, unknown>) {
    try { return await this.options.transport.mutation(name, args); } catch (error) { throw asReleaseError(error); }
  }
  /** One part transfer, retried on network errors, 429 and 5xx with backoff. Kiln's refusals are thrown with their code. */
  private async transfer(request: ReleaseHttpRequest, guard?: () => void): Promise<Response> {
    const attempts = this.options.attempts ?? 4, base = this.options.retryMs ?? 500;
    for (let attempt = 1; ; attempt++) {
      let response: Response | null = null, failure: unknown = null;
      guard?.();
      try { response = await this.options.http(request); } catch (error) { failure = error; }
      if (response?.ok) return response;
      const body = response ? await response.json().catch(() => null) as { code?: unknown; message?: unknown } | null : null;
      const retry = !response ? !(failure instanceof ReleaseError) : response.status === 429 || response.status >= 500;
      if (!retry || attempt >= attempts) {
        if (failure instanceof ReleaseError) throw failure;
        if (!response) throw new ReleaseError('UNAVAILABLE', 'Kiln Cloud could not be reached. Try again.');
        throw new ReleaseError(typeof body?.code === 'string' ? body.code : 'UNAVAILABLE', typeof body?.message === 'string' ? body.message.slice(0, 300) : `Kiln Cloud answered ${response.status}.`);
      }
      await sleep(base * 2 ** (attempt - 1));
    }
  }
}

/** Any failure as a ReleaseError: Kiln's own codes kept, a parse failure as UNVERIFIED, anything else as UNAVAILABLE. */
export function asReleaseError(error: unknown): ReleaseError {
  if (error instanceof ReleaseError) return error;
  if (error instanceof z.ZodError) return new ReleaseError('UNVERIFIED', 'Kiln Cloud sent an unexpected answer.');
  const code = cloudErrorCode(error);
  return new ReleaseError(code ?? 'UNAVAILABLE', cloudErrorMessage(error));
}
