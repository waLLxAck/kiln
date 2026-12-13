/** The access contract shared by account and device checks. Only a server policy can grant capabilities. */
import { clerkIssuer } from './access';
import { billingMode, freeDevelopment, paidAllowance, pilot, providerConfigured, restrictedAccess, type BillingMode, type Env } from './accessConfig';

export type StoredState = 'none' | 'active' | 'past_due' | 'suspended' | 'grace' | 'expired';
export type EntitlementState = StoredState | 'development';
export type Reason =
  | 'no-subscription' | 'payment-pending' | 'payment-failed'
  | 'paid' | 'ending' | 'payment-retrying' | 'renewal-processing'
  | 'dispute' | 'refund' | 'renewal-unconfirmed' | 'payment-overdue' | 'paused' | 'unknown-status'
  | 'canceled' | 'unpaid' | 'ended'
  | 'free-development' | 'self-managed' | 'pilot' | 'self-managed-denied' | 'pilot-denied' | 'access-not-configured';

const PAID_STATES = new Set<EntitlementState>(['active', 'past_due', 'development']);
export const grantsPaidAccess = (state: EntitlementState) => PAID_STATES.has(state);

/**
 * What each state allows. `connect`: open a device session. `enroll`: add a device. `publish`: new releases and uploads. `report`:
 * share inventories and presence. `request`: send or claim remote requests. `read`/`export`: download hosted content. `revoke` and
 * `delete` always stay, whatever billing says.
 */
export const CAPABILITIES = ['connect', 'enroll', 'publish', 'report', 'request', 'read', 'export', 'revoke', 'delete'] as const;
export type Capability = typeof CAPABILITIES[number];
const allow = (...names: Capability[]) => Object.fromEntries(CAPABILITIES.map(name => [name, names.includes(name)])) as Record<Capability, boolean>;
const FULL = allow(...CAPABILITIES), READ_ONLY = allow('connect', 'read', 'export', 'revoke', 'delete'), CLOSED = allow('revoke', 'delete');
export const CAN: Record<EntitlementState, Record<Capability, boolean>> = {
  none: CLOSED, development: FULL, active: FULL, past_due: FULL, suspended: READ_ONLY, grace: READ_ONLY, expired: CLOSED,
};

export type Entitlement = {
  state: EntitlementState;
  reason: Reason;
  mode: BillingMode;
  /** Legacy capability flag. A grant need not involve a payment. */
  paid: boolean;
  can: Record<Capability, boolean>;
  allowance: { devices: number; storageBytes: number };
  paidThrough: number | null;
  lapsedAt: number | null;
  graceEndsAt: number | null;
  recheckAt: number | null;
  deletesAt: number | null;
  accessResumedAt: number | null;
};

export function configuredEntitlement(owner: string, env: Env = process.env): Entitlement | null {
  const grant = (state: 'none' | 'active' | 'development', reason: Reason): Entitlement => ({
    state, reason, mode: billingMode(env), paid: grantsPaidAccess(state), can: CAN[state], allowance: paidAllowance(env),
    paidThrough: null, lapsedAt: null, graceEndsAt: null, recheckAt: null, deletesAt: null, accessResumedAt: null,
  });
  if (!restrictedAccess(env)) return freeDevelopment(env) ? grant('development', 'free-development') : null;

  // Never fall back to development or a stored entitlement if a list is present, even if the list is invalid.
  const self = env.KILN_SELF_HOST_USERS, hosted = pilot(env);
  if ((self !== undefined && hosted) || providerConfigured(env) || env.KILN_BILLING_FREE_DEVELOPMENT !== undefined) {
    return grant('none', 'access-not-configured');
  }
  const users = (self ?? env.KILN_PILOT_USERS ?? '').split(',').map(id => id.trim());
  if (users.some(id => !/^user_[A-Za-z0-9]+$/.test(id))) return grant('none', 'access-not-configured');
  // Compare Convex's entire issuer|subject. Device calls use the original account binding, never their device subject.
  const issuer = clerkIssuer(env);
  if (!users.some(id => owner === `${issuer}|${id}`)) return grant('none', hosted ? 'pilot-denied' : 'self-managed-denied');
  return grant('active', hosted ? 'pilot' : 'self-managed');
}
