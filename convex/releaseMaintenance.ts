/**
 * Clean-up of release storage, run every five minutes by crons.ts (docs/KILN_CLOUD_RELEASES.md, "Limits and clean-up"):
 *
 * 1. Abandoned uploads: never published within `RELEASE_LIMITS.uploadTtlMs`. Their parts are deleted and their reservation
 *    freed, so a crashed or offline publisher holds storage for at most that long.
 * 2. Releases marked for deletion: superseded beyond the kept history (convex/releases.ts `supersede`). Their parts, upload
 *    record and release record go, and the account's stored bytes drop.
 * 3. Orphaned part files: stored by the upload route but never recorded (the route stopped between storing a part and recording
 *    it). Only files with the release part content type, unreferenced and over an hour old, are deleted; a cursor makes each
 *    file be looked at once.
 *
 * Each run does a bounded amount of work, and schedules itself again at once while a backlog remains, like maintenance.ts.
 */
import { internalMutation, type MutationCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { adjustUsage } from './releases';
import { RELEASE_PART_TYPE } from '../packages/protocol/releases';

const HOUR = 60 * 60_000;
/** Files deleted per run (each read to be deleted); records looked at per run. */
export const RELEASE_SWEEP = { files: 64, records: 50, scan: 200, orphanAfterMs: HOUR } as const;

/** Deletes up to `budget.files` parts of an upload. True when none are left. */
async function dropParts(ctx: MutationCtx, uploadId: Id<'releaseUploads'>, budget: { files: number }) {
  const parts = await ctx.db.query('releaseParts').withIndex('by_upload', q => q.eq('uploadId', uploadId)).take(budget.files + 1);
  const batch = parts.slice(0, budget.files);
  for (const part of batch) {
    if (await ctx.db.system.get(part.storageId)) await ctx.storage.delete(part.storageId);
    await ctx.db.delete(part._id);
  }
  budget.files -= batch.length;
  return parts.length === batch.length;
}

export const sweep = internalMutation({
  args: {},
  handler: async ctx => {
    const now = Date.now(), budget = { files: RELEASE_SWEEP.files as number };
    let more = false;

    const expired = await ctx.db.query('releaseUploads').withIndex('by_status', q => q.eq('status', 'uploading').lt('expiresAt', now)).take(RELEASE_SWEEP.records);
    if (expired.length >= RELEASE_SWEEP.records) more = true;
    for (const upload of expired) {
      if (!await dropParts(ctx, upload._id, budget)) { more = true; break; }
      await ctx.db.delete(upload._id);
      await adjustUsage(ctx, upload.accountId, { reservedBytes: -upload.size, uploads: -1 });
    }

    const doomed = budget.files > 0 ? await ctx.db.query('releases').withIndex('by_status', q => q.eq('status', 'deleting')).take(RELEASE_SWEEP.records) : [];
    if (doomed.length >= RELEASE_SWEEP.records) more = true;
    for (const release of doomed) {
      if (!await dropParts(ctx, release.uploadId, budget)) { more = true; break; }
      if (await ctx.db.get(release.uploadId)) await ctx.db.delete(release.uploadId);
      await ctx.db.delete(release._id);
      await adjustUsage(ctx, release.accountId, { storedBytes: -release.manifest.size, releases: -1 });
    }

    // Orphans: release part files nobody recorded. Everything older than the cursor was looked at already.
    const cursor = await ctx.db.query('releaseCursors').withIndex('by_name', q => q.eq('name', 'storage')).unique();
    const files = await ctx.db.system.query('_storage').withIndex('by_creation_time', q => q.gt('_creationTime', cursor?.value ?? 0).lt('_creationTime', now - RELEASE_SWEEP.orphanAfterMs)).take(RELEASE_SWEEP.scan);
    let reached = cursor?.value ?? 0;
    for (const file of files) {
      if (file.contentType === RELEASE_PART_TYPE && !await ctx.db.query('releaseParts').withIndex('by_storage', q => q.eq('storageId', file._id)).first()) {
        if (budget.files <= 0) { more = true; break; }
        await ctx.storage.delete(file._id);
        budget.files--;
      }
      reached = file._creationTime;
    }
    if (files.length >= RELEASE_SWEEP.scan) more = true;
    if (reached !== (cursor?.value ?? 0)) {
      if (cursor) await ctx.db.patch(cursor._id, { value: reached }); else await ctx.db.insert('releaseCursors', { name: 'storage', value: reached });
    }

    if (more) await ctx.scheduler.runAfter(0, internal.releaseMaintenance.sweep, {});
    return { expired: expired.length, deleted: doomed.length, more };
  },
});
