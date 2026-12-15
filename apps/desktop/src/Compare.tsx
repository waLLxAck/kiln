import { useState } from 'react';
import { FileDiff, FolderOpen, Save } from 'lucide-react';
import type { ComparedFile, Comparison } from '../../../packages/deployment/service';
import { compareAge } from './compare-age';
import { api } from './api';
import { Modal } from './components';
import { LoadError, useLoad, Waiting } from './Loading';
import { LineDiff } from './Diff';
import { keepExplanation } from './KeepChanges';

/** The library side of a comparison: the item's current revision, named as a draft until it is approved. */
const librarySide = (approved: boolean) => approved ? 'the approved version' : 'the library draft';
const statusLabel = (status: ComparedFile['status'], library: string) => ({ same: 'identical', changed: 'changed', only_library: `only in ${library}`, only_installed: 'only in the installed copy' })[status];
const kb = (n: number | null) => n === null ? '' : n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;
const upper = (text: string) => text[0].toUpperCase() + text.slice(1);
function FileView({ file, library }: { file: ComparedFile; library: string }) {
  if (!file.text) return <p className="muted small">Binary file. {upper(library)} {kb(file.librarySize) || 'absent'} · installed copy {kb(file.installedSize) || 'absent'}.</p>;
  if (file.status === 'changed') return <LineDiff before={file.installed ?? ''} after={file.library ?? ''} names={{ before: 'the installed copy', after: library }} className="compare-diff" />;
  if (file.status === 'only_library') return <div className="diff compare-diff"><pre className="added">{file.library}</pre></div>;
  if (file.status === 'only_installed') return <div className="diff compare-diff"><pre className="removed">{file.installed}</pre></div>;
  return <div className="diff compare-diff"><pre>{file.library}</pre></div>;
}
/** Summary, file list and per-file diff for one skill folder against the library. Loads on mount; read-only. */
export function FolderComparison({ itemId, targetId }: { itemId: string; targetId: string }) {
  const [open, setOpen] = useState<string | null>(null);
  const reading = useLoad(async () => { const result = await api<Comparison>('deploy.compare', { itemId, targetId }); setOpen(result.files.find(f => f.status !== 'same')?.path ?? null); return result; }, [itemId, targetId]), data = reading.data;
  if (reading.error) return <LoadError error={reading.error} onRetry={reading.retry} />;
  if (!data) return <Waiting since={reading.since} label="Reading both versions">Reading both versions…</Waiting>;
  const differing = data.files.filter(f => f.status !== 'same');
  const count = (status: ComparedFile['status']) => data.files.filter(f => f.status === status).length;
  const age = compareAge(data), library = librarySide(data.approved);
  return <div className="compare">
    {data.linkedTo && <p className="muted small">A link to <code>{data.linkedTo}</code>: these are that folder’s files.</p>}
    <div className="compare-summary">{differing.length === 0 ? <b>Every file is identical to {library}.</b> : <><b>{differing.length} of {data.files.length} file{data.files.length === 1 ? '' : 's'} differ.</b>{count('changed') > 0 && <span>{count('changed')} changed</span>}{count('only_library') > 0 && <span>{count('only_library')} only in {library}</span>}{count('only_installed') > 0 &&<span>{count('only_installed')} only in folder</span>}</>}</div>
    {age && <p className={`compare-age ${age.newer}`}><b>{age.title}</b> {age.detail}</p>}
    {!data.exists && <p className="notice warning">The folder could not be read, so every file shows as only in {library}.</p>}
    <div className="compare-legend"><span className="removed">Only in the installed copy</span><span className="added">Only in {library}</span><span>Replacing with {library} removes red lines and adds green ones.</span></div>
    <ul className="compare-files">{data.files.map(file => <li key={file.path} className={file.status}><button className={`compare-file ${open === file.path ? 'open' : ''}`} onClick={() => setOpen(open === file.path ? null : file.path)}><FileDiff size={13} /><code>{file.path}</code><span className={`badge ${file.status === 'same' ? 'current' : file.status === 'changed' ? 'review' : file.status === 'only_library' ? 'create' : 'drifted'}`}>{statusLabel(file.status, library)}</span></button>{open === file.path && <FileView file={file} library={library} />}</li>)}</ul>
  </div>;
}
/**
 * The library version (approved, or a draft named as one) against an installed copy. `onKeep` is passed only for a copy edited outside Kiln or a different
 * copy (`canKeep`), and adds Keep these changes, which closes this dialog and continues with `useKeepChanges`.
 */
export function CompareDialog({ targetId, itemId, title, destination, onClose, onKeep }: { itemId: string; targetId: string; title: string; destination: string; onClose: () => void; onKeep?: () => void }) {
  return <Modal title="Library version vs installed copy" subtitle={title} onClose={onClose} wide>
    <code className="path-text">{destination}</code>
    <FolderComparison itemId={itemId} targetId={targetId} />
    {onKeep && <p className="notice">{keepExplanation}</p>}
    <div className="modal-actions"><button className="button" onClick={() => void api('desktop.revealPath', { path: destination })}><FolderOpen size={14} />Open folder</button>{onKeep && <button className="button" title={keepExplanation} onClick={onKeep}><Save size={14} />Keep these changes</button>}<button className="button primary" onClick={onClose}>Close</button></div>
  </Modal>;
}
