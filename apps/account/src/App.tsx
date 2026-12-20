import { Component, useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { ClerkFailed, ClerkLoaded, Show, SignIn, UserButton, useAuth, useClerk, useReverification, useUser } from '@clerk/react';
import { useConvexAuth, useQuery } from 'convex/react';
import { ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { enrollmentFromSearch, enrollmentSearch, errorMessage, forgetRequest, isOnline, recoverRequest, rememberRequest, returnTo, sensitiveCaller, settle, type Enrollment } from './model';
import { CodeFallback, HandoffCard, InvalidLink } from './Handoff';
import { BillingCard } from './BillingCard';
import { BILLING_PATH } from './billing';
import { LockedLibraryCard, LoseMachines, askedFrom, type AccountRecovery, type Allowed } from './Recovery';
import { DeleteCard, EnrollAccessNotice, type EnrollAccess } from './Closing';

/**
 * The Kiln Cloud account site (docs/KILN_CLOUD_PLAN.md, "Linked machines and access"). People sign in here with
 * Clerk; machines never do. Three routes:
 *
 * - /enroll?request=… — manual approval needs the code Kiln shows and a fresh Clerk proof. With port and state on a
 *   handoff request, the same proof gets a short-lived ticket instead. Only Kiln can finish that request (Handoff.tsx).
 * - / — the account's machines, and removing one (also after reverification). Removal cuts the machine off at once.
 * - /billing — the same page with account access first. Managed checkout and portal returns land here (BillingCard.tsx).
 *
 * The site never sees keys or decrypted content. Machine names, reports, published skills and synced settings are encrypted on
 * the person's machines. `KeptData` lists everything the deployment stores, and is the account site's privacy disclosure.
 */
/** `locked` (convex/enrollment.ts `forApproval`): the account has a library but no linked machine holds its key. */
export type Approval = { keyId: string; createdAt: number; expiresAt: number; founder: boolean; locked?: boolean; devices: number; attemptsLeft: number; full: boolean; access?: EnrollAccess; handoff?: boolean } | null;
export type Device = { id: string; keyId: string; status: 'pending' | 'trusted' | 'revoked'; createdAt: number; revokedAt: number | null; lastSeenAt: number | null; allowed?: Allowed };
/** `locked`: the library exists but no linked machine holds its key (Recovery.tsx). `recovery`: the account's recovery key, if any. */
type Overview = { account: { hint: string; createdAt: number; encrypted: boolean; rotationNeeded: boolean; locked?: boolean; recovery?: AccountRecovery } | null; devices: Device[]; offlineAfterMs: number };
type Approved = { ok: true; role: 'founder' | 'member'; keyId: string; accountHint: string } | { ok: false; reason: 'gone' } | { ok: false; reason: 'code'; attemptsLeft: number };

const query = <T,>(name: string) => makeFunctionReference<'query', Record<string, unknown>, T>(name);
const when = (ms: number) => new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { timeStyle: 'short' });
const session = () => { try { return window.sessionStorage; } catch { return null; } };

/** Approving and removing: actions that get a fresh Clerk session token as proof, with Clerk's reverification on demand. */
function useSensitive(convexUrl: string) {
  const { getToken } = useAuth();
  const call = useMemo(() => sensitiveCaller({
    getToken: () => getToken({ skipCache: true }),
    // A client per call, authenticated with the same token the server checks, so it is never an older one.
    run: (name, args, token) => {
      const http = new ConvexHttpClient(convexUrl, name === 'enrollment:handoff' ? {
        logger: false, fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
      } : undefined);
      http.setAuth(token);
      return http.action(makeFunctionReference<'action'>(name), args);
    },
  }), [convexUrl, getToken]);
  const reverifying = useReverification(call);
  return useCallback(async <T,>(name: string, args: Record<string, unknown>, current?: () => boolean) => settle<T>(await reverifying(name, args, current) as T), [reverifying]);
}

/** Re-renders every `ms` so time-based labels (online, offline) follow the clock even when no data changes. */
export function useNow(ms: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(timer); }, [ms]);
  return now;
}

/** The header. Plain markup: it also renders on the "not configured" page, where there is no Clerk provider. */
export function Brand({ children }: { children?: ReactNode }) {
  return <header className="brand"><span className="mark" aria-hidden="true" />Kiln Cloud<span className="grow" />{children}</header>;
}

export function NotConfigured({ missing }: { missing: string[] }) {
  return <main className="page"><Brand /><section className="card"><h1>This account site isn’t configured</h1>
    <p>You can’t sign in or add a machine here. You can still use Kiln locally or with GitHub for free.</p>
    <p className="muted small">If you run this site, set {missing.map((name, i) => <span key={name}>{i ? ' and ' : ''}<code>{name}</code></span>)} when building it. See <code>docs/KILN_CLOUD_SETUP.md</code> in the Kiln repository.</p>
  </section></main>;
}

/** Shows a failed read (for example a deployment that refuses the sign-in) instead of a blank page. */
class Failure extends Component<{ children: ReactNode; handoff?: boolean }, { error: unknown }> {
  state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) { return { error }; }
  render() {
    if (!this.state.error) return this.props.children;
    return <section className="card"><h1>Something went wrong</h1><p role="alert" className="error">{errorMessage(this.state.error)}</p>{this.props.handoff && <CodeFallback />}<button className="button" onClick={() => location.reload()}>Reload</button></section>;
  }
}

export function App({ convexUrl }: { convexUrl: string }) {
  // Let Clerk consume its transient sign-in parameters before we check the desktop's own.
  if (location.pathname.replace(/\/+$/, '') === '/enroll') return <>
    <ClerkLoaded><EnrollmentPage convexUrl={convexUrl} /></ClerkLoaded>
    <ClerkFailed><main className="page"><Brand /><section className="card">
      <h1>Sign-in couldn’t load</h1><p>Check your connection and reload this page.</p>
      {enrollmentFromSearch(location.search)?.handoff && <CodeFallback />}
      <button className="button" onClick={() => location.reload()}>Reload</button>
    </section></main></ClerkFailed>
  </>;
  return <Site convexUrl={convexUrl} />;
}

function EnrollmentPage({ convexUrl }: { convexUrl: string }) {
  const [link] = useState<Enrollment | null | 'invalid'>(() => {
    if (!location.search) {
      const request = recoverRequest(session(), Date.now());
      if (request) history.replaceState(history.state, '', `/enroll?request=${request}${location.hash}`);
      return request ? { request } : null;
    }
    const parsed = enrollmentFromSearch(location.search);
    if (parsed && !parsed.handoff) rememberRequest(session(), parsed.request, Date.now());
    else forgetRequest(session());
    if (!parsed || (parsed.handoff && (location.pathname !== '/enroll' || window.top !== window))) return 'invalid';
    // Back to the address Kiln opened: the handoff stops if it changes (Handoff.tsx), and Clerk returns to it.
    const search = enrollmentSearch(parsed);
    if (location.search !== search) history.replaceState(history.state, '', `${location.pathname}${search}${location.hash}`);
    return parsed;
  });
  if (link === 'invalid') return <main className="page"><Brand /><InvalidLink /></main>;
  return <Site convexUrl={convexUrl} link={link} />;
}

function Site({ convexUrl, link }: { convexUrl: string; link?: Enrollment | null }) {
  const [back] = useState(() => returnTo(location));
  const { isSignedIn } = useAuth();
  useEffect(() => {
    if (link?.handoff && isSignedIn === false && history.state?.kilnHandoffStarted) {
      history.replaceState({ ...history.state, kilnHandoffStarted: false }, '');
    }
  }, [link, isSignedIn]);
  return <>
    <Show when="signed-out"><main className="signin">
      {/* Keep Clerk's automatic popup/redirect selection and restricted sign-in handling. A popup needs a user gesture. */}
      <SignIn routing="hash" forceRedirectUrl={back} signUpForceRedirectUrl={back} />
    </main></Show>
    <Show when="signed-in">
      {link?.handoff ? <BrowserHandoff back={back}>
        <Connected handoff><Failure handoff><Enroll link={link} convexUrl={convexUrl} /></Failure></Connected>
      </BrowserHandoff> : <main className="page">
        <Brand><UserButton /></Brand>
        <Connected><Failure>{link !== undefined ? <Enroll link={link} convexUrl={convexUrl} /> : <Account convexUrl={convexUrl} />}</Failure></Connected>
      </main>}
    </Show>
  </>;
}

/** Keep switching available even if Convex rejects this account or the eligibility query fails. */
function BrowserHandoff({ back, children }: { back: string; children: ReactNode }) {
  const { sessionId } = useAuth();
  const { signOut } = useClerk();
  const [switching, setSwitching] = useState(false), [failed, setFailed] = useState(false);
  const switchAccount = async () => {
    setSwitching(true);
    try { await signOut({ redirectUrl: back }); }
    catch { setSwitching(false); setFailed(true); }
  };
  return <main className="page" key={sessionId}>
    <Brand><button type="button" className="link" disabled={switching} onClick={switchAccount}>Use another account</button></Brand>
    {switching ? <p role="status">Signing out…</p> : failed ? <section className="card">
      <p role="alert" className="error">Couldn’t sign out. Check your connection and try switching accounts again.</p><CodeFallback />
    </section> : children}
  </main>;
}

/**
 * Signed in with Clerk is not enough: Convex must accept the token too. If it does not (the deployment has no Clerk issuer, or
 * Clerk's Convex integration is off), say so instead of loading forever.
 */
function Connected({ children, handoff }: { children: ReactNode; handoff?: boolean }) {
  const { isLoading, isAuthenticated, isRefreshing } = useConvexAuth();
  const { signOut } = useClerk();
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (isLoading || isAuthenticated) { setWaited(false); return; }
    const timer = setTimeout(() => setWaited(true), 2_000);
    return () => clearTimeout(timer);
  }, [isLoading, isAuthenticated]);
  if (isAuthenticated && !(handoff && isRefreshing)) return <>{children}</>;
  if (!waited) return <section className="card"><p className="muted">Loading…</p></section>;
  return <section className="card">
    <h1>Kiln Cloud didn’t accept your sign-in</h1>
    <p>You’re signed in, but this Kiln Cloud deployment couldn’t confirm it. Try again in a moment. If it keeps happening, the deployment isn’t set up for this sign-in yet (see <code>docs/KILN_CLOUD_SETUP.md</code>).</p>
    {handoff && <CodeFallback />}
    <div className="actions">{!handoff && <button className="button" onClick={() => void signOut()}>Sign out</button>}<button className="button primary" onClick={() => location.reload()}>Try again</button></div>
  </section>;
}

/** Which Clerk account approves, with a way to switch before anything is approved. */
export function Signer({ email, busy, onSwitch }: { email: string | null; busy?: boolean; onSwitch: () => void }) {
  return <div className="signer">
    <span>Approving as <b>{email ?? 'the signed-in account'}</b>. The machine joins this account.</span>
    <button type="button" className="link" disabled={busy} onClick={onSwitch}>Use another account</button>
  </div>;
}

/** After “Don’t add it”. The site has no say over the request, so this says who has and why ignoring it is safe. */
export function NotAdded({ expiresAt }: { expiresAt: number | null }) {
  return <section className="card">
    <h1>Not added</h1>
    <p>Nothing changed in your account. This page can’t cancel the request: only the Kiln app that made it can.</p>
    <ul className="facts">
      <li>If you started it, choose <b>Cancel</b> in the Kiln window that shows the code.</li>
      <li>If you didn’t, there’s nothing to do. Nobody can approve it without the code shown on that machine, and it expires {expiresAt ? `at ${clock(expiresAt)}` : 'within ten minutes'}.</li>
    </ul>
    <a className="button" href="/">Your machines</a>
  </section>;
}

/** What approving means for this machine, by the account's state. Pure, so tests render it. */
export function EnrollFacts({ details }: { details: Pick<NonNullable<Approval>, 'founder' | 'locked' | 'devices' | 'keyId' | 'expiresAt'> }) {
  return <ul className="facts">
    <li>{details.founder ? 'It will be the first linked machine, and it creates your library key.'
      : details.locked ? 'Your library is locked because no linked machine holds its key. This machine joins and waits until you recover the library with your recovery key file, or start a new, empty one.'
      : `It joins your ${details.devices} machine${details.devices === 1 ? '' : 's'} and links by itself when Kiln is open on one of them. If you require approval for new machines, approve it there first.`}</li>
    <li>With full access, a linked machine can read your library, reports and synced settings, publish or withdraw skills, create or revoke guest links and link other machines. It can’t change another machine until you allow that there.</li>
    <li>Kiln Cloud sees its public keys and activity times. Its name, platform and Kiln version are encrypted. You choose what to report, publish or sync separately.</li>
    <li>Remote requests are off by default. The receiving machine must give permission and confirm each request, even a report refresh. Remote installs are blocked in current builds.</li>
    <li>Check that the machine you’re adding shows <code>{details.keyId}</code>.</li>
    <li>The request expires {clock(details.expiresAt)}.</li>
  </ul>;
}

export type ApprovedMachine = Extract<Approved, { ok: true }> & { locked: boolean };

/** After approving: what happens next on the machine, which differs for the first machine, a locked library and any other. */
export function ApprovedView({ approved, email }: { approved: ApprovedMachine; email: string | null }) {
  return <section className="card">
    <h1>Approved</h1>
    <p>Go back to Kiln and keep it online to finish joining <b>{email ?? 'your account'}</b>. Check that Kiln shows {approved.accountHint}.</p>
    {approved.role === 'founder' ? <>
      <p>This first machine creates your library key. In <b>Machines → Kiln Cloud → Recovery key…</b>, save a recovery file and keep it offline.</p>
      <p>To try sync, open <b>Skills in Kiln Cloud</b>, choose <b>Publish…</b> on an approved skill and review the files. On your next machine, review and approve the same version before <b>Sync here…</b>.</p>
    </>
      : approved.locked ? <p>Your library is locked. If you saved a key, choose <b>Allow recovery</b> for <code>{approved.keyId}</code> on the account page, then select your recovery key file in Kiln. Starting a new library permanently discards the old one.</p>
      : <><p>Open Kiln on one of your other machines. The new one links by itself.</p>
        <p className="muted small">If Kiln there asks, approve only a machine that shows <code>{approved.keyId.slice(0, 9)}</code>. Kiln 0.31 and earlier ask on both machines. Choose <b>Trust…</b> there and <b>Confirm…</b> on the new one after comparing fingerprints. This one is <code>{approved.keyId}</code>.</p></>}
    <a className="button" href="/">Your machines</a>
  </section>;
}

function Enroll({ link, convexUrl }: { link: Enrollment | null; convexUrl: string }) {
  const request = link?.request;
  const details = useQuery(query<Approval>('enrollment:forApproval'), request ? { request } : 'skip');
  const sensitive = useSensitive(convexUrl);
  const { user } = useUser();
  const { signOut } = useClerk();
  const email = user?.primaryEmailAddress?.emailAddress ?? user?.username ?? null;
  const [typed, setTyped] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''), [done, setDone] = useState<ApprovedMachine | 'dismissed' | null>(null);
  const closed = details === null || details?.attemptsLeft === 0 || details?.handoff === true;
  // A request this person can no longer approve is not offered again on the account page.
  useEffect(() => { if (closed) forgetRequest(session()); }, [closed]);
  if (!request) return <section className="card"><h1>Nothing to approve</h1><p>Open this page from Kiln with <b>Add this machine to Kiln Cloud</b> in Machines.</p><a className="button" href="/">Your machines</a></section>;
  if (link.handoff) return <HandoffCard request={request} target={link.handoff} details={details} email={email} sensitive={sensitive} />;
  if (details?.handoff) return <InvalidLink />;
  if (done === 'dismissed') return <NotAdded expiresAt={details?.expiresAt ?? null} />;
  if (done) return <ApprovedView approved={done} email={email} />;
  if (details === undefined) return <section className="card"><p className="muted">Loading…</p></section>;
  if (details === null) return <section className="card"><h1>This request can’t be used</h1><p>It expired or was already used. Start again in Kiln.</p><a className="button" href="/">Your machines</a></section>;
  if (details.attemptsLeft === 0) return <section className="card"><h1>Too many wrong codes</h1><p>This account can’t approve that request any more. If it’s your machine, choose <b>Cancel</b> in Kiln and add it again to get a new code.</p><a className="button" href="/">Your machines</a></section>;
  const approve = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError('');
    try {
      const result = await sensitive<Approved>('enrollment:approve', { request, code: typed });
      // Whether the library was locked is read before approving: the request is closed afterwards, so it can't be asked again.
      if (result.ok) { forgetRequest(session()); setDone({ ...result, locked: Boolean(details.locked) }); }
      else if (result.reason === 'gone') { forgetRequest(session()); setError('This request expired or was used. Start again in Kiln.'); }
      else if (result.attemptsLeft) setError(`That code doesn’t match. ${result.attemptsLeft} attempt${result.attemptsLeft === 1 ? '' : 's'} left.`);
    } catch (failure) { setError(errorMessage(failure)); } finally { setBusy(false); }
  };
  const dismiss = () => { forgetRequest(session()); setDone('dismissed'); };
  // Signing out keeps the request (in the address and this tab's storage), so the other account lands on this same page.
  const switchAccount = () => { setBusy(true); void signOut({ redirectUrl: returnTo(location) }); };
  return <section className="card">
    <h1>Add a machine to your account</h1>
    <p>A Kiln app asked to join a Kiln Cloud account {when(details.createdAt)}. Approve it only if you started this on your own machine just now.</p>
    <Signer email={email} busy={busy} onSwitch={switchAccount} />
    <EnrollFacts details={details} />
    <details><summary>Review data and permissions</summary><KeptData hint={null} /></details>
    {details.full && <p className="notice">Your account already has the most machines it can hold. <a href="/">Remove one</a> first, then approve this one.</p>}
    {!details.full && <EnrollAccessNotice access={details.access} sensitive={sensitive} />}
    <form onSubmit={approve} className="approve">
      <label htmlFor="code">Code shown in Kiln</label>
      <input id="code" value={typed} onChange={e => setTyped(e.target.value.toUpperCase())} placeholder="XXXX-XXXX" autoComplete="off" spellCheck={false} maxLength={12} required autoFocus />
      <p className="muted small">You may be asked to verify it’s you again before approving.</p>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="actions"><button type="button" className="button" disabled={busy} onClick={dismiss}>Don’t add it</button><button type="submit" className="button primary" disabled={busy || details.full || details.access?.ok === false || typed.replace(/[^0-9A-Z]/gi, '').length !== 8}>Approve</button></div>
    </form>
  </section>;
}

/**
 * A request this tab opened earlier and didn’t finish. Shown only while the server still offers it to this person and its expiry
 * hasn’t passed on this computer’s clock (a query result doesn’t change by itself when time passes); otherwise forgotten.
 */
function Unfinished({ request, now, onGone }: { request: string; now: number; onGone: () => void }) {
  const details = useQuery(query<Approval>('enrollment:forApproval'), { request });
  const gone = details === null || (details !== undefined && (details.handoff || details.attemptsLeft === 0 || now >= details.expiresAt));
  useEffect(() => { if (gone) onGone(); }, [gone, onGone]);
  if (!details || gone) return null;
  return <section className="card">
    <h2>Adding a machine</h2>
    <p>Return to Kiln to check the code and fingerprint before you continue. You started adding the machine with fingerprint <code>{details.keyId}</code>. Its request expires {clock(details.expiresAt)}.</p>
    <div className="actions"><button className="button" onClick={onGone}>Dismiss</button><a className="button primary" href={`/enroll?request=${encodeURIComponent(request)}`}>Continue</a></div>
  </section>;
}

/**
 * Everything the deployment stores for a person, as the schema holds it (convex/schema.ts and the tables it spreads in). Keep it in
 * step when a table changes. Pure, so tests render it.
 */
export function KeptData({ hint }: { hint: string | null }) {
  return <>
    <h2>What Kiln Cloud keeps</h2>
    <p>Your machines encrypt account content before upload. Kiln Cloud can’t open those files or read your reports or synced values.</p>
    <ul className="facts">
      <li><b>Account.</b> Clerk manages sign-in. Kiln Cloud keeps your account ID, masked email{hint && <> (<code>{hint}</code>)</>}, join date and a history of machine, key and recovery events. Events are scheduled for deletion after 180 days.</li>
      <li><b>Machines.</b> Public keys, fingerprints, linking and removal records, connection times and encrypted names, platforms and Kiln versions. Private device keys stay on each machine.</li>
      <li><b>Recovery.</b> Your library key is sealed to linked machines. Older keys are encrypted. If you set up recovery, Kiln Cloud keeps the public key and a sealed copy of the library key. The recovery file stays with you. Support can’t unlock your library.</li>
      <li><b>Optional reports.</b> Linked machines can compare selected skills, personal locations, folder names, titles, file fingerprints and install status. Allowing installs can add wanted locations, approved revision IDs, ownership and removals. Reports are encrypted and contain no file contents or local paths. A machine you give no access can’t open them. Kiln Cloud doesn’t know what your machines allow each other. Sharing a report gives no permission to request changes.</li>
      <li><b>Published skills.</b> Linked machines can open the encrypted files you publish. Kiln Cloud sees IDs, sizes, fingerprints of encrypted data, publisher, times and version status. Withdrawn versions still count toward storage, as do waiting versions and up to three earlier versions per skill.</li>
      <li><b>Optional settings.</b> You can sync theme and distillation choices separately. Kiln Cloud sees which setting changed and when. Its value is encrypted.</li>
      <li><b>Remote requests.</b> The receiver grants one machine time-limited, one-way permission and confirms each refresh or install. Installs require verified signed builds on both machines and an exact revision already approved at the destination. Configured preview builds allow only refresh requests. No unattended installs or arbitrary commands. Kiln Cloud sees the machines, permissions, action, times and outcome. Request history lasts seven days after completion. Request and result details are encrypted for the two machines.</li>
      <li><b>Guest links.</b> A linked machine can share a separate encrypted copy of one approved skill. Anyone with an unrestricted link can decrypt it without an account. The key stays in the link. Send it privately. Kiln Cloud keeps a link verifier, size, expiry and access counts. Revoking stops new downloads. Saved copies remain.</li>
      <li><b>Email restrictions.</b> A restricted link also requires an inbox code. Kiln Cloud briefly processes the address and code, queues them encrypted for delivery and keeps keyed checks for verification. Resend, the email provider, receives the address and code and may retain delivery logs. It gets no link, key or skill.</li>
      <li><b>Usage.</b> Kiln Cloud keeps temporary abuse counters and daily usage totals without account names.</li>
      <li><b>Paid services only.</b> Stripe handles card and bank details. Kiln Cloud keeps Stripe IDs for customers, subscriptions, prices and payments, plus status and dates.</li>
    </ul>
    <p className="muted small">On self-managed and pilot services, export before the operator removes access. When a paid subscription ends, you have 30 days of read-only access to export before hosted content is due for deletion. On a connected, linked machine use <b>Skills in Kiln Cloud → Export…</b>. Keep the readable files private. Deleting Cloud data early ends access immediately. If you pay for a subscription, check that Stripe confirms cancellation. Local files and GitHub stay intact. Billing records and backups can outlast deletion.</p>
  </>;
}

/** The desktop generates the keys and starts enrollment. A web sign-in or checkout alone cannot do that. */
export function FirstMachine() {
  return <>
    <h2>Add your first machine</h2>
    <p>For the invite-only hosted pilot, open Kiln 0.26.1 or later and choose <b>Connect to Kiln Cloud</b> on the welcome screen or in the sidebar. Keep Kiln open and sign in with your invited Google account in the browser on this computer. Kiln connects when you’re done and shows the account. Kiln 0.31 and earlier ask you to choose <b>Add this machine</b> first. No code needed.</p>
    <p>If the browser can’t return to Kiln, choose <b>Use a code instead</b> in Kiln to start a new request. Kiln 0.26.0 and self-managed servers also use codes. Check the fingerprint and enter the code from Kiln on the approval page.</p>
    <p className="muted small">No GitHub needed. If you use a self-managed server, first choose <b>Machines → Connect to your own server</b>, verify the addresses with your operator and restart Kiln. Then choose <b>Machines → Add this machine to Kiln Cloud</b> and <b>Continue in browser</b>.</p>
  </>;
}

export function removalPrompt(device: Device, overview: Overview) {
  const last = overview.account?.encrypted && device.status === 'trusted' && !overview.devices.some(d => d.status === 'trusted' && d.id !== device.id);
  const recovery = overview.account?.recovery;
  const warning = !last ? '' : recovery?.current
    ? 'This is your last linked machine. Removing it locks the library. You’ll need your recovery key file and account verification to reopen it.'
    : recovery ? 'This is your last linked machine. Your recovery file may not cover the newest library key. Export first if you can.'
    : 'This is your last linked machine and you have no recovery key. Removing it makes the hosted library unrecoverable. Save a recovery key or export first if you can.';
  return [
    `Remove the machine with fingerprint ${device.keyId}?`, warning,
    'It loses Cloud access immediately. Its report and permissions are removed and links it created stop working. Published skills, local files and downloaded copies remain. Work already underway may finish.',
  ].filter(Boolean).join('\n\n');
}

/** The machines table. Pure: `now` comes from the caller, so "online" ages out with the clock. */
export function DeviceTable({ devices, now, offlineAfterMs, busy, onRemove }: { devices: Device[]; now: number; offlineAfterMs: number; busy?: string; onRemove?: (device: Device) => void }) {
  return <table className="devices"><thead><tr><th>Fingerprint</th><th>State</th><th>Added</th><th>Last seen</th><th /></tr></thead>
    <tbody>{devices.filter(d => d.status !== 'revoked').map(d => <tr key={d.id}>
      <td><code>{d.keyId}</code></td>
      <td>{d.status === 'trusted' ? 'Linked' : 'Waiting to link'}</td>
      <td>{when(d.createdAt)}</td>
      <td>{isOnline(d.lastSeenAt, now, offlineAfterMs) ? <span className="online">Online</span> : d.lastSeenAt ? when(d.lastSeenAt) : 'Never'}</td>
      <td><button className="button danger" disabled={busy === d.id} onClick={() => onRemove?.(d)}>Remove</button></td>
    </tr>)}</tbody>
  </table>;
}

function Account({ convexUrl }: { convexUrl: string }) {
  const overview = useQuery(query<Overview>('account:overview'), {});
  const sensitive = useSensitive(convexUrl);
  const now = useNow(15_000);
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  const [unfinished, setUnfinished] = useState(() => recoverRequest(session(), Date.now()));
  const { user } = useUser();
  const finished = useCallback(() => { forgetRequest(session()); setUnfinished(null); }, []);
  const remove = async (device: Device) => {
    if (!overview || !confirm(removalPrompt(device, overview))) return;
    const { id } = device;
    setBusy(id); setError('');
    try { await sensitive('account:revoke', { deviceId: id }); } catch (failure) { setError(errorMessage(failure)); } finally { setBusy(''); }
  };
  const [asked] = useState(() => askedFrom(location.search));
  const allow = async ({ id }: { id: string }, purpose: 'recover' | 'reset') => {
    setBusy(id); setError('');
    try { await sensitive('recovery:authorize', { deviceId: id, purpose }); } catch (failure) { setError(errorMessage(failure)); } finally { setBusy(''); }
  };
  if (overview === undefined) return <section className="card"><p className="muted">Loading…</p></section>;
  const hasMachines = overview.devices.some(d => d.status !== 'revoked');
  const needsFirstMachine = !hasMachines && !overview.account?.locked && !unfinished;
  const billingFirst = location.pathname.replace(/\/+$/, '') === BILLING_PATH;
  const billing = <Failure><BillingCard sensitive={sensitive} /></Failure>;
  return <>
    {unfinished && <Unfinished request={unfinished} now={now} onGone={finished} />}
    {billingFirst && billing}
    {overview.account?.locked && <LockedLibraryCard devices={overview.devices} recovery={overview.account.recovery ?? null} now={now} busy={busy} asked={asked} onAllow={(device, purpose) => void allow(device, purpose)} />}
    <section className="card">
      <h1>Your machines</h1>
      {user?.primaryEmailAddress && <p className="muted small">Signed in as {user.primaryEmailAddress.emailAddress}</p>}
      {needsFirstMachine && <FirstMachine />}
      {!hasMachines && !needsFirstMachine && <p>No machines connected.</p>}
      {hasMachines && <>
        {overview.account?.rotationNeeded && !overview.account.locked && <p className="notice">A removed machine held your library key. Your next linked machine to come online renews it automatically.</p>}
        {!overview.account?.locked && overview.devices.some(d => d.status === 'pending') && <p>Waiting to link? Open Kiln on one of your linked machines. If you require approval for new machines, approve it in <b>Machines</b> there. Remove a machine you don’t recognize.</p>}
        <DeviceTable devices={overview.devices} now={now} offlineAfterMs={overview.offlineAfterMs} busy={busy} onRemove={device => void remove(device)} />
        <p className="muted small">Compare fingerprints with Kiln’s Machines view. Signing out of this site leaves your machines connected.{(n => n ? ` ${n} removed machine${n === 1 ? '' : 's'} can no longer connect.` : '')(overview.devices.filter(d => d.status === 'revoked').length)}</p>
      </>}
      {error && <p role="alert" className="error">{error}</p>}
    </section>
    {!billingFirst && billing}
    <section className="card">
      <KeptData hint={overview.account?.hint ?? null} />
      <LoseMachines recovery={overview.account?.recovery ?? null} />
    </section>
    <Failure><DeleteCard sensitive={sensitive} /></Failure>
  </>;
}
