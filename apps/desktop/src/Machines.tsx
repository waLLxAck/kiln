import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowUp, Check, Download, FileDiff, FolderOpen, Laptop, Layers3, Monitor, Pencil, Plus, RefreshCw, Save, Search, Settings, Share2, Trash2, X } from 'lucide-react';
import type { FleetView, Installation, Item, MachineIdentity, MachineReport, Provider, ProviderId, Receipt, Snapshot } from '../../../packages/protocol/schema';
import { agentFolder } from '../../../packages/domain/agent-format';
import { targetSkillsFolder } from '../../../packages/providers/skill-locations';
import { applyWanted, buildReport, cellFor, installable, isProject, latestApproval, localCopies, locationClient, summarise, type Cell, type CellState, type FleetLocation, type LocalLocation } from '../../../packages/fleet/model';
import { api, date, shortHash } from './api';
import { Badge, Empty, KindIcon, providerName } from './components';
import { multiMachine } from './features';
import { canKeep, keepExplanation } from './KeepChanges';
import { updateMessage } from './InstallUpdates';
import type { UpdateResult } from '../../../packages/deployment/service';
import { applicable, attention, cellStates, counts, isFiltered, noFilter, preset, rowMatches, showsColumn, toggleState } from './machines-filter';
import { useMachinesFilter } from './view-memory';
import { InvocationToggle, invocationOf } from './Invocation';
import { CloudCompare, CloudSwitcher, comparable, platformName, type useCloud } from './Cloud';
import { MachineDashboard } from './MachineDashboard';
import { RemoteInbox, RemoteMachineBar, RemoteProvider } from './Remote';
import { CloudLibrary } from './CloudSync';
import { GuidedStatus } from './GuidedStatus';
import { ServerSetup } from './CloudServer';
import './machines.css';

type Props = {
  cloud: ReturnType<typeof useCloud>;
  snapshot: Snapshot; installations: Installation[]; providers: Provider[];
  perform: (action: () => Promise<unknown>, message?: string) => Promise<void>; refresh: () => Promise<void>; onMessage: (message: string) => void;
  onSettings: () => void; /** Opens the project dialog without an item: add a project folder for a location. */ onAddProject: () => void; onCompare: (itemId: string, targetId: string) => void; onUninstall: (receiptId: string) => void;
  /** Opens the install dialog for one item and location on this machine (install, adopt, replace or remove). */
  onInstall?: (itemId: string, provider: ProviderId, targetId: string) => void;
  onOpenItem?: (itemId: string) => void;
  /** Keep these changes: saves a changed copy on this machine as a new draft of the item (KeepChanges.tsx). */
  onKeep?: (itemId: string, targetId: string) => void;
  /** The model-invocation switch (Invocation.tsx), beside each skill's approved revision. */
  onInvocation?: (item: Item, model: boolean) => void;
};
type Machine = { id: string; name: string; platform: string; self: boolean; reportedAt: string | null; report: MachineReport; locations: (FleetLocation & Partial<LocalLocation>)[]; pending: Set<string> };
type Selection = 'self' | 'all' | string;

/** "just now", "5 min ago", "2 h ago", "3 days ago", then the date. */
export function ago(value: string | null) {
  if (!value) return 'never';
  const minutes = Math.round((Date.now() - Date.parse(value)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  if (minutes < 14 * 24 * 60) return `${Math.round(minutes / 1440)} days ago`;
  return date(value);
}
// installs.json lists personal installs for every machine; its tokens map onto personal location keys.
const tokenKey: Record<string, string> = { codex: 'agents', claude: 'claude', copilot: 'copilot', 'codex-native': 'codex' };
const glyphLabel: Record<CellState, string> = { installed: 'Installed', changed: 'Changed outside Kiln', outdated: 'Outdated', external: 'Found, not managed by Kiln', marked: 'Marked, not installed yet', off: 'Not installed', unavailable: 'Can’t be installed' };
// The state chips double as the legend: the glyph, a short name, and what clicking shows in the tooltip.
const chipLabel: Record<CellState, string> = { installed: 'Installed', changed: 'Changed outside Kiln', outdated: 'Outdated', external: 'Not managed', marked: 'Marked', off: 'Not installed', unavailable: 'Can’t install' };
const chipHint: Record<CellState, string> = {
  installed: 'Items with a copy that matches Kiln', changed: 'Items with a copy edited outside Kiln', outdated: 'Items with a copy of an older approved revision',
  external: 'Items with a copy Kiln found but doesn’t manage', marked: 'Items in the library’s personal installs, not installed here yet',
  off: 'Items not installed in a location', unavailable: 'Items that can’t go in a location: not approved, or not read by the agent’s client',
};

function Glyph({ state }: { state: CellState }) {
  return <span className={`fleet-glyph ${state}`} aria-hidden="true">{state === 'installed' ? <Check size={13} strokeWidth={3} /> : state === 'changed' ? <AlertTriangle size={12} strokeWidth={2.4} /> : state === 'outdated' ? <ArrowUp size={13} strokeWidth={2.8} /> : state === 'marked' ? <Download size={11} strokeWidth={2.6} /> : null}</span>;
}

const names = (list: string[]) => list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
/** What Update all outdated did, across items: what was updated, adopted as it was, and skipped with why. */
export function updatedMessage(results: UpdateResult[]) {
  const updated = results.flatMap(r => r.updated.map(c => `${r.title} in ${c.label}`)), adopted = results.flatMap(r => r.adopted.map(c => `${r.title} in ${c.label}`));
  const skipped = results.flatMap(r => r.skipped.map(c => `${r.title} in ${c.label} (${c.reason})`));
  const parts = updated.length ? [`Updated ${names(updated)} to the approved revision.`] : ['No copy needed updating.'];
  if (adopted.length) parts.push(`${names(adopted)} already matched and ${adopted.length === 1 ? 'is' : 'are'} now managed by Kiln.`);
  if (skipped.length) parts.push(`Skipped ${skipped.join('; ')}.`);
  if (updated.length) parts.push('New agent sessions pick up the change.');
  return parts.join(' ');
}

/**
 * Machines: every machine that shares this library, as an items × locations matrix per machine and an items × machines
 * overview. This machine is computed live from the snapshot; other machines are their last report on GitHub. Nothing here
 * reaches another machine directly: marks for another machine are committed to its report and take effect when it next syncs.
 * While `multiMachine` is off no Git reports are read or shared. Optional Kiln Cloud uses a separate connection.
 */
export function MachinesView({ cloud: { state: cloud, guide, guideError, review }, snapshot, installations, providers, perform, refresh, onMessage, onSettings, onAddProject, onCompare, onUninstall, onInstall, onOpenItem, onKeep, onInvocation }: Props) {
  const [view, setView] = useState<FleetView | null>(null);
  // Only the name while multi-machine is off: fleet.view reads other machines' reports and may publish this one.
  const [identity, setIdentity] = useState<MachineIdentity | null>(null);
  // A new connection or completed setup starts on the relevant home screen.
  const connected = !multiMachine && cloud?.status === 'connected' ? cloud : null;
  const managed = Boolean(connected?.ready && guide?.setup === 'complete');
  const session = JSON.stringify([snapshot.root, connected?.keyId, managed]);
  const [selection, select] = useState<{ session: string; id: Selection }>();
  const setSelected = (id: Selection) => select({ session, id });
  const selected = selection?.session === session ? selection.id : managed ? 'all' : 'self';
  const [open, setOpen] = useState<{ itemId: string; key: string } | null>(null);
  const [stored, setFilter] = useMachinesFilter();
  const typed = useDeferredValue(stored.text);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [drift, setDrift] = useState<(Receipt & { drifted: boolean; checkedAt: string; error?: string })[]>([]);
  const fetched = useRef(false);
  // A failed read says so on the share line, with Retry, instead of leaving "Reading machines…" up.
  const [viewError, setViewError] = useState('');
  const load = useCallback(async (fetch = false) => { if (!multiMachine) return; try { setView(await api<FleetView>('fleet.view', { fetch })); setViewError(''); } catch (error) { setViewError(error instanceof Error ? error.message : String(error)); } }, []);
  // Fetch from GitHub when the view opens (the backend throttles it); re-read locally whenever the snapshot changes.
  useEffect(() => { void load(!fetched.current); fetched.current = true; }, [snapshot, load]);
  useEffect(() => { if (!multiMachine) void api<MachineIdentity>('fleet.identity').then(setIdentity).catch(() => {}); }, []);
  // While this machine's report is on its way, check again shortly.
  useEffect(() => { if (view?.publish.state !== 'queued') return; const timer = setTimeout(() => void load(), 1500); return () => clearTimeout(timer); }, [view, load]);
  useEffect(() => {
    const close = (event: MouseEvent) => { if (!(event.target as HTMLElement).closest('.fleet-pop, .fleet-cell')) setOpen(null); };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(null); };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', key); };
  }, []);

  const home = providers.find(p => p.id === 'codex')?.personalRoot ?? providers[0]?.personalRoot ?? '';
  const rows = useMemo(() => snapshot.items.filter(installable).sort((a, b) => a.title.localeCompare(b.title)), [snapshot.items]);
  const approved = useMemo(() => new Map(rows.map(item => [item.id, latestApproval(snapshot.approvals, item.id)?.revision])), [rows, snapshot.approvals]);
  const machines = useMemo<Machine[]>(() => {
    const who = view?.self ?? identity ?? { id: '', name: 'This machine', platform: window.kiln?.platform ?? '' };
    const inputs = { items: snapshot.items, approvals: snapshot.approvals, targets: snapshot.targets, receipts: snapshot.receipts, installations, home };
    const withLibrary = (report: MachineReport): MachineReport => {
      // Personal installs recorded in installs.json count as marked on every machine that has that location.
      let wanted = report.wanted;
      for (const [itemId, tokens] of Object.entries(snapshot.installs)) for (const token of tokens) if (report.locations.some(l => l.key === tokenKey[token])) wanted = applyWanted(wanted, itemId, tokenKey[token], true);
      return { ...report, wanted };
    };
    const own = buildReport(who, view?.appVersion ?? '', inputs, view?.wanted ?? {}, new Date().toISOString());
    const local = localCopies(inputs).locations;
    const here: Machine = { id: who.id, name: who.name, platform: who.platform, self: true, reportedAt: null, report: withLibrary(own), locations: own.locations.map(l => ({ ...l, ...local.find(x => x.key === l.key) })), pending: new Set() };
    const others = (view?.machines ?? []).map(report => {
      const edits = view!.pending.filter(e => e.machineId === report.id);
      const wanted = edits.reduce((acc, e) => applyWanted(acc, e.itemId, e.location, e.wanted), report.wanted);
      return { id: report.id, name: report.name, platform: report.platform, self: false, reportedAt: report.reportedAt, report: withLibrary({ ...report, wanted }), locations: report.locations, pending: new Set(edits.map(e => `${e.itemId} ${e.location}`)) };
    });
    return [here, ...others];
  }, [view, identity, snapshot, installations, home]);
  const cloudOn = !multiMachine && Boolean(cloud) && cloud!.status !== 'unconfigured';
  const compared = connected?.machines.find(m => m.id === selected && !m.self && comparable(m));
  // Unverified peers keep their read-only inventory and fingerprint controls.
  const dashboard = managed && selected !== 'self' && selected !== 'library' && compared?.status !== 'unverified';
  const cloudView = connected && !dashboard && (selected === 'all' || compared);
  // Skills in Kiln Cloud (CloudSync.tsx): the account library, to publish, review and install from.
  const libraryView = cloudOn && cloud!.status === 'connected' && selected === 'library';
  const localSelection = multiMachine ? selected : 'self';
  const machine = localSelection === 'all' ? null : machines.find(m => (localSelection === 'self' ? m.self : m.id === localSelection)) ?? machines[0];
  const explicit = (m: Machine, itemId: string, key: string) => Boolean((m.self ? view?.wanted : view?.machines.find(x => x.id === m.id)?.wanted)?.[itemId]?.includes(key)) || view?.pending.some(e => e.machineId === m.id && e.itemId === itemId && e.location === key && e.wanted);
  // Kind and column choices only when there is something to choose between; a stored choice that no longer applies is ignored.
  const shownMachines = machine ? [machine] : machines;
  const choices = { invocation: rows.some(item => snapshot.invocation[item.id]), kinds: new Set(rows.map(item => item.kind)).size > 1, columns: shownMachines.some(m => m.locations.some(l => isProject(l.key))) && shownMachines.some(m => m.locations.some(l => !isProject(l.key))) };
  const active = applicable(stored, choices), filter = { ...active, text: typed };
  const columnsOf = (m: Machine) => m.locations.filter(l => showsColumn(filter.columns, isProject(l.key)));
  const cells = (m: Machine, item: Item) => columnsOf(m).map(location => ({ location, cell: cellFor(item, approved.get(item.id), m.report, location) }));
  const filterRows = rows.map(item => ({ item, row: { title: item.title, kind: item.kind, states: shownMachines.flatMap(m => cells(m, item).map(({ cell }) => cell.state)), ...(snapshot.invocation[item.id] ? { invocation: invocationOf(snapshot.invocation[item.id]) } : {}) } }));
  const tally = counts(filterRows.map(r => r.row), filter), shownPreset = preset(active);
  const visible = filterRows.filter(r => rowMatches(r.row, filter)).map(r => r.item);
  // Within the rows kept by state chips, cells in other states fade so the matching ones stand out.
  const faded = (state: CellState) => filter.states.length > 0 && !filter.states.includes(state);
  const self = machines[0];
  const selfTotals = summarise(snapshot.items, snapshot.approvals, self.report);

  const mark = (m: Machine, itemId: string, key: string, wanted: boolean) => void perform(async () => { await api('fleet.mark', { machineId: m.id, itemId, location: key, wanted }); setOpen(null); await load(); }, wanted ? `Marked for ${m.self ? 'this machine' : m.name}${m.self ? '' : `; it installs when ${m.name} next syncs`}` : `Unmarked for ${m.self ? 'this machine' : m.name}`);
  const syncMarked = () => void perform(async () => {
    const report = await api<{ result: string }[]>('skills.sync');
    await refresh();
    const installed = report.filter(r => r.result === 'installed approved revision').length, problems = report.filter(r => !/^(installed|already)/.test(r.result));
    onMessage(`${installed} installed${problems.length ? ` · ${problems.length} not installed: ${[...new Set(problems.map(p => p.result))].join('; ')}` : ''}`);
  });
  // The item page's update: Kiln's unchanged copies only; edited, different or linked copies are skipped and named.
  const updateOne = (item: Item, targetId: string) => void perform(async () => { const result = await api<UpdateResult>('skills.update', { itemId: item.id, targetId }); setOpen(null); await refresh(); onMessage(updateMessage(item.title, result)); });
  const updateAll = () => void perform(async () => { const results = await api<UpdateResult[]>('skills.updateOutdated'); await refresh(); onMessage(updatedMessage(results)); });
  const rename = (name: string) => void perform(async () => { await api('fleet.rename', { name }); setRenaming(null); await load(); }, 'Machine renamed');

  const publish = view?.publish;
  const publishLine = !view ? viewError ? `Couldn’t read machines: ${viewError}` : 'Reading machines…' : !view.ready ? 'Not shared: this library has no GitHub remote. Finish the GitHub setup in Settings.'
    : publish?.state === 'queued' ? 'Sharing with GitHub…'
    : publish?.state === 'behind' ? 'Pull from GitHub to share this machine’s state.'
    : publish?.state === 'failed' ? `Not shared: ${publish.error ?? 'the push failed'}`
    : publish?.sharedAt ? `Shared ${ago(publish.sharedAt)}` : 'Not shared yet';

  const remote = cloudOn && !cloud?.server?.hostedPilot && (cloud?.status === 'connected' || cloud?.status === 'connecting') ? cloud : null;
  const peer = cloudView && remote?.status === 'connected' ? remote.machines.find(m => m.id === selected && !m.self && m.status === 'trusted') : null;
  return <RemoteProvider identity={remote?.keyId}><div className="fleet">
    {cloudOn ? <CloudSwitcher state={cloud!} managed={managed} onAdd={review} selected={dashboard ? 'all' : cloudView || libraryView ? selected : 'self'} onSelect={id => { setSelected(id); setOpen(null); }} selfName={self.name} selfPlatform={self.platform} perform={perform} onMessage={onMessage} />
    : !multiMachine ? <div className="fleet-switcher">
      <div className="fleet-machine fleet-here"><span className="fleet-machine-icon"><Monitor size={16} /></span><span className="fleet-machine-text"><b>This machine <span className="fleet-here-meta">· {self.name} · {platformName(self.platform)}</span></b></span></div>
      {cloud && !cloud.server?.restart && <ServerSetup server={cloud.server} />}
    </div>
    : <div className="fleet-switcher" role="tablist" aria-label="Machines">
      {machines.map(m => {
        const active = machine?.id === m.id && machine.self === m.self;
        return <div key={m.self ? 'self' : m.id} className={`fleet-machine ${active ? 'active' : ''}`}>
          {renaming !== null && m.self ? <form className="fleet-rename" onSubmit={event => { event.preventDefault(); if (renaming.trim()) rename(renaming.trim()); }}><input aria-label="Machine name" autoFocus value={renaming} maxLength={80} onChange={e => setRenaming(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') setRenaming(null); }} /><button className="icon-button" type="submit" aria-label="Save name"><Check size={15} /></button><button className="icon-button" type="button" aria-label="Cancel renaming" onClick={() => setRenaming(null)}><X size={15} /></button></form>
            : <button role="tab" aria-selected={active} className="fleet-machine-button" onClick={() => { setSelected(m.self ? 'self' : m.id); setOpen(null); }}>
              <span className="fleet-machine-icon">{m.self ? <Monitor size={16} /> : <Laptop size={16} />}</span>
              <span className="fleet-machine-text"><b>{m.self ? 'This machine' : m.name}</b><small>{m.self ? `${m.name} · ${platformName(m.platform)} · ` : `${platformName(m.platform)} · reported ${ago(m.reportedAt)}`}{m.self && <span className="fleet-live">live</span>}</small></span>
            </button>}
          {m.self && renaming === null && view && <button className="icon-button fleet-edit" aria-label="Rename this machine" title="Rename this machine" onClick={() => setRenaming(m.name)}><Pencil size={13} /></button>}
        </div>;
      })}
      <div className={`fleet-machine ${selected === 'all' ? 'active' : ''}`}><button role="tab" aria-selected={selected === 'all'} className="fleet-machine-button" onClick={() => { setSelected('all'); setOpen(null); }}><span className="fleet-machine-icon"><Layers3 size={16} /></span><span className="fleet-machine-text"><b>All machines</b><small>{machines.length} machine{machines.length === 1 ? '' : 's'}</small></span></button></div>
      <span className="fleet-grow" />
      <div className="fleet-share">
        <span className={`fleet-share-state ${publish?.state === 'behind' || publish?.state === 'failed' || (!view && viewError) ? 'warn' : ''}`} role="status"><Share2 size={13} />{publishLine}</span>
        {!view && viewError && <button className="text-button" onClick={() => void load()}>Retry</button>}
        {(publish?.state === 'behind' || (view && !view.ready)) && <button className="text-button" onClick={onSettings}>Open Settings</button>}
        <button className="button" disabled={!view?.ready || publish?.state === 'queued'} title="Share this machine’s installs with your other machines now" onClick={() => void perform(async () => { await api('fleet.report'); await load(); })}><RefreshCw size={14} />Report now</button>
      </div>
    </div>}
    {cloudOn && cloud?.status === 'connected' && cloud.ready && <GuidedStatus key={cloud.keyId} guide={guide} error={guideError} online={cloud.online} onMessage={onMessage} />}
    {cloud?.server?.restart && <p className="fleet-note" role="status"><b>Server choice saved.</b> Quit Kiln completely and reopen it to apply the change. Your current connection stays the same until then.</p>}
    {view?.fetchError && <p className="fleet-note warn">Couldn’t reach GitHub ({view.fetchError}). Other machines are shown as last fetched.</p>}
    {remote?.status === 'connected' && <RemoteInbox onReview={() => setSelected('library')} onMessage={onMessage} />}
    {peer && <RemoteMachineBar key={peer.id} machine={peer} perform={perform} onMessage={onMessage} />}
    {libraryView ? <CloudLibrary perform={perform} onMessage={onMessage} onOpenItem={itemId => onOpenItem?.(itemId)} onLibraryChanged={refresh} />
    : dashboard && connected ? <MachineDashboard key={session} state={connected} selected={selected} onSelect={setSelected}
      remote={Boolean(remote)} perform={perform} onMessage={onMessage} refresh={refresh} onOpenItem={onOpenItem} />
    : cloudView ? <CloudCompare state={connected} selected={selected} /> : <>

    <div className="fleet-filters">
      <div className="fleet-seg" role="group" aria-label="Show">
        <button aria-pressed={shownPreset === 'all'} className={shownPreset === 'all' ? 'on' : ''} onClick={() => setFilter({ ...stored, states: [] })}>All <span>{tally.all}</span></button>
        <button aria-pressed={shownPreset === 'attention'} className={shownPreset === 'attention' ? 'on' : ''} title="Changed outside Kiln, outdated or not managed" onClick={() => setFilter({ ...stored, states: attention })}>Needs attention <span>{tally.attention}</span></button>
      </div>
      <div className="fleet-states" role="group" aria-label="Filter by state">{cellStates.map(state => {
        const on = filter.states.includes(state), n = tally.states[state];
        // Marks only exist when the library lists a personal install this machine doesn't have yet.
        if (state === 'marked' && !n && !on) return null;
        return <button key={state} type="button" className={`chip fleet-state ${on ? 'active' : ''}`} aria-pressed={on} disabled={!n && !on} title={chipHint[state]} onClick={() => setFilter(toggleState(stored, state))}><Glyph state={state} />{chipLabel[state]}<span>{n}</span></button>;
      })}</div>
      {/* The library's is:model-invoked: skills whose descriptions load in every new session. */}
      {choices.invocation && (() => { const on = active.invocation === 'model', n = filterRows.filter(r => rowMatches(r.row, { ...filter, states: [], invocation: 'model' })).length;
        return <button type="button" className={`chip fleet-state fleet-invoked ${on ? 'active' : ''}`} aria-pressed={on} disabled={!n && !on} title="Skills a model may invoke on its own: their descriptions load in every new session" onClick={() => setFilter({ ...stored, invocation: on ? 'all' : 'model' })}><i className="inv-switch" aria-hidden="true" />Model can invoke<span>{n}</span></button>; })()}
    </div>

    <div className="fleet-toolbar">
      <label className="fleet-search"><Search size={14} aria-hidden="true" /><input aria-label="Filter by name" placeholder="Filter by name" value={stored.text} maxLength={200} onChange={event => setFilter({ ...stored, text: event.target.value })} onKeyDown={event => { if (event.key === 'Escape' && stored.text) { event.stopPropagation(); setFilter({ ...stored, text: '' }); } }} />{stored.text && <button className="icon-button" aria-label="Clear name filter" onClick={() => setFilter({ ...stored, text: '' })}><X size={13} /></button>}</label>
      {choices.columns && <div className="fleet-seg" role="group" aria-label="Columns">{(['all', 'personal', 'projects'] as const).map(c => <button key={c} aria-pressed={active.columns === c} className={active.columns === c ? 'on' : ''} onClick={() => setFilter({ ...stored, columns: c })}>{c === 'all' ? 'All locations' : c === 'personal' ? 'Personal' : 'Projects'}</button>)}</div>}
      {choices.kinds && <div className="fleet-seg" role="group" aria-label="Kind">{(['all', 'skill', 'agent'] as const).map(k => <button key={k} aria-pressed={active.kind === k} className={active.kind === k ? 'on' : ''} onClick={() => setFilter({ ...stored, kind: k })}>{k === 'all' ? 'All kinds' : k === 'skill' ? 'Skills' : 'Agents'}</button>)}</div>}
      {isFiltered(active) && <span className="fleet-filtered" role="status"><b>{visible.length}</b> of {rows.length} shown<button className="text-button" onClick={() => setFilter(noFilter)}><X size={13} />Clear filters</button></span>}
      <span className="fleet-grow" />
      {machine?.self ? <>
        <button className="button" disabled={!selfTotals.outdated} onClick={updateAll}><ArrowUp size={15} />Update all outdated</button>
        <button className="button primary" disabled={!selfTotals.marked} onClick={syncMarked}><Download size={15} />Install everything marked for this machine{selfTotals.marked > 0 && <span className="fleet-count">{selfTotals.marked}</span>}</button>
      </> : machine ? <span className="fleet-note-inline">Marks take effect when {machine.name} next opens Kiln and syncs.</span> : <span className="fleet-note-inline">Click a cell to see that machine.</span>}
    </div>

    {!rows.length ? <Empty icon={<Monitor size={28} />} title="Nothing to install yet.">Approved skills and agents appear here with every place they’re installed.</Empty>
      : machine ? (machine.locations.length ? Matrix() : machine.self ? <Empty icon={<Monitor size={28} />} title="Choose where approved skills belong." action={<div className="wrap-actions"><button className="button" onClick={onSettings}><Settings size={15} />Set up skill locations</button><button className="button" onClick={onAddProject}>Add project…</button></div>}>Personal skill folders for Codex, Claude Code and Copilot are set up in Settings. Project folders are added here.</Empty>
        : <Empty icon={<Laptop size={28} />} title={`${machine.name} has no skill locations set up.`}>Locations appear once they are set up in Kiln on that machine.</Empty>)
      : Overview()}
    {machine && !machine.self && (() => { const unknown = Object.keys(machine.report.copies).filter(id => !snapshot.items.some(i => i.id === id)).length; return unknown ? <p className="fleet-note">{unknown} item{unknown === 1 ? '' : 's'} installed on {machine.name} {unknown === 1 ? 'isn’t' : 'aren’t'} in this library yet. Pull from GitHub to see {unknown === 1 ? 'it' : 'them'}.</p> : null; })()}
    {machine?.self && ThisMachine()}
    </>}
  </div></RemoteProvider>;

  function Matrix() {
    const m = machine!, personal = columnsOf(m).filter(l => !isProject(l.key)), projects = columnsOf(m).filter(l => isProject(l.key)), columns = [...personal, ...projects];
    return <div className="fleet-card"><table className="fleet-grid" aria-label={`Installs on ${m.self ? 'this machine' : m.name}`}>
      <colgroup><col className="fleet-col-item" />{columns.map(c => <col key={c.key} />)}<col className="fleet-col-end" /></colgroup>
      <thead>
        <tr className="fleet-groups"><th />{personal.length > 0 && <th colSpan={personal.length}><span>Personal</span></th>}{projects.length > 0 && <th colSpan={projects.length} className="fleet-projects"><span>Projects</span></th>}<th /></tr>
        <tr className="fleet-cols"><th className="fleet-itemhead">Item <span className="muted">· approved revision</span></th>
          {columns.map((c, n) => { const here = rows.filter(item => { const s = cellFor(item, approved.get(item.id), m.report, c).state; return s !== 'off' && s !== 'unavailable' && s !== 'marked'; }).length;
            return <th key={c.key} className={n === personal.length && n ? 'fleet-first-project' : ''} title={m.self && c.root ? `${c.root}${c.targetId ? '' : '\nNot managed by Kiln'}` : c.managed ? c.label : `${c.label}: not managed by Kiln there`}><span className="fleet-colname">{c.label}</span><span className="fleet-colmeta">{c.managed ? `${here} here` : 'not managed'}</span></th>; })}
          <th /></tr>
      </thead>
      <tbody>{visible.map(item => {
        const row = cells(m, item), count = row.filter(({ cell }) => !['off', 'unavailable', 'marked'].includes(cell.state)).length, rev = approved.get(item.id);
        return <tr key={item.id} className={open?.itemId === item.id ? 'active' : ''}>
          <th className="fleet-item" scope="row"><span className="fleet-kind"><KindIcon kind={item.kind} size={15} /></span><span className="fleet-itemtext">
            {onOpenItem ? <button className="fleet-title" onClick={() => onOpenItem(item.id)} title="Open this item">{item.title}</button> : <span className="fleet-title">{item.title}</span>}{item.kind === 'agent' && <span className="fleet-kindtag">{item.agent ? providerName[item.agent.provider] : 'agent'}</span>}
            <span className="fleet-rev">{rev ? <><Check size={11} className="fleet-ok" /><code>{shortHash(rev)}</code></> : <span>Draft · not approved</span>}{rev && rev !== item.revision && <span className="fleet-draft" title={`Draft ${shortHash(item.revision)} is newer than the approved revision. Sync and Update install ${shortHash(rev)} until you approve it.`}>newer draft</span>}{onInvocation && item.kind === 'skill' && snapshot.invocation[item.id] && <InvocationToggle compact item={item} listing={snapshot.invocation[item.id]} onToggle={onInvocation} />}</span>
          </span></th>
          {row.map(({ location, cell }, n) => {
            const isOpen = open?.itemId === item.id && open.key === location.key;
            return <td key={location.key} className={`${n === personal.length && n ? 'fleet-first-project' : ''} ${faded(cell.state) ? 'fleet-faded' : ''}`}>
              {cell.state === 'unavailable' ? <span className="fleet-cell disabled" title={cell.reason} aria-label={`${item.title} in ${location.label}: ${cell.reason}`}><Glyph state="unavailable" /></span>
                : <button className={`fleet-cell ${cell.state} ${isOpen ? 'open' : ''} ${m.pending.has(`${item.id} ${location.key}`) ? 'pending' : ''}`} aria-label={`${item.title} in ${location.label}: ${glyphLabel[cell.state]}`} aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : { itemId: item.id, key: location.key })}><Glyph state={cell.state} /></button>}
              {isOpen && Popover({ item, location, cell, flip: n >= columns.length - 2 && columns.length > 2 })}
            </td>;
          })}
          <td className="fleet-end"><span className={count ? '' : 'muted'}>{count ? `${count} of ${columns.length}` : 'Nowhere'}</span></td>
        </tr>;
      })}</tbody>
    </table>{!visible.length && Nothing()}</div>;
  }

  // Clear filters is beside the filters above; no second one here.
  function Nothing() {
    return <p className="fleet-empty-row">{shownPreset === 'attention' && !isFiltered({ ...active, states: [] }) ? 'Nothing needs attention.' : 'Nothing matches these filters.'}</p>;
  }

  function Popover({ item, location, cell, flip }: { item: Item; location: Machine['locations'][number]; cell: Cell; flip: boolean }) {
    const m = machine!, rev = approved.get(item.id)!, name = m.self ? 'this machine' : m.name;
    const installation = m.self ? installations.find(i => i.itemId === item.id && (location.targetId ? i.targetId === location.targetId : !i.targetId && i.location === (location.key.split(':').at(-1) ?? location.key))) : undefined;
    const target = snapshot.targets.find(t => t.id === location.targetId);
    const receipt = installation?.receiptId ?? null;
    const explicitMark = explicit(m, item.id, location.key), fromLibrary = cell.wanted && !explicitMark, pending = m.pending.has(`${item.id} ${location.key}`);
    const words: Record<CellState, [string, string]> = {
      installed: ['Installed, matches Kiln', `Approved revision ${shortHash(cell.revision ?? rev)}`],
      outdated: ['Older approved revision', `Has ${cell.revision ? shortHash(cell.revision) : 'an older revision'} · latest approved is ${shortHash(rev)}`],
      changed: ['Changed outside Kiln', 'Kiln installed it; the folder was edited afterwards'],
      external: ['Found, not managed by Kiln', cell.revision ? `Same files as ${shortHash(cell.revision)}` : 'Differs from the library'],
      marked: [`Marked for ${name}`, m.self ? 'Not installed here yet' : `Installs when ${m.name} next opens Kiln and syncs`],
      off: ['Not installed here', `Latest approved: ${shortHash(rev)}`],
      unavailable: ['Can’t be installed', cell.reason ?? ''],
    };
    const [title, detail] = words[cell.state];
    const path = installation?.destination ?? (target ? `${target.root}/${item.kind === 'agent' ? agentFolder(target.provider, target.scope) : targetSkillsFolder(target)}/` : '');
    const install = target && onInstall ? () => { setOpen(null); onInstall(item.id, target.provider, target.id); } : null;
    return <div className={`fleet-pop ${flip ? 'left' : ''}`} role="dialog" aria-label={`${item.title} in ${location.label}`}>
      <div className="fleet-pophead"><Glyph state={cell.state} /><div><b>{title}</b><span>{detail}</span></div><button className="icon-button" aria-label="Close" onClick={() => setOpen(null)}><X size={14} /></button></div>
      <div className="fleet-popmeta"><span className="muted">{item.title} · {location.label}{m.self ? '' : ` · ${m.name}`}</span>{m.self && path && <code>{path}</code>}
        {cell.wanted && cell.state !== 'marked' && <span>{fromLibrary ? 'Listed in the library’s personal installs.' : `Also marked for ${name}.`}</span>}
        {cell.state === 'marked' && fromLibrary && <span>Listed in the library’s personal installs (installed on another machine).</span>}
        {pending && <span className="fleet-pending">Not on GitHub yet: {view?.publish.state === 'behind' ? 'pull from GitHub to send it.' : 'sending…'}</span>}
        {m.self && install && rev !== item.revision && (cell.state === 'off' || cell.state === 'marked') && <span>Installing from here installs the newer draft and approves it.</span>}
        {!m.self && <span>Reported {ago(m.reportedAt)}.</span>}</div>
      <div className="fleet-popactions">
        {m.self ? <>
          {(cell.state === 'off' || cell.state === 'marked') && install && <button className="button primary" onClick={install}><Download size={14} />Install…</button>}
          {cell.state === 'outdated' && target && <button className="button primary" onClick={() => updateOne(item, target.id)}><ArrowUp size={14} />Update to {shortHash(rev)}</button>}
          {(cell.state === 'changed' || cell.state === 'external') && install && <button className="button primary" onClick={install}>Review…</button>}
          {(cell.state === 'changed' || cell.state === 'outdated' || (cell.state === 'external' && !installation?.matches)) && target && <button className="button" onClick={() => { setOpen(null); onCompare(item.id, target.id); }}><FileDiff size={14} />Compare…</button>}
          {canKeep(installation) && target && onKeep && <button className="button" title={keepExplanation} onClick={() => { setOpen(null); onKeep(item.id, target.id); }}><Save size={14} />Keep these changes</button>}
          {cell.state === 'installed' && installation && <button className="button" onClick={() => void api('desktop.revealPath', { path: installation.destination }).catch(e => onMessage(String(e)))}><FolderOpen size={14} />Open folder</button>}
          {(cell.state === 'installed' || cell.state === 'outdated') && receipt && <button className="button danger-text" onClick={() => { setOpen(null); onUninstall(receipt); }}><Trash2 size={14} />Remove</button>}
        </> : <>{cell.state === 'off' && <button className="button primary" onClick={() => mark(m, item.id, location.key, true)}><Download size={14} />Mark for {m.name}</button>}</>}
        {explicitMark && <button className="button" onClick={() => mark(m, item.id, location.key, false)}>Unmark</button>}
      </div>
    </div>;
  }

  function Overview() {
    return <div className="fleet-card"><table className="fleet-grid fleet-overview" aria-label="Installs on all machines">
      <colgroup><col className="fleet-col-item" />{machines.map(m => <col key={m.self ? 'self' : m.id} />)}</colgroup>
      <thead><tr className="fleet-cols"><th className="fleet-itemhead">Item <span className="muted">· approved revision</span></th>{machines.map(m => <th key={m.self ? 'self' : m.id}><span className="fleet-colname">{m.self ? 'This machine' : m.name}</span><span className="fleet-colmeta">{m.self ? 'live' : `reported ${ago(m.reportedAt)}`}</span></th>)}</tr></thead>
      <tbody>{visible.map(item => { const rev = approved.get(item.id); return <tr key={item.id}>
        <th className="fleet-item" scope="row"><span className="fleet-kind"><KindIcon kind={item.kind} size={15} /></span><span className="fleet-itemtext"><span className="fleet-title">{item.title}</span><span className="fleet-rev">{rev ? <><Check size={11} className="fleet-ok" /><code>{shortHash(rev)}</code></> : <span>Draft · not approved</span>}{rev && rev !== item.revision && <span className="fleet-draft">newer draft</span>}</span></span></th>
        {machines.map(m => {
          const states = cells(m, item).map(({ cell }) => cell.state), n = (s: CellState) => states.filter(x => x === s).length;
          const parts: [string, string][] = [];
          if (n('changed')) parts.push([`${n('changed')} changed`, 'warn']);
          if (n('outdated')) parts.push([n('outdated') === 1 ? 'outdated' : `${n('outdated')} outdated`, 'accent']);
          if (n('installed')) parts.push([`${n('installed')} ✓`, 'ok']);
          if (n('external')) parts.push([`${n('external')} not managed`, 'quiet']);
          if (n('marked')) parts.push([n('marked') === 1 ? 'marked' : `${n('marked')} marked`, 'accent']);
          return <td key={m.self ? 'self' : m.id}><button className="fleet-summary" aria-label={`${item.title} on ${m.self ? 'this machine' : m.name}: ${parts.map(p => p[0]).join(', ') || 'nowhere'}`} onClick={() => setSelected(m.self ? 'self' : m.id)}>{parts.length ? parts.slice(0, 3).map(([text, tone]) => <span key={text} className={`fleet-chip ${tone}`}>{text}</span>) : <span className="fleet-none">—</span>}</button></td>;
        })}
      </tr>; })}</tbody>
    </table>{!visible.length && Nothing()}</div>;
  }

  function ThisMachine() {
    const locations = self.locations.filter(l => l.targetId);
    return <section className="fleet-local" aria-label="Locations on this machine">
      <div className="fleet-local-head"><h3>Locations on this machine</h3><span className="muted small">Personal locations are set up in <button className="text-button" onClick={onSettings}>Settings</button>; projects are added with <button className="text-button" onClick={onAddProject}>Add project…</button></span><span className="fleet-grow" />
        <button className="button" onClick={() => void perform(async () => { setDrift(await api('deploy.drift')); await refresh(); }, 'Installed files checked')}><RefreshCw size={14} />Check drift</button>
        <button className="button" onClick={() => void perform(async () => { const result = await api<{ id: string; status: string }[]>('deploy.recover'); onMessage(result.length ? result.map(r => r.status).join('; ') : 'No interrupted installs'); await refresh(); })}>Recover interrupted installs</button></div>
      <div className="fleet-locations">{locations.map(l => { const t = snapshot.targets.find(x => x.id === l.targetId)!; return <div className="fleet-location" key={l.key}>
        <div><b>{l.label}</b><small>{isProject(l.key) ? 'Project' : 'Personal'} · {providerName[t.provider]}{locationClient(l.key) === null ? ' · skills only' : ''} · {(n => `${n} install receipt${n === 1 ? '' : 's'}`)(snapshot.receipts.filter(r => r.targetId === t.id && r.status === 'applied').length)} · {providers.find(p => p.id === t.provider)?.available ? 'client detected' : 'client not on PATH'}</small><code className="path-text">{t.root}/{targetSkillsFolder(t)}</code></div>
        <button className="button danger-text" onClick={() => void perform(async () => { await api('targets.remove', { id: t.id, confirm: true }); await refresh(); }, 'Location removed; installed files were left in place')}>Stop managing</button>
      </div>; })}</div>
      {drift.length > 0 && <div className="fleet-drift"><h3>Live destination checks</h3>{drift.map(d => <div className="drift-row" key={d.id}><code className="path-text">{d.destination}</code><Badge status={d.drifted ? 'drifted' : 'current'} />{d.drifted && <button className="button" title="See which files differ and how" onClick={() => onCompare(d.itemId, d.targetId)}>Compare</button>}<small>{date(d.checkedAt)}</small></div>)}</div>}
    </section>;
  }
}
