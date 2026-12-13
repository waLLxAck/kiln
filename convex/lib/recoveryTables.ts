/**
 * Tables for recovery and key continuity (docs/KILN_CLOUD_RECOVERY.md), spread into schema.ts. The server holds only public keys,
 * signatures and ciphertext here: library keys are sealed to the recovery key (which only the person's offline file can open)
 * or encrypted under a newer library key (which only trusted devices hold).
 */
import { defineTable } from 'convex/server';
import { v } from 'convex/values';

export const recoveryTables = {
  /**
   * The account's recovery key: its public keys, the root statement signed with it, the statement of the device that made it,
   * and the newest library key sealed to it. One per account; making a new one replaces it (and the old file stops working).
   */
  recoveryKeys: defineTable({
    accountId: v.id('accounts'),
    recoveryId: v.string(),
    /** The deployment the recovery key was made for (packages/cloud/vault.ts `deploymentKey`); every proof must name it. */
    deployment: v.string(),
    signingKey: v.string(),
    encryptionKey: v.string(),
    /** The generation the root statement commits to (`keyCommit`), and the statement itself, signed with the recovery key. */
    keyGeneration: v.number(),
    keyCommit: v.string(),
    rootSignature: v.string(),
    /** The device that made it, its signing key then, and its own statement about the recovery key (`recovery.key`). */
    by: v.id('devices'),
    bySigningKey: v.string(),
    statement: v.string(),
    createdAt: v.number(),
    /** The newest library key sealed to the recovery key (HPKE), signed by the device that sealed it (`recovery.envelope`). */
    envelope: v.object({ keyGeneration: v.number(), enc: v.string(), ciphertext: v.string(), by: v.id('devices'), bySigningKey: v.string(), signature: v.string(), updatedAt: v.number() }),
  }).index('by_account', ['accountId']),

  /**
   * A person's permission, given on the account site after a recent verification, for one waiting device to recover the library
   * or to start a new one. Single use, short-lived; the device's proof names it.
   */
  recoveryGrants: defineTable({
    accountId: v.id('accounts'),
    deviceId: v.id('devices'),
    purpose: v.union(v.literal('recover'), v.literal('reset')),
    nonce: v.string(),
    createdAt: v.number(),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
    /** The generation the grant's use created: a lost answer is read again from it. */
    usedGeneration: v.optional(v.number()),
  }).index('by_device', ['deviceId']).index('by_expiry', ['expiresAt']),

  /**
   * One record per library key generation, written once by the device that made that generation's key and encrypted under it:
   * every older key, the devices that ever held the key (removed ones with the last generation they may have held) and the
   * recovery key. A device that holds a generation's key can read every older one from here.
   */
  keyHistory: defineTable({
    accountId: v.id('accounts'),
    keyGeneration: v.number(),
    ciphertext: v.string(),
    digest: v.string(),
    previous: v.union(v.string(), v.null()),
    by: v.id('devices'),
    signature: v.string(),
    createdAt: v.number(),
  }).index('by_account', ['accountId', 'keyGeneration']),
};
