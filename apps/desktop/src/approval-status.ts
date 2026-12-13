import type { Item, Snapshot } from '../../../packages/protocol/schema';

/** `approved_locally`: approved in a local library (`repository.local`), where approvals are never published. `reviewed_locally`: saved here in a library that isn't ready yet. */
export type ApprovalStatus = 'approved' | 'approved_locally' | 'publishing' | 'publish_failed' | 'reviewed_locally';

export function approvalStatus(item: Pick<Item, 'id' | 'revision'>, snapshot: Pick<Snapshot, 'publish' | 'git' | 'repository'>): ApprovalStatus {
  if (!snapshot.repository.ready) return snapshot.repository.local ? 'approved_locally' : 'reviewed_locally';
  const job = snapshot.publish.find(entry => entry.itemId === item.id && entry.revision === item.revision && entry.action === 'approve');
  if (job) return job.status === 'done' ? 'approved' : job.status === 'failed' ? 'publish_failed' : 'publishing';
  return snapshot.git.ahead ? 'publishing' : 'approved';
}
