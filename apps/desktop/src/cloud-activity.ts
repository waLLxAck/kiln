import type { GuideState } from '../../../packages/cloud/guided-contract';
import type { SyncRow } from '../../../packages/cloud/sync';
import { copyIssues, guideItems } from './guided-model';
import { machineSkills } from './machine-skills';

export const countLabel = (count: number, label: string) => count + ' ' + label + (count === 1 ? '' : 's');

export function readyBatch(guide: GuideState, rows: Map<string, SyncRow>) {
  const conflicts = new Set(guide.conflicts);
  return new Set(guide.pending.filter(id => {
    const row = rows.get(id), release = row?.cloud;
    return release?.state === 'current' && release.current?.readable && !release.candidates.length &&
      !release.problems && !conflicts.has(id) && !row?.approveIn;
  }));
}

/** Count skills once, regardless of how many copies need the same update. A conflict
 * never hides a different skill's batch, and a dispatched batch isn't proof of installation. */
export function cloudActivity(guide: GuideState, rows: Map<string, SyncRow>) {
  const machines = machineSkills(guide, rows.values());
  const conflicts = new Set(guide.conflicts);
  const held = new Set<string>(), waiting = new Set<string>(), updates = new Set<string>();
  const pending = readyBatch(guide, rows);
  const failed = new Map(guide.outcomes.filter(result => !result.ok).map(result => [result.itemId, result.detail]));
  for (const [itemId, row] of rows) {
    if (row.cloud.state === 'conflict' || row.cloud.candidates.length) conflicts.add(itemId);
    if (row.cloud.problems || row.cloud.state === 'unverified' || row.cloud.state === 'rollback') held.add(itemId);
    if (row.queued) waiting.add(itemId);
    if (row.approveIn && !guide.localOnly.includes(itemId)) held.add(itemId);
  }
  for (const id of guide.pending) if (!pending.has(id)) held.add(id);
  for (const skill of machines.skills) {
    const { itemId } = skill.row;
    if (skill.status.kind === 'attention') held.add(itemId);
    if (skill.status.kind === 'pending') waiting.add(itemId);
  }
  for (const step of guide.needsReview) {
    if (step.action === 'receive' && !rows.get(step.itemId)?.approveIn && !rows.get(step.itemId)?.copies.some(copy => copy.state === 'drifted' || ((copy.linked || copy.state === 'external') && !(copy.linked && copy.matchesCurrent)))) updates.add(step.itemId);
    else held.add(step.itemId);
  }
  for (const id of failed.keys()) held.add(id);
  // The copies setup can't offer (edited, unmanaged, linked or missing) need attention here too, shared yet or not, so both
  // count the same skills. Local only skills and unapproved installs are setup's other groups.
  for (const item of guideItems([...rows.values()], guide)) if (item.group === 'blocked' && copyIssues(item.row).length) held.add(item.row.itemId);
  for (const id of conflicts) held.delete(id);
  for (const id of pending) held.delete(id);
  for (const id of [...updates]) {
    if (conflicts.has(id) || pending.has(id)) updates.delete(id);
    else held.delete(id);
  }
  for (const id of [...held, ...conflicts, ...pending, ...updates]) waiting.delete(id);
  const counts = [
    conflicts.size && countLabel(conflicts.size, 'conflict'),
    held.size && held.size + ' to review',
    pending.size && pending.size + ' ready',
    updates.size && countLabel(updates.size, 'update'),
    waiting.size && waiting.size + ' pending',
  ].filter(Boolean);
  const total = conflicts.size + pending.size + updates.size + held.size + waiting.size;
  const summary = counts.length ? counts.slice(0, 2).join(' · ') :
    guide.setup !== 'complete' ? 'Set up Cloud sync' :
    // The person decided that, so it isn't work to do, but these skills aren't synced either.
    guide.withheld?.length ? countLabel(guide.withheld.length, 'change') + ' held back' :
    machines.skills.some(s => [...s.cells.values()].some(c => c.assigned)) ? 'All machines synced' : 'No skills assigned';
  // Only this earns a green tick. A change held back isn't work to do, but the skills aren't synced either.
  const settled = !total && !guide.withheld?.length;
  return { machines: machines.counts, conflicts, pending, held, updates, waiting, failed, total, summary, settled };
}
