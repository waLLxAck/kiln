/**
 * Kiln Cloud remote requests, the receiving machine's local half (docs/KILN_CLOUD_OPERATIONS.md): another of the person's machines
 * asks this one to install exactly one revision, already approved here, into one personal skill location it chose to share.
 *
 * Reached only through `cloudLocal.remote*` router methods from the desktop's main process, which never forwards `cloudLocal.*`
 * from a window (apps/desktop/main.ts); the CLI refuses every `cloud*` route (apps/cli/main.ts). The main process's Cloud client
 * verifies the signed request, the grant, the entitlement and the sender before calling `remotePropose`, shows the person what the
 * proposal says, obtains a fresh online claim after they confirm, and only then issues a write ticket and calls `remoteApply`.
 *
 * Nothing here can approve, adopt, force, roll back, delete, uninstall, run anything or write outside a personal skill location:
 * - The request names an item, a revision with its rendered digest, a library, a location and the state it expects there; never a
 *   path. The main process maps the sender's location to a local target (`targetId`) from the person's own choices. The plan is
 *   made here, from this library.
 * - Only a skill, only a revision approved on this machine (imported approvals don't count), only a personal location, only into an
 *   empty folder Kiln never wrote to, or over an unchanged Kiln-owned copy. A copy Kiln wrote that was removed here, an edited
 *   copy, a folder Kiln didn't write, a link, a merge in progress, another library, a stale expectation: refused.
 * - Every write needs the main process's gate (cloud-gate.ts): open, under the epoch the proposal was made in, and a ticket for
 *   this write that is still held. Without a gate (the default, and the CLI) every request is refused. The gate is read again
 *   under the library lock immediately before anything is staged, so closing it or revoking the ticket stops calls already queued.
 *   A ticket is single use: it is used up there, atomically, just before the write is recorded, and withdrawn when the call it
 *   came with ends any other way, so one ticket never authorizes two operations.
 * - The proposal, bound to everything it was made from (`OperationBinding`), is kept in this worker's memory. A restart forgets
 *   it: a request is never resumed or retried on wake, only proposed again under a new operation ID from a fresh preview.
 * - Before the first file is staged the operation ID, its plan and its binding are written to this machine's private folder. A
 *   write whose answer was lost (a crash after the switch, a lost acknowledgement) is reconciled from that record, the deployment
 *   journal and the receipts, and reported as it happened; it is never written twice.
 *
 * Results (`OperationResult`) are meant to be signed and sent back: they carry codes and fixed messages, never paths or local
 * error text.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { hashSchema, idSchema, type Approval, type Receipt, type Revision } from '../protocol/schema';
import { MAX_ATTACHMENT_BYTES } from '../protocol/limits';
import { digest, noLinks, readJson, writeJson } from '../storage/files';
import { invariant, WorkbenchError } from './errors';
import { invocationOf, renderedDigest, reviewFiles, type FileReview } from './portable';
import { libraryIdentity, libraryRefSchema } from './library-identity';
import { mergeInProgress } from '../git/run';
import { readDestination, type ApplyCheck, type DeploymentService } from '../deployment/service';
import { skillLocation, type SkillLocation } from '../providers/skill-locations';
import { closedGate, type GateTicket, type RemoteWriteGate } from './cloud-gate';
import type { Workbench } from './workbench';

/** The longest a proposal stays valid, whatever the request's own expiry; the plan's 15 minutes cap it too. */
export const OPERATION_TTL_MS = 10 * 60_000;
/** Operation records are kept this long (the retry window and then some), and at most this many. */
const RECORD_TTL_MS = 30 * 24 * 60 * 60_000, RECORD_MAX = 2000;
/** Proposals waiting for the person at once. Each needs its own prompt, so more means something is wrong upstream. */
const PENDING_MAX = 100;

export const operationIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
const locationSchema = z.enum(['agents', 'claude', 'codex', 'copilot']);
const ticketSchema = z.strictObject({ epoch: z.number().int(), slot: z.number().int(), ticket: z.number().int(), startBy: z.number().int().positive().optional() });
const at40 = z.string().max(40);

/**
 * What the main process passes for one verified remote request. `targetId` is the main process's own mapping of the sender's
 * location ID to a personal location here; `location` must still be what that target installs into. `prior` is what the sender
 * saw here: nothing, or a copy with these bytes (the inventory's digest) and, when known, this revision.
 */
export const operationRequestSchema = z.strictObject({
  operationId: operationIdSchema,
  action: z.literal('install'),
  library: libraryRefSchema,
  itemId: idSchema, revision: hashSchema, rendered: hashSchema,
  location: locationSchema, targetId: idSchema,
  prior: z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('absent') }),
    z.strictObject({ state: z.literal('installed'), digest: hashSchema, revision: hashSchema.optional() }),
  ]),
  /** The signed request's expiry, in milliseconds since the epoch. */
  expiresAt: z.number().int().positive(),
});
export type OperationRequest = z.infer<typeof operationRequestSchema>;
const applySchema = z.strictObject({ operationId: operationIdSchema, intent: hashSchema, authorization: ticketSchema, confirm: z.literal(true) });
const idOnly = z.strictObject({ operationId: operationIdSchema });

/** Everything a proposal was made from. Its digest (`intent`) is what the person confirmed; any change refuses the write. */
const bindingSchema = z.strictObject({
  version: z.literal(1), operationId: operationIdSchema, action: z.literal('install'), library: libraryRefSchema,
  itemId: idSchema, revision: hashSchema, rendered: hashSchema, approvedAt: at40,
  targetId: idSchema, location: locationSchema, root: z.string().min(1).max(4096), destination: z.string().min(1).max(4096), folder: z.string().max(200),
  planId: idSchema, operation: z.enum(['create', 'replace']), expectedState: hashSchema.nullable(), proposedHash: hashSchema,
  priorReceipt: idSchema.nullable(), priorRevision: hashSchema.nullable(),
  epoch: z.number().int(), proposedAt: at40, expiresAt: at40, request: hashSchema,
});
export type OperationBinding = z.infer<typeof bindingSchema>;

export type OperationState = 'awaiting-confirmation' | 'verified' | 'skipped' | 'denied' | 'expired' | 'failed' | 'unknown';
const resultSchema = z.strictObject({
  operationId: operationIdSchema,
  state: z.enum(['awaiting-confirmation', 'verified', 'skipped', 'denied', 'expired', 'failed', 'unknown']),
  code: z.string().max(64).nullable(), message: z.string().max(400).nullable(),
  written: z.boolean(),
  itemId: idSchema.nullable(), revision: hashSchema.nullable(), location: locationSchema.nullable(), folder: z.string().max(200).nullable(),
  receipt: z.strictObject({ id: idSchema, revision: hashSchema, hash: hashSchema, previousHash: hashSchema.nullable(), previousRevision: hashSchema.nullable(), status: z.enum(['applied', 'rolled_back', 'uninstalled', 'partial']), createdAt: at40 }).nullable(),
  check: z.strictObject({ state: z.string().max(20), verified: z.boolean() }).nullable(),
  at: at40,
});
/**
 * What happened to one operation, for the sender. `written` says whether files here changed because of it. `state` is the outcome
 * when it ended and stays what it was. `check` is the evidence now, read again on every call: `verified` only while the receipt
 * Kiln recorded for this operation's own plan is still there, unchanged and the folder's latest, the installed files read back as
 * it says, and the revision is still approved here. A missing, replaced or mismatched receipt, a later edit or removal, a newer
 * install or a withdrawn approval each show as not verified. The install stands as done for the sender only while both say so.
 */
export type OperationResult = z.infer<typeof resultSchema>;
const recordSchema = z.strictObject({
  schemaVersion: z.literal(1), operationId: operationIdSchema, phase: z.enum(['proposed', 'applying', 'done']),
  /** The digest of the request as it arrived: the same request delivered again gets this operation's result. */
  request: hashSchema,
  intent: hashSchema.nullable(), binding: bindingSchema.nullable(), result: resultSchema.nullable(), createdAt: at40, updatedAt: at40,
});
type OperationRecord = z.infer<typeof recordSchema>;

/** What the person is shown before confirming. No path: the location, the folder name and the files. */
export type OperationProposal = {
  state: 'awaiting-confirmation'; operationId: string;
  /** Pass back to `remoteApply` with the ticket: the digest of the binding. */
  intent: string;
  itemId: string; revision: string; rendered: string; title: string; location: SkillLocation; folder: string;
  operation: 'create' | 'replace';
  /** The Kiln-owned copy it replaces, null for a first install. */
  replaces: { revision: string; digest: string } | null;
  files: (FileReview & { change: 'added' | 'changed' | 'same' })[];
  /** Files of the replaced revision that the new one no longer has. */
  removed: string[];
  totalBytes: number;
  invocation: { before: ReturnType<typeof invocationOf> | null; after: ReturnType<typeof invocationOf> };
  expiresAt: string;
};

const DENIED = new Set(['REMOTE_WRITES_OFF', 'AUTHORIZATION_REVOKED', 'INTENT_MISMATCH', 'CANCELLED', 'PLAN_TAMPERED', 'RECORD_DAMAGED', 'OPERATION_DUPLICATE']);
const EXPIRED = new Set(['OPERATION_EXPIRED', 'PLAN_EXPIRED', 'INTERRUPTED']);
const FAILED = new Set(['APPLY_FAILED', 'STAGING_FAILED', 'RESTORED', 'RECOVERY_REQUIRED', 'NOT_VERIFIED', 'OPERATION_FAILED']);
/** What the sender is told, by code. Local error text can name paths, so it is never sent. */
const MESSAGES: Record<string, string> = {
  REMOTE_WRITES_OFF: 'Remote requests are off on that machine.',
  AUTHORIZATION_REVOKED: 'Permission for this request was withdrawn on that machine.',
  INTENT_MISMATCH: 'What was confirmed on that machine differs from this request.',
  CANCELLED: 'Declined on that machine.',
  PLAN_TAMPERED: 'The install changed after it was confirmed. Nothing was written.',
  RECORD_DAMAGED: 'That machine’s record of this request is damaged.',
  OPERATION_DUPLICATE: 'That machine already received a request with this ID.',
  OPERATION_NOT_FOUND: 'That machine has no record of this request.',
  OPERATION_EXPIRED: 'This request expired.',
  PLAN_EXPIRED: 'This request expired.',
  INTERRUPTED: 'This request was interrupted before anything was written. Preview again to retry.',
  PLAN_ALREADY_USED: 'This install was already carried out on that machine another way.',
  GIT_CONFLICT: 'A merge from GitHub is in progress on that machine.',
  LIBRARY_MISMATCH: 'That machine’s library is another Kiln Cloud library.',
  TARGET_NOT_ENROLLED: 'That location isn’t set up on that machine.',
  TARGET_NOT_PERSONAL: 'Only personal skill locations take remote requests.',
  TARGET_CHANGED: 'That location is set up differently on that machine now.',
  ITEM_NOT_FOUND: 'That machine doesn’t have this skill.',
  REVISION_NOT_FOUND: 'That machine doesn’t have this revision.',
  ITEM_DELETED: 'This skill is in the trash on that machine.',
  NOT_A_SKILL: 'Only skills take remote requests.',
  APPROVAL_REQUIRED: 'This revision isn’t approved on that machine. Review it there.',
  APPROVAL_CHANGED: 'This revision’s approval changed on that machine.',
  RENDERED_MISMATCH: 'This revision’s files differ on that machine.',
  TARGET_TOO_LARGE: 'This skill is too large to install.',
  TARGET_UNMANAGED: 'The folder there wasn’t installed by Kiln: left as it is.',
  TARGET_DRIFTED: 'The copy there was edited outside Kiln: left as it is.',
  TARGET_BLOCKED: 'The folder there can’t be replaced.',
  REMOVED_HERE: 'Kiln installed it there before and it was removed on that machine. Install it there to bring it back.',
  STATE_CHANGED: 'The copy there changed since the request was made.',
  ALREADY_INSTALLED: 'Already up to date there.',
  SYMLINK_REJECTED: 'A linked folder there: left as it is.',
  LINKED: 'A linked folder there: left as it is.',
  LIBRARY_BUSY: 'That machine was busy. Try again from a fresh preview.',
  TOO_MANY_WAITING: 'Too many requests are waiting for confirmation on that machine.',
  RECOVERY_REQUIRED: 'An interrupted install there needs attention on that machine.',
  APPLY_FAILED: 'Installing failed on that machine.',
  STAGING_FAILED: 'Installing failed on that machine. Nothing was replaced.',
  RESTORED: 'Installing was interrupted on that machine; the previous copy was put back.',
  NOT_VERIFIED: 'Installed, but reading it back didn’t match.',
};
const codeOf = (error: unknown) => error instanceof WorkbenchError ? error.code : error instanceof z.ZodError ? 'INVALID_INPUT' : 'OPERATION_FAILED';
const messageOf = (code: string | null) => code === null ? null : MESSAGES[code] ?? 'This request couldn’t be carried out on that machine.';
/** The state a refusal or failure ends in: fixed by its code, and `failed` for any code once files changed. */
const stateOf = (code: string, written: boolean): OperationState => code === 'OPERATION_NOT_FOUND' ? 'unknown' : DENIED.has(code) ? 'denied' : EXPIRED.has(code) ? 'expired' : FAILED.has(code) || written ? 'failed' : 'skipped';
const iso = (ms: number) => new Date(ms).toISOString();

type Pending = { binding: OperationBinding; intent: string; proposal: OperationProposal };

export class CloudOperations {
  /** Proposals waiting for the person, by operation ID: never written anywhere a restart could read them back from. */
  private readonly pending = new Map<string, Pending>();
  private prunedAt = 0;
  /**
   * `gate` is the main process's (cloud-gate.ts); `closedGate` unless the desktop's main process handed one to its worker.
   * `clock` is for tests: expiries are judged by it.
   */
  constructor(private wb: Workbench, private deployments: DeploymentService, private gate: RemoteWriteGate = closedGate, private clock: () => number = Date.now) {}
  private get folder() { return path.join(this.wb.local, 'cloud', 'operations'); }
  private file(operationId: string) { return path.join(this.folder, `${operationIdSchema.parse(operationId)}.json`); }

  // -------------------------------------------------------------------------------------------------------------------------
  // Entry points

  /**
   * Checks one verified request against this machine and makes the plan for it: a proposal to show the person, or the result
   * that ends it here (skipped, denied, expired). The same request delivered again while it waits gets the same proposal; any other
   * request under a known operation ID gets that operation's result. Writes the plan and the operation's record, nothing else.
   */
  propose(input: unknown): OperationProposal | OperationResult {
    const request = operationRequestSchema.parse(input), requestDigest = digest(request), at = this.clock();
    const known = this.read(request.operationId);
    if (known === 'damaged') return this.transient(request.operationId, 'RECORD_DAMAGED');
    if (known) {
      const pending = this.pending.get(request.operationId);
      if (known.request !== requestDigest) return this.transient(request.operationId, 'OPERATION_DUPLICATE');
      if (known.phase === 'proposed' && pending?.intent === known.intent && this.live(pending.binding)) return pending.proposal;
      return this.reconcile(known);
    }
    // Off: nothing is planned or recorded.
    if (this.gate.epoch() === 0) return this.transient(request.operationId, 'REMOTE_WRITES_OFF');
    this.sweep();
    if (this.pending.size >= PENDING_MAX) return this.transient(request.operationId, 'TOO_MANY_WAITING');
    this.prune();
    const base = { schemaVersion: 1 as const, operationId: request.operationId, request: requestDigest, createdAt: iso(at), updatedAt: iso(at) };
    let prepared: Omit<Pending, 'intent'>;
    try { prepared = this.prepare(request, requestDigest, at); }
    catch (error) {
      const result = this.outcome(request.operationId, codeOf(error), { itemId: request.itemId, revision: request.revision, location: request.location, folder: null });
      this.write({ ...base, phase: 'done', intent: null, binding: null, result });
      return result;
    }
    const intent = digest(prepared.binding), proposal = { ...prepared.proposal, intent };
    this.write({ ...base, phase: 'proposed', intent, binding: prepared.binding, result: null });
    this.pending.set(request.operationId, { binding: prepared.binding, intent, proposal });
    return proposal;
  }

  /**
   * Carries out a proposal the person confirmed. `intent` is the proposal's; `authorization` a ticket the main process issued
   * after the confirmation and a fresh online claim. Everything the proposal was made from is checked again under the library lock,
   * then the expiry once more and the ticket, used up there, then the operation is recorded and the deployment journalled, applied
   * and read back. One attempt only: a refusal ends the operation. An operation that already ran answers with its result and writes
   * nothing. The ticket answers this one call whatever happens: one not used for the write is withdrawn before returning.
   */
  apply(input: unknown): OperationResult {
    const data = applySchema.parse(input);
    try { return this.attempt(data); }
    finally { this.gate.consume(data.authorization); }
  }
  private attempt(data: z.infer<typeof applySchema>): OperationResult {
    const known = this.read(data.operationId);
    if (known === null) return this.transient(data.operationId, 'OPERATION_NOT_FOUND');
    if (known === 'damaged') return this.transient(data.operationId, 'RECORD_DAMAGED');
    if (known.phase !== 'proposed') return this.reconcile(known);
    const pending = this.pending.get(data.operationId);
    // Proposed before a restart (or a library switch): never resumed on wake.
    if (!pending || pending.intent !== known.intent) return this.finish(known, 'INTERRUPTED');
    this.pending.delete(data.operationId);
    const binding = pending.binding;
    if (data.intent !== pending.intent) return this.finish(known, 'INTENT_MISMATCH');
    if (!this.authorized(binding, data.authorization)) return this.finish(known, this.gate.epoch() === 0 ? 'REMOTE_WRITES_OFF' : 'AUTHORIZATION_REVOKED');
    if (!(this.clock() < Date.parse(binding.expiresAt))) return this.finish(known, 'OPERATION_EXPIRED');
    let started = false;
    try {
      const receipt = this.deployments.apply({ planId: binding.planId, expectState: binding.expectedState, confirm: true }, {
        check: context => {
          this.recheck(binding, context);
          // Last, with nothing between them and the record: still in time, then the main process's authorization for this write,
          // used up atomically so no other operation (and no second attempt at this one) can be authorized by the same ticket.
          invariant(this.clock() < Math.min(Date.parse(binding.expiresAt), data.authorization.startBy ?? Infinity), 'OPERATION_EXPIRED', 'This request expired.');
          invariant(data.authorization.epoch === binding.epoch && this.gate.consume(data.authorization), this.gate.epoch() === 0 ? 'REMOTE_WRITES_OFF' : 'AUTHORIZATION_REVOKED', 'Permission for this request was withdrawn.');
          // The last step before anything is staged: the operation, its plan and its binding go to private storage, so that after a
          // crash it is found by its ID and reconciled from the journal and receipts, never written a second time.
          this.write({ ...known, phase: 'applying', updatedAt: iso(this.clock()) });
          started = true;
        },
      });
      // The plan already had a receipt (carried out some other way): nothing was written for this operation.
      if (!started) return this.finish(known, 'PLAN_ALREADY_USED');
      return this.settle({ ...known, phase: 'applying' }, binding, receipt);
    } catch (error) {
      if (!started) return this.finish(known, codeOf(error));
      const record = this.read(data.operationId);
      return record && record !== 'damaged' ? this.reconcile(record) : this.transient(data.operationId, 'RECORD_DAMAGED');
    }
  }

  /**
   * Where an operation stands, by its ID: for a lost acknowledgement, a duplicate delivery or a restart. A write whose answer was
   * lost is finished or restored through the deployment journal and answered from its receipt; one that was proposed and not
   * applied before a restart is ended (`INTERRUPTED`). Never writes skill files of its own.
   */
  status(input: unknown): OperationResult {
    const { operationId } = idOnly.parse(input), known = this.read(operationId);
    if (known === null) return this.transient(operationId, 'OPERATION_NOT_FOUND');
    if (known === 'damaged') return this.transient(operationId, 'RECORD_DAMAGED');
    return this.reconcile(known);
  }

  /** The person declined, or the main process gave up waiting: a proposal ends here. Once a write has started it can't be cancelled. */
  cancel(input: unknown): OperationResult {
    const { operationId } = idOnly.parse(input), known = this.read(operationId);
    if (known === null) return this.transient(operationId, 'OPERATION_NOT_FOUND');
    if (known === 'damaged') return this.transient(operationId, 'RECORD_DAMAGED');
    if (known.phase === 'proposed') return this.finish(known, 'CANCELLED');
    return this.reconcile(known);
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Checks

  private approvalOf(itemId: string, revision: string): Approval | undefined {
    return this.wb.approvals().filter(a => a.itemId === itemId && a.revision === revision && a.trust === 'local').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }
  /** A merge from GitHub waiting to be finished. When that can't be told, it counts as one: remote writes fail closed. */
  private merging() { try { return fs.existsSync(path.join(this.wb.root, '.git')) && mergeInProgress(this.wb.root); } catch { return true; } }
  private live(binding: OperationBinding) { return binding.epoch !== 0 && binding.epoch === this.gate.epoch() && this.clock() < Date.parse(binding.expiresAt); }
  private authorized(binding: OperationBinding, ticket: GateTicket) { return ticket.epoch === binding.epoch && this.gate.holds(ticket); }

  private prepare(request: OperationRequest, requestDigest: string, at: number): Omit<Pending, 'intent'> {
    invariant(request.expiresAt > at, 'OPERATION_EXPIRED', 'This request expired.');
    invariant(!this.merging(), 'GIT_CONFLICT', 'A merge from GitHub is in progress.');
    const library = libraryIdentity(this.wb.root).library;
    invariant(library !== null && library === request.library, 'LIBRARY_MISMATCH', 'This request is for another library.');
    const target = this.wb.targets().find(t => t.id === request.targetId);
    invariant(target, 'TARGET_NOT_ENROLLED', 'This location is not set up on this machine.');
    invariant(target.scope === 'personal', 'TARGET_NOT_PERSONAL', 'Remote requests install into personal skill locations only.');
    invariant(skillLocation(target) === request.location, 'TARGET_CHANGED', 'This location is mapped differently now.');
    const item = this.wb.getItem(request.itemId);
    invariant(item.kind === 'skill', 'NOT_A_SKILL', 'Remote requests install skills only.');
    invariant(!item.deletedAt, 'ITEM_DELETED', 'This skill is in the trash.');
    invariant(!item.conflictHeads?.length, 'GIT_CONFLICT', 'This skill has an unresolved conflict from GitHub.');
    const revision = this.wb.getRevision(item.id, request.revision);
    invariant(revision.kind === 'skill', 'NOT_A_SKILL', 'Remote requests install skills only.');
    const approval = this.approvalOf(item.id, revision.hash);
    invariant(approval, 'APPROVAL_REQUIRED', 'This exact revision is not approved on this machine.');
    const rendered = renderedDigest(revision.content, revision.files);
    invariant(rendered === request.rendered, 'RENDERED_MISMATCH', 'This revision’s files differ from the request.');
    const files = reviewFiles(revision.content, revision.files), totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    invariant(totalBytes <= MAX_ATTACHMENT_BYTES, 'TARGET_TOO_LARGE', 'An installed skill folder holds at most 25 MiB.');
    // The plan comes from this library and this target (render checks the approval and refuses links on the way).
    const plan = this.deployments.plan({ itemId: item.id, revision: revision.hash, targetId: target.id });
    const history = this.deployments.receipts().filter(r => r.destination === plan.destination), last = history.at(-1);
    const owner = last?.status === 'applied' ? last : null;
    // Kiln wrote here before and nothing is there now: removed on this machine (by Kiln or by hand), which only this machine undoes.
    invariant(plan.operation === 'replace' || !history.length, 'REMOVED_HERE', 'Kiln installed this skill here before and it was removed.');
    if (plan.blocked) throw new WorkbenchError(/^([A-Z_]+):/.exec(plan.blocked)?.[1] ?? 'TARGET_BLOCKED', plan.blocked.replace(/^[A-Z_]+: /, ''));
    if (request.prior.state === 'absent') invariant(plan.operation === 'create', 'STATE_CHANGED', 'Something is installed there now.');
    else {
      invariant(plan.operation === 'replace' && owner && plan.expectedState === request.prior.digest && (request.prior.revision === undefined || owner.revision === request.prior.revision), 'STATE_CHANGED', 'The copy there changed since the request was made.');
      invariant(plan.expectedState !== plan.proposedHash, 'ALREADY_INSTALLED', 'This revision is already installed there.');
    }
    const epoch = this.gate.epoch();
    invariant(epoch !== 0, 'REMOTE_WRITES_OFF', 'Remote requests are off.');
    const expiresAt = Math.min(request.expiresAt, at + OPERATION_TTL_MS, Date.parse(plan.expiresAt)), folder = path.basename(plan.destination);
    const binding: OperationBinding = bindingSchema.parse({
      version: 1, operationId: request.operationId, action: 'install', library, itemId: item.id, revision: revision.hash, rendered, approvedAt: approval.createdAt,
      targetId: target.id, location: request.location, root: path.resolve(target.root), destination: plan.destination, folder,
      planId: plan.id, operation: plan.operation, expectedState: plan.expectedState, proposedHash: plan.proposedHash,
      priorReceipt: owner?.id ?? null, priorRevision: owner?.revision ?? null,
      epoch, proposedAt: iso(at), expiresAt: iso(expiresAt), request: requestDigest,
    } satisfies OperationBinding);
    let previous: Revision | null = null;
    if (owner) { try { previous = this.wb.getRevision(owner.itemId, owner.revision); } catch { previous = null; } }
    const before = new Map((previous ? reviewFiles(previous.content, previous.files) : []).map(f => [f.path, f.sha256]));
    const proposal: Omit<OperationProposal, 'intent'> = {
      state: 'awaiting-confirmation', operationId: request.operationId, itemId: item.id, revision: revision.hash, rendered, title: revision.title, location: request.location, folder,
      operation: plan.operation, replaces: owner ? { revision: owner.revision, digest: owner.hash } : null,
      files: files.map(f => ({ ...f, change: !before.has(f.path) ? 'added' as const : before.get(f.path) === f.sha256 ? 'same' as const : 'changed' as const })),
      removed: [...before.keys()].filter(p => !files.some(f => f.path === p)),
      totalBytes, invocation: { before: previous ? invocationOf(previous) : null, after: invocationOf(revision) }, expiresAt: binding.expiresAt,
    };
    return { binding, proposal: proposal as OperationProposal };
  }

  /** Under the library lock, after the deployment's own checks and before the ticket is used up (`ApplyCheck`). */
  private recheck(b: OperationBinding, { plan, target, current, owner }: Parameters<ApplyCheck>[0]) {
    invariant(this.clock() < Date.parse(b.expiresAt), 'OPERATION_EXPIRED', 'This request expired.');
    invariant(plan.id === b.planId && plan.itemId === b.itemId && plan.revision === b.revision && plan.targetId === b.targetId && plan.destination === b.destination
      && plan.proposedHash === b.proposedHash && plan.expectedState === b.expectedState && plan.operation === b.operation && plan.blocked === null, 'PLAN_TAMPERED', 'The plan changed after it was confirmed.');
    invariant(target.id === b.targetId && target.scope === 'personal' && path.resolve(target.root) === b.root && skillLocation(target) === b.location, 'TARGET_CHANGED', 'This location changed since it was confirmed.');
    invariant(libraryIdentity(this.wb.root).library === b.library, 'LIBRARY_MISMATCH', 'This library’s identity changed.');
    invariant(!this.merging(), 'GIT_CONFLICT', 'A merge from GitHub is in progress.');
    const item = this.wb.getItem(b.itemId), revision = this.wb.getRevision(b.itemId, b.revision);
    invariant(item.kind === 'skill' && revision.kind === 'skill', 'NOT_A_SKILL', 'Remote requests install skills only.');
    invariant(!item.deletedAt, 'ITEM_DELETED', 'This skill is in the trash.');
    invariant(!item.conflictHeads?.length, 'GIT_CONFLICT', 'This skill has an unresolved conflict from GitHub.');
    invariant(renderedDigest(revision.content, revision.files) === b.rendered, 'RENDERED_MISMATCH', 'This revision’s files changed.');
    invariant(this.approvalOf(b.itemId, b.revision)?.createdAt === b.approvedAt, 'APPROVAL_CHANGED', 'This revision’s approval changed since it was confirmed.');
    invariant(current === b.expectedState, 'STATE_CHANGED', 'The copy there changed since it was confirmed.');
    invariant((owner?.id ?? null) === b.priorReceipt, 'TARGET_UNMANAGED', 'Who owns the copy there changed since it was confirmed.');
    invariant(b.operation === 'replace' || !this.deployments.receipts().some(r => r.destination === b.destination), 'REMOVED_HERE', 'Kiln installed this skill here before and it was removed.');
    invariant(!fs.lstatSync(b.destination, { throwIfNoEntry: false })?.isSymbolicLink(), 'LINKED', 'A link is there now.');
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Results and reconciliation

  /** The installed copy read back against its receipt, now. */
  private readBack(receipt: Receipt) {
    const receipts = this.deployments.receipts(), latest = receipts.filter(r => r.destination === receipt.destination).at(-1), now = receipts.find(r => r.id === receipt.id) ?? receipt;
    let actual: string | null = null, unreadable = false;
    try { const files = readDestination(receipt.destination); actual = files === null ? null : digest(files); } catch { unreadable = true; }
    const state = latest?.id !== receipt.id ? 'superseded' : now.status !== 'applied' ? now.status : unreadable ? 'unreadable' : actual === null ? 'missing' : actual === receipt.hash ? 'verified' : 'drifted';
    return { state, verified: state === 'verified' && Boolean(this.approvalOf(receipt.itemId, receipt.revision)) };
  }
  private receiptView(r: Receipt): OperationResult['receipt'] {
    return { id: r.id, revision: r.revision, hash: r.hash, previousHash: r.previousHash, previousRevision: r.previousRevision, status: r.status, createdAt: r.createdAt };
  }
  /** Whether a receipt is the one this operation's write produced: its own plan, skill, revision, location and bundle. */
  private ofBinding(r: Receipt, b: OperationBinding) {
    return r.planId === b.planId && r.itemId === b.itemId && r.revision === b.revision && r.targetId === b.targetId && r.destination === b.destination && r.hash === b.proposedHash;
  }
  /**
   * A recorded result's `check`, from the evidence now: the receipt it names must still be recorded here (`unrecorded`), be this
   * operation's and say what the result says (`mismatched`), and then read back as `readBack` says. Never the recorded check.
   */
  private evidence(binding: OperationBinding | null, view: OperationResult['receipt']): OperationResult['check'] {
    if (!view) return null;
    const receipt = binding ? this.deployments.receipts().find(r => r.id === view.id) : undefined;
    if (!binding || !receipt) return { state: 'unrecorded', verified: false };
    const same = receipt.revision === view.revision && receipt.hash === view.hash && receipt.previousHash === view.previousHash
      && receipt.previousRevision === view.previousRevision && receipt.createdAt === view.createdAt;
    if (!same || !this.ofBinding(receipt, binding)) return { state: 'mismatched', verified: false };
    return this.readBack(receipt);
  }
  private outcome(operationId: string, code: string | null, about: { itemId: string | null; revision: string | null; location: SkillLocation | null; folder: string | null }, extra: { written?: boolean; receipt?: Receipt | null; verified?: boolean; state?: OperationState } = {}): OperationResult {
    const state: OperationState = extra.state ?? (code === null ? (extra.verified ? 'verified' : 'failed') : stateOf(code, extra.written ?? false));
    return resultSchema.parse({
      operationId, state, code, message: messageOf(code),
      written: extra.written ?? false, ...about, receipt: extra.receipt ? this.receiptView(extra.receipt) : null,
      check: extra.receipt ? this.readBack(extra.receipt) : null, at: iso(this.clock()),
    });
  }
  private about(binding: OperationBinding | null) { return { itemId: binding?.itemId ?? null, revision: binding?.revision ?? null, location: binding?.location ?? null, folder: binding?.folder ?? null }; }
  /** A result that isn't recorded: nothing about the operation here changes (unknown, damaged, a reused ID, remote writes off). */
  private transient(operationId: string, code: string) { return this.outcome(operationId, code, this.about(null)); }
  /** Ends an operation with this outcome and records it. */
  private finish(record: OperationRecord, code: string | null, extra: { written?: boolean; receipt?: Receipt | null; verified?: boolean } = {}) {
    this.pending.delete(record.operationId);
    const result = this.outcome(record.operationId, code, this.about(record.binding), extra);
    this.write({ ...record, phase: 'done', result, updatedAt: result.at });
    return result;
  }
  /** A write that produced this receipt: verified once its files read back as recorded. A receipt that isn't this operation's is no evidence of it. */
  private settle(record: OperationRecord, binding: OperationBinding, receipt: Receipt) {
    if (!this.ofBinding(receipt, binding)) return this.finish(record, 'NOT_VERIFIED', { written: true });
    const check = this.readBack(receipt);
    return this.finish(record, check.verified ? null : 'NOT_VERIFIED', { written: true, receipt, verified: check.verified });
  }
  private currentState(destination: string) { try { const files = readDestination(destination); return files === null ? null : digest(files); } catch { return undefined; } }

  private reconcile(record: OperationRecord): OperationResult {
    if (record.phase === 'done') {
      // The outcome it had; the check is the evidence now, never the one recorded, so a later edit, removal, newer install, lost or
      // replaced receipt or withdrawn approval shows. Nothing is written.
      const result = record.result!;
      return { ...result, check: this.evidence(record.binding, result.receipt) };
    }
    if (record.phase === 'proposed') {
      const pending = this.pending.get(record.operationId);
      if (!pending || pending.intent !== record.intent) return this.finish(record, 'INTERRUPTED');
      if (pending.binding.epoch !== this.gate.epoch()) return this.finish(record, this.gate.epoch() === 0 ? 'REMOTE_WRITES_OFF' : 'AUTHORIZATION_REVOKED');
      if (!(this.clock() < Date.parse(pending.binding.expiresAt))) return this.finish(record, 'OPERATION_EXPIRED');
      return this.outcome(record.operationId, null, this.about(record.binding), { state: 'awaiting-confirmation' });
    }
    // 'applying': the write started and its answer was lost. The deployment journal finishes or restores it; the receipts say which.
    const binding = record.binding!;
    try { this.deployments.recover({ planId: binding.planId }); } catch { /* Whatever is still open is reported below. */ }
    const attempts = this.deployments.attempts(binding.planId);
    if (attempts.open) {
      // Not ended: asking again tries recovery again once the files are sorted out on this machine. Written unless its journal
      // proves the folder was never touched.
      return this.outcome(record.operationId, 'RECOVERY_REQUIRED', this.about(binding), { written: attempts.touched });
    }
    const receipt = this.deployments.receipts().filter(r => r.planId === binding.planId).at(-1);
    // No receipt: the journal ended before the folder was touched (staging failed: nothing replaced, its owner unchanged), or was
    // never written (nothing staged).
    if (!receipt) return this.finish(record, attempts.failedUntouched ? 'STAGING_FAILED' : 'INTERRUPTED');
    if (receipt.status === 'applied') return this.settle(record, binding, receipt);
    const written = this.currentState(binding.destination) !== binding.expectedState;
    return this.finish(record, receipt.status === 'partial' ? (written ? 'APPLY_FAILED' : 'STAGING_FAILED') : written ? 'APPLY_FAILED' : 'RESTORED', { written, receipt });
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Records

  /** An operation's record, null when there is none, 'damaged' when it can't be trusted (never treated as absent). */
  private read(operationId: string): OperationRecord | 'damaged' | null {
    const file = this.file(operationId);
    try {
      noLinks(path.dirname(file));
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return null;
      if (!stat.isFile()) return 'damaged';
      const record = recordSchema.parse(readJson(file));
      const consistent = record.operationId === operationId
        && (record.binding === null ? record.intent === null && record.phase === 'done' : record.intent === digest(record.binding) && record.binding.operationId === operationId && record.binding.request === record.request)
        && (record.phase === 'done' ? this.consistentResult(record) : record.result === null);
      return consistent ? record : 'damaged';
    } catch { return 'damaged'; }
  }
  /**
   * Whether an ended record's result is one this code could have written for it: this operation, the binding's skill and folder, a
   * receipt only of the binding's own bundle, and a state and message that follow from its code. `verified` needs a written,
   * applied receipt. Anything else was changed on disk.
   */
  private consistentResult({ operationId, binding: b, result: r }: OperationRecord) {
    if (!r || r.operationId !== operationId || r.message !== messageOf(r.code) || (r.receipt === null) !== (r.check === null)) return false;
    if (r.code === null ? r.state !== 'verified' || !r.written || r.receipt?.status !== 'applied' : r.state !== stateOf(r.code, r.written)) return false;
    if (!b) return r.receipt === null && !r.written;
    return r.itemId === b.itemId && r.revision === b.revision && r.location === b.location && r.folder === b.folder
      && (r.receipt === null || (r.receipt.revision === b.revision && r.receipt.hash === b.proposedHash));
  }
  private write(record: OperationRecord) { writeJson(this.file(record.operationId), recordSchema.parse(record)); }
  /** Ends proposals that can no longer be applied (expired, or from a closed epoch), so none waits in memory for nothing. */
  private sweep() {
    for (const [operationId, pending] of [...this.pending]) {
      if (this.live(pending.binding)) continue;
      const record = this.read(operationId);
      if (record && record !== 'damaged' && record.phase === 'proposed') this.reconcile(record);
      else this.pending.delete(operationId);
    }
  }
  /** Forgets records past the retry window, at most once an hour. */
  private prune() {
    const at = Date.now();
    if (at - this.prunedAt < 60 * 60_000) return;
    this.prunedAt = at;
    try {
      const entries = fs.readdirSync(this.folder).filter(n => /^[A-Za-z0-9_-]{16,128}\.json$/.test(n) && !this.pending.has(n.slice(0, -5)))
        .map(n => ({ n, at: fs.lstatSync(path.join(this.folder, n)).mtimeMs })).sort((a, b) => b.at - a.at);
      entries.forEach((e, i) => { if (i >= RECORD_MAX || e.at < at - RECORD_TTL_MS) fs.rmSync(path.join(this.folder, e.n), { force: true }); });
    } catch { /* Pruning is best effort. */ }
  }
}
