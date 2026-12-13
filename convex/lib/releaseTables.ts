/**
 * Tables for Kiln Cloud releases (convex/releases.ts, docs/KILN_CLOUD_RELEASES.md), spread into schema.ts. Every row names its
 * account, and every lookup is scoped to the caller's account. Nothing here is readable content: library and item are opaque
 * digests, release IDs are random, and the revision, bundle and content key are ciphertext.
 */
import { defineTable } from 'convex/server';
import { v } from 'convex/values';

/** The signed manifest exactly as its author signed it (packages/protocol/releases.ts `ReleaseManifest`). */
export const manifestValidator = v.object({
  protocol: v.number(),
  accountId: v.string(),
  library: v.string(),
  itemKey: v.string(),
  releaseId: v.string(),
  prior: v.union(v.string(), v.null()),
  priorSeq: v.number(),
  priorWithdrawn: v.boolean(),
  keyGeneration: v.number(),
  keyCheck: v.string(),
  revision: v.string(),
  size: v.number(),
  parts: v.array(v.string()),
  digest: v.string(),
  author: v.string(),
  createdAt: v.number(),
});

export const releaseTables = {
  /**
   * One publication in progress, then the record of where a published release's parts are. Created with a quota reservation
   * (`releases:begin`); parts arrive over authenticated HTTP (releaseHttp.ts). An upload never published expires and the sweep
   * deletes its parts (releaseMaintenance.ts).
   */
  releaseUploads: defineTable({
    accountId: v.id('accounts'),
    deviceId: v.id('devices'),
    library: v.string(),
    itemKey: v.string(),
    releaseId: v.string(),
    keyGeneration: v.number(),
    size: v.number(),
    /** SHA-256 (hex) of each part, declared at the start; every stored part is checked against it. */
    parts: v.array(v.string()),
    digest: v.string(),
    status: v.union(v.literal('uploading'), v.literal('published')),
    createdAt: v.number(),
    expiresAt: v.number(),
  }).index('by_release', ['accountId', 'releaseId']).index('by_status', ['status', 'expiresAt']).index('by_account', ['accountId', 'status']),

  /** One stored part: a file in Convex storage, written only by the upload route after checking its size and digest. */
  releaseParts: defineTable({ uploadId: v.id('releaseUploads'), index: v.number(), storageId: v.id('_storage'), size: v.number() })
    .index('by_upload', ['uploadId', 'index']).index('by_storage', ['storageId']),

  /** An immutable published release. Only `status` and the wrapped content keys ever change. */
  releases: defineTable({
    accountId: v.id('accounts'),
    library: v.string(),
    itemKey: v.string(),
    releaseId: v.string(),
    uploadId: v.id('releaseUploads'),
    manifest: manifestValidator,
    signature: v.string(),
    author: v.id('devices'),
    /** The content key wrapped under recent library key generations, each signed by the trusted device that wrapped it. */
    keys: v.array(v.object({ keyGeneration: v.number(), wrapped: v.string(), by: v.id('devices'), signature: v.string(), at: v.number() })),
    /** The newest generation in `keys`: releases below the account's current one need re-wrapping (`releases:stale`). */
    wrappedThrough: v.number(),
    /** live: the item's tip or a candidate; superseded: kept for comparison; deleting: the sweep removes it and its files. */
    status: v.union(v.literal('live'), v.literal('superseded'), v.literal('deleting')),
    publishedAt: v.number(),
    supersededAt: v.optional(v.number()),
  }).index('by_release', ['accountId', 'releaseId']).index('by_status', ['status', 'publishedAt']).index('by_wrap', ['accountId', 'wrappedThrough']),

  /**
   * What is current for one item. `seq` counts every change; signed withdrawals and resolutions name the `seq` they were made
   * for, so neither can be replayed. `tip` is the last release chosen (null before the first); while `withdrawn`, no release is
   * current. `candidates` are concurrent publications kept for an explicit choice; `history` the superseded releases still kept.
   */
  releaseHeads: defineTable({
    accountId: v.id('accounts'),
    library: v.string(),
    itemKey: v.string(),
    seq: v.number(),
    tip: v.union(v.string(), v.null()),
    withdrawn: v.boolean(),
    withdrawal: v.union(v.null(), v.object({ releaseId: v.string(), seq: v.number(), keyGeneration: v.number(), by: v.id('devices'), signature: v.string(), at: v.number() })),
    resolution: v.union(v.null(), v.object({ seq: v.number(), choose: v.string(), dismiss: v.array(v.string()), keyGeneration: v.number(), by: v.id('devices'), signature: v.string(), at: v.number() })),
    candidates: v.array(v.string()),
    history: v.array(v.string()),
    updatedAt: v.number(),
  }).index('by_item', ['accountId', 'library', 'itemKey']),

  /** One counter per library, bumped on every head change: desktops subscribe to it instead of to every head. */
  releaseFeeds: defineTable({ accountId: v.id('accounts'), library: v.string(), seq: v.number(), updatedAt: v.number() })
    .index('by_library', ['accountId', 'library']),

  /** Stored and reserved bytes per account, changed in the same transaction as what they count. */
  releaseUsage: defineTable({ accountId: v.id('accounts'), storedBytes: v.number(), reservedBytes: v.number(), releases: v.number(), uploads: v.number() })
    .index('by_account', ['accountId']),

  /** Where the orphaned-file scan of `_storage` got to (releaseMaintenance.ts). */
  releaseCursors: defineTable({ name: v.string(), value: v.number() }).index('by_name', ['name']),
};
