/**
 * Tables for guest sharing (convex/shares.ts, docs/KILN_CLOUD_SHARING.md), spread into schema.ts. A share is one encrypted
 * snapshot of one skill revision behind a private link. Nothing here can open it or identify what it is: the server keeps the
 * SHA-256 of the link's read capability (never the capability), the ciphertext's size and digests, and timestamps and counters.
 * The decryption key is only ever in the link's fragment. An email restriction is kept as a keyed verifier of the address, never
 * the address; one-time codes and download grants are kept as verifiers too.
 */
import { defineTable } from 'convex/server';
import { v } from 'convex/values';

export const shareTables = {
  /**
   * One link. `uploading` until its parts are in (`shares:finish`), then `active` until it expires or its owner revokes it.
   * Revocation is kept whatever the time, so a revoked link never reads as merely expired. Parts are deleted at revocation, at
   * expiry (the sweep) and when an upload is abandoned; the record itself goes `SHARE_LIMITS.keepRecordsMs` after expiry.
   */
  shares: defineTable({
    accountId: v.id('accounts'),
    /** The device that made it. A link stops working when that device is removed from the account. */
    deviceId: v.id('devices'),
    /** SHA-256 (hex) of the link's read capability (packages/protocol/shares.ts `capabilityVerifier`). */
    verifier: v.string(),
    status: v.union(v.literal('uploading'), v.literal('active'), v.literal('revoked')),
    size: v.number(),
    parts: v.array(v.string()),
    digest: v.string(),
    /** How long the link lives once its upload is finished. */
    lifetimeMs: v.number(),
    /** HMAC (hex) of the one address allowed to open it, under a key only the deployment holds; null when anyone with the link may. */
    emailKey: v.union(v.string(), v.null()),
    createdAt: v.number(),
    /** The upload must finish by then. */
    uploadExpiresAt: v.number(),
    /** When the link stops working: set at the start as the latest it could be, and exactly when the upload finishes. */
    expiresAt: v.number(),
    activatedAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    /** Its parts are gone (revoked, expired or abandoned) and its bytes no longer count against the account. */
    purged: v.boolean(),
    opens: v.number(),
    downloads: v.number(),
    lastOpenedAt: v.optional(v.number()),
  }).index('by_verifier', ['verifier'])
    .index('by_account', ['accountId', 'createdAt'])
    /** The owner's list: every working link of an account however long its history, and its recently ended ones (shares:list). */
    .index('by_account_status', ['accountId', 'status', 'expiresAt'])
    .index('by_upload', ['status', 'uploadExpiresAt'])
    .index('by_purge', ['purged', 'expiresAt']),

  /** One stored part of a share's ciphertext, written only by the upload route after checking its size and digest. */
  shareParts: defineTable({ shareId: v.id('shares'), index: v.number(), storageId: v.id('_storage'), size: v.number() })
    .index('by_share', ['shareId', 'index']).index('by_storage', ['storageId']),

  /** A one-time email code: its keyed verifier, never the code. At most one per link and address; a new one replaces it. */
  shareCodes: defineTable({ shareId: v.id('shares'), emailKey: v.string(), verifier: v.string(), attempts: v.number(), createdAt: v.number(), expiresAt: v.number() })
    .index('by_share', ['shareId', 'emailKey']).index('by_expiry', ['expiresAt']),

  /** Permission to download a restricted link's parts after a correct code: the SHA-256 of the grant, never the grant. */
  shareGrants: defineTable({ shareId: v.id('shares'), verifier: v.string(), expiresAt: v.number() })
    .index('by_verifier', ['verifier']).index('by_share', ['shareId']).index('by_expiry', ['expiresAt']),

  /** Stored and reserved bytes, live links and open uploads per account, changed in the same transaction as what they count. */
  shareUsage: defineTable({ accountId: v.id('accounts'), storedBytes: v.number(), reservedBytes: v.number(), live: v.number(), uploads: v.number() })
    .index('by_account', ['accountId']),

  /** Where the orphaned-file scan of `_storage` got to (shareMaintenance.ts). */
  shareCursors: defineTable({ name: v.string(), value: v.number() }).index('by_name', ['name']),
};
