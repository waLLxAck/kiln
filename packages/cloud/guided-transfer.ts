/**
 * Main-process batch transfers. Only the display step leaves this module. Consent, original
 * target states and the verified Cloud version stay behind a single-use, session-bound ticket.
 * Distribution chooses which items to consider. It never supplies a path or the bytes to install.
 */
import { isDeepStrictEqual } from 'node:util';
import type { CloudLocal } from '../domain/cloud-local';
import type { GuideOutcome, GuideStep, GuideTransfers, TransferRequest, TransferTicket } from './guided-contract';
import { SyncError, type CloudSync, type ReleaseView, type SyncDeps } from './sync';

type Snapshot = ReturnType<CloudLocal['guidedDestinations']>;
type Copy = Snapshot['copies'][number];
type Current = Awaited<ReturnType<CloudSync['guidedCurrent']>>;
type Plan = {
  scope: ReturnType<CloudSync['guidedScope']>;
  request: TransferRequest; name: string; rendered: string; before: Snapshot;
  head: Current | null; token: string | null; writes: Copy[]; acknowledged: boolean;
};

function requireReview(reason: string): never { throw new SyncError('REVIEW_REQUIRED', reason); }
/** Shared only from the skill's own Publish review, which shows every file and finding. The step says so with `review`. */
function publishReview(reason: string): never {
  throw new SyncError('PUBLISH_REVIEW', reason.endsWith(' individually.') ? reason.slice(0, -' individually.'.length) + ' before publishing it.' : reason);
}
/** Taken in only once approved here from its own review of every file and change. Approving that exact version settles it. */
function incomingReview(reason: string): never { throw new SyncError('INCOMING_REVIEW', reason); }
const reviews = { PUBLISH_REVIEW: 'publish', INCOMING_REVIEW: 'incoming' } as const;
function check(condition: unknown, reason = 'This skill or its installation changed. Review it again.'): asserts condition {
  if (!condition) requireReview(reason);
}
/** History also contains discarded competing versions. Only a signed parent link establishes descent. */
function predecessors(history: Awaited<ReturnType<CloudSync['history']>>, head: Current) {
  check(history.tip?.releaseId === head.releaseId && history.seq === head.seq && !history.problems);
  const older = new Map<string, ReleaseView>(history.history.map(r => [r.releaseId, r]));
  const chain: ReleaseView[] = [];
  let prior = history.tip.prior;
  while (prior) {
    const parent = older.get(prior);
    if (!parent) break;
    older.delete(prior);
    chain.push(parent);
    prior = parent.prior;
  }
  return chain;
}
/** Worker errors can contain private paths and file contents. Only show fixed local categories. */
function problem(error: unknown) {
  if (error instanceof SyncError && (error.code === 'REVIEW_REQUIRED' || error.code in reviews)) return error.message;
  switch ((error as { code?: string })?.code) {
    case 'INVOCATION_CHANGED': return 'Review changes to model invocation, permissions or scripts individually.';
    case 'NAME_CONFLICT': case 'ITEM_CONFLICT': return 'Another item uses this ID or folder name. Compare the skills individually.';
    case 'APPROVAL_REQUIRED': case 'LOCAL_DRAFT_CONFLICT': return 'Keep the local draft and review it before syncing.';
    case 'REVISION_CONFLICT': case 'GIT_CONFLICT': case 'CONFLICT': return 'Compare the competing versions before syncing.';
    case 'SYMLINK_REJECTED': return 'A linked folder needs individual review.';
    case 'TARGET_DRIFTED': case 'TARGET_CHANGED': case 'STALE_RECEIPT': case 'TARGET_UNMANAGED':
      return 'An installed copy was edited, removed, moved or has another owner. Review it here.';
    case 'BUNDLE_TAMPERED': case 'BUNDLE_MISMATCH': case 'UNVERIFIED': return 'Kiln could not verify the signed version. Review this skill individually.';
    case 'RATE_LIMITED': return 'Kiln Cloud reached its transfer limit. Wait a minute, then review and retry the remaining skills in smaller batches.';
    case 'UNAVAILABLE': case 'UNAUTHENTICATED': return 'Check the connection and sync this skill again.';
    default: return 'The version, access or location could not be verified. Refresh and review this skill again.';
  }
}

export class GuidedTransfer implements GuideTransfers {
  private readonly plans = new WeakMap<TransferTicket, Plan>();
  constructor(private readonly deps: SyncDeps & { sync: CloudSync }) {}

  private async snapshot(request: TransferRequest, name: string, head: Current | null) {
    const { itemId, revision, targetIds, action, reviewed } = request;
    return await this.deps.rpc('cloudLocal.guidedDestinations', {
      itemId, revision, targetIds, name,
      ...(action === 'publish' && head ? { base: { revision: head.revision, libraryId: this.deps.sync.libraryId() } } : {}),
      ...(action === 'publish' && reviewed ? { reviewed: true } : {}),
    }) as Snapshot;
  }

  async preview(input: TransferRequest, guard: () => void): Promise<TransferTicket> {
    guard();
    const request = structuredClone(input), { itemId, action, revision, targetIds, automatic, returnCore } = request;
    const { sync } = this.deps, scope = sync.guidedScope();
    const authorize = () => { guard(); scope.check(); };
    const row = sync.view().rows.find(r => r.itemId === itemId);
    const step: GuideStep = { itemId, title: row?.title ?? 'Skill', action, revision, targetIds: [...targetIds], problem: '', detail: '' };
    const ticket: TransferTicket = { step, opaque: null };
    try {
      check(row && !row.local?.deleted && !row.queued && new Set(targetIds).size === targetIds.length);
      check(!automatic || (!returnCore && row.included && action !== 'publish'), 'Review this change here first.');
      check(!row.local || row.local.revision === row.local.approved, 'A local draft needs individual review.');
      let head: Current | null = null, token: string | null = null, name: string, rendered: string, acknowledged = false;
      if (action === 'publish') {
        check(row.local?.approved === revision && !row.local.approvedReceived, 'Only the current locally approved version can be published.');
        // Every caller refreshed the catalog and heads just before planning this batch.
        const preview = await sync.publishPreview(itemId, { cached: true });
        authorize();
        check(preview.ready && preview.current && preview.token && preview.revision === revision, 'Review this version in Publish before sharing it.');
        check(preview.head.state === 'none' || preview.head.state === 'current', 'Resolve the Cloud versions before publishing.');
        token = preview.token;
        if (request.reviewed) {
          // The person checked every file and finding of this exact version in its own Publish review.
          acknowledged = request.reviewed.acknowledgeFindings && preview.findings.length > 0;
          try { token = sync.reviewedPublish(request.reviewed.token, preview.token, acknowledged); }
          catch (error) { requireReview(error instanceof SyncError ? error.message : 'Open its review again.'); }
        } else {
          // An approval or a batch never stands in for that review.
          if (preview.findings.length) publishReview('Review likely secrets or personal paths individually.');
          if (preview.risk) publishReview(preview.risk);
        }
        if (preview.head.current) {
          head = await sync.guidedCurrent(itemId, preview.head.current.releaseId);
          authorize();
          check(head.releaseId === row.cloud.current?.releaseId && head.name === preview.name);
        } else check(row.cloud.state === 'none');
        name = preview.name; rendered = preview.rendered;
        step.detail = `Publish the approved version (${preview.fileCount} ${preview.fileCount === 1 ? 'file' : 'files'}).`;
      } else {
        head = await sync.guidedCurrent(itemId, row.cloud.current?.releaseId);
        authorize();
        check(head.releaseId === row.cloud.current?.releaseId && head.seq === row.cloud.seq);
        name = head.name; rendered = head.rendered;
        if (action === 'remove') {
          check(row.local?.revision === revision, 'Keep the customized version on this machine.');
          step.detail = 'Remove unchanged Kiln copies. Keep the skill and version history.';
        } else {
          check(head.revision === revision);
          const preview = await sync.incomingPreview(itemId, head.releaseId, authorize);
          authorize();
          check(preview.release.current && preview.revision === revision && preview.name === name && preview.library.match === 'same');
          if (preview.nameConflicts.length) step.holder = preview.nameConflicts[0].itemId;
          check(!preview.nameConflicts.length, 'Another skill here holds this folder name. Consolidate them in Library, or rename one.');
          check(!preview.blocked.length && !preview.problems.length, 'Review this incoming version individually.');
          // Approving this exact version here was its review, scripts and all: installing it needs no second look.
          if (!(preview.state === 'current' && row.local?.approved === revision)) {
            if (preview.findings.length) incomingReview('Review likely secrets or personal paths individually.');
            if (preview.risk) incomingReview(preview.risk);
          }
          check((preview.local?.revision ?? null) === (row.local?.revision ?? null));
          if (preview.state !== 'current') {
            check(preview.ready);
            if (preview.local) {
              const history = await sync.history(itemId);
              authorize();
              const earlier = predecessors(history, head).some(r => r.revision === preview.local?.revision && r.name === name);
              check(earlier || (returnCore && !automatic), 'Compare the local and Cloud versions before replacing local changes.');
            }
            token = preview.token;
          } else check(preview.local?.approved, 'Keep the local draft until it has been reviewed.');
          step.detail = token ? 'Use the verified account approval for this exact version.' : 'Already approved here.';
        }
      }
      const before = await this.snapshot(request, name, head).catch((error: unknown): never => {
        // A change to how agents may start it needs the same review as scripts and permissions.
        if (action === 'publish' && !request.reviewed && (error as { code?: string })?.code === 'INVOCATION_CHANGED') publishReview(problem(error));
        throw error;
      });
      authorize();
      if (before.resolved && head) {
        // A reviewed merge can include a Cloud base never stored as a local revision. Compare
        // invocation and permissions against that signed base as well as the approved result.
        const base = await sync.incomingPreview(itemId, head.releaseId, authorize);
        authorize();
        check(base.release.current && base.revision === head.revision && !base.problems.length && !base.blocked.length);
        if (!request.reviewed && base.risk) {
          if (action === 'publish') publishReview(base.risk);
          check(false, base.risk);
        }
      }
      check(before.library === sync.view().library.identity && (before.revision ?? null) === (row.local?.revision ?? null));
      // Publishing can advance the approved revision without installing it. Follow signed links
      // from the head to that approval, then only accept older copies on the same named chain.
      const earlier = new Map<string, string>();
      if (action === 'remove' && head && (head.revision !== revision || before.copies.some(c => c.installed && c.installed.revision !== revision))) {
        const history = await sync.history(itemId);
        authorize();
        let found = head.revision === revision;
        for (const parent of predecessors(history, head)) {
          if (parent.name !== name || !parent.revision || !parent.rendered) break;
          if (found) earlier.set(parent.revision, parent.rendered);
          else if (parent.revision === revision) { found = true; rendered = parent.rendered; }
        }
        check(found, 'The approved version could not be verified in Cloud history.');
      }
      if (action !== 'receive' || !token) check(before.revision === revision && before.rendered === rendered && before.approvalId);
      const writes: Copy[] = [];
      let behind = 0;
      for (const copy of before.copies) {
        if (action === 'remove') {
          if (!copy.installed) continue;
          const current = copy.installed.revision === revision;
          const expected = current ? rendered : earlier.get(copy.installed.revision);
          check(!copy.reversed && expected === copy.installed.rendered && expected === copy.expectedState,
            'Keep the customized copy and review it individually.');
          if (!current) behind++;
        } else {
          if (copy.expectedState === rendered) continue;
          check(!automatic || !copy.reversed, 'A previous installation was removed or rolled back. Review before installing again.');
          check(copy.expectedState === null || copy.installed, 'The existing folder is unmanaged. Review it individually.');
        }
        writes.push(copy);
      }
      const unchanged = targetIds.length - writes.length;
      if (writes.length) step.detail += ` ${writes.length} ${writes.length === 1 ? 'folder' : 'folders'} to ${action === 'remove' ? 'remove' : 'install or update'}.`;
      if (behind) step.detail += ` ${behind} ${behind === 1 ? 'copy is' : 'copies are'} still on an earlier approved version.`;
      if (unchanged) step.detail += action === 'remove'
        ? ` Leave ${unchanged} unmanaged or absent ${unchanged === 1 ? 'copy' : 'copies'} alone.`
        : ` ${unchanged} ${unchanged === 1 ? 'copy already matches' : 'copies already match'}. No rewrite.`;
      this.plans.set(ticket, { scope, request, name, rendered, before, head, token, writes, acknowledged });
    } catch (error) {
      guard();
      step.problem = problem(error);
      const code = (error as { code?: string })?.code;
      if (code && code in reviews) step.review = reviews[code as keyof typeof reviews];
    }
    return ticket;
  }

  writes(ticket: TransferTicket) { return this.plans.get(ticket)?.writes.map(copy => copy.targetId) ?? []; }

  async apply(ticket: TransferTicket, guard: () => void, { batch = false, reached, written }: { batch?: boolean; reached?: (targetId: string) => void; written?: (targetId: string) => void } = {}): Promise<GuideOutcome> {
    const plan = this.plans.get(ticket);
    this.plans.delete(ticket);
    const { itemId, title } = ticket.step;
    const result = (ok: boolean, detail: string) => ({ itemId, title, ok, detail });
    guard();
    if (!plan) return result(false, ticket.step.problem || 'This review expired. Preview the skill again.');
    const { scope, request, head, before, token, name, rendered, writes, acknowledged } = plan;
    const { action, revision } = request, { sync } = this.deps;
    const authorize = () => { guard(); scope.check(); };
    let completed = 0;
    try {
      authorize();
      check(itemId === request.itemId && ticket.step.revision === revision && ticket.step.action === action && isDeepStrictEqual(ticket.step.targetIds, request.targetIds));
      const now = await this.snapshot(request, name, head);
      authorize();
      // The first confirmed publish may have created the reserved identity for all remaining tickets.
      check(isDeepStrictEqual(now, { ...before, library: before.library ?? sync.view().library.identity }));
      if (head) {
        check(isDeepStrictEqual(await sync.guidedCurrent(itemId, head.releaseId), head));
        authorize();
      }
      let releaseId = head?.releaseId, approvalId = before.approvalId;
      if (action === 'publish') releaseId = await sync.publishGuided(token!, authorize, { reviewed: Boolean(request.reviewed), acknowledgeFindings: acknowledged });
      if (action === 'receive' && token) approvalId = await sync.approveGuided(token, authorize);
      authorize();
      check(releaseId && approvalId);
      const current = async () => {
        authorize();
        const version = await sync.guidedCurrent(itemId, releaseId);
        authorize();
        check(action === 'remove' ? isDeepStrictEqual(version, head) : version.revision === revision && version.rendered === rendered && version.name === name);
      };
      // publishGuided only returns a release the server made current. Reading it back also updates the remembered head,
      // which a batch does once for all its skills. Received and removed versions are always checked here.
      if (action !== 'publish' || !batch) await current();
      for (const copy of writes) {
        const target = { itemId, revision, targetId: copy.targetId };
        const guided = { library: scope.library, mapping: copy.mapping, receiptId: copy.receiptId, approvalId, rendered };
        authorize();
        if (action === 'remove') {
          if (completed) await current();
          authorize();
          reached?.(copy.targetId);
          const removed = await this.deps.rpc('cloudLocal.guidedRemove', { ...target, guided, installed: copy.installed, confirm: true }) as ReturnType<CloudLocal['guidedRemove']>;
          check(removed.removed);
        } else {
          // Only now can a newly received version be planned. It must still see the original
          // destination state, even if a fresh plan would happily create a manually removed copy.
          const install = await this.deps.rpc('cloudLocal.previewInstall', target) as ReturnType<CloudLocal['previewInstall']>;
          authorize();
          check(!install.blocked && install.expectedState === copy.expectedState && install.proposedHash === rendered && install.folder === name);
          // A received version is installed on the account's authority: check it is still current before each copy.
          // A publication installs this machine's own approval, which applyInstall checks under the lock.
          if (action === 'receive') await current();
          authorize();
          reached?.(copy.targetId);
          const applied = await this.deps.rpc('cloudLocal.applyInstall', {
            ...target, planId: install.planId, expectState: copy.expectedState, guided, confirm: true,
          }) as ReturnType<CloudLocal['applyInstall']>;
          check(applied.check.verified && applied.check.actual === rendered && applied.check.revision === revision);
        }
        completed++;
        written?.(copy.targetId);
      }
      authorize();
      // Reading the library costs over a second on Windows, so a batch reads it once at the end.
      if (!batch) { await sync.refreshLocal(); authorize(); }
      return result(true, ticket.step.detail);
    } catch (error) {
      guard();
      return result(false, (completed ? `${completed} ${completed === 1 ? 'folder' : 'folders'} changed before sync stopped. ` : '') + problem(error));
    }
  }
}
