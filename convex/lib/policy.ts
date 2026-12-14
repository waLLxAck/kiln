/**
 * Whether a hosted Kiln Cloud operation may run now: the one check every hosted function makes before it reads or writes hosted
 * content. It combines, inside the caller's own transaction:
 *
 * 1. Account closure: nothing runs for an account whose deletion started (lifecycle.ts).
 * 2. Billing: the capability the operation needs, from the owner's entitlement (lib/entitlements.ts). Refused as PAYMENT_REQUIRED.
 * 3. Operator switches: `uploads`, `commands`, `enrollment` (operations.ts). Refused as PAUSED.
 * 4. The access epoch: work started before paid access last resumed, or before its switch was last resumed, can't complete. Refused
 *    as EXPIRED, so an upload, approval or request queued during a lapse or a pause never slips through when access returns.
 * 5. Allowances where the operation adds something: devices and stored bytes, counted in the same transaction, so concurrent calls
 *    can't overfill them together (Convex retries one of two conflicting transactions).
 *
 * For a device call: `const { account, device, entitlement } = await hostedAccess(ctx, 'trusted', 'release.read');`
 * For a known account: `await requireHostedAccess(ctx, account, 'share.write', { since: upload.createdAt });`
 *
 * Opening a session, `devices:me`, `devices:fleet`, `recovery:status`, retiring or removing a machine, abandoning an upload,
 * revoking a link and deleting the account never depend on billing: a device can always learn its state, and a person can always
 * remove machines and delete their data. Local files, Git and GitHub never depend on any of this.
 */
import { ConvexError } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { pilot } from './accessConfig';
import { entitlementForOwner, paymentRequired, type Capability, type Entitlement } from './entitlements';
import { deviceAccess, fail, type DeviceAccess } from './access';
import { CLOUD_LIMITS, sha256Hex } from '../../packages/protocol/cloud';

export type Switch = 'uploads' | 'commands' | 'enrollment' | 'checkout';
export const SWITCHES: readonly Switch[] = ['uploads', 'commands', 'enrollment', 'checkout'];

/**
 * Every hosted operation, the capability it needs and the switch that pauses it.
 */
export const OPERATIONS = {
  'device.heartbeat': { capability: 'report', pause: null },
  'device.profile': { capability: 'report', pause: null },
  'device.establish': { capability: 'enroll', pause: 'enrollment' },
  'device.admit': { capability: 'enroll', pause: 'enrollment' },
  'device.rotate': { capability: 'read', pause: null },
  'device.vouch': { capability: 'read', pause: null },
  'inventory.write': { capability: 'report', pause: 'uploads' },
  'inventory.read': { capability: 'read', pause: null },
  /** Both release content and its distribution choices use release.read and release.write. */
  'release.write': { capability: 'publish', pause: 'uploads' },
  'release.resolve': { capability: 'publish', pause: null },
  'release.withdraw': { capability: 'delete', pause: null },
  'release.rewrap': { capability: 'read', pause: null },
  'release.read': { capability: 'read', pause: null },
  'share.write': { capability: 'publish', pause: 'uploads' },
  /** Synced preferences (preferences.ts): a new value is hosted content; removing one always works, like any deletion. */
  'preference.write': { capability: 'publish', pause: 'uploads' },
  'preference.delete': { capability: 'delete', pause: null },
  'preference.rewrap': { capability: 'read', pause: null },
  'preference.read': { capability: 'read', pause: null },
  'recovery.manage': { capability: 'read', pause: null },
  'enrollment.add': { capability: 'enroll', pause: 'enrollment' },
  /** Remote requests (docs/KILN_CLOUD_PLAN.md). Covers sending, claiming and answering. */
  'request.send': { capability: 'request', pause: 'commands' },
  'request.run': { capability: 'request', pause: 'commands' },
} as const satisfies Record<string, { capability: Capability; pause: Switch | null }>;
export type Operation = keyof typeof OPERATIONS;

type Ctx = QueryCtx | MutationCtx;
type AccountRef = Pick<Doc<'accounts'>, '_id' | 'clerkToken'>;

/** A digest of a Clerk identity, for records that must outlive it (lifecycle.ts). */
export const ownerDigest = (owner: string) => sha256Hex(`kiln-owner/1\n${owner}`);

export function switchRow(ctx: Ctx, name: Switch) {
  return ctx.db.query('operatorControls').withIndex('by_name', q => q.eq('name', name)).unique();
}
/** The hosted pilot does not relay commands, even before the operator has created any switch rows. */
export function deploymentPaused(name: Switch) {
  return name === 'commands' && pilot();
}
export async function switchPaused(ctx: Ctx, name: Switch) {
  return deploymentPaused(name) || Boolean((await switchRow(ctx, name))?.paused);
}
/** The deletion in progress for an account or owner, if any. */
export async function closingJob(ctx: Ctx, who: { accountId?: Id<'accounts'> | null; owner?: string | null }) {
  if (who.accountId) {
    const job = await ctx.db.query('cleanupJobs').withIndex('by_account', q => q.eq('accountId', who.accountId!).eq('kind', 'account').eq('state', 'running')).first();
    if (job) return job;
  }
  if (who.owner) {
    const job = await ctx.db.query('cleanupJobs').withIndex('by_owner', q => q.eq('ownerDigest', ownerDigest(who.owner!)).eq('state', 'running')).filter(q => q.eq(q.field('kind'), 'account')).first();
    if (job) return job;
  }
  return null;
}
const CLOSING = 'This Kiln Cloud account is being deleted. Your local library isn’t affected.';

/**
 * The access epoch for one switch: the later of when paid access last resumed (never in free development) and when the switch was
 * last resumed. Work started before it is refused.
 */
export function epochOf(entitlement: Pick<Entitlement, 'accessResumedAt'>, control: Pick<Doc<'operatorControls'>, 'resumedAt'> | null) {
  return Math.max(entitlement.accessResumedAt ?? 0, control?.resumedAt ?? 0);
}

export type Access = { entitlement: Entitlement; epoch: number };
/**
 * Refuses `operation` for `account` unless closure, billing and the operator allow it now, and `since` (when the work started)
 * isn't before the access epoch. Answers the entitlement, for allowances and display.
 */
export async function requireHostedAccess(ctx: Ctx, account: AccountRef, operation: Operation, options: { since?: number } = {}): Promise<Access> {
  const { capability, pause } = OPERATIONS[operation];
  if (await closingJob(ctx, { accountId: account._id })) fail('CONFLICT', CLOSING);
  const entitlement = await entitlementForOwner(ctx, account.clerkToken);
  if (!entitlement.can[capability]) paymentRequired(entitlement, capability);
  const control = pause ? await switchRow(ctx, pause) : null;
  if (pause && (deploymentPaused(pause) || control?.paused)) throw new ConvexError({ code: 'PAUSED', switch: pause, message: PAUSED_MESSAGE[pause] });
  const epoch = epochOf(entitlement, control);
  if (options.since !== undefined && options.since < epoch) fail('EXPIRED', 'Kiln Cloud access resumed after this started, so it can’t finish. Start it again.');
  return { entitlement, epoch };
}
const PAUSED_MESSAGE: Record<Switch, string> = {
  uploads: 'Kiln Cloud has paused uploads for a while. Nothing is lost: try again later. Your local library keeps working.',
  commands: 'Kiln Cloud has paused remote requests for a while. Try again later.',
  enrollment: 'Kiln Cloud isn’t adding machines just now. Try again later.',
  checkout: 'New subscriptions are paused for a while. Try again later.',
};

/** `deviceAccess` and `requireHostedAccess` together, for device calls. */
export async function hostedAccess(ctx: Ctx, need: 'any' | 'trusted', operation: Operation, options: { since?: number } = {}): Promise<DeviceAccess & Access> {
  const access = await deviceAccess(ctx, need);
  return { ...access, ...await requireHostedAccess(ctx, access.account, operation, options) };
}

/** Bytes the account holds or has reserved in Kiln Cloud: releases and guest links together. */
export async function hostedBytes(ctx: Ctx, accountId: Id<'accounts'>) {
  const release = await ctx.db.query('releaseUsage').withIndex('by_account', q => q.eq('accountId', accountId)).unique();
  const share = await ctx.db.query('shareUsage').withIndex('by_account', q => q.eq('accountId', accountId)).unique();
  return (release?.storedBytes ?? 0) + (release?.reservedBytes ?? 0) + (share?.storedBytes ?? 0) + (share?.reservedBytes ?? 0);
}
/**
 * Refuses an upload of `addBytes` that would take the account past its plan's storage (releases and links together). Call it in
 * the mutation that reserves the bytes: the usage rows it reads are the ones that mutation writes, so two concurrent reservations
 * conflict and one is retried against the other's result.
 */
export async function requireStorageRoom(ctx: Ctx, accountId: Id<'accounts'>, entitlement: Pick<Entitlement, 'allowance'>, addBytes: number) {
  if (await hostedBytes(ctx, accountId) + addBytes > entitlement.allowance.storageBytes) fail('LIMIT_REACHED', 'Your Kiln Cloud plan has too little space for this upload. Revoke unused share links to free space. Withdrawn releases still count.');
}

// ---------------------------------------------------------------------------------------------------------------------------
// Adding machines

const FULL = 'This account already has the most machines it can hold. Remove one on the account site first.';
export type EnrollmentCheck =
  | { ok: true; recovery: boolean; limit: number }
  | { ok: false; code: 'PAYMENT_REQUIRED' | 'PAUSED' | 'LIMIT_REACHED' | 'CONFLICT'; message: string; entitlement: Entitlement };

/**
 * Whether `owner` may add a machine now. With paid access: up to the plan's machines (`placesInUse` counts unrevoked machines and
 * approvals still waiting, without this one). Read-only (a hold, or the export window after a lapse): exactly one machine, and
 * only to recover a locked library, so a person who lost their last machine can still get their data out. Never while the
 * account is being deleted or enrollment is paused.
 */
export async function checkEnrollment(ctx: Ctx, owner: string, account: Doc<'accounts'> | null, placesInUse: number, anyTrusted: boolean): Promise<EnrollmentCheck> {
  const entitlement = await entitlementForOwner(ctx, owner);
  const refuse = (code: Extract<EnrollmentCheck, { ok: false }>['code'], message: string): EnrollmentCheck => ({ ok: false, code, message, entitlement });
  if (await closingJob(ctx, { accountId: account?._id ?? null, owner })) return refuse('CONFLICT', CLOSING);
  if (await switchPaused(ctx, 'enrollment')) return refuse('PAUSED', PAUSED_MESSAGE.enrollment);
  if (entitlement.can.enroll) {
    const limit = Math.min(entitlement.allowance.devices, CLOUD_LIMITS.maxDevices);
    return placesInUse >= limit ? refuse('LIMIT_REACHED', FULL) : { ok: true, recovery: false, limit };
  }
  const locked = Boolean(account && account.keyGeneration > 0 && !anyTrusted);
  if (entitlement.can.read && locked && placesInUse === 0) return { ok: true, recovery: true, limit: 1 };
  return refuse('PAYMENT_REQUIRED', paymentMessage(entitlement));
}
function paymentMessage(entitlement: Entitlement) {
  try { paymentRequired(entitlement, 'enroll'); } catch (error) { return ((error as ConvexError<{ message: string }>).data).message; }
  return '';
}
/** `checkEnrollment`, thrown. */
export async function requireEnrollment(ctx: Ctx, owner: string, account: Doc<'accounts'> | null, placesInUse: number, anyTrusted: boolean) {
  const check = await checkEnrollment(ctx, owner, account, placesInUse, anyTrusted);
  if (!check.ok) {
    if (check.code === 'PAYMENT_REQUIRED') paymentRequired(check.entitlement, 'enroll');
    if (check.code === 'PAUSED') throw new ConvexError({ code: 'PAUSED', switch: 'enrollment', message: check.message });
    fail(check.code, check.message);
  }
  return check as Extract<EnrollmentCheck, { ok: true }>;
}
/** An approval given before access last resumed (a lapse ended, or enrollment was paused and resumed): it can't be used. */
export async function approvalPredatesAccess(ctx: Ctx, owner: string, approvedAt: number) {
  const entitlement = await entitlementForOwner(ctx, owner);
  return approvedAt < epochOf(entitlement, await switchRow(ctx, 'enrollment'));
}

// ---------------------------------------------------------------------------------------------------------------------------
// Metering

const SHARDS = 8;
/** Adds to today's counter for `metric` (one of eight shards, so concurrent calls rarely conflict). Counts and bytes only. */
export async function meter(ctx: MutationCtx, metric: string, bytes = 0) {
  const day = new Date().toISOString().slice(0, 10), shard = Math.floor(Math.random() * SHARDS);
  const row = await ctx.db.query('usageCounters').withIndex('by_metric', q => q.eq('metric', metric).eq('day', day).eq('shard', shard)).unique();
  if (row) await ctx.db.patch(row._id, { count: row.count + 1, bytes: row.bytes + bytes });
  else await ctx.db.insert('usageCounters', { day, metric, shard, count: 1, bytes });
}
