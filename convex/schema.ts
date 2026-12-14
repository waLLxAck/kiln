/**
 * Kiln Cloud records (docs/KILN_CLOUD_PLAN.md, "Account and storage design"). Hosted data belongs to one account.
 *
 * The server sees opaque IDs, device public keys, statuses, sizes and timestamps. Device names, platforms, app versions and
 * inventories are encrypted on the devices with the account's library key, which the server never holds: it only stores that
 * key wrapped (HPKE) for each trusted device. A masked email hint is the only account detail kept here; Clerk holds the rest.
 */
import { defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';
import { releaseTables } from './lib/releaseTables';
import { recoveryTables } from './lib/recoveryTables';
import { billingTables } from './billingTables';
import { shareTables } from './lib/shareTables';
import { lifecycleTables } from './lib/lifecycleTables';
import { preferenceTables } from './lib/preferenceTables';
import { distributionTables } from './lib/distributionTables';
import { requestTables } from './lib/requestTables';

const encrypted = v.object({ ciphertext: v.string(), keyGeneration: v.number(), updatedAt: v.number() });

export default defineSchema({
  /** Encrypted skill releases, heads, uploads and quota (lib/releaseTables.ts, releases.ts). */
  ...releaseTables,
  /** The recovery key, permissions to recover or start over, and the key history (lib/recoveryTables.ts, recovery.ts). */
  ...recoveryTables,
  /** Optional provider records. Empty on self-managed servers. */
  ...billingTables,
  /** Guest share links: encrypted snapshots, codes and grants as verifiers only (lib/shareTables.ts, shares.ts). */
  ...shareTables,
  /** Operator switches, daily usage counters and hosted-data clean-up jobs (lib/lifecycleTables.ts, operations.ts, lifecycle.ts). */
  ...lifecycleTables,
  /** Synced theme and distillation types: one signed, encrypted record per account and field (lib/preferenceTables.ts, preferences.ts). */
  ...preferenceTables,
  /** Signed, encrypted guided sync choices per release library. */
  ...distributionTables,
  /** Remote requests: target-issued grants, connection leases and relayed requests with signed results (lib/requestTables.ts, requests.ts). */
  ...requestTables,
  accounts: defineTable({
    /** Clerk issuer and subject (`identity.tokenIdentifier`): one account per person. */
    clerkToken: v.string(),
    /** For "Approved for e•••@example.com" on the desktop. */
    hint: v.string(),
    /** The library key generation devices encrypt with now; 0 until the first trusted device establishes one. */
    keyGeneration: v.number(),
    /** A device that held the key was removed: the next trusted device online wraps a new key for the remaining ones. */
    rotationNeeded: v.boolean(),
    createdAt: v.number(),
    /** The first generation of the current library: set when the person started a new one (recovery.ts `reset`). Older generations can't be read. */
    libraryFrom: v.optional(v.number()),
    /** Temporary reservation before the first guided release. Only the account-scoped digest leaves the desktop. */
    guidedClaim: v.optional(v.object({ libraryId: v.string(), libraryFrom: v.number(), expiresAt: v.number() })),
  }).index('by_clerk', ['clerkToken']),

  /**
   * Approved requests to add a device. A request is issued without being stored (enrollment.ts `start`, lib/requests.ts); its
   * record is made when a signed-in, recently verified person approves it, and holds a place in their account until it is
   * redeemed or expires. Nobody but the desktop holding the private key can close one early. Wrong codes typed on the account
   * site are counted per person in `rateLimits` (enrollment.ts), never here, so one person's guesses cannot use up another's
   * attempts.
   */
  enrollments: defineTable({
    /** The request's ID: SHA-256 of its public fields (packages/protocol/cloud.ts `readEnrollmentRequest`). One record each. */
    request: v.string(),
    status: v.union(v.literal('approved'), v.literal('redeemed')),
    signingKey: v.string(),
    encryptionKey: v.string(),
    /** When the server issued the request. */
    createdAt: v.number(),
    expiresAt: v.number(),
    accountId: v.id('accounts'),
    /** founder: the account had no trusted device when approved, so this one establishes the library key. */
    role: v.union(v.literal('founder'), v.literal('member')),
    approvedAt: v.number(),
    deviceId: v.optional(v.id('devices')),
  }).index('by_request', ['request']).index('by_expiry', ['expiresAt']).index('by_account', ['accountId', 'status']).index('by_device', ['deviceId']),

  devices: defineTable({
    accountId: v.id('accounts'),
    signingKey: v.string(),
    encryptionKey: v.string(),
    keyId: v.string(),
    status: v.union(v.literal('pending'), v.literal('trusted'), v.literal('revoked')),
    /** Bumped on revocation; session tokens name it, so every older token stops working at once. */
    generation: v.number(),
    protocol: v.number(),
    createdAt: v.number(),
    trustedAt: v.optional(v.number()),
    /** The trusted device that admitted this one (absent for a founder) and its signature over the admission. */
    trustedBy: v.optional(v.id('devices')),
    admission: v.optional(v.object({ signature: v.string(), keyGeneration: v.number(), envelope: v.string() })),
    /**
     * Other trusted devices' signed statements that this device, with exactly these keys, is the person's (`device.vouch`). The
     * server only stores them; each desktop checks them against the devices it verified itself (packages/cloud/trust.ts).
     */
    vouches: v.optional(v.array(v.object({ by: v.id('devices'), signature: v.string(), at: v.number() }))),
    revokedAt: v.optional(v.number()),
    /** Name, platform and app version, encrypted with the library key. */
    profile: v.optional(encrypted),
  }).index('by_account', ['accountId']).index('by_signing_key', ['signingKey']),

  /** Separate from devices so a heartbeat never invalidates queries that read device records. */
  presence: defineTable({ accountId: v.id('accounts'), deviceId: v.id('devices'), lastSeenAt: v.number() })
    .index('by_device', ['deviceId']).index('by_account', ['accountId']),

  keyEnvelopes: defineTable({
    accountId: v.id('accounts'),
    deviceId: v.id('devices'),
    keyGeneration: v.number(),
    /** HPKE encapsulated key and ciphertext of the 32-byte library key. */
    enc: v.string(),
    ciphertext: v.string(),
    by: v.id('devices'),
    signature: v.string(),
    createdAt: v.number(),
  }).index('by_device', ['deviceId', 'keyGeneration']).index('by_account', ['accountId', 'keyGeneration']),

  challenges: defineTable({ deviceId: v.id('devices'), nonce: v.string(), expiresAt: v.number(), used: v.boolean() })
    .index('by_expiry', ['expiresAt']),

  /** One device's encrypted inventory of the personal locations it chose to share. Only `complete` generations are readable. */
  inventories: defineTable({
    accountId: v.id('accounts'),
    deviceId: v.id('devices'),
    generation: v.number(),
    keyGeneration: v.number(),
    status: v.union(v.literal('uploading'), v.literal('complete')),
    chunks: v.number(),
    size: v.number(),
    /** SHA-256 of the concatenated ciphertext, checked before the generation becomes readable. */
    digest: v.string(),
    createdAt: v.number(),
    completedAt: v.optional(v.number()),
  }).index('by_device', ['deviceId', 'generation']).index('by_status', ['status', 'createdAt']),
  inventoryChunks: defineTable({ inventoryId: v.id('inventories'), index: v.number(), data: v.string() })
    .index('by_inventory', ['inventoryId', 'index']),

  /** Minimal history: what happened to which device, and when. No content, names or addresses. */
  audit: defineTable({
    accountId: v.id('accounts'),
    kind: v.union(v.literal('enrollment.approved'), v.literal('device.enrolled'), v.literal('device.trusted'), v.literal('device.revoked'), v.literal('device.retired'), v.literal('library.established'), v.literal('library.rotated'), v.literal('recovery.created'), v.literal('recovery.allowed'), v.literal('library.recovered'), v.literal('library.reset')),
    deviceId: v.optional(v.id('devices')),
    at: v.number(),
  }).index('by_account', ['accountId', 'at']).index('by_time', ['at']),

  /**
   * Abuse counters: fixed-window limits (lib/access.ts `rateLimit`) and wrong enrollment codes per person (enrollment.ts). A row
   * means nothing after `expiresAt`; the sweep deletes it then (maintenance.ts), which is the same as starting a new window.
   */
  rateLimits: defineTable({ key: v.string(), windowStart: v.number(), count: v.number(), expiresAt: v.number() })
    .index('by_key', ['key']).index('by_expiry', ['expiresAt']),

  /**
   * Spent confirmations of a recent factor verification (lib/clerk.ts): a SHA-256 digest of the Clerk session token's verified
   * signature bytes, never the token. Keep each digest until both the token and any attached handoff have expired. A handoff
   * belongs to exactly one verification. Consuming or cancelling it leaves the spent verification in place.
   */
  confirmations: defineTable({
    proof: v.string(),
    expiresAt: v.number(),
    handoff: v.optional(v.object({
      ticketHash: v.string(),
      /** SHA-256 of the complete request, including both keys, nonce, time and deployment MAC. */
      requestHash: v.string(),
      owner: v.string(),
      accountId: v.union(v.id('accounts'), v.null()),
      accountHint: v.string(),
      createdAt: v.number(),
      expiresAt: v.number(),
    })),
  }).index('by_proof', ['proof']).index('by_expiry', ['expiresAt'])
    .index('by_ticket', ['handoff.ticketHash']).index('by_handoff_owner', ['handoff.owner', 'handoff.expiresAt']),
});
