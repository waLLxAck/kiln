import { useContext, useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronsRight, Cloud, Loader2, ShieldCheck } from 'lucide-react';
import type { GuidePreview, GuidePreviewInput, GuideSettings, GuideState, GuideStep } from '../../../packages/cloud/guided-contract';
import type { SyncTarget, SyncView } from '../../../packages/cloud/sync';
import type { MachineAccess } from '../../../packages/cloud/machine-access';
import type { Installation, Snapshot } from '../../../packages/protocol/schema';
import type { Connected, useCloud } from './Cloud';
import { api } from './api';
import { InlineError, Modal } from './components';
import { SkillCloud } from './CloudSkillApproval';
import { GuidedLocations, hasDestinations, initialDestinations, prepareDestinations, type DestinationSelection } from './GuidedLocations';
import { GuidedSkills } from './GuidedSkills';
import { guideChanged, guideError, GuideOutcomes } from './GuidedStatus';
import { copyIssues, guideChoices, guideItems, initialPicks, type GuideItem, type Picks } from './guided-model';
import { allowsLess, accessText, AccessSelect } from './MachineAccess';
import './guided-setup.css';

export { openGuidedSetup } from './GuidedStatus';

type Props = {
  cloud: ReturnType<typeof useCloud>; snapshot: Snapshot; installations: Installation[];
  refresh: () => Promise<unknown>; onOpenItem?: (itemId: string) => void;
  /** Opens one copy's dialog over setup. Settles when it closes. */
  onResolve?: (itemId: string, targetId: string) => Promise<void>;
};

/** Keep the offer mounted across navigation, but never carry a selection or consent token across accounts or libraries. */
export function GuidedSetup(props: Props) {
  const { state, guide } = props.cloud;
  const [opened, setOpened] = useState('');
  const offered = useRef('');
  const connection = state?.status === 'connected' && state.ready ? state : null;
  const key = connection ? JSON.stringify([connection.keyId, connection.account, props.snapshot.root]) : '';
  useEffect(() => {
    const open = () => { if (key && !guide?.readOnly) { offered.current = key; setOpened(key); } };
    window.addEventListener('kiln:guided-setup', open);
    // An empty machine may have completed setup before another computer creates the account library.
    if (!key || guide?.setup === 'complete') offered.current = '';
    if (!opened && connection?.online && guide?.setup === 'offer' && key !== offered.current) open();
    return () => window.removeEventListener('kiln:guided-setup', open);
  }, [guide?.setup, guide?.readOnly, connection?.online, key, opened]);
  if (!opened) return null;
  const readOnly = guide?.readOnly && guide.setup !== 'unavailable';
  if (!connection || opened !== key || readOnly) return <Modal title="Cloud sync stopped" onClose={() => setOpened('')}>
    <p>{readOnly ? 'Your account is now read-only. Check your Cloud access in Machines.' : 'This connection or library is no longer active. Reopen sync in Machines after connecting.'}</p>
    <div className="modal-actions"><button className="button" onClick={() => setOpened('')}>Close</button></div>
  </Modal>;
  return <GuideDialog key={key} {...props} connection={connection} onClose={() => setOpened('')} />;
}

type Draft = { guide: GuideState; view: SyncView; items: GuideItem[]; picks: Picks; locations: DestinationSelection; settings: GuideSettings; access: Record<string, MachineAccess> };
type Stage = 'join' | 'skills' | 'settings' | 'review' | 'done';
const stages = { skills: 'Skills', settings: 'This machine', review: 'Review' };
const preferences = {
  updates: 'Automatically update approved skills',
  installs: 'Install skills my other machines assign',
  removals: 'Apply removals my other machines request',
  notifications: 'Notify me when changes are applied',
};
const applyingLabel = 'Applying confirmed changes…';
const inventory = 'Kiln automatically shares an encrypted status report for Cloud-managed skills with your linked machines, except ones you give no access. Local only skills and drafts stay private.';
/**
 * Setting up sync is when the person decides who may change this machine. The machines already there are why they sync, so those
 * start at "Can change", shown and confirmed here. One that joined later, or whose access the person chose before, keeps what it
 * has until they say otherwise.
 */
const initialAccess = (connection: Connected, setup: boolean) => Object.fromEntries(connection.machines.filter(m => !m.self && m.status === 'trusted')
  .map(m => [m.id, setup && m.access === 'view' && !m.later && !m.chosen ? 'change' : m.access]));

function GuideDialog({ cloud, connection, snapshot, installations, refresh, onOpenItem, onResolve, onClose }: Props & { connection: Connected; onClose: () => void }) {
  const [draft, setDraft] = useState<Draft>();
  const [join, setJoin] = useState('');
  const [stage, setStage] = useState<Stage>('skills');
  const [preview, setPreview] = useState<GuidePreview>();
  // The confirmed plan stays on screen while it runs. Its token is spent, so it can't be confirmed again.
  const [applying, setApplying] = useState<GuidePreview>();
  const [outcome, setOutcome] = useState<GuideState>();
  const [busy, setBusy] = useState('Checking Kiln Cloud…'), [error, setError] = useState('');
  const [expired, setExpired] = useState(false), [deferFailed, setDeferFailed] = useState(false);
  const body = useRef<HTMLDivElement>(null), active = useRef(true);
  const setup = (draft?.guide ?? cloud.guide)?.setup !== 'complete';
  const choices = draft ? guideChoices(draft.items, draft.picks, draft.guide) : [];
  const stale = Boolean(draft && cloud.guide && cloud.guide.setup !== 'unavailable' && (cloud.guide.version > draft.guide.version ||
    (cloud.guide.setup === 'offer' && draft.guide.setup === 'complete') ||
    cloud.guide.thisDeviceId !== draft.guide.thisDeviceId ||
    cloud.guide.devices.length !== draft.guide.devices.length ||
    draft.guide.devices.some(device => !cloud.guide?.devices.some(d => d.id === device.id))));
  const problem = !connection.online ? 'This machine is offline. Reconnect to check for changes.'
    : cloud.guide?.setup === 'unavailable' ? cloud.guide.problem || 'Waiting for Kiln Cloud.'
    : stale ? 'Another machine changed your sync choices. Check again to review the latest version.'
    : expired ? 'This review expired. Check again before confirming.' : '';
  const run = async (label: string, action: () => Promise<void>) => {
    setBusy(label); setError('');
    try { await action(); }
    catch (failure) { setError(guideError(failure)); }
    finally { setBusy(''); }
  };
  /**
   * `previous`: check again in place after resolving a copy, keeping the folders, preferences and every choice still offered.
   * `keep`: the review stays on screen meanwhile; its plan is made again right after.
   */
  const load = async (previous?: Draft, keep = false) => {
    if (!keep) { setPreview(undefined); setExpired(false); }
    const guide = await api<GuideState>('cloudGuide.refresh', {}, { timeoutMs: 60_000 });
    if (!active.current) return;
    if (guide.setup === 'unavailable') throw new Error(guide.problem || 'Cloud sync isn’t available. Check your connection and try again.');
    if (guide.readOnly) throw new Error('Cloud sync needs write access. Check your account in Machines.');
    const view = await api<SyncView>('cloudSync.state', {}, { timeoutMs: 20_000 });
    if (view.status !== 'ready' || view.error || view.readOnly) throw new Error(view.error || view.reason || 'Cloud sync needs write access. Check your account in Machines.');
    const joining = !view.library.identity && Boolean(view.library.adoptable.length || view.library.unavailable);
    if (guide.problem && !joining) throw new Error(guide.problem);
    const items = guideItems(view.rows, guide), settings = previous?.settings ?? guide.settings;
    const locations = previous?.locations ?? initialDestinations(view.targets, guide.setup === 'complete' ? settings.targetIds : undefined);
    const fresh = initialPicks(items, guide), groups = new Map(previous?.items.map(item => [item.row.itemId, item.group]));
    const picks = Object.fromEntries(items.map(({ row, group }) => [row.itemId,
      groups.get(row.itemId) === group && previous?.picks[row.itemId] || fresh[row.itemId]]));
    const access = { ...initialAccess(connection, guide.setup !== 'complete'), ...previous?.access };
    const next: Draft = { guide, view, items, settings, locations, picks, access };
    setDraft(next);
    if (!previous || joining) {
      setJoin(view.library.adoptable.length === 1 ? view.library.adoptable[0].library : '');
      setStage(joining ? 'join' : 'skills');
    }
    guideChanged();
    return joining ? undefined : next;
  };
  /** After a dialog over setup closes: read the skills again in place and, on the review, make the plan again with what it settled. */
  const again = async (current: Draft | undefined) => {
    setBusy('Checking skills and folders…');
    const reviewing = stage === 'review';
    try {
      const next = await load(current, reviewing);
      if (next && reviewing && active.current) await plan(next);
    } catch (failure) {
      // The plan on screen no longer matches what was just changed: it can't be confirmed.
      if (reviewing) setPreview(undefined);
      throw failure;
    }
  };
  // Setup stays still from the click until the list is read again, so a choice made while the copy opens isn't replaced by `draft`.
  const resolve = (itemId: string, targetId: string) => {
    if (busy || !onResolve) return;
    return run('Opening the copy…', async () => {
      await onResolve(itemId, targetId);
      if (!active.current) return;
      await again(draft);
    });
  };
  const retry = () => {
    setDraft(undefined);
    void run('Checking Kiln Cloud…', async () => { await load(); });
  };
  const cloudReviews = useContext(SkillCloud);
  /** Like `resolve`: the review opens over setup, which checks again in place when it closes. */
  const reviewed = (label: string, open: () => Promise<void>) => {
    if (busy) return;
    return run(label, async () => {
      await open();
      if (!active.current) return;
      await again(draft);
    });
  };
  useEffect(() => {
    active.current = true;
    const timer = setTimeout(retry, 0);
    return () => { clearTimeout(timer); active.current = false; };
  }, []);
  useEffect(() => {
    if (busy || !body.current) return;
    body.current.scrollTop = 0;
    body.current.focus({ preventScroll: true });
  }, [stage, busy]);
  useEffect(() => {
    if (!preview || stage !== 'review') return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [stage, preview]);

  const leave = (itemId?: string) => {
    if (busy) return;
    const close = () => { onClose(); if (itemId) onOpenItem?.(itemId); };
    if (stage === 'done' || deferFailed || (!preview && (!setup || draft?.guide.setup === 'later'))) return close();
    void run('Saving for later…', async () => {
      try { await api<GuideState>('cloudGuide.defer'); }
      catch (failure) {
        setDeferFailed(true);
        throw new Error(`${guideError(failure)} Kiln couldn’t save Later. Setup may appear again.`);
      }
      guideChanged(); close();
    });
  };
  const adopt = () => void run('Joining your library…', async () => {
    await api('cloudSync.adopt', { library: join, confirm: true });
    if (!active.current) return;
    setDraft(undefined); setJoin('');
    await load();
  });
  /** Prepares the chosen folders and asks for the plan to confirm. */
  async function plan(current: Draft) {
    const targetIds = await prepareDestinations(current.locations, current.view.targets);
    if (!active.current) return;
    const settings = { ...current.settings, targetIds };
    const setup = current.guide.setup !== 'complete', choices = guideChoices(current.items, current.picks, current.guide);
    const updateSettings = setup || !choices.length || JSON.stringify(settings) !== JSON.stringify(current.guide.settings);
    const input: GuidePreviewInput = { version: current.guide.version, setup: updateSettings, choices, settings };
    const proposed = await api<GuidePreview>('cloudGuide.preview', input);
    if (!active.current) return;
    // Preparing new folders enrolls them locally. The preview refreshes the catalog with their exact target IDs.
    const view = await api<SyncView>('cloudSync.state', {}, { timeoutMs: 20_000 });
    if (view.status !== 'ready' || view.error || view.readOnly || view.library.identity !== current.view.library.identity ||
      proposed.settings.targetIds.some(id => !view.targets.some(t => t.targetId === id))) throw new Error('The library or folders changed. Check again.');
    // A folder scan can discover drafts. Keep them visible without adding them to the plan or resetting the selection.
    const discovered = guideItems(view.rows.filter(r => !current.picks[r.itemId] && r.local && !r.local.approved), current.guide);
    const picks = { ...current.picks, ...initialPicks(discovered, current.guide, true) };
    setDraft({ ...current, view, items: [...current.items, ...discovered], picks });
    setPreview(proposed); setExpired(false); setStage('review');
  }
  const review = (current: Draft) => void run('Checking skills and folders…', () => plan(current));
  /**
   * What the other machines may do here. `less`: only what takes something away. That goes first, so this machine reports and
   * applies nothing in between that the person just ruled out. The rest comes after the plan, so what was confirmed is applied first.
   */
  const saveAccess = async (less: boolean) => {
    const failed: string[] = [];
    for (const m of connection.machines) {
      const access = draft?.access[m.id];
      // A choice that happens to be the default is kept too, so a later setup doesn't offer more again.
      if (m.self || !access || (access === m.access && (m.chosen || m.later))) continue;
      if (less !== allowsLess(access, m.access)) continue;
      try { await api('cloud.setAccess', { deviceId: m.id, access }); } catch { failed.push(m.name); }
    }
    if (failed.length) throw new Error(less ? `Kiln couldn’t save what ${failed.join(' and ')} can do here, so nothing was synced. Try again.`
      : `Cloud sync is set up, but Kiln couldn’t save what ${failed.join(' and ')} can do here. Choose it again under Machines, Access to this machine.`);
  };
  const apply = (plan: GuidePreview) => void run(applyingLabel, async () => {
    // Nothing was sent if this fails, so the same review can be confirmed again.
    await saveAccess(true);
    // A token is single use, including after a failed or uncertain reply.
    setPreview(undefined); setApplying(plan);
    try {
      const result = await api<GuideState>('cloudGuide.apply', { token: plan.token, confirm: true });
      setOutcome(result); setStage('done');
      await saveAccess(false);
    } finally {
      setApplying(undefined);
      guideChanged();
      await refresh();
    }
  });
  const progress = busy === applyingLabel ? cloud.guide?.progress : null;

  const done = stage === 'done' && outcome;
  const loading = !draft && !error;
  const title = done ? 'Cloud sync results' : stage === 'join' ? 'Join your Cloud library' : setup ? 'Set up Cloud sync' : 'Manage sync';
  const adjustable = draft && !done && stage !== 'join';
  return <Modal wide title={title} subtitle={`${connection.name} · ${connection.account}`} onClose={() => leave()}>
    <div className="guide">
      {adjustable && <ol className="guide-progress" aria-label="Sync steps">{Object.entries(stages).map(([key, label]) =>
        <li key={key} aria-current={key === stage ? 'step' : undefined}>{label}</li>)}</ol>}
      <div ref={body} tabIndex={-1} className="guide-body" aria-busy={Boolean(busy)} inert={Boolean(busy && draft)}>
        {loading && <p role="status"><Loader2 className="spin" size={16} /> {busy}</p>}
        {done && <Results state={done} />}
        {draft && stage === 'join' && <JoinLibrary library={draft.view.library} selected={join} onSelect={setJoin} />}
        {draft && stage === 'skills' && <>
          <GuidedSkills guide={draft.guide} items={draft.items} picks={draft.picks} onChange={picks => setDraft({ ...draft, picks })}
            onInspect={onOpenItem ? leave : undefined} onResolve={onResolve ? (itemId, targetId) => void resolve(itemId, targetId) : undefined}
            onPublish={itemId => void reviewed('Waiting for the Publish review…', () => cloudReviews.publish({ itemId }))}
            onReview={itemId => void reviewed('Waiting for the review…', () => cloudReviews.review(itemId))} onFresh={() => { setDraft({ ...draft, picks: initialPicks(draft.items, draft.guide, true) }); setStage('settings'); }} />
          <InstalledOnly snapshot={snapshot} installations={installations} view={draft.view} />
        </>}
        {draft && stage === 'settings' && <>
          <h3>Where should Kiln install skills?</h3>
          <GuidedLocations targets={draft.view.targets} value={draft.locations} onChange={locations => setDraft({ ...draft, locations })} />
          <h3>How should this machine sync?</h3>
          <div className="guide-options">{(Object.keys(preferences) as (keyof typeof preferences)[]).map(key =>
            <label key={key}><input type="checkbox" checked={draft.settings[key]} onChange={e => setDraft({ ...draft, settings: { ...draft.settings, [key]: e.target.checked } })} />{preferences[key]}</label>)}</div>
          <PeerAccess connection={connection} value={draft.access} onChange={access => setDraft({ ...draft, access })} />
          <TrustNote guide={draft.guide} />
          <p className="guide-note"><ShieldCheck size={16} />{inventory}</p>
          <p className="guide-footnote">Review saves these folders in Kiln and may scan them locally, even if you finish later. Publishing, assignments and installs wait for confirmation.</p>
        </>}
        {draft && stage === 'review' && (preview || applying) && <Review connection={connection} draft={draft} plan={(preview ?? applying)!}
          settle={preview && !busy ? {
            publish: itemId => void reviewed('Waiting for the Publish review…', () => cloudReviews.publish({ itemId })),
            review: itemId => void reviewed('Waiting for the review…', () => cloudReviews.review(itemId)),
            resolve: onResolve ? (itemId, targetId) => void resolve(itemId, targetId) : undefined,
            inspect: onOpenItem ? leave : undefined,
          } : undefined} />}
        {stage === 'review' && !preview && error && <p>Check again to see which changes were saved before trying another sync.</p>}
      </div>
      {busy && !loading && <p role="status" className="guide-working"><Loader2 className="spin" size={14} /> {progress?.total
        ? `Syncing ${Math.min(progress.done + 1, progress.total)} of ${progress.total} skill${progress.total === 1 ? '' : 's'}…` : busy}</p>}
      {!busy && <InlineError error={error || (!done && problem) || ''} />}
      <div className="modal-actions">
        <button className="button" disabled={Boolean(busy)} onClick={() => leave()}>{done ? 'Done' : deferFailed ? 'Close' : setup ? 'Later' : 'Cancel'}</button>
        {adjustable && <span>{stage === 'skills' && (setup ? `${draft.items.filter(i => draft.picks[i.row.itemId].checked).length} selected here` : `${choices.length} changes`)}</span>}
        {adjustable && (stage === 'settings' || stage === 'review') && <button className="button" disabled={Boolean(busy)} onClick={() => { setError(''); setExpired(false); setStage(stage === 'settings' ? 'skills' : 'settings'); }}>Back</button>}
        {!done && !busy && (error || problem || stage === 'join' && draft?.view.library.unavailable) ? <button className="button" disabled={!connection.online} onClick={retry}>Check again</button> : null}
        {draft && !done && !problem && <fieldset disabled={Boolean(busy)} className="guide-next">
          {stage === 'join' && <button className="button primary" disabled={!join} onClick={adopt}><Cloud size={15} />Join library</button>}
          {stage === 'skills' && <button className="button primary" onClick={() => setStage('settings')}>Continue<ArrowRight size={15} /></button>}
          {stage === 'settings' && <button className="button primary" disabled={!hasDestinations(draft.locations)} onClick={() => review(draft)}>Review changes<ChevronsRight size={15} /></button>}
          {stage === 'review' && preview && <button className="button primary" onClick={() => apply(preview)}><Check size={15} />Confirm and sync</button>}
        </fieldset>}
      </div>
    </div>
  </Modal>;
}

function JoinLibrary({ library, selected, onSelect }: { library: SyncView['library']; selected: string; onSelect: (handle: string) => void }) {
  return <>
    <h3>Use the same library on this machine</h3>
    <p>Joining permanently links this local library to the Cloud library you choose. You’ll review skills before anything is approved, installed or published.</p>
    <div className="guide-section" role="radiogroup" aria-label="Verified Cloud libraries">
      {library.adoptable.map(choice => <label key={choice.library} className="guide-row">
        <input type="radio" name="library" checked={selected === choice.library} onChange={() => onSelect(choice.library)} />
        <span className="guide-description">
          <strong>Library {choice.code} · {choice.items} skill{choice.items === 1 ? '' : 's'}</strong>
          {choice.examples.length > 0 && <bdi>{choice.examples.join(', ')}</bdi>}
          <small>Updated {new Date(choice.updatedAt).toLocaleString()}</small>
        </span>
      </label>)}
    </div>
    {library.unavailable > 0 && <p className="guide-warning" role="alert">Kiln couldn’t verify every library. Check again if yours is missing.</p>}
  </>;
}

/** A fresh folder scan can lead the Cloud catalog. Never infer approvals from the presence of a folder. */
function InstalledOnly({ snapshot, installations, view }: Pick<Props, 'snapshot' | 'installations'> & { view: SyncView }) {
  const known = new Set(view.rows.map(row => row.itemId));
  const installed = new Set(installations.filter(c => c.scope === 'personal' && !known.has(c.itemId)).map(c => c.itemId));
  const items = snapshot.items.filter(item => item.kind === 'skill' && !item.deletedAt && installed.has(item.id));
  if (!items.length) return null;
  return <details className="guide-section"><summary>Installed outside this list ({items.length})</summary>
    <p>Review in Library before syncing.</p>
    {items.map(item => <div key={item.id} className="guide-row"><bdi>{item.title}</bdi></div>)}
  </details>;
}

function TrustNote({ guide }: { guide: GuideState }) {
  return guide.writeTrust ? <p className="guide-footnote">Kiln protects edited copies and asks before applying sensitive changes.</p>
    : <p className="guide-note guide-warning"><ShieldCheck size={16} />This build of Kiln can’t change this machine by itself yet. Kiln saves your preferences, but you’ll confirm updates, installs and removals here.</p>;
}

/** What each other machine may do to this one (MachineAccess.tsx), chosen as part of setting up sync. */
function PeerAccess({ connection, value, onChange }: { connection: Connected; value: Draft['access']; onChange: (access: Draft['access']) => void }) {
  const others = connection.machines.filter(m => !m.self && value[m.id]);
  if (!others.length) return null;
  return <>
    <h3>Which machines can change this one?</h3>
    <div className="guide-section" role="group" aria-label="What your other machines can do here">{others.map(m => <div key={m.id} className="guide-row">
      <span className="guide-description"><strong><bdi>{m.name}</bdi></strong><small>{accessText[value[m.id]].hint}</small></span>
      <AccessSelect name={m.name} value={value[m.id]} onChange={access => onChange({ ...value, [m.id]: access })} />
    </div>)}</div>
    <p className="guide-footnote">Only this machine keeps these choices. Machines you add later can view this one, not change it, until you allow more.</p>
  </>;
}

const actionNames = { publish: 'Publish', receive: 'Receive', remove: 'Remove here', assign: 'Assign', skip: 'Skip here' };
function folders(ids: string[], targets: SyncTarget[]) {
  return ids.map(id => {
    const target = targets.find(t => t.targetId === id);
    return target ? `${target.label} (${target.place})` : 'Unavailable folder';
  }).join(', ');
}
/** What settles a skill the plan leaves out. Each opens over setup, which then makes the plan again; `inspect` leaves setup for later. */
type Settle = {
  publish: (itemId: string) => void; review: (itemId: string) => void;
  resolve?: (itemId: string, targetId: string) => void; inspect?: (itemId: string) => void;
};
/** The one next step for a skill left out of the plan: its own review first, then the copy in the way, else the skill in Library. */
function Settle({ step, view, settle }: { step: GuideStep; view: SyncView; settle: Settle }) {
  const row = view.rows.find(r => r.itemId === step.itemId);
  const copy = row && copyIssues(row)[0];
  if (step.review === 'publish') return <button className="text-button" title="Check every file of the version approved here, then publish it" onClick={() => settle.publish(step.itemId)}>Review and publish…</button>;
  if (step.review === 'incoming') return <button className="text-button" title="Check every file and change of the Kiln Cloud version, then approve it here" onClick={() => settle.review(step.itemId)}>Review…</button>;
  if (copy && settle.resolve) return <button className="text-button" title="Compare this copy with the approved version, then keep, replace or remove it" onClick={() => settle.resolve!(copy.itemId, copy.targetId)}>Resolve…</button>;
  // Only in Kiln Cloud so far: there is no page of its own to open, so the skill here that holds its folder name.
  const open = row?.local && !row.local.deleted ? step.itemId : step.holder;
  if (open && settle.inspect) return <button className="text-button" onClick={() => settle.inspect!(open)}>Open in Library</button>;
  return null;
}
function Review({ connection, draft, plan, settle }: { connection: Connected; draft: Draft; plan: GuidePreview; settle?: Settle }) {
  const { guide, view } = draft;
  const blocked = plan.steps.filter(step => step.problem);
  const changes = plan.steps.filter(step => !step.problem && step.action !== 'skip');
  const labels = { updates: 'Updates', installs: 'Installs', removals: 'Removals', notifications: 'Notifications' };
  const enabled = (Object.keys(labels) as (keyof typeof labels)[]).filter(key => plan.settings[key]).map(key => labels[key]);
  const peers = connection.machines.filter(m => !m.self && draft.access[m.id]);
  const localDrafts = draft.items.filter(({ group }) => group === 'approval' || group === 'private');
  return <>
    <h3>Review changes on {guide.devices.find(device => device.id === guide.thisDeviceId)?.label ?? 'this machine'}</h3>
    {!view.library.identity && changes.some(s => s.action === 'publish') && <p>This will create your account library in Kiln Cloud.</p>}
    {changes.some(s => s.action === 'receive') && <p>Receiving a skill approves the exact Cloud version here and installs it in the listed folders.</p>}
    <div className="guide-summary">
      <strong>Default folders</strong><span>{folders(plan.settings.targetIds, view.targets)}</span>
      <strong>Enabled here</strong><span>{enabled.join(' · ') || 'Review each change here'}</span>
      {peers.length > 0 && <><strong>Other machines</strong><span>{peers.map(m => `${m.name}: ${accessText[draft.access[m.id]].label}`).join(' · ')}</span></>}
    </div>
    {!guide.writeTrust && <p className="guide-warning guide-footnote">This build requires local confirmation for updates, installs and removals.</p>}
    <p className="guide-footnote">Machines that can view this one automatically receive encrypted status reports for Cloud-managed skills only.</p>
    <h4>{changes.length} ready · {blocked.length} to review first · {plan.steps.length - changes.length - blocked.length} skipped</h4>
    {blocked.length > 0 && <p className="guide-footnote">Confirm and sync applies what’s ready. The skills to review first stay as they are until you settle them, here or later in Manage sync.</p>}
    {!changes.length && <p>Confirm to save your preferences and any exclusions.</p>}
    {changes.some(step => plan.rules[step.itemId]?.pending) && <p className="guide-footnote">New Core skills wait for <b>Sync all machines</b> before other computers install them.</p>}
    <ul className="guide-results" aria-label="Changes to confirm">
      {[...blocked, ...plan.steps.filter(step => !step.problem)].map(step => {
        const rule = plan.rules[step.itemId];
        const assigned = rule?.scope === 'selected' ? guide.devices.filter(d => rule.included.includes(d.id)) : [];
        return <li key={step.itemId}>
          <span className={step.problem ? 'guide-warning' : 'guide-action'}>{step.problem ? 'Review first' : actionNames[step.action]}</span>
          <div className="guide-description">
            <strong><bdi>{step.title}</bdi> {step.revision && <code title={step.revision}>{step.revision.slice(0, 8)}</code>}</strong>
            <span>{step.detail}</span>
            {step.problem && <span className="guide-warning">{step.problem}</span>}
            {!!step.targetIds.length && <small>{folders(step.targetIds, view.targets)}</small>}
            {!step.problem && step.action !== 'skip' && step.action !== 'remove' && rule && <small>{rule.scope === 'core' ? 'Core' : 'Selected machines'}{assigned.length ? ' · ' + assigned.map(d => d.label + (d.online ? '' : ' (offline)')).join(', ') : ''}</small>}
          </div>
          {step.problem && settle && <Settle step={step} view={view} settle={settle} />}
        </li>;
      })}
    </ul>
    {localDrafts.length > 0 && <details className="guide-section"><summary>Left private or unchanged ({localDrafts.length})</summary>
      {localDrafts.map(({ row, detail }) => <div key={row.itemId} className="guide-row"><bdi>{row.title}</bdi><small>{detail}</small></div>)}
    </details>}
  </>;
}

function Results({ state }: { state: GuideState }) {
  const failed = state.outcomes.filter(o => !o.ok);
  return <>
    <h3>{state.setup === 'complete' ? 'Sync preferences saved' : 'Check Cloud sync in Machines'}</h3>
    {state.problem && <p role="alert" className="guide-warning">{state.problem}</p>}
    {failed.length > 0 && <p role="alert" className="guide-warning">{failed.length} skill{failed.length === 1 ? '' : 's'} still need attention. Review the results below.</p>}
    {state.pending.length > 0 && <p className="guide-note"><Cloud size={16} />{state.pending.length} new Core skill{state.pending.length === 1 ? '' : 's'} waiting. Choose Sync all machines in Machines when you’re ready.</p>}
    <GuideOutcomes state={state} />
  </>;
}
