/**
 * Kiln Cloud's local half in the backend worker: everything that reads or changes this library and its installed copies for
 * manual sync. Reached only through `cloudLocal.*` router methods, which the desktop's main process calls for its Cloud service
 * and never forwards from a window (apps/desktop/main.ts), and which the CLI refuses (apps/cli/main.ts). No method here sees a
 * key, a token or ciphertext: the main process seals and opens bundles (packages/cloud/bundles.ts) and hands this module
 * validated plain bundles, which it validates again.
 *
 * Publishing side
 * - `previewFreeze` / `freeze`: one explicitly chosen revision, approved on this machine, exactly as it is. Its files with sizes
 *   and digests, scripts and native binaries, model invocation, likely secrets and personal paths are shown first; findings must be
 *   acknowledged. Anything private or non-portable blocks freezing rather than being removed (that would change what was
 *   approved); `saveCleanedDraft` saves a cleaned draft to review and approve instead.
 *
 * Receiving side
 * - `stage` keeps an incoming bundle in a private cache (never in the library); `previewIncoming` compares it with this library:
 *   new, the same, an update, or blocked by a draft, a conflict or another library's item; with a file diff including scripts
 *   and invocation changes.
 * - `keepDraft` takes it into the library as an unapproved draft, only where no local work is lost (Workbench.adoptRevision).
 * - `approve` records a local approval of a received revision through the usual review rules: it is never pushed to GitHub and
 *   never offered back to Kiln Cloud. Nothing is ever approved or installed without one of these explicit calls.
 * - GitHub hold: a revision received from Kiln Cloud (and one derived from it by a flag change) is held back from GitHub. No
 *   approval of it, by any path (`approvals.approve`, an update, installing it), queues a commit or push; the router asks
 *   `githubHeld` first, and no other revision's commit carries it. Publishing it to GitHub is a separate explicit action for one
 *   exact revision (`approvals.publishGitHub`, `releaseGitHubHold`). Its record is written before the revision enters the library
 *   or is approved, and a damaged, partial or missing record holds rather than releases (docs/KILN_CLOUD_GITHUB_HOLD.md).
 * - `previewInstall` / `applyInstall` / `verify` / `rollback`: one exact approved revision into one personal location through the
 *   deployment plan and apply (ownership, drift and expiry checked again under the library lock, journalled, receipts). The plan
 *   applied must be the one this worker previewed, held in memory, so a plan file changed on disk is refused.
 * - Remote requests from another machine have their own entry points, with a main-process authorization gate: cloud-operations.ts.
 * - `export` writes verified portable material to a Kiln library export file that `library import` reads.
 *
 * Every write takes the library's mutation lock and checks again what its preview showed: a preview that no longer holds is
 * refused (`PREVIEW_STALE`) before anything is written.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { approvalSchema, hashSchema, idSchema, targetSchema, type Approval, type Item, type Receipt, type Revision, type Target } from '../protocol/schema';
import { atomicWrite, contained, digest, noLinks, now, readJson, withLock, writeJson } from '../storage/files';
import { flagOnlyChange } from './invocation';
import { invariant, WorkbenchError } from './errors';
import { isTextFile, revisionHash, skillName, validateContent } from './content';
import { hasMarkers, MAX_CONFLICT_CHARS } from '../cloud/conflict-merge';
import { codeUnitOrder, fileProblems, invocationOf, privateMaterial, privateMaterialMessage, renderedDigest, reviewFiles, scanFindings, scrubForPortable, type Finding } from './portable';
import { ensureLibraryIdentity, libraryIdentity, libraryRefSchema } from './library-identity';
import { mergeInProgress } from '../git/run';
import { bundleDigest, encodeBundle, validateBundle, type PortableBundle, BUNDLE_FORMAT, BUNDLE_VERSION } from '../cloud/bundles';
import { readDestination, type ApplyCheck, type DeploymentService } from '../deployment/service';
import { skillLocation, targetSkillsFolder } from '../providers/skill-locations';
import { factsCache, type RevisionFactsCache } from './revision-facts';
import { MAX_ATTACHMENT_BYTES } from '../protocol/limits';
import type { Workbench } from './workbench';
import { EXPORT_LIMITS } from '../cloud/export-plan';
import { approvedByAccount } from '../cloud/machine-access';
import { ExportText, exportEntry, writeNewFile } from './cloud-export';

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const stageIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
const exportIdSchema = z.string().regex(/^[a-f0-9]{32}$/);
const releaseIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const resolutionKey = z.strictObject({ libraryId: hashSchema, itemId: idSchema, revision: hashSchema });
const resolutionRecord = resolutionKey.extend({ library: libraryRefSchema, base: hashSchema, parent: hashSchema, safeForTransfer: z.boolean() });
const guidedReview = z.strictObject({ stageId: stageIdSchema, releaseId: z.string().regex(/^[a-f0-9]{32}$/) });
const guidedBinding = z.strictObject({
  library: libraryRefSchema, mapping: z.string().regex(/^[a-f0-9]{32}$/), receiptId: idSchema.nullable(),
  approvalId: idSchema, rendered: hashSchema,
});
/** Staged incoming bundles kept at most this long, and at most this many. */
const STAGE_TTL_MS = 30 * 24 * 60 * 60_000, STAGE_MAX = 100;
/** Text shown per file in a diff; larger files show their sizes. */
const DIFF_TEXT_LIMIT = 200_000;
const INSTALL_TOO_LARGE = 'TARGET_TOO_LARGE: An installed skill folder holds at most 25 MiB, SKILL.md included. Keep this skill in the library, or make its files smaller.';

/** What `previewInstall` showed, kept in this worker's memory only, that `applyInstall` must still find under the lock. */
type InstallIntent = {
  planId: string; itemId: string; revision: string; targetId: string; root: string; location: ReturnType<typeof skillLocation>;
  destination: string; operation: 'create' | 'replace'; expectedState: string | null; proposedHash: string; expiresAt: string;
  library: string | null; totalBytes: number;
};
/** Previewed installs remembered at once; plans expire after 15 minutes anyway. */
const INTENTS_MAX = 500;

export type Block = { code: string; message: string };
const block = (code: string, message: string): Block => ({ code, message });
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const pickAuthoring = (r: Revision) => ({ title: r.title, kind: r.kind, description: r.description, tags: r.tags, collection: r.collection, source: r.source, licence: r.licence, content: r.content, files: r.files, ...(r.agent ? { agent: r.agent } : {}) });
/** A folder on this machine as shown here: under the home folder, `~/…`. Display only; it never leaves this machine. */
const homeRelative = (folder: string) => {
  const home = path.resolve(process.env.KILN_HOME ?? os.homedir());
  return folder === home ? '~' : folder.startsWith(home + path.sep) ? `~${path.sep}${path.relative(home, folder)}` : folder;
};
/** What a Sync here choice of a personal target is bound to: its root and location, as a digest kept on this machine only. */
const placeMapping = (target: Target) => sha256(`kiln-cloud-place/1\n${path.resolve(target.root)}\n${skillLocation(target)}`).slice(0, 32);
const receiptSummary = (r: Receipt) => ({ id: r.id, planId: r.planId, itemId: r.itemId, revision: r.revision, targetId: r.targetId, destination: r.destination, hash: r.hash, previousHash: r.previousHash, previousRevision: r.previousRevision, status: r.status, createdAt: r.createdAt });

/** Batch approval never stands in for reviewing executable files or tool permissions. */
function guidedRisk(value: Pick<Revision, 'content' | 'files'>, files = reviewFiles(value.content, value.files)) {
  if (hasMarkers(value.content) || value.content.includes('\0')) return 'Review unresolved markers or invalid text individually.';
  if (files.some(f => f.script || f.native || /(^|\/)scripts\/|\.(?:wasm|jar|vbs|psd1|tsx|jsx|zsh|ksh)$/i.test(f.path)))
    return 'Review scripts and executable files individually.';
  const header = value.content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  try {
    const meta = header && parseYaml(header[1]);
    if (!meta || ['allowed-tools', 'allowed_tools', 'hooks', 'permissions', 'tools', 'context', 'agent'].some(k => Object.hasOwn(meta, k)) ||
      /(?:^|\s)!`/.test(value.content)) return 'Review tool permissions and commands individually.';
    const policy = value.files['agents/openai.yaml'];
    if (policy && parseYaml(Buffer.from(policy, 'base64').toString())?.dependencies) return 'Review the skill’s tool dependencies individually.';
  } catch { return 'Review the skill frontmatter individually.'; }
  return '';
}

export type FreezePreview = {
  itemId: string; revision: string; hashVersion: 1 | 2; title: string; description: string; name: string;
  /** The library identity the bundle carries; null until freezing creates one for a library that has none. */
  library: string | null;
  /** Whether the revision is the item's current one (a newer draft may exist). */
  current: boolean;
  approval: { reviewer: string; scope: string; createdAt: string } | null;
  files: ReturnType<typeof reviewFiles>; fileCount: number; totalBytes: number;
  invocation: ReturnType<typeof invocationOf>;
  /** Likely secrets and personal paths: freezing needs `acknowledgeFindings` when there are any. */
  findings: Finding[];
  /** What scrubbing would change. Any change blocks freezing (the approved identity would change); see `saveCleanedDraft`. */
  scrub: ReturnType<typeof scrubForPortable>['changes'];
  /**
   * Set when this exact revision came from Kiln Cloud, or was made from one here only by turning model invocation on or off
   * (`from`, the revision it came from): publishing it again would only echo it. Set as well when Kiln can't tell (a damaged record).
   */
  received: { releaseId: string | null; from?: string } | null;
  rendered: string;
  risk: string;
  blocked: Block[];
  ready: boolean;
  /** Binds `freeze` and `saveCleanedDraft` to exactly what was shown. */
  digest: string;
};

type Staged = { schemaVersion: 1; stageId: string; stagedAt: string; releaseId: string | null; bundle: PortableBundle };
const stagedSchema = z.strictObject({ schemaVersion: z.literal(1), stageId: stageIdSchema, stagedAt: z.string().max(40), releaseId: releaseIdSchema.nullable(), bundle: z.unknown() });

/** What `keepDraft` writes into a received revision's own record: the library itself then shows where it came from. */
const RECEIVED_AUTHOR = 'Kiln Cloud', RECEIVED_SUMMARY = 'Received from Kiln Cloud';
/**
 * One revision's GitHub hold (`cloud/github-holds/<item>/<revision>.json` in Kiln's private folder, never in the library or Git):
 * received from Kiln Cloud, or `derived` from a held revision by turning model invocation on or off, and whether the person chose
 * to publish it to GitHub (`released`). Written before the revision enters the library or is approved. See
 * docs/KILN_CLOUD_GITHUB_HOLD.md.
 */
const holdRecordSchema = z.strictObject({
  schemaVersion: z.literal(1), itemId: idSchema, revision: hashSchema, reason: z.enum(['received', 'derived']), from: hashSchema.nullable(),
  releaseId: releaseIdSchema.nullable(), at: z.iso.datetime(), approvedAt: z.iso.datetime().optional(), released: z.strictObject({ at: z.iso.datetime() }).optional(),
}).refine(record => record.reason === 'received' ? record.from === null : record.from !== null && record.from !== record.revision);
type HoldRecord = z.infer<typeof holdRecordSchema>;
type HoldBase = {
  received: boolean; derivedFrom: string | null; released: boolean; releaseId: string | null; parents: string[];
};
type HoldRead = { state: 'absent'; problem?: string } | { state: 'valid'; record: HoldRecord } | { state: 'damaged'; problem: string };
/** Earlier builds kept holds in two files instead; they are still read, never written. */
type LegacyReceived = Record<string, { releaseId: string | null; receivedAt: string; approvedAt?: string }>;
type LegacyHolds = { derived: Record<string, { from: string; at: string }>; released: Record<string, { at: string }> };
const holdKey = z.string().regex(/^[0-9a-f-]{36}:[a-f0-9]{64}$/);
const legacyHoldsSchema = z.strictObject({ schemaVersion: z.literal(1), derived: z.record(holdKey, z.strictObject({ from: holdKey, at: z.string().max(40) })), released: z.record(holdKey, z.strictObject({ at: z.iso.datetime() })) });
const legacyReceivedSchema = z.strictObject({ schemaVersion: z.literal(1), entries: z.record(z.string(), z.strictObject({ releaseId: releaseIdSchema.nullable(), receivedAt: z.string().max(40), approvedAt: z.string().max(40).optional() })) });
/**
 * Where one revision came from, as far as the GitHub hold goes. `received`: this exact revision was received from Kiln Cloud here.
 * `fromCloud`: received, or made from such a revision by a flag change, so publishing it to Kiln Cloud would echo it. `held`: kept
 * from GitHub until the person publishes this exact revision there.
 */
export type HoldOrigin = { received: boolean; fromCloud: boolean; held: boolean; releaseId: string | null; derivedFrom: string | null };
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export type DiffFile = { path: string; status: 'added' | 'removed' | 'changed' | 'same'; text: boolean; script: boolean; before: string | null; after: string | null; beforeSize: number | null; afterSize: number | null };
export type IncomingState = 'new' | 'current' | 'update' | 'draft-conflict' | 'blocked';

export class CloudLocal {
  constructor(private wb: Workbench, private deployments: DeploymentService) {}
  private get folder() { return path.join(this.wb.local, 'cloud'); }

  // -------------------------------------------------------------------------------------------------------------------------
  // Library identity

  /** This library's identity (read only), or, with `confirm`, one made now: new, or `adopt`ed from the account library. */
  identity(input: unknown = {}) {
    const data = z.strictObject({ adopt: libraryRefSchema.optional(), create: z.boolean().default(false), confirm: z.literal(true).optional(), expectedLibrary: z.string().optional() }).parse(input ?? {});
    invariant(data.expectedLibrary === undefined || data.expectedLibrary === this.wb.canonical, 'PREVIEW_STALE', 'The library changed since the preview.');
    if (!data.adopt && !data.create) return libraryIdentity(this.wb.root);
    invariant(data.confirm, 'CONFIRMATION_REQUIRED', 'Confirm giving this library its Kiln Cloud identity.');
    return ensureLibraryIdentity(this.wb.canonical, data.adopt);
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // The catalog manual sync compares with the account library

  /**
   * What manual sync needs to know about this library, for the main process only: the library identity, personal locations, and
   * per skill its current and latest locally approved revision (with rendered digests, to tell metadata-only changes apart),
   * whether that revision came from Kiln Cloud or is held from GitHub, and this machine's copies with their state, the revision
   * and files' digest Kiln wrote, and copies Kiln wrote that are gone. Folders are named, never their full paths. Writes nothing,
   * except that reading the copies records one Kiln wrote that now holds an approved revision as that revision (`installations`).
   *
   * Personal locations are each one target: two can install into the same kind of location (two homes), so each carries its own
   * name and profile, where its skills folder is (home-relative, for this machine's display only) and `mapping`, a digest of its
   * root and location that Sync here binds a choice to, so a target that now points elsewhere is chosen again, never reused.
   */
  catalog() {
    const started = Date.now(), identity = libraryIdentity(this.wb.root), holds = this.holdView(), facts = factsCache(this.wb);
    const targets = this.wb.targets().filter(t => t.scope === 'personal').map(t => ({
      targetId: t.id, location: skillLocation(t), name: t.name, profile: t.profile, place: homeRelative(path.join(path.resolve(t.root), targetSkillsFolder(t))), mapping: placeMapping(t),
    }));
    const personal = new Map(targets.map(t => [t.targetId, t.location]));
    // Copies first: reading them can record one (see above), and the receipts below must include that record.
    const scan = this.deployments.cloudCopies(), scanned = Date.now();
    const copies = scan.copies.filter(c => c.scope === 'personal' && personal.has(c.targetId));
    const approvals = scan.approvals.filter(a => a.trust === 'local');
    const receipts = this.deployments.receipts(), byId = new Map(receipts.map(r => [r.id, r]));
    const latest = new Map<string, Receipt>();
    for (const receipt of receipts) latest.set(receipt.destination, receipt);
    const present = new Set(copies.map(c => c.destination));
    const real = (file: string) => { try { return fs.realpathSync(file); } catch { return null; } };
    const combined = this.resolutions();
    // A link to another copy of the same skill listed here, the layout other installers make (Claude's folder linking to the
    // Agents copy): that copy, named by its target (two homes can each have an Agents folder), says what both hold, so the link
    // is not a second copy to resolve.
    const via = (copy: (typeof copies)[number]) => {
      const to = copy.linked ? real(copy.destination) : null;
      return (to && copies.find(c => c !== copy && c.itemId === copy.itemId && !c.linked && real(c.destination) === to)?.targetId) || null;
    };
    const skills = scan.skills.map(item => {
      this.wb.onScanProgress?.();
      const current = scan.current.get(item.id), name = current?.name ?? '';
      const mine = approvals.filter(a => a.itemId === item.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const approved = mine[0] ?? null;
      let approvedTitle = item.title, approvedRendered: string | null = null;
      if (approved) try {
        approvedTitle = this.wb.getRevision(item.id, approved.revision).title;
        approvedRendered = approved.revision === item.revision ? current?.rendered ?? null : facts.get(item, approved.revision).rendered;
      } catch { /* Missing or damaged revisions have no rendered digest. */ }
      return {
        itemId: item.id, title: item.title, name, revision: item.revision, status: item.status, deleted: Boolean(item.deletedAt),
        rendered: current?.rendered ?? null,
        approved: approved ? { revision: approved.revision, createdAt: approved.createdAt, title: approvedTitle, rendered: approvedRendered, byAccount: approvedByAccount(approved), received: holds.origin(item.id, approved.revision).fromCloud, heldFromGitHub: holds.origin(item.id, approved.revision).held,
          from: approvedAncestors(facts, item, approved.revision, new Set(mine.map(a => a.revision))) } : null,
        received: holds.receivedRevisions(item.id, approved?.revision ?? null),
        // The Kiln Cloud version the current revision was combined with in Resolve changes, whether or not it is approved yet.
        combined: combined.get(item.id)?.flatMap(libraryId => this.resolution({ libraryId, itemId: item.id, revision: item.revision }) ?? [])[0] ?? null,
        copies: copies.filter(c => c.itemId === item.id).map(c => ({
          targetId: c.targetId, location: personal.get(c.targetId)!, folder: path.basename(c.destination), state: c.state === 'installed' && c.outdated ? 'outdated' as const : c.state,
          linked: c.linked, via: via(c), matches: c.matches, receiptId: c.receiptId, revision: c.receiptId ? byId.get(c.receiptId)?.revision ?? null : null,
          // The digest of the files Kiln wrote (the receipt's): a copy whose files are still these holds exactly that.
          written: c.receiptId ? byId.get(c.receiptId)?.hash ?? null : null,
        })),
        // Copies Kiln wrote whose folder is gone now (deleted or renamed outside Kiln): sync never puts them back on its own.
        missing: [...latest.values()].filter(r => r.itemId === item.id && r.status === 'applied' && personal.has(r.targetId) && !present.has(r.destination) && !fs.existsSync(r.destination))
          .map(r => ({ targetId: r.targetId, location: personal.get(r.targetId)!, folder: path.basename(r.destination), receiptId: r.id, revision: r.revision })),
      };
    });
    facts.save();
    this.wb.diagnostics?.('catalog.scanned', { copiesMs: scanned - started, skillsMs: Date.now() - scanned, skills: skills.length, copies: copies.length });
    // Hold records Kiln can't read (they hold, and are kept as they are): shown so the person knows, never silently reset.
    return { library: identity.library, origin: identity.origin, github: this.wb.repositoryState().ready, targets, skills, holdProblems: holds.problems() };
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Publishing side

  previewFreeze(input: unknown): FreezePreview {
    const data = z.strictObject({ itemId: idSchema, revision: hashSchema }).parse(input);
    return this.freezeView(data.itemId, data.revision);
  }
  private approvalOf(itemId: string, revision: string): Approval | undefined {
    return this.wb.approvals().filter(a => a.itemId === itemId && a.revision === revision && a.trust === 'local').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }
  private freezeView(itemId: string, hash: string): FreezePreview {
    const item = this.wb.getItem(itemId), revision = this.wb.getRevision(itemId, hash), blocked: Block[] = [];
    if (item.deletedAt) blocked.push(block('ITEM_DELETED', 'This skill is in the trash. Restore it first.'));
    if (revision.kind !== 'skill') blocked.push(block('NOT_A_SKILL', 'Only skills can be published to Kiln Cloud.'));
    const approval = this.approvalOf(itemId, hash);
    if (!approval) blocked.push(block('APPROVAL_REQUIRED', 'Approve this exact revision on this machine first. Imported approvals don’t count.'));
    const authoring = pickAuthoring(revision), { changes } = scrubForPortable(authoring);
    if (changes.length) blocked.push(block('SCRUB_CHANGES_IDENTITY', 'This revision holds material that never leaves a machine. Removing it would change what you approved, so it wasn’t removed: save a cleaned draft, review and approve it, then publish that.'));
    const secrets = privateMaterial(revision.content, revision.files, revision);
    if (secrets.length) blocked.push(block('PRIVATE_MATERIAL', privateMaterialMessage(secrets)));
    const problems = fileProblems(revision.files);
    if (problems.length) blocked.push(block('UNSAFE_FILES', problems.slice(0, 5).map(p => p.path ? `${p.path}: ${p.message}` : p.message).join('\n')));
    let errors: string[] = [];
    try { errors = validateContent(authoring); } catch (error) { errors = [error instanceof Error ? error.message : String(error)]; }
    if (errors.length) blocked.push(block('VALIDATION_FAILED', errors.join('\n')));
    let name = ''; try { name = skillName(revision); } catch { /* Reported as invalid below. */ }
    if (!NAME.test(name) || name.length > 64) blocked.push(block('INVALID_SKILL_NAME', 'Give the skill a lowercase hyphenated name in its frontmatter first.'));
    const files = reviewFiles(revision.content, revision.files), origin = this.holdOrigin(itemId, hash);
    const view = {
      itemId, revision: hash, hashVersion: (revision.hashVersion ?? 1) as 1 | 2, title: revision.title, description: revision.description, name,
      current: item.revision === hash,
      approval: approval ? { reviewer: approval.reviewer, scope: approval.scope, createdAt: approval.createdAt } : null,
      files, fileCount: files.length, totalBytes: files.reduce((sum, f) => sum + f.size, 0),
      invocation: invocationOf(revision), findings: scanFindings(revision.content, revision.files, revision), scrub: changes,
      received: origin.fromCloud ? { releaseId: origin.releaseId, ...(!origin.received && origin.derivedFrom ? { from: origin.derivedFrom } : {}) } : null,
      rendered: renderedDigest(revision.content, revision.files), blocked, ready: !blocked.length,
    };
    // The library identity is shown but not bound: an absent one is created by freezing and an existing one never changes.
    return { ...view, risk: guidedRisk(revision, files), library: libraryIdentity(this.wb.root).library, digest: digest(view) };
  }

  /**
   * Account publications establish a durable identity. A guest snapshot passes the same checks under the same lock
   * but only returns authoring data. Its temporary validation ID can never become a release or enter the library.
   */
  freeze(input: unknown) {
    const data = z.strictObject({
      itemId: idSchema, revision: hashSchema, expect: hashSchema, acknowledgeFindings: z.boolean().default(false), confirm: z.literal(true),
      guest: z.literal(true).optional(), expectedLibrary: libraryRefSchema.optional(),
      /** A guided publication from the skill's own Publish review, which showed its scripts and permissions. */
      reviewed: z.literal(true).optional(),
    }).parse(input);
    const check = (view: FreezePreview) => {
      if (data.expectedLibrary) invariant(view.library === data.expectedLibrary && view.current && !view.received && (data.reviewed || !view.risk) &&
        !this.merging() && !this.wb.getItem(data.itemId).conflictHeads?.length && !this.nameTaken(data.itemId, view.name),
        'PREVIEW_STALE', 'The library or approval changed since the review.');
      invariant(view.digest === data.expect, 'PREVIEW_STALE', 'This skill or its approval changed since the preview. Preview it again.');
      invariant(view.ready, view.blocked[0]?.code ?? 'BLOCKED', view.blocked[0]?.message ?? 'This revision can’t be published.');
      invariant(!view.findings.length || data.acknowledgeFindings, 'FINDINGS_NOT_ACKNOWLEDGED', 'Review the likely secrets and personal paths found in this skill, and confirm you want to publish them.');
    };
    check(this.freezeView(data.itemId, data.revision));
    const library = data.guest ? '0'.repeat(32) : ensureLibraryIdentity(this.wb.canonical).library;
    invariant(library, 'LIBRARY_IDENTITY_MISSING', 'This library has no Kiln Cloud identity.');
    return withLock(this.wb.canonical, () => {
      // Again under the lock: the approval, the revision and everything shown must still hold.
      const view = this.freezeView(data.itemId, data.revision); check(view);
      const revision = this.wb.getRevision(data.itemId, data.revision);
      const bundle = validateBundle({
        format: BUNDLE_FORMAT, version: BUNDLE_VERSION, library, item: data.itemId, kind: 'skill', name: view.name,
        hashVersion: view.hashVersion, revision: data.revision, rendered: view.rendered,
        authoring: { title: revision.title, description: revision.description, tags: revision.tags, collection: revision.collection, source: revision.source, licence: revision.licence, content: revision.content, files: revision.files },
      } satisfies PortableBundle);
      const bytes = encodeBundle(bundle);
      if (data.guest) return { authoring: bundle.authoring };
      return { bundle, digest: sha256(Buffer.from(bytes)), size: bytes.length, library: bundle.library, item: bundle.item, revision: bundle.revision, rendered: bundle.rendered, name: bundle.name };
    });
  }

  /**
   * Saves the scrubbed form of the previewed revision as a new, unapproved draft of the same item: the person reviews and approves
   * it like any edit, then publishes that. Only from the item's current revision, so no newer draft is overwritten.
   */
  saveCleanedDraft(input: unknown) {
    const data = z.strictObject({ itemId: idSchema, revision: hashSchema, expect: hashSchema, confirm: z.literal(true) }).parse(input);
    const view = this.freezeView(data.itemId, data.revision);
    invariant(view.digest === data.expect, 'PREVIEW_STALE', 'This skill changed since the preview. Preview it again.');
    invariant(view.scrub.length, 'NOTHING_TO_CLEAN', 'This revision is already portable.');
    const item = this.wb.getItem(data.itemId);
    invariant(item.revision === data.revision, 'REVISION_CONFLICT', 'A newer revision of this skill exists. Preview and clean that one instead.');
    const { value } = scrubForPortable(pickAuthoring(this.wb.getRevision(data.itemId, data.revision)));
    const summary = `Cleaned for Kiln Cloud: ${view.scrub.map(c => c.kind === 'file' ? `removed ${c.path}` : c.kind === 'source' ? 'source made portable' : c.kind === 'secret' ? `removed a ${c.label} from ${c.path}` : 'description made portable').join(', ')}`.slice(0, 500);
    const updated = this.wb.update({ id: data.itemId, expect: data.revision, summary, value: { ...value, collection: item.collection } });
    return { itemId: updated.id, revision: updated.revision, status: updated.status, removed: view.scrub };
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Conflict resolution. No settings object, session data, paths or attachments go to the window.

  conflictProvider() {
    const { agentProvider, codexModel, codexEffort, compareEdits } = this.wb.settings();
    return { provider: agentProvider, model: agentProvider === 'codex' ? codexModel : '', effort: agentProvider === 'codex' ? codexEffort : '', edits: compareEdits };
  }

  private resolutionFile({ libraryId, itemId, revision }: z.infer<typeof resolutionKey>) {
    return path.join(this.folder, 'resolutions', libraryId, itemId, revision + '.json');
  }
  /** The account libraries with a resolution of each skill, read once per catalog: most skills have none. */
  private resolutions() {
    const list = (...at: string[]) => { try { return fs.readdirSync(path.join(this.folder, 'resolutions', ...at)); } catch { return []; } };
    const found = new Map<string, string[]>();
    for (const libraryId of list()) for (const itemId of list(libraryId)) found.set(itemId, [...found.get(itemId) ?? [], libraryId]);
    return found;
  }

  /** The resolution a skill's current revision is. A legacy edit, another account, another draft, missing history or a
   * damaged receipt supplies no such evidence. */
  private resolution(input: unknown) {
    try {
      const key = resolutionKey.parse(input), file = this.resolutionFile(key);
      noLinks(file);
      const record = resolutionRecord.parse(readJson(file)), item = this.wb.getItem(key.itemId);
      return record.libraryId !== key.libraryId || record.itemId !== key.itemId || record.revision !== key.revision ||
        record.library !== libraryIdentity(this.wb.root).library || item.deletedAt || item.revision !== key.revision ||
        this.wb.getRevision(item.id).parent !== record.parent ? null : record;
    } catch { return null; }
  }
  /** Only an approved resolution of this exact account's release can advance its base. */
  conflictBase(input: unknown, forTransfer = false): string | null {
    const key = resolutionKey.parse(input), record = this.resolution(key);
    return record && (!forTransfer || record.safeForTransfer) && this.approvalOf(key.itemId, key.revision) ? record.base : null;
  }

  /** Only the main process can submit this after reviewing a verified bundle and an exact local revision.
   * Keep the usual journal, external edit reconciliation and GitHub hold for an incoming revision. */
  conflictDraft(input: unknown) {
    const data = z.strictObject({
      expectedLibrary: z.string(), expect: hashSchema, bundle: z.unknown(), releaseId: z.string().regex(/^[a-f0-9]{32}$/),
      libraryId: hashSchema, current: z.boolean(),
      mode: z.enum(['cloud', 'copy', 'merge']), metadata: z.enum(['local', 'cloud']),
      content: z.string().min(1).max(MAX_CONFLICT_CHARS), title: z.string().min(1).max(160), summary: z.string().max(500).optional(), confirm: z.literal(true),
    }).parse(input);
    const bundle = validateBundle(data.bundle), item = this.wb.getItem(bundle.item), local = this.wb.getRevision(item.id, data.expect);
    invariant(local.kind === 'skill', 'PREVIEW_STALE', 'This library changed. Compare again.');
    invariant(data.mode !== 'merge' || digest(local.files) === digest(bundle.authoring.files), 'FILES_CHANGED', 'Files besides SKILL.md differ, so the two can’t be combined.');
    const copy = data.mode === 'copy', itemId = copy ? randomUUID() : item.id;
    const source = data.metadata === 'cloud' ? bundle.authoring : pickAuthoring(local);
    const resolved = { ...source, kind: 'skill' as const, collection: item.collection, content: data.content, title: data.title };
    const incoming = !copy && digest({ ...resolved, collection: bundle.authoring.collection }) === digest({ ...bundle.authoring, kind: 'skill' });
    invariant(data.mode !== 'cloud' || incoming, 'BUNDLE_MISMATCH', 'The chosen version differs from Kiln Cloud.');
    const value = incoming ? { ...bundle.authoring, kind: 'skill' as const } : resolved;
    invariant(!hasMarkers(value.content) && !value.content.includes('\0') && !validateContent(value).length && !privateMaterial(value.content, value.files, value).length,
      'INVALID_RESOLUTION', 'Check SKILL.md and remove all conflict markers before saving.');
    const hash = incoming ? bundle.revision : revisionHash(value, 2);
    const result = this.wb.adoptRevision({
      itemId, expect: copy ? null : data.expect, hash, hashVersion: incoming ? bundle.hashVersion : 2, value,
      summary: incoming ? RECEIVED_SUMMARY : copy ? 'Kept a separate skill from Kiln Cloud' : data.summary || 'Resolved changes from Kiln Cloud',
      author: incoming ? RECEIVED_AUTHOR : 'Local user',
    }, () => {
      const current = this.wb.getItem(item.id);
      invariant(this.wb.canonical === data.expectedLibrary && libraryIdentity(this.wb.root).library === bundle.library &&
        current.revision === data.expect && current.collection === item.collection && current.kind === 'skill' && !current.deletedAt &&
        !current.conflictHeads?.length && !this.merging(), 'PREVIEW_STALE', 'This library changed. Compare again.');
      invariant(!this.approvalOf(itemId, hash), 'ALREADY_APPROVED', 'That revision already has an approval. Review it in History.');
      if (copy) {
        const name = skillName(value as Revision);
        const facts = factsCache(this.wb);
        invariant(!this.wb.listItems().some(i => i.kind === 'skill' && facts.get(i).name === name),
          'NAME_CONFLICT', 'The new skill name is already taken. Compare again.');
      }
    }, copy ? undefined : {
      reviewedDraft: data.expect,
      beforeSave: () => {
        if (incoming) this.recordReceived(itemId, hash, { releaseId: data.releaseId });
        else if (data.current) {
          // A reviewed merge establishes ancestry for customizations. Guided publication must still
          // enforce the same permissions and invocation checks as a direct descendant of the head.
          const prior = invocationOf(bundle.authoring), next = invocationOf(value);
          const safeForTransfer = !guidedRisk(bundle.authoring) && !guidedRisk(value) && prior.claude === next.claude && prior.codex === next.codex;
          const record = { libraryId: data.libraryId, itemId, revision: hash, library: bundle.library, base: bundle.revision, parent: data.expect, safeForTransfer };
          writeJson(this.resolutionFile(record), record);
        }
      },
    });
    return { itemId, revision: result.item.revision, created: result.created, changed: result.changed };
  }

  // Receiving side: the private cache

  private get stageFolder() { return path.join(this.folder, 'incoming'); }
  private stageFile(stageId: string) { return path.join(this.stageFolder, `${stageIdSchema.parse(stageId)}.json`); }
  // The worker holds just one bounded export in memory. It never evicts a review, leaves plaintext in the incoming
  // cache, or lets a retry after a worker restart write an incomplete file.
  private exporting?: { id: string; file: ExportText; digests: string[]; expires: NodeJS.Timeout };
  private clearExport() {
    if (this.exporting) clearTimeout(this.exporting.expires);
    this.exporting = undefined;
  }
  private appendExport(id: string, order: number, bundle: PortableBundle, digest: string) {
    if (this.exporting?.id !== id) {
      this.clearExport();
      const expires = setTimeout(() => this.clearExport(), 15 * 60_000);
      expires.unref();
      this.exporting = { id, file: new ExportText(now()), digests: [], expires };
    }
    const { file, digests, expires } = this.exporting;
    invariant(file.count < EXPORT_LIMITS.skills, 'EXPORT_BATCH_TOO_LARGE', 'This export file has too many skills.');
    file.add(exportEntry(bundle, order, file.exportedAt));
    digests.push(digest);
    expires.refresh();
  }
  /** Keeps a validated incoming bundle in this machine's private cache (not the library) and names it by its digest. */
  stage(input: unknown) {
    const data = z.strictObject({ bundle: z.unknown(), releaseId: releaseIdSchema.nullable().default(null), export: z.strictObject({ id: exportIdSchema, order: z.number().int().min(0).max(10_000_000) }).optional() }).parse(input);
    const bundle = validateBundle(data.bundle), stageId = bundleDigest(bundle);
    if (data.export) {
      this.appendExport(data.export.id, data.export.order, bundle, stageId);
      return { stageId };
    }
    const file = this.stageFile(stageId);
    noLinks(file);
    if (!fs.existsSync(file)) writeJson(file, { schemaVersion: 1, stageId, stagedAt: now(), releaseId: data.releaseId, bundle } satisfies Staged);
    this.pruneStaged(stageId);
    return { stageId, item: bundle.item, revision: bundle.revision, name: bundle.name, title: bundle.authoring.title, library: bundle.library };
  }
  /** Forgets a staged bundle. The library is not touched. */
  discard(input: unknown) {
    const data = z.union([z.strictObject({ stageId: stageIdSchema }), z.strictObject({ exportId: exportIdSchema })]).parse(input);
    if ('exportId' in data) {
      if (this.exporting?.id === data.exportId) this.clearExport();
      return { discarded: true };
    }
    const { stageId } = data;
    const file = this.stageFile(stageId); noLinks(file); fs.rmSync(file, { force: true });
    return { stageId, discarded: true };
  }
  private pruneStaged(keep: string) {
    try {
      const entries = fs.readdirSync(this.stageFolder).filter(n => /^[a-f0-9]{64}\.json$/.test(n)).map(n => ({ n, at: fs.statSync(path.join(this.stageFolder, n)).mtimeMs })).sort((a, b) => b.at - a.at);
      entries.forEach((e, i) => { if (e.n !== `${keep}.json` && (i >= STAGE_MAX || e.at < Date.now() - STAGE_TTL_MS)) fs.rmSync(path.join(this.stageFolder, e.n), { force: true }); });
    } catch { /* Pruning is best effort. */ }
  }
  /** A staged bundle, validated again and checked against its name: a changed cache file is refused. */
  private staged(stageId: string): Staged {
    const file = this.stageFile(stageId); noLinks(file);
    invariant(fs.existsSync(file), 'STAGE_NOT_FOUND', 'This incoming skill is no longer cached here. Fetch it again.');
    invariant(fs.statSync(file).size <= 60_000_000, 'BUNDLE_TOO_LARGE', 'This cached skill is larger than Kiln allows.');
    let record: z.infer<typeof stagedSchema>;
    try { record = stagedSchema.parse(readJson(file)); } catch { throw new WorkbenchError('BUNDLE_TAMPERED', 'This cached incoming skill is damaged. Fetch it again.'); }
    const bundle = validateBundle(record.bundle);
    invariant(record.stageId === stageId && bundleDigest(bundle) === stageId, 'BUNDLE_TAMPERED', 'This cached incoming skill changed on disk. Fetch it again.');
    return { ...record, bundle } as Staged;
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Receiving side: preview, keep as draft, approve

  // -------------------------------------------------------------------------------------------------------------------------
  // GitHub hold: a revision received from Kiln Cloud never reaches GitHub, nor goes back to Kiln Cloud, without an explicit choice
  //
  // Each held revision has its own record, written before the revision enters the library or is approved, so a lost, partial or
  // damaged file concerns one revision and holds it. The library shows it as well: `keepDraft` saves received revisions as Kiln
  // Cloud's, and a flag change keeps its parent (a carried approval names it too). Every question asks all of these, so nothing
  // missing, damaged or out of date releases a revision: only `releaseGitHubHold`, for one exact revision, does. Damaged files are
  // never overwritten or reset; a damaged record is set aside (renamed and kept) when its revision is written again.
  // docs/KILN_CLOUD_GITHUB_HOLD.md has the whole story.

  private get holdsFolder() { return path.join(this.folder, 'github-holds'); }
  private holdFile(itemId: string, revision: string) { return path.join(this.holdsFolder, idSchema.parse(itemId), `${hashSchema.parse(revision)}.json`); }
  /** One revision's hold record: absent, valid or damaged (unreadable, not a file, a link, or naming another revision). */
  private readHold(itemId: string, revision: string): HoldRead {
    const file = this.holdFile(itemId, revision);
    let stat: fs.Stats;
    try { noLinks(file); stat = fs.lstatSync(file); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // No record. A file where a folder should be holds no record either, but is reported; the library's own signs still hold.
      if (code === 'ENOENT') return { state: 'absent' };
      if (code === 'ENOTDIR') return { state: 'absent', problem: 'Kiln’s folder of GitHub hold records is not a folder.' };
      return { state: 'damaged', problem: errorText(error) };
    }
    if (!stat.isFile()) return { state: 'damaged', problem: 'It is not a file.' };
    try {
      const record = holdRecordSchema.parse(readJson(file));
      if (record.itemId !== itemId || record.revision !== revision) return { state: 'damaged', problem: 'It names another revision.' };
      return { state: 'valid', record };
    } catch (error) { return { state: 'damaged', problem: error instanceof z.ZodError ? 'It is not a hold record.' : errorText(error) }; }
  }
  /** Writes one revision's whole hold record atomically. A damaged record is set aside first, never overwritten. */
  private writeHold(record: HoldRecord) {
    const file = this.holdFile(record.itemId, record.revision);
    if (this.readHold(record.itemId, record.revision).state === 'damaged') {
      let there = true; try { fs.lstatSync(file); } catch { there = false; }
      if (there) fs.renameSync(file, `${file}.damaged-${Date.now()}-${process.hrtime.bigint()}`);
    }
    atomicWrite(file, `${JSON.stringify(holdRecordSchema.parse(record), null, 2)}\n`);
  }
  /** Holds an earlier build recorded (`received.json`, `github-hold.json`), read strictly; a damaged file is reported, never rewritten. */
  private legacyHolds() {
    const problems: string[] = [];
    const read = <T>(name: string, parse: (file: string) => T): T | null => {
      const file = path.join(this.folder, name);
      try { noLinks(file); fs.lstatSync(file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; problems.push(`${name}: ${errorText(error)}`); return null; }
      try { return parse(file); } catch (error) { problems.push(`${name}: ${error instanceof z.ZodError || error instanceof SyntaxError ? 'it is damaged' : errorText(error)}`); return null; }
    };
    const received: LegacyReceived = read('received.json', file => legacyReceivedSchema.parse(readJson(file)).entries) ?? {};
    const holds: LegacyHolds = read('github-hold.json', file => legacyHoldsSchema.parse(readJson(file))) ?? { derived: {}, released: {} };
    return { received, derived: holds.derived, released: holds.released, problems: problems.map(p => `Kiln can’t read ${p} (in its private Kiln Cloud folder). The file was left as it is and nothing was released: skills received from Kiln Cloud stay held back from GitHub until you publish them there.`) };
  }
  /**
   * Answers hold questions for one call, reading each record once. Never writes. A revision is `received` when its record says so,
   * an earlier build's file does, or its own revision record is Kiln Cloud's (`keepDraft`); a damaged record or an unreadable
   * revision counts as received. It is made from Kiln Cloud's (`fromCloud`) and `held` through its parent or a carried approval when
   * it differs from that revision only in model invocation. Only a valid release of exactly this revision releases it.
   */
  private holdView() {
    const legacy = this.legacyHolds(), problems = new Set(legacy.problems), memo = new Map<string, HoldOrigin>();
    // One pass over local evidence, including withdrawn approvals. An invocation change can point back to
    // an already existing revision, so this graph can contain cycles.
    const carried = new Map<string, string[]>(), reviewed = new Set<string>();
    for (const approval of this.wb.approvals(true)) {
      if (approval.trust !== 'local') continue;
      const key = `${approval.itemId}:${approval.revision}`;
      if (approval.carriedFrom) {
        if (!carried.has(key)) carried.set(key, []);
        carried.get(key)!.push(approval.carriedFrom);
      } else if (approval.scope === RECEIVED_SUMMARY) reviewed.add(key);
    }
    const note = (itemId: string, revision: string, problem: string) => {
      let title = 'a skill'; try { title = `“${this.wb.getItem(itemId).title}”`; } catch { /* Named by revision only. */ }
      problems.add(`The GitHub hold record of ${title} (revision ${revision.slice(0, 12)}) can’t be read: ${problem} That revision stays held back from GitHub; Publish to GitHub releases it, and the damaged record is kept beside the new one.`);
    };
    const bases = new Map<string, HoldBase>();
    /** What one revision says by itself: its record, an earlier build's files, its own revision record, and the revisions it was made from by a flag change. */
    const base = (itemId: string, revision: string): HoldBase => {
      const key = `${itemId}:${revision}`, known = bases.get(key);
      if (known) return known;
      const read = this.readHold(itemId, revision);
      if (read.state === 'damaged') note(itemId, revision, read.problem);
      else if (read.state === 'absent' && read.problem) problems.add(`${read.problem} Kiln keeps holding skills received from Kiln Cloud by what the library shows.`);
      const record = read.state === 'valid' ? read.record : null, damaged = read.state === 'damaged';
      let own: Revision | null = null, unreadable = false;
      try { own = this.wb.getRevision(itemId, revision); }
      catch (error) { if (!(error instanceof WorkbenchError && (error.code === 'REVISION_NOT_FOUND' || error.code === 'ITEM_NOT_FOUND'))) unreadable = true; }
      const legacyReceived = legacy.received[key], legacyDerived = legacy.derived[key];
      const parents = new Set<string>();
      if (own?.kind === 'skill') {
        for (const from of carried.get(key) ?? []) parents.add(from);
        if (own.parent && own.parent !== revision) {
          try { if (flagOnlyChange(this.wb.getRevision(itemId, own.parent), own)) parents.add(own.parent); } catch { /* Its parent is gone: nothing to come from. */ }
        }
      }
      parents.delete(revision);
      const found = {
        received: damaged || unreadable || reviewed.has(key) || record?.reason === 'received' || Boolean(legacyReceived)
          || (own?.author === RECEIVED_AUTHOR && own.summary === RECEIVED_SUMMARY)
          || (own?.author === 'Kiln' && own.summary === 'Exported from Kiln Cloud'),
        derivedFrom: record?.reason === 'derived' ? record.from ?? '' : legacyDerived ? legacyDerived.from.slice(itemId.length + 1) : null,
        released: !damaged && Boolean(record ? record.released : legacy.released[key]),
        releaseId: record?.releaseId ?? legacyReceived?.releaseId ?? null, parents: [...parents],
      };
      bases.set(key, found);
      return found;
    };
    /** Consent for a parent never releases another revision, even when its own private record is gone. */
    const reaches = (itemId: string, start: string) => {
      const seen = new Set<string>(), queue = [start];
      for (let i = 0; i < queue.length; i++) {
        const next = queue[i];
        if (seen.has(next)) continue;
        seen.add(next);
        const b = base(itemId, next);
        if (b.received || b.derivedFrom !== null) return true;
        for (const parent of b.parents) queue.push(parent);
      }
      return false;
    };
    const origin = (itemId: string, revision: string): HoldOrigin => {
      const key = `${itemId}:${revision}`, known = memo.get(key);
      if (known) return known;
      const b = base(itemId, revision), own = b.received || b.derivedFrom !== null;
      const cloudParent = own ? null : b.parents.find(p => reaches(itemId, p)) ?? null;
      const result: HoldOrigin = {
        received: b.received, fromCloud: own || cloudParent !== null, held: !b.released && (own || cloudParent !== null), releaseId: b.releaseId,
        derivedFrom: b.received ? null : b.derivedFrom || cloudParent,
      };
      memo.set(key, result);
      return result;
    };
    /** Revisions of one item received here: by their records, an earlier build's file, and `also` (an approved one) when received. */
    const receivedRevisions = (itemId: string, also: string | null) => {
      const out = new Set(Object.keys(legacy.received).filter(k => k.startsWith(`${itemId}:`)).map(k => k.slice(itemId.length + 1)));
      let names: string[] = [];
      try { const folder = path.join(this.holdsFolder, idSchema.parse(itemId)); noLinks(folder); names = fs.readdirSync(folder); }
      catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code !== 'ENOENT' && code !== 'ENOTDIR') problems.add(`Kiln can’t list the GitHub hold records of a skill: ${errorText(error)} Its received revisions stay held back from GitHub.`); }
      for (const name of names) { const match = /^([a-f0-9]{64})\.json$/.exec(name); if (match && origin(itemId, match[1]).received) out.add(match[1]); }
      if (also && origin(itemId, also).received) out.add(also);
      return [...out].sort();
    };
    return { origin, receivedRevisions, legacy, problems: () => [...problems] };
  }
  /** Where this exact revision came from, as far as the GitHub hold goes. Anything that can't be read answers as held. */
  holdOrigin(itemId: string, revision: string): HoldOrigin {
    try { return this.holdView().origin(itemId, revision); } catch { return { received: true, fromCloud: true, held: true, releaseId: null, derivedFrom: null }; }
  }
  /**
   * Whether this exact revision is held back from GitHub: received from Kiln Cloud, or made from such a revision by turning model
   * invocation on or off, and not published to GitHub by the person's choice. Fails closed: a damaged, partial or missing record
   * never releases anything (see `holdView`).
   */
  githubHeld(itemId: string, revision: string) { return this.holdOrigin(itemId, revision).held; }
  /** For one synchronous Git snapshot only. A queued commit or retry must ask for a new view. */
  githubHoldCheck() {
    const view = this.holdView();
    return (itemId: string, revision: string) => view.origin(itemId, revision).held;
  }
  /** Every held revision that is approved here (what the person may choose to publish to GitHub). Read only. */
  githubHolds() {
    const view = this.holdView(), seen = new Set<string>();
    const out: { itemId: string; revision: string; title: string; current: boolean }[] = [];
    for (const approval of this.wb.approvals().filter(a => a.trust === 'local')) {
      const key = `${approval.itemId}:${approval.revision}`; if (seen.has(key)) continue; seen.add(key);
      const item = this.tryItem(approval.itemId);
      if (!item || item.deletedAt || !view.origin(item.id, approval.revision).held) continue;
      out.push({ itemId: item.id, revision: approval.revision, title: item.title, current: item.revision === approval.revision });
    }
    return out.sort((a, b) => a.title.localeCompare(b.title));
  }
  /**
   * Records that `to` was made from `from` by turning model invocation on or off, when `from` is held: called before `to` is
   * approved, so `to` stays held even if `from` is published to GitHub later. A record that releases `to` already is kept.
   */
  carryGitHubHold(itemId: string, from: string, to: string) {
    if (from === to) return;
    const origin = this.holdView().origin(itemId, from);
    if (!origin.fromCloud || this.readHold(itemId, to).state === 'valid') return;
    this.writeHold({ schemaVersion: 1, itemId, revision: to, reason: 'derived', from, releaseId: origin.releaseId, at: now() });
  }
  /** The person chose to publish this exact revision to GitHub: it is no longer held. Holds of other revisions stay as they are. */
  releaseGitHubHold(itemId: string, revision: string) {
    const view = this.holdView(), origin = view.origin(itemId, revision);
    if (!origin.held) return;
    const read = this.readHold(itemId, revision), record = read.state === 'valid' ? read.record : null;
    this.writeHold({
      schemaVersion: 1, itemId, revision, reason: record?.reason ?? (origin.received ? 'received' : 'derived'), from: record?.from ?? origin.derivedFrom,
      releaseId: record?.releaseId ?? origin.releaseId, at: record?.at ?? now(), ...(record?.approvedAt ? { approvedAt: record.approvedAt } : {}), released: { at: now() },
    });
  }
  /**
   * Records a received revision's hold (keeping what its record, or an earlier build's, already says): before `keepDraft` takes it
   * into the library and before `approve` approves it, so it is never in the library, or approved, without one.
   */
  private recordReceived(itemId: string, revision: string, change: { releaseId?: string | null; approvedAt?: string } = {}) {
    const view = this.holdView(), key = `${itemId}:${revision}`, origin = view.origin(itemId, revision);
    const read = this.readHold(itemId, revision), record = read.state === 'valid' ? read.record : null, legacy = view.legacy.received[key];
    // A damaged record released nothing, so its rewrite doesn't either.
    const released = read.state === 'damaged' ? undefined : record?.released ?? view.legacy.released[key];
    const approvedAt = change.approvedAt ?? record?.approvedAt ?? legacy?.approvedAt;
    this.writeHold({
      schemaVersion: 1, itemId, revision, reason: 'received', from: null, releaseId: change.releaseId !== undefined ? change.releaseId : record?.releaseId ?? origin.releaseId,
      at: (record?.reason === 'received' ? record.at : legacy?.receivedAt) ?? now(), ...(approvedAt ? { approvedAt } : {}), ...(released ? { released } : {}),
    });
  }

  private tryItem(id: string): Item | null {
    try { return this.wb.getItem(id); } catch (error) { if (error instanceof WorkbenchError && error.code === 'ITEM_NOT_FOUND') return null; throw error; }
  }
  /** A merge from GitHub waiting to be finished (a Kiln library on GitHub is its own repository, so `.git` is at its root). */
  private merging() { try { return fs.existsSync(path.join(this.wb.root, '.git')) && mergeInProgress(this.wb.root); } catch { return false; } }

  /** How an incoming bundle compares with this library, and the file diff against the revision it would replace. Writes nothing. */
  previewIncoming(input: unknown) {
    const { stageId } = z.strictObject({ stageId: stageIdSchema }).parse(input);
    return this.incomingView(this.staged(stageId));
  }
  private incomingView(staged: Staged) {
    const bundle = staged.bundle, value = { ...bundle.authoring, kind: 'skill' as const };
    const local = this.tryItem(bundle.item), identity = libraryIdentity(this.wb.root), blocked: Block[] = [];
    const libraryMatch: 'same' | 'different' | 'none' = !identity.library ? 'none' : identity.library === bundle.library ? 'same' : 'different';
    if (this.merging()) blocked.push(block('GIT_CONFLICT', 'A merge from GitHub is in progress. Finish it first.'));
    let base: Revision | null = null, state: IncomingState = 'new';
    const approvedCurrent = local ? Boolean(this.approvalOf(local.id, local.revision)) : false;
    if (local) {
      if (libraryMatch === 'different') blocked.push(block('LIBRARY_MISMATCH', 'An item with this ID belongs to another library here. Nothing will be replaced.'));
      if (local.deletedAt) blocked.push(block('ITEM_DELETED', 'This skill is in the trash here. Restore it first.'));
      if (local.kind !== 'skill') blocked.push(block('NOT_A_SKILL', 'This item is not a skill here.'));
      if (local.conflictHeads?.length) blocked.push(block('GIT_CONFLICT', 'This skill has an unresolved conflict from GitHub. Resolve it first.'));
      try { base = this.wb.getRevision(local.id); } catch (error) { blocked.push(block('REVISION_NOT_FOUND', error instanceof Error ? error.message : String(error))); }
      state = local.revision === bundle.revision ? 'current' : approvedCurrent ? 'update' : 'draft-conflict';
      // Saved here already and waiting for its approval: what matters is how it differs from the version approved before it.
      if (state === 'current' && !approvedCurrent) base = this.lastApproved(local.id);
      if (state === 'draft-conflict') blocked.push(block('LOCAL_DRAFT_CONFLICT', 'This skill has a draft here that is not approved. Approve or restore it first; it won’t be replaced.'));
    }
    if (blocked.length && state !== 'draft-conflict') state = 'blocked';
    const others = this.sameName(bundle.item, bundle.name);
    factsCache(this.wb).save();
    const after: Record<string, string> = { 'SKILL.md': Buffer.from(bundle.authoring.content).toString('base64'), ...bundle.authoring.files };
    const before: Record<string, string> = base ? { 'SKILL.md': Buffer.from(base.content).toString('base64'), ...base.files } : {};
    const text = (b64: string | undefined) => { if (b64 === undefined) return null; const t = Buffer.from(b64, 'base64').toString('utf8'); return t.length > DIFF_TEXT_LIMIT ? `${t.slice(0, DIFF_TEXT_LIMIT)}\n… truncated for display` : t; };
    const review = new Map(reviewFiles(bundle.authoring.content, bundle.authoring.files).map(f => [f.path, f]));
    const invocation = { before: base ? invocationOf(base) : null, after: invocationOf(value) };
    const risk = guidedRisk(value, [...review.values()]) || (base && guidedRisk(base)) ||
      (invocation.before && (invocation.before.claude !== invocation.after.claude || invocation.before.codex !== invocation.after.codex)
        ? 'Review the change to model invocation individually.' : '');
    const files: DiffFile[] = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort(codeUnitOrder).map(name => {
      const a = before[name], b = after[name], isText = name === 'SKILL.md' || isTextFile(name);
      const status: DiffFile['status'] = a === undefined ? 'added' : b === undefined ? 'removed' : a === b ? 'same' : 'changed';
      return { path: name, status, text: isText, script: review.get(name)?.script ?? false, before: status === 'same' || !isText ? null : text(a), after: status === 'same' || !isText ? null : text(b), beforeSize: a === undefined ? null : Buffer.from(a, 'base64').length, afterSize: b === undefined ? null : Buffer.from(b, 'base64').length };
    });
    const fields = ['title', 'description', 'tags', 'collection', 'source', 'licence'] as const;
    const metadata = base ? fields.filter(f => JSON.stringify(base![f]) !== JSON.stringify(value[f])).map(f => ({ field: f, before: base![f], after: value[f] })) : [];
    const evidence = local ? this.wb.trials().filter(t => t.itemId === local.id && t.revision === bundle.revision && t.status === 'completed').map(t => ({ id: t.id, case: t.case, judgement: t.judgement })) : [];
    const view = {
      stageId: staged.stageId, releaseId: staged.releaseId, item: bundle.item, name: bundle.name, title: bundle.authoring.title, description: bundle.authoring.description,
      revision: bundle.revision, hashVersion: bundle.hashVersion, rendered: bundle.rendered,
      library: { bundle: bundle.library, local: identity.library, match: libraryMatch },
      local: local ? { revision: local.revision, status: local.status, approved: approvedCurrent, hasRevision: this.hasRevision(local.id, bundle.revision), incomingApproved: Boolean(this.approvalOf(local.id, bundle.revision)), deleted: Boolean(local.deletedAt) } : null,
      state, blocked, ready: !blocked.length && state !== 'current',
      files, metadata,
      invocation, risk,
      findings: scanFindings(bundle.authoring.content, bundle.authoring.files, bundle.authoring),
      problems: (() => { try { return validateContent(value); } catch (error) { return [error instanceof Error ? error.message : String(error)]; } })(),
      nameConflicts: others.map(i => ({ itemId: i.id, title: i.title })),
      evidence,
    };
    return { ...view, digest: digest({ stageId: view.stageId, state, local: view.local, blocked, library: view.library }) };
  }
  private lastApproved(itemId: string) {
    const last = this.wb.approvals().filter(a => a.itemId === itemId && a.trust === 'local').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    try { return last ? this.wb.getRevision(itemId, last.revision) : null; } catch { return null; }
  }
  private hasRevision(id: string, hash: string) { try { this.wb.getRevision(id, hash); return true; } catch { return false; } }

  /**
   * Takes a staged bundle into the library as an unapproved draft of the same item (same ID, same revision hash), where no local
   * work is lost. Installed copies stay on the revision they hold; nothing is approved or installed.
   */
  keepDraft(input: unknown) {
    const data = z.strictObject({ stageId: stageIdSchema, expect: hashSchema, guided: guidedReview.optional(), confirm: z.literal(true) }).parse(input);
    const staged = this.staged(data.stageId), view = this.incomingView(staged);
    invariant(view.digest === data.expect, 'PREVIEW_STALE', 'This skill changed here since the preview. Preview it again; nothing was replaced.');
    invariant(!view.blocked.length, view.blocked[0]?.code ?? 'BLOCKED', view.blocked[0]?.message ?? 'This skill can’t be received.');
    const bundle = staged.bundle, before = this.readHold(bundle.item, bundle.revision);
    if (data.guided) {
      invariant(data.guided.stageId === data.stageId && view.library.match === 'same' && view.ready &&
        !view.risk && !view.findings.length && !view.problems.length && !view.nameConflicts.length,
        'REVIEW_REQUIRED', 'Review this version individually.');
      invariant(!this.revoked(bundle.item, bundle.revision), 'REVIEW_REQUIRED', 'The approval for this version was removed here.');
    }
    // The hold is recorded first: from the moment the received revision is in the library, nothing publishes it to GitHub. A hold
    // that can't be recorded stops here, before the library changes.
    this.recordReceived(bundle.item, bundle.revision, { releaseId: data.guided?.releaseId ?? staged.releaseId });
    let result: ReturnType<Workbench['adoptRevision']>;
    try {
      result = this.wb.adoptRevision({
        itemId: bundle.item, expect: view.local?.revision ?? null, hash: bundle.revision, hashVersion: bundle.hashVersion,
        value: { ...bundle.authoring, kind: 'skill' }, summary: RECEIVED_SUMMARY, author: RECEIVED_AUTHOR,
      }, () => {
        invariant(!this.merging(), 'GIT_CONFLICT', 'A merge from GitHub is in progress. Finish it first.');
        const identity = libraryIdentity(this.wb.root);
        if (data.guided) invariant(identity.library === bundle.library && !this.nameTaken(bundle.item, bundle.name), 'PREVIEW_STALE', 'This skill or library changed since the review.');
        invariant(view.local === null || !identity.library || identity.library === bundle.library, 'LIBRARY_MISMATCH', 'An item with this ID belongs to another library here.');
      });
    } catch (error) {
      // Not taken in: a record made just now for a revision the library doesn't have would only hold the wrong thing later. (A save
      // its journal completes later is still Kiln Cloud's by its own revision record.)
      if (before.state === 'absent' && !this.hasRevision(bundle.item, bundle.revision)) { try { fs.rmSync(this.holdFile(bundle.item, bundle.revision), { force: true }); } catch { /* Holding more is safe. */ } }
      throw error;
    }
    return { itemId: result.item.id, revision: result.item.revision, status: result.item.status, created: result.created, changed: result.changed };
  }

  /**
   * Approves a received revision on this machine through the usual review rules (current revision, valid content, a reason or
   * passing trials of this exact revision, checks or a stated waiver). Not pushed to GitHub and not offered back to Kiln Cloud:
   * publishing it elsewhere stays a separate, explicit choice.
   */
  approve(input: unknown) {
    const data = z.strictObject({ itemId: idSchema, revision: hashSchema, reviewer: z.string().trim().min(1).max(200), scope: z.string().trim().min(1).max(200).default('Received from Kiln Cloud'), note: z.string().max(4000).default(''), evidence: z.array(idSchema).max(100).default([]), waivedChecks: z.string().max(2000).default(''), confirm: z.literal(true), guided: guidedReview.optional() }).parse(input);
    invariant(this.holdOrigin(data.itemId, data.revision).received, 'NOT_RECEIVED', 'Only a revision received from Kiln Cloud is approved here. Approve your own revisions as usual.');
    if (data.guided) {
      const view = this.incomingView(this.staged(data.guided.stageId)), hold = this.readHold(data.itemId, data.revision);
      invariant(hold.state === 'valid' && hold.record.releaseId === data.guided.releaseId && view.state === 'current' &&
        view.library.match === 'same' && view.item === data.itemId && view.revision === data.revision && !view.risk &&
        !view.findings.length && !view.problems.length && !view.nameConflicts.length && !this.revoked(data.itemId, data.revision),
        'PREVIEW_STALE', 'The verified version or its approval changed. Review it again.');
    }
    // Recorded (again) before the approval exists: an approved received revision always has its hold record.
    this.recordReceived(data.itemId, data.revision);
    const { confirm: _confirm, guided: _guided, itemId, ...review } = data;
    const approval = this.wb.approve({ id: itemId, ...review });
    // When it was approved is bookkeeping (the hold is recorded already); failing to note it doesn't undo the approval.
    try { this.recordReceived(data.itemId, data.revision, { approvedAt: approval.createdAt }); } catch { /* Kept without the time. */ }
    return { approval, publishedToGitHub: false, offeredToCloud: false };
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Installing one exact revision into one personal location

  private personalTarget(targetId: string) {
    const target = this.wb.targets().find(t => t.id === targetId);
    invariant(target, 'TARGET_NOT_ENROLLED', 'This location is not set up on this machine.');
    invariant(target.scope === 'personal', 'TARGET_NOT_PERSONAL', 'Kiln Cloud installs into personal skill locations only.');
    return target;
  }

  private revoked(itemId: string, revision: string) {
    return !this.approvalOf(itemId, revision) && this.wb.approvals(true).some(a =>
      a.itemId === itemId && a.revision === revision && a.trust === 'local' && a.revokedAt);
  }
  private nameTaken(itemId: string, name: string) { return this.sameName(itemId, name).length > 0; }
  /**
   * Other skills here that hold this folder name: ones approved (on any machine) or installed by Kiln now. A draft never
   * approved can't be installed, so it holds no folder. It is often an older import of the same skill, which Library flags as a duplicate.
   */
  private sameName(itemId: string, name: string) {
    const facts = factsCache(this.wb);
    // The last receipt of each folder says whose copy is there now: one uninstalled since holds nothing.
    const last = new Map(this.deployments.receipts().map(r => [r.destination, r]));
    const holders = new Set([...this.wb.approvals(), ...[...last.values()].filter(r => r.status === 'applied')].map(r => r.itemId));
    return this.wb.listItems().filter(i => {
      if (i.id === itemId || i.kind !== 'skill' || !holders.has(i.id)) return false;
      try { return facts.get(i).name === name; } catch { return false; }
    });
  }
  private destination(target: Target, name: string) {
    return contained(path.resolve(target.root, targetSkillsFolder(target)), name);
  }
  private guidedMapping(target: Target) {
    const file = path.join(this.wb.local, 'targets', `${target.id}.json`);
    noLinks(file);
    const enrolled = targetSchema.parse(readJson(file)), mapping = placeMapping(target);
    invariant(enrolled.id === target.id && enrolled.scope === 'personal' && placeMapping(enrolled) === mapping,
      'TARGET_CHANGED', 'This location changed. Review it again.');
    return mapping;
  }
  private guidedApproval(itemId: string, revision: string) {
    const approval = this.approvalOf(itemId, revision);
    if (!approval) return;
    // An in-place revocation can precede the library watcher's cache invalidation.
    const file = path.join(this.wb.canonical, 'approvals', `${approval.id}.json`);
    noLinks(file);
    invariant(digest(approvalSchema.parse(readJson(file))) === digest(approval),
      'PREVIEW_STALE', 'This approval changed. Review the skill again.');
    return approval;
  }
  private checkReceipt(receipt: Receipt) {
    // An in-place edit to a receipt need not change its directory stamp. Never act on a cached owner alone.
    const file = path.join(this.wb.local, 'receipts', `${idSchema.parse(receipt.id)}.json`);
    noLinks(file);
    const receiptDigest = digest(receipt);
    invariant(digest(readJson(file)) === receiptDigest, 'STALE_RECEIPT', 'The installation record changed. Review this location again.');
    if (receipt.status === 'applied') {
      const revision = this.wb.getRevision(receipt.itemId, receipt.revision);
      const approval = this.guidedApproval(receipt.itemId, receipt.revision);
      invariant(revision.kind === 'skill' && approval && skillName(revision) === path.basename(receipt.destination) &&
        renderedDigest(revision.content, revision.files) === receipt.hash, 'STALE_RECEIPT', 'Review this installation and its original approval.');
      return { revision: receipt.revision, rendered: receipt.hash, approvalId: approval.id, receiptDigest };
    }
    return null;
  }

  /** Snapshot exact personal folders before an incoming item even exists in the library. No path
   * comes from Cloud. The main process retains only the local mapping, file digest and receipt. */
  guidedDestinations(input: unknown) {
    const data = z.strictObject({
      itemId: idSchema, name: z.string().regex(NAME).max(64), revision: hashSchema,
      targetIds: z.array(idSchema).max(64), base: z.strictObject({ revision: hashSchema, libraryId: hashSchema }).optional(),
      /** Published from its own Publish review, which showed every file, script and the model invocation. */
      reviewed: z.literal(true).optional(),
    }).parse(input);
    const item = this.tryItem(data.itemId);
    invariant(!this.merging() && !item?.conflictHeads?.length, 'GIT_CONFLICT', 'Resolve the library conflict first.');
    invariant(!item || (item.kind === 'skill' && !item.deletedAt), 'ITEM_CONFLICT', 'A different or deleted item has this ID.');
    invariant(!this.nameTaken(data.itemId, data.name), 'NAME_CONFLICT', 'Another local skill uses this folder name.');
    invariant(!this.revoked(data.itemId, data.revision), 'REVIEW_REQUIRED', 'The approval for this version was removed here.');
    const current = item && this.wb.getRevision(item.id);
    const approval = item && this.guidedApproval(item.id, item.revision);
    if (current) {
      invariant(approval, 'LOCAL_DRAFT_CONFLICT', 'A local draft needs review.');
      invariant(skillName(current) === data.name, 'NAME_CONFLICT', 'Review the changed skill name first.');
    }
    // Publication over an existing head must be an edit of that exact base. A shared ID alone is insufficient.
    const resolution = data.base && { itemId: data.itemId, revision: data.revision, libraryId: data.base.libraryId };
    const resolved = Boolean(resolution && this.conflictBase(resolution) === data.base!.revision);
    // A reviewed merge that changed scripts, permissions or invocation against its signed base needs the same review as an edit.
    if (resolved) invariant(data.reviewed || this.conflictBase(resolution, true) === data.base!.revision,
      'INVOCATION_CHANGED', 'Review changes to scripts, permissions or model invocation individually.');
    if (data.base && !resolved) {
      let ancestor = current;
      const seen = new Set<string>();
      while (ancestor && ancestor.hash !== data.base.revision && ancestor.parent && !seen.has(ancestor.hash)) {
        seen.add(ancestor.hash);
        ancestor = this.wb.getRevision(data.itemId, ancestor.parent);
      }
      invariant(current && ancestor?.hash === data.base.revision && skillName(ancestor) === data.name &&
        this.approvalOf(data.itemId, data.base.revision), 'REVISION_CONFLICT', 'Compare the Cloud and local versions first.');
      const prior = invocationOf(ancestor), next = invocationOf(current);
      invariant(data.reviewed || (!guidedRisk(ancestor) && prior.claude === next.claude && prior.codex === next.codex),
        'INVOCATION_CHANGED', 'Review changes to scripts, permissions or model invocation individually.');
    }
    const latest = new Map(this.deployments.receipts().map(r => [r.destination, r]));
    const copies = data.targetIds.map(targetId => {
      const target = this.personalTarget(targetId), destination = this.destination(target, data.name);
      const last = latest.get(destination), owned = last?.status === 'applied' ? last : null;
      const installed = last ? this.checkReceipt(last) : null;
      invariant(!fs.lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink(), 'SYMLINK_REJECTED', 'A linked folder needs review.');
      const files = readDestination(destination), expectedState = files === null ? null : digest(files);
      invariant(last?.status !== 'partial' && (!owned || (owned.itemId === data.itemId && owned.targetId === targetId && owned.hash === expectedState)),
        'TARGET_DRIFTED', 'This installation changed, disappeared or belongs to another skill.');
      invariant(![...latest.values()].some(r => r.status === 'applied' && r.itemId === data.itemId && r.targetId === targetId && r.destination !== destination),
        'TARGET_CHANGED', 'Review a renamed or moved skill before syncing.');
      return {
        targetId, mapping: this.guidedMapping(target), expectedState, receiptId: last?.id ?? null,
        installed, reversed: last?.status === 'rolled_back' || last?.status === 'uninstalled' || Boolean(last?.planId.startsWith('rollback-')),
      };
    });
    return {
      library: libraryIdentity(this.wb.root).library, revision: current?.hash ?? null, approvalId: approval?.id ?? null,
      rendered: current && renderedDigest(current.content, current.files), resolved, copies,
    };
  }

  /** Final check inside the deployment lock. Re-derive the destination from a local target and
   * the current approved revision, including for removal where the receipt itself holds a path. */
  private checkGuided(binding: z.infer<typeof guidedBinding>, itemId: string, revision: string, target: Target, destination: string) {
    const item = this.wb.getItem(itemId), value = this.wb.getRevision(itemId, revision), name = skillName(value);
    const latest = this.deployments.receipts().filter(r => r.destination === destination).at(-1);
    const installed = latest && this.checkReceipt(latest);
    invariant(target.scope === 'personal' && this.guidedMapping(target) === binding.mapping &&
      libraryIdentity(this.wb.root).library === binding.library && this.destination(target, name) === destination &&
      item.revision === revision && !item.deletedAt && !item.conflictHeads?.length && !this.merging() &&
      item.kind === 'skill' && !this.nameTaken(itemId, name) && this.guidedApproval(itemId, revision)?.id === binding.approvalId &&
      renderedDigest(value.content, value.files) === binding.rendered && (latest?.id ?? null) === binding.receiptId &&
      (!latest || latest.status !== 'applied' || (latest.itemId === itemId && latest.targetId === target.id)) &&
      !fs.lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink(),
      'PREVIEW_STALE', 'The skill, approval, folder or installation record changed. Review it again.');
    return installed;
  }

  guidedRemove(input: unknown) {
    const data = z.strictObject({
      itemId: idSchema, revision: hashSchema, targetId: idSchema, guided: guidedBinding, confirm: z.literal(true),
      installed: z.strictObject({ revision: hashSchema, rendered: hashSchema, approvalId: idSchema, receiptDigest: hashSchema }),
    }).parse(input);
    const { receiptId } = data.guided;
    invariant(receiptId, 'STALE_RECEIPT', 'Choose an unchanged installation made by Kiln.');
    const removed = this.deployments.uninstall({ receiptId, expectState: data.installed.rendered, confirm: true }, (receipt, target) => {
      // Check the current library approval independently of the approval for the exact bytes being removed.
      const installed = this.checkGuided(data.guided, data.itemId, data.revision, target, receipt.destination);
      invariant(receipt.itemId === data.itemId && receipt.targetId === data.targetId && receipt.status === 'applied' &&
        !receipt.planId.startsWith('rollback-') && receipt.revision === data.installed.revision && receipt.hash === data.installed.rendered &&
        installed?.approvalId === data.installed.approvalId && installed.receiptDigest === data.installed.receiptDigest,
        'STALE_RECEIPT', 'This copy no longer matches its receipt.');
    });
    return { receiptId: removed.id, removed: removed.status === 'uninstalled' && readDestination(removed.destination) === null };
  }
  /**
   * A deployment plan for exactly this approved revision in this location, with what is there now. The plan is what
   * `applyInstall` carries out; it expires, and applying re-checks everything. `destination` is for this machine's display only.
   */
  previewInstall(input: unknown) {
    const data = z.strictObject({ itemId: idSchema, revision: hashSchema, targetId: idSchema }).parse(input);
    const target = this.personalTarget(data.targetId), item = this.wb.getItem(data.itemId);
    invariant(item.kind === 'skill' && this.wb.getRevision(item.id, data.revision).kind === 'skill', 'NOT_A_SKILL', 'Only skills are installed from Kiln Cloud.');
    invariant(!item.deletedAt, 'ITEM_DELETED', 'Restore this skill first.');
    invariant(this.approvalOf(item.id, data.revision), 'APPROVAL_REQUIRED', 'Approve this exact revision on this machine before installing it.');
    const plan = this.deployments.plan(data);
    const files = Object.entries(plan.files).map(([name, b64]) => ({ path: name, size: Buffer.from(b64, 'base64').length })).sort((a, b) => codeUnitOrder(a.path, b.path));
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    this.rememberIntent({
      planId: plan.id, itemId: plan.itemId, revision: plan.revision, targetId: plan.targetId, root: path.resolve(target.root), location: skillLocation(target),
      destination: plan.destination, operation: plan.operation, expectedState: plan.expectedState, proposedHash: plan.proposedHash, expiresAt: plan.expiresAt,
      library: libraryIdentity(this.wb.root).library, totalBytes,
    });
    return {
      planId: plan.id, itemId: plan.itemId, revision: plan.revision, targetId: plan.targetId, location: skillLocation(target), folder: path.basename(plan.destination),
      destination: plan.destination, operation: plan.operation, expectedState: plan.expectedState, proposedHash: plan.proposedHash,
      blocked: plan.blocked ?? (totalBytes > MAX_ATTACHMENT_BYTES ? INSTALL_TOO_LARGE : null), expiresAt: plan.expiresAt, files, totalBytes,
    };
  }
  /**
   * Carries out a plan from `previewInstall` (under the lock; refused when anything changed), then reads the files back.
   *
   * The plan is bound to what this worker previewed, kept in memory (`intents`): the item, revision, location and its root, the
   * destination, the files' digest, the state it replaces, the library and the expiry, all compared under the library lock
   * immediately before anything is written. A plan file changed or swapped on disk is refused (`PLAN_TAMPERED`), and so is a plan
   * this worker never previewed, such as one from before a restart (`PLAN_NOT_FOUND`: preview again). The main process may pass
   * the item, revision and target it showed the person as further expectations.
   */
  applyInstall(input: unknown) {
    const data = z.strictObject({ planId: idSchema, expectState: hashSchema.nullable(), itemId: idSchema.optional(), revision: hashSchema.optional(), targetId: idSchema.optional(), guided: guidedBinding.optional(), confirm: z.literal(true) }).parse(input);
    const intent = this.intents.get(data.planId);
    invariant(intent, 'PLAN_NOT_FOUND', 'Preview the install again.');
    invariant((data.itemId ?? intent.itemId) === intent.itemId && (data.revision ?? intent.revision) === intent.revision && (data.targetId ?? intent.targetId) === intent.targetId, 'PLAN_TAMPERED', 'This install doesn’t match its preview. Nothing was written; preview it again.');
    // An installed folder holds at most 25 MiB, SKILL.md included (deployment/service.ts readDestination), while the library limits only
    // the attachments. Refused here, before the deployment stages anything it would then fail to read back.
    invariant(intent.totalBytes <= MAX_ATTACHMENT_BYTES, 'TARGET_TOO_LARGE', INSTALL_TOO_LARGE.slice('TARGET_TOO_LARGE: '.length));
    const receipt = this.deployments.apply({ planId: data.planId, expectState: data.expectState, confirm: true }, { check: context => {
      this.checkIntent(intent, context);
      if (data.guided) this.checkGuided(data.guided, intent.itemId, intent.revision, context.target, intent.destination);
    } });
    // Applying a plan again returns its first receipt without checking anything: it must be this preview's.
    invariant(receipt.itemId === intent.itemId && receipt.revision === intent.revision && receipt.targetId === intent.targetId && receipt.destination === intent.destination && receipt.hash === intent.proposedHash, 'PLAN_TAMPERED', 'This install doesn’t match its preview.');
    return { receipt: receiptSummary(receipt), check: this.verify({ receiptId: receipt.id }) };
  }
  /** Plans this worker previewed, by plan ID, as it previewed them; see `applyInstall`. Never read from disk. */
  private readonly intents = new Map<string, InstallIntent>();
  private rememberIntent(intent: InstallIntent) {
    const at = Date.now();
    for (const [id, kept] of this.intents) if (Date.parse(kept.expiresAt) <= at) this.intents.delete(id);
    while (this.intents.size >= INTENTS_MAX) this.intents.delete(this.intents.keys().next().value!);
    this.intents.set(intent.planId, Object.freeze(intent));
  }
  /** `applyInstall`'s last check, under the library lock (deployment/service.ts `ApplyCheck`). */
  private checkIntent(intent: InstallIntent, { plan, target }: Parameters<ApplyCheck>[0]) {
    invariant(Date.parse(intent.expiresAt) > Date.now(), 'PLAN_EXPIRED', 'This preview expired. Preview the install again.');
    invariant(plan.id === intent.planId && plan.itemId === intent.itemId && plan.revision === intent.revision && plan.targetId === intent.targetId
      && plan.destination === intent.destination && plan.proposedHash === intent.proposedHash && plan.expectedState === intent.expectedState
      && plan.operation === intent.operation && plan.expiresAt === intent.expiresAt && plan.blocked === null, 'PLAN_TAMPERED', 'This install doesn’t match its preview. Nothing was written; preview it again.');
    invariant(target.id === intent.targetId && target.scope === 'personal' && path.resolve(target.root) === intent.root && skillLocation(target) === intent.location, 'TARGET_CHANGED', 'This location changed since the preview. Nothing was written; preview it again.');
    const item = this.wb.getItem(plan.itemId);
    invariant(item.kind === 'skill' && !item.deletedAt && this.wb.getRevision(plan.itemId, plan.revision).kind === 'skill', 'NOT_A_SKILL', 'Kiln Cloud installs skills only.');
    invariant(libraryIdentity(this.wb.root).library === intent.library, 'LIBRARY_MISMATCH', 'This library’s Kiln Cloud identity changed since the preview.');
    const bytes = Object.values(plan.files).reduce((sum, b64) => sum + Buffer.from(b64, 'base64').length, 0);
    invariant(bytes <= MAX_ATTACHMENT_BYTES, 'TARGET_TOO_LARGE', INSTALL_TOO_LARGE.slice('TARGET_TOO_LARGE: '.length));
  }
  /**
   * Reads an installed copy back against its receipt: `verified` only when the receipt is the latest for that folder, the files on
   * disk hash to it, and its revision is still approved here.
   */
  verify(input: unknown) {
    const { receiptId } = z.strictObject({ receiptId: idSchema }).parse(input);
    const receipts = this.deployments.receipts(), receipt = receipts.find(r => r.id === receiptId);
    invariant(receipt, 'RECEIPT_NOT_FOUND', 'Kiln has no record of this install.');
    const latest = receipts.filter(r => r.destination === receipt.destination).at(-1)!;
    let actual: string | null = null, error = '';
    try { const files = readDestination(receipt.destination); actual = files === null ? null : digest(files); } catch (e) { error = e instanceof Error ? e.message : String(e); }
    const state = latest.id !== receipt.id ? 'superseded' : receipt.status !== 'applied' ? receipt.status : error ? 'unreadable' : actual === null ? 'missing' : actual === receipt.hash ? 'verified' : 'drifted';
    return { receiptId, itemId: receipt.itemId, revision: receipt.revision, targetId: receipt.targetId, state, verified: state === 'verified' && Boolean(this.approvalOf(receipt.itemId, receipt.revision)), approved: Boolean(this.approvalOf(receipt.itemId, receipt.revision)), expected: receipt.hash, actual, ...(error ? { error } : {}) };
  }
  /** Puts back what the install replaced (or removes a first install), only while the installed files are unchanged. */
  rollback(input: unknown) {
    const data = z.strictObject({ receiptId: idSchema, expectState: hashSchema, confirm: z.literal(true) }).parse(input);
    const receipt = this.deployments.receipts().find(r => r.id === data.receiptId);
    invariant(receipt, 'RECEIPT_NOT_FOUND', 'Kiln has no record of this install.');
    this.personalTarget(receipt.targetId);
    const reversal = this.deployments.rollback(data);
    const files = (() => { try { return readDestination(reversal.destination); } catch { return undefined; } })();
    const state = reversal.status === 'rolled_back' ? (files === null ? 'removed' : 'unexpected') : this.verify({ receiptId: reversal.id }).state;
    return { receipt: receiptSummary(reversal), state };
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Export

  /**
   * Writes verified portable skills to a new Kiln library export file (`library import` reads it): staged bundles (the account
   * library as received) or approved, portable revisions of this library. Each is validated and its hash recomputed; anything that
   * isn't is listed as skipped. No approvals, trials, paths or machine state are written; imported items start unapproved.
   *
   * CloudSync stages one file in memory and supplies the exact ordered digests to write it. Direct worker callers can also
   * export reviewed bundles from the incoming cache or approved local revisions. A missing or modified stage refuses the file.
   * The worker measures each entry as it is added, checks the complete file size and reads back the new file before success.
   */
  export(input: unknown) {
    const data = z.strictObject({ destination: z.string().min(1).max(4096), stageIds: z.array(stageIdSchema).max(5000).default([]), items: z.array(z.strictObject({ itemId: idSchema, revision: hashSchema })).max(5000).default([]), exportId: exportIdSchema.optional(), orderFrom: z.number().int().min(0).max(10_000_000).default(0), confirm: z.literal(true) }).parse(input);
    invariant(path.isAbsolute(data.destination), 'INVALID_PATH', 'Choose where to save the export.');
    noLinks(data.destination); invariant(!fs.existsSync(data.destination), 'FILE_EXISTS', 'Choose a new file name for the export.');
    invariant(new Set(data.stageIds).size <= EXPORT_LIMITS.skills, 'EXPORT_BATCH_TOO_LARGE', `One export file holds at most ${EXPORT_LIMITS.skills} skills from Kiln Cloud: export a larger library file by file.`);
    const skipped: { itemId: string; revision: string; reason: string }[] = [], seen = new Set<string>();
    if (data.exportId) {
      const batch = this.exporting;
      invariant(batch?.id === data.exportId && !data.items.length && data.stageIds.length > 0 && data.stageIds.length === batch.digests.length
        && data.stageIds.every((id, index) => id === batch.digests[index]), 'STAGE_NOT_FOUND', 'The verified export is no longer available. Try saving it again.');
      const { parts, bytes } = batch.file.parts();
      const written = writeNewFile(data.destination, parts, bytes);
      this.clearExport();
      return { destination: data.destination, exported: batch.file.count, skipped, ...written };
    }
    const file = new ExportText(now());
    let position = 0;
    const add = (bundle: PortableBundle) => {
      const order = data.orderFrom + position++;
      if (seen.has(bundle.item)) { skipped.push({ itemId: bundle.item, revision: bundle.revision, reason: 'Another revision of this item is already in the export.' }); return; }
      seen.add(bundle.item);
      file.add(exportEntry(bundle, order, file.exportedAt));
    };
    // One at a time, validated again from the private cache (its digest is its name): never more than one bundle beside the text.
    for (const stageId of data.stageIds) add(this.staged(stageId).bundle);
    const identity = data.items.length ? libraryIdentity(this.wb.root) : null;
    for (const { itemId, revision } of data.items) {
      let bundle: PortableBundle;
      try {
        const view = this.freezeView(itemId, revision);
        invariant(view.ready, view.blocked[0]?.code ?? 'BLOCKED', view.blocked[0]?.message ?? 'Not exportable.');
        const r = this.wb.getRevision(itemId, revision);
        // The export format has no library identity; a library without one yet is checked under a placeholder that is not written.
        bundle = validateBundle({ format: BUNDLE_FORMAT, version: BUNDLE_VERSION, library: identity!.library ?? '0'.repeat(32), item: itemId, kind: 'skill', name: view.name, hashVersion: view.hashVersion, revision, rendered: view.rendered, authoring: { title: r.title, description: r.description, tags: r.tags, collection: r.collection, source: r.source, licence: r.licence, content: r.content, files: r.files } });
      } catch (error) { skipped.push({ itemId, revision, reason: error instanceof Error ? error.message : String(error) }); continue; }
      add(bundle);
    }
    const { parts, bytes } = file.parts();
    const written = writeNewFile(data.destination, parts, bytes);
    return { destination: data.destination, exported: file.count, skipped, bytes: written.bytes, sha256: written.sha256 };
  }
}

/** The revisions approved here that `revision` was made from, nearest first, under the same skill name: an edit of one of them
 * is newer than it, not a competing change. Publishing checks the same (`conflictDraft`). Revision facts are cached, so this
 * reads no revision bodies after the first scan. */
function approvedAncestors(facts: RevisionFactsCache, item: Pick<Item, 'id' | 'revision'>, revision: string, approvedHere: Set<string>) {
  const found: string[] = [], seen = new Set([revision]);
  try {
    const { name } = facts.get(item, revision);
    let parent = facts.get(item, revision).parent;
    while (parent && !seen.has(parent) && seen.size <= MAX_ANCESTORS) {
      seen.add(parent);
      const ancestor = facts.get(item, parent);
      if (approvedHere.has(parent) && ancestor.name === name) found.push(parent);
      parent = ancestor.parent;
    }
  } catch { /* A missing or damaged revision ends the line: what was found before it stands. */ }
  return found;
}
const MAX_ANCESTORS = 200;
