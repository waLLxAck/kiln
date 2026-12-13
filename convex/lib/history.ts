/**
 * Writing key history records and recovery envelopes (docs/KILN_CLOUD_RECOVERY.md), for devices.ts (establish, rotate) and
 * recovery.ts (recover, start over, backfill). The server can read neither: a record is encrypted under the generation it
 * belongs to, an envelope is sealed to the recovery key. What it checks is who wrote them, that they are for the account's
 * current generation, and that a record, once written, is never replaced.
 */
import { v } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { fail, type DeviceAccess } from './access';
import { envelopeDigest, isBase64UrlOf } from '../../packages/protocol/cloud';
import { historyDigest, isDigest, isHistoryCiphertext, verifyRecoveryStatement } from '../../packages/protocol/recovery';

export const historyArg = v.object({ ciphertext: v.string(), previous: v.union(v.string(), v.null()), signature: v.string() });
export const sealedArg = v.object({ enc: v.string(), ciphertext: v.string(), signature: v.string() });
export type HistoryArg = { ciphertext: string; previous: string | null; signature: string };
export type SealedArg = { enc: string; ciphertext: string; signature: string };

/** HPKE X25519: a 32-byte encapsulated key; AES-256-GCM over a 32-byte key: 48 bytes with the tag. */
export function checkSealed(envelope: SealedArg) {
  if (!isBase64UrlOf(envelope.enc, 32) || !isBase64UrlOf(envelope.ciphertext, 48) || !isBase64UrlOf(envelope.signature, 64)) fail('INVALID_INPUT', 'Malformed key envelope.');
}
export function checkHistory(history: HistoryArg) {
  if (!isHistoryCiphertext(history.ciphertext) || (history.previous !== null && !isDigest(history.previous)) || !isBase64UrlOf(history.signature, 64)) fail('INVALID_INPUT', 'Malformed key history record.');
}

export const historyAt = (ctx: QueryCtx, accountId: Id<'accounts'>, keyGeneration: number) =>
  ctx.db.query('keyHistory').withIndex('by_account', q => q.eq('accountId', accountId).eq('keyGeneration', keyGeneration)).unique();

/**
 * Stores the record of `keyGeneration`, written and signed by the calling device. Insert only: the same record again is accepted
 * (a retry after a lost answer), a different one for a generation that has one is refused, so no device can rewrite history.
 */
export async function storeHistory(ctx: MutationCtx, access: DeviceAccess, keyGeneration: number, history: HistoryArg) {
  checkHistory(history);
  const digest = historyDigest(history.ciphertext);
  const signed = verifyRecoveryStatement(access.device.signingKey, 'library.history', { accountId: access.account._id, keyGeneration, digest, previous: history.previous, by: access.device._id }, history.signature);
  if (!signed) fail('INVALID_SIGNATURE', 'The key history record is not signed by this device.');
  const existing = await historyAt(ctx, access.account._id, keyGeneration);
  if (existing) {
    if (existing.digest === digest && existing.by === access.device._id) return existing._id;
    return fail('CONFLICT', 'This generation already has its key history.');
  }
  return ctx.db.insert('keyHistory', { accountId: access.account._id, keyGeneration, ciphertext: history.ciphertext, digest, previous: history.previous, by: access.device._id, signature: history.signature, createdAt: Date.now() });
}

export const recoveryOf = (ctx: QueryCtx, accountId: Id<'accounts'>) => ctx.db.query('recoveryKeys').withIndex('by_account', q => q.eq('accountId', accountId)).unique();

/**
 * Replaces the library key sealed to the recovery key with one for `keyGeneration`, sealed and signed by the calling device. Never
 * with an older generation than the one it holds.
 */
export async function storeRecoveryEnvelope(ctx: MutationCtx, access: DeviceAccess, recovery: Doc<'recoveryKeys'>, keyGeneration: number, envelope: SealedArg) {
  checkSealed(envelope);
  if (keyGeneration < recovery.envelope.keyGeneration) fail('CONFLICT', 'A newer library key is already sealed to the recovery key.');
  const signed = verifyRecoveryStatement(access.device.signingKey, 'recovery.envelope', { accountId: access.account._id, recoveryId: recovery.recoveryId, keyGeneration, envelope: envelopeDigest(envelope), by: access.device._id }, envelope.signature);
  if (!signed) fail('INVALID_SIGNATURE', 'The recovery envelope is not signed by this device.');
  await ctx.db.patch(recovery._id, { envelope: { keyGeneration, enc: envelope.enc, ciphertext: envelope.ciphertext, by: access.device._id, bySigningKey: access.device.signingKey, signature: envelope.signature, updatedAt: Date.now() } });
}

/** Everything of the previous library that a new one must not inherit: its recovery key and its key history. */
export async function forgetLibrary(ctx: MutationCtx, accountId: Id<'accounts'>) {
  const recovery = await recoveryOf(ctx, accountId);
  if (recovery) await ctx.db.delete(recovery._id);
  for (const row of await ctx.db.query('keyHistory').withIndex('by_account', q => q.eq('accountId', accountId)).collect()) await ctx.db.delete(row._id);
}
