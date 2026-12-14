/**
 * Encrypted placement choices for published skills. These use the release read/upload policy.
 * No release, machine permissions, command, or local installation can be changed by these calls.
 */
import { v } from 'convex/values';
import type { Doc, Id } from './_generated/dataModel';
import { mutation, query, type QueryCtx } from './_generated/server';
import { fail, rateLimit, type DeviceAccess } from './lib/access';
import { distributionWrite } from './lib/distributionTables';
import { epochOf, hostedAccess, meter, switchRow } from './lib/policy';
import { isBase64UrlOf } from '../packages/protocol/cloud';
import { isHex64, RELEASE_LIMITS, WRAPPED_KEY_BYTES } from '../packages/protocol/releases';
import {
  DISTRIBUTION_LIMITS, distributionHead, distributionKeyStatement, distributionStatement,
  validDistributionSeal, validDistributionWrite, verifyDistribution, type DistributionWrite,
} from '../packages/protocol/distribution';

const CHANGED = 'Sync choices changed on another machine. Check them again.';
const wrap = v.object({ wrapped: v.string(), signature: v.string() });

/** A reset immediately hides every previous epoch, even while deletion is in progress. */
function currentRow(ctx: QueryCtx, account: Doc<'accounts'>, libraryId: string) {
  if (!isHex64(libraryId)) return fail('INVALID_INPUT', 'Invalid library.');
  return ctx.db.query('distributions').withIndex('by_library', q => q.eq('accountId', account._id)
    .eq('write.libraryFrom', account.libraryFrom ?? 1).eq('write.libraryId', libraryId)).unique();
}

/** A live invalidation signal only. Clients always verify the full signed record before acting. */
export const version = query({
  args: { libraryId: v.string() },
  handler: async (ctx, { libraryId }) => {
    const { account } = await hostedAccess(ctx, 'trusted', 'release.read');
    const row = await currentRow(ctx, account, libraryId);
    return { libraryFrom: account.libraryFrom ?? 1, keyGeneration: account.keyGeneration, version: row?.write.version ?? 0 };
  },
});

export const current = query({
  args: { libraryId: v.string() },
  handler: async (ctx, { libraryId }) => {
    const { account, entitlement } = await hostedAccess(ctx, 'trusted', 'release.read');
    const row = await currentRow(ctx, account, libraryId);
    const uploads = await switchRow(ctx, 'uploads');
    const state = {
      accountId: account._id, libraryId, libraryFrom: account.libraryFrom ?? 1, keyGeneration: account.keyGeneration,
      rotationNeeded: account.rotationNeeded, uploadsSince: epochOf(entitlement, uploads),
      canPublish: entitlement.can.publish, paused: Boolean(uploads?.paused),
    };
    if (!row) return { ...state, record: null };
    const signingKey = async (id: Id<'devices'>) => {
      const device = await ctx.db.get(id);
      return device?.accountId === account._id ? device.signingKey : '';
    };
    const keys = [];
    for (const key of row.keys) keys.push({ ...key, signingKey: await signingKey(key.by) });
    return { ...state, record: {
      write: row.write, signature: row.signature, signingKey: await signingKey(row.author), sealed: row.sealed, keys,
    } };
  },
});

function checkGeneration({ account }: DeviceAccess, generation: number) {
  if (account.rotationNeeded || generation < 1 || generation !== account.keyGeneration) {
    fail('CONFLICT', 'Wait for this machine to finish renewing the library key.');
  }
}

/**
 * Serialize first guided publications on the account until a release feed exists. A retry or
 * another clone of the same library can proceed. This never supplies an identity to adopt.
 */
export const claimFirstLibrary = mutation({
  args: { libraryId: v.string(), keyGeneration: v.number(), uploadsSince: v.number() },
  handler: async (ctx, { libraryId, keyGeneration, uploadsSince }) => {
    const access = await hostedAccess(ctx, 'trusted', 'release.write'), { account, device } = access;
    if (!isHex64(libraryId)) return fail('INVALID_INPUT', 'Invalid library.');
    checkGeneration(access, keyGeneration);
    if (uploadsSince !== access.epoch) return fail('EXPIRED', 'Access changed. Check sync choices again.');

    const feed = await ctx.db.query('releaseFeeds').withIndex('by_library', q => q.eq('accountId', account._id)).first();
    if (feed) {
      // Legacy manual publishing can leave more than one library in the account.
      const same = feed.library === libraryId || await ctx.db.query('releaseFeeds').withIndex('by_library', q =>
        q.eq('accountId', account._id).eq('library', libraryId)).first();
      return same ? 'existing' : 'join';
    }

    const now = Date.now(), libraryFrom = account.libraryFrom ?? 1, claim = account.guidedClaim;
    if (claim?.libraryFrom === libraryFrom && claim.libraryId !== libraryId) {
      if (claim.expiresAt > now) return 'busy';
      // A publish sent before the review expired can still be in flight. Uploads have their own hard expiry.
      const uploads = await ctx.db.query('releaseUploads').withIndex('by_account', q => q.eq('accountId', account._id)
        .eq('status', 'uploading')).take(RELEASE_LIMITS.maxOpenUploads);
      if (uploads.some(u => u.library === claim.libraryId && u.keyGeneration === keyGeneration && u.expiresAt > now)) return 'busy';
    }
    await rateLimit(ctx, `distribution.claim:${device._id}`, DISTRIBUTION_LIMITS.writesPerMinute, 60_000);
    // Cover the lifetime of every guided publication ticket that was previewed before this claim.
    await ctx.db.patch(account._id, { guidedClaim: { libraryId, libraryFrom, expiresAt: now + 15 * 60_000 } });
    return 'claimed';
  },
});

function verifiedKey({ device, account }: DeviceAccess, write: DistributionWrite, key: { wrapped: string; signature: string }) {
  const keyGeneration = account.keyGeneration, by = device._id;
  if (!isBase64UrlOf(key.wrapped, WRAPPED_KEY_BYTES)
    || !verifyDistribution(device.signingKey, distributionKeyStatement(write, keyGeneration, by, key.wrapped), key.signature)) {
    return fail('INVALID_SIGNATURE', 'The key was not signed by this machine for these sync choices.');
  }
  return { ...key, keyGeneration, by };
}

export const set = mutation({
  args: { write: distributionWrite, signature: v.string(), sealed: v.string(), key: wrap },
  handler: async (ctx, { write, signature, sealed, key }) => {
    const access = await hostedAccess(ctx, 'trusted', 'release.write'), { account, device } = access;
    if (!validDistributionWrite(write) || write.accountId !== account._id || write.by !== device._id) {
      return fail('INVALID_INPUT', 'Invalid sync choices for this account or machine.');
    }
    checkGeneration(access, write.keyGeneration);
    if (write.libraryFrom !== (account.libraryFrom ?? 1)) return fail('CONFLICT', CHANGED);
    if (write.uploadsSince !== access.epoch) return fail('EXPIRED', 'Access changed. Check sync choices again.');
    if (!validDistributionSeal(sealed, write.value)) return fail('INVALID_INPUT', 'The encrypted sync choices are invalid.');
    if (!verifyDistribution(device.signingKey, distributionStatement(write), signature)) return fail('INVALID_SIGNATURE', 'These sync choices were not signed by this machine.');
    const keys = [verifiedKey(access, write, key)];
    const row = await currentRow(ctx, account, write.libraryId);
    const result = { version: write.version, head: distributionHead(write) };
    // An exact retry after a lost acknowledgement has no effect. A different writer at the same
    // version, a replay from an earlier version and a write for a divergent predecessor all lose.
    if (row?.signature === signature) return result;
    if (write.version !== (row?.write.version ?? 0) + 1 || write.previous !== (row ? distributionHead(row.write) : null)) {
      return fail('CONFLICT', CHANGED);
    }
    await rateLimit(ctx, `distribution.write:${device._id}`, DISTRIBUTION_LIMITS.writesPerMinute, 60_000);
    const doc = { accountId: account._id, author: device._id, write, signature, sealed, keys };
    if (row) await ctx.db.replace(row._id, doc);
    else {
      // Only on first use of a library. The bounded scan fits even if every record is at the limit.
      const existing = await ctx.db.query('distributions').withIndex('by_library', q => q.eq('accountId', account._id)
        .eq('write.libraryFrom', write.libraryFrom)).take(DISTRIBUTION_LIMITS.libraries);
      if (existing.length >= DISTRIBUTION_LIMITS.libraries) return fail('LIMIT_REACHED', 'Too many libraries with saved sync choices.');
      await ctx.db.insert('distributions', doc);
    }
    await meter(ctx, 'distribution.write', sealed.length);
    return result;
  },
});

/** Only a new generation may add a wrap. A second device racing the first leaves its wrap intact. */
export const rewrap = mutation({
  args: { libraryId: v.string(), keyGeneration: v.number(), head: v.string(), key: wrap },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'release.write');
    checkGeneration(access, args.keyGeneration);
    const row = await currentRow(ctx, access.account, args.libraryId);
    if (!row || distributionHead(row.write) !== args.head) return fail('CONFLICT', CHANGED);
    const key = verifiedKey(access, row.write, args.key);
    if (!row.keys.some(k => k.keyGeneration === key.keyGeneration)) {
      const keys = row.keys.filter(k => k.keyGeneration > key.keyGeneration - DISTRIBUTION_LIMITS.keptKeyGenerations);
      await ctx.db.patch(row._id, { keys: [...keys, key] });
    }
    return { head: args.head };
  },
});
