/**
 * Release parts over authenticated HTTP (routed in http.ts). There are no storage URLs: Convex never hands out a link to a part,
 * and nothing in a URL here is a credential. The device's short session token travels only in the Authorization header, and
 * every request is checked live (convex/releases.ts `partTarget`, `partSource`), so a removed device is refused at its next
 * request even with a token that has not expired.
 *
 * - `PUT /releases/part?upload=<uploadId>&index=<n>`: one part of an open upload, at most `RELEASE_LIMITS.partBytes`. The body
 *   must be exactly the declared size and SHA-256 before anything is stored; then Convex's own record of the stored file is
 *   checked again (`attachPart`). A part that can't be recorded is deleted at once.
 * - `GET /releases/part?release=<releaseId>&index=<n>`: one part of a release in the caller's account, never cached. Another
 *   account's release reads as missing.
 *
 * Errors answer `{ code, message }` with Kiln's own codes (lib/access.ts) and never echo a token or internal detail.
 */
import { httpAction } from './_generated/server';
import { internal } from './_generated/api';
import { RELEASE_LIMITS, RELEASE_PART_TYPE } from '../packages/protocol/releases';

const STATUS: Record<string, number> = {
  UNAUTHENTICATED: 401, DEVICE_REVOKED: 401, DEVICE_NOT_TRUSTED: 403, NOT_FOUND: 404, CONFLICT: 409, INVALID_INPUT: 400,
  INVALID_SIGNATURE: 400, LIMIT_REACHED: 413, RATE_LIMITED: 429, EXPIRED: 410, NOT_CONFIGURED: 503, UNAVAILABLE: 503,
  // Billing and operator refusals (lib/policy.ts): 402 so a client can tell "subscribe" from "try later" (503).
  PAYMENT_REQUIRED: 402, PAUSED: 503,
};
const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers });
const refuse = (status: number, code: string, message: string) => answer(status, { code, message });
/** Kiln's own refusals keep their code and message; anything else is a generic failure. */
function failed(error: unknown) {
  const data = (error as { data?: unknown } | null)?.data;
  if (data && typeof data === 'object' && typeof (data as { code?: unknown }).code === 'string' && STATUS[(data as { code: string }).code]) {
    const { code, message } = data as { code: string; message?: unknown };
    return refuse(STATUS[code], code, typeof message === 'string' ? message.slice(0, 300) : 'Refused.');
  }
  return refuse(500, 'UNAVAILABLE', 'Kiln Cloud couldn’t handle this request. Try again.');
}
const ID = /^[A-Za-z0-9]{10,64}$/, RELEASE = /^[a-f0-9]{32}$/, INDEX = /^(0|[1-9][0-9]{0,2})$/;
const hex = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, '0')).join('');

const uploadPart = httpAction(async (ctx, request) => {
  const params = new URL(request.url).searchParams;
  const uploadId = params.get('upload') ?? '', indexText = params.get('index') ?? '';
  if (!ID.test(uploadId) || !INDEX.test(indexText)) return refuse(400, 'INVALID_INPUT', 'Name an upload and a part.');
  const declared = request.headers.get('content-length');
  if (declared !== null && !(Number(declared) <= RELEASE_LIMITS.partBytes)) return refuse(413, 'LIMIT_REACHED', 'A release part is at most 4 MiB.');
  try {
    // Who may write this part, before its body is read.
    const target = await ctx.runMutation(internal.releases.partTarget, { uploadId, index: Number(indexText) });
    const body = await request.arrayBuffer();
    if (body.byteLength !== target.size) return refuse(400, 'INVALID_INPUT', 'The part has the wrong size.');
    if (hex(await crypto.subtle.digest('SHA-256', body)) !== target.digest) return refuse(400, 'INVALID_INPUT', 'The part doesn’t match its digest.');
    const storageId = await ctx.storage.store(new Blob([body], { type: RELEASE_PART_TYPE }));
    try {
      return answer(200, await ctx.runMutation(internal.releases.attachPart, { uploadId, index: Number(indexText), storageId }));
    } catch (error) {
      // Not recorded (the device was removed, the key changed or the upload expired meanwhile): no file is left behind.
      await ctx.storage.delete(storageId).catch(() => {});
      throw error;
    }
  } catch (error) { return failed(error); }
});

const downloadPart = httpAction(async (ctx, request) => {
  const params = new URL(request.url).searchParams;
  const releaseId = params.get('release') ?? '', indexText = params.get('index') ?? '';
  if (!RELEASE.test(releaseId) || !INDEX.test(indexText)) return refuse(400, 'INVALID_INPUT', 'Name a release and a part.');
  try {
    const source = await ctx.runMutation(internal.releases.partSource, { releaseId, index: Number(indexText) });
    const blob = await ctx.storage.get(source.storageId);
    if (!blob || blob.size !== source.size) return refuse(404, 'NOT_FOUND', 'No such release in this account.');
    return new Response(blob, { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(source.size), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Kiln-Part-Digest': source.digest } });
  } catch (error) { return failed(error); }
});

/** Spread into http.ts. */
export const releaseRoutes = [
  { path: '/releases/part', method: 'PUT' as const, handler: uploadPart },
  { path: '/releases/part', method: 'GET' as const, handler: downloadPart },
];
