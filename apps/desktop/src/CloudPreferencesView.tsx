/**
 * The Sync settings card and choice dialog (CloudPreferences.tsx), as pure views of what the main process sends
 * (packages/cloud/preferences.ts): display text and single-use tokens only. Kept apart from the stateful card so tests render them.
 */
import { AlertTriangle, Cloud, Loader2, RefreshCw, X } from 'lucide-react';
import type { PreferenceFieldView, PreferencesPreview, PreferencesView } from '../../../packages/cloud/preferences';
import { InlineError, Modal } from './components';

const STATE: Record<PreferenceFieldView['state'], { label: string; tone: string }> = {
  off: { label: 'Not synced', tone: 'muted' }, synced: { label: 'Synced', tone: 'connected' }, waiting: { label: 'Waiting', tone: 'queued' },
  conflict: { label: 'Choose', tone: 'review' }, kept: { label: 'Kept different here', tone: 'differs' }, problem: { label: 'Needs attention', tone: 'fail' },
};
/** What can sync and what never does, as the card and the choice say it. */
export const SYNCED_SETTINGS = 'Only the theme and which distillation types Kiln asks for can sync. Each is sealed on this machine with your library key before it is sent; Kiln Cloud sees which setting it is, its version, when and from which machine, never the value.';
export const NEVER_SYNCED = 'Library and skill folders and other local paths, the quick-search shortcut, launch at login, agents, models and effort, the update source, YouTube browser and profile, credentials and permissions always stay on this machine.';

type Actions = {
  open: () => void;
  stop: (field: PreferenceFieldView) => void;
  resolve: (field: PreferenceFieldView['field'], token: string, choose: 'mine' | 'account' | 'here') => void;
  remove: (field: PreferenceFieldView) => void;
  dismiss: () => void;
  refresh: () => void;
};

/** The Settings card, from a view. Pure, so it renders the same in tests. */
export function CloudPreferencesPanel({ view, busy, error, actions }: { view: PreferencesView; busy: boolean; error: string; actions: Actions }) {
  if (view.status === 'hidden') return null;
  const anyOn = view.fields.some(f => f.state !== 'off');
  return <section className="settings-card cloud-preferences" aria-label="Sync settings">
    <div className="section-heading"><h3><Cloud size={18} />Sync settings</h3>{view.status === 'ready' && <button className="icon-button" aria-label="Check Kiln Cloud again" title="Check again" disabled={busy || !anyOn} onClick={actions.refresh}><RefreshCw size={15} /></button>}</div>
    <p>{SYNCED_SETTINGS}</p>
    <p className="muted small">{NEVER_SYNCED} Signing in never turns syncing on.</p>
    {view.status !== 'ready' && <p className="notice">{view.reason}</p>}
    {view.reason && view.status === 'ready' && <p className="notice warning">{view.reason}</p>}
    {view.notices.map(notice => <div key={notice} className="notice"><p>{notice}</p></div>)}
    {view.notices.length > 0 && <button className="text-button" onClick={actions.dismiss} disabled={busy}><X size={13} />Dismiss</button>}
    {(view.status === 'ready' || (view.status === 'waiting' && view.fields.length > 0)) && <ul className="preference-rows">{view.fields.map(f => <li key={f.field} className={`preference-row ${f.state}`}>
      <div className="preference-head"><b>{f.label}</b><span className={`badge ${STATE[f.state].tone}`}>{STATE[f.state].label}</span></div>
      <div className="preference-values">
        <span>This machine: <b>{f.local}</b></span>
        {view.status === 'ready' && f.account !== null && <span>Kiln Cloud: <b>{f.account}</b></span>}
      </div>
      {f.detail && <p className={`muted small ${f.state === 'problem' || f.state === 'conflict' ? 'preference-alert' : ''}`}>{(f.state === 'problem' || f.state === 'conflict') && <AlertTriangle size={13} />}{f.detail}</p>}
      <div className="wrap-actions">
        {view.status === 'ready' && f.state === 'conflict' && f.resolveToken && <>
          <button className="button primary" disabled={busy} onClick={() => actions.resolve(f.field, f.resolveToken!, 'mine')}>Keep this machine’s</button>
          <button className="button" disabled={busy} onClick={() => actions.resolve(f.field, f.resolveToken!, 'account')}>Use Kiln Cloud’s</button>
          <button className="button" disabled={busy} onClick={() => actions.resolve(f.field, f.resolveToken!, 'here')}>Keep them different</button>
        </>}
        {view.status === 'ready' && f.state === 'kept' && <button className="button" disabled={busy} onClick={actions.open}>Sync again…</button>}
        {f.state !== 'off' && <button className="button" onClick={() => actions.stop(f)}>Stop syncing here</button>}
        {view.status === 'ready' && f.removeToken && <button className="button danger" disabled={busy} onClick={() => actions.remove(f)}>Remove from Kiln Cloud…</button>}
      </div>
    </li>)}</ul>}
    {error && <InlineError error={error} />}
    {view.status === 'ready' && <div className="wrap-actions"><button className="button" disabled={busy} onClick={actions.open}>{busy && <Loader2 size={15} className="spin" />}Choose what to sync…</button></div>}
  </section>;
}

/** The choice: both values side by side, per setting, and nothing sent until a button says so. Pure, like the panel. */
export function CloudPreferencesChoice({ preview, choices, busy, error, confirmRemove, onEnable, onStop, onRemove, onAskRemove, onClose }: {
  preview: PreferencesPreview; busy: boolean; error: string; confirmRemove: string | null;
  choices: PreferenceFieldView[];
  onStop: (field: PreferenceFieldView) => void;
  onEnable: (field: PreferencesPreview['fields'][number]['field'], use: 'mine' | 'account') => void;
  onRemove: (field: PreferencesPreview['fields'][number]) => void;
  onAskRemove: (field: string | null) => void;
  onClose: () => void;
}) {
  return <Modal title="Sync settings with Kiln Cloud" subtitle="Turn each setting on separately. This applies to this machine and this library only; other machines choose for themselves." onClose={onClose}>
    <div className="cloud-preferences-choice">
      {error && <InlineError error={error} />}
      <p>{SYNCED_SETTINGS}</p>
      <p className="muted small">{NEVER_SYNCED}</p>
      <ul className="preference-rows">{preview.fields.map(f => <li key={f.field} className="preference-row">
        <div className="preference-head"><b>{f.label}</b>{f.mode === 'sync' && <span className="badge connected">Synced</span>}{f.mode === 'override' && <span className="badge differs">Kept different here</span>}</div>
        <div className="preference-values">
          <span>This machine: <b>{f.local}</b></span>
          <span>Kiln Cloud: <b>{f.account ?? (f.accountState === 'removed' ? 'Removed' : f.accountState === 'none' ? 'Nothing yet' : 'Can’t be verified')}</b></span>
        </div>
        {f.detail && <p className="muted small">{f.detail}</p>}
        {f.mode !== 'sync' && <div className="wrap-actions">
          {f.same ? <button className="button primary" disabled={busy} onClick={() => onEnable(f.field, 'mine')}>Turn on</button>
            : <>
              <button className="button primary" disabled={busy} onClick={() => onEnable(f.field, 'mine')}>{f.accountState === 'value' ? 'Use this machine’s everywhere' : 'Turn on and send this machine’s'}</button>
              {f.accountState === 'value' && <button className="button" disabled={busy} onClick={() => onEnable(f.field, 'account')}>Use Kiln Cloud’s here</button>}
            </>}
        </div>}
        {choices.filter(choice => choice.field === f.field && choice.state !== 'off').map(choice =>
          <button key={choice.field} className="button" onClick={() => onStop(choice)}>Stop syncing here</button>)}
        {f.removeToken && (confirmRemove === f.field
          ? <div className="notice warning"><p>Remove the {f.label.toLowerCase()} from Kiln Cloud? Every machine stops syncing it and keeps its own value. Nothing on any machine changes.</p>
            <div className="wrap-actions"><button className="button" disabled={busy} onClick={() => onAskRemove(null)}>Cancel</button><button className="button danger" disabled={busy} onClick={() => onRemove(f)}>Remove</button></div></div>
          : <button className="text-button" disabled={busy} onClick={() => onAskRemove(f.field)}>Remove from Kiln Cloud…</button>)}
      </li>)}</ul>
    </div>
  </Modal>;
}
