/**
 * Settings → Sync settings (docs/KILN_CLOUD_PREFERENCES.md): the theme and the distillation types, each synced through Kiln Cloud
 * only after the person turned it on for that setting on this machine, with this machine's value or the account's as they chose.
 *
 * Everything comes from the main process (`cloudPrefs.*`, packages/cloud/preferences.ts) as display text and single-use tokens:
 * no key, session or record reaches this window. Opening the choice is the only thing here that reads Kiln Cloud before a setting
 * is turned on; nothing is sent until a button says so.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PreferenceFieldView, PreferencesPreview, PreferencesView } from '../../../packages/cloud/preferences';
import { api } from './api';
import { InlineError, Modal } from './components';
import { CloudPreferencesChoice, CloudPreferencesPanel } from './CloudPreferencesView';
import './cloud-preferences.css';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^[A-Z_]+: /, '');
/** The card with its state: reads `cloudPrefs.state` (no Kiln Cloud call) and again whenever Kiln Cloud or a synced value changes. */
export function CloudPreferences() {
  const [view, setView] = useState<PreferencesView | null>(null);
  const [preview, setPreview] = useState<PreferencesPreview | null>(null);
  const [removing, setRemoving] = useState<PreferenceFieldView | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reads = useRef(0), operation = useRef(0);
  const closeChoice = useCallback(() => {
    operation.current++;
    setPreview(null); setRemoving(null); setConfirmRemove(null); setBusy(false);
  }, []);
  const load = useCallback(() => {
    const id = ++reads.current;
    void api<PreferencesView>('cloudPrefs.state').then(next => {
      if (id !== reads.current) return;
      if (next.status !== 'ready') closeChoice();
      setView(next);
    }).catch(e => { if (id === reads.current) setError(errorText(e)); });
  }, [closeChoice]);
  useEffect(() => {
    load();
    window.addEventListener('kiln:cloud-changed', load); window.addEventListener('kiln:preferences-applied', load); window.addEventListener('kiln:library-changed', load);
    return () => {
      reads.current++; operation.current++;
      window.removeEventListener('kiln:cloud-changed', load); window.removeEventListener('kiln:preferences-applied', load); window.removeEventListener('kiln:library-changed', load);
    };
  }, [load]);
  // Stop can supersede any call. Its predecessor must not put back an old view, dialog, error or busy state.
  const run = async (action: (id: number) => Promise<void>) => {
    const id = ++operation.current;
    setBusy(true); setError('');
    try { await action(id); }
    catch (e) { if (id === operation.current) setError(errorText(e)); }
    finally { if (id === operation.current) setBusy(false); }
  };
  // Reading Kiln Cloud for the choice happens only here, when the person asks for it.
  const showChoice = async (id: number) => {
    const next = await api<PreferencesPreview>('cloudPrefs.preview');
    if (id === operation.current) setPreview(next);
  };
  const open = () => void run(showChoice);
  const update = (method: string, args = {}, reopen = false) => void run(async id => {
    const read = ++reads.current;
    const next = await api<PreferencesView>(method, args);
    if (id !== operation.current) return;
    if (next.status !== 'ready') closeChoice();
    if (read === reads.current) setView(next);
    else load(); // A notification raced this reply. Ask for the latest local state.
    setConfirmRemove(null); setRemoving(null);
    if (reopen && next.status === 'ready') await showChoice(id);
  });
  const stop = ({ field, stopToken }: PreferenceFieldView) => {
    closeChoice();
    update('cloudPrefs.stop', { field, token: stopToken });
  };
  const close = () => { closeChoice(); setError(''); load(); };
  if (!view) return null;
  return <>
    <CloudPreferencesPanel view={view} busy={busy} error={preview ? '' : error} actions={{
      open, stop,
      resolve: (field, token, choose) => update('cloudPrefs.resolve', { field, token, choose }),
      remove: field => setRemoving(field),
      dismiss: () => update('cloudPrefs.dismiss'),
      refresh: () => update('cloudPrefs.refresh'),
    }} />
    {preview && <CloudPreferencesChoice preview={preview} busy={busy} error={error} confirmRemove={confirmRemove} onClose={close}
      choices={view.fields} onStop={stop}
      onAskRemove={setConfirmRemove}
      onEnable={(field, use) => update('cloudPrefs.enable', { token: preview.token, field, use }, true)}
      onRemove={f => update('cloudPrefs.remove', { field: f.field, token: f.removeToken, confirm: true }, true)} />}
    {removing && <Modal title={`Remove the ${removing.label.toLowerCase()} from Kiln Cloud?`} subtitle="Every machine stops syncing it and keeps its own value. Nothing on any machine changes." onClose={close}>
      <div>
        {error && <InlineError error={error} />}
        <div className="modal-actions"><button className="button" disabled={busy} onClick={close}>Cancel</button>
          <button className="button" onClick={() => stop(removing)}>Stop syncing here</button>
          <button className="button danger" disabled={busy} onClick={() => update('cloudPrefs.remove', { field: removing.field, token: removing.removeToken, confirm: true })}>Remove</button></div>
      </div>
    </Modal>}
  </>;
}
