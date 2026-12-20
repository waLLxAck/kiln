import { AlertTriangle, ExternalLink, FileKey, KeyRound, LockKeyhole, RotateCcw } from 'lucide-react';
import type { CloudLibraryLock, CloudRecoveryKey, CloudState } from '../../../packages/cloud/view';
import { api } from './api';
import { Modal } from './components';

/**
 * Kiln Cloud recovery in the Machines view (docs/KILN_CLOUD_RECOVERY.md). Display only: making the recovery key, choosing its
 * file and the last warning before a new library are native dialogs in the main process (apps/desktop/recovery-dialogs.ts),
 * so the renderer never sees the file, its path or the secret in it, and can't answer those dialogs for the person.
 */
type Busy = (action: () => Promise<unknown>, message?: string) => Promise<void>;

const day = (ms: number | null) => (ms ? new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');

/** One line for the Kiln Cloud menu. */
export function recoveryHint(key: CloudRecoveryKey) {
  switch (key.state) {
    case 'none': return 'None yet: without one, losing every machine loses the library';
    case 'saving': return 'Saved here; Kiln Cloud doesn’t have it yet';
    case 'unverified': return 'Made by a machine this one doesn’t know';
    case 'updating': return `${key.recoveryId} · bringing it up to date`;
    case 'ready': return key.removedSince ? `${key.recoveryId} · a removed machine may know it: make a new one` : `${key.recoveryId} · made ${day(key.createdAt)}`;
  }
}
/** Whether the recovery key needs the person: there is none, or a new one is safer. */
export const recoveryNeedsAttention = (key: CloudRecoveryKey | undefined) => Boolean(key && (key.state === 'none' || key.state === 'unverified' || key.removedSince || key.problem));

/** A short note under the machines when the recovery key needs the person. */
export function RecoveryNote({ recoveryKey, onOpen }: { recoveryKey: CloudRecoveryKey; onOpen: () => void }) {
  const text = recoveryKey.problem ?? (recoveryKey.state === 'none' ? 'No recovery key yet. If every machine is lost, the library can’t be recovered without one.'
    : recoveryKey.state === 'unverified' ? 'The recovery key was made by a machine this one doesn’t know, so no new library key is sealed to it from here.'
      : 'A machine was removed since the recovery key was made. Make a new one and delete the old file.');
  return <p className={`fleet-note ${recoveryKey.state === 'none' ? '' : 'warn'} cloud-notice cloud-recovery-note`} role="status">
    <KeyRound size={13} aria-hidden /> {text} <button className="text-button" onClick={onOpen}>Recovery key…</button>
  </p>;
}

/**
 * The recovery key: what it is, its state, and making a new one. Saving happens in a native dialog; Kiln checks the file was
 * written exactly, and only then gives Kiln Cloud its public half.
 */
export function RecoveryKeyDialog({ recoveryKey, onClose, perform, onMessage }: { recoveryKey: CloudRecoveryKey; onClose: () => void; perform: Busy; onMessage: (message: string) => void }) {
  const make = () => void perform(async () => {
    const next = await api<CloudState>('cloud.recoveryKey');
    const key = next.status === 'connected' ? next.recoveryKey : undefined;
    if (key?.state === 'ready' || key?.state === 'updating') { onMessage(`Recovery key ${key.recoveryId} saved. Keep the file offline; it replaces any earlier one.`); onClose(); }
    else if (key?.state === 'saving') { onMessage('Recovery key saved. Kiln Cloud gets it as soon as it can be reached; until then the previous one still works.'); onClose(); }
  });
  const state = {
    none: 'This account has no recovery key.',
    saving: 'Saved on this machine. Kiln Cloud doesn’t have it yet; Kiln keeps trying.',
    unverified: 'Another machine made the account’s recovery key, and this one doesn’t know that machine. Make a new one here, or check that machine first.',
    updating: 'The newest library key is being sealed to it.',
    ready: 'The newest library key is sealed to it.',
  }[recoveryKey.state];
  return <Modal title="Recovery key" subtitle={recoveryKey.recoveryId ? `${recoveryKey.recoveryId}${recoveryKey.createdAt ? ` · made ${day(recoveryKey.createdAt)}` : ''}` : undefined} onClose={onClose}>
    <p className="modal-copy">If every machine in this account is lost or removed, a new machine can recover the library with the recovery key file and your account sign-in. Without it, the only way on is a new, empty library.</p>
    <p className="modal-copy cloud-recovery-state" role="status">{state}</p>
    {recoveryKey.removedSince && <p className="modal-copy warn"><AlertTriangle size={13} aria-hidden /> A machine was removed since this recovery key was made. Make a new one, then delete the old file.</p>}
    {recoveryKey.problem && <p className="modal-copy warn" role="alert">{recoveryKey.problem}</p>}
    <p className="modal-copy">Kiln asks where to save the file and checks it was saved. Keep it private and offline, in a password manager or on a drive in a drawer: anyone with it and your sign-in can read your library. Kiln keeps no copy. Making a new one replaces the previous one, whose file then opens nothing.</p>
    <div className="modal-actions">
      <button className="button" onClick={onClose}>Close</button>
      <button className="button primary" disabled={!recoveryKey.canMake} onClick={make}><FileKey size={15} />{recoveryKey.state === 'none' ? 'Make a recovery key…' : 'Make a new recovery key…'}</button>
    </div>
  </Modal>;
}

/**
 * A waiting machine in an account whose library is locked (no linked machine holds its key). Recovering or starting over needs
 * the person's permission on the account site first; then the recovery file, or the last warning, in a native dialog.
 */
export function LockedLibrary({ library, keyId, perform, onMessage }: { library: CloudLibraryLock; keyId: string; perform: Busy; onMessage: (message: string) => void }) {
  const allow = (purpose: 'recover' | 'reset') => void perform(() => api('cloud.allowRecovery', { purpose }), 'Opened the account site. Allow this machine there, then come back.');
  const recover = () => void perform(async () => {
    const next = await api<CloudState>('cloud.recover');
    if (next.status === 'connected') onMessage('Library recovered. New machines now need your approval; you can change that under “Access to this machine”. Make a new recovery key if the old file might be exposed.');
  });
  const startFresh = () => void perform(async () => {
    const next = await api<CloudState>('cloud.startFresh');
    if (next.status === 'connected') onMessage('New library started. New machines now need your approval; you can change that under “Access to this machine”. Make a recovery key for it next.');
  });
  return <div className="fleet-machine cloud-pending cloud-locked" role="status">
    <span className="fleet-machine-icon"><LockKeyhole size={16} /></span>
    <span className="fleet-machine-text">
      <b>{library.working ? 'Working…' : 'Your library is locked'}</b>
      <small>{library.recoverable
        ? library.allowed === 'recover' ? `Allowed. Choose the recovery key file (${library.recoveryId}).` : library.allowed === 'reset' ? 'Allowed to start a new library. The current one can’t be read again after that.' : `No linked machine holds its key. Recover it with your recovery key (${library.recoveryId}) · this machine is ${keyId}`
        : library.allowed === 'reset' ? 'Allowed to start a new library.' : `No linked machine holds its key, and the account has no recovery key · this machine is ${keyId}`}</small>
    </span>
    {library.recoverable && library.allowed !== 'recover' && <button className="button primary cloud-trust" disabled={library.working} title="Opens the account site, where you confirm it’s you" onClick={() => allow('recover')}><ExternalLink size={14} />Allow recovery…</button>}
    {library.recoverable && library.allowed === 'recover' && <button className="button primary cloud-trust" disabled={library.working} onClick={recover}><FileKey size={14} />Choose recovery key…</button>}
    {library.allowed === 'reset'
      ? <button className="button danger cloud-trust" disabled={library.working} onClick={startFresh}><RotateCcw size={14} />Start a new library…</button>
      : <button className={`button ${library.recoverable ? '' : 'primary'} cloud-trust`} disabled={library.working} title="The current library can’t be read again after this" onClick={() => allow('reset')}>{library.recoverable ? 'Start over…' : <><ExternalLink size={14} />Allow a new library…</>}</button>}
  </div>;
}
