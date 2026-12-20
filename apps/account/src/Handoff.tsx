import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { useAuth, useClerk } from '@clerk/react';
import type { Approval } from './App';
import { EnrollAccessNotice } from './Closing';
import { enrollmentSearch, errorMessage, handoffDestination, type Handoff } from './model';

type Sensitive = <T>(name: string, args: Record<string, unknown>, current?: () => boolean) => Promise<T>;
type Attempt = { request: string; target: Handoff; sensitive: Sensitive };

export function CodeFallback() {
  return <p>To connect manually, choose <b>Use a code instead</b> in Kiln. That starts a new request.</p>;
}

export function InvalidLink() {
  return <section className="card">
    <h1>This link can’t connect Kiln</h1>
    <p>Open the sign-in link again from Kiln on this computer.</p>
    <CodeFallback />
  </section>;
}

/** The server binds each request to one method. A URL alone can neither select this method nor bypass its access checks. */
export function HandoffCard({ request, target, sensitive, details, email }: Attempt & { details: Approval | undefined; email: string | null }) {
  const expiresAt = details?.expiresAt;
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);

  if (details === undefined) return <section className="card"><p role="status">Checking access…</p></section>;
  if (!details || expired || !Number.isFinite(details.expiresAt) || details.expiresAt <= Date.now()) return <section className="card">
    <h1>This sign-in has expired or was already used</h1><p>Start again in Kiln.</p><CodeFallback />
  </section>;
  if (details.handoff !== true) return <InvalidLink />;
  const allowed = details.access?.ok === true && details.full === false && details.attemptsLeft > 0;
  return <section className="card">
    <h1>{allowed ? 'Connect to Kiln Cloud' : 'Can’t connect this account'}</h1>
    <p>Signed in as <b>{email ?? 'your Kiln Cloud account'}</b>.</p>
    {details.full ? <p className="notice">Your account is full. <a href="/">Remove a machine</a> before connecting another.</p>
      : <EnrollAccessNotice access={details.access} sensitive={sensitive} />}
    {allowed ? <ReturnToKiln request={request} target={target} sensitive={sensitive} expiresAt={details.expiresAt} /> : <>
      {(!details.access || details.attemptsLeft === 0) && <p role="alert">Kiln couldn’t verify access. Start again in Kiln or switch accounts.</p>}
      {details.access?.ok === false && details.access.code === 'PAYMENT_REQUIRED' && <p>For the hosted pilot, use the Google account on your invitation.</p>}
      <CodeFallback />
    </>}
  </section>;
}

/** One automatic attempt per history entry. Only a boolean survives reload, never the ticket, proof or callback details. */
function ReturnToKiln({ request, target, sensitive, expiresAt }: Attempt & { expiresAt: number }) {
  const clerk = useClerk();
  const { sessionId } = useAuth();
  const [notice, setNotice] = useState<string | null>(() => history.state?.kilnHandoffStarted ? 'This sign-in already started. Check Kiln before trying again.' : null);
  const sessionActive = useEffectEvent((id: string) => clerk.session?.id === id && clerk.session.status === 'active');
  const issue = useEffectEvent((current: () => boolean) => sensitive<unknown>('enrollment:handoff', { request }, current));
  const { port, state } = target;
  // Invalidate on the commit that removes this card (account switch, access loss, expiry), before passive effects run.
  const returning = useRef(false);
  useLayoutEffect(() => {
    returning.current = notice === null;
    return () => { returning.current = false; };
  }, [notice]);

  useEffect(() => {
    if (notice !== null || !sessionId) return;
    let active = true;
    const expected = `${location.origin}/enroll${enrollmentSearch({ request, handoff: { port, state } })}`;
    let stalled: ReturnType<typeof setTimeout> | undefined;
    const current = () => active && returning.current && window.top === window && location.href === expected && Date.now() < expiresAt && sessionActive(sessionId);
    const stop = () => { active = false; setNotice('This sign-in changed or expired. Open the link again from Kiln.'); };
    window.addEventListener('pagehide', stop);
    window.addEventListener('popstate', stop);
    window.addEventListener('hashchange', stop);

    // StrictMode cleans up its first setup before this runs. Never start or navigate for a superseded link or session.
    queueMicrotask(async () => {
      if (!active) return;
      if (!current()) return stop();
      try {
        history.replaceState({ ...history.state, kilnHandoffStarted: true }, '');
        const result = await issue(current);
        if (!active) return;
        if (!current()) return stop();
        const destination = handoffDestination({ port, state }, result);
        if (!destination) { setNotice('Kiln Cloud couldn’t confirm this sign-in. Try again.'); return; }
        window.location.replace(destination);
        stalled = setTimeout(() => setNotice('Check Kiln to finish. If it didn’t open, try again.'), 5_000);
      } catch (error) {
        if (active && !current()) return stop();
        if (active) setNotice(errorMessage(error));
      }
    });
    return () => {
      active = false;
      clearTimeout(stalled);
      window.removeEventListener('pagehide', stop);
      window.removeEventListener('popstate', stop);
      window.removeEventListener('hashchange', stop);
    };
  }, [notice, sessionId, request, port, state, expiresAt]);

  return notice === null ? <>
    <p role="status">Returning to Kiln… Check the account and confirm in Kiln to connect this computer.</p>
    <button className="link" type="button" onClick={() => setNotice('Return to Kiln paused.')}>Other ways to connect</button>
  </> : <>
    <p role="alert">{notice}</p>
    <CodeFallback />
    <button className="button primary" type="button" onClick={() => setNotice(null)}>Try again</button>
  </>;
}
