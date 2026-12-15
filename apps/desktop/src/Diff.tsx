import { Fragment, useMemo, useState } from 'react';
import { buildDiff, buildSplit, type DiffModel, type DiffRow, type Segment, type SplitCell } from './diffModel';

const upper = (text: string) => text[0].toUpperCase() + text.slice(1);
const Line = ({ text, segments }: { text: string; segments?: Segment[] }) => segments ? <>{segments.map((s, i) => s.changed ? <mark key={i}>{s.text}</mark> : <Fragment key={i}>{s.text}</Fragment>)}</> : <>{text}</>;

/**
 * Line diff from `before` to `after`: red lines exist only in `before`, green only in `after`, and within a replaced
 * block the words that actually differ are highlighted. Long unchanged runs collapse to a marker that expands on
 * click. When only line endings differ the diff is empty, so a note names the two conventions instead.
 */
export function LineDiff({ before, after, names, className = '' }: { before: string; after: string; names: { before: string; after: string }; className?: string }) {
  const model = useMemo(() => buildDiff(before, after), [before, after]);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const row = (r: DiffRow, i: number) => {
    if (r.kind === 'collapsed') {
      if (expanded.has(i)) return r.lines.map((text, n) => <pre key={`${i}-${n}`}>{text}</pre>);
      return <pre key={i} className="collapsed" role="button" tabIndex={0} title="Show these lines" onClick={() => setExpanded(new Set(expanded).add(i))} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setExpanded(new Set(expanded).add(i)); } }}>… {r.lines.length} unchanged line{r.lines.length === 1 ? '' : 's'}</pre>;
    }
    return <pre key={i} className={r.kind === 'context' ? '' : r.kind}><Line text={r.text} segments={r.segments} /></pre>;
  };
  return <div className={`diff ${className}`}>
    <EndingNotes model={model} names={names} />
    {model.rows.map(row)}
  </div>;
}

/** The notes above a diff when line endings differ: the whole difference, or something ignored below. */
function EndingNotes({ model, names }: { model: DiffModel; names: { before: string; after: string } }) {
  return <>
    {model.lineEndingsOnly && <p className="diff-note">Only line endings differ: {names.before} uses {model.endings.before}, {names.after} uses {model.endings.after}. The text is the same.</p>}
    {!model.lineEndingsOnly && model.endings.before !== model.endings.after && model.endings.before !== 'none' && model.endings.after !== 'none' && <p className="diff-note">Line endings also differ ({names.before} {model.endings.before}, {names.after} {model.endings.after}); they are ignored below.</p>}
  </>;
}

/**
 * `before` on the left and `after` on the right, line by line, with each side's line numbers. Changed lines keep their normal text
 * colour on a tint of their side's colour (`left` and `right` classes), and the words that differ are marked, so either side reads as
 * easily as the other. `absent` names a side that has no such file: its column says so instead of staying blank.
 */
export function SplitDiff({ before, after, names, absent, className = '' }: { before: string; after: string; names: { before: string; after: string }; absent?: 'left' | 'right'; className?: string }) {
  const model = useMemo(() => buildDiff(before, after), [before, after]);
  const rows = useMemo(() => buildSplit(model), [model]);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const expand = (i: number) => setExpanded(new Set(expanded).add(i));
  const cell = (side: 'left' | 'right', key: string, c?: SplitCell, placeholder?: string) => c
    ? [<span key={`${key}n`} className={`split-no ${side} changed`}>{c.no}</span>, <pre key={`${key}t`} className={`split-text ${side} changed`}><Line text={c.text} segments={c.segments} /></pre>]
    : [<span key={`${key}n`} className={`split-no ${side} blank`} />, <pre key={`${key}t`} className={`split-text ${side} blank`}>{placeholder}</pre>];
  const context = (key: string, left: number, right: number, text: string) => [<span key={`${key}a`} className="split-no left">{left}</span>, <pre key={`${key}b`} className="split-text left">{text}</pre>, <span key={`${key}c`} className="split-no right">{right}</span>, <pre key={`${key}d`} className="split-text right">{text}</pre>];
  let placed = false;
  return <div className={`split-diff ${className}`}>
    <EndingNotes model={model} names={names} />
    <div className="split-grid">
      <div className="split-head left">{upper(names.before)}</div><div className="split-head right">{upper(names.after)}</div>
      {rows.flatMap((r, i) => {
        if (r.kind === 'context') return context(`${i}`, r.left, r.right, r.text);
        if (r.kind === 'collapsed') return expanded.has(i) ? r.lines.flatMap((text, n) => context(`${i}-${n}`, r.left + n, r.right + n, text))
          : [<button key={i} className="split-collapsed" title="Show these lines" onClick={() => expand(i)}>… {r.lines.length} unchanged line{r.lines.length === 1 ? '' : 's'}</button>];
        // The first empty cell of a missing side says the file isn't there.
        const note = (side: 'left' | 'right') => absent === side && !placed ? (placed = true, `Not in ${side === 'left' ? names.before : names.after}`) : undefined;
        return [...cell('left', `${i}l`, r.left, note('left')), ...cell('right', `${i}r`, r.right, note('right'))];
      })}
    </div>
  </div>;
}
