import { useSkillApproval } from './CloudSkillApproval';
import { skillLocation, skillLocationLabel, targetSkillLabel, targetSkillsFolder, sharedSkillReaders, compatibilityChecked } from '../../../packages/providers/skill-locations';
import { agentFolder } from '../../../packages/domain/agent-folder';
import { useContext, useState } from 'react';
import { Check, CircleArrowUp, Download, FileDiff, FolderOpen, Link2, Settings, TriangleAlert } from 'lucide-react';
import type { Installation, Item, Provider, ProviderId, Snapshot, Target } from '../../../packages/protocol/schema';
import { api } from './api';
import { approvesOnInstall, Badge, InlineError, Modal, providerName, PublishesToGitHub } from './components';
import { ChooseVersion, type SideAction } from './Compare';
import { updateMessage, type UpdateResult } from './InstallUpdates';
import { keepCopy, KeptDialog, plain, type KeepResult } from './KeepChanges';
import { useCloudOverview } from './cloud-overview';

import { personalTarget } from './skill-folders';
export { personalTarget };
/** `outdated`: Kiln installed the copy, it is unchanged since, and a newer revision is approved. */
export type SkillState = 'off' | 'on' | 'outdated' | 'linked' | 'found' | 'differs' | 'drifted';
export function skillState(item: Item, target: Target, installations: Installation[]): { state: SkillState; installation?: Installation } {
  const installation = installations.find(i => i.itemId === item.id && i.targetId === target.id);
  if (!installation) return { state: 'off' };
  if (installation.state === 'installed') return { state: installation.outdated ? 'outdated' : 'on', installation };
  if (installation.state === 'drifted') return { state: 'drifted', installation };
  if (installation.linked) return { state: 'linked', installation };
  return { state: installation.matches ? 'found' : 'differs', installation };
}
const stateHint: Record<SkillState, string> = {
  off: 'Not in this folder. Click to install the approved version.',
  on: 'Installed by Kiln and identical to the approved version. Click to remove.',
  outdated: 'Installed by Kiln and unchanged since, but a newer version is approved. Click to update it or remove it.',
  linked: 'A link (junction) points somewhere else. Click to remove the link or replace it with a real copy.',
  found: 'An identical copy exists that Kiln does not manage yet. Click to let Kiln manage or remove it.',
  differs: 'The installed copy differs from the approved version. Click to replace or remove it.',
  drifted: 'Installed by Kiln, then edited outside Kiln. Click to reinstall the approved version or remove.',
};
/** The personal locations an item gets a toggle for: Agents and Claude for a skill, its own client for an agent definition. */
function toggleLocations(item: Item, providers: Provider[], targets: Target[]) {
  return providers.filter(p => item.kind === 'agent' ? p.id === item.agent?.provider : p.id !== 'copilot').map(p => ({ provider: p, target: personalTarget(targets, providers, p.id) })).filter(l => l.target) as { provider: Provider; target: Target }[];
}
export const toggleTargets = (item: Item, providers: Provider[], targets: Target[]) => toggleLocations(item, providers, targets).map(l => l.target);
/** Separate personal copies, listed in their own disclosure under the toggles. */
export const clientSpecific = (item: Item, copy: Installation) => item.kind === 'skill' && copy.scope !== 'project' && (copy.location === 'codex' || copy.location === 'copilot' || copy.location === 'custom');
/** Primary folders stay visible; client-specific copies are available on demand. */
export function SkillToggles({ item, providers, snapshot, installations, onToggle, onSetup }: { item: Item; providers: Provider[]; snapshot: Snapshot; installations: Installation[]; onToggle: (provider: ProviderId, targetId?: string) => void; onSetup: () => void }) {
  const locations = toggleLocations(item, providers, snapshot.targets);
  const extras = installations.filter(i => i.itemId === item.id && clientSpecific(item, i));
  const extraTargets = item.kind === 'skill' ? snapshot.targets.filter(t => t.scope === 'personal' && (t.provider === 'copilot' || t.skillFolder)) : [];
  const toggle = (provider: Provider, target: Target) => {
    const { state } = skillState(item, target, installations);
    return <button key={target.id} className={`skill-toggle ${state}`} title={`${stateHint[state]} ${target.root}/${item.kind === 'agent' ? agentFolder(target.provider, target.scope) : targetSkillsFolder(target)}`} aria-pressed={state !== 'off'} onClick={() => onToggle(provider.id, target.id)}>
      {state === 'on' ? <Check size={14} /> : state === 'linked' ? <Link2 size={14} /> : state === 'off' ? <Download size={14} /> : state === 'outdated' ? <CircleArrowUp size={14} /> : <TriangleAlert size={14} />}<span>{item.kind === 'agent' ? provider.label : targetSkillLabel(target)}</span><small>{state === 'off' ? 'Install' : state === 'on' ? 'Installed' : state === 'outdated' ? 'Update' : state === 'found' ? 'found' : state === 'linked' ? 'linked' : state === 'differs' ? 'differs' : 'edited'}</small>
    </button>;
  };
  return <div className="installation-locations"><div className="skill-toggles" role="group" aria-label="Installed for">{locations.map(({ provider, target }) => toggle(provider, target))}{!locations.length && <button className="button" onClick={onSetup}><Settings size={15} />Set up install locations</button>}</div>
    {item.kind === 'skill' && <details className="other-copies"><summary>Client-specific copies{extras.length ? ` (${extras.length})` : ''}</summary><p className="small muted">These are separate folders. Codex and Copilot can also read the shared Agents installation. Folder presence does not prove a client has loaded it.</p><div className="skill-toggles">{extraTargets.map(target => toggle(providers.find(p => p.id === target.provider)!, target))}</div>{extras.map(copy => <div key={copy.destination}><b>{copy.location === 'custom' ? extraTargets.find(t => t.id === copy.targetId)?.name ?? skillLocationLabel.custom : skillLocationLabel[copy.location!]}</b><span className="muted small"> · {copy.linked ? 'linked' : copy.matches ? 'matches library' : 'differs from library'}</span><code className="path-text">{copy.destination}</code></div>)}{!extras.length && <p className="small muted">No client-specific copies found in the configured homes or projects.</p>}<button className="text-button" onClick={onSetup}>Manage locations in Settings</button></details>}
  </div>;
}

export function SkillLocationSettings({ providers, targets, onSet }: { providers: Provider[]; targets: Target[]; onSet: (provider: Provider, on: boolean, native?: boolean) => void }) {
  const row = (provider: Provider, native = false) => {
    const target = personalTarget(targets, providers, provider.id, native);
    const shape = target ?? { provider: provider.id, scope: 'personal' as const, skillFolder: native ? '.codex/skills' as const : undefined };
    const root = target?.root ?? provider.personalRoot;
    return <div className="check-row location-row" key={`${provider.id}-${native}`}><input aria-label={`Manage ${skillLocationLabel[skillLocation(shape)]}`} type="checkbox" checked={Boolean(target)} onChange={e => onSet(provider, e.target.checked, native)} /><div><b>{skillLocationLabel[skillLocation(shape)]}</b><small className="location-kind">Skills</small><code className="path-text">{root}/{targetSkillsFolder(shape)}</code>{!native && <><small className="location-kind">{provider.label} agent definitions · client-specific</small><code className="path-text">{root}/{agentFolder(provider.id, 'personal')}</code></>}</div></div>;
  };
  return <><p>Skills and agent definitions in checked folders appear in your library automatically as drafts, ready for you to review and approve. Kiln checks when it opens, as files arrive, and when you refresh the library. Original files stay in place.</p>{providers.filter(p => p.id !== 'copilot').map(p => row(p))}<p className="small muted">Agents is shared by Codex, Copilot, Cursor and other clients. Claude folders can also be read by some other clients. These labels describe locations, not exclusive access.</p><details><summary>Clients that read .agents/skills</summary><p className="small muted">Checked {compatibilityChecked}. Client versions, disabled skills, workspace trust and folder precedence affect what is loaded.</p><ul>{sharedSkillReaders.map(reader => <li key={reader.name}><a href={reader.url} target="_blank" rel="noreferrer">{reader.name}</a> — {reader.note}</li>)}</ul><p className="small muted">The <a href="https://github.com/vercel-labs/skills/blob/main/src/agents.ts" target="_blank" rel="noreferrer">skills installer registry</a> also uses this project convention for Antigravity, Antigravity CLI, Cline, Deep Agents, Dexto, Firebender, Loaf, Replit and PromptScript. Their personal-folder loading is not verified here.</p></details><details><summary>Client-specific locations</summary><p className="small muted">Optional separate copies. A missing folder does not mean skills are unavailable to that client. Codex’s .codex/skills folder is also used by older clients and installers.</p>{providers.filter(p => p.id === 'codex').map(p => row(p, true))}{providers.filter(p => p.id === 'copilot').map(p => row(p))}</details></>;
}
/** Explains exactly what will happen in the agent folder before installing or removing. */
export function SkillInstallDialog({ item, provider, target, installations, approved, settings, onClose, onDone, reload, compare = false }: { item: Item; provider: Pick<Provider, 'id' | 'label'>; target: Target; installations: Installation[]; approved: boolean; settings?: Snapshot['settings']; onClose: () => void; onDone: (message: string) => void; /** Re-reads the library when Keep finds the item changed meanwhile. */ reload?: () => Promise<void>; /** Opened by Compare: the comparison shows at once. */ compare?: boolean }) {
  const { state, installation } = skillState(item, target, installations);
  const github = useContext(PublishesToGitHub);
  // Project copies name their project, since every project has its own Claude or Agents folder.
  const label = `${target.scope === 'project' ? `${target.name} · ` : ''}${item.kind === 'agent' ? provider.label : targetSkillLabel(target)}`;
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  // Kiln installed it here, then the folder was moved or deleted outside Kiln. Cloud sync lists it until someone decides.
  const { rows } = useCloudOverview();
  const missing = state === 'off' && Boolean(rows.get(item.id)?.missing.some(m => m.targetId === target.id));
  // A link to a folder holding another version (another client's own skills folder, say): replacing it changes what the client runs.
  const linkDiffers = state === 'linked' && !installation?.matches;
  // Another installer may also have put a link where Kiln installed a folder: choosing then replaces or removes only the link.
  const link = Boolean(installation?.linked);
  // A "differs" or "drifted" verdict, or such a link, is a choice between two versions: the dialog shows both side by side, each
  // with the button that keeps it. Other states can show the comparison on request.
  const choosing = state === 'differs' || state === 'drifted' || linkDiffers;
  const [comparing, setComparing] = useState(compare);
  const destination = installation?.destination ?? (item.kind === 'agent' ? `${target.root}/${agentFolder(target.provider, target.scope)}/${item.agent?.filename}`
    : target.skillFolder === 'custom' ? target.root : `${target.root}/${targetSkillsFolder(target)}`);
  const run = async (action: () => Promise<{ method?: string; destination: string; note?: string }>, message: string) => { setBusy(true); setError(''); try { const result = await action(); onDone(message.replace('{method}', result.method ?? '') + (result.note ?? '')); } catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); } };
  const install = (replace = false) => run(async () => {
    const { value, note } = await approval.approve(() => api<{ method: string; destination: string }>('skills.install', {
      itemId: item.id, targetId: target.id, expectRevision: item.revision, replace, confirm: true,
    }));
    return { ...value, note };
  }, `${item.title}: {method} for ${label}. Start a new client session to use it.`);
  const forget = () => run(() => api('skills.remove', { itemId: item.id, targetId: target.id, confirm: true }), `${item.title}: Kiln no longer expects a copy in ${label}. The item stays in your library.`);
  const remove = (force = false) => run(() => api('skills.remove', { itemId: item.id, targetId: target.id, force, confirm: true }), `${item.title} removed from ${label} ({method}). The item stays in your library.`);
  const reveal = () => void api('desktop.revealPath', { path: destination }).catch(e => setError(String(e)));
  const update = () => run(async () => ({ destination, method: updateMessage(item.title, await api<UpdateResult>('skills.update', { itemId: item.id, targetId: target.id })) }), '{method}');
  const [kept, setKept] = useState<KeepResult | null>(null);
  // What changed? saved an edited version: the library is read again so the install buttons send the new revision. A failed read stays
  // said here, outside the comparison, which may no longer show the panel (the draft can match the copy), with a way to try again.
  const [unread, setUnread] = useState('');
  const reread = () => (reload?.() ?? Promise.resolve()).then(() => setUnread(''), e => setUnread(plain(e)));
  const keep = async () => { setBusy(true); setError(''); try { setKept(await keepCopy(item, target.id, reload)); } catch (e) { setError(plain(e)); setBusy(false); } };
  const approval = useSkillApproval(!kept && !approved && state !== 'on' && state !== 'outdated' ? item : undefined, busy);
  if (kept) return <KeptDialog item={item} targetId={target.id} result={kept} installations={installations} onDone={onDone} />;
  const titles: Record<SkillState, string> = { off: `Install for ${label}`, on: `Remove from ${label}`, outdated: `Update available in ${label}`, linked: `Linked copy in ${label}`, found: `Existing copy in ${label}`, differs: `Different version in ${label}`, drifted: `Edited copy in ${label}` };
  const keepAction: SideAction = { label: 'Keep this version', disabled: busy, onChoose: () => void keep(),
    note: link ? 'Saved as a new draft of this skill. Approving it next puts a real copy here in place of the link.' : 'Saved as a new draft of this skill; the folder stays as it is. You approve the draft next.' };
  const useAction: SideAction = { label: 'Use this version', disabled: busy || !approval.ready, onChoose: () => void install(!link),
    note: `${link ? 'Replaces the link with a real copy of this version; the folder it points to is left alone.' : `The ${state === 'drifted' ? 'edited' : 'installed'} copy is set aside (kept, not deleted) and this version is written in its place.`}${approved ? '' : ' Approves this draft first.'}` };
  const comparable = Boolean(installation) || compare;
  return <Modal title={missing ? `Missing copy in ${label}` : titles[state === 'drifted' && link ? 'linked' : state]} subtitle={item.title} onClose={onClose} full={choosing || comparing}>
    <code className="path-text">{destination}</code>
    {state === 'off' && <>{missing ? <p>Kiln installed this skill here, then the folder was moved or deleted outside Kiln. Install it again to put the approved version back, or forget it if you removed it on purpose: Kiln stops expecting a copy here.</p>
      : <p>{item.kind === 'agent' ? 'Kiln copies the agent definition to this file.' : 'Kiln creates a folder here using the name in SKILL.md and copies the skill into it.'} Clients that read this location can use it in new sessions.</p>}{!approved && <p className="notice">{approvesOnInstall(github && !approval.received)}</p>}</>}
    {state === 'on' && <p>The installed copy is deleted. Your library keeps the item, its history and approvals, and you can install it again later.</p>}
    {state === 'linked' && !linkDiffers && <p>This entry is a link to a folder elsewhere on this machine, probably created by another installer. Removing deletes only the link; the folder it points to is untouched. Replacing it puts the approved version here as a real copy managed by Kiln.</p>}
    {(linkDiffers || (state === 'drifted' && link)) && <p>This entry is a link to another folder on this machine, probably made by another installer, and that folder holds a different version. Choose the version to keep. Remove link deletes only the link.</p>}
    {state === 'found' && <p>These files are byte-for-byte the same as the approved version, but Kiln did not put them there. Letting Kiln manage the folder records ownership without rewriting anything, so future updates and removal work from here.</p>}
    {state === 'outdated' && <p>Kiln installed this copy and it has not been changed since, but a newer version is approved. Updating writes the approved version over it; the install receipt keeps the previous files, so it can be rolled back.</p>}
    {state === 'differs' && <p>This folder holds a different version from your library. Choose the version to keep.</p>}
    {state === 'drifted' && !link && <p>Kiln installed this skill here, and the copy was edited afterwards. Choose the version to keep.</p>}
    {/* Above the comparison: the side buttons approve and publish with these choices. */}
    {approval.fields}
    {unread && <div className="notice warning small" role="alert">Saved as a draft, but the library could not be read again: {unread} <button className="text-button" onClick={() => void reread()}>Try again</button></div>}
    {comparable && !choosing && <button className="text-button" aria-expanded={comparing} onClick={() => setComparing(!comparing)}><FileDiff size={14} />{comparing ? 'Hide file comparison' : 'Compare the installed copy with the approved version'}</button>}
    {/* Opened by Compare without a copy (deleted outside Kiln): every file shows as only in the library. */}
    {comparable && (choosing || comparing) && <ChooseVersion key={item.revision} itemId={item.id} targetId={target.id} place={label} explain={choosing} copyAction={choosing ? keepAction : undefined} libraryAction={choosing ? useAction : undefined} canEdit={item.kind === 'skill' ? Boolean(settings?.compareEdits) : undefined} onSaved={reread} />}
    <InlineError error={error} />
    <div className="modal-actions">
      {state !== 'off' && <button className="button" onClick={reveal}><FolderOpen size={14} />Open folder</button>}
      {choosing && <button className="button danger-text" disabled={busy} onClick={() => void remove(!link)}>{link ? 'Remove link' : 'Remove anyway'}</button>}
      <button className={`button${choosing ? ' push-right' : ''}`} onClick={onClose}>Cancel</button>
      {missing && <button className="button" disabled={busy} onClick={() => void forget()}>Forget it</button>}
      {state === 'off' && <button className="button primary" disabled={busy || !approval.ready} onClick={() => void install()}>{missing ? 'Install again' : 'Install'}</button>}
      {state === 'on' && <button className="button primary" disabled={busy} onClick={() => void remove()}>Remove</button>}
      {state === 'outdated' && <><button className="button danger-text" disabled={busy} onClick={() => void remove()}>Remove</button><button className="button primary" disabled={busy} onClick={() => void update()}><CircleArrowUp size={14} />Update</button></>}
      {state === 'linked' && !linkDiffers && <><button className="button danger-text" disabled={busy} onClick={() => void remove()}>Remove link</button><button className="button primary" disabled={busy || !approval.ready} onClick={() => void install()}>Replace with a copy</button></>}
      {state === 'found' && <><button className="button danger-text" disabled={busy} onClick={() => void remove()}>Remove</button><button className="button primary" disabled={busy || !approval.ready} onClick={() => void install()}>Let Kiln manage it</button></>}
    </div>
  </Modal>;
}
