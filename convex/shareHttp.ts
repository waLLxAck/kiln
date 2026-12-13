/**
 * Share parts over HTTP (routed in http.ts). There are no storage URLs, and no secret is ever in a URL.
 *
 * - `PUT /shares/part?share=<shareId>&index=<n>`: an owner's device uploads one part of its open upload, with its device session
 *   token in the Authorization header. Checked like release parts: size and SHA-256 before anything is stored, then Convex's own
 *   record of the stored file (shares.ts `partTarget`, `attachPart`).
 * - `POST /shares/part` with `{ capability, grant?, index }` as JSON: a guest downloads one part. The capability (and for a
 *   restricted link, the download grant) is in the body, never the URL, so it is not in any access log. Every part checks the link
 *   again (shares.ts `guestPart`): a revoked or expired link stops at its next part whatever was fetched before.
 *
 * Guests' browsers call from the account site, so `POST` and its preflight allow exactly that origin (`KILN_ACCOUNT_SITE_URL`) and
 * no credentials; the desktop sends no Origin. Every answer is `no-store` and `no-referrer`, and errors carry Kiln's own codes and
 * messages, never a capability, grant or internal ID.
 */
import { httpAction } from './_generated/server';
import { internal } from './_generated/api';
import { accountSiteUrl } from './lib/accessConfig';
import { SHARE_LIMITS, SHARE_PART_TYPE, isShareSecret } from '../packages/protocol/shares';

const STATUS: Record<string, number> = {
  UNAUTHENTICATED: 401, DEVICE_REVOKED: 401, DEVICE_NOT_TRUSTED: 403, NOT_FOUND: 404, CONFLICT: 409, INVALID_INPUT: 400,
  LIMIT_REACHED: 413, RATE_LIMITED: 429, EXPIRED: 410, NOT_CONFIGURED: 503, UNAVAILABLE: 503, PAYMENT_REQUIRED: 402, PAUSED: 503,
};
const BASE = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
/** CORS for the account site only. */
function cors(request: Request): Record<string, string> {
  const site = accountSiteUrl(), origin = request.headers.get('origin');
  return site && origin === site ? { 'Access-Control-Allow-Origin': site, 'Access-Control-Expose-Headers': 'X-Kiln-Part-Digest', Vary: 'Origin' } : { Vary: 'Origin' };
}
const answer = (request: Request, status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { ...BASE, ...cors(request), 'Content-Type': 'application/json' } });
const refuse = (request: Request, status: number, code: string, message: string) => answer(request, status, { code, message });
function failed(request: Request, error: unknown) {
  const data = (error as { data?: unknown } | null)?.data;
  if (data && typeof data === 'object' && typeof (data as { code?: unknown }).code === 'string' && STATUS[(data as { code: string }).code]) {
    const { code, message } = data as { code: string; message?: unknown };
    return refuse(request, STATUS[code], code, typeof message === 'string' ? message.slice(0, 300) : 'Refused.');
  }
  return refuse(request, 500, 'UNAVAILABLE', 'Kiln Cloud couldn’t handle this request. Try again.');
}
const ID = /^[A-Za-z0-9]{10,64}$/, INDEX = /^(0|[1-9][0-9]{0,2})$/;
const hex = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, '0')).join('');

const uploadPart = httpAction(async (ctx, request) => {
  const params = new URL(request.url).searchParams;
  const shareId = params.get('share') ?? '', indexText = params.get('index') ?? '';
  if (!ID.test(shareId) || !INDEX.test(indexText)) return refuse(request, 400, 'INVALID_INPUT', 'Name an upload and a part.');
  const declared = request.headers.get('content-length');
  if (declared !== null && !(Number(declared) <= SHARE_LIMITS.partBytes)) return refuse(request, 413, 'LIMIT_REACHED', 'A share part is at most 4 MiB.');
  try {
    const target = await ctx.runMutation(internal.shares.partTarget, { shareId, index: Number(indexText) });
    const body = await request.arrayBuffer();
    if (body.byteLength !== target.size) return refuse(request, 400, 'INVALID_INPUT', 'The part has the wrong size.');
    if (hex(await crypto.subtle.digest('SHA-256', body)) !== target.digest) return refuse(request, 400, 'INVALID_INPUT', 'The part doesn’t match its digest.');
    const storageId = await ctx.storage.store(new Blob([body], { type: SHARE_PART_TYPE }));
    try {
      return answer(request, 200, await ctx.runMutation(internal.shares.attachPart, { shareId, index: Number(indexText), storageId }));
    } catch (error) {
      await ctx.storage.delete(storageId).catch(() => {});
      throw error;
    }
  } catch (error) { return failed(request, error); }
});

const downloadPart = httpAction(async (ctx, request) => {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > 1024) return refuse(request, 413, 'LIMIT_REACHED', 'Too large.');
  let body: { capability?: unknown; grant?: unknown; index?: unknown };
  try {
    const text = await request.text();
    if (text.length > 1024) return refuse(request, 413, 'LIMIT_REACHED', 'Too large.');
    body = JSON.parse(text);
  } catch { return refuse(request, 400, 'INVALID_INPUT', 'Send the link and a part.'); }
  if (!body || typeof body !== 'object' || !isShareSecret(body.capability) || !Number.isInteger(body.index) || (body.grant !== undefined && !isShareSecret(body.grant))) return refuse(request, 400, 'INVALID_INPUT', 'Send the link and a part.');
  try {
    const source = await ctx.runMutation(internal.shares.guestPart, { capability: body.capability, index: body.index as number, ...(typeof body.grant === 'string' ? { grant: body.grant } : {}) });
    const blob = await ctx.storage.get(source.storageId);
    if (!blob || blob.size !== source.size) return refuse(request, 404, 'NOT_FOUND', 'This part is missing. Ask for a new link.');
    return new Response(blob, { status: 200, headers: { ...BASE, ...cors(request), 'Content-Type': 'application/octet-stream', 'Content-Length': String(source.size), 'X-Kiln-Part-Digest': source.digest } });
  } catch (error) { return failed(request, error); }
});

const preflight = httpAction(async (_ctx, request) => {
  const site = accountSiteUrl(), origin = request.headers.get('origin');
  if (!site || origin !== site) return new Response(null, { status: 403, headers: { ...BASE, Vary: 'Origin' } });
  return new Response(null, { status: 204, headers: { ...BASE, 'Access-Control-Allow-Origin': site, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600', Vary: 'Origin' } });
});

/** Spread into http.ts. */
export const shareRoutes = [
  { path: '/shares/part', method: 'PUT' as const, handler: uploadPart },
  { path: '/shares/part', method: 'POST' as const, handler: downloadPart },
  { path: '/shares/part', method: 'OPTIONS' as const, handler: preflight },
];
