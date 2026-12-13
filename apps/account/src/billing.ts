/**
 * The account site's access logic without React or a browser (tests/cloud-access-ui.test.ts). The server decides
 * everything (convex/billing.ts `status`); this file only words it. A return from Stripe is a hint to ask the server again, never
 * proof of payment.
 */
import { nonSubscriptionNotice } from '../../../packages/cloud/access';

/** What `billing:status` answers (convex/billing.ts). No Stripe ID, URL or amount is part of it. */
export type BillingStatus = {
  /** `checkout`: new subscriptions can start here; `manage`: an existing one can be managed (portal, Check again). */
  billing: { mode: 'test' | 'live'; checkout: boolean; manage?: boolean; development: boolean };
  state: 'none' | 'development' | 'active' | 'past_due' | 'suspended' | 'grace' | 'expired';
  reason: string;
  paid: boolean;
  paidThrough: number | null;
  recheckAt?: number | null;
  graceEndsAt: number | null;
  renews: boolean;
  checkout: { state: 'open' | 'processing' | 'failed'; at: number } | null;
  canSubscribe: boolean;
  canManage: boolean;
  allowance: { devices: number; storageBytes: number };
  syncedAt: number | null;
  /** When hosted content can be deleted, if known (the end of the export window). */
  deletesAt?: number | null;
  /** What the person's machines use; null before the first machine. */
  usage?: { devices: number; storageBytes: number } | null;
  /** Their hosted data is being deleted. */
  closing?: boolean;
};
export type CheckoutResult = { kind: 'redirect'; url: string } | { kind: 'manage' } | { kind: 'processing' } | { kind: 'busy' };

/** On managed services the provider returns to `/billing` with exactly one of these markers. */
export type StripeReturn = 'checkout-done' | 'checkout-cancelled' | 'portal-done';
export const BILLING_PATH = '/billing';
export function returnFromSearch(search: string): StripeReturn | null {
  const params = new URLSearchParams(search);
  if (params.get('checkout') === 'done') return 'checkout-done';
  if (params.get('checkout') === 'cancelled') return 'checkout-cancelled';
  if (params.get('portal') === 'done') return 'portal-done';
  return null;
}

/**
 * Only Stripe's own hosted pages are followed (Checkout and the customer portal on `*.stripe.com`, over HTTPS). A deployment that
 * gives Stripe a custom domain must allow it here too.
 */
export function stripeHosted(url: unknown): url is string {
  if (typeof url !== 'string' || url.length > 4096) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port && (parsed.hostname === 'stripe.com' || parsed.hostname.endsWith('.stripe.com'));
  } catch { return false; }
}

const day = (ms: number) => new Date(ms).toLocaleDateString([], { dateStyle: 'medium' });
export const gigabytes = (bytes: number) => bytes < 1024 ** 3 ? `${Math.ceil(bytes / 1024 ** 2)} MB` : `${Math.round(bytes / 1024 ** 3 * 10) / 10} GB`;

export type BillingSummary = { title: string; detail: string; tone: 'ok' | 'warn' | 'off' };
export const hasSubscriptionService = (status: BillingStatus) => !status.billing.development && !nonSubscriptionNotice(status);

/** The status in words. Local libraries, Git and GitHub never depend on any of it, and the page says so where it matters. */
export function describeBilling(status: BillingStatus): BillingSummary {
  const access = nonSubscriptionNotice(status);
  if (access) return access;
  const through = status.paidThrough ? day(status.paidThrough) : null, grace = status.graceEndsAt ? day(status.graceEndsAt) : null;
  switch (status.state) {
    case 'active':
      if (status.reason === 'renewal-processing') return { tone: 'warn', title: 'Renewal processing', detail: 'Your renewal payment is still clearing. Kiln Cloud keeps working meanwhile; this page updates when Stripe confirms it.' };
      return status.renews
        ? { tone: 'ok', title: 'Subscribed', detail: through ? `Renews on ${through}.` : 'Your subscription is active.' }
        : { tone: 'ok', title: 'Subscribed until it ends', detail: `${through ? `Paid through ${through}. ` : ''}It won’t renew, and Kiln Cloud turns read-only then${status.deletesAt ? `; hosted content can be deleted after ${day(status.deletesAt)}` : ''}.` };
    case 'past_due': return { tone: 'warn', title: 'Payment failed', detail: 'Stripe couldn’t take the last payment and will try again. Update your payment method in Manage subscription to keep full access.' };
    case 'suspended': return { tone: 'warn', title: 'On hold', detail: `${SUSPENDED[status.reason] ?? SUSPENDED['unknown-status']} Kiln Cloud is read-only meanwhile: you can still download, export and remove machines.` };
    case 'grace': return { tone: 'warn', title: 'Subscription ended', detail: `Kiln Cloud is read-only${grace ? ` until ${grace}` : ''}: export what you need. After that, hosted content is deleted. Subscribe again to keep it.` };
    case 'expired': return { tone: 'off', title: 'Subscription ended', detail: 'The export window has closed. Subscribe again to use Kiln Cloud; your local library was never affected.' };
    default:
      if (status.reason === 'payment-pending') return { tone: 'warn', title: 'Payment processing', detail: 'Stripe is still confirming your first payment. Kiln Cloud starts when it does; this page updates by itself.' };
      if (status.reason === 'payment-failed') return status.canManage && !status.canSubscribe
        ? { tone: 'warn', title: 'Payment didn’t go through', detail: 'Your first payment failed. Update your payment method in Manage subscription; Kiln Cloud starts once it’s paid.' }
        : { tone: 'off', title: 'Payment didn’t go through', detail: 'Your first payment failed, so no subscription started. You can try again.' };
      if (status.reason === 'paused') return { tone: 'warn', title: 'Subscription paused', detail: 'Your subscription is paused before its first payment. Resume it in Manage subscription to start Kiln Cloud.' };
      return { tone: 'off', title: 'No subscription', detail: 'Kiln Cloud syncs and shares your library between machines. Your local library, Git and GitHub stay free and keep working without it.' };
  }
}
const SUSPENDED: Record<string, string> = {
  'renewal-unconfirmed': 'Stripe hasn’t confirmed your renewal yet. This usually clears by itself; Check again asks Stripe now.',
  'payment-overdue': 'Your payment is overdue and Stripe’s retries didn’t succeed. Update your payment method in Manage subscription.',
  dispute: 'A payment for your subscription is disputed.',
  refund: 'The payment for your current period was refunded.',
  paused: 'Your subscription is paused.',
  'unknown-status': 'Your subscription needs attention.',
};

/** A line about the latest checkout started here, when it's still settling or failed. */
export function checkoutNote(status: BillingStatus): string | null {
  if (!hasSubscriptionService(status) || status.paid || !status.checkout) return null;
  if (status.checkout.state === 'processing') return 'Your payment is still clearing with your bank. Access starts when Stripe confirms it.';
  if (status.checkout.state === 'failed') return 'Your last payment didn’t go through. Nothing was activated; you can try again.';
  return null;
}

/** What to say after coming back from Stripe, until the server's status shows the outcome. */
export function returnNote(back: StripeReturn | null, status: BillingStatus | undefined): string | null {
  if (!back || !status || !hasSubscriptionService(status)) return null;
  if (back === 'checkout-cancelled') return 'You left checkout without subscribing.';
  if (back === 'portal-done') return null;
  if (status?.paid) return null;
  return 'Thanks. Kiln Cloud starts as soon as Stripe confirms your payment; this page updates by itself.';
}

/** The answer to Subscribe when it doesn't lead to Stripe. */
export function checkoutRefusal(result: Exclude<CheckoutResult, { kind: 'redirect' }>): string {
  if (result.kind === 'manage') return 'You already have a subscription. Use Manage subscription to change or cancel it.';
  if (result.kind === 'processing') return 'Your first payment is still processing. Wait for it before starting another.';
  return 'A checkout is already starting in another tab. Try again in a moment.';
}
