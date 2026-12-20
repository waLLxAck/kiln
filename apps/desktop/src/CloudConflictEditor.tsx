import { useMemo, useState } from 'react';
import { Check, Merge, Sparkles } from 'lucide-react';
import type { ConflictDecision, ConflictPreview, ConflictVersion } from '../../../packages/cloud/conflict-contract';
import { hasMarkers, MAX_CONFLICT_CHARS, mergeResult, resolveHunk, type ConflictHunk, type MergePart, type Resolution } from '../../../packages/cloud/conflict-merge';
import { Versions, type SideAction } from './Compare';
import { InlineError } from './components';
import { SplitDiff } from './Diff';
import type { Conversation } from './ExplainChanges';

/**
 * Choosing between this machine's version of a skill and Kiln Cloud's: the installed-copy comparison window (Compare.tsx) about these
 * two, with what only this choice has. "Combine them" replaces the files with a choice at each place that differs, and a result; the
 * original both started from can be put beside either side. Whatever is saved is a draft: nothing is approved, installed or published.
 */
type Props = {
  view: ConflictPreview;
  onSelect: (releaseId: string) => void;
  onClose: () => void;
  onSave: (decision: ConflictDecision) => Promise<void>;
  onSuggest: (hunk: number) => Promise<{ text: string }>;
  talk?: Conversation;
  /** Reads both versions again, so an answer about versions changed meanwhile shows as out of date. */
  onRefresh?: () => void;
  /** Opens the skill in Library: where this machine's version is approved when Kiln Cloud has nothing newer. */
  onOpenItem?: () => void;
};
const names = { before: 'this machine’s version', after: 'the Kiln Cloud version' };
const choices = { local: 'Use this machine’s', cloud: 'Use Kiln Cloud’s', both: 'Use both', manual: 'Edit manually' };
const chosen = { local: 'Using this machine’s', cloud: 'Using Kiln Cloud’s', both: 'Using both', manual: 'Edited' };
const fields: Record<keyof ConflictVersion['metadata'], string> = { title: 'Title', description: 'Description', tags: 'Tags', source: 'Source', licence: 'Licence' };
const showError = (error: unknown) => error instanceof Error ? error.message.replace(/^[A-Z_]+: /, '') : 'Compare the versions again.';

/** The Kiln Cloud version shown waits for a choice beside the current one. */
export const isWaiting = ({ options, releaseId }: ConflictPreview) => Boolean(options.find(o => o.releaseId === releaseId)?.candidate);

/** The unchanged lines next to a place, so a choice isn't read out of context. */
const CONTEXT_LINES = 2;
function around(part: MergePart | undefined, end: 'before' | 'after') {
  const lines = typeof part === 'string' ? part.match(/[^\n]*\n|[^\n]+$/g) ?? [] : [];
  return (end === 'before' ? lines.slice(-CONTEXT_LINES) : lines.slice(0, CONTEXT_LINES)).join('');
}

export function CloudConflictEditor({ view, onSelect, onClose, onSave, onSuggest, talk, onRefresh, onOpenItem }: Props) {
  const { local, original, cloud, parts, copy, mergeBlocked, variant, comparison } = view, changed = comparison.cloud!.changed;
  const hunks = useMemo(() => parts.flatMap((part, at) => typeof part === 'string' ? [] : [{ hunk: part as ConflictHunk, at }]), [parts]);
  const [shown, show] = useState<'both' | 'local' | 'cloud' | 'combine'>('both');
  const [metadata, setMetadata] = useState<'local' | 'cloud'>('local');
  const [resolved, setResolved] = useState<(Resolution | null)[]>(() => hunks.map(() => null));
  const [suggestion, setSuggestion] = useState<{ index: number; text: string }>();
  const [asking, setAsking] = useState<number>();
  const [saving, setSaving] = useState<ConflictDecision['mode']>();
  const [error, fail] = useState('');
  const busy = saving !== undefined || asking !== undefined;

  async function suggest(index: number) {
    fail(''); setSuggestion(undefined); setAsking(index);
    try { setSuggestion({ index, text: (await onSuggest(index)).text }); }
    catch (error) { fail(showError(error)); }
    finally { setAsking(undefined); }
  }
  async function save(decision: ConflictDecision) {
    if (busy) return;
    fail(''); setSaving(decision.mode);
    try { await onSave(decision); }
    catch (error) { fail(showError(error)); }
    finally { setSaving(undefined); }
  }
  function resolve(index: number, resolution: Resolution | null) {
    fail(''); setSuggestion(undefined);
    setResolved(previous => previous.map((current, i) => i === index ? resolution : current));
  }

  // This machine's draft was made from the current Cloud version: there is nothing to hold back, so keeping it means approving it.
  const ahead = changed === 'installed' && !variant && onOpenItem;
  const keep: SideAction = { label: 'Keep this version', disabled: busy, onChoose: () => ahead ? ahead() : void save({ mode: 'local' }),
    note: ahead ? 'Opens it in Library, where you approve it to use and share it.' : variant ? 'It stays a customization. Kiln asks again when Kiln Cloud has a newer version.'
      : 'Pauses Kiln Cloud updates to this skill on this machine, until you turn “Sync on this machine” back on.' };
  const take: SideAction = { label: 'Use this version', disabled: busy, onChoose: () => void save({ mode: 'cloud' }),
    note: `${isWaiting(view) ? 'Saved here as a draft to approve in Library.' : variant ? 'Saved here, then you approve it and this machine follows the shared version again.' : 'Saved here, then you approve it to use it.'} This machine’s version stays in its history.` };

  const combined = mergeResult(parts, resolved), combining = shown === 'combine';
  // When one side's text is the whole result, its own button saves it.
  const canCombine = !mergeBlocked && (hunks.length > 0 || combined !== local.content && combined !== cloud.content);
  const left = resolved.filter((d, i) => !d || hasMarkers(resolveHunk(hunks[i].hunk, d))).length;
  const details = (Object.keys(fields) as (keyof typeof fields)[]).filter(k => JSON.stringify(local.metadata[k]) !== JSON.stringify(cloud.metadata[k]));
  const problem = left ? `Choose for ${left} more ${left === 1 ? 'place' : 'places'} to see the result.`
    : !combined || combined.length > MAX_CONFLICT_CHARS ? 'The result is empty or too long to save.'
    : combined === local.content && (metadata === 'local' || !details.length) ? 'This is the same as this machine’s version. Choose “Keep this version” instead.' : '';

  const lead = <>
    <InlineError error={error} />
    {changed === 'unknown' && <p className="muted small">Kiln has no earlier version that both started from, so it can’t tell which side made each change.</p>}
    <div className="cc-more">
      {original && changed === 'both' && <div className="cc-tools" role="group" aria-label="Show">
        {([['both', 'Both versions'], ['local', 'What this machine changed'], ['cloud', 'What Kiln Cloud changed']] as const).map(([key, label]) => <button key={key} className="button" aria-pressed={shown === key} onClick={() => show(key)}>{label}</button>)}
      </div>}
      {(canCombine || copy) && <div className="cc-tools" role="group" aria-label="Other choices"><span>{canCombine && changed === 'both' && !hunks.length ? 'Each side changed different parts.' : 'Want something from both?'}</span>
        {canCombine && <button className="button" aria-pressed={combining} disabled={busy} onClick={() => show(combining ? 'both' : 'combine')}><Merge size={14} />Combine them</button>}
        {copy && <button className="button" disabled={busy} title={`Adds the Kiln Cloud version to your library as “${copy.title}”, a draft of its own.${changed === 'installed' || variant || view.options.some(o => o.candidate) ? '' : ' Kiln Cloud updates to this one then pause here.'}`} onClick={() => void save({ mode: 'copy' })}>{saving === 'copy' ? 'Saving…' : 'Keep both as separate skills'}</button>}
      </div>}
    </div>
    {mergeBlocked && (changed === 'both' || changed === 'unknown') && <p className="muted small">{mergeBlocked}{talk && view.canEdit && !view.askBlocked && <> <strong>What changed?</strong> can: tell it what to keep from each.</>}</p>}
  </>;

  const places = <section className="cc-combine" aria-label="Combine them">
    <p className="muted">{!hunks.length ? 'The changes don’t overlap, so both are kept. Check the result below.' : original ? 'Changes that don’t overlap are already in the result. Choose for the rest.' : 'Choose for each place that differs.'}</p>
    {hunks.map(({ hunk, at }, i) => {
      const decision = resolved[i], ready = decision && !hasMarkers(resolveHunk(hunk, decision));
      const before = around(parts[at - 1], 'before'), after = around(parts[at + 1], 'after');
      return <section className={`cc-section ${ready ? 'ready' : ''}`} key={i} aria-label={`Place ${i + 1}`}>
        <h3>Place {i + 1} of {hunks.length}{ready && <span><Check size={14} />{chosen[decision.choice]}</span>}</h3>
        <SplitDiff before={before + hunk.local + after} after={before + hunk.cloud + after} names={names} />
        {hunk.original !== null && <details><summary>Original text</summary><pre>{hunk.original || 'Nothing: both sides added text here.'}</pre></details>}
        <div className="cc-tools" role="group" aria-label={`Choose for place ${i + 1}`}>
          {(Object.keys(choices) as (keyof typeof choices)[]).map(choice => <button key={choice} className={`button cc-${choice}`} disabled={busy || (decision?.choice === 'manual' && choice === 'manual')}
            aria-pressed={decision?.choice === choice} onClick={() => resolve(i, choice === 'manual' ? { choice, text: resolveHunk(hunk, decision ?? { choice: 'both' }) } : { choice })}>{choices[choice]}</button>)}
          <button className="button" disabled={busy || Boolean(view.aiBlocked)} title={view.aiBlocked || `Asks ${view.provider} to write this place from both versions`} onClick={() => void suggest(i)}>
            <Sparkles size={14} />{asking === i ? 'Asking agent…' : 'Resolve with AI'}</button>
        </div>
        {suggestion?.index === i && <div className="cc-suggestion">
          <h3>{view.provider} suggests</h3>
          <SplitDiff before={before + hunk.local + after} after={before + suggestion.text + after} names={{ before: names.before, after: 'the suggestion' }} className="cc-result-right" />
          <div className="cc-tools"><button className="button primary" onClick={() => resolve(i, { choice: 'manual', text: suggestion.text })}>Use suggestion</button>
            <button className="button" onClick={() => setSuggestion(undefined)}>Discard</button></div>
        </div>}
        {decision?.choice === 'manual' && <label className="field">Text for place {i + 1}
          <textarea spellCheck={false} rows={8} value={decision.text} maxLength={MAX_CONFLICT_CHARS} disabled={busy} onChange={e => resolve(i, { choice: 'manual', text: e.target.value })} />
          {!ready && <small>Remove the Git conflict markers.</small>}
        </label>}
      </section>;
    })}
    {details.length > 0 && <div className="cc-tools" role="group" aria-label="Skill details to keep"><span>Skill details</span>{(['local', 'cloud'] as const).map(source =>
      <button className={`button cc-${source}`} key={source} aria-pressed={metadata === source} disabled={busy} onClick={() => setMetadata(source)}>{choices[source]}</button>)}</div>}
    <section className="cc-result" aria-label="Result">
      <h3>Result</h3>
      {!left && <SplitDiff before={local.content} after={combined} names={{ before: names.before, after: 'the result' }} className="cc-result-right" />}
      <div className="cc-save"><span role="status">{problem || 'Saved here as a draft to approve in Library.'}</span>
        <button className="button primary" disabled={busy || Boolean(problem)} onClick={() => void save({ mode: 'merge', metadata, resolutions: resolved as Resolution[] })}>{saving === 'merge' ? 'Saving…' : 'Save combined draft'}</button></div>
    </section>
  </section>;

  return <div className="cc-review">
    {view.options.length > 1 && <label className="field">Compare with
      <select value={view.releaseId} disabled={busy} onChange={e => onSelect(e.target.value)}>
        {view.options.map(o => <option key={o.releaseId} value={o.releaseId}>{o.candidate ? 'Waiting version' : 'Current Cloud version'} · {o.revision.slice(0, 8)}</option>)}
      </select><small>Choosing here leaves the others waiting in Kiln Cloud. Use Compare versions to choose one for the account.</small>
    </label>}
    {variant && <p className="muted small">This machine uses a customization of this skill.</p>}
    {/* Each side keeps its place and colour; the original takes the other column, in grey. */}
    <Versions data={comparison} place="Kiln Cloud" copyAction={keep} libraryAction={take} talk={talk} onRefresh={onRefresh} lead={lead}
      files={combining ? places
        : shown === 'local' && original ? <SplitDiff key="local" before={local.content} after={original.content} names={{ before: names.before, after: 'the original' }} className="cc-original-right" />
        : shown === 'cloud' && original ? <SplitDiff key="cloud" before={original.content} after={cloud.content} names={{ before: 'the original', after: names.after }} className="cc-original-left" /> : undefined} />
    {details.length > 0 && <table className="cc-metadata"><thead><tr><th>Skill details</th><th>This machine</th><th>Kiln Cloud</th></tr></thead>
      <tbody>{details.map(k => <tr key={k}><th>{fields[k]}</th>{[local.metadata, cloud.metadata].map((m, i) => <td key={i}>{(Array.isArray(m[k]) ? (m[k] as string[]).join(', ') : m[k]) || '—'}</td>)}</tr>)}</tbody>
    </table>}
    <div className="modal-actions"><button className="button" disabled={saving !== undefined} onClick={onClose}>Decide later</button></div>
  </div>;
}
