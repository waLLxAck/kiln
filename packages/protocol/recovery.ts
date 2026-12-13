/**
 * Kiln Cloud recovery and key continuity, protocol version 1 (docs/KILN_CLOUD_RECOVERY.md): the parts the Convex functions
 * (convex/recovery.ts, convex/devices.ts) and the desktop (packages/cloud/recovery.ts, packages/cloud/continuity.ts) must agree
 * on byte for byte. Like ./cloud.ts it uses no Node or browser-only API, and nothing here is secret: the server only verifies.
 *
 * Signatures reuse ./cloud.ts's statement format (`kiln-cloud/1\n<purpose>\n<canonical JSON>`) with purposes of their own, so a
 * signature made for one purpose (here, in ./cloud.ts or in ./releases.ts) is never accepted for another.
 *
 * Two kinds of signer appear:
 * - a device's own Ed25519 key, for what a device states (it made a recovery key, it sealed a recovery envelope, it wrote a key
 *   history record, it starts a new library);
 * - the recovery key's Ed25519 key, derived from the person's offline recovery secret, which only exists in memory while the
 *   person makes the recovery key or recovers with it (the root statement, and the two recovery proofs).
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { CLOUD_PROTOCOL, canonical, fromBase64Url, isBase64UrlOf, sha256Hex, utf8, type CanonicalValue } from './cloud';

export const RECOVERY_LIMITS = {
  /** How long a person's permission (from the account site, after a recent verification) to recover or start over lasts. */
  grantTtlMs: 10 * 60_000,
  /** Permissions one account may give per hour. */
  grantsPerHour: 10,
  /** One key history record's ciphertext (base64url characters). */
  historyChars: 400_000,
  /** Older library keys one record carries, newest first; older ones are dropped. */
  historyKeys: 1000,
  /** Signers one record lists (the devices that ever held the key, removed ones with the last generation they may have held). */
  historySigners: 400,
  /** Records answered per read. */
  historyPerRead: 3,
  /** A recovery file is a short text file. */
  fileChars: 16_384,
  /** Devices of an account (including removed ones) listed to a recovering device, for signers added after the last record. */
  devicesPerRead: 1000,
} as const;

/** What each recovery signature is for. A signature over one purpose is never accepted for another. */
export type RecoveryPurpose = 'recovery.root' | 'recovery.key' | 'recovery.envelope' | 'recovery.open' | 'recovery.finish' | 'library.reset' | 'library.history';
type RecoveryFields = { accountId: string; deployment: string; recoveryId: string };
type DeviceFields = { deviceId: string; signingKey: string; encryptionKey: string };
/** A person's permission from the account site: its ID and the server's random nonce, so a proof can be made once for one permission. */
type GrantFields = { grant: string; nonce: string };
export type RecoveryStatements = {
  /**
   * Signed with the recovery key itself when it is made: it belongs to this account on this deployment, has exactly these public
   * keys, and was made by device `by` (with signing key `bySigningKey`) while `keyGeneration` was current. `keyCommit` commits to
   * that generation's library key (`keyCommitment`), so a recovering device can tell the real library key from one the server
   * made up and sealed to the (public) recovery key.
   */
  'recovery.root': RecoveryFields & { signingKey: string; encryptionKey: string; keyGeneration: number; keyCommit: string; by: string; bySigningKey: string };
  /** Signed by the device that made the recovery key, so other devices seal library keys only to this exact recovery key. */
  'recovery.key': RecoveryFields & { signingKey: string; encryptionKey: string; keyGeneration: number; by: string };
  /** Signed by the device that sealed a library key to the recovery key (`envelope`: ./cloud.ts `envelopeDigest`). */
  'recovery.envelope': { accountId: string; recoveryId: string; keyGeneration: number; envelope: string; by: string };
  /** Signed with the recovery key by a new device: it may read the recovery copy, for this permission, at the current generation. */
  'recovery.open': RecoveryFields & DeviceFields & GrantFields & { keyGeneration: number };
  /**
   * Signed with the recovery key by the recovering device: exactly these records make it the library's new key holder, at
   * `keyGeneration` (the next one), for this permission.
   */
  'recovery.finish': RecoveryFields & DeviceFields & GrantFields & { keyGeneration: number; envelope: string; history: string; recoveryEnvelope: string };
  /** Signed by a new device's own key: it starts a new library at `keyGeneration`, for a permission to start over. */
  'library.reset': { accountId: string } & DeviceFields & GrantFields & { keyGeneration: number; envelope: string; history: string };
  /** Signed by the device that wrote a key history record (`digest`: `historyDigest`), naming the record it continues (`previous`). */
  'library.history': { accountId: string; keyGeneration: number; digest: string; previous: string | null; by: string };
};
export const recoveryStatement = <P extends RecoveryPurpose>(purpose: P, payload: RecoveryStatements[P]) =>
  utf8(`kiln-cloud/${CLOUD_PROTOCOL}\n${purpose}\n${canonical(payload as unknown as CanonicalValue)}`);
/** Strict RFC 8032 verification. Any malformed input is simply not a valid signature. */
export function verifyRecoveryStatement<P extends RecoveryPurpose>(signingKey: string, purpose: P, payload: RecoveryStatements[P], signature: string): boolean {
  try {
    if (!isBase64UrlOf(signingKey, 32) || !isBase64UrlOf(signature, 64)) return false;
    return ed25519.verify(fromBase64Url(signature), recoveryStatement(purpose, payload), fromBase64Url(signingKey), { zip215: false });
  } catch { return false; }
}

// ---------------------------------------------------------------------------------------------------------------------------
// Names and contexts

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function base32(bytes: Uint8Array, chars: number) {
  let bits = 0, value = 0, out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5 && out.length < chars) { out += CROCKFORD[(value >>> (bits - 5)) & 31]; bits -= 5; }
    value &= 0xff;
    if (out.length >= chars) break;
  }
  return out;
}
/**
 * The recovery key's ID, shown in the file, on the desktop and on the account site: 80 bits of its public keys as four groups of
 * four, like a device fingerprint but under a label of its own, so the two can never be mistaken for each other.
 */
export function recoveryFingerprint(signingKey: string, encryptionKey: string) {
  const bytes = new Uint8Array([...utf8('kiln-recovery-key/1'), ...fromBase64Url(signingKey), ...fromBase64Url(encryptionKey)]);
  return base32(sha256(bytes), 16).match(/.{4}/g)!.join('-');
}
export const isRecoveryId = (text: unknown): text is string => typeof text === 'string' && /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/.test(text);
/** A deployment as a short name (packages/cloud/vault.ts `deploymentKey`): 16 hex characters. */
export const isDeployment = (text: unknown): text is string => typeof text === 'string' && /^[a-f0-9]{16}$/.test(text);

/** HPKE `info` for a library key sealed to the recovery key: account, deployment, recovery key and generation. */
export const recoveryEnvelopeInfo = (fields: { accountId: string; deployment: string; recoveryId: string; keyGeneration: number }) =>
  utf8(`kiln-cloud/${CLOUD_PROTOCOL} recovery-envelope ${canonical({ accountId: fields.accountId, deployment: fields.deployment, recoveryId: fields.recoveryId, keyGeneration: fields.keyGeneration })}`);
/**
 * A commitment to one generation's library key, signed in the recovery root. SHA-256 over a label, the context and the key; the
 * key is 256 random bits, so the commitment reveals nothing about it.
 */
export const keyCommitment = (fields: { accountId: string; deployment: string; keyGeneration: number; key: string }) =>
  sha256Hex(`kiln-cloud/${CLOUD_PROTOCOL} recovery-key-commit\n${canonical({ accountId: fields.accountId, deployment: fields.deployment, keyGeneration: fields.keyGeneration, key: fields.key })}`);
/** Additional data for a key history record, encrypted under the generation it belongs to and written by device `by`. */
export const historyAad = (fields: { accountId: string; keyGeneration: number; by: string }) =>
  utf8(`kiln-cloud/${CLOUD_PROTOCOL} key-history ${canonical({ accountId: fields.accountId, keyGeneration: fields.keyGeneration, by: fields.by })}`);
/** What a signature names for a key history record's ciphertext. */
export const historyDigest = (ciphertext: string) => sha256Hex(`kiln-cloud/${CLOUD_PROTOCOL} key-history\n${ciphertext}`);
export const isDigest = (text: unknown): text is string => typeof text === 'string' && /^[a-f0-9]{64}$/.test(text);
export const isHistoryCiphertext = (text: unknown): text is string => typeof text === 'string' && text.length >= 40 && text.length <= RECOVERY_LIMITS.historyChars && /^[A-Za-z0-9_-]+$/.test(text);
