/** One live access decision per authenticated connection. Nothing here signs out or changes local files. */
import { z } from 'zod';
import { cloudErrorCode, cloudErrorMessage, type CloudTransport } from './transport';

/** convex/access.ts `standing`, as sent. */
const timestamp = z.number().int().nonnegative().nullable();
const usage = z.object({ devices: z.number().int().nonnegative(), storageBytes: z.number().int().nonnegative() });
const standing = z.object({
  state: z.enum(['none', 'development', 'active', 'past_due', 'suspended', 'grace', 'expired']),
  reason: z.string().max(100), paid: z.boolean(), paidThrough: timestamp, graceEndsAt: timestamp, deletesAt: timestamp,
  recheckAt: timestamp.optional(), accessSince: timestamp, uploadsSince: timestamp.optional(),
  can: z.object({
    publish: z.boolean(), report: z.boolean(), request: z.boolean(), enroll: z.boolean(),
    read: z.boolean(), export: z.boolean(), revoke: z.boolean(), delete: z.boolean(),
  }),
  allowance: usage, usage, paused: z.array(z.string().max(60)).max(16), closing: z.boolean(),
});
export type CloudAccess = z.infer<typeof standing>;
export type SyncEntitlement = 'active' | 'readOnly' | 'paused' | 'closed' | 'unknown';
export type AccessView =
  | { status: 'offline' }
  | { status: 'ok'; access: CloudAccess; notice: AccessNotice | null; checkedAt: number }
  | { status: 'error'; message: string; checkedAt: number };
export type AccessNotice = { tone: 'ok' | 'warn' | 'off'; title: string; detail: string; billing: boolean };

/** Codes that mean "not now, whatever you retry": wait until access changes. */
export const WAITS_FOR_ACCESS = new Set(['PAYMENT_REQUIRED', 'PAUSED', 'EXPIRED', 'LIMIT_REACHED']);
export const waitsForAccess = (error: unknown) => WAITS_FOR_ACCESS.has(cloudErrorCode(error) ?? '');
export const ACCESS_CACHE_MS = 30_000;

/** Account access, including subscription management on services that offer it. */
export const billingUrl = (accountUrl: string) => new URL('/billing', accountUrl).href;

const day = (ms: number) => new Date(ms).toLocaleDateString([], { dateStyle: 'medium' });
const gb = (bytes: number) => bytes < 1024 ** 3 ? `${Math.ceil(bytes / 1024 ** 2)} MB` : `${Math.round(bytes / 1024 ** 3 * 10) / 10} GB`;
const PAUSED: Record<string, string> = { uploads: 'publishing and sharing', commands: 'remote requests', enrollment: 'adding machines', checkout: 'new subscriptions' };

type AccessStatus = Pick<CloudAccess, 'state' | 'reason' | 'paid'>;
/** The server's paid flag also represents a grant from the operator. Only these grants have no renewal deadline. */
function operatorGrant(access: AccessStatus) {
  return access.state === 'active' && access.paid && (access.reason === 'self-managed' || access.reason === 'pilot');
}

/** Shared account and desktop wording. Only known subscription responses should lead to payment controls. */
export function nonSubscriptionNotice(access: AccessStatus): AccessNotice | null {
  if (operatorGrant(access)) return access.reason === 'self-managed'
    ? { tone: 'ok', title: 'Self-managed access', detail: 'Your operator has enabled this account. Kiln charges no fee for self-managed access.', billing: false }
    : { tone: 'ok', title: 'Pilot access', detail: 'Your account is included in this private preview at no charge. Remote requests and email delivery are disabled.', billing: false };
  if (access.state === 'development') return { tone: 'ok', title: 'Development access', detail: 'This test deployment gives every account access at no charge.', billing: false };
  if (access.state === 'none') {
    if (access.reason === 'self-managed-denied') return { tone: 'off', title: 'Self-managed access required', detail: 'Ask the operator of this service to add your account to the access list.', billing: false };
    if (access.reason === 'pilot-denied') return { tone: 'off', title: 'Pilot access required', detail: 'This preview is limited to invited accounts. Check which account you used or contact the operator.', billing: false };
    if (access.reason === 'access-not-configured') return { tone: 'off', title: 'Access isn’t configured', detail: 'The operator needs to configure access on this service.', billing: false };
    if (['no-subscription', 'payment-pending', 'payment-failed', 'paused', 'paid'].includes(access.reason)) return null;
  } else if (access.state === 'active') {
    if (['paid', 'ending', 'renewal-processing', 'payment-retrying', 'no-subscription'].includes(access.reason)) return null;
  } else if (['past_due', 'suspended', 'grace', 'expired'].includes(access.state)) return null;
  return { tone: 'off', title: 'Access unavailable', detail: 'Check your account or contact the operator of this service.', billing: false };
}

/** What the Machines view says about access, or null when there is nothing to say (paid, nothing paused, room left). */
export function accessNotice(access: CloudAccess): AccessNotice | null {
  if (access.closing) return { tone: 'off', title: 'Kiln Cloud data is being deleted', detail: 'Check the account site for details. This machine’s library and skills are not affected.', billing: false };
  const local = 'This machine’s library and skills keep working.';
  const accessOnly = nonSubscriptionNotice(access);
  if (accessOnly?.tone === 'off') return { ...accessOnly, detail: `${accessOnly.detail} ${local}` };
  switch (access.state) {
    case 'none':
      if (access.reason === 'payment-pending') return { tone: 'warn', title: 'Payment not confirmed', detail: `Kiln Cloud needs a confirmed first payment. Check your subscription on the account site. ${local}`, billing: true };
      return { tone: 'off', title: 'No Kiln Cloud subscription', detail: `Subscribe on the account site to publish, share and add machines. ${local}`, billing: true };
    case 'past_due': return { tone: 'warn', title: 'Payment failed', detail: `Stripe will try again. Update your payment method to keep full access.${access.recheckAt ? ` Without payment, Kiln Cloud turns read-only on ${day(access.recheckAt)}.` : ''}`, billing: true };
    case 'suspended': return { tone: 'warn', title: 'Kiln Cloud is read-only', detail: `${access.reason === 'renewal-unconfirmed' ? 'Your renewal isn’t confirmed yet.' : access.reason === 'payment-overdue' ? 'Your payment is overdue.' : access.reason === 'dispute' ? 'A payment is disputed.' : access.reason === 'refund' ? 'The current period was refunded.' : 'Your subscription needs attention.'} You can still download and export. ${local}`, billing: true };
    case 'grace': return { tone: 'warn', title: 'Subscription ended', detail: `Kiln Cloud is read-only${access.deletesAt ? ` until ${day(access.deletesAt)}, then hosted content is deleted` : ''}. Export what you need or subscribe again. ${local}`, billing: true };
    case 'expired': return { tone: 'off', title: 'Kiln Cloud export window closed', detail: `Hosted content can be deleted. Subscribe again to use Kiln Cloud. ${local}`, billing: true };
    default: break;
  }
  if (access.state === 'active' && access.reason === 'ending' && access.deletesAt) return { tone: 'ok', title: 'Subscription ends soon', detail: `Paid through ${access.paidThrough ? day(access.paidThrough) : 'the end of the period'}. It won’t renew. Export before ${day(access.deletesAt)} to keep a copy.`, billing: true };
  const paused = access.paused.filter(name => name !== 'checkout' && !(name === 'commands' && access.reason === 'pilot')).map(name => PAUSED[name] ?? name);
  if (paused.length) return { tone: 'warn', title: 'Paused for a while', detail: `Kiln Cloud has paused ${paused.join(' and ')}. Try again later.`, billing: false };
  const { storageBytes } = access.usage, room = access.allowance.storageBytes;
  if (access.state !== 'development' && room > 0 && storageBytes >= room * 0.9) return { tone: 'warn', title: storageBytes >= room ? 'Kiln Cloud storage is full' : 'Kiln Cloud storage is almost full', detail: `${gb(storageBytes)} of ${gb(room)} used. Revoke unused share links to make room. Withdrawn releases still count.`, billing: false };
  if (access.state !== 'development' && access.usage.devices >= access.allowance.devices) return { tone: 'ok', title: 'All machine places used', detail: `${access.usage.devices} of ${access.allowance.devices}. Remove one on the account site before adding another.`, billing: false };
  return access.state === 'development' ? null : accessOnly;
}

type Owner = { transport: CloudTransport; session: number; accountId?: string; deviceId?: string; convexUrl?: string };
const same = (a: Owner | null, b: Owner | null) => a === b || Boolean(a && b && a.transport === b.transport
  && a.session === b.session && a.accountId === b.accountId && a.deviceId === b.deviceId && a.convexUrl === b.convexUrl);
const deadline = (a: CloudAccess) => a.recheckAt ?? (a.state === 'grace' ? a.graceEndsAt : a.paid ? a.paidThrough : null);
const offline = { status: 'offline' } as const;
const unavailable = 'Kiln Cloud access couldn’t be confirmed. Your local library keeps working.';

/** A late result belongs only to its original binding. A live update also supersedes an older in-flight query. */
export class AccessReader {
  private bound: Owner | null = null;
  private cached: AccessView = offline;
  private pending: Promise<AccessView> | null = null;
  private stop?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private online = true;
  private watching = false;
  private live = false;
  private version = 0;
  private failures = 0;

  constructor(private readonly owner: () => Owner | null, private readonly now: () => number = Date.now,
    private readonly changed?: (resume: boolean) => void) {}

  /** Called with the service's connection and authentication state. Repeated notices never restart a live watch. */
  connect(online: boolean) {
    this.online = online;
    const owner = this.bind();
    if (!owner || this.watching) return;
    this.watching = true;
    // A watch may fail to start or never deliver an initial result. Keep the fallback independent of the Machines window.
    this.timer = setTimeout(() => { if (this.current(owner)) void this.read(true); }, 10_000);
    this.timer.unref?.();
    const update = (value: unknown, error?: unknown) => this.accept(owner, value, error, true);
    try {
      this.stop = owner.transport.watch('access:status', {}, value => update(value), error => update(null, error));
    } catch (error) { update(null, error); }
  }

  close() { this.connect(false); }

  private bind() {
    const current = this.online ? this.owner() : null;
    if (!same(this.bound, current)) {
      this.bound = current ? { ...current } : null;
      this.version++;
      this.stop?.(); this.stop = undefined; clearTimeout(this.timer);
      this.watching = false; this.live = false; this.cached = offline; this.pending = null; this.failures = 0;
    }
    return this.bound;
  }
  private current(owner: Owner) { return owner === this.bound && this.online && same(owner, this.owner()); }

  /** Synchronous because a publication must check again before each step, including after awaiting a worker call. */
  currentAccess(): CloudAccess | null {
    if (!this.bound || !this.current(this.bound) || this.cached.status !== 'ok') return null;
    const { access, checkedAt } = this.cached;
    if (!this.live && this.now() - checkedAt >= ACCESS_CACHE_MS) return null;
    const until = deadline(access);
    return until !== null && this.now() >= until ? null : access;
  }

  entitlement(): SyncEntitlement {
    const access = this.currentAccess();
    if (!access) return 'unknown';
    if (access.closing || !access.can.read || !access.can.export || ['none', 'expired'].includes(access.state)) return 'closed';
    if (!access.paid || !access.can.publish || !['active', 'past_due', 'development'].includes(access.state)) return 'readOnly';
    return access.paused.includes('uploads') ? 'paused' : 'active';
  }

  canReport(kind: 'presence' | 'inventory') {
    const access = this.currentAccess();
    return Boolean(access && access.paid && ['active', 'past_due', 'development'].includes(access.state)
      && access.can.report && !access.closing && (kind !== 'inventory' || !access.paused.includes('uploads')));
  }

  private retryDelay() { return Math.min(300_000, ACCESS_CACHE_MS * 2 ** Math.min(4, Math.max(0, this.failures - 1))); }

  private accept(owner: Owner, raw: unknown, error?: unknown, fromWatch = false): AccessView {
    if (!this.current(owner)) return offline;
    const parsed = standing.safeParse(raw), checkedAt = this.now();
    const access = parsed.success ? parsed.data : null;
    const until = access && deadline(access);
    const needsEnd = access && !operatorGrant(access) && ['active', 'past_due', 'grace'].includes(access.state);
    const valid = access && (until === null ? !needsEnd : until > checkedAt);
    const previous = this.cached, before = this.entitlement();
    if (fromWatch) this.live = Boolean(valid);
    this.version++;
    this.cached = valid
      ? { status: 'ok', access, checkedAt, notice: accessNotice(access) }
      : { status: 'error', message: error ? cloudErrorMessage(error) : unavailable, checkedAt };
    this.failures = valid ? 0 : this.failures + 1;
    if (this.watching) {
      clearTimeout(this.timer);
      const delay = !valid ? this.retryDelay()
        : !this.live ? Math.min(ACCESS_CACHE_MS, (until ?? Infinity) - checkedAt)
        : until === null ? null : until - checkedAt;
      // Cap long timeouts below Node's 32-bit limit. A stale server answer backs off even with a fast desktop clock.
      if (delay !== null) {
        this.timer = setTimeout(() => {
          if (!this.current(owner)) return;
          if (this.cached.status === 'ok' && !this.currentAccess()) this.changed?.(false);
          void this.read(true);
        }, Math.min(delay, 2_000_000_000));
        this.timer.unref?.();
      }
      const after = this.entitlement();
      if (before !== after || previous.status !== this.cached.status ||
          (previous.status === 'ok' && this.cached.status === 'ok' && JSON.stringify(previous.access) !== JSON.stringify(this.cached.access))) {
        const resumedReporting = previous.status === 'ok' && !previous.access.can.report && this.cached.status === 'ok' && this.cached.access.can.report;
        this.changed?.(before !== after || resumedReporting);
      }
    }
    return this.cached;
  }

  /** Coalesce forced reads too. Use distinct arguments so Convex cannot return a live query cached before expiry. */
  async read(force = false): Promise<AccessView> {
    const owner = this.bind();
    if (!owner) return offline;
    const cached = this.cached;
    const lifetime = this.watching && cached.status === 'error' ? this.retryDelay() : ACCESS_CACHE_MS;
    if (!force && cached.status !== 'offline' && this.now() - cached.checkedAt < lifetime
        && (cached.status === 'error' || this.currentAccess())) return cached;
    if (this.pending) return this.pending;
    const version = this.version;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finish = (raw: unknown, error?: unknown) => !this.current(owner) ? offline
      : version !== this.version ? this.cached : this.accept(owner, raw, error);
    const pending = Promise.race([
      new Promise(resolve => resolve(owner.transport.query('access:status', { check: this.now() }))),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('timeout')), 10_000); timeout.unref?.(); }),
    ]).then(value => finish(value), error => finish(null, error));
    this.pending = pending;
    try { return await pending; }
    finally { clearTimeout(timeout); if (this.pending === pending) this.pending = null; }
  }
}
