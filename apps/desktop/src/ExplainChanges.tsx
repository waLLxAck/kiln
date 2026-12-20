import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FilePen, Loader2, RotateCcw, Send, Sparkles } from 'lucide-react';
import type { AgentJob, ChatResult } from '../../../packages/agent/service';
import type { Comparison } from '../../../packages/deployment/service';
import { comparisonFingerprint, type CompareResult } from '../../../packages/agent/compare';
import { activeRun } from '../../../packages/agent/run-notice';
import { api } from './api';
import { InlineError, providerName } from './components';
import { errorText } from './load-state';
import { Markdown } from './Markdown';
import type { Recommendation, SideAction } from './Compare';
import { TuneReview } from './Score';

/** How often the conversation is read again while a turn runs. */
const POLL_MS = 1000;
/** What the panel calls the two sides: an installed copy and the library, or this machine's version and Kiln Cloud's. `base` is the one an edit starts from. */
type Words = { side: Record<CompareResult['differences'][number]['side'], string>; verdict: Record<Recommendation, string>; base: string };
const words: Record<'copy' | 'cloud', Words> = {
  copy: { side: { installed: 'Installed copy', library: 'Library', both: 'Both' }, verdict: { installed: 'Keep the installed copy', library: 'Use the library version', either: 'Either version works' }, base: 'the library version' },
  cloud: { side: { installed: 'This machine', library: 'Kiln Cloud', both: 'Both' }, verdict: { installed: 'Keep this machine’s version', library: 'Use the Kiln Cloud version', either: 'Either version works' }, base: 'this machine’s version' },
};
/** The conversation about one comparison: the item and what it is compared with, under which its turns are kept, and how to ask. */
export type Conversation = {
  itemId: string; targetId: string;
  ask: (turn: { question?: string; conversationId?: string }) => Promise<unknown>;
  /** Why nothing can be asked about these versions. */
  blocked?: string;
  /** Skills: whether What changed? may edit; absent for other kinds. */
  canEdit?: boolean;
  /** Re-reads the library once an edited version is saved. */
  onSaved?: () => Promise<void> | void;
  /** Saves an edited version some other way than as a plain draft, and what follows instead of `onSaved`. */
  accept?: (edit: { id: string; summary: string }) => Promise<unknown>; onAccepted?: () => void;
};

/** What the agent's edits came to: an edited version to review, or why there is none. */
function EditedVersion({ proposal, base, onReview }: { proposal: NonNullable<AgentJob['proposal']>; base: string; onReview: () => void }) {
  if (proposal.state === 'ready') return <div className="explain-edited"><FilePen size={15} /><div><b>Edited version ready</b><small>{proposal.changes.length} file{proposal.changes.length === 1 ? '' : 's'} differ from {base}. Nothing is saved until you accept it.</small></div><button className="button primary" onClick={onReview}>Review and save as draft</button></div>;
  if (proposal.state === 'invalid') return <p className="notice warning small">No edited version to save: {proposal.problem}</p>;
  if (proposal.state === 'unchanged') return <p className="muted small">The edited version is the same as {base}.</p>;
  if (proposal.state === 'discarded') return <p className="muted small">Edited version discarded.</p>;
  return null;
}

/** A turn that has not answered yet: its phase, and the last thing the agent did. */
function Working({ job }: { job: AgentJob }) {
  const last = job.steps.filter(s => s.kind !== 'status').at(-1);
  return <div className="explain-working" role="status"><Loader2 size={14} className="spin" /><div><span>{job.status === 'queued' ? 'Waiting for a free slot' : job.phase}</span>{last && <small>{last.text.split('\n')[0].slice(0, 120)}</small>}</div><button className="text-button" onClick={() => void api('agent.cancel', { id: job.id })}>Cancel</button></div>;
}

/**
 * The switch that lets What changed? edit skills, under its panel and in Settings. It is this machine's choice: the run then writes files
 * and runs commands in its own folder, as Tune does (Codex on Windows has no sandbox there).
 */
export function CompareEditsSwitch({ on, hint = true }: { on: boolean; hint?: boolean }) {
  const [value, setValue] = useState(on), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => setValue(on), [on]);
  const change = async (next: boolean) => {
    setBusy(true); setError(''); setValue(next);
    try { await api('desktop.compareEdits', { on: next }); }
    catch (e) { setValue(!next); setError(errorText(e)); }
    finally { setBusy(false); }
  };
  return <div className="explain-edits">
    <label className="check-row"><input type="checkbox" checked={value} disabled={busy} onChange={e => void change(e.target.checked)} /><span>What changed? can edit</span></label>
    {hint && <small className="muted">Ask it to change a skill and it builds an edited version, which you review and save as a draft. It can then write files and run commands in its own folder, as Tune does. Claude Code’s commands are not confined to that folder{navigator.platform.startsWith('Win') ? ', and Codex on Windows runs without a sandbox' : ''}.</small>}
    <InlineError error={error} />
  </div>;
}

/**
 * "What changed?" beside a comparison: asks the user's agent CLI to read both versions and explain the difference in plain words,
 * with a recommended side and the button that takes it, then answers follow-up questions in the same session. The latest conversation
 * about these versions (`talk`) is shown when the dialog opens again; if either side changed since any of its turns, it is marked out of date. Each
 * turn reads the files as they are, so asking reads the comparison shown again too (`onRefresh`). The recommendation is reported up
 * so the matching card says Recommended. For a skill (`talk.canEdit` given) the agent can also edit, when the switch under the panel is on:
 * the latest turn's edited version is reviewed in Tune's review and saved as a draft (`onSaved` re-reads the library).
 */
export function ExplainChanges({ talk, place, comparison, onRefresh, onRecommendation, copyAction, libraryAction }: { talk: Conversation; place: string; comparison: Comparison; onRefresh?: () => void; onRecommendation: (choice: Recommendation | null) => void; copyAction?: SideAction; libraryAction?: SideAction }) {
  const { itemId, targetId, canEdit, onSaved } = talk, { side: sideName, verdict, base } = words[comparison.cloud ? 'cloud' : 'copy'];
  const fingerprint = useMemo(() => comparisonFingerprint(comparison), [comparison]);
  const [turns, setTurns] = useState<AgentJob[] | null>(null);
  const [error, setError] = useState(''), [question, setQuestion] = useState(''), [sending, setSending] = useState(false), [reviewing, setReviewing] = useState<string | null>(null);
  const load = useCallback(() => api<AgentJob[]>('agent.compareThread', { itemId, targetId }).then(setTurns), [itemId, targetId]);
  useEffect(() => { void load().catch(e => { setTurns([]); setError(errorText(e)); }); }, [load]);
  const active = Boolean(turns?.some(activeRun));
  useEffect(() => { if (!active) return; const timer = setInterval(() => void load().catch(() => {}), POLL_MS); return () => clearInterval(timer); }, [active, load]);
  // A turn that just finished may have taken minutes: read both versions again, so an answer about files changed meanwhile shows as out of date.
  const wasActive = useRef(false);
  useEffect(() => { if (wasActive.current && !active) onRefresh?.(); wasActive.current = active; }, [active]);
  // Every turn must be about the files shown: one asked after a change describes other files.
  const first = turns?.[0], stale = Boolean(turns?.some(turn => turn.compare?.fingerprint !== fingerprint));
  const result = first?.status === 'completed' && first.result && 'differences' in first.result ? first.result as CompareResult : undefined;
  useEffect(() => onRecommendation(result && !stale ? result.recommendation : null), [result?.recommendation, stale]);
  const ask = async (text?: string) => {
    setSending(true); setError('');
    try { await talk.ask(text ? { question: text, conversationId: first!.conversationId } : {}); if (text) setQuestion(''); onRefresh?.(); await load(); }
    catch (e) { setError(errorText(e)); onRefresh?.(); }
    finally { setSending(false); }
  };
  const action = result?.recommendation === 'installed' ? copyAction : result?.recommendation === 'library' ? libraryAction : undefined;
  // The conversation's latest edited version. Saved, it is the library side now: the comparison then shows it against the copy, and
  // the explanation is about the files before it, so the panel says so instead of calling it out of date.
  const edited = turns?.filter(turn => turn.proposal).at(-1), proposal = edited?.proposal;
  const saved = proposal?.state === 'accepted' && proposal.revision === comparison.revision;
  const fresh = !first || stale || (!result && !activeRun(first));
  const editing = canEdit === true;
  const offer = edited && proposal && !active ? <EditedVersion proposal={proposal} base={base} onReview={() => setReviewing(edited.id)} /> : null;
  // Saved: the library is read again so its install button sends the new revision. A failed read is said, not left unhandled.
  const accepted = talk.onAccepted ?? (() => { onRefresh?.(); void Promise.resolve(onSaved?.()).catch(e => setError(`Saved as a draft, but the library could not be read again (${errorText(e)}). Refresh the library before installing it.`)); });
  return <aside className="explain-panel" aria-label="What changed?">
    <h3><Sparkles size={15} />What changed?</h3>
    {fresh && <>
      {saved ? comparison.cloud
        ? <div className="notice small explain-saved"><b>Your edited version is now this machine’s draft.</b><span>Approve it in Library to use and share it.</span></div>
        : <div className="notice small explain-saved"><b>Your edited version is now the library draft.</b><span>{libraryAction ? `${libraryAction.label} puts it in ${place || 'this folder'}.` : 'Approve it to install it.'}</span>{libraryAction && <button className="button side-button" disabled={libraryAction.disabled} onClick={libraryAction.onChoose}>{libraryAction.label}</button>}</div>
        : stale && <p className="notice warning small">The last explanation was about files that have changed since.</p>}
      {first && !stale && first.status !== 'completed' && <p className="error-box">{first.error || `The explanation ${first.status === 'cancelled' ? 'was cancelled' : 'did not finish'}.`}</p>}
      {talk.blocked ? <p className="muted">{talk.blocked}</p> : <>
      <p className="muted">Not sure which version to keep? Your agent reads both and explains the differences in plain words, then recommends one. {editing ? 'Ask it to change something and it builds an edited version for you to review.' : 'Nothing is changed.'}</p>
      <button className="button primary" disabled={sending || active} onClick={() => void ask()}><Sparkles size={14} />{first ? 'Explain again' : 'What changed?'}</button></>}
    </>}
    {first && !stale && activeRun(first) && <Working job={first} />}
    {/* Out of date while a turn runs: it can still be cancelled. */}
    {stale && turns!.filter(activeRun).map(turn => <Working key={turn.id} job={turn} />)}
    {/* The explanation is out of date once the installed copy changes, but an edited version built on a library version that has not
        changed can still be reviewed and saved; Kiln refuses it once the library has moved on. */}
    {stale && !saved && proposal?.state === 'ready' && offer}
    {result && !stale && <>
      <p className="explain-summary">{result.summary}</p>
      <div className={`explain-verdict ${result.recommendation}`}>
        <b>{verdict[result.recommendation]}</b>
        <p>{result.why}</p>
        {result.lose && <p className="muted small">{result.lose}</p>}
        {action && <button className="button side-button" disabled={action.disabled} onClick={action.onChoose}>{verdict[result.recommendation]}</button>}
      </div>
      {result.differences.length > 0 && <ul className="explain-differences">{result.differences.map((d, i) => <li key={i}><span className={`side-chip ${d.side}`}>{sideName[d.side]}</span><b>{d.title}</b><p>{d.detail}</p></li>)}</ul>}
      <div className="explain-thread">{turns!.slice(1).map(turn => <div key={turn.id} className="explain-turn">
        <p className="explain-question">{turn.question}</p>
        {activeRun(turn) ? <Working job={turn} /> : turn.status === 'completed' ? <Markdown>{(turn.result as ChatResult).reply}</Markdown> : <p className="error-box">{turn.error || `No answer: the run ${turn.status}.`}</p>}
      </div>)}</div>
      {/* Hidden while a turn runs: it may be changing the edited version. */}
      {offer}
      <form className="explain-ask" onSubmit={event => { event.preventDefault(); if (question.trim() && !sending && !active) void ask(question.trim()); }}>
        {/* Enter that confirms an input method's composition (Chinese, Japanese) is not a send. */}
        <textarea aria-label="Ask about these changes" rows={2} placeholder="Ask a follow-up, e.g. is the patch needed on my machine?" value={question} onChange={e => setQuestion(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
        <button className="icon-button" type="submit" aria-label="Ask" disabled={sending || active || !question.trim()}><Send size={15} /></button>
      </form>
      <p className="explain-meta muted small">{providerName[first!.provider]}{first!.model ? ` · ${first!.model}` : ''} · <button className="text-button" disabled={sending || active} onClick={() => void ask()}><RotateCcw size={12} />Explain again</button></p>
    </>}
    <InlineError error={error} />
    {canEdit !== undefined && !talk.blocked && <CompareEditsSwitch on={canEdit} />}
    {reviewing && <TuneReview jobId={reviewing} source="compare" accept={talk.accept} onClose={() => { setReviewing(null); void load().catch(() => {}); }} onAccepted={accepted} />}
  </aside>;
}
