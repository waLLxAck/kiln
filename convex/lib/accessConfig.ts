/** Server-only settings shared by every build. The client never supplies an identity or an allowance. */
import { CLOUD_LIMITS } from '../../packages/protocol/cloud';

export type BillingMode = 'test' | 'live';
export type Env = Record<string, string | undefined>;

const MiB = 1024 * 1024, GiB = 1024 * MiB;
/** Device and storage allowances unless the deployment overrides them. */
export const DEFAULT_ALLOWANCE = { devices: 10, storageBytes: 2 * GiB } as const;
const STORAGE_RANGE = { min: 16 * MiB, max: 1024 * GiB } as const;

/** `live` only when the deployment says so explicitly; the mode billing records are kept under. */
export function billingMode(env: Env = process.env): BillingMode {
  return env.KILN_BILLING_LIVE === '1' ? 'live' : 'test';
}
/** A live key disables the isolated development opt-in. */
function liveKeyPresent(env: Env) {
  return /^(sk|rk|rkcs)_live_/.test((env.STRIPE_API_KEY ?? '').trim());
}

/** Canonical HTTPS account origin, or HTTP loopback for development. */
export function accountSiteUrl(env: Env = process.env): string | null {
  const raw = (env.KILN_ACCOUNT_SITE_URL ?? '').trim().replace(/\/+$/, '');
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !loopback) || url.pathname !== '/' || url.search || url.hash || url.username || url.password) return null;
  return url.origin;
}

/** Even an empty or invalid setting selects restricted access. It must never fall through to another access provider. */
export function restrictedAccess(env: Env = process.env) {
  return env.KILN_SELF_HOST_USERS !== undefined || env.KILN_PILOT_USERS !== undefined;
}

export function pilot(env: Env = process.env) {
  return env.KILN_PILOT_USERS !== undefined;
}

/** Provider settings are incompatible with either list. Test credentials and incomplete configurations also count. */
export function providerConfigured(env: Env = process.env) {
  return env.KILN_BILLING_LIVE !== undefined || env.STRIPE_API_KEY !== undefined || env.STRIPE_WEBHOOK_SECRET !== undefined
    || env.KILN_BILLING_PRICE_ID !== undefined || env.KILN_BILLING_ACCEPTED_PRICE_IDS !== undefined
    || env.KILN_BILLING_PORTAL_CONFIGURATION !== undefined;
}

/**
 * Free development access: only with `KILN_BILLING_FREE_DEVELOPMENT=1`, and never with live billing switched on or a live key
 * configured, so a production deployment can't grant free access by copying a development setting.
 */
export function freeDevelopment(env: Env = process.env) {
  return !restrictedAccess(env) && env.KILN_BILLING_FREE_DEVELOPMENT === '1' && billingMode(env) === 'test' && !liveKeyPresent(env)
    && !env.CONVEX_DEPLOYMENT?.startsWith('prod:') && env.CONVEX_DEPLOYMENT_TYPE !== 'prod' && env.CONVEX_DEPLOYMENT_TYPE !== 'production';
}

const wholeIn = (raw: string | undefined, min: number, max: number) => {
  const value = Number((raw ?? '').trim());
  return raw !== undefined && raw.trim() !== '' && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
};
/** The allowance: `KILN_BILLING_DEVICE_ALLOWANCE` (1 to the hard limit of 20) and `KILN_BILLING_STORAGE_BYTES` when sensible. */
export function paidAllowance(env: Env = process.env) {
  return {
    devices: wholeIn(env.KILN_BILLING_DEVICE_ALLOWANCE, 1, CLOUD_LIMITS.maxDevices) ?? Math.min(DEFAULT_ALLOWANCE.devices, CLOUD_LIMITS.maxDevices),
    storageBytes: wholeIn(env.KILN_BILLING_STORAGE_BYTES, STORAGE_RANGE.min, STORAGE_RANGE.max) ?? DEFAULT_ALLOWANCE.storageBytes,
  };
}
