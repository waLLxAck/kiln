import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronRight, CircleDashed, Clock3, GitCompareArrows, HardDrive, Minus, Monitor, MonitorCheck, Pencil, RefreshCw, Search, X } from 'lucide-react';
import type { CloudMachine } from '../../../packages/cloud/view';
import type { GuideState } from '../../../packages/cloud/guided-contract';
import type { SyncRow, SyncView } from '../../../packages/cloud/sync';
import { shortHash } from './api';
import { platformName, since, type Connected } from './Cloud';
import { accessText, openMachineAccess } from './MachineAccess';
import { CloudConflict } from './CloudConflict';
import { useApproveDraft } from './CloudSkillApproval';
import { CloudSkillScope } from './CloudSkillScope';
import { HistoryDialog, ReviewDialog, SyncDialog } from './CloudSync';
import { RemoteMachineBar } from './Remote';
import { useCloudOverview } from './cloud-overview';
import { canCompareSkill, canManageSkill, machineSkills, type MachineCell, type MachineCounts, type MachineSkill } from './machine-skills';
import './machine-dashboard.css';

type Props = {
  state: Connected; selected: string; onSelect: (id: string) => void;
  remote: boolean; perform: (action: () => Promise<unknown>, message?: string) => Promise<void>;
  refresh: () => Promise<void>; onMessage: (message: string) => void; onOpenItem?: (itemId: string) => void;
};

function MachineCard({ machine: m, counts, active, onSelect }: {
  machine: CloudMachine; counts?: MachineCounts; active: boolean; onSelect: () => void;
}) {
  const Icon = m.self ? MonitorCheck : Monitor;
  return <button className="machine-card" aria-pressed={active} onClick={onSelect} title={active ? 'Show all machines' : `Manage ${m.name}`}>
    <span className="machine-name"><Icon size={17} aria-hidden="true" />
      <strong><bdi>{m.name}</bdi></strong><ChevronRight size={15} aria-hidden="true" />
    </span>
    <span className="machine-platform">{platformName(m.platform)}{m.self ? <b>This machine</b> : <span title="What it can do to this machine">{accessText[m.access].label}</span>}</span>
    <span className="machine-presence">
      <span className={m.online ? 'fleet-live' : 'machine-offline'}>{m.online ? 'Online' : 'Offline'}</span>
      <span title={m.lastSeenAt ? new Date(m.lastSeenAt).toLocaleString() : undefined}>Last seen {m.lastSeenAt ? since(m.lastSeenAt) : 'unknown'}</span>
    </span>
    {counts ? <span className="machine-counts">
      <span><b>{counts.assigned}</b> assigned</span>
      <span><b>{counts.pending}</b> pending</span>
      <span className={counts.issues ? 'machine-issue' : ''}><b>{counts.issues}</b> {counts.issues === 1 ? 'issue' : 'issues'}</span>
    </span> : <span className="machine-counts">Counts unavailable</span>}
  </button>;
}

export function MachineDashboard({ state, selected, onSelect, remote, perform, refresh, onMessage, onOpenItem }: Props) {
  const overview = useCloudOverview();
  const { guide, view, rows } = overview;
  const trusted = state.machines.filter(m => m.status === 'trusted');
  const focused = trusted.find(m => m.id === selected);
  // The roster and the guide arrive separately. Never offer a stale list in MachineChoices.
  const ready = guide?.setup === 'complete' && guide.thisDeviceId === trusted.find(m => m.self)?.id &&
    trusted.length === guide.devices.length && trusted.every(m => guide.devices.some(d => d.id === m.id)) &&
    view?.status === 'ready' && !['unknown', 'closed'].includes(view.access);
  const matrix = useMemo(() => ready ? machineSkills(guide, rows.values()) : null, [ready, guide, rows]);
  const changed = async (message?: string) => {
    if (message) onMessage(message);
    await perform(() => Promise.all([overview.refresh(), refresh()]));
  };
  return <>
    <div className="machine-cards" role="group" aria-label="Linked machines">
      {trusted.map(m => <MachineCard key={m.id} machine={m} counts={matrix?.counts.get(m.id)} active={focused === m}
        onSelect={() => onSelect(focused === m ? 'all' : m.id)} />)}
    </div>
    {focused && <div className="machine-info" role="region" aria-label={`Manage ${focused.name}`}>
      <strong><bdi>{focused.name}</bdi></strong>
      {focused.appVersion && <span>Kiln {focused.appVersion}</span>}
      <span>Fingerprint <code>{focused.keyId}</code></span>
      {focused.sharing && <span>{focused.sharing.hidden ? 'Doesn’t let this machine see its skills' : `${focused.sharing.unreadable ? 'Unreadable report' : 'Last report'} ${since(focused.sharing.reportedAt)}`}</span>}
      <span className="fleet-grow" />
      {!focused.self && <button className="text-button" onClick={() => openMachineAccess(focused.id)}>Access: {accessText[focused.access].label}…</button>}
      {focused.self && <button className="text-button" onClick={() => onSelect('self')}>Manage local installs</button>}
      <button className="text-button" onClick={() => onSelect('all')}>Show all machines</button>
    </div>}
    {focused && !focused.self && remote && <RemoteMachineBar key={focused.id} machine={focused} perform={perform} onMessage={onMessage} />}
    {matrix && guide && view ? <SkillMatrix key={view.library.identity} guide={guide} view={view} online={state.online}
      rows={rows} skills={matrix.skills} machines={focused ? [focused] : trusted} onChanged={changed} onOpenItem={onOpenItem} />
    : <div className="machine-info" role="status">
      {view?.error || view?.reason || 'Skill assignments are unavailable. Check your Cloud connection and access.'}
      <button className="button" onClick={() => void perform(overview.refresh)}><RefreshCw size={14} />Check again</button>
    </div>}
  </>;
}

const scopeLabel = { core: 'Core', selected: 'Selected machines', shared: 'Shared', local: 'Local only' };
const icons = { current: Check, pending: Clock3, conflict: GitCompareArrows, attention: AlertTriangle, customized: Pencil,
  excluded: Minus, local: HardDrive, unknown: CircleDashed };
const filters = { all: 'All', issues: 'Issues', pending: 'Pending', exceptions: 'Exceptions' };
type Filter = keyof typeof filters;
type Dialog = { name: 'manage' | 'conflict' | 'history' | 'review' | 'install'; itemId: string; releaseId?: string; focusDeviceId?: string };

function Cell({ cell, skill, machine, action, onOpen }: {
  cell: MachineCell; skill: string; machine: CloudMachine; action: string; onOpen: () => void;
}) {
  const Icon = icons[cell.kind];
  const assignment = cell.assigned ? 'Assigned' : cell.exception ? 'Not assigned' : '';
  return <td>
    <button className={`machine-cell ${cell.kind}`} disabled={!action} aria-haspopup="dialog"
      aria-label={[`${skill} on ${machine.name}`, cell.label, assignment, action].filter(Boolean).join(', ')}
      aria-description={cell.revision ? `${cell.detail} Revision ${shortHash(cell.revision)}` : cell.detail}
      title={[cell.detail, action].filter(Boolean).join('\n')} onClick={onOpen}>
      <Icon size={15} aria-hidden="true" />
      <span><b>{cell.label}</b>
        {(assignment || cell.revision) && <small>{assignment}{cell.revision && <code title={cell.revision}>{shortHash(cell.revision)}</code>}</small>}
      </span>
    </button>
  </td>;
}

function SkillMatrix({ view, guide, online, rows, skills, machines, onChanged, onOpenItem }: {
  view: SyncView; guide: GuideState; online: boolean; rows: Map<string, SyncRow>; skills: MachineSkill[];
  machines: CloudMachine[]; onChanged: (message?: string) => Promise<void>; onOpenItem?: (itemId: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [dialog, setDialog] = useState<Dialog>();
  const approve = useApproveDraft(onOpenItem);
  const opener = useRef<HTMLElement | null>(null);
  const searchBox = useRef<HTMLInputElement | null>(null);
  const current = dialog && rows.get(dialog.itemId);
  const close = () => setDialog(undefined);
  const show = (name: Dialog['name'], itemId: string, options?: Pick<Dialog, 'focusDeviceId' | 'releaseId'>) => {
    if (!dialog && document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
    setDialog({ name, itemId, ...options });
  };
  const done = async (message?: string) => { close(); await onChanged(message); };
  const compare = (row: SyncRow) => canCompareSkill(guide, view, row) && !guide.problem;
  const visible = online && current && (dialog?.name !== 'conflict' || compare(current));
  useEffect(() => {
    if (dialog && !visible) close();
    if (!dialog && opener.current) {
      // Saving an exception can remove the opener from the filtered list.
      if (opener.current.isConnected) opener.current.focus({ preventScroll: true });
      else searchBox.current?.focus();
      opener.current = null;
    }
  }, [dialog, visible]);

  const term = search.trim().toLowerCase();
  const matching = skills.filter(({ row }) => !term || `${row.title} ${row.name}`.toLowerCase().includes(term));
  const matches = ({ cells }: MachineSkill, key: Filter) => key === 'all' || machines.some(m => {
    const c = cells.get(m.id)!;
    return key === 'issues' ? c.issue : key === 'pending' ? c.kind === 'pending' : c.exception;
  });
  const shown = matching.filter(s => matches(s, filter));
  return <>
    {!online ? <p className="fleet-note" role="status">Offline. Reconnect to change assignments.</p>
      : view.error && view.error !== guide.problem && <p className="fleet-note warn" role="alert">{view.error}</p>}
    {skills.length ? <>
      <div className="fleet-filters machine-filters">
        <div className="fleet-seg" role="group" aria-label="Filter assignments">
          {(Object.keys(filters) as Filter[]).map(key => <button key={key} aria-pressed={filter === key}
            className={filter === key ? 'on' : ''} onClick={() => setFilter(key)}>{filters[key]} <span>{matching.filter(s => matches(s, key)).length}</span></button>)}
        </div>
        <label className="fleet-search"><Search size={14} aria-hidden="true" />
          <input ref={searchBox} aria-label="Filter skills by name" placeholder="Filter skills by name" maxLength={200} value={search}
            onChange={event => setSearch(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') setSearch(''); }} />
          {search && <button className="icon-button" aria-label="Clear name filter" onClick={() => setSearch('')}><X size={13} /></button>}
        </label>
      </div>
      <div className="fleet-card machine-scroll">
        <table className="machine-matrix" aria-label="Skill assignments by machine">
          <thead><tr><th scope="col">Skill</th>{machines.map(m => <th key={m.id} scope="col"><bdi>{m.name}</bdi>{m.self && <small>This machine</small>}</th>)}</tr></thead>
          <tbody>{shown.map(({ row, scope, cells, status }) => {
            const { itemId } = row;
            const manage = online && canManageSkill(guide, view, row);
            const canReview = online && !row.can.review && row.cloud.current?.readable;
            const scopeName = guide.rules[itemId]?.scope === 'removed' ? 'Removed from Core' : scopeLabel[scope];
            return <tr key={itemId}>
              <th scope="row">
                <button className="machine-skill" aria-haspopup="dialog" disabled={!manage && !canReview}
                  title={`${status.label}. ${status.detail}`} onClick={() => show(manage ? 'manage' : 'review', itemId,
                    { focusDeviceId: machines.length === 1 ? machines[0].id : undefined })}>
                  <bdi>{row.title}</bdi><small>{scopeName}</small>
                  <span className="sr-only">{manage ? 'Manage machines' : canReview ? 'Review shared version' : ''}</span>
                </button>
              </th>
              {machines.map(machine => {
                const cell = cells.get(machine.id)!;
                const draft = machine.self && online && row.approveIn;
                const conflict = machine.self && cell.kind === 'conflict' && online && compare(row);
                const review = canReview && (!manage || (machine.self && row.relation === 'cloud-newer' && cell.kind === 'pending'));
                return <Cell key={machine.id} cell={cell} skill={row.title} machine={machine}
                  action={draft ? 'Approve it here' : conflict ? 'Compare changes' : review ? 'Review shared version' : manage ? 'Manage machines' : ''}
                  onOpen={() => draft ? void approve(row) : show(conflict ? 'conflict' : review ? 'review' : 'manage', itemId, { focusDeviceId: machine.id })} />;
              })}
            </tr>;
          })}</tbody>
        </table>
        {!shown.length && <p className="fleet-empty-row" role="status">No skills match these filters.{' '}
          <button className="text-button" onClick={() => { setFilter('all'); setSearch(''); }}>Clear filters</button></p>}
      </div>
    </> : <p className="fleet-note">Approve a skill in Library to choose which machines use it.</p>}
    {visible && current && dialog && <>
      {dialog.name === 'manage' && <CloudSkillScope row={current} view={view} guide={guide} focusDeviceId={dialog.focusDeviceId} onClose={close} onDone={done}
        onHistory={() => show('history', current.itemId)} onCompare={compare(current) ? () => show('conflict', current.itemId) : undefined} />}
      {dialog.name === 'conflict' && <CloudConflict row={current} onOpenItem={onOpenItem} onClose={close} onSaved={() => void done()} />}
      {dialog.name === 'history' && <HistoryDialog itemId={current.itemId} onClose={close} onReview={releaseId => show('review', current.itemId, { releaseId })} />}
      {dialog.name === 'review' && <ReviewDialog itemId={current.itemId} releaseId={dialog.releaseId} onDone={done}
        onClose={() => dialog.releaseId ? show('history', current.itemId) : close()}
        onInstall={() => { show('install', current.itemId); void onChanged(); }} />}
      {dialog.name === 'install' && <SyncDialog itemIds={[current.itemId]} targets={view.targets} onClose={close} onDone={onChanged} />}
    </>}
  </>;
}
