/**
 * Clean-up of short-lived records, run every five minutes by crons.ts: approvals of expired enrollment requests (a request nobody
 * approved is never stored), finished abuse counters, old challenges, spent confirmations, abandoned uploads and old history.
 *
 * Each run deletes a bounded batch per table, so it stays inside Convex's per-mutation limits however much has piled up. When a
 * batch comes back full the sweep schedules itself again at once, so a backlog drains within minutes instead of growing: the
 * number of rows that can exist at a time follows the rate they are created at and how long each lives, not the cron interval.
 */
import { internalMutation } from './_generated/server';
import { internal } from './_generated/api';
import type { Id, TableNames } from './_generated/dataModel';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** Rows deleted per table in one run. Rows in these tables are small (under a kilobyte). */
export const SWEEP_BATCH = 500;
/** Abandoned uploads looked at per run, and inventory chunks deleted per run: up to 250,000 characters each, read to be deleted. */
const UPLOAD_BATCH = 50, CHUNKS_PER_RUN = 16;

export const sweep = internalMutation({
  args: {},
  handler: async ctx => {
    const now = Date.now();
    let more = false;
    const drop = async (rows: { _id: Id<TableNames> }[]) => {
      for (const row of rows) await ctx.db.delete(row._id);
      if (rows.length >= SWEEP_BATCH) more = true;
    };
    // An expired request can no longer be approved or redeemed. The ten extra minutes let a desktop whose "enrolled" answer was
    // lost still read "used" rather than "expired".
    await drop(await ctx.db.query('enrollments').withIndex('by_expiry', q => q.lt('expiresAt', now - 10 * MINUTE)).take(SWEEP_BATCH));
    // A counter past its window already reads as zero (lib/access.ts `rateLimit`, enrollment.ts), so deleting it changes nothing.
    await drop(await ctx.db.query('rateLimits').withIndex('by_expiry', q => q.lt('expiresAt', now)).take(SWEEP_BATCH));
    await drop(await ctx.db.query('challenges').withIndex('by_expiry', q => q.lt('expiresAt', now - MINUTE)).take(SWEEP_BATCH));
    // A spent confirmation matters while its token could still pass the check, which ends at its `expiresAt` (lib/clerk.ts
    // `acceptedUntil`; access.ts `freshHuman` refuses it from then on). The extra minute is margin.
    await drop(await ctx.db.query('confirmations').withIndex('by_expiry', q => q.lt('expiresAt', now - MINUTE)).take(SWEEP_BATCH));
    await drop(await ctx.db.query('audit').withIndex('by_time', q => q.lt('at', now - 180 * 24 * HOUR)).take(SWEEP_BATCH));
    // Permissions to recover or start over: single use and short-lived; ten minutes past expiry, a lost answer can no longer need one.
    await drop(await ctx.db.query('recoveryGrants').withIndex('by_expiry', q => q.lt('expiresAt', now - 10 * MINUTE)).take(SWEEP_BATCH));

    // Uploads never completed. Deleting a chunk means reading it, so a run deletes a bounded number and finishes the rest later;
    // an upload's own record goes once its last chunk has.
    let budget = CHUNKS_PER_RUN;
    const uploads = await ctx.db.query('inventories').withIndex('by_status', q => q.eq('status', 'uploading').lt('createdAt', now - HOUR)).take(UPLOAD_BATCH);
    if (uploads.length >= UPLOAD_BATCH) more = true;
    for (const upload of uploads) {
      if (budget === 0) { more = true; break; }
      const chunks = await ctx.db.query('inventoryChunks').withIndex('by_inventory', q => q.eq('inventoryId', upload._id)).take(budget + 1);
      const batch = chunks.slice(0, budget);
      for (const chunk of batch) await ctx.db.delete(chunk._id);
      budget -= batch.length;
      if (chunks.length > batch.length) { more = true; break; }
      await ctx.db.delete(upload._id);
    }

    if (more) await ctx.scheduler.runAfter(0, internal.maintenance.sweep, {});
  },
});
