import { useMemo, useState } from 'react';
import { Check, Sparkles } from 'lucide-react';
import type { ConflictDecision, ConflictPreview, ConflictVersion } from '../../../packages/cloud/conflict-contract';
import { hasMarkers, marked, MAX_CONFLICT_CHARS, mergeResult, resolveHunk, type Resolution } from '../../../packages/cloud/conflict-merge';
import { InlineError } from './components';
import { LineDiff } from './Diff';

type Props = {
  view: ConflictPreview;
  onSelect: (releaseId: string) => void;
  onClose: () => void;
  onSave: (decision: ConflictDecision) => Promise<void>;
  onSuggest: (hunk: number) => Promise<{ text: string }>;
};
const modes = { merge: 'Merge changes', local: 'Keep local', cloud: 'Take Cloud', copy: 'Keep both as separate skills' };
const choices = { local: 'Use local', cloud: 'Use Cloud', both: 'Use both', manual: 'Edit manually' };
const short = (value: string) => value.slice(0, 8);
const showError = (error: unknown) => error instanceof Error ? error.message.replace(/^[A-Z_]+: /, '') : 'Compare the versions again.';
const sample = (text: string | null) => text === null ? <span className="muted">Unavailable</span>
  : text === '' ? <span className="muted">Empty</span> : <pre>{text}</pre>;

function CompareText({ before, after, from = 'Local', to = 'Result' }: { before: string; after: string; from?: string; to?: string }) {
  if (before === after) return <p className="muted">No text changes.</p>;
  // Avoid quadratic word alignment on very long unrelated sections. Always show every byte of both versions.
  if (before.length + after.length > 20_000 || (before + after).split('\n').length > 1500)
    return <div className="diff"><pre className="removed">{before}</pre><pre className="added">{after}</pre></div>;
  return <>
    <LineDiff before={before} after={after} names={{ before: from, after: to }} />
    {before.endsWith('\n') !== after.endsWith('\n') && <p>{after.endsWith('\n') ? 'Adds' : 'Removes'} a final newline.</p>}
  </>;
}

function FileComparison({ view }: { view: ConflictPreview }) {
  const { local, original, cloud } = view;
  const column = (label: string, value: ConflictVersion | null) => <div>
    <h3>{label} {value && <code>{short(value.revision)}</code>}</h3>
    {original && value && value !== original && value.content !== original.content
      ? <CompareText before={original.content} after={value.content} from="Original" to={label} />
      : sample(value?.content ?? null)}
  </div>;
  return <div className="cc-columns cc-files">
    {column('This machine', local)}{column('Original', original)}{column('Kiln Cloud', cloud)}
  </div>;
}

export function CloudConflictEditor({ view, onSelect, onClose, onSave, onSuggest }: Props) {
  const { local, original, cloud, parts, copy, blocked } = view;
  const hunks = useMemo(() => parts.filter(p => typeof p !== 'string'), [parts]);
  const [mode, chooseMode] = useState<ConflictDecision['mode']>('merge');
  const [metadata, setMetadata] = useState<'local' | 'cloud'>('local');
  const [resolved, setResolved] = useState<(Resolution | null)[]>(() => hunks.map(() => null));
  const [suggestion, setSuggestion] = useState<{ index: number; text: string }>();
  const [asking, setAsking] = useState<number>();
  const [approved, setApproved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, fail] = useState('');
  const busy = saving || asking !== undefined;
  function changed() { setApproved(false); setSuggestion(undefined); fail(''); }
  function resolve(index: number, resolution: Resolution | null) {
    changed();
    setResolved(previous => previous.map((current, i) => i === index ? resolution : current));
  }
  async function ask(index: number) {
    changed();
    setAsking(index);
    try { setSuggestion({ index, text: (await onSuggest(index)).text }); }
    catch (error) { fail(showError(error)); }
    finally { setAsking(undefined); }
  }
  const result = mode === 'copy' ? copy?.content ?? '' : mode === 'merge' ? mergeResult(parts, resolved) : view[mode].content;
  const resultMetadata = mode === 'copy' ? { ...cloud.metadata, title: copy?.title ?? '' } : view[mode === 'merge' ? metadata : mode].metadata;
  const details = (Object.keys(local.metadata) as (keyof ConflictVersion['metadata'])[])
    .filter(k => JSON.stringify(local.metadata[k]) !== JSON.stringify(cloud.metadata[k]) || JSON.stringify(resultMetadata[k]) !== JSON.stringify(local.metadata[k]));
  const remaining = mode === 'merge' ? resolved.filter((d, i) => !d || hasMarkers(resolveHunk(hunks[i], d))).length : 0;
  const problem = mode === 'local' ? '' : blocked || (remaining ? `Resolve ${remaining} more ${remaining === 1 ? 'section' : 'sections'} before saving.`
    : hasMarkers(result) ? 'Remove all Git conflict markers before saving.'
    : !result || result.length > MAX_CONFLICT_CHARS ? 'Check the length of SKILL.md before saving.'
    : mode === 'merge' && result === local.content && JSON.stringify(resultMetadata) === JSON.stringify(local.metadata)
      ? 'The result matches this machine. Choose Keep local or edit a section.' : '');
  async function save() {
    if (busy || problem || !approved) return;
    const decision: ConflictDecision = mode === 'merge' ? { mode, metadata, resolutions: resolved as Resolution[] } : { mode };
    setSaving(true);
    try { await onSave(decision); }
    catch (error) { fail(showError(error)); setApproved(false); }
    finally { setSaving(false); }
  }

  return <div className="cc-review">
    {view.variant && <p className="cc-hint">This machine uses a customization. To follow the shared version again, choose <strong>Return to Core</strong> from the skill menu.</p>}
    {view.options.length > 1 && <label className="field">Compare with
      <select value={view.releaseId} disabled={busy} onChange={e => onSelect(e.target.value)}>
        {view.options.map(o => <option key={o.releaseId} value={o.releaseId}>{o.candidate ? 'Waiting release' : 'Cloud head'} · {short(o.revision)}</option>)}
      </select><small>This review leaves competing releases in Cloud. Use Compare versions to choose one for the account.</small>
    </label>}
    {!original && <p className="cc-hint">No verified original is available. Review the entire skill together.</p>}
    <FileComparison view={view} />
    {view.fileCount > 0 && !blocked && <p className="muted">{view.fileCount} unchanged bundled {view.fileCount === 1 ? 'file' : 'files'} will be preserved.</p>}
    {blocked && <p role="alert" className="cc-hint">{blocked}</p>}
    <div className="cc-tools" role="group" aria-label="Resolution">
      {(Object.keys(modes) as (keyof typeof modes)[]).map(m => <button key={m} className="button" aria-pressed={mode === m}
        disabled={busy || Boolean(blocked && m !== 'local') || (m === 'copy' && !copy)}
        onClick={() => { changed(); chooseMode(m); }}>{modes[m]}</button>)}
    </div>
    {!copy && !blocked && <p className="muted">A separate copy needs a unique skill name that Kiln can safely edit in the frontmatter.</p>}
    {mode === 'merge' && !blocked && <>
      <p>{hunks.length ? 'Review overlapping edits below. Independent changes are already combined.' : 'No overlapping edits. Review the combined changes below.'}</p>
      {hunks.length > 0 && <p className="muted">{view.aiBlocked || `Resolve with AI asks ${view.provider} for a suggestion. After confirmation, it receives the original, local and Cloud text of that section and whether this skill is customized. No attachments are sent.`}</p>}
      {hunks.map((h, i) => {
        const decision = resolved[i];
        const ready = decision && !hasMarkers(resolveHunk(h, decision));
        return <section className="cc-section" key={i} aria-label={`Section ${i + 1}`}>
          <h3>Section {i + 1} of {hunks.length}{original && ` · Original line ${h.line}`}{ready && <span><Check size={14} />Resolved</span>}</h3>
          <div className="cc-columns">
            <div><strong>Local</strong>{sample(h.local)}</div><div><strong>Original</strong>{sample(h.original)}</div><div><strong>Cloud</strong>{sample(h.cloud)}</div>
          </div>
          <div className="cc-tools" role="group" aria-label={`Resolve section ${i + 1}`}>
            {(Object.keys(choices) as (keyof typeof choices)[]).map(choice => <button key={choice} className="button" disabled={busy || (decision?.choice === 'manual' && choice === 'manual')}
              aria-pressed={decision?.choice === choice} onClick={() => resolve(i, choice === 'manual' ? { choice, text: marked(h) } : { choice })}>
              {choices[choice]}</button>)}
            <button className="button" disabled={busy || Boolean(view.aiBlocked)} onClick={() => void ask(i)}><Sparkles size={14} />
              {asking === i ? 'Asking agent…' : 'Resolve with AI'}</button>
            {decision && <button className="button" disabled={busy} onClick={() => resolve(i, null)}>Reset</button>}
          </div>
          {suggestion?.index === i && <div className="cc-suggestion">
            <h3>{view.provider} suggestion compared with local</h3>
            <CompareText before={h.local} after={suggestion.text} to="Suggestion" />
            <div className="cc-tools"><button className="button" onClick={() => resolve(i, { choice: 'manual', text: suggestion.text })}>Use suggestion for review</button>
              <button className="button" onClick={() => setSuggestion(undefined)}>Discard suggestion</button></div>
          </div>}
          {decision?.choice === 'manual' && <label className="field">Edit section {i + 1}
            <textarea spellCheck={false} rows={8} value={decision.text} maxLength={MAX_CONFLICT_CHARS} disabled={busy}
              onChange={e => resolve(i, { choice: 'manual', text: e.target.value })} />
            {!ready && <small>Delete the Git markers and any text you don’t want to keep.</small>}
          </label>}
        </section>;
      })}
    </>}
    {details.length > 0 && <div className="cc-metadata">
      <h3>Skill details</h3>
      {mode === 'merge' && <div className="cc-tools">{(['local', 'cloud'] as const).map(source =>
        <button className="button" key={source} aria-pressed={metadata === source} disabled={busy} onClick={() => { changed(); setMetadata(source); }}>
          Use {source === 'cloud' ? 'Cloud' : 'local'} details</button>)}</div>}
      <table><thead><tr><th>Field</th><th>Local</th><th>Cloud</th><th>Result</th></tr></thead>
        <tbody>{details.map(k => <tr key={k}><th>{k}</th>{[local.metadata, cloud.metadata, resultMetadata].map((m, i) => <td key={i}>{String(m[k]) || '—'}</td>)}</tr>)}</tbody>
      </table>
    </div>}
    <div className="cc-result">
      <h3>Result compared with local</h3>
      <CompareText before={local.content} after={result} />
      {mode === 'local' ? <p>{view.variant ? 'Keep this customization connected to Core. Neither version will change.'
        : 'Keep the local version and pause incoming sync for this skill here. Turn “Sync on this machine” back on to resume.'}</p>
        : <p>{mode === 'copy' ? 'Keep the local skill and create a separate Cloud copy with the new name shown above.' : 'Save this version as a local draft.'} Review and approve it in Library when ready.</p>}
      {problem && problem !== blocked && <p role="status" className="cc-hint">{problem}</p>}
      <label className="cc-approve"><input type="checkbox" checked={approved} disabled={Boolean(problem) || busy}
        onChange={e => setApproved(e.target.checked)} />I reviewed and approve this result.</label>
    </div>
    {error && <InlineError error={error} />}
    <div className="modal-actions">
      <button className="button" disabled={saving} onClick={onClose}>Decide later</button>
      <button className="button primary" disabled={busy || !approved || Boolean(problem)} onClick={() => void save()}>
        {saving ? 'Saving…' : mode === 'local' ? 'Keep local' : mode === 'copy' ? 'Save separate draft' : 'Save local draft'}
      </button>
    </div>
  </div>;
}
