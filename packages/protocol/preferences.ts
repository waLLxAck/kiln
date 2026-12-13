/**
 * Kiln Cloud synced preferences, protocol version 1 (docs/KILN_CLOUD_PREFERENCES.md). Like ./cloud.ts and ./releases.ts this is
 * shared byte for byte by the Convex functions (convex/preferences.ts) and the desktop (packages/cloud/preferences.ts), so it uses
 * no Node or browser-only API.
 *
 * Exactly two fields can ever be synced: `theme` and `distillOff`. Each is one record per account and library, replaced by a
 * newer version only when the writer names the version it replaces (`prior`): a compare-and-swap, so two machines that change the
 * same field concurrently never overwrite each other. The loser is told, keeps its own value and shows both until the person
 * chooses. A deletion is a signed record too (a tombstone), so a removed value can't come back without a new explicit choice.
 *
 * What the server can read about a record: the account, which of the two fields it is, the library epoch, its version and the one
 * it replaced, whether it is a value or a deletion, the key generation, digests, the writing device and times. The value itself
 * is sealed on the device under a fresh random 32-byte content key (AES-256-GCM, additional data `preferenceAad('value', ...)`),
 * and the content key is wrapped under the account's library key (`preferenceAad('content-key', ...)`), once per key generation,
 * like a release's (./releases.ts). A key rotation re-wraps 60 bytes and never touches the sealed value or its signature.
 *
 * Signatures reuse ./cloud.ts's statement format (`kiln-cloud/1\n<purpose>\n<canonical JSON>`) with purposes of their own,
 * `preference.*`, which ./cloud.ts and ./releases.ts never use.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { CLOUD_LIMITS, CLOUD_PROTOCOL, canonical, fromBase64Url, isBase64UrlOf, sha256Hex, utf8, type CanonicalValue } from './cloud';

export const PREFERENCE_PROTOCOL = 1;
/** The only preferences that may ever be synced. Everything else in Settings stays on each machine. */
export const PREFERENCE_FIELDS = ['theme', 'distillOff'] as const;
export type PreferenceField = typeof PREFERENCE_FIELDS[number];
export const isPreferenceField = (value: unknown): value is PreferenceField => typeof value === 'string' && (PREFERENCE_FIELDS as readonly string[]).includes(value);

export const PREFERENCE_LIMITS = {
  /**
   * A sealed value as base64url: 12-byte nonce, the JSON of one value (a theme name, or up to five entry types: well under 200
   * bytes) and a 16-byte tag. Anything longer is refused.
   */
  sealedChars: 512,
  /** The smallest sealed value: nonce, `{}` and tag. */
  sealedMinBytes: 12 + 2 + 16,
  /** Writes (values and deletions) one device may make per minute. */
  writesPerMinute: 30,
  /** Generations of wrapped content keys kept per record, like releases and library key envelopes. */
  keptKeyGenerations: CLOUD_LIMITS.keptKeyGenerations,
} as const;
/** AES-256-GCM over a 32-byte content key: 12-byte nonce, 32 bytes, 16-byte tag. */
export const PREFERENCE_WRAPPED_KEY_BYTES = 60;

const HEX64 = /^[a-f0-9]{64}$/, B64TEXT = /^[A-Za-z0-9_-]+$/, DEVICE_ID = /^[a-z0-9]{10,64}$/;
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isGeneration = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
export const isHexDigest = (value: unknown): value is string => typeof value === 'string' && HEX64.test(value);

/** A sealed value as stored: base64url of at least a nonce, `{}` and a tag, and at most `sealedChars` characters. */
export function isSealedValue(value: unknown): value is string {
  if (typeof value !== 'string' || !B64TEXT.test(value) || value.length > PREFERENCE_LIMITS.sealedChars) return false;
  try { return fromBase64Url(value).length >= PREFERENCE_LIMITS.sealedMinBytes; } catch { return false; }
}
export const isPreferenceWrappedKey = (value: unknown): value is string => isBase64UrlOf(value, PREFERENCE_WRAPPED_KEY_BYTES);

// ---------------------------------------------------------------------------------------------------------------------------
// The signed record

/**
 * What a device signs (`preference.write`) and the server stores unchanged: one version of one field.
 *
 * - `libraryFrom`: the account library's epoch (the first key generation of the current library, convex `accounts.libraryFrom`,
 *   1 until a fresh start). A record of a library left behind by a fresh start never counts in the new one.
 * - `version` and `prior`: this record replaces exactly version `prior` (0 when the field had no record), and `version` is
 *   `prior + 1`. The server keeps the record only while the field is still at `prior`.
 * - `op`: `set` carries a sealed value; `delete` removes the value from Kiln Cloud and stays as a tombstone, so devices that
 *   sync the field stop syncing it instead of writing it back.
 * - `keyGeneration`: the library key generation the content key was first wrapped under (`set`), or the account's current
 *   generation when the deletion was made. It is never below `libraryFrom`.
 * - `keyCheck`: commits to the content key (`preferenceKeyCheck`), so a key re-wrapped later by another device must be this one.
 * - `value`: `valueDigest` of the sealed value. Null, like `keyCheck`, for a deletion.
 * - `createdAt` is the author's clock, for display only; nothing is decided by clocks.
 */
export type PreferenceWrite = {
  protocol: number;
  accountId: string;
  libraryFrom: number;
  field: PreferenceField;
  version: number;
  prior: number;
  op: 'set' | 'delete';
  keyGeneration: number;
  keyCheck: string | null;
  value: string | null;
  by: string;
  createdAt: number;
};

/** Why a record is malformed on its own, or null. Matching it to an account, a device and the stored version is the caller's job. */
export function writeProblem(write: PreferenceWrite): string | null {
  const w = write as Partial<PreferenceWrite> | null;
  if (!w || typeof w !== 'object') return 'The setting is malformed.';
  if (w.protocol !== PREFERENCE_PROTOCOL) return 'This setting was made by a newer version of Kiln.';
  if (typeof w.accountId !== 'string' || !DEVICE_ID.test(w.accountId) || typeof w.by !== 'string' || !DEVICE_ID.test(w.by)) return 'The setting names an invalid account or machine.';
  if (!isPreferenceField(w.field)) return 'Only the theme and distillation types can be synced.';
  if (!isGeneration(w.libraryFrom) || !isGeneration(w.keyGeneration) || w.keyGeneration < w.libraryFrom) return 'The setting names an invalid library or key generation.';
  if (!isGeneration(w.version) || w.version >= Number.MAX_SAFE_INTEGER || !isTime(w.prior) || w.prior !== w.version - 1) return 'The setting names an invalid version.';
  if (!isTime(w.createdAt)) return 'The setting has an invalid time.';
  if (w.op === 'set') return isHexDigest(w.keyCheck) && isHexDigest(w.value) ? null : 'The setting’s value or key check is malformed.';
  if (w.op === 'delete') return w.keyCheck === null && w.value === null ? null : 'A removal carries no value.';
  return 'The setting is neither a value nor a removal.';
}

/** The digest a record names for its sealed value, so the value can't be swapped under the signature. */
export const valueDigest = (sealed: string) => sha256Hex(`kiln-cloud/${CLOUD_PROTOCOL} preference-value\n${sealed}`);
/** The digest a `preference.key` statement names for a wrapped content key. */
export const preferenceWrapDigest = (wrapped: string) => sha256Hex(`kiln-cloud/${CLOUD_PROTOCOL} preference-key\n${wrapped}`);
/** The commitment to a record's 32-byte random content key, bound to the account, field and version it was made for. */
export function preferenceKeyCheck(fields: { accountId: string; field: PreferenceField; version: number }, contentKey: Uint8Array) {
  const prefix = utf8(`kiln-cloud/${CLOUD_PROTOCOL} preference-key-check\n${canonical({ accountId: fields.accountId, field: fields.field, version: fields.version })}\n`);
  const bytes = new Uint8Array(prefix.length + contentKey.length);
  bytes.set(prefix); bytes.set(contentKey, prefix.length);
  return sha256Hex(bytes);
}
/**
 * Additional data for what is encrypted for a record: its value (under the content key; `keyGeneration` is the record's own) or its
 * content key (under the library key; `keyGeneration` is the generation of that wrap). A ciphertext moved to another account,
 * library, field, version or generation doesn't open.
 */
export const preferenceAad = (kind: 'value' | 'content-key', fields: { accountId: string; libraryFrom: number; field: PreferenceField; version: number; keyGeneration: number }) =>
  utf8(`kiln-cloud/${CLOUD_PROTOCOL} preference-${kind} ${canonical({ accountId: fields.accountId, libraryFrom: fields.libraryFrom, field: fields.field, version: fields.version, keyGeneration: fields.keyGeneration })}`);

// ---------------------------------------------------------------------------------------------------------------------------
// Signed statements

export type PreferenceStatements = {
  /** A trusted device writes exactly this version of one field (a value or a removal). */
  'preference.write': PreferenceWrite;
  /**
   * A trusted device wraps a record's content key under one library key generation (when writing, or re-wrapping after a
   * rotation), for exactly this signed record (`write`: `writeDigest`). A wrap by a device another device accepts also vouches
   * for the record, so a value stays verifiable after its author was removed, on devices that never knew the author.
   */
  'preference.key': { accountId: string; libraryFrom: number; field: PreferenceField; version: number; keyGeneration: number; keyCheck: string; write: string; wrapped: string; by: string };
};
export type PreferencePurpose = keyof PreferenceStatements;
export const preferenceStatement = <P extends PreferencePurpose>(purpose: P, payload: PreferenceStatements[P]) =>
  utf8(`kiln-cloud/${CLOUD_PROTOCOL}\n${purpose}\n${canonical(payload as unknown as CanonicalValue)}`);
/** The digest of a record's signed statement, which every `preference.key` names. */
export const writeDigest = (write: PreferenceWrite) => sha256Hex(preferenceStatement('preference.write', write));
/** The `preference.key` statement for a wrap of `write`'s content key under `keyGeneration`, made by device `by`. */
export const preferenceKeyStatement = (write: PreferenceWrite, keyGeneration: number, wrapped: string, by: string): PreferenceStatements['preference.key'] => ({
  accountId: write.accountId, libraryFrom: write.libraryFrom, field: write.field, version: write.version, keyGeneration, keyCheck: write.keyCheck ?? '', write: writeDigest(write), wrapped: preferenceWrapDigest(wrapped), by,
});
/** Strict RFC 8032 verification, like ./cloud.ts `verifyStatement`. Any malformed input is simply not a valid signature. */
export function verifyPreferenceStatement<P extends PreferencePurpose>(signingKey: string, purpose: P, payload: PreferenceStatements[P], signature: string): boolean {
  try {
    if (!isBase64UrlOf(signingKey, 32) || !isBase64UrlOf(signature, 64)) return false;
    return ed25519.verify(fromBase64Url(signature), preferenceStatement(purpose, payload), fromBase64Url(signingKey), { zip215: false });
  } catch { return false; }
}
