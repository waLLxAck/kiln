import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { GuideApprovalInput, GuideState } from '../../../packages/cloud/guided-contract';
import type { SyncRow, SyncView } from '../../../packages/cloud/sync';
import type { Item } from '../../../packages/protocol/schema';
import { api, shortHash } from './api';
import { Modal, PublishesToGitHub } from './components';
import { errorText } from './load-state';

/**
 * A skill's own Publish review, opened over whatever is on screen. `choice`: where the person already chose to share it (an
 * approval). Without it, a shared skill updates its shared version and a new one asks. `reason`: why an approval didn't publish it.
 * Settles when the review closes.
 */
export type PublishRequest = { itemId: string; choice?: { action: 'publish' | 'core' | 'selected'; deviceIds?: string[] }; reason?: string };
type SkillConnection = {
  guide: GuideState | null; session: string; online: boolean; report: (problem: string) => void;
  publish: (request: PublishRequest) => Promise<void>;
  /** The Kiln Cloud version's own review (every file and change), to approve it here. Settles when it closes. */
  review: (itemId: string) => Promise<void>;
};
export const SkillCloud = createContext<SkillConnection>({ guide: null, session: '', online: false, report: () => {}, publish: async () => {}, review: async () => {} });
type Revision = Pick<Item, 'id' | 'revision' | 'kind'>;
type Action = Exclude<GuideApprovalInput['action'], 'receive'>;
export type Approval = <T>(local: () => Promise<T>) => Promise<{ value: T; note: string }>;
/**
 * Approves a draft that leaves nothing to compare (`SyncRow.approveIn`), where that is done: Kiln Cloud's version in its own review,
 * opened over whatever is on screen, and one combined with it in Library.
 */
export function useApproveDraft(openItem?: (itemId: string) => void) {
  const { review } = useContext(SkillCloud);
  return async ({ itemId, approveIn }: Pick<SyncRow, 'itemId' | 'approveIn'>) => approveIn === 'review' ? review(itemId) : openItem?.(itemId);
}
/**
 * Kiln Cloud's current version was just approved here: sync installs exactly that one without asking again, and it replaces a
 * customization. `inReview`: approved in that version's own review, which says so, so it installs even from a machine that may only
 * view this one. Elsewhere that machine's access still applies.
 */
export async function installApproved(itemId: string, revision: string, inReview = false): Promise<GuideState> {
  const { version } = await api<GuideState>('cloudGuide.state');
  return api<GuideState>('cloudGuide.afterApproval', { itemId, revision, action: 'receive', version, ...(inReview ? { installHere: true as const } : {}), confirm: true } satisfies GuideApprovalInput, { timeoutMs: 60_000 });
}
export const localApproval: Approval = async local => ({ value: await local(), note: '' });

export function guideProblem(guide: GuideState, view: SyncView) {
  if (guide.readOnly || view.readOnly || view.access !== 'active') return 'Kiln Cloud is read-only. Check your access in Machines.';
  if (view.status !== 'ready' || view.error || guide.problem || guide.setup === 'unavailable' || !guide.thisDeviceId)
    return guide.problem || view.error || view.reason || 'Kiln Cloud is unavailable.';
  if (!view.library.identity && (view.library.adoptable.length || view.library.unavailable))
    return 'Choose a Cloud library in Machines first.';
  return '';
}

export function sameGuide(before: GuideState, now: GuideState) {
  return before.thisDeviceId === now.thisDeviceId && before.version === now.version &&
    before.devices.length === now.devices.length && before.devices.every(d => now.devices.some(n => n.id === d.id));
}

export function defaultAction(guide: GuideState, itemId: string): Action {
  const rule = guide.rules[itemId];
  if (guide.localOnly.includes(itemId) || rule?.scope === 'removed') return 'local';
  if (rule?.variants[guide.thisDeviceId]) return 'customize';
  return rule ? 'publish' : 'core';
}

export function Choice({ name, label, description, checked, onChange, children, disabled }: {
  name: string; label: string; description: string; checked: boolean; onChange: () => void; children?: ReactNode; disabled?: boolean;
}) {
  return <div className="skill-choice">
    <label>
      <input type="radio" name={name} aria-label={label} checked={checked} disabled={disabled} onChange={onChange} />
      <span><b>{label}</b><small>{description}</small></span>
    </label>
    {checked && children}
  </div>;
}

export function MachineChoices({ guide, ids, onChange, itemId, focusDeviceId }: {
  guide: GuideState; ids: string[]; onChange: (ids: string[]) => void; itemId: string; focusDeviceId?: string;
}) {
  return <div className="skill-devices" role="group" aria-label="Linked machines">
    {guide.devices.map(device => {
      const variant = guide.rules[itemId]?.variants[device.id];
      return <label key={device.id}>
        <input type="checkbox" ref={device.id === focusDeviceId ? input => { if (input) input.autofocus = true; } : undefined} checked={ids.includes(device.id)} onChange={e => onChange(e.target.checked ? [...ids, device.id] : ids.filter(id => id !== device.id))} />
        <span><bdi>{device.label}</bdi>{variant && <small>Customized · <code>{shortHash(variant.revision)}</code></small>}</span>
        <small>{device.id === guide.thisDeviceId ? 'This machine' : device.online ? 'Online' : 'Offline'}</small>
      </label>;
    })}
  </div>;
}

type Selection = { action: Action; ids: string[] };
function matchesShared(row: SyncRow) {
  return Boolean(row.local && row.cloud.state === 'current' && row.cloud.current?.readable &&
    row.cloud.current.revision === row.local.revision);
}

export function ApprovalChoices({ guide, row, choice, choose, disabled }: {
  guide: GuideState; row: SyncRow; choice: Selection; choose: (choice: Selection) => void; disabled?: boolean;
}) {
  if (matchesShared(row)) return <p className="notice">This revision matches the current version in Kiln Cloud. Approve it here without publishing again.{' '}
    {guide.rules[row.itemId]?.variants[guide.thisDeviceId] ? 'This machine then follows the shared version again instead of its customization.'
      : 'Machine assignments stay as they are. To change them, open Manage in Machines.'}</p>;
  const rule = guide.rules[row.itemId];
  const shared = rule && rule.scope !== 'removed';
  const core = rule?.scope === 'core';
  const legacy = !rule && row.cloud.state === 'current';
  const option = (action: Action, label: string, description: string, children?: ReactNode) =>
    <Choice name="skill-approval" label={label} description={description} checked={choice.action === action} onChange={() => choose({ ...choice, action })}>{children}</Choice>;
  return <fieldset className="skill-choices" disabled={disabled}>
    <legend>{shared ? 'Where should this change apply?' : 'Where should this skill be available?'}</legend>
    {shared ? <>
      {option('publish', core ? 'Update Core' : 'Update shared version', 'Publish this revision now. Machines following the shared version receive the update.')}
      {option('customize', 'Customize for this machine', 'Keep this revision here and leave the shared version unchanged.')}
    </> : <>
      {option('core', legacy ? 'Update Core' : 'Core', 'Save to Kiln Cloud now. Choose Sync all machines when you’re ready to install it elsewhere.')}
      {option('selected', 'Selected machines', 'Publish now and share updates with the machines you choose.',
        <><MachineChoices guide={guide} itemId={row.itemId} ids={choice.ids} onChange={ids => choose({ ...choice, ids })} />
          {!choice.ids.length && <small role="status">Choose at least one machine.</small>}</>)}
    </>}
    {(!shared || guide.localOnly.includes(row.itemId)) && option('local', 'Local only', 'Keep this revision out of Kiln Cloud.')}
  </fieldset>;
}

export function outcomeProblem(state: GuideState, itemId: string) {
  return state.problem || state.outcomes.find(o => o.itemId === itemId && !o.ok)?.detail || '';
}

type ApprovalView = { guide: GuideState; row: SyncRow; library: string | null };
const stale = 'The skill, machines or Cloud library changed. Reopen approval to review the latest version.';

// The offline snapshot can still contain a legacy opt-in. Stop it before a reconnect can publish this approval.
export function offlineApproval(itemId: string): Approval {
  return async local => {
    const view = await api<SyncView>('cloudSync.state').catch(() => null);
    if (view?.rows.some(r => r.itemId === itemId && r.follow && !matchesShared(r))) await api('cloudSync.follow', { itemId, follow: false });
    return localApproval(local);
  };
}

/**
 * Local approval and Cloud publication have different failure boundaries. Never retry the former when the latter fails.
 * A version with scripts, tool permissions or likely private details publishes only from its own review: `publish` opens it.
 */
export async function approveRevision<T>(item: Revision, displayed: ApprovalView | null, choice: Selection, local: () => Promise<T>,
  report: SkillConnection['report'], publish?: SkillConnection['publish']) {
  const check = async () => {
    const view = await api<SyncView>('cloudSync.state');
    const row = view.rows.find(r => r.itemId === item.id);
    if (!displayed) return row;
    const current = await api<GuideState>('cloudGuide.state');
    if (!sameGuide(displayed.guide, current) || guideProblem(current, view) ||
        displayed.library !== view.library.identity || row?.cloud.seq !== displayed.row.cloud.seq ||
        row.local?.revision !== item.revision || row.local.deleted || matchesShared(row) !== matchesShared(displayed.row)) throw new Error(stale);
    return row;
  };
  const row = await check();
  // Use this version (Kiln Cloud’s) and Keep as draft can leave the exact signed revision awaiting local approval.
  // The legacy publisher also skips received and identical revisions. Keep every prior choice intact.
  if (row?.local?.revision === item.revision && matchesShared(row)) {
    const value = await local(), rule = displayed?.guide.rules[item.id];
    // Approved either way. What stops sync from installing it here shows in Kiln Cloud.
    const next = rule && rule.scope !== 'removed' ? await installApproved(item.id, item.revision).catch(() => null) : null;
    const note = rule?.variants[displayed!.guide.thisDeviceId]
      ? next && !next.rules[item.id]?.variants[displayed!.guide.thisDeviceId]
        ? ' This machine follows the shared version again.'
        : ' This machine still has its customization, because Kiln Cloud couldn’t be updated. Use Manage in Machines to follow the shared version.'
      : ' The shared version and machine assignments are unchanged.';
    return { value, note };
  }
  // The legacy publisher observes approvals on refresh, including refreshes started by another view.
  if (row?.follow || displayed?.row.follow) await api('cloudSync.follow', { itemId: item.id, follow: false });
  const value = await local();
  if (!displayed) return { value, note: ' Kiln Cloud sync skipped.' };
  try {
    await check();
    const input: GuideApprovalInput = {
      itemId: item.id, revision: item.revision, action: choice.action, version: displayed.guide.version, confirm: true,
      ...(choice.action === 'selected' ? { deviceIds: choice.ids } : {}),
    };
    const result = await api<GuideState>('cloudGuide.afterApproval', input);
    const held = result.outcomes.find(o => o.itemId === item.id && !o.ok && o.review === 'publish');
    if (held && publish && !result.problem && choice.action !== 'local' && choice.action !== 'customize') {
      void publish({ itemId: item.id, reason: held.detail,
        choice: { action: choice.action, ...(choice.action === 'selected' ? { deviceIds: choice.ids } : {}) } });
      return { value, note: ' To share it, check its files and publish it.' };
    }
    const problem = outcomeProblem(result, item.id);
    if (problem) throw new Error(problem);
    const review = result.needsReview.find(step => step.itemId === item.id);
    if (review && choice.action !== 'local' && choice.action !== 'customize')
      report(`Saved to Kiln Cloud. Review this skill in Machines. ${review.problem || review.detail}`);
    const note = choice.action === 'local' ? ' Kept out of Kiln Cloud.'
      : choice.action === 'customize' ? ' Customized here. The shared version hasn’t changed.'
      : result.pending.includes(item.id) ? ' Saved to Core. Ready to sync from Machines.' : ' Saved to Kiln Cloud.';
    return { value, note };
  } catch (error) {
    report(`Approved on this machine. Kiln Cloud couldn’t finish syncing. ${errorText(error)} Review this skill in Machines.`);
    return { value, note: '' };
  }
}

/** Also used inline where installing a draft records the approval as part of that same action. */
export function useSkillApproval(item?: Revision, busy = false) {
  const { session, online, report, publish } = useContext(SkillCloud);
  const key = session && online && item?.kind === 'skill' ? JSON.stringify([session, item.id, item.revision]) : '';
  const [loaded, setLoaded] = useState<{ key: string; displayed: ApprovalView | null; problem: string; choice: Selection }>();
  useEffect(() => {
    if (!key || !item) { setLoaded(undefined); return; }
    let live = true;
    const load = async () => {
      // Background checks keep the guide current. A full check rescans the library (seconds on a large one), so only run it
      // when the last result doesn't know this revision yet. Approving checks again before anything is published.
      const read = async (method: 'cloudGuide.state' | 'cloudGuide.refresh') => {
        const guide = await api<GuideState>(method, {}, { timeoutMs: 20_000 });
        const view = await api<SyncView>('cloudSync.state');
        return { guide, view, row: view.rows.find(r => r.itemId === item.id) };
      };
      let { guide, view, row } = await read('cloudGuide.state');
      if (!live) return;
      if (guide.setup === 'unavailable' || guideProblem(guide, view) || row?.local?.revision !== item.revision) ({ guide, view, row } = await read('cloudGuide.refresh'));
      if (!live) return;
      const problem = guideProblem(guide, view) || (!row || row.local?.revision !== item.revision ? stale : '');
      const displayed = row && !problem ? { guide, row, library: view.library.identity } : null;
      setLoaded({ key, displayed, problem, choice: { action: defaultAction(guide, item.id), ids: [guide.thisDeviceId] } });
    };
    void load().catch(error => {
      if (live) setLoaded({ key, displayed: null, problem: errorText(error), choice: { action: 'local', ids: [] } });
    });
    return () => { live = false; };
  }, [key]);
  const current = loaded?.key === key ? loaded : null;
  const shared = Boolean(current?.displayed && matchesShared(current.displayed.row));
  const received = Boolean(current?.displayed && item && current.displayed.row.local?.receivedRevisions.includes(item.revision));
  const fields = !key ? null : !current ? <p role="status">Checking Kiln Cloud…</p>
    : current.displayed ? <ApprovalChoices {...current.displayed} disabled={busy} choice={current.choice} choose={choice => setLoaded({ ...current, choice })} />
    : <p className="notice warning">{current.problem} You can still approve here without syncing.</p>;
  const ready = !key || Boolean(current && (current.choice.action !== 'selected' || current.choice.ids.length));
  const approve: Approval = current && item
    ? local => approveRevision(item, current.displayed, current.choice, local, report, publish)
    : !online && session && item?.kind === 'skill' ? offlineApproval(item.id) : localApproval;
  return { fields, ready, approve, shared, received };
}

export function CloudApprovalDialog({ item, label, onClose, onConfirm }: {
  item: Item; label: string; onClose: () => void; onConfirm: (approve: Approval) => void;
}) {
  const github = useContext(PublishesToGitHub);
  const { fields, ready, approve, shared, received } = useSkillApproval(item);
  return <Modal title="Approve skill" subtitle={`${item.title} · Revision ${shortHash(item.revision)}`} onClose={onClose}>
    {fields}
    {github && <p className="small muted">{received ? 'GitHub holds on received revisions stay in effect.'
      : shared ? 'GitHub publishing follows this library’s existing settings.' : 'GitHub publishing follows this library’s existing settings, including for Local only.'}</p>}
    <div className="modal-actions">
      <button className="button" onClick={onClose}>Cancel</button>
      <button className="button primary" disabled={!ready || !fields} onClick={() => onConfirm(approve)}>{label}</button>
    </div>
  </Modal>;
}
