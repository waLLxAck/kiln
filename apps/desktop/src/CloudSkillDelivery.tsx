import { Fragment } from 'react';
import type { GuideState } from '../../../packages/cloud/guided-contract';
import type { SyncRow } from '../../../packages/cloud/sync';
import { usesSkill } from './guided-model';

/** Use the saved rule even while the user edits the checkboxes. Reports describe copies, never receipts for a change. */
export function CloudSkillDelivery({ guide, row }: { guide: GuideState; row: SyncRow }) {
  const rule = guide.rules[row.itemId], report = guide.reports?.[row.itemId];
  const peers = guide.devices.filter(d => d.id !== guide.thisDeviceId);
  if (!rule || !peers.length || guide.localOnly.includes(row.itemId)) return null;
  function status(id: string, online: boolean) {
    if (rule.variants[id]) return 'Customized';
    if (rule.scope === 'removed') return 'Removed from Core · Local removal unconfirmed';
    if (!usesSkill(rule, id)) return rule.scope === 'core' ? 'Excluded from Core' : 'Not assigned';
    if (rule.pending) return 'Pending · Waiting for Sync all machines';
    // The sync view and the guide can refresh independently.
    const observed = report?.seq === row.cloud.seq ? report.devices[id] : undefined;
    if (observed === 'current') return 'Assigned · Reported copies match';
    if (observed === 'attention') return 'Needs attention · Check the reported copies';
    if (observed === 'different') return 'Pending update · Reported version differs';
    return online ? 'Pending · Waiting for a report' : 'Pending · Offline';
  }
  return <section className="skill-variant">
    <h3>Saved assignments on other machines</h3>
    <dl className="metadata-list skill-devices">
      {peers.map(d => <Fragment key={d.id}><dt><bdi>{d.label}</bdi></dt><dd>{status(d.id, d.online)}</dd></Fragment>)}
    </dl>
    {peers.some(d => usesSkill(rule, d.id) && !rule.variants[d.id]) &&
      <p>Each machine checks its local permissions before syncing. You may need to confirm changes there.</p>}
  </section>;
}
