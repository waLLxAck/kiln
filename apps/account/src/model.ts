/**
 * The account site's logic without React, Clerk or a browser, so tests can run it directly (tests/cloud-account.test.ts).
 */
import { ConvexError } from 'convex/values';

// ---------------------------------------------------------------------------------------------------------------------------
// Presence

/**
 * Whether a device counts as online now. The server only says when it last heard from the device: a live query result changes
 * only when its data does, so "online" decided on the server would stay true after a machine went quiet. The page re-evaluates
 * this every few seconds with its own clock.
 */
export function isOnline(lastSeenAt: number | null, now: number, offlineAfterMs: number) {
  return lastSeenAt !== null && now - lastSeenAt < offlineAfterMs;
}

// ---------------------------------------------------------------------------------------------------------------------------
// The enrollment request across sign-in

/**
 * For manual enrollment Kiln opens `/enroll?request=<request>`. The request is public data the server issued and signed with its own key (the
 * machine's public keys, when it was issued, a nonce: packages/protocol/cloud.ts `ENROLLMENT_REQUEST`), not a credential:
 * approving needs the code shown in Kiln, which is not in the link, and a recent verification. Signing in (including a round trip
 * through a social provider), switching account and verifying again must not lose it, so the page asks Clerk to come back to the
 * same address and also keeps the request in this tab's session storage, to restore it if a redirect drops the query.
 *
 * It is kept no longer than a request can live (`CLOUD_LIMITS.enrollmentTtlMs`, ten minutes), and forgotten as soon as the
 * request is approved, used up, dismissed or no longer offered by the server, so the account page never offers a dead request.
 * A same-computer link instead travels in full through Clerk. Never restore its parts independently or offer it as a code request.
 */
export const REQUEST_KEY = 'kiln.enroll.request';
export const REQUEST_TTL_MS = 10 * 60_000;
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
/** An enrollment request's text: 140 characters of canonical base64url (`ENROLLMENT_REQUEST.chars`; checked in tests). */
const REQUEST = /^[A-Za-z0-9_-]{140}$/;
// 32 bytes leave two unused low bits in the last base64url character. They must be zero.
const canonical32 = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
const validPort = (port: number) => Number.isInteger(port) && port >= 1024 && port <= 65535;
export type Handoff = { port: number; state: string };
export type Enrollment = { request: string; handoff?: Handoff };

/** The query string exactly as Kiln opens it. */
export const enrollmentSearch = ({ request, handoff }: Enrollment) =>
  `?request=${request}${handoff ? `&port=${handoff.port}&state=${handoff.state}` : ''}`;

/**
 * Only the two sets of parameters Kiln emits, each once and spelled as Kiln spells it, in any order: Clerk sorts them when it
 * comes back from a provider. Comparing raw text also rejects duplicates, escapes and alternate numbers.
 */
export function enrollmentFromSearch(search: string): Enrollment | null {
  const params = new URLSearchParams(search);
  const request = params.get('request');
  if (!request || !REQUEST.test(request)) return null;
  if (search === enrollmentSearch({ request })) return { request };
  const port = Number(params.get('port')), state = params.get('state');
  if (!validPort(port) || !canonical32(state)) return null;
  const enrollment = { request, handoff: { port, state } };
  const sorted = (text: string) => text.slice(1).split('&').sort().join('&');
  return search.startsWith('?') && sorted(search) === sorted(enrollmentSearch(enrollment)) ? enrollment : null;
}

export function requestFromSearch(search: string) {
  return enrollmentFromSearch(search)?.request ?? null;
}

/** Never accept a URL from either side. The ticket goes only in the fragment of a fixed IPv4 loopback destination. */
export function handoffDestination({ port, state }: Handoff, response: unknown) {
  if (!validPort(port) || !canonical32(state) || !response || typeof response !== 'object' ||
      Object.keys(response).length !== 1 || !Object.hasOwn(response, 'ticket')) return null;
  const { ticket } = response as { ticket?: unknown };
  return canonical32(ticket) ? `http://127.0.0.1:${port}/kiln/return/${state}#${ticket}` : null;
}
export function rememberRequest(store: Store | null, id: string, now: number) {
  try { store?.setItem(REQUEST_KEY, JSON.stringify({ id, at: now })); } catch { /* storage may be unavailable; the URL still has it */ }
}
export function recoverRequest(store: Store | null, now: number) {
  try {
    const saved = JSON.parse(store?.getItem(REQUEST_KEY) ?? 'null') as { id?: unknown; at?: unknown } | null;
    if (saved && typeof saved.id === 'string' && REQUEST.test(saved.id) && typeof saved.at === 'number' && now - saved.at >= 0 && now - saved.at < REQUEST_TTL_MS) return saved.id;
    store?.removeItem(REQUEST_KEY);
  } catch { /* nothing to recover */ }
  return null;
}
export function forgetRequest(store: Store | null) {
  try { store?.removeItem(REQUEST_KEY); } catch { /* nothing to forget */ }
}
/** Where Clerk returns after signing in or up: this very page, without Clerk's own hash route. */
export const returnTo = (place: { origin: string; pathname: string; search: string }) => `${place.origin}${place.pathname}${place.search}`;

// ---------------------------------------------------------------------------------------------------------------------------
// Sensitive actions

/** Clerk's `strict` reverification, matching the server's rule (convex/lib/clerk.ts). */
export const REVERIFICATION = { level: 'second_factor', afterMinutes: 10 } as const;
/** What Clerk's `useReverification` treats as "verify again, then retry". */
export const REVERIFY_HINT = { clerk_error: { type: 'forbidden', reason: 'reverification-error', metadata: { reverification: REVERIFICATION } } } as const;
export const isReverifyHint = (value: unknown) => {
  const error = (value as { clerk_error?: { type?: unknown; reason?: unknown } } | null)?.clerk_error;
  return Boolean(error) && error!.type === 'forbidden' && error!.reason === 'reverification-error';
};

export class SiteError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/**
 * The fetcher handed to Clerk's `useReverification` for approving and removing. Each attempt fetches a new Clerk session token
 * (so one made right after verifying carries the new `fva`), authenticates the call with it and sends it as `sessionToken`, the
 * proof the server checks. The server's REVERIFICATION_REQUIRED becomes Clerk's hint, so Clerk asks the person to verify and
 * calls this again; the request and the typed code stay as they were.
 */
export function sensitiveCaller(deps: {
  getToken: () => Promise<string | null>;
  run: (name: string, args: Record<string, unknown>, token: string) => Promise<unknown>;
}) {
  return async (name: string, args: Record<string, unknown>, current?: () => boolean) => {
    // Clerk may retry after a modal. A stopped handoff must never spend a new account's proof.
    const check = () => { if (current && !current()) throw new SiteError('CANCELLED', 'This sign-in is no longer active.'); };
    check();
    const token = await deps.getToken();
    check();
    if (!token) throw new SiteError('SIGNED_OUT', 'Your sign-in ended. Sign in again to continue.');
    try { return await deps.run(name, { ...args, sessionToken: token }, token); }
    catch (error) {
      check();
      if (errorCode(error) === 'REVERIFICATION_REQUIRED') return REVERIFY_HINT;
      throw error;
    }
  };
}
/** After Clerk's reverification: a hint still standing means the server still found no recent verification. */
export function settle<T>(result: T | typeof REVERIFY_HINT): T {
  if (isReverifyHint(result)) throw new SiteError('STILL_UNVERIFIED', 'Kiln Cloud still couldn’t confirm a recent verification. Check that this computer’s clock is right, then try again.');
  return result as T;
}

/** Convex rejects the auth token itself with a plain HTTP error, before any function runs. */
const AUTH_REJECTED = /unauthenticated|invalidauthheader|no ?auth ?provider|could not (verify|decode)|token/i;
export function errorCode(error: unknown): string | undefined {
  if (error instanceof SiteError) return error.code;
  if (error instanceof ConvexError) return (error.data as { code?: string } | undefined)?.code;
  const data = (error as { data?: { code?: unknown } } | null)?.data;
  if (data && typeof data.code === 'string') return data.code;
  if ((error as { code?: unknown } | null)?.code === 'reverification_cancelled') return 'CANCELLED';
  if (error instanceof Error && AUTH_REJECTED.test(error.message)) return 'AUTH_REJECTED';
  return undefined;
}
export function errorMessage(error: unknown): string {
  const code = errorCode(error);
  if (code === 'CANCELLED') return 'Verification was cancelled. Nothing changed.';
  if (code === 'AUTH_REJECTED') return 'Kiln Cloud didn’t accept your sign-in. Sign out and sign in again; if it keeps happening, this deployment isn’t set up for this sign-in yet.';
  if (error instanceof SiteError) return error.message;
  const data = error instanceof ConvexError ? error.data : (error as { data?: unknown } | null)?.data;
  const message = (data as { message?: unknown } | undefined)?.message;
  if (typeof message === 'string' && message) return message.slice(0, 300);
  return 'Kiln Cloud could not be reached. Try again.';
}
