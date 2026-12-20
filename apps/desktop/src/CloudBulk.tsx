import { useContext, useEffect, useRef, useState } from 'react';
import { Check, Loader2, TriangleAlert } from 'lucide-react';
import type { DistributionRule, GuideBulkInput, GuideBulkPreview, GuideState } from '../../../packages/cloud/guided-contract';
import { api, shortHash } from './api';
import { InlineError, Modal } from './components';
import { SkillCloud } from './CloudSkillApproval';
import { useCloudOverview } from './cloud-overview';
import { usesSkill } from './guided-model';
import { guideError } from './GuidedStatus';
import './cloud-bulk.css';

type Props = {
  itemIds: string[]; action: GuideBulkInput['action']; onClose: () => void;
  onSaved: () => void; onMessage: (text: string) => void;
};
const titles = { core: 'Make Core', selected: 'Assign to machines', local: 'Make local only' };
const count = (n: number) => `${n} skill${n === 1 ? '' : 's'}`;
const cancel = (token: string) => { void api('cloudGuide.cancel', { token }).catch(() => {}); };
const scope = (rule?: DistributionRule) => rule?.scope === 'core' ? 'Core' : rule?.scope === 'selected' ? 'Selected machines'
  : rule?.scope === 'removed' ? 'Removed from Core' : 'In Cloud';

function Review({ plan, action, result }: { plan: GuideBulkPreview; action: Props['action']; result?: GuideState }) {
  const outcomes = new Map(result?.outcomes.map(o => [o.itemId, o]));
  const pending = plan.steps.some(s => !s.problem && plan.rules[s.itemId]?.pending);
  const machines = (rule?: DistributionRule) => plan.devices.filter(d => rule && usesSkill(rule, d.id)).map(d =>
    <span key={d.id}><bdi>{d.label}</bdi>{d.id === plan.thisDeviceId ? ' (here)' : !d.online ? ' (offline)' : ''}</span>);
  return <>
    {action === 'local' ? <p>Keep files on this machine. Stop incoming sync, automatic Cloud publishing and queued uploads here.
      Existing Cloud versions and other machines’ assignments and files stay in place. GitHub settings stay unchanged.</p>
      : <>
        <p>{action === 'core' ? 'Include your machines, and ones you add later. Existing Core exclusions stay in place.'
          : 'Replace the assignments for each eligible skill. Machines no longer assigned may remove unchanged managed copies after checking local permissions.'}
          {' '}Customizations stay on their machines. Offline machines check when they reconnect.</p>
        {pending && <p className="notice">New Core installs on other machines wait for <b>Sync all machines</b>.</p>}
      </>}
    <ul className="cloud-bulk-list" aria-label={result ? 'Results by skill' : 'Changes by skill'}>
      {plan.steps.map(step => {
        const id = step.itemId, before = plan.before[id], after = plan.rules[id], outcome = outcomes.get(id);
        const issue = step.problem || (result && !outcome?.ok && (outcome?.detail || 'Check this skill in Machines.'));
        const from = plan.localOnly.includes(id) ? 'Local only' : step.action === 'publish' ? 'Approved here' : scope(before);
        const targets = machines(after);
        const removed = plan.devices.filter(d => before && usesSkill(before, d.id) && after && !usesSkill(after, d.id));
        return <li key={id}>
          <div className="cloud-bulk-title">
            <strong><bdi>{step.title}</bdi></strong>
            {step.revision && <code>{shortHash(step.revision)}</code>}
            {issue ? <span className="guide-warning"><TriangleAlert size={14} />{step.problem ? 'Skipped' : 'Check again'}</span>
              : result && <span className="guide-match"><Check size={14} />Saved</span>}
          </div>
          {issue ? <p>{issue}</p> : <>
            {action !== 'local' && <p>{from} → <b>{scope(after)}</b>{after?.pending && ' · Pending sync'}</p>}
            <p>{result && outcome?.detail || step.detail}</p>
            {action !== 'local' && <p className="cloud-bulk-devices">Assigned to {targets.length ? targets : 'no current machines'}</p>}
            {action === 'selected' && removed.length > 0 && <p className="cloud-bulk-devices guide-warning">No longer assigned to {removed.map(d =>
              <span key={d.id}><bdi>{d.label}</bdi>{!d.online && ' (offline)'}</span>)}</p>}
          </>}
        </li>;
      })}
    </ul>
  </>;
}

/** The selection stays fixed for the entire review, including while a save refreshes Library. */
export function CloudBulk(props: Props) {
  return <BulkDialog key={JSON.stringify([props.action, props.itemIds])} {...props} />;
}

function BulkDialog({ itemIds, action, onClose, onSaved, onMessage }: Props) {
  const overview = useCloudOverview(), { guide } = overview;
  const { online } = useContext(SkillCloud);
  const [ids, setIds] = useState<string[]>([]);
  const [plan, setPlan] = useState<GuideBulkPreview>();
  const [result, setResult] = useState<GuideState>();
  const [error, setError] = useState(''), [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState('');
  const body = useRef<HTMLDivElement>(null), held = useRef(''), active = useRef(true);
  const release = () => { if (held.current) cancel(held.current); held.current = ''; };
  const stale = plan && guide && (guide.version > plan.version || plan.thisDeviceId !== guide.thisDeviceId ||
    guide.devices.length !== plan.devices.length || plan.devices.some(d => !guide.devices.some(n => n.id === d.id && n.label === d.label)));
  const unavailable = !online || !guide || guide.setup === 'unavailable' ? 'Reconnect to Kiln Cloud to review changes.'
    : guide.readOnly ? 'Kiln Cloud is read-only. Check your access in Machines.' : '';
  const problem = unavailable || error || (expired || stale ? 'This review expired or the machines changed. Review the latest choices.' : '');
  const choosing = action === 'selected' && !plan && !result;
  const ready = plan?.steps.filter(s => !s.problem).length ?? 0;
  const saved = result?.outcomes.filter(o => o.ok).length ?? 0;
  const summary = result ? `${saved} saved · ${itemIds.length - saved} skipped or unconfirmed`
    : plan ? `${ready} ready · ${itemIds.length - ready} skipped` : count(itemIds.length) + ' selected';

  const review = async () => {
    if (!guide || busy || unavailable) return;
    release(); setPlan(undefined); setExpired(false); setError(''); setBusy('checking');
    try {
      const input: GuideBulkInput = action === 'selected' ? { action, itemIds, deviceIds: ids, version: guide.version } : { action, itemIds };
      const next = await api<GuideBulkPreview>('cloudGuide.bulkPreview', input);
      if (!active.current) return cancel(next.token);
      if (next.steps.length !== itemIds.length || next.steps.some((step, index) =>
        step.itemId !== itemIds[index] || step.targetIds.length || step.action === 'receive' || step.action === 'remove')) {
        cancel(next.token);
        throw new Error('The selected skills changed. Review them again.');
      }
      held.current = next.token; setPlan(next);
    } catch (failure) { if (active.current) setError(guideError(failure)); }
    finally { if (active.current) setBusy(''); }
  };
  useEffect(() => {
    active.current = true;
    const timer = action === 'selected' ? undefined : setTimeout(() => void review(), 0);
    return () => { clearTimeout(timer); active.current = false; release(); };
  }, []);
  useEffect(() => {
    if (!plan || result) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, plan.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [plan, result]);
  useEffect(() => {
    if (body.current && !busy) { body.current.scrollTop = 0; body.current.focus({ preventScroll: true }); }
  }, [plan, result, busy]);

  const apply = async () => {
    if (busy || problem || !plan || !ready || held.current !== plan.token) return;
    if (plan.expiresAt <= Date.now()) { setExpired(true); return; }
    held.current = ''; setBusy('saving');
    try {
      const state = await api<GuideState>('cloudGuide.apply', { token: plan.token, confirm: true });
      if (!active.current) return;
      if (state.problem) throw new Error(state.problem);
      setResult(state);
      const n = state.outcomes.filter(o => o.ok).length;
      onMessage(n === itemIds.length ? `Saved changes for ${count(n)}.` : 'Check the results for skipped or unconfirmed skills.');
      onSaved();
    } catch (failure) {
      if (active.current) { setError(guideError(failure)); void overview.refresh().catch(() => {}); }
    } finally { if (active.current) setBusy(''); }
  };
  const saving = busy === 'saving';
  const close = () => { if (!saving) onClose(); };
  return <Modal wide title={result ? 'Skill sync results' : titles[action]} subtitle={summary} onClose={close}>
    <div className="guide">
      <div ref={body} tabIndex={-1} className="guide-body" aria-busy={!!busy}>
        {busy && <p role="status" className="guide-working"><Loader2 size={15} className="spin" />{saving ? 'Saving changes…' : 'Checking skills…'}</p>}
        {!busy && choosing && guide && <fieldset className="skill-choices">
          <legend>Which machines should use these skills?</legend>
          <p>These choices replace the current assignments. You’ll see the changes for each skill before confirming.</p>
          <div className="skill-devices">
            {guide.devices.map(d => <label key={d.id}>
              <input type="checkbox" checked={ids.includes(d.id)} onChange={e =>
                setIds(e.target.checked ? [...ids, d.id] : ids.filter(id => id !== d.id))} />
              <span><bdi>{d.label}</bdi></span>
              <small>{d.id === guide.thisDeviceId ? 'This machine' : d.online ? 'Online' : 'Offline'}</small>
            </label>)}
          </div>
        </fieldset>}
        {!busy && plan && <Review plan={plan} action={action} result={result} />}
      </div>
      {!busy && !result && <InlineError error={problem} />}
      <div className="modal-actions">
        {result ? <button className="button primary" onClick={close}>Done</button> : <>
          {plan && action === 'selected' && <button className="button" disabled={!!busy} onClick={() => {
            release(); setPlan(undefined); setExpired(false); setError('');
          }}>Back</button>}
          <button className="button" disabled={saving} onClick={close}>Cancel</button>
          {plan && !problem ? <button className="button primary" disabled={!!busy || !ready} onClick={() => void apply()}>Confirm changes</button>
            : <button className="button primary" disabled={!!busy || !!unavailable || (choosing && !ids.length)}
              onClick={() => void review()}>{problem ? 'Check again' : 'Review changes'}</button>}
        </>}
      </div>
    </div>
  </Modal>;
}
