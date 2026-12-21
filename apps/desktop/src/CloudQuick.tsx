import { useContext, useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Check, Cloud, CloudOff, CloudUpload, FileDiff, GitCompareArrows, Laptop, Loader2, RefreshCw, TriangleAlert } from 'lucide-react';
import { approveText, type GuideState } from '../../../packages/cloud/guided-contract';
import type { SyncRow } from '../../../packages/cloud/sync';
import type { CloudState } from '../../../packages/cloud/view';
import { api } from './api';
import { cloudActivity, countLabel } from './cloud-activity';
import { useCloudOverview } from './cloud-overview';
import { copyIssues } from './guided-model';
import { canCompareSkill } from './machine-skills';
import { guideError, openGuidedSetup } from './GuidedStatus';
import { CloudConflict } from './CloudConflict';
import { SkillCloud, useApproveDraft } from './CloudSkillApproval';
import { JoinedNote, LinkingHelp, WithheldNote } from './MachineAccess';
import { InlineError, Modal } from './components';

function checkedAt(at: number | null | undefined) {
  if (!at) return 'Waiting for the first Cloud check';
  const minutes = Math.max(0, Math.floor((Date.now() - at) / 60000));
  if (minutes === 0) return 'Checked just now';
  if (minutes < 60) return 'Last checked ' + minutes + ' min ago';
  return 'Last checked ' + new Date(at).toLocaleString();
}

type Props = {
  state: CloudState | null; error: string;
  machines: () => void; onSaved: () => Promise<unknown>;
  /** Opens one copy's dialog (compare, keep, replace or remove) over this panel. Settles when it closes. */
  onResolve?: (itemId: string, targetId: string) => Promise<void>;
  onOpenItem?: (itemId: string) => void;
};

/** Keep the current workspace mounted. Every panel and conflict preview is scoped to the
 * library and enrollment by App's key. Opening the panel reads existing state only. */
export function CloudQuick({ state, error, machines, onSaved, onResolve, onOpenItem }: Props) {
  const { guide, view, rows, refresh } = useCloudOverview();
  const activity = useMemo(() => guide && view ? cloudActivity(guide, rows) : null, [guide, view, rows]);
  const [open, show] = useState(false), [conflict, compare] = useState('');
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(''), [notice, setNotice] = useState('');
  const [, tick] = useState(0);
  const approve = useApproveDraft(onOpenItem && (id => { close(); onOpenItem(id); }));
  const cloud = useContext(SkillCloud);
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => tick(n => n + 1), 30_000);
    return () => clearInterval(timer);
  }, [open]);

  // Keys kept on this machine that can't be read now: say so instead of disappearing. Machines has Try again and Forget….
  if (state && ((state.status === 'unavailable' && state.stored) || state.status === 'recovery')) {
    const label = state.status === 'recovery' ? 'Keys can’t be read' : 'Keys locked';
    return <button className="nav-item cloud-quick" aria-label={`Kiln Cloud sync status: ${label}. Opens Machines`} data-attention title={state.reason} onClick={machines}>
      <CloudOff size={17} /><span>Kiln Cloud<small>{label}</small></span><TriangleAlert />
    </button>;
  }
  if (!state || !('account' in state)) return null;
  const ready = state.status === 'connected' && state.ready;
  const online = ready && state.online;
  const issue = error || state.error || guide?.problem || view?.error;
  const readOnly = guide?.readOnly || view?.readOnly;
  const managed = guide?.setup === 'complete';
  // Background checks run after focus, library changes and Cloud notices. Keep showing the last result while they run;
  // only a check started here, or the very first one, says it is checking.
  const reviewing = busy || (guide?.busy && !activity);
  // Waiting machines need the person only while this one doesn't link them by itself.
  const joining = state.status === 'connected' && state.asking ? state.machines.filter(m => m.status === 'pending' && !m.declined) : [];
  const locked = state.status === 'pending' && state.library;
  const summary = state.status === 'confirm' || locked ? 'Finish connecting in Machines'
    : state.status === 'pending' ? 'Linking this machine…'
    : joining.length ? 'A machine wants to join'
    : state.status === 'connecting' ? 'Connecting…' : !state.online ? 'Offline'
    : issue ? 'Needs attention' : !ready ? 'Getting ready…' : reviewing ? 'Checking changes…'
    : guide?.setup === 'unavailable' ? 'Waiting for sync' : readOnly ? 'Read-only'
    : activity?.summary ?? 'Checking changes…';
  const count = online && activity?.total || 0;
  const attention = Boolean(issue || joining.length || locked || state.status === 'confirm' || activity?.conflicts.size || activity?.held.size);
  const close = () => { show(false); compare(''); };
  const manage = () => { close(); machines(); };
  const settings = () => { close(); openGuidedSetup(); };
  const row = rows.get(conflict);
  const run = async (dispatch: boolean, quiet = false) => {
    if (busy || !online || (dispatch && (!guide || !activity?.pending.size || readOnly))) return;
    setBusy(true); setProblem(''); setNotice('');
    try {
      const next = dispatch
        ? await api<GuideState>('cloudGuide.dispatch', { version: guide!.version, confirm: true })
        : await api<GuideState>('cloudGuide.refresh', {}, { timeoutMs: 60_000 });
      if (next.problem) setProblem(next.problem);
      else if (dispatch) setNotice(next.pending.length
        ? 'Sent the ready skills. Other changes still need review.'
        : 'Batch sent. Each machine checks its permissions when it connects.');
      else if (!quiet) setNotice('Checked for changes.');
    } catch (cause) { setProblem(guideError(cause)); }
    finally { await refresh(); setBusy(false); }
  };
  // The panel stays open underneath. Once the copy's dialog closes, check again so the list shows what is left.
  const resolve = async (itemId: string, targetId: string) => {
    if (!onResolve || busy) return;
    setProblem(''); setNotice('');
    try { await onResolve(itemId, targetId); }
    catch (cause) { setProblem(guideError(cause)); return; }
    if (online) await run(false, true); else await refresh();
  };
  // Newer here: its Publish review opens over this panel, which checks again once the review closes.
  const publish = async (itemId: string) => {
    if (busy) return;
    setProblem(''); setNotice('');
    await cloud.publish({ itemId });
    if (online) await run(false, true); else await refresh();
  };
  const approveDraft = async (item: SyncRow) => {
    await approve(item);
    if (item.approveIn === 'review') await run(false, true);
  };
  const list = (ids: Set<string>, action: 'send' | 'review' | 'conflict' | 'wait') =>
    [...ids].map(id => {
      const item = rows.get(id);
      // One copy at a time: after it is resolved, the next one (if any) takes its place.
      const issue = action === 'review' && item?.local && !item.local.deleted && onResolve ? copyIssues(item)[0] : undefined;
      const step = guide?.needsReview.find(s => s.itemId === id), detail = activity?.failed.get(id) || step?.problem || issue?.text || (item?.approveIn && approveText[item.approveIn]);
      const compareHere = action === 'conflict' && item && guide && view && canCompareSkill(guide, view, item);
      const publishHere = action === 'review' && !issue && step?.review === 'publish' && !readOnly;
      // A refused choice without an assignment (scripts, say) is shared on its own from Machines, not from setup.
      const elsewhere = action === 'conflict' || readOnly || Boolean(step && guide && !guide.rules[id]);
      const Icon = issue ? FileDiff : publishHere ? ArrowUp : { send: ArrowUp, review: ArrowDown, conflict: GitCompareArrows, wait: RefreshCw }[action];
      return <li key={id}><Icon size={15} /><div><bdi>{item?.title ?? 'Shared skill'}</bdi>
        {detail && <small>{detail}</small>}</div>
        {action === 'send' ? <small>New Core skill</small> : action === 'wait' ? <small>{item?.queued ? 'Queued' : 'Awaiting report'}</small> :
          item?.approveIn ? <button className="text-button" disabled={!online || busy} onClick={() => void approveDraft(item)}>Approve…</button> :
          publishHere ? <button className="text-button" disabled={!online || busy} title="Check every file of the version approved here, then publish it" onClick={() => void publish(id)}>Publish…</button> :
          <button className="text-button" disabled={(!online && !issue) || busy} onClick={() => compareHere ? compare(id) : issue ? void resolve(id, issue.targetId) : elsewhere ? manage() : settings()}>
            {compareHere ? 'Compare…' : issue ? 'Resolve…' : elsewhere ? 'Machines' : 'Review…'}
          </button>}
      </li>;
    });

  return <>
    <button className="nav-item cloud-quick" aria-label="Kiln Cloud sync status" aria-haspopup="dialog" aria-expanded={open}
      data-attention={attention} title={summary} onClick={() => { setProblem(''); setNotice(''); show(true); }}>
      {state.online ? <Cloud size={17} /> : <CloudOff size={17} />}
      <span>Kiln Cloud<small>{summary}</small></span>
      {count ? <span className="nav-count">{count}</span> : reviewing ? <Loader2 className="spin" /> :
        attention ? <TriangleAlert /> : managed && online && !readOnly && activity?.settled ? <Check className="cloud-quick-ok" /> : null}
    </button>
    {open && (row && online && !readOnly ? <CloudConflict row={row} onOpenItem={onOpenItem && (id => { close(); onOpenItem(id); })} onClose={() => compare('')} onSaved={() => {
      compare(''); void onSaved().then(refresh);
    }} /> : <Modal title="Kiln Cloud" subtitle={ready ? checkedAt(view?.refreshedAt) : summary} onClose={close}>
      <div className="cloud-quick-body">
        {state.status === 'pending' && !locked && <div className="cloud-linking" role="status"><Loader2 size={16} className="spin" aria-hidden="true" /><div><LinkingHelp code={state.code} /></div></div>}
        {state.status === 'connected' && <JoinedNote machines={state.machines} />}
        {joining.map(m => <p key={m.id}><span>A new machine wants to join your account. It shows the code <code className="join-code">{m.code}</code>. <button className="text-button" onClick={manage}>Review…</button></span></p>)}
        {(state.status !== 'pending' || locked) && (!online || readOnly || !managed) && <p>{!online ? (ready ? 'Offline. Showing the last available information.' : state.status === 'connecting' ? 'Connecting to Kiln Cloud…' : 'Open Machines to finish connecting.') :
          readOnly ? 'Read-only access. Check your account in Machines.' : 'Choose your skills and where to install them on this machine.'}</p>}
        {activity && <>
          {Boolean(activity.conflicts.size || activity.held.size) && <section>
            <h3><TriangleAlert size={15} /> Needs attention</h3><ul>{list(activity.conflicts, 'conflict')}{list(activity.held, 'review')}</ul>
          </section>}
          {Boolean(activity.pending.size || activity.updates.size) && <section>
            <h3>Ready to sync</h3><ul>{list(activity.pending, 'send')}{list(activity.updates, 'review')}</ul>
          </section>}
          {activity.waiting.size > 0 && <details><summary>{countLabel(activity.waiting.size, 'pending skill')}</summary>
            <ul>{list(activity.waiting, 'wait')}</ul></details>}
          {managed && online && !issue && !readOnly && activity.settled && <p className="cloud-quick-ok"><Check size={16} />{summary}</p>}
        </>}
        {guide && managed && <WithheldNote guide={guide} />}
        {guide && guide.devices.length > 0 && <section><h3>Machines</h3>
          <ul>{guide.devices.map(d => {
            const counts = activity?.machines.get(d.id);
            const status = !counts ? '' : counts.issues ? counts.issues + ' to review'
              : counts.pending ? counts.pending + ' pending' : counts.assigned ? 'Up to date' : 'No assignments';
            return <li key={d.id}><Laptop size={16} /><div><bdi>{d.label}</bdi>{d.id === guide.thisDeviceId && <small>This machine</small>}</div>
              <small>{[d.online ? '' : 'Offline', d.online || counts?.pending || counts?.issues ? status : ''].filter(Boolean).join(' · ')}</small>
            </li>;
          })}</ul>
        </section>}
        {online && activity && activity.pending.size > 0 && <p>{guide?.devices.every(d => d.id === guide.thisDeviceId)
          ? 'Only this machine is connected, so nothing changes here. Sync all machines releases these Core skills to machines you add later.'
          : 'Send the listed Core skills to assigned machines. Offline machines check when they reconnect. Local confirmation may be required.'}</p>}
        {notice && <p role="status">{notice}</p>}
        <InlineError error={problem || issue || ''} />
      </div>
      <div className="modal-actions cloud-quick-actions">
        <button className="text-button" onClick={manage}>Manage machines</button>
        {guide && guide.setup !== 'unavailable' && !readOnly && <button className="text-button" disabled={!online || busy} onClick={settings}>{managed ? 'Sync settings' : 'Set up Cloud sync'}</button>}
        {online && <button className="icon-button" title="Check for changes" aria-label="Check for changes" disabled={reviewing} onClick={() => void run(false)}><RefreshCw size={15} className={reviewing ? 'spin' : ''} /></button>}
        {!!activity?.pending.size && <button className="button primary" disabled={!online || reviewing || readOnly || Boolean(issue)} onClick={() => void run(true)}><CloudUpload size={15} />Sync all machines</button>}
      </div>
    </Modal>)}
  </>;
}
