import type { DistributionRule, GuideChoice, GuideState } from '../../../packages/cloud/guided-contract';
import type { SyncRow } from '../../../packages/cloud/sync';

export type GuideItem = {
  row: SyncRow; group: 'core' | 'selected' | 'held' | 'blocked' | 'approval' | 'private';
  detail: string; checked: boolean; matching?: boolean; remove?: boolean;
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

function blocked(row: SyncRow, state: GuideState) {
  if (row.local?.deleted) return 'In the trash here';
  if (state.rules[row.itemId]?.variants[state.thisDeviceId]) return 'Customized here. Compare versions in your Cloud library.';
  if (state.conflicts.includes(row.itemId) || row.relation === 'diverged' || row.cloud.state === 'conflict' || row.cloud.candidates.length)
    return 'Different versions. Compare them in your Cloud library.';
  if (row.cloud.state === 'withdrawn') return 'Withdrawn from Kiln Cloud';
  if (row.cloud.state !== 'none' && (!row.cloud.current?.readable || row.cloud.problems || row.cloud.state !== 'current'))
    return 'Cloud version couldn’t be verified';
  if (row.local && row.local.revision !== row.local.approved) return 'Review the draft here first';
  // Linked and unmanaged folders that already hold the version need nothing (as `holdsVersion` in guided-policy).
  if (row.copies.some(c => c.state === 'drifted' || (c.linked || c.state === 'external') && !c.matchesCurrent && !(row.cloud.state === 'none' && c.matchesApproved)))
    return 'Edited or unmanaged copy. Review it in Machines.';
  if (row.missing.length) return 'A copy was moved or deleted here';
  if (row.queued) return row.queued.reason || 'Waiting to publish';
  if (row.relation === 'local-newer') return 'Newer here. Review the local changes first.';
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
    const issue = blocked(row, state);
    if (issue) return unselected('blocked', issue);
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
