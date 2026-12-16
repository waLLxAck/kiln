import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, RotateCcw, Send, Sparkles } from 'lucide-react';
import type { AgentJob, ChatResult } from '../../../packages/agent/service';
import type { Comparison } from '../../../packages/deployment/service';
import { comparisonFingerprint, type CompareResult } from '../../../packages/agent/compare';
import { activeRun } from '../../../packages/agent/run-notice';
import { api } from './api';
import { InlineError, providerName } from './components';
import { errorText } from './load-state';
import { Markdown } from './Markdown';
import type { Recommendation, SideAction } from './Compare';

/** How often the conversation is read again while a turn runs. */
const POLL_MS = 1000;
const sideName: Record<CompareResult['differences'][number]['side'], string> = { installed: 'Installed copy', library: 'Library', both: 'Both' };
const verdict: Record<Recommendation, string> = { installed: 'Keep the installed copy', library: 'Use the library version', either: 'Either version works' };

/** A turn that has not answered yet: its phase, and the last thing the agent did. */
function Working({ job }: { job: AgentJob }) {
  const last = job.steps.filter(s => s.kind !== 'status').at(-1);
  return <div className="explain-working" role="status"><Loader2 size={14} className="spin" /><div><span>{job.status === 'queued' ? 'Waiting for a free slot' : job.phase}</span>{last && <small>{last.text.split('\n')[0].slice(0, 120)}</small>}</div><button className="text-button" onClick={() => void api('agent.cancel', { id: job.id })}>Cancel</button></div>;
}

/**
 * "What changed?" beside a comparison: asks the user's agent CLI to read both versions and explain the difference in plain words,
 * with a recommended side and the button that takes it, then answers follow-up questions in the same session. The latest conversation
 * about this copy is shown when the dialog opens again; if either side changed since any of its turns, it is marked out of date. Each
 * turn reads the files as they are, so asking reads the comparison shown again too (`onRefresh`). The recommendation is reported up
 * so the matching card says Recommended.
 */
export function ExplainChanges({ itemId, targetId, place, comparison, onRefresh, onRecommendation, copyAction, libraryAction }: { itemId: string; targetId: string; place: string; comparison: Comparison; onRefresh: () => void; onRecommendation: (choice: Recommendation | null) => void; copyAction?: SideAction; libraryAction?: SideAction }) {
  const fingerprint = useMemo(() => comparisonFingerprint(comparison), [comparison]);
  const [turns, setTurns] = useState<AgentJob[] | null>(null);
  const [error, setError] = useState(''), [question, setQuestion] = useState(''), [sending, setSending] = useState(false);
  const load = useCallback(() => api<AgentJob[]>('agent.compareThread', { itemId, targetId }).then(setTurns), [itemId, targetId]);
  useEffect(() => { void load().catch(e => { setTurns([]); setError(errorText(e)); }); }, [load]);
  const active = Boolean(turns?.some(activeRun));
  useEffect(() => { if (!active) return; const timer = setInterval(() => void load().catch(() => {}), POLL_MS); return () => clearInterval(timer); }, [active, load]);
  // A turn that just finished may have taken minutes: read both versions again, so an answer about files changed meanwhile shows as out of date.
  const wasActive = useRef(false);
  useEffect(() => { if (wasActive.current && !active) onRefresh(); wasActive.current = active; }, [active]);
  // Every turn must be about the files shown: one asked after a change describes other files.
  const first = turns?.[0], stale = Boolean(turns?.some(turn => turn.compare?.fingerprint !== fingerprint));
  const result = first?.status === 'completed' && first.result && 'differences' in first.result ? first.result as CompareResult : undefined;
  useEffect(() => onRecommendation(result && !stale ? result.recommendation : null), [result?.recommendation, stale]);
  const ask = async (text?: string) => {
    setSending(true); setError('');
    try { await api('agent.compare', { itemId, targetId, label: place, ...(text ? { question: text, conversationId: first!.conversationId } : {}) }); if (text) setQuestion(''); onRefresh(); await load(); }
    catch (e) { setError(errorText(e)); onRefresh(); }
    finally { setSending(false); }
  };
  const action = result?.recommendation === 'installed' ? copyAction : result?.recommendation === 'library' ? libraryAction : undefined;
  const fresh = !first || stale || (!result && !activeRun(first));
  return <aside className="explain-panel" aria-label="What changed?">
    <h3><Sparkles size={15} />What changed?</h3>
    {fresh && <>
      {stale && <p className="notice warning small">The last explanation was about files that have changed since.</p>}
      {first && !stale && first.status !== 'completed' && <p className="error-box">{first.error || `The explanation ${first.status === 'cancelled' ? 'was cancelled' : 'did not finish'}.`}</p>}
      <p className="muted">Not sure which version to keep? Your agent reads both and explains the differences in plain words, then recommends one. Nothing is changed.</p>
      <button className="button primary" disabled={sending || active} onClick={() => void ask()}><Sparkles size={14} />{first ? 'Explain again' : 'What changed?'}</button>
    </>}
    {first && !stale && activeRun(first) && <Working job={first} />}
    {/* Out of date while a turn runs: it can still be cancelled. */}
    {stale && turns!.filter(activeRun).map(turn => <Working key={turn.id} job={turn} />)}
    {result && !stale && <>
      <p className="explain-summary">{result.summary}</p>
      <div className={`explain-verdict ${result.recommendation}`}>
        <b>{verdict[result.recommendation]}</b>
        <p>{result.why}</p>
        {result.lose && <p className="muted small">{result.lose}</p>}
        {action && <button className="button side-button" disabled={action.disabled} onClick={action.onChoose}>{result.recommendation === 'installed' ? 'Keep the installed copy' : 'Use the library version'}</button>}
      </div>
      {result.differences.length > 0 && <ul className="explain-differences">{result.differences.map((d, i) => <li key={i}><span className={`side-chip ${d.side}`}>{sideName[d.side]}</span><b>{d.title}</b><p>{d.detail}</p></li>)}</ul>}
      <div className="explain-thread">{turns!.slice(1).map(turn => <div key={turn.id} className="explain-turn">
        <p className="explain-question">{turn.question}</p>
        {activeRun(turn) ? <Working job={turn} /> : turn.status === 'completed' ? <Markdown>{(turn.result as ChatResult).reply}</Markdown> : <p className="error-box">{turn.error || `No answer: the run ${turn.status}.`}</p>}
      </div>)}</div>
      <form className="explain-ask" onSubmit={event => { event.preventDefault(); if (question.trim() && !sending && !active) void ask(question.trim()); }}>
        {/* Enter that confirms an input method's composition (Chinese, Japanese) is not a send. */}
        <textarea aria-label="Ask about these changes" rows={2} placeholder="Ask a follow-up, e.g. is the patch needed on my machine?" value={question} onChange={e => setQuestion(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
        <button className="icon-button" type="submit" aria-label="Ask" disabled={sending || active || !question.trim()}><Send size={15} /></button>
      </form>
      <p className="explain-meta muted small">{providerName[first!.provider]}{first!.model ? ` · ${first!.model}` : ''} · <button className="text-button" disabled={sending || active} onClick={() => void ask()}><RotateCcw size={12} />Explain again</button></p>
    </>}
    <InlineError error={error} />
  </aside>;
}
