import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref, type RefObject, type UIEvent } from 'react';
import { ChevronDown, ChevronRight, Copy, Download, Files, FlaskConical, Star, Tags, X } from 'lucide-react';
import type { Approval, Installation, Item, ScoreSummary, SkillListing, Snapshot, Trial, Usage } from '../../../packages/protocol/schema';
import { ContextMenu, KindIcon, type MenuEntry } from './components';
import { date } from './api';
import type { ApprovalStatus } from './approval-status';
import { InstalledCell, StatusCell, TestCell, type Location } from './Library';
import { LibraryHead, useColumnLayout } from './LibraryHead';
import { gridTracks, visibleColumns, type ColumnKey } from './library-columns';
import { installable } from './library-filters';
import { site, type GroupKey, type Sort, type SortKey } from './library-sort';
import { SwipeToArchive } from './Swipe';
import { DraftMark } from './item-editing';
import { InvocationToggle } from './Invocation';
import { ScoreBadge } from './Score';
import { useListKeys } from './keyboard';
import type { SyncRow } from '../../../packages/cloud/sync';
import type { GuideState } from '../../../packages/cloud/guided-contract';
import { SkillBadges, useLibraryOverview } from './LibraryCloud';
import type { useItemDrag } from './ItemDrag';

type Row = { item: Item; publication: ApprovalStatus; trial?: Trial; /** Where `trial` ran, from this machine's job records. */ place?: string; from?: { label: string; full: string }; made?: number; /** Other copies of it in the library (a duplicate group). */ copies?: number; /** In Trash after a consolidation: the title of the item it was merged into ('' when that is gone too). */ mergedInto?: string };
type Props = {
  groups: { key: string; label: string; items: Item[] }[]; group: GroupKey; scope: string; usage: Usage; collectionShown: boolean;
  row: (item: Item) => Row; locations: Location[]; installations: Installation[]; approvals: Approval[];
  /** Per skill: whether a model may invoke it (the Invoked by column), and its switch. */
  invocation: Snapshot['invocation']; onInvocation: (item: Item, model: boolean) => void;
  /** Per item: its latest score (the Score column). */ scores?: Snapshot['scores'];
  /** The order shown; null while a search orders by relevance, so no column heading shows as sorted. */
  selected: string; picked: string[]; sort: Sort; onSort: (key: SortKey) => void;
  onClick: (event: MouseEvent, item: Item) => void; onMenu: (event: MouseEvent, item: Item) => void;
  /** Keyboard (keyboard.ts): move the open row, pick a range from it, open, pick everything, and the menu's single-key shortcuts. */
  onFocusRow: (id: string) => void; onPick: (ids: string[], anchor: string) => void; onOpen: (id: string) => void; onSelectAll: () => void;
  shortcut: (event: globalThis.KeyboardEvent, id: string) => (() => void) | null;
  canSwipe: (item: Item) => boolean; onArchive: (item: Item) => void;
  /** Dragging rows onto sidebar collections (ItemDrag.tsx). */
  drag: ReturnType<typeof useItemDrag>;
  onCopy: (item: Item) => void; onTest: (item: Item) => void; installEntries: (item: Item) => MenuEntry[];
  scroll: { ref: Ref<HTMLDivElement>; onScroll: (event: UIEvent<HTMLDivElement>) => void };
  empty: ReactNode; hint: string;
};

/**
 * The library as a table, one line per item. Click opens an item; Ctrl-click and Shift-click pick rows; the keys of keyboard.ts
 * move, extend, open and jump by title. Hovering a row shows Copy, Test and Install; swiping it sideways archives it, and
 * dragging it up or down (or by its icon) carries it to a collection in the sidebar. Columns can be dragged into another order and
 * resized from their edges (LibraryHead.tsx); the Title cell holds only the title, with the description as the row's tooltip.
 */
export function LibraryTable(props: Props) {
  const { groups, group, collectionShown, row, locations, installations, approvals, invocation, scores = {}, selected, picked, sort, onSort, onFocusRow, onPick, onOpen, onSelectAll, shortcut, canSwipe, installEntries, scroll, empty, hint } = props;
  const { guide, rows } = useLibraryOverview();
  const [folded, setFolded] = useState<string[]>([]);
  useEffect(() => setFolded([]), [props.scope, group]);
  const [install, setInstall] = useState<{ x: number; y: number; item: Item } | null>(null);
  const [layout, setLayout] = useColumnLayout();
  // Invoked by gives way while no skill is listed, as Collection does inside a collection: it would be dashes only.
  // Score likewise gives way while nothing listed has been scored.
  const gone: ColumnKey[] = [...(groups.some(g => g.items.some(i => i.kind === 'skill')) ? [] : ['model' as const]), ...(groups.some(g => g.items.some(i => scores[i.id])) ? [] : ['score' as const])];
  const columns = visibleColumns(layout.order, collectionShown, [...(layout.hidden ?? []), ...gone]), tracks = gridTracks(columns, layout.widths);
  // The same array while the same columns show, so unchanged rows skip their render.
  const columnKey = columns.join(','), shown = useMemo(() => columns, [columnKey]);
  const many = picked.length > 1;
  // Rows in the order shown, skipping folded groups: what the arrows walk through.
  const visible = groups.flatMap(g => group !== 'none' && folded.includes(g.key) ? [] : g.items);
  const focusable = visible.some(i => i.id === selected) ? selected : visible[0]?.id;
  const pickedItems = many ? groups.flatMap(g => g.items).filter(i => picked.includes(i.id)) : [];
  // Rows render only when what they show changes; their handlers reach the latest props through here.
  const context = useRef<RowContext>({ props, pickedItems, setInstall }); context.current = { props, pickedItems, setInstall };
  const listKeys = useListKeys();
  // Picking a second row (Ctrl-click, Shift-click) or dropping back to one swaps the rows' swipe wrapper, which remounts them and
  // drops focus; put it back on the row that had it so the keys still reach the list.
  const lastFocus = useRef<string | null>(null);
  useLayoutEffect(() => { const id = lastFocus.current; if (id && document.activeElement === document.body) document.querySelector<HTMLElement>(`.item-card[data-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true }); }, [many]);
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!install && listKeys(event, { rows: visible, selected, picked: picked.length, focus: onFocusRow, pick: onPick, open: onOpen, selectAll: onSelectAll, shortcut })) return;
    // Ctrl+A from anywhere else in the list, a group heading say.
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'a') { event.preventDefault(); onSelectAll(); }
  };
  return <div className="lib-table" role="table" aria-label="Library items" aria-rowcount={visible.length} style={{ '--lib-cols': tracks.full, '--lib-cols-mid': tracks.mid, '--lib-cols-narrow': tracks.narrow } as CSSProperties}>
    <LibraryHead layout={layout} shown={shown} gone={gone} collectionShown={collectionShown} sort={sort} onSort={onSort} onLayout={setLayout} />
    {group !== 'none' && groups.length > 0 && <div className="lib-group-tools" role="group" aria-label="Group controls"><span>{groups.length} {groups.length === 1 ? 'group' : 'groups'} · {visible.length} of {groups.reduce((n, g) => n + g.items.length, 0)} items shown</span><button type="button" disabled={!groups.some(g => folded.includes(g.key))} onClick={() => setFolded([])}>Expand all</button><button type="button" disabled={groups.every(g => folded.includes(g.key))} onClick={() => setFolded(groups.map(g => g.key))}>Collapse all</button></div>}
    <div className="item-list" ref={scroll.ref} onScroll={scroll.onScroll} onKeyDown={keyDown} onFocus={event => { const id = (event.target as HTMLElement).dataset.id; if (id) lastFocus.current = id; }}>
      {groups.map(g => { const shut = group !== 'none' && folded.includes(g.key); return <Fragment key={g.key || 'all'}>
        {group !== 'none' && <button type="button" className="lib-group" aria-expanded={!shut} onClick={() => setFolded(current => shut ? current.filter(k => k !== g.key) : [...current, g.key])}>
          {shut ? <ChevronRight size={14} /> : <ChevronDown size={14} />}<span className="ellipsis">{g.label}</span><span className="lib-group-count">{g.items.length}</span>
          {shut && <span className="faint ellipsis lib-group-hint">{g.items.slice(0, 3).map(i => i.title).join(', ')}{g.items.length > 3 ? '…' : ''}</span>}
        </button>}
        {!shut && g.items.map(item => <LibraryRow key={item.id} {...row(item)} guide={item.kind === 'skill' && !item.deletedAt ? guide : null} sync={guide && item.kind === 'skill' ? rows.get(item.id) : undefined} columns={shown} selected={selected === item.id} picked={many && picked.includes(item.id)} focusable={item.id === focusable} menuOpen={install?.item.id === item.id} swipes={!many && canSwipe(item)}
          locations={locations} installations={installations} approvals={approvals} listing={invocation[item.id]} score={scores[item.id]} usage={props.usage[item.id]} usageSort={sort?.key} context={context} />)}
      </Fragment>; })}
      {!visible.length && !groups.some(g => g.items.length) && empty}
      {visible.length > 0 && <p className="muted small lib-hint">{hint}</p>}
    </div>
    {install && <ContextMenu x={install.x} y={install.y} entries={installEntries(install.item)} onClose={() => setInstall(null)} />}
  </div>;
}

type RowContext = { props: Props; pickedItems: Item[]; setInstall: (menu: { x: number; y: number; item: Item }) => void };
type RowProps = Row & {
  guide: GuideState | null; sync?: SyncRow;
  usage?: Usage[string]; usageSort?: SortKey;
  columns: ColumnKey[]; selected: boolean; picked: boolean; focusable: boolean; menuOpen: boolean; swipes: boolean;
  locations: Location[]; installations: Installation[]; approvals: Approval[]; listing?: SkillListing; score?: ScoreSummary;
  context: RefObject<RowContext>;
};
type DragHandlers = ReturnType<Props['drag']['source']>;
/** Sets a cell's tooltip when the pointer first reaches it, so the list doesn't format dates nobody hovers. */
const tooltip = (text: () => string) => (event: MouseEvent<HTMLElement>) => { event.currentTarget.title = text(); };
/**
 * One library row, memoised: it renders again only when its item or something it shows changes, not on every keystroke or
 * poll. Its handlers ask `context` for the table's latest props when they run, so a row that skipped a render never acts on
 * an old selection.
 */
const LibraryRow = memo(function LibraryRow({ item, guide, sync, publication, trial, place, from, made, copies, mergedInto, columns, selected, picked, focusable, menuOpen, swipes, locations, installations, approvals, listing, score, usage, usageSort, context }: RowProps) {
  const latest = () => context.current!;
  // The description is left out of the row to save space; it stays discoverable as the row's tooltip.
  const about = item.description || (item.kind === 'link' ? site(item) : item.tags.slice(0, 3).map(t => `#${t}`).join('  '));
  const usageLabel = usageSort === 'used' ? `${usage?.used ?? 0} ${(usage?.used ?? 0) === 1 ? 'use' : 'uses'}` : usageSort === 'copied' ? `${usage?.copied ?? 0} copies` : usageSort === 'lastUsed' ? usage?.lastUsed ? date(usage.lastUsed) : 'Never used' : '';
  /** ItemDrag.tsx's handler, asked for when the event happens so a drag takes the current selection. */
  const drag = <K extends Exclude<keyof DragHandlers, 'draggable'>>(name: K) => (event: Parameters<DragHandlers[K]>[0]) => (latest().props.drag.source(item, swipes, latest().pickedItems)[name] as (event: unknown) => void)(event);
  const cells: Record<ColumnKey, ReactNode> = {
    title: <><span className="lib-title"><span className={`item-kind ${item.kind}`} title={`${item.kind} · drag onto a collection to move it`}><KindIcon kind={item.kind} size={14} /></span><span className="item-title">{item.title}</span>{item.favourite && <Star size={12} className="lib-star" fill="currentColor" aria-label="Favourite" />}<DraftMark id={item.id} />{from && <span className="lib-from" title={`From ${from.full}`}>from {from.label}</span>}{copies ? <span className="lib-dup" aria-label={`${copies + 1} copies`} title={`${copies} other ${copies === 1 ? 'copy' : 'copies'} of this ${item.kind} in your library. Open it to consolidate.`}><Files size={11} aria-hidden="true" />{copies + 1}</span> : null}{usageLabel && <span className="lib-usage" title="Activity recorded by Kiln">{usageLabel}</span>}{mergedInto !== undefined && <span className="lib-from" title="Consolidated: restore it to have it back as its own item">merged into {mergedInto || 'a deleted item'}</span>}</span>
      {guide && <SkillBadges guide={guide} row={sync} revision={item.revision} />}</>,
    collection: <span className="muted" title={item.collection}>{item.collection.replaceAll('/', ' / ') || <span className="faint">—</span>}</span>,
    status: <StatusCell item={item} approvals={approvals} publication={publication} made={made} />,
    installed: <InstalledCell item={item} locations={locations} installations={installations} />,
    model: <InvocationToggle item={item} listing={listing} onToggle={(target, model) => latest().props.onInvocation(target, model)} />,
    test: <TestCell item={item} trial={trial} place={place} />,
    score: score ? <ScoreBadge score={score} item={item} /> : <span className="faint">—</span>,
    updatedAt: <span className="muted" onMouseEnter={tooltip(() => `Updated ${date(item.updatedAt)} · added ${date(item.createdAt)}`)}>{date(item.updatedAt)}</span>,
  };
  return <SwipeToArchive enabled={swipes} label="Archive" onArchive={() => latest().props.onArchive(item)}>
    <div role="row" data-id={item.id} draggable={swipes ? undefined : true} onPointerDown={drag('onPointerDown')} onPointerMove={drag('onPointerMove')} onDragStart={drag('onDragStart')} onDragEnd={drag('onDragEnd')}
      tabIndex={focusable ? 0 : -1} aria-selected={selected || picked} title={about || undefined} className={`item-card lib-row ${guide ? 'with-cloud' : ''} ${selected ? 'selected' : ''} ${picked ? 'picked' : ''} ${menuOpen ? 'menu-open' : ''}`}
      onClick={event => latest().props.onClick(event, item)} onContextMenu={event => latest().props.onMenu(event, item)}>
      {columns.map(key => <span key={key} className={`lib-cell col-${key}`} role="cell">{cells[key]}</span>)}
      <span className="row-actions" onClick={event => event.stopPropagation()} onContextMenu={event => event.stopPropagation()}>
        {item.kind !== 'source' && <button type="button" className="row-action" title="Copy to the clipboard" onClick={() => latest().props.onCopy(item)}><Copy size={13} />Copy</button>}
        {item.kind !== 'source' && !item.deletedAt && <button type="button" className="row-action" title="Run an experiment" onClick={() => latest().props.onTest(item)}><FlaskConical size={13} />Test</button>}
        {installable(item) && !item.deletedAt && <button type="button" className="row-action" aria-haspopup="menu" title="Install into a skill folder" onClick={event => { const box = event.currentTarget.getBoundingClientRect(); latest().setInstall({ x: box.right - 240, y: box.bottom + 4, item }); }}><Download size={13} />Install<ChevronDown size={11} /></button>}
      </span>
    </div>
  </SwipeToArchive>;
});

/**
 * The right-click menu's bulk actions as buttons, with Status as a menu. Cloud-only rows count toward the
 * selection without fabricating local Items or exposing actions that require a local record.
 */
export function BulkBar({ items, cloudCount = 0, entries, busy, onClear }: { items: Item[]; cloudCount?: number; entries: MenuEntry[]; busy: boolean; onClear: () => void }) {
  const [status, setStatus] = useState<{ x: number; y: number } | null>(null);
  const labelled = entries.filter((e): e is Extract<MenuEntry, { label: string }> => typeof e === 'object' && 'label' in e);
  const start = entries.findIndex(e => typeof e === 'object' && 'heading' in e && e.heading === 'Status');
  const statuses = start < 0 ? [] : entries.slice(start + 1, entries.indexOf('separator', start + 1) < 0 ? undefined : entries.indexOf('separator', start + 1));
  const button = (label: string) => { const entry = labelled.find(e => e.label === label || e.label.startsWith(label)); return entry && <button key={entry.label} type="button" className={`bulk-button ${entry.danger ? 'danger' : ''}`} disabled={busy || entry.disabled} title={entry.hint} onClick={entry.onSelect}>{entry.icon}{entry.label}</button>; };
  const count = items.length + cloudCount;
  const makeCore = button('Make Core');
  const kinds = Object.entries(items.reduce<Record<string, number>>((acc, i) => ({ ...acc, [i.kind]: (acc[i.kind] ?? 0) + 1 }), cloudCount ? { skill: cloudCount } : {})).map(([kind, n]) => `${n} ${kind}${n === 1 ? '' : 's'}`).join(' · ');
  return <div className="bulk-bar" role="toolbar" aria-label={`${count} ${count === 1 ? 'item' : 'items'} selected`}>
    <span className="bulk-count"><b>{count} selected</b><small className="muted">{kinds}</small></span>
    <span className="bulk-sep" />
    {button('Move to collection')}
    {statuses.length > 0 && <button type="button" className="bulk-button" aria-haspopup="menu" disabled={busy} onClick={event => { const box = event.currentTarget.getBoundingClientRect(); setStatus({ x: box.left, y: box.bottom + 4 }); }}><Tags size={14} />Status<ChevronDown size={12} /></button>}
    {button('Add to favourites') ?? button('Remove from favourites')}
    {button('Remove local copies')}
    {button('Restore from trash')}
    {button('Move to trash') ?? button('Delete permanently')}
    {makeCore && <span className="bulk-cloud" role="group" aria-label="Change skill distribution">
      {!cloudCount && <span className="bulk-sep" />}
      {items.some(i => i.kind !== 'skill') && <small>Skills only</small>}
      {makeCore}{button('Assign to machines')}{button('Make local only')}
    </span>}
    {button('Select local items')}
    <span className="bulk-grow" />
    {!makeCore && <small className="muted bulk-hint">Ctrl-click adds or removes · Shift-click picks a range</small>}
    <button type="button" className="icon-button" aria-label="Clear selection" title="Clear selection (Esc)" onClick={onClear}><X size={14} /></button>
    {status && <ContextMenu x={status.x} y={status.y} entries={statuses} onClose={() => setStatus(null)} />}
  </div>;
}
