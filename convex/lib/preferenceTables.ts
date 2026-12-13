/**
 * The table for synced preferences (convex/preferences.ts, docs/KILN_CLOUD_PREFERENCES.md), spread into schema.ts. One row per
 * account and field, only ever `theme` or `distillOff`: the current version of that field, a value or a removal. Nothing here is
 * readable: the value is sealed on a device under a content key the server never sees, wrapped under the account's library key.
 */
import { defineTable } from 'convex/server';
import { v } from 'convex/values';

/** The two fields that may be synced. Anything else is refused before a function runs. */
export const preferenceFieldValidator = v.union(v.literal('theme'), v.literal('distillOff'));

/** The signed record exactly as its author signed it (packages/protocol/preferences.ts `PreferenceWrite`). */
export const preferenceWriteValidator = v.object({
  protocol: v.number(),
  accountId: v.string(),
  libraryFrom: v.number(),
  field: preferenceFieldValidator,
  version: v.number(),
  prior: v.number(),
  op: v.union(v.literal('set'), v.literal('delete')),
  keyGeneration: v.number(),
  keyCheck: v.union(v.string(), v.null()),
  value: v.union(v.string(), v.null()),
  by: v.string(),
  createdAt: v.number(),
});

export const preferenceTables = {
  /**
   * The current version of one synced field. Replaced only by the version after it (`write.prior` equal to the stored `version`),
   * in one transaction, so concurrent writers can't both win. A removal stays as a tombstone with its version, so a write prepared
   * before it can't land afterwards. `libraryFrom` is the library epoch the row belongs to: a row of a library a fresh start left
   * behind reads as no row, and the clean-up job deletes it (lifecycle.ts `LIBRARY_STEPS`).
   */
  preferences: defineTable({
    accountId: v.id('accounts'),
    field: preferenceFieldValidator,
    libraryFrom: v.number(),
    version: v.number(),
    write: preferenceWriteValidator,
    signature: v.string(),
    author: v.id('devices'),
    /** The value sealed under the content key (base64url); null for a removal. */
    sealed: v.union(v.string(), v.null()),
    /** The content key wrapped under recent library key generations, each signed by the trusted device that wrapped it. */
    keys: v.array(v.object({ keyGeneration: v.number(), wrapped: v.string(), by: v.id('devices'), signature: v.string(), at: v.number() })),
    /** The newest generation in `keys` (0 for a removal): rows below the account's current one need re-wrapping. */
    wrappedThrough: v.number(),
    updatedAt: v.number(),
  }).index('by_field', ['accountId', 'field']),
};
