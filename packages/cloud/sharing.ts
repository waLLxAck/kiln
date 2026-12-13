/**
 * Making and managing guest share links from the desktop (docs/KILN_CLOUD_SHARING.md). Runs in the Electron main process with
 * this machine's device session (CloudService `ownerSession`), which only a trusted machine of a paying account can use to make a
 * link; listing and revoking need a trusted machine only.
 *
 * A link's two secrets are made here, fresh for every link, independent of every account, library and device key. The snapshot
 * is encoded and sealed here (protocol/shares.ts) and only its ciphertext leaves the machine, in parts, over the device's
 * authenticated part route. Kiln Cloud learns the verifier of the read capability, never the capability or the key. The link
 * exists only in the answer of `createShare`: Kiln never stores it.
 */
import { checkCloudOrigin } from './origins.mjs';
import { z } from 'zod';
import {
  SHARE_LIMITS, capabilityVerifier, encodeSharedSkill, newShareSecrets, sealShare, shareLayout, shareLink, type SharedSkill,
} from '../protocol/shares';
import { cloudErrorCode, cloudErrorMessage, type CloudTransport } from './transport';

export class ShareError extends Error { constructor(readonly code: string, message: string) { super(message); this.name = 'ShareError'; } }
export function asShareError(error: unknown): ShareError {
  if (error instanceof ShareError) return error;
  if (error instanceof z.ZodError) return new ShareError('UNEXPECTED', 'Kiln Cloud sent an unexpected answer.');
  const code = cloudErrorCode(error);
  if (code) return new ShareError(code, cloudErrorMessage(error));
  return new ShareError('UNAVAILABLE', 'Kiln Cloud could not be reached. Try again.');
}

/** What the owner side needs: the live connection as this device, and its current session token for part uploads. */
export type OwnerSession = { transport: CloudTransport; token: () => Promise<string | null>; siteUrl: string; accountUrl: string };
export type OwnerPut = (request: { shareId: string; index: number; body: Uint8Array; token: string }) => Promise<Response>;

/** Part uploads over fetch to the deployment's site: the token only in the Authorization header, no redirects, no cache. */
export function ownerPut(siteUrl: string, fetchImpl: typeof fetch = fetch): OwnerPut {
  if (checkCloudOrigin(siteUrl).problem) throw new ShareError('NOT_CONFIGURED', 'Kiln Cloud’s site URL must be an HTTPS origin.');
  return request => {
    const url = new URL('/shares/part', siteUrl);
    url.searchParams.set('share', request.shareId); url.searchParams.set('index', String(request.index));
    return fetchImpl(url, { method: 'PUT', redirect: 'error', cache: 'no-store', credentials: 'omit', headers: { Authorization: `Bearer ${request.token}`, 'Content-Type': 'application/octet-stream' }, body: request.body as unknown as BodyInit });
  };
}

const settingsAnswer = z.object({ canShare: z.boolean(), emailCodes: z.boolean(), lifetimeDays: z.array(z.number().int().positive()).max(20), defaultLifetimeDays: z.number().int().positive(), maxBytes: z.number().int().positive() });
export type ShareSettings = z.infer<typeof settingsAnswer>;
const beginAnswer = z.object({ shareId: z.string().regex(/^[A-Za-z0-9]{10,64}$/), uploadExpiresAt: z.number(), partBytes: z.literal(SHARE_LIMITS.partBytes) });
const finishAnswer = z.object({ shareId: z.string(), expiresAt: z.number() });
const listed = z.object({
  shareId: z.string().regex(/^[A-Za-z0-9]{10,64}$/), state: z.enum(['uploading', 'active', 'expired', 'revoked', 'unavailable']), restricted: z.boolean(), size: z.number(),
  createdAt: z.number(), expiresAt: z.number(), revokedAt: z.number().nullable(), opens: z.number(), downloads: z.number(), lastOpenedAt: z.number().nullable(), mine: z.boolean(),
});
export type ListedShare = z.infer<typeof listed>;
const listAnswer = z.object({
  active: z.array(listed).max(SHARE_LIMITS.maxShares), history: z.array(listed).max(SHARE_LIMITS.listHistory),
  olderHistory: z.boolean(), truncated: z.boolean(),
});
export type ShareList = z.infer<typeof listAnswer>;

export async function shareSettings(session: OwnerSession): Promise<ShareSettings> {
  try { return settingsAnswer.parse(await session.transport.query('shares:settings', {})); } catch (error) { throw asShareError(error); }
}
/** Every working link of the account (however long its history) and its most recently ended ones. */
export async function listShares(session: OwnerSession): Promise<ShareList> {
  try { return listAnswer.parse(await session.transport.query('shares:list', {})); } catch (error) { throw asShareError(error); }
}
export async function revokeShare(session: OwnerSession, shareId: string) {
  if (!/^[A-Za-z0-9]{10,64}$/.test(shareId)) throw new ShareError('INVALID_INPUT', 'No such link.');
  try { return z.object({ shareId: z.string(), state: z.literal('revoked'), revokedAt: z.number() }).parse(await session.transport.mutation('shares:revoke', { shareId })); }
  catch (error) { throw asShareError(error); }
}

export type CreateOptions = {
  session: OwnerSession; put: OwnerPut; skill: SharedSkill;
  lifetimeMs: number;
  /** The one address allowed to open it, or null for anyone with the link. */
  email: string | null;
  attempts?: number; retryMs?: number;
  random?: (length: number) => Uint8Array;
  /**
   * Throws (a ShareError) when the link is no longer wanted: the session, account or library it was asked for has changed. Asked
   * before reserving room, before every part and before finishing; an upload stopped this way is given up.
   */
  check?: () => void;
};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Seals the snapshot for a new link, uploads it and makes the link work. Returns the link (to be shown or copied once, never
 * stored) with what Kiln Cloud recorded. Anything that fails after the upload started gives the upload up, so nothing is left.
 */
export async function createShare(options: CreateOptions): Promise<{ link: string; shareId: string; expiresAt: number; restricted: boolean; size: number }> {
  const { session } = options;
  const secrets = newShareSecrets(options.random);
  let sealed: Uint8Array;
  try { sealed = await sealShare(encodeSharedSkill(options.skill), secrets, options.random); }
  catch (error) { throw new ShareError((error as { code?: string }).code ?? 'SHARE_INVALID', error instanceof Error ? error.message : 'This skill can’t be shared.'); }
  const layout = shareLayout(sealed);
  options.check?.();
  let begun: z.infer<typeof beginAnswer>;
  try {
    begun = beginAnswer.parse(await session.transport.mutation('shares:begin', {
      verifier: capabilityVerifier(secrets.capability), size: layout.size, parts: layout.parts.map(p => p.sha256), digest: layout.digest,
      lifetimeMs: options.lifetimeMs, email: options.email,
    }));
  } catch (error) { throw asShareError(error); }
  try {
    for (let index = 0; index < layout.parts.length; index++) await upload(options, begun.shareId, index, layout.parts[index].bytes);
    options.check?.();
    const done = finishAnswer.parse(await session.transport.mutation('shares:finish', { shareId: begun.shareId }));
    return { link: shareLink(session.accountUrl, secrets), shareId: begun.shareId, expiresAt: done.expiresAt, restricted: options.email !== null, size: layout.size };
  } catch (error) {
    await session.transport.mutation('shares:abandon', { shareId: begun.shareId }).catch(() => {});
    throw asShareError(error);
  }
}

async function upload(options: CreateOptions, shareId: string, index: number, body: Uint8Array) {
  const attempts = options.attempts ?? 4, base = options.retryMs ?? 500;
  for (let attempt = 1; ; attempt++) {
    options.check?.();
    const token = await options.session.token();
    options.check?.();
    if (!token) throw new ShareError('UNAUTHENTICATED', 'This machine has no Kiln Cloud session. Connect and try again.');
    let response: Response | null = null;
    try { response = await options.put({ shareId, index, body, token }); } catch { response = null; }
    if (response?.ok) return;
    const retry = !response || response.status === 429 || response.status >= 500;
    if (!retry || attempt >= attempts) {
      if (!response) throw new ShareError('UNAVAILABLE', 'Kiln Cloud could not be reached. Try again.');
      const answer = await response.json().catch(() => null) as { code?: unknown; message?: unknown } | null;
      throw new ShareError(typeof answer?.code === 'string' ? answer.code : 'UNAVAILABLE', typeof answer?.message === 'string' ? answer.message.slice(0, 300) : `Kiln Cloud answered ${response.status}.`);
    }
    await sleep(base * 2 ** (attempt - 1));
  }
}
