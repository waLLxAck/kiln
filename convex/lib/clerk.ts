/**
 * Recent factor verification for the account site's sensitive actions: approving a machine and removing one.
 *
 * Convex leaves Clerk's `fva` claim (minutes since each factor was last verified) out of `ctx.auth.getUserIdentity()`, because
 * it changes every minute and would bust the query cache (https://docs.convex.dev/auth/clerk#factor-verification-age). The
 * identity alone therefore cannot say whether the person verified a factor recently. Instead the account site sends its Clerk
 * session token, fetched a moment ago, as an argument of the sensitive action, and this module checks it the way Convex checks
 * an auth token before reading `fva`:
 *
 * - an RS256 signature by a key in the configured Clerk issuer's JWKS (`<CLERK_JWT_ISSUER_DOMAIN>/.well-known/jwks.json`);
 * - that issuer, audience `convex` (Clerk's Convex integration), not expired, not before its `nbf`, issued in the last two
 *   minutes, an active session, and, when `KILN_ACCOUNT_ORIGINS` is set, minted for one of those origins (`azp`);
 * - the same person and the same Clerk session as the Convex identity making the call (`sub`, `sid`), so a token cannot
 *   vouch for anyone else, and nobody impersonating them (`act`, Clerk's impersonation claim);
 * - `fva` passes Clerk's `strict` reverification: the second factor verified in the last ten minutes, or the first factor when
 *   the person has no second factor (the same rule as Clerk's `has({ reverification: 'strict' })`).
 *
 * Nothing here trusts a claim the client merely states. The token is never stored, logged or echoed in an error. One token
 * confirms one action (access.ts `freshHuman`): the server keeps a digest of the signature bytes that verified, for as long as
 * the token could pass these checks. Base64url decoding ignores the unused low bits of the last character, so several texts
 * decode to the same signature; only the canonical text is accepted, and the digest is taken over the decoded bytes, so
 * re-encoding a spent token's signature cannot make it count as new.
 */
import type { Auth } from 'convex/server';
import { clerkIssuer, fail, humanIdentity } from './access';
import { fromBase64Url, sha256Hex, toBase64Url } from '../../packages/protocol/cloud';

/** What the site asks Clerk for when the server answers REVERIFICATION_REQUIRED (Clerk's `strict` preset). */
export const REVERIFICATION = { level: 'second_factor', afterMinutes: 10 } as const;

/**
 * Handed from the action to the internal mutation; internal functions cannot be called by clients. `proof` is the SHA-256 of
 * the token's signature bytes; `expiresAt` the moment (ms) after which the token no longer passes `confirmRecentVerification`.
 */
export type Confirmation = { tokenIdentifier: string; proof: string; expiresAt: number };

const MAX_TOKEN_CHARS = 8_192, MAX_AGE_SECONDS = 120, SKEW_SECONDS = 5;
const KEYS_TTL_MS = 10 * 60_000, REFETCH_AFTER_MS = 30_000;

const refused = (): never => fail('UNAUTHENTICATED', 'Your sign-in couldn’t be confirmed. Sign out, sign in again and retry.');

type Claims = Record<string, unknown>;
function part(text: string): Claims {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromBase64Url(text))); } catch { return refused(); }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Claims : refused();
}
const isAge = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= -1;

/**
 * Clerk's reverification rule for `fva` = [first factor age, second factor age] in minutes, -1 for a factor never set up.
 * `undefined` when the token carries no usable `fva` at all, which means the deployment's Clerk tokens are misconfigured.
 */
export function recentlyVerified(fva: unknown, rule: { level: 'first_factor' | 'second_factor'; afterMinutes: number } = REVERIFICATION): boolean | undefined {
  if (!Array.isArray(fva) || fva.length !== 2 || !isAge(fva[0]) || !isAge(fva[1])) return undefined;
  const [first, second] = fva as [number, number];
  if (first === -1 && second === -1) return false;
  const firstFresh = first !== -1 && rule.afterMinutes > first, secondFresh = second !== -1 && rule.afterMinutes > second;
  if (rule.level === 'first_factor') return firstFresh;
  if (second === -1) return firstFresh;
  return secondFresh;
}

type Jwk = { kty?: unknown; kid?: unknown; n?: unknown; e?: unknown; alg?: unknown; use?: unknown };
const keySets = new Map<string, { keys: Jwk[]; fetchedAt: number }>();
async function fetchKeys(issuer: string): Promise<Jwk[]> {
  let body: unknown;
  try {
    const response = await fetch(`${issuer}/.well-known/jwks.json`, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(String(response.status));
    body = await response.json();
  } catch { return fail('UNAVAILABLE', 'Kiln Cloud couldn’t check your sign-in with Clerk just now. Try again in a moment.'); }
  const keys = (body as { keys?: unknown })?.keys;
  return Array.isArray(keys) ? keys.filter((k): k is Jwk => Boolean(k) && typeof k === 'object') : [];
}
/** Clerk's public key with this `kid`. Unknown IDs refetch the set (Clerk rotated keys), at most twice a minute per issuer. */
async function issuerKey(issuer: string, kid: string) {
  const now = Date.now(), cached = keySets.get(issuer);
  const hit = cached?.keys.find(k => k.kid === kid);
  if (cached && hit && now - cached.fetchedAt < KEYS_TTL_MS) return hit;
  if (cached && !hit && now - cached.fetchedAt < REFETCH_AFTER_MS) return undefined;
  const keys = await fetchKeys(issuer);
  keySets.set(issuer, { keys, fetchedAt: now });
  return keys.find(k => k.kid === kid);
}
async function signedBy(jwk: Jwk, input: string, signature: Uint8Array) {
  if (jwk.kty !== 'RSA' || typeof jwk.n !== 'string' || typeof jwk.e !== 'string' || (jwk.alg !== undefined && jwk.alg !== 'RS256') || (jwk.use !== undefined && jwk.use !== 'sig')) return false;
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, new Uint8Array(signature), new TextEncoder().encode(input));
  } catch { return false; }
}
function allowedOrigins() {
  return (process.env.KILN_ACCOUNT_ORIGINS ?? '').split(',').map(origin => origin.trim().replace(/\/+$/, '')).filter(Boolean);
}

/**
 * Checks that the person calling this action verified a factor recently, using their current Clerk session token. Throws
 * UNAUTHENTICATED (not a valid token for this person and session), REVERIFICATION_REQUIRED (valid, but no recent verification),
 * NOT_CONFIGURED (Clerk tokens without `fva`) or UNAVAILABLE (Clerk's keys could not be fetched).
 */
export async function confirmRecentVerification(ctx: { auth: Auth }, sessionToken: string): Promise<Confirmation> {
  const identity = await humanIdentity(ctx);
  const issuer = clerkIssuer();
  if (typeof sessionToken !== 'string' || sessionToken.length > MAX_TOKEN_CHARS) return refused();
  const pieces = sessionToken.split('.');
  if (pieces.length !== 3) return refused();
  const [head, body, signatureText] = pieces as [string, string, string];
  const header = part(head);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.crit !== undefined) return refused();
  let signature: Uint8Array;
  try { signature = fromBase64Url(signatureText); } catch { return refused(); }
  // One text per signature: a re-encoding with different unused bits decodes to the same bytes, so it would be the same token.
  if (toBase64Url(signature) !== signatureText) return refused();
  const jwk = await issuerKey(issuer, header.kid);
  if (!jwk || !await signedBy(jwk, `${head}.${body}`, signature)) return refused();

  // Signed by Clerk; now the claims.
  const claims = part(body), now = Math.floor(Date.now() / 1000);
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (typeof claims.iss !== 'string' || claims.iss.replace(/\/+$/, '') !== issuer || !audience.includes('convex')) return refused();
  if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number' || claims.exp <= now - SKEW_SECONDS || claims.iat > now + SKEW_SECONDS || now - claims.iat > MAX_AGE_SECONDS) return refused();
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > now + SKEW_SECONDS)) return refused();
  if (claims.sts !== undefined && claims.sts !== 'active') return refused();
  if (typeof claims.sub !== 'string' || claims.sub !== identity.subject) return refused();
  if (typeof claims.sid !== 'string' || !claims.sid || claims.sid !== identity.sid) return refused();
  // An administrator impersonating the person must not add their own machine to the account, or remove the person's.
  if (claims.act !== undefined) return fail('UNAUTHENTICATED', 'Machines can’t be added or removed while impersonating someone.');
  const origins = allowedOrigins();
  if (origins.length && (typeof claims.azp !== 'string' || !origins.includes(claims.azp.replace(/\/+$/, '')))) return refused();

  const fresh = recentlyVerified(claims.fva);
  if (fresh === undefined) return fail('NOT_CONFIGURED', 'Clerk sign-in tokens for this deployment don’t say when you last verified it’s you. Turn on Clerk’s Convex integration (see docs/KILN_CLOUD_SETUP.md).');
  if (!fresh) return fail('REVERIFICATION_REQUIRED', 'Confirm it’s you to continue.');
  return { tokenIdentifier: identity.tokenIdentifier, proof: sha256Hex(signature), expiresAt: acceptedUntil(claims.exp, claims.iat) };
}
/**
 * The first moment (ms) at which a token with these claims fails the time checks above, which compare whole seconds
 * (`now = floor(ms / 1000)`): `exp <= now - SKEW_SECONDS` or `now - iat > MAX_AGE_SECONDS`. Its spent confirmation must last
 * until then. Rounded so that it is never early, even for fractional claims.
 */
export const acceptedUntil = (exp: number, iat: number) => Math.min(Math.ceil(exp + SKEW_SECONDS), Math.floor(iat + MAX_AGE_SECONDS) + 1) * 1000;
