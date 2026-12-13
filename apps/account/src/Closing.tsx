import { useState, type FormEvent } from 'react';
import { useQuery } from 'convex/react';
import { makeFunctionReference } from 'convex/server';
import { BillingCard } from './BillingCard';
import { errorMessage } from './model';

/**
 * Leaving Kiln Cloud on the account site (docs/KILN_CLOUD_SUPPORT.md): deleting every hosted thing of the
 * signed-in person now, after they type DELETE and verify it's them again (convex/lifecycle.ts `deleteAccount`), and what the
 * enrollment page says when billing or the operator doesn't allow adding a machine. Nothing here touches a local library.
 */
type Sensitive = <T>(name: string, args: Record<string, unknown>) => Promise<T>;
export type Deletion = { state: 'running' | 'done'; reason: 'requested' | 'expired' | 'fresh-start'; startedAt: number; finishedAt: number | null; billing: 'none' | 'pending' | 'canceled' | 'failed' } | null;
export type LifecycleStatus = { confirmation: string; deletion: Deletion };
/** `enrollment:forApproval`'s `access` (convex/enrollment.ts): may this person add a machine now, and why not. */
export type EnrollAccess = { ok: true; recovery: boolean } | { ok: false; code: string; message: string };

const statusRef = makeFunctionReference<'query', Record<string, never>, LifecycleStatus>('lifecycle:status');
const when = (ms: number) => new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/** What deleting removes and what it leaves, in the order people ask. */
export const DELETION_FACTS = [
  'Every machine is signed out of Kiln Cloud at once and can’t connect again.',
  'Published skills, share links, machine reports, synced settings, remote requests, your recovery key’s sealed copy and the account’s history are deleted. Copies already downloaded stay with their recipients.',
  'If you have a paid subscription, it is cancelled now, without a final invoice, once Stripe confirms it. Kiln doesn’t refund the current period automatically.',
  'Your local library, its files, Git and GitHub are not touched. You can delete your sign-in separately from the account menu.',
  'For paid services, Stripe keeps its payment records and Kiln Cloud keeps a minimal billing record. The deletion receipt expires after 90 days.',
] as const;

/** The card, with its data and action. */
export function DeleteCard({ sensitive }: { sensitive: Sensitive }) {
  const status = useQuery(statusRef, {});
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  if (status === undefined) return null;
  const remove = async (typed: string) => {
    setBusy(true); setError('');
    try { await sensitive('lifecycle:deleteAccount', { confirm: typed }); } catch (failure) { setError(errorMessage(failure)); } finally { setBusy(false); }
  };
  return <DeleteView status={status} busy={busy} error={error} onDelete={typed => void remove(typed)} />;
}

/** The card without data or effects (tests render it directly). */
export function DeleteView({ status, busy = false, error, onDelete }: { status: LifecycleStatus; busy?: boolean; error?: string; onDelete?: (typed: string) => void }) {
  const [open, setOpen] = useState(false), [typed, setTyped] = useState('');
  const deletion = status.deletion;
  const cancellation = deletion?.billing === 'failed' && <p role="alert" className="notice">Stripe couldn’t confirm the cancellation. You may still be charged. Check Manage subscription or contact support.</p>;
  if (deletion?.state === 'running') return <section className="card" aria-labelledby="delete-title">
    <h2 id="delete-title">Deleting your Kiln Cloud data</h2>
    <p>{deletion.reason === 'expired' ? 'Your export window closed, so Kiln Cloud is deleting the hosted content it kept for you.' : `You asked to delete everything ${when(deletion.startedAt)}.`} Your machines can no longer connect; the rest is removed in the background, usually within minutes.</p>
    {deletion.billing === 'pending' && <p className="muted small">Cancelling your subscription with Stripe…</p>}
    {cancellation}
  </section>;
  const submit = (event: FormEvent) => { event.preventDefault(); if (typed.trim() === status.confirmation) onDelete?.(typed.trim()); };
  return <section className="card" aria-labelledby="delete-title">
    <h2 id="delete-title">Delete Kiln Cloud data</h2>
    {deletion?.state === 'done' && <p className="muted small">Your hosted data was deleted {deletion.finishedAt ? when(deletion.finishedAt) : ''}. Adding a machine starts a new, empty account.</p>}
    {cancellation}
    {!open ? <>
      <p className="muted">Removes everything Kiln Cloud holds for you, now. It can’t be undone.</p>
      <div className="actions"><button className="button danger" onClick={() => setOpen(true)}>Delete my Kiln Cloud data…</button></div>
    </> : <form onSubmit={submit} className="approve">
      <ul className="facts">{DELETION_FACTS.map(fact => <li key={fact}>{fact}</li>)}</ul>
      <p className="muted small">While you have export access, use a trusted machine to save the skills you want to keep before deleting. Deleted data may remain in backups until they expire.</p>
      <label htmlFor="delete-confirm">Type <code>{status.confirmation}</code> to confirm</label>
      <input id="delete-confirm" value={typed} onChange={e => setTyped(e.target.value)} autoComplete="off" spellCheck={false} maxLength={20} />
      <p className="muted small">You’ll be asked to verify it’s you again.</p>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions">
        <button type="button" className="button" disabled={busy} onClick={() => { setOpen(false); setTyped(''); }}>Keep my data</button>
        <button type="submit" className="button danger" disabled={busy || typed.trim() !== status.confirmation}>{busy ? 'Deleting…' : 'Delete everything'}</button>
      </div>
    </form>}
  </section>;
}

/**
 * On the enrollment page: why this machine can't be added now, with the subscription card when paying is the answer (so a new
 * customer can subscribe before their first machine), or what a read-only account's one recovery machine is for.
 */
export function EnrollAccessNotice({ access, sensitive }: { access: EnrollAccess | undefined; sensitive: Sensitive }) {
  if (!access) return null;
  if (access.ok) return access.recovery
    ? <p className="notice">Kiln Cloud is read-only for this account. You can add this one machine to recover your library and export it.</p>
    : null;
  if (access.code === 'PAYMENT_REQUIRED') return <>
    <p className="notice">{access.message}</p>
    <BillingCard sensitive={sensitive} />
  </>;
  return <p className="notice">{access.message}</p>;
}
