/**
 * The account site's own reads and actions, for the signed-in person (never for a device token). Device names are encrypted
 * end to end, so the site lists devices by key fingerprint, status and time; trusted desktops show the names.
 */
import { v } from 'convex/values';
import { action, internalMutation, query } from './_generated/server';
import { internal } from './_generated/api';
import { fail, freshHuman, humanAccount, removeDevice } from './lib/access';
import { confirmRecentVerification } from './lib/clerk';
import { CLOUD_LIMITS } from '../packages/protocol/cloud';

/**
 * The account's devices with when each was last heard from. Whether a device is online is left to the site: a query result
 * only changes when the data it read changes, so an `online` flag computed here would stay true after a machine went quiet.
 * The site compares `lastSeenAt` with its own clock every few seconds, using `offlineAfterMs`.
 */
export const overview = query({
  args: {},
  handler: async ctx => {
    const { account } = await humanAccount(ctx);
    if (!account) return { account: null, devices: [], offlineAfterMs: CLOUD_LIMITS.offlineAfterMs };
    const devices = await ctx.db.query('devices').withIndex('by_account', q => q.eq('accountId', account._id)).collect();
    const presence = await ctx.db.query('presence').withIndex('by_account', q => q.eq('accountId', account._id)).collect();
    // Recovery (docs/KILN_CLOUD_RECOVERY.md): whether the library is locked (it exists, no trusted device holds its key), the
    // recovery key's ID, and which waiting devices the person allowed to recover it or start a new one. Public facts only.
    const recovery = await ctx.db.query('recoveryKeys').withIndex('by_account', q => q.eq('accountId', account._id)).unique();
    const now = Date.now(), allowed = new Map<string, { purpose: 'recover' | 'reset'; expiresAt: number }>();
    for (const d of devices) if (d.status === 'pending') {
      const grant = (await ctx.db.query('recoveryGrants').withIndex('by_device', q => q.eq('deviceId', d._id)).collect()).filter(g => g.usedAt === undefined && g.expiresAt > now).at(-1);
      if (grant) allowed.set(d._id, { purpose: grant.purpose, expiresAt: grant.expiresAt });
    }
    return {
      account: {
        hint: account.hint, createdAt: account.createdAt, encrypted: account.keyGeneration > 0, rotationNeeded: account.rotationNeeded,
        locked: account.keyGeneration > 0 && !devices.some(d => d.status === 'trusted'),
        recovery: recovery ? { recoveryId: recovery.recoveryId, createdAt: recovery.createdAt, current: recovery.envelope.keyGeneration === account.keyGeneration } : null,
      },
      devices: devices.sort((a, b) => b.createdAt - a.createdAt).map(d => ({
        id: d._id, keyId: d.keyId, status: d.status, createdAt: d.createdAt, trustedAt: d.trustedAt ?? null, revokedAt: d.revokedAt ?? null,
        lastSeenAt: d.status === 'revoked' ? null : presence.find(p => p.deviceId === d._id)?.lastSeenAt ?? null,
        allowed: allowed.get(d._id) ?? null,
      })),
      offlineAfterMs: CLOUD_LIMITS.offlineAfterMs,
    };
  },
});

/**
 * Removes a device, for a person who verified a factor in the last few minutes (`sessionToken`: their Clerk session token,
 * fetched just now; checked, never kept). Its open sessions and subscriptions fail on their next read; its envelopes and
 * inventory are deleted.
 */
export const revoke = action({
  args: { deviceId: v.string(), sessionToken: v.string() },
  handler: async (ctx, args): Promise<{ ok: true }> => {
    const confirmed = await confirmRecentVerification(ctx, args.sessionToken);
    return ctx.runMutation(internal.account.revokeConfirmed, { deviceId: args.deviceId, confirmation: confirmed });
  },
});

export const revokeConfirmed = internalMutation({
  args: { deviceId: v.string(), confirmation: v.object({ tokenIdentifier: v.string(), proof: v.string(), expiresAt: v.number() }) },
  handler: async (ctx, args): Promise<{ ok: true }> => {
    const { account } = await freshHuman(ctx, args.confirmation);
    const id = ctx.db.normalizeId('devices', args.deviceId), device = id ? await ctx.db.get(id) : null;
    if (!account || !device || device.accountId !== account._id) return fail('NOT_FOUND', 'No such device in your account.');
    await removeDevice(ctx, device, 'device.revoked');
    return { ok: true };
  },
});
