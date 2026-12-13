/**
 * Who may call what. Every public query, mutation and action starts with one of these checks; nothing trusts a client's
 * claim about its account, device or status.
 *
 * - People sign in to the account site with Clerk. Their tokens come from the Clerk issuer (`CLERK_JWT_ISSUER_DOMAIN`).
 *   Approving a machine and removing one also need a factor verified in the last few minutes; Convex does not pass Clerk's
 *   `fva` claim through, so those are actions that check the caller's Clerk session token themselves (clerk.ts) and then run
 *   an internal mutation with the result (`freshHuman`).
 * - Devices hold a short session token from this deployment's own issuer (`<CONVEX_SITE_URL>/device`, see sessions.ts). Its
 *   subject is `<deviceId>.<generation>`; the device record is read on every call, so revoking a device (which bumps the
 *   generation) refuses its next call and re-runs every open subscription into an error at once.
 *
 * Human and device permissions never mix: a device token cannot approve, revoke or read the account page, and a person's token
 * cannot read encrypted device data.
 */
import { ConvexError } from 'convex/values';
import type { Auth } from 'convex/server';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { deviceIssuer } from '../../packages/protocol/cloud';
import type { Confirmation } from './clerk';
import { dropDeviceRequests } from './requestTables';

export type CloudErrorCode = 'UNAUTHENTICATED' | 'NOT_FOUND' | 'DEVICE_REVOKED' | 'DEVICE_NOT_TRUSTED' | 'REVERIFICATION_REQUIRED' | 'RATE_LIMITED' | 'INVALID_INPUT' | 'CONFLICT' | 'LIMIT_REACHED' | 'NOT_CONFIGURED' | 'INVALID_SIGNATURE' | 'EXPIRED' | 'UNAVAILABLE'
  /** Billing doesn't allow this now (lib/entitlements.ts `paymentRequired`): thrown with `state` and `reason` beside the message. */
  | 'PAYMENT_REQUIRED'
  /** An operator paused this kind of work (lib/policy.ts); it resumes without anything changing on the device. */
  | 'PAUSED'
  /** sessions:challenge only, thrown with the server's time (`serverTime`) beside the message. */
  | 'CLOCK_SKEW';
export const fail = (code: CloudErrorCode, message: string): never => { throw new ConvexError({ code, message }); };

const trimSlash = (value: string) => value.replace(/\/+$/, '');
/**
 * The Clerk issuer (its Frontend API URL), read again on every call. Convex refuses to push functions while
 * `CLERK_JWT_ISSUER_DOMAIN` is unset, because auth.config.ts reads it, so a deployment never runs without one being pushed. This
 * check covers a value that is not an HTTPS origin, or that was removed or emptied after the push: every human call then answers
 * NOT_CONFIGURED. A changed value reaches Convex's token check only with the next push, and until then identities from the
 * pushed issuer no longer match this one, so they are refused as UNAUTHENTICATED.
 */
export function clerkIssuer(env: Record<string, string | undefined> = process.env) {
  const domain = trimSlash((env.CLERK_JWT_ISSUER_DOMAIN ?? '').trim());
  let url: URL | null = null;
  try { url = domain ? new URL(domain) : null; } catch { url = null; }
  const local = url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || (url.protocol !== 'https:' && !local) || url.pathname !== '/' || url.search || url.hash || url.username || url.password) return fail('NOT_CONFIGURED', 'Sign-in is not configured for this deployment.');
  return domain;
}
export function siteUrl() {
  const url = process.env.CONVEX_SITE_URL;
  return url ? trimSlash(url) : fail('NOT_CONFIGURED', 'This deployment has no site URL.');
}

/** A person signed in with Clerk; never a device. Works in queries, mutations and actions. */
export async function humanIdentity(ctx: { auth: Auth }) {
  const issuer = clerkIssuer();
  const identity = await ctx.auth.getUserIdentity();
  if (!identity || trimSlash(identity.issuer) !== issuer) return fail('UNAUTHENTICATED', 'Sign in to your Kiln Cloud account.');
  return identity;
}
/** The signed-in person's account, or null before their first approval created it. */
export async function humanAccount(ctx: QueryCtx) {
  const identity = await humanIdentity(ctx);
  return { identity, account: await ctx.db.query('accounts').withIndex('by_clerk', q => q.eq('clerkToken', identity.tokenIdentifier)).unique() };
}
/**
 * For approving and revoking, inside the internal mutation that an action runs after `confirmRecentVerification` (clerk.ts):
 * the same person the confirmation was made for, and the confirmation spent, so one session token confirms one action.
 *
 * `expiresAt` is the last moment the token could pass clerk.ts's checks. A confirmation is honoured only before it, and the spent
 * record is kept until after it (maintenance.ts), so the record exists for as long as the token could be presented again.
 */
export async function freshHuman(ctx: MutationCtx, confirmation: Confirmation) {
  const found = await humanAccount(ctx);
  if (found.identity.tokenIdentifier !== confirmation.tokenIdentifier) fail('UNAUTHENTICATED', 'Your sign-in couldn’t be confirmed. Sign out, sign in again and retry.');
  if (!/^[a-f0-9]{64}$/.test(confirmation.proof) || confirmation.expiresAt <= Date.now()) fail('REVERIFICATION_REQUIRED', 'Confirm it’s you to continue.');
  const used = await ctx.db.query('confirmations').withIndex('by_proof', q => q.eq('proof', confirmation.proof)).first();
  if (used) fail('EXPIRED', 'That confirmation was already used. Try again.');
  const confirmationId = await ctx.db.insert('confirmations', { proof: confirmation.proof, expiresAt: confirmation.expiresAt });
  return { ...found, confirmationId };
}
/** Masks an email for display on the desktop: first letter and domain. */
export function maskEmail(email: string | undefined) {
  if (!email || !email.includes('@')) return 'your Kiln Cloud account';
  const [name, domain] = email.split('@');
  return `${name.slice(0, 1)}•••@${domain}`;
}

export type DeviceAccess = { device: Doc<'devices'>; account: Doc<'accounts'> };
/** The calling device, live: it must exist, be unrevoked and match the generation its token names. */
export async function deviceAccess(ctx: QueryCtx, need: 'any' | 'trusted'): Promise<DeviceAccess> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity || identity.issuer !== deviceIssuer(siteUrl())) return fail('UNAUTHENTICATED', 'This device has no Kiln Cloud session.');
  const [raw, generation] = identity.subject.split('.');
  const id = ctx.db.normalizeId('devices', raw ?? '');
  const device = id ? await ctx.db.get(id) : null;
  if (!device || device.status === 'revoked' || String(device.generation) !== generation) return fail('DEVICE_REVOKED', 'This device was removed from its Kiln Cloud account.');
  const account = await ctx.db.get(device.accountId);
  if (!account) return fail('DEVICE_REVOKED', 'This device was removed from its Kiln Cloud account.');
  if (need === 'trusted' && device.status !== 'trusted') fail('DEVICE_NOT_TRUSTED', 'Confirm this device from a trusted device first.');
  return { device, account };
}
/** A device of the caller's own account, never another account's, whatever ID was sent. */
export async function sameAccountDevice(ctx: QueryCtx, access: DeviceAccess, raw: string) {
  const id = ctx.db.normalizeId('devices', raw);
  const device = id ? await ctx.db.get(id) : null;
  return device && device.accountId === access.account._id ? device : fail('NOT_FOUND', 'No such device in this account.');
}

/**
 * A fixed-window counter. Over the limit it throws, so nothing else in the call is written. The row records when its window ends
 * (`expiresAt`), so the sweep can delete finished windows by index whatever their length.
 */
export async function rateLimit(ctx: MutationCtx, key: string, max: number, windowMs: number, message = 'Too many attempts. Wait a minute and try again.') {
  const now = Date.now(), row = await ctx.db.query('rateLimits').withIndex('by_key', q => q.eq('key', key)).unique();
  if (!row || now - row.windowStart >= windowMs) {
    const window = { windowStart: now, count: 1, expiresAt: now + windowMs };
    if (row) await ctx.db.patch(row._id, window); else await ctx.db.insert('rateLimits', { key, ...window });
    return;
  }
  if (row.count >= max) fail('RATE_LIMITED', message);
  await ctx.db.patch(row._id, { count: row.count + 1 });
}

export const audit = (ctx: MutationCtx, accountId: Id<'accounts'>, kind: Doc<'audit'>['kind'], deviceId?: Id<'devices'>) =>
  ctx.db.insert('audit', { accountId, kind, ...(deviceId ? { deviceId } : {}), at: Date.now() });

/**
 * Removes a device from its account: no more sessions (status and generation), no envelopes, no inventory, no presence, no
 * profile. If it held the library key, the remaining trusted devices rotate to a new one before encrypting anything else.
 */
export async function removeDevice(ctx: MutationCtx, device: Doc<'devices'>, kind: 'device.revoked' | 'device.retired') {
  if (device.status === 'revoked') return;
  const envelopes = await ctx.db.query('keyEnvelopes').withIndex('by_device', q => q.eq('deviceId', device._id)).collect();
  for (const envelope of envelopes) await ctx.db.delete(envelope._id);
  await deleteInventories(ctx, device._id);
  for (const row of await ctx.db.query('presence').withIndex('by_device', q => q.eq('deviceId', device._id)).collect()) await ctx.db.delete(row._id);
  // Remote requests (lib/requestTables.ts): its lease and grants go, and nothing it sent or was sent can still be claimed or answered.
  await dropDeviceRequests(ctx, device._id);
  // Who admitted it, and that device's signed admission, are kept: public statements a recovering device needs to accept what this
  // device signed while it was trusted (docs/KILN_CLOUD_RECOVERY.md). Nothing else of it is.
  await ctx.db.replace(device._id, { accountId: device.accountId, signingKey: device.signingKey, encryptionKey: device.encryptionKey, keyId: device.keyId, status: 'revoked', generation: device.generation + 1, protocol: device.protocol, createdAt: device.createdAt, revokedAt: Date.now(), ...(device.trustedBy ? { trustedBy: device.trustedBy } : {}), ...(device.admission ? { admission: device.admission } : {}) });
  if (envelopes.length) await ctx.db.patch(device.accountId, { rotationNeeded: true });
  await audit(ctx, device.accountId, kind, device._id);
}
export async function deleteInventories(ctx: MutationCtx, deviceId: Id<'devices'>, keep?: Id<'inventories'>) {
  for (const inventory of await ctx.db.query('inventories').withIndex('by_device', q => q.eq('deviceId', deviceId)).collect()) {
    if (inventory._id === keep) continue;
    for (const chunk of await ctx.db.query('inventoryChunks').withIndex('by_inventory', q => q.eq('inventoryId', inventory._id)).collect()) await ctx.db.delete(chunk._id);
    await ctx.db.delete(inventory._id);
  }
}
