/**
 * What a machine may do in Kiln Cloud now, why it has that access, its
 * allowances and what is used of them, operator pauses, the export window and when hosted data can be deleted. Any machine of the
 * account may ask, whatever billing says, so a desktop can always explain its state instead of retrying refused calls.
 *
 * `accessSince` is the access epoch (lib/policy.ts): a desktop drops anything it queued before it (an upload, a request) instead
 * of sending it when access returns, and asks again under the new access.
 */
import { v } from 'convex/values';
import { query, type QueryCtx } from './_generated/server';
import type { Doc } from './_generated/dataModel';
import { deviceAccess } from './lib/access';
import { entitlementForOwner } from './lib/entitlements';
import { SWITCHES, closingJob, deploymentPaused, epochOf, hostedBytes, switchRow, type Switch } from './lib/policy';

async function usage(ctx: QueryCtx, account: Doc<'accounts'>) {
  const devices = await ctx.db.query('devices').withIndex('by_account', q => q.eq('accountId', account._id)).collect();
  return { devices: devices.filter(d => d.status !== 'revoked').length, storageBytes: await hostedBytes(ctx, account._id) };
}

/** Account-site contract for a deployment without payments, including before the first device is enrolled. */
export async function configuredStatus(ctx: QueryCtx, owner: string) {
  const e = await entitlementForOwner(ctx, owner);
  const account = await ctx.db.query('accounts').withIndex('by_clerk', q => q.eq('clerkToken', owner)).unique();
  return {
    billing: { mode: e.mode, checkout: false, manage: false, development: e.state === 'development' },
    state: e.state, reason: e.reason, paid: e.paid, paidThrough: null, recheckAt: null, graceEndsAt: null,
    renews: false, checkout: null, canSubscribe: false, canManage: false, allowance: e.allowance,
    syncedAt: null, deletesAt: null, usage: account ? await usage(ctx, account) : null,
    closing: Boolean(await closingJob(ctx, { owner })),
  };
}

/** The standing of one account, for its machines and the account site. Reads only. */
export async function standing(ctx: QueryCtx, account: Doc<'accounts'>) {
  const entitlement = await entitlementForOwner(ctx, account.clerkToken);
  const paused: Switch[] = [];
  let uploadsResumedAt = 0;
  for (const name of SWITCHES) {
    const control = await switchRow(ctx, name);
    if (deploymentPaused(name) || control?.paused) paused.push(name);
    if (name === 'uploads') uploadsResumedAt = control?.resumedAt ?? 0;
  }
  const epoch = epochOf(entitlement, null);
  return {
    state: entitlement.state,
    reason: entitlement.reason,
    paid: entitlement.paid,
    paidThrough: entitlement.paidThrough,
    recheckAt: entitlement.recheckAt,
    graceEndsAt: entitlement.graceEndsAt,
    deletesAt: entitlement.deletesAt,
    can: {
      publish: entitlement.can.publish, report: entitlement.can.report, request: entitlement.can.request, enroll: entitlement.can.enroll,
      read: entitlement.can.read, export: entitlement.can.export, revoke: entitlement.can.revoke, delete: entitlement.can.delete,
    },
    allowance: entitlement.allowance,
    usage: await usage(ctx, account),
    paused,
    closing: Boolean(await closingJob(ctx, { accountId: account._id })),
    accessSince: epoch > 0 ? epoch : null,
    uploadsSince: Math.max(epoch, uploadsResumedAt) || null,
  };
}
export type Standing = Awaited<ReturnType<typeof standing>>;

/** For the calling machine, trusted or waiting. Never refused for billing reasons. */
export const status = query({
  // A one-off read at a time boundary needs a distinct query from the live subscription. Only server time decides access.
  args: { check: v.optional(v.number()) },
  handler: async ctx => {
    const { account } = await deviceAccess(ctx, 'any');
    return standing(ctx, account);
  },
});
