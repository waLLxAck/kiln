import type { DistributionRule, GuideState } from '../packages/cloud/guided-contract';
import type { SyncRow } from '../packages/cloud/sync';

export const self = 'laptopdevice', desk = 'desktopdevice', mini = 'minidevice01';
export const rule = (overrides: Partial<DistributionRule> = {}): DistributionRule =>
  ({ scope: 'core', included: [], excluded: [], variants: {}, pending: false, ...overrides });

export function guideState(): GuideState {
  return {
    setup: 'offer', busy: false, problem: '', writeTrust: false, thisDeviceId: self, version: 4,
    devices: [{ id: self, label: 'Work laptop', online: true }, { id: desk, label: 'Desktop', online: false }, { id: mini, label: 'Mac mini', online: false }],
    settings: { updates: true, installs: true, removals: true, notifications: true, targetIds: [] },
    rules: { review: rule(), release: rule({ scope: 'selected', included: [desk] }), docker: rule({ scope: 'selected', included: [desk, self] }) },
    pending: [], conflicts: [], localOnly: ['private'], needsReview: [], outcomes: [],
  };
}
export function skill(itemId: string, title: string, source: 'local' | 'cloud' | 'both' = 'local'): SyncRow {
  const revision = 'a'.repeat(64);
  const current = source === 'local' ? null : { releaseId: 'current', name: itemId, title, revision, rendered: revision, publishedAt: 1, byThisMachine: false, readable: true };
  return {
    itemId, title, itemKey: null, name: itemId,
    local: source === 'cloud' ? null : { status: 'approved', revision, approved: revision, approvedTitle: title, approvedReceived: false, heldFromGitHub: false, receivedRevisions: [], deleted: false },
    cloud: { state: current ? 'current' : 'none', seq: 1, current, tip: current, candidates: [], history: 0, problems: 0 },
    relation: source === 'local' ? 'local-only' : source === 'cloud' ? 'account-only' : 'same',
    follow: false, included: true, wanted: [], places: [], copies: [], missing: [], queued: null,
    can: { publish: null, sync: null, review: null, withdraw: null, choose: null },
  };
}
export function guideRows(): SyncRow[] {
  const review = skill('review', 'Careful review', 'both');
  review.copies.push({ targetId: 'claude', location: 'claude', folder: 'review', state: 'installed', linked: false, revision: review.local!.revision, receiptId: 'owned', current: true });
  const installed = skill('installed', 'Installed draft'), edited = skill('edited', 'Local edits'), draft = skill('draft', 'Working draft');
  installed.local!.approved = draft.local!.approved = null;
  installed.copies.push({ ...review.copies[0], state: 'external', current: false, receiptId: null });
  edited.copies.push({ ...review.copies[0], state: 'drifted', current: false });
  return [skill('plan', 'Plan first'), review, skill('release', 'Release notes', 'cloud'), skill('docker', 'Docker', 'cloud'),
    installed, draft, edited, skill('private', 'Personal notes')];
}
