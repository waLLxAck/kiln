import { MAX_ATTACHMENT_BYTES } from '../protocol/limits';
import { targetSkillsFolder, skillLocation, skillLocationLabel, locationFolder, type SkillLocation } from '../providers/skill-locations';
import { readInstalledCopy } from './keep';
import { DISPOSABLE_ENTRIES } from '../domain/skills-import';
import { CopyStates, FolderIndex, RACY_MS } from './copies';
import { factsCache, type RevisionFacts, type RevisionFactsCache } from '../domain/revision-facts';
import { libraryIdentity } from '../domain/library-identity';
import { scanAgents } from '../domain/agents-import';
import { agentFolder } from '../domain/agent-format';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Workbench } from '../domain/workbench';
import { invariant } from '../domain/errors';
import { isTextFile, skillName, validateContent } from '../domain/content';
import { isBinaryFile, looksLikeText } from '../domain/text';
import type { LocalInventory } from '../cloud/schemas';
import { hashSchema, idSchema, type Approval, type Installation, type Item, type Plan, type ProviderId, type Receipt, type Revision, type Snapshot, type Target } from '../protocol/schema';
import { contained, digest, noLinks, now, readJson, readRecords, safeRelative, underLock, withLock, writeJson } from '../storage/files';

export function readDestination(destination: string): Record<string, string> | null {
  noLinks(destination);
  if (!fs.existsSync(destination)) return null;
  if (fs.statSync(destination).isFile()) return { '.instruction': fs.readFileSync(destination).toString('base64') };
  const files: Record<string, string> = {};
  let bytes = 0;
  const visit = (dir: string, relative: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (DISPOSABLE_ENTRIES.includes(entry.name)) continue;
      invariant(!entry.isSymbolicLink(), 'SYMLINK_REJECTED', 'A managed destination contains a symlink.');
      const name = relative ? `${relative}/${entry.name}` : entry.name; safeRelative(name);
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file, name);
      else {
        invariant(entry.isFile(), 'INVALID_TARGET', 'Destination contains a special file.');
        bytes += fs.statSync(file).size; invariant(bytes <= MAX_ATTACHMENT_BYTES, 'TARGET_TOO_LARGE', 'Destination exceeds the managed bundle size limit.');
        files[name] = fs.readFileSync(file).toString('base64');
      }
    }
  };
  visit(destination, ''); return files;
}
const stateHash = (files: Record<string, string> | null) => files === null ? null : digest(files);
const COMPARE_TEXT_LIMIT = 200_000;
/** One path present in the library revision, the installed folder, or both. `library`/`installed` hold decoded text for text files, null otherwise. */
export type ComparedFile = { path: string; status: 'same' | 'changed' | 'only_library' | 'only_installed'; text: boolean; library: string | null; installed: string | null; librarySize: number | null; installedSize: number | null; /** `full` only: the bytes (base64) on each side of a binary file, or of text UTF-8 would change, so the agent's copies are exact. */ data?: { library: string | null; installed: string | null } };
/**
 * `changedAt`: when anything in the copy last changed. `savedAt`: when the compared revision (the item's current one, possibly an
 * unapproved draft) was saved, and `approved` whether it is approved here. `wrote`: the revision
 * Kiln installed here, when it was saved and when Kiln wrote it, if Kiln wrote the copy. `same`: the revision of this item the
 * copy holds exactly, if it holds one (then it is an older version, not an edit). Together they say which side is newer.
 */
export type Comparison = { destination: string; revision: string; exists: boolean; files: ComparedFile[];
  /** The copy's whole state (every file, uncut), null when it can't be read. With `revision` it pins down both sides, however the text is cut for display. */
  installedHash: string | null;
  /** For a link (symlink or junction): the folder it points to, whose files are compared. */
  linkedTo: string | null;
  changedAt: string | null; savedAt: string | null; approved: boolean; wrote: { revision: string; savedAt: string | null; at: string } | null;
  same: { revision: string; savedAt: string | null; approved: boolean } | null };
/** When anything in a copy last changed: the newest modification time of its files and folders (a folder's records a deletion). */
function newestChange(destination: string): string | null {
  let newest = 0;
  const visit = (file: string) => {
    const stat = fs.statSync(file);
    newest = Math.max(newest, stat.mtimeMs);
    if (stat.isDirectory()) for (const name of fs.readdirSync(file)) if (!DISPOSABLE_ENTRIES.includes(name)) visit(path.join(file, name));
  };
  try { visit(fs.realpathSync(destination)); } catch { return null; }
  return newest ? new Date(newest).toISOString() : null;
}
export type RemovalEntry = { itemId: string; title: string; destination: string; fingerprint: string; method: 'delete' | 'unlink' | 'backup' | 'blocked'; reason: string; result?: string; error?: string };
export type RemovalPlan = { id: string; itemIds: string[]; entries: RemovalEntry[]; createdAt: string; complete?: boolean };

type Journal = {
  id: string; destination: string; stage: string; backup: string; expected: string | null; proposed: string | null; receipt: Receipt; phase: 'prepared' | 'switched' | 'complete';
  /**
   * False until just before the attempt first moves anything at the destination. A journal still `false` proves the destination was
   * never touched by it. Journals written before this field existed lack it and are treated as possibly touched.
   */
  touched?: boolean;
  /** Why an attempt that never touched the destination failed. Such an attempt writes no receipt: the copy there, its owner and its rollback stay as they were. */
  failed?: string;
};
/**
 * A caller's own last check of a plan, which `apply` runs under the library lock after its own checks and immediately before it
 * stages or switches anything: throwing refuses the apply with nothing written. Passed in code by callers in the worker (Kiln
 * Cloud binds a plan to what the person reviewed: domain/cloud-local.ts, domain/cloud-operations.ts), never from router input.
 */
export type ApplyCheck = (context: { plan: Plan; target: Target; current: string | null; owner: Receipt | undefined }) => void;
/** Whether a rendered bundle is one file (an agent or instruction resource) rather than a folder. A skill is always a folder, even one that bundles a file named `.instruction`. */
const singleFile = (files: Record<string, string>) => Object.keys(files).length === 1 && Object.hasOwn(files, '.instruction');
/**
 * An installed skill folder holds at most 25 MiB, SKILL.md included (`readDestination` reads no more), while a library skill may
 * bundle 25 MiB of files besides SKILL.md, and Kiln Cloud bundles carry it whole. Such a skill is refused when the install is
 * planned, before anything is staged or recorded, never part-way through.
 */
export const TOO_LARGE_TO_INSTALL = 'TARGET_TOO_LARGE: An installed skill folder holds at most 25 MiB, SKILL.md included. Keep this skill in the library, or make its files smaller.';
const TOO_LARGE_SKIPPED = 'skipped: larger than an installed skill folder can be (25 MiB, SKILL.md included)';
const tooLargeToInstall = (files: Record<string, string>) => !singleFile(files) && Object.values(files).reduce((n, b64) => n + Buffer.byteLength(b64, 'base64'), 0) > MAX_ATTACHMENT_BYTES;

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKILL_LOCATIONS = ['agents', 'claude', 'codex', 'copilot'] as const;
const skillRoot = (target: Target) => target.skillFolder === 'custom' ? path.resolve(target.root) : contained(target.root, targetSkillsFolder(target));
const skillPath = (target: Target, name: string) => target.skillFolder === 'custom' ? name : `${targetSkillsFolder(target)}/${name}`;

export class DeploymentService {
  /** Bumped by every receipt this service writes, so cached receipts and the installations stamp never miss Kiln's own changes. */
  private generation = 0;
  /** Receipts as last read, oldest first, with the latest per destination; re-read when the folder or `generation` changes. */
  private receiptCache?: { key: string; list: Receipt[]; latest: Map<string, Receipt> };
  /** Approvals read once for a whole batch (sync, update all); see `batch`. */
  private batchApprovals?: Approval[];
  /** Installed copies' state hashes, re-read only when a copy's files change (copies.ts). */
  private readonly states: CopyStates;
  /** For `wrote`, per revision hash: a revision with a disposable attachment's rendered and copy hashes, or null. Revisions never change. */
  private readonly legacyCopies = new Map<string, { rendered: string; copy: string } | null>();
  constructor(private wb: Workbench) { this.states = new CopyStates(wb.local); }
  private get facts(): RevisionFactsCache { return factsCache(this.wb); }
  private receiptState() {
    const dir = path.join(this.wb.local, 'receipts'), stat = fs.statSync(dir, { throwIfNoEntry: false });
    // Receipts are written by atomic rename, which changes the folder's modification time, also when another process writes one.
    // A folder changed in the last few seconds by someone else is read again each time, in case its clock had not ticked (RACY_MS).
    const key = `${this.generation}:${stat?.mtimeMs}:${stat?.ctimeMs}`, recent = !stat || (stat.mtimeMs > Date.now() - RACY_MS && stat.mtimeMs !== this.ownWrite);
    if (this.receiptCache?.key !== key || recent) {
      const list = readRecords(dir, v => v as Receipt).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const latest = new Map<string, Receipt>(); for (const receipt of list) latest.set(receipt.destination, receipt);
      this.receiptCache = { key, list, latest };
    }
    return this.receiptCache;
  }
  receipts() { return [...this.receiptState().list]; }
  /** The receipts folder's modification time after this service's last write: that change is known, so not "racy". */
  private ownWrite = -1;
  private writeReceipt(receipt: Receipt) {
    const dir = path.join(this.wb.local, 'receipts');
    writeJson(path.join(dir, `${receipt.id}.json`), receipt); this.generation++;
    this.ownWrite = fs.statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? -1;
  }
  /** Approvals, read once per batch when inside one. */
  private approvals() { return this.batchApprovals ?? this.wb.approvals(); }
  /** Approves through the library, keeping a batch's approvals current. */
  private approve(input: Parameters<Workbench['approve']>[0]) { const approval = this.wb.approve(input); if (this.batchApprovals) this.batchApprovals = this.wb.approvals(); return approval; }
  /**
   * Runs many installs or updates with approvals read once instead of once per plan, apply and render (skills.sync read every
   * approval about a thousand times for fifty entries). Receipts are cached across calls anyway (`receiptState`).
   */
  batch<T>(action: () => T): T {
    if (this.batchApprovals) return action();
    this.batchApprovals = this.wb.approvals();
    try { return action(); } finally { this.batchApprovals = undefined; }
  }
  private target(id: string) {
    const target = this.wb.targets().find(t => t.id === id); invariant(target, 'TARGET_NOT_ENROLLED', 'Enroll this environment before deployment.'); noLinks(target.root); return target;
  }
  /** `leafLink` lets the destination itself be a link (its parents still may not), for a caller that handles that link. */
  private render(itemId: string, revision: string, target: Target, read?: Revision, leafLink = false) {
    const item = this.wb.getItem(itemId), bundle = read?.itemId === itemId && read.hash === revision ? read : this.wb.getRevision(itemId, revision);
    invariant(!item.deletedAt, 'ITEM_DELETED', 'Restore this item before deploying.');
    invariant(['skill', 'agent', 'instruction'].includes(bundle.kind), 'NOT_DEPLOYABLE', 'Only skills, agents and instruction resources can be deployed.');
    invariant(target.skillFolder !== 'custom' || bundle.kind === 'skill', 'INVALID_TARGET', 'This personal folder accepts skills only.');
    invariant(this.approvals().some(a => a.itemId === itemId && a.revision === revision && a.trust === 'local'), 'APPROVAL_REQUIRED', 'Approve this exact revision before deployment. Imported approval records are historical evidence only.');
    const errors = validateContent(bundle); invariant(!errors.length, 'VALIDATION_FAILED', errors.join('\n'));
    let relative: string, files: Record<string, string>;
    if (bundle.kind === 'skill') {
      relative = skillPath(target, skillName(bundle));
      files = { 'SKILL.md': Buffer.from(bundle.content).toString('base64'), ...bundle.files };
    } else if (bundle.kind === 'agent') {
      invariant(bundle.agent?.provider === target.provider, 'AGENT_CLIENT_MISMATCH', 'Choose the client this agent was written for.');
      relative = `${agentFolder(target.provider, target.scope)}/${bundle.agent.filename}`;
      files = { '.instruction': Buffer.from(bundle.content).toString('base64') };
    } else {
      invariant(Object.keys(bundle.files).length === 0, 'INSTRUCTION_ASSETS_UNSUPPORTED', 'Instruction attachments require explicit scope mapping. Use a skill bundle for supporting files.');
      relative = target.provider === 'copilot' ? (target.scope === 'project' ? '.github/copilot-instructions.md' : '.copilot/copilot-instructions.md') : target.scope === 'project' ? (target.provider === 'codex' ? 'AGENTS.md' : 'CLAUDE.md') : (target.provider === 'codex' ? '.codex/AGENTS.md' : '.claude/CLAUDE.md');
      files = { '.instruction': Buffer.from(bundle.content).toString('base64') };
    }
    const destination = contained(target.root, relative); noLinks(leafLink ? path.dirname(destination) : destination);
    return { destination, files, proposedHash: digest(files) };
  }
  /** Whether a receipt makes a copy this item's: its own, or one written for a copy since merged into it (consolidation). */
  private owns(receipt: Receipt | undefined, itemId: string): receipt is Receipt { return Boolean(receipt) && (receipt!.itemId === itemId || this.wb.mergedTarget(receipt!.itemId) === itemId); }
  private latest(destination: string) { const last = this.receiptState().latest.get(destination); return last?.status === 'applied' ? last : undefined; }
  plan(input: unknown): Plan {
    const data = z.object({ itemId: idSchema, revision: hashSchema, targetId: idSchema }).parse(input);
    return withLock(this.wb.canonical, () => {
      const rendered = this.render(data.itemId, data.revision, this.target(data.targetId));
      const current = readDestination(rendered.destination), expectedState = stateHash(current), owner = this.latest(rendered.destination);
      let blocked: string | null = null;
      if (tooLargeToInstall(rendered.files)) blocked = TOO_LARGE_TO_INSTALL;
      else if (current && !this.owns(owner, data.itemId)) blocked = 'TARGET_UNMANAGED: This destination is not owned by this item. Existing files will not be replaced.';
      else if (owner && this.wrote(owner, expectedState) !== expectedState) blocked = 'TARGET_DRIFTED: Destination changed outside Kiln. Restore or inspect it before applying.';
      const plan: Plan = { id: randomUUID(), ...data, ...rendered, expectedState, operation: current ? 'replace' : 'create', createdAt: now(), expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), blocked };
      writeJson(path.join(this.wb.local, 'plans', `${plan.id}.json`), plan); return plan;
    });
  }
  apply(input: unknown, options: { check?: ApplyCheck } = {}): Receipt {
    const data = z.object({ planId: idSchema, expectState: hashSchema.nullable(), confirm: z.literal(true) }).parse(input);
    return withLock(this.wb.canonical, () => {
      const existing = this.receipts().find(r => r.planId === data.planId);
      if (existing) { invariant(existing.status === 'applied', 'PLAN_ALREADY_USED', 'This plan already finished. Create a fresh plan.'); return existing; }
      const plan = readJson(path.join(this.wb.local, 'plans', `${data.planId}.json`)) as Plan;
      invariant(plan.id === data.planId && Date.parse(plan.expiresAt) > Date.now(), 'PLAN_EXPIRED', 'Create a fresh deployment preview.');
      invariant(!plan.blocked, 'TARGET_BLOCKED', plan.blocked ?? 'Destination blocked.');
      const target = this.target(plan.targetId), rendered = this.render(plan.itemId, plan.revision, target);
      invariant(rendered.destination === plan.destination && digest(rendered.files) === plan.proposedHash && digest(plan.files) === plan.proposedHash, 'PLAN_TAMPERED', 'Plan no longer matches its approved bundle.');
      const previousFiles = readDestination(plan.destination), current = stateHash(previousFiles), owner = this.latest(plan.destination);
      invariant(current === data.expectState && current === plan.expectedState, 'TARGET_DRIFTED', 'Destination changed after preview. No files were written.');
      invariant(current === null || (this.owns(owner, plan.itemId) && this.wrote(owner, current) === current), 'TARGET_UNMANAGED', 'Destination ownership changed.');
      options.check?.({ plan, target, current, owner });
      const receipt: Receipt = { id: randomUUID(), planId: plan.id, itemId: plan.itemId, revision: plan.revision, targetId: plan.targetId, destination: plan.destination, hash: plan.proposedHash, previousHash: current, previousFiles, previousRevision: owner?.itemId === plan.itemId ? owner.revision : null, status: 'applied', createdAt: now(), newSessionRequired: true };
      this.switchBundle(target, receipt, rendered.files, current);
      this.wb.record('deployed', `Deployed approved snapshot to ${target.name}; start a new agent session`, plan.itemId, plan.revision);
      return receipt;
    });
  }
  private switchBundle(target: Target, receipt: Receipt, files: Record<string, string> | null, expected: string | null) {
    const destination = path.resolve(receipt.destination), root = path.resolve(target.root);
    invariant(destination.startsWith(root + path.sep), 'INVALID_PATH', 'Destination escapes the enrolled root.'); noLinks(destination);
    const stage = `${destination}.kiln-stage-${receipt.id}`, backup = `${destination}.kiln-backup-${receipt.id}`;
    invariant(!fs.existsSync(stage) && !fs.existsSync(backup), 'RECOVERY_REQUIRED', 'An unfinished deployment needs recovery first.');
    // Before the journal and the stage: a folder `readDestination` would refuse to read back is never written, even in part.
    invariant(!files || !tooLargeToInstall(files), 'TARGET_TOO_LARGE', TOO_LARGE_TO_INSTALL.slice('TARGET_TOO_LARGE: '.length));
    const journal: Journal = { id: receipt.id, destination, stage, backup, expected, proposed: stateHash(files), receipt, phase: 'prepared', touched: false };
    const journalFile = path.join(this.wb.local, 'journals', `${receipt.id}.json`);
    writeJson(journalFile, journal);
    // `staged`: this attempt created the stage, so it may remove it. `touched`: a rename at the destination succeeded. A rename
    // that fails moves nothing, so until then the destination is as this attempt found it.
    let staged = false, touched = false;
    try {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      if (files) {
        if (singleFile(files)) {
          const fd = fs.openSync(stage, 'wx'); staged = true;
          try { fs.writeFileSync(fd, Buffer.from(files['.instruction'], 'base64')); } finally { fs.closeSync(fd); }
        } else {
          fs.mkdirSync(stage); staged = true;
          for (const [name, content] of Object.entries(files)) { const file = contained(stage, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.from(content, 'base64'), { flag: 'wx' }); }
        }
        invariant(stateHash(readDestination(stage)) === journal.proposed, 'STAGING_FAILED', 'Staged snapshot failed integrity verification.');
      }
      invariant(stateHash(readDestination(destination)) === expected, 'TARGET_DRIFTED', 'Destination changed while staging.');
      // On disk before the first move, so that recover() after a crash knows whether the destination may have been touched.
      journal.touched = true; writeJson(journalFile, journal);
      if (fs.existsSync(destination)) { fs.renameSync(destination, backup); touched = true; }
      if (files) { fs.renameSync(stage, destination); touched = true; }
      invariant(stateHash(readDestination(destination)) === journal.proposed, 'APPLY_FAILED', 'Installed snapshot failed verification.');
      journal.phase = 'switched'; writeJson(journalFile, journal);
      this.writeReceipt(receipt);
      journal.phase = 'complete'; writeJson(journalFile, journal);
      this.removeOwnedSibling(backup, root, expected);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!touched && !fs.existsSync(backup)) {
        // Never touched: no receipt, so the copy there keeps its owner, its receipt history and its rollback (a `partial` receipt
        // would become the folder's latest and disown it). Remove only what this attempt staged, then close the journal with the
        // failure as the evidence. If that fails, the journal stays open and recover() finishes it the same way.
        try {
          if (staged) fs.rmSync(stage, { recursive: true, force: true });
          writeJson(journalFile, { ...journal, phase: 'complete', touched: false, failed: message } satisfies Journal);
        } catch { /* Left for recover(). */ }
        throw error;
      }
      // Something moved: recover() decides from the journal, and this receipt says the attempt didn't finish.
      receipt.status = 'partial'; receipt.error = message;
      this.writeReceipt(receipt);
      throw error;
    }
  }
  private removeOwnedSibling(file: string, root: string, expected: string | null) {
    if (!fs.existsSync(file)) return;
    const resolved = path.resolve(file);
    invariant(resolved.startsWith(path.resolve(root) + path.sep) && /\.kiln-(backup|stage)-[a-f0-9-]+$/.test(resolved), 'INVALID_PATH', 'Cleanup path is not a managed staging path.');
    invariant(stateHash(readDestination(resolved)) === expected, 'TARGET_DRIFTED', 'Staging files changed; preserving them for inspection.');
    fs.rmSync(resolved, { recursive: true });
  }
  rollback(input: unknown) {
    const data = z.object({ receiptId: idSchema, expectState: hashSchema, confirm: z.literal(true) }).parse(input);
    return withLock(this.wb.canonical, () => {
      const receipt = this.receipts().find(r => r.id === data.receiptId); invariant(receipt && receipt.status === 'applied', 'RECEIPT_NOT_FOUND', 'Choose an active successful receipt.');
      const latest = this.latest(receipt.destination); invariant(latest?.id === receipt.id, 'STALE_RECEIPT', 'Only the latest deployment can be rolled back.');
      const state = stateHash(readDestination(receipt.destination)), wrote = this.wrote(receipt, state);
      invariant(state === wrote && [receipt.hash, wrote].includes(data.expectState), 'TARGET_DRIFTED', 'Installed files changed. Rollback will not overwrite those changes.');
      const target = this.target(receipt.targetId);
      if (receipt.previousFiles) {
        invariant(receipt.previousRevision, 'APPROVAL_REQUIRED', 'Previous approved revision is missing.');
        const rendered = this.render(receipt.itemId, receipt.previousRevision, target);
        invariant(rendered.destination === receipt.destination && rendered.proposedHash === receipt.previousHash && digest(receipt.previousFiles) === receipt.previousHash, 'BUNDLE_TAMPERED', 'Rollback bundle no longer matches an approved revision.');
      }
      const reversal: Receipt = { ...receipt, id: randomUUID(), planId: `rollback-${receipt.id}`, revision: receipt.previousRevision ?? receipt.revision, hash: receipt.previousHash ?? digest({}), previousFiles: null, previousHash: null, previousRevision: null, status: receipt.previousFiles ? 'applied' : 'rolled_back', createdAt: now() };
      this.switchBundle(target, reversal, receipt.previousFiles, wrote);
      this.writeReceipt({ ...receipt, status: 'rolled_back' });
      this.wb.record('rolled_back', `Reversed deployment to ${target.name}`, receipt.itemId, reversal.revision); return reversal;
    });
  }
  uninstall(input: unknown, check?: (receipt: Receipt, target: Target) => void) {
    const data = z.object({ receiptId: idSchema, expectState: hashSchema, confirm: z.literal(true) }).parse(input);
    return withLock(this.wb.canonical, () => {
      const receipt = this.receipts().find(r => r.id === data.receiptId);
      invariant(receipt && this.latest(receipt.destination)?.id === receipt.id, 'STALE_RECEIPT', 'Choose the current Kiln-owned installation.');
      const target = this.target(receipt.targetId);
      check?.(receipt, target);
      const previousFiles = readDestination(receipt.destination);
      const state = stateHash(previousFiles), wrote = this.wrote(receipt, state);
      invariant([receipt.hash, wrote].includes(data.expectState) && state === wrote, 'TARGET_DRIFTED', 'Installed files changed outside Kiln. Uninstall will not delete those changes.');
      const removal: Receipt = { ...receipt, id: randomUUID(), planId: `uninstall-${receipt.id}`, status: 'uninstalled', previousHash: wrote, previousFiles, previousRevision: receipt.revision, createdAt: now() };
      this.switchBundle(target, removal, null, wrote);
      this.wb.record('uninstalled', 'Uninstalled matching Kiln-owned skill; library and revision history retained', receipt.itemId, receipt.revision);
      return removal;
    });
  }
  /** Folder name a skill occupies inside a provider's skills directory, or '' when the item has no usable name. */
  private folderName(item: Item, revision?: Revision) {
    if (item.kind === 'agent') return (revision ?? this.wb.getRevision(item.id)).agent?.filename ?? '';
    let name = '';
    try { name = skillName(revision ?? this.wb.getRevision(item.id)); } catch { /* Unreadable revisions are reported by the library warnings. */ }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) name = item.source.match(/\/([^/]+)\/SKILL\.md$/)?.[1] ?? '';
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ? name : '';
  }
  private skillDestination(target: Target, name: string, revision?: Revision) {
    invariant(target.skillFolder !== 'custom' || !revision || revision.kind === 'skill', 'INVALID_TARGET', 'This personal folder accepts skills only.');
    if (revision?.kind === 'agent') {
      invariant(revision.agent?.provider === target.provider, 'AGENT_CLIENT_MISMATCH', 'Choose the client this agent was written for.');
      const errors = validateContent(revision); invariant(!errors.length, 'VALIDATION_FAILED', errors.join('\n'));
      return contained(target.root, `${agentFolder(target.provider, target.scope)}/${name}`);
    }
    return contained(target.root, skillPath(target, name));
  }
  /** Reads a destination even when it is a junction, by following it once. */
  private currentState(destination: string) {
    try { return stateHash(readDestination(destination)); }
    catch { try { return stateHash(readDestination(fs.realpathSync(destination))); } catch { return null; } }
  }
  private renderedHash(revision: Revision) { return digest(revision.kind === 'agent' ? { '.instruction': Buffer.from(revision.content).toString('base64') } : { 'SKILL.md': Buffer.from(revision.content).toString('base64'), ...revision.files }); }
  /**
   * File-by-file comparison of the current library revision against whatever sits in the skill folder, so a
   * "differs" or "drifted" verdict can be inspected rather than trusted. Text files carry their decoded contents
   * (capped) for a line diff; binary files carry sizes only. Nothing is written.
   */
  compare(input: unknown): Comparison {
    // `full`: every text file whole and every binary file's bytes, for the agent's copy of both sides; the dialog gets text cut at
    // COMPARE_TEXT_LIMIT and binary files by size.
    const data = z.object({ itemId: idSchema, targetId: idSchema, full: z.boolean().default(false) }).parse(input);
    const item = this.wb.getItem(data.itemId), revision = this.wb.getRevision(item.id), target = this.target(data.targetId);
    invariant(['skill', 'agent'].includes(revision.kind), 'NOT_DEPLOYABLE', 'Only installed skills and agents can be compared.');
    const name = this.folderName(item, revision); invariant(name, 'INVALID_NAME', 'This skill has no valid folder name.');
    const destination = this.skillDestination(target, name, revision);
    const library: Record<string, string> = revision.kind === 'agent' ? { '.instruction': Buffer.from(revision.content).toString('base64') } : { 'SKILL.md': Buffer.from(revision.content).toString('base64'), ...revision.files };
    let installed: Record<string, string> | null = null;
    try { installed = readDestination(destination); } catch { try { installed = readDestination(fs.realpathSync(destination)); } catch { installed = null; } }
    const decode = (base64: string) => { const text = Buffer.from(base64, 'base64').toString('utf8'); return !data.full && text.length > COMPARE_TEXT_LIMIT ? text.slice(0, COMPARE_TEXT_LIMIT) + '\n… truncated for display' : text; };
    const size = (base64: string) => Buffer.from(base64, 'base64').length;
    // Text that reads back as the same bytes. Any other (a UTF-16 PowerShell script, say) also travels as bytes in a full comparison,
    // so the agent's copy, and an edited version built from it, keeps it exactly.
    const roundTrips = (base64: string | undefined) => { if (base64 === undefined) return true; const bytes = Buffer.from(base64, 'base64'); return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes); };
    const files: ComparedFile[] = [...new Set([...Object.keys(library), ...Object.keys(installed ?? {})])].sort().map(file => {
      // A .diff or a .pth is text too: what a file of no known binary type holds decides, so neither side of a script or patch is
      // hidden as binary. An image stays binary even when empty.
      const a = library[file], b = installed?.[file], text = file === '.instruction' || isTextFile(file) || (!isBinaryFile(file) && [a, b].every(data => data === undefined || looksLikeText(Buffer.from(data, 'base64'))));
      const status: ComparedFile['status'] = a === undefined ? 'only_installed' : b === undefined ? 'only_library' : a === b ? 'same' : 'changed';
      return { path: file === '.instruction' ? revision.agent?.filename ?? file : file, status, text, library: a === undefined ? null : text ? decode(a) : null, installed: b === undefined ? null : text ? decode(b) : null, librarySize: a === undefined ? null : size(a), installedSize: b === undefined ? null : size(b), ...(data.full && (!text || ![a, b].every(roundTrips)) ? { data: { library: a ?? null, installed: b ?? null } } : {}) };
    });
    const savedAt = (hash: string) => { try { return this.wb.getRevision(item.id, hash).createdAt; } catch { return null; } };
    const owner = this.latest(destination), wrote = this.owns(owner, item.id) ? { revision: owner.revision, savedAt: savedAt(owner.revision), at: owner.createdAt } : null;
    // The copy may be an earlier revision of this item, put back by another tool or never updated: then nothing in it is an edit.
    let same: Comparison['same'] = null;
    const approved = new Set(this.wb.approvals().filter(a => a.itemId === item.id && a.trust === 'local' && !a.revokedAt).map(a => a.revision));
    const installedHash = installed ? stateHash(installed) : null;
    if (installed) {
      const hash = installedHash;
      for (let at: string | null = item.revision, steps = 0; at && steps < 500; steps++) {
        let facts: RevisionFacts; try { facts = this.facts.get(item, at); } catch { break; }
        if (facts.rendered === hash) { same = { revision: at, savedAt: savedAt(at), approved: approved.has(at) }; break; }
        at = facts.parent;
      }
      this.facts.save();
    }
    let linkedTo: string | null = null;
    try { if (fs.lstatSync(destination).isSymbolicLink()) linkedTo = fs.realpathSync(destination); } catch { /* Gone, or a link to nothing: nothing to name. */ }
    return { destination, revision: revision.hash, exists: installed !== null, files, installedHash, linkedTo, changedAt: installed ? newestChange(destination) : null, savedAt: revision.createdAt, approved: approved.has(revision.hash), wrote, same };
  }
  /** `folderName` from a revision's facts, so scans need not read the revision. */
  private nameOf(item: Item, facts: RevisionFacts | null) {
    if (item.kind === 'agent') return facts?.kind === 'agent' ? facts.name : '';
    let name = facts && facts.kind !== 'agent' ? facts.name : '';
    if (!NAME.test(name)) name = item.source.match(/\/([^/]+)\/SKILL\.md$/)?.[1] ?? '';
    return NAME.test(name) ? name : '';
  }
  /** `skillDestination` from a revision's facts. */
  private destinationOf(target: Target, name: string, facts: RevisionFacts) {
    if (facts.kind === 'agent') {
      invariant(facts.provider === target.provider, 'AGENT_CLIENT_MISMATCH', 'Choose the client this agent was written for.');
      invariant(!facts.problems.length, 'VALIDATION_FAILED', facts.problems.join('\n'));
      return contained(target.root, `${agentFolder(target.provider, target.scope)}/${name}`);
    }
    return contained(target.root, skillPath(target, name));
  }
  /**
   * Where copies of an item's current revision sit on this machine: its folder name under every enrolled target, and for a skill
   * under all four skill locations of each target's root. Existence comes from one listing per folder (`folders`), not a probe
   * per path. Null when the item's revision cannot be read or gives no folder name, as the installations list always skipped those.
   */
  private present(item: Item, targets: Target[], folders: FolderIndex, revision = this.revisionFacts(item)) {
    if (!revision) return null;
    const name = this.nameOf(item, revision); if (!name) return null;
    if (revision.kind === 'agent' && revision.problems.length) return null;
    const candidates = targets.filter(target => revision.kind !== 'agent' || (revision.provider === target.provider && !target.skillFolder)).map(target => ({ target, location: skillLocation(target), destination: this.destinationOf(target, name, revision) }));
    if (revision.kind === 'skill') {
      for (const target of targets) if (target.skillFolder !== 'custom') for (const location of SKILL_LOCATIONS) {
        const destination = contained(target.root, `${locationFolder(location, target.scope)}/${name}`);
        if (!candidates.some(c => c.destination === destination)) candidates.push({ target: { ...target, id: '', provider: location === 'agents' ? 'codex' : location }, location, destination });
      }
    }
    const seen = new Set<string>(), copies: (typeof candidates[number] & { linked: boolean })[] = [];
    for (const candidate of candidates) {
      if (seen.has(candidate.destination)) continue;
      seen.add(candidate.destination);
      const found = folders.find(candidate.destination);
      if (found) copies.push({ ...candidate, linked: found.linked });
    }
    return { revision, copies };
  }
  private revisionFacts(item: Item) { try { return this.facts.get(item); } catch { return null; } }
  private scanned(itemId?: string | string[]) {
    return (Array.isArray(itemId) ? itemId.map(id => this.wb.getItem(id)) : itemId ? [this.wb.getItem(itemId)] : this.wb.listItems()).filter(item => ['skill', 'agent'].includes(item.kind));
  }
  /**
   * Every copy of these items on this machine (all when none are given), by item: the same copies `installations` lists, found
   * without reading or hashing any of them. For counts (the Usage view's "installed but unused").
   */
  locate(itemId?: string | string[]): { itemId: string; destination: string }[] {
    const targets = this.wb.targets(), folders = new FolderIndex();
    const result = this.scanned(itemId).flatMap(item => (this.present(item, targets, folders)?.copies ?? []).map(copy => ({ itemId: item.id, destination: copy.destination })));
    this.facts.save();
    return result;
  }
  /**
   * Kiln Cloud's view of this machine (packages/cloud/service.ts): copies of library skills in personal skill locations, by the
   * folder name on disk, with each copy's state, the digest of its files now and of the approved revision; and every library skill
   * with its approved digest. `scope` names this library on this machine (sharing consent is given per library) and `library`
   * the identity its clones share (`kiln.json`), as digests. No paths, no contents, and a title only when the approved revision
   * is the current one, so a draft's title never leaves. The main process filters this to what the person chose to share.
   *
   * Each folder (location and name) is one copy of one item, though several items can find it: a draft reusing an installed
   * skill's name, or two items under one folder name. The item whose receipt wrote it owns it. A folder Kiln didn't write goes to
   * the item whose approved revision it holds, then whose current revision it holds, then to an approved item over one never
   * approved, and finally to the lowest item ID: never to whichever item the library happens to list first.
   */
  cloudInventory(): LocalInventory {
    const { approvals, skills, copies: installed, digests, current } = this.cloudCopies();
    const items = new Map<string, { item: Item; name: string; title: string; approved: string | null }>();
    for (const item of skills) {
      const facts = current.get(item.id); if (!facts || item.deletedAt) continue;
      const name = this.nameOf(item, facts); if (!name || name.length > 100) continue;
      const approved = this.approvedFacts(item, approvals, facts);
      items.set(item.id, { item, name, title: approved?.hash === item.revision ? item.title.slice(0, 200) : '', approved: approved?.facts.rendered ?? null });
    }
    this.facts.save();
    const locations = new Set<SkillLocation>(this.wb.targets().filter(t => t.scope === 'personal').map(t => skillLocation(t)));
    const folders = new Map<string, { copy: Installation & { location: typeof SKILL_LOCATIONS[number] }; name: string; digest: string | null; score: number }[]>();
    for (const copy of installed) {
      const entry = items.get(copy.itemId), location = copy.location;
      if (!entry || copy.scope !== 'personal' || !location || location === 'custom') continue;
      const name = path.basename(copy.destination);
      if (!NAME.test(name) || name.length > 100) continue;
      const digest = digests.get(copy)!;
      const score = (copy.receiptId !== null ? 8 : 0) + (digest !== null && digest === entry.approved ? 4 : 0) + (copy.matches ? 2 : 0) + (entry.approved !== null ? 1 : 0);
      const key = `${location}/${name}`;
      folders.set(key, [...(folders.get(key) ?? []), { copy: { ...copy, location }, name, digest, score }]);
    }
    const copies: LocalInventory['copies'] = [];
    const receipts = new Map(this.receipts().map(r => [r.id, r]));
    for (const candidates of folders.values()) {
      const { copy, name, digest } = candidates.sort((a, b) => b.score - a.score || (a.copy.itemId < b.copy.itemId ? -1 : a.copy.itemId > b.copy.itemId ? 1 : 0))[0];
      const entry = items.get(copy.itemId)!;
      locations.add(copy.location);
      const state = copy.state === 'drifted' ? 'changed' : copy.state === 'external' ? 'external' : copy.outdated ? 'outdated' : 'installed';
      const receipt = copy.receiptId && receipts.get(copy.receiptId);
      const revision = receipt && !copy.linked && copy.state === 'installed' && this.wrote(receipt, digest) === digest &&
        approvals.some(a => a.itemId === copy.itemId && a.revision === receipt.revision && !a.revokedAt) ? receipt.revision : null;
      copies.push({ item: copy.itemId, name, title: entry.title, location: copy.location, state, digest, approved: entry.approved,
        ...(revision ? { revision } : {}) });
    }
    let repositoryId: string | null = null;
    try { repositoryId = z.object({ repositoryId: z.string().uuid() }).parse(readJson(path.join(this.wb.root, 'kiln.json'))).repositoryId; } catch { /* A library without kiln.json has no shared identity. */ }
    return {
      scope: createHash('sha256').update(`kiln-cloud-scope/1\n${path.resolve(this.wb.root)}\n${repositoryId ?? ''}`).digest('hex'),
      // The identity bundles carry too (domain/library-identity.ts): a library without kiln.json may have one of its own.
      library: libraryIdentity(this.wb.root).library,
      locations: SKILL_LOCATIONS.filter(l => locations.has(l)), copies,
      skills: [...items.values()].map(e => ({ item: e.item.id, name: e.name, title: e.item.title.slice(0, 200), approved: e.approved })),
    };
  }
  installations(itemId?: string | string[]): Installation[] {
    return this.scanCopies(this.scanned(itemId), this.wb.approvals(), itemId === undefined);
  }
  /** One consistent observation per copy: Cloud uses both the installation state and the digest that established it. */
  cloudCopies() {
    const items = this.wb.listItems(true).filter(i => i.kind === 'skill' || i.kind === 'agent'), approvals = this.wb.approvals();
    const current = new Map<string, RevisionFacts>(), digests = new Map<Installation, string | null>();
    const copies = this.scanCopies(items, approvals, true, { current, digests });
    return { skills: items.filter(i => i.kind === 'skill'), approvals, copies, current, digests };
  }
  private scanCopies(items: Item[], approvals: Approval[], all: boolean, cloud?: { current: Map<string, RevisionFacts>; digests: Map<Installation, string | null> }) {
    const result: Installation[] = [], latest = this.receiptState().latest, targets = this.wb.targets();
    const folders = new FolderIndex(), hashed = new Set<string>();
    for (const item of items) {
      this.wb.onScanProgress?.();
      const revision = this.revisionFacts(item); if (!revision) continue;
      if (cloud) { cloud.current.set(item.id, revision); if (item.deletedAt) continue; }
      const found = this.present(item, targets, folders, revision); if (!found) continue;
      const { copies } = found;
      let approved: { hash: string; facts: RevisionFacts } | null | undefined;
      for (const { target, location, destination, linked } of copies) {
        const last = latest.get(destination);
        let owned = last?.status === 'applied' && this.owns(last, item.id) ? last : undefined;
        // A link is hashed where it points, but never walked into a checkout's dependencies (see CopyStates).
        const current = this.states.hash(destination, linked); hashed.add(destination);
        if (owned && !linked && current !== null && current !== this.wrote(owned, current)) owned = this.settle(item, target, destination, owned, current, approvals) ?? owned;
        const state: Installation['state'] = owned ? (current === this.wrote(owned, current) ? 'installed' : 'drifted') : 'external';
        const outdated = owned && state === 'installed' && this.behindFacts(item, target, destination, owned, approved === undefined ? approved = this.approvedFacts(item, approvals, revision) : approved);
        const copy: Installation = { itemId: item.id, targetId: target.id, provider: target.provider, location: revision.kind === 'skill' ? location : undefined, scope: target.scope, destination, state, linked, matches: current !== null && current === revision.rendered, receiptId: owned?.id ?? null, ...(outdated ? { outdated: true as const } : {}) };
        result.push(copy); cloud?.digests.set(copy, current);
      }
    }
    this.facts.save(); this.states.save(all ? hashed : undefined);
    return result;
  }
  /**
   * Changes whenever what `installations` reports may have changed, so the desktop can skip asking while it stays the same:
   * Kiln's own deployment writes, the receipts, targets and installs.json files, each target's skill and agent folders (a copy
   * added, removed or renamed by anything), each Kiln-owned copy's folder and SKILL.md (an edit outside Kiln), and the items and
   * local approvals given (a new revision changes `matches`, an approval `outdated`). An edit deeper inside a copy, or inside an
   * external copy, that leaves those untouched shows on the next change or explicit refresh. Costs a few hundred stats, no reads.
   */
  installationsStamp(library: Pick<Snapshot, 'items' | 'approvals' | 'targets'>): string {
    const times: number[] = [];
    const statStamp = (file: string) => {
      try { const stat = fs.statSync(file, { throwIfNoEntry: false }); if (!stat) return '-'; times.push(stat.mtimeMs); return `${stat.size}:${stat.mtimeMs}`; } catch { return '!'; }
    };
    const parts = [String(this.generation), statStamp(path.join(this.wb.local, 'receipts')), statStamp(path.join(this.wb.local, 'targets')), statStamp(path.join(this.wb.canonical, 'installs.json'))];
    const folders = new Set<string>();
    for (const target of library.targets) {
      if (target.skillFolder !== 'custom') for (const location of SKILL_LOCATIONS) folders.add(path.join(target.root, locationFolder(location, target.scope)));
      folders.add(path.join(target.root, targetSkillsFolder(target)));
      if (!target.skillFolder) folders.add(path.join(target.root, agentFolder(target.provider, target.scope)));
    }
    for (const folder of [...folders].sort()) parts.push(`${folder}=${statStamp(folder)}`);
    for (const receipt of this.receiptState().latest.values()) if (receipt.status === 'applied') parts.push(`${statStamp(receipt.destination)}/${statStamp(path.join(receipt.destination, 'SKILL.md'))}`);
    // While something changed in the last few seconds the stamp changes on every call, so a second change in the same clock tick
    // is not missed on a file system with coarse timestamps (see RACY_MS).
    const recent = Date.now() - RACY_MS; if (times.some(time => time > recent)) parts.push(String(Date.now()));
    for (const item of library.items) if (item.kind === 'skill' || item.kind === 'agent') parts.push(`${item.id}:${item.revision}:${item.deletedAt ?? ''}:${item.mergedInto ?? ''}:${item.source}`);
    for (const approval of library.approvals) if (approval.trust === 'local') parts.push(`${approval.itemId}:${approval.revision}:${approval.createdAt}`);
    return digest(parts).slice(0, 32);
  }
  private removalCopies(itemIds: string[]): Installation[] {
    const copies = this.installations(itemIds), { list: receipts, latest } = this.receiptState(), targets = this.wb.targets();
    for (const receipt of receipts.filter(r => itemIds.includes(r.itemId) && r.status === 'applied')) {
      if (latest.get(receipt.destination)?.id !== receipt.id || copies.some(c => c.destination === receipt.destination)) continue;
      const target = targets.find(t => t.id === receipt.targetId), item = this.wb.getItem(receipt.itemId);
      if (!target || !['skill', 'agent'].includes(item.kind)) continue;
      const root = item.kind === 'agent' ? contained(target.root, agentFolder(target.provider, target.scope)) : skillRoot(target);
      if (path.dirname(path.resolve(receipt.destination)) !== root) continue;
      const stat = fs.lstatSync(receipt.destination, { throwIfNoEntry: false }); if (!stat) continue;
      const current = this.currentState(receipt.destination);
      copies.push({ itemId: item.id, targetId: target.id, provider: target.provider, location: item.kind === 'skill' ? skillLocation(target) : undefined, scope: target.scope, destination: receipt.destination, state: current === this.wrote(receipt, current) ? 'installed' : 'drifted', linked: stat.isSymbolicLink(), matches: current === this.renderedHash(this.wb.getRevision(item.id)), receiptId: receipt.id });
    }
    return copies;
  }
  private removalEntry(copy: Installation): RemovalEntry {
    const item = this.wb.getItem(copy.itemId);
    const base = { itemId: item.id, title: item.title, destination: copy.destination, reason: '' };
    try {
      noLinks(path.dirname(copy.destination));
      const stat = fs.lstatSync(copy.destination);
      if (stat.isSymbolicLink()) return { ...base, fingerprint: digest({ link: fs.readlinkSync(copy.destination), ino: stat.ino }), method: 'unlink' };
      const files = readDestination(copy.destination);
      invariant(files !== null, 'TARGET_CHANGED', 'Copy no longer exists.');
      return { ...base, fingerprint: digest({ files, ino: stat.ino }), method: copy.matches && copy.state === 'installed' ? 'delete' : 'backup' };
    } catch (error) {
      return { ...base, fingerprint: '', method: 'blocked', reason: error instanceof Error ? error.message : String(error) };
    }
  }
  previewRemoval(input: unknown): RemovalPlan {
    const { itemIds } = z.object({ itemIds: z.array(idSchema).min(1).max(5000) }).parse(input);
    const ids = [...new Set(itemIds)];
    const copies = this.removalCopies(ids);
    const unique = [...new Map(copies.map(copy => [path.resolve(copy.destination).toLowerCase(), copy])).values()];
    const plan: RemovalPlan = { id: randomUUID(), itemIds: ids, entries: unique.map(copy => this.removalEntry(copy)), createdAt: now() };
    writeJson(path.join(this.wb.local, 'removal-plans', `${plan.id}.json`), plan);
    return plan;
  }
  removeAllLocal(input: unknown): RemovalPlan {
    const { planId } = z.object({ planId: idSchema, confirm: z.literal(true) }).parse(input);
    const file = path.join(this.wb.local, 'removal-plans', `${planId}.json`);
    const plan = readJson(file) as RemovalPlan;
    if (plan.complete) return plan;
    const ids = z.array(idSchema).min(1).max(5000).parse(plan.itemIds);
    // Only paths still derived from selected items and configured roots may be removed.
    const copies = new Map(this.removalCopies(ids).map(copy => [copy.destination, copy]));
    for (const entry of plan.entries) {
      if (entry.result) continue;
      delete entry.error;
      try {
        const copy = copies.get(entry.destination);
        if (!copy) {
          invariant(!fs.lstatSync(entry.destination, { throwIfNoEntry: false }), 'TARGET_CHANGED', 'This path is no longer a known installation. Refresh the preview.');
          entry.result = 'Already absent';
        } else {
          const current = this.removalEntry(copy);
          invariant(entry.method !== 'blocked' && current.method === entry.method && current.fingerprint === entry.fingerprint, 'TARGET_CHANGED', current.reason || 'Copy changed since preview. Nothing was removed; create a new preview.');
          if (entry.method === 'unlink') {
            this.removeLink(entry.destination);
            const owner = this.latest(entry.destination);
            if (owner?.itemId === copy.itemId) {
              const closed: Receipt = { ...owner, id: randomUUID(), planId: `bulk-unlink-${plan.id}`, status: 'uninstalled', previousHash: null, previousFiles: null, previousRevision: owner.revision, createdAt: now() };
              this.writeReceipt(closed);
            }
            entry.result = 'Link removed; destination untouched';
          }
          else if (entry.method === 'delete') {
            const receipt = this.latest(entry.destination);
            invariant(receipt && receipt.itemId === copy.itemId, 'STALE_RECEIPT', 'Installation ownership changed. Refresh the preview.');
            this.uninstall({ receiptId: receipt.id, expectState: receipt.hash, confirm: true });
            entry.result = 'Removed';
          } else {
            const target = this.wb.targets().find(t => t.id === copy.targetId) ?? this.wb.targets().find(t => entry.destination.startsWith(path.resolve(t.root) + path.sep));
            invariant(target, 'TARGET_NOT_ENROLLED', 'Installation root is no longer configured.');
            const backup = this.setAside(entry.destination, target);
            entry.result = `Removed; backup: ${backup}`;
          }
          this.wb.record('uninstalled', `Bulk removal: ${entry.destination}`, copy.itemId);
          if (copy.scope === 'personal' && copy.location !== 'custom') {
            const token = copy.location === 'codex' ? 'codex-native' : copy.location === 'agents' ? 'codex' : copy.provider;
            this.wb.setInstall(copy.itemId, token, false);
          }
        }
      } catch (error) { entry.error = error instanceof Error ? error.message : String(error); }
      writeJson(file, plan);
    }
    const remaining = this.removalCopies(ids);
    for (const id of ids) {
      if (!remaining.some(copy => copy.itemId === id)) for (const provider of this.wb.installs()[id] ?? []) this.wb.setInstall(id, provider, false);
    }
    plan.complete = !plan.entries.some(entry => entry.error);
    writeJson(file, plan);
    return plan;
  }
  /** Personal environment for a provider: the enrolled personal-scope target rooted at the home folder, else the first personal-scope target. */
  personalTarget(provider: ProviderId | 'codex-native', targets = this.wb.targets()) {
    const home = path.resolve(os.homedir()).toLowerCase();
    const personal = targets.filter(t => t.provider === (provider === 'codex-native' ? 'codex' : provider) && t.scope === 'personal' && t.skillFolder === (provider === 'codex-native' ? '.codex/skills' : undefined));
    return personal.find(t => path.resolve(t.root).toLowerCase() === home) ?? personal[0];
  }
  /** Direct folder choices stay on this machine. They never imply a Codex install for other machines. */
  private rememberInstall(item: Item, target: Target, wanted: boolean) {
    if (target.scope !== 'personal' || target.skillFolder === 'custom') return;
    this.wb.setInstall(item.id, item.kind === 'skill' && target.skillFolder === '.codex/skills' ? 'codex-native' : target.provider, wanted);
  }
  private removeLink(destination: string) {
    invariant(fs.lstatSync(destination).isSymbolicLink(), 'INVALID_TARGET', 'Expected a link.');
    try { fs.unlinkSync(destination); } catch { fs.rmdirSync(destination); }
    invariant(!fs.lstatSync(destination, { throwIfNoEntry: false }), 'REMOVE_FAILED', 'The link could not be removed.');
  }
  /**
   * Moves a folder into the machine-private `replaced` folder so nothing is lost. When Kiln owned the folder, an
   * `uninstalled` receipt closes that ownership so the destination reads as empty for the next plan.
   */
  private setAside(destination: string, target: Target): string;
  private setAside(destination: string, target: Target, missingOk: true): string | null;
  private setAside(destination: string, target: Target, missingOk = false) {
    const backup = path.join(this.wb.local, 'replaced', `${path.basename(destination)}-${randomUUID()}`);
    const owner = this.latest(destination), present = Boolean(fs.lstatSync(destination, { throwIfNoEntry: false }));
    const previousFiles = owner && present ? (() => { try { return readDestination(destination); } catch { return null; } })() : null;
    // A copy deleted outside Kiln: nothing to keep; only its ownership is closed below.
    if (present || !missingOk) {
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      try { fs.renameSync(destination, backup); } catch { fs.cpSync(destination, backup, { recursive: true }); fs.rmSync(destination, { recursive: true, force: true }); }
    }
    if (owner) {
      const closed: Receipt = { ...owner, id: randomUUID(), planId: `set-aside-${owner.id}`, status: 'uninstalled', previousHash: stateHash(previousFiles), previousFiles, previousRevision: owner.revision, createdAt: now() };
      this.writeReceipt(closed);
      this.wb.record('uninstalled', present ? `Set aside the edited copy in ${target.name}; kept under ${backup}` : `Closed the copy in ${target.name} that was deleted outside Kiln`, owner.itemId, owner.revision);
    }
    return present || !missingOk ? backup : null;
  }
  /**
   * A copy Kiln wrote that changed since, but now holds exactly a revision approved here: approved after the copy was edited (on
   * another machine, or without Keep these changes), or written back by another tool. There is nothing to decide, so it is recorded
   * as that revision, as Update would, and reads as installed (or outdated, for an older approval) instead of edited. Nothing on
   * disk changes. Skipped at once, without waiting, while another process holds the library lock; the next read records it.
   */
  private settle(item: Item, target: Target, destination: string, owned: Receipt, current: string, approvals: Approval[]): Receipt | undefined {
    const revisions = [...new Set(approvals.filter(a => a.itemId === item.id && a.trust === 'local' && !a.revokedAt)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(a => a.revision))];
    const revision = revisions.find(hash => { try { return this.facts.get(item, hash).rendered === current; } catch { return false; } });
    if (!revision) return undefined;
    try {
      return underLock(this.wb.canonical, () => {
        if (this.latest(destination)?.id !== owned.id) return undefined;
        const receipt: Receipt = { id: randomUUID(), planId: `adopt-${randomUUID()}`, itemId: item.id, revision, targetId: target.id, destination, hash: current, previousHash: null, previousFiles: null, previousRevision: null, status: 'applied', createdAt: now(), newSessionRequired: true };
        this.writeReceipt(receipt);
        this.wb.record('adopted', `The copy in ${target.name} already held an approved version, so Kiln recorded it as installed`, item.id, revision);
        return receipt;
      }, 0);
    } catch { return undefined; }
  }
  /**
   * The state hash the copy a receipt wrote reads with now: the receipt's own, except for a revision approved before 0.27.4 with an
   * attachment named __pycache__ or .DS_Store. Its receipt counted that attachment, and a copy is now read without it
   * (DISPOSABLE_ENTRIES), so its copy reads with the hash of its other files. The revision is read only for a copy that differs from
   * its receipt, once per revision, so other copies cost nothing.
   */
  private wrote(receipt: Receipt, current: string | null) {
    if (current === null || current === receipt.hash) return receipt.hash;
    if (!this.legacyCopies.has(receipt.revision)) {
      let legacy: { rendered: string; copy: string } | null = null;
      try {
        const revision = this.wb.getRevision(receipt.itemId, receipt.revision), disposable = (name: string) => name.split('/').some(part => DISPOSABLE_ENTRIES.includes(part));
        if (revision.kind === 'skill' && Object.keys(revision.files).some(disposable))
          legacy = { rendered: this.renderedHash(revision), copy: this.renderedHash({ ...revision, files: Object.fromEntries(Object.entries(revision.files).filter(([name]) => !disposable(name))) }) };
      } catch { /* An unreadable revision has no copy to match. */ }
      this.legacyCopies.set(receipt.revision, legacy);
    }
    const legacy = this.legacyCopies.get(receipt.revision);
    return legacy?.rendered === receipt.hash ? legacy.copy : receipt.hash;
  }
  /** Records Kiln ownership of a folder whose bytes already equal the revision, so it can later be updated or removed like any install. */
  private adopt(target: Target, item: Item, revision: Revision, destination: string) {
    const current = stateHash(readDestination(destination)); invariant(current === this.renderedHash(revision), 'TARGET_UNMANAGED', 'Folder content differs from the library revision.');
    return withLock(this.wb.canonical, () => {
      const receipt: Receipt = { id: randomUUID(), planId: `adopt-${randomUUID()}`, itemId: item.id, revision: revision.hash, targetId: target.id, destination, hash: current, previousHash: null, previousFiles: null, previousRevision: null, status: 'applied', createdAt: now(), newSessionRequired: true };
      this.writeReceipt(receipt);
      this.wb.record('adopted', `Kiln now manages the existing copy in ${target.name}`, item.id, revision.hash); return receipt;
    });
  }
  /**
   * One-click install of the current revision into an enrolled environment.
   * Approves the revision when needed, takes over an identical existing copy, replaces a junction with a real copy,
   * and refuses to overwrite a differing external folder unless `replace` is set (the folder is then set aside, not deleted).
   */
  installSkill(input: unknown) {
    const data = z.object({ itemId: idSchema, targetId: idSchema, expectRevision: hashSchema.optional(), replace: z.boolean().default(false), confirm: z.literal(true) }).parse(input);
    const target = this.target(data.targetId); let item = this.wb.getItem(data.itemId); const revision = this.wb.getRevision(item.id);
    invariant(!data.expectRevision || data.expectRevision === revision.hash, 'REVISION_CONFLICT', 'This item changed. Review the new revision before installing it.');
    invariant(['skill', 'agent'].includes(item.kind), 'NOT_DEPLOYABLE', 'Only skills and agents can be installed here.');
    const errors = validateContent(revision); invariant(!errors.length, 'VALIDATION_FAILED', errors.join('\n'));
    const name = this.folderName(item, revision); invariant(name, 'INVALID_SKILL_NAME', 'Give the skill a lowercase hyphenated name in its frontmatter first.');
    const destination = this.skillDestination(target, name, revision);
    // Refused before anything changes: no approval made, no link removed and no folder set aside for an install that can't happen.
    invariant(item.kind !== 'skill' || !tooLargeToInstall({ 'SKILL.md': Buffer.from(revision.content).toString('base64'), ...revision.files }), 'TARGET_TOO_LARGE', TOO_LARGE_TO_INSTALL.slice('TARGET_TOO_LARGE: '.length));
    if (!this.approvals().some(a => a.itemId === item.id && a.revision === revision.hash && a.trust === 'local')) {
      this.approve({ id: item.id, revision: revision.hash, reviewer: os.userInfo().username, scope: 'Installed from Kiln', note: 'Approved by choosing Install in Kiln.', waivedChecks: 'Installed directly; no trial evidence linked.' });
      item = this.wb.getItem(item.id);
    }
    let setAside: string | null = null, receipt: Receipt | null = null, method: 'installed' | 'updated' | 'adopted' | 'unchanged' = 'installed';
    let link: string | null = null;
    if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
      if (fs.lstatSync(destination).isSymbolicLink()) { link = fs.readlinkSync(destination); this.removeLink(destination); }
      else {
        const owned = this.latest(destination), current = this.currentState(destination), wanted = this.renderedHash(revision);
        const mine = this.owns(owned, item.id);
        if (owned?.itemId === item.id && current === wanted) { receipt = owned; method = 'unchanged'; }
        else if (current === wanted) { receipt = this.adopt(target, item, revision, destination); method = 'adopted'; }
        else if (mine && current === this.wrote(owned, current)) method = 'updated';
        else {
          invariant(data.replace, mine ? 'TARGET_DRIFTED' : 'TARGET_UNMANAGED', mine ? 'The installed copy was edited outside Kiln. Choose Replace to set those edits aside and reinstall.' : `A different “${name}” folder already exists there. Import it into the library first, or choose Replace to set it aside and install the library version.`);
          setAside = this.setAside(destination, target);
        }
      }
    } else if (this.latest(destination)) {
      // Deleted outside Kiln after it was installed. Only this explicit Install puts it back (sync holds it for review), and
      // nothing is there to lose: close the old ownership so the plan creates the folder again.
      this.setAside(destination, target, true);
    }
    try {
      // A link another installer put where Kiln's copy was ends that copy, as a copy deleted outside Kiln does.
      if (link !== null && this.latest(destination)) this.setAside(destination, target, true);
      receipt ??= this.batch(() => {
        const plan = this.plan({ itemId: item.id, revision: revision.hash, targetId: target.id });
        invariant(!plan.blocked, 'TARGET_BLOCKED', plan.blocked ?? 'Destination blocked.');
        return this.apply({ planId: plan.id, expectState: plan.expectedState, confirm: true });
      });
    } catch (error) {
      // The client keeps using what the link pointed to when nothing took its place.
      if (link !== null && !fs.lstatSync(destination, { throwIfNoEntry: false })) try { fs.symlinkSync(link, destination, 'junction'); } catch { /* reported below as the install's own error */ }
      throw error;
    }
    this.rememberInstall(item, target, true);
    return { destination, method, setAside, receipt, provider: target.provider };
  }
  /**
   * One-click removal from an enrolled environment. Kiln-owned copies go through uninstall; junctions are unlinked;
   * an identical external copy is adopted then uninstalled; a differing external copy needs `force`, which sets it aside.
   */
  removeSkill(input: unknown) {
    const data = z.object({ itemId: idSchema, targetId: idSchema, force: z.boolean().default(false), confirm: z.literal(true) }).parse(input);
    const target = this.target(data.targetId), item = this.wb.getItem(data.itemId), revision = this.wb.getRevision(item.id);
    const name = this.folderName(item, revision); invariant(name, 'INVALID_SKILL_NAME', 'This skill has no usable folder name.');
    const destination = this.skillDestination(target, name, revision);
    let method: 'uninstalled' | 'unlinked' | 'set aside' | 'forgotten' | 'absent' = 'absent';
    // Deleted outside Kiln: removing it closes the ownership, so Kiln stops expecting a copy there.
    if (!fs.lstatSync(destination, { throwIfNoEntry: false }) && this.owns(this.latest(destination), item.id)) {
      this.setAside(destination, target, true); method = 'forgotten';
    } else if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
      if (fs.lstatSync(destination).isSymbolicLink()) { this.removeLink(destination); method = 'unlinked'; this.wb.record('uninstalled', `Removed the link in ${target.name}; the linked folder is untouched`, item.id, revision.hash); }
      else {
        let owned = this.latest(destination); const current = this.currentState(destination);
        if (!this.owns(owned, item.id) && current === this.renderedHash(revision)) owned = this.adopt(target, item, revision, destination);
        if (this.owns(owned, item.id) && this.wrote(owned, current) === current) { this.uninstall({ receiptId: owned.id, expectState: owned.hash, confirm: true }); method = 'uninstalled'; }
        else { invariant(data.force, owned ? 'TARGET_DRIFTED' : 'TARGET_UNMANAGED', `The “${name}” folder there differs from your library. Import it first to keep those changes, or choose Remove anyway to set the folder aside.`); this.setAside(destination, target); method = 'set aside'; this.wb.record('uninstalled', `Set aside an external “${name}” folder from ${target.name}`, item.id, revision.hash); }
      }
    }
    this.rememberInstall(item, target, false);
    return { destination, method, provider: target.provider };
  }
  /** Skill folders in an environment that no library item claims. */
  scan(targetId: string) {
    const target = this.target(targetId);
    const root = skillRoot(target);
    const agentsRoot = contained(target.root, agentFolder(target.provider, target.scope));
    const agents = (target.skillFolder ? [] : scanAgents(this.wb, { root: agentsRoot, provider: target.provider })).filter(entry => !entry.imported).map(entry => ({ kind: 'agent' as const, cleanup: null, name: entry.name, destination: entry.path, linked: false, hasSkillFile: !entry.error, realPath: entry.path, error: entry.error }));
    const claimed = new Set(this.wb.listItems().filter(i => i.kind === 'skill').map(i => { let facts: RevisionFacts | null = null; try { facts = this.facts.get(i); } catch { /* Named by its source, as before. */ } return this.nameOf(i, facts); }).filter(Boolean));
    this.facts.save();
    const entries = (fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : []).filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => {
      const destination = path.join(root, entry.name); let realPath = destination;
      try { realPath = fs.realpathSync(destination); } catch { if (entry.isSymbolicLink()) realPath = path.resolve(path.dirname(destination), fs.readlinkSync(destination)); }
      const brokenLink = entry.isSymbolicLink() && !fs.existsSync(destination);
      const emptyFolder = !entry.isSymbolicLink() && fs.readdirSync(destination).length === 0;
      return { cleanup: brokenLink ? 'link' as const : emptyFolder ? 'folder' as const : null, name: entry.name, destination, linked: entry.isSymbolicLink(), hasSkillFile: fs.existsSync(path.join(realPath, 'SKILL.md')), realPath };
    }).filter(entry => !claimed.has(entry.name) || entry.cleanup);
    return { root, agentsRoot, entries: [...entries.map(entry => ({ ...entry, kind: 'skill' as const, error: entry.cleanup === 'link' ? 'Broken link: its destination no longer exists.' : entry.cleanup === 'folder' ? 'Empty folder: no skill files remain.' : '' })), ...agents] };
  }
  cleanScanEntry(input: unknown) {
    const data = z.object({ targetId: idSchema, name: z.string(), confirm: z.literal(true) }).parse(input);
    safeRelative(data.name);
    invariant(!data.name.includes('/'), 'INVALID_PATH', 'Expected a folder name.');
    const target = this.target(data.targetId);
    const destination = contained(target.root, skillPath(target, data.name));
    noLinks(path.dirname(destination));
    const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (!stat) return { destination };
    if (stat.isSymbolicLink()) {
      invariant(!fs.existsSync(destination), 'TARGET_CHANGED', 'This link now points to an existing folder. Refresh before removing it.');
      this.removeLink(destination);
    } else {
      invariant(stat.isDirectory() && fs.readdirSync(destination).length === 0, 'TARGET_CHANGED', 'This folder contains files. Nothing was removed.');
      fs.rmdirSync(destination);
    }
    this.wb.record('uninstalled', `Removed an empty folder or broken link: ${destination}`);
    return { destination };
  }
  /** Copies an unclaimed skill folder into the library as a captured item. The folder itself is left in place. */
  importExternal(input: unknown) {
    const data = z.object({ targetId: idSchema, name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/) }).parse(input);
    const target = this.target(data.targetId);
    const destination = this.skillDestination(target, data.name);
    const real = fs.realpathSync(destination);
    invariant(fs.existsSync(path.join(real, 'SKILL.md')), 'INVALID_FILE', 'This folder has no SKILL.md.');
    const item = this.wb.importResource(path.dirname(real), `${path.basename(real)}/SKILL.md`);
    this.wb.record('imported', `Imported “${data.name}” from ${target.name}`, item.id, item.revision);
    return item;
  }
  /**
   * Brings this machine in line with the desired installs recorded in the library. Missing personal environments are reported, not created.
   * `force` sets copies edited here aside (kept under the private `replaced` folder) and installs the approved revision over them.
   */
  syncInstalls(options: { force?: boolean } = {}) {
    return this.batch(() => {
      const installs = this.wb.installs(), targets = this.wb.targets(); const report: { itemId: string; provider: ProviderId | 'codex-native'; result: string }[] = [];
      for (const [itemId, providers] of Object.entries(installs)) for (const provider of providers) {
        const target = this.personalTarget(provider, targets);
        if (!target) { report.push({ itemId, provider, result: 'skipped: skill location not set up on this machine' }); continue; }
        report.push({ itemId, provider, result: this.installApproved(itemId, target, options) });
      }
      return report;
    });
  }
  /**
   * Installs the latest locally trusted approved revision of an item into one target, as sync does: an identical copy is
   * adopted, a Kiln-owned unchanged copy is updated, anything else (a copy edited here, a different folder of the same name) is
   * skipped, or with `force` set aside and replaced. Never approves; returns the outcome in words rather than throwing, so one
   * bad entry doesn't stop a batch.
   */
  installApproved(itemId: string, target: Target, options: { force?: boolean } = {}) {
    try {
      const item = this.wb.getItem(itemId); if (item.deletedAt) return 'skipped: item is in the trash';
      const approval = this.approvals().filter(a => a.itemId === itemId && a.trust === 'local').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      invariant(approval, 'APPROVAL_REQUIRED', 'No approved revision is available. Review and approve this item before syncing.');
      const revision = this.wb.getRevision(itemId, approval.revision);
      const rendered = this.render(itemId, revision.hash, target, revision, true), destination = rendered.destination;
      // Before any link is removed or copy set aside, force or not: it could never be installed.
      if (tooLargeToInstall(rendered.files)) return TOO_LARGE_SKIPPED;
      // A link (symlink or junction) is never followed: skipped, or with force unlinked so a real copy goes in its place.
      if (fs.lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink()) {
        if (!options.force) return 'skipped: a link to another folder is there';
        this.removeLink(destination);
      }
      const current = readDestination(destination);
      if (current && stateHash(current) === rendered.proposedHash) {
        // Identical bytes: record it as this item's copy of this revision unless that is already so, so later updates and drift
        // checks see it as installed (another item's receipt, or this item's for an older revision, would not).
        const owner = this.latest(destination);
        if (!this.owns(owner, itemId) || owner.hash !== rendered.proposedHash) this.adopt(target, item, revision, destination);
        return 'already installed';
      }
      let plan = this.plan({ itemId, revision: revision.hash, targetId: target.id }), kept: string | null = null;
      if (plan.blocked) {
        const reason = !current ? 'deleted on this machine since Kiln installed it' : plan.blocked.startsWith('TARGET_DRIFTED') ? 'edited on this machine since Kiln installed it' : 'a different folder of this name is already there';
        if (!options.force) return `skipped: ${reason}`;
        kept = this.setAside(destination, target, true);
        try { plan = this.plan({ itemId, revision: revision.hash, targetId: target.id }); this.apply({ planId: plan.id, expectState: plan.expectedState, confirm: true }); }
        catch (error) {
          // Put the set-aside copy back so a failed replacement leaves the folder as it was found.
          if (kept && !fs.existsSync(destination)) { try { fs.renameSync(kept, destination); } catch { fs.cpSync(kept, destination, { recursive: true }); fs.rmSync(kept, { recursive: true, force: true }); } }
          throw error;
        }
        return kept ? `replaced: the previous copy is kept in ${kept}` : 'installed approved revision';
      }
      this.apply({ planId: plan.id, expectState: plan.expectedState, confirm: true });
      return 'installed approved revision';
    } catch (error) { return `failed: ${error instanceof Error ? error.message : String(error)}`; }
  }
  drift() {
    const { list, latest } = this.receiptState();
    return [...new Set(list.map(r => r.destination))].flatMap(destination => {
      const last = latest.get(destination), receipt = last?.status === 'applied' ? last : undefined; if (!receipt) return [];
      try { const actualHash = stateHash(readDestination(destination)); return [{ ...receipt, actualHash, drifted: actualHash !== this.wrote(receipt, actualHash), checkedAt: now() }]; }
      catch (error) { return [{ ...receipt, actualHash: null, drifted: true, checkedAt: now(), error: error instanceof Error ? error.message : String(error) }]; }
    });
  }
  /**
   * What the journals say about the attempts to carry out `planId`: one still open (`recover()` decides), whether such an open
   * one may have moved something at the destination, and whether one ended before touching it (no receipt, nothing replaced).
   */
  attempts(planId: string) {
    const journals = readRecords(path.join(this.wb.local, 'journals'), v => v as Journal).filter(j => j.receipt?.planId === planId), open = journals.filter(j => j.phase !== 'complete');
    return { open: open.length > 0, touched: open.some(j => j.touched !== false), failedUntouched: journals.some(j => j.phase === 'complete' && j.touched === false && typeof j.failed === 'string') };
  }
  /** Finishes or undoes interrupted deployments from their journals: all of them, or only the one carrying out `planId`. */
  recover(options: { planId?: string } = {}) {
    return withLock(this.wb.canonical, () => readRecords(path.join(this.wb.local, 'journals'), v => v as Journal).filter(j => j.phase !== 'complete' && (options.planId === undefined || j.receipt?.planId === options.planId)).map(journal => {
      const target = this.target(journal.receipt.targetId);
      invariant(path.resolve(journal.destination).startsWith(path.resolve(target.root) + path.sep), 'INVALID_PATH', 'Recovery path escapes target.');
      if (journal.touched === false) {
        // Stopped before its first move (the journal says so, written before it): the destination, whatever is there now, was not
        // touched by it, so no receipt is written and its owner and rollback stay. The stage is this attempt's: named for its
        // receipt, absent when the journal was written, and anything there is library bytes it was writing.
        const stage = path.resolve(journal.stage);
        invariant(stage.startsWith(path.resolve(target.root) + path.sep) && /\.kiln-stage-[a-f0-9-]+$/.test(stage), 'INVALID_PATH', 'Cleanup path is not a managed staging path.');
        noLinks(stage); fs.rmSync(stage, { recursive: true, force: true });
        writeJson(path.join(this.wb.local, 'journals', `${journal.id}.json`), { ...journal, phase: 'complete', failed: journal.failed ?? 'Interrupted before the destination was touched.' } satisfies Journal);
        return { id: journal.id, status: 'not started: nothing was replaced' };
      }
      const current = stateHash(readDestination(journal.destination));
      if (current === journal.proposed) {
        journal.receipt.status = journal.proposed === null ? (journal.receipt.planId.startsWith('uninstall-') ? 'uninstalled' : 'rolled_back') : 'applied';
        this.writeReceipt(journal.receipt);
        journal.phase = 'complete'; writeJson(path.join(this.wb.local, 'journals', `${journal.id}.json`), journal);
        this.removeOwnedSibling(journal.backup, target.root, journal.expected);
        return { id: journal.id, status: 'completed' };
      }
      if (current === null && fs.existsSync(journal.backup) && stateHash(readDestination(journal.backup)) === journal.expected) fs.renameSync(journal.backup, journal.destination);
      if (stateHash(readDestination(journal.destination)) === journal.expected) {
        this.removeOwnedSibling(journal.stage, target.root, journal.proposed);
        journal.phase = 'complete'; journal.receipt.status = 'rolled_back';
        this.writeReceipt(journal.receipt);
        writeJson(path.join(this.wb.local, 'journals', `${journal.id}.json`), journal);
        return { id: journal.id, status: 'restored previous state' };
      }
      return { id: journal.id, status: 'partial: files changed; manual inspection required' };
    }));
  }
  // Update installed copies, and keep changes made outside Kiln.
  /** The revision an update installs: the current one when it is approved on this machine, else the newest local approval. */
  approvedRevision(itemId: string, approvals = this.wb.approvals()): Revision | null {
    const item = this.wb.getItem(itemId), local = approvals.filter(a => a.itemId === itemId && a.trust === 'local');
    const hash = local.some(a => a.revision === item.revision) ? item.revision : local.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.revision;
    if (!hash) return null;
    try { return this.wb.getRevision(itemId, hash); } catch { return null; }
  }
  /** `approvedRevision` as facts: what the installations list needs to tell an outdated copy, without reading the revision. */
  private approvedFacts(item: Item, approvals: Approval[], current: RevisionFacts): { hash: string; facts: RevisionFacts } | null {
    const local = approvals.filter(a => a.itemId === item.id && a.trust === 'local');
    const hash = local.some(a => a.revision === item.revision) ? item.revision : local.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.revision;
    if (!hash) return null;
    try { return { hash, facts: hash === item.revision ? current : this.facts.get(item, hash) }; } catch { return null; }
  }
  /** Whether a copy Kiln wrote holds something other than the approved revision, which would be written to this same place. */
  private behindFacts(item: Item, target: Target, destination: string, owned: Receipt, approved: { hash: string; facts: RevisionFacts } | null) {
    if (!approved || owned.revision === approved.hash || approved.facts.rendered === owned.hash) return false;
    try { return this.destinationOf(target, this.nameOf(item, approved.facts), approved.facts) === destination; } catch { return false; }
  }
  private copyLabel(copy: Pick<Installation, 'targetId' | 'scope' | 'location' | 'provider'>) {
    if (copy.scope === 'project') return this.wb.targets().find(t => t.id === copy.targetId)?.name ?? 'project folder';
    if (copy.location === 'custom') return this.wb.targets().find(t => t.id === copy.targetId)?.name ?? skillLocationLabel.custom;
    return copy.location ? skillLocationLabel[copy.location] : ({ codex: 'Codex', claude: 'Claude', copilot: 'Copilot' } as const)[copy.provider];
  }
  private approveHere(item: Item, note: string) {
    this.approve({ id: item.id, revision: item.revision, reviewer: os.userInfo().username, scope: 'Installed from Kiln', note, waivedChecks: 'Approved from Kiln; no trial evidence linked.' });
  }
  /**
   * Update: brings copies Kiln wrote, and that are unchanged since, up to the approved revision through the usual plan and apply,
   * so receipts, backups and drift checks stay as for any install. Copies edited outside Kiln, differing external folders and links
   * are never overwritten; they are reported as skipped. An edited copy whose bytes already equal the approved revision is adopted
   * as it is. `approve` first approves the current revision, which must still be `expect`. This is the one update path: the item
   * header, a location's Update and Machines (through `updateOutdated`) all come here.
   */
  updateInstalls(input: unknown): UpdateResult {
    const data = z.object({ itemId: idSchema, targetId: idSchema.optional(), approve: z.boolean().default(false), expect: hashSchema.optional() }).parse(input);
    const item = this.wb.getItem(data.itemId);
    invariant(!item.deletedAt, 'ITEM_DELETED', 'Restore this item before updating its installs.');
    invariant(['skill', 'agent'].includes(item.kind), 'NOT_DEPLOYABLE', 'Only skills and agents have installed copies to update.');
    let approved = false;
    if (data.approve) {
      invariant(data.expect === item.revision, 'REVISION_CONFLICT', 'This item changed since you opened it. Review the new revision before approving it.');
      if (!this.wb.approvals().some(a => a.itemId === item.id && a.revision === item.revision && a.trust === 'local')) { this.approveHere(item, 'Approved by choosing Approve & update installs in Kiln.'); approved = true; }
    }
    return { ...this.batch(() => this.updateItem(item, this.installations(item.id).filter(c => !data.targetId || c.targetId === data.targetId))), approved };
  }
  /**
   * Update all outdated (Machines): each item with an outdated copy on this machine, or only the copies given, goes through the
   * same update as one item. Never approves. Without `copies` an item's other copies are checked too, so skips are reported.
   */
  updateOutdated(input: unknown = {}): UpdateResult[] {
    const { copies } = z.object({ copies: z.array(z.object({ itemId: idSchema, targetId: idSchema })).max(5000).optional() }).parse(input ?? {});
    const all = this.installations(), chosen = (c: Installation) => !copies || copies.some(x => x.itemId === c.itemId && x.targetId === c.targetId);
    const ids = [...new Set(all.filter(c => c.outdated && chosen(c)).map(c => c.itemId))];
    return this.batch(() => ids.map(id => ({ ...this.updateItem(this.wb.getItem(id), all.filter(c => c.itemId === id && chosen(c))), approved: false })));
  }
  private updateItem(item: Item, copies: Installation[]): Omit<UpdateResult, 'approved'> {
    const revision = this.approvedRevision(item.id, this.approvals()); invariant(revision, 'APPROVAL_REQUIRED', 'Approve a revision before updating installed copies.');
    const wanted = this.renderedHash(revision);
    const updated: UpdatedCopy[] = [], adopted: UpdatedCopy[] = [], skipped: UpdateResult['skipped'] = [];
    let current = 0;
    for (const copy of copies) {
      const label = this.copyLabel(copy), entry = { label, destination: copy.destination, targetId: copy.targetId };
      try {
        if (copy.outdated) {
          const plan = this.plan({ itemId: item.id, revision: revision.hash, targetId: copy.targetId });
          invariant(!plan.blocked && plan.destination === copy.destination, 'TARGET_BLOCKED', plan.blocked ?? 'The approved revision installs to a different folder.');
          this.apply({ planId: plan.id, expectState: plan.expectedState, confirm: true }); updated.push(entry);
        } else if (copy.state === 'installed') current++;
        else if (copy.linked) skipped.push({ ...entry, reason: 'a link to a folder elsewhere' });
        else if (copy.state === 'drifted' && copy.targetId && this.currentState(copy.destination) === wanted) { this.adopt(this.target(copy.targetId), item, revision, copy.destination); adopted.push(entry); }
        else if (copy.state === 'drifted') skipped.push({ ...entry, reason: 'edited outside Kiln' });
        else if (this.currentState(copy.destination) !== wanted) skipped.push({ ...entry, reason: 'not installed by Kiln and different' });
      } catch (error) { skipped.push({ ...entry, reason: (error instanceof Error ? error.message : String(error)).replace(/^[A-Z_]+: /, '') }); }
    }
    return { itemId: item.id, title: item.title, revision: revision.hash, updated, adopted, current, skipped };
  }
  /**
   * Keep these changes: saves an installed copy (edited outside Kiln, an external folder that differs, or a link to one) as a new draft of the
   * same item. The update names the revision the user was looking at, so an edit made meanwhile raises the usual conflict.
   * `exact` says whether the folder's bytes equal the new revision, which is what lets approving adopt it without rewriting.
   * Not under the deployment lock: `wb.update` takes the same (non-reentrant) library lock itself, and approveKept re-reads the
   * folder before adopting it, so a change after keeping is refused there.
   */
  keepCopy(input: unknown) {
    const data = z.object({ itemId: idSchema, targetId: idSchema, expect: hashSchema }).parse(input);
    const item = this.wb.getItem(data.itemId), target = this.target(data.targetId);
    invariant(!item.deletedAt, 'ITEM_DELETED', 'Restore this item before keeping changes into it.');
    invariant(['skill', 'agent'].includes(item.kind), 'NOT_DEPLOYABLE', 'Only skills and agents have installed copies.');
    invariant(item.revision === data.expect, 'REVISION_CONFLICT', 'This item changed elsewhere. Reload it, then keep the installed copy again.');
    const revision = this.wb.getRevision(item.id), name = this.folderName(item, revision); invariant(name, 'INVALID_SKILL_NAME', 'This item has no usable folder name.');
    const destination = this.skillDestination(target, name, revision);
    // A link is kept from the folder it points to (another client's own skills folder, say). That folder is left as it is.
    const linked = fs.lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
    const copy = readInstalledCopy(linked ? fs.realpathSync(destination) : destination, revision.kind === 'agent' ? 'agent' : 'skill');
    invariant(revision.kind === 'agent' || this.folderName(item, { ...revision, content: copy.content }) === name, 'NAME_CHANGED', `The copy’s SKILL.md no longer names the skill “${name}” like its folder. Put the name back, or import the folder as a new item.`);
    const label = this.copyLabel({ targetId: target.id, scope: target.scope, provider: target.provider, location: revision.kind === 'skill' ? skillLocation(target) : undefined });
    const summary = `Kept changes from the ${label} copy`;
    const updated = this.wb.update({ id: item.id, expect: data.expect, summary, value: { ...this.wb.authoring(item.id), content: copy.content, files: copy.files } });
    invariant(updated.revision !== data.expect, 'NOTHING_TO_KEEP', 'The installed copy already matches this revision; there is nothing to keep.');
    // Exact only when nothing was left out and the bytes read are the revision just saved (not whatever is current by now). A link
    // never is: it can't be recorded as installed as it is, so installing the draft replaces it with a real copy of those files.
    const exact = !linked && !copy.ignored.length && copy.hash === this.renderedHash(this.wb.getRevision(item.id, updated.revision));
    return { itemId: item.id, revision: updated.revision, destination, label, summary, exact, linked, ignored: copy.ignored };
  }
  /**
   * Approve & install after keeping: approves the kept revision and records the folder it came from as the installed copy, without
   * moving or rewriting it. Refuses before approving when the folder no longer equals that revision.
   */
  approveKept(input: unknown) {
    const data = z.object({ itemId: idSchema, targetId: idSchema, expect: hashSchema }).parse(input);
    const item = this.wb.getItem(data.itemId), target = this.target(data.targetId);
    invariant(!item.deletedAt, 'ITEM_DELETED', 'Restore this item first.');
    invariant(item.revision === data.expect, 'REVISION_CONFLICT', 'This item changed since the changes were kept. Review the new revision before approving it.');
    const revision = this.wb.getRevision(item.id), name = this.folderName(item, revision); invariant(name, 'INVALID_SKILL_NAME', 'This item has no usable folder name.');
    const destination = this.skillDestination(target, name, revision);
    const current = stateHash(readDestination(destination));
    invariant(current !== null && current === this.renderedHash(revision), 'TARGET_CHANGED', 'The folder no longer matches the kept revision, so nothing was approved or installed. Compare it, then keep the changes again.');
    let approved = false;
    if (!this.wb.approvals().some(a => a.itemId === item.id && a.revision === item.revision && a.trust === 'local')) { this.approveHere(item, 'Approved by choosing Approve & install after keeping changes made outside Kiln.'); approved = true; }
    const owned = this.latest(destination), unchanged = owned?.itemId === item.id && this.wrote(owned, current) === current;
    const receipt = unchanged ? owned : this.adopt(target, item, revision, destination);
    this.rememberInstall(item, target, true);
    return { itemId: item.id, revision: revision.hash, destination, method: unchanged ? 'unchanged' as const : 'adopted' as const, approved, receipt };
  }
  // Install into project folders.
  /**
   * Read-only preview of installing an item's current revision into `target`, which need not be enrolled yet: the destination the
   * plan would use and what is there now. `current` is the state hash that install must still find, so a change in between refuses.
   */
  inspectCopy(itemId: string, target: Target): CopyPreview {
    const item = this.wb.getItem(itemId), revision = this.wb.getRevision(item.id);
    invariant(['skill', 'agent'].includes(revision.kind), 'NOT_DEPLOYABLE', 'Only skills and agents can be installed into a project.');
    const name = this.folderName(item, revision); invariant(name, 'INVALID_SKILL_NAME', 'Give the skill a lowercase hyphenated name in its frontmatter first.');
    const errors = validateContent(revision), destination = this.skillDestination(target, name, revision);
    const base = { destination, problem: errors.join('\n'), approved: this.wb.approvals().some(a => a.itemId === item.id && a.revision === revision.hash && a.trust === 'local') };
    const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (!stat) return { ...base, state: 'absent', current: null };
    if (stat.isSymbolicLink()) return { ...base, state: 'linked', current: null };
    const current = this.currentState(destination), owned = this.latest(destination), wanted = this.renderedHash(revision);
    if (this.owns(owned, item.id)) return { ...base, current, state: current !== this.wrote(owned, current) ? 'drifted' : current === wanted ? 'installed' : 'older' };
    return { ...base, current, state: current === wanted ? 'identical' : 'differs' };
  }
}
/** What an install into a folder would meet: nothing, a Kiln copy (current, an older revision, or edited since), a link, or someone else's folder. */
type UpdatedCopy = { label: string; destination: string; targetId: string };
/** What an update did with one item's copies; `approved` when it approved the current revision first. */
export type UpdateResult = { itemId: string; title: string; revision: string; approved: boolean; updated: UpdatedCopy[]; adopted: UpdatedCopy[]; current: number; skipped: (UpdatedCopy & { reason: string })[] };
export type CopyPreview = { destination: string; state: 'absent' | 'installed' | 'older' | 'drifted' | 'linked' | 'identical' | 'differs'; current: string | null; approved: boolean; /** Validation errors that stop the install, empty when none. */ problem: string };
