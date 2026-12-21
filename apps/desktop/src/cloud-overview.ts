import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { approveText, type GuideState } from '../../../packages/cloud/guided-contract';
import type { SyncRow, SyncView } from '../../../packages/cloud/sync';
import { copyIssues, usesSkill } from './guided-model';
import { api } from './api';

/** Only a local snapshot read. Opening the Library, hovering a cell or opening the panel must
 * never kick off a publication. The guide is responsible for advancing the verified catalog. */
type Overview = { view: SyncView | null; guide: GuideState | null; rows: Map<string, SyncRow>; refresh: () => Promise<void> };
export const CloudOverview = createContext<Overview>({ view: null, guide: null, rows: new Map(), refresh: async () => {} });
export const useCloudOverview = () => useContext(CloudOverview);

export function useOverview(session: string, guide: GuideState | null, load: () => Promise<void>): Overview {
  const [catalog, setCatalog] = useState<{ key: string; view: SyncView }>();
  const key = session && guide?.thisDeviceId ? JSON.stringify([session, guide.thisDeviceId]) : '';
  useEffect(() => {
    if (!key) { setCatalog(undefined); return; }
    let active = true;
    void api<SyncView>('cloudSync.state').then(view => {
      if (active) setCatalog(view?.status === 'ready' ? { key, view } : undefined);
    }, () => { if (active) setCatalog(undefined); });
    return () => { active = false; };
  }, [key, guide]);
  const view = key && catalog?.key === key ? catalog.view : null;
  const rows = useMemo(() => new Map(view?.rows.map(row => [row.itemId, row])), [view]);
  const refresh = useCallback(async () => { await load(); }, [load]);
  return useMemo(() => ({ guide: key ? guide : null, view, rows, refresh }), [key, guide, view, rows, refresh]);
}

type Kind = 'current' | 'pending' | 'attention' | 'conflict' | 'customized' | 'excluded' | 'local' | 'unknown';
export type DeviceStatus = { label: string; kind: Kind; revision?: string; detail: string };
const status = (kind: Kind, label: string, detail: string, revision?: string): DeviceStatus =>
  ({ kind, label, detail, ...(revision ? { revision } : {}) });

export function skillScope(guide: GuideState, row: SyncRow): 'core' | 'selected' | 'local' | 'shared' {
  const rule = guide.rules[row.itemId];
  if (guide.localOnly.includes(row.itemId)) return 'local';
  if (rule?.scope === 'removed') return row.local ? 'local' : 'shared';
  if (rule) return rule.scope === 'selected' ? 'selected' : 'core';
  return row.cloud.state === 'none' ? 'local' : 'shared';
}

/** Assignments are intent. A remote current result requires a fresh report bound to this release. */
export function deviceStatus(guide: GuideState, row: SyncRow, id: string): DeviceStatus {
  const { itemId, cloud, copies } = row;
  const here = id === guide.thisDeviceId, rule = guide.rules[itemId], variant = rule?.variants[id];
  const head = cloud.current?.revision ?? undefined;
  const versions = new Set(copies.map(c => c.revision));
  const installed = here && versions.size === 1 && copies.every(c => !c.linked && (c.state === 'installed' || c.state === 'outdated'))
    ? copies[0]?.revision ?? undefined : undefined;
  if (here && guide.localOnly.includes(itemId)) return status('local', 'Local only', 'This skill stays private here. Earlier shared versions can remain in Cloud.', installed);
  if (cloud.state === 'conflict' || cloud.candidates.length || (here && guide.conflicts.includes(itemId)))
    return status('conflict', 'Conflict', 'Compare the changes before updating this skill.', installed);
  if (here && row.approveIn) return status('attention', 'To approve', approveText[row.approveIn], installed);
  if (variant) return status('customized', 'Customized', 'Customized from ' + variant.base.slice(0, 8) + '. The shared version stays separate.', installed);
  if (!rule) {
    if (cloud.state === 'none') return here ? status('local', 'Local only', 'No version in Kiln Cloud.', installed)
      : status('excluded', 'Not shared', 'No shared assignment.');
    return status('unknown', 'Unassigned', 'Review this publication in Cloud sync setup.', installed);
  }
  if (rule.scope === 'removed' || !usesSkill(rule, id))
    return status('excluded', rule.scope === 'core' ? 'Excluded' : 'Not assigned', 'No assignment. Existing copies may still be installed.', installed);
  if (!head || !cloud.current?.readable || cloud.state !== 'current' || cloud.problems)
    return status('attention', 'Review', 'The current release could not be confirmed.', installed);
  if (here) {
    const waiting = guide.needsReview.find(s => s.itemId === itemId);
    const issues = copyIssues(row);
    if (issues.length) return status('attention', 'Check copies', issues.map(issue => issue.text).join(' '), installed);
    if (waiting) return status('attention', waiting.review === 'publish' ? 'Newer here' : 'Review', waiting.problem || waiting.detail, installed);
    const withheld = guide.withheld?.find(s => s.itemId === itemId);
    if (withheld) return status('excluded', 'Not applied', `${guide.devices.find(d => d.id === withheld.by)?.label ?? 'Another machine'} changed this, and it can’t change this machine. Change its access to install it here.`, installed);
    if (!row.included) return status('excluded', 'Paused', 'Sync is paused for this skill here.', installed);
    if (copies.length && copies.every(c => c.current || c.matchesCurrent))
      return status('current', 'Synced', 'Installed files match the shared version.', installed);
    if (!copies.length && row.local?.approved === head && !(row.placesChosen ? row.places : guide.settings.targetIds).length)
      return status('current', 'In Library', 'Approved here with no installation folders selected.');
    return status('pending', copies.length ? 'Update' : 'Pending', copies.length ? 'Installed version differs from Cloud.' : 'No matching installation confirmed here.', installed);
  }
  if (rule.pending) return status('pending', 'Pending sync', 'Waiting for Sync all machines.');
  if (guide.devices.find(d => d.id === id)?.hidden) return status('unknown', 'Hidden', 'That machine doesn’t let this one see what’s installed there.');
  const evidence = guide.reports?.[itemId];
  const observed = evidence?.seq === cloud.seq ? evidence.devices[id] : undefined;
  const hashes = evidence?.seq === cloud.seq ? evidence.revisions?.[id] ?? [] : [];
  const revision = hashes.length === 1 && observed !== 'attention' ? hashes[0] : undefined;
  const note = hashes.length > 1 ? ' Versions ' + hashes.map(h => h.slice(0, 8)).join(', ') + '.' : '';
  if (observed === 'current') return status('current', 'Synced', 'Reported files match the shared version.' + note, revision);
  if (observed === 'attention') return status('attention', 'Check copies', 'Review the edited or unmanaged copies on this machine.');
  if (observed === 'different') return status('pending', 'Update', 'The reported version differs from Cloud. It may be waiting for review there, or that machine doesn’t take changes from here.' + note, revision);
  return status('pending', 'Pending', 'Waiting for a current report. Custom folders are private.');
}

export function skillStatus(guide: GuideState, row: SyncRow): DeviceStatus {
  const here = deviceStatus(guide, row, guide.thisDeviceId);
  if (here.kind === 'conflict' || here.kind === 'customized' || here.kind === 'attention') return here;
  if (guide.withheld?.some(s => s.itemId === row.itemId)) return here;
  if (row.queued) return status('pending', 'Queued', row.queued.reason || 'Waiting to publish.');
  if (guide.localOnly.includes(row.itemId)) return here;
  if (guide.pending.includes(row.itemId)) return status('pending', 'Pending sync', 'Send the next Core batch from Kiln Cloud.');
  const peers = guide.devices.filter(d => d.id !== guide.thisDeviceId).map(d => deviceStatus(guide, row, d.id));
  const issue = peers.find(p => p.kind === 'attention') ?? peers.find(p => p.kind === 'pending');
  if (issue) return issue;
  if (here.kind === 'excluded' && peers.some(p => p.kind === 'current')) return status('current', 'Synced', 'Reported copies match on the assigned machines.');
  return here;
}
