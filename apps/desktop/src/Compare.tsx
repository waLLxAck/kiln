import { useEffect, useState, type ReactNode } from 'react';
import { ChevronRight, FileDiff, Sparkles } from 'lucide-react';
import type { ComparedFile, Comparison } from '../../../packages/deployment/service';
import { compareSides, type SideFacts } from '../../../packages/deployment/compare-sides';
import type { CompareResult } from '../../../packages/agent/compare';
import { api } from './api';
import { LoadError, useLoad, Waiting } from './Loading';
import { SplitDiff } from './Diff';
import { ExplainChanges, type Conversation } from './ExplainChanges';
import './compare.css';

/**
 * Choosing between two versions: one card per side, saying when it changed, where it came from and which is newer, each with the button
 * that keeps it; below them the files that differ, side by side, the copy on the left in amber and the library on the right in blue;
 * beside them "What changed?", an agent that explains the difference, recommends a side and answers questions. `Versions` is that
 * window for any comparison; `ChooseVersion` reads one for an installed copy and the library version, and CloudConflict.tsx one for
 * this machine's version and Kiln Cloud's. What the sides are called comes from `compareSides`.
 */

/** What choosing a side does: the card's button and the sentence under it. */
export type SideAction = { label: string; note: string; onChoose: () => void; disabled?: boolean };
export type Recommendation = CompareResult['recommendation'];
const upper = (text: string) => text[0].toUpperCase() + text.slice(1);
const kb = (n: number | null) => n === null ? '' : n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;
const when = (iso: string | null) => iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'unknown';
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
type Names = Pick<SideFacts, 'copyName' | 'libraryName'>;
const statusLabel = (status: ComparedFile['status'], { copyName, libraryName }: Names) => ({ same: 'Identical', changed: 'Changed', only_library: `Only in ${libraryName}`, only_installed: `Only in ${copyName}` })[status];

function FileView({ file, sides }: { file: ComparedFile; sides: Names }) {
  if (!file.text) return <p className="muted small compare-binary">Binary file. {upper(sides.libraryName)} {kb(file.librarySize) || 'absent'} · {sides.copyName.replace(/^the /, '')} {kb(file.installedSize) || 'absent'}.</p>;
  const names = { before: sides.copyName, after: sides.libraryName };
  if (file.status === 'only_installed') return <SplitDiff before={file.installed ?? ''} after="" names={names} absent="right" className="compare-diff" />;
  if (file.status === 'only_library') return <SplitDiff before="" after={file.library ?? ''} names={names} absent="left" className="compare-diff" />;
  return <SplitDiff before={file.installed ?? ''} after={file.library ?? ''} names={names} className="compare-diff" />;
}
function FileRow({ file, sides, open, onToggle }: { file: ComparedFile; sides: Names; open: boolean; onToggle: () => void }) {
  return <li className={file.status}>
    <button className={`compare-file ${open ? 'open' : ''}`} aria-expanded={open} onClick={onToggle}><ChevronRight size={13} className="chevron" /><FileDiff size={13} /><code>{file.path}</code><span className={`side-badge ${file.status}`}>{statusLabel(file.status, sides)}</span></button>
    {open && <FileView file={file} sides={sides} />}
  </li>;
}
/** The files that differ, the first one open; identical files are listed on request. */
function ComparedFiles({ data }: { data: Comparison }) {
  const differing = data.files.filter(f => f.status !== 'same'), same = data.files.filter(f => f.status === 'same');
  const [open, setOpen] = useState<Set<string>>(() => new Set(differing.slice(0, 1).map(f => f.path)));
  const [showSame, setShowSame] = useState(false);
  const sides = compareSides(data), library = sides.libraryName;
  const toggle = (path: string) => { const next = new Set(open); if (next.has(path)) next.delete(path); else next.add(path); setOpen(next); };
  // Expand all and Collapse all act on the differing files only; an identical file opened on request stays as it is.
  const allOpen = differing.every(f => open.has(f.path));
  const toggleAll = () => { const next = new Set(open); for (const f of differing) { if (allOpen) next.delete(f.path); else next.add(f.path); } setOpen(next); };
  return <section className="compare-files-section" aria-label="Files">
    <div className="compare-summary">{differing.length === 0 ? <b>Every file is identical to {library}.</b> : <b>{differing.length} of {plural(data.files.length, 'file')} differ</b>}{differing.length > 1 && <button className="text-button" onClick={toggleAll}>{allOpen ? 'Collapse all' : 'Expand all'}</button>}</div>
    {!data.exists && <p className="notice warning">The folder could not be read, so every file shows as only in {library}.</p>}
    <ul className="compare-files">
      {differing.map(file => <FileRow key={file.path} file={file} sides={sides} open={open.has(file.path)} onToggle={() => toggle(file.path)} />)}
      {same.length > 0 && <li className="same-toggle"><button className="compare-file" aria-expanded={showSame} onClick={() => setShowSame(!showSame)}><ChevronRight size={13} className="chevron" />{showSame ? 'Hide' : 'Show'} {plural(same.length, 'identical file')}</button></li>}
      {showSame && same.map(file => <FileRow key={file.path} file={file} sides={sides} open={open.has(file.path)} onToggle={() => toggle(file.path)} />)}
    </ul>
  </section>;
}
/** One side's card: what it is, when it changed, where it came from, and the button that keeps it. */
function VersionCard({ side, title, where, verb, at, note, counts, newer, recommended, action, children }: { side: 'copy' | 'library'; title: string; where: string; verb: string; at: string | null; note: string; counts: string[]; newer: boolean; recommended: boolean; action?: SideAction; children?: ReactNode }) {
  return <section className={`version-card ${side}${recommended ? ' recommended' : ''}`} aria-label={title}>
    <header><span className="side-dot" aria-hidden="true" /><b>{title}</b><span className="muted">{where}</span>{newer && <span className="pill newer">Newer</span>}{recommended && <span className="pill recommended"><Sparkles size={11} />Recommended</span>}</header>
    <p className="version-when">{verb} {when(at)}</p>
    <p className="version-note">{note}</p>
    {children}
    {counts.length > 0 && <p className="version-counts">{counts.join(' · ')}</p>}
    {action && <div className="version-action"><button className="button side-button" disabled={action.disabled} onClick={action.onChoose}>{action.label}</button><small>{action.note}</small></div>}
  </section>;
}
function VersionCards({ data, place, copyAction, libraryAction, recommended }: { data: Comparison; place: string; copyAction?: SideAction; libraryAction?: SideAction; recommended: Recommendation | null }) {
  const sides = compareSides(data);
  const count = (status: ComparedFile['status']) => data.files.filter(f => f.status === status).length;
  const changed = count('changed'), onlyCopy = count('only_installed'), onlyLibrary = count('only_library');
  const both = changed ? [plural(changed, 'file') + ' changed'] : [];
  const titles = data.cloud ? { copy: 'This machine', copyWhere: 'in your library', library: 'Kiln Cloud', libraryWhere: data.cloud.by && `from ${data.cloud.by}` }
    : { copy: 'Installed copy', copyWhere: place ? `in ${place}` : '', library: upper(sides.libraryName), libraryWhere: 'in your library' };
  return <div className="version-cards">
    <VersionCard side="copy" title={titles.copy} where={titles.copyWhere} verb={sides.copy.verb} at={sides.copy.at} note={sides.copy.note} counts={[...both, ...(onlyCopy ? [`${plural(onlyCopy, 'file')} only here`] : [])]} newer={sides.newer === 'copy'} recommended={recommended === 'installed'} action={copyAction}>
      {data.linkedTo && <code className="path-text version-link" title="The folder this link points to">→ {data.linkedTo}</code>}
    </VersionCard>
    <VersionCard side="library" title={titles.library} where={titles.libraryWhere} verb={sides.library.verb} at={sides.library.at} note={sides.library.note} counts={[...both, ...(onlyLibrary ? [`${plural(onlyLibrary, 'file')} only here`] : [])]} newer={sides.newer === 'library'} recommended={recommended === 'library'} action={libraryAction} />
  </div>;
}
/**
 * The window itself, for a comparison already read. `talk` adds the "What changed?" panel when the files differ. `lead` goes between
 * the cards and the files, and `files` replaces the file list while another way of looking at them is open.
 */
export function Versions({ data, place, copyAction, libraryAction, talk, lead, files, onRefresh }: { data: Comparison; place: string; copyAction?: SideAction; libraryAction?: SideAction; talk?: Conversation; lead?: ReactNode; files?: ReactNode; /** Reads both sides again. */ onRefresh?: () => void }) {
  const [recommended, setRecommended] = useState<Recommendation | null>(null);
  const differs = data.files.some(f => f.status !== 'same') && data.exists, explain = differs && talk;
  return <div className={`choose-version${explain ? ' with-explain' : ''}`}>
    <div className="choose-main">
      <VersionCards data={data} place={place} copyAction={copyAction} libraryAction={libraryAction} recommended={explain ? recommended : null} />
      {lead}
      {files ?? <ComparedFiles data={data} />}
    </div>
    {explain && <ExplainChanges talk={explain} place={place} comparison={data} onRefresh={onRefresh} onRecommendation={setRecommended} copyAction={copyAction} libraryAction={libraryAction} />}
  </div>;
}
/**
 * The whole comparison for one copy: both cards, the files side by side, and (when the files differ and `explain` is on) the
 * "What changed?" panel. `place` names the copy's location, as in "Claude". Without actions the cards only describe. `canEdit` and
 * `onSaved` are for skills, whose What changed? can build an edited version to save as a draft.
 */
export function ChooseVersion({ itemId, targetId, place, copyAction, libraryAction, explain = true, canEdit, onSaved }: { itemId: string; targetId: string; place: string; copyAction?: SideAction; libraryAction?: SideAction; explain?: boolean; /** Skills: whether What changed? may edit (ExplainChanges). */ canEdit?: boolean; onSaved?: () => Promise<void> | void }) {
  const reading = useLoad(() => api<Comparison>('deploy.compare', { itemId, targetId }), [itemId, targetId]), data = reading.data;
  // Back from editing either side (Open folder, say): read both again, so an explanation of the old files shows as out of date.
  useEffect(() => { window.addEventListener('focus', reading.retry); return () => window.removeEventListener('focus', reading.retry); }, [reading.retry]);
  if (reading.error) return <LoadError error={reading.error} onRetry={reading.retry} />;
  if (!data) return <Waiting since={reading.since} label="Reading both versions">Reading both versions…</Waiting>;
  const differs = data.files.some(f => f.status !== 'same') && data.exists;
  // Identical files leave nothing to keep.
  return <Versions data={data} place={place} copyAction={differs ? copyAction : undefined} libraryAction={libraryAction} onRefresh={reading.retry}
    talk={explain ? { itemId, targetId, canEdit, onSaved, ask: turn => api('agent.compare', { itemId, targetId, label: place, ...turn }) } : undefined} />;
}
