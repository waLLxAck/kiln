import { experimentsOf } from './trial-verdicts';
import { trialPlaces } from './trial-place';
import { Markdown } from './Markdown';
import { useScrollMemory } from './view-memory';
import { AgentPanel, AgentStatus, AnalysisRecord, agentStarted } from './AgentPanel';
import type { AgentJobSummary, AgentKind } from '../../../packages/agent/service';
import { useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, CircleArrowUp, Copy, Download, ExternalLink, FileInput, FilePlus2, Files, FlaskConical, Folder, Gauge, Hash, Merge, MessageSquare, MoreHorizontal, Paperclip, Pencil, Plus, RotateCcw, ScanSearch, Share2, ShieldCheck, Sparkles, Star, Trash2, TriangleAlert, WandSparkles, X, ZoomIn } from 'lucide-react';
import type { Installation, Item, ItemDetail, Provider, ProviderId, Snapshot, Trial } from '../../../packages/protocol/schema';
import { statusLabel } from './library-filters';
import { approvalStatus } from './approval-status';
import { api, date, variablesIn } from './api';
import { isTextFile, scoreable } from '../../../packages/domain/text';
import { activeRun } from '../../../packages/agent/run-notice';
import { ScoreBadge, ScorePanel, TuneDialog, TuneReview } from './Score';
import { Badge, ContextMenu, Field, KindIcon, Lightbox, imageFile, imageSource, statusHelp, type MenuEntry } from './components';
import { personalTarget } from './Skills';
import { ExperimentsGrid } from './Experiments';
import { SourcePage } from './SourcePage';
import { History } from './History';
import { ItemRail } from './ItemRail';
import { DeployDialog } from './dialogs';
import { buildHistory } from './history-model';
import { changedCopiesLabel, outdatedCopies, primaryAction, splitFrontMatter, updateInstallsLabel, type PrimaryAction } from './item-page';
import { CodeEditor } from './CodeEditor';
import { languageFor } from './code-language';
import { ItemEditor, useItemDraft, type ItemDraftState } from './item-editing';
import { EDITABLE_TEXT_LIMIT } from './bundled-text';
import { OPEN_RESULT_TAB_EVENT } from './Runs';
import { AddToInstructions, addToLabel, type InstructionAppend } from './AddToInstructions';
import { entryTypeList, selectedEntryTypes } from '../../../packages/agent/distill';
import { McpDefinition } from './Mcp';
import { ItemUsageLine } from './Usage';
import './item.css';
import { ShareDialog } from './Sharing';
import './consolidate.css';

type Props = {
  jobs: AgentJobSummary[]; detail: ItemDetail; snapshot: Snapshot; providers: Provider[]; /** Where this item came from, when another item has the same title. */ sameTitle?: { label: string; full: string }; installations: Installation[]; onAction: (name: string, trial?: Trial) => void; onToggleInstall: (provider: ProviderId, targetId?: string) => void; /** Resolve… on a copy that needs attention: reads it again first. */ onResolveCopy?: (targetId: string) => void; refresh: () => Promise<void>; perform: (action: () => Promise<unknown>, message?: string) => Promise<void>; onSelect: (id: string) => void; onSetup: () => void; onCollection: (name: string) => void; /** Shows the library filtered to what was made from a source. */ onMadeFrom: (sourceId: string) => void;
  /** Opens the agent chat about this item. */ onAsk?: () => void;
  /** Instruction items: opens Config files on the chosen file with the snippet added as an unsaved edit. */ onAddToInstructions?: (append: InstructionAppend) => void;
  /** Shows the Machines section, for copies on other machines. */ onMachines?: () => void;
  /** Shows the Usage section; a skill's header says how often this machine's agents used it. */ onUsage?: () => void;
  /** The model-invocation switch in the rail's Installs section (Invocation.tsx). */ onInvocation?: (item: Item, model: boolean) => void;
  /** Duplicates: opens the consolidate dialog for this item's group, marks it as not a duplicate of the others, and names a copy briefly. */
  onConsolidate?: () => void; onNotDuplicates?: () => void; where?: (item: Item) => string;
  /** Stars, moves to another status, trashes or restores the item as one action on the library's undo stack (Ctrl+Z). */ onMeta: (patch: { favourite: boolean } | { status: Item['status'] } | { deleted: boolean }) => void;
  /** Set when something outside the page (the list's Test, quick search) asks for this item's tests. */ showTests?: { id: string; at: number };
  /** Set when quick search asks to score or tune this item. */ request?: { id: string; action: 'score' | 'tune'; at: number };
};
type View = 'content' | 'tests' | 'history';
const decode = (base64: string) => new TextDecoder().decode(Uint8Array.from(atob(base64), c => c.charCodeAt(0)));
const mainFile = (detail: ItemDetail) => detail.item.kind === 'agent' ? detail.item.agent?.filename ?? 'Agent file' : detail.item.kind === 'skill' ? 'SKILL.md' : detail.item.kind === 'mcp' ? 'Server definition' : detail.item.kind === 'source' ? 'Original material' : 'Content';

/** Copies plain text during a click. The window denies the async clipboard permission, so this uses a selected textarea. */
function copyText(text: string) {
  const area = document.createElement('textarea');
  area.value = text; area.setAttribute('readonly', ''); area.style.position = 'fixed'; area.style.opacity = '0';
  document.body.append(area); area.select();
  const copied = document.execCommand('copy');
  area.remove();
  if (!copied) throw new Error('Could not copy to the clipboard.');
}

/** The last `showTests` request a page acted on. */
let shownTests = 0;
/** The last `request` (score or tune from quick search) a page acted on. */
let handledRequest = 0;

/**
 * The item page (design 5): a small header with one primary action, the content itself as the main column (edited in
 * place), and a rail with status, installs, tests, history, provenance and organisation. Tests and History swap into the
 * main column; sources show their SourcePage there instead of the content.
 */
export function Detail({ jobs, detail, snapshot, providers, sameTitle, installations, onAction, onToggleInstall, onResolveCopy, refresh, perform, onSelect, onSetup, onCollection, onMadeFrom, onAsk, onAddToInstructions, onMachines, onUsage, onInvocation, onConsolidate, onNotDuplicates, where = i => i.title, onMeta, showTests, request }: Props) {
  const { item, revision } = detail;
  const [view, setView] = useState<View>('content');
  const [raw, setRaw] = useState(() => localStorage.getItem('kiln-detail-raw') === '1');
  const [more, setMore] = useState<{ x: number; y: number } | null>(null);
  const draft = useItemDraft(detail, perform, refresh), editing = draft.editing;
  const [filePreview, setFilePreview] = useState<{ name: string; text: string } | null>(null);
  const [zoom, setZoom] = useState<{ name: string; src: string } | null>(null);
  const [deployRevision, setDeployRevision] = useState<string | null>(null);
  const [addingFile, setAddingFile] = useState(false);
  const [addingTo, setAddingTo] = useState(false);
  const [sharing, setSharing] = useState(false);
  // Score and Tune: the score panel, the Tune dialog, the Tune run whose diff is open, and a line for the editor to jump to.
  const [scoreOpen, setScoreOpen] = useState(false), [tuning, setTuning] = useState(false), [review, setReview] = useState<string | null>(null), [gotoLine, setGotoLine] = useState<{ line: number; at: number }>();
  useEffect(() => { setFilePreview(null); setAddingFile(false); setView('content'); setScoreOpen(false); setTuning(false); setReview(null); }, [item.id]);
  // After the reset above, which runs when the page mounts; each request opens the tests once, not again when the item is reopened later.
  useEffect(() => { if (showTests?.id === item.id && showTests.at !== shownTests) { shownTests = showTests.at; setView('tests'); } }, [showTests, item.id]);
  const isSource = item.kind === 'source';
  // Legacy video captures from before sources existed are links tagged youtube; they get the source page too.
  const sourcePage = isSource || (item.kind === 'link' && item.tags.includes('youtube'));
  const installable = ['skill', 'agent', 'instruction'].includes(item.kind);
  // Save-only captures (a pasted note, a link, files) can still be analysed; doing so makes them a source.
  const analysable = isSource || (['prompt', 'link', 'file', 'image'].includes(item.kind) && !item.origin);
  const produces = entryTypeList(selectedEntryTypes(snapshot.settings));
  const analyse = () => void perform(async () => { await api('agent.start', { id: item.id, kind: 'distill' }); agentStarted('distill'); await refresh(); });
  const canScore = scoreable(item.kind) && !item.deletedAt, canTune = item.kind === 'skill' && !item.deletedAt;
  const scoring = jobs.some(j => j.itemId === item.id && j.kind === 'score' && activeRun(j));
  const latestScore = snapshot.scores?.[item.id];
  const score = () => { setView('content'); setScoreOpen(true); if (!scoring) void perform(async () => { await api('agent.start', { id: item.id, kind: 'score' }); agentStarted('score'); await refresh(); }); };
  const tune = () => { setView('content'); setTuning(true); };
  // A score's line link: open the editor and put the cursor on that line.
  const showLine = (line: number) => { startEdit(); setGotoLine({ line, at: Date.now() }); };
  useEffect(() => { if (request?.id === item.id && request.at !== handledRequest) { handledRequest = request.at; if (request.action === 'score' && canScore) score(); else if (request.action === 'tune' && canTune) tune(); } }, [request, item.id]);
  const recorded = detail.analyses.filter(a => !jobs.some(j => j.id === a.id));
  const scroll = useScrollMemory(`detail:${item.id}:${view}`, true);
  // Experiments belong to the tests view, notes and skill drafts to the content, so jump there when a run starts.
  const viewFor = (kind: AgentKind) => { setView(kind === 'trial' ? 'tests' : 'content'); if (kind === 'score') setScoreOpen(true); };
  // "Open result" on a finished run (toast or desktop notification) shows the same view.
  useEffect(() => { const jump = (event: Event) => { const kind = (event as CustomEvent<{ kind?: AgentKind }>).detail?.kind; if (kind) viewFor(kind); }; window.addEventListener('kiln:agent-started', jump); window.addEventListener(OPEN_RESULT_TAB_EVENT, jump); return () => { window.removeEventListener('kiln:agent-started', jump); window.removeEventListener(OPEN_RESULT_TAB_EVENT, jump); }; }, []);
  const currentApproved = detail.approvals.some(a => a.revision === item.revision && a.trust === 'local');
  // Share by link: the newest revision approved on this machine, never a draft. Without one, Share explains what to do.
  const shareRevision = currentApproved ? item.revision : [...detail.approvals].filter(a => a.trust === 'local' && !a.revokedAt).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.revision ?? null;
  const locations = providers.filter(p => (item.kind === 'agent' ? p.id === item.agent?.provider : p.id !== 'copilot') && personalTarget(snapshot.targets, providers, p.id));
  const copies = installations.filter(copy => copy.itemId === item.id);
  const drifted = copies.filter(copy => copy.state === 'drifted');
  const origin = item.origin ? snapshot.items.find(i => i.id === item.origin!.itemId) : undefined;
  const places = useMemo(() => trialPlaces(jobs), [jobs]);
  const events = useMemo(() => buildHistory(detail, snapshot, installations, places), [detail, snapshot, installations, places]);
  const primary = primaryAction({ detail, installations, locations: locations.length });
  const shelved = ['archived', 'rejected'].includes(item.status);

  const openItem = () => void perform(() => api('desktop.openItem', { id: item.id }));
  // CodeMirror loads on first use, so focus it once it is on screen (tried for about a second), unless one of the editor's fields
  // was picked meanwhile: what is typed there stays there.
  const focusEditor = (tries = 20) => {
    const active = document.activeElement;
    if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && active.closest('.item-editor')) return;
    const content = document.querySelector<HTMLElement>('.item-code .cm-content'); if (content) content.focus(); else if (tries > 0) setTimeout(() => focusEditor(tries - 1), 50);
  };
  const startEdit = () => { setView('content'); draft.start(); requestAnimationFrame(() => focusEditor()); };
  // The grid has its own run bar (and Run options… for the full dialog), so Test only opens it.
  const test = () => setView('tests');
  const toggleRaw = (value: boolean) => { setRaw(value); localStorage.setItem('kiln-detail-raw', value ? '1' : '0'); };

  const run: Record<PrimaryAction, { label: string; icon: ReactNode; onClick: () => void; title?: string }> = {
    restore: { label: 'Restore', icon: <RotateCcw size={15} />, onClick: () => onMeta({ deleted: false }) },
    'open-original': { label: 'Open original', icon: <ExternalLink size={15} />, onClick: openItem },
    analyze: { label: 'Analyze again', icon: <ScanSearch size={15} />, onClick: analyse, title: `Run the analysis again; new entries are added beside the earlier ones. Produces ${produces} (Settings → Distillation).` },
    resolve: { label: changedCopiesLabel(drifted.length), icon: <TriangleAlert size={15} />, onClick: () => drifted[0] && onToggleInstall(drifted[0].provider, drifted[0].targetId), title: 'A copy was edited outside Kiln. Compare it, then reinstall the approved version or remove it.' },
    test: { label: 'Test', icon: <FlaskConical size={15} />, onClick: test, title: 'Run this revision on a real task' },
    approve: { label: 'Approve', icon: <ShieldCheck size={15} />, onClick: () => onAction('approve'), title: snapshot.repository.ready ? 'Approve this revision and publish it to GitHub.' : 'Approve this revision on this machine.' },
    'approve-update-installs': { label: 'Approve & update installs', icon: <CircleArrowUp size={15} />, onClick: () => onAction('approve-update-installs'), title: 'Approve this revision, then update every copy Kiln installed. Copies edited outside Kiln are left alone.' },
    'update-installs': { label: updateInstallsLabel(outdatedCopies(item.id, installations).length), icon: <CircleArrowUp size={15} />, onClick: () => onAction('update-installs'), title: 'Install the approved revision over copies Kiln installed earlier. Copies edited outside Kiln are left alone.' },
    'approve-install': { label: 'Approve & install', icon: <Download size={15} />, onClick: () => onAction('approve-install'), title: 'Approve this revision, then install it in every configured location.' },
    install: { label: 'Install', icon: <Download size={15} />, onClick: () => onAction('approve-install'), title: 'Install the approved revision in every configured location.' },
    'open-link': { label: 'Open link', icon: <ExternalLink size={15} />, onClick: openItem },
    'open-file': { label: 'Open file', icon: <ExternalLink size={15} />, onClick: openItem },
    copy: { label: 'Copy', icon: <Copy size={15} />, onClick: () => onAction('copy'), title: variablesIn(revision.content).length ? 'Fill in its variables, then copy' : undefined },
  };
  const main = run[primary];

  const statusEntries = (statuses: Item['status'][]): MenuEntry[] => statuses.filter(status => status !== item.status).map(status => ({ label: `Move to ${statusLabel[status]}`, hint: statusHelp[status], onSelect: () => onMeta({ status }) }));
  // The ⋯ menu holds only what the page doesn't already show: Edit, Approve, Install into…, tests and history live in the
  // document bar and the rail, and the source page has its own Analyze, Ask and Edit.
  const trash: MenuEntry = { label: 'Move to trash', icon: <Trash2 />, danger: true, hint: 'Restore it any time from Trash, or press Ctrl+Z. Installed copies stay in place.', onSelect: () => onMeta({ deleted: true }) };
  const copyId: MenuEntry = { label: 'Copy item ID', icon: <Hash />, hint: 'For support or scripts', onSelect: () => void perform(async () => copyText(item.id), 'Item ID copied') };
  const opens = ['open-original', 'open-link', 'open-file'].includes(primary);
  const openStored: MenuEntry[] = opens ? [] : [{ label: 'Open stored file or link', icon: <ExternalLink />, onSelect: openItem }];
  const addFile: MenuEntry = { label: 'Add a file…', icon: <Paperclip />, hint: item.kind === 'agent' ? 'Bundle a file from disk; it is saved as a new revision' : 'Start a text file in your draft, or bundle one from disk', onSelect: () => { setView('content'); setAddingFile(true); } };
  const entries: MenuEntry[] = item.deletedAt ? [
    copyId, 'separator',
    { label: 'Delete permanently…', icon: <Trash2 />, danger: true, onSelect: () => onAction('purge') },
  ] : sourcePage ? [
    ...openStored, addFile, copyId, 'separator',
    ...statusEntries(['captured', 'archived']), trash,
  ] : [
    ...(primary !== 'copy' ? [{ label: 'Copy', icon: <Copy />, onSelect: () => onAction('copy') }] : []),
    ...(['skill', 'agent'].includes(item.kind) && locations.length > 0 && !['approve-install', 'install'].includes(primary) ? [{ label: currentApproved ? 'Install in every location' : 'Approve & install', icon: <Download />, hint: 'Install the approved revision in every configured location.', onSelect: () => onAction('approve-install') }] : []),
    ...(installable || item.kind === 'mcp' ? [] : [{ label: 'Create skill', icon: <Sparkles />, onSelect: () => onAction('derive') }]),
    ...(canScore ? [{ label: latestScore ? 'Score again' : 'Score', icon: <Gauge />, disabled: scoring, hint: 'Rate this revision against the writing-for-agents guidance and list what would improve it. Read-only.', onSelect: score }] : []),
    ...(canTune ? [{ label: 'Tune…', icon: <WandSparkles />, hint: 'Run tune-skill on a copy: measure past runs, rewrite, mechanize and field-test. You review the diff before it becomes a draft.', onSelect: tune }] : []),
    ...(analysable ? [{ label: 'Analyze as a source', icon: <ScanSearch />, hint: `Ask your agent to distill it into ${produces} (Settings → Distillation). It becomes a source that links to them.`, onSelect: analyse }] : []),
    ...(onAsk ? [{ label: 'Ask the agent about it', icon: <MessageSquare />, onSelect: onAsk }] : []),
    ...openStored, addFile, copyId, 'separator',
    ...statusEntries(['captured', 'testing', 'rejected', 'archived']), trash,
  ];
  const sourceAction = (name: string, trial?: Trial) => {
    if (name === 'analyze') analyse(); else if (name === 'edit') startEdit(); else if (name === 'ask') onAsk?.(); else if (name === 'open') openItem(); else if (name === 'history') setView('history'); else onAction(name, trial);
  };

  const status = item.deletedAt ? 'deleted' : shelved ? item.status : currentApproved ? approvalStatus(item, snapshot) : item.status === 'testing' ? 'testing' : 'draft';
  // The source page has its own Analyze button beside Ask and the transcript, so the header doesn't repeat it.
  const showPrimary = !(sourcePage && primary === 'analyze');
  const collection = item.collection.replaceAll('/', ' / ');

  return <article className="detail-pane item-page" aria-label="Selected item">
    <header className="item-head detail-heading">
      <div className="item-head-text">
        <div className="eyebrow"><KindIcon kind={item.kind} size={14} />{item.kind}<span className="dot">·</span>{item.collection ? <button type="button" className="item-crumb" title="Open this collection" onClick={() => onCollection(item.collection)}><Folder size={13} />{collection}</button> : <span title="Not in any collection"><Folder size={13} />Unfiled</span>}</div>
        {/* A captured source has no lifecycle to show; only archived or deleted ones get a badge. */}
        <div className="item-title-row"><h1>{item.title}</h1>{!(isSource && status === 'draft') && <span className="item-state"><Badge status={status} /></span>}{latestScore && <ScoreBadge score={latestScore} item={item} onClick={() => { setView('content'); setScoreOpen(open => !open); }} />}</div>
        {item.description && <p className="item-lede">{item.description}</p>}
        <div className="detail-meta">{origin && <button type="button" className="source-chip" onClick={() => onSelect(origin.id)} title={origin.kind === 'source' ? 'Open the source this was made from' : 'Open the item this was derived from'}><FileInput size={12} />From “{origin.title}”</button>}<span>Updated {date(item.updatedAt)}</span>{item.kind === 'skill' && onUsage && <ItemUsageLine itemId={item.id} onOpen={onUsage} />}</div>
      </div>
      <div className="detail-actions">
        <button className={`icon-button ${item.favourite ? 'favourited' : ''}`} aria-label={item.favourite ? 'Remove favourite' : 'Add favourite'} title={item.favourite ? 'In favourites' : 'Add to favourites'} onClick={() => onMeta({ favourite: !item.favourite })}><Star size={18} fill={item.favourite ? 'currentColor' : 'none'} /></button>
        {item.kind === 'skill' && !item.deletedAt && <button className="button" onClick={() => setSharing(true)} title={shareRevision ? 'Share the approved revision with a private link. No Kiln account needed to open it.' : 'Approve this skill first to share it with a private link.'}><Share2 size={15} />Share</button>}
        {showPrimary && <button className="button primary" onClick={main.onClick} title={main.title}>{main.icon}{main.label}</button>}
        <button className="button item-more" aria-label="More" title="More actions" aria-haspopup="menu" aria-expanded={Boolean(more)} onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); setMore({ x: rect.right - 250, y: rect.bottom + 4 }); }}><MoreHorizontal size={16} /></button>
        {more && <ContextMenu x={more.x} y={more.y} onClose={() => setMore(null)} entries={entries} />}
        {sharing && <ShareDialog itemId={item.id} revision={shareRevision ?? item.revision} newerDraft={Boolean(shareRevision && shareRevision !== item.revision)} onClose={() => setSharing(false)} onMachines={onMachines ? () => { setSharing(false); onMachines(); } : undefined} />}
      </div>
    </header>
    <div className="item-body">
      <div className="item-cols">
        <div className="item-main" {...scroll}>
          {view === 'tests' ? <div className="item-subview">
            <div className="item-subbar"><button className="text-button" onClick={() => setView('content')}><ArrowLeft size={14} />Content</button><h2>Tests</h2><span className="muted small">{experimentsOf(detail.trials).length} experiment{experimentsOf(detail.trials).length === 1 ? '' : 's'} · results stay with the exact revision</span></div>
            <ExperimentsGrid detail={detail} snapshot={snapshot} providers={providers} jobs={jobs} perform={perform} refresh={refresh} onAction={onAction} />
          </div>
          : view === 'history' ? <><AgentStatus itemId={item.id} jobs={jobs} onOpen={viewFor} /><History places={places} detail={detail} snapshot={snapshot} installations={installations} perform={perform} refresh={refresh} onAction={onAction} onToggleInstall={onToggleInstall} onInstallRevision={installable ? setDeployRevision : undefined} onBack={() => setView('content')} /></>
          : sourcePage && !editing ? <div className="item-content">
            <AgentStatus itemId={item.id} jobs={jobs} onOpen={viewFor} />
            <SourcePage detail={detail} snapshot={snapshot} providers={providers} jobs={jobs} perform={perform} refresh={refresh} onSelect={onSelect} onMadeFrom={onMadeFrom} onCollection={onCollection} onAction={sourceAction} />
            {/* The transcript has its own toggle at the top, so its file is listed without a second preview. */}
            <BundledFiles detail={detail} draft={draft} perform={perform} refresh={refresh} preview={filePreview} onPreview={setFilePreview} adding={addingFile} onAdding={setAddingFile} noPreview={['transcript.md', 'session.jsonl']} />
          </div>
          : <div className="item-content">
            <AgentStatus itemId={item.id} jobs={jobs} onOpen={viewFor} />
            {scoreOpen && canScore && <ScorePanel detail={detail} jobs={jobs} onScore={score} onLine={showLine} onClose={() => setScoreOpen(false)} />}
            <AgentPanel itemId={item.id} jobs={jobs} kinds={['capture', 'derive', 'distill', 'distill-repo', 'score', 'tune']} onOpen={onSelect} onOpenCollection={onCollection} collections={snapshot.collections} onReviewTune={setReview} />
            {recorded.map(a => <AnalysisRecord key={a.id} analysis={a} />)}
            {/* While editing, the editor lists the draft's own problems live instead. */}
            {!isSource && !editing && detail.validation.length > 0 && <div className="notice warning"><b>Needs attention before approval</b>{detail.validation.map(v => <p key={v}>{v}</p>)}</div>}
            {!item.deletedAt && <Duplicates detail={detail} snapshot={snapshot} where={where} onSelect={onSelect} onConsolidate={onConsolidate} onNotDuplicates={onNotDuplicates} />}
            {item.deletedAt && item.mergedInto && <MergedNote item={item} snapshot={snapshot} onSelect={onSelect} />}
            {editing ? <ItemEditor detail={detail} draft={draft} collections={snapshot.collections} name={mainFile(detail)} goto={gotoLine} />
            : <Document detail={detail} raw={raw} onRaw={toggleRaw} onEdit={item.deletedAt ? undefined : startEdit} onZoom={setZoom}
              extra={item.kind === 'instruction' && !item.deletedAt && onAddToInstructions ? <button type="button" className="text-button" title="Open an instruction file in Config files with this text added. Nothing is saved until you save it there." onClick={() => setAddingTo(true)}><FilePlus2 size={13} />{addToLabel(revision.content)}</button> : undefined} />}
            <BundledFiles detail={detail} draft={draft} perform={perform} refresh={refresh} preview={filePreview} onPreview={setFilePreview} adding={addingFile} onAdding={setAddingFile} />
          </div>}
        </div>
        <ItemRail places={places} detail={detail} snapshot={snapshot} providers={providers} installations={installations} events={events} sameTitle={sameTitle} editing={editing} perform={perform} refresh={refresh} onAction={onAction} onToggleInstall={onToggleInstall} onResolveCopy={onResolveCopy} onSetup={onSetup} onMachines={onMachines} onInvocation={onInvocation} onOpenTests={() => setView('tests')} onOpenHistory={() => setView('history')} approveInHeader={showPrimary && primary === 'approve'} sourceInHeader={['open-original', 'open-link'].includes(primary)} />
      </div>
    </div>
    {addingTo && onAddToInstructions && <AddToInstructions content={revision.content} onClose={() => setAddingTo(false)} onChoose={append => { setAddingTo(false); onAddToInstructions(append); }} />}
    {tuning && <TuneDialog item={item} providers={providers} defaultProvider={snapshot.settings.agentProvider} onClose={() => setTuning(false)} />}
    {review && <TuneReview jobId={review} onClose={() => setReview(null)} onAccepted={() => { window.dispatchEvent(new Event('kiln:agent-refresh')); void perform(refresh, 'Tune changes saved as a new draft revision'); }} />}
    {zoom && <Lightbox src={zoom.src} name={zoom.name} onClose={() => setZoom(null)} />}
    {deployRevision && <DeployDialog detail={detail} snapshot={snapshot} revision={deployRevision} onClose={() => setDeployRevision(null)} onDone={() => { setDeployRevision(null); void perform(refresh, 'Installed. Start a new agent session to use it.'); }} />}
  </article>;
}

const matchWords = { identical: 'same text and files', 'same-text': 'same text, other files', similar: 'similar text' } as const;
/** Other copies of this item in the library, each a link, with Consolidate… (the dialog) and Not duplicates (stop flagging them). */
function Duplicates({ detail, snapshot, where, onSelect, onConsolidate, onNotDuplicates }: { detail: ItemDetail; snapshot: Snapshot; where: (item: Item) => string; onSelect: (id: string) => void; onConsolidate?: () => void; onNotDuplicates?: () => void }) {
  const { item, duplicates } = detail;
  if (!duplicates.length) return null;
  const group = snapshot.duplicates.find(g => g.ids.includes(item.id)), n = duplicates.length;
  return <div className="dup-notice" role="note" aria-label="Duplicates">
    <Files size={16} aria-hidden="true" />
    <span><b>{n} other {n === 1 ? 'copy' : 'copies'} of this {item.kind}</b>{group && <span className="muted"> · {matchWords[group.match]}</span>}</span>
    <span className="dup-copies">{duplicates.map(d => <button key={d.id} type="button" className="text-button" title={`Open “${d.title}”`} onClick={() => onSelect(d.id)}>{where(d)} <ArrowRight size={12} /></button>)}</span>
    <span className="dup-actions">
      {onNotDuplicates && <button type="button" className="text-button" title="They are different items. Stop flagging them, on every machine." onClick={onNotDuplicates}>Not duplicates</button>}
      {onConsolidate && <button type="button" className="button" title="Compare the copies, keep one and move the others to Trash" onClick={onConsolidate}><Merge size={14} />Consolidate…</button>}
    </span>
  </div>;
}
/** On a copy in Trash that was consolidated: where it went. Restore (the header's action) brings it back as its own item. */
function MergedNote({ item, snapshot, onSelect }: { item: Item; snapshot: Snapshot; onSelect: (id: string) => void }) {
  const target = snapshot.items.find(i => i.id === item.mergedInto && !i.deletedAt);
  return <div className="dup-notice merged-notice" role="note"><Merge size={16} aria-hidden="true" />
    <span>Merged into {target ? <button type="button" className="text-button" onClick={() => onSelect(target.id)}>“{target.title}” <ArrowRight size={12} /></button> : 'an item that is no longer in the library'}{item.deletedAt ? ` on ${date(item.deletedAt)}` : ''}. Restore it to have it back as its own item.</span>
  </div>;
}

/** Who may invoke a skill, in words instead of the front-matter keys (read as Claude Code reads booleans: yes, on, 1 count). */
function plainProperty(key: string, value: string): [string, string] | null {
  const on = /^(true|yes|on|1)$/i.test(value.replace(/^(['"])(.*)\1$/, '$2').trim());
  if (key === 'disable-model-invocation') return ['Model can invoke', on ? 'no (you only)' : 'yes'];
  if (key === 'user-invocable') return ['You can invoke', on || !/^(false|no|off|0)$/i.test(value.replace(/^(['"])(.*)\1$/, '$2').trim()) ? 'yes' : 'no (model only)'];
  return null;
}
/** The content as a document: front-matter as a property table, the body formatted (or raw), images inline. Clicking the text edits it. */
function Document({ detail, raw, onRaw, onEdit, onZoom, extra }: { detail: ItemDetail; raw: boolean; onRaw: (raw: boolean) => void; onEdit?: () => void; onZoom: (image: { name: string; src: string }) => void; /** Another action for the document bar, beside Edit. */ extra?: ReactNode }) {
  const { item, revision } = detail;
  const { properties, body } = splitFrontMatter(revision.content);
  const variables = variablesIn(revision.content);
  const images = Object.entries(revision.files).filter(([name]) => imageFile(name));
  // Codex agents are TOML; only Markdown is rendered.
  const markdown = !(item.kind === 'agent' && !/\.md$/i.test(item.agent?.filename ?? ''));
  const formatted = markdown && !raw;
  const click = (event: MouseEvent) => {
    if (!onEdit || (event.target as HTMLElement).closest('a, button, input, select, summary, img') || window.getSelection()?.toString()) return;
    onEdit();
  };
  return <section className={`item-doc ${onEdit ? 'editable' : ''}`} aria-label={mainFile(detail)} onClick={click}>
    <div className="item-doc-bar">
      <span className="item-doc-name">{mainFile(detail)}</span>
      {markdown && <span className="item-seg" role="group" aria-label="Show as"><button type="button" aria-pressed={formatted} className={formatted ? 'on' : ''} onClick={() => onRaw(false)}>Formatted</button><button type="button" aria-pressed={!formatted} className={formatted ? '' : 'on'} onClick={() => onRaw(true)}>Raw</button></span>}
      {extra}
      {onEdit && <button type="button" className="text-button" aria-label="Edit text" onClick={onEdit}><Pencil size={13} />Edit</button>}
    </div>
    {formatted && (properties.length > 0 || variables.length > 0) && <table className="item-props"><tbody>
      {properties.map(([key, value]) => { const plain = plainProperty(key, value); return <tr key={key} title={plain ? `${key}: ${value}` : undefined}><th className={plain ? 'plain' : undefined}>{plain?.[0] ?? key}</th><td>{plain ? plain[1] : key === 'allowed-tools' || key === 'tools' ? value.split(',').filter(Boolean).map(tool => <code key={tool}>{tool.trim()}</code>) : value}</td></tr>; })}
      {variables.length > 0 && <tr><th>variables</th><td>{variables.map(v => <span key={v} className="variable-token" title="Filled in when you copy or test it">{v}</span>)}</td></tr>}
    </tbody></table>}
    {images.length > 0 && <div className="asset-gallery">{images.map(([name, content]) => <button key={name} type="button" className="asset-button" title={`Enlarge ${name}`} onClick={() => onZoom({ name, src: imageSource(name, content) })}><img className="asset-preview" alt={name} src={imageSource(name, content)} /><span><ZoomIn size={13} />{name}</span></button>)}</div>}
    {formatted ? item.kind === 'mcp' ? <McpDefinition content={revision.content} title={item.title} description={item.description} /> : <div className="item-doc-body"><Markdown variables>{body}</Markdown></div> : <pre className="item-raw">{revision.content}</pre>}
    {onEdit && <span className="item-edit-hint" aria-hidden="true"><Pencil size={12} />Click to edit</span>}
  </section>;
}

/**
 * Bundled files and attachments, listed once: preview, open, remove, and add one. Text files are edited here into the
 * item's draft, and new text files added by relative path, all saved with the draft's next revision; binary files, and
 * text over 512 KB or not UTF-8, are kept exactly as they are. Removing a file or choosing one from disk saves a new
 * revision at once, so it waits until the draft is saved or discarded. Images are enlarged from the gallery above, so
 * they aren't repeated here. Hidden when there are none, until "Add a file…" asks for the form or a skill is edited.
 */
function BundledFiles({ detail, draft, perform, refresh, preview, onPreview, adding, onAdding, noPreview = [] }: { detail: ItemDetail; draft: ItemDraftState; perform: (action: () => Promise<unknown>, message?: string) => Promise<void>; refresh: () => Promise<void>; preview: { name: string; text: string } | null; onPreview: (file: { name: string; text: string } | null) => void; adding: boolean; onAdding: (adding: boolean) => void; /** Files shown elsewhere (a transcript) or not worth reading here. */ noPreview?: string[] }) {
  const { item, revision } = detail;
  const [path, setPath] = useState(''), [problem, setProblem] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => { if (adding) form.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, [adding]);
  const { editing, names } = draft, live = !item.deletedAt, textFiles = live && item.kind !== 'agent';
  if (!names.length && !adding && !(editing && item.kind === 'skill')) return null;
  const wait = 'Save or discard your draft first: this saves a new revision right away.';
  const open = (name: string) => void perform(() => api('desktop.openAttachment', { id: item.id, relative: name }));
  const remove = (name: string) => void perform(async () => { await api('desktop.removeAttachment', { id: item.id, expect: item.revision, relative: name }); await refresh(); }, 'Attachment removed in a new draft revision');
  const close = () => { onAdding(false); setPath(''); setProblem(null); };
  const addText = () => { const why = draft.addFile(path.trim()); setProblem(why); if (!why) { close(); onPreview(null); } };
  const choose = () => { const relative = path.trim(); if (!relative) { setProblem('Enter a relative path, for example references/notes.md.'); return; } void perform(async () => { await api('desktop.addAttachment', { id: item.id, expect: item.revision, relative }); await refresh(); close(); }); };
  const row = (name: string) => {
    const added = !Object.hasOwn(revision.files, name), edited = !added && Object.hasOwn(draft.files, name);
    const editable = textFiles && (added || draft.texts[name] !== null), opened = editing && draft.open === name;
    const previewing = !editing && preview?.name === name;
    const size = Object.hasOwn(draft.files, name) ? new TextEncoder().encode(draft.files[name]).length : Math.round(revision.files[name].length * .75);
    return <div key={name} className={`bundled-entry ${opened ? 'open' : ''}`}>
      <div className="bundled-file">
        <span className="bundled-name"><span>{name}{added ? <small className="draft-mark">new</small> : edited ? <small className="draft-mark">edited</small> : null}</span><small>{size.toLocaleString()} bytes{!added && textFiles && draft.texts[name] === null ? <span title={`Binary, not UTF-8 text, or larger than ${EDITABLE_TEXT_LIMIT / 1024} KB`}> · kept as it is</span> : null}</small></span>
        <span className="wrap-actions">
          {editable && <button className="text-button" aria-pressed={opened} aria-label={`${opened ? 'Close' : 'Edit'} ${name}`} onClick={() => opened ? draft.setOpen(null) : draft.start(name)}>{opened ? <X size={13} /> : <Pencil size={13} />}{opened ? 'Close' : 'Edit'}</button>}
          {!editing && isTextFile(name) && !noPreview.includes(name) && <button className="text-button" aria-expanded={previewing} onClick={() => onPreview(previewing ? null : { name, text: decode(revision.files[name]) })}>{previewing ? 'Hide preview' : 'Preview'}</button>}
          {!added && <button className="text-button" onClick={() => open(name)}><ExternalLink size={13} />Open</button>}
          {added ? <button className="text-button danger-text" title="Only in your draft; nothing was saved yet" onClick={() => draft.dropFile(name)}>Remove</button>
            : live && <button className="text-button danger-text" disabled={editing} title={editing ? wait : undefined} onClick={() => remove(name)}>Remove</button>}
        </span>
      </div>
      {previewing && <pre className="prompt-preview" aria-label={`Preview of ${name}`}>{preview.text}</pre>}
      {opened && <div className="code-file-editor">
        {edited && <div className="code-file-head"><span className="muted small">Edited in your draft</span><button type="button" className="text-button" onClick={() => draft.dropFile(name)}><RotateCcw size={12} />Undo changes to this file</button></div>}
        <CodeEditor key={name} value={draft.files[name] ?? draft.texts[name] ?? ''} onChange={text => draft.editFile(name, text)} language={languageFor(name)} ariaLabel={`${name} content`} onSave={draft.save} autoFocus={added} />
      </div>}
    </div>;
  };
  return <section className="content-section item-files" aria-label="Files"><div className="section-heading"><h3>Files <small className="muted">{names.length || ''}</small></h3>{live && !adding && <button type="button" className="text-button" onClick={() => onAdding(true)}><Plus size={13} />Add a file</button>}</div>
    {names.length > 0 ? <div className="file-preview-list">{names.map(row)}</div> : <p className="muted small">No bundled files. Add references, scripts or templates the skill points to.</p>}
    {live && adding && <form ref={form} onSubmit={event => { event.preventDefault(); if (textFiles) addText(); else choose(); }}>
      <Field label="Add a file" hint={textFiles ? 'Its relative path. A new text file starts empty and is saved with your draft; Choose file… bundles one from disk in a new revision. Scripts stay inert until separately reviewed and run.' : 'Its relative path, then pick the file. It is saved in a new draft revision.'}>
        <div className="input-button"><input aria-label="Relative path" value={path} required autoFocus placeholder="references/notes.md or scripts/check.py" onChange={event => { setPath(event.target.value); setProblem(null); }} />
          {textFiles && <button className="button" type="submit">New text file</button>}
          <button className="button" type={textFiles ? 'button' : 'submit'} disabled={editing} title={editing ? wait : 'Pick a file on this computer'} onClick={textFiles ? choose : undefined}>Choose file…</button>
          <button className="button" type="button" onClick={close}>Cancel</button></div>
      </Field>
      {problem && <p className="error-box" role="alert">{problem}</p>}
    </form>}
  </section>;
}
