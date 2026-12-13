/**
 * Opening a guest share link in the desktop's main process and on the account site's /share/ page. No account or device session.
 * Treat the deployment's replies as untrusted, including errors. Only local messages and codes may reach the UI and logs.
 */
import { checkCloudOrigin } from './origins.mjs';
import { ConvexHttpClient } from 'convex/browser';
import { anyApi } from 'convex/server';
import {
  SHARE_LIMITS, decodeSharedSkill, isShareSecret, normaliseShareCode, normaliseShareEmail, openShare, sha256Bytes,
  shareLayoutProblem, sharePartSizes, ShareFormatError, type ShareSecrets, type SharedSkill,
} from '../protocol/shares';

export class ShareGuestError extends Error {
  constructor(readonly code: string, message: string, readonly ended?: Ended['state']) { super(message); this.name = 'ShareGuestError'; }
}

/** Signals stay out of the request bodies. The same interface works with an in-process backend in tests. */
export type GuestApi = {
  open(args: { capability: string; grant?: string }, signal?: AbortSignal): Promise<unknown>;
  requestCode(args: { capability: string; email: string }, signal?: AbortSignal): Promise<unknown>;
  verifyCode(args: { capability: string; email: string; code: string }, signal?: AbortSignal): Promise<unknown>;
  part(args: { capability: string; grant?: string; index: number }, signal?: AbortSignal): Promise<Response>;
};

type Layout = { size: number; parts: string[]; digest: string };
type Ended = { state: 'revoked' | 'expired' | 'unavailable'; message: string };
export type GuestOpened = Ended
  | { state: 'active'; restricted: boolean; verified: boolean; expiresAt: number; emailCodes: boolean; layout: Layout | null };

const messages = {
  revoked: 'The person who shared this link turned it off.',
  expired: 'This link has expired. Ask the person who shared it for a new one.',
  unavailable: 'This link isn’t available. Check the link or ask the person who shared it for a new one.',
};
const ended = (state: Ended['state']): Ended => ({ state, message: messages[state] });
const expired = (state: 'expired' | 'revoked' = 'expired') => new ShareGuestError('EXPIRED', messages[state], state);
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const unexpected = () => new ShareGuestError('UNEXPECTED', 'Kiln Cloud sent an unexpected answer. Try again later.');
const unavailable = () => new ShareGuestError('UNAVAILABLE', 'Kiln Cloud couldn’t be reached. Check your connection and try again.');
const reverify = () => new ShareGuestError('UNAUTHENTICATED', 'Your email confirmation has expired. Ask for a new code.');
const changed = () => new ShareGuestError('TAMPERED', 'Part of this shared skill arrived changed, so Kiln won’t open it.');

function refusal(data: unknown, action?: 'email' | 'code'): ShareGuestError {
  if (!isObject(data)) return unavailable();
  switch (data.code) {
    case 'EXPIRED': // The service uses the same code for expiry and revocation.
      return expired(data.message === messages.revoked ? 'revoked' : 'expired');
    case 'NOT_FOUND': return new ShareGuestError('NOT_FOUND', messages.unavailable, 'unavailable');
    case 'UNAUTHENTICATED': return reverify();
    case 'RATE_LIMITED': return new ShareGuestError('RATE_LIMITED', 'Too many requests for this link. Try again in an hour.');
    case 'NOT_CONFIGURED': return new ShareGuestError('NOT_CONFIGURED', 'Kiln Cloud can’t send codes right now. Try again later.');
    case 'INVALID_INPUT':
      if (action === 'email') return new ShareGuestError('INVALID_INPUT', 'Enter your email address, like name@example.com.');
      if (action === 'code') return new ShareGuestError('INVALID_INPUT', 'That code isn’t right, or it has expired. Use the newest email, or ask for a new code.');
      return unexpected();
    default: return unavailable();
  }
}

export function guestCallError(error: unknown, action?: 'email' | 'code'): ShareGuestError {
  if (error instanceof ShareGuestError) return error;
  return refusal((error as { data?: unknown } | null)?.data, action);
}

/** Some format errors include untrusted filenames. Keep the reason, never the offending bytes. */
export function guestFileError(error: unknown) {
  if (error instanceof ShareFormatError) {
    switch (error.code) {
      case 'SHARE_VERSION_UNSUPPORTED': return new ShareGuestError(error.code, 'This skill needs a newer version of Kiln.');
      case 'SHARE_TOO_LARGE': return new ShareGuestError(error.code, 'This shared skill is too large to open.');
      case 'SHARE_TAMPERED': return new ShareGuestError(error.code, 'A file in this shared skill failed its integrity check.');
      case 'SHARE_DECRYPT_FAILED': return new ShareGuestError(error.code, 'This shared skill was changed or the link is incomplete.');
    }
  }
  return new ShareGuestError('SHARE_INVALID', 'This shared skill couldn’t be read. Ask for a new copy.');
}

/** Only a verified restricted link, or an unrestricted one, may have a layout. */
export function readOpened(value: unknown, now = Date.now()): GuestOpened {
  if (!isObject(value)) throw unexpected();
  if (value.state === 'revoked' || value.state === 'expired' || value.state === 'unavailable') return ended(value.state);
  if (value.state !== 'active' || typeof value.restricted !== 'boolean' || typeof value.verified !== 'boolean'
    || typeof value.emailCodes !== 'boolean' || typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt)
    || value.expiresAt > now + SHARE_LIMITS.maxLifetimeMs + 60_000 || (!value.restricted && (value.verified || value.emailCodes))) throw unexpected();
  if (value.expiresAt <= now) return ended('expired');
  let layout: Layout | null = null;
  if (value.size !== undefined || value.parts !== undefined || value.digest !== undefined || value.partBytes !== undefined) {
    if (value.partBytes !== SHARE_LIMITS.partBytes || typeof value.size !== 'number' || !Array.isArray(value.parts) || typeof value.digest !== 'string') throw unexpected();
    const parts = value.parts as string[];
    if (shareLayoutProblem(value.size, parts, value.digest)) throw new ShareGuestError('TAMPERED', 'Kiln Cloud described this shared skill inconsistently, so Kiln won’t open it.');
    layout = { size: value.size, parts: [...parts], digest: value.digest };
  }
  if (Boolean(layout) !== (!value.restricted || value.verified)) throw unexpected();
  return { state: 'active', restricted: value.restricted, verified: value.verified, expiresAt: value.expiresAt, emailCodes: value.emailCodes, layout };
}

export async function openLink(api: GuestApi, secrets: ShareSecrets, grant?: string, signal?: AbortSignal, now = Date.now): Promise<GuestOpened> {
  try {
    const value = await api.open({ capability: secrets.capability, ...(grant ? { grant } : {}) }, signal);
    const result = readOpened(value, now());
    if (result.state === 'active' && (result.verified && !grant || !result.restricted && grant)) throw unexpected();
    return result;
  } catch (error) { throw guestCallError(error); }
}

/** Bound even a chunked or compressed body before buffering it. No partial contents reach a caller. */
async function readBytes(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw changed();
  const bytes = new Uint8Array(limit);
  let offset = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) return bytes.subarray(0, offset);
    if (offset + value.byteLength > limit) { void reader.cancel().catch(() => {}); throw changed(); }
    bytes.set(value, offset);
    offset += value.byteLength;
  }
}

async function partFailure(response: Response) {
  if (response.status === 401) { void response.body?.cancel().catch(() => {}); return reverify(); }
  let data: unknown;
  try { data = JSON.parse(new TextDecoder().decode(await readBytes(response, 4096))); } catch { /* use the status */ }
  if (response.status === 410) return refusal({ code: 'EXPIRED', message: isObject(data) && data.message });
  if (response.status === 404) return refusal({ code: 'NOT_FOUND' });
  return refusal(data);
}

/** Check every part, authenticate the entire snapshot under this link, then decode and check every file before returning it. */
export async function fetchSharedSkill(api: GuestApi, secrets: ShareSecrets, layout: Layout, grant?: string,
  onProgress?: (done: number, total: number) => void, signal?: AbortSignal, check?: () => void): Promise<SharedSkill> {
  if (shareLayoutProblem(layout.size, layout.parts, layout.digest)) throw changed();
  const sizes = sharePartSizes(layout.size)!;
  const sealed = new Uint8Array(layout.size);
  let offset = 0;
  for (let index = 0; index < sizes.length; index++) {
    check?.();
    try {
      signal?.throwIfAborted();
      const response = await api.part({ capability: secrets.capability, ...(grant ? { grant } : {}), index }, signal);
      signal?.throwIfAborted();
      if (!response.ok) throw await partFailure(response);
      if (response.status !== 200 || response.redirected) throw changed();
      const bytes = await readBytes(response, sizes[index]);
      if (bytes.length !== sizes[index] || sha256Bytes(bytes) !== layout.parts[index]) throw changed();
      sealed.set(bytes, offset); offset += bytes.length;
    } catch (error) { throw guestCallError(error); }
    check?.();
    onProgress?.(index + 1, sizes.length);
  }
  try { return decodeSharedSkill(await openShare(sealed, secrets)); }
  catch (error) { throw guestFileError(error); }
}

export async function requestCode(api: GuestApi, secrets: ShareSecrets, email: string, signal?: AbortSignal) {
  const address = normaliseShareEmail(email);
  if (!address) throw refusal({ code: 'INVALID_INPUT' }, 'email');
  try {
    const answer = await api.requestCode({ capability: secrets.capability, email: address }, signal);
    if (!isObject(answer) || answer.ok !== true || typeof answer.retryAfterMs !== 'number' || !Number.isSafeInteger(answer.retryAfterMs)
      || answer.retryAfterMs < 0 || answer.retryAfterMs > SHARE_LIMITS.resendAfterMs || answer.expiresInMs !== SHARE_LIMITS.codeTtlMs) throw unexpected();
    return { retryAfterMs: answer.retryAfterMs, expiresInMs: answer.expiresInMs };
  } catch (error) { throw guestCallError(error, 'email'); }
}

export async function verifyCode(api: GuestApi, secrets: ShareSecrets, email: string, code: string, signal?: AbortSignal, now = Date.now) {
  const address = normaliseShareEmail(email), typed = normaliseShareCode(code);
  if (!address) throw refusal({ code: 'INVALID_INPUT' }, 'email');
  if (!typed) throw new ShareGuestError('INVALID_INPUT', 'Enter the eight-character code from the email, like ABCD-1234.');
  try {
    const answer = await api.verifyCode({ capability: secrets.capability, email: address, code: typed }, signal);
    if (!isObject(answer) || !isShareSecret(answer.grant) || answer.grant === secrets.capability || answer.grant === secrets.key
      || typeof answer.expiresAt !== 'number' || !Number.isSafeInteger(answer.expiresAt)) throw unexpected();
    const time = now();
    if (answer.expiresAt <= time) throw reverify();
    return { grant: answer.grant, expiresAt: Math.min(answer.expiresAt, time + SHARE_LIMITS.grantTtlMs) };
  } catch (error) { throw guestCallError(error, 'code'); }
}

export type GuestResult = Ended
  | { state: 'code'; expiresAt: number; emailCodes: boolean; reverify: boolean }
  | { state: 'ready'; expiresAt: number; restricted: boolean; skill: SharedSkill };

/** One link in one tab or dialog. A retry always rechecks access and restarts at part zero. Never replay a code. */
export class GuestLink {
  private readonly controller = new AbortController();
  private address?: string;
  private grant?: { grant: string; expiresAt: number };
  private timer?: ReturnType<typeof setTimeout>;
  private link?: { restricted: boolean; expiresAt: number; emailCodes: boolean; digest?: string };

  constructor(private readonly secrets: ShareSecrets, private readonly now = Date.now) {}

  private clearGrant() {
    clearTimeout(this.timer);
    this.grant = undefined;
  }
  close() {
    this.controller.abort();
    this.clearGrant();
    this.address = undefined;
  }
  private check() {
    this.controller.signal.throwIfAborted();
    if (this.link && this.link.expiresAt <= this.now()) throw expired();
  }
  async request(api: GuestApi, email: string) {
    this.check();
    if (!this.link?.restricted || !this.link.emailCodes) throw unexpected();
    this.clearGrant();
    if (this.address !== email) this.address = undefined;
    const sent = await requestCode(api, this.secrets, email, this.controller.signal);
    this.check();
    this.address = email;
    return sent;
  }
  async verify(api: GuestApi, code: string) {
    this.check();
    if (!this.address || !this.link) throw new ShareGuestError('INVALID_INPUT', 'Ask for a code first.');
    let verified;
    try { verified = await verifyCode(api, this.secrets, this.address, code, this.controller.signal, this.now); }
    catch (error) {
      const fault = guestCallError(error);
      // Even an unusable grant may have consumed the code. Start a fresh challenge instead of offering it again.
      if (fault.code === 'UNEXPECTED' || fault.code === 'UNAUTHENTICATED') {
        this.address = undefined;
        throw new ShareGuestError('UNAUTHENTICATED', 'Kiln couldn’t use this email confirmation. Ask for a new code.');
      }
      throw fault;
    }
    this.check();
    this.address = undefined;
    this.grant = { grant: verified.grant, expiresAt: Math.min(verified.expiresAt, this.link.expiresAt) };
    this.timer = setTimeout(() => this.clearGrant(), Math.max(0, this.grant.expiresAt - this.now()));
    this.timer.unref?.();
  }

  async open(api: GuestApi, onProgress?: (done: number, total: number) => void): Promise<GuestResult> {
    this.check();
    if (this.grant && this.grant.expiresAt <= this.now()) this.clearGrant();
    const grant = this.grant, signal = this.controller.signal;
    const challenge = (reverify: boolean): GuestResult => {
      this.clearGrant();
      this.address = undefined;
      return { state: 'code', expiresAt: this.link!.expiresAt, emailCodes: this.link!.emailCodes, reverify };
    };
    const checkAccess = () => {
      this.check();
      if (grant && (this.grant !== grant || grant.expiresAt <= this.now())) throw reverify();
    };
    try {
      const result = await openLink(api, this.secrets, grant?.grant, signal, this.now);
      signal.throwIfAborted();
      if (result.state !== 'active') { this.close(); return result; }
      const { expiresAt, restricted, emailCodes, layout } = result;
      // An issued link cannot change audience, lifetime or contents between attempts.
      const prior = this.link;
      if (prior && (prior.restricted !== restricted || prior.expiresAt !== expiresAt
        || (layout && prior.digest && prior.digest !== layout.digest))) throw unexpected();
      this.link = { expiresAt, restricted, emailCodes, digest: layout?.digest ?? prior?.digest };
      if (!layout) return challenge(Boolean(prior?.emailCodes || grant));
      onProgress?.(0, layout.parts.length);
      const skill = await fetchSharedSkill(api, this.secrets, layout, grant?.grant, onProgress, signal, checkAccess);
      checkAccess();
      this.clearGrant();
      return { state: 'ready', skill, restricted, expiresAt };
    } catch (error) {
      const fault = guestCallError(error);
      if (fault.code === 'UNAUTHENTICATED' && this.link?.restricted) return challenge(true);
      throw fault;
    }
  }
}

// Both clients use the same unauthenticated transport. A redirect must never forward a POST containing a capability, address,
// code or grant. Suppress Convex log lines (also untrusted) and give each request, including body reads, a deadline.
function guestFetch(fetchImpl: typeof fetch, signal?: AbortSignal): typeof fetch {
  return (input, init) => {
    const timeout = AbortSignal.timeout(60_000);
    return fetchImpl(input, { ...init, redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  };
}

export function guestPartFetch(siteUrl: string, fetchImpl: typeof fetch = fetch): GuestApi['part'] {
  if (checkCloudOrigin(siteUrl).problem) throw unavailable();
  const url = new URL('/shares/part', siteUrl).href;
  return (args, signal) => guestFetch(fetchImpl, signal)(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args),
  });
}

export function convexGuestApi(convexUrl: string, siteUrl: string, fetchImpl: typeof fetch = fetch): GuestApi {
  if (checkCloudOrigin(convexUrl, { convex: true }).problem) throw unavailable();
  const client = (signal?: AbortSignal) => new ConvexHttpClient(convexUrl, {
    logger: false,
    fetch: async (input, init) => {
      const response = await guestFetch(fetchImpl, signal)(input, init);
      if (response.redirected || (response.status !== 200 && response.status !== 560)) throw unavailable();
      const bytes = await readBytes(response, 64 * 1024);
      return new Response(bytes as BodyInit, { status: response.status });
    },
  });
  return {
    open: (args, signal) => client(signal).mutation(anyApi.shares.open, args),
    requestCode: (args, signal) => client(signal).action(anyApi.shares.requestCode, args),
    verifyCode: (args, signal) => client(signal).action(anyApi.shares.verifyCode, args),
    part: guestPartFetch(siteUrl, fetchImpl),
  };
}
