/**
 * Ending hosted data and isolating a library after recovery (docs/KILN_CLOUD_RECOVERY.md).
 *
 * Three ways hosted data ends, all as `cleanupJobs` worked through in bounded, resumable runs:
 *
 * - Deletion asked for (`deleteAccount`): from the account site, after a recent Clerk verification and the typed word DELETE,
 *   only ever for the signed-in person's own data (there is no account argument). In the same transaction every machine is cut
 *   off (its sessions end at once) and pending approvals go; then every hosted record and file goes, step by step.
 * - Optional retention rules can schedule an expired account. The first destructive step rechecks eligibility.
 * - A fresh start (`isolateLibrary`, from recovery.ts `reset`): the old library's releases and uploads can never be read again, so
 *   they leave storage and stop counting against the plan, and the item heads forget them. Nothing of the new library is touched:
 *   only releases wrapped below its first generation, and uploads under older keys, go.
 *
 * A run deletes at most `LIFECYCLE_LIMITS.records` records and `files` files, then schedules the next run at once. If a run is
 * lost (an error, a restart), the cron finds the job by `nextRunAt` and schedules it again; jobs are taken oldest-first, so none
 * waits behind another forever. Every table that holds account data is listed in `HOSTED_DATA` with what happens to it; a test
 * checks that list against the schema, so a new table needs a decision (and a step) before it ships.
 *
 * Logs carry the job kind, reason, step and counts: never an account, owner, device or item ID.
 */
import { v } from 'convex/values';
import { action, internalMutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id, TableNames } from './_generated/dataModel';
import { fail, freshHuman, humanIdentity } from './lib/access';
import { confirmRecentVerification } from './lib/clerk';
import { retention } from './lib/retention';
import { providerData } from './billingTables';
import { closingJob, ownerDigest } from './lib/policy';
import { billingMode } from './lib/accessConfig';
import { adjustUsage, bumpFeed } from './releases';
import { dropShareParts } from './shares';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const LIFECYCLE_LIMITS = {
  /** Records deleted (or changed) per run, and stored files deleted per run. */
  records: 400,
  files: 64,
  /** Each inventory chunk can contain 250,000 characters. Keep space for the other tables in this transaction. */
  inventoryChunks: 24,
  /** A job whose scheduled run didn't happen is scheduled again after this. */
  retryMs: 10 * MINUTE,
  /** Recheck pending provider work and bound the number of jobs per run. */
  billingCheckMs: 30 * MINUTE,
  jobBatch: 20,
  /** Finished jobs are kept this long (the date "your data was deleted on …"), then deleted. */
  keepFinishedMs: 90 * DAY,
} as const;
/** The word the account site asks for before deleting. */
export const DELETE_CONFIRMATION = 'DELETE';

type Job = Doc<'cleanupJobs'>;
type Budget = { records: number; files: number; deleted: number };
type Step = { name: string; run: (ctx: MutationCtx, job: Job, budget: Budget) => Promise<boolean> };

/**
 * Every table and what happens to an account's rows in it. `deleted`: a step of `ACCOUNT_STEPS` removes them. `expires`: rows are
 * short-lived and the regular sweeps remove them within minutes or hours (and none can be used once the account's machines are
 * cut off). `retained`: kept on purpose, and why. `global`: holds nothing of any account.
 */
export const HOSTED_DATA: Record<TableNames, { fate: 'deleted' | 'expires' | 'retained' | 'global'; note: string }> = {
  accounts: { fate: 'deleted', note: 'the account record, last' },
  enrollments: { fate: 'deleted', note: 'approvals; cut off at once' },
  devices: { fate: 'deleted', note: 'cut off at once (sessions end), records deleted' },
  presence: { fate: 'deleted', note: '' },
  keyEnvelopes: { fate: 'deleted', note: '' },
  inventories: { fate: 'deleted', note: '' },
  inventoryChunks: { fate: 'deleted', note: 'with their inventory' },
  audit: { fate: 'deleted', note: 'the account’s history' },
  challenges: { fate: 'expires', note: 'session challenges, minutes (maintenance.ts); useless once machines are cut off' },
  rateLimits: { fate: 'expires', note: 'counters keyed by digests, within their window' },
  confirmations: { fate: 'expires', note: 'spent verification digests, minutes. Deletion and library reset clear live handoffs immediately.' },
  releaseUploads: { fate: 'deleted', note: 'with their parts and files' },
  releaseParts: { fate: 'deleted', note: 'with their files' },
  releases: { fate: 'deleted', note: '' },
  releaseHeads: { fate: 'deleted', note: '' },
  releaseFeeds: { fate: 'deleted', note: '' },
  releaseUsage: { fate: 'deleted', note: '' },
  releaseCursors: { fate: 'global', note: 'the orphan scan’s position' },
  recoveryKeys: { fate: 'deleted', note: '' },
  recoveryGrants: { fate: 'deleted', note: 'by device' },
  keyHistory: { fate: 'deleted', note: '' },
  shares: { fate: 'deleted', note: 'guest links: parts, files, codes and grants go with them' },
  shareParts: { fate: 'deleted', note: 'with their share' },
  shareCodes: { fate: 'deleted', note: 'with their share' },
  shareGrants: { fate: 'deleted', note: 'with their share' },
  shareUsage: { fate: 'deleted', note: '' },
  shareCursors: { fate: 'global', note: 'the orphan scan’s position' },
  ...providerData,
  operatorControls: { fate: 'global', note: 'operator switches' },
  usageCounters: { fate: 'global', note: 'daily totals without any account' },
  cleanupJobs: { fate: 'retained', note: 'an owner digest and dates, 90 days, then deleted' },
  preferences: { fate: 'deleted', note: 'synced theme and distillation types; a fresh start deletes the old library’s' },
  distributions: { fate: 'deleted', note: 'guided sync choices, also deleted on a fresh start' },
  requestGrants: { fate: 'deleted', note: 'remote-request permissions; a removed machine’s and a fresh start’s go at once (lib/requestTables.ts)' },
  requestLeases: { fate: 'deleted', note: 'connection leases, minutes' },
  requestOps: { fate: 'deleted', note: 'relayed requests and signed results, 7 days after they end' },
};

// ---------------------------------------------------------------------------------------------------------------------------
// Steps

/** Deletes rows from `rows` within the budget; true when the query had no more than were deleted. */
async function dropRows(ctx: MutationCtx, budget: Budget, take: (n: number) => Promise<{ _id: Id<TableNames> }[]>, limit = budget.records) {
  const room = Math.min(budget.records, limit);
  if (room <= 0) return false;
  const rows = await take(room + 1), batch = rows.slice(0, room);
  for (const row of batch) await ctx.db.delete(row._id);
  budget.records -= batch.length; budget.deleted += batch.length;
  return rows.length <= batch.length;
}
/** A release upload's parts and their files, within the budget; true when none are left. */
async function dropReleaseParts(ctx: MutationCtx, budget: Budget, uploadId: Id<'releaseUploads'>) {
  const parts = await ctx.db.query('releaseParts').withIndex('by_upload', q => q.eq('uploadId', uploadId)).take(Math.min(budget.files, budget.records) + 1);
  const batch = parts.slice(0, Math.min(budget.files, budget.records));
  for (const part of batch) {
    if (await ctx.db.system.get(part.storageId)) await ctx.storage.delete(part.storageId);
    await ctx.db.delete(part._id);
  }
  budget.files -= batch.length; budget.records -= batch.length; budget.deleted += batch.length;
  return parts.length <= batch.length;
}
const accountOf = (job: Job) => job.accountId!;
const devicesOf = (ctx: QueryCtx, accountId: Id<'accounts'>) => ctx.db.query('devices').withIndex('by_account', q => q.eq('accountId', accountId));

/** Include handoffs made before the first account existed. Keep the spent verification so it cannot be reused.
 * Only two minutes of rate-limited tickets can be live, even if the sweep has a backlog. */
async function clearHandoffs(ctx: MutationCtx, owner: string) {
  const rows = await ctx.db.query('confirmations').withIndex('by_handoff_owner', q => q.eq('handoff.owner', owner).gt('handoff.expiresAt', Date.now())).collect();
  for (const row of rows) await ctx.db.patch(row._id, { handoff: undefined });
  return rows.length;
}

/** Ends every session of the account's machines at once (the next call of each is refused), without deleting anything yet. */
async function cutOff(ctx: MutationCtx, accountId: Id<'accounts'>, budget?: Budget) {
  const now = Date.now();
  for (const device of await devicesOf(ctx, accountId).collect()) {
    if (device.status === 'revoked') continue;
    await ctx.db.patch(device._id, { status: 'revoked', generation: device.generation + 1, revokedAt: now });
    if (budget) budget.records--;
  }
}

/** Deleting an account, in order: nothing is deleted that a later step needs to find what it deletes. */
export const ACCOUNT_STEPS: Step[] = [
  { name: 'machines', run: async (ctx, job, budget) => {
    if (job.owner) budget.records -= await clearHandoffs(ctx, job.owner);
    await cutOff(ctx, accountOf(job), budget);
    return true;
  } },
  { name: 'enrollments', run: (ctx, job, budget) => dropRows(ctx, budget, n => ctx.db.query('enrollments').withIndex('by_account', q => q.eq('accountId', accountOf(job))).take(n)) },
  {
    name: 'shares', run: async (ctx, job, budget) => {
      for (const share of await ctx.db.query('shares').withIndex('by_account', q => q.eq('accountId', accountOf(job))).take(LIFECYCLE_LIMITS.jobBatch)) {
        const files = { files: Math.min(budget.files, budget.records) };
        const before = files.files, gone = await dropShareParts(ctx, share._id, files);
        budget.files -= before - files.files; budget.records -= before - files.files; budget.deleted += before - files.files;
        if (!gone || !await dropRows(ctx, budget, n => ctx.db.query('shareCodes').withIndex('by_share', q => q.eq('shareId', share._id)).take(n))
          || !await dropRows(ctx, budget, n => ctx.db.query('shareGrants').withIndex('by_share', q => q.eq('shareId', share._id)).take(n))
          || budget.records <= 0) return false;
        await ctx.db.delete(share._id);
        budget.records--; budget.deleted++;
        if (budget.records <= 0 || budget.files <= 0) return false;
      }
      return dropRows(ctx, budget, n => ctx.db.query('shareUsage').withIndex('by_account', q => q.eq('accountId', accountOf(job))).take(n))
        .then(async done => done && !(await ctx.db.query('shares').withIndex('by_account', q => q.eq('accountId', accountOf(job))).first()));
    },
  },
  {
    name: 'release uploads', run: async (ctx, job, budget) => {
      for (const upload of await ctx.db.query('releaseUploads').withIndex('by_account', q => q.eq('accountId', accountOf(job))).take(LIFECYCLE_LIMITS.jobBatch)) {
        if (!await dropReleaseParts(ctx, budget, upload._id) || budget.records <= 0) return false;
        await ctx.db.delete(upload._id);
        budget.records--; budget.deleted++;
        if (budget.records <= 0 || budget.files <= 0) return false;
      }
      return !(await ctx.db.query('releaseUploads').withIndex('by_account', q => q.eq('accountId', accountOf(job))).first());
    },
  },
  { name: 'releases', run: (ctx, job, budget) => dropRows(ctx, budget, n => ctx.db.query('releases').withIndex('by_release', q => q.eq('accountId', accountOf(job))).take(n)) },
  { name: 'release heads', run: (ctx, job, budget) => dropRows(ctx, budget, n => ctx.db.query('releaseHeads').withIndex('by_item', q => q.eq('accountId', accountOf(job))).take(n)) },
  { name: 'release feeds', run: (ctx, job, budget) => dropRows(ctx, budget, n => ctx.db.query('releaseFeeds').withIndex('by_library', q => q.eq('accountId', accountOf(job))).take(n)) },
  { name: 'release usage', run: (ctx, job, budget) => dropRows(ctx, budget, n => ctx.db.query('releaseUsage').withIndex('by_account', q => q.eq('accountId', accountOf(job))).take(n)) },
  {
    name: 'inventories', run: async (ctx, job, budget) => {
      let chunksLeft: number = LIFECYCLE_LIMITS.inventoryChunks;
      for (const device of await devicesOf(ctx, accountOf(job)).collect()) {
        for (const inventory of await ctx.db.query('inventories').withIndex('by_device', q => q.eq('deviceId', device._id)).take(LIFECYCLE_LIMITS.jobBatch)) {
          const before = budget.deleted;
          if (!await dropRows(ctx, budget, n => ctx.db.query('inventoryChunks').withIndex('by_inventory', q => q.eq('inventoryId', inventory._id)).take(n), chunksLeft)) return false;
          chunksLeft -= budget.deleted - before;
          if (budget.records <= 0) return false;
          await ctx.db.delete(inventory._id);
          budget.records--; budget.deleted++;
        }
        if (await ctx.db.query('inventories').withIndex('by_device', q => q.eq('deviceId', device._id)).first()) return false;
      }
      return true;
    },
  },
  { name: 'key envelopes', run: (ctx, job, budget) => dropRows(ctx, budget, n => ctx.db.query('keyEnvelopes').withIndex('by_account', q => q.eq('accountId', accountOf(job))).take(n)) },
  { name: 'presence', run: (ctx, job, budget) => dropRows(ctx, budget, n => ctx.db.query('presence').withIndex('by_account', q => q.eq('accountId', accountOf(job))).take(n)) },
  { name: 'recovery keys', run: (ctx, job, budget) => dropRows(ctx, budget, n => ctx.db.query('recoveryKeys').withIndex('by_account', q => q.eq('accountId', accountOf(job))).take(n)) },
  { name: 'key history', run: (ctx, job, budget) => dropRows(ctx, budget, n => ctx.db.query('keyHistory').withIndex('by_account', q => q.eq('accountId', accountOf(job))).take(n)) },
  {
    name: 'recovery permissions', run: async (ctx, job, budget) => {
      for (const device of await devicesOf(ctx, accountOf(job)).collect()) {
        if (!await dropRows(ctx, budget, n => ctx.db.query('recoveryGrants').withIndex('by_device', q => q.eq('deviceId', device._id)).take(n))) return false;
      }
      return true;
    },
  },
  { name: 'preferences', run: (ctx, job, budget) => dropRows(ctx, budget, n => ctx.db.query('preferences').withIndex('by_field', q => q.eq('accountId', accountOf(job))).take(n)) },
  // Each encrypted map may be 640 KiB. Bound bytes read as well as the number of deletes.
  { name: 'distributions', run: (ctx, job, budget) => dropRows(ctx, budget, n => ctx.db.query('distributions').withIndex('by_library', q => q.eq('accountId', accountOf(job))).take(n), 4) },
  { name: 'remote requests', run: async (ctx, job, budget) => await dropRows(ctx, budget, n => ctx.db.query('requestOps').withIndex('by_op', q => q.eq('accountId', accountOf(job))).take(n))
    && await dropRows(ctx, budget, n => ctx.db.query('requestGrants').withIndex('by_grant', q => q.eq('accountId', accountOf(job))).take(n))
    && dropRows(ctx, budget, n => ctx.db.query('requestLeases').withIndex('by_account', q => q.eq('accountId', accountOf(job))).take(n)) },
  { name: 'history', run: (ctx, job, budget) => dropRows(ctx, budget, n => ctx.db.query('audit').withIndex('by_account', q => q.eq('accountId', accountOf(job))).take(n)) },
  { name: 'devices', run: (ctx, job, budget) => dropRows(ctx, budget, n => devicesOf(ctx, accountOf(job)).take(n)) },
  {
    // Anything a call that raced the cut-off managed to write: start over from the first step if a single row is left.
    name: 'check', run: async (ctx, job) => {
      const id = accountOf(job), left = [
        await ctx.db.query('enrollments').withIndex('by_account', q => q.eq('accountId', id)).first(),
        await ctx.db.query('shares').withIndex('by_account', q => q.eq('accountId', id)).first(),
        await ctx.db.query('shareUsage').withIndex('by_account', q => q.eq('accountId', id)).first(),
        await ctx.db.query('releaseUploads').withIndex('by_account', q => q.eq('accountId', id)).first(),
        await ctx.db.query('releases').withIndex('by_release', q => q.eq('accountId', id)).first(),
        await ctx.db.query('releaseHeads').withIndex('by_item', q => q.eq('accountId', id)).first(),
        await ctx.db.query('releaseFeeds').withIndex('by_library', q => q.eq('accountId', id)).first(),
        await ctx.db.query('releaseUsage').withIndex('by_account', q => q.eq('accountId', id)).first(),
        await ctx.db.query('keyEnvelopes').withIndex('by_account', q => q.eq('accountId', id)).first(),
        await ctx.db.query('presence').withIndex('by_account', q => q.eq('accountId', id)).first(),
        await ctx.db.query('recoveryKeys').withIndex('by_account', q => q.eq('accountId', id)).first(),
        await ctx.db.query('keyHistory').withIndex('by_account', q => q.eq('accountId', id)).first(),
        await ctx.db.query('audit').withIndex('by_account', q => q.eq('accountId', id)).first(),
        await ctx.db.query('preferences').withIndex('by_field', q => q.eq('accountId', id)).first(),
        await ctx.db.query('distributions').withIndex('by_library', q => q.eq('accountId', id)).first(),
        await ctx.db.query('requestOps').withIndex('by_op', q => q.eq('accountId', id)).first(),
        await ctx.db.query('requestGrants').withIndex('by_grant', q => q.eq('accountId', id)).first(),
        await ctx.db.query('requestLeases').withIndex('by_account', q => q.eq('accountId', id)).first(),
        await devicesOf(ctx, id).first(),
      ];
      if (left.some(Boolean)) { await ctx.db.patch(job._id, { step: 0 }); throw new Restart(); }
      return true;
    },
  },
  {
    name: 'account', run: async (ctx, job, budget) => {
      if (await ctx.db.get(accountOf(job))) { await ctx.db.delete(accountOf(job)); budget.records--; budget.deleted++; }
      return true;
    },
  },
];
class Restart extends Error {}
const stepsOf = (job: Pick<Job, 'kind' | 'accountId'>) => job.kind === 'library' ? LIBRARY_STEPS : job.accountId ? ACCOUNT_STEPS : [];

/** A release of the old library: its content keys were never wrapped at or above the new library's first generation. */
const oldRelease = (release: Doc<'releases'> | null, before: number) => !release || release.wrappedThrough < before;

/** Isolating a library a fresh start left behind. */
export const LIBRARY_STEPS: Step[] = [
  {
    // Uploads under the old keys can never be published (releases.ts refuses old key generations): their reservations go now.
    name: 'old uploads', run: async (ctx, job, budget) => {
      const uploads = await ctx.db.query('releaseUploads').withIndex('by_account', q => q.eq('accountId', accountOf(job)).eq('status', 'uploading')).collect();
      for (const upload of uploads.filter(u => u.keyGeneration < job.before!)) {
        if (!await dropReleaseParts(ctx, budget, upload._id) || budget.records <= 0) return false;
        await ctx.db.delete(upload._id);
        await adjustUsage(ctx, upload.accountId, { reservedBytes: -upload.size, uploads: -1 });
        budget.records--; budget.deleted++;
        if (budget.records <= 0 || budget.files <= 0) return false;
      }
      return true;
    },
  },
  {
    // Old releases, with their parts, files and upload records: their bytes stop counting at once.
    name: 'old releases', run: async (ctx, job, budget) => {
      const old = await ctx.db.query('releases').withIndex('by_wrap', q => q.eq('accountId', accountOf(job)).lt('wrappedThrough', job.before!)).take(LIFECYCLE_LIMITS.jobBatch);
      for (const release of old) {
        if (!await dropReleaseParts(ctx, budget, release.uploadId) || budget.records < 2) return false;
        if (await ctx.db.get(release.uploadId)) {
          await ctx.db.delete(release.uploadId);
          budget.records--; budget.deleted++;
        }
        await ctx.db.delete(release._id);
        await adjustUsage(ctx, release.accountId, { storedBytes: -release.manifest.size, releases: -1 });
        budget.records--; budget.deleted++;
        if (budget.records <= 0 || budget.files <= 0) return false;
      }
      return old.length < LIFECYCLE_LIMITS.jobBatch;
    },
  },
  {
    // Heads forget old releases (tip, candidates, history, a withdrawal or choice of one); new releases stay exactly as they are.
    // Heads are kept, with their change counter moving on, so signed statements made for an earlier `seq` stay spent.
    name: 'heads', run: async (ctx, job, budget) => {
      const page = await ctx.db.query('releaseHeads').withIndex('by_item', q => q.eq('accountId', accountOf(job))).paginate({ numItems: Math.max(1, Math.min(LIFECYCLE_LIMITS.jobBatch, budget.records)), cursor: job.cursor });
      const keep = new Map<string, boolean>();
      const kept = async (releaseId: string) => {
        if (!keep.has(releaseId)) keep.set(releaseId, !oldRelease(await ctx.db.query('releases').withIndex('by_release', q => q.eq('accountId', accountOf(job)).eq('releaseId', releaseId)).unique(), job.before!));
        return keep.get(releaseId)!;
      };
      const libraries = new Set<string>();
      for (const head of page.page) {
        const tipKept = head.tip ? await kept(head.tip) : false;
        const candidates: string[] = [], history: string[] = [];
        for (const id of head.candidates) if (await kept(id)) candidates.push(id);
        for (const id of head.history) if (await kept(id)) history.push(id);
        const resolution = head.resolution && await kept(head.resolution.choose) ? head.resolution : null;
        const tip = tipKept ? head.tip : null;
        const same = tip === head.tip && candidates.length === head.candidates.length && history.length === head.history.length && resolution === head.resolution;
        if (same) continue;
        await ctx.db.patch(head._id, {
          seq: head.seq + 1, tip, withdrawn: tipKept ? head.withdrawn : false, withdrawal: tipKept ? head.withdrawal : null, resolution,
          candidates, history, updatedAt: Date.now(),
        });
        budget.records--; libraries.add(head.library);
      }
      for (const library of libraries) await bumpFeed(ctx, accountOf(job), library);
      await ctx.db.patch(job._id, { cursor: page.isDone ? null : page.continueCursor });
      return page.isDone;
    },
  },
  {
    // Synced preferences of the old library (already unreadable: preferences.ts serves only the current library's). A row the new
    // library wrote since was replaced in place and stays.
    name: 'old preferences', run: async (ctx, job, budget) => {
      const rows = await ctx.db.query('preferences').withIndex('by_field', q => q.eq('accountId', accountOf(job))).collect();
      return dropRows(ctx, budget, async n => rows.filter(row => row.libraryFrom < job.before!).slice(0, n));
    },
  },
  { name: 'old distributions', run: (ctx, job, budget) => dropRows(ctx, budget, n => ctx.db.query('distributions')
    .withIndex('by_library', q => q.eq('accountId', accountOf(job)).lt('write.libraryFrom', job.before!)).take(n), 4) },
];

// ---------------------------------------------------------------------------------------------------------------------------
// Running jobs

function log(job: Pick<Job, 'kind' | 'reason'>, event: string, extra: Record<string, number | string> = {}) {
  console.log(JSON.stringify({ event: `lifecycle.${event}`, kind: job.kind, reason: job.reason, ...extra }));
}

/** Creates a job and schedules its first run. */
async function startJob(ctx: MutationCtx, fields: Pick<Job, 'kind' | 'reason' | 'accountId' | 'owner' | 'ownerDigest' | 'before' | 'billing'>) {
  const now = Date.now();
  const id = await ctx.db.insert('cleanupJobs', { ...fields, billingMode: billingMode(), state: 'running', step: 0, billingAttempts: 0, runs: 0, nextRunAt: now + LIFECYCLE_LIMITS.retryMs, cursor: null, deleted: 0, startedAt: now, finishedAt: null });
  await ctx.scheduler.runAfter(0, internal.lifecycle.run, { id });
  log(fields, 'started');
  return id;
}

/**
 * After a fresh start (recovery.ts `reset`, in its transaction): isolates the old library. Generations below `before` are the old
 * library's. A newer fresh start replaces an older isolation still running (its `before` covers everything the older one would).
 */
export async function isolateLibrary(ctx: MutationCtx, account: Doc<'accounts'>, before: number) {
  await clearHandoffs(ctx, account.clerkToken);
  await endIsolations(ctx, account._id);
  return startJob(ctx, { kind: 'library', reason: 'fresh-start', accountId: account._id, owner: null, ownerDigest: ownerDigest(account.clerkToken), before, billing: 'none' });
}

/** One bounded run of a job; schedules the next while work remains. */
export const run = internalMutation({
  args: { id: v.id('cleanupJobs') },
  handler: async (ctx, { id }) => {
    const job = await ctx.db.get(id);
    if (!job || job.state !== 'running') return { state: 'done' as const };
    const now = Date.now();
    // Recheck at the first destructive transaction, even if scheduling was delayed or settings changed after retain().
    if (job.reason === 'expired' && job.deleted === 0 && job.step === 0) {
      if (!job.accountId || !await retention.confirmExpiry?.(ctx, job, now)) {
        await ctx.db.patch(id, { state: 'done', finishedAt: now, owner: null, stoodDown: true });
        log(job, 'stood-down');
        return { state: 'done' as const };
      }
      await endIsolations(ctx, job.accountId);
    }
    const steps = stepsOf(job);
    const budget: Budget = { records: LIFECYCLE_LIMITS.records, files: LIFECYCLE_LIMITS.files, deleted: 0 };
    let step = job.step;
    try {
      while (step < steps.length && budget.records > 0 && budget.files > 0) {
        if (!await steps[step].run(ctx, (await ctx.db.get(id))!, budget)) break;
        step++;
        if (steps === LIBRARY_STEPS) await ctx.db.patch(id, { cursor: null });
      }
    } catch (error) {
      if (!(error instanceof Restart)) throw error;
      step = 0;
      log(job, 'restarted');
    }
    const fresh = (await ctx.db.get(id))!, deleted = fresh.deleted + budget.deleted;
    const dataDone = step >= steps.length, billingDone = fresh.billing !== 'pending';
    if (dataDone && billingDone) {
      await ctx.db.patch(id, { state: 'done', step, deleted, runs: fresh.runs + 1, finishedAt: now, owner: null, cursor: null });
      log(job, 'finished', { deleted, runs: fresh.runs + 1 });
      return { state: 'done' as const };
    }
    // Continue deleting immediately. If only provider work remains, wait for the callback or the next retry.
    await ctx.db.patch(id, { step, deleted, runs: fresh.runs + 1, nextRunAt: now + (dataDone ? LIFECYCLE_LIMITS.billingCheckMs : LIFECYCLE_LIMITS.retryMs) });
    if (!dataDone) await ctx.scheduler.runAfter(0, internal.lifecycle.run, { id });
    return { state: 'running' as const, step };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------
// Deletion asked for on the account site

async function endIsolations(ctx: MutationCtx, accountId: Id<'accounts'>) {
  for (const job of await ctx.db.query('cleanupJobs').withIndex('by_account', q => q.eq('accountId', accountId).eq('kind', 'library').eq('state', 'running')).collect()) {
    await ctx.db.patch(job._id, { state: 'done', finishedAt: Date.now(), owner: null });
  }
}

/**
 * Deletes all of the signed-in person's hosted Kiln Cloud data now. Needs a factor verified in the last few minutes
 * (`sessionToken`, checked and never kept, lib/clerk.ts) and `confirm` = DELETE. Only the caller's own data: there is no account
 * argument. Their local library, Git and GitHub are never touched; their Clerk sign-in stays (deleted on Clerk's side, if they
 * want, from the account menu).
 */
export const deleteAccount = action({
  args: { sessionToken: v.string(), confirm: v.string() },
  handler: async (ctx, args): Promise<{ state: 'running' | 'done'; startedAt: number }> => {
    if (args.confirm.trim() !== DELETE_CONFIRMATION) fail('INVALID_INPUT', `Type ${DELETE_CONFIRMATION} to confirm.`);
    const confirmation = await confirmRecentVerification(ctx, args.sessionToken);
    return ctx.runMutation(internal.lifecycle.deleteConfirmed, { confirmation });
  },
});

export const deleteConfirmed = internalMutation({
  args: { confirmation: v.object({ tokenIdentifier: v.string(), proof: v.string(), expiresAt: v.number() }) },
  handler: async (ctx, { confirmation }): Promise<{ state: 'running' | 'done'; startedAt: number }> => {
    const { identity, account } = await freshHuman(ctx, confirmation);
    const owner = identity.tokenIdentifier;
    const running = await closingJob(ctx, { owner, accountId: account?._id ?? null });
    if (running) return { state: 'running', startedAt: running.startedAt };
    const billing = await retention.prepareDeletion?.(ctx, owner) ?? 'none';
    await clearHandoffs(ctx, owner);
    if (account) {
      // At once, in this transaction: no machine of the account can call Kiln Cloud again, and no approval can be used.
      await cutOff(ctx, account._id);
      for (const approval of await ctx.db.query('enrollments').withIndex('by_account', q => q.eq('accountId', account._id)).collect()) await ctx.db.delete(approval._id);
    }
    const id = await startJob(ctx, { kind: 'account', reason: 'requested', accountId: account?._id ?? null, owner, ownerDigest: ownerDigest(owner), before: null, billing });
    // Library isolations of this account are covered by the deletion.
    if (account) await endIsolations(ctx, account._id);
    if (billing === 'pending') await retention.scheduleCancellation?.(ctx, id);
    return { state: 'running', startedAt: (await ctx.db.get(id))!.startedAt };
  },
});

/** What the account site shows about deleting: a deletion in progress, or the last one finished (kept 90 days). */
export const status = query({
  args: {},
  handler: async ctx => {
    const identity = await humanIdentity(ctx);
    const digest = ownerDigest(identity.tokenIdentifier);
    const running = await ctx.db.query('cleanupJobs').withIndex('by_owner', q => q.eq('ownerDigest', digest).eq('state', 'running')).filter(q => q.eq(q.field('kind'), 'account')).first();
    const last = running ?? (await ctx.db.query('cleanupJobs').withIndex('by_owner', q => q.eq('ownerDigest', digest).eq('state', 'done')).order('desc').filter(q => q.and(q.eq(q.field('kind'), 'account'), q.neq(q.field('stoodDown'), true))).first());
    return {
      confirmation: DELETE_CONFIRMATION,
      deletion: last ? { state: last.state, reason: last.reason, startedAt: last.startedAt, finishedAt: last.finishedAt, billing: last.billing } : null,
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------
// The cron

/**
 * Every few minutes: jobs whose run was lost are scheduled again (oldest first), owners whose export window closed are looked at
 * for retention, and finished jobs past `keepFinishedMs` are deleted. Bounded per run.
 */
export const tick = internalMutation({
  args: {},
  handler: async ctx => {
    const now = Date.now();
    for (const job of await ctx.db.query('cleanupJobs').withIndex('by_state', q => q.eq('state', 'running').lte('nextRunAt', now)).take(LIFECYCLE_LIMITS.jobBatch)) {
      // Data left: its run was lost, so run it again. Retry any outstanding provider work separately.
      const billingOnly = job.step >= stepsOf(job).length && job.billing === 'pending';
      await ctx.db.patch(job._id, { nextRunAt: now + (billingOnly ? LIFECYCLE_LIMITS.billingCheckMs : LIFECYCLE_LIMITS.retryMs) });
      if (billingOnly) await retention.scheduleCancellation?.(ctx, job._id);
      else await ctx.scheduler.runAfter(0, internal.lifecycle.run, { id: job._id });
    }
    await retention.check?.(ctx, now, async account => {
      const owner = account.clerkToken;
      await startJob(ctx, { kind: 'account', reason: 'expired', accountId: account._id, owner, ownerDigest: ownerDigest(owner), before: null, billing: 'none' });
    });
    for (const job of await ctx.db.query('cleanupJobs').withIndex('by_finished', q => q.gt('finishedAt', 0).lt('finishedAt', now - LIFECYCLE_LIMITS.keepFinishedMs)).take(LIFECYCLE_LIMITS.jobBatch * 5)) {
      await ctx.db.delete(job._id);
    }
  },
});
