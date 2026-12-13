/**
 * Kiln Cloud releases, protocol version 1: immutable, encrypted, signed copies of one approved skill revision
 * (docs/KILN_CLOUD_RELEASES.md). Like ./cloud.ts this is shared byte for byte by the Convex functions (convex/releases.ts) and
 * the desktop (packages/cloud/releases.ts), so it uses no Node or browser-only API.
 *
 * What the server can read about a release: the account, an opaque library ID and item key (digests, see `releaseLibraryId`
 * and `releaseItemKey`), a random release ID, the release it replaces, the key generation, sizes, digests of ciphertext, the
 * author's device ID and the time. Everything else is encrypted on the device:
 *
 * - The bundle (skill text, attachments, metadata) is sealed by the desktop under a fresh random 32-byte **content key**
 *   (packages/cloud/bundles.ts `sealBundle(bundle, contentKey, bundleContext(manifest))`), never under the library key itself.
 * - The manifest's `revision` field is the exact revision identity (library identity, item ID, Kiln's revision hash and hash
 *   version, rendered digest, name, title) encrypted under the same content key (`releaseAad('revision', ...)`).
 * - The content key is wrapped under the account's library key (`releaseAad('content-key', ...)`), once per key generation.
 *   Rotating the library key re-wraps 60 bytes per release instead of re-encrypting every bundle (`release.key`). Each signed
 *   wrap names the exact manifest it belongs to, so a re-wrap by a trusted device also vouches for the release.
 *
 * Signatures reuse ./cloud.ts's statement format (`kiln-cloud/1\n<purpose>\n<canonical JSON>`) with purposes of their own,
 * `release.*`, which ./cloud.ts must never reuse for anything else.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { CLOUD_LIMITS, CLOUD_PROTOCOL, canonical, fromBase64Url, isBase64UrlOf, sha256Hex, utf8, type CanonicalValue } from './cloud';

export const RELEASE_PROTOCOL = 1;
const MiB = 1024 * 1024;

export const RELEASE_LIMITS = {
  /**
   * Ciphertext travels and is stored in parts of this size (the last one shorter): each part is one file in Convex storage, one
   * authenticated HTTP request, and well inside an HTTP action's 20 MB request and response limits and its memory.
   */
  partBytes: 4 * MiB,
  /**
   * The largest sealed bundle. Kiln allows 2,000,000 characters of content and 25 MiB of attachments per item, kept as base64
   * (34,952,536 characters): with JSON and AEAD overhead the largest bundle stays under 42 MB, so 64 MiB leaves margin.
   */
  maxBytes: 64 * MiB,
  maxParts: 16,
  /** The encrypted revision record in a manifest (base64url). */
  revisionChars: 2_048,
  /** Storage allowance per account unless the deployment sets `KILN_RELEASE_QUOTA_BYTES`. Published and reserved bytes count. */
  accountBytes: 2 * 1024 * MiB,
  /** Releases (live, superseded and being deleted) one account may hold. */
  maxReleases: 20_000,
  /** Uploads in progress per account; each holds a reservation until it is published, abandoned or expires. */
  maxOpenUploads: 8,
  /** An upload must be published within this long; afterwards the sweep deletes its parts and frees the reservation. */
  uploadTtlMs: 2 * 60 * 60_000,
  /** Concurrent publications waiting for an explicit choice, per item. Beyond that a publication is refused until one is resolved. */
  maxCandidates: 8,
  /** Superseded releases kept per item (newest first) for comparison and rollback on other machines; older ones are deleted. */
  keepSuperseded: 3,
  /** Libraries per page of `releases:libraries`. */
  maxLibraries: 100,
  /** Heads per page of `releases:heads`. */
  pageSize: 50,
  maxPageSize: 100,
  beginsPerMinute: 60,
  partWritesPerMinute: 240,
  partReadsPerMinute: 1_200,
  /** Wrapped content keys sent per `releases:rewrap` call. */
  rewrapBatch: 50,
  /** Generations of wrapped content keys kept per release, like the library key envelopes (CLOUD_LIMITS.keptKeyGenerations). */
  keptKeyGenerations: CLOUD_LIMITS.keptKeyGenerations,
} as const;

/** The content type every release part is stored with, so the orphan sweep never touches anyone else's files. */
export const RELEASE_PART_TYPE = 'application/vnd.kiln.release-part';
/** AES-256-GCM over a 32-byte content key: 12-byte nonce, 32 bytes, 16-byte tag. */
export const WRAPPED_KEY_BYTES = 60;

// ---------------------------------------------------------------------------------------------------------------------------
// Identifiers

const HEX32 = /^[a-f0-9]{32}$/, HEX64 = /^[a-f0-9]{64}$/, B64TEXT = /^[A-Za-z0-9_-]+$/;
/** A release ID: 128 random bits as lowercase hex, chosen by the publishing device before it seals the bundle. */
export const isReleaseId = (value: unknown): value is string => typeof value === 'string' && HEX32.test(value);
/** A digest: 64 lowercase hex characters. */
export const isHex64 = (value: unknown): value is string => typeof value === 'string' && HEX64.test(value);
/**
 * A library ID or item key as the server sees it: 32 or 64 lowercase hex characters, chosen by the desktop. `releaseLibraryId`
 * and `releaseItemKey` make 64, bound to the account; packages/cloud/bundles.ts `bundleItemKey` makes 32. One library uses one.
 */
export const isOpaqueKey = (value: unknown): value is string => typeof value === 'string' && (HEX32.test(value) || HEX64.test(value));
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isGeneration = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/**
 * The opaque library ID the server sees for one of the account's libraries. `library` is what the desktop calls the library's
 * identity (the digest of its repository ID). Bound to the account, so the same library in two accounts has unrelated IDs.
 */
export const releaseLibraryId = (accountId: string, library: string) => sha256Hex(`kiln-cloud/${CLOUD_PROTOCOL} release-library\n${canonical({ accountId, library })}`);
/**
 * The opaque, stable key the server sees for one library item (`item`: its stable UUID). It never changes with the library key,
 * so heads survive rotation. Item UUIDs are random, so the digest cannot be inverted; an item whose UUID is public (a library
 * published on GitHub) can be recognised by someone who hashes that UUID with this account's ID (docs/KILN_CLOUD_RELEASES.md).
 */
export const releaseItemKey = (accountId: string, library: string, item: string) => sha256Hex(`kiln-cloud/${CLOUD_PROTOCOL} release-item\n${canonical({ accountId, library, item })}`);

// ---------------------------------------------------------------------------------------------------------------------------
// Ciphertext layout

/** The byte length of each part of a ciphertext of `size` bytes, or null when the size is out of range. */
export function partSizes(size: number): number[] | null {
  if (!Number.isSafeInteger(size) || size < 1 || size > RELEASE_LIMITS.maxBytes) return null;
  const count = Math.ceil(size / RELEASE_LIMITS.partBytes);
  return Array.from({ length: count }, (_, i) => i < count - 1 ? RELEASE_LIMITS.partBytes : size - RELEASE_LIMITS.partBytes * (count - 1));
}
/**
 * The ciphertext digest a manifest signs: SHA-256 over the size, the part size and each part's SHA-256. Convex computes every
 * stored file's SHA-256 itself, so the server checks this digest before publishing without reading the bytes again, and a
 * receiver checks each part as it arrives.
 */
export function ciphertextDigest(size: number, parts: readonly string[]): string {
  return sha256Hex(`kiln-cloud/${CLOUD_PROTOCOL} release-ciphertext\n${canonical({ size, partBytes: RELEASE_LIMITS.partBytes, parts: [...parts] })}`);
}
/** Why a declared layout (size, part digests, overall digest) is invalid, or null when it is consistent. */
export function layoutProblem(size: number, parts: readonly string[], digest: string): string | null {
  const sizes = partSizes(size);
  if (!sizes) return `A release holds 1 byte to ${RELEASE_LIMITS.maxBytes} bytes.`;
  if (!Array.isArray(parts) || parts.length !== sizes.length || !parts.every(isHex64)) return 'The release parts don’t match its size.';
  if (!isHex64(digest) || ciphertextDigest(size, parts) !== digest) return 'The release digest doesn’t match its parts.';
  return null;
}
/** A storage file's SHA-256 as Convex reports it (`_storage.sha256`, base64), as lowercase hex; null if it isn't 32 bytes. */
export function storageShaHex(value: string): string | null {
  if (HEX64.test(value)) return value;
  try {
    const bytes = fromBase64Url(value.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
    return bytes.length === 32 ? Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('') : null;
  } catch { return null; }
}

// ---------------------------------------------------------------------------------------------------------------------------
// The signed manifest

/**
 * What the author signs (`release.manifest`) and the server stores unchanged. `prior`, `priorSeq` and `priorWithdrawn` are the
 * item's head exactly as the author saw it when the person chose to publish: its tip (null for a first publication), its change
 * sequence (0 when the item had no head) and whether that tip was withdrawn. They stand for the last common version, used for
 * conflict detection instead of any clock: the server makes the release current only when the head is still exactly that state
 * (nothing changed since, nothing waits for a choice), and keeps it as a candidate otherwise. A publication prepared before a
 * withdrawal therefore can't undo it; replacing a withdrawn release takes a publication made after seeing the withdrawal
 * (`priorWithdrawn: true`). `createdAt` is the author's clock, for display only.
 */
export type ReleaseManifest = {
  protocol: number;
  accountId: string;
  library: string;
  itemKey: string;
  releaseId: string;
  prior: string | null;
  /** The head's change sequence the author saw (`seq`; 0 when the item had no head yet). */
  priorSeq: number;
  /** Whether the tip the author saw (`prior`) was withdrawn. */
  priorWithdrawn: boolean;
  /** The library key generation the content key was first wrapped under; also part of the bundle's and revision's AAD. */
  keyGeneration: number;
  /** Commits to the content key (`contentKeyCheck`), so a key re-wrapped by another device must be the author's. */
  keyCheck: string;
  /** The exact revision identity and display fields, encrypted under the content key (base64url). */
  revision: string;
  size: number;
  parts: string[];
  digest: string;
  author: string;
  createdAt: number;
};
const DEVICE_ID = /^[a-z0-9]{10,64}$/;
/** Why a manifest is malformed on its own, or null. Matching it to an upload, an account and an author is the caller's job. */
export function manifestProblem(manifest: ReleaseManifest): string | null {
  const m = manifest;
  if (m.protocol !== RELEASE_PROTOCOL) return 'This release was made by a newer version of Kiln.';
  if (typeof m.accountId !== 'string' || !DEVICE_ID.test(m.accountId) || typeof m.author !== 'string' || !DEVICE_ID.test(m.author)) return 'The release names an invalid account or author.';
  if (!isOpaqueKey(m.library) || !isOpaqueKey(m.itemKey) || !isReleaseId(m.releaseId)) return 'The release names an invalid library, item or release.';
  if (m.prior !== null && (!isReleaseId(m.prior) || m.prior === m.releaseId)) return 'The release names an invalid prior release.';
  if (!Number.isSafeInteger(m.priorSeq) || m.priorSeq < 0 || typeof m.priorWithdrawn !== 'boolean' || (m.prior === null && m.priorWithdrawn) || (m.priorSeq === 0 && m.prior !== null)) return 'The release names an invalid prior state.';
  if (!isGeneration(m.keyGeneration) || !isHex64(m.keyCheck) || !isTime(m.createdAt)) return 'The release has an invalid key generation, key check or time.';
  if (typeof m.revision !== 'string' || !B64TEXT.test(m.revision) || m.revision.length > RELEASE_LIMITS.revisionChars) return 'The release’s revision record is malformed.';
  return layoutProblem(m.size, m.parts, m.digest);
}
/** The fields a sealed bundle and the encrypted revision record are bound to (the `context` of `sealBundle`). */
export const bundleContext = (manifest: Pick<ReleaseManifest, 'accountId' | 'itemKey' | 'releaseId' | 'keyGeneration'>) => ({ accountId: manifest.accountId, itemKey: manifest.itemKey, releaseId: manifest.releaseId, keyGeneration: manifest.keyGeneration });

/** Additional data for what is encrypted for a release: its revision record (content key) or its content key (library key). */
export const releaseAad = (kind: 'revision' | 'content-key', fields: { accountId: string; library: string; itemKey: string; releaseId: string; keyGeneration: number }) =>
  utf8(`kiln-cloud/${CLOUD_PROTOCOL} release-${kind} ${canonical({ accountId: fields.accountId, library: fields.library, itemKey: fields.itemKey, releaseId: fields.releaseId, keyGeneration: fields.keyGeneration })}`);
/** The commitment to a release's 32-byte random content key. */
export function contentKeyCheck(releaseId: string, contentKey: Uint8Array) {
  const prefix = utf8(`kiln-cloud/${CLOUD_PROTOCOL} release-key-check\n${releaseId}\n`);
  const bytes = new Uint8Array(prefix.length + contentKey.length);
  bytes.set(prefix); bytes.set(contentKey, prefix.length);
  return sha256Hex(bytes);
}
/** The digest a `release.key` statement names for a wrapped content key, so the wrap cannot be swapped under the signature. */
export const wrapDigest = (wrapped: string) => sha256Hex(`kiln-cloud/${CLOUD_PROTOCOL} release-key\n${wrapped}`);
export const isWrappedKey = (value: unknown): value is string => isBase64UrlOf(value, WRAPPED_KEY_BYTES);

// ---------------------------------------------------------------------------------------------------------------------------
// Signed statements

export type ReleaseStatements = {
  /** The author publishes exactly this release. */
  'release.manifest': ReleaseManifest;
  /**
   * A trusted device wraps a release's content key under one library key generation (at publication, or when re-wrapping), for
   * exactly this signed manifest (`manifest`: `manifestDigest`). A wrap by a device another device accepts therefore also vouches
   * for the manifest, so a release stays verifiable after its author is removed, on devices that never knew the author.
   */
  'release.key': { accountId: string; library: string; itemKey: string; releaseId: string; keyGeneration: number; keyCheck: string; manifest: string; wrapped: string; by: string };
  /** A trusted device withdraws the current release of an item, as it saw the item at `seq`. */
  'release.withdraw': { accountId: string; library: string; itemKey: string; releaseId: string; seq: number; keyGeneration: number; by: string };
  /** A trusted device chooses which release is current among the tip and waiting candidates, as it saw the item at `seq`. */
  'release.resolve': { accountId: string; library: string; itemKey: string; seq: number; choose: string; dismiss: string[]; keyGeneration: number; by: string };
};
export type ReleasePurpose = keyof ReleaseStatements;
export const releaseStatement = <P extends ReleasePurpose>(purpose: P, payload: ReleaseStatements[P]) =>
  utf8(`kiln-cloud/${CLOUD_PROTOCOL}\n${purpose}\n${canonical(payload as unknown as CanonicalValue)}`);
/** The digest of a manifest's signed statement, which every `release.key` names. */
export const manifestDigest = (m: ReleaseManifest) => sha256Hex(releaseStatement('release.manifest', m));
/** The `release.key` statement for a wrap of `m`'s content key under `keyGeneration`, made by device `by`. */
export const keyStatement = (m: ReleaseManifest, keyGeneration: number, wrapped: string, by: string): ReleaseStatements['release.key'] => ({
  accountId: m.accountId, library: m.library, itemKey: m.itemKey, releaseId: m.releaseId, keyGeneration, keyCheck: m.keyCheck, manifest: manifestDigest(m), wrapped: wrapDigest(wrapped), by,
});
/** Strict RFC 8032 verification, like ./cloud.ts `verifyStatement`. Any malformed input is simply not a valid signature. */
export function verifyReleaseStatement<P extends ReleasePurpose>(signingKey: string, purpose: P, payload: ReleaseStatements[P], signature: string): boolean {
  try {
    if (!isBase64UrlOf(signingKey, 32) || !isBase64UrlOf(signature, 64)) return false;
    return ed25519.verify(fromBase64Url(signature), releaseStatement(purpose, payload), fromBase64Url(signingKey), { zip215: false });
  } catch { return false; }
}
