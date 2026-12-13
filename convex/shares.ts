/**
 * Guest sharing (docs/KILN_CLOUD_SHARING.md): a private, expiring link to one encrypted skill snapshot, opened without a Kiln
 * account, optionally only by one email address.
 *
 * Owners are trusted devices of a paying account. They reserve room for a snapshot (`begin`), upload its parts over authenticated
 * HTTP (shareHttp.ts, `partTarget`/`attachPart`), and `finish`; they can list their account's links and revoke any of them, whatever
 * billing says. Guests hold only the link: its read capability finds the share by verifier (`open`), and each part is fetched with
 * it again (`guestPart`), so revocation, expiry, the creating device's removal and the owner's access are checked on every request,
 * not once per visit. A restricted link answers nothing about its snapshot until the guest proves the address with a one-time code
 * (`requestCode`, `verifyCode`), which earns a short download grant.
 *
 * The server never holds the capability, the decryption key, the address or a code: only their verifiers (lib/shareKeys.ts).
 *
 * Mutations here never throw to record a failure. Convex rolls a throwing mutation back, counters included, so wrong codes and
 * code requests return an outcome instead and the action that called them answers the guest.
 */
import { v } from 'convex/values';
import { action, internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { deviceAccess, fail, rateLimit, type DeviceAccess } from './lib/access';
import { entitlementForAccount } from './lib/entitlements';
import { meter, requireHostedAccess, requireStorageRoom } from './lib/policy';
import { codeVerifierOf, emailKeyOf, emailSettings, sameHex, sealDelivery } from './lib/shareKeys';
import { SHARE_LIMITS, SHARE_PART_TYPE, capabilityVerifier, grantVerifier, isHex64, isShareSecret, normaliseShareCode, normaliseShareEmail, shareCodeFrom, shareLayoutProblem, sharePartSizes } from '../packages/protocol/shares';
import { storageShaHex } from '../packages/protocol/releases';
import { toBase64Url } from '../packages/protocol/cloud';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const NO_LINK = 'This link doesn’t open anything. Check that you copied all of it, or ask for a new one.';
const MESSAGES = {
  revoked: 'The person who shared this link turned it off.',
  expired: 'This link has expired. Ask the person who shared it for a new one.',
  unavailable: 'This link isn’t available any more. Ask the person who shared it for a new one.',
} as const;
const NO_UPLOAD = 'No such upload. Share the skill again.';

export function shareQuotaBytes() {
  const raw = Number(process.env.KILN_SHARE_QUOTA_BYTES ?? '');
  return Number.isSafeInteger(raw) && raw >= 1 ? raw : SHARE_LIMITS.accountBytes;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Usage and storage

async function usageOf(ctx: MutationCtx, accountId: Id<'accounts'>) {
  const row = await ctx.db.query('shareUsage').withIndex('by_account', q => q.eq('accountId', accountId)).unique();
  if (row) return row;
  const id = await ctx.db.insert('shareUsage', { accountId, storedBytes: 0, reservedBytes: 0, live: 0, uploads: 0 });
  return (await ctx.db.get(id))!;
}
type Delta = Partial<Record<'storedBytes' | 'reservedBytes' | 'live' | 'uploads', number>>;
export async function adjustShareUsage(ctx: MutationCtx, accountId: Id<'accounts'>, delta: Delta) {
  const usage = await usageOf(ctx, accountId);
  const next = { ...usage };
  for (const [key, change] of Object.entries(delta) as [keyof Delta, number][]) next[key] = Math.max(0, usage[key] + change);
  await ctx.db.patch(usage._id, { storedBytes: next.storedBytes, reservedBytes: next.reservedBytes, live: next.live, uploads: next.uploads });
}
/** A stored file is exactly the declared part: a share part, the right size, and the SHA-256 Convex computed matches. */
async function storedAs(ctx: QueryCtx, storageId: Id<'_storage'>, size: number, digest: string) {
  const file = await ctx.db.system.get(storageId);
  return Boolean(file) && file!.size === size && file!.contentType === SHARE_PART_TYPE && storageShaHex(file!.sha256) === digest;
}
/** Deletes up to `budget.files` of a share's parts. True when none are left. */
export async function dropShareParts(ctx: MutationCtx, shareId: Id<'shares'>, budget: { files: number } = { files: SHARE_LIMITS.maxParts }) {
  const parts = await ctx.db.query('shareParts').withIndex('by_share', q => q.eq('shareId', shareId)).take(budget.files + 1);
  const batch = parts.slice(0, budget.files);
  for (const part of batch) {
    if (await ctx.db.system.get(part.storageId)) await ctx.storage.delete(part.storageId);
    await ctx.db.delete(part._id);
  }
  budget.files -= batch.length;
  return parts.length === batch.length;
}
/** Codes and grants of a share: none of them may open anything once it is revoked, expired or gone. */
export async function dropShareSecrets(ctx: MutationCtx, shareId: Id<'shares'>) {
  for (const row of await ctx.db.query('shareCodes').withIndex('by_share', q => q.eq('shareId', shareId)).collect()) await ctx.db.delete(row._id);
  for (const row of await ctx.db.query('shareGrants').withIndex('by_share', q => q.eq('shareId', shareId)).collect()) await ctx.db.delete(row._id);
}
/** Ends a finished share's storage: its parts go and its bytes stop counting. The record stays, for its owner's list. */
export async function purgeShare(ctx: MutationCtx, share: Doc<'shares'>, budget?: { files: number }) {
  if (share.purged || share.status === 'uploading') return true;
  if (!await dropShareParts(ctx, share._id, budget)) return false;
  await dropShareSecrets(ctx, share._id);
  await ctx.db.patch(share._id, { purged: true });
  await adjustShareUsage(ctx, share.accountId, { storedBytes: -share.size, live: -1 });
  return true;
}
/** Removes an upload that never finished, and frees what it reserved. */
export async function dropUpload(ctx: MutationCtx, share: Doc<'shares'>, budget?: { files: number }) {
  if (!await dropShareParts(ctx, share._id, budget)) return false;
  await dropShareSecrets(ctx, share._id);
  await ctx.db.delete(share._id);
  await adjustShareUsage(ctx, share.accountId, { reservedBytes: -share.size, uploads: -1, live: -1 });
  return true;
}

/**
 * A fixed-window counter like lib/access.ts `rateLimit`, in the same table, that answers false over the limit instead of throwing:
 * for limits whose refusal must look like success (email codes), and so the count is kept.
 */
async function withinLimit(ctx: MutationCtx, key: string, max: number, windowMs: number) {
  const now = Date.now(), row = await ctx.db.query('rateLimits').withIndex('by_key', q => q.eq('key', key)).unique();
  if (!row || now - row.windowStart >= windowMs) {
    const window = { windowStart: now, count: 1, expiresAt: now + windowMs };
    if (row) await ctx.db.patch(row._id, window); else await ctx.db.insert('rateLimits', { key, ...window });
    return true;
  }
  if (row.count >= max) return false;
  await ctx.db.patch(row._id, { count: row.count + 1 });
  return true;
}

// ---------------------------------------------------------------------------------------------------------------------------
// States

export type ShareState = 'uploading' | 'active' | 'expired' | 'revoked' | 'unavailable';
/**
 * What a share is now. Revocation wins over expiry, so a revoked link never reads as merely expired. A link whose creating device
 * was removed, or whose owner can no longer download from Kiln Cloud, is unavailable: it doesn't open, and says nothing about why.
 */
async function stateOf(ctx: QueryCtx, share: Doc<'shares'>, now: number): Promise<ShareState> {
  if (share.status === 'revoked') return 'revoked';
  if (share.expiresAt <= now || share.purged) return 'expired';
  if (share.status === 'uploading') return 'uploading';
  const device = await ctx.db.get(share.deviceId), account = await ctx.db.get(share.accountId);
  if (!device || device.status === 'revoked' || device.accountId !== share.accountId || !account) return 'unavailable';
  if (!(await entitlementForAccount(ctx, account)).can.read) return 'unavailable';
  return 'active';
}
/** The finished share a capability opens, or NOT_FOUND. An unfinished upload doesn't exist for guests. */
async function linked(ctx: QueryCtx, capability: string) {
  if (!isShareSecret(capability)) return fail('NOT_FOUND', NO_LINK);
  return byVerifier(ctx, capabilityVerifier(capability));
}
async function byVerifier(ctx: QueryCtx, verifier: string) {
  const share = isHex64(verifier) ? await ctx.db.query('shares').withIndex('by_verifier', q => q.eq('verifier', verifier)).unique() : null;
  return share && share.status !== 'uploading' ? share : fail('NOT_FOUND', NO_LINK);
}
/** Throws for anything but an active link, with what a guest should know. */
function requireActive(state: ShareState) {
  if (state === 'active') return;
  if (state === 'revoked' || state === 'expired') fail('EXPIRED', MESSAGES[state]);
  fail('UNAVAILABLE', MESSAGES.unavailable);
}
/** A guest may download: the link is not restricted, or the grant is this link's and still valid. */
async function granted(ctx: QueryCtx, share: Doc<'shares'>, grant: string | undefined, now: number) {
  if (!share.emailKey) return true;
  if (!isShareSecret(grant)) return false;
  const row = await ctx.db.query('shareGrants').withIndex('by_verifier', q => q.eq('verifier', grantVerifier(grant))).unique();
  return Boolean(row && row.shareId === share._id && row.expiresAt > now);
}

// ---------------------------------------------------------------------------------------------------------------------------
// Owners

/** What this deployment offers a sender, for the Share dialog. */
export const settings = query({
  args: {},
  handler: async ctx => {
    const { account } = await deviceAccess(ctx, 'trusted');
    const entitlement = await entitlementForAccount(ctx, account);
    return {
      canShare: entitlement.can.publish,
      emailCodes: Boolean(emailSettings()),
      lifetimeDays: [...SHARE_LIMITS.lifetimeDays], defaultLifetimeDays: SHARE_LIMITS.defaultLifetimeDays,
      maxBytes: SHARE_LIMITS.maxBytes,
    };
  },
});

export const begin = mutation({
  args: { verifier: v.string(), size: v.number(), parts: v.array(v.string()), digest: v.string(), lifetimeMs: v.number(), email: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const { account, device } = await deviceAccess(ctx, 'trusted');
    // The policy hook: only an account that may store new things in Kiln Cloud makes links, while uploads aren't paused and the
    // account isn't being deleted (lib/policy.ts). Guests need no account at all.
    const { entitlement } = await requireHostedAccess(ctx, account, 'share.write');
    if (!isHex64(args.verifier)) fail('INVALID_INPUT', 'The link is not valid. Share the skill again.');
    const problem = shareLayoutProblem(args.size, args.parts, args.digest);
    if (problem) fail('INVALID_INPUT', problem);
    if (!Number.isSafeInteger(args.lifetimeMs) || args.lifetimeMs < SHARE_LIMITS.minLifetimeMs || args.lifetimeMs > SHARE_LIMITS.maxLifetimeMs) fail('INVALID_INPUT', 'A link lives between one hour and 30 days.');
    let emailKey: string | null = null;
    if (args.email !== null) {
      const email = normaliseShareEmail(args.email);
      if (!email) return fail('INVALID_INPUT', 'Enter one email address, like name@example.com.');
      // Never a restriction that can't be met: without email codes, nobody could open it.
      if (!emailSettings()) fail('NOT_CONFIGURED', 'This Kiln Cloud can’t send email codes, so a link can’t be limited to one address. Share it without the restriction, or ask its operator to set email up.');
      emailKey = emailKeyOf(email);
    }
    await rateLimit(ctx, `share.begin:${device._id}`, SHARE_LIMITS.beginsPerMinute, MINUTE);
    if (await ctx.db.query('shares').withIndex('by_verifier', q => q.eq('verifier', args.verifier)).first()) fail('CONFLICT', 'This link was already used. Share the skill again.');
    const usage = await usageOf(ctx, account._id);
    if (usage.uploads >= SHARE_LIMITS.maxOpenUploads) fail('LIMIT_REACHED', 'Too many links are being made in this account right now. Wait for them to finish.');
    if (usage.live >= SHARE_LIMITS.maxShares) fail('LIMIT_REACHED', `This account has ${SHARE_LIMITS.maxShares} working links, the most it can keep. Revoke some first.`);
    // Reserved now, in the same transaction as the check, so concurrent uploads can't overfill the allowance together.
    if (usage.storedBytes + usage.reservedBytes + args.size > shareQuotaBytes()) fail('LIMIT_REACHED', 'Links in this account use all the space they can. Revoke some first.');
    // The plan's storage covers links and releases together, checked in this same transaction.
    await requireStorageRoom(ctx, account._id, entitlement, args.size);
    await ctx.db.patch(usage._id, { reservedBytes: usage.reservedBytes + args.size, uploads: usage.uploads + 1, live: usage.live + 1 });
    const now = Date.now(), uploadExpiresAt = now + SHARE_LIMITS.uploadTtlMs;
    const shareId = await ctx.db.insert('shares', {
      accountId: account._id, deviceId: device._id, verifier: args.verifier, status: 'uploading', size: args.size, parts: args.parts, digest: args.digest,
      lifetimeMs: args.lifetimeMs, emailKey, createdAt: now, uploadExpiresAt, expiresAt: uploadExpiresAt + args.lifetimeMs, purged: false, opens: 0, downloads: 0,
    });
    return { shareId, uploadExpiresAt, partBytes: SHARE_LIMITS.partBytes };
  },
});

/** The caller's own upload, still open. Another device's or account's reads as missing. */
async function ownUpload(ctx: QueryCtx, access: DeviceAccess, raw: string): Promise<Doc<'shares'>> {
  const id = ctx.db.normalizeId('shares', raw), share = id ? await ctx.db.get(id) : null;
  if (!share || share.accountId !== access.account._id || share.deviceId !== access.device._id || share.status !== 'uploading' || share.uploadExpiresAt <= Date.now()) return fail('NOT_FOUND', NO_UPLOAD);
  return share;
}
const partIndex = (share: Doc<'shares'>, index: number) => {
  const sizes = sharePartSizes(share.size)!;
  if (!Number.isInteger(index) || index < 0 || index >= sizes.length) fail('INVALID_INPUT', 'No such part.');
  return sizes;
};

/** Before the upload route reads a part's body: the caller may write this part. Counts against the device's part allowance. */
export const partTarget = internalMutation({
  args: { shareId: v.string(), index: v.number() },
  handler: async (ctx, args) => {
    const access = await deviceAccess(ctx, 'trusted');
    const share = await ownUpload(ctx, access, args.shareId);
    await requireHostedAccess(ctx, access.account, 'share.write', { since: share.createdAt });
    const sizes = partIndex(share, args.index);
    await rateLimit(ctx, `share.part:${access.device._id}`, SHARE_LIMITS.partWritesPerMinute, MINUTE);
    return { size: sizes[args.index], digest: share.parts[args.index] };
  },
});

/** Records a part the upload route stored, after checking everything again against Convex's own record of the file. */
export const attachPart = internalMutation({
  args: { shareId: v.string(), index: v.number(), storageId: v.id('_storage') },
  handler: async (ctx, args) => {
    const access = await deviceAccess(ctx, 'trusted');
    const share = await ownUpload(ctx, access, args.shareId);
    await requireHostedAccess(ctx, access.account, 'share.write', { since: share.createdAt });
    const sizes = partIndex(share, args.index);
    if (!await storedAs(ctx, args.storageId, sizes[args.index], share.parts[args.index])) fail('INVALID_INPUT', 'The stored part doesn’t match its declared size and digest.');
    if (await ctx.db.query('shareParts').withIndex('by_storage', q => q.eq('storageId', args.storageId)).first()) fail('CONFLICT', 'That file already belongs to a link.');
    const existing = await ctx.db.query('shareParts').withIndex('by_share', q => q.eq('shareId', share._id).eq('index', args.index)).unique();
    if (existing) {
      await ctx.storage.delete(existing.storageId);
      await ctx.db.patch(existing._id, { storageId: args.storageId, size: sizes[args.index] });
    } else await ctx.db.insert('shareParts', { shareId: share._id, index: args.index, storageId: args.storageId, size: sizes[args.index] });
    const received = await ctx.db.query('shareParts').withIndex('by_share', q => q.eq('shareId', share._id)).collect();
    return { index: args.index, received: received.length, parts: sizes.length };
  },
});

/** Makes the link work: every part is stored as declared. It expires its lifetime from now. */
export const finish = mutation({
  args: { shareId: v.string() },
  handler: async (ctx, args) => {
    const access = await deviceAccess(ctx, 'trusted');
    const share = await ownUpload(ctx, access, args.shareId);
    // Started before access last resumed (a lapse, a pause): never activated afterwards. The desktop shares again.
    await requireHostedAccess(ctx, access.account, 'share.write', { since: share.createdAt });
    const sizes = sharePartSizes(share.size)!;
    const parts = await ctx.db.query('shareParts').withIndex('by_share', q => q.eq('shareId', share._id)).collect();
    if (parts.length !== sizes.length) fail('CONFLICT', 'Some of the skill hasn’t been uploaded yet.');
    for (const part of parts) if (!await storedAs(ctx, part.storageId, sizes[part.index], share.parts[part.index])) fail('CONFLICT', 'A stored part doesn’t match. Share the skill again.');
    const now = Date.now(), expiresAt = now + share.lifetimeMs;
    await ctx.db.patch(share._id, { status: 'active', activatedAt: now, expiresAt });
    await adjustShareUsage(ctx, share.accountId, { reservedBytes: -share.size, storedBytes: share.size, uploads: -1 });
    return { shareId: share._id, expiresAt };
  },
});

/** Gives up an unfinished upload: its parts go and its reservation is freed at once. */
export const abandon = mutation({
  args: { shareId: v.string() },
  handler: async (ctx, args) => {
    const access = await deviceAccess(ctx, 'any');
    const id = ctx.db.normalizeId('shares', args.shareId), share = id ? await ctx.db.get(id) : null;
    if (!share || share.accountId !== access.account._id || share.deviceId !== access.device._id || share.status !== 'uploading') return { abandoned: false };
    await dropUpload(ctx, share);
    return { abandoned: true };
  },
});

/**
 * The account's links: every one that still works for its time (active or unavailable, newest first), however much history the
 * account has, and the most recently ended ones (expired or revoked). Both are read by index and bounded: working links can't
 * exceed `maxShares` (`begin` refuses more), history is `listHistory`. Unfinished uploads aren't links yet and aren't listed.
 * Never the address, the link or anything about the skill: the desktop that made a link keeps its own note of what it was.
 */
export const list = query({
  args: {},
  handler: async ctx => {
    const { account, device } = await deviceAccess(ctx, 'trusted');
    const now = Date.now();
    const working = await ctx.db.query('shares').withIndex('by_account_status', q => q.eq('accountId', account._id).eq('status', 'active').gt('expiresAt', now)).take(SHARE_LIMITS.maxShares + 1);
    const expired = await ctx.db.query('shares').withIndex('by_account_status', q => q.eq('accountId', account._id).eq('status', 'active').lte('expiresAt', now)).order('desc').take(SHARE_LIMITS.listHistory + 1);
    const revoked = await ctx.db.query('shares').withIndex('by_account_status', q => q.eq('accountId', account._id).eq('status', 'revoked')).order('desc').take(SHARE_LIMITS.listHistory + 1);
    // One look at the account's access and at each creating device, not one per link.
    const canRead = (await entitlementForAccount(ctx, account)).can.read, devices = new Map<string, boolean>();
    const deviceWorks = async (share: Doc<'shares'>) => {
      if (!devices.has(share.deviceId)) { const made = await ctx.db.get(share.deviceId); devices.set(share.deviceId, Boolean(made && made.status !== 'revoked' && made.accountId === account._id)); }
      return devices.get(share.deviceId)!;
    };
    const row = async (share: Doc<'shares'>) => {
      const state: ShareState = share.status === 'revoked' ? 'revoked' : share.expiresAt <= now || share.purged ? 'expired' : await deviceWorks(share) && canRead ? 'active' : 'unavailable';
      return {
        shareId: share._id as string, state, restricted: share.emailKey !== null, size: share.size,
        createdAt: share.createdAt, expiresAt: share.expiresAt, revokedAt: share.revokedAt ?? null,
        opens: share.opens, downloads: share.downloads, lastOpenedAt: share.lastOpenedAt ?? null, mine: share.deviceId === device._id,
      };
    };
    const active = [];
    for (const share of working.slice(0, SHARE_LIMITS.maxShares).sort((a, b) => b.createdAt - a.createdAt)) active.push(await row(share));
    const ended = [...expired.slice(0, SHARE_LIMITS.listHistory), ...revoked.slice(0, SHARE_LIMITS.listHistory)]
      .sort((a, b) => (b.revokedAt ?? b.expiresAt) - (a.revokedAt ?? a.expiresAt)).slice(0, SHARE_LIMITS.listHistory);
    const history = [];
    for (const share of ended) history.push(await row(share));
    return {
      active, history,
      /** Older ended links exist that aren't listed. */
      olderHistory: expired.length + revoked.length > SHARE_LIMITS.listHistory,
      /** Never expected: more working links than an account may have. The list is then not complete. */
      truncated: working.length > SHARE_LIMITS.maxShares,
    };
  },
});

/**
 * Turns a link off at once: nobody can open it or download another part, codes and grants go, and so do its stored parts.
 * Any trusted device of the account may, whatever billing says. Copies people already saved are theirs; nothing reaches those.
 */
export const revoke = mutation({
  args: { shareId: v.string() },
  handler: async (ctx, args) => {
    const { account } = await deviceAccess(ctx, 'trusted');
    const id = ctx.db.normalizeId('shares', args.shareId), share = id ? await ctx.db.get(id) : null;
    if (!share || share.accountId !== account._id) return fail('NOT_FOUND', 'No such link in this account.');
    if (share.status === 'uploading') { await dropUpload(ctx, share); return { shareId: share._id as string, state: 'revoked' as const, revokedAt: Date.now() }; }
    const revokedAt = share.revokedAt ?? Date.now();
    if (share.status !== 'revoked') await ctx.db.patch(share._id, { status: 'revoked', revokedAt });
    await dropShareSecrets(ctx, share._id);
    await purgeShare(ctx, { ...share, status: 'revoked' });
    return { shareId: share._id as string, state: 'revoked' as const, revokedAt };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------
// Guests

/**
 * What a link opens. For a working link without a restriction, or with a valid grant: the ciphertext's size and digests, to
 * download and check. For a restricted one without a grant: only that it needs a code. Counts against the link's hourly opens.
 */
export const open = mutation({
  args: { capability: v.string(), grant: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const share = await linked(ctx, args.capability);
    await rateLimit(ctx, `share.open:${share._id}`, SHARE_LIMITS.opensPerHour, HOUR, 'This link was opened too often in the last hour. Try again later.');
    const now = Date.now(), state = await stateOf(ctx, share, now);
    if (state !== 'active') return { state, message: MESSAGES[state as keyof typeof MESSAGES] ?? MESSAGES.unavailable };
    const restricted = share.emailKey !== null, allowed = await granted(ctx, share, args.grant, now);
    await ctx.db.patch(share._id, { opens: share.opens + 1, lastOpenedAt: now });
    const base = { state: 'active' as const, restricted, verified: restricted && allowed, expiresAt: share.expiresAt, emailCodes: restricted && Boolean(emailSettings()) };
    return allowed ? { ...base, size: share.size, parts: share.parts, digest: share.digest, partBytes: SHARE_LIMITS.partBytes } : base;
  },
});

/** Before the download route serves a part: everything is checked again, every part. Counts against the link's hourly reads. */
export const guestPart = internalMutation({
  args: { capability: v.string(), grant: v.optional(v.string()), index: v.number() },
  handler: async (ctx, args) => {
    const share = await linked(ctx, args.capability);
    const now = Date.now();
    requireActive(await stateOf(ctx, share, now));
    if (!await granted(ctx, share, args.grant, now)) fail('UNAUTHENTICATED', 'Confirm your email address to open this skill.');
    const sizes = partIndex(share, args.index);
    await rateLimit(ctx, `share.read:${share._id}`, SHARE_LIMITS.partReadsPerHour, HOUR, 'This link was downloaded too often in the last hour. Try again later.');
    const part = await ctx.db.query('shareParts').withIndex('by_share', q => q.eq('shareId', share._id).eq('index', args.index)).unique();
    if (!part) return fail('NOT_FOUND', NO_LINK);
    if (args.index === 0) await ctx.db.patch(share._id, { downloads: share.downloads + 1 });
    await meter(ctx, 'share.partOut', sizes[args.index]);
    return { storageId: part.storageId, size: sizes[args.index], digest: share.parts[args.index] };
  },
});

const SENT = { ok: true as const, retryAfterMs: SHARE_LIMITS.resendAfterMs, expiresInMs: SHARE_LIMITS.codeTtlMs };
/**
 * Emails a one-time code, only to the address the link is limited to, only when that is the address typed. The answer is the same
 * whether the address matches, a code was already sent a moment ago or a limit was reached, so it tells nobody which address a link
 * is for. The email holds the code only: no link, no key, nothing about the skill or its sender.
 */
export const requestCode = action({
  args: { capability: v.string(), email: v.string() },
  handler: async (ctx, args): Promise<typeof SENT> => {
    if (!isShareSecret(args.capability)) return fail('NOT_FOUND', NO_LINK);
    const email = normaliseShareEmail(args.email);
    if (!email) return fail('INVALID_INPUT', 'Enter your email address, like name@example.com.');
    if (!emailSettings()) return fail('NOT_CONFIGURED', 'This Kiln Cloud can’t send email codes right now, so this link can’t be opened. Ask the person who shared it for a link without the email restriction.');
    const verifier = capabilityVerifier(args.capability), emailKey = emailKeyOf(email);
    const code = shareCodeFrom(crypto.getRandomValues(new Uint8Array(8)));
    const issued: { send: boolean } = await ctx.runMutation(internal.shares.issueCode, { verifier, emailKey, codeVerifier: codeVerifierOf(verifier, emailKey, code) });
    // Sealed whatever the outcome, so a match and a mismatch do the same work here.
    const sealed = await sealDelivery({ to: email, code });
    if (issued.send) await ctx.scheduler.runAfter(0, internal.shareEmail.deliver, { sealed });
    return SENT;
  },
});

export const issueCode = internalMutation({
  args: { verifier: v.string(), emailKey: v.string(), codeVerifier: v.string() },
  handler: async (ctx, args): Promise<{ send: boolean }> => {
    const share = await byVerifier(ctx, args.verifier);
    const now = Date.now();
    requireActive(await stateOf(ctx, share, now));
    if (share.emailKey === null) return fail('CONFLICT', 'This link opens without a code.');
    // Counted for every request, matching or not.
    await rateLimit(ctx, `share.ask:${share._id}`, SHARE_LIMITS.emailRequestsPerHour, HOUR, 'Too many codes were asked for on this link. Try again in an hour.');
    if (!sameHex(share.emailKey, args.emailKey)) return { send: false };
    const existing = await ctx.db.query('shareCodes').withIndex('by_share', q => q.eq('shareId', share._id).eq('emailKey', args.emailKey)).unique();
    if (existing && now - existing.createdAt < SHARE_LIMITS.resendAfterMs) return { send: false };
    if (!await withinLimit(ctx, `share.codes:${share._id}`, SHARE_LIMITS.codesPerHour, HOUR)) return { send: false };
    if (!await withinLimit(ctx, `share.address:${args.emailKey}`, SHARE_LIMITS.codesPerAddressPerDay, DAY)) return { send: false };
    if (!await withinLimit(ctx, `share.account:${share.accountId}`, SHARE_LIMITS.codesPerAccountPerDay, DAY)) return { send: false };
    if (existing) await ctx.db.delete(existing._id);
    await ctx.db.insert('shareCodes', { shareId: share._id, emailKey: args.emailKey, verifier: args.codeVerifier, attempts: 0, createdAt: now, expiresAt: now + SHARE_LIMITS.codeTtlMs });
    return { send: true };
  },
});

const WRONG_CODE = 'That code isn’t right, or it has expired. Use the newest email, or ask for a new code.';
/** Exchanges a correct code for a download grant, which is answered once and kept only as its verifier. */
export const verifyCode = action({
  args: { capability: v.string(), email: v.string(), code: v.string() },
  handler: async (ctx, args): Promise<{ grant: string; expiresAt: number }> => {
    if (!isShareSecret(args.capability)) return fail('NOT_FOUND', NO_LINK);
    const email = normaliseShareEmail(args.email), code = normaliseShareCode(args.code);
    if (!email) return fail('INVALID_INPUT', 'Enter your email address, like name@example.com.');
    if (!code) return fail('INVALID_INPUT', 'Enter the eight-character code from the email, like ABCD-1234.');
    const verifier = capabilityVerifier(args.capability), emailKey = emailKeyOf(email);
    const grant = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const result: { ok: boolean; expiresAt: number } = await ctx.runMutation(internal.shares.checkCode, { verifier, emailKey, codeVerifier: codeVerifierOf(verifier, emailKey, code), grantVerifier: grantVerifier(grant) });
    if (!result.ok) return fail('INVALID_INPUT', WRONG_CODE);
    return { grant, expiresAt: result.expiresAt };
  },
});

export const checkCode = internalMutation({
  args: { verifier: v.string(), emailKey: v.string(), codeVerifier: v.string(), grantVerifier: v.string() },
  handler: async (ctx, args): Promise<{ ok: boolean; expiresAt: number }> => {
    if (!isHex64(args.grantVerifier) || !isHex64(args.codeVerifier)) return fail('INVALID_INPUT', WRONG_CODE);
    const share = await byVerifier(ctx, args.verifier);
    const now = Date.now();
    requireActive(await stateOf(ctx, share, now));
    if (share.emailKey === null) return fail('CONFLICT', 'This link opens without a code.');
    await rateLimit(ctx, `share.verify:${share._id}`, SHARE_LIMITS.verifiesPerHour, HOUR, 'Too many codes were tried on this link. Try again in an hour.');
    const row = await ctx.db.query('shareCodes').withIndex('by_share', q => q.eq('shareId', share._id).eq('emailKey', args.emailKey)).unique();
    if (!row || row.expiresAt <= now) return { ok: false, expiresAt: 0 };
    if (!sameHex(row.verifier, args.codeVerifier)) {
      // A code allows a few tries; then it is gone and a new one must be asked for.
      if (row.attempts + 1 >= SHARE_LIMITS.codeAttempts) await ctx.db.delete(row._id); else await ctx.db.patch(row._id, { attempts: row.attempts + 1 });
      return { ok: false, expiresAt: 0 };
    }
    await ctx.db.delete(row._id);
    const expiresAt = Math.min(now + SHARE_LIMITS.grantTtlMs, share.expiresAt);
    await ctx.db.insert('shareGrants', { shareId: share._id, verifier: args.grantVerifier, expiresAt });
    return { ok: true, expiresAt };
  },
});
