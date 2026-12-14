import { CLOUD_LIMITS } from '../protocol/cloud';
import { releaseItemKey, releaseLibraryId } from '../protocol/releases';
import type { DistributionMap, GuideReports, GuideState } from './guided-contract';
import { assigned, cloudProblem, type SavedGuide } from './guided-policy';
import type { CloudService } from './service';
import type { SyncView } from './sync';

type Source = Partial<Pick<CloudService, 'machineInventory'>> & { ownerSession(): { accountId?: string } | null };
type Context = {
  device: string; libraryId: string | null; distribution: { rules: DistributionMap }; local: Pick<SavedGuide, 'privateIds'>;
};
// Same age limit as the Machines comparison. machineInventory also flags superseded generations.
const maxAge = 7 * 24 * 3_600_000;

/** Read each peer's already decrypted, schema-checked inventory once. Only the summary crosses IPC. */
export function guidedDelivery(cloud: Source, view: Pick<SyncView, 'status' | 'error' | 'library' | 'rows'>,
  live: Context, devices: GuideState['devices'], now: number): GuideReports {
  const reports: GuideReports = {};
  const library = view.library.identity, account = cloud.ownerSession()?.accountId;
  if (typeof cloud.machineInventory !== 'function' || view.status !== 'ready' || view.error || !account || !library ||
      releaseLibraryId(account, library) !== live.libraryId) return reports;
  const items = new Map<string, { itemId: string; seq: number; rendered: string }>();
  const { rules } = live.distribution;
  for (const row of view.rows) {
    const { itemId, itemKey } = row, rendered = row.cloud.current?.rendered;
    if (!rules[itemId] || live.local.privateIds[itemId] || cloudProblem(row) || !rendered ||
        itemKey !== releaseItemKey(account, library, itemId)) continue;
    items.set(itemKey, { itemId, seq: row.cloud.seq, rendered });
  }
  if (!items.size) return reports;
  for (const { id } of devices) {
    if (id === live.device) continue;
    const held = cloud.machineInventory(id);
    if (!held || held.stale || held.inventory.library !== library) continue;
    const age = now - held.inventory.reportedAt;
    if (age > maxAge || age < -CLOUD_LIMITS.requestSkewMs) continue;
    for (const skill of held.inventory.skills) {
      const item = skill.item && items.get(skill.item);
      if (!item || !skill.copies.length) continue;
      const { itemId, seq, rendered } = item, rule = rules[itemId];
      if (!assigned(rule, id) || rule.variants[id]) continue;
      // A rename can produce multiple rows for one item. A single edited copy takes precedence across all of them.
      const report: GuideReports[string] = reports[itemId] ??= { seq, devices: {} };
      const observations = report.devices;
      const revisions = skill.copies.flatMap(c => c.revision && c.digest && (c.state === 'installed' || c.state === 'outdated') ? [c.revision] : []);
      if (revisions.length) {
        report.revisions ??= {};
        report.revisions[id] = [...new Set([...(report.revisions[id] ?? []), ...revisions])];
      }
      if (observations[id] === 'attention') continue;
      if (skill.copies.some(c => c.state === 'changed' || c.state === 'external' || !c.digest || !held.inventory.locations.includes(c.location)))
        observations[id] = 'attention';
      else if (skill.approved !== rendered || skill.copies.some(c => c.state !== 'installed' || c.digest !== rendered))
        observations[id] = 'different';
      else observations[id] ??= 'current';
    }
  }
  return reports;
}
