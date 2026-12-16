import { useContext } from 'react';
import { SkillCloud } from './CloudSkillApproval';
import type { GuideState } from '../../../packages/cloud/guided-contract';
import type { SyncRow, SyncView } from '../../../packages/cloud/sync';
import type { Item } from '../../../packages/protocol/schema';
import { deviceStatus, skillScope, skillStatus, useCloudOverview } from './cloud-overview';
import { copyIssues } from './guided-model';
import type { QueryToken } from './library-filters';

export type Distribution = 'core' | 'selected' | 'local';
export type DistributionFilter = 'all' | Distribution;
const labels = { all: 'All skills', core: 'Core', selected: 'Selected machines', local: 'Local only', shared: 'Shared' };

export function DistributionFilters({ value, onChange }: { value: DistributionFilter; onChange: (value: DistributionFilter) => void }) {
  return <div className="distribution-filters" role="group" aria-label="Skill distribution">
    {(['all', 'core', 'selected', 'local'] as const).map(scope =>
      <button type="button" key={scope} aria-pressed={value === scope} onClick={() => onChange(scope)}
        title={scope === 'all' ? 'Show all Library items, including skills only in Kiln Cloud' : undefined}>{labels[scope]}</button>)}
  </div>;
}

export function libraryGuide({ guide, view }: { guide: GuideState | null; view: SyncView | null }) {
  return guide && guide.setup !== 'unavailable' && view?.status === 'ready' && view.access !== 'unknown' && view.access !== 'closed' ? guide : null;
}

export function useLibraryOverview() {
  const overview = useCloudOverview();
  const { online } = useContext(SkillCloud);
  return { ...overview, guide: online ? libraryGuide(overview) : null };
}

// Missing sync metadata must never classify a local record as private. The default view keeps every item kind.
export function matchesDistribution(scope: DistributionFilter, guide: GuideState | null, rows: Map<string, SyncRow>, item: Pick<Item, 'id' | 'kind'>) {
  if (scope === 'all' || !guide) return true;
  const row = item.kind === 'skill' && rows.get(item.id);
  return Boolean(row && row.local && skillScope(guide, row) === scope);
}

/** Match by ID across the full local snapshot, including archived and deleted items. */
export function cloudOnlyRows(rows: Map<string, SyncRow>, items: Pick<Item, 'id'>[]) {
  const known = new Set(items.map(item => item.id));
  return Array.from(rows.values()).filter(row => !row.local && !known.has(row.itemId) && row.cloud.current?.readable && !row.can.review);
}

/** Cloud-only releases have no local lifecycle stage, collection, tags or invocation settings. */
export function filterCloudRows(guide: GuideState, rows: SyncRow[], scope: DistributionFilter, tokens: QueryToken[], query: string) {
  if (!tokens.every(t => t.facet === 'kind' || t.facet === 'state')) return [];
  for (const facet of ['kind', 'state']) {
    const values = tokens.filter(t => t.facet === facet);
    if (values.length && !values.some(t => t.value === (facet === 'kind' ? 'skill' : 'none'))) return [];
  }
  const terms = query.toLowerCase().trim().split(/\s+/);
  return rows.filter(row => (scope === 'all' || skillScope(guide, row) === scope) && terms.every(t => `${row.title} ${row.name}`.toLowerCase().includes(t)));
}

type SkillProps = { guide: GuideState; row?: SyncRow; revision?: string };

export function SkillBadges({ guide, row, revision }: SkillProps) {
  const scope = row ? skillScope(guide, row) : undefined;
  const status = row && (!revision || revision === row.local?.revision) ? skillStatus(guide, row) : { label: 'Status unknown', kind: 'unknown' };
  const label = status.kind === 'local' && scope === 'local' ? 'Not syncing' : status.label;
  return <span className="skill-badges">
    {scope && <span className="skill-distribution" data-scope={scope} title={labels[scope]}>{labels[scope]}</span>}
    <span className="skill-sync-state" data-kind={status.kind} title={'detail' in status ? status.detail : label}>{label}</span>
  </span>;
}

function Revision({ hash }: { hash: string }) {
  return <code title={hash}>{hash.slice(0, 8)}</code>;
}

/** The shared revision and a saved customization are intent. Only deviceStatus can identify an observed version.
 * `onResolve` opens a copy on this machine that needs a decision (the item page's install dialog). */
export function SkillMachines({ guide, row, revision, onResolve, onPublish, onReview }: SkillProps & {
  onResolve?: (targetId: string) => void;
  /** Opens the review this machine waits for: publishing the version approved here, or approving the Kiln Cloud version. */
  onPublish?: () => void; onReview?: () => void;
}) {
  const current = row?.cloud.current;
  const report = row && guide.reports?.[row.itemId];
  const settle = row && guide.needsReview.find(s => s.itemId === row.itemId && s.review)?.review;
  return <div className="skill-machines">
    <SkillBadges guide={guide} row={row} revision={revision} />
    {current?.readable && current.revision && <span>Cloud revision <Revision hash={current.revision} /></span>}
    {guide.devices.length ? <ul>{guide.devices.map(device => {
      const here = device.id === guide.thisDeviceId;
      const status = row && !(here && revision && revision !== row.local?.revision) ? deviceStatus(guide, row, device.id) : undefined;
      const variant = row && guide.rules[row.itemId]?.variants[device.id];
      const several = !here && report && report.seq === row?.cloud.seq && (report.revisions?.[device.id]?.length ?? 0) > 1 &&
        (status?.kind === 'current' || status?.kind === 'pending') && report.devices[device.id] !== 'attention';
      return <li key={device.id}>
        <div><bdi>{device.label}</bdi><small>{here ? 'This machine' : device.online ? 'Online' : 'Offline'}</small></div>
        <div><span className="skill-sync-state" data-kind={status?.kind ?? 'unknown'}>{status?.label ?? 'Status unknown'}</span>
          {status?.revision ? <span>{here ? 'Installed' : 'Reported'} <Revision hash={status.revision} /></span>
            : here && revision ? <span>Library <Revision hash={revision} /></span>
            : <span>{several ? 'Multiple versions' : 'Version unknown'}</span>}</div>
        {status?.detail && status.kind !== 'customized' && <small>{status.detail}</small>}
        {here && row && status?.kind === 'attention' && onResolve && copyIssues(row).map(issue =>
          <button key={issue.targetId + issue.kind} type="button" className="rail-mini" title={issue.text} onClick={() => onResolve(issue.targetId)}>Resolve…</button>)}
        {here && row && settle === 'publish' && status?.kind === 'attention' && !copyIssues(row).length && onPublish &&
          <button type="button" className="rail-mini accent" title="Check every file of the version approved here, then publish it" onClick={onPublish}>Review and publish…</button>}
        {here && row && settle === 'incoming' && status?.kind === 'attention' && !copyIssues(row).length && onReview &&
          <button type="button" className="rail-mini accent" title="Check every file and change of the Kiln Cloud version, then approve it here" onClick={onReview}>Review…</button>}
        {variant && <span>Saved customization <Revision hash={variant.revision} /> based on <Revision hash={variant.base} /></span>}
      </li>;
    })}</ul> : <p className="muted">Machine reports unavailable.</p>}
  </div>;
}
