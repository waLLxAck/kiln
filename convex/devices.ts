/**
 * Devices of one account: what a device may read about itself and its fleet, presence, and the library key's envelopes.
 *
 * Trust: the founder establishes the library key (`establish`). Every other device stays `pending` (it can see only itself)
 * until a trusted device admits it (`admit`): the trusted device wraps the library key for the pending device's encryption key and
 * signs the admission. Kiln does that by itself for a machine that signed in to the same account, or after the person compared the
 * pending device's code on both screens when the account requires approval; the server does not know which. When a device that held
 * the key is removed, the next trusted device online wraps a new key for the remaining trusted devices (`rotate`).
 *
 * The server's word is never what a desktop trusts: it checks fingerprints, admissions and the statements devices make about each
 * other (`vouch`) against the devices it remembers (packages/cloud/trust.ts). What the server enforces here is that only
 * live, trusted devices of the account act, that every signature is by the calling device, and that nothing is encrypted under a
 * key generation that is no longer current or that a removed device may know (`rotationNeeded`).
 */
import { v } from 'convex/values';
import { mutation, query, type MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { audit, deviceAccess, fail, removeDevice, sameAccountDevice, type DeviceAccess } from './lib/access';
import { CLOUD_LIMITS, envelopeDigest, isBase64UrlOf, verifyStatement } from '../packages/protocol/cloud';
import { historyArg, recoveryOf, sealedArg, storeHistory, storeRecoveryEnvelope } from './lib/history';
import { hostedAccess } from './lib/policy';

const envelopeArgs = { enc: v.string(), ciphertext: v.string(), signature: v.string() };
/** HPKE X25519: a 32-byte encapsulated key; AES-256-GCM over a 32-byte key: 48 bytes with the tag. */
function checkEnvelope(envelope: { enc: string; ciphertext: string; signature: string }) {
  if (!isBase64UrlOf(envelope.enc, 32) || !isBase64UrlOf(envelope.ciphertext, 48) || !isBase64UrlOf(envelope.signature, 64)) fail('INVALID_INPUT', 'Malformed key envelope.');
}
export async function storeEnvelope(ctx: MutationCtx, access: DeviceAccess, recipient: Doc<'devices'>, keyGeneration: number, envelope: { enc: string; ciphertext: string; signature: string }) {
  const signed = verifyStatement(access.device.signingKey, 'library.key', { accountId: access.account._id, deviceId: recipient._id, encryptionKey: recipient.encryptionKey, keyGeneration, envelope: envelopeDigest(envelope), by: access.device._id }, envelope.signature);
  if (!signed) fail('INVALID_SIGNATURE', 'The key envelope is not signed by this device.');
  const existing = await ctx.db.query('keyEnvelopes').withIndex('by_device', q => q.eq('deviceId', recipient._id)).collect();
  for (const old of existing) if (old.keyGeneration === keyGeneration || old.keyGeneration <= keyGeneration - CLOUD_LIMITS.keptKeyGenerations) await ctx.db.delete(old._id);
  await ctx.db.insert('keyEnvelopes', { accountId: access.account._id, deviceId: recipient._id, keyGeneration, enc: envelope.enc, ciphertext: envelope.ciphertext, by: access.device._id, signature: envelope.signature, createdAt: Date.now() });
}
async function liveDevices(ctx: MutationCtx | Parameters<typeof deviceAccess>[0], accountId: Id<'accounts'>) {
  return (await ctx.db.query('devices').withIndex('by_account', q => q.eq('accountId', accountId)).collect()).filter(d => d.status !== 'revoked');
}

/** This device as the server sees it, with the key envelopes it can open. Pending devices may call it. */
export const me = query({
  args: {},
  handler: async ctx => {
    const { device, account } = await deviceAccess(ctx, 'any');
    const envelopes = await ctx.db.query('keyEnvelopes').withIndex('by_device', q => q.eq('deviceId', device._id)).collect();
    const signers = new Map<string, Doc<'devices'> | null>();
    for (const e of envelopes) if (!signers.has(e.by)) signers.set(e.by, await ctx.db.get(e.by));
    return {
      deviceId: device._id, accountId: account._id, accountHint: account.hint, status: device.status as 'pending' | 'trusted', keyId: device.keyId,
      keyGeneration: account.keyGeneration, rotationNeeded: account.rotationNeeded,
      // The signer's keys as listed: the desktop accepts them only if they match a device it verified (or the person confirms them).
      envelopes: envelopes.flatMap(e => { const by = signers.get(e.by); return by ? [{ keyGeneration: e.keyGeneration, enc: e.enc, ciphertext: e.ciphertext, signature: e.signature, by: e.by, bySigningKey: by.signingKey, byEncryptionKey: by.encryptionKey, byKeyId: by.keyId }] : []; }),
    };
  },
});

/** Every unrevoked device of the account, for trusted devices only: public keys, status, encrypted profile, presence, inventory. */
export const fleet = query({
  args: {},
  handler: async ctx => {
    const access = await deviceAccess(ctx, 'trusted');
    const devices = await liveDevices(ctx, access.account._id);
    const trusted = new Set(devices.filter(d => d.status === 'trusted').map(d => d._id));
    const rows = [];
    for (const d of devices) {
      const seen = await ctx.db.query('presence').withIndex('by_device', q => q.eq('deviceId', d._id)).unique();
      const inventory = (await ctx.db.query('inventories').withIndex('by_device', q => q.eq('deviceId', d._id)).collect()).filter(i => i.status === 'complete').at(-1);
      rows.push({
        id: d._id, keyId: d.keyId, signingKey: d.signingKey, encryptionKey: d.encryptionKey, status: d.status as 'pending' | 'trusted', createdAt: d.createdAt,
        trustedAt: d.trustedAt ?? null, trustedBy: d.trustedBy ?? null, admission: d.admission ?? null, profile: d.profile ?? null, lastSeenAt: seen?.lastSeenAt ?? null,
        // Only statements by devices that are still trusted; a removed device's word counts for nothing.
        vouches: d.status === 'trusted' ? (d.vouches ?? []).filter(x => trusted.has(x.by)).map(x => ({ by: x.by, signature: x.signature })) : [],
        inventory: inventory ? { generation: inventory.generation, keyGeneration: inventory.keyGeneration, completedAt: inventory.completedAt ?? inventory.createdAt, size: inventory.size } : null,
      });
    }
    return { self: access.device._id, keyGeneration: access.account.keyGeneration, rotationNeeded: access.account.rotationNeeded, devices: rows };
  },
});

export const heartbeat = mutation({
  args: {},
  handler: async ctx => {
    const { device, account } = await hostedAccess(ctx, 'any', 'device.heartbeat');
    const row = await ctx.db.query('presence').withIndex('by_device', q => q.eq('deviceId', device._id)).unique();
    if (row) await ctx.db.patch(row._id, { lastSeenAt: Date.now() }); else await ctx.db.insert('presence', { accountId: account._id, deviceId: device._id, lastSeenAt: Date.now() });
    return { lastSeenAt: Date.now() };
  },
});

/**
 * The founder's first key, with its key history record (`history`, lib/history.ts). An account that already has a library never
 * gets a new one here, not even once every key holder was removed: a new device recovers it with the recovery key or starts a
 * new library on purpose (recovery.ts `finish`, `reset`), so nothing is reset or taken over by accident.
 */
export const establish = mutation({
  args: { keyGeneration: v.number(), ...envelopeArgs, history: v.optional(historyArg) },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'device.establish');
    checkEnvelope(args);
    if (access.account.keyGeneration > 0) fail('CONFLICT', 'This account already has a library. Recover it with the recovery key, or start a new one, from a new machine.');
    if (args.keyGeneration !== access.account.keyGeneration + 1) fail('CONFLICT', 'The library key changed. Reload and try again.');
    await storeEnvelope(ctx, access, access.device, args.keyGeneration, args);
    if (args.history) await storeHistory(ctx, access, args.keyGeneration, args.history);
    await ctx.db.patch(access.account._id, { keyGeneration: args.keyGeneration, rotationNeeded: false });
    await audit(ctx, access.account._id, 'library.established', access.device._id);
    return { keyGeneration: args.keyGeneration };
  },
});

export const admit = mutation({
  args: { deviceId: v.string(), keyGeneration: v.number(), ...envelopeArgs, admission: v.string() },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'device.admit');
    checkEnvelope(args);
    const target = await sameAccountDevice(ctx, access, args.deviceId);
    if (target.status !== 'pending') fail('CONFLICT', 'That device is not waiting to be trusted.');
    if (access.account.rotationNeeded || args.keyGeneration !== access.account.keyGeneration || args.keyGeneration < 1) fail('CONFLICT', 'The library key changed. Reload and try again.');
    const digest = envelopeDigest(args);
    if (!verifyStatement(access.device.signingKey, 'device.admit', { accountId: access.account._id, deviceId: target._id, signingKey: target.signingKey, encryptionKey: target.encryptionKey, keyGeneration: args.keyGeneration, envelope: digest, by: access.device._id }, args.admission)) fail('INVALID_SIGNATURE', 'The admission is not signed by this device.');
    await storeEnvelope(ctx, access, target, args.keyGeneration, args);
    // Kept with what it covers, so every other trusted device can check the admission chain before it wraps a key for this one.
    await ctx.db.patch(target._id, { status: 'trusted', trustedAt: Date.now(), trustedBy: access.device._id, admission: { signature: args.admission, keyGeneration: args.keyGeneration, envelope: digest } });
    await audit(ctx, access.account._id, 'device.trusted', target._id);
    return { trusted: target._id };
  },
});

/**
 * A new key for exactly the trusted devices that remain: after a key holder was removed (`rotationNeeded`), or when a desktop saw
 * a device it verified leave the account and will not encrypt under a key that device may know.
 */
export const rotate = mutation({
  /**
   * `history`: the new generation's key history record (every older key, the devices that held them), encrypted under the new key.
   * `recovery`: the new key sealed to the account's recovery key, so the offline recovery key keeps opening the newest library.
   */
  args: { keyGeneration: v.number(), envelopes: v.array(v.object({ deviceId: v.string(), ...envelopeArgs })), history: v.optional(historyArg), recovery: v.optional(v.object({ recoveryId: v.string(), envelope: sealedArg })) },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'device.rotate');
    if (access.account.keyGeneration < 1) fail('CONFLICT', 'This account has no library key yet.');
    if (args.keyGeneration !== access.account.keyGeneration + 1) fail('CONFLICT', 'The library key changed. Reload and try again.');
    const trusted = (await liveDevices(ctx, access.account._id)).filter(d => d.status === 'trusted');
    const named = new Set(args.envelopes.map(e => e.deviceId));
    if (named.size !== args.envelopes.length || named.size !== trusted.length || !trusted.every(d => named.has(d._id))) fail('CONFLICT', 'The trusted devices changed. Reload and try again.');
    for (const envelope of args.envelopes) {
      checkEnvelope(envelope);
      await storeEnvelope(ctx, access, trusted.find(d => d._id === envelope.deviceId)!, args.keyGeneration, envelope);
    }
    if (args.history) await storeHistory(ctx, access, args.keyGeneration, args.history);
    if (args.recovery) {
      // Only for the recovery key the device checked: one made meanwhile is brought up to date by `recovery:refresh` instead.
      const recovery = await recoveryOf(ctx, access.account._id);
      if (recovery && recovery.recoveryId === args.recovery.recoveryId) await storeRecoveryEnvelope(ctx, access, recovery, args.keyGeneration, args.recovery.envelope);
    }
    await ctx.db.patch(access.account._id, { keyGeneration: args.keyGeneration, rotationNeeded: false });
    await audit(ctx, access.account._id, 'library.rotated', access.device._id);
    return { keyGeneration: args.keyGeneration, rotated: true };
  },
});

export const setProfile = mutation({
  args: { ciphertext: v.string(), keyGeneration: v.number() },
  handler: async (ctx, args) => {
    const { device, account } = await hostedAccess(ctx, 'trusted', 'device.profile');
    if (args.ciphertext.length > CLOUD_LIMITS.profileChars || !/^[A-Za-z0-9_-]+$/.test(args.ciphertext)) fail('INVALID_INPUT', 'The device profile is too large.');
    // Never under an old generation, nor the current one once a device that held it is gone.
    if (args.keyGeneration !== account.keyGeneration || account.rotationNeeded) fail('CONFLICT', 'The library key changed. Reload and try again.');
    await ctx.db.patch(device._id, { profile: { ciphertext: args.ciphertext, keyGeneration: args.keyGeneration, updatedAt: Date.now() } });
    return { ok: true };
  },
});

/**
 * This device states that another trusted device of the account, with exactly its listed keys, is the person's (it linked that
 * device itself, or accepted it through such statements). Replaces this device's earlier statement about it.
 */
export const vouch = mutation({
  args: { deviceId: v.string(), signature: v.string() },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'device.vouch');
    const target = await sameAccountDevice(ctx, access, args.deviceId);
    if (target.status !== 'trusted' || target._id === access.device._id) return fail('CONFLICT', 'Only another trusted device can be vouched for.');
    const signed = isBase64UrlOf(args.signature, 64) && verifyStatement(access.device.signingKey, 'device.vouch', { accountId: access.account._id, deviceId: target._id, signingKey: target.signingKey, encryptionKey: target.encryptionKey, by: access.device._id }, args.signature);
    if (!signed) fail('INVALID_SIGNATURE', 'The statement is not signed by this device.');
    const others = (target.vouches ?? []).filter(x => x.by !== access.device._id).slice(-(CLOUD_LIMITS.maxDevices - 1));
    await ctx.db.patch(target._id, { vouches: [...others, { by: access.device._id, signature: args.signature, at: Date.now() }] });
    return { ok: true };
  },
});

/** Signing out: the device removes itself. Its sessions end, and its envelopes and inventory are deleted. */
export const retire = mutation({
  args: {},
  handler: async ctx => {
    const { device } = await deviceAccess(ctx, 'any');
    await removeDevice(ctx, device, 'device.retired');
    return { ok: true };
  },
});
