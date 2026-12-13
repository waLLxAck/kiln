/**
 * Synced preferences (docs/KILN_CLOUD_PREFERENCES.md): the theme and the distillation types, each opted into per field on each
 * machine. The server holds one signed, encrypted record per account and field and enforces three things:
 *
 * 1. Who: a trusted device of the account, live (lib/access.ts), allowed by billing, the operator and account closure
 *    (lib/policy.ts). Writing a value needs `preference.write` (paid access, uploads not paused); removing one, `preference.delete`
 *    (always, like deleting anything); reading and re-wrapping, `preference.read` / `preference.rewrap` (read access).
 * 2. What: only `theme` or `distillOff` (refused by the argument validators before anything runs), a well-formed record for this
 *    account, this device and the current library, signed by the calling device, its sealed value matching the signed digest and
 *    its content key wrapped and signed for exactly this record. Values are only written under the account's current key
 *    generation and never while a removed device may still know it (`rotationNeeded`).
 * 3. Order: a record replaces exactly the version it names (`prior`), in this transaction. Anything else is a CONFLICT and
 *    nothing changes: the writer reads the newer version and shows both values to the person. The same record sent again (a lost
 *    answer) is answered as written. A removal stays as a tombstone, so nothing prepared before it can land after it.
 *
 * Every lookup is scoped to the caller's account: another account's records can't be named, read or replaced.
 */
import { v } from 'convex/values';
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { fail, rateLimit, type DeviceAccess } from './lib/access';
import { hostedAccess, meter } from './lib/policy';
import { preferenceFieldValidator, preferenceWriteValidator } from './lib/preferenceTables';
import {
  PREFERENCE_FIELDS, PREFERENCE_LIMITS, isPreferenceWrappedKey, isSealedValue, preferenceKeyStatement, valueDigest, verifyPreferenceStatement, writeProblem,
  type PreferenceField, type PreferenceWrite,
} from '../packages/protocol/preferences';

const KEY_CHANGED = 'The library key changed. Kiln tries again with the new one.';
const CHANGED = 'This setting changed in Kiln Cloud meanwhile, so nothing was changed. Kiln shows both values to choose from.';

/** The account library's epoch: the first key generation of the current library (1 until a fresh start). */
export const libraryEpoch = (account: Pick<Doc<'accounts'>, 'libraryFrom'>) => account.libraryFrom ?? 1;
/** Encrypting under this generation would be an old-key write: not the current one, or the current one after a removal. */
const staleKey = (access: DeviceAccess, keyGeneration: number) => keyGeneration < 1 || keyGeneration !== access.account.keyGeneration || access.account.rotationNeeded;

/** The field's row, and the row only when it belongs to the current library (a left-behind library's row reads as none). */
async function rowOf(ctx: QueryCtx, account: Doc<'accounts'>, field: PreferenceField) {
  const row = await ctx.db.query('preferences').withIndex('by_field', q => q.eq('accountId', account._id).eq('field', field)).unique();
  return { row, current: row && row.libraryFrom === libraryEpoch(account) ? row : null };
}

/** The record is well formed, for this account, this device and the current library, and of the kind the function writes. */
function checkWrite(access: DeviceAccess, write: PreferenceWrite, op: PreferenceWrite['op']) {
  const problem = writeProblem(write);
  if (problem) fail('INVALID_INPUT', problem);
  if (write.op !== op) fail('INVALID_INPUT', op === 'set' ? 'This is a removal, not a value.' : 'This is a value, not a removal.');
  if (write.accountId !== access.account._id || write.by !== access.device._id) fail('INVALID_INPUT', 'This setting names another account or machine.');
  if (write.libraryFrom !== libraryEpoch(access.account)) fail('CONFLICT', 'Your Kiln Cloud library was started over. Choose again what to sync.');
}

/**
 * Stores `write` as the field's current version if the field is still exactly at `write.prior`. The same record sent again (a
 * retry after a lost answer) changes nothing and is answered as written.
 */
async function place(ctx: MutationCtx, access: DeviceAccess, write: PreferenceWrite, signature: string, stored: { sealed: string | null; keys: Doc<'preferences'>['keys'] }) {
  const { row, current } = await rowOf(ctx, access.account, write.field);
  if (current && current.version === write.version && current.signature === signature) return { version: current.version, state: 'unchanged' as const };
  if ((current?.version ?? 0) !== write.prior) return fail('CONFLICT', CHANGED);
  if (write.op === 'delete' && (!current || current.write.op === 'delete')) return fail('NOT_FOUND', 'This setting isn’t in Kiln Cloud.');
  const now = Date.now();
  const doc = {
    accountId: access.account._id, field: write.field, libraryFrom: write.libraryFrom, version: write.version, write, signature, author: access.device._id,
    sealed: stored.sealed, keys: stored.keys, wrappedThrough: stored.keys.length ? Math.max(...stored.keys.map(k => k.keyGeneration)) : 0, updatedAt: now,
  };
  // A left-behind library's row is replaced in place: the old library's value is gone with it.
  if (row) await ctx.db.replace(row._id, doc); else await ctx.db.insert('preferences', doc);
  await meter(ctx, `preference.${write.op}`);
  return { version: write.version, state: 'written' as const };
}

/** A new value for one field, sealed and signed on the device. */
export const set = mutation({
  args: { write: preferenceWriteValidator, signature: v.string(), sealed: v.string(), key: v.object({ wrapped: v.string(), signature: v.string() }) },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'preference.write'), { device } = access;
    const write = args.write as PreferenceWrite;
    checkWrite(access, write, 'set');
    if (staleKey(access, write.keyGeneration)) return fail('CONFLICT', KEY_CHANGED);
    if (!isSealedValue(args.sealed) || valueDigest(args.sealed) !== write.value) return fail('INVALID_INPUT', 'The sealed setting doesn’t match what was signed.');
    if (!verifyPreferenceStatement(device.signingKey, 'preference.write', write, args.signature)) return fail('INVALID_SIGNATURE', 'The setting isn’t signed by this machine.');
    if (!isPreferenceWrappedKey(args.key.wrapped) || !verifyPreferenceStatement(device.signingKey, 'preference.key', preferenceKeyStatement(write, write.keyGeneration, args.key.wrapped, device._id), args.key.signature)) return fail('INVALID_SIGNATURE', 'The setting’s key isn’t signed by this machine.');
    await rateLimit(ctx, `preference.write:${device._id}`, PREFERENCE_LIMITS.writesPerMinute, 60_000);
    return place(ctx, access, write, args.signature, { sealed: args.sealed, keys: [{ keyGeneration: write.keyGeneration, wrapped: args.key.wrapped, by: device._id, signature: args.key.signature, at: Date.now() }] });
  },
});

/**
 * Removes one field's value from Kiln Cloud, as a signed tombstone of the next version. Works whatever billing says, and while a
 * key renewal waits (a removal carries nothing encrypted); `keyGeneration` must be the account's current one, which binds it.
 */
export const remove = mutation({
  args: { write: preferenceWriteValidator, signature: v.string() },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'preference.delete'), { device, account } = access;
    const write = args.write as PreferenceWrite;
    checkWrite(access, write, 'delete');
    if (write.keyGeneration !== account.keyGeneration) return fail('CONFLICT', KEY_CHANGED);
    if (!verifyPreferenceStatement(device.signingKey, 'preference.write', write, args.signature)) return fail('INVALID_SIGNATURE', 'The removal isn’t signed by this machine.');
    await rateLimit(ctx, `preference.write:${device._id}`, PREFERENCE_LIMITS.writesPerMinute, 60_000);
    return place(ctx, access, write, args.signature, { sealed: null, keys: [] });
  },
});

/**
 * After a key rotation: a record's content key wrapped again under the current generation, by a trusted device that can open it,
 * for exactly the version it names. The sealed value and its signature never change. Older wraps beyond the kept window go.
 */
export const rewrap = mutation({
  args: { keyGeneration: v.number(), entries: v.array(v.object({ field: preferenceFieldValidator, version: v.number(), wrapped: v.string(), signature: v.string() })) },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'preference.rewrap'), { account, device } = access;
    if (staleKey(access, args.keyGeneration)) return fail('CONFLICT', KEY_CHANGED);
    if (!args.entries.length || args.entries.length > PREFERENCE_FIELDS.length || new Set(args.entries.map(e => e.field)).size !== args.entries.length) return fail('INVALID_INPUT', 'Re-wrap each synced setting at most once.');
    const now = Date.now();
    for (const entry of args.entries) {
      const { current } = await rowOf(ctx, account, entry.field);
      if (!current || current.version !== entry.version || current.write.op !== 'set') return fail('CONFLICT', CHANGED);
      if (!isPreferenceWrappedKey(entry.wrapped) || !verifyPreferenceStatement(device.signingKey, 'preference.key', preferenceKeyStatement(current.write as PreferenceWrite, args.keyGeneration, entry.wrapped, device._id), entry.signature)) return fail('INVALID_SIGNATURE', 'A re-wrapped key isn’t signed by this machine.');
      const keys = [...current.keys.filter(k => k.keyGeneration !== args.keyGeneration && k.keyGeneration > args.keyGeneration - PREFERENCE_LIMITS.keptKeyGenerations), { keyGeneration: args.keyGeneration, wrapped: entry.wrapped, by: device._id, signature: entry.signature, at: now }];
      await ctx.db.patch(current._id, { keys, wrappedThrough: Math.max(...keys.map(k => k.keyGeneration)) });
    }
    return { rewrapped: args.entries.length };
  },
});

/**
 * The account's synced preferences in the current library, as a desktop verifies them: each signed record, the signing keys the
 * server lists for its author and for each wrap's signer (the desktop accepts them only when they match devices it verified
 * itself), and the account's library epoch and key generation. Desktops subscribe to this only while they sync a field.
 */
export const current = query({
  args: {},
  handler: async ctx => {
    const { account } = await hostedAccess(ctx, 'trusted', 'preference.read');
    const epoch = libraryEpoch(account), keys = new Map<string, string>();
    const signingKey = async (id: Id<'devices'>) => {
      if (!keys.has(id)) keys.set(id, (await ctx.db.get(id))?.signingKey ?? '');
      return keys.get(id)!;
    };
    const rows = await ctx.db.query('preferences').withIndex('by_field', q => q.eq('accountId', account._id)).take(PREFERENCE_FIELDS.length * 2);
    const records = [];
    for (const row of rows) {
      if (row.libraryFrom !== epoch) continue;
      const wraps = [];
      for (const k of row.keys) wraps.push({ keyGeneration: k.keyGeneration, wrapped: k.wrapped, by: k.by as string, bySigningKey: await signingKey(k.by), signature: k.signature });
      records.push({ field: row.field, version: row.version, write: row.write, signature: row.signature, authorSigningKey: await signingKey(row.author), sealed: row.sealed, keys: wraps, updatedAt: row.updatedAt });
    }
    return { accountId: account._id as string, libraryFrom: epoch, keyGeneration: account.keyGeneration, rotationNeeded: account.rotationNeeded, records };
  },
});
