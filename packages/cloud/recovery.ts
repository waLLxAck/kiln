/**
 * The recovery key and the key history, on the desktop (docs/KILN_CLOUD_RECOVERY.md). Main process only, like ./crypto.ts.
 *
 * - The recovery secret: 32 random bytes, the only secret in the person's recovery file. Two key pairs are derived from it with
 *   HKDF-SHA256 (RFC 5869): an Ed25519 pair (signs the root statement and the recovery proofs) and an X25519 pair (library keys
 *   are sealed to it with HPKE, like ./crypto.ts envelopes, under `recoveryEnvelopeInfo`). The secret and the private halves
 *   exist in memory only while the person makes the recovery key or recovers with it; they are never stored by Kiln, logged,
 *   sent anywhere or shown to the renderer.
 * - The file: text, so it survives copying and printing, with a checksum so a damaged or edited file is refused before anything
 *   is derived from it. It names the deployment and account it belongs to.
 * - Key history records: what a generation's key holders know about every older generation (its keys, the devices that held
 *   them), AES-256-GCM under that generation's key (./crypto.ts `encryptPayload`), so whoever holds the newest key can read
 *   every older one and nobody else can.
 */
import { hkdfSync, randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core';
import { z } from 'zod';
import { canonical, fromBase64Url, sha256Hex, toBase64Url, utf8 } from '../protocol/cloud';
import { RECOVERY_LIMITS, historyAad, historyDigest, isRecoveryId, recoveryEnvelopeInfo, recoveryFingerprint, recoveryStatement, type RecoveryPurpose, type RecoveryStatements } from '../protocol/recovery';
import { decryptPayload, encryptPayload, type Envelope, type KeyPair } from './crypto';
import type { Pin } from './trust';

const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
const SALT = utf8('kiln-cloud/1 recovery-key');

/** The key pairs derived from a recovery secret. `d` halves are secret. */
export type RecoveryKeys = { recoveryId: string; signing: KeyPair; encryption: KeyPair };
export type RecoveryPublic = { recoveryId: string; signingKey: string; encryptionKey: string };

export const newRecoverySecret = () => toBase64Url(new Uint8Array(randomBytes(32)));
/** Deterministic: the same secret always gives the same keys, on any machine. */
export async function recoveryKeys(secret: string): Promise<RecoveryKeys> {
  const ikm = fromBase64Url(secret);
  if (ikm.length !== 32) throw new Error('A recovery secret is 32 bytes.');
  const derive = (info: string) => new Uint8Array(hkdfSync('sha256', ikm, SALT, utf8(info), 32));
  const seed = derive('signing');
  const signing = { d: toBase64Url(seed), x: toBase64Url(ed25519.getPublicKey(seed)) };
  const pair = await suite.kem.deriveKeyPair(derive('encryption'));
  const encryption = { d: toBase64Url(new Uint8Array(await suite.kem.serializePrivateKey(pair.privateKey))), x: toBase64Url(new Uint8Array(await suite.kem.serializePublicKey(pair.publicKey))) };
  return { recoveryId: recoveryFingerprint(signing.x, encryption.x), signing, encryption };
}
export const publicOf = (keys: RecoveryKeys): RecoveryPublic => ({ recoveryId: keys.recoveryId, signingKey: keys.signing.x, encryptionKey: keys.encryption.x });

/** Signs a recovery statement: with a device's key (`recovery.key`, `recovery.envelope`, `library.*`) or the recovery key. */
export function signRecovery<P extends RecoveryPurpose>(signing: KeyPair, purpose: P, payload: RecoveryStatements[P]): string {
  return toBase64Url(ed25519.sign(recoveryStatement(purpose, payload), fromBase64Url(signing.d)));
}

type SealContext = { accountId: string; deployment: string; recoveryId: string; keyGeneration: number };
/** Seals a library key to the recovery key's public X25519 key. Anyone may seal; only the recovery secret opens. */
export async function sealToRecovery(libraryKey: string, recovery: RecoveryPublic, context: SealContext): Promise<Envelope> {
  const recipientPublicKey = await suite.kem.deserializePublicKey(fromBase64Url(recovery.encryptionKey));
  const sealed = await suite.seal({ recipientPublicKey, info: recoveryEnvelopeInfo(context) }, fromBase64Url(libraryKey));
  return { enc: toBase64Url(new Uint8Array(sealed.enc)), ciphertext: toBase64Url(new Uint8Array(sealed.ct)) };
}
export async function openFromRecovery(envelope: Envelope, keys: RecoveryKeys, context: SealContext): Promise<string> {
  const recipientKey = await suite.kem.deserializePrivateKey(fromBase64Url(keys.encryption.d));
  const plain = new Uint8Array(await suite.open({ recipientKey, enc: fromBase64Url(envelope.enc), info: recoveryEnvelopeInfo(context) }, fromBase64Url(envelope.ciphertext)));
  if (plain.length !== 32) throw new Error('The library key has the wrong length.');
  return toBase64Url(plain);
}

// ---------------------------------------------------------------------------------------------------------------------------
// The recovery file

const BEGIN = '-----BEGIN KILN CLOUD RECOVERY KEY-----', END = '-----END KILN CLOUD RECOVERY KEY-----';
const fileSchema = z.strictObject({
  kind: z.literal('kiln-cloud-recovery-key'), version: z.literal(1),
  server: z.string().url().max(500), accountId: z.string().min(1).max(64), accountHint: z.string().max(200),
  recoveryId: z.string().refine(isRecoveryId), secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/), createdAt: z.number().int().nonnegative(),
});
export type RecoveryFile = z.infer<typeof fileSchema>;
const check = (body: string) => sha256Hex(`kiln-recovery-file/1\n${body}`).slice(0, 16);

/**
 * The file's text. The person keeps it offline (a password manager, a USB key in a drawer, a printout): anyone with it and the
 * person's account sign-in can recover their library. `accountHint` (the masked email) and the recovery ID only help them
 * recognise which file is which.
 */
export function recoveryFileText(file: RecoveryFile) {
  const body = toBase64Url(utf8(canonical(fileSchema.parse(file)))), lines = body.match(/.{1,64}/g)!;
  return [
    'Kiln Cloud recovery key',
    '',
    `Account: ${file.accountHint}`,
    `Recovery key ID: ${file.recoveryId}`,
    `Made: ${new Date(file.createdAt).toISOString().slice(0, 10)}`,
    '',
    'Keep this file private and offline. With it and your account sign-in, a new machine can',
    'recover your Kiln Cloud library after every trusted machine is gone. Kiln never uploads it.',
    'Making a new recovery key in Kiln replaces this one.',
    '',
    BEGIN, ...lines, `Check: ${check(body)}`, END, '',
  ].join('\n');
}
export type ParsedRecoveryFile = { ok: true; file: RecoveryFile } | { ok: false; reason: string };
export function parseRecoveryFile(text: string): ParsedRecoveryFile {
  if (typeof text !== 'string' || text.length > RECOVERY_LIMITS.fileChars) return { ok: false, reason: 'That isn’t a Kiln Cloud recovery key file.' };
  const start = text.indexOf(BEGIN), end = text.indexOf(END);
  if (start < 0 || end < start) return { ok: false, reason: 'That isn’t a Kiln Cloud recovery key file.' };
  const lines = text.slice(start + BEGIN.length, end).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const sum = lines.at(-1)?.match(/^Check: ([a-f0-9]{16})$/)?.[1], body = lines.slice(0, -1).join('');
  if (!sum || !/^[A-Za-z0-9_-]+$/.test(body) || check(body) !== sum) return { ok: false, reason: 'This recovery key file is damaged or was edited. Use an unchanged copy.' };
  try {
    const file = fileSchema.parse(JSON.parse(new TextDecoder().decode(fromBase64Url(body))));
    return { ok: true, file };
  } catch { return { ok: false, reason: 'This recovery key file is from a newer version of Kiln, or damaged.' }; }
}

// ---------------------------------------------------------------------------------------------------------------------------
// Key history records

const key32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/**
 * A device that held this library's key: `until` is the newest generation it may have held (it was removed, or the library was
 * recovered without it), null while it still holds the current one. A device known only by its signing key (a removed one this
 * device remembered without its ID) has null `deviceId` and `encryptionKey`. Release verification accepts what it signed for
 * generations up to `until` (packages/cloud/releases.ts `signerAccepted`), never later ones.
 */
export const signerSchema = z.strictObject({ deviceId: z.string().min(1).max(64).nullable(), signingKey: key32, encryptionKey: key32.nullable(), until: z.number().int().positive().nullable() });
export type HistoricSigner = z.infer<typeof signerSchema>;
export const recoveryPinSchema = z.strictObject({ recoveryId: z.string().refine(isRecoveryId), deployment: z.string().regex(/^[a-f0-9]{16}$/), signingKey: key32, encryptionKey: key32 });
export type RecoveryPin = z.infer<typeof recoveryPinSchema>;
export const historyPayloadSchema = z.strictObject({
  schemaVersion: z.literal(1),
  accountId: z.string().min(1).max(64),
  keyGeneration: z.number().int().positive(),
  by: z.string().min(1).max(64),
  /** The first generation of this library (a new library starts again from nothing): no older key belongs to it. */
  libraryFrom: z.number().int().positive(),
  /** Every older key of this library the writer knew, newest first. */
  keys: z.array(z.strictObject({ keyGeneration: z.number().int().positive(), key: key32 })).max(RECOVERY_LIMITS.historyKeys),
  signers: z.array(signerSchema).max(RECOVERY_LIMITS.historySigners),
  /** The recovery key the writer verified, so a device that joins later seals new keys to it and nothing else. */
  recovery: recoveryPinSchema.nullable(),
});
export type HistoryPayload = z.infer<typeof historyPayloadSchema>;
export type SealedHistory = { ciphertext: string; previous: string | null; signature: string; digest: string };

/** Encrypts and signs the record of `payload.keyGeneration` under that generation's key. */
export function sealHistory(payload: HistoryPayload, key: string, signing: KeyPair, previous: string | null): SealedHistory {
  const parsed = historyPayloadSchema.parse(payload);
  const ciphertext = encryptPayload(key, utf8(canonical(parsed as never)), historyAad({ accountId: parsed.accountId, keyGeneration: parsed.keyGeneration, by: parsed.by }));
  if (ciphertext.length > RECOVERY_LIMITS.historyChars) throw new Error('The key history is too large.');
  const digest = historyDigest(ciphertext);
  const signature = signRecovery(signing, 'library.history', { accountId: parsed.accountId, keyGeneration: parsed.keyGeneration, digest, previous, by: parsed.by });
  return { ciphertext, previous, signature, digest };
}
/**
 * Opens a record with its generation's key. Only someone who held that key could have written it (AES-GCM), and the payload
 * must name the account, generation and writer it was stored under; anything else is null.
 */
export function openHistory(record: { keyGeneration: number; ciphertext: string; by: string }, key: string, accountId: string): HistoryPayload | null {
  try {
    const payload = historyPayloadSchema.parse(JSON.parse(new TextDecoder().decode(decryptPayload(key, record.ciphertext, historyAad({ accountId, keyGeneration: record.keyGeneration, by: record.by })))));
    if (payload.accountId !== accountId || payload.keyGeneration !== record.keyGeneration || payload.by !== record.by) return null;
    if (payload.libraryFrom > payload.keyGeneration || payload.keys.some(k => k.keyGeneration >= payload.keyGeneration || k.keyGeneration < payload.libraryFrom)) return null;
    return payload;
  } catch { return null; }
}

/** The pin a recovery key is sealed to, from its public keys. */
export const recoveryPinOf = (recovery: RecoveryPublic, deployment: string): RecoveryPin => ({ recoveryId: recovery.recoveryId, deployment, signingKey: recovery.signingKey, encryptionKey: recovery.encryptionKey });
export const samePinned = (a: RecoveryPin | null | undefined, b: RecoveryPin | null | undefined) => Boolean(a && b && a.recoveryId === b.recoveryId && a.deployment === b.deployment && a.signingKey === b.signingKey && a.encryptionKey === b.encryptionKey);
export const signerOf = (pin: Pin, until: number | null): HistoricSigner => ({ deviceId: pin.deviceId, signingKey: pin.signingKey, encryptionKey: pin.encryptionKey, until });
