/**
 * Kiln Cloud remote requests on the desktop (docs/KILN_CLOUD_REQUESTS.md), in the Electron main process: the person sees how their
 * machines differ and asks another of them, through Kiln Cloud only, to report its inventory again or to install exact published
 * revisions into personal locations it chose. The other machine does so only with its own permission and its own confirmation.
 *
 * Built on `RequestClient` (requests.ts: signed grants, sealed requests, leases, claims, signed results, the ledger) and the
 * worker's `cloudLocal.remote*` operations (domain/cloud-operations.ts: plan, review, apply under the gate, read back).
 *
 * As the machine that is asked (the target):
 * - Off by default. "Allow remote requests on this machine" and each permission (a grant to one verified machine, for refreshes,
 *   installs into chosen personal locations, or both, for a chosen time) are made here, each with a native confirmation. Turning
 *   it off is saved before anything else, works offline and holds after a restart; revoking works offline too.
 * - Every request is checked again here (fresh release head, mapping, approval), planned by the worker and shown in full: sender
 *   and fingerprint, skill, revision, destination, every file with script and invocation changes. A revision not approved here is
 *   sent to the normal manual review instead; nothing is ever approved, imported or installed on its own.
 * - Confirming opens a native prompt. Only then: everything is checked again (session, switch, connection, build, permission,
 *   mapping, release, approval, expiry), the evidence is saved, the claim is made online, one ticket for exactly this operation is
 *   issued, the worker applies under its lock, and the ticket is revoked. The answer reports success only for a verified receipt of
 *   exactly the requested revision; anything else is a failure with a reason.
 * - Remote writes need the gate (domain/cloud-gate.ts), which only this module opens: while remote requests are on, connected and
 *   receiving, with an install permission in force, on a build `writeTrust` accepts. It closes at once on every change that could
 *   matter (off, offline, sign-out, account, library or epoch change, worker restart, revocation, pause, lapse, suspend, quit).
 * - After a restart or a lost answer, `reconcile`: kept answers go again unchanged; a claim without one is answered from the
 *   evidence and the worker's own record (never applied again, never trusted from cache alone).
 *
 * As the machine that asks (the sender): a preview from fresh verified heads and the target's last shared inventory and facts, per
 * skill and location, with reasons for every skip; sending exactly what was previewed and is still the same; live progress per
 * request; cancelling; verified results; retrying only from a fresh preview.
 *
 * The renderer gets display data and consent tokens only: never keys, the ledger, receipts, paths or tickets.
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { canonical, sha256Hex, type CanonicalValue } from '../protocol/cloud';
import { releaseItemKey, releaseLibraryId } from '../protocol/releases';
import { itemScope, locationScope, REQUEST_LIMITS, REQUEST_LOCATIONS, type RequestAction, type RequestLocation } from '../protocol/requests';
import { reviewFiles, renderedDigest } from '../domain/portable';
import type { CloudLocal } from '../domain/cloud-local';
import type { OperationProposal, OperationResult } from '../domain/cloud-operations';
import type { GateTicket, RemoteWriteController } from '../domain/cloud-gate';
import { asRequestError, confirmationFor, installMatchesHead, RequestClient, RequestLedger, type ClaimedRequest, type IncomingRequest, type InstallPayload, type IssuedGrant, type ReceivedGrant, type ReceiverState, type RefusedRequest, type RequestClientOptions, type ResultReason, type SenderView, type TargetOutcome } from './requests';
import type { CloudOrigins } from './origins.mjs';
import { expectBundle, openBundle } from './bundles';
import { MapHeadMemory, ReleaseClient, releaseHttp, servedHeadSchema, type ReleaseHttp, type HeadMark, type VerifiedHead } from './releases';
import { statusAnswer, type LibraryAccess } from './lifecycle';
import { fingerprintOf, samePin, type Pin } from './trust';
import { cloudErrorCode } from './transport';
import { connectionKey, type SecretBox } from './vault';
import { RemoteStore, remoteStoreFile, type GrantMapping, type OpEvidence } from './remote-store';
import { planInstalls, sameOffer, type FactSource, type PlanCell, type PlanRow } from './remote-inventory';
import type { MachineAccess } from './machine-access';
import type { InventoryPayload } from './schemas';
import type { RemoteAccess } from './service';
import type { CloudState } from './view';

type Catalog = ReturnType<CloudLocal['catalog']>;
export class RemoteError extends Error { constructor(readonly code: string, message: string) { super(message); this.name = 'RemoteError'; } }
function refuse(code: string, message: string): never { throw new RemoteError(code, message); }

/** A row of the receiving machine's own Cloud sync view (sync.ts `SyncRow`), as far as its facts need it. */
export type SyncFactRow = {
  itemId: string; wanted: string[]; included: boolean;
  places: { location: string; targetId: string | null; problem: string | null }[];
  local: { deleted: boolean; approved: string | null } | null;
  copies: { location: string; state: string; linked: boolean; receiptId: string | null }[];
  missing: { location: string }[];
};
/** The final, native confirmation (apps/desktop/remote-dialogs.ts). True only when the person chose the confirm button. */
export type RemotePrompt = { kind: 'enable' | 'grant' | 'install' | 'refresh'; title: string; message: string; detail: string; button: string; warning?: boolean };

export type RemoteDeps = {
  cloud: {
    state(): CloudState;
    remoteAccess(): RemoteAccess | null;
    libraryAccess(): LibraryAccess | null;
    machineInventory(deviceId: string): { generation: number; inventory: InventoryPayload; stale: boolean } | null;
    remoteSharingEpoch(): number;
    /** What another machine may do to this one. One without access can't read what this one shares. */
    accessOf(deviceId: string): MachineAccess;
    shareNow(request?: { valid(): boolean; authorize(): Promise<void> }): Promise<number | null>;
    ownerSession(): CloudOrigins & { accountId: string; deviceId: string; session: number; token(): Promise<string | null> } | null;
    localChanged(): void;
    refresh(): Promise<unknown>;
  };
  /** The backend worker (`cloudLocal.*`, `items.revision`). */
  rpc: (method: string, args: unknown) => Promise<unknown>;
  /** The receiving machine's Cloud sync rows (wanted locations, removed copies, approvals), or null while it has none. */
  syncRows: () => SyncFactRow[] | null;
  /** `<private root>/cloud`. */
  folder: string;
  box: SecretBox;
  /** The one gate the worker reads (main.ts). */
  gate: RemoteWriteController;
  /** Whether this build may make or accept remote writes (apps/desktop/release-trust.ts `remoteWriteTrust`); fails closed. */
  writeTrust: () => Promise<{ allowed: boolean; reason: string }>;
  confirm: (prompt: RemotePrompt) => Promise<boolean>;
  onChange?: () => void;
  log?: (event: string, fields?: Record<string, unknown>) => void;
  now?: () => number;
  /** Local test transport for release parts. The signed manifest, decryption and bundle checks always run. */
  http?: (site: string, token: () => Promise<string | null>) => ReleaseHttp;
  /** Tests: lease renewal. */
  renewMs?: number;
  /** Initial recovery retry delay, shortened in tests. */
  retryMs?: number;
};

// ---------------------------------------------------------------------------------------------------------------------------
// What the renderer sees

const targetLabel = (t: Catalog['targets'][number]) => `${locationName(t.location)} · ${t.name} (${t.profile}) · ${t.targetId.slice(0, 8)}`;
const LOCATION_NAMES: Record<RequestLocation, string> = { agents: 'Agents', claude: 'Claude Code', codex: 'Codex', copilot: 'GitHub Copilot' };
export const locationName = (location: string) => LOCATION_NAMES[location as RequestLocation] ?? location;

export type ReviewFile = {
  path: string; size: number; change: 'added' | 'changed' | 'same' | 'removed'; script: boolean; native: boolean; text: boolean;
  /** Text before and after, when both are text and small enough to show; otherwise only the facts above. */
  before?: string; after?: string; truncated?: boolean;
};
export type IncomingView = {
  op: string; action: RequestAction; from: { deviceId: string; name: string; keyId: string };
  phase: 'checking' | 'review' | 'paused' | 'ready' | 'confirming' | 'applying';
  note: string | null; expiresAt: number;
  install: null | {
    itemId: string; title: string; revision: string; releaseId: string; location: RequestLocation; locationName: string;
    folder: string | null; operation: 'create' | 'replace' | null; replaces: string | null; intent: string | null;
    files: ReviewFile[]; totalBytes: number; scripts: number; natives: number;
    invocation: { before: { claude: boolean; codex: boolean } | null; after: { claude: boolean; codex: boolean } } | null;
  };
};
export type RecentView = { op: string; action: RequestAction; from: string; title: string | null; location: RequestLocation | null; outcome: string; reason: string | null; at: number };
export type GrantView = { grantId: string; deviceId: string; name: string; keyId: string; actions: RequestAction[]; locations: { location: RequestLocation; name: string }[] | null; expiresAt: number; confirmed: boolean };
export type HeldGrantView = { deviceId: string; actions: RequestAction[]; locations: RequestLocation[] | null; restricted: boolean; expiresAt: number; online: boolean };
export type BatchEntryView = {
  op: string | null; key: string; title: string; location: RequestLocation | null; action: RequestAction;
  status: SenderView['status'] | 'sending' | 'skipped-here';
  reason: string | null;
  detail: string | null;
  result?: { completedAt: number; keyId: string; revision: string | null; rendered: string | null; receiptDigest: string | null; generation: number | null };
  cancellable: boolean; retryable: boolean;
};
export type BatchView = { id: string; deviceId: string; name: string; startedAt: number; entries: BatchEntryView[]; done: boolean };
export type RemoteView = {
  status: 'off' | 'unavailable' | 'waiting' | 'ready';
  reason: string;
  /** "Allow remote requests on this machine". */
  enabled: boolean; online: boolean;
  receiver: { state: ReceiverState['state']; reason: string | null };
  /** This build may make and accept remote installs (signed release, verified update chain). */
  writes: { allowed: boolean; reason: string } | null;
  gateOpen: boolean;
  /** Permissions this machine gave. */
  issued: GrantView[];
  /** Permissions other machines gave this one. */
  held: HeldGrantView[];
  incoming: IncomingView[];
  recent: RecentView[];
  batches: BatchView[];
  targets: { targetId: string; location: RequestLocation; name: string }[];
  notice: string;
};
export type PreviewView = {
  token: string; deviceId: string; name: string; expiresAt: number;
  online: boolean;
  grant: { actions: RequestAction[]; expiresAt: number } | null;
  inventory: { generation: number; reportedAt: number; stale: boolean; facts: boolean; complete: boolean } | null;
  writes: { allowed: boolean; reason: string };
  rows: { itemId: string; title: string; name: string; published: PlanRow['published']; release: PlanRow['release']; newerHere: boolean; review: boolean; cells: Omit<PlanCell, 'offer'>[] }[];
  eligible: number;
};

// ---------------------------------------------------------------------------------------------------------------------------
// Internal state

type Card = {
  op: string; request: IncomingRequest; phase: IncomingView['phase']; note: string | null;
  attempt: number; worker: string | null; intent: string | null; epoch: number;
  destination?: string; proposal: OperationProposal | null; files: ReviewFile[]; title: string | null;
  busy: Promise<void>;
};
type BatchEntry = { op: string | null; key: string; itemId: string | null; title: string; location: RequestLocation | null; action: RequestAction; local: { status: 'sending' | 'skipped-here'; reason: string } | null };
type Batch = { id: string; deviceId: string; startedAt: number; entries: BatchEntry[] };
type Consent = { token: string; live: string; grantId: string | null; lease: string | null; deviceId: string; offers: Map<string, NonNullable<PlanCell['offer']>>; titles: Map<string, string>; expiresAt: number };
type Live = {
  key: string; account: string; access: RemoteAccess; store: RemoteStore;
  epoch: number | null; client: RequestClient | null; releases: ReleaseClient | null; heads: MapHeadMemory; headsDirty: boolean;
  /** The session's library epoch watch and the current client's watches and retry timer. */
  stops: (() => void)[]; clientStops: (() => void)[]; stopReceiving: (() => void) | null;
  online: boolean; activeGrants: Set<string>; receiver: ReceiverState; held: ReceivedGrant[]; outbox: Map<string, SenderView>;
  incoming: Map<string, Card>; inbox: IncomingRequest[]; refused: Set<string>;
  /** Requests being claimed or applied here now: reconciling leaves them alone. */
  active: Set<string>;
  recover?: () => void;
};

const PREVIEW_TTL_MS = 10 * 60_000, RECENT_MAX = 30, BATCH_MAX = 10, TEXT_MAX = 64 * 1024, TEXT_TOTAL = 512 * 1024;
const LIFETIMES = { '1h': 60 * 60_000, '1d': 24 * 60 * 60_000, '7d': 7 * 24 * 60 * 60_000, '30d': 30 * 24 * 60 * 60_000 } as const;
const token = () => randomBytes(16).toString('hex');
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const hex32 = z.string().regex(/^[a-f0-9]{32}$/), hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const location = z.enum(REQUEST_LOCATIONS);
/** Arguments, parsed strictly: the renderer names machines, permissions, requests, skills, locations and tokens; nothing else. */
const args = {
  none: z.strictObject({}),
  enabled: z.strictObject({ enabled: z.boolean() }),
  grant: z.strictObject({
    deviceId: z.string().regex(/^[a-z0-9]{10,64}$/), refresh: z.boolean(), install: z.boolean(),
    locations: z.array(z.strictObject({ location, targetId: z.string().min(1).max(100) })).max(REQUEST_LOCATIONS.length),
    lifetime: z.enum(['1h', '1d', '7d', '30d']),
  }),
  grantId: z.strictObject({ grantId: hex32 }),
  op: z.strictObject({ op: hex32 }),
  confirm: z.strictObject({ op: hex32, intent: hex64.nullable() }),
  device: z.strictObject({ deviceId: z.string().regex(/^[a-z0-9]{10,64}$/) }),
  preview: z.strictObject({ deviceId: z.string().regex(/^[a-z0-9]{10,64}$/), itemIds: z.array(uuid).max(5000).optional(), retryBatch: hex32.optional() }),
  send: z.strictObject({ token: hex32, keys: z.array(z.string().regex(/^[0-9a-f-]{36}:(agents|claude|codex|copilot)$/)).min(1).max(500), confirm: z.literal(true) }),
  batch: z.strictObject({ batch: hex32 }),
};

/** Worker codes (cloud-operations.ts) as the reasons a sender is told. */
const REASONS: Record<string, ResultReason> = {
  REMOTE_WRITES_OFF: 'disabled', AUTHORIZATION_REVOKED: 'not-allowed', CANCELLED: 'declined',
  INTENT_MISMATCH: 'changed', PLAN_TAMPERED: 'changed', STATE_CHANGED: 'changed', TARGET_DRIFTED: 'changed', ALREADY_INSTALLED: 'changed', REMOVED_HERE: 'changed', PLAN_ALREADY_USED: 'changed',
  OPERATION_EXPIRED: 'expired', PLAN_EXPIRED: 'expired', INTERRUPTED: 'interrupted', OPERATION_NOT_FOUND: 'interrupted',
  TARGET_UNMANAGED: 'unmanaged', SYMLINK_REJECTED: 'unmanaged', LINKED: 'unmanaged', TARGET_BLOCKED: 'unmanaged',
  APPROVAL_REQUIRED: 'unverified', APPROVAL_CHANGED: 'unverified', RENDERED_MISMATCH: 'unverified', ITEM_NOT_FOUND: 'unverified', REVISION_NOT_FOUND: 'unverified', ITEM_DELETED: 'unverified',
  LIBRARY_MISMATCH: 'unmapped', TARGET_CHANGED: 'unmapped', TARGET_NOT_PERSONAL: 'unmapped', TARGET_NOT_ENROLLED: 'unmapped',
  GIT_CONFLICT: 'incompatible', NOT_A_SKILL: 'incompatible', TARGET_TOO_LARGE: 'incompatible',
};
const reasonOf = (code: string | null): ResultReason => (code && REASONS[code]) || 'error';
/** Codes that mean "review this revision here first": the normal manual review, then a fresh proposal. */
const REVIEW = new Set(['APPROVAL_REQUIRED', 'APPROVAL_CHANGED', 'ITEM_NOT_FOUND', 'REVISION_NOT_FOUND']);
const isProposal = (value: unknown): value is OperationProposal => Boolean(value) && (value as { state?: unknown }).state === 'awaiting-confirmation' && typeof (value as { intent?: unknown }).intent === 'string';
const short = (hash: string | null | undefined) => hash ? hash.slice(0, 10) : '';

export class CloudRemote {
  private live: Live | null = null;
  /** Kept per account and machine across reconnections; dropped with the account. */
  private memory: { account: string; recent: RecentView[]; batches: Batch[] } | null = null;
  private dismissed = new Set<string>();
  private consents = new Map<string, Consent>();
  private trust: { allowed: boolean; reason: string } | null = null;
  private gateRound = 0;
  private round = 0;
  private permissionRound = 0;
  private promptActive = false;
  private grantRefresh = 0;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private suspended = false;
  private workerDown = false;
  private choicesPending = 0;
  /** A library is being attached: the gate stays closed until it is. */
  private switching = false;
  private closed = false;
  private notice = '';
  private catalogCache: { at: number; value: Catalog } | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;

  constructor(private deps: RemoteDeps) { this.now = deps.now ?? Date.now; }

  private log(event: string, fields?: Record<string, unknown>) { this.deps.log?.(`remote.${event}`, fields); }
  private changed() { this.deps.onChange?.(); }
  /** Each confirmation belongs to one uninterrupted session. Never queue a second native dialog behind the first. */
  private async ask(prompt: RemotePrompt) {
    if (this.promptActive) return refuse('BUSY', 'Finish the open confirmation first.');
    this.promptActive = true;
    try { return await this.deps.confirm(prompt); } finally { this.promptActive = false; }
  }
  private current(live: Live, client: RequestClient | null, round: number) {
    const access = this.deps.cloud.remoteAccess();
    return access?.transport === live.access.transport && access.device.deviceId === live.access.device.deviceId
      && access.device.accountId === live.access.device.accountId && access.device.keyId === live.access.device.keyId
      && !this.workerDown && this.live === live && live.client === client && round === this.round && !this.closed && !this.switching && !this.suspended
      && live.access.alive() && live.access.online() && access.session === live.access.session;
  }
  private interrupt(reason: string) {
    this.round++;
    this.permissionRound++;
    this.consents.clear();
    this.catalogCache = null;
    this.closeGate(reason);
  }
  private stopWork(reason: string) {
    this.interrupt(reason);
    const live = this.live;
    if (!live) return;
    this.stopReceiving(live);
    for (const card of live.incoming.values()) if (card.worker && card.phase !== 'applying') this.cancelProposal(card.worker);
    live.incoming.clear(); live.inbox = [];
    this.changed();
  }
  private cancelProposal(operationId: string) {
    void this.deps.rpc('cloudLocal.remoteCancel', { operationId }).catch(() => {});
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Routing: `cloudRemote.*`, from the main window only (main.ts)

  async call(method: string, input: unknown): Promise<unknown> {
    switch (method) {
      case 'cloudRemote.view': {
        args.none.parse(input ?? {});
        const live = this.ensure(), round = this.round;
        if (!live || !live.access.online() || this.workerDown || this.switching || this.suspended) return this.view();
        await this.checkTrust();
        if (this.current(live, live.client, round)) await this.catalog().catch(() => null);
        return this.view();
      }
      case 'cloudRemote.setEnabled': return this.setEnabled(args.enabled.parse(input).enabled);
      case 'cloudRemote.grant': return this.grant(args.grant.parse(input));
      case 'cloudRemote.revoke': return this.revoke(args.grantId.parse(input).grantId);
      case 'cloudRemote.confirm': { const a = args.confirm.parse(input); return this.confirm(a.op, a.intent); }
      case 'cloudRemote.decline': return this.decline(args.op.parse(input).op);
      case 'cloudRemote.continue': return this.continue(args.op.parse(input).op);
      case 'cloudRemote.preview': return this.preview(args.preview.parse(input));
      case 'cloudRemote.send': return this.send(args.send.parse(input));
      case 'cloudRemote.refreshRequest': return this.requestRefresh(args.device.parse(input).deviceId);
      case 'cloudRemote.cancel': return this.cancel(args.op.parse(input).op);
      case 'cloudRemote.cancelBatch': return this.cancelBatch(args.batch.parse(input).batch);
      case 'cloudRemote.dismissBatch': return this.dismissBatch(args.batch.parse(input).batch);
      default: return refuse('UNKNOWN_METHOD', 'Unknown remote request action.');
    }
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Lifecycle hooks (main.ts)

  /** Kiln Cloud changed (connection, session, machines, inventories): follow it, and close the gate when it no longer holds. */
  cloudChanged() {
    if (this.closed) return;
    const live = this.ensure();
    if (live) {
      // CloudService combines socket and authentication state. A second socket listener would race it on reconnect.
      const wasOnline = live.online;
      live.online = live.access.online();
      if (wasOnline && !live.online) this.stopWork('session');
      if (!live.releases && live.client && live.epoch && this.deps.cloud.libraryAccess()) {
        this.stopClient(live, 'keys');
        this.startClient(live, live.epoch);
      } else if (!wasOnline && live.online) {
        this.startReceiving(live);
        live.recover?.();
      }
      this.evaluate('cloud');
    }
    this.changed();
  }
  /** A library is about to be attached: remote writes stop until `libraryChanged`. */
  libraryChanging() { this.switching = true; this.stopWork('library'); }
  libraryChanged() {
    this.switching = false;
    this.stopWork('library');
    if (this.live) { this.startReceiving(this.live); this.live.recover?.(); }
  }
  workerStopped() { this.workerDown = true; this.stopWork('worker'); }
  /** A local choice can invalidate a ticket already queued behind another worker operation. */
  choicesChanging() {
    this.choicesPending++;
    this.permissionRound++;
    this.consents.clear();
    this.catalogCache = null;
    this.closeGate('choices');
  }
  choicesChanged() {
    this.choicesPending--;
    this.catalogCache = null;
    this.evaluate('choices');
    this.changed();
  }
  workerRestarted() {
    this.workerDown = false;
    this.stopWork('worker');
    if (this.live) { this.startReceiving(this.live); this.live.recover?.(); }
  }
  suspend() { this.suspended = true; this.stopWork('suspend'); }
  resume() { this.suspended = false; if (this.live) { this.startReceiving(this.live); this.live.recover?.(); } this.changed(); }
  /** Quitting: the gate closes first, then everything stops. */
  close() {
    this.closed = true;
    this.interrupt('quit');
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.live) this.teardown(this.live, 'quit');
  }

  /**
   * For the inventory this machine shares (service.ts `requestFacts`): where the person wants each skill, while remote installs
   * are allowed here. Null otherwise.
   */
  inventoryFacts(): FactSource[] | null {
    const live = this.live;
    if (!live || !this.wantGate(live) || !this.deps.gate.epoch || !this.trust?.allowed) return null;
    const rows = this.deps.syncRows();
    if (!rows) return null;
    const loc = (l: string) => (REQUEST_LOCATIONS as readonly string[]).includes(l) ? [l as RequestLocation] : [];
    const allowed = this.installGrants(live).map(g => live.store.mapping(g.grant.grantId));
    return rows.filter(r => r.included && r.local && !r.local.deleted).map(r => ({
      item: r.itemId, wanted: r.places.filter(p => !p.problem && p.targetId && allowed.some(m => m?.targets[p.location as RequestLocation] === p.targetId)).flatMap(p => loc(p.location)), removed: r.missing.flatMap(m => loc(m.location)),
      owned: r.copies.filter(c => c.receiptId && !c.linked && (c.state === 'installed' || c.state === 'outdated')).flatMap(c => loc(c.location)),
      revision: r.local!.approved,
    }));
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Session

  private ensure(): Live | null {
    if (this.closed) return null;
    const access = this.deps.cloud.remoteAccess();
    if (!access) {
      const previous = this.live;
      if (previous) {
        this.teardown(previous, 'session');
        if (this.deps.cloud.state().status === 'signedOut') {
          try { previous.store.forget(); } catch { this.log('store.forgetFailed'); }
        }
      }
      return null;
    }
    const d = access.device, account = `${connectionKey(access)}/${d.accountId}/${d.deviceId}`, key = `${account}/${access.session}`;
    if (this.live?.key === key && this.live.access.transport === access.transport) return this.live;
    if (this.live) this.teardown(this.live, 'session');
    if (this.memory?.account !== account) { this.memory = { account, recent: [], batches: [] }; this.consents.clear(); }
    const store = new RemoteStore(remoteStoreFile(this.deps.folder, access, d.accountId, d.deviceId), this.deps.box, { accountId: d.accountId, deviceId: d.deviceId }, this.now);
    this.notice = store.loaded.kind === 'reset' ? store.loaded.reason : '';
    const live: Live = {
      key, account, access, store, epoch: null, client: null, releases: null, heads: MapHeadMemory.from(store.heads()), headsDirty: false,
      stops: [], clientStops: [], online: access.online(), activeGrants: new Set(), stopReceiving: null, receiver: { state: store.enabled ? 'offline' : 'disabled' }, held: [], outbox: new Map(),
      incoming: new Map(), inbox: [], refused: new Set(), active: new Set(),
    };
    this.live = live;
    if (store.problem) { this.log('unavailable'); return live; }
    // The library epoch decides which ledger counts: a fresh library starts an empty one.
    live.stops.push(access.transport.watch('recovery:status', {}, value => this.onStatus(live, value), () => {
      if (this.live === live) this.stopClient(live, 'session');
    }));
    return live;
  }
  private onStatus(live: Live, value: unknown) {
    if (this.live !== live) return;
    const parsed = statusAnswer.safeParse(value);
    if (!parsed.success) { this.stopClient(live, 'session'); return; }
    const epoch = parsed.data.libraryFrom;
    if (live.epoch === epoch && live.client) return;
    if (live.client) this.stopClient(live, 'epoch');
    if (live.store.libraryEpoch !== null && live.store.libraryEpoch !== epoch) {
      live.store.setEnabled(false);
      live.store.saveLedger(epoch, RequestLedger.empty({ accountId: live.access.device.accountId, deviceId: live.access.device.deviceId }).toJSON());
      this.memory = { account: live.account, recent: [], batches: [] };
    }
    live.epoch = epoch;
    this.startClient(live, epoch);
    this.changed();
  }
  private startClient(live: Live, epoch: number) {
    const { access, store } = live, owner = { accountId: access.device.accountId, deviceId: access.device.deviceId };
    const ledger = RequestLedger.from(store.ledgerFor(epoch), owner);
    if (this.memory) this.memory.recent = store.history().slice(0, RECENT_MAX).map(e => ({
      op: e.op, action: e.action, from: e.sender, title: e.revision ? `Revision ${short(e.revision)}` : null, location: e.location, outcome: e.outcome!, reason: e.reason ?? null, at: e.at,
    }));
    // The switch here is the person's: the ledger only mirrors it.
    ledger.disabled = !store.enabled;
    const options: RequestClientOptions = {
      transport: access.transport, device: () => access.device, libraryEpoch: () => live.epoch ?? epoch, pins: access.pins, ledger,
      now: this.now, alive: () => this.live === live && live.client === client && access.alive(),
      retry: () => recovery.retry(),
      persist: async data => { if (this.live === live && live.client === client && live.epoch === epoch) store.saveLedger(epoch, data); },
      ...(this.deps.renewMs ? { renewMs: this.deps.renewMs } : {}),
    };
    const client: RequestClient = live.client = new RequestClient(options);
    const recovery = this.recovery(live, client);
    live.recover = recovery.run;
    const library = this.deps.cloud.libraryAccess(), site = access.httpUrl;
    const token = async () => {
      const owner = this.deps.cloud.ownerSession();
      if (!owner || connectionKey(owner) !== connectionKey(access) || owner.accountId !== access.device.accountId || owner.deviceId !== access.device.deviceId || owner.session !== access.session || !options.alive!()) return null;
      return owner.token();
    };
    live.releases = library && site ? new ReleaseClient({
      transport: access.transport, http: (this.deps.http ?? releaseHttp)(site, token),
      device: library.device, keys: library.keys, keyGeneration: library.keyGeneration, trust: library.trust,
      memory: { get: k => live.heads.get(k), set: (k: string, mark: HeadMark) => { live.heads.set(k, mark); this.saveHeads(live); } },
    }) : null;
    store.pruneMappings(new Set(ledger.issued.map(g => g.grant.grantId)));
    live.clientStops.push(client.watchOutbox(views => this.onOutbox(live, views), error => this.log('outbox.failed', { code: error.code })));
    const grantsChanged = (value: unknown) => {
      if (this.live !== live || live.client !== client) return;
      const active = client.activeIssued(value);
      if ([...live.activeGrants].some(id => !active.has(id))) this.closeGate('permission');
      live.activeGrants = active;
      this.evaluate('permission');
      if (value) void this.refreshHeld(live, value);
      else { this.grantRefresh++; live.held = []; this.changed(); }
    };
    live.clientStops.push(access.transport.watch('requests:grants', {}, grantsChanged, () => grantsChanged(null)));
    if (store.enabled) this.startReceiving(live);
    recovery.run();
  }
  private saveHeads(live: Live) {
    if (live.headsDirty) return;
    live.headsDirty = true;
    setTimeout(() => { live.headsDirty = false; if (this.live === live) live.store.saveHeads(live.heads.toJSON()); }, 0).unref?.();
  }
  private startReceiving(live: Live) {
    if (this.workerDown || !live.access.online() || !live.client || live.stopReceiving || !live.store.enabled || this.closed || this.switching || this.suspended) return;
    const client = live.client;
    live.stopReceiving = live.client.startReceiving({
      onRequests: (requests, refused) => { if (this.live === live && live.client === client) this.onRequests(live, requests, refused); },
      onState: state => {
        if (this.live !== live || live.client !== client) return;
        live.receiver = state;
        if (state.state !== 'receiving') this.interrupt(`receiver.${state.state}`);
        this.evaluate('receiver');
        this.changed();
      },
      onError: error => this.log('receive.failed', { code: error.code }),
    });
  }
  private stopReceiving(live: Live) { live.stopReceiving?.(); live.stopReceiving = null; live.receiver = { state: live.store.enabled ? 'stopped' : 'disabled' }; }
  /** The client of one library epoch ends: gate first, then the lease, the watches and every card. */
  private stopClient(live: Live, reason: string) {
    this.interrupt(reason);
    this.stopReceiving(live);
    for (const card of live.incoming.values()) if (card.worker && card.phase !== 'applying') void this.deps.rpc('cloudLocal.remoteCancel', { operationId: card.worker }).catch(() => {});
    live.incoming.clear(); live.inbox = []; live.activeGrants.clear(); live.held = []; live.outbox.clear();
    for (const stop of live.clientStops.splice(0)) stop();
    live.client = null; live.releases = null; live.recover = undefined;
  }
  private teardown(live: Live, reason: string) {
    this.closeGate(reason);
    this.stopClient(live, reason);
    for (const stop of live.stops.splice(0)) stop();
    if (this.live === live) { this.live = null; this.memory = null; this.dismissed.clear(); }
    for (const [t, consent] of this.consents) if (consent.live === live.key) this.consents.delete(t);
    this.log('session.ended', { reason });
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // The gate

  /** Fails closed: an error or a missing answer is "not allowed". Cached for the view; every use that matters asks again. */
  private async checkTrust() {
    try { this.trust = await this.deps.writeTrust(); } catch { this.trust = { allowed: false, reason: 'Kiln couldn’t check this build’s signature, so remote installs stay off.' }; }
    if (!this.trust || typeof this.trust.allowed !== 'boolean') this.trust = { allowed: false, reason: 'Kiln couldn’t check this build’s signature, so remote installs stay off.' };
    if (!this.trust.allowed) this.closeGate('unsigned');
    return this.trust;
  }
  private installGrants(live: Live): IssuedGrant[] {
    const now = live.client ? live.client.serverNow() : this.now();
    const grants = live.client ? live.client.issuedGrants() : this.storedGrants(live).filter(g => g.revokedAt === null && g.grant.expiresAt > now);
    const pins = live.access.pins();
    return grants.filter(g => g.confirmed && live.activeGrants.has(g.grant.grantId) && pins.some(p => samePin(p, g.sender))
      && g.grant.actions.includes('skill.install') && live.store.mapping(g.grant.grantId)?.places);
  }
  private wantGate(live: Live | null): live is Live {
    return Boolean(live && !this.workerDown && !this.choicesPending && this.live === live && !this.closed && !this.suspended && !this.switching && live.client && live.store.enabled && !live.store.problem
      && live.access.alive() && live.access.online() && live.receiver.state === 'receiving' && live.client.lease?.lease === live.receiver.lease
      && live.client.lease.expiresAt > live.client.serverNow() && this.installGrants(live).length);
  }
  /** Opens the gate when everything allows it (after asking `writeTrust` again); closes it at once otherwise. */
  private evaluate(reason: string) {
    const live = this.live;
    if (!this.wantGate(live)) { this.closeGate(reason); return; }
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    const next = Math.min(live.client!.lease!.expiresAt, ...this.installGrants(live).map(g => g.grant.expiresAt));
    this.expiryTimer = setTimeout(() => this.evaluate('expiry'), Math.max(1, next - live.client!.serverNow()));
    this.expiryTimer.unref?.();
    if (this.deps.gate.epoch !== 0) return;
    const round = ++this.gateRound;
    void this.checkTrust().then(trust => {
      if (round !== this.gateRound || !this.wantGate(this.live) || this.live !== live || this.deps.gate.epoch !== 0) return;
      if (!trust.allowed) { this.changed(); return; }
      this.deps.gate.open();
      this.deps.cloud.localChanged();
      this.log('gate.opened', { reason });
      this.changed();
      void this.pumpLater(live);
    });
  }
  private closeGate(reason: string) {
    this.gateRound++;
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    if (this.deps.gate.epoch === 0) return;
    this.deps.gate.close();
    this.log('gate.closed', { reason });
    const live = this.live;
    if (live) for (const card of live.incoming.values()) if (card.proposal && !live.active.has(card.op)) this.pause(card, 'Remote installs paused on this machine. Kiln checks the request again when they resume.');
    this.changed();
  }
  private pause(card: Card, note: string) {
    card.phase = card.request.action === 'skill.install' ? 'paused' : card.phase;
    if (card.request.action !== 'skill.install') return;
    if (card.worker && card.proposal) void this.deps.rpc('cloudLocal.remoteCancel', { operationId: card.worker }).catch(() => {});
    card.proposal = null; card.intent = null; card.files = []; card.note = note;
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Receiving

  private onRequests(live: Live, requests: IncomingRequest[], refused: RefusedRequest[]) {
    live.inbox = requests;
    for (const [op, card] of live.incoming) {
      if (requests.some(r => r.op === op) || live.active.has(op)) continue;
      // Ended on Kiln Cloud (cancelled, expired, revoked, reconnected) or answered: gone from here too.
      if (card.worker && card.proposal) void this.deps.rpc('cloudLocal.remoteCancel', { operationId: card.worker }).catch(() => {});
      live.incoming.delete(op);
      const ev = live.store.op(op);
      if (ev && ev.phase === 'proposed') live.store.setOp({ ...ev, phase: 'ended', at: this.now() });
    }
    for (const request of requests) if (!live.incoming.has(request.op)) {
      const ev = live.store.op(request.op);
      const card: Card = { op: request.op, request, phase: 'checking', note: null, attempt: ev?.attempt ?? 0, worker: null, intent: null, epoch: 0, proposal: null, files: [], title: null, busy: Promise.resolve() };
      live.incoming.set(request.op, card);
      this.queue(live, card, () => this.prepare(live, card));
    }
    for (const r of refused) {
      if (!r.answerable || live.refused.has(r.op)) continue;
      live.refused.add(r.op);
      const client = live.client;
      void client?.refuse(r).then(() => this.live === live && live.client === client && this.remember({ op: r.op, action: r.envelope?.action ?? 'skill.install', from: r.sender?.deviceId ?? '', title: null, location: r.payload?.action === 'skill.install' ? r.payload.location : null, outcome: 'declined', reason: r.reason, at: this.now() })).catch(error => this.log('refuse.failed', { code: asRequestError(error).code }));
    }
    this.changed();
  }
  private queue(live: Live, card: Card, step: () => Promise<void>) {
    card.busy = card.busy.then(step).catch(error => {
      this.log('request.failed', { code: error instanceof RemoteError ? error.code : asRequestError(error).code });
      if (live.incoming.get(card.op) === card && !live.active.has(card.op)) { card.phase = card.request.action === 'skill.install' ? 'paused' : 'ready'; card.note = 'Kiln couldn’t check this request. Try again, or decline it.'; }
    }).finally(() => this.changed());
  }
  private async pumpLater(live: Live) {
    for (const card of live.incoming.values()) if (card.phase === 'paused' && !live.active.has(card.op)) this.queue(live, card, () => this.prepare(live, card));
  }
  private async catalog(fresh = false): Promise<Catalog> {
    if (!fresh && this.catalogCache && this.now() - this.catalogCache.at < 5000) return this.catalogCache.value;
    const round = this.round;
    const value = await this.deps.rpc('cloudLocal.catalog', {}) as Catalog;
    if (this.round !== round) return refuse('PREVIEW_STALE', 'The library or connection changed. Try again.');
    this.catalogCache = { at: this.now(), value };
    return value;
  }
  private machineName(deviceId: string) {
    const state = this.deps.cloud.state();
    return (state.status === 'connected' ? state.machines.find(m => m.id === deviceId)?.name : null) ?? 'Another machine';
  }

  /**
   * Checks one request and, for an install, has the worker plan it: a proposal to show, the normal review first, or an answer
   * that ends it here. Never claims, never writes.
   */
  private wanted(p: InstallPayload, targetId: string) {
    return this.deps.syncRows()?.some(row => row.itemId === p.release.item && row.included
      && row.places.some(place => place.location === p.location && place.targetId === targetId && !place.problem)) ?? false;
  }

  private async prepare(live: Live, card: Card) {
    const client = live.client, r = card.request;
    if (!client || this.live !== live || live.incoming.get(card.op) !== card || live.active.has(card.op)) return;
    const round = this.round;
    const valid = () => this.current(live, client, round) && live.store.enabled && live.incoming.get(card.op) === card && !live.active.has(card.op);
    if (!valid()) return;
    client.checkStart(r, 'shown');
    const ev = live.store.op(r.op);
    // The same request ID with other contents, or one already carried further here: never planned again.
    if (ev && (ev.request !== r.request || ev.phase !== 'proposed' && ev.phase !== 'ended')) { live.incoming.delete(r.op); return; }
    if (r.action === 'inventory.refresh') {
      const state = this.deps.cloud.state();
      if (state.status !== 'connected' || !state.sharing.enabled || state.sharing.removalPending || !this.reads(r.sender.deviceId)) return this.answerUnclaimed(live, card, 'skipped', 'not-allowed');
      live.store.setOp({ op: r.op, request: r.request, grantId: r.grantId, sender: r.sender.deviceId, action: r.action, itemId: null, revision: null, rendered: null, location: null, targetId: null, worker: null, attempt: 0, operation: null, intent: null, phase: 'proposed', at: this.now() });
      card.phase = 'ready'; card.note = null;
      await client.acknowledge(r).catch(() => {});
      return;
    }
    const p = r.payload as InstallPayload;
    const trust = await this.checkTrust();
    if (!valid()) return;
    if (!trust.allowed) return this.answerUnclaimed(live, card, 'skipped', 'incompatible');
    if (this.deps.gate.epoch === 0) { card.phase = 'paused'; card.note = 'Remote installs are paused on this machine right now.'; return; }
    const catalog = await this.catalog(true), accountId = live.access.device.accountId;
    if (!valid()) return;
    const mapping = live.store.mapping(r.grantId), targetId = mapping?.targets[p.location] ?? null;
    const target = catalog.targets.find(t => t.targetId === targetId && t.location === p.location && t.mapping === mapping?.places?.[p.location]);
    if (!mapping || !targetId || !catalog.library || mapping.library !== catalog.library || !target) return this.answerUnclaimed(live, card, 'skipped', 'unmapped');
    card.destination = targetLabel(target);
    if (p.release.library !== catalog.library || releaseLibraryId(accountId, catalog.library) !== p.release.libraryId || releaseItemKey(accountId, catalog.library, p.release.item) !== p.release.itemKey) return this.answerUnclaimed(live, card, 'skipped', 'unverified');
    if (!live.releases) { card.phase = 'paused'; card.note = 'Waiting for this machine’s library key.'; return; }
    let head: VerifiedHead | null;
    try { head = await live.releases.head(p.release.libraryId, p.release.itemKey); }
    catch { card.phase = 'paused'; card.note = 'Kiln couldn’t read this skill’s release from Kiln Cloud. Try again.'; return; }
    if (!valid()) return;
    const mismatch = installMatchesHead(p, head);
    if (mismatch) return this.answerUnclaimed(live, card, 'skipped', mismatch);
    card.title = head?.current?.revision?.title || card.title;
    const skill = catalog.skills.find(s => s.itemId === p.release.item);
    if (!skill || skill.deleted || skill.approved?.revision !== p.release.revision || skill.approved.rendered !== p.release.rendered) {
      card.phase = 'review'; card.title = skill?.title ?? card.title;
      card.note = !skill || skill.deleted ? 'This skill isn’t in this machine’s library yet. Review it in Skills in Kiln Cloud, then continue here.' : 'This revision isn’t approved on this machine. Review it in Skills in Kiln Cloud, then continue here.';
      await client.acknowledge(r).catch(() => {});
      return;
    }
    if (!this.wanted(p, targetId)) return this.answerUnclaimed(live, card, 'skipped', 'not-allowed');
    // A signed revision record is insufficient. Verify the actual encrypted parts, content key, manifest and portable bundle.
    try {
      const download = await live.releases.download(head!.current!);
      if (!valid()) return;
      const bundle = expectBundle(openBundle(download.ciphertext, download.contentKey, download.context), download.revision);
      expectBundle(bundle, p.release);
      if (download.release.signature !== head!.current!.signature) throw new Error('Changed release');
    } catch {
      if (valid()) return this.answerUnclaimed(live, card, 'skipped', 'unverified');
      return;
    }
    client.checkStart(r, 'shown');
    if (!live.activeGrants.has(r.grantId) || !this.wantGate(live) || !this.deps.gate.epoch) { card.phase = 'paused'; return; }
    card.title = skill.approved.title || skill.title;
    const attempt = card.attempt + 1, worker = `rq-${r.op}-${attempt}`, epoch = this.deps.gate.epoch;
    const request = {
      operationId: worker, action: 'install' as const, library: catalog.library, itemId: p.release.item, revision: p.release.revision, rendered: p.release.rendered,
      location: p.location, targetId,
      prior: p.expected.kind === 'absent' ? { state: 'absent' as const } : { state: 'installed' as const, digest: p.expected.rendered },
      // The request's expiry by the server's clock, as this computer's time.
      expiresAt: this.now() + Math.max(0, r.expiresAt - client.serverNow()),
    };
    // Evidence first: what this request asked and the worker operation it becomes, before anything can be confirmed.
    live.store.setOp({ op: r.op, request: r.request, grantId: r.grantId, sender: r.sender.deviceId, action: r.action, itemId: p.release.item, revision: p.release.revision, rendered: p.release.rendered, location: p.location, targetId, worker, attempt, operation: sha256Hex(canonical({ ...request, expiresAt: 0 } as unknown as CanonicalValue)), intent: null, phase: 'proposed', at: this.now() });
    card.attempt = attempt; card.worker = worker; card.epoch = epoch;
    const answer = await this.deps.rpc('cloudLocal.remotePropose', request);
    if (!valid()) { void this.deps.rpc('cloudLocal.remoteCancel', { operationId: worker }).catch(() => {}); return; }
    if (!isProposal(answer)) {
      const result = answer as OperationResult;
      if (result.code && REVIEW.has(result.code)) { card.phase = 'review'; card.note = 'This revision isn’t approved on this machine. Review it in Skills in Kiln Cloud, then continue here.'; card.worker = null; return; }
      if (result.code === 'REMOTE_WRITES_OFF') { card.phase = 'paused'; card.note = 'Remote installs are paused on this machine right now.'; card.worker = null; return; }
      return this.answerUnclaimed(live, card, 'skipped', reasonOf(result.code));
    }
    // The plan is for exactly what was asked, under the gate as it is now.
    if (answer.itemId !== p.release.item || answer.revision !== p.release.revision || answer.rendered !== p.release.rendered || answer.location !== p.location || answer.operationId !== worker) {
      void this.deps.rpc('cloudLocal.remoteCancel', { operationId: worker }).catch(() => {});
      return this.answerUnclaimed(live, card, 'skipped', 'unverified');
    }
    if (this.deps.gate.epoch !== epoch) {
      void this.deps.rpc('cloudLocal.remoteCancel', { operationId: worker }).catch(() => {});
      card.phase = 'paused'; card.note = 'Remote installs paused on this machine. Kiln checks the request again when they resume.';
      return;
    }
    const ev2 = live.store.op(r.op)!;
    live.store.setOp({ ...ev2, intent: answer.intent, at: this.now() });
    card.proposal = answer; card.intent = answer.intent; card.title = answer.title || card.title;
    const files = await this.reviewFiles(p.release.item, answer);
    if (!valid() || this.deps.gate.epoch !== epoch || card.proposal !== answer) { this.cancelProposal(worker); return; }
    client.checkStart(r, 'shown');
    card.files = files;
    card.phase = 'ready'; card.note = null;
    await client.acknowledge(r).catch(() => {});
  }
  /** The files with their text before and after, for the diff (as far as it is text and not too large). */
  private async reviewFiles(itemId: string, proposal: OperationProposal): Promise<ReviewFile[]> {
    type Rev = { content: string; files: Record<string, string> };
    const after = await this.deps.rpc('items.revision', { id: itemId, revision: proposal.revision }) as Rev;
    let before: Rev | null = null;
    if (proposal.replaces) { try { before = await this.deps.rpc('items.revision', { id: itemId, revision: proposal.replaces.revision }) as Rev; } catch { before = null; } }
    if (renderedDigest(after.content, after.files) !== proposal.rendered || (proposal.replaces && (!before || renderedDigest(before.content, before.files) !== proposal.replaces.digest)))
      return refuse('PREVIEW_STALE', 'The files changed during review.');
    const text = (rev: Rev | null, file: string) => !rev ? null : file === 'SKILL.md' ? rev.content : rev.files[file] === undefined ? null : Buffer.from(rev.files[file], 'base64').toString('utf8');
    let budget = TEXT_TOTAL;
    const out: ReviewFile[] = proposal.files.map(f => {
      const row: ReviewFile = { path: f.path, size: f.size, change: f.change, script: f.script, native: f.native, text: f.text };
      if (!f.text || f.change === 'same') return row;
      const a = text(after, f.path), b = f.change === 'changed' ? text(before, f.path) : '';
      if (a === null || b === null) return row;
      if (a.length + b.length > TEXT_MAX || a.length + b.length > budget) { row.truncated = true; return row; }
      budget -= a.length + b.length;
      return { ...row, before: b, after: a };
    });
    if (before && proposal.removed.length) for (const f of reviewFiles(before.content, before.files)) {
      if (!proposal.removed.includes(f.path)) continue;
      const prior = f.text ? text(before, f.path) : null;
      const show = prior !== null && prior.length <= Math.min(TEXT_MAX, budget);
      if (show) budget -= prior.length;
      out.push({ path: f.path, size: f.size, change: 'removed', script: f.script, native: f.native, text: f.text, ...(show ? { before: prior, after: '' } : { truncated: f.text }) });
    }
    return out;
  }
  /** Ends an unclaimed request here with nothing changed. */
  private async answerUnclaimed(live: Live, card: Card, outcome: 'skipped' | 'declined', reason: ResultReason) {
    const client = live.client;
    if (this.live !== live || live.incoming.get(card.op) !== card) return;
    live.incoming.delete(card.op);
    if (card.worker && card.proposal) void this.deps.rpc('cloudLocal.remoteCancel', { operationId: card.worker }).catch(() => {});
    if (!client) return;
    try { await client.answer(card.request, { outcome, reason }); }
    catch (error) { this.log('answer.failed', { code: asRequestError(error).code }); }
    if (this.live !== live || live.client !== client) return;
    const ev = live.store.op(card.op);
    const r = card.request, install = r.payload.action === 'skill.install' ? r.payload : null;
    live.store.setOp({ ...(ev ?? {
      op: r.op, request: r.request, grantId: r.grantId, sender: r.sender.deviceId, action: r.action, itemId: install?.release.item ?? null,
      revision: install?.release.revision ?? null, rendered: install?.release.rendered ?? null, location: install?.location ?? null,
      targetId: null, worker: null, attempt: 0, operation: null, intent: null,
    }), phase: 'answered', outcome, reason, at: this.now() });
    this.remember(this.recentOf(card, outcome, reason));
  }
  private recentOf(card: Card, outcome: string, reason: string | null): RecentView {
    const r = card.request;
    return { op: r.op, action: r.action, from: r.sender.deviceId, title: card.title, location: r.payload.action === 'skill.install' ? r.payload.location : null, outcome, reason, at: this.now() };
  }
  private remember(entry: RecentView) {
    if (!this.memory) return;
    this.memory.recent = [entry, ...this.memory.recent.filter(e => e.op !== entry.op)].slice(0, RECENT_MAX);
    this.changed();
  }

  /** After the normal review here: plan the request again (a fresh proposal). */
  private async continue(op: string) {
    const live = this.requireClient(), card = live.incoming.get(op);
    if (!card || (card.phase !== 'review' && card.phase !== 'paused')) refuse('NOT_READY', 'This request isn’t waiting for review any more.');
    this.catalogCache = null;
    card!.phase = 'checking'; card!.note = null;
    this.queue(live, card!, () => this.prepare(live, card!));
    await card!.busy;
    return this.view();
  }
  private async decline(op: string) {
    const live = this.requireClient(), card = live.incoming.get(op);
    if (!card || live.active.has(op)) refuse('NOT_READY', 'This request can’t be declined now.');
    await this.answerUnclaimed(live, card!, 'declined', 'declined');
    return this.view();
  }

  /**
   * The person confirmed one request in the Kiln window (`intent`: the proposal they saw). The native prompt follows; then the
   * request is checked again, claimed online, and for an install applied once by the worker under a ticket for exactly it.
   */
  private async confirm(op: string, intent: string | null) {
    const live = this.requireClient(), client = live.client!, card = live.incoming.get(op);
    if (!card || card.phase !== 'ready' || live.active.has(op)) return refuse('NOT_READY', 'This request isn’t ready to confirm. It may have changed or ended.');
    const r = card.request, install = r.action === 'skill.install';
    if (intent !== card.intent || (install && (!intent || !card.proposal))) return refuse('PREVIEW_STALE', 'What you reviewed changed. Look at the request again.');
    const sharing = this.deps.cloud.remoteSharingEpoch();
    const round = this.round, same = () => this.live === live && live.client === client;
    const valid = () => this.current(live, client, round) && live.store.enabled && live.incoming.get(op) === card
      && live.activeGrants.has(r.grantId) && (install || sharing === this.deps.cloud.remoteSharingEpoch())
      && live.receiver.state === 'receiving' && live.receiver.lease === r.lease && (!install || (card.epoch === this.deps.gate.epoch && !!card.epoch && card.intent === intent));
    if (!valid()) return refuse('PREVIEW_STALE', 'The connection changed. Review a fresh request.');
    client.checkStart(r, 'shown');
    live.active.add(op);
    card.phase = 'confirming'; this.changed();
    let reconcile = false;
    try {
      // Access can end while the request waits. Nobody is asked to show what that machine can't read.
      if (!install && !this.reads(r.sender.deviceId)) { await this.answerUnclaimed(live, card, 'skipped', 'not-allowed'); return this.view(); }
      const confirmed = await this.ask(this.prompt(card));
      if (!install && same() && live.incoming.get(op) === card && sharing !== this.deps.cloud.remoteSharingEpoch()) {
        await this.answerUnclaimed(live, card, 'skipped', 'not-allowed');
        return this.view();
      }
      if (!confirmed || !valid()) { card.phase = 'ready'; return this.view(); }
      const problem = await this.recheck(live, card, valid);
      if (!valid()) return this.view();
      if (problem) {
        if (problem.end) await this.answerUnclaimed(live, card, 'skipped', problem.end);
        else { card.phase = install ? 'paused' : 'ready'; card.note = problem.note; if (install) this.pause(card, problem.note); }
        return this.view();
      }
      const ev = live.store.op(op);
      if (!ev || ev.phase !== 'proposed' || ev.request !== r.request || ev.intent !== intent || ev.worker !== card.worker) return refuse('RECORD_MISSING', 'Kiln lost its record of this request. Ask for it again.');
      live.store.setOp({ ...ev, phase: 'claiming', at: this.now() });
      reconcile = true;
      const claim = await client.claim(r, confirmationFor(r, client.serverNow()));
      if (!same()) return this.view();
      if (!claim.claimed || !valid()) {
        if (card.worker) this.cancelProposal(card.worker);
        live.incoming.delete(op);
        this.remember(this.recentOf(card, 'interrupted', claim.claimed ? 'interrupted' : claim.reason));
        return this.view();
      }
      live.store.setOp({ ...ev, phase: 'applying', at: this.now() });
      card.phase = 'applying'; this.changed();
      const outcome = install
        ? await this.apply(live, card, claim.request, valid)
        : await this.refreshHere(client, r, claim.request, claim.startBy, valid);
      if (!same()) return this.view();
      await client.answer(claim.request, outcome).then(() => { reconcile = false; }, error => this.log('answer.failed', { code: asRequestError(error).code }));
      if (!same()) return this.view();
      const reason = 'reason' in outcome ? outcome.reason : null;
      live.store.setOp({ ...ev, phase: 'answered', outcome: outcome.outcome, reason, at: this.now() });
      live.incoming.delete(op);
      this.remember(this.recentOf(card, outcome.outcome, reason));
      if (install && this.current(live, client, round)) this.deps.cloud.localChanged();
      return this.view();
    } catch (error) {
      if (!reconcile) throw error;
      if (same()) {
        if (card.worker && card.phase !== 'applying') this.cancelProposal(card.worker);
        live.incoming.delete(op);
        this.remember(this.recentOf(card, 'interrupted', asRequestError(error).code));
      }
      return this.view();
    } finally {
      live.active.delete(op);
      if (card.phase === 'confirming' || card.phase === 'ready') {
        if (!valid() || !live.inbox.some(i => i.op === op)) {
          if (card.worker) this.cancelProposal(card.worker);
          live.incoming.delete(op);
        } else card.phase = 'ready';
      }
      if (reconcile && same()) live.recover?.();
      this.changed();
    }
  }
  private reads(deviceId: string) { return this.deps.cloud.accessOf(deviceId) !== 'none'; }
  /** What could have changed while the prompt was open. `end`: answer the request with that reason; otherwise wait (`note`). */
  private async recheck(live: Live, card: Card, valid: () => boolean): Promise<{ end: ResultReason | null; note: string } | null> {
    const client = live.client, r = card.request;
    const wait = (note: string) => ({ end: null, note });
    if (!client || this.live !== live || !live.access.alive() || this.closed) return wait('Kiln Cloud changed meanwhile.');
    if (!live.store.enabled) return { end: 'disabled', note: 'Remote requests are off on this machine.' };
    if (!live.access.online() || live.receiver.state !== 'receiving' || client.lease?.lease !== r.lease) return wait('This machine’s connection changed. The request will be shown again if it is still valid.');
    if (r.expiresAt <= client.serverNow()) return { end: 'expired', note: 'This request expired.' };
    const grant = client.issuedGrants().find(g => g.grant.grantId === r.grantId);
    if (!grant || !grant.grant.actions.includes(r.action)) return { end: 'not-allowed', note: 'The permission for this request was revoked or expired.' };
    if (r.action !== 'skill.install') return null;
    const trust = await this.checkTrust();
    if (!valid()) return wait('The connection or permission changed.');
    if (!trust.allowed) return { end: 'incompatible', note: trust.reason };
    if (this.deps.gate.epoch === 0 || this.deps.gate.epoch !== card.epoch) return wait('Remote installs paused on this machine meanwhile.');
    const p = r.payload as InstallPayload, mapping = live.store.mapping(r.grantId), catalog = await this.catalog(true);
    if (!valid()) return wait('The connection or permission changed.');
    const targetId = mapping?.targets[p.location] ?? null, ev = live.store.op(r.op);
    if (!mapping || !catalog.library || mapping.library !== catalog.library || !targetId || ev?.targetId !== targetId || !catalog.targets.some(t => t.targetId === targetId && t.location === p.location && t.mapping === mapping.places?.[p.location])) return { end: 'unmapped', note: 'Where this location installs to changed.' };
    if (!this.wanted(p, targetId)) return { end: 'not-allowed', note: 'This skill is no longer wanted in that location.' };
    const skill = catalog.skills.find(s => s.itemId === p.release.item);
    if (!skill || skill.deleted || skill.approved?.revision !== p.release.revision || skill.approved.rendered !== p.release.rendered) return { end: 'unverified', note: 'This revision’s approval changed.' };
    let head: VerifiedHead | null = null;
    try { head = live.releases ? await live.releases.head(p.release.libraryId, p.release.itemKey) : null; } catch { return wait('Kiln couldn’t read this skill’s release from Kiln Cloud.'); }
    const mismatch = installMatchesHead(p, head);
    if (mismatch) return { end: mismatch, note: 'The published revision changed.' };
    return null;
  }
  /** Applies one claimed install: one ticket for exactly this operation, revoked afterwards whatever happens. */
  private async apply(live: Live, card: Card, claimed: ClaimedRequest, valid: () => boolean): Promise<TargetOutcome> {
    const ev = live.store.op(card.op)!, r = card.request, p = r.payload as InstallPayload, client = live.client!;
    let ticket: GateTicket | null = null, result: OperationResult | null = null, changed = false;
    const withdraw = () => { changed = true; if (ticket) this.deps.gate.revoke(ticket); };
    // The live subscription can only withdraw authority. The signed, decrypted head is checked independently.
    const stop = live.access.transport.watch('releases:head', { library: p.release.libraryId, itemKey: p.release.itemKey }, value => {
      const head = servedHeadSchema.safeParse(value);
      if (!head.success || head.data.withdrawn || head.data.tip !== p.release.releaseId || head.data.candidates.length) withdraw();
    }, withdraw);
    try {
      const problem = await this.recheck(live, card, valid);
      if (problem || !valid() || changed || !card.worker || !card.intent) {
        if (card.worker) this.cancelProposal(card.worker);
        return { outcome: 'skipped', reason: problem?.end ?? (changed ? 'not-current' : 'interrupted') };
      }
      const startBy = await client.authorize(r, claimed.claimedAt);
      client.checkStart(r, 'claimed', startBy);
      if (!valid() || changed || !this.wantGate(live) || !this.trust?.allowed || !ev.targetId || !this.wanted(p, ev.targetId)) {
        this.cancelProposal(card.worker);
        return { outcome: 'skipped', reason: changed ? 'not-current' : 'not-allowed' };
      }
      ticket = this.deps.gate.issue(startBy);
      result = await this.deps.rpc('cloudLocal.remoteApply', { operationId: card.worker, intent: card.intent, authorization: ticket, confirm: true }) as OperationResult;
    } catch (error) {
      this.log('apply.failed', { code: (error as { code?: string })?.code ?? 'error' });
      if (!ticket) {
        if (card.worker) this.cancelProposal(card.worker);
        return { outcome: 'skipped', reason: 'interrupted' };
      }
    } finally { if (ticket) this.deps.gate.revoke(ticket); stop(); }
    if (!result && card.worker && this.live === live && live.client === client) result = await this.deps.rpc('cloudLocal.remoteStatus', { operationId: card.worker }).then(v => v as OperationResult).catch(() => null);
    if (!result) throw new RemoteError('UNAVAILABLE', 'Waiting for the local install journal.');
    return this.outcomeOf(ev, result, { valid, authorize: async () => { await client.authorize(r, claimed.claimedAt); } });
  }
  /**
   * The answer for a claimed install, from the worker's result as it is now. Success only for exactly the requested item,
   * revision and location, written by this operation, with its receipt for that revision still there and read back as verified.
   */
  private async outcomeOf(ev: OpEvidence, result: OperationResult | null, report?: { valid(): boolean; authorize(): Promise<void> }): Promise<TargetOutcome> {
    if (!result || result.operationId !== ev.worker) return { outcome: 'failed', reason: 'interrupted' };
    const verified = result.state === 'verified' && result.written && result.receipt !== null && result.check?.verified === true
      && result.itemId === ev.itemId && result.revision === ev.revision && result.location === ev.location && result.receipt.revision === ev.revision && result.receipt.hash === ev.rendered && result.receipt.status === 'applied';
    if (verified) {
      const inventory = report?.valid() ? await this.deps.cloud.shareNow(report).catch(() => null) : null;
      return { outcome: 'installed', revision: ev.revision!, rendered: ev.rendered!, receipt: result.receipt!.id, inventory: this.reads(ev.sender) ? inventory : null };
    }
    if (result.written) return { outcome: 'failed', reason: result.state === 'verified' ? 'changed' : 'error' };
    if (result.state === 'skipped') return { outcome: 'skipped', reason: reasonOf(result.code) };
    if (result.state === 'unknown') return { outcome: 'failed', reason: 'interrupted' };
    return { outcome: 'failed', reason: reasonOf(result.code) };
  }
  /** A confirmed, claimed refresh: share this machine's inventory again under the person's own sharing choice. */
  private async refreshHere(client: RequestClient, r: IncomingRequest, claimed: ClaimedRequest, startBy: number, valid: () => boolean): Promise<TargetOutcome> {
    const authorized = () => {
      if (!valid()) return false;
      try { client.checkStart(r, 'claimed', startBy); return true; } catch { return false; }
    };
    if (!authorized()) return { outcome: 'skipped', reason: 'not-allowed' };
    const generation = await this.deps.cloud.shareNow({
      valid: authorized, authorize: async () => { startBy = await client.authorize(r, claimed.claimedAt); },
    }).catch(() => null);
    return generation && (r.payload.inventory === null || generation > r.payload.inventory) ? { outcome: 'refreshed', generation } : { outcome: 'skipped', reason: 'not-allowed' };
  }
  private prompt(card: Card): RemotePrompt {
    const r = card.request, from = `${this.machineName(r.sender.deviceId)} (${fingerprintOf(r.sender)})`;
    if (r.action === 'inventory.refresh') return { kind: 'refresh', title: 'Report this machine’s skills again', message: `Let ${from} see this machine’s shared skills again now?`, detail: 'Kiln shares again exactly what you chose to share. Nothing is installed or changed.', button: 'Share again' };
    const p = card.proposal!, scripts = card.files.filter(f => f.script && f.change !== 'same').length, natives = card.files.filter(f => f.native && f.change !== 'same').length;
    const inv = p.invocation, invChange = inv.before && (inv.before.claude !== inv.after.claude || inv.before.codex !== inv.after.codex);
    const lines = [
      `Skill: ${p.title} (revision ${p.revision})`,
      'Skills can influence future agent actions. Check the files before installing.',
      `Into: ${card.destination ?? locationName(p.location)}, folder ${p.folder} — ${p.operation === 'replace' ? `replaces revision ${short(p.replaces?.revision)}` : 'new install'}`,
      `Files: ${p.files.filter(f => f.change === 'added').length} added, ${p.files.filter(f => f.change === 'changed').length} changed, ${p.removed.length} removed`,
      ...(scripts ? [`${scripts} script file${scripts === 1 ? '' : 's'} added or changed: an agent may run ${scripts === 1 ? 'it' : 'them'}.`] : []),
      ...(natives ? [`${natives} native program file${natives === 1 ? '' : 's'} added or changed.`] : []),
      ...(invChange ? [`Invocation changes: Claude ${inv.before!.claude ? 'may' : 'may not'} → ${inv.after.claude ? 'may' : 'may not'} invoke it on its own; Codex ${inv.before!.codex ? 'may' : 'may not'} → ${inv.after.codex ? 'may' : 'may not'}.`] : []),
      `Requested by ${from}. Only confirm if you asked for this.`,
    ];
    return { kind: 'install', title: 'Install a skill on this machine', message: `Install ${p.title} into ${locationName(p.location)}?`, detail: lines.join('\n'), button: p.operation === 'replace' ? 'Update' : 'Install', warning: scripts + natives > 0 };
  }

  /** One pass per client, with one follow-up if a reconnect or lost answer arrived during the pass. */
  private recovery(live: Live, client: RequestClient) {
    let running = false, again = false, delay = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const current = () => this.live === live && live.client === client && live.access.online()
      && !this.closed && !this.suspended && !this.switching && !this.workerDown;
    const retry = () => {
      if (timer || !current()) return;
      delay = Math.min(delay ? delay * 2 : this.deps.retryMs ?? 5000, 300_000);
      timer = setTimeout(run, delay);
      timer.unref?.();
    };
    const syncGrants = async () => {
      // One snapshot covers both directions. Never replace a newer subscription update with a slow read.
      const seq = this.grantRefresh;
      const snapshot = await live.access.transport.query('requests:grants', {});
      if (!current()) return;
      if (seq === this.grantRefresh) void this.refreshHeld(live, snapshot);
      await client.syncRevocations(snapshot);
    };
    const run = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (!current()) return;
      if (running) { again = true; return; }
      running = true;
      const failed = (error: unknown) => {
        if (!current()) return;
        this.log('reconcile.failed', { code: asRequestError(error).code });
        retry();
      };
      void Promise.all([
        syncGrants().catch(failed),
        this.reconcile(live, client, current, retry).catch(failed),
      ]).finally(() => {
        running = false;
        if (!timer) delay = 0;
        if (again) { again = false; run(); }
      });
    };
    live.clientStops.push(() => { if (timer) clearTimeout(timer); });
    return { run, retry };
  }

  /**
   * After a restart, a reconnection or a lost answer: kept answers go again unchanged; claims with no kept answer are answered
   * from this machine's evidence and the worker's own record of the operation. Nothing is claimed or applied again.
   */
  private async reconcile(live: Live, client: RequestClient, current: () => boolean, retry: () => void) {
    const { needsAnswer, unverifiable } = await client.reconcile();
    if (!current()) return;
    if (unverifiable.length) this.log('reconcile.unverifiable', { count: unverifiable.length });
    for (const r of needsAnswer) {
      if (!current()) return;
      if (live.active.has(r.op)) { retry(); continue; }
      const ev = live.store.op(r.op);
      let outcome: TargetOutcome = { outcome: 'failed', reason: 'interrupted' };
      if (ev && ev.request === r.request && r.action === 'skill.install' && ev.worker && r.payload.action === 'skill.install'
        && ev.itemId === r.payload.release.item && ev.revision === r.payload.release.revision && ev.rendered === r.payload.release.rendered && ev.location === r.payload.location) {
        let status = await this.deps.rpc('cloudLocal.remoteStatus', { operationId: ev.worker }).then(v => v as OperationResult).catch(() => null);
        if (!current()) return;
        if (!status) { retry(); continue; }
        // Confirmed but never applied: it never will be now.
        if (status?.state === 'awaiting-confirmation') status = await this.deps.rpc('cloudLocal.remoteCancel', { operationId: ev.worker }).then(v => v as OperationResult).catch(() => null);
        if (!current()) return;
        if (!status) { retry(); continue; }
        outcome = await this.outcomeOf(ev, status);
      }
      if (!current()) return;
      try { await client.answer(r, outcome); } catch (error) { this.log('answer.failed', { code: asRequestError(error).code }); continue; }
      if (this.live !== live || live.client !== client) return;
      const reason = 'reason' in outcome ? outcome.reason : null;
      if (ev) live.store.setOp({ ...ev, phase: 'answered', outcome: outcome.outcome, reason, at: this.now() });
      this.remember({ op: r.op, action: r.action, from: r.sender.deviceId, title: null, location: ev?.location ?? null, outcome: outcome.outcome, reason, at: this.now() });
      this.log('reconciled', { outcome: outcome.outcome });
    }
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // The switch and permissions (this machine as the target)

  private async setEnabled(enabled: boolean) {
    const live = this.ensure() ?? refuse('NOT_CONNECTED', 'Connect this machine to Kiln Cloud first.');
    if (live.store.problem) refuse('UNAVAILABLE', `Kiln can’t keep remote request settings safely here: ${live.store.problem}`);
    if (!enabled) {
      // Invalidate even a prompt opened while the saved switch was already off. Close before any fallible disk or network work.
      this.stopWork('disabled');
      live.receiver = { state: 'disabled' };
      live.store.setEnabled(false);
      await live.client?.setDisabled(true);
      if (this.live === live) this.deps.cloud.localChanged();
      this.changed();
      return this.view();
    }
    if (live.store.enabled) return this.view();
    const round = this.round, client = live.client;
    if (!client || !this.current(live, client, round)) return refuse('NOT_CONNECTED', 'Connect to Kiln Cloud to start receiving.');
    const ok = await this.ask({ kind: 'enable', title: 'Allow remote requests', message: 'Allow requests on this machine?', detail: 'Only linked machines you give permission to can ask. Each refresh or install needs your confirmation here. Enabling resumes any permissions that are still valid. You can disable requests even while offline.', button: 'Allow' });
    if (!ok || !this.current(live, client, round)) return this.view();
    live.store.setEnabled(true);
    await client.setDisabled(false);
    if (!this.current(live, client, round) || !live.store.enabled) return this.view();
    this.startReceiving(live);
    this.deps.cloud.localChanged();
    this.changed();
    return this.view();
  }

  private async grant(input: z.infer<typeof args.grant>) {
    const live = this.requireClient(), client = live.client!, round = this.round, permission = ++this.permissionRound;
    if (!live.store.enabled) refuse('REMOTE_OFF', 'Allow remote requests on this machine first.');
    const pin = this.targetPin(live, input.deviceId), keyId = fingerprintOf(pin);
    const valid = () => {
      const state = this.deps.cloud.state();
      return this.current(live, client, round) && permission === this.permissionRound && live.store.enabled && !client.disabled
        && live.receiver.state === 'receiving' && live.receiver.lease === client.lease?.lease && !this.choicesPending
        && state.status === 'connected' && state.machines.some(m => m.id === input.deviceId && m.status === 'trusted' && m.keyId === keyId);
    };
    if (!valid()) refuse('NOT_VERIFIED', 'Only a connected, verified machine can be given permission.');
    const actions: RequestAction[] = [];
    if (input.refresh) actions.push('inventory.refresh');
    if (input.install) actions.push('skill.install');
    if (!actions.length || (!input.install && input.locations.length)) refuse('INVALID_INPUT', 'Choose what that machine may ask for.');
    const places: string[] = [];
    let mapping: GrantMapping | null = null;
    if (input.install) {
      const trust = await this.checkTrust();
      if (!trust.allowed) refuse('REMOTE_WRITES_BLOCKED', trust.reason);
      if (!valid()) return this.view();
      const catalog = await this.catalog(true);
      if (!catalog.library) return refuse('NO_LIBRARY_IDENTITY', 'Connect this library to Kiln Cloud first.');
      if (!input.locations.length) refuse('INVALID_INPUT', 'Choose at least one personal location.');
      mapping = { library: catalog.library, targets: {}, places: {} };
      for (const l of input.locations) {
        if (mapping.targets[l.location]) refuse('INVALID_INPUT', 'Choose one place per location.');
        const t = catalog.targets.find(t => t.targetId === l.targetId && t.location === l.location);
        if (!t) return refuse('INVALID_INPUT', 'Choose an enrolled personal skill location on this machine.');
        mapping.targets[l.location] = t.targetId;
        mapping.places![l.location] = t.mapping;
        places.push(targetLabel(t));
      }
    }
    if (!valid()) return this.view();
    const name = this.machineName(input.deviceId);
    const what = [input.refresh && 'refresh the shared inventory', input.install && `propose published skills for ${places.join(', ')}`].filter(Boolean).join(' and ');
    const ok = await this.ask({
      kind: 'grant', title: 'Give a machine permission', message: `Let ${name} ask this machine to ${what}?`,
      detail: `Check the fingerprint on ${name} (⁨${keyId}⁩). This replaces its previous permission for this machine. It lasts ${({ '1h': 'one hour', '1d': 'one day', '7d': 'seven days', '30d': 'thirty days' })[input.lifetime]} or until revoked. Every request needs your confirmation here.

${input.install ? 'Your encrypted inventory will also include wanted locations, ownership, removed copies and approved revisions for shared skills. ' : ''}This permission works in one direction only.`,
      button: 'Give permission',
    });
    if (!ok || !valid()) return this.view();
    if (mapping) {
      const catalog = await this.catalog(true);
      if (!valid()) return this.view();
      if (catalog.library !== mapping.library || input.locations.some(l => !catalog.targets.some(t => t.location === l.location && t.targetId === l.targetId && t.mapping === mapping!.places?.[l.location])))
        return refuse('PREVIEW_STALE', 'A personal location changed. Choose it again.');
      if (!(await this.checkTrust()).allowed || !valid()) return this.view();
    }
    // Replacement also withdraws any ticket issued under the previous grant.
    if (client.issuedGrants().some(g => g.sender.deviceId === input.deviceId)) this.closeGate('replacing');
    const issued = await client.issueGrant({ sender: pin, actions, locations: mapping ? input.locations.map(l => l.location) : null, items: null, lifetimeMs: LIFETIMES[input.lifetime] }, valid);
    if (!valid()) {
      if (this.live === live && live.client === client) await client.revokeGrant(issued.grant.grantId);
      return this.view();
    }
    if (mapping) live.store.setMapping(issued.grant.grantId, mapping);
    live.store.pruneMappings(new Set(client.issuedGrants().map(g => g.grant.grantId)));
    this.log('granted', { actions: actions.length });
    this.deps.cloud.localChanged();
    this.evaluate('granted');
    this.changed();
    return this.view();
  }

  private async revoke(grantId: string) {
    const live = this.ensure() ?? refuse('NOT_CONNECTED', 'Connect this machine to Kiln Cloud first.');
    this.permissionRound++;
    this.closeGate('revoked');
    for (const card of [...live.incoming.values()]) if (card.request.grantId === grantId) {
      if (card.worker && card.phase !== 'applying') this.cancelProposal(card.worker);
      live.incoming.delete(card.op);
    }
    const client = live.client;
    if (!client) this.revokeStored(live, grantId);
    const telling = client?.revokeGrant(grantId);
    live.store.setMapping(grantId, null);
    this.log('revoked');
    this.deps.cloud.localChanged();
    this.evaluate('revoked');
    this.changed();
    if (live.access.online()) await telling?.catch(error => { if (asRequestError(error).code !== 'NOT_FOUND') throw error; });
    else void telling?.catch(() => {});
    return this.view();
  }
  /** Without a client (offline before the library epoch was read): revoked in the kept ledger; told to Kiln Cloud on connecting. */
  private revokeStored(live: Live, grantId: string) {
    const epoch = live.store.libraryEpoch;
    if (epoch === null) return;
    const ledger = RequestLedger.from(live.store.ledgerFor(epoch), { accountId: live.access.device.accountId, deviceId: live.access.device.deviceId });
    const record = ledger.issuedGrant(grantId);
    if (record && record.revokedAt === null) { record.revokedAt = this.now(); live.store.saveLedger(epoch, ledger.toJSON()); }
  }
  private storedGrants(live: Live): readonly IssuedGrant[] {
    const epoch = live.store.libraryEpoch;
    if (epoch === null) return [];
    return RequestLedger.from(live.store.ledgerFor(epoch), { accountId: live.access.device.accountId, deviceId: live.access.device.deviceId }).issued;
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Asking another machine (this machine as the sender)

  private async refreshHeld(live: Live, snapshot?: unknown) {
    const client = live.client, seq = ++this.grantRefresh;
    if (!client || this.live !== live || !live.access.online()) return;
    const grants = await client.receivedGrants(snapshot).catch(() => []);
    if (this.live !== live || live.client !== client || seq !== this.grantRefresh || !live.access.online()) return;
    live.held = grants;
    this.changed();
  }
  private openLocations(live: Live, g: ReceivedGrant): RequestLocation[] | null {
    if (!g.grant.locations) return null;
    const scope = { accountId: live.access.device.accountId, grantId: g.grant.grantId };
    return REQUEST_LOCATIONS.filter(l => g.grant.locations!.includes(locationScope(g.scopeKey, { ...scope, location: l })));
  }
  private targetPin(live: Live, deviceId: string): Pin {
    const state = this.deps.cloud.state();
    const pin = live.access.pins().find(p => p.deviceId === deviceId && p.deviceId !== live.access.device.deviceId);
    if (pin && state.status === 'connected' && state.machines.some(m => m.id === deviceId && m.status === 'trusted' && m.keyId === fingerprintOf(pin))) return pin;
    return refuse('NOT_VERIFIED', 'Verify that machine’s fingerprint first (Machines).');
  }
  /** The plan for one target, from fresh heads, the target's grant and its last shared inventory. */
  private async plan(live: Live, deviceId: string, itemIds?: string[]) {
    const round = this.round, client = live.client!;
    const check = () => { if (!this.current(live, client, round)) refuse('PREVIEW_STALE', 'The connection or library changed. Check again.'); };
    check();
    const grants = await client.receivedGrants();
    check();
    const g = grants.find(g => g.target.deviceId === deviceId) ?? null, catalog = await this.catalog(true), accountId = live.access.device.accountId;
    check();
    const heads = new Map<string, VerifiedHead>();
    if (catalog.library && live.releases) for (const head of await live.releases.heads(releaseLibraryId(accountId, catalog.library))) heads.set(head.itemKey, head);
    check();
    const trust = await this.checkTrust();
    check();
    const held = this.deps.cloud.machineInventory(deviceId);
    const inventory = held ? { generation: held.generation, payload: held.inventory, stale: held.stale || this.now() - held.inventory.reportedAt > 7 * 24 * 3600_000 } : null;
    const wanted = itemIds ? new Set(itemIds) : null;
    const grant = g ? {
      actions: g.grant.actions, locations: (() => { const open = this.openLocations(live, g); return open ? new Set(open) : null; })(),
      item: (libraryId: string, itemKey: string) => !g.grant.items || g.grant.items.includes(itemScope(g.scopeKey, { accountId, grantId: g.grant.grantId, libraryId, itemKey })),
    } : null;
    const rows = planInstalls({
      accountId, library: catalog.library, heads, online: Boolean(g?.lease && g.lease.expiresAt > client.serverNow()), grant, inventory, blocked: !trust.allowed,
      skills: catalog.skills.filter(s => !wanted || wanted.has(s.itemId)).map(s => ({ itemId: s.itemId, title: s.approved?.title ?? s.title, name: s.name, deleted: s.deleted, approved: s.approved ? { revision: s.approved.revision } : null })),
    });
    return { rows, grant: g, inventory, trust };
  }
  private async preview(input: z.infer<typeof args.preview>): Promise<PreviewView> {
    const live = this.requireClient(), client = live.client!, round = this.round;
    this.targetPin(live, input.deviceId);
    const retry = input.retryBatch ? this.view().batches.find(b => b.id === input.retryBatch && b.deviceId === input.deviceId) : null;
    const failed = new Set(retry?.entries.filter(e => e.action === 'skill.install' && e.status === 'failed' && e.retryable).map(e => e.key));
    if (input.retryBatch && !failed.size) return refuse('PREVIEW_STALE', 'There are no failed installs to retry.');
    const { rows, grant, inventory, trust } = await this.plan(live, input.deviceId, retry ? [...failed].map(k => k.slice(0, 36)) : input.itemIds);
    if (!this.current(live, client, round)) return refuse('PREVIEW_STALE', 'The connection or library changed.');
    if (retry) for (const row of rows) row.cells = row.cells.filter(c => failed.has(c.key));
    const t = token(), offers = new Map<string, NonNullable<PlanCell['offer']>>(), titles = new Map<string, string>();
    for (const row of rows) for (const cell of row.cells) { titles.set(cell.key, row.title); if (cell.status === 'eligible' && cell.offer) offers.set(cell.key, cell.offer); }
    for (const [key, consent] of this.consents) if (consent.expiresAt <= this.now()) this.consents.delete(key);
    this.consents.set(t, { token: t, live: live.key, grantId: grant?.grant.grantId ?? null, lease: grant?.lease?.lease ?? null, deviceId: input.deviceId, offers, titles, expiresAt: this.now() + PREVIEW_TTL_MS });
    return {
      token: t, deviceId: input.deviceId, name: this.machineName(input.deviceId), expiresAt: this.now() + PREVIEW_TTL_MS, online: Boolean(grant?.lease && grant.lease.expiresAt > client.serverNow()),
      grant: grant ? { actions: [...grant.grant.actions], expiresAt: grant.grant.expiresAt } : null,
      inventory: inventory ? { generation: inventory.generation, reportedAt: inventory.payload.reportedAt, stale: inventory.stale, facts: Boolean(inventory.payload.requests), complete: inventory.payload.complete } : null,
      writes: trust,
      rows: rows.map(r => ({ itemId: r.itemId, title: r.title, name: r.name, published: r.published, release: r.release, newerHere: r.newerHere, review: r.review, cells: r.cells.map(({ offer: _offer, ...cell }) => cell) })),
      eligible: offers.size,
    };
  }
  /**
   * Sends exactly the selected offers of a preview the person saw, each only if a fresh plan still offers exactly the same thing.
   * Everything else is listed with its reason. In batches of at most 50, one batch per call to Kiln Cloud.
   */
  private async send(input: z.infer<typeof args.send>) {
    const live = this.requireClient(), client = live.client!, round = this.round, consent = this.consents.get(input.token);
    if (!consent || consent.live !== live.key || consent.expiresAt <= this.now()) refuse('PREVIEW_STALE', 'This preview is out of date. Look at it again.');
    this.consents.delete(input.token);
    const trust = await this.checkTrust();
    if (!trust.allowed) refuse('REMOTE_WRITES_BLOCKED', trust.reason);
    if (!this.current(live, client, round)) return refuse('PREVIEW_STALE', 'The connection or library changed.');
    const target = this.targetPin(live, consent!.deviceId), keys = [...new Set(input.keys)];
    const itemIds = [...new Set(keys.map(k => k.slice(0, 36)))];
    const fresh = await this.plan(live, consent!.deviceId, itemIds);
    if (!fresh.trust.allowed || !this.current(live, client, round) || consent!.expiresAt <= this.now() || fresh.grant?.grant.grantId !== consent!.grantId || fresh.grant?.lease?.lease !== consent!.lease)
      return refuse('PREVIEW_STALE', 'The connection or permission changed. Preview again.');
    const cells = new Map(fresh.rows.flatMap(r => r.cells.map(c => [c.key, { cell: c, title: r.title }] as const)));
    const batch: Batch = { id: token(), deviceId: consent!.deviceId, startedAt: this.now(), entries: [] };
    const offers: { key: string; offer: Parameters<RequestClient['prepare']>[0][number] }[] = [];
    for (const key of keys) {
      const before = consent!.offers.get(key), now = cells.get(key), title = now?.title ?? consent!.titles.get(key) ?? 'Skill', loc = key.slice(37) as RequestLocation;
      const entry: BatchEntry = { op: null, key, itemId: key.slice(0, 36), title, location: loc, action: 'skill.install', local: null };
      if (!before) entry.local = { status: 'skipped-here', reason: 'not-previewed' };
      else if (!now || now.cell.status !== 'eligible' || !sameOffer(before, now.cell.offer)) entry.local = { status: 'skipped-here', reason: now?.cell.status === 'eligible' ? 'changed' : now?.cell.reason ?? 'changed' };
      else { entry.local = { status: 'sending', reason: '' }; offers.push({ key, offer: { action: 'skill.install', target, location: loc, ...before } }); }
      batch.entries.push(entry);
    }
    this.addBatch(batch);
    await this.dispatch(live, client, batch, offers, consent);
    return this.view();
  }
  /** Asks one machine to report its inventory again (no consent token: it changes nothing there without its own confirmation). */
  private async requestRefresh(deviceId: string) {
    const live = this.requireClient(), client = live.client!, target = this.targetPin(live, deviceId);
    if (!this.current(live, client, this.round)) return refuse('NOT_CONNECTED', 'Connect to Kiln Cloud to ask for a refresh.');
    const inventory = this.deps.cloud.machineInventory(deviceId);
    const batch: Batch = { id: token(), deviceId, startedAt: this.now(), entries: [{ op: null, key: `refresh:${deviceId}`, itemId: null, title: 'Refresh inventory', location: null, action: 'inventory.refresh', local: { status: 'sending', reason: '' } }] };
    this.addBatch(batch);
    await this.dispatch(live, client, batch, [{ key: `refresh:${deviceId}`, offer: { action: 'inventory.refresh', target, inventory: inventory?.generation ?? null } }]);
    return this.view();
  }
  private addBatch(batch: Batch) {
    if (!this.memory) return;
    this.memory.batches = [batch, ...this.memory.batches].slice(0, BATCH_MAX);
    this.changed();
  }
  private async dispatch(live: Live, client: RequestClient, batch: Batch, offers: { key: string; offer: Parameters<RequestClient['prepare']>[0][number] }[], consent?: Consent) {
    const round = this.round;
    const valid = () => this.current(live, client, round) && (!consent || (consent.expiresAt > this.now() && !!this.trust?.allowed));
    const entry = (key: string) => batch.entries.find(e => e.key === key)!;
    for (let i = 0; i < offers.length; i += REQUEST_LIMITS.maxBatch) {
      const chunk = offers.slice(i, i + REQUEST_LIMITS.maxBatch);
      try {
        if (!valid()) throw new RemoteError('PREVIEW_STALE', 'The preview expired.');
        const prepared = await client.prepare(chunk.map(c => c.offer));
        if (!valid() || (consent && prepared.requests.some(r => r.envelope.lease !== consent.lease || r.envelope.grantId !== consent.grantId)))
          throw new RemoteError('PREVIEW_STALE', 'The permission or connection changed.');
        for (const skip of prepared.skipped) { const c = chunk.find(x => x.offer === skip.offer); if (c) entry(c.key).local = { status: 'skipped-here', reason: skip.reason }; }
        const byOp = new Map(prepared.requests.map((r, n) => [r.op, chunk.filter(c => !prepared.skipped.some(s => s.offer === c.offer))[n]]));
        for (const [op, c] of byOp) if (c) entry(c.key).op = op;
        const results = await client.send(prepared, valid);
        for (const result of results) {
          const c = byOp.get(result.op);
          if (!c) continue;
          entry(c.key).local = result.accepted ? null : { status: 'skipped-here', reason: result.refused };
        }
      } catch (error) {
        const code = error instanceof RemoteError ? error.code : asRequestError(error).code;
        for (const c of chunk) if (entry(c.key).local?.status === 'sending') entry(c.key).local = { status: 'skipped-here', reason: code === 'UNAVAILABLE' ? 'offline' : code };
      }
      this.changed();
    }
    if (this.live === live) void this.refreshHeld(live);
  }
  private onOutbox(live: Live, views: SenderView[]) {
    if (this.live !== live) return;
    let verified = false;
    for (const view of views) {
      const before = live.outbox.get(view.op);
      if (view.status === 'verified' && before?.status !== 'verified') verified = true;
      live.outbox.set(view.op, view);
    }
    // Rebuild history after a restart from the signed outbox and this device's protected ledger, never from a fresh offer.
    const batches = this.memory?.batches ?? [], known = new Set(batches.flatMap(b => b.entries.map(e => e.op)));
    for (const v of views) {
      if (known.has(v.op) || this.dismissed.has(v.op) || !v.sent || v.sent.envelope.libraryEpoch !== live.epoch) continue;
      const p = v.sent.payload, install = p.action === 'skill.install';
      let batch = batches.find(b => b.id === v.batch && b.deviceId === v.target);
      if (!batch) {
        batch = { id: v.batch, deviceId: v.target, startedAt: v.createdAt, entries: [] };
        batches.push(batch);
      }
      batch.entries.push({ key: install ? `${p.release.item}:${p.location}` : `refresh:${v.target}`, op: v.op, itemId: install ? p.release.item : null,
        title: install ? `Revision ${short(p.release.revision)}` : 'Refresh inventory', location: install ? p.location : null, action: p.action, local: null });
    }
    batches.sort((a, b) => b.startedAt - a.startedAt);
    // A machine changed: read the inventories again (debounced).
    if (verified && !this.refreshTimer) this.refreshTimer = setTimeout(() => { this.refreshTimer = null; if (this.live === live && live.access.online()) void this.deps.cloud.refresh().catch(() => {}); }, 1500);
    this.refreshTimer?.unref?.();
    this.changed();
  }
  private async cancel(op: string) {
    const live = this.requireClient();
    await live.client!.cancel(op).catch(error => refuse(asRequestError(error).code, 'That request can’t be cancelled now: it may already be applying.'));
    return this.view();
  }
  private async cancelBatch(id: string) {
    const live = this.requireClient(), batch = this.memory?.batches.find(b => b.id === id);
    if (!batch) return this.view();
    const client = live.client!, round = this.round;
    for (const e of batch.entries) {
      if (!this.current(live, client, round)) break;
      if (e.op && live.outbox.get(e.op)?.cancellable) await client.cancel(e.op).catch(() => {});
    }
    return this.view();
  }
  private dismissBatch(id: string) {
    if (this.memory) {
      const batch = this.memory.batches.find(b => b.id === id);
      if (batch && this.view().batches.find(b => b.id === id)?.done) {
        for (const e of batch.entries) if (e.op) this.dismissed.add(e.op);
        this.memory.batches = this.memory.batches.filter(b => b !== batch);
      }
    }
    return this.view();
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // The view

  private requireClient(): Live {
    const live = this.ensure();
    if (!live) return refuse('NOT_CONNECTED', 'Connect this machine to Kiln Cloud first.');
    if (live.store.problem) return refuse('UNAVAILABLE', `Kiln can’t keep remote request settings safely here: ${live.store.problem}`);
    if (!live.client) return refuse('NOT_CONNECTED', 'Waiting for Kiln Cloud. Try again in a moment.');
    return live;
  }
  view(): RemoteView {
    const live = this.closed ? null : this.ensure();
    const base: RemoteView = { status: 'off', reason: 'Add this machine to Kiln Cloud to use remote requests.', enabled: false, online: false, receiver: { state: 'disabled', reason: null }, writes: this.trust, gateOpen: this.deps.gate.epoch !== 0, issued: [], held: [], incoming: [], recent: [], batches: [], targets: [], notice: this.notice };
    if (!live) return base;
    if (live.store.problem) return { ...base, status: 'unavailable', reason: `Kiln can’t keep remote request settings safely here: ${live.store.problem}` };
    const state = this.deps.cloud.state(), machines = new Map(state.status === 'connected' ? state.machines.map(m => [m.id, m.name]) : []);
    const names = (id: string) => machines.get(id) ?? 'Another machine';
    const now = live.client ? live.client.serverNow() : this.now();
    const issued = (live.client ? live.client.issuedGrants() : this.storedGrants(live).filter(g => g.revokedAt === null && g.grant.expiresAt > now)).map((g): GrantView => ({
      grantId: g.grant.grantId, deviceId: g.sender.deviceId, name: names(g.sender.deviceId), keyId: fingerprintOf(g.sender), actions: [...g.grant.actions],
      locations: g.locations ? g.locations.map(l => {
        const mapping = live.store.mapping(g.grant.grantId), target = this.catalogCache?.value.targets.find(t => t.location === l && t.targetId === mapping?.targets[l] && t.mapping === mapping?.places?.[l]);
        return { location: l, name: target ? targetLabel(target) : locationName(l) };
      }) : null, expiresAt: g.grant.expiresAt, confirmed: g.confirmed,
    }));
    const held = live.held.filter(g => g.grant.expiresAt > now).map((g): HeldGrantView => ({ deviceId: g.target.deviceId, actions: [...g.grant.actions], locations: this.openLocations(live, g), restricted: Boolean(g.grant.items), expiresAt: g.grant.expiresAt, online: Boolean(live.access.online() && g.lease && g.lease.expiresAt > now) }));
    const incoming = [...live.incoming.values()].map((c): IncomingView => {
      const r = c.request, p = c.proposal;
      return {
        op: c.op, action: r.action, from: { deviceId: r.sender.deviceId, name: names(r.sender.deviceId), keyId: fingerprintOf(r.sender) }, phase: c.phase, note: c.note, expiresAt: r.expiresAt,
        install: r.payload.action !== 'skill.install' ? null : {
          itemId: r.payload.release.item, title: p?.title ?? c.title ?? 'Skill', revision: r.payload.release.revision, releaseId: r.payload.release.releaseId,
          location: r.payload.location, locationName: c.destination ?? locationName(r.payload.location), folder: p?.folder ?? null, operation: p?.operation ?? null, replaces: p?.replaces?.revision ?? null,
          intent: c.phase === 'ready' ? c.intent : null, files: c.files, totalBytes: p?.totalBytes ?? 0,
          scripts: c.files.filter(f => f.script && f.change !== 'same').length, natives: c.files.filter(f => f.native && f.change !== 'same').length,
          invocation: p ? { before: p.invocation.before ? { claude: p.invocation.before.claude, codex: p.invocation.before.codex } : null, after: { claude: p.invocation.after.claude, codex: p.invocation.after.codex } } : null,
        },
      };
    });
    const batches = (this.memory?.batches ?? []).map((b): BatchView => {
      const entries = b.entries.map((e): BatchEntryView => {
        const v = e.op ? live.outbox.get(e.op) : undefined;
        if (e.local && !v) return { op: e.op, key: e.key, title: e.title, location: e.location, action: e.action, status: e.local.status, reason: e.local.reason || null, detail: null, cancellable: false, retryable: false };
        if (!v) return { op: e.op, key: e.key, title: e.title, location: e.location, action: e.action, status: 'sent', reason: null, detail: null, cancellable: true, retryable: false };
        const payload = v.result?.payload;
        const result = v.result && v.sent && payload ? {
          completedAt: v.result.statement.completedAt, keyId: v.sent.envelope.targetKeyId,
          revision: payload.action === 'skill.install' ? payload.revision : null, rendered: payload.action === 'skill.install' ? payload.rendered : null,
          receiptDigest: payload.action === 'skill.install' ? payload.receipt : null, generation: payload.action === 'skill.install' ? payload.inventory : payload.generation,
        } : undefined;
        const detail = v.status !== 'verified' || !payload ? null : payload.action === 'skill.install' ? `Revision ${short(payload.revision)} installed in ${locationName(payload.location ?? '')} with a verified receipt.` : `Reported again (inventory ${payload.generation}).`;
        return { op: e.op, key: e.key, title: e.title, location: e.location, action: e.action, status: v.status, reason: v.reason, detail, result, cancellable: v.cancellable, retryable: v.status === 'failed' && !!result && v.retryable };
      });
      return { id: b.id, deviceId: b.deviceId, name: names(b.deviceId), startedAt: b.startedAt, entries, done: entries.every(e => !['sending', 'sent', 'received', 'applying'].includes(e.status)) };
    });
    const ready = Boolean(live.client);
    return {
      ...base, status: ready ? 'ready' : 'waiting', reason: ready ? '' : 'Waiting for Kiln Cloud.', enabled: live.store.enabled, online: live.access.online(),
      receiver: { state: live.receiver.state, reason: live.receiver.state === 'blocked' ? live.receiver.reason : null },
      issued, held, incoming, recent: this.memory?.recent ?? [], batches,
      targets: (this.catalogCache?.value.targets ?? []).filter(t => (REQUEST_LOCATIONS as readonly string[]).includes(t.location)).map(t => ({ targetId: t.targetId, location: t.location as RequestLocation, name: targetLabel(t) })),
    };
  }
}
