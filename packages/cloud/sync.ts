/**
 * Manual skill sync through Kiln Cloud (docs/KILN_CLOUD_SYNC.md), in the desktop's main process. The renderer asks for a few fixed
 * actions (`cloudSync.*`, routed by apps/desktop/main.ts) and gets display data and scoped consent tokens: never a key, a
 * device session, a path outside folder names (and, to tell this machine's personal locations apart, where each one's skills folder
 * is, home-relative), raw files or a generic way to reach Kiln Cloud or the worker.
 *
 * Publishing: one exactly approved skill at a time. `publishPreview` shows what freezing it would send (files, bytes, invocation,
 * likely secrets and personal paths, what a cleaned draft would remove) and the item's head as this machine sees it; `publish`
 * freezes that exact revision (cloudLocal.freeze, under the library lock), seals it under a fresh content key and publishes it
 * naming that head as seen (`PriorState`). A publication that can't reach Kiln Cloud waits in an immutable private queue with that
 * prior state; before it is tried again its approval, library, account and disclosure are checked again, and a head changed
 * meanwhile makes it a candidate, never a silent replacement. `follow` opts one skill into publishing its future local approvals
 * the same way; revisions received from Kiln Cloud are never published back (no echo), and anything needing a review waits.
 *
 * Receiving: `incomingPreview` downloads one release, verifies it end to end (packages/cloud/releases.ts), opens the bundle, checks
 * it is exactly the signed revision, keeps it in the worker's private cache and shows the diff against this library. `keepDraft`
 * takes it in as an unapproved draft where no local work is lost; `approve` records this machine's own exact approval (evidence or
 * a stated waiver) and never pushes to GitHub. `syncPreview` / `syncApply` ("Sync here") install the account's current revision
 * into the locations wanted on this machine, skipping edited, unmanaged, linked, deleted, renamed and withdrawn copies with a
 * reason; each write rechecks the head, the approval and the files, and is verified against its receipt. `rollback` undoes one.
 * Each place is one exact personal target the person chose (sync-places.ts): a kind of location two targets share is refused
 * until one is chosen, and choosing anew voids any Sync here preview. A copy Kiln wrote that already holds exactly the approved
 * files (a title or description change) is read back and left as it is, never rewritten.
 *
 * Nothing runs because of a connection, a wake-up or a change in Kiln Cloud except listing, verifying, re-wrapping content keys
 * after a key renewal, and retrying publications the person already confirmed. Billing's read-only period (`entitlement`) stops
 * publishing and choosing. Receiving, withdrawing and export remain available.
 *
 * Lifecycle: every piece of work and every consent token belongs to what it started under (`Work`): the owner's session
 * (deployment, account, device and that connection, as CloudService `ownerSession` names it), the library in use and this
 * module's lifecycle (`epoch`). Signing out, removal, another account or connection, a library switch (main.ts calls
 * `libraryChanging` before attaching another library and `libraryChanged` after) and `close` end it: it stops before its next
 * step, and a late answer changes nothing here (state, caches, consent, private files, subscriptions, opt-ins, the next
 * library). What was already done stays done. Signing out, or removal, discards the queued publications and opt-ins of that
 * account on that deployment, nothing else; a queued publication also belongs to the enrollment (device) that confirmed it.
 */
import { ACCOUNT_APPROVAL, type MachineAccess } from './machine-access';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  NO_PRIOR, ReleaseClient, ReleaseError, asReleaseError, priorOf, priorStateSchema, releaseHttp,
  type HeadMark, type HeadMemory, type LibrarySummary, type PriorState, type ReleaseHttp, type ReleaseRevision, type VerifiedHead, type VerifiedRelease,
} from './releases';
import { bundleDigest, expectBundle, openBundle, sealBundle, type PortableBundle } from './bundles';
import { EXPORT_LIMITS, exportBytesBound, exportFileName, exportFileNumber, planExportBatches, type ExportBatch, type ExportCandidate } from './export-plan';
import { connectionKey } from './vault';
import type { CloudTransport } from './transport';
import type { SyncEntitlement } from './access';
import type { LibraryAccess } from './lifecycle';
import type { CloudState } from './view';
import { RELEASE_LIMITS, releaseItemKey, releaseLibraryId, verifyReleaseStatement } from '../protocol/releases';
import type { CloudOrigins } from './origins.mjs';
import { atomicWrite } from '../storage/files';
import type { CloudLocal, FreezePreview } from '../domain/cloud-local';
import { skillLocationLabel } from '../providers/skill-locations';
import { chooseLocations, choosePlace, placeProblem, resolvePlaces, type Place, type PlaceChoice, type PlaceProblem } from './sync-places';

const TOKEN_TTL_MS = 15 * 60_000;
const QUEUE_MAX = 200;
const STANDARD_LOCATIONS = ['agents', 'claude', 'codex', 'copilot'] as const;
const LOCATIONS = [...STANDARD_LOCATIONS, 'custom'] as const;
export type SyncLocation = typeof LOCATIONS[number];

export class SyncError extends Error { constructor(readonly code: string, message: string) { super(message); this.name = 'SyncError'; } }
const refuse = (code: string, message: string): never => { throw new SyncError(code, message); };
/** Work under way met a changed session, library or lifecycle: it stopped there. Anything done before that point stays done. */
class Stopped extends SyncError { constructor() { super('PREVIEW_STALE', 'Kiln Cloud or the library changed meanwhile, so Kiln stopped here. Open it again.'); } }
/** A queued publication was dropped, or its opt-in turned off, before it went out. */
class Dropped extends SyncError { constructor(reason: string) { super('DROPPED', reason); } }

type Catalog = ReturnType<CloudLocal['catalog']>;
type CatalogSkill = Catalog['skills'][number];
type IncomingView = ReturnType<CloudLocal['previewIncoming']>;
type InstallPreview = ReturnType<CloudLocal['previewInstall']>;
/**
 * This machine's session while connected (CloudService `ownerSession`). `accountId`, `deviceId` and `session` (which changes with
 * every connection, sign-out and removal) name exactly whose session it is; when given, they must match the library keys' device.
 */
type OwnerSession = CloudOrigins & { transport: CloudTransport; token: () => Promise<string | null>; accountId?: string; deviceId?: string; session?: number | string };

/** What the main process gives this module. Every way out is here, so tests run it without Electron. */
export type SyncDeps = {
  /** The backend worker's RPC (`cloudLocal.*`). */
  rpc: (method: string, args: unknown) => Promise<unknown>;
  /** The Cloud service: its state, its live session while connected, and the library keys and trust while it holds them. */
  cloud: {
    state(): CloudState; ownerSession(): OwnerSession | null; libraryAccess(): LibraryAccess | null;
    /** Told when this machine's library or installed copies may have changed (CloudService `localChanged`). */
    onLocalChange?(listener: () => void): () => void;
    /** Shares this machine's facts again soon, without telling the local-change listeners. */
    reportSoon?(): void;
    /** What another machine may do to this one (machine-access.ts). */
    accessOf?(deviceId: string): MachineAccess;
  };
  /** This machine's private Kiln Cloud folder (beside the device keys). */
  folder: string;
  /** The library in use (its folder), for binding consent. */
  library: () => string;
  /** Part transfers; defaults to `releaseHttp` against the deployment's site URL. */
  http?: (siteUrl: string, token: () => Promise<string | null>) => ReleaseHttp;
  /** Asks where to save an export (a native Save dialog), suggesting a file name; null when the person cancels. */
  saveExport?: (suggested: { fileName: string }) => Promise<string | null>;
  /** This connection's live access. Missing or stale answers cannot authorise publishing. */
  entitlement: () => SyncEntitlement;
  /** Server epoch for uploads. A publication queued before a lapse or pause needs fresh consent. */
  uploadsSince?: () => number | null;
  log?: (event: string, fields?: Record<string, unknown>) => void;
  now?: () => number;
  onChange?: () => void;
};

// ---------------------------------------------------------------------------------------------------------------------------
// What is kept privately, per deployment and account

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const hex64 = z.string().regex(/^[a-f0-9]{64}$/), releaseId = z.string().regex(/^[a-f0-9]{32}$/), opaque = z.string().regex(/^[a-f0-9]{64}$/);
const queueEntrySchema = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{32}$/), libraryId: opaque, library: z.string().regex(/^[a-f0-9]{32}$/), itemId: uuid, revision: hex64,
  /** The freeze preview's digest the person (or the opt-in) agreed to: the retry must see exactly this again. */
  digest: hex64,
  /** The head as seen when publishing was chosen. Never refreshed. */
  prior: priorStateSchema,
  /** Likely secrets or personal paths were shown and the person confirmed publishing them, for exactly `digest`. */
  acknowledged: z.boolean(),
  origin: z.enum(['manual', 'follow']), releaseId, createdAt: z.number().int().nonnegative(),
  uploadsSince: z.number().int().nonnegative().nullable().optional(),
  state: z.enum(['waiting', 'held', 'failed']), reason: z.string().max(400), attempts: z.number().int().nonnegative(),
});
export type QueueEntry = z.infer<typeof queueEntrySchema>;
const librarySchema = z.strictObject({
  follow: z.record(uuid, z.strictObject({ since: z.number() })).default({}),
  /** Locations wanted before choices were per target, or whose target is still to be chosen (sync-places.ts). */
  wanted: z.record(uuid, z.array(z.enum(STANDARD_LOCATIONS)).max(STANDARD_LOCATIONS.length)).default({}),
  /** Exactly which personal targets Sync here installs each skill into, bound to their location and mapping (sync-places.ts). */
  places: z.record(uuid, z.array(z.strictObject({ targetId: uuid, location: z.enum(LOCATIONS), mapping: z.string().regex(/^[a-f0-9]{32}$/) })).max(64)).default({}),
  excluded: z.record(uuid, z.literal(true)).default({}),
  published: z.record(uuid, z.strictObject({ revision: hex64, releaseId, at: z.number() })).default({}),
  queue: z.array(queueEntrySchema).max(QUEUE_MAX).default([]),
});
type LibraryStore = z.infer<typeof librarySchema>;
const storeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** The device (enrollment) whose sessions last used this store: queued publications and opt-ins of another one are dropped. */
  device: z.string().min(1).max(200).optional(),
  /** Head memory for rollback detection (releases.ts `HeadMark`), keyed `${libraryId}/${itemKey}`. */
  heads: z.record(z.string().max(200), z.unknown()).default({}),
  /** The library key generation this machine last re-wrapped release keys for. */
  rewrapped: z.number().int().nonnegative().default(0),
  libraries: z.record(opaque, librarySchema).default({}),
});
type Store = z.infer<typeof storeSchema>;
const emptyLibrary = (): LibraryStore => ({ follow: {}, wanted: {}, places: {}, excluded: {}, published: {}, queue: [] });

/** One account's private sync state, written atomically (mode 0600) after every change. */
class SyncStore implements HeadMemory {
  private data: Store;
  private marks = new Map<string, HeadMark>();
  constructor(readonly file: string) {
    let raw: unknown = null;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* Missing or damaged: start empty; nothing in it is a key. */ }
    const parsed = storeSchema.safeParse(raw);
    this.data = parsed.success ? parsed.data : { schemaVersion: 1, heads: {}, rewrapped: 0, libraries: {} };
    // Head marks entry by entry, like MapHeadMemory.from: a damaged one is dropped, never trusted.
    const restored = z.record(z.string(), z.unknown()).safeParse(this.data.heads);
    if (restored.success) for (const [key, value] of Object.entries(restored.data)) {
      const mark = z.strictObject({ seq: z.number().int().nonnegative(), tip: releaseId.nullable(), withdrawn: z.boolean(), superseded: z.array(releaseId).max(64), candidates: z.array(releaseId).max(RELEASE_LIMITS.maxCandidates).optional() }).safeParse(value);
      if (mark.success) this.marks.set(key, mark.data);
    }
  }
  get(key: string) { return this.marks.get(key); }
  set(key: string, mark: HeadMark) { if (this.retired) return; this.marks.set(key, mark); this.dirty = true; }
  private dirty = false;
  /**
   * Set once the session using this instance ended (CloudSync `reset`): a late answer of that session writes nothing, so it can't
   * bring back what signing out forgot, or overwrite what the next session of the account (its own instance) wrote.
   */
  retired = false;
  get rewrapped() { return this.data.rewrapped; }
  set rewrapped(value: number) { if (this.retired) return; this.data.rewrapped = value; this.save(); }
  library(libraryId: string): LibraryStore { return this.data.libraries[libraryId] ??= emptyLibrary(); }
  peek(libraryId: string): LibraryStore { return this.data.libraries[libraryId] ?? emptyLibrary(); }
  change(libraryId: string, edit: (library: LibraryStore) => void) { if (this.retired) throw new Stopped(); edit(this.library(libraryId)); this.save(); }
  allQueued() { return Object.values(this.data.libraries).flatMap(l => l.queue); }
  /**
   * The device whose session uses this store now. Queued publications and opt-ins left by another device of the account (this
   * machine signed out, or was removed, and was added again, perhaps while Kiln wasn't running) are dropped: they were confirmed
   * in sessions that can't exist any more. True when something was dropped.
   */
  bind(deviceId: string) {
    if (this.data.device === deviceId) return false;
    this.data.device = deviceId;
    // A store with no enrollment marker cannot establish who accepted its pending work.
    if (!this.dropPending()) return false;
    this.save();
    return true;
  }
  /** Signing out: queued publications and opt-ins are dropped; head memory (rollback protection) and local choices stay. */
  forgetPending() {
    const changed = this.dropPending();
    if (changed) this.save();
    return changed;
  }
  private dropPending() {
    let changed = false;
    for (const library of Object.values(this.data.libraries)) if (library.queue.length || Object.keys(library.follow).length) { library.queue = []; library.follow = {}; changed = true; }
    return changed;
  }
  flush() { if (this.dirty) this.save(); }
  /** The session ended: what it saw is kept (head memory), then nothing more is written through this instance. */
  retire() { if (this.retired) return; try { this.flush(); } catch { /* Kept in memory only: the next session reads what is on disk. */ } this.retired = true; }
  save() {
    if (this.retired) return;
    this.dirty = false;
    this.data.heads = Object.fromEntries(this.marks);
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    atomicWrite(this.file, JSON.stringify(this.data, null, 2));
    try { fs.chmodSync(this.file, 0o600); } catch { /* Windows: the folder's ACL applies. */ }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// What the renderer sees

/** `current`: a copy Kiln wrote, unchanged since, that holds exactly the files of the revision current in Kiln Cloud (also when only its title or description differ).
 * `matchesCurrent` and `matchesApproved`: any copy, linked folders included, with the files of the Cloud version or of this machine's approved revision. */
export type CopyView = { targetId: string; location: SyncLocation; folder: string; state: 'installed' | 'outdated' | 'drifted' | 'external'; linked: boolean;
  /** For a link to another copy of this skill listed here: that copy's target. */ via?: string | null; revision: string | null; receiptId: string | null; current: boolean; matchesCurrent?: boolean; matchesApproved?: boolean };
/**
 * One personal location on this machine (an enrolled target). Several can install into the same kind of location (two homes):
 * `label` tells them apart (by profile, else name, else folder), `shared` says another target installs into the same kind, and
 * `place` is where its skills folder is, home-relative. Shown on this machine only; never sent to Kiln Cloud.
 */
export type SyncTarget = { targetId: string; location: SyncLocation; label: string; name: string; profile: string; place: string; shared: boolean };
/** Where a skill is wanted, resolved now: `targetId` when it names exactly one target, otherwise `problem`, `reason` and the targets to choose from. */
export type SyncPlace = { location: SyncLocation; targetId: string | null; problem: PlaceProblem | null; reason: string | null; choices: string[] };
export type ReleaseView = { releaseId: string; prior?: string | null; revision: string | null; name: string | null; title: string | null; rendered: string | null; publishedAt: number; byThisMachine: boolean; /** The machine that published it, when this one can tell. */ by?: string; readable: boolean };
export type SyncRelation = 'same' | 'metadata' | 'cloud-newer' | 'local-newer' | 'diverged' | 'account-only' | 'local-only' | 'withdrawn' | 'unreadable';
export type SyncRow = {
  itemId: string; itemKey: string | null; title: string; name: string;
  local: { revision: string; status: string; deleted: boolean; approved: string | null; approvedTitle: string | null; approvedReceived: boolean; /** Kiln approved it by following a linked machine, not the person. */ approvedByAccount?: boolean; heldFromGitHub: boolean; receivedRevisions: string[] } | null;
  cloud: {
    state: 'none' | 'current' | 'withdrawn' | 'conflict' | 'unverified' | 'rollback';
    seq: number; current: ReleaseView | null; tip: ReleaseView | null; candidates: ReleaseView[]; history: number; problems: number;
  };
  relation: SyncRelation;
  /** The current draft here leaves nothing to compare: it is Kiln Cloud's version, or was combined with it. Only its approval is
   * missing, given in that version's own review ('review') or in Library ('library'). */
  approveIn?: 'review' | 'library' | null;
  follow: boolean; included: boolean;
  /** The kinds of location wanted; `places` says which targets exactly. */
  wanted: SyncLocation[]; places: SyncPlace[]; placesChosen?: boolean;
  copies: CopyView[]; missing: { targetId: string; location: SyncLocation; folder: string; receiptId: string }[];
  queued: { id: string; state: QueueEntry['state']; reason: string; revision: string } | null;
  /** What can be done with this row now, each with why not. */
  can: { publish: string | null; review: string | null; sync: string | null; withdraw: string | null; choose: string | null };
};
type LibraryLabel = Pick<LibrarySummary, 'items' | 'examples' | 'updatedAt'> & { code: string };
type JoinChoice = { summary: LibrarySummary; handle: string; local: string; expiresAt: number };
const sameSummary = (a: LibrarySummary, b: LibrarySummary) => a.libraryId === b.libraryId && a.library === b.library
  && a.seq === b.seq && a.updatedAt === b.updatedAt && a.items === b.items && a.headDigest === b.headDigest
  && JSON.stringify(a.examples) === JSON.stringify(b.examples);

/** Only the account-scoped digest is used for display. Extend matching prefixes until the codes are unique. */
function libraryLabels(summaries: LibrarySummary[]) {
  const ids = summaries.map(s => s.libraryId).sort();
  const labels = new Map<string, string>();
  for (const [i, id] of ids.entries()) {
    let length = 8;
    while (length < id.length && (ids[i - 1]?.startsWith(id.slice(0, length)) || ids[i + 1]?.startsWith(id.slice(0, length)))) length += 2;
    labels.set(id, id.slice(0, length));
  }
  return ({ libraryId, items, examples, updatedAt }: LibrarySummary): LibraryLabel => ({ code: labels.get(libraryId)!, items, examples: [...examples], updatedAt });
}

export type SyncView = {
  status: 'off' | 'waiting' | 'ready';
  reason: string;
  /** `adoptable[].library` is a preview handle scoped to this local library and session, never the identity to write. */
  library: { identity: string | null; adoptable: (LibraryLabel & { library: string })[]; unavailable: number };
  access: SyncEntitlement; readOnly: boolean; github: boolean; holdWarnings: number;
  targets: SyncTarget[];
  rows: SyncRow[];
  queue: { id: string; itemId: string; title: string; revision: string; state: QueueEntry['state']; reason: string; origin: QueueEntry['origin']; createdAt: number; attempts: number }[];
  usage: { storedBytes: number; allowanceBytes: number } | null;
  refreshedAt: number | null; error: string;
};

/** One skill of an export plan: the release verified when the plan was made, and an upper bound of its bytes in the file. */
type ExportPlanEntry = ExportCandidate & { release: VerifiedRelease };
/** One file. Only omissions disclosed by the previous try may be accepted on the next one. */
type ExportPlanBatch = ExportBatch<ExportPlanEntry> & { staged: string[] | null; missing: Set<string> };
type ExportPlanHeld = { id: string; localLibraryId: string | null; digest: string; batches: ExportPlanBatch[]; base: string | null; busy: boolean };
export type ExportBatchView = { index: number; skills: number; bytes: number; first: string; last: string; titles: string[]; saved: string | null };
export type ExportBatchResult = {
  saved: boolean; batch: number; cancelled?: boolean; file?: string; exported?: number; bytes?: number;
  skipped?: { itemId: string; title: string; reason: string }[];
  /** Skills of the file that couldn't be downloaded or verified: the file is saved without them only when the person chose so. */
  missing: { itemId: string; title: string; reason: string }[];
};

type Consent =
  | { kind: 'publish'; itemId: string; revision: string; digest: string; prior: PriorState; withdrawn: boolean; findings: boolean; cleanable: boolean }
  | { kind: 'incoming'; itemId: string; revision: string; releaseId: string; stageId: string; digest: string; libraryId: string; itemKey: string }
  | { kind: 'sync'; plans: { itemId: string; revision: string; targetId: string; mapping: string; label: string; planId: string; expectedState: string | null; libraryId: string; itemKey: string; releaseId: string; title: string; location: SyncLocation }[] }
  | { kind: 'withdraw'; itemId: string; libraryId: string; itemKey: string; seq: number; releaseId: string }
  | { kind: 'choose'; itemId: string; libraryId: string; itemKey: string; seq: number; options: string[] }
  | { kind: 'export'; plan: ExportPlanHeld };
/** A consent token: bound to the library, the session (`account`: Live key) and the lifecycle (`epoch`) it was given under. */
type Held = Consent & { token: string; library: string; account: string; epoch: number; expiresAt: number; uploadsSince: number | null };

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');
const token = () => randomBytes(16).toString('hex');
const message = (error: unknown) => error instanceof SyncError || error instanceof ReleaseError ? error.message : error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string' ? error.message : 'Kiln Cloud could not be reached. Try again.';
const codeOf = (error: unknown) => (error as { code?: unknown })?.code;

/** Arguments, parsed strictly: the renderer names items, releases, locations and tokens, nothing else. */
const args = {
  item: z.strictObject({ itemId: uuid }),
  incoming: z.strictObject({ itemId: uuid, releaseId: releaseId.optional() }),
  token: z.strictObject({ token: z.string().regex(/^[a-f0-9]{32}$/), confirm: z.literal(true) }),
  publish: z.strictObject({ token: z.string().regex(/^[a-f0-9]{32}$/), acknowledgeFindings: z.boolean().default(false), replaceWithdrawn: z.boolean().default(false), follow: z.boolean().optional(), confirm: z.literal(true) }),
  approve: z.strictObject({ token: z.string().regex(/^[a-f0-9]{32}$/), note: z.string().trim().max(4000).default(''), evidence: z.array(uuid).max(100).default([]), waivedChecks: z.string().trim().max(2000).default(''), confirm: z.literal(true) }),
  follow: z.strictObject({ itemId: uuid, follow: z.boolean() }),
  wanted: z.strictObject({ itemId: uuid, locations: z.array(z.enum(STANDARD_LOCATIONS)).max(STANDARD_LOCATIONS.length) }),
  place: z.strictObject({ itemId: uuid, targetId: uuid, wanted: z.boolean() }),
  include: z.strictObject({ itemId: uuid, included: z.boolean() }),
  sync: z.strictObject({ itemIds: z.array(uuid).max(5000).optional() }),
  choose: z.strictObject({ token: z.string().regex(/^[a-f0-9]{32}$/), choose: releaseId, dismiss: z.array(releaseId).max(RELEASE_LIMITS.maxCandidates).default([]), confirm: z.literal(true) }),
  receipt: z.strictObject({ receiptId: uuid }),
  rollback: z.strictObject({ receiptId: uuid, confirm: z.literal(true) }),
  queue: z.strictObject({ id: z.string().regex(/^[a-f0-9]{32}$/) }),
  adopt: z.strictObject({ library: z.string().regex(/^[a-f0-9]{32}$/), confirm: z.literal(true) }),
  exportPreview: z.strictObject({ libraryId: opaque.optional(), releaseId: releaseId.optional(), requestId: uuid.optional() }),
  cancelExport: z.union([z.strictObject({ token: releaseId }), z.strictObject({ requestId: uuid })]),
  exportBatch: z.strictObject({ token: z.string().regex(/^[a-f0-9]{32}$/), batch: z.number().int().min(0).max(100_000), together: z.boolean().default(false), startTogether: z.boolean().optional(), allowMissing: z.boolean().default(false), confirm: z.literal(true) }),
};

type Live = { key: string; transport: CloudTransport; client: ReleaseClient; store: SyncStore; accountId: string; deviceId: string; stopWatch: (() => void) | null; watching: string | null };
/** What a piece of work started under. Before each step after an await it must all still hold (`current`), or the work stops. */
type LocalWork = { libraryEpoch: number; library: string };
type Work = LocalWork & { live: Live; epoch: number };

export class CloudSync {
  private live: Live | null = null;
  /** Bumped by everything that ends work under way: another session (or none), a library switch, close. */
  private epoch = 0;
  /** Bumped by library switches and close: work on this machine only (undo) belongs to one library instance. */
  private libraryEpoch = 0;
  private closed = false;
  /** The private store of the session this run last used: what signing out, or removal, clears. Never any other. */
  private bound: string | null = null;
  /** Per item, bumped by every opt-in change: a publish confirmed before a later change doesn't override that change. */
  private followChoices = new Map<string, number>();
  /** While the Library review is open, a refresh must not send the skills being reviewed. */
  private reviewing?: Set<string>;
  private localChoices = new Map<string, number>();
  private placeEpoch = 0;
  private consents = new Map<string, Held>();
  /** Queued publications being tried right now. Kept across sessions, so a late try is never doubled by a new one. */
  private inflight = new Set<string>();
  private catalog: Catalog | null = null;
  private heads = new Map<string, VerifiedHead>();
  private choices: JoinChoice[] = [];
  private usage: SyncView['usage'] = null;
  private refreshedAt: number | null = null;
  private error = '';
  /** The refresh running now and the lifecycle it runs under; one asked for meanwhile follows it, or replaces a stale one. */
  private pass: { epoch: number; again: boolean; done: Promise<void> } | null = null;

  constructor(private deps: SyncDeps) { this.stopLocal = deps.cloud.onLocalChange?.(() => this.localChanged()) ?? null; }
  private stopLocal: (() => void) | null;
  private localTimer: ReturnType<typeof setTimeout> | null = null;
  /** Local changes so far, and how many of them the last completed catalog read began after. */
  private localSeq = 0;
  private readSeq = 0;
  private reading?: { epoch: number; seq: number; done: Promise<unknown> };
  /** Cloud notices no longer reread the library, so local changes do: once things are quiet, and only if no read began since
   * (a guided batch installs many skills, then reads once). */
  private localChanged() {
    if (this.closed) return;
    this.localSeq++;
    if (this.localTimer) clearTimeout(this.localTimer);
    this.localTimer = setTimeout(async () => {
      this.localTimer = null;
      if (this.closed || !this.session() || this.readSeq >= this.localSeq) return;
      // A guided refresh starts after 200 ms but a large scan can still be running at 750 ms.
      // Only this fallback waits. Explicit reviews and checks before writes always get a fresh read.
      const pending = this.reading;
      if (pending?.epoch === this.epoch && pending.seq === this.localSeq) {
        this.log('catalog.wait');
        await pending.done.catch(() => {});
        if (this.epoch !== pending.epoch || this.localSeq !== pending.seq || this.readSeq >= pending.seq) return;
      }
      void this.refreshLocal().catch(() => {});
    }, 750);
    this.localTimer.unref?.();
  }
  private now() { return (this.deps.now ?? Date.now)(); }
  private log(event: string, fields?: Record<string, unknown>) { this.deps.log?.(`cloud.sync.${event}`, fields); }
  private changed() { this.deps.onChange?.(); }
  private access() { return this.deps.entitlement?.() ?? 'unknown'; }
  private readOnly() { return this.access() !== 'active'; }
  private uploadsSince() { return this.deps.uploadsSince?.() ?? null; }

  /** The renderer's fixed actions. */
  async call(method: string, input: unknown): Promise<unknown> {
    switch (method) {
      case 'cloudSync.state': return this.view();
      case 'cloudSync.refresh': await this.refresh(); return this.view();
      case 'cloudSync.publishPreview': return this.publishPreview(args.item.parse(input).itemId);
      case 'cloudSync.publish': return this.publish(args.publish.parse(input));
      case 'cloudSync.cleanDraft': return this.cleanDraft(args.token.parse(input).token);
      case 'cloudSync.follow': { const a = args.follow.parse(input); return this.setFollow(a.itemId, a.follow); }
      case 'cloudSync.incomingPreview': { const a = args.incoming.parse(input); return this.incomingPreview(a.itemId, a.releaseId); }
      case 'cloudSync.keepDraft': return this.keepDraft(args.token.parse(input).token);
      case 'cloudSync.approve': return this.approve(args.approve.parse(input));
      case 'cloudSync.wanted': { const a = args.wanted.parse(input); return this.setLocations(a.itemId, a.locations); }
      case 'cloudSync.place': { const a = args.place.parse(input); return this.setPlace(a.itemId, a.targetId, a.wanted); }
      case 'cloudSync.include': { const a = args.include.parse(input); this.dropSyncConsents(); return this.choose(a.itemId, l => { if (a.included) delete l.excluded[a.itemId]; else l.excluded[a.itemId] = true; }); }
      case 'cloudSync.syncPreview': return this.syncPreview(args.sync.parse(input ?? {}).itemIds);
      case 'cloudSync.syncApply': return this.syncApply(args.token.parse(input).token);
      case 'cloudSync.verify': return this.deps.rpc('cloudLocal.verify', { receiptId: args.receipt.parse(input).receiptId });
      case 'cloudSync.rollback': return this.rollback(args.rollback.parse(input).receiptId);
      case 'cloudSync.withdrawPreview': return this.withdrawPreview(args.item.parse(input).itemId);
      case 'cloudSync.withdraw': return this.withdraw(args.token.parse(input).token);
      case 'cloudSync.choosePreview': return this.choosePreview(args.item.parse(input).itemId);
      case 'cloudSync.choose': return this.chooseRelease(args.choose.parse(input));
      case 'cloudSync.history': return this.history(args.item.parse(input).itemId);
      case 'cloudSync.exportPreview': return this.exportPreview(args.exportPreview.parse(input ?? {}));
      case 'cloudSync.export': return this.exportTo(args.token.parse(input).token);
      case 'cloudSync.exportBatch': return this.exportBatch(args.exportBatch.parse(input));
      case 'cloudSync.cancelExport': {
        const a = args.cancelExport.parse(input);
        if ('token' in a) return this.cancelExport(a.token);
        if (a.requestId !== this.preparingExport || !this.activeExport) return;
        const id = this.activeExport;
        this.activeExport = null;
        return this.discardExport(id);
      }
      case 'cloudSync.adopt': return this.adopt(args.adopt.parse(input).library);
      case 'cloudSync.retry': return this.retryQueued(args.queue.parse(input).id);
      case 'cloudSync.drop': return this.dropQueued(args.queue.parse(input).id);
      default: return refuse('UNKNOWN_METHOD', 'Unknown Kiln Cloud action.');
    }
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Session, library and lifecycle

  /**
   * The Cloud service changed (connected, signed out, removed, another account or connection, a key renewal). Called by the main
   * process with every change notice. Work and consent of a session that ended or changed stop here. Signing out, or removal,
   * also drops the queued publications and opt-ins in the store that session used, and nothing else: never another account's or
   * deployment's, and nothing at all on a launch that starts signed out or without Kiln Cloud.
   */
  cloudChanged() {
    if (this.closed) return;
    const state = this.deps.cloud.state(), status = state.status;
    if (status === 'signedOut') { this.reset(); this.forgetBound(); }
    else if (status === 'unconfigured') this.reset();
    // Ends a session that is gone or changed (and makes the next one): its work stops before its next step.
    else this.session();
    if (status !== 'connected') { this.cloudKey = ''; return; }
    // Presence, machine names and shared reports change constantly and nothing this view reads. Each refresh rescans the whole
    // library, so refresh only for a new session, connection, key, access or set of signers. The feed subscription covers
    // releases, and local changes reread the library on their own (`localChanged`).
    const access = this.deps.cloud.libraryAccess(), trust = access?.trust();
    // Which generations it can open too: older keys arrive with the key history, and make more releases readable.
    const generation = access?.keyGeneration() ?? 0, readable = Array.from({ length: generation }, (_, i) => access?.keys(i + 1) ? 1 : 0).join('');
    const key = JSON.stringify([this.live?.key ?? null, state.ready, state.online, generation, readable, this.access(),
      trust?.accountId ?? null, (trust?.pins ?? []).map(p => p.deviceId + ':' + p.signingKey).sort(), trust?.removed.length ?? 0]);
    if (key === this.cloudKey) return;
    this.cloudKey = key;
    void this.refresh().catch(() => {});
  }
  /** What the last refresh started by a Cloud notice saw. Cleared by failures, so the next notice tries again. */
  private cloudKey = '';
  /** main.ts, before attaching another library: work and consent for the library in use stop. */
  libraryChanging() { this.leaveLibrary(); }
  /** main.ts, once another library is in use: whatever started during the switch stops too, then this library is read. */
  libraryChanged() { this.leaveLibrary(); void this.refresh().catch(() => {}); }
  close() {
    this.closed = true; this.libraryEpoch++; this.reset();
    this.stopLocal?.(); this.stopLocal = null;
    if (this.localTimer) clearTimeout(this.localTimer);
    this.localTimer = null;
  }
  private leaveLibrary() {
    this.epoch++; this.libraryEpoch++;
    this.reviewing = undefined; this.localChoices.clear();
    this.clearExports(); this.followChoices.clear();
    this.consents.clear(); this.heads.clear(); this.catalog = null; this.choices = []; this.error = ''; this.refreshedAt = null;
    if (this.live) { this.live.stopWatch?.(); this.live.stopWatch = null; this.live.watching = null; this.live.store.flush(); }
  }
  private reset() {
    this.epoch++;
    this.reviewing = undefined; this.localChoices.clear();
    this.clearExports(); this.followChoices.clear();
    const live = this.live;
    this.live = null;
    if (live) { live.stopWatch?.(); live.stopWatch = null; live.watching = null; live.store.retire(); }
    this.consents.clear(); this.heads.clear(); this.catalog = null; this.choices = []; this.usage = null; this.error = ''; this.refreshedAt = null;
  }
  /** Signed out or removed: the queued publications and opt-ins of the store the ended session used (deployment and account). */
  private forgetBound() {
    const file = this.bound;
    this.bound = null;
    if (!file || !fs.existsSync(file)) return;
    try { if (new SyncStore(file).forgetPending()) { this.log('pending.forgotten'); this.changed(); } }
    catch (error) { this.log('pending.forgetFailed', { code: String(codeOf(error) ?? 'error') }); }
  }
  /**
   * The live session as the release client needs it, made again whenever the connection, account or device changes: the owner's
   * own session identity, which must agree with the device the library keys belong to. A new one ends all work of the previous.
   */
  private session(): Live | null {
    if (this.closed) return null;
    const owner = this.deps.cloud.ownerSession(), access = this.deps.cloud.libraryAccess();
    if (!owner || !access) { if (this.live) this.reset(); return null; }
    const device = access.device(), accountId = owner.accountId ?? device.accountId, deviceId = owner.deviceId ?? device.deviceId;
    if (accountId !== device.accountId || deviceId !== device.deviceId) { if (this.live) this.reset(); return null; }
    const deployment = connectionKey(owner), key = JSON.stringify([deployment, accountId, deviceId, String(owner.session ?? '')]);
    if (this.live && this.live.key === key && this.live.transport === owner.transport) return this.live;
    if (this.live) this.reset();
    const file = path.join(this.deps.folder, `sync-${deployment}-${hashOf(`kiln-cloud-sync/1\n${accountId}`).slice(0, 16)}.json`);
    const store = new SyncStore(file);
    try { if (store.bind(deviceId)) this.log('pending.forgotten', { earlierDevice: true }); }
    catch (error) { this.log('pending.forgetFailed', { code: String(codeOf(error) ?? 'error') }); }
    const http = (this.deps.http ?? releaseHttp)(owner.httpUrl, owner.token);
    const client = new ReleaseClient({ transport: owner.transport, http, device: access.device, keys: access.keys, keyGeneration: access.keyGeneration, trust: access.trust, memory: store });
    this.epoch++; this.bound = file;
    this.live = { key, transport: owner.transport, client, store, accountId, deviceId, stopWatch: null, watching: null };
    return this.live;
  }
  private require(): Live {
    return this.session() ?? refuse('NOT_CONNECTED', 'Connect this machine to Kiln Cloud first (Machines).');
  }
  private begin(live: Live): Work { return { live, epoch: this.epoch, libraryEpoch: this.libraryEpoch, library: this.deps.library() }; }
  private local(): LocalWork { return { libraryEpoch: this.libraryEpoch, library: this.deps.library() }; }
  private currentLocal(work: LocalWork) { return !this.closed && work.libraryEpoch === this.libraryEpoch && work.library === this.deps.library(); }
  /** Whether work may take its next step: the same session (asked again now), library instance and lifecycle as when it began. */
  private current(work: Work) {
    return this.currentLocal(work) && work.epoch === this.epoch && !work.live.store.retired && this.session() === work.live && work.epoch === this.epoch;
  }
  /** Called after every await and before every effect: stops the work (`Stopped`) once anything it began under changed. */
  private check(work: Work | LocalWork) { if (!('live' in work ? this.current(work) : this.currentLocal(work))) throw new Stopped(); }
  /**
   * The library's catalog, cached only while the work that read it is current: a late one never describes the next library or
   * session. Without `work`, the read is bound to what is current when it starts.
   */
  private async readCatalog(work: Work | LocalWork = this.live ? this.begin(this.live) : this.local(), reason: 'refresh' | 'local' | 'publishPreview' | 'action' = 'action') {
    const seq = this.localSeq, previous = this.catalog;
    this.log('catalog', { reason, localChanged: seq > this.readSeq });
    const reading = this.reading = { seq, epoch: this.epoch, done: this.deps.rpc('cloudLocal.catalog', {}) };
    let catalog: Catalog;
    try { catalog = await reading.done as Catalog; }
    finally { if (this.reading === reading) this.reading = undefined; }
    this.check(work);
    this.catalog = catalog;
    this.readSeq = Math.max(this.readSeq, seq);
    // Facts shared from these rows (remote install preferences, owned copies) go out again when the library changed.
    if (previous && JSON.stringify(previous) !== JSON.stringify(catalog)) this.deps.cloud.reportSoon?.();
    return catalog;
  }
  private libraryIdOf(live: Live, catalog: Catalog) { return catalog.library ? releaseLibraryId(live.accountId, catalog.library) : null; }
  private itemKeyOf(live: Live, library: string, itemId: string) { return releaseItemKey(live.accountId, library, itemId); }

  /**
   * The catalog the last refresh or local read returned, for the main process only. A guided step reads it right after its own
   * refresh instead of scanning the library again: each scan rereads every skill and installed copy (over a second on a large
   * Windows library). Writes still check the live library and destinations under the worker's lock.
   */
  catalogSnapshot(): Catalog | null { return this.session() ? this.catalog : null; }
  /** Changes whenever where this machine installs a skill may have: a folder chosen or unchosen, a skill kept local or shared again. */
  placesVersion() { return this.placeEpoch; }

  /** Main process only. The distribution rules and releases use this same opaque account-scoped ID. */
  libraryId(): string | null {
    const live = this.session();
    return live && this.catalog ? this.libraryIdOf(live, this.catalog) : null;
  }

  // Reserve one identity in memory across the first batch. Only confirmation may put it on disk.
  private reserved?: { epoch: number; folder: string; identity: string };
  guidedScope() {
    const work = this.begin(this.require()), uploads = this.uploadsSince(), places = this.placeEpoch, expires = this.now() + TOKEN_TTL_MS;
    const initial = (this.catalog ?? refuse('NOT_READY', 'Read this library before setting up sync.')).library;
    if (!initial && (this.reserved?.epoch !== work.epoch || this.reserved.folder !== work.library)) {
      this.reserved = { epoch: work.epoch, folder: work.library, identity: token() };
    }
    const library = initial ?? this.reserved!.identity;
    const check = () => {
      this.check(work);
      this.writable();
      if (this.now() >= expires || this.uploadsSince() !== uploads || this.placeEpoch !== places ||
        (this.catalog?.library !== library && this.catalog?.library !== initial)) throw new Stopped();
    };
    check();
    return { library, libraryId: releaseLibraryId(work.live.accountId, library), check };
  }

  async ensureLibrary(guard: () => void): Promise<string> {
    guard();
    const work = this.begin(this.require());
    if (!this.catalog) await this.readCatalog(work);
    this.check(work);
    const scope = this.guidedScope();
    if (!this.catalog!.library) {
      guard(); scope.check();
      await this.deps.rpc('cloudLocal.identity', { adopt: scope.library, expectedLibrary: work.library, confirm: true });
      this.check(work);
      await this.readCatalog(work);
    }
    guard(); scope.check();
    if (this.catalog!.library !== scope.library) throw new Stopped();
    return scope.libraryId;
  }

  /**
   * Lists the account library again: this library's heads (verified, remembered against rollback), the libraries a library without
   * an identity could join, quota, then re-wraps content keys after a renewal and retries confirmed publications. One at a time;
   * a refresh asked for while one runs follows it, unless that one belongs to an ended session or library: it stops at its next
   * step and a new one starts.
   */
  async refresh(): Promise<void> {
    const running = this.pass;
    if (running && running.epoch === this.epoch) { running.again = true; return running.done; }
    const pass = { epoch: this.epoch, again: false, done: Promise.resolve() };
    this.pass = pass;
    pass.done = (async () => {
      try { do { pass.again = false; await this.refreshOnce(pass); } while (pass.again && this.pass === pass); }
      finally { if (this.pass === pass) this.pass = null; }
    })();
    return pass.done;
  }
  private async refreshOnce(pass: { epoch: number }) {
    const live = this.session();
    pass.epoch = this.epoch;
    if (!live) { this.changed(); return; }
    const work = this.begin(live);
    try {
      const catalog = await this.readCatalog(work, 'refresh'), libraryId = this.libraryIdOf(live, catalog);
      if (['unknown', 'closed'].includes(this.access())) {
        this.choices = [];
        live.stopWatch?.(); live.stopWatch = null; live.watching = null;
        return;
      }
      if (libraryId) {
        this.choices = [];
        const heads = await live.client.heads(libraryId);
        this.check(work);
        this.heads = new Map(heads.map(h => [h.itemKey, h]));
        this.watch(work, libraryId);
      } else {
        const found = await live.client.librarySummaries();
        this.check(work);
        this.heads.clear();
        // Background refreshes keep the same confirmation usable only while the preview is identical.
        const previous = new Map(this.choices.map(choice => [choice.summary.libraryId, choice]));
        this.choices = found.map(summary => {
          const old = previous.get(summary.libraryId);
          return old && old.local === work.library && old.expiresAt > this.now() && sameSummary(old.summary, summary)
            ? old : { summary, local: work.library, handle: token(), expiresAt: this.now() + TOKEN_TTL_MS };
        });
      }
      live.store.flush();
      const usage = await live.client.usage().then(u => ({ storedBytes: u.storedBytes, allowanceBytes: u.allowanceBytes })).catch(() => null);
      this.check(work);
      if (usage) this.usage = usage;
      await this.rewrap(work);
      if (libraryId) { await this.follow(work, catalog, libraryId); await this.retryAll(work, libraryId); }
      this.check(work);
      this.error = ''; this.refreshedAt = this.now();
    } catch (error) {
      // An ended session or library says nothing about the current one.
      if (error instanceof Stopped || !this.current(work)) return;
      this.choices = [];
      this.cloudKey = '';
      this.error = message(asReleaseError(error));
      this.log('refresh.failed', { code: String(codeOf(asReleaseError(error)) ?? 'error') });
    } finally { this.changed(); }
  }
  private watch(work: Work, libraryId: string) {
    const { live, epoch } = work;
    if (live.watching === libraryId) return;
    live.stopWatch?.();
    live.watching = libraryId;
    // Stopped by every lifecycle change; a value or error already on its way is ignored once that happened.
    const own = () => this.epoch === epoch && this.live === live && live.watching === libraryId;
    live.stopWatch = live.client.watch(libraryId, heads => {
      if (!own()) return;
      this.heads = new Map(heads.map(h => [h.itemKey, h])); live.store.flush(); this.changed();
    }, error => { if (!own()) return; this.error = error.message; this.changed(); });
  }
  /** After a key renewal: content keys of every release this machine can open are wrapped under the new generation, once. */
  private async rewrap(work: Work) {
    this.check(work);
    const { live } = work, access = this.deps.cloud.libraryAccess(), generation = access?.keyGeneration() ?? 0;
    if (!access || generation <= live.store.rewrapped || !access.keys(generation)?.encrypt || this.readOnly()) return;
    try {
      const result = await live.client.rewrap();
      this.check(work);
      live.store.rewrapped = generation;
      this.log('rewrapped', { releases: result.rewrapped, unreadable: result.unreadable });
    } catch (error) {
      if (error instanceof Stopped || !this.current(work)) throw error instanceof Stopped ? error : new Stopped();
      this.log('rewrap.failed', { code: String(codeOf(asReleaseError(error)) ?? 'error') });
    }
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // The view

  view(): SyncView {
    const state = this.deps.cloud.state();
    // A session switch clears the previous catalog and usage before either can enter the new account's view.
    const live = this.session();
    const access = this.access();
    const choices = this.choices.filter(c => c.local === this.deps.library());
    const label = libraryLabels(choices.map(c => c.summary));
    const adoptable = choices.flatMap(c => c.summary.library ? [{ ...label(c.summary), library: c.handle }] : []);
    const base = { library: { identity: this.catalog?.library ?? null, adoptable, unavailable: choices.length - adoptable.length }, access, readOnly: access !== 'active', github: this.catalog?.github ?? false, holdWarnings: this.catalog?.holdProblems.length ?? 0, targets: targetViews(this.catalog?.targets ?? []), usage: this.usage, refreshedAt: this.refreshedAt, error: this.error };
    if (state.status === 'unconfigured' || state.status === 'signedOut' || state.status === 'enrolling' || state.status === 'unavailable' || state.status === 'recovery') return { ...base, status: 'off', reason: 'Add this machine to Kiln Cloud to sync skills.', rows: [], queue: [] };
    if (!live) return { ...base, status: 'waiting', reason: state.status === 'connected' ? 'Waiting for the library key.' : 'Waiting for Kiln Cloud.', rows: [], queue: [] };
    const catalog = this.catalog;
    if (!catalog) return { ...base, status: 'waiting', reason: 'Reading this library…', rows: [], queue: [] };
    const libraryId = this.libraryIdOf(live, catalog), store = libraryId ? live.store.peek(libraryId) : emptyLibrary();
    const rows = this.rows(live, catalog, libraryId, store);
    const titles = new Map(rows.map(r => [r.itemId, r.title]));
    const queue = store.queue.map(e => ({ id: e.id, itemId: e.itemId, title: titles.get(e.itemId) ?? 'Skill', revision: e.revision, state: e.state, reason: e.reason, origin: e.origin, createdAt: e.createdAt, attempts: e.attempts }));
    return { ...base, status: 'ready', reason: '', rows, queue };
  }
  private releaseView(live: Live, release: VerifiedRelease | null): ReleaseView | null {
    if (!release) return null;
    const r = release.revision;
    return { releaseId: release.releaseId, prior: release.manifest.prior, revision: r?.revision ?? null, name: r?.name ?? null, title: r?.title ?? null, rendered: r?.rendered ?? null, publishedAt: release.publishedAt, byThisMachine: release.manifest.author === live.deviceId, by: release.manifest.author, readable: Boolean(r) };
  }
  private rows(live: Live, catalog: Catalog, libraryId: string | null, store: LibraryStore): SyncRow[] {
    const rows: SyncRow[] = [], seen = new Set<string>(), access = this.access(), readOnly = access !== 'active';
    const unavailable = access === 'unknown' ? 'Check your Kiln Cloud connection and access.' : access === 'closed' ? 'Kiln Cloud access has ended.' : null;
    const local = new Map(catalog.skills.map(s => [s.itemId, s]));
    const headFor = (itemId: string) => libraryId && catalog.library ? this.heads.get(this.itemKeyOf(live, catalog.library, itemId)) ?? null : null;
    const make = (itemId: string, skill: CatalogSkill | null, head: VerifiedHead | null): SyncRow => {
      const current = this.releaseView(live, head?.current ?? null), tip = this.releaseView(live, head?.tip ?? null);
      const cloudState: SyncRow['cloud']['state'] = !head ? 'none' : head.rollback ? 'rollback' : head.withdrawn ? 'withdrawn' : head.conflict ? 'conflict' : head.current ? 'current' : 'unverified';
      const approved = skill?.approved ?? null, published = store.published[itemId];
      const draft = skill && !skill.deleted && approved?.revision !== skill.revision && cloudState === 'current' && !head?.candidates.length && current?.readable ? skill.revision : null;
      const combined = skill?.combined && skill.combined.libraryId === libraryId && skill.combined.base === current?.revision;
      const approveIn = !draft ? null : draft === current!.revision ? skill!.received.includes(draft) ? 'review' : 'library' : combined ? 'library' : null;
      const relation: SyncRelation = !head || (!head.tip && !head.candidates.length) ? (skill ? 'local-only' : 'account-only')
        : head.withdrawn ? 'withdrawn'
        : current && !current.readable ? 'unreadable'
        : !skill || skill.deleted ? 'account-only'
        : !current ? 'unreadable'
        : approved?.revision === current.revision ? 'same'
        : approved && approved.rendered && approved.rendered === current.rendered ? 'metadata'
        // Published from here, combined with it in Resolve changes, or an edit of it approved here: newer here, not a competing change.
        : published?.releaseId === current.releaseId || (combined && approved?.revision === skill.revision)
          || (approved && !approved.received && current.revision && approved.from.includes(current.revision)) ? 'local-newer'
        : !approved || approved.received || published?.revision === approved.revision ? 'cloud-newer'
        : 'diverged';
      const queued = store.queue.find(e => e.itemId === itemId) ?? null;
      const places = placesOf(catalog, store, itemId, skill), wanted = [...new Set(places.map(p => p.location))];
      const why = {
        publish: !skill ? 'Not in this library.' : skill.deleted ? 'In the trash.' : !approved ? 'Approve a revision on this machine first.' : approved.received ? 'This revision came from Kiln Cloud.' : current?.revision === approved.revision ? 'Already current in Kiln Cloud.' : readOnly ? 'Kiln Cloud is read-only for this account.' : queued && queued.state === 'waiting' ? 'Waiting to publish.' : head?.rollback ? 'Kiln Cloud served an older state of this skill.' : null,
        review: unavailable || (!head ? 'Not in Kiln Cloud.' : head.rollback ? 'Kiln Cloud served an older state of this skill.' : !head.tip?.revision && !head.candidates.some(c => c.revision) ? 'This machine can’t open this skill yet.' : null),
        sync: unavailable || (!current ? (head?.withdrawn ? 'Withdrawn in Kiln Cloud.' : 'Nothing current in Kiln Cloud.') : !skill || skill.deleted ? 'Review it first.' : approved?.revision !== current.revision ? 'Review and approve this revision here first.' : !wanted.length ? 'Choose where to install it.' : places.every(p => p.problem) ? placeProblem(places[0]) : null),
        withdraw: unavailable || (!head?.current ? 'Nothing current to withdraw.' : null),
        choose: !head ? 'Not in Kiln Cloud.' : !head.conflict && !head.withdrawn ? 'Nothing to choose.' : readOnly && access !== 'paused' ? 'Kiln Cloud is read-only for this account.' : null,
      };
      return {
        itemId, itemKey: libraryId && catalog.library ? this.itemKeyOf(live, catalog.library, itemId) : null,
        title: skill?.title ?? current?.title ?? tip?.title ?? 'Skill', name: skill?.name ?? current?.name ?? tip?.name ?? '',
        local: skill ? { revision: skill.revision, status: skill.status, deleted: skill.deleted, approved: approved?.revision ?? null, approvedTitle: approved?.title ?? null, approvedReceived: Boolean(approved?.received), approvedByAccount: Boolean(approved?.byAccount), heldFromGitHub: Boolean(approved?.heldFromGitHub), receivedRevisions: skill.received } : null,
        cloud: { state: cloudState, seq: head?.seq ?? 0, current, tip, candidates: (head?.candidates ?? []).map(c => this.releaseView(live, c)!), history: head?.history.length ?? 0, problems: head?.problems.length ?? 0 },
        relation, approveIn, follow: Boolean(store.follow[itemId]), included: !store.excluded[itemId], wanted,
        placesChosen: store.places[itemId] !== undefined || store.wanted[itemId] !== undefined,
        places: places.map(p => ({ location: p.location as SyncLocation, targetId: p.targetId, problem: p.problem, reason: placeProblem(p), choices: p.choices })),
        copies: (skill?.copies ?? []).map(({ written, ...copy }) => ({
          ...copy, location: copy.location as SyncLocation, via: copy.via ?? null,
          // A linked folder (often another installer's) is never written through, but it can already hold the version.
          matchesCurrent: copy.matches && Boolean(current?.rendered) && skill?.rendered === current?.rendered,
          matchesApproved: copy.matches && Boolean(approved?.rendered) && skill?.rendered === approved?.rendered,
          current: (copy.state === 'installed' || copy.state === 'outdated') && !copy.linked && Boolean(current?.revision) && (copy.revision === current!.revision || (written !== null && written === current!.rendered)),
        })), missing: (skill?.missing ?? []) as SyncRow['missing'],
        queued: queued ? { id: queued.id, state: queued.state, reason: queued.reason, revision: queued.revision } : null,
        can: why,
      };
    };
    for (const skill of catalog.skills) {
      if (skill.deleted && !headFor(skill.itemId)) continue;
      seen.add(skill.itemId); rows.push(make(skill.itemId, skill, headFor(skill.itemId)));
    }
    // Account-only skills: a head whose revision record this machine opened, bound to this library and item.
    for (const head of this.heads.values()) {
      const record = [head.tip, ...head.candidates].find(r => r?.revision)?.revision;
      if (!record || seen.has(record.item) || local.has(record.item)) continue;
      if (!catalog.library || this.itemKeyOf(live, catalog.library, record.item) !== head.itemKey) continue;
      seen.add(record.item); rows.push(make(record.item, null, head));
    }
    return rows.sort((a, b) => a.title.localeCompare(b.title));
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Consent

  /** A consent token for what a preview showed, given only while the work that made the preview is current, and bound to it. */
  private consent(work: Work, value: Consent) {
    this.check(work);
    const id = token();
    for (const [key, held] of this.consents) if (held.expiresAt < this.now()) this.consents.delete(key);
    this.consents.set(id, { ...value, token: id, library: work.library, account: work.live.key, epoch: work.epoch, expiresAt: this.now() + TOKEN_TTL_MS, uploadsSince: this.uploadsSince() } as Held);
    return id;
  }
  /** The consent a token stands for, still valid for this library, session and lifecycle. `keep`: not used up yet. */
  private take<K extends Consent['kind']>(id: string, kind: K, keep = false): Extract<Held, { kind: K }> {
    const held = this.consents.get(id), live = this.require();
    if (!held || held.kind !== kind || held.expiresAt < this.now()) return refuse('PREVIEW_STALE', 'This preview expired. Open it again.');
    if (held.library !== this.deps.library() || held.account !== live.key || held.epoch !== this.epoch) { this.consents.delete(id); return refuse('PREVIEW_STALE', 'The library or Kiln Cloud account changed since the preview. Open it again.'); }
    if (!keep) this.consents.delete(id);
    return held as Extract<Held, { kind: K }>;
  }
  /** One item's head, fresh. Remembered (head memory, the cache) only while `work` is current; otherwise the work stops here. */
  private async freshHead(work: Work, libraryId: string, itemKey: string) {
    const head = await work.live.client.head(libraryId, itemKey);
    this.check(work);
    work.live.store.flush();
    if (head) this.heads.set(itemKey, head); else this.heads.delete(itemKey);
    return head;
  }
  private choose(itemId: string, edit: (library: LibraryStore) => void) {
    const live = this.require(), catalog = this.catalog ?? refuse('NOT_READY', 'Reading this library…');
    const libraryId = this.libraryIdOf(live, catalog) ?? refuse('NO_LIBRARY', 'This library isn’t in Kiln Cloud yet.');
    live.store.change(libraryId, edit);
    this.changed();
    return this.view().rows.find(r => r.itemId === itemId) ?? null;
  }
  /** Where Sync here installs changed: no Sync here preview shown before it may be applied (each would install where it said). */
  private dropSyncConsents() {
    this.placeEpoch++;
    for (const [id, held] of this.consents) if (held.kind === 'sync') this.consents.delete(id);
  }
  /**
   * Wants a skill in exactly these kinds of location (the location-only choice): each with one personal target here is bound to
   * that target now; one with several, or none, waits to be chosen and is refused by Sync here until then.
   */
  private async setLocations(itemId: string, locations: SyncLocation[]) {
    const catalog = await this.readCatalog(this.begin(this.require()));
    this.dropSyncConsents();
    const choice = chooseLocations(locations, catalog.targets);
    return this.choose(itemId, l => { l.places[itemId] = choice.bindings; l.wanted[itemId] = choice.locations.filter(location => location !== 'custom'); });
  }
  /** Wants (or no longer wants) a skill in one exact personal target; refused places of its location are resolved by wanting it. */
  private async setPlace(itemId: string, targetId: string, wanted: boolean) {
    const live = this.require(), catalog = await this.readCatalog();
    const target = catalog.targets.find(t => t.targetId === targetId) ?? refuse('TARGET_NOT_FOUND', 'This location isn’t set up on this machine.');
    const libraryId = this.libraryIdOf(live, catalog) ?? refuse('NO_LIBRARY', 'This library isn’t in Kiln Cloud yet.');
    const places = placesOf(catalog, live.store.peek(libraryId), itemId, catalog.skills.find(s => s.itemId === itemId) ?? null);
    this.dropSyncConsents();
    const choice = choosePlace(places, target, wanted);
    return this.choose(itemId, l => { l.places[itemId] = choice.bindings; l.wanted[itemId] = choice.locations.filter(location => location !== 'custom'); });
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Publishing

  private writable(choose = false) {
    const access = this.access();
    if (access !== 'active' && !(choose && access === 'paused')) refuse('READ_ONLY', access === 'paused' ? 'Kiln Cloud uploads are paused.' : 'Publishing is unavailable. Check your Kiln Cloud access on Machines.');
  }

  /**
   * `cached`: a guided batch that has just refreshed reuses that catalog and those verified heads for each skill. Publishing
   * still reads the head again and freezes under the library lock against this preview's digest and prior release.
   */
  async publishPreview(itemId: string, { cached = false }: { cached?: boolean } = {}) {
    const live = this.require(), work = this.begin(live);
    const catalog = cached && this.catalog ? this.catalog : await this.readCatalog(work, 'publishPreview');
    const skill = catalog.skills.find(s => s.itemId === itemId) ?? refuse('ITEM_NOT_FOUND', 'This skill isn’t in this library.');
    const approved = skill.approved ?? refuse('APPROVAL_REQUIRED', 'Approve a revision of this skill on this machine first.');
    const preview = await this.deps.rpc('cloudLocal.previewFreeze', { itemId, revision: approved.revision }) as FreezePreview;
    this.check(work);
    const libraryId = this.libraryIdOf(live, catalog);
    const itemKey = libraryId && catalog.library ? this.itemKeyOf(live, catalog.library, itemId) : null;
    const head = !libraryId || !itemKey ? null : cached ? this.heads.get(itemKey) ?? null : await this.freshHead(work, libraryId, itemKey);
    const prior = priorOf(head);
    const blocked = [...preview.blocked.map(b => b.message)];
    if (preview.received) blocked.push('This exact revision came from Kiln Cloud: publishing it would only send it back.');
    if (!prior) blocked.push('Kiln Cloud served an older state of this skill than this machine saw. Nothing is published until it serves the current one.');
    if (head?.current?.revision?.revision === approved.revision) blocked.push('This revision is already current in Kiln Cloud.');
    if (this.readOnly()) blocked.push('Kiln Cloud is read-only for this account.');
    const ready = !blocked.length;
    const id = ready || preview.scrub.length ? this.consent(work, { kind: 'publish', itemId, revision: approved.revision, digest: preview.digest, prior: prior ?? NO_PRIOR, withdrawn: Boolean(head?.withdrawn), findings: preview.findings.length > 0, cleanable: preview.scrub.length > 0 }) : null;
    return {
      token: id, ready, blocked, itemId, revision: approved.revision, rendered: preview.rendered, current: preview.current, title: preview.title, name: preview.name, description: preview.description,
      files: preview.files, fileCount: preview.fileCount, totalBytes: preview.totalBytes, invocation: preview.invocation,
      findings: preview.findings, scrub: preview.scrub, approval: preview.approval, risk: preview.risk,
      head: { state: !head ? 'none' : head.withdrawn ? 'withdrawn' : head.conflict ? 'conflict' : head.current ? 'current' : 'unverified', current: this.releaseView(live, head?.current ?? null), withdrawn: Boolean(head?.withdrawn), candidates: head?.candidates.length ?? 0 },
      follow: Boolean(libraryId && live.store.peek(libraryId).follow[itemId]),
    };
  }
  async cleanDraft(id: string) {
    const held = this.take(id, 'publish'), work = this.begin(this.require());
    if (!held.cleanable) refuse('NOTHING_TO_CLEAN', 'This revision is already portable.');
    const result = await this.deps.rpc('cloudLocal.saveCleanedDraft', { itemId: held.itemId, revision: held.revision, expect: held.digest, confirm: true });
    // Saved: that stands whatever changed meanwhile. The catalog is read again only for the same library and session.
    await this.readCatalog(work).catch(() => {}); this.changed();
    return result;
  }
  async publish(input: z.infer<typeof args.publish>) {
    this.writable();
    const held = this.take(input.token, 'publish'), live = this.require(), work = this.begin(live);
    if (held.uploadsSince !== this.uploadsSince()) throw new Stopped();
    if (held.findings && !input.acknowledgeFindings) refuse('FINDINGS_NOT_ACKNOWLEDGED', 'Review the likely secrets and personal paths, and confirm publishing them.');
    if (held.withdrawn && !input.replaceWithdrawn) refuse('WITHDRAWN', 'This skill is withdrawn in Kiln Cloud. Confirm that this publication replaces the withdrawal.');
    const followChoice = this.followChoices.get(held.itemId) ?? 0;
    const localChoice = this.localChoices.get(held.itemId);
    // Freezing gives the library its identity if it has none, and checks again, under the library lock, everything the preview showed.
    const frozen = await this.deps.rpc('cloudLocal.freeze', { itemId: held.itemId, revision: held.revision, expect: held.digest, acknowledgeFindings: input.acknowledgeFindings, confirm: true }) as { bundle: PortableBundle; library: string };
    // Signed out, another session or library meanwhile: nothing is queued, followed or sent.
    this.check(work);
    this.writable();
    if (held.uploadsSince !== this.uploadsSince() || localChoice !== this.localChoices.get(held.itemId)) throw new Stopped();
    const libraryId = releaseLibraryId(live.accountId, frozen.library);
    const entry: QueueEntry = {
      id: token(), libraryId, library: frozen.library, itemId: held.itemId, revision: held.revision, digest: held.digest, prior: held.prior, acknowledged: input.acknowledgeFindings,
      origin: 'manual', uploadsSince: held.uploadsSince, releaseId: token(), createdAt: this.now(), state: 'waiting', reason: '', attempts: 0,
    };
    live.store.change(libraryId, l => {
      invariantQueue(l);
      l.queue = [...l.queue.filter(e => !(e.itemId === held.itemId && e.state !== 'waiting')), entry];
      // The opt-in as chosen in this dialog, unless it was changed elsewhere since: the later choice stands.
      if (input.follow !== undefined && (this.followChoices.get(held.itemId) ?? 0) === followChoice) {
        this.followChoices.set(held.itemId, followChoice + 1);
        if (input.follow) l.follow[held.itemId] = { since: this.now() }; else unfollow(l, held.itemId);
      }
    });
    const result = await this.attempt(work, entry, frozen.bundle);
    await this.refresh().catch(() => {});
    return result;
  }

  /**
   * A guided publication from the person's own Publish review: `reviewed` is the token that review showed, `fresh` the one the
   * guide's preview just made. Both must stand for the same approved revision, files and prior head. The fresh one is used up.
   */
  reviewedPublish(reviewed: string, fresh: string, acknowledgeFindings: boolean) {
    const held = this.take(reviewed, 'publish', true), now = this.take(fresh, 'publish');
    if (held.itemId !== now.itemId || held.revision !== now.revision || held.digest !== now.digest || held.withdrawn !== now.withdrawn ||
      held.prior.seq !== now.prior.seq || held.prior.releaseId !== now.prior.releaseId) refuse('PREVIEW_STALE', 'This skill changed after you reviewed it. Open its review again.');
    if (held.findings && !acknowledgeFindings) refuse('FINDINGS_NOT_ACKNOWLEDGED', 'Review the likely secrets and personal paths, and confirm publishing them.');
    return reviewed;
  }

  /** A batch never leaves an upload behind for an unguarded retry. The normal Publish preview and
   * freeze still bind approval, disclosure, version and prior head. A race at the server creates a candidate.
   * `reviewed` only for a token from the person's own Publish review (`reviewedPublish`), which showed every file and finding. */
  async publishGuided(id: string, guard: () => void, { reviewed = false, acknowledgeFindings = false } = {}) {
    const held = this.take(id, 'publish'), work = this.begin(this.require()), { live } = work;
    const check = () => {
      guard(); this.check(work); this.writable();
      if (held.uploadsSince !== this.uploadsSince() || (held.findings && !(reviewed && acknowledgeFindings)) || held.withdrawn || held.expiresAt <= this.now()) throw new Stopped();
    };
    check();
    const libraryId = await this.ensureLibrary(check);
    check();
    const library = this.catalog!.library!, itemKey = this.itemKeyOf(live, library, held.itemId);
    const head = await this.freshHead(work, libraryId, itemKey);
    check();
    const prior = priorOf(head);
    if (!prior || prior.seq !== held.prior.seq || prior.releaseId !== held.prior.releaseId ||
      (head && (!head.current || head.conflict || head.problems.length))) throw new Stopped();
    const { bundle } = await this.deps.rpc('cloudLocal.freeze', {
      itemId: held.itemId, revision: held.revision, expect: held.digest, confirm: true, expectedLibrary: library,
      ...(reviewed ? { reviewed, acknowledgeFindings } : {}),
    }) as { bundle: PortableBundle };
    check();
    expectBundle(bundle, { item: held.itemId, library, revision: held.revision });
    const releaseId = token();
    const result = await this.sendRelease(live, { library: libraryId, itemKey, releaseId }, bundle, held.prior, check);
    check();
    live.store.change(libraryId, l => { l.published[held.itemId] = { revision: held.revision, releaseId, at: this.now() }; });
    if (result.state !== 'current') refuse('CONFLICT', 'Another version arrived during sync. Compare both versions before installing.');
    return releaseId;
  }

  private sendRelease(live: Live, scope: { library: string; itemKey: string; releaseId: string }, bundle: PortableBundle, prior: PriorState, guard?: () => void) {
    const prepared = live.client.prepare(scope);
    const revision: ReleaseRevision = { schemaVersion: 1, library: bundle.library, item: bundle.item, revision: bundle.revision, hashVersion: bundle.hashVersion, rendered: bundle.rendered, name: bundle.name, title: bundle.authoring.title.slice(0, 200) };
    return live.client.publish(prepared, { ciphertext: sealBundle(bundle, prepared.contentKey, prepared.context), revision, prior }, guard);
  }
  async setFollow(itemId: string, follow: boolean) {
    if (follow) this.writable();
    // Turning it off also drops the publications it queued that haven't gone out; one already on its way stops before it is sent.
    const row = this.choose(itemId, l => { if (follow) l.follow[itemId] = { since: this.now() }; else unfollow(l, itemId); });
    this.followChoices.set(itemId, (this.followChoices.get(itemId) ?? 0) + 1);
    if (follow) void this.refresh().catch(() => {});
    return row;
  }
  /** Main process only. A temporary hold changes no stored opt-in or confirmed publication. */
  holdPublications(itemIds: string[]) {
    this.require();
    const held = this.reviewing = new Set(itemIds);
    return () => { if (this.reviewing === held) this.reviewing = undefined; };
  }
  /** One confirmed Local only choice supersedes old manual and automatic publication requests,
   * including a freeze in progress. Preserve every existing release, receipt and folder choice. */
  keepLocal(ids: Set<string>) {
    if (!ids.size) return;
    const live = this.require(), libraryId = this.libraryId();
    if (libraryId) live.store.change(libraryId, library => {
      for (const id of ids) {
        delete library.follow[id];
        library.excluded[id] = true;
      }
      library.queue = library.queue.filter(entry => !ids.has(entry.itemId));
    });
    for (const id of ids) this.localChoices.set(id, (this.localChoices.get(id) ?? 0) + 1);
    for (const [key, consent] of this.consents)
      if (consent.kind === 'publish' && ids.has(consent.itemId)) this.consents.delete(key);
    this.dropSyncConsents();
    this.changed();
  }
  /** Called only after an explicit choice to share a previously private skill again. */
  resumeSharing(ids: string[]) {
    const live = this.require(), libraryId = this.libraryId();
    if (!libraryId) return;
    live.store.change(libraryId, library => {
      for (const id of ids) delete library.excluded[id];
    });
    this.dropSyncConsents();
    this.changed();
  }
  /**
   * Opted-in skills: a new local approval that isn't in Kiln Cloud yet is queued, naming the head as seen now. Received revisions are
   * never sent back; a revision with findings, or anything else needing the person, waits as `held` for an explicit publish.
   */
  private async follow(work: Work, catalog: Catalog, libraryId: string) {
    const { live } = work;
    const uploadsSince = this.uploadsSince();
    for (const itemId of Object.keys(live.store.peek(libraryId).follow)) {
      this.check(work);
      if (this.readOnly() || uploadsSince !== this.uploadsSince()) return;
      const store = live.store.peek(libraryId), opted = store.follow[itemId];
      // Let retryAll drain confirmed publications before trying to add more.
      if (store.queue.length >= QUEUE_MAX) return;
      if (!opted || this.reviewing?.has(itemId)) continue;
      const skill = catalog.skills.find(s => s.itemId === itemId), approved = skill?.approved;
      if (!skill || skill.deleted || !approved || approved.received || !catalog.library) continue;
      if (store.published[itemId]?.revision === approved.revision || store.queue.some(e => e.itemId === itemId && e.revision === approved.revision)) continue;
      const head = this.heads.get(this.itemKeyOf(live, catalog.library, itemId)) ?? null;
      if (head?.current?.revision?.revision === approved.revision) continue;
      const preview = await this.deps.rpc('cloudLocal.previewFreeze', { itemId, revision: approved.revision }) as FreezePreview;
      this.check(work);
      if (this.readOnly() || uploadsSince !== this.uploadsSince()) return;
      // Turned off (or on again) while the preview was read: that choice stands, and this pass queues nothing for it.
      const now = live.store.peek(libraryId);
      if (now.queue.length >= QUEUE_MAX) return;
      if (this.reviewing?.has(itemId) || now.follow[itemId] !== opted || now.published[itemId]?.revision === approved.revision || now.queue.some(e => e.itemId === itemId && e.revision === approved.revision)) continue;
      if (preview.received) continue;
      const prior = priorOf(head);
      const reason = !preview.ready ? preview.blocked[0]?.message ?? 'This revision can’t be published as it is.'
        : preview.findings.length ? 'Likely secrets or personal paths: review and publish it yourself.'
        : !prior ? 'Kiln Cloud served an older state of this skill.'
        : head?.withdrawn ? 'Withdrawn in Kiln Cloud since: publish it yourself to replace the withdrawal.'
        : '';
      const entry: QueueEntry = {
        id: token(), libraryId, library: catalog.library, itemId, revision: approved.revision, digest: preview.digest, prior: prior ?? NO_PRIOR, acknowledged: false,
        origin: 'follow', uploadsSince, releaseId: token(), createdAt: this.now(), state: reason ? 'held' : 'waiting', reason, attempts: 0,
      };
      live.store.change(libraryId, l => { invariantQueue(l); l.queue = [...l.queue.filter(e => e.itemId !== itemId || e.state === 'waiting'), entry]; });
      this.log('follow.queued', { held: Boolean(reason) });
    }
  }
  private async retryAll(work: Work, libraryId: string) {
    for (const { id } of [...work.live.store.peek(libraryId).queue]) {
      this.check(work);
      if (this.readOnly()) return;
      // As the queue is now: one dropped, or turned off, during an earlier try is not tried.
      const entry = work.live.store.peek(libraryId).queue.find(e => e.id === id);
      if (entry?.state !== 'waiting' || this.reviewing?.has(entry.itemId)) continue;
      await this.attempt(work, entry, null).catch(error => { if (!(error instanceof Dropped)) throw error; });
    }
  }
  /**
   * One try of a queued publication. Without a bundle in hand (a retry), everything is checked again first: the approval and the
   * preview's digest (so the revision, its approval and what was disclosed are unchanged), the library, and for an opt-in that
   * nothing now needs the person. The head named as seen is never updated: if the item changed since, the release becomes a
   * candidate.
   */
  private async attempt(work: Work, entry: QueueEntry, bundle: PortableBundle | null): Promise<{ state: 'current' | 'candidate' | 'waiting' | 'held' | 'failed'; reason: string; releaseId: string | null }> {
    // One try at a time per queued publication: a refresh that runs while the first try is on its way leaves it alone.
    if (this.inflight.has(entry.id)) return { state: 'waiting', reason: 'Being published now.', releaseId: null };
    this.inflight.add(entry.id);
    try { return await this.attemptOnce(work, entry, bundle); } finally { this.inflight.delete(entry.id); }
  }
  /**
   * Before each step that reaches the worker or Kiln Cloud: the same session, library and lifecycle (`Stopped` otherwise), and the
   * entry still queued and waiting, and for one queued by an opt-in, still opted in (`Dropped` otherwise). Once the publication is
   * sent, its outcome is what happened: recorded while this session's store is in use, else found again by its release ID.
   */
  private async attemptOnce(work: Work, entry: QueueEntry, bundle: PortableBundle | null): Promise<{ state: 'current' | 'candidate' | 'waiting' | 'held' | 'failed'; reason: string; releaseId: string | null }> {
    const { live } = work;
    const queued = () => live.store.peek(entry.libraryId).queue.find(e => e.id === entry.id) ?? null;
    const ready = () => {
      this.check(work);
      this.writable();
      if ((entry.uploadsSince ?? null) !== this.uploadsSince()) refuse('ACCESS_CHANGED', 'Kiln Cloud access changed. Review and publish this skill again.');
      if (queued()?.state !== 'waiting') throw new Dropped('This publication was dropped before it went out.');
      if (this.reviewing?.has(entry.itemId)) throw new Dropped('Review this skill in Library before publishing.');
      if (entry.origin === 'follow' && !live.store.peek(entry.libraryId).follow[entry.itemId]) throw new Dropped('Publishing future approvals was turned off before this went out.');
    };
    const update = (change: Partial<QueueEntry>) => { if (queued()) live.store.change(entry.libraryId, l => { l.queue = l.queue.map(e => e.id === entry.id ? { ...e, ...change } : e); }); };
    const hold = (state: 'held' | 'failed', reason: string) => { update({ state, reason }); this.log('publish.held', { state }); return { state, reason, releaseId: null }; };
    let sent = false;
    try {
      ready();
      if (entry.libraryId !== releaseLibraryId(live.accountId, entry.library)) return hold('held', 'Review this library and publish the skill again.');
      if (!bundle) {
        const catalog = this.catalog ?? await this.readCatalog(work);
        ready();
        if (catalog.library !== entry.library) return hold('held', 'This machine uses another library now.');
        const preview = await this.deps.rpc('cloudLocal.previewFreeze', { itemId: entry.itemId, revision: entry.revision }) as FreezePreview;
        ready();
        if (preview.received) return hold('held', 'This revision came from Kiln Cloud.');
        if (preview.digest !== entry.digest || !preview.ready) return hold('held', preview.ready ? 'The skill or its approval changed since you chose to publish it. Publish it again.' : preview.blocked[0]?.message ?? 'This revision can’t be published any more.');
        if (preview.findings.length && !entry.acknowledged) return hold('held', 'Likely secrets or personal paths: review and publish it yourself.');
        const frozen = await this.deps.rpc('cloudLocal.freeze', { itemId: entry.itemId, revision: entry.revision, expect: entry.digest, acknowledgeFindings: entry.acknowledged, confirm: true }) as { bundle: PortableBundle; library: string };
        ready();
        if (frozen.library !== entry.library) return hold('held', 'This machine uses another library now.');
        bundle = frozen.bundle;
      }
      update({ attempts: entry.attempts + 1 });
      const itemKey = releaseItemKey(live.accountId, entry.library, entry.itemId);
      // A release ID chosen once per queued publication: a retry after an answer was lost finds the release it already made.
      const already = await live.client.published({ library: entry.libraryId, itemKey, releaseId: entry.releaseId });
      let result: { state: 'current' | 'candidate' };
      if (already) { sent = true; result = { state: (await this.freshHead(work, entry.libraryId, itemKey))?.tip?.releaseId === entry.releaseId ? 'current' : 'candidate' }; }
      else {
        ready();
        sent = true;
        result = await this.sendRelease(live, { library: entry.libraryId, itemKey, releaseId: entry.releaseId }, bundle, entry.prior, ready);
      }
      // Published: that stands. Recorded in this account's store unless its session ended (a later try finds it by release ID).
      if (!live.store.retired) live.store.change(entry.libraryId, l => { l.queue = l.queue.filter(e => e.id !== entry.id); l.published[entry.itemId] = { revision: entry.revision, releaseId: entry.releaseId, at: this.now() }; });
      this.log('published', { state: result.state, origin: entry.origin });
      return { state: result.state, reason: result.state === 'candidate' ? 'This skill changed in Kiln Cloud since you looked: your version waits beside it for you to choose.' : '', releaseId: entry.releaseId };
    } catch (error) {
      if (error instanceof Stopped || error instanceof Dropped) throw error;
      // The session or library changed while this was on its way: nothing is recorded, and it isn't said to be undone.
      if (!this.current(work)) throw sent ? new SyncError('PREVIEW_STALE', 'Kiln Cloud or the library changed while this was being published. It may have gone out: Kiln checks again when it can.') : new Stopped();
      if (error instanceof SyncError) return hold('held', error.message);
      const e = asReleaseError(error);
      if (['UNAVAILABLE', 'UNAUTHENTICATED', 'DEVICE_NOT_TRUSTED'].includes(String(e.code))) { update({ state: 'waiting', reason: 'Kiln Cloud could not be reached. Kiln tries again when it can.' }); return { state: 'waiting', reason: 'Kiln Cloud could not be reached. Kiln tries again when it can.', releaseId: null }; }
      return hold('failed', e.message);
    }
  }
  async retryQueued(id: string) {
    this.writable();
    const live = this.require(), work = this.begin(live), entry = live.store.allQueued().find(e => e.id === id) ?? refuse('NOT_FOUND', 'Nothing like that waits to be published.');
    if ((entry.origin === 'follow' && entry.state === 'held') || (entry.uploadsSince ?? null) !== this.uploadsSince()) refuse('REVIEW_REQUIRED', 'Review and publish this skill again.');
    live.store.change(entry.libraryId, l => { l.queue = l.queue.map(e => e.id === id ? { ...e, state: 'waiting', reason: '' } : e); });
    const result = await this.attempt(work, { ...entry, state: 'waiting' }, null);
    this.changed();
    return result;
  }
  dropQueued(id: string) {
    const live = this.require(), entry = live.store.allQueued().find(e => e.id === id) ?? refuse('NOT_FOUND', 'Nothing like that waits to be published.');
    live.store.change(entry.libraryId, l => { l.queue = l.queue.filter(e => e.id !== id); });
    this.changed();
    return this.view();
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Receiving

  /** The head of one item of this library, fresh, and the release to look at: `releaseId`, or the current one. */
  private async releaseFor(work: Work, itemId: string, wanted?: string) {
    const { live } = work, catalog = this.catalog ?? await this.readCatalog(work);
    const libraryId = this.libraryIdOf(live, catalog) ?? refuse('NO_LIBRARY', 'This library isn’t in Kiln Cloud yet.');
    const itemKey = this.itemKeyOf(live, catalog.library!, itemId);
    const head = await this.freshHead(work, libraryId, itemKey) ?? refuse('NOT_FOUND', 'This skill isn’t in Kiln Cloud.');
    if (head.rollback) refuse('ROLLBACK', 'Kiln Cloud served an older state of this skill than this machine saw. Nothing from it is used.');
    let release: VerifiedRelease | null = wanted ? [head.tip, ...head.candidates].find(r => r?.releaseId === wanted) ?? null : head.current;
    if (wanted && !release && head.history.includes(wanted)) { release = await live.client.published({ library: libraryId, itemKey, releaseId: wanted }); this.check(work); }
    return { libraryId, itemKey, head, release: release ?? refuse('NOT_FOUND', wanted ? 'That version isn’t in Kiln Cloud any more.' : head.withdrawn ? 'This skill is withdrawn in Kiln Cloud.' : 'Nothing is current for this skill in Kiln Cloud.') };
  }
  /** Conflict review can read an exact current, waiting or historical release. Never exposed as a renderer method. */
  async verifiedBundle(itemId: string, releaseId: string): Promise<PortableBundle> {
    const work = this.begin(this.require());
    const { release } = await this.releaseFor(work, itemId, releaseId);
    return this.openRelease(work, release);
  }
  private async openRelease(work: Work, release: VerifiedRelease) {
    this.check(work);
    const downloaded = await work.live.client.download(release);
    this.check(work);
    if (downloaded.release.signature !== release.signature) throw new Stopped();
    return expectBundle(openBundle(downloaded.ciphertext, downloaded.contentKey, downloaded.context), downloaded.revision);
  }
  /** Guided approval requires the actual signing device to be pinned. A key rewrapped by another
   * device can recover an older release for manual review, but cannot transfer approval by itself. */
  async guidedCurrent(itemId: string, expected?: string) {
    const work = this.begin(this.require()), { head, release } = await this.releaseFor(work, itemId);
    this.check(work);
    const record = release.revision, trust = this.deps.cloud.libraryAccess()?.trust();
    const signer = trust?.pins.find(p => p.deviceId === release.manifest.author);
    if (head.conflict || head.problems.length || !head.explained || release.status !== 'live' || !record || record.item !== itemId ||
      record.library !== this.catalog?.library || (expected && expected !== release.releaseId) ||
      trust?.accountId !== work.live.accountId || !signer ||
      !verifyReleaseStatement(signer.signingKey, 'release.manifest', release.manifest, release.signature)) throw new Stopped();
    return { ...record, releaseId: release.releaseId, seq: head.seq, author: release.manifest.author };
  }
  /** Downloads, verifies and opens one release, and keeps it in the worker's private cache: the cache of the library it was asked for. */
  private async fetchBundle(work: Work, release: VerifiedRelease, guard?: () => void) {
    const bundle = await this.openRelease(work, release);
    this.check(work); guard?.();
    const staged = await this.deps.rpc('cloudLocal.stage', { bundle, releaseId: release.releaseId }) as { stageId: string };
    this.check(work);
    if (staged.stageId !== bundleDigest(bundle)) throw new Stopped();
    return { stageId: staged.stageId, revision: bundle };
  }
  async incomingPreview(itemId: string, wanted?: string, guard?: () => void) {
    const live = this.require(), work = this.begin(live);
    const { libraryId, itemKey, head, release } = await this.releaseFor(work, itemId, wanted);
    const { stageId, revision } = await this.fetchBundle(work, release, guard);
    this.check(work); guard?.();
    const view = await this.deps.rpc('cloudLocal.previewIncoming', { stageId }) as IncomingView;
    const id = this.consent(work, { kind: 'incoming', itemId, revision: revision.revision, releaseId: release.releaseId, stageId, digest: view.digest, libraryId, itemKey });
    return {
      token: id, release: { ...this.releaseView(live, release)!, current: head.current?.releaseId === release.releaseId, candidate: head.candidates.some(c => c.releaseId === release.releaseId) },
      state: view.state, ready: view.ready, blocked: view.blocked, local: view.local, library: view.library, files: view.files, metadata: view.metadata, invocation: view.invocation,
      findings: view.findings, problems: view.problems, nameConflicts: view.nameConflicts, evidence: view.evidence, title: view.title, name: view.name, description: view.description, revision: view.revision, risk: view.risk,
    };
  }
  async keepDraft(id: string) {
    const held = this.take(id, 'incoming', true), work = this.begin(this.require());
    const result = await this.deps.rpc('cloudLocal.keepDraft', { stageId: held.stageId, expect: held.digest, confirm: true });
    // Kept: that stands. The same review may still approve it, but only in the session and library it was given for: what it
    // shows now is the draft just kept.
    if (this.current(work)) {
      const view = await this.deps.rpc('cloudLocal.previewIncoming', { stageId: held.stageId }) as IncomingView;
      if (this.current(work)) this.consents.set(id, { ...held, digest: view.digest });
    }
    await this.readCatalog(work).catch(() => {}); this.changed();
    return result;
  }
  /** Keeps the reviewed revision (if it isn't the current one here yet) and approves exactly it on this machine. Never pushed to GitHub. */
  async approve(input: z.infer<typeof args.approve>) {
    // Kept until the approval succeeds: a refused one (no reason, no waiver) can be corrected in the same review.
    const held = this.take(input.token, 'incoming', true), work = this.begin(this.require());
    if (!input.note && !input.evidence.length) refuse('APPROVAL_REASON_REQUIRED', 'Say why you approve this revision, or link passing tests.');
    const catalog = await this.readCatalog(work);
    if (catalog.skills.find(s => s.itemId === held.itemId)?.revision !== held.revision) {
      this.check(work);
      await this.deps.rpc('cloudLocal.keepDraft', { stageId: held.stageId, expect: held.digest, confirm: true });
      await this.readCatalog(work);
    }
    this.check(work);
    const result = await this.deps.rpc('cloudLocal.approve', { itemId: held.itemId, revision: held.revision, reviewer: 'Local user', note: input.note, evidence: input.evidence, waivedChecks: input.waivedChecks, confirm: true });
    this.consents.delete(input.token);
    await this.readCatalog(work).catch(() => {}); this.changed();
    return result;
  }

  /** Consume only a main-process review of this account's exact signed current version. These are two
   * separate writes. Losing authorization between them leaves a held, unapproved draft. */
  async approveGuided(id: string, guard: () => void) {
    const held = this.take(id, 'incoming'), work = this.begin(this.require());
    const check = () => { guard(); this.check(work); this.writable(); };
    const current = async () => {
      check();
      const release = await this.guidedCurrent(held.itemId, held.releaseId);
      check();
      if (release.revision !== held.revision || held.libraryId !== this.libraryId()) throw new Stopped();
      return release;
    };
    const release = await current();
    const guided = { stageId: held.stageId, releaseId: held.releaseId };
    const keep = () => {
      check();
      return this.deps.rpc('cloudLocal.keepDraft', { stageId: held.stageId, expect: held.digest, guided, confirm: true });
    };
    try { await keep(); }
    catch (error) {
      // A large batch can outlive the bounded incoming cache. Refill only an evicted entry.
      // Damage is a hard failure. Both the staged bytes and the local review digest must still match.
      if (codeOf(error) !== 'STAGE_NOT_FOUND') throw error;
      await current();
      const latest = await this.releaseFor(work, held.itemId);
      check();
      if (latest.release.releaseId !== held.releaseId) throw new Stopped();
      const staged = await this.fetchBundle(work, latest.release, check);
      if (staged.stageId !== held.stageId) throw new Stopped();
      await current();
      await keep();
    }
    await current();
    check();
    const approved = await this.deps.rpc('cloudLocal.approve', {
      itemId: held.itemId, revision: held.revision, guided, confirm: true,
      ...ACCOUNT_APPROVAL,
      note: `Approved on trusted machine ${release.author}. Verified signed release ${held.releaseId} for this exact revision.`,
      waivedChecks: 'This machine relies on the account approval for the same signed version. No local trials were run.',
    }) as ReturnType<CloudLocal['approve']>;
    check();
    return approved.approval.id;
  }
  /** Refresh the local side without triggering unrelated publication retries during a batch. */
  async refreshLocal() {
    await this.readCatalog(this.begin(this.require()), 'local');
    this.changed();
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Sync here: install the account's current revision where it is wanted

  async syncPreview(itemIds?: string[]) {
    const live = this.require(), work = this.begin(live), catalog = await this.readCatalog(work);
    const placeEpoch = this.placeEpoch;
    const libraryId = this.libraryIdOf(live, catalog) ?? refuse('NO_LIBRARY', 'This library isn’t in Kiln Cloud yet.');
    const rows = this.view().rows.filter(r => (itemIds ? itemIds.includes(r.itemId) : r.included) && r.cloud.state !== 'none');
    const targets = new Map(targetViews(catalog.targets).map(t => [t.targetId, t])), mappings = new Map(catalog.targets.map(t => [t.targetId, t.mapping]));
    const plans: Extract<Consent, { kind: 'sync' }>['plans'] = [], skipped: SyncSkipped[] = [], ready: (InstallPreview & { title: string; location: SyncLocation; label: string; place: string })[] = [];
    for (const row of rows) {
      const skip = (reason: string, at: { location?: SyncLocation; targetId?: string; choices?: string[] } = {}) => {
        const target = at.targetId ? targets.get(at.targetId) : undefined;
        skipped.push({ itemId: row.itemId, title: row.title, location: at.location ?? null, targetId: target?.targetId ?? null, label: target?.label ?? (at.location ? skillLocationLabel[at.location] : null), place: target?.place ?? null, reason, choices: at.choices ?? [] });
      };
      const head = this.heads.get(row.itemKey!) ?? null, current = head?.current?.revision ?? null;
      if (!head || head.rollback) { skip('Kiln Cloud served an older state of this skill.'); continue; }
      if (head.withdrawn) { skip('Withdrawn in Kiln Cloud.'); continue; }
      if (!current) { skip('Nothing current in Kiln Cloud.'); continue; }
      if (!row.local || row.local.deleted) { skip(row.local?.deleted ? 'In the trash here.' : 'Review it first.'); continue; }
      if (row.local.approved !== current.revision) { skip(row.relation === 'metadata' ? 'Only the title or description differs. Review it to take it.' : 'Review and approve this revision here first.'); continue; }
      if (!row.wanted.length) { skip('Choose where to install it.', { choices: [...targets.keys()] }); continue; }
      const skill = catalog.skills.find(s => s.itemId === row.itemId);
      // The files an install would write: the approved revision's, which is the one current in Kiln Cloud. Never a newer draft's.
      const desired = skill?.approved?.revision === current.revision && skill.approved.rendered && skill.approved.rendered === current.rendered ? skill.approved.rendered : null;
      // Exactly the targets chosen: a location that isn't one target here, or a chosen target that is gone or now maps elsewhere,
      // is refused until the person chooses. Never the first target of a kind, never another in its place.
      for (const place of row.places) {
        const location = place.location, target = place.targetId && !place.problem ? targets.get(place.targetId) : undefined;
        if (!target) { skip(place.reason ?? 'Choose where to install it.', { location, choices: place.choices }); continue; }
        const at = { location, targetId: target.targetId };
        const copy = row.copies.find(c => c.targetId === target.targetId), gone = row.missing.find(m => m.targetId === target.targetId);
        if (copy?.state === 'drifted') { skip('Edited outside Kiln: left as it is.', at); continue; }
        if (copy?.state === 'external') { skip('Not installed by Kiln: left as it is.', at); continue; }
        if (copy?.linked) { skip('A linked folder: left as it is.', at); continue; }
        if (!copy && gone) { skip('Deleted or renamed outside Kiln: install it again from its page to bring it back.', at); continue; }
        if (copy && copy.folder !== current.name) { skip(`Renamed: this skill now installs as ${current.name}. Install it from its page.`, at); continue; }
        if (copy?.revision === current.revision) { skip('Up to date.', at); continue; }
        // A copy Kiln wrote that already holds exactly these files (only the title or description changed since): read back now
        // against its receipt and left as it is, folder and receipt included, rather than written again with the same bytes.
        const written = skill?.copies.find(c => c.targetId === target.targetId && c.receiptId === copy?.receiptId)?.written ?? null;
        if (copy?.receiptId && desired && written === desired && (copy.state === 'installed' || copy.state === 'outdated')) {
          const check = await this.deps.rpc('cloudLocal.verify', { receiptId: copy.receiptId }).catch(() => null) as { state: string; actual: string | null } | null;
          this.check(work);
          if (!check) { skip('Kiln couldn’t verify this copy. Check the location and try again.', at); continue; }
          if (check.state === 'verified' && check.actual === desired) { skip(SAME_FILES, at); continue; }
          skip(check.state === 'drifted' ? 'Edited outside Kiln: left as it is.' : check.state === 'missing' ? 'Deleted or renamed outside Kiln: install it again from its page to bring it back.' : `Kiln couldn’t read this copy back (${check.state}): left as it is.`, at);
          continue;
        }
        const preview = await this.deps.rpc('cloudLocal.previewInstall', { itemId: row.itemId, revision: current.revision, targetId: target.targetId }).catch(() => null) as InstallPreview | null;
        this.check(work);
        if (!preview) { skip('Kiln couldn’t prepare this install. Check the location and try again.', at); continue; }
        if (preview.blocked) { skip(preview.blocked.replace(/^[A-Z_]+: /, ''), at); continue; }
        plans.push({ itemId: row.itemId, revision: current.revision, targetId: target.targetId, mapping: mappings.get(target.targetId)!, label: target.label, planId: preview.planId, expectedState: preview.expectedState, libraryId, itemKey: row.itemKey!, releaseId: head.current!.releaseId, title: row.title, location });
        ready.push({ ...preview, title: row.title, location, label: target.label, place: target.place });
      }
    }
    if (this.placeEpoch !== placeEpoch) refuse('PREVIEW_STALE', 'Where to install changed. Open the preview again.');
    const id = plans.length ? this.consent(work, { kind: 'sync', plans }) : null;
    return { token: id, installs: ready.map(p => ({ itemId: p.itemId, title: p.title, location: p.location, targetId: p.targetId, label: p.label, place: p.place, folder: p.folder, operation: p.operation, revision: p.revision, fileCount: p.files.length, totalBytes: p.totalBytes, expiresAt: p.expiresAt })), skipped };
  }
  /**
   * Carries out a Sync here preview, one install at a time. Before each: the item's head is read again and must still name exactly
   * that revision, current and not withdrawn, and the target must still be wanted for it and mapped as it was (a choice changed
   * meanwhile is never carried out); the worker then re-checks the approval, the target and the files under the library lock.
   * Each install is read back against its receipt. One that fails or is skipped leaves the others alone.
   */
  async syncApply(id: string) {
    const held = this.take(id, 'sync'), live = this.require(), work = this.begin(live), results: Record<string, unknown>[] = [];
    const placeEpoch = this.placeEpoch;
    const catalog = await this.readCatalog(work);
    for (const plan of held.plans) {
      const report = (state: string, reason: string, extra: Record<string, unknown> = {}) => results.push({ itemId: plan.itemId, title: plan.title, location: plan.location, targetId: plan.targetId, label: plan.label, state, reason, ...extra });
      // Signed out, another session or library meanwhile: this install and the ones after it stop (those before it stay installed).
      if (!this.current(work)) { report('skipped', NOT_INSTALLED); continue; }
      if (placeEpoch !== this.placeEpoch) { report('skipped', 'Where to install changed. Open the preview again.'); continue; }
      try {
        const target = catalog.targets.find(t => t.targetId === plan.targetId);
        const wanted = placesOf(catalog, live.store.peek(plan.libraryId), plan.itemId, catalog.skills.find(s => s.itemId === plan.itemId) ?? null).some(p => p.targetId === plan.targetId && !p.problem);
        if (!target || target.mapping !== plan.mapping || !wanted) { report('skipped', 'Where to install it changed since the preview. Look again.'); continue; }
        // Checked again when it answers (`freshHead`): a late head of an ended session or library installs nothing.
        const head = await this.freshHead(work, plan.libraryId, plan.itemKey);
        if (placeEpoch !== this.placeEpoch) { report('skipped', 'Where to install changed. Open the preview again.'); continue; }
        if (!head?.current || head.current.releaseId !== plan.releaseId || head.current.revision?.revision !== plan.revision) { report('skipped', head?.withdrawn ? 'Withdrawn in Kiln Cloud since the preview.' : 'Changed in Kiln Cloud since the preview.'); continue; }
        // Nothing is written for an ended session or library; the worker also holds the plan to the item, revision and target shown.
        this.check(work);
        const applied = await this.deps.rpc('cloudLocal.applyInstall', { planId: plan.planId, expectState: plan.expectedState, itemId: plan.itemId, revision: plan.revision, targetId: plan.targetId, confirm: true }) as { receipt: { id: string }; check: { state: string; verified: boolean } };
        if (!applied.check.verified) { report('failed', `Installed, but reading it back found it ${applied.check.state}.`, { receiptId: applied.receipt.id }); continue; }
        report('installed', '', { receiptId: applied.receipt.id });
      } catch (error) { if (error instanceof Stopped) report('skipped', NOT_INSTALLED); else report('failed', message(error)); }
    }
    if (this.current(work)) await this.readCatalog(work).catch(() => {});
    this.changed();
    return { results };
  }
  /** Undoes one install while its files are exactly what Kiln wrote. Works signed out too, but for the library it was asked in. */
  async rollback(receiptId: string) {
    const work = this.local();
    const check = await this.deps.rpc('cloudLocal.verify', { receiptId }) as { state: string; actual: string | null };
    this.check(work);
    if (check.state !== 'verified' || !check.actual) refuse('NOT_VERIFIED', check.state === 'drifted' ? 'These files changed since Kiln wrote them: left as they are.' : `This install is ${check.state}: nothing to undo.`);
    const result = await this.deps.rpc('cloudLocal.rollback', { receiptId, expectState: check.actual, confirm: true });
    await this.readCatalog(work).catch(() => {}); this.changed();
    return result;
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Withdrawing, choosing and history

  async withdrawPreview(itemId: string) {
    const live = this.require(), work = this.begin(live), { libraryId, itemKey, head, release } = await this.releaseFor(work, itemId);
    const id = this.consent(work, { kind: 'withdraw', itemId, libraryId, itemKey, seq: head.seq, releaseId: release.releaseId });
    return { token: id, release: this.releaseView(live, release) };
  }
  async withdraw(id: string) {
    const held = this.take(id, 'withdraw'), live = this.require(), work = this.begin(live);
    const head = await this.freshHead(work, held.libraryId, held.itemKey);
    if (!head || head.seq !== held.seq || head.tip?.releaseId !== held.releaseId || head.rollback) refuse('PREVIEW_STALE', 'This skill changed in Kiln Cloud since the preview. Look again.');
    this.check(work);
    await live.client.withdraw(head!);
    // Withdrawn: that stands. What it looks like now is read only for the same session and library.
    await this.freshHead(work, held.libraryId, held.itemKey).catch(error => { if (!(error instanceof Stopped)) throw error; }); this.changed();
    return this.current(work) ? this.view().rows.find(r => r.itemId === held.itemId) ?? null : null;
  }
  async choosePreview(itemId: string) {
    this.writable(true);
    const live = this.require(), work = this.begin(live), catalog = this.catalog ?? await this.readCatalog(work);
    const libraryId = this.libraryIdOf(live, catalog) ?? refuse('NO_LIBRARY', 'This library isn’t in Kiln Cloud yet.'), itemKey = this.itemKeyOf(live, catalog.library!, itemId);
    const head = await this.freshHead(work, libraryId, itemKey) ?? refuse('NOT_FOUND', 'This skill isn’t in Kiln Cloud.');
    if (head.rollback) refuse('ROLLBACK', 'Kiln Cloud served an older state of this skill than this machine saw.');
    const options = [head.tip, ...head.candidates].filter((r): r is VerifiedRelease => Boolean(r));
    const id = this.consent(work, { kind: 'choose', itemId, libraryId, itemKey, seq: head.seq, options: options.map(o => o.releaseId) });
    return { token: id, withdrawn: head.withdrawn, tip: this.releaseView(live, head.tip), options: options.map(o => ({ ...this.releaseView(live, o)!, tip: o.releaseId === head.tip?.releaseId })) };
  }
  async chooseRelease(input: z.infer<typeof args.choose>) {
    this.writable(true);
    const held = this.take(input.token, 'choose'), live = this.require(), work = this.begin(live);
    if (!held.options.includes(input.choose) || input.dismiss.some(d => !held.options.includes(d) || d === input.choose)) refuse('INVALID_INPUT', 'Choose among the versions shown.');
    const head = await this.freshHead(work, held.libraryId, held.itemKey);
    if (!head || head.seq !== held.seq || head.rollback) refuse('PREVIEW_STALE', 'This skill changed in Kiln Cloud since you compared. Compare again.');
    this.check(work);
    this.writable(true);
    await live.client.resolve(head!, input.choose, input.dismiss.filter(d => d !== head!.tip?.releaseId));
    await this.freshHead(work, held.libraryId, held.itemKey).catch(error => { if (!(error instanceof Stopped)) throw error; }); this.changed();
    return this.current(work) ? this.view().rows.find(r => r.itemId === held.itemId) ?? null : null;
  }
  async history(itemId: string) {
    const live = this.require(), work = this.begin(live), catalog = this.catalog ?? await this.readCatalog(work);
    const libraryId = this.libraryIdOf(live, catalog) ?? refuse('NO_LIBRARY', 'This library isn’t in Kiln Cloud yet.'), itemKey = this.itemKeyOf(live, catalog.library!, itemId);
    const head = await this.freshHead(work, libraryId, itemKey) ?? refuse('NOT_FOUND', 'This skill isn’t in Kiln Cloud.');
    const older = [];
    for (const id of head.history) older.push(this.releaseView(live, await live.client.published({ library: libraryId, itemKey, releaseId: id }).catch(() => null)) ?? { releaseId: id, revision: null, name: null, title: null, rendered: null, publishedAt: 0, byThisMachine: false, readable: false });
    // What another session or library would show is not shown.
    this.check(work);
    return {
      seq: head.seq, withdrawn: head.withdrawn, withdrawalVerified: head.withdrawalVerified, tip: this.releaseView(live, head.tip),
      candidates: head.candidates.map(c => this.releaseView(live, c)), history: older, problems: head.problems.length,
    };
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Export and joining the account library

  // An export owns one worker buffer. Closing it, opening another preview, changing sessions or switching libraries
  // invalidates the old request. The worker discards only the buffer with this ID, even if the request arrives late.
  private activeExport: string | null = null;
  private preparingExport?: string;
  private exportsSaved = new Map<string, Record<number, string>>();
  private discardExport(exportId: string) {
    return this.deps.rpc('cloudLocal.discard', { exportId }).catch(() => {});
  }
  private cancelExport(id: string) {
    const held = this.consents.get(id);
    if (held?.kind !== 'export') return;
    this.consents.delete(id);
    if (this.activeExport === held.plan.id) this.activeExport = null;
    return this.discardExport(held.plan.id);
  }
  private clearExports() {
    this.exportsSaved.clear();
    if (this.activeExport) void this.discardExport(this.activeExport);
    this.activeExport = null;
  }
  private checkExport(work: Work, id: string) {
    this.check(work);
    if (this.activeExport !== id) throw new Stopped();
    if (['unknown', 'closed'].includes(this.access())) refuse('ACCESS_CHANGED', 'Check your Kiln Cloud access on Machines before exporting.');
  }

  /** Export the current skills of one account library, or a specific retained version. Export never joins a
   * library or changes a published version. Other libraries remain accessible after recovery or a library switch. */
  async exportPreview(selection: z.infer<typeof args.exportPreview> = {}) {
    const live = this.require(), work = this.begin(live);
    for (const [key, consent] of this.consents) if (consent.kind === 'export') void this.cancelExport(key);
    if (this.activeExport) void this.discardExport(this.activeExport);
    const id = this.activeExport = token();
    this.preparingExport = selection.requestId;
    try {
      this.checkExport(work, id);
      await this.refresh();
      this.checkExport(work, id);
      if (this.error) refuse('UNAVAILABLE', this.error);
      const catalog = this.catalog ?? await this.readCatalog(work), localLibraryId = this.libraryIdOf(live, catalog);
      const localHeads = [...this.heads.values()];
      // A fresh machine just read every library during refresh. Reuse those summaries and any heads already verified here.
      const discovered = this.choices.map(c => c.summary);
      const listed = localLibraryId ? await live.client.libraries() : discovered.map(s => ({ library: s.libraryId, seq: s.seq, updatedAt: s.updatedAt }));
      this.checkExport(work, id);
      const libraryId = selection.libraryId ?? (localHeads.length || listed.some(l => l.library === localLibraryId) ? localLibraryId : listed[0]?.library ?? localLibraryId);
      const selected = listed.find(l => l.library === libraryId);
      if (libraryId !== localLibraryId && !selected) refuse('NOT_FOUND', 'This library is no longer in your account.');
      const heads = !libraryId ? [] : libraryId === localLibraryId ? localHeads : await live.client.heads(libraryId, selected?.seq);
      this.checkExport(work, id);
      const summaries: LibrarySummary[] = [];
      if (localLibraryId) {
        for (const row of listed) {
          const known = row.library === localLibraryId ? localHeads : row.library === libraryId ? heads : undefined;
          summaries.push(await live.client.librarySummary(row, known));
          this.checkExport(work, id);
        }
      } else summaries.push(...discovered);
      const label = libraryLabels(summaries);
      const libraries = summaries.map(s => ({ ...label(s), libraryId: s.libraryId, here: s.libraryId === localLibraryId }));
      live.store.flush();
      const versions: { releaseId: string; title: string; label: string }[] = [];
      const candidates: ExportPlanEntry[] = [], skipped: string[] = [];
      for (const head of heads) {
        const named = [head.tip, ...head.candidates].find(r => r?.revision)?.revision?.title ?? 'A skill';
        if (head.rollback) {
          if (!selection.releaseId) skipped.push(`${named} — Kiln Cloud served an older state than this machine saw.`);
          continue;
        }
        // Withdrawn and competing releases and earlier versions are separate choices, never labelled current.
        const retained = [...(head.tip && !head.current ? [head.tip] : []), ...head.candidates];
        for (const r of retained) if (r.revision) versions.push({ releaseId: r.releaseId, title: r.revision.title, label: head.tip === r ? head.withdrawn ? 'withdrawn' : 'not current' : 'waiting' });
        for (const releaseId of head.history) versions.push({ releaseId, title: named, label: 'earlier' });
        let release = head.current;
        if (selection.releaseId) {
          release = retained.find(r => r.releaseId === selection.releaseId) ?? null;
          if (!release && libraryId && head.history.includes(selection.releaseId)) {
            release = await live.client.published({ library: libraryId, itemKey: head.itemKey, releaseId: selection.releaseId });
            this.checkExport(work, id);
          }
          if (!release) continue;
        }
        const record = release?.revision;
        if (!release || !record || releaseLibraryId(live.accountId, record.library) !== libraryId || this.itemKeyOf(live, record.library, record.item) !== head.itemKey) {
          const reason = !selection.releaseId && head.withdrawn ? 'Withdrawn. You can export a retained version separately.'
            : !selection.releaseId && !head.current && head.candidates.length ? 'No current version. You can export a waiting version separately.'
            : 'This machine could not open and verify it.';
          skipped.push(`${named} — ${reason}`);
          continue;
        }
        candidates.push({ itemId: record.item, title: record.title, bytes: exportBytesBound(release.manifest.size), release });
      }
      if (selection.releaseId && candidates.length !== 1 && !skipped.length) skipped.push('That version is no longer available. Open Export again.');
      const batches: ExportPlanBatch[] = planExportBatches(candidates).map(b => ({ ...b, staged: null, missing: new Set() }));
      // A small library is verified before Save. Larger ones download only the file being saved.
      if (batches.length === 1) {
        const kept: ExportPlanEntry[] = [], staged: string[] = [];
        for (const entry of batches[0].entries) {
          try { staged.push(await this.stageForExport(work, id, entry, kept.length)); kept.push(entry); }
          catch (error) { this.checkExport(work, id); skipped.push(`${entry.title} — ${exportProblem(error)}`); }
        }
        batches.splice(0, 1, ...(kept.length ? [{ ...batches[0], entries: kept, bytes: kept.reduce((n, e) => n + e.bytes, 0), staged }] : []));
      }
      this.checkExport(work, id);
      const digest = hashOf(JSON.stringify([libraryId, batches.map(b => b.entries.map(e => [e.itemId, e.release.releaseId]))]));
      const plan: ExportPlanHeld = { id, localLibraryId, batches, base: null, busy: false, digest };
      const consent = batches.length ? this.consent(work, { kind: 'export', plan }) : null;
      const earlier = this.exportsSaved.get(digest) ?? {};
      this.log('export.planned', { skills: candidates.length, files: batches.length, skipped: skipped.length });
      return {
        token: consent, libraryId, libraries, versions, limits: { skills: EXPORT_LIMITS.skills, bytes: EXPORT_LIMITS.planBytes },
        skills: batches.reduce((n, b) => n + b.entries.length, 0), skipped, bytes: batches.reduce((n, b) => n + b.bytes, 0), verified: batches.length === 1,
        batches: batches.map((b, index): ExportBatchView => ({ index, skills: b.entries.length, bytes: b.bytes, first: b.entries[0].title, last: b.entries.at(-1)!.title, titles: b.entries.map(e => e.title), saved: earlier[index] ?? null })),
      };
    } catch (error) {
      if (this.activeExport === id) { this.activeExport = null; await this.discardExport(id); }
      throw error;
    } finally {
      if (this.preparingExport === selection.requestId) this.preparingExport = undefined;
    }
  }
  /** A single Save still works for small libraries. A cancelled dialog leaves the preview usable. */
  async exportTo(id: string) {
    const held = this.take(id, 'export', true);
    if (held.plan.batches.length !== 1) refuse('EXPORT_IN_FILES', `This export has ${held.plan.batches.length} files. Save them one by one.`);
    const result = await this.exportBatch({ token: id, batch: 0, together: false, allowMissing: false, confirm: true });
    if (!result.saved) {
      if (result.missing.length) refuse('EXPORT_INCOMPLETE', `Nothing was saved. ${result.missing.map(m => m.title).join(', ')} could not be verified. Try again.`);
      return { saved: false };
    }
    await this.cancelExport(id);
    return { saved: true, file: result.file, exported: result.exported, skipped: (result.skipped ?? []).length };
  }
  /** Save one file of the plan. An omission requires a failed attempt, disclosure and a separate choice.
   * A changed set of failures needs a fresh choice. Never count an incomplete file as finished. */
  async exportBatch(input: z.infer<typeof args.exportBatch>): Promise<ExportBatchResult> {
    const held = this.take(input.token, 'export', true), { plan } = held, work = this.begin(this.require());
    const index = input.batch, batch = plan.batches[index] ?? refuse('INVALID_INPUT', 'Choose one of the files shown.');
    if (plan.busy) refuse('BUSY', 'A file of this export is being saved. Wait for it to finish.');
    plan.busy = true;
    if (input.startTogether) plan.base = null;
    try {
      await this.exportScope(input.token, work, plan);
      const missing: ExportBatchResult['missing'] = [], staged: string[] = batch.staged ?? [];
      if (!batch.staged) for (const [position, entry] of batch.entries.entries()) {
        try { staged.push(await this.stageForExport(work, plan.id, entry, batch.from + position)); }
        catch (error) { this.checkExport(work, plan.id); missing.push({ itemId: entry.itemId, title: entry.title, reason: exportProblem(error) }); }
        // Slow transfers are activity. A whole batch may take longer than the idle timeout.
        held.expiresAt = this.now() + TOKEN_TTL_MS;
      }
      const accepted = input.allowMissing && missing.every(m => batch.missing.has(m.itemId));
      batch.missing = new Set(missing.map(m => m.itemId));
      if ((missing.length && !accepted) || !staged.length) return { saved: false, batch: index, missing };
      await this.exportScope(input.token, work, plan);
      const destination = await this.exportDestination(plan, index, input.together);
      this.checkExport(work, plan.id);
      if (!destination) return { saved: false, batch: index, missing, cancelled: true };
      await this.exportScope(input.token, work, plan);
      this.checkExport(work, plan.id);
      const result = await this.deps.rpc('cloudLocal.export', { destination, exportId: plan.id, stageIds: staged, confirm: true }) as ReturnType<CloudLocal['export']>;
      this.checkExport(work, plan.id);
      const file = path.basename(destination);
      if (!missing.length && result.exported === batch.entries.length && !result.skipped.length) {
        const earlier = this.exportsSaved.get(plan.digest) ?? {};
        earlier[index] = file;
        this.exportsSaved.delete(plan.digest); this.exportsSaved.set(plan.digest, earlier);
        while (this.exportsSaved.size > 20) this.exportsSaved.delete(this.exportsSaved.keys().next().value!);
      }
      this.log('export.saved', { file: index + 1, files: plan.batches.length, skills: result.exported, missing: missing.length });
      return { saved: true, batch: index, file, exported: result.exported, skipped: [], missing, bytes: result.bytes };
    } catch (error) {
      plan.base = null;
      if (error instanceof SyncError) throw error;
      const code = codeOf(error);
      if (code === 'FILE_EXISTS') refuse('FILE_EXISTS', 'That name is already taken. Choose another name or folder. No file was replaced.');
      if (code === 'STAGE_NOT_FOUND') refuse('STAGE_NOT_FOUND', 'The verified export is no longer in memory. Save again to download it.');
      if (code === 'SYMLINK_REJECTED') refuse('SYMLINK_REJECTED', 'Choose a folder and file without symbolic links.');
      return refuse('EXPORT_WRITE_FAILED', 'Couldn’t save and verify this file. Check free space and folder permissions, then try a new name.');
    } finally {
      batch.staged = null;
      await this.discardExport(plan.id);
      plan.busy = false;
    }
  }
  private async exportScope(id: string, work: Work, plan: ExportPlanHeld) {
    this.checkExport(work, plan.id);
    const catalog = await this.readCatalog(work);
    this.checkExport(work, plan.id);
    if (this.libraryIdOf(work.live, catalog) !== plan.localLibraryId) {
      void this.cancelExport(id);
      refuse('PREVIEW_STALE', 'This library changed since the preview. Open Export again.');
    }
    this.take(id, 'export', true).expiresAt = this.now() + TOKEN_TTL_MS;
  }
  private async stageForExport(work: Work, id: string, entry: ExportPlanEntry, order: number) {
    this.checkExport(work, id);
    const downloaded = await work.live.client.download(entry.release);
    this.checkExport(work, id);
    const bundle = expectBundle(openBundle(downloaded.ciphertext, downloaded.contentKey, downloaded.context), downloaded.revision);
    if (downloaded.release.releaseId !== entry.release.releaseId || bundle.item !== entry.itemId || bundle.revision !== entry.release.revision?.revision || bundle.library !== entry.release.revision.library) refuse('BUNDLE_MISMATCH', 'The downloaded version differs from the plan.');
    const staged = await this.deps.rpc('cloudLocal.stage', { bundle, releaseId: entry.release.releaseId, export: { id, order } }) as { stageId: string };
    this.checkExport(work, id);
    if (staged.stageId !== bundleDigest(bundle)) refuse('BUNDLE_TAMPERED', 'The staged copy differs from the verified one.');
    return staged.stageId;
  }
  /** Where one file goes: the Save dialog, or (`together`) beside the first file saved that way, numbered. Never from the window. */
  private async exportDestination(plan: ExportPlanHeld, index: number, together: boolean) {
    const count = plan.batches.length, date = new Date(this.now()).toISOString().slice(0, 10);
    if (!together || count === 1) return await this.deps.saveExport?.({ fileName: exportFileName(date, index, count) }) ?? null;
    plan.base ??= await this.deps.saveExport?.({ fileName: exportFileName(date, 0, 1) }) ?? null;
    if (!plan.base) return null;
    const { dir, name, ext } = path.parse(plan.base);
    return path.join(dir, `${name}-${exportFileNumber(index, count)}${ext || '.json'}`);
  }
  /** Gives a library without an identity the account library's, so it joins it. Never changes an identity a library has. */
  async adopt(handle: string) {
    const live = this.require(), work = this.begin(live), catalog = await this.readCatalog(work);
    this.check(work);
    if (catalog.library) refuse('LIBRARY_MISMATCH', 'This library already belongs to a Kiln Cloud library; it keeps it.');
    const choice = this.choices.find(c => c.handle === handle && c.summary.library) ?? refuse('NOT_FOUND', 'This library choice is no longer available. Check again.');
    const check = () => {
      this.check(work);
      if (!this.choices.includes(choice) || choice.local !== work.library || choice.expiresAt <= this.now()
        || ['unknown', 'closed'].includes(this.access())) throw new Stopped();
    };
    check();
    const listed = await live.client.libraries();
    check();
    const row = listed.find(l => l.library === choice.summary.libraryId);
    if (!row || row.seq !== choice.summary.seq) throw new Stopped();
    const current = await live.client.librarySummary(row);
    check();
    if (!current.library || !sameSummary(current, choice.summary) || releaseLibraryId(live.accountId, current.library) !== row.library) throw new Stopped();
    // Only the main process knows which identity the handle names. The worker also checks the library it has open.
    this.choices = [];
    await this.deps.rpc('cloudLocal.identity', { adopt: current.library, expectedLibrary: work.library, confirm: true });
    this.check(work);
    this.log('library.adopted');
    await this.refresh();
    this.check(work);
    return this.view();
  }
}

/** Worker errors can contain private paths. Return only actionable categories to the window. */
function exportProblem(error: unknown) {
  switch (codeOf(error)) {
    case 'NO_KEY': return 'This machine cannot open this version yet.';
    case 'NOT_FOUND': return 'That version is no longer available.';
    case 'UNAVAILABLE': case 'UNAUTHENTICATED': return 'Could not download this version. Check the connection and try again.';
    default: return 'Could not download and verify this version.';
  }
}

function invariantQueue(library: LibraryStore) {
  if (library.queue.length >= QUEUE_MAX) refuse('LIMIT_REACHED', 'Too many publications are waiting. Let them finish or drop some first.');
}
/** Turns an opt-in off: with it go the publications it queued that haven't gone out. Ones the person confirmed stay. */
function unfollow(library: LibraryStore, itemId: string) {
  delete library.follow[itemId];
  library.queue = library.queue.filter(e => !(e.itemId === itemId && e.origin === 'follow'));
}
/** Why Sync here installed nothing more once the session, account or library changed. */
const NOT_INSTALLED = 'Kiln Cloud or the library changed meanwhile: not installed.';

/** Why Sync here leaves a copy that already holds exactly the current revision's files. */
export const SAME_FILES = 'Already holds exactly these files: only the title or description changed, so nothing is written.';
/** One skill and place Sync here leaves as it is, and why; `choices`: targets the person may choose to resolve it. */
export type SyncSkipped = { itemId: string; title: string; location: SyncLocation | null; targetId: string | null; label: string | null; place: string | null; reason: string; choices: string[] };

/** Personal targets as the renderer sees them: a label that tells apart targets of the same kind, no mapping. */
function targetViews(targets: Catalog['targets']): SyncTarget[] {
  return targets.map(t => {
    const others = targets.filter(o => o.location === t.location && o.targetId !== t.targetId), kind = t.location === 'custom' ? t.name : skillLocationLabel[t.location];
    const detail = t.location === 'custom' ? (others.some(o => o.name === t.name) ? t.place : '')
      : others.every(o => o.profile !== t.profile) ? t.profile : others.every(o => o.name !== t.name) ? t.name : t.place;
    return { targetId: t.targetId, location: t.location as SyncLocation, label: others.length && detail ? `${kind} · ${detail}` : kind, name: t.name, profile: t.profile, place: t.place, shared: others.length > 0 };
  });
}
/** Where one skill is wanted on this machine now (sync-places.ts): its explicit targets and locations, or where Kiln installed it. */
function placesOf(catalog: Catalog, store: LibraryStore, itemId: string, skill: CatalogSkill | null): Place[] {
  const choice: PlaceChoice | null = store.places[itemId] === undefined && store.wanted[itemId] === undefined ? null : { bindings: store.places[itemId] ?? [], locations: store.wanted[itemId] ?? [] };
  return resolvePlaces(choice, (skill?.copies ?? []).filter(c => c.receiptId).map(c => ({ targetId: c.targetId, location: c.location })), catalog.targets);
}
