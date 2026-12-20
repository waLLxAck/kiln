/**
 * The desktop's cryptography for Kiln Cloud, run in the Electron main process only (packages/cloud/service.ts).
 *
 * - Device keys: an Ed25519 signing pair (proof of possession, admissions, envelopes) and an X25519 pair (receiving the library
 *   key), made by Node's crypto (OpenSSL) for each enrollment.
 * - Library key wrapping: HPKE (RFC 9180) base mode, DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-256-GCM, through @hpke/core;
 *   `info` binds account, recipient and generation (protocol/cloud.ts `envelopeInfo`).
 * - Payloads (device profile, inventory): AES-256-GCM with the 32-byte library key, a random 96-bit nonce and additional data
 *   naming what, whose and which generation (`payloadAad`). Encoded as base64url(nonce || ciphertext || tag).
 *
 * The protocol has not had an independent review yet; docs/KILN_CLOUD_PLAN.md requires one before real user content.
 */
import { createCipheriv, createDecipheriv, createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core';
import { envelopeDigest, envelopeInfo, fromBase64Url, statement, toBase64Url, type Purpose, type Statements } from '../protocol/cloud';

/** Raw key halves as base64url (32 bytes each). `d` is secret; `x` is the public key. */
export type KeyPair = { d: string; x: string };
export type DeviceSecrets = { signing: KeyPair; encryption: KeyPair };
export type Envelope = { enc: string; ciphertext: string };

const jwkPair = (type: 'ed25519' | 'x25519'): KeyPair => {
  const { privateKey } = generateKeyPairSync(type as 'ed25519');
  const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string };
  return { d: jwk.d, x: jwk.x };
};
export function createDeviceSecrets(): DeviceSecrets { return { signing: jwkPair('ed25519'), encryption: jwkPair('x25519') }; }

export function signStatement<P extends Purpose>(signing: KeyPair, purpose: P, payload: Statements[P]): string {
  const key = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: signing.d, x: signing.x }, format: 'jwk' });
  return toBase64Url(new Uint8Array(sign(null, statement(purpose, payload), key)));
}

const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
export function newLibraryKey(): string { return toBase64Url(new Uint8Array(randomBytes(32))); }

/** Seals a 32-byte key to one device's X25519 public key. `info` names what it is for; opening it needs exactly the same. */
export async function sealFor(encryptionKey: string, key: string, info: Uint8Array): Promise<Envelope> {
  const recipientPublicKey = await suite.kem.deserializePublicKey(fromBase64Url(encryptionKey));
  const sealed = await suite.seal({ recipientPublicKey, info }, fromBase64Url(key));
  return { enc: toBase64Url(new Uint8Array(sealed.enc)), ciphertext: toBase64Url(new Uint8Array(sealed.ct)) };
}
export async function openFrom(encryption: KeyPair, envelope: Envelope, info: Uint8Array): Promise<string> {
  const recipientKey = await suite.kem.deserializePrivateKey(fromBase64Url(encryption.d));
  const plain = new Uint8Array(await suite.open({ recipientKey, enc: fromBase64Url(envelope.enc), info }, fromBase64Url(envelope.ciphertext)));
  if (plain.length !== 32) throw new Error('The sealed key has the wrong length.');
  return toBase64Url(plain);
}
/** Wraps the 32-byte library key for one device's X25519 public key. */
export const wrapLibraryKey = (libraryKey: string, recipient: { accountId: string; deviceId: string; encryptionKey: string; keyGeneration: number }): Promise<Envelope> =>
  sealFor(recipient.encryptionKey, libraryKey, envelopeInfo(recipient.accountId, recipient.deviceId, recipient.keyGeneration));
export const unwrapLibraryKey = (envelope: Envelope, encryption: KeyPair, context: { accountId: string; deviceId: string; keyGeneration: number }): Promise<string> =>
  openFrom(encryption, envelope, envelopeInfo(context.accountId, context.deviceId, context.keyGeneration));
/** The signed form of an envelope for `library.key`. */
export function signEnvelope(signing: KeyPair, envelope: Envelope, fields: { accountId: string; deviceId: string; encryptionKey: string; keyGeneration: number; by: string }) {
  return signStatement(signing, 'library.key', { ...fields, envelope: envelopeDigest(envelope) });
}

export function encryptPayload(libraryKey: string, plaintext: Uint8Array, aad: Uint8Array): string {
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', fromBase64Url(libraryKey), nonce);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return toBase64Url(new Uint8Array(Buffer.concat([nonce, body, cipher.getAuthTag()])));
}
export function decryptPayload(libraryKey: string, encoded: string, aad: Uint8Array): Uint8Array {
  const bytes = Buffer.from(fromBase64Url(encoded));
  if (bytes.length < 12 + 16) throw new Error('The encrypted payload is too short.');
  const decipher = createDecipheriv('aes-256-gcm', fromBase64Url(libraryKey), bytes.subarray(0, 12));
  decipher.setAAD(aad); decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  return new Uint8Array(Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]));
}
