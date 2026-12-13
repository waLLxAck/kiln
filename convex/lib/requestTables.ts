/**
 * Tables for Kiln Cloud remote requests (convex/requests.ts, docs/KILN_CLOUD_REQUESTS.md), spread into schema.ts, and the small
 * hooks other modules call when devices, libraries or accounts end. Every row names its account; every lookup is scoped to a
 * participant. Nothing here is readable content: skill identities, revisions, locations and reasons only ever exist in sealed
 * payloads, and scope and expected-state values are digests keyed with a secret only the two machines hold.
 *
 * - `requestGrants`: what a target allows one sender, as the target signed it (packages/protocol/requests.ts `GrantStatement`).
 * - `requestLeases`: each target's current connection lease. A request is addressed to one lease; a new connection opens a new
 *   lease and every request waiting for an older one ends (`reconnected`), so a dropped connection never receives late requests.
 * - `requestOps`: one request each, with its signed envelope, sealed details, state, and once answered the signed result.
 */
import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { REQUEST_LIMITS, type EndReason } from '../../packages/protocol/requests';

const action = v.union(v.literal('inventory.refresh'), v.literal('skill.install'));
const outcome = v.union(v.literal('installed'), v.literal('current'), v.literal('refreshed'), v.literal('skipped'), v.literal('declined'), v.literal('failed'));
export const sealedValidator = v.object({ enc: v.string(), ciphertext: v.string() });
/** packages/protocol/requests.ts `GrantStatement`, exactly: Convex refuses any field it doesn't name. */
export const grantValidator = v.object({
  protocol: v.number(), accountId: v.string(), libraryEpoch: v.number(), grantId: v.string(), generation: v.number(),
  target: v.string(), targetKeyId: v.string(), sender: v.string(), senderKeyId: v.string(),
  actions: v.array(action), items: v.union(v.null(), v.array(v.string())), locations: v.union(v.null(), v.array(v.string())),
  sealed: v.string(), issuedAt: v.number(), expiresAt: v.number(),
});
/** packages/protocol/requests.ts `RequestEnvelope`, exactly. */
export const envelopeValidator = v.object({
  protocol: v.number(), accountId: v.string(), libraryEpoch: v.number(), op: v.string(), batch: v.string(),
  sender: v.string(), senderKeyId: v.string(), target: v.string(), targetKeyId: v.string(), lease: v.string(),
  grantId: v.string(), grantGeneration: v.number(), action, item: v.union(v.null(), v.string()), location: v.union(v.null(), v.string()),
  expect: v.string(), payload: v.string(), issuedAt: v.number(), expiresAt: v.number(),
});
/** packages/protocol/requests.ts `ResultStatement`, exactly. */
export const resultValidator = v.object({
  protocol: v.number(), accountId: v.string(), libraryEpoch: v.number(), op: v.string(), request: v.string(),
  sender: v.string(), target: v.string(), action, outcome, payload: v.string(), completedAt: v.number(),
});
const state = v.union(v.literal('sent'), v.literal('received'), v.literal('claimed'), v.literal('completed'), v.literal('cancelled'), v.literal('expired'), v.literal('revoked'));
const reason = v.union(v.literal('cancelled'), v.literal('expired'), v.literal('reconnected'), v.literal('offline'), v.literal('unanswered'), v.literal('grant'), v.literal('replaced'), v.literal('removed'), v.literal('reset'));

export const requestTables = {
  requestGrants: defineTable({
    accountId: v.id('accounts'),
    grantId: v.string(),
    target: v.id('devices'),
    sender: v.id('devices'),
    generation: v.number(),
    grant: grantValidator,
    signature: v.string(),
    /** The scope key sealed to the sender (it can't be read here). */
    sealed: sealedValidator,
    /** `active` until revoked by the target, replaced by a newer grant to the same sender, or past `expiresAt`. */
    status: v.union(v.literal('active'), v.literal('revoked'), v.literal('replaced'), v.literal('expired')),
    expiresAt: v.number(),
    createdAt: v.number(),
    changedAt: v.number(),
  }).index('by_grant', ['accountId', 'grantId']).index('by_pair', ['accountId', 'target', 'sender', 'generation'])
    .index('by_target', ['target', 'status']).index('by_sender', ['sender', 'status'])
    .index('by_status_expiry', ['status', 'expiresAt']).index('by_status_changed', ['status', 'changedAt']),

  requestLeases: defineTable({
    accountId: v.id('accounts'),
    deviceId: v.id('devices'),
    /** 128 random bits chosen by the target for this connection; never reused. */
    lease: v.string(),
    openedAt: v.number(),
    renewedAt: v.number(),
    expiresAt: v.number(),
  }).index('by_device', ['deviceId']).index('by_lease', ['lease']).index('by_expiry', ['expiresAt']).index('by_account', ['accountId']),

  requestOps: defineTable({
    accountId: v.id('accounts'),
    op: v.string(),
    batch: v.string(),
    sender: v.id('devices'),
    target: v.id('devices'),
    grant: v.id('requestGrants'),
    lease: v.string(),
    action,
    envelope: envelopeValidator,
    signature: v.string(),
    sealed: sealedValidator,
    state,
    reason: v.union(v.null(), reason),
    outcome: v.union(v.null(), outcome),
    result: v.union(v.null(), v.object({ statement: resultValidator, signature: v.string(), sealed: sealedValidator })),
    createdAt: v.number(),
    /** Server time after which a waiting request can't be claimed: its signed expiry, never later than `maxTtlMs` from arrival. */
    expiresAt: v.number(),
    /** What the sweep acts on next: `expiresAt` while waiting, the result deadline once claimed. */
    deadline: v.number(),
    receivedAt: v.union(v.null(), v.number()),
    claimedAt: v.union(v.null(), v.number()),
    completedAt: v.union(v.null(), v.number()),
    changedAt: v.number(),
    /** When the record is deleted: `keepMs` after it ended (or after its deadline, should it never be ended). */
    purgeAt: v.number(),
  }).index('by_op', ['accountId', 'op']).index('by_target', ['target', 'state', 'createdAt']).index('by_sender', ['sender', 'createdAt'])
    .index('by_sender_state', ['sender', 'state']).index('by_grant', ['grant', 'state']).index('by_deadline', ['state', 'deadline']).index('by_purge', ['purgeAt'])
    .index('by_lease', ['lease']),
};

// ---------------------------------------------------------------------------------------------------------------------------
// Ending requests, shared by convex/requests.ts, the sweep (requestMaintenance.ts) and the hooks below

const ENDED: Record<EndReason, Doc<'requestOps'>['state']> = {
  cancelled: 'cancelled', expired: 'expired', reconnected: 'expired', offline: 'expired', unanswered: 'expired',
  grant: 'revoked', replaced: 'revoked', removed: 'revoked', reset: 'revoked',
};
/** Ends one open request without a result. Its record stays `keepMs` for both machines' history. */
export async function endRequest(ctx: MutationCtx, op: Doc<'requestOps'>, why: EndReason, now = Date.now()) {
  if (!['sent', 'received', 'claimed'].includes(op.state)) return;
  await ctx.db.patch(op._id, { state: ENDED[why], reason: why, changedAt: now, deadline: now, purgeAt: now + REQUEST_LIMITS.keepMs });
}
/** Ends every request a target has waiting (not claimed) that isn't for `keepLease`. Bounded by `maxPendingPerTarget`. */
export async function endWaiting(ctx: MutationCtx, target: Id<'devices'>, why: EndReason, keepLease: string | null = null) {
  for (const state of ['sent', 'received'] as const) {
    for (const op of await ctx.db.query('requestOps').withIndex('by_target', q => q.eq('target', target).eq('state', state)).collect()) {
      if (op.lease !== keepLease) await endRequest(ctx, op, why);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// Hooks

/**
 * A device left its account (lib/access.ts `removeDevice`): its connection lease goes, every grant it issued or holds goes, and
 * every request it sent or was sent that hasn't ended is revoked, claimed ones included, so nothing addressed to it or from it can
 * still be claimed or answered. Ended records stay until they are purged, holding only sealed data and digests.
 */
export async function dropDeviceRequests(ctx: MutationCtx, deviceId: Id<'devices'>) {
  for (const lease of await ctx.db.query('requestLeases').withIndex('by_device', q => q.eq('deviceId', deviceId)).collect()) await ctx.db.delete(lease._id);
  for (const index of ['by_target', 'by_sender'] as const) {
    for (const status of ['active', 'revoked', 'replaced', 'expired'] as const) {
      const rows = index === 'by_target'
        ? await ctx.db.query('requestGrants').withIndex('by_target', q => q.eq('target', deviceId).eq('status', status)).collect()
        : await ctx.db.query('requestGrants').withIndex('by_sender', q => q.eq('sender', deviceId).eq('status', status)).collect();
      for (const grant of rows) await ctx.db.delete(grant._id);
    }
  }
  for (const state of ['sent', 'received', 'claimed'] as const) {
    for (const op of await ctx.db.query('requestOps').withIndex('by_target', q => q.eq('target', deviceId).eq('state', state)).collect()) await endRequest(ctx, op, 'removed');
    for (const op of await ctx.db.query('requestOps').withIndex('by_sender_state', q => q.eq('sender', deviceId).eq('state', state)).collect()) await endRequest(ctx, op, 'removed');
  }
}

/**
 * A new library was started (recovery.ts `reset`): every grant was made for the old library epoch, so all go, and every request
 * that hasn't ended is revoked. The checks on `libraryEpoch` refuse them anyway; this makes it visible and frees the records.
 */
export async function dropLibraryRequests(ctx: MutationCtx, accountId: Id<'accounts'>) {
  for (const grant of await ctx.db.query('requestGrants').withIndex('by_grant', q => q.eq('accountId', accountId)).collect()) await ctx.db.delete(grant._id);
  for (const device of await ctx.db.query('devices').withIndex('by_account', q => q.eq('accountId', accountId)).collect()) {
    for (const state of ['sent', 'received', 'claimed'] as const) {
      for (const op of await ctx.db.query('requestOps').withIndex('by_target', q => q.eq('target', device._id).eq('state', state)).collect()) await endRequest(ctx, op, 'reset');
    }
  }
}
