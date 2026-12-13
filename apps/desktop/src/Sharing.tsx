/**
 * Guest share links (docs/KILN_CLOUD_SHARING.md) in the window: Share on a skill's page, Your links (also from Settings), and
 * opening a link someone shared. The window hands typed or pasted links to the main process and keeps only the site and handle.
 * A link Kiln made is copied to the clipboard by the main process itself (apps/desktop/sharing.ts). Every
 * network step is a button the person presses. Answers that arrive for a request the window has since replaced are ignored.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Check, Copy, FileCode2, FileText, Link2, Loader2, Lock, MailCheck, RefreshCw, Share2, ShieldAlert, TriangleAlert, Unlink, UserRound } from 'lucide-react';
import { api } from './api';
import { Field, InlineError, Modal } from './components';
import './sharing.css';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^[A-Z_]+: /, '');
const errorCode = (error: unknown) => /^([A-Z_]+): /.exec(error instanceof Error ? error.message : String(error))?.[1] ?? '';
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const days = (n: number) => n === 1 ? '1 day' : `${n} days`;
/** Numbers each request, so only the newest one's answer is shown. */
function useLatest() { const seq = useRef(0); return { next: () => ++seq.current, isLatest: (n: number) => n === seq.current }; }

type FileRow = { path: string; size: number; text: boolean; script: boolean; native: boolean; preview?: string | null };
type Finding = { id: string; kind: string; path: string; line: number | null; label: string; excerpt: string };
type Invocation = { claude: boolean; codex: boolean; chars?: number };
type Metadata = { title: string; description: string; tags: string[]; licence: string; source: string; sourceLeftOut: boolean };
type Preview = {
  token: string; itemId: string; revision: string; title: string; description: string; name: string; current: boolean;
  approval: { reviewer: string; scope: string; createdAt: string } | null; files: FileRow[]; fileCount: number; totalBytes: number;
  invocation: Invocation; findings: Finding[]; scrub: { path: string; reason?: string; kind?: string }[]; blocked: { code: string; message: string }[]; ready: boolean;
  cloud: { connected: boolean; canShare: boolean; emailCodes: boolean; lifetimeDays: number[]; defaultLifetimeDays: number; message: string | null };
  metadata: Metadata; owner: { account: string } | null;
};
type Made = { shareId: string; expiresAt: number; restricted: boolean; recipient: string | null; copied: boolean; host: string; account: string };
type Listed = { shareId: string; state: 'active' | 'expired' | 'revoked' | 'unavailable' | 'uploading'; restricted: boolean; size: number; createdAt: number; expiresAt: number; revokedAt: number | null; opens: number; downloads: number; lastOpenedAt: number | null; mine: boolean; title: string | null; recipient: string | null; canCopy: boolean };
type LinkList = { account: string; active: Listed[]; history: Listed[]; olderHistory: boolean; truncated: boolean };

function invocationLine(invocation: Invocation) {
  if (invocation.claude && invocation.codex) return 'Agents may start this skill on their own when it fits the task (Claude Code and Codex).';
  if (!invocation.claude && !invocation.codex) return 'Agents use this skill only when someone asks for it by name.';
  return invocation.claude ? 'Claude Code may start it on its own; Codex only when asked.' : 'Codex may start it on its own; Claude Code only when asked.';
}
function FileFlags({ file }: { file: FileRow }) {
  return <>{file.script && <span className="share-flag warn" title="A script an agent or a person might run">script</span>}{file.native && <span className="share-flag warn" title="A program or library for this computer">program</span>}</>;
}
function Findings({ findings }: { findings: Finding[] }) {
  if (!findings.length) return null;
  return <div className="share-warning" role="note"><TriangleAlert size={16} aria-hidden="true" /><div><strong>{findings.length === 1 ? 'Something here looks private' : `${findings.length} things here look private`}</strong>
    <ul>{findings.slice(0, 8).map(f => <li key={f.id}>{f.label} in <code>{f.path.replace(/^metadata:/, '')}</code>{f.line ? `, line ${f.line}` : ''}{f.excerpt ? <>: <code>{f.excerpt}</code></> : null}</li>)}</ul>
    {findings.length > 8 && <p className="muted small">And {findings.length - 8} more.</p>}</div></div>;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Sending

/** Share on a skill's page: what would be shared, the person's choices, then a private link copied to the clipboard. */
export function ShareDialog({ itemId, revision, newerDraft, onClose, onMachines }: { itemId: string; revision: string; newerDraft: boolean; onClose: () => void; onMachines?: () => void }) {
  const [tab, setTab] = useState<'new' | 'links'>('new');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [lifetime, setLifetime] = useState(7);
  const [who, setWho] = useState<'anyone' | 'email'>('anyone');
  const [email, setEmail] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [includeSource, setIncludeSource] = useState(true);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<Made | null>(null);
  const [note, setNote] = useState('');
  const latest = useLatest();
  const ids = { tabs: useId(), panel: useId() };

  /** A new preview starts over: its findings must be acknowledged again, and its token replaces any earlier one. */
  const load = async (keepError = false) => {
    const n = latest.next();
    setLoading(true); setPreview(null); setMade(null); setAcknowledged(false); setIncludeSource(true); setNote(''); if (!keepError) setError('');
    try { const value = await api<Preview>('share.preview', { itemId, revision }); if (!latest.isLatest(n)) return; setPreview(value); setLifetime(value.cloud.defaultLifetimeDays); }
    catch (e) { if (latest.isLatest(n)) setError(errorText(e)); }
    finally { if (latest.isLatest(n)) setLoading(false); }
  };
  useEffect(() => { void load(); }, [itemId, revision]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (!preview || busy) return;
    const n = latest.next();
    setBusy(true); setError('');
    try {
      const result = await api<Made>('share.create', { token: preview.token, lifetimeDays: lifetime, email: who === 'email' ? email.trim() : null, acknowledgeFindings: acknowledged, includeSource: includeSource && Boolean(preview.metadata.source), confirm: true });
      if (latest.isLatest(n)) setMade(result);
    } catch (e) {
      if (!latest.isLatest(n)) return;
      setError(errorText(e));
      // The consent was used, or no longer holds: show what holds now, to be reviewed again from the start.
      if (!['INVALID_INPUT', 'NOT_CONFIGURED'].includes(errorCode(e))) void load(true);
    } finally { setBusy(false); }
  };
  const cleanDraft = async () => {
    if (!preview) return;
    setBusy(true); setError('');
    try { await api('share.cleanDraft', { token: preview.token, confirm: true }); await load(); setNote('Saved a cleaned draft. Review and approve it, then share that revision.'); }
    catch (e) { setError(errorText(e)); void load(true); }
    finally { setBusy(false); }
  };
  const copyAgain = async (shareId: string) => {
    setNote(''); setError('');
    try { await api('share.copy', { shareId }); setNote('Link copied again.'); } catch (e) { setError(errorText(e)); }
  };

  const canCreate = Boolean(preview?.ready && preview.cloud.canShare && (!preview.findings.length || acknowledged) && (who === 'anyone' || email.trim().length > 3));
  const blockedScrub = preview?.blocked.some(b => b.code === 'SCRUB_CHANGES_IDENTITY');
  const title = preview ? `Share “${preview.title}”` : 'Share by private link';
  const meta = preview?.metadata;

  return <Modal title={title} subtitle="A private link anyone you send it to can open, without a Kiln account." onClose={onClose} wide>
    <div className="share-tabs" role="tablist" aria-label="Share" id={ids.tabs}>
      <button type="button" role="tab" aria-selected={tab === 'new'} aria-controls={ids.panel} className={tab === 'new' ? 'on' : ''} onClick={() => setTab('new')}><Link2 size={14} />New link</button>
      <button type="button" role="tab" aria-selected={tab === 'links'} aria-controls={ids.panel} className={tab === 'links' ? 'on' : ''} onClick={() => setTab('links')}><Share2 size={14} />Your links</button>
    </div>
    <div role="tabpanel" id={ids.panel} className="share-panel">
      {tab === 'links' ? <ShareLinks onMachines={onMachines} /> : made ? <div className="share-done" role="status">
        <p className="share-done-head"><Check size={18} aria-hidden="true" />{made.copied ? 'Link copied to the clipboard.' : 'Link made, but it couldn’t be copied. Use Copy again.'}</p>
        <p className="share-link-mask" aria-label="The link, with its secret part hidden"><code>https://{made.host}/share/#••••••••</code></p>
        <ul className="share-facts">
          <li>Works until <strong>{when(made.expiresAt)}</strong>, unless you revoke it.</li>
          <li>{made.restricted ? <>Only <strong>{made.recipient}</strong> can open it, with a code Kiln Cloud emails them.</> : 'Anyone with the link can open it. Send it only to the people it’s for.'}</li>
          <li>It belongs to the Kiln Cloud account <strong>{made.account}</strong>: any trusted machine of that account can see and revoke it.</li>
          <li>Kiln keeps the link in memory only while this machine stays signed in to that account with this library, and never on disk.</li>
        </ul>
        {note && <p className="share-note" role="status">{note}</p>}
        <InlineError error={error} />
        <div className="modal-actions"><button type="button" className="button" onClick={() => void copyAgain(made.shareId)}><Copy size={14} />Copy again</button><button type="button" className="button" onClick={() => setTab('links')}>See your links</button><button type="button" className="button primary" onClick={onClose}>Done</button></div>
      </div> : loading ? <p className="share-loading" role="status"><Loader2 size={16} className="spin" aria-hidden="true" />Checking what would be shared…</p> : !preview ? <div className="share-form"><InlineError error={error || 'This skill can’t be shared.'} /><div className="modal-actions"><button type="button" className="button" onClick={onClose}>Close</button><button type="button" className="button primary" onClick={() => void load()}><RefreshCw size={14} />Try again</button></div></div> : <form onSubmit={create} className="share-form">
        {newerDraft && <p className="share-info"><FileText size={15} aria-hidden="true" />This shares the approved revision, not your newer draft. Later edits are never added to a link.</p>}
        {preview.blocked.length > 0 && <div className="share-blocked" role="alert"><ShieldAlert size={16} aria-hidden="true" /><div><strong>This revision can’t be shared yet</strong><ul>{preview.blocked.map(b => <li key={b.code}>{b.message}</li>)}</ul>
          {blockedScrub && <button type="button" className="button" disabled={busy} onClick={() => void cleanDraft()}>Save a cleaned draft</button>}</div></div>}
        {!preview.cloud.canShare && preview.cloud.message && <div className="share-info" role="note"><Lock size={15} aria-hidden="true" /><span>{preview.cloud.message}{!preview.cloud.connected && onMachines ? <> <button type="button" className="text-button" onClick={onMachines}>Open Machines</button></> : null}</span></div>}

        <section aria-labelledby="share-included"><h3 id="share-included">What the link shares</h3>
          <p className="muted small">{preview.fileCount} file{preview.fileCount === 1 ? '' : 's'}, {size(preview.totalBytes)}{preview.approval ? ` · approved by ${preview.approval.reviewer}` : ''} · {invocationLine(preview.invocation)}</p>
          <ul className="share-files">{preview.files.map(file => <li key={file.path}><FileCode2 size={14} aria-hidden="true" /><code>{file.path}</code><span className="muted small">{size(file.size)}</span><FileFlags file={file} /></li>)}</ul>
          {meta && <dl className="share-meta" aria-label="Details shared with the files">
            <dt>Title</dt><dd>{meta.title}</dd>
            <dt>Description</dt><dd>{meta.description || <span className="muted">None</span>}</dd>
            <dt>Tags</dt><dd>{meta.tags.length ? meta.tags.join(', ') : <span className="muted">None</span>}</dd>
            <dt>Licence</dt><dd>{meta.licence || <span className="muted">None</span>}</dd>
            <dt>Source</dt><dd>{meta.source ? <><code className={includeSource ? '' : 'share-left-out'}>{meta.source}</code>{!includeSource && <span className="muted small"> (left out)</span>}</> : <span className="muted">{meta.sourceLeftOut ? 'Not shared: it isn’t a web address' : 'None'}</span>}</dd>
          </dl>}
          {meta?.source && <label className="share-check"><input type="checkbox" checked={includeSource} onChange={event => setIncludeSource(event.target.checked)} disabled={busy} />Include the source address</label>}
          <p className="muted small">Exactly these files and details. Nothing else: not your library, its other items or collections, approvals, tests, history, machines or account.</p>
        </section>
        <Findings findings={preview.findings} />
        {preview.findings.length > 0 && <label className="share-check"><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} disabled={busy} />I reviewed these and want to share them anyway</label>}

        <fieldset className="share-options" disabled={!preview.ready || !preview.cloud.canShare || busy}>
          <legend className="sr-only">Link options</legend>
          <Field label="Link works for"><select value={lifetime} onChange={event => setLifetime(Number(event.target.value))}>{preview.cloud.lifetimeDays.map(n => <option key={n} value={n}>{days(n)}{n === preview.cloud.defaultLifetimeDays ? ' (recommended)' : ''}</option>)}</select></Field>
          <div className="share-who" role="radiogroup" aria-label="Who can open it">
            <label><input type="radio" name="share-who" checked={who === 'anyone'} onChange={() => setWho('anyone')} />Anyone with the link</label>
            <label className={preview.cloud.emailCodes ? '' : 'muted'}><input type="radio" name="share-who" checked={who === 'email'} disabled={!preview.cloud.emailCodes} onChange={() => setWho('email')} />Only this email address{!preview.cloud.emailCodes && <small> (email codes aren’t set up on this Kiln Cloud)</small>}</label>
            {who === 'email' && <Field label="Their email address" hint="Kiln Cloud briefly processes the address and one-time code, queues them encrypted and keeps a keyed address fingerprint. Resend, the email provider, receives the address and code for delivery and may keep delivery logs. It gets no link, key or skill."><input type="email" value={email} autoComplete="off" spellCheck={false} onChange={event => setEmail(event.target.value)} required /></Field>}
          </div>
        </fieldset>
        {preview.owner && <p className="share-owner"><UserRound size={14} aria-hidden="true" /><span>The link will belong to the Kiln Cloud account <strong>{preview.owner.account}</strong>. Any trusted machine of that account can see and revoke it.</span></p>}
        <div className="share-explain" role="note">
          <p><strong>Before you send it:</strong> {who === 'email' ? 'only that address can open the link, after typing a code.' : 'anyone who gets the link can open it until it expires or you revoke it.'} Revoking stops it at once, but copies people already saved stay with them. Later changes to this skill are not shared.</p>
        </div>
        {note && <p className="share-note" role="status">{note}</p>}
        <InlineError error={error} />
        <div className="modal-actions"><button type="button" className="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="button primary" disabled={!canCreate || busy}>{busy ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <Link2 size={15} aria-hidden="true" />}{busy ? 'Making the link…' : 'Create link and copy'}</button></div>
      </form>}
    </div>
  </Modal>;
}

/** Your links on its own, from Settings: reachable whatever is in the library, and on any plan (revoking never needs one). */
export function ShareLinksDialog({ onClose, onMachines }: { onClose: () => void; onMachines?: () => void }) {
  return <Modal title="Your share links" subtitle="Private links to skills, made by any machine of your Kiln Cloud account." onClose={onClose} wide>
    <div className="share-panel"><ShareLinks onMachines={onMachines} /></div>
  </Modal>;
}

const stateLabel: Record<Listed['state'], string> = { active: 'Working', expired: 'Expired', revoked: 'Revoked', unavailable: 'Stopped', uploading: 'Uploading' };
/** Links this account made: every one that still works, the recent history, copying again where this machine still can, revoking. */
export function ShareLinks({ onMachines }: { onMachines?: () => void }) {
  const [list, setList] = useState<LinkList | null>(null);
  const [error, setError] = useState('');
  const [code, setCode] = useState('');
  const [note, setNote] = useState('');
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const latest = useLatest();
  const load = async () => {
    const n = latest.next();
    setError(''); setCode('');
    try { const value = await api<LinkList>('share.list'); if (latest.isLatest(n)) setList(value); }
    catch (e) { if (latest.isLatest(n)) { setError(errorText(e)); setCode(errorCode(e)); setList({ account: '', active: [], history: [], olderHistory: false, truncated: false }); } }
  };
  useEffect(() => { void load(); }, []);
  const revoke = async (shareId: string) => {
    setBusy(shareId); setError(''); setNote('');
    try { await api('share.revoke', { shareId }); setConfirming(null); await load(); } catch (e) { setError(errorText(e)); } finally { setBusy(''); }
  };
  const copy = async (shareId: string) => {
    setError(''); setNote('');
    try { await api('share.copy', { shareId }); setNote('Link copied again.'); } catch (e) { setError(errorText(e)); void load(); }
  };
  if (!list) return <p className="share-loading" role="status"><Loader2 size={16} className="spin" aria-hidden="true" />Loading your links…</p>;
  const row = (row: Listed) => <li key={row.shareId} className={`share-link-row ${row.state}`}>
    <div className="share-link-main"><strong>{row.title ?? (row.mine ? 'A shared skill' : 'Shared from another machine')}</strong>
      <span className={`share-state ${row.state}`}>{stateLabel[row.state]}</span>
      <span className="muted small">{row.restricted ? `Only ${row.recipient ?? 'one address'}` : 'Anyone with the link'} · {row.state === 'revoked' && row.revokedAt ? `revoked ${when(row.revokedAt)}` : row.state === 'expired' ? `expired ${when(row.expiresAt)}` : `until ${when(row.expiresAt)}`} · opened {row.opens} time{row.opens === 1 ? '' : 's'}{row.downloads ? `, downloaded ${row.downloads}` : ''}</span></div>
    <div className="share-link-actions">
      {row.canCopy && <button type="button" className="text-button" onClick={() => void copy(row.shareId)}><Copy size={13} />Copy again</button>}
      {(row.state === 'active' || row.state === 'unavailable') && (confirming === row.shareId ? <span className="share-confirm" role="group" aria-label="Confirm revoking"><span className="small">Stop this link now? Saved copies stay with whoever saved them.</span><button type="button" className="button danger" disabled={busy === row.shareId} onClick={() => void revoke(row.shareId)} autoFocus>Revoke</button><button type="button" className="button" onClick={() => setConfirming(null)}>Keep</button></span>
        : <button type="button" className="text-button danger-text" onClick={() => setConfirming(row.shareId)}><Unlink size={13} />Revoke</button>)}
    </div>
  </li>;
  return <div className="share-links">
    <div className="share-links-head"><p className="muted small">{list.account ? <>Links in <strong>{list.account}</strong>, made by any of its machines. Revoking works whatever your plan.</> : 'Links made by any machine in your Kiln Cloud account. Revoking works whatever your plan.'}</p><button type="button" className="text-button" onClick={() => void load()}><RefreshCw size={13} />Refresh</button></div>
    {note && <p className="share-note" role="status">{note}</p>}
    <InlineError error={error} />
    {code === 'NOT_CONNECTED' && onMachines && <div><button type="button" className="button" onClick={onMachines}>Open Machines</button></div>}
    {!error && <section aria-label="Working links"><h3 className="share-links-title">Working links</h3>
      {list.active.length === 0 ? <p className="muted">No working links.</p> : <ul className="share-link-list">{list.active.map(row)}</ul>}
      {list.truncated && <p className="muted small">Kiln Cloud has more working links than it lists. Revoke some, then refresh.</p>}</section>}
    {!error && list.history.length > 0 && <section aria-label="Ended links"><h3 className="share-links-title">Recently ended</h3><ul className="share-link-list">{list.history.map(row)}</ul>
      {list.olderHistory && <p className="muted small">Older ended links aren’t listed. They can’t be opened any more.</p>}</section>}
  </div>;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Receiving

type Inspected = { handle: string; host: string; state?: never };
type Inspection = Promise<Inspected | { error: string }>;
export type SharedStart = { kind: 'reading'; id: number; result: Inspection } | { kind: 'clipboard' } | { kind: 'enter' } | { kind: 'file' };
let nextPaste = 0;
/** Hand the text to main immediately. The dialog owns the pending reply, so closing it wins even during a paste or drop. */
export async function readShareLink(text: string): Promise<SharedStart> {
  const result = api<Inspected>('share.inspect', { text }).catch(e => ({ error: errorText(e) }));
  return { kind: 'reading', id: ++nextPaste, result };
}
export const sharedStartKey = (start: SharedStart) => start.kind === 'reading' ? start.id : start.kind;
type Received = {
  handle: string; state: 'ready'; from: 'link' | 'file'; host: string; title: string; description: string; tags: string[]; licence: string; source: string;
  sharedAt: number; expiresAt: number | null; restricted: boolean; content: string; files: FileRow[]; invocation: Invocation; findings: Finding[]; problems: string[]; collection: string;
};
type Step =
  | { name: 'enter' } | { name: 'reading' } | { name: 'read'; handle: string; host: string } | { name: 'opening' } | { name: 'retry'; handle: string }
  | { name: 'email'; handle: string; emailCodes: boolean } | { name: 'code'; handle: string; email: string; retryAt: number }
  | { name: 'preview'; value: Received } | { name: 'gone'; message: string } | { name: 'saved'; itemId: string; title: string; collection: string };

type OpenResult = Received | { state: 'code'; handle: string; emailCodes: boolean; reverify: boolean }
  | { state: 'expired' | 'revoked' | 'unavailable'; handle: string; message: string };

function discard(handle: string) { void api('share.discard', { handle }).catch(() => {}); }

/** One dialog owns one handle. Only the main process knows whether a retry can still use an email confirmation. */
export function SharedLinkDialog({ start, onClose, onSaved }: { start: SharedStart; onClose: () => void; onSaved: (itemId: string) => void }) {
  const [step, setStep] = useState<Step>(start.kind === 'reading' ? { name: 'reading' } : { name: 'enter' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [link, setLink] = useState('');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [now, setNow] = useState(Date.now());
  const handleRef = useRef<string | null>(null);
  const closed = useRef(false), pending = useRef(false);
  const forget = () => {
    if (handleRef.current) discard(handleRef.current);
    handleRef.current = null;
  };
  const close = () => { closed.current = true; forget(); onClose(); };
  const run = async (work: () => Promise<void>) => {
    if (closed.current || pending.current) return;
    pending.current = true;
    setBusy(true); setError('');
    try { await work(); }
    catch (e) {
      if (closed.current) return;
      const reason = errorCode(e);
      if (reason === 'NOT_FOUND' || reason === 'EXPIRED' || reason === 'PREVIEW_STALE') {
        forget(); setCode(''); setEmail('');
        setStep({ name: 'gone', message: errorText(e) });
      } else {
        if (reason === 'UNAUTHENTICATED' && handleRef.current) {
          setCode('');
          setStep({ name: 'email', handle: handleRef.current, emailCodes: true });
        }
        setError(errorText(e));
      }
    } finally {
      pending.current = false;
      if (!closed.current) setBusy(false);
    }
  };

  // Closing the dialog while the clipboard or file picker is pending must discard even a handle we haven't received yet.
  const read = (source: 'share.inspect' | 'share.fromClipboard' | 'share.importFile' | Inspection, args: object = {}) => run(async () => {
    setLink(current => findsNoLink(current) ? current : '');
    const result = typeof source === 'string' ? await api<Received | Inspected | null>(source, args) : await source;
    if (!result) return;
    if ('error' in result) {
      if (!closed.current) { setStep({ name: 'enter' }); setError(result.error); }
      return;
    }
    if (closed.current) return discard(result.handle);
    forget();
    handleRef.current = result.handle;
    if (result.state === 'ready') setStep({ name: 'preview', value: result });
    else setStep({ name: 'read', handle: result.handle, host: result.host });
  });
  useEffect(() => {
    closed.current = false;
    // The pending guard prevents a second picker or clipboard read during React Strict Mode's setup/cleanup rehearsal.
    if (start.kind === 'reading') void read(start.result);
    if (start.kind === 'clipboard') void read('share.fromClipboard');
    if (start.kind === 'file') void read('share.importFile');
    return () => {
      closed.current = true;
      forget();
    };
  }, []);
  useEffect(() => {
    if (step.name !== 'code') return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [step]);

  const check = (handle: string, result: { handle: string }) => {
    if (closed.current) return false;
    if (handle !== result.handle || handleRef.current !== handle) throw new Error('NOT_FOUND: This shared skill is no longer open. Paste the link again.');
    return true;
  };
  const open = async (handle: string) => {
    setStep({ name: 'opening' });
    try {
      const answer = await api<OpenResult>('share.open', { handle });
      if (!check(handle, answer)) return;
      if (answer.state === 'ready') { setEmail(''); setStep({ name: 'preview', value: answer }); }
      else if (answer.state === 'code') {
        setStep({ name: 'email', handle, emailCodes: answer.emailCodes });
        if (answer.reverify) setError('Please confirm your email again with a new code.');
      } else { forget(); setEmail(''); setStep({ name: 'gone', message: answer.message }); }
    } catch (e) {
      if (!closed.current) setStep({ name: 'retry', handle });
      throw e;
    }
  };
  const sendCode = (handle: string, address: string) => run(async () => {
    const sent = await api<{ handle: string; state: 'code-sent'; retryAfterMs: number }>('share.requestCode', { handle, email: address });
    if (!check(handle, sent)) return;
    if (sent.state !== 'code-sent') throw new Error('Kiln couldn’t request a code. Try again.');
    setCode('');
    const time = Date.now();
    setNow(time);
    setStep({ name: 'code', handle, email: address, retryAt: time + sent.retryAfterMs });
  });
  const confirmCode = (handle: string) => run(async () => {
    const answer = await api<{ handle: string; state: 'verified' }>('share.verifyCode', { handle, code });
    if (!check(handle, answer)) return;
    if (answer.state !== 'verified') throw new Error('Kiln couldn’t confirm your email. Request a new code.');
    setCode('');
    await open(handle);
  });

  const save = (value: Received) => run(async () => {
    try {
      const saved = await api<{ itemId: string; title: string; collection: string }>('share.save', { handle: value.handle, confirm: true });
      if (!closed.current) setStep({ name: 'saved', itemId: saved.itemId, title: saved.title, collection: saved.collection });
    } catch {
      if (!closed.current) {
        setStep({ name: 'enter' });
        setError('Kiln couldn’t confirm the save. Check “Shared with me” before opening the skill again.');
      }
    } finally { forget(); }
  });

  const cancel = <button type="button" className="button" onClick={close}>Cancel</button>;
  return <Modal title="Open a shared skill" subtitle="You don’t need an account. Review the skill before saving a draft. Opening it doesn’t install or run anything." onClose={close} wide>
    <div className="share-panel">
      {step.name === 'enter' && <form className="share-form" onSubmit={event => { event.preventDefault(); void read('share.inspect', { text: link }); }}>
        <Field label="Share link" hint="Paste the whole link, including everything after “#”. Kiln reads it on this computer first."><input value={link} onChange={event => setLink(event.target.value)} disabled={busy} autoComplete="off" spellCheck={false} maxLength={4000} placeholder="https://…/share/#k1.…" autoFocus /></Field>
        <InlineError error={error} />
        <div className="modal-actions"><button type="button" className="button" onClick={() => void read('share.importFile')} disabled={busy}>Open a .kilnskill file…</button><button type="button" className="button" onClick={() => void read('share.fromClipboard')} disabled={busy}>Paste from clipboard</button><button type="submit" className="button primary" disabled={busy || !link.trim()}>Read link</button></div>
      </form>}
      {step.name === 'read' && <div className="share-form">
        <p>This link is from <strong>{step.host}</strong>. Opening it asks Kiln Cloud for the shared skill and checks it on this computer. The sender can see how often the link is opened and downloaded.</p>
        <div className="modal-actions">{cancel}<button type="button" className="button primary" autoFocus disabled={busy} onClick={() => void run(() => open(step.handle))}><Link2 size={15} aria-hidden="true" />Open</button></div>
      </div>}
      {(step.name === 'opening' || step.name === 'reading') && <div className="share-form"><p className="share-loading" role="status"><Loader2 size={16} className="spin" aria-hidden="true" />{step.name === 'reading' ? 'Reading the link on this computer…' : 'Downloading and checking the shared skill…'}</p><div className="modal-actions">{cancel}</div></div>}
      {step.name === 'retry' && <div className="share-form">
        <InlineError error={error} />
        <p>No draft was saved. Retry here or ask the sender for a new link.</p>
        <div className="modal-actions">{cancel}<button type="button" className="button primary" autoFocus disabled={busy} onClick={() => void run(() => open(step.handle))}>Retry download</button></div>
      </div>}
      {step.name === 'email' && <form className="share-form" onSubmit={event => { event.preventDefault(); if (step.emailCodes) void sendCode(step.handle, email.trim()); }}>
        <p><Lock size={15} aria-hidden="true" /> This link is for one email address. Kiln Cloud checks the address you enter. If it matches, its email provider can send you a one-time code. The email won’t include the link or the skill.</p>
        {step.emailCodes ? <Field label="Your email address"><input type="email" value={email} onChange={event => setEmail(event.target.value)} disabled={busy} maxLength={254} spellCheck={false} autoComplete="email" required autoFocus /></Field>
          : <InlineError error="Email codes aren’t available right now. Try again later or contact the sender." />}
        <InlineError error={error} />
        <div className="modal-actions">{cancel}{step.emailCodes ? <button type="submit" className="button primary" disabled={busy || !email.trim()}><MailCheck size={15} aria-hidden="true" />{busy ? 'Requesting code…' : 'Email me a code'}</button>
          : <button type="button" className="button primary" onClick={() => void run(() => open(step.handle))}>Try again</button>}</div>
      </form>}
      {step.name === 'code' && <form className="share-form" onSubmit={event => { event.preventDefault(); void confirmCode(step.handle); }}>
        <p role="status">If <strong>{step.email}</strong> is the address this link is for, look for the latest code from Kiln. Codes expire after 10 minutes.</p>
        <Field label="Code from the email" hint="Eight characters, like ABCD-1234."><input value={code} onChange={event => setCode(event.target.value)} disabled={busy} autoComplete="one-time-code" spellCheck={false} inputMode="text" maxLength={12} required autoFocus /></Field>
        <InlineError error={error} />
        <div className="modal-actions">
          {cancel}
          <button type="button" className="button" disabled={busy || now < step.retryAt} onClick={() => void sendCode(step.handle, step.email)}>{now < step.retryAt ? `Send again in ${Math.ceil((step.retryAt - now) / 1000)} s` : 'Send a new code'}</button>
          <button type="button" className="button" disabled={busy} onClick={() => { setCode(''); setEmail(''); setError(''); setStep({ name: 'email', handle: step.handle, emailCodes: true }); }}>Use another address</button>
          <button type="submit" className="button primary" disabled={busy || code.trim().length < 8}>Confirm</button>
        </div>
      </form>}
      {step.name === 'gone' && <div className="share-form"><div className="share-blocked" role="alert"><Unlink size={16} aria-hidden="true" /><div><strong>This link doesn’t open anything now</strong><p>{step.message}</p></div></div><div className="modal-actions"><button type="button" className="button primary" onClick={close} autoFocus>Close</button></div></div>}
      {step.name === 'preview' && <ReceivedPreview value={step.value} busy={busy} error={error} onSave={() => void save(step.value)} onClose={close} />}
      {step.name === 'saved' && <div className="share-done" role="status">
        <p className="share-done-head"><Check size={18} aria-hidden="true" />Saved “{step.title}” as a draft in {step.collection}.</p>
        <p className="muted">This draft is your own copy. Review it before approving or installing it. The sender can’t change or remove it.</p>
        <div className="modal-actions"><button type="button" className="button" onClick={close}>Close</button><button type="button" className="button primary" autoFocus onClick={() => onSaved(step.itemId)}>Open it</button></div>
      </div>}
    </div>
  </Modal>;
}
/** Text that holds no complete link (a typo to fix) may stay in the field; a complete link never does once Kiln has read it. */
const findsNoLink = (text: string) => !/#k1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}/.test(text);

function ReceivedPreview({ value, busy, error, onSave, onClose }: { value: Received; busy: boolean; error: string; onSave: () => void; onClose: () => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const scripts = value.files.filter(f => f.script || f.native);
  return <div className="share-form share-received">
    <header className="share-received-head"><h3>{value.title}</h3>{value.description && <p>{value.description}</p>}
      <p className="muted small">{value.from === 'file' ? 'From a .kilnskill file' : `From ${value.host}`} · shared {when(value.sharedAt)}{value.expiresAt ? ` · link expires ${when(value.expiresAt)}` : ''}{value.restricted ? ' · email confirmed' : ''}</p>
      <dl className="share-meta"><dt>Licence</dt><dd>{value.licence || 'Unknown'}</dd>{value.source && <><dt>Source</dt><dd><code>{value.source}</code></dd></>}{value.tags.length > 0 && <><dt>Tags</dt><dd>{value.tags.join(', ')}</dd></>}<dt>Starts</dt><dd>{invocationLine(value.invocation)}</dd></dl>
    </header>
    {value.problems.length > 0 && <div className="share-blocked" role="alert"><ShieldAlert size={16} aria-hidden="true" /><div><strong>Kiln won’t save this skill</strong><ul>{value.problems.map(p => <li key={p}>{p}</li>)}</ul></div></div>}
    {scripts.length > 0 && <div className="share-warning" role="note"><TriangleAlert size={16} aria-hidden="true" /><div><strong>It includes {scripts.length === 1 ? 'a file' : `${scripts.length} files`} that can run on a computer</strong><p className="small">{scripts.map(f => f.path).join(', ')}. Kiln never runs {scripts.length === 1 ? 'it' : 'them'}. Read {scripts.length === 1 ? 'it' : 'them'} before you approve or install the skill.</p></div></div>}
    <Findings findings={value.findings} />
    <section aria-label="SKILL.md"><h4>SKILL.md</h4><pre className="share-text" tabIndex={0}>{value.content}</pre></section>
    {value.files.length > 1 && <section aria-label="Files"><h4>Files</h4><ul className="share-files">{value.files.filter(f => f.path !== 'SKILL.md').map((file, index) => <li key={`${index}:${file.path}`}>
      <FileCode2 size={14} aria-hidden="true" /><code>{file.path}</code><span className="muted small">{size(file.size)}</span><FileFlags file={file} />
      {file.preview !== null && file.preview !== undefined ? <button type="button" className="text-button" aria-expanded={open === file.path} onClick={() => setOpen(open === file.path ? null : file.path)}>{open === file.path ? 'Hide' : 'Show'}</button> : <span className="muted small">{file.text ? 'too large to show' : 'not text'}</span>}
      {open === file.path && <pre className="share-text" tabIndex={0}>{file.preview}</pre>}
    </li>)}</ul></section>}
    <InlineError error={error} />
    <p className="muted small">Saving adds an unapproved draft with a new ID to “{value.collection}” in the library open now. Nothing else in your library changes, and the sender can’t update or remove it.</p>
    <div className="modal-actions"><button type="button" className="button" onClick={onClose}>{busy ? 'Close' : 'Cancel'}</button><button type="button" className="button primary" disabled={busy || value.problems.length > 0} onClick={onSave}>{busy ? <><Loader2 size={16} className="spin" aria-hidden="true" />Saving…</> : <><Check size={15} aria-hidden="true" />Save as draft</>}</button></div>
  </div>;
}
