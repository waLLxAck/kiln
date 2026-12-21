/**
 * Skills in Kiln Cloud (docs/KILN_CLOUD_SYNC.md): the account library beside this machine's, in Machines. Publish an approved skill,
 * review what another machine published (a diff, scripts and invocation included), keep it as a draft or approve it here, install
 * it where it's wanted ("Sync here"), undo an install, withdraw, choose between versions, see history and export.
 *
 * Cloud sync and guided assignments use display data from the main process. Transfer previews carry single-use tokens.
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle, Ban, Check, CloudDownload, CloudOff, CloudUpload, Download, Ellipsis, Eye, FileCode2, GitCompareArrows, Github, History,
  LibraryBig, Loader2, RefreshCw, Search, ShieldAlert, Undo2, X,
} from 'lucide-react';
import type { CloudSync, ExportBatchResult, ExportBatchView, SyncLocation, SyncRow, SyncView } from '../../../packages/cloud/sync';
import { skillLocationLabel } from '../../../packages/providers/skill-locations';
import { api } from './api';
import { Choice, installApproved, MachineChoices, outcomeProblem, SkillCloud, useApproveDraft, type PublishRequest } from './CloudSkillApproval';
import type { GuideApprovalInput, GuideState } from '../../../packages/cloud/guided-contract';
import { useCloudOverview } from './cloud-overview';
import { canManageSkill, canCompareSkill } from './machine-skills';
import { libraryGuide, SkillBadges, SkillMachines } from './LibraryCloud';
import { CloudConflict } from './CloudConflict';
import { CloudSkillScope } from './CloudSkillScope';
import { guideChanged } from './GuidedStatus';
import { ContextMenu, Empty, InlineError, Modal, menuPoint, type MenuEntry } from './components';
import { LocationChips, SyncPlanLists, needsInstall, type SyncPlan } from './CloudSyncPlaces';
import './sharing.css';
import './cloud-sync.css';

type Busy = (action: () => Promise<unknown>, message?: string) => Promise<void>;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^[A-Z_]+: /, '');
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const when = (ms: number) => ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'unknown time';
const short = (hash: string | null | undefined) => hash ? hash.slice(0, 8) : '—';
type JoinChoice = SyncView['library']['adoptable'][number];
const libraryName = (choice: Pick<JoinChoice, 'code' | 'items'>) => `Library ${choice.code} · ${plural(choice.items, 'skill')}`;
const libraryExamples = (choice: Pick<JoinChoice, 'examples'>) => choice.examples.join(', ');
function LibraryDetails({ choice }: { choice: JoinChoice }) {
  return <div className="csync-library-details">
    <strong>{libraryName(choice)}</strong> <span className="muted small">Updated {when(choice.updatedAt)}</span>
    {choice.examples.length > 0 && <p>Includes <bdi>{libraryExamples(choice)}</bdi></p>}
  </div>;
}

const relationText: Record<SyncRow['relation'], string> = {
  same: 'Up to date', metadata: 'Title or description differs', 'cloud-newer': 'Newer in Kiln Cloud', 'local-newer': 'Newer here',
  diverged: 'Changed here and in Kiln Cloud', 'account-only': 'Only in Kiln Cloud', 'local-only': 'Only in this library', withdrawn: 'Withdrawn', unreadable: 'Can’t open here yet',
};
const relationTone: Record<SyncRow['relation'], string> = { same: 'ok', metadata: 'info', 'cloud-newer': 'accent', 'local-newer': 'accent', diverged: 'warn', 'account-only': 'accent', 'local-only': 'muted', withdrawn: 'warn', unreadable: 'muted' };
// A skill whose updates are paused here (Keep this version) has nothing to settle.
const attention = (row: SyncRow) => Boolean(row.approveIn) || ['cloud-newer', 'diverged', 'account-only', 'withdrawn', 'metadata'].includes(row.relation) && (row.included || row.relation !== 'diverged') || row.cloud.state === 'conflict' || row.cloud.state === 'rollback' || row.queued?.state === 'held' || row.queued?.state === 'failed';

type Dialog =
  | { name: 'manage' | 'conflict'; itemId: string }
  | { name: 'publish'; itemId: string }
  | { name: 'review'; itemId: string; releaseId?: string; back?: Dialog }
  | { name: 'sync'; itemIds?: string[] }
  | { name: 'choose'; itemId: string }
  | { name: 'withdraw'; itemId: string }
  | { name: 'history'; itemId: string }
  | { name: 'export' }
  | { name: 'adopt'; choice: JoinChoice }
  | { name: 'github'; row: SyncRow };

export function useCloudSync(refresh: 'guide' | 'sync' | 'snapshot' = 'sync') {
  const [view, setView] = useState<SyncView | null>(null);
  const sequence = useRef(0);
  const load = useCallback(async () => {
    const request = ++sequence.current;
    const state = await api<SyncView>('cloudSync.state').catch(() => null);
    if (request === sequence.current) setView(state);
  }, []);
  useEffect(() => {
    void load();
    // Opening the view lists the account library once; later changes arrive with Kiln Cloud's change notices.
    if (refresh !== 'snapshot') void api(refresh === 'guide' ? 'cloudGuide.refresh' : 'cloudSync.refresh').then(load, () => {});
    const changed = () => void load();
    window.addEventListener('kiln:cloud-changed', changed);
    return () => { sequence.current++; window.removeEventListener('kiln:cloud-changed', changed); };
  }, [load, refresh]);
  return { view, setView, load };
}

// Keep the review mounted when approval moves a Cloud-only skill into the local table.
export function CloudOnlySkills({ rows, sole, picked, onToggle, onClear, onSelectAll, onMessage, refresh }: {
  rows: SyncRow[]; sole: boolean; picked: string[]; onToggle: (id: string, range: boolean, checkbox?: boolean) => void; onClear: () => void; onSelectAll: () => void;
  onMessage: (message: string) => void; refresh: () => Promise<unknown>;
}) {
  const overview = useCloudOverview(), guide = libraryGuide(overview);
  const [dialog, setDialog] = useState<{ itemId: string; mode: 'review' | 'install' | 'machines' }>();
  const details = dialog?.mode === 'machines' && rows.find(r => r.itemId === dialog.itemId);
  const close = () => setDialog(undefined);
  const done = async (message: string) => { onMessage(message); await overview.refresh(); await refresh(); };
  if (!guide || !overview.view) return null;
  return <>
    {rows.length > 0 && <section className={sole ? 'cloud-only sole' : 'cloud-only'} aria-label="Skills only in Kiln Cloud" onKeyDown={event => {
      if (event.key === 'Escape' && picked.length) { event.stopPropagation(); onClear(); }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'a') { event.preventDefault(); onSelectAll(); }
    }}>
      <h3><CloudDownload size={15} />Only in Kiln Cloud <span>{rows.length}</span></h3>
      {rows.map(row => <div key={row.itemId} className={picked.includes(row.itemId) ? 'picked' : ''}>
        <input type="checkbox" aria-label={`Select ${row.title}`} checked={picked.includes(row.itemId)}
          onChange={event => onToggle(row.itemId, event.nativeEvent instanceof MouseEvent && event.nativeEvent.shiftKey, true)} />
        <button className="cloud-only-title" title="View machines and versions" aria-label={`Machines and versions for ${row.title}`} onClick={event => {
          if (event.ctrlKey || event.metaKey || event.shiftKey) onToggle(row.itemId, event.shiftKey);
          else setDialog({ itemId: row.itemId, mode: 'machines' });
        }}>
          <span><bdi>{row.title}</bdi><code>{row.name}</code></span>
          <SkillBadges guide={guide} row={row} />
        </button>
        <button className="text-button" aria-label={`Review ${row.title} from Kiln Cloud`} onClick={() => setDialog({ itemId: row.itemId, mode: 'review' })}>Review…</button>
      </div>)}
    </section>}
    {details && <Modal title="Machines and versions" subtitle={details.title} onClose={close}>
      <SkillMachines guide={guide} row={details} />
      <div className="modal-actions"><button className="button" onClick={close}>Close</button>
        <button className="button primary" onClick={() => setDialog({ itemId: details.itemId, mode: 'review' })}>Review…</button></div>
    </Modal>}
    {dialog?.mode === 'install' && <SyncDialog itemIds={[dialog.itemId]} targets={overview.view.targets} onClose={close} onDone={done} />}
    {dialog?.mode === 'review' && <ReviewDialog itemId={dialog.itemId} onClose={close} onDone={async text => { close(); await done(text); }}
      onInstall={() => { void refresh(); setDialog({ ...dialog, mode: 'install' }); }} />}
  </>;
}

type LibraryProps = { perform: Busy; onMessage: (message: string) => void; onOpenItem: (itemId: string) => void; onLibraryChanged: () => Promise<unknown> | void };

export function CloudLibrary(props: LibraryProps) {
  const { session } = useContext(SkillCloud);
  return <CloudRows key={session} {...props} />;
}

function CloudRows({ perform, onMessage, onOpenItem, onLibraryChanged }: LibraryProps) {
  const cloud = useContext(SkillCloud);
  const guide = cloud.online && cloud.guide?.setup !== 'unavailable' ? cloud.guide : null;
  const { view, setView, load } = useCloudSync(guide ? 'guide' : 'sync');
  const approve = useApproveDraft(onOpenItem);
  const [show, setShow] = useState<'all' | 'attention' | 'here' | 'account'>('all');
  const [text, setText] = useState('');
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; row: SyncRow } | null>(null);
  const rows = view?.rows ?? [];
  const selected = menu && rows.find(row => row.itemId === menu.row.itemId);
  const currentRow = dialog && (dialog.name === 'manage' || dialog.name === 'conflict') && rows.find(row => row.itemId === dialog.itemId);
  const readable = view && view.access !== 'unknown' && view.access !== 'closed';
  useEffect(() => {
    if (!guide) setDialog(current => current?.name === 'manage' || current?.name === 'conflict' ? null : current);
  }, [guide]);
  useEffect(() => {
    if (!view?.readOnly) return;
    setDialog(current => current?.name === 'publish' || current?.name === 'conflict' || (current?.name === 'choose' && view.access !== 'paused')
      || (!readable && current?.name !== 'github') ? null : current);
  }, [view?.access, view?.readOnly, readable]);
  const counts = useMemo(() => ({ all: rows.length, attention: rows.filter(attention).length, here: rows.filter(r => r.local).length, account: rows.filter(r => !r.local).length }), [rows]);
  const shown = rows.filter(r => (show === 'all' || (show === 'attention' ? attention(r) : show === 'here' ? Boolean(r.local) : !r.local)) && (!text || `${r.title} ${r.name}`.toLowerCase().includes(text.toLowerCase())));
  const done = async () => { setDialog(null); await load(); await onLibraryChanged(); };
  const refresh = () => void perform(async () => {
    if (!readable) await api('cloud.access', { force: true });
    await api(guide ? 'cloudGuide.refresh' : 'cloudSync.refresh');
    await load();
  });

  if (!view) return <p className="csync-loading" role="status"><Loader2 size={16} className="spin" aria-hidden="true" />Reading Kiln Cloud…</p>;
  if (view.status !== 'ready') return <Empty icon={<CloudOff size={28} />} title={view.status === 'off' ? 'Kiln Cloud isn’t set up on this machine.' : 'Kiln Cloud isn’t ready yet.'}>{view.reason}</Empty>;

  const canManage = (row: SyncRow) => Boolean(guide && canManageSkill(guide, view, row));
  // Relation compares the last approval. A newer draft can differ while that approval is still current.
  const draftDiffers = (row: SyncRow) => row.local && row.local.approved !== row.local.revision &&
    row.cloud.current?.revision && row.cloud.current.revision !== row.local.revision;
  const compare = (row: SyncRow) => Boolean(guide && canCompareSkill(guide, view, row));
  const resolve = (itemId: string) => setDialog({ name: 'conflict', itemId });
  const manage = (itemId: string) => setDialog({ name: 'manage', itemId });
  // One exact personal location: two of one kind (two homes) are separate choices, and nothing is chosen for the person.
  const placeToggle = (row: SyncRow, targetId: string, wanted: boolean) => void perform(async () => { await api('cloudSync.place', { itemId: row.itemId, targetId, wanted }); await load(); });
  const entries = (row: SyncRow): MenuEntry[] => [
    { heading: row.title },
    ...(canManage(row) ? [{ label: 'Manage machines…', onSelect: () => manage(row.itemId) }] : []),
    ...(compare(row) ? [{ label: 'Compare changes…', icon: <GitCompareArrows size={14} />, onSelect: () => resolve(row.itemId) }] : []),
    { label: 'Publish to Kiln Cloud…', icon: <CloudUpload size={14} />, disabled: Boolean(row.can.publish), hint: row.can.publish ?? undefined, onSelect: () => setDialog({ name: 'publish', itemId: row.itemId }) },
    { label: 'Review what’s in Kiln Cloud…', icon: <Eye size={14} />, disabled: Boolean(row.can.review), hint: row.can.review ?? undefined, onSelect: () => setDialog({ name: 'review', itemId: row.itemId }) },
    { label: 'Compare versions…', icon: <GitCompareArrows size={14} />, disabled: Boolean(row.can.choose), hint: row.can.choose ?? undefined, onSelect: () => setDialog({ name: 'choose', itemId: row.itemId }) },
    { label: 'Install here…', icon: <Download size={14} />, disabled: Boolean(row.can.sync), hint: row.can.sync ?? undefined, onSelect: () => setDialog({ name: 'sync', itemIds: [row.itemId] }) },
    { label: 'History…', icon: <History size={14} />, disabled: !readable || row.cloud.state === 'none', onSelect: () => setDialog({ name: 'history', itemId: row.itemId }) },
    'separator',
    ...(cloud.guide?.setup !== 'complete' && (!cloud.guide?.rules[row.itemId] || row.follow) ? [{ label: 'Publish future approvals', icon: <CloudUpload size={14} />, checked: row.follow, disabled: !row.local || (!row.follow && view.readOnly), hint: 'Each new approval of this skill on this machine is published; anything needing a look waits for you', onSelect: () => void perform(async () => { await api('cloudSync.follow', { itemId: row.itemId, follow: !row.follow }); await load(); }, row.follow ? 'No longer published on approval' : 'Future approvals will be published') }] : []),
    { label: 'Sync on this machine', icon: <Check size={14} />, checked: row.included, hint: 'Left out, Sync here skips it', onSelect: () => void perform(async () => { await api('cloudSync.include', { itemId: row.itemId, included: !row.included }); await load(); }) },
    ...(row.local?.heldFromGitHub && view.github ? [{ label: 'Publish to GitHub…', icon: <Github size={14} />, hint: 'Received from Kiln Cloud: not on GitHub until you choose', onSelect: () => setDialog({ name: 'github', row }) }] : []),
    ...(row.local ? [{ label: 'Open in library', onSelect: () => onOpenItem(row.itemId) }] : []),
    'separator',
    { label: 'Withdraw from Kiln Cloud…', icon: <Ban size={14} />, danger: true, disabled: Boolean(row.can.withdraw), hint: row.can.withdraw ?? undefined, onSelect: () => setDialog({ name: 'withdraw', itemId: row.itemId }) },
  ];
  const primary = (row: SyncRow): ReactNode => {
    if (!readable) return null;
    if (row.approveIn && cloud.online) return <button className="button" onClick={() => void approve(row).then(load)}><Check size={14} />Approve…</button>;
    if (compare(row) && (draftDiffers(row) || guide?.conflicts.includes(row.itemId))) return <button className="button" onClick={() => resolve(row.itemId)}><GitCompareArrows size={14} />Compare changes…</button>;
    if (canManage(row) && (guide?.rules[row.itemId] || row.cloud.state === 'none')) return <button className="button" onClick={() => manage(row.itemId)}>Manage…</button>;
    if (row.cloud.state === 'conflict' && !row.can.choose) return <button className="button" onClick={() => setDialog({ name: 'choose', itemId: row.itemId })}><GitCompareArrows size={14} />Compare…</button>;
    if (['cloud-newer', 'account-only', 'diverged', 'metadata'].includes(row.relation) && !row.can.review) return <button className="button" onClick={() => setDialog({ name: 'review', itemId: row.itemId })}><Eye size={14} />Review…</button>;
    if (!row.can.publish) return <button className="button" onClick={() => setDialog({ name: 'publish', itemId: row.itemId })}><CloudUpload size={14} />Publish…</button>;
    if (needsInstall(row)) return <button className="button" onClick={() => setDialog({ name: 'sync', itemIds: [row.itemId] })}><Download size={14} />Install…</button>;
    return null;
  };
  const queue = view.queue;
  const { adoptable, unavailable } = view.library;
  const joining = readable && !view.library.identity && (adoptable.length > 0 || unavailable > 0);
  const currentChoice = dialog?.name === 'adopt' && adoptable.some(a => a.library === dialog.choice.library);

  return <div className="csync">
    <div className="csync-bar">
      <div className="csync-summary" role="status">
        <LibraryBig size={15} aria-hidden="true" />
        <span>{joining ? plural(adoptable.length + unavailable, 'account library', 'account libraries') : <><b>{rows.filter(r => r.cloud.state !== 'none').length}</b> in Kiln Cloud</>} · <b>{rows.filter(r => r.local).length}</b> in this library{view.usage ? <> · {size(view.usage.storedBytes)} of {size(view.usage.allowanceBytes)} used</> : null}</span>
        {view.readOnly && <span className="csync-flag warn">{view.access === 'paused' ? 'Uploads paused' : view.access === 'unknown' ? 'Access unconfirmed' : view.access === 'closed' ? 'Cloud access ended' : 'Read-only'}</span>}
        {view.refreshedAt && <span className="muted small">checked {new Date(view.refreshedAt).toLocaleTimeString()}</span>}
      </div>
      <span className="fleet-grow" />
      <button className="button" onClick={refresh}><RefreshCw size={14} />Check again</button>
      <button className="button" disabled={!readable} onClick={() => setDialog({ name: 'export' })}><CloudDownload size={14} />Export…</button>
      {!joining && <button className="button primary" disabled={!readable} onClick={() => setDialog({ name: 'sync' })} title="Install the current Kiln Cloud version where you want it on this machine"><Download size={14} />Sync here…</button>}
    </div>
    {view.error && <p className="fleet-note warn" role="alert">{view.error}</p>}
    {view.github && view.holdWarnings > 0 && <p className="fleet-note warn" role="alert">Kiln couldn’t verify some GitHub publication records. Affected revisions stay off GitHub until you review and publish each one.</p>}
    {joining && <div className="csync-banner" role="note">
      <LibraryBig size={16} aria-hidden="true" />
      <div>
        <strong>{adoptable.length + unavailable === 1 ? 'Your account has a skill library in Kiln Cloud' : 'Choose a Kiln Cloud library to join'}</strong>
        {adoptable.length > 0 && <>
          <p>Join one library to review and install its skills here. This choice is permanent.</p>
          <ul className="csync-libraries" aria-label="Libraries you can join">{adoptable.map(a => <li key={a.library}>
            <LibraryDetails choice={a} />
            <button className="button primary" onClick={() => setDialog({ name: 'adopt', choice: a })}>
              {adoptable.length === 1 ? `Join (${plural(a.items, 'skill')})…` : `Join ${a.code}…`}
            </button>
          </li>)}</ul>
        </>}
        {unavailable > 0 && <p>Kiln couldn’t verify or open {plural(unavailable, 'library', 'libraries')} on this machine. Check again before joining.</p>}
      </div>
    </div>}
    {queue.length > 0 && <div className="csync-queue" role="region" aria-label="Waiting to publish">
      <strong>{queue.length === 1 ? '1 publication waits' : `${queue.length} publications wait`}</strong>
      <ul>{queue.map(q => <li key={q.id}>
        <span><b>{q.title}</b> <code>{short(q.revision)}</code> · {q.state === 'waiting' ? 'waiting for Kiln Cloud' : q.state === 'held' ? 'waiting for you' : 'failed'}{q.reason ? `: ${q.reason}` : ''}{q.origin === 'follow' ? ' · from “Publish future approvals”' : ''}</span>
        {q.state === 'held' ? <button className="text-button" disabled={view.readOnly} onClick={() => setDialog({ name: 'publish', itemId: q.itemId })}>Review and publish…</button>
          : <button className="text-button" disabled={view.readOnly} onClick={() => void perform(async () => { await api('cloudSync.retry', { id: q.id }); await load(); })}>Try again</button>}
        <button className="text-button" onClick={() => void perform(async () => setView(await api<SyncView>('cloudSync.drop', { id: q.id })), 'Dropped; nothing was published')}>Drop</button>
      </li>)}</ul>
    </div>}

    {rows.length > 0 && <div className="fleet-filters">
      <div className="fleet-seg" role="group" aria-label="Show">
        {(['all', 'attention', 'here', 'account'] as const).map(s => <button key={s} aria-pressed={show === s} className={show === s ? 'on' : ''} onClick={() => setShow(s)}>{s === 'all' ? 'All' : s === 'attention' ? 'Needs a look' : s === 'here' ? 'In this library' : 'Only in Kiln Cloud'} <span>{counts[s]}</span></button>)}
      </div>
      <label className="fleet-search"><Search size={14} aria-hidden="true" /><input aria-label="Filter skills by name" placeholder="Filter by name" value={text} maxLength={200} onChange={e => setText(e.target.value)} />{text && <button className="icon-button" aria-label="Clear name filter" onClick={() => setText('')}><X size={13} /></button>}</label>
    </div>}

    {!rows.length && !joining && <Empty icon={<CloudUpload size={28} />} title={readable ? 'No skills in Kiln Cloud yet.' : 'Cloud library unavailable.'}>{view.readOnly ? 'Check your Kiln Cloud access on Machines. Your local library keeps working.' : 'Approve a skill, then publish it here so your other machines can review and install that version.'}</Empty>}
    {rows.length > 0 && <div className="fleet-card csync-card"><table className="csync-grid" aria-label="Skills in Kiln Cloud and this library">
        <thead><tr><th>Skill</th><th>Here</th><th>Kiln Cloud</th><th>On this machine</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{shown.map(row => <tr key={row.itemId} className={row.included ? '' : 'csync-left-out'}>
          <td className="csync-skill"><b>{row.title}</b>{row.name && <code>{row.name}</code>}{!row.included && <span className="csync-flag">left out here</span>}</td>
          <td className="csync-here">{!row.local ? <span className="muted">Not in this library</span> : row.local.deleted ? <span className="muted">In the trash</span>
            : row.local.approved ? <span title={`Approved revision ${row.local.approved}`}><Check size={12} aria-hidden="true" /> Approved <code>{short(row.local.approved)}</code>{row.local.approved !== row.local.revision && <span className="muted"> · newer draft</span>}</span>
            : <span className="muted">Draft <code>{short(row.local.revision)}</code></span>}
            {row.local?.heldFromGitHub && view.github && <span className="csync-flag" title="Received from Kiln Cloud: it reaches GitHub only when you publish it there">not on GitHub</span>}
          </td>
          <td className="csync-cloud">
            {guide?.rules[row.itemId] && <span className="skill-scope-label">{guide.rules[row.itemId].scope === 'core' ? 'Core' : guide.rules[row.itemId].scope === 'selected' ? 'Selected machines' : 'Removed from Core'}
              {guide.rules[row.itemId].variants[guide.thisDeviceId] ? ' · Customized here' : guide.rules[row.itemId].pending ? ' · Pending sync' : ''}</span>}
            {row.approveIn ? <span className="csync-state info">Saved here, not approved</span> : guide && row.relation === 'same' && draftDiffers(row) ? <span className="csync-state info">Local draft differs</span>
              : <span className={`csync-state ${relationTone[row.relation]}`}>{relationText[row.relation]}</span>}
            {row.cloud.current && <span className="muted small"> <code>{short(row.cloud.current.revision)}</code> · {row.cloud.current.byThisMachine ? 'from this machine' : 'from another machine'}</span>}
            {row.cloud.state === 'conflict' && <span className="csync-flag warn">{row.cloud.candidates.length} version{row.cloud.candidates.length === 1 ? '' : 's'} waiting</span>}
            {row.cloud.state === 'rollback' && <span className="csync-flag bad" title="Kiln Cloud served an older state than this machine saw; nothing from it is used"><ShieldAlert size={11} aria-hidden="true" /> older state served</span>}
            {row.follow && <span className="csync-flag">{view.readOnly ? 'approvals paused' : 'publishes approvals'}</span>}
            {row.queued && <span className={`csync-flag ${row.queued.state === 'waiting' ? '' : 'warn'}`}>{row.queued.state === 'waiting' ? view.readOnly ? 'publishing paused' : 'publishing…' : row.queued.state === 'held' ? 'waits for you' : 'publish failed'}</span>}
          </td>
          <td className="csync-where"><LocationChips row={row} targets={view.targets} onToggle={(targetId, wanted) => placeToggle(row, targetId, wanted)} /></td>
          <td className="csync-actions">{primary(row)}<button className="icon-button" aria-label={`More for ${row.title}`} aria-haspopup="menu" onClick={event => setMenu({ ...menuPoint(event), row })}><Ellipsis size={16} /></button></td>
        </tr>)}</tbody>
      </table></div>}
    {menu && selected && <ContextMenu x={menu.x} y={menu.y} entries={entries(selected)} onClose={() => setMenu(null)} />}

    {dialog?.name === 'manage' && currentRow && guide && <CloudSkillScope row={currentRow} view={view} guide={guide} onClose={() => setDialog(null)}
      onCompare={compare(currentRow) ? () => resolve(currentRow.itemId) : undefined} onHistory={() => setDialog({ name: 'history', itemId: currentRow.itemId })}
      onDone={async text => { guideChanged(); onMessage(text); await done(); }} />}
    {dialog?.name === 'conflict' && currentRow && guide && !view.readOnly && <CloudConflict row={currentRow} onOpenItem={onOpenItem} onClose={() => setDialog(null)}
      onSaved={() => { guideChanged(); void done(); }} />}
    {dialog?.name === 'publish' && <PublishDialog itemId={dialog.itemId} onClose={() => setDialog(null)} onDone={async text => { onMessage(text); await done(); }} />}
    {dialog?.name === 'review' && <ReviewDialog itemId={dialog.itemId} releaseId={dialog.releaseId} onClose={() => setDialog(dialog.back ?? null)} onDone={async text => { onMessage(text); await done(); }} onInstall={() => setDialog({ name: 'sync', itemIds: [dialog.itemId] })} />}
    {dialog?.name === 'sync' && <SyncDialog itemIds={dialog.itemIds} targets={view.targets} onClose={() => setDialog(null)} onDone={async text => { onMessage(text); await load(); await onLibraryChanged(); }} />}
    {dialog?.name === 'choose' && <ChooseDialog itemId={dialog.itemId} onClose={() => setDialog(null)} onReview={releaseId => setDialog({ name: 'review', itemId: dialog.itemId, releaseId, back: dialog })} onDone={async text => { onMessage(text); await done(); }} />}
    {dialog?.name === 'withdraw' && <WithdrawDialog itemId={dialog.itemId} onClose={() => setDialog(null)} onDone={async text => { onMessage(text); await done(); }} />}
    {dialog?.name === 'history' && <HistoryDialog itemId={dialog.itemId} onClose={() => setDialog(null)} onReview={releaseId => setDialog({ name: 'review', itemId: dialog.itemId, releaseId, back: dialog })} />}
    {dialog?.name === 'export' && <ExportDialog onClose={() => setDialog(null)} onMessage={onMessage} onDone={text => { onMessage(text); setDialog(null); }} />}
    {dialog?.name === 'adopt' && <Modal title="Join your Kiln Cloud library?" onClose={() => setDialog(null)}>
      {currentChoice ? <>
        <LibraryDetails choice={dialog.choice} />
        <p className="modal-copy">This local library will permanently join library {dialog.choice.code}. You can then review and install its skills here. Nothing is installed, approved or replaced by joining.</p>
      </> : <p role="alert">The library choices changed. Cancel and check again.</p>}
      <div className="modal-actions"><button className="button" onClick={() => setDialog(null)}>Cancel</button><button className="button primary" disabled={!currentChoice} onClick={() => void perform(async () => { setView(await api<SyncView>('cloudSync.adopt', { library: dialog.choice.library, confirm: true })); setDialog(null); }, 'This library joined your Kiln Cloud library')}><LibraryBig size={15} />Join</button></div>
    </Modal>}
    {dialog?.name === 'github' && <Modal title={`Publish “${dialog.row.local?.approvedTitle ?? dialog.row.title}” to GitHub?`} onClose={() => setDialog(null)}>
      <p className="modal-copy">Kiln will commit approved revision <code>{short(dialog.row.local!.approved!)}</code> to your Kiln repository and push it to GitHub. This gives permission for this revision only. Other skills and drafts stay local.</p>
      <div className="modal-actions"><button className="button" onClick={() => setDialog(null)}>Cancel</button><button className="button primary" onClick={() => void perform(async () => { await api('approvals.publishGitHub', { itemId: dialog.row.itemId, revision: dialog.row.local!.approved!, confirm: true }); await api('cloudSync.refresh'); await done(); }, 'Publishing to GitHub. Progress appears in the status bar.')}><Github size={15} />Publish to GitHub</button></div>
    </Modal>}
  </div>;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Dialogs

type FileRow = { path: string; size: number; text?: boolean; script: boolean; native?: boolean };
type Finding = { id: string; label: string; path: string; line: number | null; excerpt: string };
type Invocation = { claude: boolean; codex: boolean } | null;
function invocationLine(invocation: Invocation) {
  if (!invocation) return 'Not in this library yet.';
  if (invocation.claude && invocation.codex) return 'Agents may start it on their own when it fits the task.';
  if (!invocation.claude && !invocation.codex) return 'Agents use it only when someone asks for it by name.';
  return invocation.claude ? 'Claude Code may start it on its own; Codex only when asked.' : 'Codex may start it on its own; Claude Code only when asked.';
}
function Findings({ findings }: { findings: Finding[] }) {
  if (!findings.length) return null;
  return <div className="share-warning" role="note"><AlertTriangle size={16} aria-hidden="true" /><div><strong>{findings.length === 1 ? 'Something here looks private' : `${findings.length} things here look private`}</strong>
    <ul>{findings.slice(0, 8).map(f => <li key={f.id}>{f.label} in <code>{f.path.replace(/^metadata:/, '')}</code>{f.line ? `, line ${f.line}` : ''}{f.excerpt ? <>: <code>{f.excerpt}</code></> : null}</li>)}</ul>
    {findings.length > 8 && <p className="muted small">And {findings.length - 8} more.</p>}</div></div>;
}
function Blocked({ title, reasons }: { title: string; reasons: string[] }) {
  return reasons.length ? <div className="share-blocked" role="alert"><ShieldAlert size={16} aria-hidden="true" /><div><strong>{title}</strong><ul>{reasons.map(r => <li key={r}>{r}</li>)}</ul></div></div> : null;
}
/** Loads once, and again whenever `again` changes (a preview after the person changed what it covers). */
function useLoad<T>(load: () => Promise<T>, again: unknown = 0) {
  const [value, setValue] = useState<T | null>(null), [error, setError] = useState('');
  useEffect(() => { let live = true; setError(''); load().then(v => { if (live) setValue(v); }, e => { if (live) setError(errorText(e)); }); return () => { live = false; }; }, [again]); // eslint-disable-line react-hooks/exhaustive-deps
  return { value, error, setError };
}
const Loading = ({ children }: { children: ReactNode }) => <p className="share-loading" role="status"><Loader2 size={16} className="spin" aria-hidden="true" />{children}</p>;

type PublishPreview = {
  itemId: string; token: string | null; ready: boolean; blocked: string[]; title: string; name: string; revision: string; current: boolean;
  files: FileRow[]; fileCount: number; totalBytes: number; invocation: Invocation; findings: Finding[]; scrub: { kind: string; path?: string }[];
  head: { state: string; withdrawn: boolean; candidates: number; current: { revision: string | null; byThisMachine: boolean } | null }; follow: boolean;
};
/**
 * Every file and finding of the approved revision, then Publish. `guided`: a skill Cloud sync manages here. It publishes
 * through the guide, which updates the shared version (or adds the skill to Core or selected machines) and this machine's sync state.
 */
export function PublishDialog({ itemId, guided, onClose, onDone }: {
  itemId: string; guided?: Omit<PublishRequest, 'itemId'>; onClose: () => void; onDone: (message: string) => Promise<void>;
}) {
  const cloud = useContext(SkillCloud), managed = cloud.guide?.setup === 'complete';
  // A guided publish uses up the review's token even when it fails. Read the review again for another try.
  const [reads, setReads] = useState(0);
  const { value: p, error } = useLoad(() => api<PublishPreview>('cloudSync.publishPreview', { itemId }), reads);
  // Kept apart from the preview's own error, which reading the preview again clears.
  const [failed, setFailed] = useState('');
  // Consent belongs to the exact preview it was given for: a preview read again after a failure asks again.
  const [acknowledgedFor, setAcknowledgedFor] = useState<string | null>(null), [replaceFor, setReplaceFor] = useState<string | null>(null);
  const acknowledged = Boolean(p?.token && acknowledgedFor === p.token), replace = Boolean(p?.token && replaceFor === p.token);
  const [follow, setFollow] = useState<boolean | null>(null), [busy, setBusy] = useState(false);
  const rule = cloud.guide?.rules[itemId], shared = Boolean(rule && rule.scope !== 'removed');
  const [scope, setScope] = useState<{ action: 'core' | 'selected'; ids: string[] }>({ action: 'core', ids: cloud.guide ? [cloud.guide.thisDeviceId] : [] });
  const choice = guided?.choice ?? (shared ? { action: 'publish' as const } : { action: scope.action, ...(scope.action === 'selected' ? { deviceIds: scope.ids } : {}) });
  const run = async (action: () => Promise<string>) => { setBusy(true); setFailed(''); try { await onDone(await action()); } catch (e) { setFailed(errorText(e)); } finally { setBusy(false); } };
  const publish = () => run(async () => {
    if (guided) {
      try { return await publishGuided(p!, choice, acknowledged); } catch (e) { setReads(n => n + 1); throw e; }
    }
    const result = await api<{ state: string; reason: string }>('cloudSync.publish', { token: p!.token, acknowledgeFindings: acknowledged, replaceWithdrawn: replace, ...(managed ? { follow: false } : follow === null ? {} : { follow }), confirm: true });
    return result.state === 'current' ? `Published “${p!.title}” to Kiln Cloud` : result.state === 'candidate' ? `Published as a version to choose: ${result.reason}` : result.state === 'waiting' ? 'Kiln Cloud couldn’t be reached: it publishes as soon as it can' : `Not published: ${result.reason}`;
  });
  const clean = () => run(async () => { await api('cloudSync.cleanDraft', { token: p!.token, confirm: true }); return 'Saved a cleaned draft: review and approve it, then publish that'; });
  const where = choice.action === 'publish' ? `Publishing updates the shared version${rule?.scope === 'core' ? ' in Core' : ''}. Machines that use this skill get it according to their own sync settings.`
    : choice.action === 'core' ? 'Saved to Core. Choose Sync all machines when you’re ready to install it elsewhere.' : 'Shared with the machines you chose.';
  return <Modal title="Publish to Kiln Cloud" subtitle={p ? `${p.title} · approved revision ${short(p.revision)}` : undefined} onClose={onClose} wide>
    {guided?.reason && <div className="share-info publish-why" role="note"><ShieldAlert size={15} aria-hidden="true" /><span>
      <b>Approved here. Check its files before it’s shared.</b> {guided.reason} Kiln publishes skills with scripts, tool permissions
      or likely private details only from this review.</span></div>}
    {!p ? error ? <InlineError error={error} /> : <Loading>Checking what would be published…</Loading> : <div className="share-form">
      {!p.current && <p className="share-info"><FileCode2 size={15} aria-hidden="true" />This publishes the approved revision, not your newer draft.</p>}
      <Blocked title="This revision can’t be published as it is" reasons={p.blocked} />
      {p.scrub.length > 0 && <div className="share-info"><AlertTriangle size={15} aria-hidden="true" /><span>A cleaned draft would remove {p.scrub.map(c => c.path ?? c.kind).join(', ')}. You review and approve it like any edit, then publish that. <button type="button" className="text-button" disabled={busy || !p.token} onClick={clean}>Save a cleaned draft</button></span></div>}
      <div><h3>{p.fileCount} file{p.fileCount === 1 ? '' : 's'} · {size(p.totalBytes)}</h3>
        <ul className="share-files">{p.files.map(f => <li key={f.path}><FileCode2 size={14} aria-hidden="true" /><code>{f.path}</code><span className="muted small">{size(f.size)}</span>{f.script && <span className="share-flag warn">script</span>}{f.native && <span className="share-flag warn">program</span>}</li>)}</ul></div>
      <p className="muted">{invocationLine(p.invocation)}</p>
      <Findings findings={p.findings} />
      {p.findings.length > 0 && <label className="share-check"><input type="checkbox" checked={acknowledged} onChange={e => setAcknowledgedFor(e.target.checked ? p.token : null)} />I reviewed these and want to publish them to my machines anyway</label>}
      {p.head.withdrawn && (guided
        ? <p className="share-info warn"><AlertTriangle size={15} aria-hidden="true" />This skill is withdrawn in Kiln Cloud, so sync can’t publish it. To bring it back, publish it from Machines, under Skills in Kiln Cloud.</p>
        : <label className="share-check warn"><input type="checkbox" checked={replace} onChange={e => setReplaceFor(e.target.checked ? p.token : null)} />This skill is withdrawn in Kiln Cloud. Publish this to replace the withdrawal.</label>)}
      {p.head.state === 'conflict' && <p className="share-info"><GitCompareArrows size={15} aria-hidden="true" />Versions already wait for a choice: this one will wait beside them.</p>}
      {guided && !guided.choice && !shared && cloud.guide && <fieldset className="skill-choices" disabled={busy}>
        <legend>Where should this skill be available?</legend>
        <Choice name="publish-scope" label="Core" checked={scope.action === 'core'} description="Publish now. Choose Sync all machines when you’re ready to install it elsewhere."
          onChange={() => setScope({ ...scope, action: 'core' })} />
        <Choice name="publish-scope" label="Selected machines" checked={scope.action === 'selected'} description="Publish now and share updates with the machines you choose."
          onChange={() => setScope({ ...scope, action: 'selected' })}>
          <MachineChoices guide={cloud.guide} itemId={itemId} ids={scope.ids} onChange={ids => setScope({ ...scope, ids })} />
        </Choice>
      </fieldset>}
      {guided && <p className="muted">{where}</p>}
      {!managed && !guided && <label className="share-check"><input type="checkbox" checked={follow ?? p.follow} onChange={e => setFollow(e.target.checked)} />Publish future approvals of this skill from this machine</label>}
      <div className="share-explain"><p>Encrypted on this machine for your account’s machines only. Kiln Cloud stores ciphertext, sizes and times; it can’t read the skill. Your linked machines can sync approved revisions according to their settings. Changes that need review wait for confirmation.</p></div>
      <InlineError error={failed || error} />
      <div className="modal-actions"><button className="button" onClick={onClose}>{guided ? 'Not now' : 'Cancel'}</button><button className="button primary" disabled={busy || !p.ready || !p.token || (p.findings.length > 0 && !acknowledged) || (p.head.withdrawn && !replace) || (choice.action === 'selected' && !choice.deviceIds?.length)} onClick={publish}>{busy ? <Loader2 size={15} className="spin" /> : <CloudUpload size={15} />}Publish</button></div>
    </div>}
  </Modal>;
}

/** Publish through Cloud sync with the review's token: the guide accepts it in place of its automatic checks. */
async function publishGuided(p: PublishPreview, choice: NonNullable<PublishRequest['choice']>, acknowledgeFindings: boolean) {
  const { version } = await api<GuideState>('cloudGuide.state');
  const input: GuideApprovalInput = {
    itemId: p.itemId, revision: p.revision, action: choice.action, version, confirm: true,
    ...(choice.action === 'selected' ? { deviceIds: choice.deviceIds ?? [] } : {}), reviewed: { token: p.token!, acknowledgeFindings },
  };
  const result = await api<GuideState>('cloudGuide.afterApproval', input);
  guideChanged();
  const problem = outcomeProblem(result, p.itemId);
  if (problem) throw new Error(problem);
  return result.pending.includes(p.itemId) ? `Published “${p.title}”. Saved to Core: choose Sync all machines in Machines when you’re ready.` : `Published “${p.title}” to Kiln Cloud.`;
}

type DiffFile = { path: string; status: 'added' | 'removed' | 'changed' | 'same'; text: boolean; script: boolean; before: string | null; after: string | null; beforeSize: number | null; afterSize: number | null };
type Incoming = {
  token: string; state: 'new' | 'current' | 'update' | 'draft-conflict' | 'blocked'; ready: boolean; blocked: { code: string; message: string }[];
  release: { releaseId: string; revision: string | null; publishedAt: number; byThisMachine: boolean; current: boolean; candidate: boolean };
  local: { revision: string; status: string; approved: boolean; incomingApproved: boolean } | null; library: { match: 'same' | 'different' | 'none' };
  files: DiffFile[]; metadata: { field: string; before: unknown; after: unknown }[]; invocation: { before: Invocation; after: Invocation };
  findings: Finding[]; problems: string[]; nameConflicts: { itemId: string; title: string }[]; evidence: { id: string; case: string; judgement: string }[];
  title: string; name: string; revision: string;
};
const stateText = { new: 'New to this library', current: 'Already this library’s current revision', update: 'An update of the approved revision here', 'draft-conflict': 'You have an unapproved draft here', blocked: 'Can’t be taken in' } as const;
/** `synced`: opened by Cloud sync, which installs the version once it is approved here, so approving finishes the review. */
export function ReviewDialog({ itemId, releaseId, synced, onClose, onDone, onInstall }: {
  itemId: string; releaseId?: string; synced?: boolean; onClose: () => void; onDone: (message: string) => Promise<void>; onInstall: () => void;
}) {
  const { value: v, error, setError } = useLoad(() => api<Incoming>('cloudSync.incomingPreview', { itemId, ...(releaseId ? { releaseId } : {}) }));
  const [open, setOpen] = useState<string | null>(null), [note, setNote] = useState('Reviewed the changes from Kiln Cloud on this machine.'), [waiver, setWaiver] = useState('Approved on review, without new tests on this machine.'), [evidence, setEvidence] = useState<string[]>([]), [busy, setBusy] = useState(false), [approved, setApproved] = useState(false);
  const changed = v?.files.filter(f => f.status !== 'same') ?? [];
  const shownFile = v?.files.find(f => f.path === (open ?? changed[0]?.path));
  // Saved as a draft before (Use this version, Keep as draft): only the approval is missing.
  const saved = v?.state === 'current' && !v.local?.approved, ready = Boolean(v && (v.ready || (saved && !v.blocked.length)));
  const passing = (c: string) => v?.evidence.some(e => evidence.includes(e.id) && e.case === c && e.judgement === 'pass');
  const run = async (action: () => Promise<string>, after?: () => void) => { setBusy(true); setError(''); try { const text = await action(); if (after) after(); else await onDone(text); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } };
  const invocationChanged = v && v.invocation.before && (v.invocation.before.claude !== v.invocation.after?.claude || v.invocation.before.codex !== v.invocation.after?.codex);
  const close = () => { if (!busy) approved ? void onDone('Approved here. GitHub is unchanged.') : onClose(); };
  return <Modal title={v ? `Review “${v.title}”` : 'Review from Kiln Cloud'} subtitle={v ? `Revision ${short(v.revision)} · published ${when(v.release.publishedAt)} ${v.release.byThisMachine ? 'from this machine' : 'from another machine'}${v.release.current ? ' · current in Kiln Cloud' : v.release.candidate ? ' · waiting for a choice' : ' · an earlier version'}` : undefined} onClose={close} wide>
    {!v ? error ? <InlineError error={error} /> : <Loading>Downloading and verifying…</Loading> : approved ? <div className="share-form">
      <p className="share-note"><Check size={15} aria-hidden="true" /> Approved here. It isn’t published to GitHub, and isn’t installed until you choose where.</p>
      <div className="modal-actions"><button className="button" onClick={close}>Done</button><button className="button primary" onClick={onInstall}><Download size={15} />Install…</button></div>
    </div> : <div className="share-form">
      <p className={`csync-review-state ${v.state}`}>{saved ? 'Saved here, not approved yet' : stateText[v.state]}{v.library.match === 'different' ? ' · from another Kiln library' : ''}</p>
      <Blocked title="This can’t be taken in now" reasons={v.blocked.map(b => b.message)} />
      {v.problems.length > 0 && <Blocked title="Kiln found problems in this revision" reasons={v.problems} />}
      {v.nameConflicts.length > 0 && <p className="share-info"><AlertTriangle size={15} aria-hidden="true" />Another skill here installs as <code>{v.name}</code> too: {v.nameConflicts.map(c => c.title).join(', ')}.</p>}
      {v.metadata.length > 0 && <div><h3>Details</h3><ul className="csync-meta">{v.metadata.map(m => <li key={m.field}><b>{m.field}</b>: <span className="csync-before">{String(m.before ?? '—')}</span> → <span className="csync-after">{String(m.after ?? '—')}</span></li>)}</ul></div>}
      {invocationChanged && <p className="share-info warn"><AlertTriangle size={15} aria-hidden="true" />Invocation changes: {invocationLine(v.invocation.before)} → {invocationLine(v.invocation.after)}</p>}
      <div className="csync-diff">
        <ul className="csync-files" aria-label="Files">{v.files.map(f => <li key={f.path}><button type="button" className={`${f.status} ${shownFile?.path === f.path ? 'on' : ''}`} onClick={() => setOpen(f.path)}>
          <span className={`csync-fstate ${f.status}`}>{f.status === 'same' ? '=' : f.status === 'added' ? '+' : f.status === 'removed' ? '−' : '~'}</span><code>{f.path}</code>{f.script && <span className="share-flag warn">script</span>}
        </button></li>)}</ul>
        <div className="csync-filediff" aria-live="polite">{!shownFile ? <p className="muted">No files differ.</p> : shownFile.status === 'same' ? <p className="muted">Unchanged.</p> : !shownFile.text ? <p className="muted">A binary file: {shownFile.beforeSize === null ? '' : `${size(shownFile.beforeSize)} → `}{shownFile.afterSize === null ? 'removed' : size(shownFile.afterSize)}.</p> : <LineDiff before={shownFile.before ?? ''} after={shownFile.after ?? ''} />}</div>
      </div>
      <Findings findings={v.findings} />
      {ready && <fieldset className="csync-approve"><legend>Approve here</legend>
        <label>Why you approve it<textarea value={note} maxLength={4000} rows={2} onChange={e => setNote(e.target.value)} /></label>
        {v.evidence.length > 0 && <div className="csync-evidence">{v.evidence.map(e => <label key={e.id} className="share-check"><input type="checkbox" checked={evidence.includes(e.id)} onChange={x => setEvidence(x.target.checked ? [...evidence, e.id] : evidence.filter(id => id !== e.id))} />{e.case} test · {e.judgement}</label>)}</div>}
        {!(passing('typical') && passing('boundary')) && <label>Why passing typical and boundary tests aren’t needed<textarea value={waiver} maxLength={2000} rows={2} onChange={e => setWaiver(e.target.value)} /></label>}
        <p className="muted small">Approving records this exact revision as approved on this machine{synced ? ', and Kiln Cloud sync then installs it in your sync folders' : ''}. It is not pushed to GitHub and not published back to Kiln Cloud.</p>
      </fieldset>}
      <InlineError error={error} />
      <div className="modal-actions"><button className="button" onClick={onClose}>Close</button>
        {v.state !== 'current' && <button className="button" disabled={busy || !v.ready} title="Takes it into the library as an unapproved draft: nothing is approved or installed" onClick={() => void run(async () => { await api('cloudSync.keepDraft', { token: v.token, confirm: true }); return `Kept “${v.title}” as a draft`; })}>Keep as draft</button>}
        {(saved || v.state !== 'current') && <button className="button primary" disabled={busy || !ready || (!note.trim() && !evidence.length) || (!(passing('typical') && passing('boundary')) && !waiver.trim())} onClick={() => void run(async () => {
          await api('cloudSync.approve', { token: v.token, note, evidence, waivedChecks: passing('typical') && passing('boundary') ? '' : waiver, confirm: true });
          if (!synced) return 'Approved here';
          const guide = await installApproved(itemId, v.revision, true).catch(() => api<GuideState>('cloudGuide.refresh', {}, { timeoutMs: 60_000 })).catch(() => null);
          guideChanged();
          const result = guide?.outcomes.find(o => o.itemId === itemId);
          if (result?.ok) return `Approved “${v.title}” and installed it here.`;
          const waiting = result?.detail || guide?.needsReview.find(step => step.itemId === itemId)?.problem;
          return `Approved “${v.title}” here. ${waiting || 'Kiln Cloud sync can now install it.'}`;
        }, synced ? undefined : () => setApproved(true))}>{busy ? <Loader2 size={15} className="spin" /> : <Check size={15} />}Approve here</button>}
      </div>
    </div>}
  </Modal>;
}
/** A line diff for display (longest common subsequence; large files fall back to before and after in full). */
function LineDiff({ before, after }: { before: string; after: string }) {
  const a = before.split('\n'), b = after.split('\n');
  if (a.length * b.length > 4_000_000) return <div className="csync-sides"><pre aria-label="Before">{before}</pre><pre aria-label="After">{after}</pre></div>;
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const lines: { kind: ' ' | '-' | '+'; text: string }[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { lines.push({ kind: ' ', text: a[i] }); i++; j++; }
    else if (j < b.length && (i >= a.length || lcs[i][j + 1] >= lcs[i + 1][j])) lines.push({ kind: '+', text: b[j++] });
    else lines.push({ kind: '-', text: a[i++] });
  }
  return <pre className="csync-lines">{lines.map((l, n) => <span key={n} className={l.kind === '+' ? 'add' : l.kind === '-' ? 'del' : ''}>{l.kind} {l.text}{'\n'}</span>)}</pre>;
}

type SyncResult = { itemId: string; title: string; location: SyncLocation; label?: string; state: string; reason: string; receiptId?: string };
export function SyncDialog({ itemIds, targets, onClose, onDone }: { itemIds?: string[]; targets: SyncView['targets']; onClose: () => void; onDone: (message: string) => Promise<void> }) {
  const [round, setRound] = useState(0), [changing, setChanging] = useState(false);
  const { value: p, error, setError } = useLoad(() => api<SyncPlan>('cloudSync.syncPreview', itemIds ? { itemIds } : {}), round);
  // A new preview arrived: what it shows is what Install carries out.
  useEffect(() => { setChanging(false); }, [p]);
  // A skill with no location chosen yet, or a kind of location more than one here shares: choosing one records exactly that
  // location (as the location chips do) and checks again. The preview shown until then no longer counts (Kiln voided it too).
  const want = async (itemId: string, targetId: string) => { setChanging(true); try { await api('cloudSync.place', { itemId, targetId, wanted: true }); setRound(r => r + 1); } catch (e) { setChanging(false); setError(errorText(e)); } };
  const [results, setResults] = useState<SyncResult[] | null>(null), [busy, setBusy] = useState(false), [undone, setUndone] = useState<Record<string, string>>({});
  const apply = async () => { setBusy(true); setError(''); try { const r = await api<{ results: SyncResult[] }>('cloudSync.syncApply', { token: p!.token, confirm: true }); setResults(r.results); const n = r.results.filter(x => x.state === 'installed').length; await onDone(`${n} installed${r.results.length > n ? ` · ${r.results.length - n} not` : ''}`); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } };
  const undo = async (receiptId: string) => { setBusy(true); setError(''); try { await api('cloudSync.rollback', { receiptId, confirm: true }); setUndone({ ...undone, [receiptId]: 'Undone' }); await onDone('Install undone'); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } };
  return <Modal title="Sync here" subtitle="Installs exactly the version current in Kiln Cloud, where you want it on this machine" onClose={onClose} wide>
    {!p ? error ? <InlineError error={error} /> : <Loading>Checking each skill and location…</Loading> : results ? <div className="share-form">
      <ul className="csync-results">{results.map((r, n) => <li key={n} className={r.state}><b>{r.title}</b> · {r.label ?? skillLocationLabel[r.location]}: {r.state === 'installed' ? <><Check size={13} aria-hidden="true" /> installed and verified</> : `${r.state}${r.reason ? `: ${r.reason}` : ''}`}
        {r.receiptId && r.state === 'installed' && (undone[r.receiptId] ? <span className="muted"> · {undone[r.receiptId]}</span> : <button className="text-button" disabled={busy} onClick={() => void undo(r.receiptId!)}><Undo2 size={13} />Undo</button>)}</li>)}</ul>
      <InlineError error={error} />
      <div className="modal-actions"><button className="button primary" onClick={onClose}>Done</button></div>
    </div> : <div className="share-form">
      <SyncPlanLists plan={p} targets={targets} busy={busy || changing} onChoose={(itemId, targetId) => void want(itemId, targetId)} />
      <p className="muted small">Each install is checked again just before it is written: the version must still be current in Kiln Cloud and approved here, and the folder exactly as shown. Edited and unmanaged copies are never overwritten.</p>
      <InlineError error={error} />
      <div className="modal-actions"><button className="button" onClick={onClose}>Cancel</button><button className="button primary" disabled={busy || changing || !p.token} onClick={() => void apply()}>{busy || changing ? <Loader2 size={15} className="spin" /> : <Download size={15} />}Install {p.installs.length || ''}</button></div>
    </div>}
  </Modal>;
}

type Option = { releaseId: string; revision: string | null; title: string | null; name: string | null; publishedAt: number; byThisMachine: boolean; readable: boolean; tip: boolean };
function ChooseDialog({ itemId, onClose, onReview, onDone }: { itemId: string; onClose: () => void; onReview: (releaseId: string) => void; onDone: (message: string) => Promise<void> }) {
  const { value: p, error, setError } = useLoad(() => api<{ token: string; withdrawn: boolean; options: Option[] }>('cloudSync.choosePreview', { itemId }));
  const [choice, setChoice] = useState(''), [dismiss, setDismiss] = useState<string[]>([]), [busy, setBusy] = useState(false);
  return <Modal title="Choose the current version" subtitle="Versions published at the same time are all kept until you choose" onClose={onClose} wide>
    {!p ? error ? <InlineError error={error} /> : <Loading>Reading the versions…</Loading> : <div className="share-form">
      {p.withdrawn && <p className="share-info warn"><AlertTriangle size={15} aria-hidden="true" />The current version is withdrawn. Choosing one makes it current again for every machine.</p>}
      <ul className="csync-options">{p.options.map(o => <li key={o.releaseId} className={choice === o.releaseId ? 'on' : ''}>
        <label><input type="radio" name="choice" checked={choice === o.releaseId} disabled={!o.readable} onChange={() => { setChoice(o.releaseId); setDismiss(dismiss.filter(d => d !== o.releaseId)); }} />
          <b>{o.title ?? 'Can’t be opened here'}</b> <code>{short(o.revision)}</code> · {when(o.publishedAt)} · {o.byThisMachine ? 'this machine' : 'another machine'}{o.tip ? ' · current' : ''}</label>
        {o.readable && <button type="button" className="text-button" onClick={() => onReview(o.releaseId)}><Eye size={13} />Review…</button>}
        {!o.tip && choice !== o.releaseId && <label className="share-check small"><input type="checkbox" checked={dismiss.includes(o.releaseId)} onChange={e => setDismiss(e.target.checked ? [...dismiss, o.releaseId] : dismiss.filter(d => d !== o.releaseId))} />Set aside</label>}
      </li>)}</ul>
      <p className="muted small">Set-aside versions are kept in history. Versions neither chosen nor set aside keep waiting.</p>
      <InlineError error={error} />
      <div className="modal-actions"><button className="button" onClick={onClose}>Cancel</button><button className="button primary" disabled={busy || !choice} onClick={() => void (async () => { setBusy(true); setError(''); try { await api('cloudSync.choose', { token: p.token, choose: choice, dismiss, confirm: true }); await onDone('Chosen: every machine sees this version as current'); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } })()}><Check size={15} />Make current</button></div>
    </div>}
  </Modal>;
}
function WithdrawDialog({ itemId, onClose, onDone }: { itemId: string; onClose: () => void; onDone: (message: string) => Promise<void> }) {
  const { value: p, error, setError } = useLoad(() => api<{ token: string; release: { title: string | null; revision: string | null } }>('cloudSync.withdrawPreview', { itemId }));
  const [busy, setBusy] = useState(false);
  return <Modal title={`Withdraw “${p?.release.title ?? 'this skill'}”?`} onClose={onClose}>
    {!p ? error ? <InlineError error={error} /> : <Loading>Reading…</Loading> : <>
      <p className="modal-copy">No machine is offered revision {short(p.release.revision)} for a new install any more. It stays stored, and nothing already installed is removed. Publishing a new version, or choosing this one again, lifts the withdrawal.</p>
      <InlineError error={error} />
      <div className="modal-actions"><button className="button" onClick={onClose}>Cancel</button><button className="button danger" disabled={busy} onClick={() => void (async () => { setBusy(true); try { await api('cloudSync.withdraw', { token: p.token, confirm: true }); await onDone('Withdrawn from Kiln Cloud'); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } })()}><Ban size={15} />Withdraw</button></div>
    </>}
  </Modal>;
}
type HistoryView = { withdrawn: boolean; tip: Option | null; candidates: Option[]; history: Option[]; problems: number };
export function HistoryDialog({ itemId, onClose, onReview }: { itemId: string; onClose: () => void; onReview: (releaseId: string) => void }) {
  const { value: h, error } = useLoad(() => api<HistoryView>('cloudSync.history', { itemId }));
  const row = (o: Option, label: string) => <li key={o.releaseId}><span><b>{o.title ?? 'Can’t be opened here'}</b> <code>{short(o.revision)}</code> · {when(o.publishedAt)} · {o.byThisMachine ? 'this machine' : 'another machine'} · {label}</span>{o.readable && <button type="button" className="text-button" onClick={() => onReview(o.releaseId)}><Eye size={13} />Review…</button>}</li>;
  return <Modal title="History in Kiln Cloud" onClose={onClose} wide>
    {!h ? error ? <InlineError error={error} /> : <Loading>Reading history…</Loading> : <div className="share-form">
      <ul className="csync-options">{h.tip && row(h.tip, h.withdrawn ? 'withdrawn' : 'current')}{h.candidates.map(c => row(c, 'waiting for a choice'))}{h.history.map(o => row(o, 'earlier'))}</ul>
      {h.problems > 0 && <p className="share-info warn"><ShieldAlert size={15} aria-hidden="true" />{h.problems} record{h.problems === 1 ? '' : 's'} couldn’t be verified and {h.problems === 1 ? 'is' : 'are'} not shown.</p>}
      <p className="muted small">Reviewing an earlier version lets you keep it as a draft here: that is how you go back to it.</p>
      <div className="modal-actions"><button className="button primary" onClick={onClose}>Done</button></div>
    </div>}
  </Modal>;
}
type ExportPlan = Awaited<ReturnType<CloudSync['exportPreview']>>;
type FileState = { state: 'saving' | 'saved' | 'cancelled' | 'failed' | 'incomplete'; file?: string; exported?: number; message?: string; missing?: ExportBatchResult['missing'] };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
type ExportSelection = { libraryId?: string; releaseId?: string };
type ExportChoice = { plan: ExportPlan; selection: ExportSelection; select: (value: ExportSelection) => void };

function ExportOptions({ plan, selection, select, busy }: ExportChoice & { busy: boolean }) {
  return <>
    {(plan.libraries.length > 1 || plan.libraries.some(l => !l.here)) && <label>Account library
      <select className="csync-library-select" disabled={busy} value={plan.libraryId ?? ''} onChange={e => select({ libraryId: e.target.value })}>
        {plan.libraries.map(l => <option key={l.libraryId} value={l.libraryId}>{l.here ? 'This library · ' : ''}{libraryName(l)}{l.examples.length ? ` · ${libraryExamples(l)}` : ''} · updated {when(l.updatedAt)}</option>)}
      </select>
    </label>}
    {plan.versions.length > 0 && <label>Versions to export
      <select disabled={busy} value={selection.releaseId ?? ''} onChange={e => select({ libraryId: plan.libraryId ?? undefined, releaseId: e.target.value || undefined })}>
        <option value="">All current skills</option>
        {plan.versions.map(v => <option key={v.releaseId} value={v.releaseId}>{v.title} · {v.label} · {short(v.releaseId)}</option>)}
      </select>
    </label>}
    <p className="muted small">Exports are readable JSON. Keep them private. They contain the skill text and files, without approvals, tests or machine settings. Restore each file in Settings → Export &amp; recovery. Imported skills start as unapproved drafts.</p>
  </>;
}

function ExportDialog({ onClose, onDone, onMessage }: { onClose: () => void; onDone: (message: string) => void; onMessage: (message: string) => void }) {
  const [selection, select] = useState<ExportSelection>({}), [p, setPlan] = useState<ExportPlan | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    let open = true, token: string | null = null;
    const requestId = crypto.randomUUID();
    const discard = () => { void api('cloudSync.cancelExport', token ? { token } : { requestId }).catch(() => {}); };
    setPlan(null); setError('');
    void api<ExportPlan>('cloudSync.exportPreview', { ...selection, requestId }).then(plan => {
      token = plan.token;
      if (open) setPlan(plan); else discard();
    }, e => { if (open) setError(errorText(e)); });
    return () => { open = false; discard(); };
  }, [selection]);
  if (p && p.batches.length > 1) return <ExportFiles key={p.token} plan={p} selection={selection} select={select} onClose={onClose} onMessage={onMessage} />;
  const save = async () => {
    if (!p?.token) return;
    setBusy(true); setError('');
    try {
      const r = await api<{ saved: boolean; file?: string; exported?: number }>('cloudSync.export', { token: p.token, confirm: true });
      if (r.saved) onDone(`Exported ${plural(r.exported ?? p.skills, 'skill')} to ${r.file}`);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return <Modal title="Export from Kiln Cloud" onClose={onClose}>
    <div className="share-form">
      {!p && !error && <Loading>Checking available skills…</Loading>}
      {p && <>
        <ExportOptions plan={p} selection={selection} select={select} busy={busy} />
        <p className="modal-copy">{plural(p.skills, 'skill')} verified</p>
        {p.batches[0] && <details><summary>Skills in this file</summary><ul>{p.batches[0].titles.map((title, index) => <li key={index}>{title}</li>)}</ul></details>}
        {p.skipped.length > 0 && <Blocked title="Not included" reasons={p.skipped} />}
      </>}
      <InlineError error={error} />
      <div className="modal-actions"><button className="button" onClick={onClose}>Cancel</button>
        {(error || p?.skipped.length) ? <button className="button" disabled={busy} onClick={() => select({ ...selection })}>Check again</button> : null}
        <button className="button primary" disabled={busy || !p?.token} onClick={() => void save()}><CloudDownload size={15} />Save…</button>
      </div>
    </div>
  </Modal>;
}

/**
 * An account library larger than one export file: the plan's files, in name order, each with the skills it holds. Each is saved on
 * its own (a Save dialog per file) or all the remaining ones together (one Save dialog, the others beside it, numbered). Every file
 * is downloaded and verified when it is saved; one that can't be complete is not saved unless you choose to save it without the
 * skills named. Nothing is saved over an existing file.
 */
function ExportFiles({ plan, selection, select, onClose, onMessage }: ExportChoice & { onClose: () => void; onMessage: (message: string) => void }) {
  const [files, setFiles] = useState<Record<number, FileState>>({}), [running, setRunning] = useState<number | null>(null);
  const latest = useRef(files), stop = useRef(false);
  useEffect(() => () => { stop.current = true; }, []);
  const set = (index: number, state: FileState) => { latest.current = { ...latest.current, [index]: state }; setFiles(latest.current); };
  const count = plan.batches.length;
  const isSaved = (b: ExportBatchView) => {
    const f = latest.current[b.index];
    return f ? f.state === 'saved' && f.exported === b.skills : b.saved !== null;
  };
  const saved = plan.batches.filter(isSaved), remaining = plan.batches.filter(b => !isSaved(b));
  const savedSkills = plan.batches.reduce((n, b) => n + (isSaved(b) ? b.skills : files[b.index]?.exported ?? 0), 0);
  const saveOne = async (b: ExportBatchView, together: boolean, allowMissing = false, startTogether = false) => {
    setRunning(b.index); set(b.index, { state: 'saving' });
    try {
      const r = await api<ExportBatchResult>('cloudSync.exportBatch', { token: plan.token, batch: b.index, together, startTogether, allowMissing, confirm: true });
      if (r.saved) { set(b.index, { state: 'saved', file: r.file, exported: r.exported, missing: r.missing }); return true; }
      if (r.cancelled) set(b.index, { state: 'cancelled' });
      else { set(b.index, { state: 'incomplete', missing: r.missing }); return true; }
    } catch (e) { set(b.index, { state: 'failed', message: errorText(e) }); }
    finally { setRunning(null); }
    return false;
  };
  const saveAll = async () => {
    stop.current = false;
    for (const [index, b] of remaining.entries()) {
      if (stop.current || !(await saveOne(b, true, false, index === 0))) return;
    }
    if (!stop.current && plan.batches.every(isSaved)) onMessage(`Exported ${plan.skills} skills in ${count} files`);
  };
  const status = (b: ExportBatchView): ReactNode => {
    const f = files[b.index];
    if (!f) return b.saved ? <span className="csync-export-state ok"><Check size={13} aria-hidden="true" /> Saved earlier as <code>{b.saved}</code></span> : null;
    if (f.state === 'saving') return <span className="csync-export-state" role="status"><Loader2 size={13} className="spin" aria-hidden="true" />Downloading, verifying and saving…</span>;
    if (f.state === 'saved') return <span className={isSaved(b) ? 'csync-export-state ok' : 'csync-export-state warn'}><Check size={13} aria-hidden="true" /> Saved as <code>{f.file}</code> · {plural(f.exported ?? 0, 'skill')}{f.missing?.length ? <> · without {f.missing.map(m => m.title).join(', ')}</> : null}</span>;
    if (f.state === 'cancelled') return <span className="csync-export-state muted">Not saved: no file chosen.</span>;
    if (f.state === 'failed') return <span className="csync-export-state bad" role="alert">Not saved: {f.message}</span>;
    return <div className="csync-export-state warn" role="alert"><span>Not saved: {f.missing!.length === 1 ? '1 skill' : `${f.missing!.length} skills`} couldn’t be downloaded or verified.</span>
      <ul>{f.missing!.map(m => <li key={m.itemId}><b>{m.title}</b>: {m.reason}</li>)}</ul>
      <button type="button" className="text-button" disabled={running !== null || f.missing!.length === b.skills} onClick={() => void saveOne(b, false, true)}>Save this file without {f.missing!.length === 1 ? 'it' : 'them'}…</button></div>;
  };
  return <Modal title="Export from Kiln Cloud" subtitle="Your account library as Kiln export files, to import anywhere" onClose={onClose} wide>
    <div className="share-form">
      <ExportOptions plan={plan} selection={selection} select={select} busy={running !== null} />
      <p className="modal-copy">Kiln will save {plural(plan.skills, 'skill')} in {count} numbered files, sorted by title. Each file holds up to {plan.limits.skills} skills. Larger skills may fill a file sooner. Kiln verifies each version as it downloads. You can restore the files in any order.</p>
      {plan.skipped.length > 0 && <Blocked title="Not included" reasons={plan.skipped} />}
      <div className="csync-export-progress"><progress max={count} value={saved.length} aria-label="Files saved" /><span role="status">{saved.length} of {count} files saved · {savedSkills} of {plural(plan.skills, 'skill')}</span></div>
      <ol className="csync-export-files" aria-label="Export files">{plan.batches.map(b => {
        const f = files[b.index], done = isSaved(b);
        return <li key={b.index} className={done ? 'saved' : ''}>
          <div className="csync-export-head">
            <span><b>File {b.index + 1} of {count}</b> · {plural(b.skills, 'skill')} · up to {size(b.bytes)}<span className="muted"> · {b.first}{b.skills > 1 ? ` – ${b.last}` : ''}</span></span>
            <button type="button" className="button" disabled={running !== null || !plan.token} onClick={() => void saveOne(b, false)}><CloudDownload size={14} />{done ? 'Save again…' : f?.state === 'failed' || f?.state === 'incomplete' ? 'Try again…' : 'Save…'}</button>
          </div>
          <details><summary>Skills in this file</summary><ul>{b.titles.map((t, n) => <li key={n}>{t}</li>)}</ul></details>
          {status(b)}
        </li>;
      })}</ol>
      <p className="muted small">Save all asks for a base name once and numbers the files in the same folder. Choose a new name if a file already exists. Kiln remembers completed files until you change libraries, disconnect or quit.</p>
      <div className="modal-actions">
        <button className="button" onClick={onClose} disabled={running !== null}>Close</button>
        {running !== null ? <button className="button" onClick={() => { stop.current = true; }}>Stop after this file</button>
          : <button className="button primary" disabled={!remaining.length || !plan.token} onClick={() => void saveAll()}><CloudDownload size={15} />{remaining.length === count ? `Save all ${count} files…` : `Save the ${plural(remaining.length, 'remaining file')}…`}</button>}
      </div>
    </div>
  </Modal>;
}
