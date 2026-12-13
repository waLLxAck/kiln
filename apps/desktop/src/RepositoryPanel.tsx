import { useEffect, useState } from 'react';
import { Check, FolderGit2, Github, Lock, RefreshCw, Upload } from 'lucide-react';
import { api } from './api';
import { Badge, Modal } from './components';
import { RepositorySkillsDialog } from './Import';
import { RepositoriesDialog } from './Repositories';
import type { GitHubState } from '../../../packages/git/github';

type Props = { root: string; /** The library is a Kiln repository on GitHub. A local library's GitHub account is checked only when asked. */ github: boolean; perform: (action: () => Promise<unknown>, message?: string) => Promise<void>; refresh: () => Promise<void>; /** Opens the setup screen: sign-in, create or connect a Kiln repository. */ onSetup: () => void; onMessage: (message: string) => void };
type Infra = { hash: string; version: number; files: { relative: string; operation: string; blocked: boolean }[] };
/**
 * GitHub identity, standard-layout status, importing skills as drafts, and infrastructure updates. Creating or switching repositories
 * goes through setup. For a local library, opening Settings doesn't run GitHub CLI (it goes to github.com); Refresh does.
 */
export function RepositoryPanel({ root, github, perform, refresh, onSetup, onMessage }: Props) {
  const [checking, setChecking] = useState(false);
  const [state, setState] = useState<GitHubState | null>(null), [standard, setStandard] = useState<{ standard: boolean; infrastructureVersion: number; current: boolean } | null>(null);
  const [dialog, setDialog] = useState<'' | 'repository' | 'infrastructure' | 'browse' | 'mine'>('');
  const [infra, setInfra] = useState<Infra | null>(null);
  const reload = async (withGitHub = true) => { setChecking(true); try { await Promise.all([withGitHub ? api<GitHubState>('github.status').then(setState) : null, api<typeof standard>('repository.status').then(setStandard)]); } finally { setChecking(false); } };
  useEffect(() => { setState(null); void reload(github).catch(() => {}); }, [root, github]);
  const imported = (summary: string) => { setDialog(''); onMessage(summary); void refresh(); };
  return <section className="settings-card github-card"><div className="section-heading"><h3><Github size={19} />GitHub & standard repository</h3><button className="icon-button" aria-label="Refresh GitHub connection" onClick={() => void perform(() => reload())}><RefreshCw size={15} className={checking ? 'spin' : ''} /></button></div>
    {!state ? <p className="muted">{checking && github ? 'Checking GitHub…' : github ? '' : 'This library is local, so Kiln doesn’t check GitHub for it. Refresh checks your GitHub CLI sign-in now.'}</p> : state.authenticated ? <><div className="github-identity"><span className="github-avatar"><Github size={21} /></span><div><b>{state.login}</b><small>Connected through GitHub CLI · credentials stay in its keyring</small></div><Badge status="connected" /></div>{state.repo && <div className="connected-repo"><FolderGit2 size={18} /><div><b>{state.repo.nameWithOwner}</b><small>{state.repo.isPrivate ? 'Private' : 'Public'} · {state.repo.defaultBranchRef?.name ?? 'No default branch'}</small></div>{state.repo.isPrivate && <Lock size={14} />}</div>}</> : <><p>{state.error}</p></>}
    <div className="standard-state"><Check size={15} /><span>{standard?.standard ? `Kiln standard v1 · infrastructure v${standard.infrastructureVersion}` : 'This library has not adopted the shared repository infrastructure.'}</span></div>
    <div className="wrap-actions"><button className="button" onClick={onSetup}><FolderGit2 size={15} />Create or connect a Kiln repository…</button><button className="button" onClick={() => setDialog('repository')}><Upload size={15} />Import from a skills repository…</button><button className="button" onClick={() => setDialog('browse')}><Github size={15} />Browse skill repositories…</button><button className="button" onClick={() => setDialog('mine')}><Github size={15} />Scan my GitHub repositories…</button><button className="button" onClick={() => void perform(async () => { setInfra(await api('repository.infrastructurePlan')); setDialog('infrastructure'); })}>Review infrastructure update</button></div>
    <p className="muted small">{github ? 'Your Kiln repository holds only what Kiln approves. Skills installed on this machine or kept in another repository come in as drafts; approve the ones you want on GitHub.' : 'Skills installed on this machine or kept in a repository come in as drafts; approve the ones you want to install.'}</p>
    {dialog === 'repository' && <RepositorySkillsDialog onClose={() => setDialog('')} onDone={imported} />}
    {(dialog === 'browse' || dialog === 'mine') && <RepositoriesDialog start={{ view: dialog }} onClose={() => setDialog('')} onDone={summary => imported(summary)} />}
    {dialog === 'infrastructure' && infra && <Modal title="Standard infrastructure update" subtitle={`Kiln infrastructure v${infra.version}. Skill content is outside this update.`} onClose={() => setDialog('')}><div className="file-preview-list">{infra.files.map(file => <div key={file.relative}><code>{file.relative}</code><Badge status={file.blocked ? 'blocked' : file.operation} /></div>)}</div><div className="modal-actions"><button className="button primary" disabled={infra.files.some(f => f.blocked)} onClick={() => void perform(async () => { await api('repository.upgrade', { expect: infra.hash, confirm: true }); await reload(); setDialog(''); }, 'Standard infrastructure updated')}>Apply reviewed update</button></div></Modal>}
  </section>;
}
