import { useContext, useEffect, useRef, useState } from 'react';
import type { SyncRow } from '../../../packages/cloud/sync';
import type { ConflictPreview } from '../../../packages/cloud/conflict-contract';
import { api } from './api';
import { InlineError, Modal } from './components';
import { CloudConflictEditor, isWaiting } from './CloudConflictEditor';
import { SkillCloud } from './CloudSkillApproval';
import './cloud-conflict.css';

/** The review the main process holds: its token, and what it is about. Reading the versions again replaces it, so reads and actions take turns. */
type Review = { token?: string; about?: string; problem?: unknown; reading?: Promise<void>; acting?: Promise<unknown>; read: () => Promise<void> };
/** Two reads of the same versions differ only in their token and in settings. */
const about = ({ token, canEdit, ...view }: ConflictPreview) => JSON.stringify(view);
const quiet = () => {};

export function CloudConflict({ row, onClose, onSaved, onOpenItem }: { row: Pick<SyncRow, 'itemId' | 'title'>; onClose: () => void; onSaved: () => void; /** Opens the skill in Library, where a version is approved. */ onOpenItem?: (itemId: string) => void }) {
  const [releaseId, select] = useState<string>();
  /** `key` changes with the versions, so choices made about them are kept until then. */
  const [preview, show] = useState<{ key: string; view: ConflictPreview }>();
  const [error, fail] = useState('');
  const [retry, reload] = useState(0);
  const [saving, setSaving] = useState(false);
  const review = useRef<Review>(null);
  const cloud = useContext(SkillCloud);
  useEffect(() => {
    let active = true;
    const cancel = (token: string) => { void api('cloudConflict.cancel', { token }).catch(quiet); };
    const held: Review = { read: () => held.reading ??= (async () => {
      await held.acting?.catch(quiet);
      if (!active) return;
      held.token = held.problem = undefined;
      try {
        const view = await api<ConflictPreview>('cloudConflict.preview', { itemId: row.itemId, releaseId });
        if (!active) { cancel(view.token); return; }
        held.token = view.token;
        const same = held.about === about(view);
        held.about = about(view);
        show(previous => ({ view, key: same && previous ? previous.key : view.token }));
      } catch (e) { held.problem = e; throw e; }
      finally { held.reading = undefined; }
    })() };
    review.current = held;
    show(undefined);
    fail('');
    held.read().catch(e => { if (active) fail(e instanceof Error ? e.message.replace(/^[A-Z_]+: /, '') : 'Could not compare these versions.'); });
    return () => { active = false; if (held.token) cancel(held.token); };
  }, [row.itemId, releaseId, retry]);
  /** Runs an action on the versions shown. After an ended review they are read again, so the next try goes through unless they changed. */
  function act<T>(call: (token: string) => Promise<T>): Promise<T> {
    const held = review.current!, shown = held.about, reading = held.reading;
    const acting = (async () => {
      await reading?.catch(quiet);
      if (held !== review.current || held.about !== shown) throw new Error('One of these versions has just changed. Check them again.');
      try { if (held.token) return await call(held.token); throw held.problem; }
      catch (error) { if (!held.token || error instanceof Error && error.message.startsWith('PREVIEW_STALE')) void held.read().catch(quiet); throw error; }
    })();
    held.acting = acting;
    return acting;
  }

  return <Modal full title={`Resolve changes to ${row.title}`} onClose={() => { if (!saving) onClose(); }}>
    {error && <><InlineError error={error} /><div className="modal-actions">
      <button className="button" onClick={onClose}>Decide later</button>
      <button className="button" onClick={() => reload(n => n + 1)}>Compare again</button>
    </div></>}
    {!error && !preview && <p role="status">Verifying skill versions…</p>}
    {preview && <CloudConflictEditor key={preview.key} view={preview.view} onSelect={select} onClose={onClose}
      onOpenItem={onOpenItem && (() => { onClose(); onOpenItem(row.itemId); })} onRefresh={() => void review.current?.read().catch(quiet)}
      talk={{ itemId: row.itemId, targetId: 'cloud', blocked: preview.view.askBlocked, canEdit: preview.view.canEdit, ask: turn => act(token => api('cloudConflict.ask', { token, ...turn, confirm: true })),
        accept: edit => act(token => api('cloudConflict.accept', { token, ...edit, confirm: true })), onAccepted: onSaved }}
      onSuggest={hunk => act(token => api<{ text: string }>('cloudConflict.suggest', { token, hunk, confirm: true }))}
      onSave={async decision => {
        setSaving(true);
        try {
          await act(token => api('cloudConflict.save', { token, decision, confirm: true }));
          onSaved();
          // Taking Kiln Cloud's current version leaves one step, so it opens right away. Closing it leaves Approve… in Kiln Cloud.
          if (decision.mode === 'cloud' && !isWaiting(preview.view)) void cloud.review(row.itemId);
        } finally { setSaving(false); }
      }} />}
  </Modal>;
}
