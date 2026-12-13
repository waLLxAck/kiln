import { useState } from 'react';
import { Server } from 'lucide-react';
import type { CloudOrigins } from '../../../packages/cloud/origins.mjs';
import type { CloudState } from '../../../packages/cloud/view';
import type { ServerView } from '../cloud-config';
import { api } from './api';
import { Field, InlineError, Modal, Submit } from './components';

export type DesktopCloudState = CloudState & { server?: ServerView };

export function ServerAddresses({ origins }: { origins: CloudOrigins }) {
  return <dl className="cloud-origins">
    <dt>API</dt><dd>{origins.convexUrl}</dd>
    <dt>HTTP actions</dt><dd>{origins.httpUrl}</dd>
    <dt>Account</dt><dd>{origins.accountUrl}</dd>
  </dl>;
}

export function ServerSetup({ server }: { server?: ServerView }) {
  const [open, setOpen] = useState(false);
  return <>
    <button className="fleet-machine cloud-add" aria-label="Connect to your own server" onClick={() => setOpen(true)}>
      <span className="fleet-machine-icon"><Server size={16} /></span>
      <span className="fleet-machine-text"><b>Connect to your own server</b><small>{server?.custom ? server.active ? 'Review or change your server' : 'Check your saved addresses' : 'Self-managed Kiln Cloud'}</small></span>
    </button>
    {open && <ServerDialog server={server} onClose={() => setOpen(false)} />}
  </>;
}

export function ServerDialog({ server, onClose }: { server?: ServerView; onClose: () => void }) {
  const initial = server?.custom ? server.active : null;
  const [convexUrl, setApi] = useState(initial?.convexUrl ?? '');
  const [httpUrl, setHttp] = useState(initial?.httpUrl ?? '');
  const [accountUrl, setAccount] = useState(initial?.accountUrl ?? '');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const save = async (mode: 'custom' | 'default') => {
    setBusy(true); setError('');
    try {
      if (await api<boolean>('cloud.configure', mode === 'custom' ? { mode, convexUrl, httpUrl, accountUrl } : { mode })) onClose();
    } catch (e) { setError((e instanceof Error ? e.message : String(e)).replace(/^[A-Z_]+: /, '')); }
    finally { setBusy(false); }
  };
  return <Modal title="Connect to your own server" onClose={onClose}>
    <p className="modal-copy">Use the HTTPS addresses from your server operator. Leave off paths and trailing slashes. Never enter passwords, keys or tokens.</p>
    {server?.custom && !initial && <InlineError error="Kiln couldn’t read your saved server. Check these addresses or restore the default." />}
    <form onSubmit={event => { event.preventDefault(); void save('custom'); }} autoComplete="off">
      <Field label="API origin" hint="Convex deployment for device enrollment and sync."><input value={convexUrl} onChange={e => setApi(e.target.value)} placeholder="https://api.example.com" spellCheck={false} autoFocus required maxLength={300} /></Field>
      <Field label="HTTP actions origin" hint="Receives device session tokens for transfers. You can leave this blank for a standard .convex.cloud address or local Convex ports."><input value={httpUrl} onChange={e => setHttp(e.target.value)} placeholder="https://actions.example.com" spellCheck={false} maxLength={300} /></Field>
      <Field label="Account origin" hint="Used for browser sign-in and guest links. This can match the HTTP actions origin."><input value={accountUrl} onChange={e => setAccount(e.target.value)} placeholder="https://account.example.com" spellCheck={false} required maxLength={300} /></Field>
      <p className="modal-copy">Review all three addresses before saving. After restarting Kiln, choose <b>Add this machine to Kiln Cloud</b> if you haven’t enrolled here before.</p>
      <InlineError error={error} />
      <div className="modal-actions">
        {server?.custom && <button type="button" className="button" disabled={busy} onClick={() => void save('default')}>Restore default…</button>}
        <button type="button" className="button" onClick={onClose}>Cancel</button>
        <Submit busy={busy}>Review addresses…</Submit>
      </div>
    </form>
  </Modal>;
}
