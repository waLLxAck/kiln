/**
 * Clean-up of guest sharing, run every five minutes by crons.ts (docs/KILN_CLOUD_SHARING.md, "Retention"):
 *
 * 1. Uploads never finished within `SHARE_LIMITS.uploadTtlMs`: parts and record deleted, reservation freed.
 * 2. Links past their expiry: parts deleted, bytes freed. The record stays (state, counters) for its owner's list.
 * 3. Records `SHARE_LIMITS.keepRecordsMs` past expiry, revoked or not: deleted.
 * 4. Expired codes and grants: deleted (they were refused from their expiry on anyway).
 * 5. Orphaned part files: stored by the upload route but never recorded. Only files with the share part content type, unreferenced
 *    and over an hour old; a cursor makes each file be looked at once. Release parts are never touched (another content type).
 *
 * Each run does a bounded amount of work and schedules itself again at once while a backlog remains.
 */
import { internalMutation } from './_generated/server';
import { internal } from './_generated/api';
import { dropShareSecrets, dropUpload, purgeShare } from './shares';
import { SHARE_LIMITS, SHARE_PART_TYPE } from '../packages/protocol/shares';

const HOUR = 60 * 60_000;
export const SHARE_SWEEP = { files: 64, records: 50, scan: 200, orphanAfterMs: HOUR } as const;

export const sweep = internalMutation({
  args: {},
  handler: async ctx => {
    const now = Date.now(), budget = { files: SHARE_SWEEP.files as number };
    let more = false;

    const abandoned = await ctx.db.query('shares').withIndex('by_upload', q => q.eq('status', 'uploading').lt('uploadExpiresAt', now)).take(SHARE_SWEEP.records);
    if (abandoned.length >= SHARE_SWEEP.records) more = true;
    for (const share of abandoned) if (!await dropUpload(ctx, share, budget)) { more = true; break; }

    const expired = budget.files > 0 ? await ctx.db.query('shares').withIndex('by_purge', q => q.eq('purged', false).lt('expiresAt', now)).take(SHARE_SWEEP.records) : [];
    if (expired.length >= SHARE_SWEEP.records) more = true;
    let purged = 0;
    for (const share of expired) {
      if (share.status === 'uploading') continue;
      if (!await purgeShare(ctx, share, budget)) { more = true; break; }
      purged++;
    }

    const old = await ctx.db.query('shares').withIndex('by_purge', q => q.eq('purged', true).lt('expiresAt', now - SHARE_LIMITS.keepRecordsMs)).take(SHARE_SWEEP.records);
    if (old.length >= SHARE_SWEEP.records) more = true;
    for (const share of old) { await dropShareSecrets(ctx, share._id); await ctx.db.delete(share._id); }

    const codes = await ctx.db.query('shareCodes').withIndex('by_expiry', q => q.lt('expiresAt', now)).take(SHARE_SWEEP.records);
    for (const row of codes) await ctx.db.delete(row._id);
    const grants = await ctx.db.query('shareGrants').withIndex('by_expiry', q => q.lt('expiresAt', now)).take(SHARE_SWEEP.records);
    for (const row of grants) await ctx.db.delete(row._id);
    if (codes.length >= SHARE_SWEEP.records || grants.length >= SHARE_SWEEP.records) more = true;

    const cursor = await ctx.db.query('shareCursors').withIndex('by_name', q => q.eq('name', 'storage')).unique();
    const files = await ctx.db.system.query('_storage').withIndex('by_creation_time', q => q.gt('_creationTime', cursor?.value ?? 0).lt('_creationTime', now - SHARE_SWEEP.orphanAfterMs)).take(SHARE_SWEEP.scan);
    let reached = cursor?.value ?? 0, orphans = 0;
    for (const file of files) {
      if (file.contentType === SHARE_PART_TYPE && !await ctx.db.query('shareParts').withIndex('by_storage', q => q.eq('storageId', file._id)).first()) {
        if (budget.files <= 0) { more = true; break; }
        await ctx.storage.delete(file._id);
        budget.files--; orphans++;
      }
      reached = file._creationTime;
    }
    if (files.length >= SHARE_SWEEP.scan) more = true;
    if (reached !== (cursor?.value ?? 0)) {
      if (cursor) await ctx.db.patch(cursor._id, { value: reached }); else await ctx.db.insert('shareCursors', { name: 'storage', value: reached });
    }

    if (more) await ctx.scheduler.runAfter(0, internal.shareMaintenance.sweep, {});
    return { abandoned: abandoned.length, purged, deleted: old.length, orphans, more };
  },
});
