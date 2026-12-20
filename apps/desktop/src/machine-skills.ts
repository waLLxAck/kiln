import type { GuideState } from '../../../packages/cloud/guided-contract';
import type { SyncRow, SyncView } from '../../../packages/cloud/sync';
import { deviceStatus, skillScope, skillStatus } from './cloud-overview';
import { usesSkill } from './guided-model';

export function canManageSkill(guide: GuideState, view: SyncView, row: SyncRow) {
  return Boolean(view.status === 'ready' && !['unknown', 'closed'].includes(view.access) && !row.local?.deleted &&
    (guide.rules[row.itemId] || row.cloud.current?.readable || (row.local?.approved && row.local.approved === row.local.revision)));
}

// The relation compares approvals. A newer draft can still differ from the shared head.
export function canCompareSkill(guide: GuideState, view: SyncView, row: SyncRow) {
  const draftDiffers = row.local && row.local.approved !== row.local.revision &&
    row.cloud.current?.revision && row.cloud.current.revision !== row.local.revision;
  return Boolean(view.status === 'ready' && view.access === 'active' && !view.readOnly && !guide.readOnly && !view.error &&
    row.local && !row.local.deleted && [row.cloud.current, ...row.cloud.candidates].some(c => c?.readable && c.revision !== row.local!.revision) &&
    (draftDiffers || guide.conflicts.includes(row.itemId) || guide.rules[row.itemId]?.variants[guide.thisDeviceId] ||
      row.relation === 'diverged' || row.cloud.state === 'conflict'));
}

export type MachineCell = ReturnType<typeof deviceStatus> & { assigned: boolean; exception: boolean; issue: boolean };
export type MachineSkill = {
  row: SyncRow; scope: ReturnType<typeof skillScope>; status: ReturnType<typeof skillStatus>; cells: Map<string, MachineCell>;
};
export type MachineCounts = { assigned: number; pending: number; issues: number };

/** Counts reflect saved assignments, even while a machine is offline. Only deviceStatus can
 * describe a copy, using a report for this exact skill and release or local evidence. */
export function machineSkills(guide: GuideState, rows: Iterable<SyncRow>) {
  const counts = new Map<string, MachineCounts>(guide.devices.map(d => [d.id, { assigned: 0, pending: 0, issues: 0 }]));
  const skills: MachineSkill[] = [];
  for (const row of rows) {
    const rule = guide.rules[row.itemId];
    // Unpublished drafts belong in Library. Keep shared skills visible even with a local draft.
    if (!rule && row.cloud.state === 'none' && (!row.local?.approved || row.local.approved !== row.local.revision || row.local.deleted)) continue;
    const cells = new Map<string, MachineCell>();
    for (const [id, total] of counts) {
      const status = deviceStatus(guide, row, id);
      const assigned = Boolean(rule && usesSkill(rule, id));
      const issue = status.kind === 'attention' || status.kind === 'conflict';
      const exception = Boolean(rule?.variants[id] || (rule?.scope === 'core' && !assigned) || (assigned && status.kind === 'excluded'));
      if (assigned) total.assigned++;
      if (issue) total.issues++;
      if (status.kind === 'pending') total.pending++;
      cells.set(id, { ...status, assigned, exception, issue });
    }
    skills.push({ row, scope: skillScope(guide, row), status: skillStatus(guide, row), cells });
  }
  return { counts, skills };
}
