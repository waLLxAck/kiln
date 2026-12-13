/**
 * Device sessions (docs/KILN_CLOUD_PLAN.md, "Authenticate each connection"): a single-use server challenge, signed with the
 * device's private Ed25519 key, buys a ten-minute token whose subject names the device and its current generation. The desktop
 * fetches a new one whenever Convex asks (`setAuth`), so a revoked device loses access on its next call or refresh, and at once
 * on open subscriptions (access.ts reads the device on every call).
 */
import { ConvexError, v } from 'convex/values';
import { action, internalMutation, mutation } from './_generated/server';
import { internal } from './_generated/api';
import { received } from './enrollment';
import { fail, rateLimit, siteUrl } from './lib/access';
import { signDeviceToken } from './lib/jwt';
import { CLOUD_LIMITS, DEVICE_AUDIENCE, deviceIssuer, toBase64Url, verifyStatement } from '../packages/protocol/cloud';

/**
 * A challenge for one device. A device ID is not secret, so every request carries proof of the device key (`session.request`
 * over the device ID, the time and the audience), checked in this order:
 *
 * 1. The signature, against the key the device enrolled with. An unknown ID, another table's ID or a wrong signature all get
 *    the same INVALID_SIGNATURE: nothing is counted or written, and nothing says whether the device exists or was removed.
 * 2. Removal. Only a request signed by the device's own key learns DEVICE_REVOKED, so the desktop can forget its keys.
 * 3. The time. Outside `CLOUD_LIMITS.requestSkewMs` the answer is CLOCK_SKEW with the server's time, so the desktop can tell the
 *    person how far off the clock is. Nothing is counted.
 * 4. The device's allowance (`CLOUD_LIMITS.challengesPerMinute`), which only requests that passed all of the above draw from.
 */
export const challenge = mutation({
  args: { deviceId: v.string(), issuedAt: v.number(), proof: v.string() },
  handler: async (ctx, { deviceId, issuedAt, proof }) => {
    const id = ctx.db.normalizeId('devices', deviceId), device = id ? await ctx.db.get(id) : null;
    if (!device || !Number.isSafeInteger(issuedAt) || !verifyStatement(device.signingKey, 'session.request', { deviceId: device._id, issuedAt, audience: DEVICE_AUDIENCE }, proof)) return fail('INVALID_SIGNATURE', 'Kiln Cloud didn’t accept this machine’s keys.');
    if (device.status === 'revoked') return fail('DEVICE_REVOKED', 'This device was removed from its Kiln Cloud account.');
    const now = Date.now();
    if (Math.abs(now - issuedAt) > CLOUD_LIMITS.requestSkewMs) throw new ConvexError({ code: 'CLOCK_SKEW', message: 'This computer’s clock is too far off for Kiln Cloud. Set the date and time automatically, then try again.', serverTime: now });
    await rateLimit(ctx, `challenge:${device._id}`, CLOUD_LIMITS.challengesPerMinute, 60_000);
    const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const challengeId = await ctx.db.insert('challenges', { deviceId: device._id, nonce, expiresAt: now + CLOUD_LIMITS.challengeTtlMs, used: false });
    return { challengeId, nonce };
  },
});

/** Spends the challenge whatever the outcome, so a signature can be tried once. Returns the subject for the token. */
export const consume = internalMutation({
  args: { challengeId: v.string(), signature: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId('challenges', args.challengeId), challenge = id ? await ctx.db.get(id) : null;
    if (!challenge || challenge.used) return { ok: false as const, code: 'EXPIRED' as const };
    await ctx.db.patch(challenge._id, { used: true });
    if (challenge.expiresAt <= Date.now()) return { ok: false as const, code: 'EXPIRED' as const };
    const device = await ctx.db.get(challenge.deviceId);
    if (!device || device.status === 'revoked') return { ok: false as const, code: 'DEVICE_REVOKED' as const };
    if (!verifyStatement(device.signingKey, 'session.open', { challengeId: challenge._id, nonce: challenge.nonce, deviceId: device._id, audience: DEVICE_AUDIENCE }, args.signature)) return { ok: false as const, code: 'INVALID_SIGNATURE' as const };
    // A session shows the desktop stored its keys: its enrollment answer is never delivered again (enrollment.ts `redeem`).
    await received(ctx, device);
    return { ok: true as const, subject: `${device._id}.${device.generation}` };
  },
});

export const open = action({
  args: { challengeId: v.string(), signature: v.string() },
  handler: async (ctx, args): Promise<{ token: string; expiresAt: number }> => {
    const result = await ctx.runMutation(internal.sessions.consume, args);
    if (!result.ok) return fail(result.code, result.code === 'DEVICE_REVOKED' ? 'This device was removed from its Kiln Cloud account.' : 'The session challenge was refused. Try again.');
    return signDeviceToken(deviceIssuer(siteUrl()), result.subject, CLOUD_LIMITS.sessionTtlSeconds);
  },
});
