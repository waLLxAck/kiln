/**
 * One opaque, replaceable map per account library. The only clear identifiers identify its account,
 * release library (a digest) and signers. Skill IDs, targets, revisions and choices stay inside the seal.
 * A write commits to its predecessor, ciphertext and random content key. Renewing a library key changes
 * only the separately signed wrap, never the map version or the statement the next writer must name.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { CLOUD_LIMITS, CLOUD_PROTOCOL, canonical, fromBase64Url, isBase64UrlOf, sha256Hex, utf8 } from './cloud';

export const DISTRIBUTION_PROTOCOL = 1;
export const DISTRIBUTION_LIMITS = {
  skills: 2048,
  /** Allow historical machine IDs as well as the live fleet. */
  devices: 64,
  /** Base64url including the AES-GCM nonce and tag. Keep a whole record well below one MiB. */
  sealedChars: 640 * 1024,
  libraries: 16,
  writesPerMinute: 60,
  keptKeyGenerations: CLOUD_LIMITS.keptKeyGenerations,
} as const;

export type DistributionWrite = {
  protocol: number;
  accountId: string;
  libraryId: string;
  /** First generation after a fresh start, or 1 before any reset. */
  libraryFrom: number;
  keyGeneration: number;
  by: string;
  /** Server access epoch when the base was read. A pause or lapse invalidates outstanding writes. */
  uploadsSince: number;
  version: number;
  /** Digest of version - 1. Null only for version 1. */
  previous: string | null;
  value: string;
  keyCheck: string;
};

const digest = /^[0-9a-f]{64}$/, id = /^[a-z0-9]{10,64}$/;
const natural = (n: number) => Number.isSafeInteger(n) && n >= 0;
export function validDistributionWrite(w: DistributionWrite) {
  return w.protocol === DISTRIBUTION_PROTOCOL && id.test(w.accountId) && id.test(w.by) && digest.test(w.libraryId)
    && natural(w.libraryFrom) && w.libraryFrom >= 1 && natural(w.keyGeneration) && w.keyGeneration >= w.libraryFrom
    && natural(w.uploadsSince) && natural(w.version) && w.version > 0 && w.version < Number.MAX_SAFE_INTEGER
    && (w.version === 1 ? w.previous === null : w.previous !== null && digest.test(w.previous))
    && digest.test(w.value) && digest.test(w.keyCheck);
}

const prefix = `kiln-cloud/${CLOUD_PROTOCOL}`;
export const distributionDigest = (sealed: string) => sha256Hex(`${prefix} distribution-value\n${sealed}`);
export function validDistributionSeal(sealed: string, value: string) {
  // At least the nonce, an empty object and the tag.
  return sealed.length >= 40 && sealed.length <= DISTRIBUTION_LIMITS.sealedChars && sealed.length % 4 !== 1
    && /^[A-Za-z0-9_-]+$/.test(sealed) && distributionDigest(sealed) === value;
}

type Scope = Omit<DistributionWrite, 'value' | 'keyCheck'>;
export function distributionAad({ protocol, accountId, libraryId, libraryFrom, keyGeneration, by, uploadsSince, version, previous }: Scope) {
  return utf8(`${prefix} distribution-value ${canonical({ protocol, accountId, libraryId, libraryFrom, keyGeneration, by, uploadsSince, version, previous })}`);
}
export function distributionKeyCheck(scope: Scope, key: Uint8Array) {
  const aad = distributionAad(scope), data = new Uint8Array(aad.length + key.length);
  data.set(aad); data.set(key, aad.length);
  return sha256Hex(data);
}

export const distributionStatement = (write: DistributionWrite) => utf8(`${prefix}\ndistribution.write\n${canonical(write)}`);
export const distributionHead = (write: DistributionWrite) => sha256Hex(distributionStatement(write));
export const distributionKeyAad = (write: DistributionWrite, keyGeneration: number, by: string) =>
  utf8(`${prefix} distribution-key ${canonical({ head: distributionHead(write), keyGeneration, by })}`);
export const distributionKeyStatement = (write: DistributionWrite, keyGeneration: number, by: string, wrapped: string) =>
  utf8(`${prefix}\ndistribution.key\n${canonical({ head: distributionHead(write), keyGeneration, by, wrapped })}`);

export function verifyDistribution(signingKey: string, statement: Uint8Array, signature: string) {
  try {
    return isBase64UrlOf(signingKey, 32) && isBase64UrlOf(signature, 64)
      && ed25519.verify(fromBase64Url(signature), statement, fromBase64Url(signingKey), { zip215: false });
  } catch { return false; }
}
