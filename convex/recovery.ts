/**
 * Recovery and key continuity (docs/KILN_CLOUD_RECOVERY.md).
 *
 * - The recovery key. A trusted device makes it, the person saves its secret offline, and the device registers the public half
 *   (`create`): two public keys, a root statement signed with the recovery key itself (bound to the account, the deployment and a
 *   commitment to the library key then current), the device's own statement about it, and the library key sealed to it. Every
 *   later key renewal seals the new key to it too (devices.ts `rotate`, `refresh` here). The server can open none of it.
 * - A locked library: the account has a library, but no trusted device holds its key. New devices join waiting
 *   (enrollment.ts) and nothing here or in devices.ts resets the library by itself.
 * - Recovering it (`open`, `finish`) needs three things at once: a waiting device of the account, a permission the person gave on
 *   the account site after a recent verification (`authorize`, single use, ten minutes, for that device), and proofs signed with
 *   the recovery key, which only the saved file can produce. The proofs name the account, deployment, recovery key, device and
 *   its keys, the permission and its nonce, and the generation, so none of them can be replayed for anything else.
 * - Starting a new library instead (`reset`) needs the waiting device and a permission for that purpose, and forgets the previous
 *   library's recovery key, key history, key envelopes and inventories in the same transaction.
 *
 * Pending devices read nothing encrypted here without recovering: `status` says only whether the library is locked and whether
 * a recovery key exists, and `open` answers the sealed copy only to a proof made with the recovery key, under a permission.
 */
import { v } from 'convex/values';
import { action, internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { audit, deleteInventories, deviceAccess, fail, freshHuman, rateLimit, type DeviceAccess } from './lib/access';
import { confirmRecentVerification } from './lib/clerk';
import { checkHistory, checkSealed, forgetLibrary, historyArg, recoveryOf, sealedArg, storeHistory, storeRecoveryEnvelope } from './lib/history';
import { storeEnvelope } from './devices';
import { hostedAccess, requireHostedAccess } from './lib/policy';
import { isolateLibrary } from './lifecycle';
import { dropLibraryRequests } from './lib/requestTables';
import { envelopeDigest, isBase64UrlOf, toBase64Url } from '../packages/protocol/cloud';
import { RECOVERY_LIMITS, historyDigest, isDeployment, isDigest, isRecoveryId, recoveryFingerprint, verifyRecoveryStatement } from '../packages/protocol/recovery';

const HOUR = 3_600_000;
const purposeArg = v.union(v.literal('recover'), v.literal('reset'));
type Purpose = 'recover' | 'reset';

async function liveDevices(ctx: QueryCtx, accountId: Id<'accounts'>) {
  return (await ctx.db.query('devices').withIndex('by_account', q => q.eq('accountId', accountId)).collect()).filter(d => d.status !== 'revoked');
}
/** An account whose library exists but whose key no live device holds. */
async function locked(ctx: QueryCtx, account: Doc<'accounts'>) {
  return account.keyGeneration > 0 && !(await liveDevices(ctx, account._id)).some(d => d.status === 'trusted');
}
const grantsOf = (ctx: QueryCtx, deviceId: Id<'devices'>) => ctx.db.query('recoveryGrants').withIndex('by_device', q => q.eq('deviceId', deviceId)).collect();
const live = (grant: Doc<'recoveryGrants'>) => grant.usedAt === undefined && grant.expiresAt > Date.now();

/** What a device may know about recovery. Pending devices learn only what they need to offer recovery or a new library. */
export const status = query({
  args: {},
  handler: async ctx => {
    const { device, account } = await deviceAccess(ctx, 'any');
    const isLocked = await locked(ctx, account), recovery = await recoveryOf(ctx, account._id);
    const grant = device.status === 'pending' ? (await grantsOf(ctx, device._id)).filter(live).at(-1) ?? null : null;
    const shown = recovery && (device.status === 'trusted' || isLocked);
    const newest = device.status === 'trusted' ? await ctx.db.query('keyHistory').withIndex('by_account', q => q.eq('accountId', account._id)).order('desc').first() : null;
    return {
      keyGeneration: account.keyGeneration, libraryFrom: account.libraryFrom ?? 1, locked: isLocked,
      grant: grant ? { id: grant._id, nonce: grant.nonce, purpose: grant.purpose, expiresAt: grant.expiresAt } : null,
      // For trusted devices: the newest key history record's generation, so a missing one is written (`putHistory`).
      historyAt: newest?.keyGeneration ?? null,
      recovery: shown ? {
        recoveryId: recovery.recoveryId, deployment: recovery.deployment, createdAt: recovery.createdAt, keyGeneration: recovery.keyGeneration, envelopeGeneration: recovery.envelope.keyGeneration,
        // The public keys and signatures, for trusted devices to check before they seal a library key to it.
        detail: device.status === 'trusted' ? { signingKey: recovery.signingKey, encryptionKey: recovery.encryptionKey, keyCommit: recovery.keyCommit, rootSignature: recovery.rootSignature, by: recovery.by, bySigningKey: recovery.bySigningKey, statement: recovery.statement } : null,
      } : null,
    };
  },
});

/**
 * Registers a recovery key that a trusted device made and the person saved. `replaces`: the recovery key the device last saw (or
 * null), so two devices making one at once can't silently replace each other's; the second is refused and says so. The same
 * recovery key again is a retry after a lost answer.
 */
export const create = mutation({
  args: {
    recoveryId: v.string(), deployment: v.string(), signingKey: v.string(), encryptionKey: v.string(), keyGeneration: v.number(), keyCommit: v.string(),
    rootSignature: v.string(), statement: v.string(), envelope: v.object({ keyGeneration: v.number(), enc: v.string(), ciphertext: v.string(), signature: v.string() }), replaces: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'recovery.manage'), { account, device } = access;
    if (!isRecoveryId(args.recoveryId) || !isDeployment(args.deployment) || !isBase64UrlOf(args.signingKey, 32) || !isBase64UrlOf(args.encryptionKey, 32) || args.signingKey === args.encryptionKey || !isDigest(args.keyCommit) || !Number.isSafeInteger(args.keyGeneration)) fail('INVALID_INPUT', 'Malformed recovery key.');
    if (recoveryFingerprint(args.signingKey, args.encryptionKey) !== args.recoveryId) fail('INVALID_INPUT', 'The recovery key ID doesn’t match its keys.');
    const fields = { accountId: account._id, deployment: args.deployment, recoveryId: args.recoveryId, signingKey: args.signingKey, encryptionKey: args.encryptionKey, keyGeneration: args.keyGeneration };
    if (!verifyRecoveryStatement(args.signingKey, 'recovery.root', { ...fields, keyCommit: args.keyCommit, by: device._id, bySigningKey: device.signingKey }, args.rootSignature)) fail('INVALID_SIGNATURE', 'The recovery key’s own statement doesn’t check out.');
    if (!verifyRecoveryStatement(device.signingKey, 'recovery.key', { ...fields, by: device._id }, args.statement)) fail('INVALID_SIGNATURE', 'The recovery key is not signed by this device.');
    const existing = await recoveryOf(ctx, account._id);
    const { keyGeneration: sealedAt, ...sealed } = args.envelope;
    if (existing && existing.recoveryId === args.recoveryId) {
      if (existing.signingKey !== args.signingKey || existing.encryptionKey !== args.encryptionKey || existing.by !== device._id) return fail('CONFLICT', 'The recovery key changed meanwhile.');
      if (sealedAt > existing.envelope.keyGeneration && sealedAt === account.keyGeneration && !account.rotationNeeded) await storeRecoveryEnvelope(ctx, access, existing, sealedAt, sealed);
      return { recoveryId: existing.recoveryId, created: false };
    }
    if ((existing?.recoveryId ?? null) !== args.replaces) fail('CONFLICT', 'Another machine made a new recovery key meanwhile.');
    // The root commits to a generation of this library that the key history can lead back to.
    if (args.keyGeneration < (account.libraryFrom ?? 1) || args.keyGeneration > account.keyGeneration) fail('CONFLICT', 'The library changed since this recovery key was made. Make a new one.');
    if (sealedAt !== account.keyGeneration || account.rotationNeeded) fail('CONFLICT', 'The library key changed. Reload and try again.');
    checkSealed(sealed);
    if (!verifyRecoveryStatement(device.signingKey, 'recovery.envelope', { accountId: account._id, recoveryId: args.recoveryId, keyGeneration: sealedAt, envelope: envelopeDigest(sealed), by: device._id }, sealed.signature)) fail('INVALID_SIGNATURE', 'The recovery envelope is not signed by this device.');
    await rateLimit(ctx, `recovery.create:${account._id}`, 10, HOUR, 'Too many recovery keys made in the last hour. Try again later.');
    if (existing) await ctx.db.delete(existing._id);
    const now = Date.now();
    await ctx.db.insert('recoveryKeys', {
      ...fields, keyCommit: args.keyCommit, rootSignature: args.rootSignature, by: device._id, bySigningKey: device.signingKey, statement: args.statement, createdAt: now,
      envelope: { keyGeneration: sealedAt, enc: sealed.enc, ciphertext: sealed.ciphertext, by: device._id, bySigningKey: device.signingKey, signature: sealed.signature, updatedAt: now },
    });
    await audit(ctx, account._id, 'recovery.created', device._id);
    return { recoveryId: args.recoveryId, created: true };
  },
});

/** Seals the current library key to the recovery key, when a renewal happened without it (an older Kiln, a failed write). */
export const refresh = mutation({
  args: { recoveryId: v.string(), keyGeneration: v.number(), envelope: sealedArg },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'recovery.manage');
    const recovery = await recoveryOf(ctx, access.account._id);
    if (!recovery || recovery.recoveryId !== args.recoveryId) return fail('CONFLICT', 'The recovery key changed meanwhile.');
    if (args.keyGeneration !== access.account.keyGeneration || access.account.rotationNeeded) fail('CONFLICT', 'The library key changed. Reload and try again.');
    if (recovery.envelope.keyGeneration === args.keyGeneration) return { updated: false };
    await storeRecoveryEnvelope(ctx, access, recovery, args.keyGeneration, args.envelope);
    return { updated: true };
  },
});

/** Key history records up to `atMost`, newest first, for trusted devices: each opens with its own generation's key. */
export const history = query({
  args: { atMost: v.number() },
  handler: async (ctx, args) => {
    const { account } = await hostedAccess(ctx, 'trusted', 'recovery.manage');
    if (!Number.isSafeInteger(args.atMost) || args.atMost < 1) return [];
    const rows = await ctx.db.query('keyHistory').withIndex('by_account', q => q.eq('accountId', account._id).lte('keyGeneration', args.atMost)).order('desc').take(RECOVERY_LIMITS.historyPerRead);
    return rows.map(r => ({ keyGeneration: r.keyGeneration, ciphertext: r.ciphertext, previous: r.previous, by: r.by, signature: r.signature }));
  },
});

/** The record of the current generation, when the renewal that made it couldn't write one (an older Kiln). Written once. */
export const putHistory = mutation({
  args: { keyGeneration: v.number(), history: historyArg },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'recovery.manage');
    if (args.keyGeneration !== access.account.keyGeneration || args.keyGeneration < 1) fail('CONFLICT', 'The library key changed. Reload and try again.');
    await storeHistory(ctx, access, args.keyGeneration, args.history);
    return { ok: true };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------
// The person's permission, from the account site

/**
 * Lets one waiting device of the signed-in person's account recover the locked library (`recover`) or start a new one (`reset`),
 * for ten minutes, once. Needs a factor verified in the last few minutes (`sessionToken`: the person's Clerk session token,
 * fetched just now; checked, never kept). Refused while any trusted device exists: that device admits new ones instead.
 */
export const authorize = action({
  args: { deviceId: v.string(), purpose: purposeArg, sessionToken: v.string() },
  handler: async (ctx, args): Promise<{ ok: true; expiresAt: number; keyId: string }> => {
    const confirmed = await confirmRecentVerification(ctx, args.sessionToken);
    return ctx.runMutation(internal.recovery.authorizeConfirmed, { deviceId: args.deviceId, purpose: args.purpose, confirmation: confirmed });
  },
});
export const authorizeConfirmed = internalMutation({
  args: { deviceId: v.string(), purpose: purposeArg, confirmation: v.object({ tokenIdentifier: v.string(), proof: v.string(), expiresAt: v.number() }) },
  handler: async (ctx, args): Promise<{ ok: true; expiresAt: number; keyId: string }> => {
    const { account } = await freshHuman(ctx, args.confirmation);
    const id = ctx.db.normalizeId('devices', args.deviceId), device = id ? await ctx.db.get(id) : null;
    if (!account || !device || device.accountId !== account._id) return fail('NOT_FOUND', 'No such machine in your account.');
    await requireHostedAccess(ctx, account, 'recovery.manage');
    if (device.status !== 'pending') fail('CONFLICT', 'Only a machine that is waiting to be trusted can recover the library or start a new one.');
    if (account.keyGeneration < 1) fail('CONFLICT', 'This account has no library yet: the machine starts one by itself.');
    if (!await locked(ctx, account)) fail('CONFLICT', 'A trusted machine is still in this account. Trust the new machine from it instead.');
    if (args.purpose === 'recover' && !await recoveryOf(ctx, account._id)) fail('NOT_FOUND', 'This account has no recovery key, so the library can’t be recovered. You can start a new one.');
    await rateLimit(ctx, `recovery.allow:${account._id}`, RECOVERY_LIMITS.grantsPerHour, HOUR, 'Too many permissions given in the last hour. Try again later.');
    // One permission per device at a time: a new one replaces the previous.
    for (const old of await grantsOf(ctx, device._id)) await ctx.db.delete(old._id);
    const now = Date.now(), expiresAt = now + RECOVERY_LIMITS.grantTtlMs;
    await ctx.db.insert('recoveryGrants', { accountId: account._id, deviceId: device._id, purpose: args.purpose, nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), createdAt: now, expiresAt });
    await audit(ctx, account._id, 'recovery.allowed', device._id);
    return { ok: true, expiresAt, keyId: device.keyId };
  },
});

/** The calling device's permission `raw` for `purpose`, however it stands, or EXPIRED. */
async function grantFor(ctx: QueryCtx, access: DeviceAccess, raw: string, purpose: Purpose) {
  const id = ctx.db.normalizeId('recoveryGrants', raw), grant = id ? await ctx.db.get(id) : null;
  if (!grant || grant.deviceId !== access.device._id || grant.accountId !== access.account._id || grant.purpose !== purpose) return fail('EXPIRED', 'That permission isn’t valid any more. Allow it again on the account site.');
  return grant;
}
function usable(grant: Doc<'recoveryGrants'>) {
  if (grant.usedAt !== undefined) fail('EXPIRED', 'That permission was already used. Allow it again on the account site.');
  if (grant.expiresAt <= Date.now()) fail('EXPIRED', 'That permission expired. Allow it again on the account site.');
}
/** Recovering or starting over makes this device the only key holder: only a waiting device of a locked account may. */
async function requireLocked(ctx: QueryCtx, access: DeviceAccess) {
  if (access.device.status !== 'pending') fail('CONFLICT', 'This machine already holds the library key.');
  if (!await locked(ctx, access.account)) fail('CONFLICT', 'A trusted machine is in this account now. Trust this machine from it instead.');
}
/**
 * A retry after a lost answer: the permission was used by this device for exactly these records. Read only; anything else is
 * a spent permission.
 */
async function replay(ctx: QueryCtx, access: DeviceAccess, grant: Doc<'recoveryGrants'>, keyGeneration: number, envelope: { enc: string; ciphertext: string }) {
  if (grant.usedGeneration !== keyGeneration || access.device.status !== 'trusted') return fail('EXPIRED', 'That permission was already used. Allow it again on the account site.');
  const stored = await ctx.db.query('keyEnvelopes').withIndex('by_device', q => q.eq('deviceId', access.device._id).eq('keyGeneration', keyGeneration)).unique();
  if (!stored || envelopeDigest(stored) !== envelopeDigest(envelope)) return fail('EXPIRED', 'That permission was already used. Allow it again on the account site.');
  return { keyGeneration, done: true as const };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Recovering

/**
 * The sealed copy of the library key, the key history it opens and the account's devices (with the admissions that name who
 * trusted whom), for a waiting device that proves it holds the recovery key, under the person's permission. Reads only.
 */
export const open = query({
  args: { grant: v.string(), proof: v.string() },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'any', 'recovery.manage'), { device, account } = access;
    await requireLocked(ctx, access);
    const grant = await grantFor(ctx, access, args.grant, 'recover');
    usable(grant);
    const recovery = await recoveryOf(ctx, account._id);
    if (!recovery) return fail('NOT_FOUND', 'This account has no recovery key.');
    const proven = verifyRecoveryStatement(recovery.signingKey, 'recovery.open', { accountId: account._id, deployment: recovery.deployment, recoveryId: recovery.recoveryId, deviceId: device._id, signingKey: device.signingKey, encryptionKey: device.encryptionKey, grant: grant._id, nonce: grant.nonce, keyGeneration: account.keyGeneration }, args.proof);
    if (!proven) return fail('INVALID_SIGNATURE', 'That recovery key isn’t this account’s current one.');
    const history = await ctx.db.query('keyHistory').withIndex('by_account', q => q.eq('accountId', account._id).lte('keyGeneration', recovery.envelope.keyGeneration)).order('desc').take(RECOVERY_LIMITS.historyPerRead);
    const devices = await ctx.db.query('devices').withIndex('by_account', q => q.eq('accountId', account._id)).take(RECOVERY_LIMITS.devicesPerRead);
    return {
      keyGeneration: account.keyGeneration,
      recovery: { recoveryId: recovery.recoveryId, deployment: recovery.deployment, signingKey: recovery.signingKey, encryptionKey: recovery.encryptionKey, keyGeneration: recovery.keyGeneration, keyCommit: recovery.keyCommit, rootSignature: recovery.rootSignature, by: recovery.by, bySigningKey: recovery.bySigningKey },
      envelope: { keyGeneration: recovery.envelope.keyGeneration, enc: recovery.envelope.enc, ciphertext: recovery.envelope.ciphertext, by: recovery.envelope.by, bySigningKey: recovery.envelope.bySigningKey, signature: recovery.envelope.signature },
      history: history.map(r => ({ keyGeneration: r.keyGeneration, ciphertext: r.ciphertext, previous: r.previous, by: r.by, signature: r.signature })),
      devices: devices.filter(d => d._id !== device._id).map(d => ({ id: d._id, signingKey: d.signingKey, encryptionKey: d.encryptionKey, trustedBy: d.trustedBy ?? null, admission: d.admission ? { signature: d.admission.signature, keyGeneration: d.admission.keyGeneration, envelope: d.admission.envelope } : null })),
    };
  },
});

/**
 * Makes the recovering device the library's key holder at the next generation, in one transaction: its own envelope of a new
 * library key, the new generation's key history record (every older key, encrypted under the new one), and the new key sealed to
 * the recovery key, all bound by a proof made with the recovery key for this permission. No other device gets the new key.
 */
export const finish = mutation({
  args: { grant: v.string(), keyGeneration: v.number(), envelope: sealedArg, history: historyArg, recoveryEnvelope: sealedArg, proof: v.string() },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'any', 'recovery.manage'), { device, account } = access;
    const grant = await grantFor(ctx, access, args.grant, 'recover');
    if (grant.usedAt !== undefined) return replay(ctx, access, grant, args.keyGeneration, args.envelope);
    usable(grant);
    await requireLocked(ctx, access);
    const recovery = await recoveryOf(ctx, account._id);
    if (!recovery) return fail('NOT_FOUND', 'This account has no recovery key.');
    if (args.keyGeneration !== account.keyGeneration + 1) fail('CONFLICT', 'The library key changed. Try again.');
    checkSealed(args.envelope); checkSealed(args.recoveryEnvelope); checkHistory(args.history);
    const proven = verifyRecoveryStatement(recovery.signingKey, 'recovery.finish', {
      accountId: account._id, deployment: recovery.deployment, recoveryId: recovery.recoveryId, deviceId: device._id, signingKey: device.signingKey, encryptionKey: device.encryptionKey,
      grant: grant._id, nonce: grant.nonce, keyGeneration: args.keyGeneration, envelope: envelopeDigest(args.envelope), history: historyDigest(args.history.ciphertext), recoveryEnvelope: envelopeDigest(args.recoveryEnvelope),
    }, args.proof);
    if (!proven) return fail('INVALID_SIGNATURE', 'That recovery key isn’t this account’s current one.');
    return becomeHolder(ctx, access, grant, args.keyGeneration, args, 'library.recovered', async trusted => {
      await storeRecoveryEnvelope(ctx, trusted, recovery, args.keyGeneration, args.recoveryEnvelope);
    });
  },
});

/**
 * Starts a new library instead, after the person was warned on both screens that the previous one can't be read again. The
 * previous library's recovery key, key history, every key envelope and every inventory are deleted; the device's signature binds
 * the new key and record to this permission.
 */
export const reset = mutation({
  args: { grant: v.string(), keyGeneration: v.number(), envelope: sealedArg, history: historyArg, signature: v.string() },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'any', 'recovery.manage'), { device, account } = access;
    const grant = await grantFor(ctx, access, args.grant, 'reset');
    if (grant.usedAt !== undefined) return replay(ctx, access, grant, args.keyGeneration, args.envelope);
    usable(grant);
    await requireLocked(ctx, access);
    if (args.keyGeneration !== account.keyGeneration + 1) fail('CONFLICT', 'The library key changed. Try again.');
    checkSealed(args.envelope); checkHistory(args.history);
    const signed = verifyRecoveryStatement(device.signingKey, 'library.reset', { accountId: account._id, deviceId: device._id, signingKey: device.signingKey, encryptionKey: device.encryptionKey, grant: grant._id, nonce: grant.nonce, keyGeneration: args.keyGeneration, envelope: envelopeDigest(args.envelope), history: historyDigest(args.history.ciphertext) }, args.signature);
    if (!signed) return fail('INVALID_SIGNATURE', 'The new library is not signed by this device.');
    await forgetLibrary(ctx, account._id);
    for (const envelope of await ctx.db.query('keyEnvelopes').withIndex('by_account', q => q.eq('accountId', account._id)).collect()) await ctx.db.delete(envelope._id);
    for (const d of await ctx.db.query('devices').withIndex('by_account', q => q.eq('accountId', account._id)).collect()) await deleteInventories(ctx, d._id);
    const result = await becomeHolder(ctx, access, grant, args.keyGeneration, args, 'library.reset');
    await ctx.db.patch(account._id, { libraryFrom: args.keyGeneration });
    // The old library's releases and uploads can never be read again: they leave storage and stop counting (lifecycle.ts).
    await isolateLibrary(ctx, account, args.keyGeneration);
    // Remote-request grants were made for the old library: they go, and no request still open can be claimed (lib/requestTables.ts).
    await dropLibraryRequests(ctx, account._id);
    return result;
  },
});

/** The device becomes trusted and the only holder of `keyGeneration`, with its envelope and key history record; the permission is spent. */
async function becomeHolder(ctx: MutationCtx, access: DeviceAccess, grant: Doc<'recoveryGrants'>, keyGeneration: number, args: { envelope: { enc: string; ciphertext: string; signature: string }; history: { ciphertext: string; previous: string | null; signature: string } }, kind: 'library.recovered' | 'library.reset', more?: (trusted: DeviceAccess) => Promise<void>) {
  const now = Date.now();
  await ctx.db.patch(access.device._id, { status: 'trusted', trustedAt: now });
  const trusted: DeviceAccess = { device: { ...access.device, status: 'trusted', trustedAt: now }, account: access.account };
  // Its own envelope, signed by itself (`library.key`) like a founder's; storeEnvelope checks the signature.
  await storeEnvelope(ctx, trusted, trusted.device, keyGeneration, args.envelope);
  await storeHistory(ctx, trusted, keyGeneration, args.history);
  await more?.(trusted);
  await ctx.db.patch(access.account._id, { keyGeneration, rotationNeeded: false });
  await ctx.db.patch(grant._id, { usedAt: now, usedGeneration: keyGeneration });
  await audit(ctx, access.account._id, kind, access.device._id);
  return { keyGeneration, done: true as const };
}
