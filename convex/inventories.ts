/**
 * Encrypted inventories: each trusted device may publish, for the personal locations its owner chose to share, which skills it
 * has and how they compare. The ciphertext is opaque here. Uploads come in chunks (documents are limited to 1 MB) under a new,
 * higher generation; only a complete generation whose size and digest check out becomes readable, and it replaces the older one.
 * Only the reporting device can write its inventory; only trusted devices of the same account can read it.
 *
 * Every step of an upload (begin, each chunk, complete) re-checks that the key it was encrypted under is still the account's
 * current one and that no key holder was removed since: an upload that straddles a removal or a renewal is dropped instead of
 * becoming readable under a key a removed device may know.
 */
import { v } from 'convex/values';
import { mutation, query, type MutationCtx } from './_generated/server';
import type { Doc } from './_generated/dataModel';
import { deleteInventories, deviceAccess, fail, sameAccountDevice, type DeviceAccess } from './lib/access';
import { hostedAccess, requireHostedAccess } from './lib/policy';
import { CLOUD_LIMITS, fromBase64Url, sha256Hex } from '../packages/protocol/cloud';

const B64 = /^[A-Za-z0-9_-]+$/;

/** This device's upload in progress. A stale one (see `stale`) stays unreadable; the next `begin` or the hourly sweep drops it. */
async function liveUpload(ctx: MutationCtx, access: DeviceAccess, raw: string): Promise<Doc<'inventories'>> {
  const id = ctx.db.normalizeId('inventories', raw), inventory = id ? await ctx.db.get(id) : null;
  if (!inventory || inventory.deviceId !== access.device._id || inventory.status !== 'uploading') return fail('NOT_FOUND', 'No such upload.');
  return inventory;
}
/** Encrypted under a generation that is no longer current, or under the current one after a key holder was removed. */
const stale = (access: DeviceAccess, inventory: Doc<'inventories'>) => inventory.keyGeneration !== access.account.keyGeneration || access.account.rotationNeeded;

export const begin = mutation({
  args: { generation: v.number(), keyGeneration: v.number(), chunks: v.number(), size: v.number(), digest: v.string() },
  handler: async (ctx, args) => {
    const { device, account } = await hostedAccess(ctx, 'trusted', 'inventory.write');
    if (!Number.isSafeInteger(args.generation) || args.generation < 1) fail('INVALID_INPUT', 'Invalid inventory generation.');
    if (args.keyGeneration !== account.keyGeneration || account.rotationNeeded) fail('CONFLICT', 'The library key changed. Reload and try again.');
    if (!Number.isInteger(args.chunks) || args.chunks < 1 || args.chunks > CLOUD_LIMITS.maxChunks || !Number.isInteger(args.size) || args.size < 1 || args.size > CLOUD_LIMITS.inventoryChars || !/^[a-f0-9]{64}$/.test(args.digest)) fail('INVALID_INPUT', 'The inventory is too large or malformed.');
    const existing = await ctx.db.query('inventories').withIndex('by_device', q => q.eq('deviceId', device._id)).collect();
    // Older generations are rejected, so a delayed upload can never replace a newer one.
    if (existing.some(i => i.generation >= args.generation)) fail('CONFLICT', 'A newer inventory was already sent.');
    // An abandoned upload is dropped; the complete generation stays readable until this one completes.
    if (existing.some(i => i.status === 'uploading')) await deleteInventories(ctx, device._id, existing.filter(i => i.status === 'complete').at(-1)?._id);
    const inventoryId = await ctx.db.insert('inventories', { accountId: account._id, deviceId: device._id, generation: args.generation, keyGeneration: args.keyGeneration, status: 'uploading', chunks: args.chunks, size: args.size, digest: args.digest, createdAt: Date.now() });
    return { inventoryId };
  },
});

export const put = mutation({
  args: { inventoryId: v.string(), index: v.number(), data: v.string() },
  handler: async (ctx, args) => {
    const access = await deviceAccess(ctx, 'trusted');
    const inventory = await liveUpload(ctx, access, args.inventoryId);
    await requireHostedAccess(ctx, access.account, 'inventory.write', { since: inventory.createdAt });
    if (stale(access, inventory)) return fail('CONFLICT', 'The library key changed. Reload and try again.');
    if (!Number.isInteger(args.index) || args.index < 0 || args.index >= inventory.chunks || args.data.length > CLOUD_LIMITS.chunkChars || !B64.test(args.data)) fail('INVALID_INPUT', 'Malformed inventory chunk.');
    const existing = await ctx.db.query('inventoryChunks').withIndex('by_inventory', q => q.eq('inventoryId', inventory._id).eq('index', args.index)).unique();
    if (existing) await ctx.db.patch(existing._id, { data: args.data }); else await ctx.db.insert('inventoryChunks', { inventoryId: inventory._id, index: args.index, data: args.data });
    return { ok: true };
  },
});

export const complete = mutation({
  args: { inventoryId: v.string() },
  handler: async (ctx, args) => {
    const access = await deviceAccess(ctx, 'trusted'), device = access.device;
    const inventory = await liveUpload(ctx, access, args.inventoryId);
    // Started before access last resumed (a lapse, a pause): never completed afterwards. The desktop shares again.
    await requireHostedAccess(ctx, access.account, 'inventory.write', { since: inventory.createdAt });
    // Under a key that is no longer current, or that a removed device may know: never readable. The desktop shares again.
    if (stale(access, inventory)) return fail('CONFLICT', 'The library key changed. Reload and try again.');
    const chunks = await ctx.db.query('inventoryChunks').withIndex('by_inventory', q => q.eq('inventoryId', inventory._id)).collect();
    const data = chunks.sort((a, b) => a.index - b.index).map(c => c.data).join('');
    if (chunks.length !== inventory.chunks || data.length !== inventory.size || sha256Hex(data) !== inventory.digest) fail('INVALID_INPUT', 'The inventory upload is incomplete or damaged.');
    try { fromBase64Url(data); } catch { fail('INVALID_INPUT', 'The inventory upload is damaged.'); }
    await ctx.db.patch(inventory._id, { status: 'complete', completedAt: Date.now() });
    await deleteInventories(ctx, device._id, inventory._id);
    return { generation: inventory.generation };
  },
});

/** Stop sharing: this device's inventory is deleted. */
export const remove = mutation({
  args: {},
  handler: async ctx => {
    const { device } = await deviceAccess(ctx, 'any');
    await deleteInventories(ctx, device._id);
    return { ok: true };
  },
});

/** The latest complete inventory of a device in the caller's own account. */
export const read = query({
  args: { deviceId: v.string() },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'inventory.read');
    const target = await sameAccountDevice(ctx, access, args.deviceId);
    if (target.status === 'revoked') return null;
    const inventory = (await ctx.db.query('inventories').withIndex('by_device', q => q.eq('deviceId', target._id)).collect()).filter(i => i.status === 'complete').at(-1);
    if (!inventory) return null;
    const chunks = await ctx.db.query('inventoryChunks').withIndex('by_inventory', q => q.eq('inventoryId', inventory._id)).collect();
    return { deviceId: target._id, generation: inventory.generation, keyGeneration: inventory.keyGeneration, completedAt: inventory.completedAt ?? inventory.createdAt, data: chunks.sort((a, b) => a.index - b.index).map(c => c.data).join('') };
  },
});
