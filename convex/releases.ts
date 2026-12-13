/**
 * Kiln Cloud releases (docs/KILN_CLOUD_RELEASES.md): immutable encrypted skill bundles, one head per library item, withdrawals,
 * concurrent publications kept for an explicit choice, quota, and re-wrapping after a key rotation.
 *
 * Publishing, from one trusted device:
 * 1. `begin` declares the release (opaque library ID and item key, random release ID, key generation, size and each part's
 *    SHA-256) and reserves its bytes against the account's allowance.
 * 2. The parts go to `PUT /releases/part` (releaseHttp.ts) with the device's session token in the Authorization header. Each is
 *    checked against its declared size and digest before it is stored, and again from Convex's own record of the stored file.
 * 3. `publish` sends the signed manifest and the content key wrapped under the current library key. The server checks the
 *    signature with the calling device's key, the manifest against the upload and every stored part, then moves the item's head:
 *    to this release when the head is still exactly the state the author signed as seen (`prior` tip, `priorSeq`,
 *    `priorWithdrawn`) and nothing waits for a choice, otherwise it becomes a candidate. Nothing is ever overwritten, so a
 *    concurrent publication never loses work, and a publication prepared before a withdrawal or a choice can't undo it.
 *
 * Every function checks the caller's device session live (lib/access.ts `deviceAccess`): a removed device is refused at its
 * next call and its open subscriptions fail at once. Every lookup is scoped to the caller's account, so another account's IDs
 * read as missing. Anything encrypted (uploads, wrapped keys) must be under the account's current key generation, and never
 * while a removed device may still know it (`rotationNeeded`).
 */
import { v } from 'convex/values';
import { paginationOptsValidator } from 'convex/server';
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { deviceAccess, fail, rateLimit, type DeviceAccess } from './lib/access';
import { manifestValidator } from './lib/releaseTables';
import { hostedAccess, meter, requireHostedAccess, requireStorageRoom } from './lib/policy';
import { RELEASE_LIMITS, RELEASE_PART_TYPE, isOpaqueKey, isReleaseId, isWrappedKey, keyStatement, layoutProblem, manifestProblem, partSizes, storageShaHex, verifyReleaseStatement, type ReleaseManifest } from '../packages/protocol/releases';

const KEY_CHANGED = 'The library key changed. Reload and try again.';
const GONE = 'No such release in this account.';

/** The allowance in bytes: `KILN_RELEASE_QUOTA_BYTES` when set to a sensible number, otherwise the default. */
export function quotaBytes() {
  const raw = Number(process.env.KILN_RELEASE_QUOTA_BYTES ?? '');
  return Number.isSafeInteger(raw) && raw >= 1 ? raw : RELEASE_LIMITS.accountBytes;
}
/** Encrypting under this generation would be an old-key write: not the current one, or the current one after a removal. */
const staleKey = (access: DeviceAccess, keyGeneration: number) => keyGeneration < 1 || keyGeneration !== access.account.keyGeneration || access.account.rotationNeeded;

function checkItem(library: string, itemKey: string) {
  if (!isOpaqueKey(library) || !isOpaqueKey(itemKey)) fail('INVALID_INPUT', 'Invalid library or item.');
}
function checkReleaseId(releaseId: string) {
  if (!isReleaseId(releaseId)) fail('INVALID_INPUT', 'Invalid release ID.');
}

async function usageOf(ctx: MutationCtx, accountId: Id<'accounts'>) {
  const row = await ctx.db.query('releaseUsage').withIndex('by_account', q => q.eq('accountId', accountId)).unique();
  if (row) return row;
  const id = await ctx.db.insert('releaseUsage', { accountId, storedBytes: 0, reservedBytes: 0, releases: 0, uploads: 0 });
  return (await ctx.db.get(id))!;
}
/** Adds to an account's counters; used by the sweep too. Never below zero. */
export async function adjustUsage(ctx: MutationCtx, accountId: Id<'accounts'>, change: Partial<Record<'storedBytes' | 'reservedBytes' | 'releases' | 'uploads', number>>) {
  const usage = await usageOf(ctx, accountId);
  await ctx.db.patch(usage._id, {
    storedBytes: Math.max(0, usage.storedBytes + (change.storedBytes ?? 0)), reservedBytes: Math.max(0, usage.reservedBytes + (change.reservedBytes ?? 0)),
    releases: Math.max(0, usage.releases + (change.releases ?? 0)), uploads: Math.max(0, usage.uploads + (change.uploads ?? 0)),
  });
}
/** Tells subscribers that something in this library changed. */
export async function bumpFeed(ctx: MutationCtx, accountId: Id<'accounts'>, library: string) {
  const feed = await ctx.db.query('releaseFeeds').withIndex('by_library', q => q.eq('accountId', accountId).eq('library', library)).unique();
  if (feed) await ctx.db.patch(feed._id, { seq: feed.seq + 1, updatedAt: Date.now() });
  else await ctx.db.insert('releaseFeeds', { accountId, library, seq: 1, updatedAt: Date.now() });
}
const headOf = (ctx: QueryCtx, accountId: Id<'accounts'>, library: string, itemKey: string) =>
  ctx.db.query('releaseHeads').withIndex('by_item', q => q.eq('accountId', accountId).eq('library', library).eq('itemKey', itemKey)).unique();
const releaseOf = (ctx: QueryCtx, accountId: Id<'accounts'>, releaseId: string) =>
  ctx.db.query('releases').withIndex('by_release', q => q.eq('accountId', accountId).eq('releaseId', releaseId)).unique();

/** The caller's own upload, still open, under the current key. Another device's or account's upload reads as missing. */
async function ownUpload(ctx: QueryCtx, access: DeviceAccess, raw: string): Promise<Doc<'releaseUploads'>> {
  const id = ctx.db.normalizeId('releaseUploads', raw), upload = id ? await ctx.db.get(id) : null;
  if (!upload || upload.accountId !== access.account._id || upload.deviceId !== access.device._id || upload.status !== 'uploading' || upload.expiresAt <= Date.now()) return fail('NOT_FOUND', 'No such upload. Start publishing again.');
  if (staleKey(access, upload.keyGeneration)) return fail('CONFLICT', KEY_CHANGED);
  return upload;
}
/** A stored file is exactly the declared part: one of ours, the right size, and the SHA-256 Convex computed matches. */
async function storedAs(ctx: QueryCtx, storageId: Id<'_storage'>, size: number, digest: string) {
  const file = await ctx.db.system.get(storageId);
  return Boolean(file) && file!.size === size && file!.contentType === RELEASE_PART_TYPE && storageShaHex(file!.sha256) === digest;
}

/**
 * Moves releases out of the head: they become superseded and join the front of its history. History beyond
 * `keepSuperseded` is marked for deletion; the sweep removes it with its files. Returns the new history.
 */
async function supersede(ctx: MutationCtx, accountId: Id<'accounts'>, history: string[], releaseIds: string[]) {
  const now = Date.now();
  for (const releaseId of releaseIds) {
    const release = await releaseOf(ctx, accountId, releaseId);
    if (release && release.status === 'live') await ctx.db.patch(release._id, { status: 'superseded', supersededAt: now });
  }
  const next = [...releaseIds, ...history.filter(id => !releaseIds.includes(id))];
  for (const releaseId of next.slice(RELEASE_LIMITS.keepSuperseded)) {
    const release = await releaseOf(ctx, accountId, releaseId);
    if (release && release.status !== 'deleting') await ctx.db.patch(release._id, { status: 'deleting' });
  }
  return next.slice(0, RELEASE_LIMITS.keepSuperseded);
}

// ---------------------------------------------------------------------------------------------------------------------------
// Publishing

export const begin = mutation({
  args: { library: v.string(), itemKey: v.string(), releaseId: v.string(), keyGeneration: v.number(), size: v.number(), parts: v.array(v.string()), digest: v.string() },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'release.write'), { account, device } = access;
    checkItem(args.library, args.itemKey); checkReleaseId(args.releaseId);
    if (staleKey(access, args.keyGeneration)) fail('CONFLICT', KEY_CHANGED);
    const problem = layoutProblem(args.size, args.parts, args.digest);
    if (problem) fail('INVALID_INPUT', problem);
    await rateLimit(ctx, `release.begin:${device._id}`, RELEASE_LIMITS.beginsPerMinute, 60_000);
    // Release IDs are chosen by the device and bound into the bundle's encryption, so one is never used twice in an account.
    if (await ctx.db.query('releaseUploads').withIndex('by_release', q => q.eq('accountId', account._id).eq('releaseId', args.releaseId)).first()) fail('CONFLICT', 'This release ID was already used. Seal the bundle again with a new one.');
    const usage = await usageOf(ctx, account._id);
    if (usage.uploads >= RELEASE_LIMITS.maxOpenUploads) fail('LIMIT_REACHED', 'Too many publications are in progress for this account. Wait for them to finish.');
    if (usage.releases >= RELEASE_LIMITS.maxReleases) fail('LIMIT_REACHED', 'This account has reached its release limit. Withdrawn releases still count. Resolve competing versions or contact support.');
    // Reserved now, in the same transaction as the check, so concurrent publications cannot overfill the allowance together.
    if (usage.storedBytes + usage.reservedBytes + args.size > quotaBytes()) fail('LIMIT_REACHED', 'This account’s Kiln Cloud storage is full.');
    // The plan's storage covers releases and guest links together (lib/policy.ts), checked in this same transaction.
    await requireStorageRoom(ctx, account._id, access.entitlement, args.size);
    await ctx.db.patch(usage._id, { reservedBytes: usage.reservedBytes + args.size, uploads: usage.uploads + 1 });
    const now = Date.now(), expiresAt = now + RELEASE_LIMITS.uploadTtlMs;
    const uploadId = await ctx.db.insert('releaseUploads', { accountId: account._id, deviceId: device._id, library: args.library, itemKey: args.itemKey, releaseId: args.releaseId, keyGeneration: args.keyGeneration, size: args.size, parts: args.parts, digest: args.digest, status: 'uploading', createdAt: now, expiresAt });
    return { uploadId, expiresAt, partBytes: RELEASE_LIMITS.partBytes };
  },
});

/** Before the upload route reads a part's body: the caller may write this part. Counts against the device's part allowance. */
export const partTarget = internalMutation({
  args: { uploadId: v.string(), index: v.number() },
  handler: async (ctx, args) => {
    const access = await deviceAccess(ctx, 'trusted');
    const upload = await ownUpload(ctx, access, args.uploadId);
    await requireHostedAccess(ctx, access.account, 'release.write', { since: upload.createdAt });
    const sizes = partSizes(upload.size)!;
    if (!Number.isInteger(args.index) || args.index < 0 || args.index >= sizes.length) fail('INVALID_INPUT', 'No such part.');
    await rateLimit(ctx, `release.part:${access.device._id}`, RELEASE_LIMITS.partWritesPerMinute, 60_000);
    return { size: sizes[args.index], digest: upload.parts[args.index] };
  },
});

/**
 * Records a part the upload route stored. Everything is checked again, after the bytes arrived: the device, the upload, the key,
 * and the stored file as Convex itself measured it. A part sent again replaces the earlier file. If this throws, the route
 * deletes the file it stored.
 */
export const attachPart = internalMutation({
  args: { uploadId: v.string(), index: v.number(), storageId: v.id('_storage') },
  handler: async (ctx, args) => {
    const access = await deviceAccess(ctx, 'trusted');
    const upload = await ownUpload(ctx, access, args.uploadId);
    await requireHostedAccess(ctx, access.account, 'release.write', { since: upload.createdAt });
    const sizes = partSizes(upload.size)!;
    if (!Number.isInteger(args.index) || args.index < 0 || args.index >= sizes.length) fail('INVALID_INPUT', 'No such part.');
    if (!await storedAs(ctx, args.storageId, sizes[args.index], upload.parts[args.index])) fail('INVALID_INPUT', 'The stored part doesn’t match its declared size and digest.');
    if (await ctx.db.query('releaseParts').withIndex('by_storage', q => q.eq('storageId', args.storageId)).first()) fail('CONFLICT', 'That file already belongs to a release.');
    const existing = await ctx.db.query('releaseParts').withIndex('by_upload', q => q.eq('uploadId', upload._id).eq('index', args.index)).unique();
    if (existing) {
      await ctx.storage.delete(existing.storageId);
      await ctx.db.patch(existing._id, { storageId: args.storageId, size: sizes[args.index] });
    } else await ctx.db.insert('releaseParts', { uploadId: upload._id, index: args.index, storageId: args.storageId, size: sizes[args.index] });
    await meter(ctx, 'release.partIn', sizes[args.index]);
    const received = await ctx.db.query('releaseParts').withIndex('by_upload', q => q.eq('uploadId', upload._id)).collect();
    return { index: args.index, received: received.length, parts: sizes.length };
  },
});

export const publish = mutation({
  args: { uploadId: v.string(), manifest: manifestValidator, signature: v.string(), key: v.object({ wrapped: v.string(), signature: v.string() }) },
  handler: async (ctx, args) => {
    const access = await deviceAccess(ctx, 'trusted'), { account, device } = access;
    const upload = await ownUpload(ctx, access, args.uploadId);
    // Started before access last resumed (a lapse, a pause): never published afterwards. The desktop publishes again.
    await requireHostedAccess(ctx, access.account, 'release.write', { since: upload.createdAt });
    const m: ReleaseManifest = args.manifest;
    const problem = manifestProblem(m);
    if (problem) fail('INVALID_INPUT', problem);
    // The manifest is about exactly this upload, by exactly this device, in exactly this account.
    const same = m.accountId === account._id && m.author === device._id && m.library === upload.library && m.itemKey === upload.itemKey && m.releaseId === upload.releaseId
      && m.keyGeneration === upload.keyGeneration && m.size === upload.size && m.digest === upload.digest && m.parts.length === upload.parts.length && m.parts.every((p, i) => p === upload.parts[i]);
    if (!same) fail('INVALID_INPUT', 'The release manifest doesn’t match its upload.');
    if (!verifyReleaseStatement(device.signingKey, 'release.manifest', m, args.signature)) fail('INVALID_SIGNATURE', 'The release manifest isn’t signed by this device.');
    if (!isWrappedKey(args.key.wrapped) || !verifyReleaseStatement(device.signingKey, 'release.key', keyStatement(m, m.keyGeneration, args.key.wrapped, device._id), args.key.signature)) fail('INVALID_SIGNATURE', 'The release key isn’t signed by this device.');

    // Every part is there, once, and is exactly what was declared, as Convex measured the stored files.
    const sizes = partSizes(upload.size)!;
    const parts = await ctx.db.query('releaseParts').withIndex('by_upload', q => q.eq('uploadId', upload._id)).collect();
    if (parts.length !== sizes.length || parts.some((p, i) => p.index !== i)) fail('INVALID_INPUT', 'Not every part of the release has arrived.');
    for (const part of parts) if (!await storedAs(ctx, part.storageId, sizes[part.index], upload.parts[part.index])) fail('INVALID_INPUT', 'A stored part doesn’t match the release.');

    const now = Date.now();
    const head = await headOf(ctx, account._id, m.library, m.itemKey);
    const tip = head?.tip ?? null, candidates = head?.candidates ?? [];
    // The author saw exactly the head as it is now (the same tip, change sequence and withdrawal) and nothing waits for a choice:
    // this release becomes current. Anything else (a publication, withdrawal or choice since, even one that left the same tip) keeps
    // it as a candidate beside the tip, for the person to compare and choose (`resolve`). Replacing a withdrawn release therefore
    // needs a publication signed after the withdrawal was seen (`priorWithdrawn`).
    const current = m.prior === tip && m.priorSeq === (head?.seq ?? 0) && m.priorWithdrawn === (head?.withdrawn ?? false) && candidates.length === 0;
    if (!current && candidates.length >= RELEASE_LIMITS.maxCandidates) fail('CONFLICT', 'Too many versions of this skill wait for a choice. Choose one first.');
    await ctx.db.insert('releases', { accountId: account._id, library: m.library, itemKey: m.itemKey, releaseId: m.releaseId, uploadId: upload._id, manifest: m, signature: args.signature, author: device._id, keys: [{ keyGeneration: m.keyGeneration, wrapped: args.key.wrapped, by: device._id, signature: args.key.signature, at: now }], wrappedThrough: m.keyGeneration, status: 'live', publishedAt: now });
    await ctx.db.patch(upload._id, { status: 'published' });
    await adjustUsage(ctx, account._id, { reservedBytes: -upload.size, storedBytes: upload.size, releases: 1, uploads: -1 });
    const seq = (head?.seq ?? 0) + 1;
    if (!head) {
      await ctx.db.insert('releaseHeads', { accountId: account._id, library: m.library, itemKey: m.itemKey, seq, tip: current ? m.releaseId : null, withdrawn: false, withdrawal: null, resolution: null, candidates: current ? [] : [m.releaseId], history: [], updatedAt: now });
    } else if (current) {
      const history = tip ? await supersede(ctx, account._id, head.history, [tip]) : head.history;
      await ctx.db.patch(head._id, { seq, tip: m.releaseId, withdrawn: false, withdrawal: null, resolution: null, history, updatedAt: now });
    } else {
      await ctx.db.patch(head._id, { seq, candidates: [...candidates, m.releaseId], updatedAt: now });
    }
    await bumpFeed(ctx, account._id, m.library);
    return { releaseId: m.releaseId, state: current ? 'current' as const : 'candidate' as const, seq };
  },
});

/** Gives up an unpublished upload: its parts are deleted and its reservation freed at once. */
export const abandon = mutation({
  args: { uploadId: v.string() },
  handler: async (ctx, args) => {
    const access = await deviceAccess(ctx, 'trusted');
    const id = ctx.db.normalizeId('releaseUploads', args.uploadId), upload = id ? await ctx.db.get(id) : null;
    if (!upload || upload.accountId !== access.account._id || upload.deviceId !== access.device._id || upload.status !== 'uploading') return { ok: false };
    for (const part of await ctx.db.query('releaseParts').withIndex('by_upload', q => q.eq('uploadId', upload._id)).collect()) {
      await ctx.storage.delete(part.storageId);
      await ctx.db.delete(part._id);
    }
    await ctx.db.delete(upload._id);
    await adjustUsage(ctx, access.account._id, { reservedBytes: -upload.size, uploads: -1 });
    return { ok: true };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------
// Choosing what is current

/** A signed withdrawal of the current release: it stays stored and readable, but nothing is current until a new choice. */
export const withdraw = mutation({
  args: { library: v.string(), itemKey: v.string(), releaseId: v.string(), seq: v.number(), keyGeneration: v.number(), signature: v.string() },
  handler: async (ctx, args) => {
    const { account, device } = await hostedAccess(ctx, 'trusted', 'release.withdraw');
    checkItem(args.library, args.itemKey); checkReleaseId(args.releaseId);
    const head = await headOf(ctx, account._id, args.library, args.itemKey);
    if (!head || !head.tip) return fail('NOT_FOUND', GONE);
    if (head.seq !== args.seq || head.tip !== args.releaseId || args.keyGeneration !== account.keyGeneration) return fail('CONFLICT', 'This skill changed in Kiln Cloud meanwhile. Reload and try again.');
    if (head.withdrawn) return fail('CONFLICT', 'This release is already withdrawn.');
    if (!verifyReleaseStatement(device.signingKey, 'release.withdraw', { accountId: account._id, library: args.library, itemKey: args.itemKey, releaseId: args.releaseId, seq: args.seq, keyGeneration: args.keyGeneration, by: device._id }, args.signature)) return fail('INVALID_SIGNATURE', 'The withdrawal isn’t signed by this device.');
    const now = Date.now();
    await ctx.db.patch(head._id, { seq: head.seq + 1, withdrawn: true, withdrawal: { releaseId: args.releaseId, seq: args.seq, keyGeneration: args.keyGeneration, by: device._id, signature: args.signature, at: now }, updatedAt: now });
    await bumpFeed(ctx, account._id, args.library);
    return { seq: head.seq + 1 };
  },
});

/**
 * An explicit, signed choice: `choose` (the tip or a candidate) becomes current, `dismiss` (candidates, sorted) are set aside, and
 * any other candidate keeps waiting. Choosing the withdrawn tip restores it. Nothing is deleted: set-aside releases join the
 * history like any superseded one.
 */
export const resolve = mutation({
  args: { library: v.string(), itemKey: v.string(), seq: v.number(), choose: v.string(), dismiss: v.array(v.string()), keyGeneration: v.number(), signature: v.string() },
  handler: async (ctx, args) => {
    const { account, device } = await hostedAccess(ctx, 'trusted', 'release.resolve');
    checkItem(args.library, args.itemKey); checkReleaseId(args.choose);
    const head = await headOf(ctx, account._id, args.library, args.itemKey);
    if (!head) return fail('NOT_FOUND', GONE);
    if (head.seq !== args.seq || args.keyGeneration !== account.keyGeneration) return fail('CONFLICT', 'This skill changed in Kiln Cloud meanwhile. Reload and try again.');
    const sorted = [...args.dismiss].sort();
    if (args.dismiss.length > RELEASE_LIMITS.maxCandidates || new Set(args.dismiss).size !== args.dismiss.length || sorted.some((id, i) => id !== args.dismiss[i])) return fail('INVALID_INPUT', 'List the releases to set aside once each, in order.');
    if (args.choose !== head.tip && !head.candidates.includes(args.choose)) return fail('NOT_FOUND', 'That release isn’t waiting for a choice.');
    if (args.dismiss.some(id => id === args.choose || !head.candidates.includes(id))) return fail('INVALID_INPUT', 'Only waiting releases can be set aside.');
    if (args.choose === head.tip && !head.withdrawn && !args.dismiss.length) return fail('CONFLICT', 'Nothing to choose: that release is already current.');
    if (!verifyReleaseStatement(device.signingKey, 'release.resolve', { accountId: account._id, library: args.library, itemKey: args.itemKey, seq: args.seq, choose: args.choose, dismiss: args.dismiss, keyGeneration: args.keyGeneration, by: device._id }, args.signature)) return fail('INVALID_SIGNATURE', 'The choice isn’t signed by this device.');
    const chosen = await releaseOf(ctx, account._id, args.choose);
    if (!chosen || chosen.status === 'deleting') return fail('NOT_FOUND', GONE);
    const now = Date.now();
    const leaving = [...(head.tip && head.tip !== args.choose ? [head.tip] : []), ...args.dismiss];
    const history = await supersede(ctx, account._id, head.history, leaving);
    await ctx.db.patch(head._id, {
      seq: head.seq + 1, tip: args.choose, withdrawn: false, withdrawal: null,
      resolution: { seq: args.seq, choose: args.choose, dismiss: args.dismiss, keyGeneration: args.keyGeneration, by: device._id, signature: args.signature, at: now },
      candidates: head.candidates.filter(id => id !== args.choose && !args.dismiss.includes(id)), history, updatedAt: now,
    });
    await bumpFeed(ctx, account._id, args.library);
    return { seq: head.seq + 1 };
  },
});

/**
 * After a key rotation: content keys wrapped again under the current generation by a trusted device that can open them. Wraps
 * older than the kept window are dropped. The bundles themselves never change.
 */
export const rewrap = mutation({
  args: { keyGeneration: v.number(), entries: v.array(v.object({ releaseId: v.string(), wrapped: v.string(), signature: v.string() })) },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'release.rewrap'), { account, device } = access;
    if (staleKey(access, args.keyGeneration)) return fail('CONFLICT', KEY_CHANGED);
    if (!args.entries.length || args.entries.length > RELEASE_LIMITS.rewrapBatch || new Set(args.entries.map(e => e.releaseId)).size !== args.entries.length) return fail('INVALID_INPUT', `Re-wrap 1 to ${RELEASE_LIMITS.rewrapBatch} different releases at a time.`);
    const now = Date.now(), libraries = new Set<string>();
    for (const entry of args.entries) {
      checkReleaseId(entry.releaseId);
      const release = await releaseOf(ctx, account._id, entry.releaseId);
      if (!release || release.status === 'deleting') return fail('NOT_FOUND', GONE);
      const m = release.manifest;
      if (!isWrappedKey(entry.wrapped) || !verifyReleaseStatement(device.signingKey, 'release.key', keyStatement(m, args.keyGeneration, entry.wrapped, device._id), entry.signature)) return fail('INVALID_SIGNATURE', 'A release key isn’t signed by this device.');
      const keys = [...release.keys.filter(k => k.keyGeneration !== args.keyGeneration && k.keyGeneration > args.keyGeneration - RELEASE_LIMITS.keptKeyGenerations), { keyGeneration: args.keyGeneration, wrapped: entry.wrapped, by: device._id, signature: entry.signature, at: now }];
      await ctx.db.patch(release._id, { keys, wrappedThrough: Math.max(...keys.map(k => k.keyGeneration)) });
      libraries.add(m.library);
    }
    for (const library of libraries) await bumpFeed(ctx, account._id, library);
    return { rewrapped: args.entries.length };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------
// Reading

/**
 * A release as a desktop verifies it: the signed manifest, and the signing keys the server lists for the author and for each
 * wrapped key's signer. The desktop accepts those keys only when they match devices it verified itself.
 */
async function served(ctx: QueryCtx, release: Doc<'releases'>, keys: Map<string, string | null>) {
  const signingKey = async (id: Id<'devices'>) => {
    if (!keys.has(id)) keys.set(id, (await ctx.db.get(id))?.signingKey ?? null);
    return keys.get(id) ?? null;
  };
  const wraps = [];
  for (const k of release.keys) {
    const bySigningKey = await signingKey(k.by);
    if (bySigningKey) wraps.push({ keyGeneration: k.keyGeneration, wrapped: k.wrapped, by: k.by as string, bySigningKey, signature: k.signature });
  }
  return {
    releaseId: release.releaseId, status: release.status === 'live' ? 'live' as const : 'superseded' as const,
    manifest: release.manifest, signature: release.signature, authorSigningKey: (await signingKey(release.author)) ?? '', publishedAt: release.publishedAt, keys: wraps,
  };
}
async function servedHead(ctx: QueryCtx, head: Doc<'releaseHeads'>, keys: Map<string, string | null>) {
  const signingKey = async (id: Id<'devices'>) => {
    if (!keys.has(id)) keys.set(id, (await ctx.db.get(id))?.signingKey ?? null);
    return keys.get(id) ?? '';
  };
  const releases = [];
  for (const releaseId of [...(head.tip ? [head.tip] : []), ...head.candidates]) {
    const release = await releaseOf(ctx, head.accountId, releaseId);
    if (release && release.status !== 'deleting') releases.push(await served(ctx, release, keys));
  }
  const w = head.withdrawal, r = head.resolution;
  return {
    itemKey: head.itemKey, seq: head.seq, tip: head.tip, withdrawn: head.withdrawn,
    withdrawal: w ? { releaseId: w.releaseId, seq: w.seq, keyGeneration: w.keyGeneration, by: w.by as string, bySigningKey: await signingKey(w.by), signature: w.signature, at: w.at } : null,
    resolution: r ? { seq: r.seq, choose: r.choose, dismiss: r.dismiss, keyGeneration: r.keyGeneration, by: r.by as string, bySigningKey: await signingKey(r.by), signature: r.signature, at: r.at } : null,
    candidates: head.candidates, history: head.history, updatedAt: head.updatedAt, releases,
  };
}

/** The library's change counter: subscribe to this, and list the heads again when it moves. */
export const feed = query({
  args: { library: v.string() },
  handler: async (ctx, args) => {
    const { account } = await hostedAccess(ctx, 'trusted', 'release.read');
    if (!isOpaqueKey(args.library)) return fail('INVALID_INPUT', 'Invalid library.');
    const row = await ctx.db.query('releaseFeeds').withIndex('by_library', q => q.eq('accountId', account._id).eq('library', args.library)).unique();
    return { seq: row?.seq ?? 0, updatedAt: row?.updatedAt ?? null, keyGeneration: account.keyGeneration, rotationNeeded: account.rotationNeeded };
  },
});

/**
 * The account's libraries that hold releases: their opaque IDs and change counters, most recently changed first. A new machine
 * with an empty library finds its account library here without knowing any ID: it lists each library's heads, decrypts a revision
 * record and checks that the record's library identity hashes to exactly that ID for this account (`releaseLibraryId`). Nothing
 * here is readable: the IDs are digests. Pass `after: null` to start paging by ID instead of asking for the recent list.
 */
export const libraries = query({
  args: { after: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, { after }) => {
    const { account } = await hostedAccess(ctx, 'trusted', 'release.read');
    if (after != null && !isOpaqueKey(after)) return fail('INVALID_INPUT', 'Invalid library position.');
    const rows = await ctx.db.query('releaseFeeds').withIndex('by_library', q => {
      const scoped = q.eq('accountId', account._id);
      return after ? scoped.gt('library', after) : scoped;
    }).take(after === undefined ? RELEASE_LIMITS.maxLibraries * 4 : RELEASE_LIMITS.maxLibraries);
    if (after === undefined) rows.sort((a, b) => b.updatedAt - a.updatedAt);
    return rows.slice(0, RELEASE_LIMITS.maxLibraries).map(r => ({ library: r.library, seq: r.seq, updatedAt: r.updatedAt }));
  },
});

/** One page of a library's heads in item-key order, each with its tip and candidates. `next` continues after the last one. */
export const heads = query({
  args: { library: v.string(), after: v.optional(v.union(v.string(), v.null())), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const { account } = await hostedAccess(ctx, 'trusted', 'release.read');
    if (!isOpaqueKey(args.library) || (args.after != null && !isOpaqueKey(args.after))) return fail('INVALID_INPUT', 'Invalid library or position.');
    const limit = Math.max(1, Math.min(RELEASE_LIMITS.maxPageSize, Math.floor(args.limit ?? RELEASE_LIMITS.pageSize)));
    const feedRow = await ctx.db.query('releaseFeeds').withIndex('by_library', q => q.eq('accountId', account._id).eq('library', args.library)).unique();
    const rows = await ctx.db.query('releaseHeads').withIndex('by_item', q => {
      const scoped = q.eq('accountId', account._id).eq('library', args.library);
      return args.after ? scoped.gt('itemKey', args.after) : scoped;
    }).take(limit + 1);
    const keys = new Map<string, string | null>(), page = [];
    for (const head of rows.slice(0, limit)) page.push(await servedHead(ctx, head, keys));
    return { seq: feedRow?.seq ?? 0, heads: page, next: rows.length > limit ? rows[limit - 1].itemKey : null };
  },
});

export const head = query({
  args: { library: v.string(), itemKey: v.string() },
  handler: async (ctx, args) => {
    const { account } = await hostedAccess(ctx, 'trusted', 'release.read');
    if (!isOpaqueKey(args.library) || !isOpaqueKey(args.itemKey)) return fail('INVALID_INPUT', 'Invalid library or item.');
    const row = await headOf(ctx, account._id, args.library, args.itemKey);
    return row ? servedHead(ctx, row, new Map()) : null;
  },
});

/** One release of the caller's account by ID, current or superseded; null for anything else, including other accounts' IDs. */
export const release = query({
  args: { releaseId: v.string() },
  handler: async (ctx, args) => {
    const { account } = await hostedAccess(ctx, 'trusted', 'release.read');
    if (!isReleaseId(args.releaseId)) return null;
    const row = await releaseOf(ctx, account._id, args.releaseId);
    return row && row.status !== 'deleting' ? served(ctx, row, new Map()) : null;
  },
});

/** Releases whose content key isn't wrapped under the account's current generation yet, oldest generation first. */
export const stale = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const { account } = await hostedAccess(ctx, 'trusted', 'release.read');
    const numItems = Math.max(1, Math.min(RELEASE_LIMITS.rewrapBatch, Math.floor(args.paginationOpts.numItems)));
    const page = await ctx.db.query('releases').withIndex('by_wrap', q => q.eq('accountId', account._id).lt('wrappedThrough', account.keyGeneration)).paginate({ ...args.paginationOpts, numItems });
    const keys = new Map<string, string | null>(), releases = [];
    for (const row of page.page) if (row.status !== 'deleting') releases.push(await served(ctx, row, keys));
    return { keyGeneration: account.keyGeneration, rotationNeeded: account.rotationNeeded, releases, isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

export const usage = query({
  args: {},
  handler: async ctx => {
    const { account } = await hostedAccess(ctx, 'trusted', 'release.read');
    const row = await ctx.db.query('releaseUsage').withIndex('by_account', q => q.eq('accountId', account._id)).unique();
    return { storedBytes: row?.storedBytes ?? 0, reservedBytes: row?.reservedBytes ?? 0, releases: row?.releases ?? 0, uploads: row?.uploads ?? 0, allowanceBytes: quotaBytes() };
  },
});

/** Before the download route serves a part: the caller's account holds this release. Counts against the device's read allowance. */
export const partSource = internalMutation({
  args: { releaseId: v.string(), index: v.number() },
  handler: async (ctx, args) => {
    const { account, device } = await hostedAccess(ctx, 'trusted', 'release.read');
    if (!isReleaseId(args.releaseId)) return fail('NOT_FOUND', GONE);
    const row = await releaseOf(ctx, account._id, args.releaseId);
    if (!row || row.status === 'deleting') return fail('NOT_FOUND', GONE);
    const sizes = partSizes(row.manifest.size)!;
    if (!Number.isInteger(args.index) || args.index < 0 || args.index >= sizes.length) return fail('INVALID_INPUT', 'No such part.');
    await rateLimit(ctx, `release.read:${device._id}`, RELEASE_LIMITS.partReadsPerMinute, 60_000);
    const part = await ctx.db.query('releaseParts').withIndex('by_upload', q => q.eq('uploadId', row.uploadId).eq('index', args.index)).unique();
    if (!part) return fail('NOT_FOUND', GONE);
    await meter(ctx, 'release.partOut', sizes[args.index]);
    return { storageId: part.storageId, size: sizes[args.index], digest: row.manifest.parts[args.index] };
  },
});
