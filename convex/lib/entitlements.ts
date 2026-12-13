/** Shared access checks for the account site, device operations and guest reads. */
import { ConvexError } from 'convex/values';
import type { Doc } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { configuredEntitlement, type Capability, type Entitlement, type EntitlementState } from './entitlementPolicy';
import { providerEntitlement } from './provider';
export * from './entitlementPolicy';

/** Explicit server access always takes precedence, including a refusal caused by invalid configuration. */
export async function entitlementForOwner(ctx: QueryCtx, owner: string): Promise<Entitlement> {
  return configuredEntitlement(owner) ?? providerEntitlement(ctx, owner);
}
/** Resolve a device account through its owner's identity (`accounts.clerkToken`). */
export function entitlementForAccount(ctx: QueryCtx, account: Pick<Doc<'accounts'>, 'clerkToken'>): Promise<Entitlement> {
  return entitlementForOwner(ctx, account.clerkToken);
}

const NEEDS: Record<Capability, string> = {
  connect: 'connect this machine', enroll: 'add a machine', publish: 'publish to Kiln Cloud', report: 'share this machine’s skills',
  request: 'send or run remote requests', read: 'download from Kiln Cloud', export: 'export from Kiln Cloud', revoke: 'remove a machine', delete: 'delete your data',
};
const WHY: Record<EntitlementState, string> = {
  none: 'Kiln Cloud needs a subscription.',
  development: '',
  active: '',
  past_due: '',
  suspended: 'Your Kiln Cloud subscription is on hold, so Kiln Cloud is read-only for now.',
  grace: 'Your Kiln Cloud subscription ended, so Kiln Cloud is read-only while you export.',
  expired: 'Your Kiln Cloud subscription ended and its export window has closed.',
};
/**
 * Thrown when billing doesn't allow something. Same shape as lib/access.ts errors (`code`, `message`), plus the state and reason
 * so clients can say what to do. Local files, Git and editing are never affected.
 */
export function paymentRequired(entitlement: Pick<Entitlement, 'state' | 'reason'>, capability: Capability): never {
  const restricted = entitlement.reason === 'pilot-denied' ? 'This account hasn’t been invited to the hosted pilot.'
    : entitlement.reason === 'self-managed-denied' ? 'This account hasn’t been granted access to this self-managed server.'
    : entitlement.reason === 'access-not-configured' ? 'Access isn’t configured on this server.' : null;
  throw new ConvexError({
    code: 'PAYMENT_REQUIRED', state: entitlement.state, reason: entitlement.reason,
    message: restricted ? `${restricted} Contact the server operator. Your local library keeps working.`
      : `${WHY[entitlement.state] || 'Kiln Cloud needs a subscription.'} You can’t ${NEEDS[capability]} until it’s active. Your local library keeps working.`,
  });
}
export async function requireCapability(ctx: QueryCtx, account: Pick<Doc<'accounts'>, 'clerkToken'>, capability: Capability): Promise<Entitlement> {
  const entitlement = await entitlementForAccount(ctx, account);
  if (!entitlement.can[capability]) paymentRequired(entitlement, capability);
  return entitlement;
}
/** For adding a device: `enroll`, and `devicesAfter` (the account's devices including this one) within the allowance. */
export async function requireDeviceRoom(ctx: QueryCtx, account: Pick<Doc<'accounts'>, 'clerkToken'>, devicesAfter: number): Promise<Entitlement> {
  const entitlement = await requireCapability(ctx, account, 'enroll');
  if (devicesAfter > entitlement.allowance.devices) throw new ConvexError({ code: 'LIMIT_REACHED', message: `Your Kiln Cloud plan includes ${entitlement.allowance.devices} machines. Remove one first.` });
  return entitlement;
}
/** For storing more: `publish`, and `bytesAfter` (stored plus reserved, including this upload) within the allowance. */
export async function requireStorageRoom(ctx: QueryCtx, account: Pick<Doc<'accounts'>, 'clerkToken'>, bytesAfter: number): Promise<Entitlement> {
  const entitlement = await requireCapability(ctx, account, 'publish');
  if (bytesAfter > entitlement.allowance.storageBytes) throw new ConvexError({ code: 'LIMIT_REACHED', message: 'This account’s Kiln Cloud storage is full.' });
  return entitlement;
}
