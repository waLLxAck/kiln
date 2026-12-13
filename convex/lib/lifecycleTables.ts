/**
 * Tables for operating Kiln Cloud and ending hosted data, spread into schema.ts.
 *
 * - `operatorControls`: switches an operator flips without a deploy (operations.ts `pause`/`resume`).
 * - `usageCounters`: daily totals for the operator's metrics, sharded so concurrent requests rarely touch the same row. Counts and
 *   bytes only: no account, device or item.
 * - `cleanupJobs`: deleting an account's hosted data (asked for, or after its export window), or isolating a library left behind by a
 *   fresh start, in bounded steps (lifecycle.ts).
 */
import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';

/** What an operator can pause. `uploads`: new hosted bytes and reports; `commands`: remote requests; `enrollment`: new machines; `checkout`: new subscriptions. */
export const switchValidator = v.union(v.literal('uploads'), v.literal('commands'), v.literal('enrollment'), v.literal('checkout'));

export const lifecycleTables = {
  operatorControls: defineTable({
    name: switchValidator,
    paused: v.boolean(),
    /** A short note for other operators (why, ticket). Never shown to people; never personal data. */
    note: v.union(v.null(), v.string()),
    changedAt: v.number(),
    /**
     * When it was last resumed: work started before it (an upload, an approval, later a remote request) can't complete afterwards,
     * so nothing queued during a pause slips through when it ends (lib/policy.ts).
     */
    resumedAt: v.union(v.null(), v.number()),
  }).index('by_name', ['name']),

  usageCounters: defineTable({
    /** UTC day, `YYYY-MM-DD`. */
    day: v.string(),
    metric: v.string(),
    shard: v.number(),
    count: v.number(),
    bytes: v.number(),
  }).index('by_metric', ['metric', 'day', 'shard']).index('by_day', ['day']),

  cleanupJobs: defineTable({
    /** `account`: every hosted record and file of an account. `library`: the releases of a library a fresh start left behind. */
    kind: v.union(v.literal('account'), v.literal('library')),
    reason: v.union(v.literal('requested'), v.literal('expired'), v.literal('fresh-start')),
    /** The account, while it exists. An owner who subscribed but never added a machine has none. */
    accountId: v.union(v.null(), v.id('accounts')),
    /** The Clerk identity whose data this is, while the job runs; cleared when it finishes. */
    owner: v.union(v.null(), v.string()),
    /** SHA-256 of the owner, kept after the job so "your data was deleted on …" can be answered without the identity. */
    ownerDigest: v.string(),
    /** `library` jobs: generations below this belong to the old library. */
    before: v.union(v.null(), v.number()),
    state: v.union(v.literal('running'), v.literal('done')),
    /** Index into lifecycle.ts `ACCOUNT_STEPS` (or the library steps) of the step in progress. */
    step: v.number(),
    /** Optional provider cleanup. Community always reports `none`. */
    billing: v.union(v.literal('none'), v.literal('pending'), v.literal('canceled'), v.literal('failed')),
    /** Bind cancellation and retention to the original billing mode, even if the deployment is reconfigured mid-job. */
    billingMode: v.optional(v.union(v.literal('test'), v.literal('live'))),
    /** Retention abandoned before deleting anything. Never show a deletion receipt for this job. */
    stoodDown: v.optional(v.boolean()),
    billingAttempts: v.number(),
    runs: v.number(),
    /** When the job is looked at again if its scheduled run never happened (the cron re-schedules it then). */
    nextRunAt: v.number(),
    /** A step that walks a table without deleting what it reads keeps its place here (a pagination cursor). */
    cursor: v.union(v.null(), v.string()),
    /** Records and files deleted so far. */
    deleted: v.number(),
    startedAt: v.number(),
    finishedAt: v.union(v.null(), v.number()),
  }).index('by_state', ['state', 'nextRunAt']).index('by_account', ['accountId', 'kind', 'state']).index('by_owner', ['ownerDigest', 'state']).index('by_finished', ['finishedAt']),
};

/** Optional provider work coordinated with the account's cleanup job in the same transaction. */
export type Retention = {
  prepareDeletion?: (ctx: MutationCtx, owner: string) => Promise<'pending' | 'none'>;
  scheduleCancellation?: (ctx: MutationCtx, id: Id<'cleanupJobs'>) => Promise<void>;
  confirmExpiry?: (ctx: MutationCtx, job: Doc<'cleanupJobs'>, now: number) => Promise<boolean>;
  check?: (ctx: MutationCtx, now: number, expire: (account: Doc<'accounts'>) => Promise<void>) => Promise<void>;
};
