import { useState } from 'react';
import { Check, ChevronDown, Cloud, CloudUpload, RefreshCw, Settings2, TriangleAlert } from 'lucide-react';
import type { GuideState } from '../../../packages/cloud/guided-contract';
import { useCloudOverview } from './cloud-overview';
import { readyBatch } from './cloud-activity';
import { api } from './api';
import { usesSkill } from './guided-model';
import { WithheldNote } from './MachineAccess';

export const openGuidedSetup = () => { window.dispatchEvent(new Event('kiln:guided-setup')); };
export const guideChanged = () => { window.dispatchEvent(new Event('kiln:cloud-changed')); };
export const guideError = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^[A-Z_]+: /, '');

export function GuideOutcomes({ state }: { state: GuideState }) {
  return <ul className="guide-results">{state.outcomes.map((result, i) => <li key={i}>
    {result.ok ? <Check size={15} className="guide-match" /> : <TriangleAlert size={15} className="guide-warning" />}
    <div><strong><bdi>{result.title}</bdi></strong> {result.detail}</div>
  </li>)}</ul>;
}

function Pending({ state }: { state: GuideState }) {
  const { rows } = useCloudOverview();
  return <details>
    <summary><ChevronDown size={14} />Review batch</summary>
    <ul>{state.pending.map(id => <li key={id}><bdi>{rows.get(id)?.title ?? 'Core skill'}</bdi></li>)}</ul>
    {state.devices.map(device => {
      const pending = state.pending.filter(id => usesSkill(state.rules[id], device.id) && !state.rules[id].variants[device.id]).length;
      return <p key={device.id}><bdi>{device.label}</bdi> · {pending} pending{pending < state.pending.length && ` · ${state.pending.length - pending} excluded or customized`}{!device.online && ' · offline'}</p>;
    })}
    <small>Offline machines check for changes when they reconnect. Each machine uses its own permissions.</small>
  </details>;
}

/** A persistent entry in Machines, including when a Cloud tab is open. Sending a batch releases assignments,
 * not a promise that any particular machine has installed them. */
export function GuidedStatus({ guide, error, online, onMessage }: {
  guide: GuideState | null; error: string; online: boolean; onMessage: (message: string) => void;
}) {
  const { rows } = useCloudOverview();
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  const run = async (dispatch: boolean) => {
    if (busy || !guide && dispatch) return;
    setBusy(true); setProblem('');
    try {
      const next = dispatch
        ? await api<GuideState>('cloudGuide.dispatch', { version: guide!.version, confirm: true })
        : await api<GuideState>('cloudGuide.refresh', {}, { timeoutMs: 60_000 });
      if (next.problem) setProblem(next.problem);
      else if (dispatch) onMessage(next.pending.length ? 'Sent the ready skills. Other changes still need review.' : 'Core batch sent. Each machine checks its permissions when it connects.');
    } catch (failure) { setProblem(guideError(failure)); }
    finally { setBusy(false); guideChanged(); }
  };
  const issue = problem || error || guide?.problem;
  const retry = <button className="button" disabled={busy || !online} onClick={() => void run(false)}><RefreshCw size={14} />Retry sync</button>;
  if (!guide && !issue) return null;
  if (!guide || guide.setup === 'unavailable') return <div className="guide-status" role="status">
    <Cloud size={16} />{!online ? 'Cloud sync is offline. Reconnect to check for changes.' : issue || (guide?.busy ? 'Checking Cloud sync…' : 'Waiting for Cloud sync.')}
    {online && !guide?.busy && retry}
  </div>;
  if (guide.readOnly) return <div className="guide-status" role="status"><Cloud size={16} />Cloud sync is read-only. Check your account access before making changes.{issue && retry}</div>;
  const managed = guide.setup === 'complete';
  const ready = readyBatch(guide, rows);
  const pending = ready.size;
  const needsReview = new Set([...guide.pending.filter(id => !ready.has(id)), ...guide.conflicts, ...guide.needsReview.map(s => s.itemId)]).size;
  return <section className="guide-status" aria-label="Cloud sync">
    <Cloud size={16} />
    <div className="guide-status-info">
      <strong>{pending ? `${pending} new Core skill${pending === 1 ? '' : 's'} ready to sync` : managed ? 'Cloud sync' : 'Choose skills to sync with Kiln Cloud'}</strong>
      {pending > 0 && <Pending state={{ ...guide, pending: [...ready] }} />}
      {managed && needsReview > 0 && <button className="text-button" onClick={openGuidedSetup}>Review changes ({needsReview})</button>}
      {managed && <WithheldNote guide={guide} />}
      {managed && guide.outcomes.length > 0 && <details><summary><ChevronDown size={14} />Last results</summary><GuideOutcomes state={guide} /></details>}
      {issue && <span className="guide-warning" role="alert">{issue}</span>}
    </div>
    {issue && retry}
    <button className={managed ? 'button' : 'button primary'} onClick={openGuidedSetup} disabled={!online || busy}>
      <Settings2 size={14} />{managed ? 'Manage sync' : 'Set up Cloud sync'}
    </button>
    {pending > 0 && <button className="button primary" disabled={!online || busy || guide.busy || Boolean(issue)} onClick={() => void run(true)}>
      <CloudUpload size={14} />Sync all machines
    </button>}
  </section>;
}
