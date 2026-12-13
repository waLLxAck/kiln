/**
 * Enrollment requests that the server doesn't store (enrollment.ts `start`). The deployment issues a request as public data and
 * its own MAC over it (packages/protocol/cloud.ts `ENROLLMENT_REQUEST`), and derives the request's code from the same data with
 * a second key. Nothing is written until a signed-in, recently verified person approves a request, so starting requests,
 * however many and from wherever, draws on no shared allowance and stores nothing.
 *
 * - MAC: HMAC-SHA256 over the request's public fields, the first 16 bytes, compared in constant time. Only a request this
 *   deployment issued, unchanged, passes.
 * - Code: HMAC-SHA256 over the same fields with the code key, the first 40 bits. It is told only to the desktop that started
 *   the request (`start` answers it once), is never in the request or its link, and can't be worked out from them.
 *
 * Both keys are derived with HKDF-SHA256 from the secret the deployment already has, the device-session private key
 * (`KILN_DEVICE_JWT_KEY`, lib/jwt.ts), each under a label of its own, so there is no new secret to configure, store or rotate.
 * Outputs under distinct labels are independent of each other and of the ES256 signatures made with that key. Rotating it
 * (scripts/cloud-device-key.mjs --rotate) also ends requests issued before that nobody approved yet; the desktop then starts
 * again. An approved request is redeemed from its stored record, which needs no MAC, so it isn't affected.
 */
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { fail } from './access';
import { signingJwk } from './jwt';
import { CLOUD_LIMITS, ENROLLMENT_REQUEST, enrollmentCodeFrom, enrollmentRequestPayload, enrollmentRequestText, fromBase64Url, readEnrollmentRequest, utf8, type EnrollmentRequest } from '../../packages/protocol/cloud';

let derived: { from: string; mac: Uint8Array; code: Uint8Array } | null = null;
/** The MAC and code keys, derived again whenever the deployment key changes. */
function keys() {
  const { d } = signingJwk();
  if (derived?.from === d) return derived;
  let secret: Uint8Array;
  try { secret = fromBase64Url(d); } catch { return fail('NOT_CONFIGURED', 'The device session key is not valid.'); }
  if (secret.length !== 32) fail('NOT_CONFIGURED', 'The device session key is not valid.');
  const salt = utf8('kiln-cloud/1 deployment key');
  derived = { from: d, mac: hkdf(sha256, secret, salt, utf8('kiln-enroll-request/1 mac'), 32), code: hkdf(sha256, secret, salt, utf8('kiln-enroll-request/1 code'), 32) };
  return derived;
}
const macOf = (payload: Uint8Array) => hmac(sha256, keys().mac, payload).slice(0, ENROLLMENT_REQUEST.macBytes);
const codeOf = (payload: Uint8Array) => enrollmentCodeFrom(hmac(sha256, keys().code, payload));
function sameBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** A new request for these public keys, issued `now`, with its code. Writes nothing. */
export function issueRequest(signingKey: string, encryptionKey: string, now = Date.now()) {
  const payload = enrollmentRequestPayload({ signingKey, encryptionKey, issuedAt: now, nonce: crypto.getRandomValues(new Uint8Array(16)) });
  return { request: enrollmentRequestText(payload, macOf(payload)), code: codeOf(payload), expiresAt: now + CLOUD_LIMITS.enrollmentTtlMs };
}

export type IssuedRequest = EnrollmentRequest & { code: string };
/** A request this deployment issued, unchanged, with its code; null for anything else. Whether it expired is the caller's check. */
export function issuedRequest(text: string): IssuedRequest | null {
  const request = readEnrollmentRequest(text);
  if (!request || !sameBytes(request.mac, macOf(request.payload))) return null;
  return { ...request, code: codeOf(request.payload) };
}
