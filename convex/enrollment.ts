/**
 * Adding a device (docs/KILN_CLOUD_PLAN.md, "Trust a machine separately from signing in", steps 1 and 2).
 *
 * 1. The desktop makes fresh signing and encryption keys and calls `start` with the public halves. The server stores nothing:
 *    it answers a request (the public keys, when it was issued and a nonce, under the deployment's MAC; lib/requests.ts) and
 *    its code, which only the deployment can derive from the request and which this answer is the only place to learn.
 * 2. The account site needs a signed-in person who recently verified a factor (lib/clerk.ts). For a handoff it gets a one-use
 *    ticket to return locally to the desktop. Only the request's signing key can inspect the account hint and then separately
 *    confirm that choice. Older desktops show a code the person types on the site. The MAC fixes which method applies.
 * 3. Only approval reserves a place in the account. An outstanding handoff lives on the spent Clerk confirmation until used
 *    or expired and cannot be redeemed.
 * 4. The desktop polls `redeem` with a signature over the request. Polls before approval read and write nothing. Once approved,
 *    the first poll uses the request: it creates the device and the request is spent. A founder (no trusted device in the
 *    account) is trusted at once and establishes the library key; any other device waits until a trusted device admits it
 *    (devices.ts).
 * 5. That answer can be lost after the server committed it (a dropped connection, a keyring that failed while the desktop stored
 *    its keys). Until the device opens its first session or the request expires, the same signed poll reads it again
 *    (redelivery, see `redeem`). The first session shows the desktop stored its keys, so it ends the request (`received`).
 *
 * A signed-in stranger who has the link can neither approve the request alone nor prevent someone else's approval. Wrong codes
 * and issued tickets are counted per person, so one account cannot use up another's attempts or close the request for them.
 *
 * Abuse limits, each on the narrowest scope the call offers:
 * - `start` is anonymous (the desktop has no account yet, and Convex gives functions no client address worth trusting), so it
 *   draws on no allowance at all and writes nothing: it is a computation over its arguments. Anonymous calls can neither fill
 *   storage nor use up a quota that would keep anyone else out. The deployment's usage limits and monitoring cover the calls
 *   themselves (docs/KILN_CLOUD_SETUP.md, "Enrollment: abuse limits and caveats").
 * - Storage starts with a verified person. Approving: `CLOUD_LIMITS.codeAttempts` wrong codes per person per request, and
 *   `WRONG_CODES_PER_HOUR` per person across all requests, counted in `rateLimits`. Each attempt also spends a newly minted,
 *   recently verified Clerk session token. A right code stores the approval, which takes one of the account's places.
 * - Each handoff also spends one verification, up to `HANDOFFS_PER_HOUR` per person across all requests.
 * - Redeeming: every poll is signed with the request's private key; only the one that uses an approved request writes.
 *
 * An account holds at most `CLOUD_LIMITS.maxDevices` unrevoked devices. Approving reserves a place for the request until it is
 * redeemed or expires, so several approvals at once cannot overfill the account, and redeeming checks the count again. Keys
 * are single use: a request whose signing key already belongs to a device can't be approved or used.
 */
import { v } from 'convex/values';
import { action, internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { audit, fail, freshHuman, humanAccount, maskEmail, rateLimit } from './lib/access';
import { confirmRecentVerification } from './lib/clerk';
import { approvalPredatesAccess, checkEnrollment, requireEnrollment } from './lib/policy';
import { issueRequest, issuedRequest, type IssuedRequest } from './lib/requests';
import { CLOUD_LIMITS, CLOUD_PROTOCOL, fromBase64Url, isBase64UrlOf, keyFingerprint, normaliseCode, readEnrollmentRequest, sameCode, sha256Hex, toBase64Url, verifyStatement } from '../packages/protocol/cloud';

/** Wrong codes one person may type per hour, across every request. */
export const WRONG_CODES_PER_HOUR = 20;
const HOUR = 3_600_000;
const HANDOFF_TTL = 2 * 60_000;
export const HANDOFFS_PER_HOUR = 20;

const live = (request: Doc<'enrollments'> | null): request is Doc<'enrollments'> => Boolean(request) && request!.expiresAt > Date.now();
const FULL = 'This account already has the most machines it can hold. Remove one on the account site first.';

/** Only completed approvals have an enrollment record. */
const approvalOf = (ctx: QueryCtx, request: string) => ctx.db.query('enrollments').withIndex('by_request', q => q.eq('request', request)).unique();
/** Whether these keys already belong to a device: keys are single use, so their requests are spent. */
const keysUsed = async (ctx: QueryCtx, signingKey: string) => Boolean(await ctx.db.query('devices').withIndex('by_signing_key', q => q.eq('signingKey', signingKey)).first());

/** Unrevoked devices plus approved requests not yet redeemed or expired: the places taken in the account. */
async function placesTaken(ctx: QueryCtx, accountId: Id<'accounts'>) {
  const devices = (await ctx.db.query('devices').withIndex('by_account', q => q.eq('accountId', accountId)).collect()).filter(d => d.status !== 'revoked');
  const reserved = (await ctx.db.query('enrollments').withIndex('by_account', q => q.eq('accountId', accountId).eq('status', 'approved')).collect()).filter(live);
  return { devices, taken: devices.length + reserved.length };
}

/** The person typing codes, as a key for their counters: a digest of their Clerk identity, which itself is not stored here. */
const guesser = (tokenIdentifier: string) => sha256Hex(`kiln-enroll-guesser/1\n${tokenIdentifier}`);
const onRequest = (request: string, who: string) => `enroll.code:${request}:${who}`;
const inHour = (who: string) => `enroll.wrong:${who}`;
/** A count of failures in `rateLimits`. Reading it never counts; a row past its `expiresAt` reads as zero. */
async function failures(ctx: QueryCtx, key: string) {
  const row = await ctx.db.query('rateLimits').withIndex('by_key', q => q.eq('key', key)).unique();
  return { row, count: row && row.expiresAt > Date.now() ? row.count : 0 };
}
async function addFailure(ctx: MutationCtx, key: string, found: Awaited<ReturnType<typeof failures>>, expiresAt: number) {
  if (found.row && found.count > 0) await ctx.db.patch(found.row._id, { count: found.count + 1 });
  else if (found.row) await ctx.db.patch(found.row._id, { windowStart: Date.now(), count: 1, expiresAt });
  else await ctx.db.insert('rateLimits', { key, windowStart: Date.now(), count: 1, expiresAt });
}

/**
 * A request open for approval: issued by this deployment, unexpired, nobody approved it yet and its keys belong to no device.
 * Null otherwise. Reads only.
 */
async function openRequest(ctx: QueryCtx, text: string) {
  const request = issuedRequest(text);
  if (!request || request.expiresAt <= Date.now() || await approvalOf(ctx, request.id) || await keysUsed(ctx, request.signingKey)) return null;
  return request;
}

const confirmation = v.object({ tokenIdentifier: v.string(), proof: v.string(), expiresAt: v.number() });
export type ApproveResult = { ok: true; role: 'founder' | 'member'; keyId: string; accountHint: string } | { ok: false; reason: 'gone' } | { ok: false; reason: 'code'; attemptsLeft: number };

/**
 * Issues a request for these public keys: a computation over the arguments, with no database access at all. Anyone can call it
 * as often as they like without storing anything or taking anything from anyone else. The code is answered only here.
 */
export const start = action({
  args: { protocol: v.number(), signingKey: v.string(), encryptionKey: v.string(), handoff: v.optional(v.boolean()) },
  handler: async (_ctx, args): Promise<{ request: string; code: string; expiresAt: number }> => {
    if (args.protocol !== CLOUD_PROTOCOL) fail('INVALID_INPUT', 'Update Kiln to use Kiln Cloud.');
    if (!isBase64UrlOf(args.signingKey, 32) || !isBase64UrlOf(args.encryptionKey, 32) || args.signingKey === args.encryptionKey) fail('INVALID_INPUT', 'Invalid device keys.');
    return issueRequest(args.signingKey, args.encryptionKey, Date.now(), args.handoff);
  },
});

/**
 * What the account site shows before approving. Never the code: the person must read it from Kiln. `attemptsLeft` is this
 * person's own: other people's wrong codes do not count against it. Reads only.
 */
export const forApproval = query({
  args: { request: v.string() },
  handler: async (ctx, args) => {
    const { identity, account } = await humanAccount(ctx);
    const request = await openRequest(ctx, args.request);
    if (!request) return null;
    const { devices, taken } = account ? await placesTaken(ctx, account._id) : { devices: [], taken: 0 };
    const wrong = (await failures(ctx, onRequest(request.id, guesser(identity.tokenIdentifier)))).count;
    const anyTrusted = devices.some(d => d.status === 'trusted'), established = (account?.keyGeneration ?? 0) > 0;
    // Billing, the operator's switch and the plan's machines (lib/policy.ts): the page offers to subscribe instead when needed.
    const allowed = await checkEnrollment(ctx, identity.tokenIdentifier, account, taken, anyTrusted);
    return {
      ...(request.handoff ? { handoff: true as const } : {}),
      keyId: keyFingerprint(request.signingKey, request.encryptionKey), createdAt: request.issuedAt, expiresAt: request.expiresAt,
      founder: !anyTrusted && !established, devices: devices.length, attemptsLeft: Math.max(0, CLOUD_LIMITS.codeAttempts - wrong),
      full: taken >= CLOUD_LIMITS.maxDevices || (!allowed.ok && allowed.code === 'LIMIT_REACHED'),
      access: allowed.ok ? { ok: true as const, recovery: allowed.recovery } : { ok: false as const, code: allowed.code, message: allowed.message },
      // The account has a library but no machine that holds its key: this one joins waiting, and recovers it or starts over.
      locked: !anyTrusted && established,
    };
  },
});

/**
 * Approves a request for the signed-in person. `sessionToken` is their Clerk session token, fetched just now: it shows when they
 * last verified a factor, which Convex's identity leaves out. It is checked, never kept (lib/clerk.ts).
 */
export const approve = action({
  args: { request: v.string(), code: v.string(), sessionToken: v.string() },
  handler: async (ctx, args): Promise<ApproveResult> => {
    const confirmed = await confirmRecentVerification(ctx, args.sessionToken);
    return ctx.runMutation(internal.enrollment.approveConfirmed, { request: args.request, code: args.code, confirmation: confirmed });
  },
});

export const approveConfirmed = internalMutation({
  args: { request: v.string(), code: v.string(), confirmation },
  handler: async (ctx, args): Promise<ApproveResult> => {
    const request = await openRequest(ctx, args.request);
    // A code cannot act on a handoff or spend its verification. Preserve the legacy response for a closed request.
    if (request?.handoff) return { ok: false, reason: 'gone' };
    const { identity, account: existing } = await freshHuman(ctx, args.confirmation);
    if (!request) return { ok: false, reason: 'gone' };
    const who = guesser(identity.tokenIdentifier);
    const mine = await failures(ctx, onRequest(request.id, who));
    // This person used up their attempts on this request, so nothing more they type is checked. Nobody else is affected.
    if (mine.count >= CLOUD_LIMITS.codeAttempts) return { ok: false as const, reason: 'code' as const, attemptsLeft: 0 };
    const hourly = await failures(ctx, inHour(who));
    if (hourly.count >= WRONG_CODES_PER_HOUR) fail('RATE_LIMITED', 'Too many wrong codes from your account in the last hour. Try again later.');
    const typed = normaliseCode(args.code.slice(0, 40));
    // A wrong code is recorded, not thrown, so the counts survive. The request stays open for everyone else.
    if (!typed || !sameCode(typed, request.code)) {
      await addFailure(ctx, onRequest(request.id, who), mine, request.expiresAt);
      await addFailure(ctx, inHour(who), hourly, Date.now() + HOUR);
      return { ok: false as const, reason: 'code' as const, attemptsLeft: Math.max(0, CLOUD_LIMITS.codeAttempts - mine.count - 1) };
    }
    return approveRequest(ctx, request, identity.tokenIdentifier, existing, existing?.hint ?? maskEmail(identity.email));
  },
});

/** Check deletion, billing, recovery, operator controls and available places before creating an account or reserving a place. */
async function enrollmentRole(ctx: QueryCtx, owner: string, account: Doc<'accounts'> | null) {
  const { devices, taken } = account ? await placesTaken(ctx, account._id) : { devices: [], taken: 0 };
  const trusted = devices.some(d => d.status === 'trusted');
  await requireEnrollment(ctx, owner, account, taken, trusted);
  // Even a locked library with no trusted machines gets members only. Starting over is a separate decision in recovery.ts.
  return trusted || (account?.keyGeneration ?? 0) > 0 ? 'member' as const : 'founder' as const;
}

/** Both approval methods check the open request and reserve its place in one serializable mutation. */
async function approveRequest(ctx: MutationCtx, request: IssuedRequest, owner: string, account: Doc<'accounts'> | null, accountHint: string) {
  const role = await enrollmentRole(ctx, owner, account);
  const accountId = account?._id ?? await ctx.db.insert('accounts', { clerkToken: owner, hint: accountHint, keyGeneration: 0, rotationNeeded: false, createdAt: Date.now() });
  await ctx.db.insert('enrollments', { request: request.id, status: 'approved', signingKey: request.signingKey, encryptionKey: request.encryptionKey, createdAt: request.issuedAt, expiresAt: request.expiresAt, accountId, role, approvedAt: Date.now() });
  await audit(ctx, accountId, 'enrollment.approved');
  return { ok: true as const, role, keyId: keyFingerprint(request.signingKey, request.encryptionKey), accountHint };
}

/** The browser receives the ticket once. Only its digest crosses into the transaction. */
export const handoff = action({
  args: { request: v.string(), sessionToken: v.string() },
  handler: async (ctx, args): Promise<{ ticket: string }> => {
    const confirmed = await confirmRecentVerification(ctx, args.sessionToken);
    const ticket = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    await ctx.runMutation(internal.enrollment.issueHandoff, { request: args.request, confirmation: confirmed, ticketHash: sha256Hex(ticket) });
    return { ticket };
  },
});

const expiredHandoff = (): never => fail('EXPIRED', 'This sign-in is no longer available. Start again in Kiln.');

export const issueHandoff = internalMutation({
  args: { request: v.string(), confirmation, ticketHash: v.string() },
  handler: async (ctx, args) => {
    const { identity, account, confirmationId } = await freshHuman(ctx, args.confirmation);
    const request = await openRequest(ctx, args.request);
    if (!request?.handoff) return expiredHandoff();
    const owner = identity.tokenIdentifier;
    await enrollmentRole(ctx, owner, account);
    await rateLimit(ctx, `enroll.handoff:${guesser(owner)}`, HANDOFFS_PER_HOUR, HOUR, 'Too many machine sign-ins in the last hour. Try again later.');
    const createdAt = Date.now(), expiresAt = Math.min(request.expiresAt, createdAt + HANDOFF_TTL);
    await ctx.db.patch(confirmationId, {
      expiresAt: Math.max(args.confirmation.expiresAt, expiresAt),
      handoff: {
        ticketHash: args.ticketHash, requestHash: sha256Hex(args.request), owner, accountId: account?._id ?? null,
        accountHint: account?.hint ?? maskEmail(identity.email), createdAt, expiresAt,
      },
    });
  },
});

const desktopProof = { request: v.string(), ticket: v.string(), signature: v.string() };
const canonicalBytes = (text: string, length: number) => isBase64UrlOf(text, length) && toBase64Url(fromBase64Url(text)) === text;

/** Verify the desktop before looking up the ticket. The verified owner and the presence or absence of an account are fixed. */
async function verifiedHandoff(ctx: QueryCtx, args: { request: string; ticket: string; signature: string }, purpose: 'enroll.inspect' | 'enroll.confirm') {
  const sent = readEnrollmentRequest(args.request);
  if (!sent || !canonicalBytes(args.ticket, 32) || !canonicalBytes(args.signature, 64)) return fail('INVALID_SIGNATURE', 'Invalid machine proof.');
  const ticketHash = sha256Hex(args.ticket);
  if (!verifyStatement(sent.signingKey, purpose, { request: args.request, ticketHash }, args.signature)) return fail('INVALID_SIGNATURE', 'Invalid machine proof.');
  const row = await ctx.db.query('confirmations').withIndex('by_ticket', q => q.eq('handoff.ticketHash', ticketHash)).unique();
  const grant = row?.handoff;
  if (!grant || grant.expiresAt <= Date.now() || grant.requestHash !== sha256Hex(args.request)) return expiredHandoff();
  const request = await openRequest(ctx, args.request);
  if (!request?.handoff) return expiredHandoff();
  const caller = await ctx.auth.getUserIdentity();
  if (caller && caller.tokenIdentifier !== grant.owner) return fail('UNAUTHENTICATED', 'This sign-in belongs to another account.');
  const account = await ctx.db.query('accounts').withIndex('by_clerk', q => q.eq('clerkToken', grant.owner)).unique();
  if ((account?._id ?? null) !== grant.accountId || (account && account.hint !== grant.accountHint)) return expiredHandoff();
  if (await approvalPredatesAccess(ctx, grant.owner, grant.createdAt)) return expiredHandoff();
  return { request, account, grant, confirmationId: row._id };
}

export const inspectHandoff = mutation({
  args: desktopProof,
  handler: async (ctx, args) => {
    const { request, account, grant } = await verifiedHandoff(ctx, args, 'enroll.inspect');
    await enrollmentRole(ctx, grant.owner, account);
    return { accountHint: grant.accountHint, keyId: keyFingerprint(request.signingKey, request.encryptionKey), expiresAt: grant.expiresAt };
  },
});

export const confirmHandoff = mutation({
  args: desktopProof,
  handler: async (ctx, args) => {
    const { request, account, grant, confirmationId } = await verifiedHandoff(ctx, args, 'enroll.confirm');
    const approved = await approveRequest(ctx, request, grant.owner, account, grant.accountHint);
    await ctx.db.patch(confirmationId, { handoff: undefined });
    return approved;
  },
});

/**
 * Polled by the desktop with proof that it holds the request's private signing key (`enroll.redeem` over the request's text).
 * Nothing is written before approval, and using a request and reading its answer again are kept apart:
 *
 * - Waiting: a request nobody approved has no record. A poll checks the request is this deployment's and unexpired, checks the
 *   signature, and answers `waiting`, reading one index entry and writing nothing.
 * - Use: the first poll after approval creates the device, spends the request (`redeemed`) and records `device.enrolled`. It
 *   happens once per request, whatever becomes of the answer.
 * - Redelivery (`redeliver`): a poll on a spent request reads that same answer again, so a desktop whose answer was lost still
 *   stores its keys, instead of discarding them and leaving a device nobody can use (a stranded founder would be a trusted
 *   device that can admit nobody). It writes nothing: no device, credentials, trust, place or audit record. It answers only the
 *   key the request was made for (the signature is checked before anything else), only while the request lives and its device
 *   has not opened a session (`received`), only with the device the use created, and never once that device was removed or
 *   retired. It carries no secret: the IDs, masked hint and status are what that key reads from `devices:me` anyway.
 *   Anything else reads `used`.
 *
 * An approved request is read from its record, whose keys came from a request the deployment issued, so it is used and
 * redelivered even after the deployment key was rotated. A request with no record must carry this deployment's MAC.
 */
export const redeem = mutation({
  args: { request: v.string(), signature: v.string() },
  handler: async (ctx, args) => {
    const sent = readEnrollmentRequest(args.request);
    if (!sent) return { state: 'expired' as const };
    const record = await approvalOf(ctx, sent.id);
    // Not issued here (or under a key since rotated) and never approved: nothing to wait for.
    if (!record && !issuedRequest(args.request)) return { state: 'expired' as const };
    if (!verifyStatement(sent.signingKey, 'enroll.redeem', { request: args.request }, args.signature)) fail('INVALID_SIGNATURE', 'This request belongs to another device.');
    if (record?.status === 'redeemed') return redeliver(ctx, record);
    if (!record) {
      if (sent.expiresAt <= Date.now()) return { state: 'expired' as const };
      // Keys are single use: a request for keys a device already has can never be approved (`openRequest`), so say so now.
      return await keysUsed(ctx, sent.signingKey) ? { state: 'used' as const } : { state: 'waiting' as const };
    }
    if (!live(record)) return { state: 'expired' as const };
    // Keys are single use. Only this key's holder could have used them, through another request; this one has nothing to give.
    if (await keysUsed(ctx, record.signingKey)) return { state: 'used' as const };
    const account = await ctx.db.get(record.accountId);
    if (!account) return { state: 'expired' as const };
    const devices = (await ctx.db.query('devices').withIndex('by_account', q => q.eq('accountId', account._id)).collect()).filter(d => d.status !== 'revoked');
    // Approval reserved a place, but check again: nothing is added past the limit. The desktop shows this and keeps polling, so
    // removing a machine on the account site lets it finish while the request lives.
    if (devices.length >= CLOUD_LIMITS.maxDevices) fail('LIMIT_REACHED', FULL);
    // The policy hook again, now: an approval given before access last resumed (after a lapse or a pause) is spent rather than
    // used, so the machine is approved again under the new access; and billing or the operator may have changed since.
    if (await approvalPredatesAccess(ctx, account.clerkToken, record.approvedAt)) return { state: 'expired' as const };
    await requireEnrollment(ctx, account.clerkToken, account, devices.length, devices.some(d => d.status === 'trusted'));
    // A founder approved moments before another device became trusted, or the library was established, joins as a member instead.
    const founder = record.role === 'founder' && !devices.some(d => d.status === 'trusted') && account.keyGeneration === 0;
    const now = Date.now();
    const deviceId = await ctx.db.insert('devices', { accountId: account._id, signingKey: record.signingKey, encryptionKey: record.encryptionKey, keyId: keyFingerprint(record.signingKey, record.encryptionKey), status: founder ? 'trusted' : 'pending', generation: 1, protocol: CLOUD_PROTOCOL, createdAt: now, ...(founder ? { trustedAt: now } : {}) });
    await ctx.db.patch(record._id, { status: 'redeemed', deviceId });
    await audit(ctx, account._id, 'device.enrolled', deviceId);
    return { state: 'enrolled' as const, deviceId, accountId: account._id, accountHint: account.hint, status: founder ? 'trusted' as const : 'pending' as const };
  },
});

/**
 * The answer of a spent request, read again (see `redeem`): the device its use created, as it is now. Read only. The caller has
 * checked the signature of the request's own key.
 */
async function redeliver(ctx: QueryCtx, request: Doc<'enrollments'>) {
  const used = { state: 'used' as const };
  if (!live(request) || !request.deviceId) return used;
  const device = await ctx.db.get(request.deviceId), status = device?.status;
  if (!device || status === undefined || status === 'revoked' || device.accountId !== request.accountId || device.signingKey !== request.signingKey || device.encryptionKey !== request.encryptionKey) return used;
  const account = await ctx.db.get(device.accountId);
  if (!account) return used;
  // The status is the device's own: what the use decided, or `trusted` if a trusted device admitted it since. Never more.
  return { state: 'enrolled' as const, deviceId: device._id, accountId: account._id, accountHint: account.hint, status };
}

/**
 * Ends redelivery once the device opens a session (sessions.ts `consume`): the desktop stored its keys, so the request that made
 * the device has nothing left to deliver and expires now. Only that request is touched, and only while it lives.
 */
export async function received(ctx: MutationCtx, device: Doc<'devices'>) {
  // A device is made after its request was issued, and a request lives `enrollmentTtlMs` from then: an older device's has expired.
  if (device.createdAt <= Date.now() - CLOUD_LIMITS.enrollmentTtlMs) return;
  const request = await ctx.db.query('enrollments').withIndex('by_device', q => q.eq('deviceId', device._id)).unique();
  if (live(request) && request.status === 'redeemed') await ctx.db.patch(request._id, { expiresAt: Date.now() });
}
