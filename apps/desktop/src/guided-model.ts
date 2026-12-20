import { approveText, type DistributionRule, type GuideChoice, type GuideState, type GuideStep } from '../../../packages/cloud/guided-contract';
import type { SyncLocation, SyncRow } from '../../../packages/cloud/sync';
import { skillLocationLabel } from '../../../packages/providers/skill-locations';

export type GuideItem = {
  row: SyncRow; group: 'core' | 'selected' | 'held' | 'blocked' | 'approval' | 'private';
  detail: string; checked: boolean; matching?: boolean; remove?: boolean;
  /** Set when a copy here is what blocks it: resolving that copy (and any others) makes it selectable. */
  resolve?: CopyIssue;
  /** Set when a review settles it: publishing this machine's approved version, or approving the Kiln Cloud version here. */
  review?: GuideStep['review'];
};
export type Picked = {
  checked: boolean;
  /** If defined, this is a Selected machines skill. The checkbox controls this machine separately. */
  peers?: string[];
};
export type Picks = Record<string, Picked>;

export function usesSkill(rule: DistributionRule, id: string) {
  return rule.scope === 'core' ? !rule.excluded.includes(id) : rule.scope === 'selected' && rule.included.includes(id);
}

/** One copy on this machine that sync leaves alone until someone decides, said in the folder's terms. */
export type CopyIssue = { itemId: string; targetId: string; kind: 'edited' | 'different' | 'unmanaged' | 'linked' | 'missing'; text: string };
const folderName = (location: SyncLocation) => location === 'custom' ? 'your personal folder' : 'the ' + skillLocationLabel[location] + ' folder';

/** Copies that block sync here. Linked and unmanaged folders that already hold the version need nothing (as `holdsVersion` in
 * guided-policy), nor does a link to another copy listed here: resolving that copy resolves both. Each issue names its folder,
 * so it can be resolved there without opening the item. */
export function copyIssues(row: SyncRow): CopyIssue[] {
  const issue = (targetId: string, kind: CopyIssue['kind'], text: string): CopyIssue => ({ itemId: row.itemId, targetId, kind, text });
  const issues = row.copies.flatMap(c => {
    const where = folderName(c.location);
    // Checked first: a folder Kiln once installed that is now such a link keeps its old receipt, and reads as edited.
    if (c.linked && c.via) return [];
    if (c.state === 'drifted') return [issue(c.targetId, 'edited', `Edited in ${where} after Kiln installed it.`)];
    if (!(c.linked || c.state === 'external') || c.matchesCurrent || (row.cloud.state === 'none' && c.matchesApproved)) return [];
    if (c.linked) return [issue(c.targetId, 'linked', `A link in ${where} points to a copy Kiln doesn’t manage.`)];
    return [c.matchesApproved
      ? issue(c.targetId, 'unmanaged', `The copy in ${where} wasn’t installed by Kiln, so sync can’t update it.`)
      : issue(c.targetId, 'different', `The copy in ${where} differs from your approved version and wasn’t installed by Kiln.`)];
  });
  return [...issues, ...row.missing.map(m => issue(m.targetId, 'missing', `The copy in ${folderName(m.location)} was moved or deleted.`))];
}

const issuesText = (issues: CopyIssue[]) => issues[0].text + (issues.length > 1 ? ` (and ${issues.length - 1} more)` : '');
const newerHere = 'Newer here than in Kiln Cloud. Publish it to update the shared version.';

function blocked(row: SyncRow, state: GuideState) {
  if (row.local?.deleted) return 'In the trash here';
  if (row.approveIn) return approveText[row.approveIn];
  if (state.rules[row.itemId]?.variants[state.thisDeviceId]) return 'Customized here. Compare versions in your Cloud library.';
  if (state.conflicts.includes(row.itemId) || row.relation === 'diverged' || row.cloud.state === 'conflict' || row.cloud.candidates.length)
    return 'Different versions. Compare them in your Cloud library.';
  if (row.cloud.state === 'withdrawn') return 'Withdrawn from Kiln Cloud';
  if (row.cloud.state !== 'none' && (!row.cloud.current?.readable || row.cloud.problems || row.cloud.state !== 'current'))
    return 'Cloud version couldn’t be verified';
  if (row.local && row.local.revision !== row.local.approved) return 'Review the draft here first';
  const issues = copyIssues(row);
  if (issues.length) return issuesText(issues);
  if (row.queued) return row.queued.reason || 'Waiting to publish';
  if (row.relation === 'local-newer') return newerHere;
  if (row.cloud.state === 'none' && row.can.publish) return row.can.publish;
  return '';
}

/** Only suggest exact approvals. A shared library does not make a draft, a removed skill or a local variant eligible. */
export function guideItems(rows: SyncRow[], state: GuideState): GuideItem[] {
  const held = new Map(state.needsReview.map(step => [step.itemId, step]));
  return rows.map(row => {
    const { itemId, local, copies } = row;
    const rule = state.rules[itemId], waiting = held.get(itemId);
    const unselected = (group: GuideItem['group'], detail: string): GuideItem => ({ row, group, detail, checked: false });
    if (state.localOnly.includes(itemId)) return unselected('private', 'Local only');
    if (local && !local.approved && !local.deleted && row.cloud.state === 'none') return copies.length
      ? unselected('approval', 'Installed here. Approve the exact version in Library first.')
      : unselected('private', 'Draft');
    // Keep this version pauses updates: nothing here needs a look until they are turned back on.
    if (!row.included && !row.approveIn && row.relation === 'diverged') return unselected('private', 'Updates from Kiln Cloud are paused here');
    const issue = blocked(row, state);
    if (issue) {
      const copies = copyIssues(row);
      return { ...unselected('blocked', issue), ...(copies.length && issue === issuesText(copies) ? { resolve: copies[0] } : {}),
        ...(row.approveIn === 'review' ? { review: 'incoming' as const } : {}),
        ...(issue === newerHere && rule && rule.scope !== 'removed' ? { review: 'publish' as const } : {}) };
    }
    // Ticking it would only be refused again: these settle in their own review.
    if (waiting?.review) return { ...unselected('blocked', waiting.problem || waiting.detail), review: waiting.review };
    if (waiting && (waiting.action === 'receive' || waiting.action === 'remove')) {
      return { ...unselected('held', [waiting.detail, waiting.problem].filter(Boolean).join(' ')), remove: waiting.action === 'remove' };
    }
    if (waiting) return unselected('blocked', waiting.problem || waiting.detail);
    if (rule?.scope === 'removed') return unselected('private', 'Removed from Core');
    const matching = Boolean(copies.length && copies.every(c => c.current || c.matchesCurrent));
    const detail = rule?.pending ? 'Waiting for “Sync all machines”' : matching ? 'Already matches here' : row.relation === 'same' ? 'Same approved version'
      : row.relation === 'account-only' ? 'In Kiln Cloud' : row.relation === 'cloud-newer' ? 'Update available'
      : row.relation === 'metadata' ? 'Title or description differs' : 'Approved here';
    return { row, group: rule?.scope === 'selected' ? 'selected' : 'core', matching, detail,
      checked: row.included && (rule ? usesSkill(rule, state.thisDeviceId) : state.setup !== 'complete') };
  });
}

export function initialPicks(items: GuideItem[], state: GuideState, clear = false): Picks {
  return Object.fromEntries(items.map(({ row, checked, group }) => [row.itemId, {
    checked: !clear && checked,
    peers: group === 'selected' ? state.rules[row.itemId].included.filter(id => id !== state.thisDeviceId) : undefined,
  }]));
}

/** During setup, deselecting a shared skill must persist an exception. Managing sync sends only deliberate changes. */
export function guideChoices(items: GuideItem[], picks: Picks, state: GuideState): GuideChoice[] {
  const result: GuideChoice[] = [];
  for (const { row, group, checked: original, remove } of items) {
    const { itemId } = row, { checked, peers } = picks[itemId];
    const rule = state.rules[itemId];
    if (group === 'held') {
      if (checked) result.push({ itemId, action: remove ? 'removeHere' : 'receive' });
      continue;
    }
    if (group !== 'core' && group !== 'selected') continue;
    if (peers && (!rule || peers.some(id => !rule.included.includes(id)))) {
      const trusted = peers.filter(id => state.devices.some(device => device.id === id));
      result.push({ itemId, action: 'selected', deviceIds: checked ? [state.thisDeviceId, ...trusted] : trusted });
    } else if (state.setup !== 'complete' || original !== checked) {
      if (checked) result.push({ itemId, action: rule ? 'receive' : 'core' });
      else result.push({ itemId, action: 'skip' });
    }
  }
  return result;
}
