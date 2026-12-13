/**
 * Kiln Cloud remote requests (docs/KILN_CLOUD_REQUESTS.md): a relay between two trusted machines of one account. A **target**
 * (say Laptop) lets one named **sender** (Desktop) ask it for an inventory refresh or for one exact published skill revision in one
 * personal location; nothing else can be asked. Every request is shown on the target and runs only after the person there confirms
 * it and the target **claims** it here, where everything is checked again. The relay holds signed statements, sealed payloads it
 * can't read, digests, coarse states and times (packages/protocol/requests.ts).
 *
 * Target side: `openLease` (one per connection), `renewLease`, `closeLease`, `issueGrant`, `revokeGrant`, `inbox` (live),
 * `receive` (acknowledge), `claim` (after confirmation), `complete` (signed result), `claimed` (reconcile after a crash).
 * Sender side: `grants` (live, with each granting target's lease), `send` (one batch), `cancel` (each request, before it's claimed),
 * `outbox` (live, with results). Both: `status` of one request.
 *
 * Checks on every call: the calling device's session, live (lib/access.ts `deviceAccess`, trusted devices only); that it is the
 * participant the call is for (a sender can't claim, a target can't cancel, another account's IDs read as missing); and, for
 * sending, reading the inbox, acknowledging, claiming and answering, the hosted access policy (lib/policy.ts `request.send` and
 * `request.run`: paid access, the `commands` switch, and the access epoch, so nothing queued before a lapse or pause runs after).
 * Revoking grants, cancelling, closing a lease and reading one's own state never depend on billing.
 *
 * Nothing here logs. Refusals carry short fixed messages; outcomes are coarse codes; details stay sealed on the machines.
 */
import { ConvexError, v } from 'convex/values';
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { deviceAccess, fail, rateLimit, sameAccountDevice } from './lib/access';
import { hostedAccess, meter, requireHostedAccess, type Operation } from './lib/policy';
import { endRequest, endWaiting, envelopeValidator, grantValidator, resultValidator, sealedValidator } from './lib/requestTables';
import {
  REQUEST_LIMITS, SCOPE_KEY_CIPHERTEXT_BYTES, envelopeProblem, grantProblem, isRequestId, outcomeAllowed, requestDigest, resultProblem, sealedDigest,
  sealedProblem, verifyRequestStatement, type GrantStatement, type RequestEnvelope, type ResultStatement,
} from '../packages/protocol/requests';

const MINUTE = 60_000;
const GONE = 'No such request for this machine.';
const NO_GRANT = 'No such permission on this machine.';

/** The account's library epoch: the first key generation of its current library (recovery.ts `reset` moves it). */
export const libraryEpochOf = (account: Pick<Doc<'accounts'>, 'libraryFrom'>) => account.libraryFrom ?? 1;
const leaseOf = (ctx: QueryCtx, deviceId: Id<'devices'>) => ctx.db.query('requestLeases').withIndex('by_device', q => q.eq('deviceId', deviceId)).first();
const opOf = (ctx: QueryCtx, accountId: Id<'accounts'>, op: string) => ctx.db.query('requestOps').withIndex('by_op', q => q.eq('accountId', accountId).eq('op', op)).unique();
const grantOf = (ctx: QueryCtx, accountId: Id<'accounts'>, grantId: string) => ctx.db.query('requestGrants').withIndex('by_grant', q => q.eq('accountId', accountId).eq('grantId', grantId)).unique();
const liveLease = (lease: Doc<'requestLeases'> | null, now: number): lease is Doc<'requestLeases'> => Boolean(lease) && lease!.expiresAt > now;
const codeOf = (error: unknown) => error instanceof ConvexError && error.data && typeof (error.data as { code?: unknown }).code === 'string' ? (error.data as { code: string }).code : null;

async function countWaiting(ctx: QueryCtx, by: { target?: Id<'devices'>; sender?: Id<'devices'> }, max: number) {
  let n = 0;
  for (const state of ['sent', 'received'] as const) {
    const rows = by.target
      ? await ctx.db.query('requestOps').withIndex('by_target', q => q.eq('target', by.target!).eq('state', state)).take(max)
      : await ctx.db.query('requestOps').withIndex('by_sender_state', q => q.eq('sender', by.sender!).eq('state', state)).take(max);
    n += rows.length;
  }
  return n;
}
/** A grant can be used now for a request from `sender` to `target` naming this generation. */
function grantUsable(grant: Doc<'requestGrants'> | null, target: Id<'devices'>, sender: Id<'devices'>, generation: number, libraryEpoch: number, now: number): grant is Doc<'requestGrants'> {
  return Boolean(grant) && grant!.status === 'active' && grant!.expiresAt > now && grant!.target === target && grant!.sender === sender && grant!.generation === generation && grant!.grant.libraryEpoch === libraryEpoch;
}
async function participant(ctx: QueryCtx, op: string) {
  const { account, device } = await deviceAccess(ctx, 'trusted');
  const row = isRequestId(op) ? await opOf(ctx, account._id, op) : null;
  return { account, device, row };
}
/** The hosted policy for a request already sent: refused from the start, or since access last resumed (`since`). */
const policy = (ctx: QueryCtx, account: Doc<'accounts'>, operation: Operation, since?: number) => requireHostedAccess(ctx, account, operation, since === undefined ? {} : { since });

// ---------------------------------------------------------------------------------------------------------------------------
// Connection leases (target)

/**
 * The target's connection is ready to receive requests: `lease` is 128 random bits it chose for this connection. Every request
 * still waiting for an earlier lease ends (`reconnected`): it was meant for a connection that is gone. Requests already claimed
 * aren't touched, so their results can still arrive.
 */
export const openLease = mutation({
  args: { lease: v.string() },
  handler: async (ctx, args) => {
    const { account, device } = await hostedAccess(ctx, 'trusted', 'request.run');
    if (!isRequestId(args.lease)) fail('INVALID_INPUT', 'Malformed connection ID.');
    await rateLimit(ctx, `request.lease:${device._id}`, REQUEST_LIMITS.leaseOpensPerMinute, MINUTE);
    // A lease ID is never used twice: not while it is open, nor while any request addressed to it is kept (`keepMs` after it ended,
    // far longer than any request signed for it can live).
    if (await ctx.db.query('requestLeases').withIndex('by_lease', q => q.eq('lease', args.lease)).first()
      || await ctx.db.query('requestOps').withIndex('by_lease', q => q.eq('lease', args.lease)).first()) fail('CONFLICT', 'That connection ID was used before. Choose a new one.');
    for (const old of await ctx.db.query('requestLeases').withIndex('by_device', q => q.eq('deviceId', device._id)).collect()) await ctx.db.delete(old._id);
    await endWaiting(ctx, device._id, 'reconnected', args.lease);
    const now = Date.now(), expiresAt = now + REQUEST_LIMITS.leaseTtlMs;
    await ctx.db.insert('requestLeases', { accountId: account._id, deviceId: device._id, lease: args.lease, openedAt: now, renewedAt: now, expiresAt });
    return { lease: args.lease, expiresAt, serverTime: now };
  },
});

/** Keeps the current lease. A lease that lapsed can't come back: the target opens a new one. */
export const renewLease = mutation({
  args: { lease: v.string() },
  handler: async (ctx, args) => {
    const { device } = await hostedAccess(ctx, 'trusted', 'request.run');
    await rateLimit(ctx, `request.renew:${device._id}`, REQUEST_LIMITS.leaseRenewsPerMinute, MINUTE);
    const lease = await leaseOf(ctx, device._id), now = Date.now();
    if (!liveLease(lease, now) || lease.lease !== args.lease) return fail('EXPIRED', 'This connection’s lease lapsed. Open a new one.');
    const expiresAt = now + REQUEST_LIMITS.leaseTtlMs;
    await ctx.db.patch(lease._id, { renewedAt: now, expiresAt });
    return { lease: lease.lease, expiresAt, serverTime: now };
  },
});

/** The target stops receiving (signing out, disabling remote requests, closing): its waiting requests end (`offline`). */
export const closeLease = mutation({
  args: { lease: v.string() },
  handler: async (ctx, args) => {
    const { device } = await deviceAccess(ctx, 'trusted');
    const lease = await leaseOf(ctx, device._id);
    if (lease && lease.lease === args.lease) {
      await ctx.db.delete(lease._id);
      await endWaiting(ctx, device._id, 'offline');
    }
    return { ok: true as const };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------
// Grants (issued by the target, used by the sender)

/**
 * The calling machine lets one other trusted machine of its account send it requests (`grant`, signed by the caller). A newer
 * grant to the same sender replaces the older at once: requests still waiting under it end (`replaced`). The same grant sent again
 * (a lost answer) is accepted again.
 */
export const issueGrant = mutation({
  args: { grant: grantValidator, signature: v.string(), sealed: sealedValidator },
  handler: async (ctx, args) => {
    const access = await hostedAccess(ctx, 'trusted', 'request.run'), { account, device } = access;
    const g = args.grant as GrantStatement, now = Date.now();
    const problem = grantProblem(g);
    if (problem) fail('INVALID_INPUT', problem);
    if (g.accountId !== account._id || g.target !== device._id || g.targetKeyId !== device.keyId) fail('INVALID_INPUT', 'A machine can only give permissions over itself.');
    const existing = await grantOf(ctx, account._id, g.grantId);
    if (existing) {
      if (existing.target === device._id && existing.signature === args.signature) return { grantId: g.grantId, generation: existing.generation, status: existing.status, serverTime: now };
      fail('CONFLICT', 'That permission ID was used before.');
    }
    if (g.libraryEpoch !== libraryEpochOf(account)) fail('CONFLICT', 'The library changed. Reload and try again.');
    const sender = await sameAccountDevice(ctx, access, g.sender);
    if (sender.status !== 'trusted' || sender.keyId !== g.senderKeyId) fail('CONFLICT', 'That machine can’t be given permissions now. Reload and try again.');
    if (Math.abs(g.issuedAt - now) > REQUEST_LIMITS.skewMs) throw new ConvexError({ code: 'CLOCK_SKEW', serverTime: now, message: 'This computer’s clock is off. Correct it and try again.' });
    if (g.expiresAt <= now) fail('EXPIRED', 'That permission has already expired.');
    if (sealedProblem(args.sealed, 0, SCOPE_KEY_CIPHERTEXT_BYTES) || sealedDigest('grant', args.sealed) !== g.sealed) fail('INVALID_INPUT', 'The permission’s sealed key is malformed.');
    if (!verifyRequestStatement(device.signingKey, 'request.grant', g, args.signature)) fail('INVALID_SIGNATURE', 'The permission is not signed by this machine.');
    await rateLimit(ctx, `request.grant:${device._id}`, REQUEST_LIMITS.grantWritesPerMinute, MINUTE);
    const latest = await ctx.db.query('requestGrants').withIndex('by_pair', q => q.eq('accountId', account._id).eq('target', device._id).eq('sender', sender._id)).order('desc').first();
    if (latest && g.generation <= latest.generation) fail('CONFLICT', 'A newer permission for that machine exists. Reload and try again.');
    for (const old of await ctx.db.query('requestGrants').withIndex('by_target', q => q.eq('target', device._id).eq('status', 'active')).collect()) {
      if (old.sender !== sender._id) continue;
      await ctx.db.patch(old._id, { status: 'replaced', changedAt: now });
      await endGrantWaiting(ctx, old._id, 'replaced');
    }
    await ctx.db.insert('requestGrants', {
      accountId: account._id, grantId: g.grantId, target: device._id, sender: sender._id, generation: g.generation, grant: g, signature: args.signature,
      sealed: args.sealed, status: 'active', expiresAt: g.expiresAt, createdAt: now, changedAt: now,
    });
    await meter(ctx, 'request.grant');
    return { grantId: g.grantId, generation: g.generation, status: 'active' as const, serverTime: now };
  },
});
async function endGrantWaiting(ctx: MutationCtx, grant: Id<'requestGrants'>, why: 'grant' | 'replaced') {
  for (const state of ['sent', 'received'] as const) {
    for (const op of await ctx.db.query('requestOps').withIndex('by_grant', q => q.eq('grant', grant).eq('state', state)).collect()) await endRequest(ctx, op, why);
  }
}

/**
 * The target takes a grant back. Requests waiting under it end (`grant`); a request already claimed (the person confirmed it and
 * the target is applying it) can still report its result. Never depends on billing. The target's own record of what it allowed
 * stays the authority: it refuses requests under a grant it revoked even while this call can't reach the server.
 */
export const revokeGrant = mutation({
  args: { grantId: v.string() },
  handler: async (ctx, args) => {
    const { account, device } = await deviceAccess(ctx, 'trusted');
    const grant = isRequestId(args.grantId) ? await grantOf(ctx, account._id, args.grantId) : null;
    if (!grant || grant.target !== device._id) return fail('NOT_FOUND', NO_GRANT);
    if (grant.status === 'active') {
      await ctx.db.patch(grant._id, { status: 'revoked', changedAt: Date.now() });
      await endGrantWaiting(ctx, grant._id, 'grant');
    }
    return { grantId: grant.grantId, status: grant.status === 'active' ? 'revoked' as const : grant.status };
  },
});

const grantRow = (grant: Doc<'requestGrants'>) => ({ grant: grant.grant, signature: grant.signature, sealed: grant.sealed, createdAt: grant.createdAt });
/**
 * Active grants this machine issued and holds. For each one it holds, the granting machine's current lease (null while it isn't
 * connected), which a request must name: the sender checks every grant against the target's pinned key before using it.
 */
export const grants = query({
  args: {},
  handler: async ctx => {
    const { device } = await deviceAccess(ctx, 'trusted');
    const now = Date.now();
    const issued = (await ctx.db.query('requestGrants').withIndex('by_target', q => q.eq('target', device._id).eq('status', 'active')).collect()).filter(g => g.expiresAt > now);
    const received = [];
    for (const grant of await ctx.db.query('requestGrants').withIndex('by_sender', q => q.eq('sender', device._id).eq('status', 'active')).collect()) {
      if (grant.expiresAt <= now) continue;
      const target = await ctx.db.get(grant.target);
      if (!target || target.status !== 'trusted') continue;
      const lease = await leaseOf(ctx, grant.target);
      received.push({ ...grantRow(grant), lease: liveLease(lease, now) ? { lease: lease.lease, expiresAt: lease.expiresAt } : null });
    }
    return { issued: issued.map(grantRow), received };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------
// Sending (sender)

type SendAnswer = { op: string; accepted: true; state: Doc<'requestOps'>['state'] } | { op: string; accepted: false; refused: 'DUPLICATE' | 'STALE' | 'CLOCK' | 'EXPIRED' | 'TARGET' | 'GRANT' | 'SCOPE' | 'OFFLINE' | 'BUSY' };

/**
 * Sends one batch of independent requests, each signed by the caller. Anything malformed or not signed by the caller refuses the
 * whole call. Each request is then checked on its own and accepted (`sent`) or refused with a code, so one offline target or
 * changed grant never holds back the others:
 * - `DUPLICATE`: its ID was used for a different request (the same request sent again answers its current state instead);
 * - `STALE`: made for an earlier library; `CLOCK`: signed too far from the server's time; `EXPIRED`;
 * - `TARGET`: the target isn't a trusted machine of the account with those keys; `GRANT`: no active grant of that generation for
 *   this action; `SCOPE`: outside the grant's items or locations; `OFFLINE`: the target isn't connected with that lease;
 * - `BUSY`: too many requests waiting for that target or from this machine.
 */
export const send = mutation({
  args: { batch: v.string(), ops: v.array(v.object({ envelope: envelopeValidator, signature: v.string(), sealed: sealedValidator })) },
  handler: async (ctx, args) => {
    const { account, device } = await deviceAccess(ctx, 'trusted');
    if (!isRequestId(args.batch) || !args.ops.length || args.ops.length > REQUEST_LIMITS.maxBatch) fail('INVALID_INPUT', `Send 1 to ${REQUEST_LIMITS.maxBatch} requests at a time.`);
    if (new Set(args.ops.map(o => o.envelope.op)).size !== args.ops.length) fail('INVALID_INPUT', 'Each request needs its own ID.');
    for (const { envelope, signature, sealed } of args.ops) {
      const e = envelope as RequestEnvelope, problem = envelopeProblem(e);
      if (problem) fail('INVALID_INPUT', problem);
      if (e.batch !== args.batch || e.accountId !== account._id || e.sender !== device._id || e.senderKeyId !== device.keyId) fail('INVALID_INPUT', 'This request isn’t this machine’s.');
      if (sealedProblem(sealed, REQUEST_LIMITS.payloadChars) || sealedDigest('request', sealed) !== e.payload) fail('INVALID_INPUT', 'The request’s sealed details are malformed.');
      if (!verifyRequestStatement(device.signingKey, 'request.envelope', e, signature)) fail('INVALID_SIGNATURE', 'The request is not signed by this machine.');
    }
    await policy(ctx, account, 'request.send', Math.min(...args.ops.map(o => o.envelope.issuedAt)));
    const now = Date.now(), epoch = libraryEpochOf(account), out: SendAnswer[] = [];
    for (const { envelope, signature, sealed } of args.ops) {
      const e = envelope as RequestEnvelope, refuse = (refused: Extract<SendAnswer, { accepted: false }>['refused']) => { out.push({ op: e.op, accepted: false, refused }); };
      const existing = await opOf(ctx, account._id, e.op);
      if (existing) {
        if (existing.sender === device._id && existing.signature === signature) out.push({ op: e.op, accepted: true, state: existing.state });
        else refuse('DUPLICATE');
        continue;
      }
      if (e.libraryEpoch !== epoch) { refuse('STALE'); continue; }
      if (Math.abs(e.issuedAt - now) > REQUEST_LIMITS.skewMs) { refuse('CLOCK'); continue; }
      if (e.expiresAt <= now) { refuse('EXPIRED'); continue; }
      const targetId = ctx.db.normalizeId('devices', e.target), target = targetId ? await ctx.db.get(targetId) : null;
      if (!target || target.accountId !== account._id || target.status !== 'trusted' || target.keyId !== e.targetKeyId) { refuse('TARGET'); continue; }
      const grant = await grantOf(ctx, account._id, e.grantId);
      if (!grantUsable(grant, target._id, device._id, e.grantGeneration, epoch, now) || !grant.grant.actions.includes(e.action)) { refuse('GRANT'); continue; }
      if (e.action === 'skill.install' && ((grant.grant.items && !grant.grant.items.includes(e.item!)) || (grant.grant.locations && !grant.grant.locations.includes(e.location!)))) { refuse('SCOPE'); continue; }
      const lease = await leaseOf(ctx, target._id);
      if (!liveLease(lease, now) || lease.lease !== e.lease) { refuse('OFFLINE'); continue; }
      if (await countWaiting(ctx, { target: target._id }, REQUEST_LIMITS.maxPendingPerTarget) >= REQUEST_LIMITS.maxPendingPerTarget
        || await countWaiting(ctx, { sender: device._id }, REQUEST_LIMITS.maxPendingPerSender) >= REQUEST_LIMITS.maxPendingPerSender) { refuse('BUSY'); continue; }
      await rateLimit(ctx, `request.send:${device._id}`, REQUEST_LIMITS.sendsPerMinute, MINUTE, 'Too many requests. Wait a minute and try again.');
      const expiresAt = Math.min(e.expiresAt, now + REQUEST_LIMITS.maxTtlMs);
      await ctx.db.insert('requestOps', {
        accountId: account._id, op: e.op, batch: e.batch, sender: device._id, target: target._id, grant: grant._id, lease: e.lease, action: e.action,
        envelope: e, signature, sealed, state: 'sent', reason: null, outcome: null, result: null,
        createdAt: now, expiresAt, deadline: expiresAt, receivedAt: null, claimedAt: null, completedAt: null, changedAt: now, purgeAt: expiresAt + REQUEST_LIMITS.keepMs,
      });
      await meter(ctx, 'request.sent');
      out.push({ op: e.op, accepted: true, state: 'sent' });
    }
    return { serverTime: now, ops: out };
  },
});

/** The sender cancels one request before it is claimed. Never depends on billing. Ended requests answer their state. */
export const cancel = mutation({
  args: { op: v.string() },
  handler: async (ctx, args) => {
    const { row, device } = await participant(ctx, args.op);
    if (!row || row.sender !== device._id) return fail('NOT_FOUND', GONE);
    if (row.state === 'claimed') return fail('CONFLICT', 'The other machine is already applying this request, so it can’t be cancelled now.');
    if (row.state === 'sent' || row.state === 'received') await endRequest(ctx, row, 'cancelled');
    const now = (await ctx.db.get(row._id))!;
    return { op: row.op, state: now.state, reason: now.reason };
  },
});

const senderRow = (row: Doc<'requestOps'>) => ({
  op: row.op, batch: row.batch, target: row.target as string, action: row.action, state: row.state, reason: row.reason, outcome: row.outcome,
  envelope: row.envelope, signature: row.signature, result: row.result,
  createdAt: row.createdAt, expiresAt: row.expiresAt, receivedAt: row.receivedAt, claimedAt: row.claimedAt, completedAt: row.completedAt, changedAt: row.changedAt,
});
/** This machine's sent requests, newest first, with each one's state and signed result. Only the sender sees them. */
export const outbox = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const { device } = await deviceAccess(ctx, 'trusted');
    const limit = Math.max(1, Math.min(REQUEST_LIMITS.outboxLimit, Math.floor(args.limit ?? REQUEST_LIMITS.outboxLimit)));
    const rows = await ctx.db.query('requestOps').withIndex('by_sender', q => q.eq('sender', device._id)).order('desc').take(limit);
    return { ops: rows.map(senderRow) };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------
// Receiving (target)

/**
 * The requests waiting for this machine's current connection (`lease`), live. Only requests for exactly this lease, unexpired,
 * made since access last resumed, under a grant still active from a sender still trusted. When the machine can't take requests
 * now, says why instead of failing (`accepting: false`): `LEASE` (open a new lease), `PAYMENT_REQUIRED`, `PAUSED`, `CONFLICT`
 * (the account is being deleted).
 */
export const inbox = query({
  args: { lease: v.string() },
  handler: async (ctx, args) => {
    const { account, device } = await deviceAccess(ctx, 'trusted');
    let epoch = 0;
    try { epoch = (await policy(ctx, account, 'request.run')).epoch; } catch (error) {
      const code = codeOf(error);
      if (code) return { accepting: false as const, reason: code };
      throw error;
    }
    const now = Date.now(), lease = await leaseOf(ctx, device._id);
    if (!isRequestId(args.lease) || !liveLease(lease, now) || lease.lease !== args.lease) return { accepting: false as const, reason: 'LEASE' };
    const requests = [];
    for (const state of ['sent', 'received'] as const) {
      for (const op of await ctx.db.query('requestOps').withIndex('by_target', q => q.eq('target', device._id).eq('state', state)).collect()) {
        if (op.lease !== lease.lease || op.expiresAt <= now || op.createdAt < epoch) continue;
        const grant = await ctx.db.get(op.grant), sender = await ctx.db.get(op.sender);
        if (!grantUsable(grant, device._id, op.sender, op.envelope.grantGeneration, libraryEpochOf(account), now) || !sender || sender.status !== 'trusted') continue;
        requests.push({ op: op.op, batch: op.batch, state: op.state, envelope: op.envelope, signature: op.signature, sealed: op.sealed, createdAt: op.createdAt, expiresAt: op.expiresAt });
      }
    }
    requests.sort((a, b) => a.createdAt - b.createdAt);
    return { accepting: true as const, lease: lease.lease, requests };
  },
});

/** The target acknowledges a request it verified and is showing (`received`). Answers the request's state; changes nothing else. */
export const receive = mutation({
  args: { op: v.string(), request: v.string() },
  handler: async (ctx, args) => {
    const { row, device, account } = await participant(ctx, args.op);
    if (!row || row.target !== device._id) return fail('NOT_FOUND', GONE);
    await policy(ctx, account, 'request.run', row.createdAt);
    if (requestDigest(row.envelope as RequestEnvelope) !== args.request) return fail('CONFLICT', 'That isn’t the request this machine was sent.');
    const now = Date.now();
    if (row.state === 'sent') {
      const lease = await leaseOf(ctx, device._id);
      if (!liveLease(lease, now) || lease.lease !== row.lease) await endRequest(ctx, row, 'reconnected', now);
      else if (row.expiresAt <= now) await endRequest(ctx, row, 'expired', now);
      else await ctx.db.patch(row._id, { state: 'received', receivedAt: now, changedAt: now });
    }
    const after = (await ctx.db.get(row._id))!;
    return { op: row.op, state: after.state, reason: after.reason };
  },
});

type ClaimAnswer = { op: string; claimed: true; claimedAt: number; resultBy: number; serverTime: number; startBy: number } | { op: string; claimed: false; state: Doc<'requestOps'>['state']; reason: Doc<'requestOps'>['reason'] };
const claimArgs = { op: v.string(), request: v.string(), lease: v.string() };

/** A claim reserves one result slot. It never exempts the next attempt from any check for starting work. */
async function checkClaim(ctx: MutationCtx, args: { op: string; request: string; lease: string }, existingOnly: boolean): Promise<ClaimAnswer> {
  const { row, device, account } = await participant(ctx, args.op);
  if (!row || row.target !== device._id) return fail('NOT_FOUND', GONE);
  const e = row.envelope as RequestEnvelope;
  if (requestDigest(e) !== args.request) return fail('CONFLICT', 'That isn’t the request this machine was sent.');
  const claimed = row.state === 'claimed';
  if (!claimed && (existingOnly || (row.state !== 'sent' && row.state !== 'received'))) return { op: row.op, claimed: false, state: row.state, reason: row.reason };
  const { entitlement } = await policy(ctx, account, 'request.run', row.createdAt);
  const now = Date.now();
  const deny = async (reason: Parameters<typeof endRequest>[2]): Promise<ClaimAnswer> => {
    // A write might already have started. Keep its original result deadline and accept its signed receipt.
    if (!claimed) await endRequest(ctx, row, reason, now);
    return { op: row.op, claimed: false, state: claimed ? 'claimed' : (await ctx.db.get(row._id))!.state, reason };
  };
  const lease = await leaseOf(ctx, device._id);
  if (!liveLease(lease, now) || lease.lease !== row.lease || args.lease !== row.lease || e.lease !== row.lease) return deny('reconnected');
  if (Math.min(row.expiresAt, e.expiresAt, row.deadline) <= now) return deny('expired');
  if (e.libraryEpoch !== libraryEpochOf(account)) return deny('reset');
  const grant = await ctx.db.get(row.grant);
  if (!grantUsable(grant, device._id, row.sender, e.grantGeneration, e.libraryEpoch, now)
    || grant.grant.grantId !== e.grantId || !grant.grant.actions.includes(e.action)
    || (e.action === 'skill.install' && ((grant.grant.items && !grant.grant.items.includes(e.item!))
      || (grant.grant.locations && !grant.grant.locations.includes(e.location!))))) return deny('grant');
  const sender = await ctx.db.get(row.sender);
  if (!sender || sender.status !== 'trusted' || sender.accountId !== account._id || sender.keyId !== e.senderKeyId
    || device.keyId !== e.targetKeyId || grant.grant.senderKeyId !== sender.keyId || grant.grant.targetKeyId !== device.keyId) return deny('removed');
  const startBy = Math.min(row.expiresAt, e.expiresAt, grant.expiresAt, lease.expiresAt, entitlement.recheckAt ?? Infinity);
  if (claimed) return { op: row.op, claimed: true, claimedAt: row.claimedAt!, resultBy: row.deadline, serverTime: now, startBy };
  if ((await ctx.db.query('requestOps').withIndex('by_target', q => q.eq('target', device._id).eq('state', 'claimed')).take(REQUEST_LIMITS.maxClaimedPerTarget)).length >= REQUEST_LIMITS.maxClaimedPerTarget) {
    return fail('LIMIT_REACHED', 'This machine is still applying other requests. Finish those first.');
  }
  await rateLimit(ctx, `request.claim:${device._id}`, REQUEST_LIMITS.claimsPerMinute, MINUTE);
  const resultBy = now + REQUEST_LIMITS.resultWindowMs;
  await ctx.db.patch(row._id, { state: 'claimed', claimedAt: now, receivedAt: row.receivedAt ?? now, deadline: resultBy, purgeAt: resultBy + REQUEST_LIMITS.keepMs, changedAt: now });
  await meter(ctx, 'request.claimed');
  return { op: row.op, claimed: true, claimedAt: now, resultBy, serverTime: now, startBy };
}

export const claim = mutation({ args: claimArgs, handler: (ctx, args) => checkClaim(ctx, args, false) });
/** Force an online transaction after durable recording. This cannot claim a waiting request or extend a claim. */
export const authorize = mutation({ args: claimArgs, handler: (ctx, args) => checkClaim(ctx, args, true) });

type CompleteAnswer = { op: string; accepted: true; state: 'completed'; outcome: Doc<'requestOps'>['outcome'] } | { op: string; accepted: false; state: Doc<'requestOps'>['state']; reason: Doc<'requestOps'>['reason'] };
/**
 * The target's signed answer to exactly one request (`result`), with its details sealed to the sender. A claimed request takes
 * any outcome of its action; a request not claimed only `skipped` or `declined` (nothing was changed). The same signed result sent
 * again (after a lost answer, or after a restart) is accepted again without changing anything; a different one is refused. An
 * answer to a request that ended meanwhile isn't stored (`accepted: false`): the target keeps its receipt locally.
 */
export const complete = mutation({
  args: { op: v.string(), result: resultValidator, signature: v.string(), sealed: sealedValidator },
  handler: async (ctx, args): Promise<CompleteAnswer> => {
    const { row, device, account } = await participant(ctx, args.op);
    if (!row || row.target !== device._id) return fail('NOT_FOUND', GONE);
    if (row.state === 'completed') {
      if (row.result?.signature === args.signature) return { op: row.op, accepted: true, state: 'completed', outcome: row.outcome };
      return fail('CONFLICT', 'This request was already answered differently.');
    }
    const r = args.result as ResultStatement, problem = resultProblem(r);
    if (problem) fail('INVALID_INPUT', problem);
    if (r.accountId !== account._id || r.libraryEpoch !== row.envelope.libraryEpoch || r.op !== row.op || r.request !== requestDigest(row.envelope as RequestEnvelope) || r.sender !== row.sender || r.target !== device._id || r.action !== row.action) {
      fail('INVALID_INPUT', 'That result doesn’t answer this request.');
    }
    const now = Date.now(), claimed = row.state === 'claimed';
    if (!claimed && row.state !== 'sent' && row.state !== 'received') return { op: row.op, accepted: false, state: row.state, reason: row.reason };
    if (!outcomeAllowed(r.action, r.outcome, claimed)) fail('CONFLICT', claimed ? 'That outcome doesn’t exist for this request.' : 'Claim a request before reporting it applied.');
    if (row.deadline <= now) {
      const reason = claimed ? 'unanswered' : 'expired';
      await endRequest(ctx, row, reason, now);
      return { op: row.op, accepted: false, state: 'expired', reason };
    }
    const earliest = (claimed ? row.claimedAt! : row.createdAt) - REQUEST_LIMITS.skewMs;
    if (r.completedAt < earliest || r.completedAt > now + REQUEST_LIMITS.skewMs) fail('INVALID_INPUT', 'The result’s time is out of range.');
    if (sealedProblem(args.sealed, REQUEST_LIMITS.resultChars) || sealedDigest('result', args.sealed) !== r.payload) fail('INVALID_INPUT', 'The result’s sealed details are malformed.');
    if (!verifyRequestStatement(device.signingKey, 'request.result', r, args.signature)) fail('INVALID_SIGNATURE', 'The result is not signed by this machine.');
    await policy(ctx, account, 'request.run', row.createdAt);
    await rateLimit(ctx, `request.answer:${device._id}`, REQUEST_LIMITS.answersPerMinute, MINUTE);
    await ctx.db.patch(row._id, {
      state: 'completed', outcome: r.outcome, reason: null, result: { statement: r, signature: args.signature, sealed: args.sealed },
      completedAt: now, changedAt: now, deadline: now, purgeAt: now + REQUEST_LIMITS.keepMs,
    });
    await meter(ctx, `request.${r.outcome}`);
    return { op: row.op, accepted: true, state: 'completed', outcome: r.outcome };
  },
});

/**
 * Requests this machine claimed and hasn't answered yet, on any lease: after a restart or a lost answer the target looks here,
 * resubmits the signed result it kept, or decides from its own journal (never by applying anything again).
 */
export const claimed = query({
  args: {},
  handler: async ctx => {
    const { device } = await deviceAccess(ctx, 'trusted');
    const rows = await ctx.db.query('requestOps').withIndex('by_target', q => q.eq('target', device._id).eq('state', 'claimed')).take(REQUEST_LIMITS.maxClaimedPerTarget + 10);
    return { ops: rows.map(row => ({ op: row.op, batch: row.batch, envelope: row.envelope, signature: row.signature, sealed: row.sealed, claimedAt: row.claimedAt!, resultBy: row.deadline })) };
  },
});

/** One request's state, for either participant (the sender's view includes its signed result). */
export const status = query({
  args: { op: v.string() },
  handler: async (ctx, args) => {
    const { row, device } = await participant(ctx, args.op);
    if (!row || (row.sender !== device._id && row.target !== device._id)) return fail('NOT_FOUND', GONE);
    return { op: row.op, role: row.sender === device._id ? 'sender' as const : 'target' as const, state: row.state, reason: row.reason, outcome: row.outcome, changedAt: row.changedAt, result: row.result };
  },
});
