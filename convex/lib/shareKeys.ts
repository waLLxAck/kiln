/**
 * Keys guest sharing derives from the deployment's own secret, the device-session private key (`KILN_DEVICE_JWT_KEY`), with
 * HKDF-SHA256 under labels of their own, like lib/requests.ts. There is no new secret to configure, and none of these keys can
 * open a shared skill: those keys are in links only.
 *
 * - email: an address restriction is stored as HMAC(email key, address), so the database never holds the address and a leaked
 *   copy of it can't be searched for addresses without the deployment's key.
 * - code: a one-time code is stored as HMAC(code key, link, address, code).
 * - delivery: the address and code handed to the scheduled email action are sealed (AES-256-GCM) under this key, so the scheduler's
 *   record of the call holds neither.
 *
 * And whether email codes can be sent at all: only with a Resend API key and a sender address, both set on the deployment.
 */
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { pilot } from './accessConfig';
import { fail } from './access';
import { signingJwk } from './jwt';
import { fromBase64Url, toBase64Url, utf8 } from '../../packages/protocol/cloud';

type Keys = { from: string; email: Uint8Array; code: Uint8Array; delivery: Uint8Array };
let derived: Keys | null = null;
function keys(): Keys {
  const { d } = signingJwk();
  if (derived?.from === d) return derived;
  let secret: Uint8Array;
  try { secret = fromBase64Url(d); } catch { return fail('NOT_CONFIGURED', 'The device session key is not valid.'); }
  if (secret.length !== 32) fail('NOT_CONFIGURED', 'The device session key is not valid.');
  const salt = utf8('kiln-cloud/1 deployment key');
  const key = (label: string) => hkdf(sha256, secret, salt, utf8(`kiln-share/1 ${label}`), 32);
  derived = { from: d, email: key('email'), code: key('code'), delivery: key('delivery') };
  return derived;
}
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** The stored form of a normalised address (packages/protocol/shares.ts `normaliseShareEmail`). */
export const emailKeyOf = (email: string) => hex(hmac(sha256, keys().email, utf8(email)));
/** The stored form of a code for one link (its capability verifier) and one address (its email key). */
export const codeVerifierOf = (shareVerifier: string, emailKey: string, code: string) => hex(hmac(sha256, keys().code, utf8(`${shareVerifier}\n${emailKey}\n${code}`)));
/** Compares two hex verifiers without stopping at the first difference. */
export function sameHex(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type Delivery = { to: string; code: string };
async function deliveryKey(usage: 'encrypt' | 'decrypt') {
  return crypto.subtle.importKey('raw', keys().delivery as BufferSource, { name: 'AES-GCM' }, false, [usage]);
}
const DELIVERY_AAD = utf8('kiln-share/1 delivery');
/** For the scheduler: the address and code, sealed. Actions only (Web Crypto). */
export async function sealDelivery(delivery: Delivery): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: DELIVERY_AAD }, await deliveryKey('encrypt'), utf8(JSON.stringify(delivery))));
  return `${toBase64Url(nonce)}.${toBase64Url(body)}`;
}
export async function openDelivery(sealed: string): Promise<Delivery | null> {
  try {
    const [nonce, body] = sealed.split('.');
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64Url(nonce) as BufferSource, additionalData: DELIVERY_AAD }, await deliveryKey('decrypt'), fromBase64Url(body) as BufferSource);
    const value = JSON.parse(new TextDecoder().decode(plain)) as Delivery;
    return typeof value?.to === 'string' && typeof value?.code === 'string' ? value : null;
  } catch { return null; }
}

/**
 * The transactional email settings, or null when email codes are off. Read from the deployment's environment only: `RESEND_API_KEY`
 * (a Resend key, `re_…`) and `KILN_SHARE_EMAIL_FROM` (a sender on a domain verified with Resend, `Kiln <codes@example.com>` or a
 * bare address). Anything malformed counts as unset, so a restricted link is never opened without a code.
 */
export function emailSettings(env: Record<string, string | undefined> = process.env): { apiKey: string; from: string } | null {
  if (pilot(env)) return null;
  const apiKey = (env.RESEND_API_KEY ?? '').trim(), from = (env.KILN_SHARE_EMAIL_FROM ?? '').trim();
  if (!/^re_[A-Za-z0-9_]{8,200}$/.test(apiKey)) return null;
  const address = /<([^<>\s]+)>$/.exec(from)?.[1] ?? from;
  if (from.length > 200 || /[\r\n]/.test(from) || !/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(address)) return null;
  return { apiKey, from };
}
