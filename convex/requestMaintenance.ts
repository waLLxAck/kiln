/**
 * Clean-up for remote requests (convex/requests.ts), run every minute by crons.ts. Every check that matters is also made when a
 * request is sent, read, claimed or answered, so the sweep only makes time-based ends visible and frees records:
 *
 * - waiting requests past their expiry end (`expired`); claimed ones without a result by their deadline end (`unanswered`);
 * - leases nobody renewed go, and the requests waiting for them end (`offline`);
 * - grants past their expiry stop being active, and the requests waiting under them end (`grant`);
 * - grants no longer active, and ended requests, are deleted `keepMs` after they changed.
 *
 * Bounded batches per run; a full batch schedules the next run at once. Logs nothing.
 */
import { internalMutation } from './_generated/server';
import { internal } from './_generated/api';
import { endRequest, endWaiting } from './lib/requestTables';
import { REQUEST_LIMITS } from '../packages/protocol/requests';

export const REQUEST_SWEEP_BATCH = 200;
/** Leases and grants per run: each can end up to `maxPendingPerTarget` requests, so a small batch stays inside a mutation's limits. */
const OWNER_BATCH = 20;

export const sweep = internalMutation({
  args: {},
  handler: async ctx => {
    const now = Date.now();
    let more = false;
    const batch = async <T>(rows: Promise<T[]>, size = REQUEST_SWEEP_BATCH) => { const list = await rows; if (list.length >= size) more = true; return list; };

    for (const [state, why] of [['sent', 'expired'], ['received', 'expired'], ['claimed', 'unanswered']] as const) {
      for (const op of await batch(ctx.db.query('requestOps').withIndex('by_deadline', q => q.eq('state', state).lt('deadline', now)).take(REQUEST_SWEEP_BATCH))) await endRequest(ctx, op, why, now);
    }
    for (const lease of await batch(ctx.db.query('requestLeases').withIndex('by_expiry', q => q.lt('expiresAt', now)).take(OWNER_BATCH), OWNER_BATCH)) {
      await ctx.db.delete(lease._id);
      await endWaiting(ctx, lease.deviceId, 'offline');
    }
    for (const grant of await batch(ctx.db.query('requestGrants').withIndex('by_status_expiry', q => q.eq('status', 'active').lt('expiresAt', now)).take(OWNER_BATCH), OWNER_BATCH)) {
      await ctx.db.patch(grant._id, { status: 'expired', changedAt: now });
      for (const state of ['sent', 'received'] as const) {
        for (const op of await ctx.db.query('requestOps').withIndex('by_grant', q => q.eq('grant', grant._id).eq('state', state)).collect()) await endRequest(ctx, op, 'grant', now);
      }
    }
    for (const status of ['revoked', 'replaced', 'expired'] as const) {
      for (const grant of await batch(ctx.db.query('requestGrants').withIndex('by_status_changed', q => q.eq('status', status).lt('changedAt', now - REQUEST_LIMITS.keepMs)).take(REQUEST_SWEEP_BATCH))) await ctx.db.delete(grant._id);
    }
    for (const op of await batch(ctx.db.query('requestOps').withIndex('by_purge', q => q.lt('purgeAt', now)).take(REQUEST_SWEEP_BATCH))) await ctx.db.delete(op._id);
    if (more) await ctx.scheduler.runAfter(0, internal.requestMaintenance.sweep, {});
  },
});
