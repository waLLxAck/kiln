/**
 * Where Sync here installs, in Skills in Kiln Cloud (CloudSync.tsx): a skill's chip per personal location on this machine, and the
 * lists of a Sync here preview. Two locations of one kind (two homes, each with `~/.agents/skills`) are told apart by profile or
 * name and where their skills folder is. A wanted place that isn't one location here (a kind two share, a location gone or now
 * pointing elsewhere) asks the person to choose: nothing is chosen for them. Display only; every change is a callback.
 */
import { AlertTriangle, ArrowUp, Check } from 'lucide-react';
import type { SyncLocation, SyncRow, SyncSkipped, SyncTarget } from '../../../packages/cloud/sync';
import { skillLocationLabel } from '../../../packages/providers/skill-locations';

/** The reasons Sync here gives that this view treats specially (packages/cloud/sync.ts). */
export const UP_TO_DATE = 'Up to date.';
export const CHOOSE = 'Choose where to install it.';

const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const copyText = { installed: 'Installed', outdated: 'Outdated', drifted: 'Edited outside Kiln', external: 'Not installed by Kiln', gone: 'Deleted outside Kiln', none: 'Not installed' } as const;
export type CopyState = keyof typeof copyText;

/**
 * A skill's copy in one location, against what is current in Kiln Cloud: installed when it holds exactly the current revision's
 * files (also when only its title or description changed since), outdated when Kiln's copy holds something else.
 */
export function copyState(row: SyncRow, targetId: string): CopyState {
  const copy = row.copies.find(c => c.targetId === targetId);
  if (!copy) return row.missing.some(m => m.targetId === targetId) ? 'gone' : 'none';
  if (copy.state !== 'installed' || !row.cloud.current?.revision) return copy.state;
  return copy.current ? 'installed' : 'outdated';
}
/** Whether Sync here has something to do for this row: a Kiln copy not on the current files, or a chosen location without a copy. */
export function needsInstall(row: SyncRow) {
  if (row.can.sync) return false;
  return row.copies.some(c => (c.state === 'installed' || c.state === 'outdated') && !c.linked && !c.current)
    || row.places.some(p => p.targetId && !p.problem && !row.copies.some(c => c.targetId === p.targetId) && !row.missing.some(m => m.targetId === p.targetId));
}

const problemText = { ambiguous: 'choose which', missing: 'not set up here', gone: 'choose again', changed: 'choose again' } as const;
/** The chips of one row: one per personal location here, toggling whether the skill is wanted there; refused places flagged. */
export function LocationChips({ row, targets, onToggle }: { row: SyncRow; targets: SyncTarget[]; onToggle: (targetId: string, wanted: boolean) => void }) {
  if (!targets.length) return <span className="muted small">No personal locations set up</span>;
  return <>
    {targets.map(t => {
      const wanted = row.places.some(p => p.targetId === t.targetId && !p.problem), asks = row.places.find(p => p.problem && p.choices.includes(t.targetId));
      const state = copyState(row, t.targetId), copy = row.copies.find(c => c.targetId === t.targetId);
      const about = `${t.label} (${t.name}, ${t.profile}) in ${t.place}: ${copyText[state]}${copy ? ` (${copy.folder})` : ''}.`;
      const hint = asks ? `${asks.reason} Choose this one to install it here.` : wanted ? 'Wanted here: Sync here installs or updates it.' : 'Not wanted here: Sync here leaves it.';
      return <button key={t.targetId} type="button" className={`csync-loc ${state}${wanted ? ' wanted' : ''}${asks ? ' ask' : ''}`} aria-pressed={wanted} title={`${about} ${hint}`} onClick={() => onToggle(t.targetId, !wanted)}>
        {state === 'installed' ? <Check size={11} aria-hidden="true" /> : state === 'outdated' ? <ArrowUp size={11} aria-hidden="true" /> : state === 'drifted' || state === 'external' || state === 'gone' || asks ? <AlertTriangle size={11} aria-hidden="true" /> : null}
        {t.label}
      </button>;
    })}
    {row.places.filter(p => p.problem).map((p, n) => <span key={`${p.location}-${n}`} className="csync-flag warn" title={p.reason ?? ''}>{skillLocationLabel[p.location as SyncLocation]}: {problemText[p.problem!]}</span>)}
  </>;
}

export type SyncInstall = { itemId: string; title: string; location: SyncLocation; targetId: string; label: string; place: string; folder: string; operation: string; revision: string; fileCount: number; totalBytes: number };
export type SyncPlan = { token: string | null; installs: SyncInstall[]; skipped: SyncSkipped[] };

/** A choice of location in a Sync here preview: its label, and where it is when another location here is of the same kind. */
function Choice({ target, disabled, onChoose }: { target: SyncTarget; disabled: boolean; onChoose: () => void }) {
  return <button type="button" className="csync-loc" disabled={disabled} title={`${target.name} · ${target.profile} · ${target.place}`} onClick={onChoose}>
    {target.label}{target.shared && <span className="csync-place">{target.place}</span>}
  </button>;
}
/** What a Sync here preview installs, where exactly, and what it leaves with why (choosing a location where one is asked for). */
export function SyncPlanLists({ plan, targets, busy, onChoose }: { plan: SyncPlan; targets: SyncTarget[]; busy: boolean; onChoose: (itemId: string, targetId: string) => void }) {
  const left = plan.skipped.filter(s => s.reason !== UP_TO_DATE), upToDate = plan.skipped.length - left.length, byId = new Map(targets.map(t => [t.targetId, t]));
  return <>
    {plan.installs.length ? <div><h3>Will install</h3><ul className="csync-results">{plan.installs.map(i => <li key={`${i.itemId}-${i.targetId}`}>
      <b>{i.title}</b> · {i.label} <code>{i.folder}</code> <span className="muted small">in {i.place}</span> · {i.operation === 'create' ? 'new here' : 'replaces Kiln’s older copy'} · {i.fileCount} file{i.fileCount === 1 ? '' : 's'}, {size(i.totalBytes)}
    </li>)}</ul></div> : <p className="muted">Nothing to install{upToDate ? `: ${upToDate} already up to date` : ''}.</p>}
    {left.length > 0 && <div><h3>Left as they are</h3><ul className="csync-results skipped">{left.map((s, n) => {
      const choices = s.choices.map(id => byId.get(id)).filter((t): t is SyncTarget => Boolean(t));
      return <li key={n}><b>{s.title}</b>{s.label ? ` · ${s.label}` : ''}{s.place ? <span className="muted small"> in {s.place}</span> : null}: {choices.length
        ? <>{s.reason === CHOOSE ? 'Install in' : s.reason} <span className="csync-choose" role="group" aria-label={`Where to install ${s.title}`}>{choices.map(t => <Choice key={t.targetId} target={t} disabled={busy} onChoose={() => onChoose(s.itemId, t.targetId)} />)}</span></>
        : s.reason}</li>;
    })}</ul></div>}
  </>;
}
