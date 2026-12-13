import { useEffect, useRef, useState } from 'react';
import { useAction, useQuery } from 'convex/react';
import { makeFunctionReference } from 'convex/server';
import { BILLING_PATH, checkoutNote, checkoutRefusal, describeBilling, gigabytes, hasSubscriptionService, returnFromSearch, returnNote, stripeHosted, type BillingStatus, type CheckoutResult, type StripeReturn } from './billing';
import { errorMessage } from './model';

/**
 * The access card on the account page and at /billing, where managed services return from checkout. Works
 * for any signed-in person, before they add a machine. Everything shown comes from `billing:status`; coming back from Stripe only
 * asks the server to check with Stripe now. Stripe's pages are opened only from an address the server just made for this person,
 * and only if it is Stripe's own.
 */
const statusRef = makeFunctionReference<'query', Record<string, never>, BillingStatus>('billing:status');
const checkoutRef = makeFunctionReference<'action', Record<string, never>, CheckoutResult>('billingStripe:checkout');
const refreshRef = makeFunctionReference<'action', Record<string, never>, { ok: true }>('billingStripe:refresh');
type Sensitive = <T>(name: string, args: Record<string, unknown>) => Promise<T>;
type Busy = '' | 'checkout' | 'portal' | 'refresh';

/** Reads and forgets Stripe's return marker once, so reloading or sharing the address doesn't repeat it. */
function useStripeReturn() {
  const [back] = useState<StripeReturn | null>(() => {
    const found = returnFromSearch(location.search);
    if (found) history.replaceState(history.state, '', `${BILLING_PATH}${location.hash}`);
    return found;
  });
  return back;
}

export function BillingCard({ sensitive }: { sensitive: Sensitive }) {
  const status = useQuery(statusRef, {});
  if (status === undefined) return <section className="card"><h2>Account access</h2><p className="muted">Loading…</p></section>;
  if (!hasSubscriptionService(status)) return <BillingView status={status} />;
  return <SubscriptionCard status={status} sensitive={sensitive} />;
}

/** Self-managed and pilot services have no payment actions, even if someone follows an old checkout link. */
function SubscriptionCard({ status, sensitive }: { status: BillingStatus; sensitive: Sensitive }) {
  const startCheckout = useAction(checkoutRef), refresh = useAction(refreshRef);
  const back = useStripeReturn();
  const [busy, setBusy] = useState<Busy>(''), [notice, setNotice] = useState(''), [error, setError] = useState('');
  const asked = useRef(false);

  const run = async (kind: Exclude<Busy, ''>, work: () => Promise<void>) => {
    setBusy(kind); setNotice(''); setError('');
    try { await work(); } catch (failure) { setError(errorMessage(failure)); setBusy(''); }
  };
  const check = () => run('refresh', async () => { await refresh({}); setBusy(''); });
  // Back from Checkout or the portal: ask the server to check with Stripe once. Webhooks update the page too.
  useEffect(() => {
    if (asked.current || !back || back === 'checkout-cancelled' || !status.billing.manage) return;
    asked.current = true;
    void refresh({}).catch(() => { /* the status below still updates from webhooks; Check again retries */ });
  }, [back, refresh, status.billing.manage]);

  const subscribe = () => run('checkout', async () => {
    const result = await startCheckout({});
    if (result.kind !== 'redirect') { setNotice(checkoutRefusal(result)); setBusy(''); return; }
    if (!stripeHosted(result.url)) throw new Error('Kiln Cloud answered with an unexpected checkout address.');
    location.assign(result.url);
  });
  const manage = () => run('portal', async () => {
    const { url } = await sensitive<{ url: string }>('billingStripe:portal', {});
    if (!stripeHosted(url)) throw new Error('Kiln Cloud answered with an unexpected billing address.');
    location.assign(url);
  });

  return <BillingView status={status} back={back} busy={busy} notice={notice} error={error} onSubscribe={() => void subscribe()} onManage={() => void manage()} onRefresh={() => void check()} />;
}

/** The card itself, without data or effects (tests render it directly). */
export function BillingView({ status, back, busy = '', notice, error, onSubscribe, onManage, onRefresh }: {
  status: BillingStatus; back?: StripeReturn | null; busy?: Busy; notice?: string; error?: string;
  onSubscribe?: () => void; onManage?: () => void; onRefresh?: () => void;
}) {
  const summary = describeBilling(status), managed = hasSubscriptionService(status);
  const open = managed && status.billing.checkout, subscribe = open && status.canSubscribe && !status.closing;
  const manage = managed && status.billing.manage !== false && status.canManage;
  const notes = managed ? [returnNote(back ?? null, status), checkoutNote(status), notice].filter(Boolean) as string[] : [];
  return <section className="card billing" aria-labelledby="billing-title">
    <h2 id="billing-title">{managed ? 'Subscription' : 'Account access'}{open && status.billing.mode === 'test' ? <span className="badge">Test mode</span> : null}</h2>
    <p className={`billing-state ${summary.tone}`}><b>{summary.title}.</b> {summary.detail}</p>
    {status.paid && <p className="muted small">Includes up to {status.allowance.devices} machines and {gigabytes(status.allowance.storageBytes)} of encrypted storage{status.usage ? `; you use ${status.usage.devices} and ${gigabytes(status.usage.storageBytes)}` : ''}.</p>}
    {status.closing && <p className="notice">Your Kiln Cloud data is being deleted.</p>}
    {status.paid && status.usage && status.usage.storageBytes >= status.allowance.storageBytes * 0.9 && <p className="notice">Storage is {status.usage.storageBytes >= status.allowance.storageBytes ? 'full' : 'almost full'}. Revoke unused share links to free space. Withdrawn releases still count.</p>}
    {managed && status.recheckAt && (status.state === 'past_due' || status.reason === 'renewal-processing') && <p className="notice">Without payment, Kiln Cloud turns read-only on {new Date(status.recheckAt).toLocaleString()}.</p>}
    {managed && status.deletesAt && (status.state === 'past_due' || status.state === 'suspended' || status.reason === 'renewal-processing') && <p className="notice">Export before {new Date(status.deletesAt).toLocaleString()}. Hosted content can be deleted after that.</p>}
    {notes.map(note => <p key={note} className="notice">{note}</p>)}
    {managed && !open && !status.closing && !manage && <p className="muted small">Subscriptions aren’t open on this Kiln Cloud deployment yet.</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {(subscribe || manage) && <div className="actions">
      {manage && <button className="button" disabled={Boolean(busy)} onClick={onRefresh}>{busy === 'refresh' ? 'Checking…' : 'Check again'}</button>}
      {manage && <button className="button" disabled={Boolean(busy)} onClick={onManage}>{busy === 'portal' ? 'Opening…' : 'Manage subscription'}</button>}
      {subscribe && <button className="button primary" disabled={Boolean(busy)} onClick={onSubscribe}>{busy === 'checkout' ? 'Opening checkout…' : 'Subscribe'}</button>}
    </div>}
    {manage && <p className="muted small">Payments, invoices and cancelling happen on Stripe’s pages. Cancelling keeps access until the end of the period you paid for. You may be asked to verify it’s you first.</p>}
  </section>;
}
