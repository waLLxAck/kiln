/**
 * Kiln Cloud remote requests in Machines (docs/KILN_CLOUD_REQUESTS.md).
 *
 * On the machine that is asked: "Allow remote requests on this machine" (off by default), permissions given to named, verified
 * machines, and each request shown in full before the person confirms it (sender and fingerprint, skill, revision, where it goes,
 * every file with scripts and invocation changes). Confirming ends in a native dialog this window can't answer.
 *
 * On the machine that asks: what this one may ask another, a preview per skill and location with a reason for everything left
 * out, "Request selected" and "Request all eligible", live progress per request, cancelling, verified results, and retrying only
 * from a fresh preview.
 *
 * Everything comes from the main process (`cloudRemote.*`) as display data and single-use preview tokens: no key, ledger,
 * receipt, path or ticket reaches this window.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Ban, Check, Clock, Inbox, Loader2, RefreshCw, Send, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import type { BatchEntryView, BatchView, GrantView, IncomingView, PreviewView, RemoteView, ReviewFile } from '../../../packages/cloud/remote';
import type { CloudMachine } from '../../../packages/cloud/view';
import { api } from './api';
import { InlineError, Modal } from './components';
import { LineDiff } from './Diff';
import './sharing.css';
import './cloud-sync.css';
import './remote.css';

type Busy = (action: () => Promise<unknown>, message?: string) => Promise<void>;
type Location = 'agents' | 'claude' | 'codex' | 'copilot';
const LOCATIONS: Location[] = ['agents', 'claude', 'codex', 'copilot'];
const LOCATION: Record<Location, string> = { agents: 'Agents', claude: 'Claude Code', codex: 'Codex', copilot: 'GitHub Copilot' };
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^[A-Z_]+: /, '');
const short = (hash: string | null | undefined) => hash ? hash.slice(0, 8) : '—';
const until = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const minutesLeft = (ms: number) => { const m = Math.max(0, Math.round((ms - Date.now()) / 60_000)); return m < 1 ? 'less than a minute' : `${m} min`; };
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const actionsText = (actions: string[], locations: { name: string }[] | string[] | null) => [
  actions.includes('inventory.refresh') ? 'refresh its shared inventory' : '',
  actions.includes('skill.install') ? `install published skills${locations ? ` into ${locations.map(l => typeof l === 'string' ? LOCATION[l as Location] ?? l : l.name).join(', ')}` : ''}` : '',
].filter(Boolean).join(' and ');

/** Why a cell of the preview is left out. */
const SKIP: Record<string, string> = {
  offline: 'That machine isn’t connected now', 'no-grant': 'No permission from that machine', 'not-allowed': 'Its permission doesn’t include installs',
  'location-not-allowed': 'Not allowed into this location', 'item-not-allowed': 'Not allowed for this skill', 'not-published': 'Not published to Kiln Cloud',
  withdrawn: 'Withdrawn in Kiln Cloud', unverified: 'Published revision can’t be verified', 'no-inventory': 'That machine doesn’t share its skills',
  'stale-inventory': 'Out of date. Request an inventory refresh.', 'other-library': 'It uses another library', 'no-facts': 'It doesn’t say where it wants skills',
  'location-not-shared': 'It doesn’t share this location', 'not-shared': 'It may have left this skill out', 'not-wanted': 'Not marked as wanted there', removed: 'Removed there on purpose',
  edited: 'Edited there', unmanaged: 'Not Kiln’s copy there', 'name-taken': 'Another skill uses that folder', 'blocked-here': 'This build can’t send installs',
  'not-previewed': 'Not in the preview', changed: 'Changed since the preview', scope: 'Not covered by its permission', invalid: 'Couldn’t be prepared',
  DUPLICATE: 'Already sent', STALE: 'The library changed', CLOCK: 'This computer’s clock is off', EXPIRED: 'Expired before it was sent', TARGET: 'That machine’s keys changed',
  GRANT: 'Its permission changed', SCOPE: 'Not covered by its permission', OFFLINE: 'That machine disconnected', BUSY: 'Too many requests waiting there',
};
/** The other machine's or Kiln Cloud's reason, for a request that didn't succeed. */
const REASON: Record<string, string> = {
  ...SKIP,
  declined: 'Declined there', disabled: 'Remote requests are off there', 'not-allowed': 'Not allowed there (permission revoked, or sharing off)', expired: 'Expired',
  unverified: 'Couldn’t be verified there, or needs review there', 'not-current': 'No longer the current release', withdrawn: 'Withdrawn in Kiln Cloud',
  unmapped: 'That location isn’t set up there', changed: 'The copy there changed', unmanaged: 'The copy there isn’t Kiln’s', incompatible: 'That machine can’t accept it (its build, or the skill)',
  interrupted: 'Interrupted before anything was written', error: 'Failed there', cancelled: 'Cancelled', reconnected: 'That machine reconnected', offline: 'That machine went offline',
  unanswered: 'No answer from that machine', grant: 'Permission revoked', replaced: 'Permission replaced', removed: 'A machine was removed', reset: 'The library started fresh',
};
const STATUS: Record<BatchEntryView['status'], string> = {
  sending: 'Sending', 'skipped-here': 'Not sent', sent: 'Sent', received: 'Waiting for confirmation there', applying: 'Applying', verified: 'Verified',
  skipped: 'Skipped', declined: 'Declined', failed: 'Failed', cancelled: 'Cancelled', expired: 'Expired', revoked: 'Revoked', unverified: 'Can’t be verified', refused: 'Refused',
};
const tone = (status: BatchEntryView['status']) => status === 'verified' ? 'ok' : ['failed', 'unverified', 'refused'].includes(status) ? 'bad' : ['skipped', 'declined', 'cancelled', 'expired', 'revoked', 'skipped-here'].includes(status) ? 'warn' : 'info';

const RemoteContext = createContext<{ view: RemoteView | null; error: string; reload(): void }>({ view: null, error: '', reload() {} });
const useRemote = () => useContext(RemoteContext);

/** One snapshot across the menu, inbox and sender. Discard replies that raced another load or account change. */
export function RemoteProvider({ identity, children }: { identity?: string; children: ReactNode }) {
  const [snapshot, show] = useState<{ identity: string; view: RemoteView } | null>(null);
  const sequence = useRef(0);
  const [error, fail] = useState('');
  const load = useCallback(async () => {
    if (!identity) return;
    const seq = ++sequence.current;
    try {
      const view = await api<RemoteView>('cloudRemote.view');
      if (sequence.current === seq) { show({ identity, view }); fail(''); }
    } catch (e) { if (sequence.current === seq) { show(null); fail(errorText(e)); } }
  }, [identity]);
  useEffect(() => {
    fail('');
    if (!identity) { show(null); return; }
    void load();
    const changed = () => void load();
    window.addEventListener('kiln:cloud-changed', changed);
    const timer = window.setInterval(changed, 15_000);
    return () => { sequence.current++; window.removeEventListener('kiln:cloud-changed', changed); window.clearInterval(timer); };
  }, [load, identity]);
  // A native dialog may return after another action. Read the current state instead of replaying its snapshot.
  return <RemoteContext.Provider value={{ view: snapshot && snapshot.identity === identity ? snapshot.view : null, error, reload: () => void load() }}>{children}</RemoteContext.Provider>;
}

// ---------------------------------------------------------------------------------------------------------------------------
// On the machine that is asked

/** Requests waiting here, above the Machines view. Each opens its review. */
export function RemoteInbox({ onReview, onMessage }: { onReview: () => void; onMessage: (message: string) => void }) {
  const { view, reload } = useRemote();
  const [open, setOpen] = useState<string | null>(null);
  const incoming = view?.incoming ?? [];
  const shown = incoming.find(r => r.op === open);
  if (!incoming.length && !shown) return null;
  return <div className="remote-inbox" role="region" aria-label="Requests from your other machines">
    {incoming.map(r => <div key={r.op} className="remote-request">
      <Inbox size={15} aria-hidden="true" />
      <span className="remote-request-text"><b>{r.from.name}</b> asks to {r.install ? <>{r.install.operation === 'replace' ? 'update' : 'install'} <b>{r.install.title}</b> into {r.install.locationName}</> : 'refresh this machine’s shared inventory'}
        <small> · {phaseText(r)} · expires in {minutesLeft(r.expiresAt)}</small></span>
      <button className="button" onClick={() => setOpen(r.op)}>Review…</button>
    </div>)}
    {shown && <IncomingDialog request={shown} onClose={() => setOpen(null)} onReview={() => { setOpen(null); onReview(); }} onDone={(_next, message) => { reload(); setOpen(null); if (message) onMessage(message); }} />}
  </div>;
}
const phaseText = (r: IncomingView) => ({ checking: 'checking', review: 'review it here first', paused: 'paused', ready: 'ready to review', confirming: 'confirming', applying: 'applying' })[r.phase];

function IncomingDialog({ request: r, onClose, onReview, onDone }: { request: IncomingView; onClose: () => void; onReview: () => void; onDone: (view: RemoteView, message?: string) => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [open, setOpen] = useState<string | null>(null);
  const i = r.install;
  const changed = i?.files.filter(f => f.change !== 'same') ?? [];
  const file = i?.files.find(f => f.path === (open ?? changed[0]?.path));
  const run = async (method: string, input: unknown, message?: (next: RemoteView) => string | undefined) => {
    setBusy(true); setError('');
    try { const next = await api<RemoteView>(method, input); onDone(next, message?.(next)); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const invChanged = i?.invocation?.before && (i.invocation.before.claude !== i.invocation.after.claude || i.invocation.before.codex !== i.invocation.after.codex);
  const done = (next: RemoteView) => {
    const recent = next.recent.find(x => x.op === r.op);
    if (!recent) return undefined;
    if (recent.outcome === 'installed') return 'Installed and verified';
    if (recent.outcome === 'refreshed') return 'Inventory refreshed';
    return recent.reason ? REASON[recent.reason] ?? recent.reason : recent.outcome;
  };
  return <Modal title={i ? `${i.operation === 'replace' ? 'Update' : 'Install'} “${i.title}” on this machine?` : 'Refresh the shared inventory?'} subtitle={`Asked by ${r.from.name} · fingerprint ${r.from.keyId} · expires in ${minutesLeft(r.expiresAt)}`} onClose={onClose} wide>
    <div className="share-form remote-review">
      <p className="share-info"><ShieldCheck size={15} aria-hidden="true" />Signed by {r.from.name}, a machine you verified, and allowed by the permission you gave it. Check that {r.from.name} shows <code>{r.from.keyId}</code>. Nothing happens unless you confirm here and in the dialog that follows.</p>
      {!i && <p>Send the same skills and locations you already share. This won’t change your sharing choices or install anything.</p>}
      {r.note && <p className="share-info warn"><AlertTriangle size={15} aria-hidden="true" />{r.note}</p>}
      {i && <ul className="csync-meta">
        <li><b>Skill</b>: {i.title} · revision <code>{i.revision}</code> · release <code>{i.releaseId}</code></li>
        <li><b>Into</b>: {i.locationName}{i.folder ? <> · folder <code>{i.folder}</code></> : ''}{i.operation ? ` · ${i.operation === 'replace' ? `replaces revision ${short(i.replaces)}` : 'a new install'}` : ''}</li>
        {i.operation && <li><b>Files</b>: {i.files.filter(f => f.change === 'added').length} added, {i.files.filter(f => f.change === 'changed').length} changed, {i.files.filter(f => f.change === 'removed').length} removed · {size(i.totalBytes)}</li>}
      </ul>}
      {i && (i.scripts > 0 || i.natives > 0) && <p className="share-info warn"><AlertTriangle size={15} aria-hidden="true" />{i.scripts > 0 && `${i.scripts} script file${i.scripts === 1 ? '' : 's'} added or changed. An agent may run ${i.scripts === 1 ? 'it' : 'them'}. `}{i.natives > 0 && `${i.natives} native program file${i.natives === 1 ? '' : 's'} added or changed.`}</p>}
      {i?.invocation && !i.invocation.before && <p className="share-info">An agent can act on the instructions in this skill. Claude {i.invocation.after.claude ? 'may' : 'may not'} invoke it automatically. Codex {i.invocation.after.codex ? 'may' : 'may not'} invoke it automatically.</p>}
      {invChanged && <p className="share-info warn"><AlertTriangle size={15} aria-hidden="true" />Automatic invocation · Claude {i!.invocation!.before!.claude ? 'may' : 'may not'} → {i!.invocation!.after.claude ? 'may' : 'may not'} invoke it on its own. Codex {i!.invocation!.before!.codex ? 'may' : 'may not'} → {i!.invocation!.after.codex ? 'may' : 'may not'}.</p>}
      {i && i.files.length > 0 && <div className="csync-diff">
        <ul className="csync-files" aria-label="Files">{i.files.map(f => <li key={f.path}><button type="button" className={`${f.change} ${file?.path === f.path ? 'on' : ''}`} onClick={() => setOpen(f.path)}>
          <span className={`csync-fstate ${f.change}`}>{f.change === 'same' ? '=' : f.change === 'added' ? '+' : f.change === 'removed' ? '−' : '~'}</span><code>{f.path}</code>{f.script && <span className="share-flag warn">script</span>}{f.native && <span className="share-flag warn">program</span>}
        </button></li>)}</ul>
        <div className="csync-filediff" aria-live="polite"><FileView file={file} /></div>
      </div>}
      {r.phase === 'review' && <p className="muted small">Review and approve this revision in Skills in Kiln Cloud as usual. Kiln never approves or installs anything on its own. Then come back and continue: the request is checked again.</p>}
      <InlineError error={error} />
      <div className="modal-actions">
        <button className="button" disabled={busy} onClick={() => void run('cloudRemote.decline', { op: r.op }, () => 'Declined')}><Ban size={15} />Decline</button>
        <span className="fleet-grow" />
        {r.phase === 'review' && <button className="button" onClick={onReview}>Open Skills in Kiln Cloud</button>}
        {(r.phase === 'review' || r.phase === 'paused') && <button className="button" disabled={busy} onClick={() => void run('cloudRemote.continue', { op: r.op })}><RefreshCw size={15} />{r.phase === 'review' ? 'Continue' : 'Check again'}</button>}
        {(r.phase === 'ready' || r.phase === 'confirming' || r.phase === 'applying') && <button className="button primary" disabled={busy || r.phase !== 'ready'} onClick={() => void run('cloudRemote.confirm', { op: r.op, intent: i?.intent ?? null }, done)}>
          {busy || r.phase !== 'ready' ? <Loader2 size={15} className="spin" /> : <Check size={15} />}{i ? i.operation === 'replace' ? 'Update…' : 'Install…' : 'Refresh inventory…'}</button>}
      </div>
    </div>
  </Modal>;
}
function FileView({ file }: { file: ReviewFile | undefined }) {
  if (!file) return <p className="muted">No files differ.</p>;
  if (file.change === 'same') return <p className="muted">Unchanged.</p>;
  if (file.change === 'removed' && file.before === undefined) return <p className="muted">Removed by this revision.</p>;
  if (file.before === undefined || (file.after === undefined && file.change !== 'removed')) return <p className="muted">{file.text ? file.truncated ? 'Too large to show here' : 'The previous text isn’t available here' : 'A binary file'}: {size(file.size)}.</p>;
  return <LineDiff before={file.before} after={file.after ?? ''} names={{ before: 'before', after: 'after' }} />;
}

/** "Remote requests…" from the Kiln Cloud menu: the switch, permissions given, and what happened lately. */
export function RemoteSettings({ machines, onClose, onMessage }: { machines: CloudMachine[]; onClose: () => void; onMessage: (message: string) => void }) {
  const { view, reload, error: loadError } = useRemote();
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [granting, setGranting] = useState(false);
  const run = async (method: string, input: unknown, message?: string) => {
    setBusy(true); setError('');
    try { await api<RemoteView>(method, input); reload(); if (message) onMessage(message); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const others = machines.filter(m => !m.self && m.status === 'trusted');
  return <Modal title="Remote requests" subtitle="What your other machines may ask this one for" onClose={onClose} wide>
    {loadError ? <><InlineError error={loadError} /><button className="button" onClick={reload}>Try again</button></> : !view ? <p className="csync-loading" role="status"><Loader2 size={16} className="spin" aria-hidden="true" />Reading…</p> : <div className="share-form">
      <label className="share-check remote-switch"><input type="checkbox" checked={view.enabled} disabled={!view.enabled && (busy || !view.online || view.status !== 'ready')} onChange={e => void run('cloudRemote.setEnabled', { enabled: e.target.checked }, e.target.checked ? undefined : 'Remote requests are off on this machine')} />
        <span><b>Allow remote requests on this machine</b><small>Off by default. Turning it off stops new requests immediately, even offline. Existing permissions resume if you turn it back on. Work already started may finish.</small></span></label>
      {(view.status === 'unavailable' || view.status === 'waiting') && <p className="share-info warn"><ShieldAlert size={15} aria-hidden="true" />{view.reason}</p>}
      {view.status === 'ready' && !view.online && <p className="muted small">Connect to Kiln Cloud to grant permissions. You can still disable requests or revoke permissions here.</p>}
      {view.notice && <p className="share-info warn"><AlertTriangle size={15} aria-hidden="true" />{view.notice}</p>}
      <p className={`share-info ${view.writes?.allowed ? '' : 'warn'}`}>{view.writes?.allowed ? <ShieldCheck size={15} aria-hidden="true" /> : <ShieldAlert size={15} aria-hidden="true" />}
        {view.writes ? view.writes.allowed ? `Remote installs require your approval. ${view.writes.reason}` : `Only inventory refreshes are available. Installs require a signed build and verified updates on both machines. ${view.writes.reason}` : 'Checking this copy of Kiln…'}</p>
      {view.enabled && <p className="muted small">Receiving: {receiverText(view)}{view.gateOpen ? ' · ready for install requests' : ''}</p>}
      <div><h3>Permissions this machine gave</h3>
        {view.issued.length ? <ul className="remote-grants">{view.issued.map(g => <GrantRow key={g.grantId} grant={g} busy={busy} onRevoke={() => void run('cloudRemote.revoke', { grantId: g.grantId }, `Revoked ${g.name}’s permission`)} />)}</ul>
          : <p className="muted small">None. Without a permission, no machine can ask this one anything.</p>}
        <button className="button" disabled={busy || !view.enabled || view.receiver.state !== 'receiving' || !others.length} title={!others.length ? 'Trust and verify another machine first' : undefined} onClick={() => setGranting(true)}><ShieldCheck size={15} />Give a machine permission…</button>
      </div>
      {view.recent.length > 0 && <div><h3>Recent requests here</h3><ul className="csync-results">{view.recent.map(e => <li key={e.op}>{e.outcome === 'installed' || e.outcome === 'refreshed' ? <Check size={13} /> : <X size={13} />}{' '}
        {e.action === 'skill.install' ? `${e.title ?? 'Skill'}${e.location ? ` into ${LOCATION[e.location]}` : ''}` : 'Refresh inventory'} · {e.outcome}{e.reason ? ` (${REASON[e.reason] ?? e.reason})` : ''} · {machines.find(m => m.id === e.from)?.name ?? 'another machine'} · {until(e.at)} <code title={e.op}>{short(e.op)}</code></li>)}</ul></div>}
      <InlineError error={error} />
      <div className="modal-actions"><button className="button" onClick={onClose}>Close</button></div>
      {granting && view.enabled && <GrantDialog view={view} machines={others} onClose={() => setGranting(false)} onDone={next => { reload(); setGranting(false); if (next.issued.some(g => g.confirmed && !view.issued.some(old => old.grantId === g.grantId))) onMessage('Permission given'); }} />}
    </div>}
  </Modal>;
}
const receiverText = (view: RemoteView) => ({ receiving: 'connected', offline: 'offline', opening: 'connecting', stopped: 'stopped', disabled: 'off', blocked: `Kiln Cloud refuses requests now (${view.receiver.reason === 'PAYMENT_REQUIRED' ? 'subscription needed' : view.receiver.reason === 'PAUSED' ? 'paused' : view.receiver.reason ?? 'blocked'})` })[view.receiver.state];
function GrantRow({ grant: g, busy, onRevoke }: { grant: GrantView; busy: boolean; onRevoke: () => void }) {
  return <li className="remote-grant"><span><b>{g.name}</b> <code>{g.keyId}</code> may {actionsText(g.actions, g.locations)} · until {until(g.expiresAt)}{g.confirmed ? '' : ' · not confirmed by Kiln Cloud yet'}</span>
    <button className="button danger-text" disabled={busy} onClick={onRevoke}>Revoke</button></li>;
}
function GrantDialog({ view, machines, onClose, onDone }: { view: RemoteView; machines: CloudMachine[]; onClose: () => void; onDone: (view: RemoteView) => void }) {
  const [deviceId, setDeviceId] = useState(machines[0]?.id ?? ''), [refresh, setRefresh] = useState(true), [install, setInstall] = useState(false), [lifetime, setLifetime] = useState<'1h' | '1d' | '7d' | '30d'>('7d');
  const [chosen, setChosen] = useState<Partial<Record<Location, string>>>({}), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const targets = view.targets;
  const locations = Object.entries(chosen).filter(([, t]) => t).map(([location, targetId]) => ({ location, targetId }));
  const submit = async () => {
    setBusy(true); setError('');
    try { onDone(await api<RemoteView>('cloudRemote.grant', { deviceId, refresh, install, locations: install ? locations : [], lifetime })); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return <Modal title="Give a machine permission" subtitle="Only this machine receives requests. You confirm every request here." onClose={onClose}>
    <div className="share-form">
      <label className="field"><span>Machine</span><select value={deviceId} onChange={e => setDeviceId(e.target.value)}>{machines.map(m => <option key={m.id} value={m.id}>{m.name} · {m.keyId}</option>)}</select></label>
      <label className="share-check"><input type="checkbox" checked={refresh} onChange={e => setRefresh(e.target.checked)} />Ask to refresh the inventory this machine already shares</label>
      <label className="share-check"><input type="checkbox" checked={install} disabled={!view.writes?.allowed} onChange={e => setInstall(e.target.checked)} />Ask to install or update published skills{!view.writes?.allowed && ' (blocked on this copy of Kiln)'}</label>
      {view.issued.some(g => g.deviceId === deviceId) && <p className="share-info warn">This replaces the permission you previously gave that machine.</p>}
      {install && <fieldset className="csync-approve"><legend>Only into these personal locations</legend>
        {LOCATIONS.map(l => {
          const options = targets.filter(t => t.location === l);
          return options.length > 1 ? <label key={l} className="field"><span>{LOCATION[l]}</span>
            <select value={chosen[l] ?? ''} onChange={e => setChosen({ ...chosen, [l]: e.target.value })}><option value="">Don’t allow</option>
              {options.map(t => <option key={t.targetId} value={t.targetId}>{t.name}</option>)}
            </select></label> : <label key={l} className="share-check"><input type="checkbox" disabled={!options.length} checked={Boolean(options[0] && chosen[l] === options[0].targetId)} onChange={e => setChosen({ ...chosen, [l]: e.target.checked ? options[0]?.targetId : undefined })} />{options[0]?.name ?? LOCATION[l] + ' · not set up here'}</label>;
        })}
        <p className="muted small">Only locally approved revisions you mark as wanted can be installed. Kiln skips edited, removed or unmanaged copies.</p>
        <p className="muted small">For skills you share, your encrypted inventory also includes approved revisions, wanted locations, removed copies and which copies Kiln manages. Other trusted machines in your account can read it.</p>
      </fieldset>}
      <label className="field"><span>For</span><select value={lifetime} onChange={e => setLifetime(e.target.value as typeof lifetime)}><option value="1h">One hour</option><option value="1d">One day</option><option value="7d">Seven days</option><option value="30d">Thirty days</option></select></label>
      <InlineError error={error} />
      <div className="modal-actions"><button className="button" onClick={onClose}>Cancel</button><button className="button primary" disabled={busy || !machines.some(m => m.id === deviceId) || (!refresh && !install) || (install && (!view.writes?.allowed || !locations.length || locations.some(l => !targets.some(t => t.location === l.location && t.targetId === l.targetId))))} onClick={() => void submit()}>{busy ? <Loader2 size={15} className="spin" /> : <ShieldCheck size={15} />}Give permission…</button></div>
    </div>
  </Modal>;
}

// ---------------------------------------------------------------------------------------------------------------------------
// On the machine that asks

/** The selected machine's header: what each of the two may ask the other, the requests to it, and asking. */
export function RemoteMachineBar({ machine, perform, onMessage }: { machine: CloudMachine; perform: Busy; onMessage: (message: string) => void }) {
  const { view, reload } = useRemote();
  const [sending, setSending] = useState<{ retryBatch?: string } | null>(null);
  const held = view?.held.find(g => g.deviceId === machine.id) ?? null;
  const given = view?.issued.find(g => g.deviceId === machine.id) ?? null;
  const batches = view?.batches.filter(b => b.deviceId === machine.id) ?? [];
  const ask = () => void perform(async () => { await api('cloudRemote.refreshRequest', { deviceId: machine.id }); reload(); });
  const installs = held?.actions.includes('skill.install');
  const canSend = Boolean(held?.online && installs && view?.writes?.allowed);
  if (!view || view.status === 'off') return null;
  return <div className="remote-sender">
    <div className="remote-toolbar">
      <div className="remote-direction">
        <b><ShieldCheck size={14} />Requests to {machine.name}</b>
        {held ? <span>You can ask {machine.name} to {actionsText(held.actions, held.locations)}{held.restricted ? ' (some skills)' : ''} until {until(held.expiresAt)}.{!held.online && ' Waiting for that machine to connect.'}</span>
          : <span>View only. On {machine.name}, open Kiln Cloud → Remote requests to give this machine permission.</span>}
        {given && <small>{machine.name} can ask this machine to {actionsText(given.actions, given.locations)}.</small>}
      </div>
      {held?.actions.includes('inventory.refresh') && <button className="button" disabled={!held.online} onClick={ask}><RefreshCw size={14} />Request inventory refresh</button>}
      {installs && <button className="button primary" disabled={!canSend} onClick={() => setSending({})}><Send size={14} />Preview installs…</button>}
    </div>
    {installs && view.writes && !view.writes.allowed && <p className="share-info warn"><ShieldAlert size={15} />Installs require a signed build and verified updates on both machines. {view.writes.reason}</p>}
    {batches.length > 0 && <div className="remote-batches">{batches.map(b => <BatchPanel key={b.id} batch={b} onRetry={canSend ? () => setSending({ retryBatch: b.id }) : undefined} onChange={reload} onMessage={onMessage} />)}</div>}
    {sending && canSend && <SendDialog machine={machine} retryBatch={sending.retryBatch} onClose={() => setSending(null)} onSent={() => { reload(); setSending(null); }} />}
  </div>;
}
function BatchPanel({ batch, onRetry, onChange, onMessage }: { batch: BatchView; onRetry?: () => void; onChange: (view: RemoteView) => void; onMessage: (message: string) => void }) {
  const [error, setError] = useState('');
  const call = (method: string, input: unknown) => void api<RemoteView>(method, input).then(onChange, e => setError(errorText(e)));
  const retry = batch.entries.filter(e => e.status === 'failed' && e.retryable && e.action === 'skill.install').map(e => e.key);
  const counts = batch.entries.reduce<Record<string, number>>((acc, e) => ({ ...acc, [e.status]: (acc[e.status] ?? 0) + 1 }), {});
  return <section className="remote-batch" aria-label={`Requests to ${batch.name}`}>
    <header><b>Requests to {batch.name}</b><small>{Object.entries(counts).map(([s, n]) => `${n} ${STATUS[s as BatchEntryView['status']].toLowerCase()}`).join(' · ')}</small>
      <span className="fleet-grow" />
      {batch.entries.some(e => e.cancellable) && <button className="text-button" onClick={() => call('cloudRemote.cancelBatch', { batch: batch.id })}>Cancel waiting</button>}
      {onRetry && retry.length > 0 && <button className="text-button" title="Opens a fresh preview: nothing old is sent again" onClick={onRetry}>Retry failed ({retry.length})…</button>}
      {batch.done && <button className="icon-button" aria-label="Dismiss" onClick={() => { call('cloudRemote.dismissBatch', { batch: batch.id }); onMessage('Dismissed'); }}><X size={13} /></button>}
    </header>
    <ul>{batch.entries.map(e => <li key={e.key} className={`remote-entry ${tone(e.status)}`}>
      <span className={`csync-state ${tone(e.status)}`}>{e.status === 'applying' || e.status === 'sending' ? <Loader2 size={11} className="spin" /> : e.status === 'received' ? <Clock size={11} /> : null}{STATUS[e.status]}</span>
      <span>{e.title}{e.location ? ` · ${LOCATION[e.location]}` : ''}</span>
      <div><small>{e.detail ?? (e.reason ? (e.status === 'skipped-here' ? SKIP[e.reason] : REASON[e.reason]) ?? e.reason : '')}</small>
        {e.result && <details className="remote-proof"><summary>Signed result</summary>
          <div>Verified signer <code>{e.result.keyId}</code> · {until(e.result.completedAt)}</div>
          <div>Request <code>{e.op}</code></div>
          {e.result.revision && <div>Revision <code>{e.result.revision}</code></div>}
          {e.result.rendered && <div>Installed content <code>{e.result.rendered}</code></div>}
          {e.result.receiptDigest && <div>Receipt digest <code>{e.result.receiptDigest}</code></div>}
          {e.result.generation != null && <div>Inventory generation {e.result.generation}</div>}
        </details>}
      </div>
      {e.cancellable && e.op && <button className="text-button" onClick={() => call('cloudRemote.cancel', { op: e.op })}>Cancel</button>}
    </li>)}</ul>
    <InlineError error={error} />
  </section>;
}

function SendDialog({ machine, retryBatch, onClose, onSent }: { machine: CloudMachine; retryBatch?: string; onClose: () => void; onSent: (view: RemoteView) => void }) {
  const [preview, setPreview] = useState<PreviewView | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set()), [text, setText] = useState('');
  const sequence = useRef(0);
  const load = useCallback(async (reason = '') => {
    const seq = ++sequence.current;
    setPreview(null); setError('');
    try {
      const next = await api<PreviewView>('cloudRemote.preview', { deviceId: machine.id, ...(retryBatch ? { retryBatch } : {}) });
      if (seq !== sequence.current) return;
      setPreview(next); setError(reason);
      setSelected(new Set(retryBatch ? next.rows.flatMap(r => r.cells.filter(c => c.status === 'eligible').map(c => c.key)) : []));
    } catch (e) { if (seq === sequence.current) setError(errorText(e)); }
  }, [machine.id, retryBatch]);
  useEffect(() => { void load(); return () => { sequence.current++; }; }, [load]);
  const rows = (preview?.rows ?? []).filter(r => !text || `${r.title} ${r.name}`.toLowerCase().includes(text.toLowerCase()));
  const eligible = rows.flatMap(r => r.cells.filter(c => c.status === 'eligible').map(c => c.key));
  const chosen = eligible.filter(k => selected.has(k));
  const columns = LOCATIONS.filter(l => !retryBatch || preview?.rows.some(r => r.cells.some(c => c.location === l)));
  const send = async (keys: string[]) => {
    if (!preview || !keys.length) return;
    setBusy(true); setError('');
    try { onSent(await api<RemoteView>('cloudRemote.send', { token: preview.token, keys, confirm: true })); }
    catch (e) { await load(errorText(e)); }
    finally { setBusy(false); }
  };
  const toggle = (key: string) => { const next = new Set(selected); if (next.has(key)) next.delete(key); else next.add(key); setSelected(next); };
  return <Modal title={`Request installs on ${machine.name}`} subtitle={retryBatch ? 'Only failed locations are shown. Review the current published revisions before sending new requests.' : 'Each selection asks for one published revision in one personal location. Someone must confirm each request on that machine.'} onClose={onClose} wide>
    {!preview ? error ? <><InlineError error={error} /><button className="button" onClick={() => void load()}>Check again</button></> : <p className="csync-loading" role="status"><Loader2 size={16} className="spin" aria-hidden="true" />Checking published skills and {machine.name}’s list…</p> : <div className="share-form">
      <p className={`share-info ${preview.online && preview.inventory && !preview.inventory.stale ? '' : 'warn'}`}>
        {!preview.grant ? `${machine.name} hasn’t given this machine permission to ask it.` : !preview.online ? `${machine.name} isn’t connected now: requests can only be sent while it is.` : `${machine.name} is connected.`}
        {preview.inventory ? ` Its list of skills is from ${new Date(preview.inventory.reportedAt).toLocaleString()}${preview.inventory.stale ? ' and out of date' : ''}${preview.inventory.facts ? '' : ' · No wanted locations were shared'}.` : ' It shares no list of skills.'}
        {!preview.writes.allowed && ` ${preview.writes.reason}`}</p>
      <label className="fleet-search"><input aria-label="Filter by name" placeholder="Filter by name" value={text} maxLength={200} onChange={e => setText(e.target.value)} /></label>
      <div className="csync-card"><table className="csync-grid remote-plan" aria-label={`Install requests for ${machine.name}`}>
        <thead><tr><th>Skill</th><th>Published</th>{columns.map(l => <th key={l}>{LOCATION[l]}</th>)}</tr></thead>
        <tbody>{rows.map(r => <tr key={r.itemId}>
          <th scope="row">{r.title}{r.title !== r.name && <> <code>{r.name}</code></>}{r.review && <span className="csync-flag" title={`${machine.name} hasn’t approved this revision: it reviews it there first`}>review there</span>}{r.newerHere && <span className="csync-flag" title="You approved a newer revision here: publish it first to offer it">newer here</span>}</th>
          <td>{r.release ? <code title={`Revision ${r.release.revision} · Release ${r.release.releaseId}`}>{short(r.release.revision)}</code> : <span className="muted">{r.published === 'withdrawn' ? 'withdrawn' : r.published === 'unverified' ? 'can’t verify' : 'not published'}</span>}</td>
          {columns.map(l => {
            const c = r.cells.find(cell => cell.location === l);
            if (!c) return <td key={l}>—</td>;
            return <td key={c.key} className={`remote-cell ${c.status}`}>
            {c.status === 'eligible' ? <label className="share-check"><input type="checkbox" checked={selected.has(c.key)} onChange={() => toggle(c.key)} aria-label={`${c.operation === 'replace' ? 'Update' : 'Install'} ${r.title} in ${LOCATION[c.location as Location]}`} />{c.operation === 'replace' ? 'Update' : 'Install'}</label>
              : c.status === 'current' ? <span className="csync-state ok">Up to date</span>
              : <span className="muted small" title={priorText(c.prior)}>{SKIP[c.reason ?? ''] ?? c.reason}</span>}
            {c.status === 'eligible' && <small className="muted">{priorText(c.prior)}</small>}
          </td>; })}
        </tr>)}</tbody>
      </table>{!rows.length && <p className="fleet-empty-row">No matching skills in this library.</p>}</div>
      <InlineError error={error} />
      <div className="modal-actions">
        <button className="button" onClick={onClose}>Cancel</button>
        <button className="button" onClick={() => void load()} disabled={busy}><RefreshCw size={15} />Check again</button>
        <span className="fleet-grow" />
        <button className="button" disabled={busy || !eligible.length} onClick={() => void send(eligible)}>Request all eligible ({eligible.length})</button>
        <button className="button primary" disabled={busy || !chosen.length} onClick={() => void send(chosen)}>{busy ? <Loader2 size={15} className="spin" /> : <Send size={15} />}Request selected ({chosen.length})</button>
      </div>
    </div>}
  </Modal>;
}
const priorText = (prior: PreviewView['rows'][number]['cells'][number]['prior']) => !prior ? 'Unknown there' : prior.state === 'absent' ? 'Not there now' : `There now: ${prior.state === 'installed' ? 'installed' : prior.state === 'outdated' ? 'an older revision' : prior.state === 'changed' ? 'edited' : 'not from Kiln'}${prior.owned ? ', Kiln’s copy' : ''} · ${short(prior.digest)}`;
