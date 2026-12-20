import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { AlertTriangle, ArrowUp, Check, Cloud, CloudOff, ExternalLink, Eye, KeyRound, Laptop, Layers3, Loader2, LogOut, Minus, Monitor, Pencil, Plus, RefreshCw, Search, Share2, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import type { CloudMachine, CloudPreview, CloudSharing, CloudState } from '../../../packages/cloud/view';
import type { GuideState } from '../../../packages/cloud/guided-contract';
import { rowStatus, type CloudCell, type CloudCellState, type CloudRow, type SkillLocation } from '../../../packages/fleet/cloud-compare';
import { skillLocationLabel } from '../../../packages/providers/skill-locations';
import { api, platform } from './api';
import { ContextMenu, Field, InlineError, Modal, Submit, menuPoint, type MenuEntry } from './components';
import { LockedLibrary, RecoveryKeyDialog, RecoveryNote, recoveryHint, recoveryNeedsAttention } from './CloudRecovery';
import { RemoteSettings } from './Remote';
import { CloudAccessNotice } from './CloudAccess';
import { ServerAddresses, ServerDialog, ServerSetup, type DesktopCloudState } from './CloudServer';
import { accessText, isLinking, JoinedNote, LinkingDialog, LinkingHelp, openMachineAccess } from './MachineAccess';

/**
 * Kiln Cloud in the Machines view (packages/cloud): add this machine, which links to the person's other machines by itself, and
 * compare what each shares, read-only. What each machine may do to this one is chosen in MachineAccess.tsx. Everything here is display data from the main process (`cloud.*`); keys and network stay there. A build
 * without a Cloud deployment answers `unconfigured`, and Machines stays this machine alone.
 *
 * Codes and fingerprints shown here are derived by the main process from each machine's keys. They only matter while the account
 * requires approval for new machines; approving always ends in a native dialog the renderer can't answer.
 */
export type Connected = Extract<CloudState, { status: 'connected' }>;
const canSignIn = (state: DesktopCloudState) => !state.server?.restart && (
  (state.status === 'signedOut' && !state.cleanupToken) || (state.status === 'unavailable' && !state.stored)
);
const canAdd = (state: DesktopCloudState) => canSignIn(state) || state.status === 'enrolling';
type EnrollmentAction = 'enroll' | 'useCode' | 'cancel' | 'reopen';
export type CloudConnect = { hosted: boolean; open: () => void };

export function useCloud(library?: string, onMessage?: (message: string) => void) {
  const [state, setState] = useState<DesktopCloudState | null>(null);
  const [guide, setGuide] = useState<GuideState | null>(null);
  const [guideLibrary, setGuideLibrary] = useState(library);
  const [guideError, setGuideError] = useState('');
  const [mode, setMode] = useState<'review' | 'direct' | 'linking' | null>(null);
  const [busy, setBusy] = useState<EnrollmentAction | null>(null), [error, setError] = useState('');
  const active = useRef<{ action: EnrollmentAction } | null>(null), reading = useRef(0);
  // What the previous reply said, to notice this machine joining. `linking`: it joined in this window and isn't linked yet.
  const before = useRef<CloudState['status']>(undefined), linking = useRef(false), tell = useRef(onMessage);
  tell.current = onMessage;
  // Only the newest reply can change the dialog, including after cancellation.
  const load = useCallback(async () => {
    const id = ++reading.current;
    const next = await api<DesktopCloudState>('cloud.state').catch(() => ({ status: 'unconfigured' } as const));
    if (id !== reading.current) return;
    setState(next);
    if (!canSignIn(next)) {
      const joined = before.current === 'enrolling' && isMember(next);
      if (joined) linking.current = true;
      if (isLinking(next)) setMode(mode => joined || mode === 'linking' ? 'linking' : null);
      else {
        setMode(null);
        if (linking.current && next.status === 'connected') tell.current?.(`Connected to Kiln Cloud as ${next.account}`);
        linking.current = false;
      }
    }
    before.current = next.status;
    if (next.status !== 'connected' || !next.ready) { setGuide(null); setGuideError(''); return; }
    const deviceId = next.machines.find(machine => machine.self)?.id;
    setGuide(previous => previous?.thisDeviceId === deviceId ? previous : null);
    try {
      const value = await api<GuideState>('cloudGuide.state', {}, { timeoutMs: 20_000 });
      if (id === reading.current) { setGuideLibrary(library); setGuide(value); setGuideError(''); }
    } catch (error) {
      if (id !== reading.current) return;
      const message = error instanceof Error ? error.message : String(error);
      setGuide(null);
      setGuideError(message.startsWith('UNKNOWN_METHOD') ? '' : message);
    }
  }, [library]);
  useEffect(() => {
    void load();
    const changed = () => void load();
    window.addEventListener('kiln:cloud-changed', changed);
    return () => { reading.current++; window.removeEventListener('kiln:cloud-changed', changed); };
  }, [load]);
  // Start only from a user action. Cancel supersedes even an unfinished start or browser launch.
  const run = async (action: EnrollmentAction, name?: string, keyId?: string) => {
    if (active.current && (action !== 'cancel' || active.current.action === 'cancel')) return;
    const work = active.current = { action };
    if (action === 'useCode') setMode('direct');
    setBusy(action); setError('');
    let problem = '';
    try { await api(`cloud.${action}`, name === undefined ? {} : { name, ...(keyId ? { keyId } : {}) }); }
    catch (failure) { problem = (failure instanceof Error ? failure.message : String(failure)).replace(/^[A-Z_]+: /, ''); }
    if (active.current !== work) return;
    await load();
    if (active.current !== work) return;
    if (action === 'cancel' && !problem) setMode(null);
    active.current = null; setBusy(null); setError(problem);
  };
  const hosted = Boolean(state?.server?.hostedPilot && !state.server.custom);
  const defaultName = `${platformName(platform)} machine`;
  const review = () => { setError(''); setMode('review'); };
  const connect = () => {
    if (!hosted) return review();
    setMode('direct');
    void run('enroll', defaultName);
  };
  const close = () => {
    if (active.current || state?.status === 'enrolling') void run('cancel');
    else setMode(null);
  };
  const dialog = state && mode === 'linking' && isLinking(state) ? <LinkingDialog state={state} onClose={() => setMode(null)} />
    : state && canAdd(state) && (mode || state.status === 'enrolling') &&
    <AddMachine state={state} defaultName={defaultName} direct={mode === 'direct'} busy={busy} error={error}
      onStart={name => void run('enroll', name)} onUseCode={(name, keyId) => void run('useCode', name, keyId)}
      onReopen={() => void run('reopen')} onClose={close} />;
  return { state, guide: guideLibrary === library ? guide : null, load, guideError, canSignIn: state && canSignIn(state), hosted, connect, review, dialog };
}
/** Machines whose inventories are compared: linked ones (known here or not), never ones waiting or listed with other keys. */
export const comparable = (m: CloudMachine) => m.status === 'trusted' || m.status === 'unverified';

export const platformName = (platform: string) => ({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' } as Record<string, string>)[platform] ?? (platform || 'Unknown platform');
/** "just now", "5 min ago", "2 h ago", "3 days ago", then the date. */
export function since(ms: number | null) {
  if (!ms) return 'never';
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  if (minutes < 14 * 24 * 60) return `${Math.round(minutes / 1440)} days ago`;
  return new Date(ms).toLocaleDateString();
}
const places = (locations: SkillLocation[]) => locations.map(l => skillLocationLabel[l]).join(', ');
const presence = (m: CloudMachine) => m.status === 'pending' ? 'Waiting to join' : m.online ? 'online' : `last seen ${since(m.lastSeenAt)}`;
const cellLabel: Record<CloudCellState, string> = { matching: 'Matching', outdated: 'Outdated', differs: 'Different version', edited: 'Edited', missing: 'Missing', other: 'Another skill', unknown: 'Not listed', notShared: 'Not shared', unreadable: 'Can’t read', excluded: 'Left out' };
const cellHint: Record<CloudCellState, string> = {
  matching: 'Same files as the approved revision every library agrees on (or as every other copy)',
  outdated: 'Kiln’s unchanged copy; its own library approves a newer revision',
  differs: 'Current on its own machine, but the libraries approve different revisions (or none)',
  edited: 'Changed since Kiln wrote it, or a folder Kiln didn’t write',
  missing: 'Not in a location that machine shares, while another machine has it there',
  other: 'A different skill of the same library uses this folder name there',
  unknown: 'That machine left some skills out of what it shares, so this one may be there',
  notShared: 'That machine doesn’t share the locations where this skill is, or shares nothing', unreadable: 'That machine’s inventory can’t be decrypted here yet',
  excluded: 'You left this skill out of what this machine shares',
};
const glyphClass: Record<CloudCellState, string> = { matching: 'installed', outdated: 'outdated', differs: 'outdated', edited: 'changed', missing: 'off', other: 'changed', unknown: 'external', notShared: 'unavailable', unreadable: 'unavailable', excluded: 'unavailable' };
function Glyph({ state }: { state: CloudCellState }) {
  return <span className={`fleet-glyph ${glyphClass[state]}`} aria-hidden="true">{state === 'matching' ? <Check size={13} strokeWidth={3} /> : state === 'edited' || state === 'other' ? <AlertTriangle size={12} strokeWidth={2.4} /> : state === 'outdated' ? <ArrowUp size={13} strokeWidth={2.8} /> : state === 'differs' ? <Minus size={13} strokeWidth={2.8} /> : null}</span>;
}
/** What the sharing line says: never "shared" before Kiln Cloud has what exactly the current choice shares. */
function sharingText(sharing: CloudSharing) {
  if (sharing.guided) return sharing.status === 'shared' ? `Managed skills · shared ${since(sharing.sharedAt)}` : sharing.status === 'waiting' ? 'Managed skills · report pending' : 'Cloud sync · no current report';
  if (sharing.needsReview) return sharing.removalPending ? 'Sharing paused · deleting the previous report when online' : 'Sharing paused · choose which skills to share again';
  if (sharing.removalPending) return sharing.enabled ? 'Deleting what the previous library shared once Kiln Cloud can be reached' : 'Not sharing · what was shared is deleted once Kiln Cloud can be reached';
  switch (sharing.status) {
    case 'off': return 'Not sharing this machine’s skills';
    case 'paused': return 'Sharing paused: it was chosen for another library';
    case 'waiting': return `Sharing ${places(sharing.locations)} · ${sharing.sharedAt ? 'changes not shared yet' : 'not shared yet'}`;
    case 'shared': return `Sharing ${places(sharing.locations)} · ${since(sharing.sharedAt)}`;
  }
}
/** The short status beside the Kiln Cloud menu; a problem is spelt out in full below the tiles. */
function memberText(state: Member) {
  if (state.status === 'connecting') return state.error ? 'Not connected' : 'Connecting to Kiln Cloud…';
  if (state.status === 'connected') return sharingText(state.sharing);
  return state.status === 'confirm' ? 'Check the machine that linked this one' : state.library ? 'Signed in' : 'Linking this machine…';
}
type Member = Extract<CloudState, { status: 'connecting' | 'pending' | 'confirm' | 'connected' }>;
const isMember = (state: CloudState): state is Member => ['connecting', 'pending', 'confirm', 'connected'].includes(state.status);

type Busy = (action: () => Promise<unknown>, message?: string) => Promise<void>;

function ManagedTabs({ selected, onSelect }: { selected: string; onSelect: (id: string) => void }) {
  const tabs = [
    { id: 'all', label: 'All machines', Icon: Layers3 },
    { id: 'self', label: 'Local installs', Icon: Monitor },
    { id: 'library', label: 'Skills in Kiln Cloud', Icon: Cloud },
  ];
  const current = tabs.findIndex(t => t.id === selected);
  return <div className="machine-tabs" role="tablist" aria-label="Machines">
    {tabs.map(({ id, label, Icon }, index) => <button key={id} role="tab" aria-selected={current === index}
      tabIndex={index === Math.max(current, 0) ? 0 : -1} onClick={() => onSelect(id)} onKeyDown={event => {
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 :
          event.key === 'ArrowRight' ? (index + 1) % tabs.length :
          event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : -1;
        if (next === -1) return;
        event.preventDefault();
        event.currentTarget.parentElement?.querySelectorAll('button')[next].focus();
        onSelect(tabs[next].id);
      }}><Icon size={15} aria-hidden="true" />{label}</button>)}
  </div>;
}

/** The machine tiles and the Kiln Cloud menu. `selected`: 'self', 'all', 'library' (Skills in Kiln Cloud, CloudSync.tsx) or a machine. */
export function CloudSwitcher({ state, managed, onAdd, selected, onSelect, selfName, selfPlatform, perform, onMessage }: { state: DesktopCloudState; managed?: boolean; onAdd: () => void; selected: string; onSelect: (id: string) => void; selfName: string; selfPlatform: string; perform: Busy; onMessage: (message: string) => void }) {
  const [dialog, setDialog] = useState<'server' | 'share' | 'rename' | 'signOut' | 'recovery' | 'exitRecovery' | 'remote' | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const connected = state.status === 'connected' ? state : null;
  // In the account: also while connecting (starting up, offline, or refused), so signing out and stopping sharing always work.
  const member = isMember(state) ? state : null;
  const manual = !managed && !member?.sharing.guided;
  const others = connected?.machines.filter(m => !m.self) ?? [];
  const shown = others.filter(comparable);
  const self = connected?.machines.find(m => m.self);
  const trust = (m: CloudMachine) => void perform(async () => { const next = await api<CloudState>('cloud.trust', { deviceId: m.id }); if (next.status === 'connected' && next.machines.some(x => x.id === m.id && x.status === 'trusted')) onMessage('Approved. That machine is linked now; it can view this one, but not change it.'); });
  const dontApprove = (m: CloudMachine) => void perform(() => api('cloud.dontApprove', { deviceId: m.id }), 'Not approved. It stays outside your library; remove it on the account site.');
  const verify = (id: string) => void perform(async () => { const next = await api<CloudState>('cloud.verify', { deviceId: id }); if (next.status === 'connected') onMessage('Checked. The machines are linked.'); });
  // Needs no preview and works offline: Kiln Cloud deletes what was shared as soon as it can be reached.
  const stopSharing = () => void perform(async () => { const next = await api<CloudState>('cloud.share', { enabled: false, locations: [] }); onMessage(isMember(next) && next.sharing.removalPending ? 'Stopped sharing. Kiln Cloud couldn’t be reached, so what was shared is deleted as soon as it can be.' : 'Stopped sharing; what was shared is deleted from Kiln Cloud'); });
  const entries: MenuEntry[] = member ? [
    { heading: `Kiln Cloud · ${member.account}` },
    { heading: `This machine’s fingerprint · ${member.keyId}` },
    ...(connected ? [{ label: 'Access to this machine…', icon: <ShieldCheck size={14} />, hint: 'What your other machines can see and change here', onSelect: () => openMachineAccess() }] : []),
    ...(manual && connected ? [{ label: 'Share this machine’s skills…', icon: <Share2 size={14} />, disabled: !connected.ready, onSelect: () => setDialog('share') }] : []),
    ...(manual && member.sharing.enabled ? [{ label: 'Stop sharing', icon: <CloudOff size={14} />, hint: 'Deletes what this machine shared from Kiln Cloud, now or once it can be reached', onSelect: stopSharing }] : []),
    ...(!state.server?.hostedPilot && (connected || state.status === 'connecting') ? [{ label: 'Remote requests…', icon: <ShieldCheck size={14} />, onSelect: () => setDialog('remote') }] : []),
    ...(connected?.recoveryKey ? [{ label: 'Recovery key…', icon: <KeyRound size={14} />, hint: recoveryHint(connected.recoveryKey), onSelect: () => setDialog('recovery') }] : []),
    ...(!state.server?.restart ? [{ label: 'Connect to your own server…', icon: <Cloud size={14} />, onSelect: () => setDialog('server') }] : []),
    { label: 'Rename this machine…', icon: <Pencil size={14} />, onSelect: () => setDialog('rename') },
    { label: 'Check again', icon: <RefreshCw size={14} />, onSelect: () => void perform(() => api('cloud.refresh')) },
    { label: 'Account site', icon: <ExternalLink size={14} />, hint: 'Your machines, and removing one', onSelect: () => void perform(() => api('cloud.account')) },
    { label: 'Account access', icon: <ExternalLink size={14} />, hint: 'Check your access and available options on the account site', onSelect: () => void perform(() => api('cloud.billing')) },
    'separator',
    { label: 'Sign out on this machine…', icon: <LogOut size={14} />, danger: true, onSelect: () => setDialog('signOut') },
  ] : [];
  const keysKept = (state.status === 'unavailable' && state.stored) || state.status === 'recovery';
  const cleanupToken = state.status === 'signedOut' ? state.cleanupToken : undefined;
  const key = connected?.recoveryKey;
  const lastTrusted = connected?.online && connected.ready && !others.some(m => m.status !== 'pending');
  const uncertain = keysKept || (member && member.status !== 'pending' && (!connected?.online || !connected.ready || others.some(m => m.status === 'changed')));
  const leave = () => void perform(async () => { await api('cloud.signOut'); setDialog(null); });
  useEffect(() => {
    if (!member && !keysKept) setDialog(null);
  }, [member, keysKept, dialog]);

  return <div className="fleet-switcher" role={managed ? undefined : 'tablist'} aria-label={managed ? undefined : 'Machines'}>
    {managed ? <ManagedTabs selected={selected} onSelect={onSelect} /> :
    <div className={`fleet-machine ${selected === 'self' ? 'active' : ''}`}><button role="tab" aria-selected={selected === 'self'} className="fleet-machine-button" onClick={() => onSelect('self')} title={member ? `This machine’s fingerprint: ${member.keyId}` : undefined}>
      <span className="fleet-machine-icon"><Monitor size={16} /></span>
      <span className="fleet-machine-text"><b>This machine</b><small>{member ? member.name : selfName} · {platformName(selfPlatform)} · <span className="fleet-live">live</span></small></span>
    </button></div>}
    {others.filter(m => !managed || m.status !== 'trusted').map(m => <div key={m.id} className={`fleet-machine ${selected === m.id ? 'active' : ''} ${m.status === 'pending' ? 'cloud-waiting' : ''} ${m.status === 'changed' ? 'cloud-changed' : ''}`}>
      <button role={managed ? undefined : 'tab'} aria-selected={managed ? undefined : selected === m.id} aria-pressed={managed ? selected === m.id : undefined} className="fleet-machine-button" onClick={() => onSelect(m.id)} disabled={!comparable(m)}
        title={`Fingerprint ${m.keyId}${m.status === 'unverified' ? '\nLinked by a machine this one doesn’t know' : m.status === 'changed' ? '\nListed with different keys than before: not linked' : ''}`}>
        <span className="fleet-machine-icon">{m.status === 'changed' ? <ShieldAlert size={16} /> : <Laptop size={16} />}</span>
        <span className="fleet-machine-text"><b>{m.name}{m.status === 'unverified' && <AlertTriangle size={12} className="cloud-warn" aria-label="Not checked" />}</b>
          <small>{m.status === 'pending' ? m.declined ? 'Not approved' : connected?.asking ? <>Wants to join · shows <code>{m.code}</code></> : 'Linking…' : m.status === 'changed' ? 'Keys changed · not linked' : <>{platformName(m.platform)} · {m.online ? <span className="fleet-live">online</span> : presence(m)}</>}</small></span>
      </button>
      {m.status === 'pending' && connected?.asking && <>
        <button className={`button ${m.declined ? '' : 'primary'} cloud-trust`} disabled={!connected.ready} title="Check that the new machine shows this code" onClick={() => trust(m)}><ShieldCheck size={14} />Approve…</button>
        {connected.approval && !m.declined && <button className="button cloud-trust" onClick={() => dontApprove(m)}>Don’t approve</button>}
      </>}
      {m.status === 'unverified' && <button className="button cloud-trust" title="Compare fingerprints with that machine’s screen" onClick={() => verify(m.id)}><ShieldCheck size={14} />Check…</button>}
    </div>)}
    {!managed && shown.length > 0 && <div className={`fleet-machine ${selected === 'all' ? 'active' : ''}`}><button role="tab" aria-selected={selected === 'all'} className="fleet-machine-button" onClick={() => onSelect('all')}><span className="fleet-machine-icon"><Layers3 size={16} /></span><span className="fleet-machine-text"><b>All machines</b><small>{shown.length + 1} machines</small></span></button></div>}
    {!managed && connected && <div className={`fleet-machine ${selected === 'library' ? 'active' : ''}`}><button role="tab" aria-selected={selected === 'library'} className="fleet-machine-button" onClick={() => onSelect('library')} title="Publish approved skills, review and install what your other machines published"><span className="fleet-machine-icon"><Cloud size={16} /></span><span className="fleet-machine-text"><b>Skills in Kiln Cloud</b><small>Your account library</small></span></button></div>}
    {canAdd(state) && <button className="fleet-machine cloud-add" onClick={onAdd}>
      <span className="fleet-machine-icon"><Plus size={16} /></span>
      <span className="fleet-machine-text"><b>{state.status === 'enrolling' ? 'Adding this machine…' : 'Add this machine to Kiln Cloud'}</b><small>{state.status === 'enrolling' ? 'Waiting for approval' : state.server?.hostedPilot ? 'Invite only · Name this machine first' : 'See your other computers here'}</small></span>
    </button>}
    {!state.server?.restart && !member && !cleanupToken && state.status !== 'enrolling' && <ServerSetup server={state.server} />}
    {keysKept && <div className="fleet-machine cloud-pending" role="status">
      <span className="fleet-machine-icon"><KeyRound size={16} /></span>
      <span className="fleet-machine-text"><b>{state.status === 'recovery' ? 'Kiln Cloud keys can’t be read' : 'Kiln Cloud keys are locked'}</b><small>{state.reason}</small></span>
      <button className="button cloud-trust" onClick={() => void perform(() => api('cloud.retry'))}><RefreshCw size={14} />Try again</button>
      <button className="button cloud-trust" onClick={() => setDialog('signOut')}>Forget…</button>
    </div>}
    {state.status === 'connecting' && state.error && <div className="fleet-machine cloud-pending" role="status">
      <span className="fleet-machine-icon"><CloudOff size={16} /></span>
      <span className="fleet-machine-text"><b>Can’t connect to Kiln Cloud</b><small>This machine’s fingerprint {state.keyId}</small></span>
      <button className="button cloud-trust" onClick={() => void perform(() => api('cloud.refresh'))}><RefreshCw size={14} />Check again</button>
    </div>}
    {state.status === 'pending' && (state.library
      ? <LockedLibrary library={state.library} keyId={state.keyId} perform={perform} onMessage={onMessage} />
      : <div className="cloud-linking" role="status"><Loader2 size={16} className="spin" aria-hidden="true" /><div><LinkingHelp code={state.code} /></div></div>)}
    {state.status === 'confirm' && <div className="fleet-machine cloud-pending" role="status">
      <span className="fleet-machine-icon"><ShieldCheck size={16} /></span>
      <span className="fleet-machine-text"><b>Check the machine that linked this one</b><small>It should show {state.admitter.keyId} · this machine is {state.keyId}</small></span>
      <button className="button primary cloud-trust" onClick={() => verify(state.admitter.id)}><ShieldCheck size={14} />Check…</button>
    </div>}
    <span className="fleet-grow" />
    {member && <div className="fleet-share">
      <span className={`fleet-share-state ${member.error ? 'warn' : ''}`} role="status" title={member.error}>
        {member.online ? <Cloud size={13} /> : <CloudOff size={13} />}
        {memberText(member)}
        {!member.online && member.status !== 'connecting' && ' · offline'}
      </span>
      {manual && connected && connected.sharing.status !== 'shared' && connected.sharing.status !== 'waiting' && <button className="button" disabled={!connected.ready} onClick={() => setDialog('share')}><Share2 size={14} />Share…</button>}
      <button className="button" aria-haspopup="menu" onClick={event => setMenu(menuPoint(event))}><Cloud size={14} />Kiln Cloud</button>
    </div>}
    {member?.error && <p className="fleet-note warn cloud-notice" role="alert">{member.error}</p>}
    {connected && <JoinedNote machines={connected.machines} />}
    {connected && <CloudAccessNotice connection={`${connected.status}:${connected.keyId}`} />}
    {connected?.ready && connected.recoveryKey && recoveryNeedsAttention(connected.recoveryKey) && <RecoveryNote recoveryKey={connected.recoveryKey} onOpen={() => setDialog('recovery')} />}
    {state.status === 'signedOut' && state.notice && <p className="fleet-note warn cloud-notice" role={cleanupToken ? 'alert' : 'status'}>
      <span>{state.notice}</span>
      {cleanupToken && <button className="button" onClick={() => void perform(() => api('cloud.retryCleanup', { token: cleanupToken }))}><RefreshCw size={14} />Retry cleanup</button>}
      <button className="button" onClick={() => void perform(() => api('cloud.account'))}><ExternalLink size={14} />Account site</button>
      {!cleanupToken && <button className="icon-button" aria-label="Dismiss" onClick={() => void perform(() => api('cloud.dismiss'))}><X size={13} /></button>}
    </p>}
    {menu && <ContextMenu x={menu.x} y={menu.y} entries={entries} onClose={() => setMenu(null)} />}
    {dialog === 'server' && <ServerDialog server={state.server} onClose={() => setDialog(null)} />}
    {manual && dialog === 'share' && connected && <ShareDialog sharing={connected.sharing} onClose={() => setDialog(null)} perform={perform} onMessage={onMessage} />}
    {dialog === 'remote' && member && <RemoteSettings machines={connected?.machines ?? []} onClose={() => setDialog(null)} onMessage={onMessage} />}
    {(dialog === 'recovery' || dialog === 'exitRecovery') && key && <RecoveryKeyDialog recoveryKey={key} onClose={() => setDialog(dialog === 'exitRecovery' ? 'signOut' : null)} perform={perform} onMessage={onMessage} />}
    {dialog === 'rename' && <RenameDialog name={self?.name ?? member?.name ?? ''} onClose={() => setDialog(null)} perform={perform} />}
    {dialog === 'signOut' && (member || keysKept) && <Modal title={keysKept ? 'Forget this machine’s Kiln Cloud keys?' : 'Sign out of Kiln Cloud here?'} onClose={() => setDialog(null)}>
      {(lastTrusted || uncertain) && <p className="modal-copy warn" role="alert">
        <b>{lastTrusted ? 'This is your last linked machine.' : 'This may be your last linked machine.'}</b>{' '}
        {lastTrusted && key?.state === 'ready'
          ? `Leaving locks your Cloud library. You’ll need recovery key file ${key.recoveryId} and your account sign-in to reopen it.`
          : <>Without another linked machine or a current recovery key file, you could lose access to the encrypted Cloud library permanently.{' '}
            {keysKept ? 'Try unlocking the keyring and reading the stored keys again first.'
              : key?.state === 'saving' ? 'Your saved key is still waiting for Cloud confirmation.'
              : key?.state === 'updating' ? 'Your recovery key may not cover the newest data yet.'
              : !member?.online ? 'Reconnect to check recovery before leaving.'
              : key?.state === 'none' ? 'You have no recovery key yet.' : 'Check recovery before leaving.'}</>}
      </p>}
      <p className="modal-copy">Kiln stops Cloud access here and tries to delete this machine’s device keys and sharing settings. Your local library and installed skills stay in place.</p>
      <p className="modal-copy">{keysKept ? 'Kiln can’t use the stored keys. Remove this machine on the account site too.'
        : member?.online ? 'Kiln also asks the server to remove this machine. If removal isn’t confirmed, remove it on the account site.'
        : 'This machine is offline. Check the account site and remove it there if still listed.'}</p>
      <p className="modal-copy">Server removal clears this machine’s report and permissions. Guest links it created stop working. Published skills, synced settings and downloaded copies remain.</p>
      <div className="modal-actions">
        <button className="button" onClick={() => setDialog(null)}>Cancel</button>
        {key && connected?.online && key.canMake && (lastTrusted || uncertain) && <button className="button" onClick={() => setDialog('exitRecovery')}><KeyRound size={15} />Recovery key…</button>}
        <button className="button danger" onClick={leave}><LogOut size={15} />{keysKept ? 'Forget keys' : 'Sign out'}</button>
      </div>
    </Modal>}
  </div>;
}

/** The pilot's shortcut and the explicit Machines setup share the same approval and cancellation. */
function AddMachine({ state, defaultName, direct, busy, error, onStart, onUseCode, onReopen, onClose }: {
  state: DesktopCloudState; defaultName: string; direct: boolean; busy: EnrollmentAction | null; error: string;
  onStart: (name: string) => void; onUseCode: (name: string, keyId?: string) => void; onReopen: () => void; onClose: () => void;
}) {
  const [name, setName] = useState(defaultName);
  const hosted = state.server?.hostedPilot;
  const cancel = <button type="button" className="button" disabled={busy === 'cancel'} onClick={onClose}>{busy === 'cancel' ? 'Cancelling…' : 'Cancel'}</button>;
  const facts = <ul className="cloud-facts">
    <li><b>Kiln Cloud sees</b> this machine’s public keys and when it was last online.</li>
    <li><b>Only your linked machines see</b> its name, platform and Kiln version, encrypted.</li>
    <li><b>It links to your other machines by itself</b> and can read your encrypted library and synced settings. It can’t change another machine until you allow that there.</li>
    <li><b>You choose</b> what this machine reports, publishes, shares by guest link or syncs.</li>
    {hosted ? <li>Remote requests and email delivery are unavailable in this pilot.</li>
      : <li><b>Remote requests are off by default.</b> The receiving machine must grant separate permission and confirm each refresh or install.</li>}
  </ul>;
  const pilot = hosted && <p className="modal-copy"><b>Invite only.</b> Use only non-sensitive test data. You choose which skills to share.</p>;
  const fallback = <button type="button" className="text-button" disabled={Boolean(busy)}
    onClick={() => state.status === 'enrolling' ? onUseCode(state.name, state.keyId) : onUseCode(name.trim())}>Use a code instead</button>;
  if (state.status === 'enrolling' && state.handoff) {
    const waiting = state.handoff === 'browser';
    return <Modal title={waiting ? 'Sign in with Google' : 'Adding this machine'} onClose={onClose}>
      {waiting ? <>
        <p>Sign in with your <b>invited Google account</b> in the browser on this computer. Kiln comes back to the front when you’re done.</p>
        {pilot}
        <details className="cloud-consent"><summary>What connecting shares</summary>{facts}</details>
        <p className="modal-copy">Using another device or having trouble returning? {fallback}</p>
      </> : <p className="inline" role="status"><Loader2 size={16} className="spin" />
        Connecting to Kiln Cloud…</p>}
      <InlineError error={error || state.error || ''} />
      <div className="modal-actions">{cancel}
        {waiting && <button className="button" disabled={Boolean(busy)} onClick={onReopen}><ExternalLink size={15} />Open the page again</button>}
      </div>
    </Modal>;
  }
  if (state.status === 'enrolling') return <Modal title="Approve this machine in your browser" subtitle={`Adding “${state.name}”. You can rename it later in Machines.`} onClose={onClose}>
    <p>{hosted ? <>Sign in with your <b>invited Google account</b></> : <>Sign in on your Kiln Cloud account page</>}, then enter this one-time code.</p>
    <div className="cloud-code" role="status" aria-label={`Code ${state.code}`}>{state.code}</div>
    <p>Choose <b>Approve</b> only if the fingerprint matches <code className="cloud-fingerprint">{state.keyId}</code>.</p>
    {pilot}
    {hosted && <details className="cloud-consent"><summary>What connecting shares</summary>{facts}</details>}
    <InlineError error={error || state.error || ''} />
    {state.link && <p>Open this page in your browser<br /><code style={{ wordBreak: 'break-all', userSelect: 'all' }}>{state.link}</code></p>}
    <div className="modal-actions">
      <span>Code expires at {new Date(state.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
      {cancel}<button className="button" disabled={Boolean(busy)} onClick={onReopen}><ExternalLink size={15} />Open the page again</button>
    </div>
  </Modal>;
  const problem = state.status === 'unavailable' && (!error || error === state.reason)
    ? <><InlineError error={state.reason} /><p>Kiln stores device keys only in protected storage. Unlock your keyring and try again, or set one up and restart Kiln.</p></>
    : <InlineError error={error} />;
  if (direct) return <Modal title="Connect to Kiln Cloud" onClose={onClose}>
    {busy ? <p className="inline" role="status"><Loader2 size={16} className="spin" />{busy === 'cancel' ? 'Cancelling…' : busy === 'useCode' ? 'Getting your code…' : 'Opening your browser…'}</p> : problem}
    {pilot}
    {!busy && error && state.status === 'signedOut' && fallback}
    <div className="modal-actions">{cancel}{!busy && <button className="button primary" onClick={() => onStart(defaultName)}><RefreshCw size={15} />Try again</button>}</div>
  </Modal>;
  return <Modal title="Add this machine to Kiln Cloud" onClose={onClose}>
    <form onSubmit={event => { event.preventDefault(); onStart(name.trim()); }}>
      {state.server?.active && (!hosted || state.server.custom) && <ServerAddresses origins={state.server.active} />}
      <Field label="Name this machine" hint="Shown on your other machines. Choose a label that keeps your network name private."><input value={name} onChange={e => setName(e.target.value)} maxLength={80} disabled={Boolean(busy)} pattern=".*\S.*" autoFocus required /></Field>
      <p className="modal-copy">{hosted && !state.server?.custom
        ? 'Sign in with your invited Google account in your browser. This machine connects by itself after that.'
        : 'Sign in to Kiln Cloud in your browser, then enter the code shown here. No GitHub needed.'}</p>
      {pilot}{facts}
      {problem}
      <div className="modal-actions">{cancel}<Submit busy={Boolean(busy)}><ExternalLink size={15} />Continue in browser</Submit></div>
    </form>
  </Modal>;
}

/**
 * Choose the personal locations to share and the skills in them; the list is exactly what gets encrypted and sent. The choice is
 * for the library in use: after switching libraries, sharing pauses until the person chooses again here.
 */
function ShareDialog({ sharing, onClose, perform, onMessage }: { sharing: CloudSharing; onClose: () => void; perform: Busy; onMessage: (message: string) => void }) {
  const [preview, setPreview] = useState<CloudPreview | null>(null), [error, setError] = useState('');
  const [locations, setLocations] = useState<SkillLocation[]>(sharing.locations);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [later, setLater] = useState(false);
  // Bumped to read the list again when the main process refused a choice made from an older one (PREVIEW_STALE).
  const [round, setRound] = useState(0);
  useEffect(() => {
    let active = true;
    setPreview(null);
    void api<CloudPreview>('cloud.preview').then(p => {
      if (!active) return;
      setPreview(p);
      const fresh = !sharing.enabled || p.otherLibrary;
      setLocations(fresh ? p.locations : p.locations.filter(l => sharing.locations.includes(l)));
      setChosen(new Set(p.skills.filter(s => s.shared && (sharing.enabled || !round)).map(s => s.key)));
      setLater(!fresh && sharing.later);
    }, e => { if (active) setError(String(e instanceof Error ? e.message : e).replace(/^[A-Z_]+: /, '')); });
    return () => { active = false; };
  }, [sharing.enabled, sharing.later, round]);
  const shown = (preview?.skills ?? []).filter(s => s.locations.some(l => locations.includes(l)));
  const included = shown.filter(s => chosen.has(s.key));
  const toggle = (key: string) => setChosen(previous => { const next = new Set(previous); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const save = (enabled: boolean) => void perform(async () => {
    let next: CloudState;
    // Stopping needs no list; sharing sends back the token of the list on screen, so only what it showed can be chosen.
    try { next = await api<CloudState>('cloud.share', enabled ? { enabled, locations, skills: included.map(({ key }) => ({ key })), excluded: shown.filter(s => !chosen.has(s.key)).map(({ key }) => ({ key })), later, token: preview?.token } : { enabled, locations: [] }); }
    catch (failure) {
      const message = String(failure instanceof Error ? failure.message : failure);
      if (!message.startsWith('PREVIEW_STALE: ')) throw failure;
      setError(message.replace(/^[A-Z_]+: /, '')); setRound(r => r + 1);
      return;
    }
    onClose();
    const status = isMember(next) ? next.sharing : null;
    if (!enabled) onMessage(status?.removalPending ? 'Stopped sharing. Kiln Cloud couldn’t be reached, so what was shared is deleted as soon as it can be.' : 'Stopped sharing; what was shared is deleted from Kiln Cloud');
    else onMessage(status?.status === 'shared' ? 'Shared with your linked machines' : 'Sharing is on. This machine shares as soon as Kiln Cloud and the library key are available.');
  });
  return <Modal title="Share this machine’s skills" subtitle="Your linked machines can compare this report, except ones you gave no access. Sharing it gives no permission to change this machine." onClose={onClose} wide>
    <InlineError error={error} />
    {sharing.needsReview && <p className="fleet-note warn">Your previous choice used folder names. Different skills can have the same name, so sharing is paused until you choose again.</p>}
    {preview?.otherLibrary && <p className="fleet-note warn">Sharing was chosen for another library, so nothing from this one is shared. Choose what to share from this library.</p>}
    {!preview ? <p className="muted">Reading this machine’s skill locations…</p> : !preview.locations.length ? <p className="modal-copy">This machine has no personal skill locations yet. Set them up in Settings first.</p> : <>
      <div className="cloud-locations" role="group" aria-label="Locations to share">{preview.locations.map(l => <label key={l} className="cloud-location"><input type="checkbox" checked={locations.includes(l)} onChange={e => setLocations(e.target.checked ? [...locations, l] : locations.filter(x => x !== l))} />{skillLocationLabel[l]}</label>)}</div>
      <div className="cloud-preview" aria-label="Skills that will be shared">
        {shown.length ? shown.map(s => {
          const folders = s.folders?.filter(f => locations.includes(f.location));
          const detail = folders ? folders.map(f => `${f.name} · ${skillLocationLabel[f.location]}`).join(', ') : `${s.name} · ${places(s.locations.filter(l => locations.includes(l)))}`;
          return <label key={s.key} className="cloud-preview-row"><input type="checkbox" checked={chosen.has(s.key)} onChange={() => toggle(s.key)} /><span className="cloud-preview-title">{s.title || folders?.[0]?.name || s.name}</span><span className="muted small">{detail}</span></label>;
        }) : <p className="muted">No skills in these locations.</p>}
      </div>
      <label className="cloud-location"><input type="checkbox" checked={later} onChange={e => setLater(e.target.checked)} />Also share skills added to these locations later</label>
      {later && <p className="muted small">If you allow remote installs, this includes skills you mark as wanted in these locations, even before installation.</p>}
      <p className="muted small">Each choice follows that skill through updates and renames. Kiln shares its folder names, locations, file and approval fingerprints, and title when the current revision is approved. Libraries with a shared identity include the item ID. Skills you leave out are never named. File contents, paths and settings stay here. Kiln encrypts the report before sending it.</p>
    </>}
    <div className="modal-actions">
      {sharing.enabled && <button className="button danger-text" onClick={() => save(false)}>Stop sharing</button>}
      <span className="fleet-grow" />
      <button className="button" onClick={onClose}>Cancel</button>
      <button className="button primary" disabled={!preview || !locations.length || (!included.length && !later)} onClick={() => save(true)}><Share2 size={15} />Share {included.length} skill{included.length === 1 ? '' : 's'}</button>
    </div>
  </Modal>;
}

function RenameDialog({ name, onClose, perform }: { name: string; onClose: () => void; perform: Busy }) {
  const [value, setValue] = useState(name);
  return <Modal title="Rename this machine" onClose={onClose}>
    <form onSubmit={event => { event.preventDefault(); void perform(async () => { await api('cloud.rename', { name: value.trim() }); onClose(); }, 'Machine renamed'); }}>
      <Field label="Name" hint="Encrypted; only your linked machines can read it."><input value={value} onChange={e => setValue(e.target.value)} maxLength={80} autoFocus required /></Field>
      <div className="modal-actions"><button type="button" className="button" onClick={onClose}>Cancel</button><Submit busy={false}>Save</Submit></div>
    </form>
  </Modal>;
}

const locationOrder = Object.keys(skillLocationLabel) as SkillLocation[];
/** Locations where some machine shares a copy of this row's skill (what `notShared` is about). */
const presentIn = (row: CloudRow) => locationOrder.filter(l => Object.values(row.cells).some(c => c.copies.some(copy => copy.location === l)));
/**
 * Why a machine's cell is `notShared`: it shares nothing, or none of the locations where this skill is. This machine's own column
 * is what it shares while sharing applies to this library, otherwise everything it has.
 */
function notSharedWhy(machine: CloudMachine, cell: CloudCell, present: SkillLocation[], own: CloudSharing) {
  const where = places(present) || 'the locations where this skill is';
  if (machine.self) {
    if (cell.stale) return 'This machine’s skills haven’t been read yet';
    // Sharing chose other locations; otherwise (chosen but not set up here, or not sharing at all) this machine lacks them.
    const chosen = own.status === 'shared' || own.status === 'waiting';
    return chosen && !present.some(l => own.locations.includes(l)) ? `This machine doesn’t share ${where}, where this skill is (it shares ${places(own.locations) || 'no locations'})` : `This machine has no ${where} skill location`;
  }
  if (!machine.sharing) return `${machine.name} shares no inventory`;
  if (machine.sharing.hidden) return `${machine.name} doesn’t let this machine see its skills`;
  if (!machine.sharing.locations.length) return `${machine.name} shares no skill locations`;
  return `${machine.name} doesn’t share ${where}, where this skill is (it shares ${places(machine.sharing.locations)})`;
}
const hintOf = (cell: CloudCell, machine: CloudMachine, present: SkillLocation[], own: CloudSharing) => cell.state === 'notShared' ? notSharedWhy(machine, cell, present, own) : cellHint[cell.state];

/** One cell: a glyph, or one per location when the locations disagree (missing from one, edited in another). Opens the skill's details. */
function Cell({ cell, label, hint, onOpen }: { cell: CloudCell; label: string; hint: string; onOpen: (opener: HTMLElement) => void }) {
  const entries = Object.entries(cell.locations) as [SkillLocation, CloudCellState][];
  const detail = entries.map(([l, s]) => `${skillLocationLabel[l]}: ${cellLabel[s]}`).join(' · ');
  const text = `${label}: ${cellLabel[cell.state]}${detail ? ` (${detail})` : ''}${cell.stale ? ' · report is old' : ''}`;
  const mixed = new Set(entries.map(([, s]) => s)).size > 1;
  return <button type="button" className={`fleet-cell ${cell.stale ? 'cloud-stale' : ''}`} aria-label={text} aria-haspopup="dialog" title={`${text}\n${hint}\nClick for what was shared`} onClick={event => onOpen(event.currentTarget)}>
    {mixed ? <span className="cloud-locs">{entries.map(([l, s]) => <span key={l} className="cloud-loc"><Glyph state={s} /><small>{skillLocationLabel[l].replace('-specific', '')}</small></span>)}</span> : <Glyph state={cell.state} />}
  </button>;
}

/**
 * The read-only comparison: every skill any machine shares, against this machine. `selected` is one other machine (this one
 * beside it) or 'all'. Rows marked "Not in this library" are account-only: other machines have them, this library doesn't.
 * States are the same on every machine; only titles of this library's own skills come from here. A skill's title or any of
 * its cells opens what each machine shared about it (SkillDetails).
 */
export function CloudCompare({ state, selected }: { state: Connected; selected: string }) {
  const [text, setText] = useState(''), [only, setOnly] = useState<'all' | 'drift' | 'same'>('all');
  // The skill whose details are open, by row key, and the machine whose cell opened them. Looked up in the current comparison, so
  // the details follow new reports and close if the row goes away.
  const [details, setDetails] = useState<{ key: string; machine: string | null } | null>(null);
  // Focus goes back to the title or cell that opened them once they close (Modal removes its dialog before closing it).
  const opener = useRef<HTMLElement | null>(null);
  const show = (key: string, machine: string | null, from: HTMLElement) => { opener.current = from; setDetails({ key, machine }); };
  useEffect(() => { if (details || !opener.current) return; const from = opener.current; opener.current = null; if (from.isConnected) from.focus({ preventScroll: true }); }, [details]);
  const columns = useMemo(() => state.machines.filter(m => comparable(m) && (selected === 'all' || m.self || m.id === selected)), [state.machines, selected]);
  const ids = columns.map(c => c.id);
  const machine = selected === 'all' ? null : state.machines.find(m => m.id === selected) ?? null;
  const visible = state.comparison.rows.filter(r => columns.some(c => r.cells[c.id] && r.cells[c.id].state !== 'notShared'));
  const status = new Map(visible.map(r => [r.key, rowStatus(r, ids)]));
  const rows = visible.filter(r => only === 'all' || status.get(r.key) === only).filter(r => !text || `${r.title} ${r.name}`.toLowerCase().includes(text.toLowerCase()));
  const count = (s: 'drift' | 'same') => [...status.values()].filter(x => x === s).length;
  const self = state.machines.find(m => m.self);
  const open = details ? visible.find(r => r.key === details.key) : undefined;
  return <>
    {machine && <div className="cloud-machine" aria-label={`About ${machine.name}`}>
      <span><b>{machine.name}</b> · {platformName(machine.platform)}{machine.appVersion && ` · Kiln ${machine.appVersion}`}</span>
      <span>{machine.online ? <span className="fleet-live">online</span> : presence(machine)}</span>
      <span title="Compare with that machine’s own screen and the account site">Fingerprint <code>{machine.keyId}</code></span>
      <span><Eye size={13} /> {accessText[machine.access].label} <button className="text-button" onClick={() => openMachineAccess(machine.id)}>Access…</button></span>
      <span>{machine.sharing ? machine.sharing.hidden ? 'Doesn’t let this machine see its skills' : machine.sharing.unreadable ? 'Shares an inventory this machine can’t read yet' : `Shares ${places(machine.sharing.locations)}${machine.sharing.complete ? '' : ' (some skills left out)'} · ${since(machine.sharing.reportedAt)}` : 'Not sharing its skills'}</span>
      {machine.status === 'unverified' && <span className="cloud-warn"><AlertTriangle size={13} /> Linked by a machine this one doesn’t know</span>}
    </div>}
    <div className="fleet-toolbar">
      <div className="fleet-seg" role="group" aria-label="Show">
        <button aria-pressed={only === 'all'} className={only === 'all' ? 'on' : ''} onClick={() => setOnly('all')}>All <span>{visible.length}</span></button>
        <button aria-pressed={only === 'drift'} className={only === 'drift' ? 'on' : ''} onClick={() => setOnly('drift')}>Differences <span>{count('drift')}</span></button>
        <button aria-pressed={only === 'same'} className={only === 'same' ? 'on' : ''} onClick={() => setOnly('same')}>Matching <span>{count('same')}</span></button>
      </div>
      <label className="fleet-search"><Search size={14} aria-hidden="true" /><input aria-label="Filter by name" placeholder="Filter by name" value={text} maxLength={200} onChange={e => setText(e.target.value)} />{text && <button className="icon-button" aria-label="Clear name filter" onClick={() => setText('')}><X size={13} /></button>}</label>
      <span className="fleet-grow" />
      <span className="fleet-note-inline">Personal locations only. Read-only.{self?.sharing && !self.sharing.complete ? ' Skills you left out aren’t compared.' : ''}</span>
    </div>
    <div className="fleet-card"><table className="fleet-grid cloud-grid" aria-label={machine ? `This machine and ${machine.name}` : 'All machines'}>
      <colgroup><col className="fleet-col-item" />{columns.map(c => <col key={c.id} />)}</colgroup>
      <thead><tr className="fleet-cols"><th className="fleet-itemhead">Skill</th>{columns.map(c => <th key={c.id}><span className="fleet-colname">{c.self ? 'This machine' : c.name}</span><span className="fleet-colmeta">{c.self ? (state.sharing.status === 'shared' ? 'live · shared' : 'live · not shared') : !c.sharing ? 'not shared' : c.sharing.hidden ? 'hidden' : c.sharing.unreadable ? 'can’t read' : since(c.sharing.reportedAt)}</span></th>)}</tr></thead>
      <tbody>{rows.map(row => {
        const present = presentIn(row);
        return <tr key={row.key} className={open?.key === row.key ? 'active' : ''}>
          <th className="fleet-item" scope="row"><span className="fleet-itemtext"><button type="button" className="fleet-title" aria-haspopup="dialog" title="What each machine shared about this skill" onClick={event => show(row.key, null, event.currentTarget)}>{row.title}</button><span className="fleet-rev">{row.title !== row.name && <code>{row.name}</code>}<Disclosures row={row} /></span></span></th>
          {columns.map(c => { const cell = row.cells[c.id] ?? { state: 'notShared', locations: {}, copies: [] }; return <td key={c.id}><Cell cell={cell} label={`${row.title} on ${c.self ? 'this machine' : c.name}`} hint={hintOf(cell, c, present, state.sharing)} onOpen={from => show(row.key, c.id, from)} /></td>; })}
        </tr>;
      })}</tbody>
    </table>{!rows.length && <p className="fleet-empty-row">{visible.length ? 'Nothing matches.' : state.sharing.guided ? 'No managed skills to compare yet.' : columns.some(c => !c.self && c.sharing) ? 'No skills in the shared locations.' : 'Nothing to compare yet. Share this machine’s skills here and on another machine.'}</p>}</div>
    <div className="cloud-legend" aria-label="Legend">{(['matching', 'outdated', 'differs', 'edited', 'missing', 'unknown', 'notShared'] as const).map(s => <span key={s} title={cellHint[s]}><Glyph state={s} />{cellLabel[s]}</span>)}</div>
    {open && details && <SkillDetails row={open} columns={columns} sharing={state.sharing} current={details.machine} onClose={() => setDetails(null)} />}
  </>;
}

/** What the person should know about how a row was matched, instead of silently merging different skills. */
function Disclosures({ row }: { row: CloudRow }) {
  const shared = Object.values(row.cells).filter(c => c.copies.length).length;
  return <>
    {!row.inLibrary && <span className="fleet-draft" title="Other machines have this skill; this library doesn’t">Not in this library</span>}
    {row.collision && <span className="fleet-draft" title="Different skills of one library use this folder name on your machines; each has its own row">Same name, different skills</span>}
    {!row.collision && row.joinedBy === 'name' && shared > 1 && <span className="fleet-draft" title="These copies come from different libraries (or none), so they’re matched by folder name only">Matched by name</span>}
    {row.versions === 'differ' && <span className="fleet-draft" title="Your libraries approve different revisions of this skill, so there is no single reference">Versions differ</span>}
  </>;
}

/** A copy's own state as its machine shared it (`installed` … `external`), before any comparison. */
const copyText: Record<CloudCell['copies'][number]['state'], string> = {
  installed: 'Kiln’s copy, unchanged since Kiln wrote it',
  outdated: 'Kiln’s copy, unchanged; its library approves a newer revision',
  changed: 'changed since Kiln wrote it',
  external: 'a folder Kiln didn’t write',
};
const Digest = ({ value }: { value: string }) => <code className="cloud-digest">{value}</code>;

/**
 * What each compared machine shared about one skill, read-only and from data already on this machine: its locations, each copy's
 * state and file fingerprint, the fingerprint of the files its library approves, and its folder names. Machines that share
 * nothing for it say why, without anything they didn't share. Fingerprints are digests of files, never a revision or contents.
 */
function SkillDetails({ row, columns, sharing, current, onClose }: { row: CloudRow; columns: CloudMachine[]; sharing: CloudSharing; current: string | null; onClose: () => void }) {
  const present = presentIn(row);
  const reported = columns.filter(c => row.cells[c.id]?.copies.length).length;
  // With `versions: 'same'` every library approves the same files: the reference, when a shown machine reported it.
  const reference = [...new Set(columns.flatMap(c => row.cells[c.id]?.approved ?? []).filter((a): a is string => a !== null))];
  const anchor = useRef<HTMLElement>(null);
  useEffect(() => { const frame = requestAnimationFrame(() => anchor.current?.scrollIntoView({ block: 'nearest' })); return () => cancelAnimationFrame(frame); }, []);
  return <Modal title={row.title} subtitle={`${row.name} · what each machine last shared · read-only`} onClose={onClose} wide>
    <ul className="cloud-facts cloud-detail-notes">
      {row.versions === 'same' ? <li><b>Compared with</b> the files of the approved revision, the same in every library that shares it{reference.length === 1 && <>: <Digest value={reference[0]} /></>}</li>
        : row.versions === 'differ' ? <li><b>No single reference:</b> your libraries approve different revisions of this skill, so a copy can match its own library and still differ from the others.</li>
        : <li><b>No library approves a revision</b> of this skill, so the copies are only compared with each other.</li>}
      {row.joinedBy === 'name' && reported > 1 && <li><b>Matched by folder name only.</b> These copies come from different libraries, or one without a shared identity. Equal fingerprints mean identical files, not that they are the same skill.</li>}
      {row.joinedBy === 'identity' && reported > 1 && <li><b>Matched by library item:</b> every machine reports this as the same item of one library.</li>}
      {row.collision && <li><b>Same name, different skills:</b> another skill of the same library uses this folder name on some machine. It has its own row; its files aren’t shown here.</li>}
      {!row.inLibrary && <li><b>Not in this library:</b> only other machines have this skill.</li>}
    </ul>
    {columns.map(c => <MachineDetails key={c.id} row={row} machine={c} cell={row.cells[c.id] ?? { state: 'notShared', locations: {}, copies: [] }} present={present} sharing={sharing} anchor={c.id === current ? anchor : undefined} />)}
    <p className="muted small cloud-detail-foot">Fingerprints are digests of the names and contents of a folder’s files, and of the files of the revision a library approves, as each machine last shared them. Equal fingerprints mean identical files. They don’t identify a revision or show what changed, and file contents never leave a machine. Nothing here changes any machine.</p>
  </Modal>;
}

function MachineDetails({ row, machine, cell, present, sharing, anchor }: { row: CloudRow; machine: CloudMachine; cell: CloudCell; present: SkillLocation[]; sharing: CloudSharing; anchor?: RefObject<HTMLElement | null> }) {
  const id = useId();
  const name = machine.self ? 'This machine' : machine.name;
  // When that machine's report is from; this machine's column is live, and says whether what it shows of this skill is shared.
  const when = machine.self ? (cell.stale ? 'not read yet' : sharing.status === 'shared' && cell.state !== 'excluded' && cell.state !== 'notShared' ? 'live · shared' : 'live · not shared')
    : machine.sharing ? `reported ${since(machine.sharing.reportedAt)}` : 'not sharing';
  let body: ReactNode;
  switch (cell.state) {
    case 'excluded': body = <p>You left this skill out of what this machine shares, so nothing about it here is compared or shown.</p>; break;
    case 'unreadable': body = <p>This machine can’t decrypt {name}’s report yet, so nothing from it is shown.</p>; break;
    case 'notShared': body = <p>Not compared: {notSharedWhy(machine, cell, present, sharing)}.</p>; break;
    case 'unknown': body = <p>{name} left some skills out of what it shares and doesn’t list this one, so it may or may not have it. Skills left out are never named.</p>; break;
    default: body = <Copies row={row} cell={cell} self={machine.self} />;
  }
  return <section ref={anchor} className={`cloud-detail-machine ${anchor ? 'current' : ''}`} aria-labelledby={id}>
    <div className="cloud-detail-head"><Glyph state={cell.state} /><h3 id={id}>{name}</h3><span>{cellLabel[cell.state]} · {when}</span>
      {cell.stale && !machine.self && <span className="fleet-draft" title="Older than a week: it never counts as matching">Old report</span>}</div>
    {body}
  </section>;
}

/** Per location this machine shares where the skill is: each copy and its file fingerprint, or why there is none; then its approval. */
function Copies({ row, cell, self }: { row: CloudRow; cell: CloudCell; self: boolean }) {
  const copies = cell.copies.map((copy, i) => ({ copy, approved: cell.approved?.[i] }));
  const approvals = cell.approved ? [...new Set(cell.approved)] : [];
  const absent = (state: CloudCellState) => state === 'other' ? 'a different skill uses this folder name here; its files aren’t shown' : self ? 'no copy in this location on this machine' : 'no copy, though it shares this location';
  return <>
    {cell.names && <p>Folder name{cell.names.length > 1 ? 's' : ''} there: {cell.names.map((n, i) => <span key={n}>{i ? ', ' : ''}<code>{n}</code></span>)} (this row: <code>{row.name}</code>)</p>}
    <ul className="cloud-detail-locs">
      {locationOrder.filter(l => cell.locations[l]).flatMap(l => {
        const state = cell.locations[l]!, here = copies.filter(c => c.copy.location === l), where = <><b>{skillLocationLabel[l]}</b> · {cellLabel[state]}</>;
        if (!here.length) return [<li key={l} className="cloud-detail-loc"><Glyph state={state} /><span>{where} · <span className="muted">{absent(state)}</span></span></li>];
        return here.map(({ copy, approved }, i) => <li key={`${l}-${i}`} className="cloud-detail-loc"><Glyph state={state} /><span>{where} · <span className="muted">{copyText[copy.state]}</span></span>
          <span className="cloud-detail-files"><span className="muted">Files</span> {copy.digest ? <Digest value={copy.digest} /> : <span className="muted">no fingerprint shared</span>}{copy.digest && approved === copy.digest && <small className="muted">same as its approved revision</small>}</span></li>);
      })}
    </ul>
    {approvals.length === 1 ? <p className="cloud-detail-files"><span className="muted">Approved revision’s files</span> {approvals[0] ? <Digest value={approvals[0]} /> : <span>none: its library approves no revision of this skill</span>}</p>
      : approvals.length > 1 && copies.map(({ copy, approved }, i) => <p key={i} className="cloud-detail-files"><span className="muted">Approved for the {skillLocationLabel[copy.location]} copy</span> {approved ? <Digest value={approved} /> : <span>none</span>}</p>)}
  </>;
}
