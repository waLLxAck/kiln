import { useEffect, useState } from 'react';
import type { SyncRow } from '../../../packages/cloud/sync';
import type { ConflictPreview } from '../../../packages/cloud/conflict-contract';
import { api } from './api';
import { InlineError, Modal } from './components';
import { CloudConflictEditor } from './CloudConflictEditor';
import './cloud-conflict.css';

export function CloudConflict({ row, onClose, onSaved, onOpenItem }: { row: Pick<SyncRow, 'itemId' | 'title'>; onClose: () => void; onSaved: () => void; /** Opens the skill in Library, where a version is approved. */ onOpenItem?: (itemId: string) => void }) {
  const [releaseId, select] = useState<string>();
  const [preview, show] = useState<ConflictPreview>();
  const [error, fail] = useState('');
  const [retry, reload] = useState(0);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true, token: string | undefined;
    const cancel = (token: string) => { void api('cloudConflict.cancel', { token }).catch(() => {}); };
    show(undefined);
    fail('');
    void api<ConflictPreview>('cloudConflict.preview', { itemId: row.itemId, releaseId }).then(view => {
      if (!active) { cancel(view.token); return; }
      token = view.token;
      show(view);
    }, e => { if (active) fail(e instanceof Error ? e.message : 'Could not compare these versions.'); });
    return () => { active = false; if (token) cancel(token); };
  }, [row.itemId, releaseId, retry]);
  // A conversation can outlast the review it began in. Its turns are kept, so the versions are read again and it goes on.
  const ask = (token: string, turn: { question?: string; conversationId?: string }) => api('cloudConflict.ask', { token, ...turn, confirm: true })
    .catch(error => { if (error instanceof Error && error.message.startsWith('PREVIEW_STALE')) reload(n => n + 1); throw error; });

  return <Modal full title={`Resolve changes to ${row.title}`} onClose={() => { if (!saving) onClose(); }}>
    {error && <><InlineError error={error} /><div className="modal-actions">
      <button className="button" onClick={onClose}>Decide later</button>
      <button className="button" onClick={() => reload(n => n + 1)}>Compare again</button>
    </div></>}
    {!error && !preview && <p role="status">Verifying skill versions…</p>}
    {preview && <CloudConflictEditor key={preview.token} view={preview} onSelect={select} onClose={onClose}
      onOpenItem={onOpenItem && (() => { onClose(); onOpenItem(row.itemId); })}
      talk={{ itemId: row.itemId, targetId: 'cloud', blocked: preview.askBlocked, canEdit: preview.canEdit, ask: turn => ask(preview.token, turn),
        accept: edit => api('cloudConflict.accept', { token: preview.token, ...edit, confirm: true }), onAccepted: onSaved }}
      onSuggest={hunk => api<{ text: string }>('cloudConflict.suggest', { token: preview.token, hunk, confirm: true })}
      onSave={async decision => {
        setSaving(true);
        try {
          await api('cloudConflict.save', { token: preview.token, decision, confirm: true });
          onSaved();
        } finally { setSaving(false); }
      }} />}
  </Modal>;
}
