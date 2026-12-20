import { useState } from 'react';
import { GitCompareArrows, History } from 'lucide-react';
import type { GuideChoice, GuidePreview, GuidePreviewInput, GuideScopeInput, GuideState } from '../../../packages/cloud/guided-contract';
import type { SyncRow, SyncView } from '../../../packages/cloud/sync';
import { api, shortHash } from './api';
import { InlineError, Modal } from './components';
import { Choice, guideProblem, MachineChoices, outcomeProblem, sameGuide } from './CloudSkillApproval';
import { CloudSkillDelivery } from './CloudSkillDelivery';
import { usesSkill } from './guided-model';
import { errorText } from './load-state';

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
type Removal = 'removeCore' | 'removeHere';
type Props = {
  row: SyncRow; view: SyncView; guide: GuideState; focusDeviceId?: string;
  onClose: () => void; onDone: (message: string) => Promise<void>; onHistory: () => void; onCompare?: () => void;
};

export function RemovalChoices({ guide, itemId, choice, choose, disabled }: {
  guide: GuideState; itemId: string; choice: Removal; choose: (value: Removal) => void; disabled?: boolean;
}) {
  const rule = guide.rules[itemId];
  const followers = guide.devices.filter(d => usesSkill(rule, d.id));
  const variants = Object.keys(rule.variants);
  const customized = Boolean(rule.variants[guide.thisDeviceId]);
  return <fieldset className="skill-choices" disabled={disabled}>
    <legend>Where should Kiln remove it?</legend>
    <Choice name="skill-remove" label="Remove from this machine" checked={choice === 'removeHere'} onChange={() => choose('removeHere')}
      description={customized ? 'Stop following here and preserve this customization. Other machines keep the skill.'
        : 'Remove managed copies here and exclude this machine from future syncs. Other machines keep the skill.'} />
    {rule.scope === 'core' && <Choice name="skill-remove" label="Remove from Core" checked={choice === 'removeCore'} onChange={() => choose('removeCore')}
      description={`Remove it on the next sync. ${count(followers.length, 'machine')} affected. ${count(variants.length, 'customized version')} preserved.`}>
      <div className="skill-affected">{followers.map(d => <span key={d.id}><bdi>{d.label}</bdi>{rule.variants[d.id] ? ' · Customized copy stays' : d.online ? '' : ' · Offline'}</span>)}</div>
    </Choice>}
  </fieldset>;
}

export function CloudSkillScope({ row, view, guide, focusDeviceId, onClose, onDone, onCompare, onHistory }: Props) {
  const { itemId } = row;
  // Keep the visible choice bound to the original version even when a background update arrives.
  const [initial] = useState({ guide, seq: row.cloud.seq, revision: row.local?.revision, library: view.library.identity });
  const rule = initial.guide.rules[itemId], variant = rule?.variants[initial.guide.thisDeviceId];
  const active = rule && rule.scope !== 'removed';
  const [scope, setScope] = useState<GuideScopeInput['scope']>(rule?.scope === 'selected' ? 'selected' : 'core');
  const [ids, setIds] = useState(() => guide.devices.filter(d => !active || usesSkill(rule, d.id)).map(d => d.id));
  const [remove, setRemove] = useState<Removal | null>(null);
  const [review, setReview] = useState<{ preview: GuidePreview; label: string }>();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const stale = !sameGuide(initial.guide, guide) || initial.library !== view.library.identity ||
    initial.seq !== row.cloud.seq || initial.revision !== row.local?.revision;
  const problem = stale ? 'This skill or its machines changed. Reopen to review the latest version.' : guideProblem(guide, view);
  const locked = Boolean(problem || busy || guide.busy);
  const assigned = (id: string) => Boolean(active && usesSkill(rule, id));
  const changed = scope !== rule?.scope || guide.devices.some(d => ids.includes(d.id) !== assigned(d.id));
  const offline = guide.devices.filter(d => !d.online && ids.includes(d.id) !== assigned(d.id));
  const run = async (action: () => Promise<void>) => {
    if (locked) return;
    setBusy(true); setError('');
    try { await action(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const preview = (choice: GuideChoice, label: string) => run(async () => {
    const input: GuidePreviewInput = { version: initial.guide.version, settings: initial.guide.settings, setup: false, choices: [choice] };
    const preview = await api<GuidePreview>('cloudGuide.preview', input);
    if (preview.steps.length !== 1 || preview.steps[0].itemId !== itemId) throw new Error('Review this skill again. The preview changed.');
    setReview({ preview, label });
  });
  const save = () => {
    if (!rule) return preview({ itemId, action: scope, deviceIds: ids }, 'Confirm and sync');
    return run(async () => {
      const input: GuideScopeInput = { itemId, scope, deviceIds: ids, version: initial.guide.version, confirm: true };
      const result = await api<GuideState>('cloudGuide.scope', input);
      if (result.problem) throw new Error(result.problem);
      await onDone(result.pending.includes(itemId) ? 'Saved to Core. Ready to sync from Machines.' : 'Machine assignments saved. Offline machines will check when they reconnect.');
    });
  };
  const apply = () => run(async () => {
    if (!review || review.preview.expiresAt <= Date.now()) throw new Error('This preview expired. Go back and review the changes again.');
    const result = await api<GuideState>('cloudGuide.apply', { token: review.preview.token, confirm: true });
    const outcome = result.outcomes.find(o => o.itemId === itemId);
    if (!outcome?.ok || result.problem) throw new Error(outcomeProblem(result, itemId) || 'Check this skill in Machines before trying again.');
    await onDone(result.pending.includes(itemId) ? 'Saved to Core. Ready to sync from Machines.' : outcome.detail);
  });
  const step = review?.preview.steps[0];
  const folders = step?.targetIds.map(id => view.targets.find(t => t.targetId === id)?.label || 'Unavailable folder');
  const close = () => { if (!busy) onClose(); };
  const back = () => { setError(''); if (review) setReview(undefined); else setRemove(null); };
  const label = remove === 'removeCore' ? 'Remove from Core' : 'Remove from this machine';
  const returning = rule?.scope === 'core' ? 'Return to Core' : 'Return to shared version';
  return <Modal title={review ? 'Review changes' : remove ? 'Remove skill' : 'Manage machines'} subtitle={row.title} onClose={close}>
    <div className="skill-scope">
      {step ? <>
        <h3>{review.label}</h3>
        <p>{step.detail}</p>
        {step.revision && <p>Revision <code>{shortHash(step.revision)}</code>{folders?.length ? ` · ${folders.join(', ')}` : ''}</p>}
        {remove && <p>{remove === 'removeCore' ? `${count(initial.guide.devices.filter(d => assigned(d.id)).length, 'machine')} affected. ${count(Object.keys(rule.variants).length, 'customized version')} preserved.` : 'Only this machine is affected.'} History stays available.</p>}
        <InlineError error={step.problem} />
      </> : remove ? <>
        <RemovalChoices guide={initial.guide} itemId={itemId} choice={remove} choose={setRemove} disabled={locked} />
        <p>History stays available. Kiln checks edited copies before removing anything.</p>
      </> : <>
        {variant && <div className="skill-variant">
          <b>Customized on this machine</b>
          <p>Local revision <code>{shortHash(variant.revision)}</code> started from <code>{shortHash(variant.base)}</code>.</p>
          {active && <button className="text-button" disabled={locked} onClick={() => void preview({ itemId, action: 'returnCore' }, returning)}>{returning}…</button>}
        </div>}
        {rule?.pending && <p className="notice">Saved to Core. Choose Sync all machines to send new installs.</p>}
        {guide.localOnly.includes(itemId) && <p>Local only on this machine. {active && <button className="text-button" disabled={locked} onClick={() => void preview({ itemId, action: 'receive' }, 'Sync here')}>Review shared version…</button>}</p>}
        <fieldset className="skill-choices" disabled={locked}>
          <legend>Which machines should use this skill?</legend>
          <Choice name="skill-scope" label="Core" checked={scope === 'core'} description="Include machines you add later. Uncheck a machine below to exclude it."
            onChange={() => { setScope('core'); setIds(guide.devices.filter(d => !rule?.excluded.includes(d.id)).map(d => d.id)); }} />
          <Choice name="skill-scope" label="Selected machines" checked={scope === 'selected'} description="Share updates only with the machines checked below."
            onChange={() => { setScope('selected'); if (!rule) setIds([guide.thisDeviceId]); }} />
          <MachineChoices focusDeviceId={focusDeviceId} guide={stale ? initial.guide : guide} itemId={itemId} ids={ids} onChange={setIds} />
        </fieldset>
        {!ids.length && <p role="status">Choose at least one machine.</p>}
        {offline.length > 0 && <p>Changes for {offline.map(d => d.label).join(', ')} stay pending until each machine reconnects, checks local permissions and reports back.</p>}
        {!stale && !view.error && !guide.problem && <CloudSkillDelivery guide={guide} row={row} />}
        {rule && guide.devices.some(d => assigned(d.id) && !ids.includes(d.id)) && <p className="notice warning">Removing managed copies from unchecked machines requires local permission. Customizations stay.</p>}
        <div className="wrap-actions">
          {onCompare && <button className="text-button" disabled={busy} onClick={onCompare}><GitCompareArrows size={14} />Compare changes…</button>}
          {row.cloud.state !== 'none' && <button className="text-button" disabled={busy} onClick={onHistory}><History size={14} />View history…</button>}
          {active && <button className="text-button danger-text" disabled={locked} onClick={() => setRemove('removeHere')}>Remove…</button>}
        </div>
      </>}
      <InlineError error={error || problem} />
    </div>
    <div className="modal-actions">
      <button className="button" disabled={busy} onClick={review || remove ? back : close}>{review || remove ? 'Back' : 'Cancel'}</button>
      {review ? <button className={remove ? 'button danger' : 'button primary'} disabled={locked || !!step?.problem || !!error} onClick={() => void apply()}>{review.label}</button>
        : remove ? <button className="button primary" disabled={locked} onClick={() => void preview({ itemId, action: remove }, label)}>Review removal</button>
        : <button className="button primary" disabled={locked || !ids.length || !changed} onClick={() => void save()}>{rule ? 'Save changes' : 'Review changes'}</button>}
    </div>
  </Modal>;
}
