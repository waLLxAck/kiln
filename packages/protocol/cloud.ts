/**
 * Kiln Cloud, protocol version 1: the parts both sides must agree on byte for byte. The Convex functions (convex/) and the
 * desktop (packages/cloud) import this file, so it uses no Node or browser-only API: base64url through atob/btoa, SHA-256 and
 * Ed25519 verification through @noble (audited, pure JavaScript, identical in every runtime).
 *
 * Signatures cover `statement(purpose, payload)`: a fixed prefix, the purpose and the canonical JSON of the payload, so a
 * signature made for one purpose can never be replayed as another. Canonical JSON sorts object keys by UTF-16 code unit (not
 * locale), allows only strings, safe integers, booleans, null, arrays and plain objects, and has no whitespace.
 *
 * Nothing here is secret. Private keys never leave the desktop's main process; the server only ever verifies.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const CLOUD_PROTOCOL = 1;
/** The audience (Convex `applicationID`) of device session tokens, and the suffix of their issuer. */
export const DEVICE_AUDIENCE = 'kiln-device';
export const deviceIssuer = (siteUrl: string) => `${siteUrl.replace(/\/+$/, '')}/device`;

export const CLOUD_LIMITS = {
  /** An enrollment request lives this long from when the server issued it; approval and redemption must both happen inside it. */
  enrollmentTtlMs: 10 * 60_000,
  /**
   * Wrong codes one signed-in person may type for one request. After that, that person can no longer approve it; the request
   * stays open for everyone else (convex/enrollment.ts, which also limits wrong codes per person per hour).
   */
  codeAttempts: 5,
  challengeTtlMs: 60_000,
  /** Challenges one device may get per minute, counted only for requests carrying a valid, fresh proof of its key. */
  challengesPerMinute: 30,
  /**
   * How far the time in a device's challenge request (`session.request`) may be from the server's. The time limits how long a
   * proof could be replayed against the device's allowance; it is wide because desktop clocks drift. Further off, the server
   * answers CLOCK_SKEW with its own time and the desktop tells the person to correct the clock (it never signs another time).
   */
  requestSkewMs: 15 * 60_000,
  sessionTtlSeconds: 600,
  /** Devices (pending or trusted) one account may hold. */
  maxDevices: 20,
  /** Encrypted inventory: total base64 characters, per chunk, and chunks. */
  inventoryChars: 2_000_000,
  chunkChars: 250_000,
  maxChunks: 10,
  /** Encrypted device profile (name, platform, app version). */
  profileChars: 4_096,
  heartbeatMs: 60_000,
  /** A device not heard from for this long is offline. */
  offlineAfterMs: 3 * 60_000,
  /** Envelopes a device may hold: the current library key and a few older generations still needed to read older reports. */
  keptKeyGenerations: 5,
} as const;

// ---------------------------------------------------------------------------------------------------------------------------
// Encoding

const B64 = /^[A-Za-z0-9_-]*$/;
export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromBase64Url(text: string): Uint8Array {
  if (!B64.test(text) || text.length % 4 === 1) throw new Error('Invalid base64url text.');
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
/** Exactly `length` bytes of base64url, or false. Public keys are 32 bytes, signatures 64. */
export function isBase64UrlOf(text: unknown, length: number): text is string {
  if (typeof text !== 'string' || text.length !== Math.ceil((length * 4) / 3)) return false;
  try { return fromBase64Url(text).length === length; } catch { return false; }
}
export const utf8 = (text: string) => new TextEncoder().encode(text);
export const sha256Hex = (data: Uint8Array | string) => Array.from(sha256(typeof data === 'string' ? utf8(data) : data), b => b.toString(16).padStart(2, '0')).join('');

export type CanonicalValue = string | number | boolean | null | CanonicalValue[] | { [key: string]: CanonicalValue };
export function canonical(value: CanonicalValue): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('Canonical JSON allows safe integers only.');
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map(key => {
      const entry = value[key];
      if (entry === undefined) throw new Error('Canonical JSON has no undefined values.');
      return `${JSON.stringify(key)}:${canonical(entry)}`;
    }).join(',')}}`;
  }
  throw new Error('Unsupported value in canonical JSON.');
}

// ---------------------------------------------------------------------------------------------------------------------------
// Signed statements

/** What each signature is for. A signature over one purpose is never accepted for another. */
export type Purpose = 'enroll.inspect' | 'enroll.confirm' | 'enroll.redeem' | 'session.request' | 'session.open' | 'device.admit' | 'device.vouch' | 'library.key';
export type Statements = {
  'enroll.inspect': { request: string; ticketHash: string };
  'enroll.confirm': { request: string; ticketHash: string };
  /**
   * The desktop proves it holds the private key of the request it is redeeming. `request` is the request's text exactly as the
   * server issued it (`readEnrollmentRequest`), which names both public keys, so the signature covers them.
   */
  'enroll.redeem': { request: string };
  /**
   * A device asks for a session challenge; required on every request (convex/sessions.ts). Without it nothing is counted or
   * answered, so someone who only knows the device ID can neither use up the device's allowance nor learn whether it was removed.
   */
  'session.request': { deviceId: string; issuedAt: number; audience: string };
  /** A device exchanges a single-use server challenge for a short session. */
  'session.open': { challengeId: string; nonce: string; deviceId: string; audience: string };
  /** A trusted device admits a pending one: by itself, or after the person compared its code when the account requires approval. */
  'device.admit': { accountId: string; deviceId: string; signingKey: string; encryptionKey: string; keyGeneration: number; envelope: string; by: string };
  /**
   * A trusted device states that another trusted device, with exactly these keys, is the person's: it linked that
   * device itself, or accepted it through such statements. Devices admitted by someone else accept the founder and the
   * rest of the fleet through these (packages/cloud/trust.ts).
   */
  'device.vouch': { accountId: string; deviceId: string; signingKey: string; encryptionKey: string; by: string };
  /** A trusted device wraps the library key for a device (itself when founding, every trusted device when rotating). */
  'library.key': { accountId: string; deviceId: string; encryptionKey: string; keyGeneration: number; envelope: string; by: string };
};
export const statement = <P extends Purpose>(purpose: P, payload: Statements[P]) => utf8(`kiln-cloud/${CLOUD_PROTOCOL}\n${purpose}\n${canonical(payload)}`);

/** Strict RFC 8032 verification (no ZIP-215 leniency). Any malformed input is simply not a valid signature. */
export function verifyStatement<P extends Purpose>(signingKey: string, purpose: P, payload: Statements[P], signature: string): boolean {
  try {
    if (!isBase64UrlOf(signingKey, 32) || !isBase64UrlOf(signature, 64)) return false;
    return ed25519.verify(fromBase64Url(signature), statement(purpose, payload), fromBase64Url(signingKey), { zip215: false });
  } catch { return false; }
}

/** The digest a signature names for an encrypted envelope, so the envelope cannot be swapped under the signature. */
export const envelopeDigest = (envelope: { enc: string; ciphertext: string }) => sha256Hex(`${envelope.enc}.${envelope.ciphertext}`);

/** HPKE `info` for a library key wrapped for one device: account, recipient and generation are bound into the key schedule. */
export const envelopeInfo = (accountId: string, deviceId: string, keyGeneration: number) => utf8(`kiln-cloud/${CLOUD_PROTOCOL} library-key ${canonical({ accountId, deviceId, keyGeneration })}`);
/** Additional data for anything encrypted with the library key: what it is, whose it is and which generation of it. */
export const payloadAad = (kind: 'inventory' | 'profile', fields: { accountId: string; deviceId: string; keyGeneration: number; generation?: number }) => utf8(`kiln-cloud/${CLOUD_PROTOCOL} ${kind} ${canonical(fields)}`);

// ---------------------------------------------------------------------------------------------------------------------------
// Codes people compare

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
const groups = (text: string) => text.match(/.{1,4}/g)!.join('-');
/** A device's key fingerprint: 80 bits as four groups of four. People compare its first half (`joinCode`, packages/cloud). */
export function keyFingerprint(signingKey: string, encryptionKey: string) {
  const bytes = new Uint8Array([...utf8('kiln-device-key/1'), ...fromBase64Url(signingKey), ...fromBase64Url(encryptionKey)]);
  return groups(base32(sha256(bytes), 16));
}
/**
 * The code Kiln shows while an enrollment waits, typed into the account site to approve it: the first 40 bits of `secret` as
 * two groups of four. The server makes `secret` from the request with a key only the deployment holds (convex/lib/requests.ts),
 * so the code is neither in the request nor derivable from it; only the desktop that started the request is told it.
 */
export function enrollmentCodeFrom(secret: Uint8Array) {
  if (secret.length < 5) throw new Error('An enrollment code needs 40 bits.');
  return groups(base32(secret, 8));
}

// ---------------------------------------------------------------------------------------------------------------------------
// Enrollment requests

/**
 * An enrollment request as the server issues it (`enrollment:start`), instead of storing anything: public data and the
 * deployment's MAC over it, so the server can trust it later without having kept it. Its text is the `request` in the account
 * page's link (`/enroll?request=…`) and in every later call about it.
 *
 *   version (1 byte) · signing key (32) · encryption key (32) · issued at, ms since the epoch (8, big-endian) · nonce (16) · MAC (16)
 *
 * It is not a credential. Approving it needs a signed-in, recently verified person and its code, which only the desktop that
 * started it is told; redeeming it needs its private signing key. The text is canonical base64url (no other spelling of the
 * same bytes is accepted), so one request has exactly one text and one ID.
 *
 * Nothing here checks the MAC: only the deployment can (convex/lib/requests.ts). The desktop and the account site read the
 * public fields to check that a request names the keys they expect and to show its times.
 */
export const ENROLLMENT_REQUEST = { version: 1, payloadBytes: 1 + 32 + 32 + 8 + 16, macBytes: 16, chars: Math.ceil(((1 + 32 + 32 + 8 + 16 + 16) * 4) / 3) } as const;
export type EnrollmentRequest = {
  /** The request's ID: SHA-256 (hex) of its public fields. Records and counters about it are kept under this. */
  id: string;
  signingKey: string; encryptionKey: string;
  issuedAt: number; expiresAt: number;
  /** The bytes the MAC covers, and the MAC as sent. */
  payload: Uint8Array; mac: Uint8Array;
};
/** The bytes a request's MAC covers. `nonce` is 16 random bytes chosen by the server. */
export function enrollmentRequestPayload(fields: { signingKey: string; encryptionKey: string; issuedAt: number; nonce: Uint8Array }) {
  if (!isBase64UrlOf(fields.signingKey, 32) || !isBase64UrlOf(fields.encryptionKey, 32) || !Number.isSafeInteger(fields.issuedAt) || fields.issuedAt < 0 || fields.nonce.length !== 16) throw new Error('Invalid enrollment request fields.');
  const payload = new Uint8Array(ENROLLMENT_REQUEST.payloadBytes);
  payload[0] = ENROLLMENT_REQUEST.version;
  payload.set(fromBase64Url(fields.signingKey), 1);
  payload.set(fromBase64Url(fields.encryptionKey), 33);
  const view = new DataView(payload.buffer);
  view.setUint32(65, Math.floor(fields.issuedAt / 2 ** 32));
  view.setUint32(69, fields.issuedAt >>> 0);
  payload.set(fields.nonce, 73);
  return payload;
}
export const enrollmentRequestText = (payload: Uint8Array, mac: Uint8Array) => toBase64Url(new Uint8Array([...payload, ...mac]));
/** The public fields of a request's text, or null for anything that isn't one. Says nothing about whether the server issued it. */
export function readEnrollmentRequest(text: unknown): EnrollmentRequest | null {
  if (typeof text !== 'string' || text.length !== ENROLLMENT_REQUEST.chars) return null;
  let bytes: Uint8Array;
  try { bytes = fromBase64Url(text); } catch { return null; }
  if (bytes.length !== ENROLLMENT_REQUEST.payloadBytes + ENROLLMENT_REQUEST.macBytes || toBase64Url(bytes) !== text || bytes[0] !== ENROLLMENT_REQUEST.version) return null;
  const payload = bytes.slice(0, ENROLLMENT_REQUEST.payloadBytes), view = new DataView(payload.buffer);
  const issuedAt = view.getUint32(65) * 2 ** 32 + view.getUint32(69);
  if (!Number.isSafeInteger(issuedAt)) return null;
  return {
    id: sha256Hex(payload), signingKey: toBase64Url(payload.slice(1, 33)), encryptionKey: toBase64Url(payload.slice(33, 65)),
    issuedAt, expiresAt: issuedAt + CLOUD_LIMITS.enrollmentTtlMs, payload, mac: bytes.slice(ENROLLMENT_REQUEST.payloadBytes),
  };
}
/** What a person typed, as a code: case and separators ignored, and the letters people confuse with digits read as digits. */
export function normaliseCode(input: string) {
  const plain = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(plain) ? groups(plain) : null;
}
/** Compares two equal-length codes without stopping at the first difference. */
export function sameCode(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
