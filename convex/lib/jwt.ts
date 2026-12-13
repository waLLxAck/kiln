/**
 * The device session issuer: ES256 tokens signed with this deployment's private key (`KILN_DEVICE_JWT_KEY`, a P-256 JWK with a
 * `kid`, made by scripts/cloud-device-key.mjs) and verified by Convex through auth.config.ts and the JWKS route in http.ts.
 * Web Crypto ECDSA signatures are already in the JOSE form (r || s), so no conversion is needed.
 */
import { fail } from './access';
import { DEVICE_AUDIENCE, toBase64Url, utf8 } from '../../packages/protocol/cloud';

type PrivateJwk = JsonWebKey & { kid: string; d: string; x: string; y: string };
/** The deployment's private key. Also the root of the enrollment request keys (requests.ts), which are derived from it. */
export function signingJwk(): PrivateJwk {
  const raw = process.env.KILN_DEVICE_JWT_KEY;
  if (!raw) return fail('NOT_CONFIGURED', 'Device sessions are not configured for this deployment.');
  let jwk: PrivateJwk;
  try { jwk = JSON.parse(raw); } catch { return fail('NOT_CONFIGURED', 'The device session key is not valid JSON.'); }
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.d || !jwk.x || !jwk.y || typeof jwk.kid !== 'string' || !jwk.kid) fail('NOT_CONFIGURED', 'The device session key must be a P-256 private JWK with a kid.');
  return jwk;
}
/** The public half, for /.well-known/jwks.json. */
export function publicJwks() {
  const { kty, crv, x, y, kid } = signingJwk();
  return { keys: [{ kty, crv, x, y, kid, alg: 'ES256', use: 'sig' }] };
}
export async function signDeviceToken(issuer: string, subject: string, ttlSeconds: number) {
  const jwk = signingJwk(), now = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const part = (value: object) => toBase64Url(utf8(JSON.stringify(value)));
  const input = `${part({ alg: 'ES256', typ: 'JWT', kid: jwk.kid })}.${part({ iss: issuer, aud: DEVICE_AUDIENCE, sub: subject, iat: now, nbf: now - 5, exp: now + ttlSeconds })}`;
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(input)));
  return { token: `${input}.${toBase64Url(signature)}`, expiresAt: (now + ttlSeconds) * 1000 };
}
