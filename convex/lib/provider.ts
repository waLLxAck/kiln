/** Community has no other source of access. An unset allowlist grants no hosted operations. */
import type { QueryCtx } from '../_generated/server';
import { billingMode, paidAllowance } from './accessConfig';
import { CAN, type Entitlement } from './entitlementPolicy';

export async function providerEntitlement(_ctx: QueryCtx, _owner: string): Promise<Entitlement> {
  return {
    state: 'none', reason: 'access-not-configured', mode: billingMode(), paid: false, can: CAN.none, allowance: paidAllowance(),
    paidThrough: null, lapsedAt: null, graceEndsAt: null, recheckAt: null, deletesAt: null, accessResumedAt: null,
  };
}
