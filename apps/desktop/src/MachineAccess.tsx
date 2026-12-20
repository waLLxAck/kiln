import { useEffect, useState } from 'react';
import { AlertTriangle, Check, ExternalLink, Laptop, Loader2, ShieldCheck, X } from 'lucide-react';
import type { GuideState } from '../../../packages/cloud/guided-contract';
import type { MachineAccess } from '../../../packages/cloud/machine-access';
import type { CloudMachine, CloudState } from '../../../packages/cloud/view';
import type { Connected, useCloud } from './Cloud';
import { api } from './api';
import { InlineError, Modal } from './components';
import './machine-access.css';

/**
 * Linked machines and what each may do to this one (docs/KILN_CLOUD_PLAN.md "Linked machines and access"). Machines of one
 * account link by themselves, so nothing here has to be confirmed. The choices made here are kept by the main process on this
 * machine only, and only for this machine: what it may do elsewhere is chosen there.
 */
export const accessText: Record<MachineAccess, { label: string; hint: string }> = {
  none: { label: 'No access', hint: 'Can’t see what’s installed here. Its changes aren’t installed here.' },
  view: { label: 'Can view', hint: 'Sees what’s installed here. Its changes aren’t installed here.' },
  ask: { label: 'Can change, ask me first', hint: 'Its changes wait here until you accept them.' },
  change: { label: 'Can change', hint: 'Its changes are installed here by themselves, as set in Cloud sync.' },
};
/** From the least to the most. */
const levels = Object.keys(accessText) as MachineAccess[];
export const allowsLess = (a: MachineAccess, b: MachineAccess) => levels.indexOf(a) < levels.indexOf(b);

/** Opens "Access to this machine" from anywhere in the main window. `deviceId`: the machine to start at. */
export const openMachineAccess = (deviceId = '') => { window.dispatchEvent(new CustomEvent('kiln:machine-access', { detail: deviceId })); };
const message = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure)).replace(/^[A-Z_]+: /, '');

export function AccessSelect({ name, value, disabled, onChange }: { name: string; value: MachineAccess; disabled?: boolean; onChange: (access: MachineAccess) => void }) {
  return <select className="access-select" aria-label={`What ${name} can do to this machine`} value={value} disabled={disabled}
    onChange={event => onChange(event.target.value as MachineAccess)}>
    {levels.map(level => <option key={level} value={level}>{accessText[level].label}</option>)}
  </select>;
}

export function MachineAccessHost({ cloud, onMessage }: { cloud: ReturnType<typeof useCloud>; onMessage: (message: string) => void }) {
  const [focus, setFocus] = useState<string | null>(null);
  useEffect(() => {
    const open = (event: Event) => setFocus((event as CustomEvent<string>).detail);
    window.addEventListener('kiln:machine-access', open);
    return () => window.removeEventListener('kiln:machine-access', open);
  }, []);
  const state = cloud.state?.status === 'connected' ? cloud.state : null;
  useEffect(() => { if (!state) setFocus(null); }, [state]);
  if (focus === null || !state) return null;
  return <AccessDialog state={state} guide={cloud.guide} focus={focus} onClose={() => setFocus(null)} onMessage={onMessage} />;
}

function AccessDialog({ state, guide, focus, onClose, onMessage }: { state: Connected; guide: GuideState | null; focus: string; onClose: () => void; onMessage: (message: string) => void }) {
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  const self = state.machines.find(m => m.self), others = state.machines.filter(m => !m.self && m.status !== 'pending');
  const run = async (key: string, action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(key); setError('');
    try { await action(); } catch (failure) { setError(message(failure)); } finally { setBusy(''); }
  };
  // Opening the list is what the "joined" note asks for.
  useEffect(() => { if (others.some(m => m.isNew)) void api('cloud.machinesSeen').catch(() => {}); }, []);
  const remove = (m: CloudMachine) => void run(m.id, async () => { await api('cloud.account'); onMessage(`Opened the account site. Remove ${m.name} there.`); });
  return <Modal wide title="Access to this machine" subtitle={`What your other machines can do to ${self?.name ?? 'this machine'}. These choices are kept on this machine only.`} onClose={onClose}>
    {others.length ? <ul className="access-list" aria-label="Your other machines">{others.map(m => <li key={m.id} className={m.id === focus ? 'current' : undefined}>
      {m.status === 'changed' ? <AlertTriangle size={17} className="cloud-warn" aria-hidden="true" /> : <Laptop size={17} aria-hidden="true" />}
      <div className="access-who"><strong><bdi>{m.name}</bdi></strong>
        <small>{m.status === 'changed' ? 'Listed with different keys than before, so it isn’t linked. Remove it if you didn’t expect this.' : accessText[m.access].hint}</small>
      </div>
      {m.status !== 'changed' && <AccessSelect name={m.name} value={m.access} disabled={Boolean(busy) || m.status !== 'trusted'}
        onChange={access => void run(m.id, () => api('cloud.setAccess', { deviceId: m.id, access }))} />}
      <button className="button danger-text" disabled={Boolean(busy)} title="Opens the account site, where you confirm it’s you" onClick={() => remove(m)}>Remove…</button>
    </li>)}</ul>
      : <p className="modal-copy">No other machines yet. Sign in to Kiln Cloud as <b>{state.account}</b> in Kiln on another computer, and it appears here by itself.</p>}
    {guide && !guide.writeTrust && others.some(m => m.access === 'change') && <p className="guide-note guide-warning"><ShieldCheck size={16} />This build of Kiln can’t install changes from other machines by itself yet. “Can change” offers them here, and you confirm each one.</p>}
    <label className="access-approval">
      <input type="checkbox" role="switch" checked={state.approval} disabled={Boolean(busy) || !state.ready}
        onChange={event => { const required = event.target.checked; void run('approval', () => api('cloud.setApproval', { required })); }} />
      <span><strong>Require approval for new machines</strong>
        <small>{state.approval ? 'A new machine waits until you approve it on one that’s already linked.' : state.asking ? 'Kiln can’t read yet what every linked machine uses, so a new machine waits for your approval here.' : 'A new machine links as soon as you sign in on it. It can view this one, but not change it.'} This applies to all your machines.{state.approvalUnsent && <em role="status"> Your other machines don’t know this yet. Kiln keeps trying to tell them.</em>}</small></span>
    </label>
    <p className="muted small">Every linked machine can read your Kiln Cloud library, whatever you choose here. To stop that, remove the machine.</p>
    <InlineError error={error || state.error || ''} />
    <div className="modal-actions"><button className="button primary" onClick={onClose}>Done</button></div>
  </Modal>;
}

/** One line for the machines that joined since the person last looked. */
export function JoinedNote({ machines }: { machines: CloudMachine[] }) {
  const joined = machines.filter(m => m.isNew);
  if (!joined.length) return null;
  const one = joined.length === 1;
  return <div className="joined-note" role="status">
    <Laptop size={16} aria-hidden="true" />
    <span><b><bdi>{joined.map(m => m.name).join(', ')}</bdi></b> joined your account. {one ? 'It' : 'They'} can view this machine but not change it.</span>
    <button className="button" onClick={() => openMachineAccess(one ? joined[0].id : '')}>Access…</button>
    <button className="icon-button" aria-label="Dismiss" onClick={() => void api('cloud.machinesSeen').catch(() => {})}><X size={14} /></button>
  </div>;
}

/** What a machine that has just signed in needs: nothing on its own screen, only another one that is open. */
export function LinkingHelp({ code }: { code: string }) {
  return <>
    <p><b>Open Kiln on one of your other machines.</b> This one links by itself, usually within a few seconds. There’s nothing to do here.</p>
    <p className="muted small">If that machine asks whether to approve this one, check that it shows <code className="join-code">{code}</code>. Still waiting? Update Kiln on that machine first.</p>
  </>;
}

export type Linking = Extract<CloudState, { status: 'connecting' | 'pending' }>;
export const isLinking = (state: CloudState): state is Linking => state.status === 'connecting' || (state.status === 'pending' && !state.library);

/** Follows signing in. It closes by itself once this machine is linked; Cloud sync setup opens next. */
export function LinkingDialog({ state, onClose }: { state: Linking; onClose: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const leave = async () => {
    setBusy(true); setError('');
    try { await api('cloud.signOut'); onClose(); } catch (failure) { setError(message(failure)); } finally { setBusy(false); }
  };
  return <Modal title="Linking this machine" onClose={onClose}>
    <p className="linking-account"><Check size={15} aria-hidden="true" />Signed in as <b>{state.account}</b>
      <button className="text-button" disabled={busy} onClick={() => void leave()}>Use another account</button></p>
    <p className="inline" role="status"><Loader2 size={16} className="spin" />{state.status === 'connecting' ? 'Connecting to Kiln Cloud…' : 'Waiting for one of your other machines…'}</p>
    {state.status === 'pending' && <LinkingHelp code={state.code} />}
    <InlineError error={error || state.error || ''} />
    <div className="modal-actions"><button className="button" onClick={onClose}>Continue in the background</button></div>
  </Modal>;
}

/** Changes that stay in the library because this machine doesn't let the one they came from change it. */
export function WithheldNote({ guide }: { guide: GuideState }) {
  const from = new Map<string, string[]>();
  for (const { by, title } of guide.withheld ?? []) from.set(by, [...from.get(by) ?? [], title]);
  return <>{[...from].map(([by, titles]) => {
    const name = guide.devices.find(d => d.id === by)?.label ?? 'another machine';
    return <span key={by} className="withheld-note" title={titles.join('\n')}>{titles.length} change{titles.length === 1 ? '' : 's'} from <bdi>{name}</bdi> {titles.length === 1 ? 'isn’t' : 'aren’t'} installed here, because it can’t change this machine.{' '}
      <button className="text-button" onClick={() => openMachineAccess(by)}>Change access</button></span>;
  })}</>;
}
