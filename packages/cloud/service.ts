/**
 * Kiln Cloud on the desktop, phase 1 (docs/KILN_CLOUD_PLAN.md): add this machine to the person's account, see their other
 * machines, and compare what each has in its personal skill locations. Read-only: nothing here installs, removes, commits or
 * runs anything, and no machine can ask another to.
 *
 * Runs in the Electron main process, which alone holds the device keys (vault.ts). The renderer gets `CloudState` (view.ts)
 * and asks for a few fixed actions (apps/desktop/main.ts `cloud.*`). The backend worker supplies this machine's inventory.
 *
 * Network: none in a build without a Cloud configuration, and none while signed out. Adding a machine talks to Convex over
 * HTTPS; once added, one live connection carries the device's subscriptions, authenticated by short device sessions. Every
 * session request is signed with the device key and this computer's time; a clock too far off gets a lasting error that says
 * so (and slow retries), never an unsigned request.
 *
 * What leaves the machine: public keys; the machine's label, platform and Kiln version, encrypted with the library key; and,
 * only once the person turns sharing on for this library, the encrypted inventory of the skills they chose. Manual sharing
 * needs the token of the preview the person saw. Guided setup replaces that choice with its exact managed items.
 *
 * Trust (trust.ts): fingerprints are derived here, never taken from the server. Trusting a machine pins exactly its keys; a newly
 * trusted machine uses the library key only after the person also confirms the fingerprint of the machine that trusted it.
 *
 * Every piece of asynchronous work belongs to one session (`generation`, bumped by connecting, signing out and removal) and,
 * for sharing, to one sharing choice (`shareEpoch`). Work that outlives its session or choice stops before its next step, so a
 * late answer can never write the previous account's keys, upload a previous library, undo a later opt-out or end a newer
 * session. Signing out ends the session first and only then tells Kiln Cloud, so its answer can't touch a machine added since.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import { CLOUD_LIMITS, CLOUD_PROTOCOL, DEVICE_AUDIENCE, canonical, envelopeDigest, payloadAad, readEnrollmentRequest, sha256Hex, utf8, type CanonicalValue } from '../protocol/cloud';
import { releaseItemKey, releaseLibraryId } from '../protocol/releases';
import { atomicWrite } from '../storage/files';
import { buildInventory, compareInventories, itemsByName, sharedUnder, skillKey, type CloudColumn, type CloudComparison, type ItemScope, type SkillLocation } from '../fleet/cloud-compare';
import { createDeviceSecrets, decryptPayload, encryptPayload, newLibraryKey, signEnvelope, signStatement, unwrapLibraryKey, wrapLibraryKey, type DeviceSecrets } from './crypto';
import { beginAnswer, challengeAnswer, clockSkewData, fleetAnswer, inventoryAnswer, inventorySchema, localInventorySchema, locationSchema, meAnswer, profileSchema, redeemAnswer, sessionAnswer, skillLocations, startAnswer, type DeviceProfile, type Fleet, type InventoryPayload, type LocalInventory, type Me } from './schemas';
import { admitterToConfirm, evaluateTrust, fingerprintOf, minimumEncryptGeneration, pinOf, samePin, usableEnvelopes, type Pin, type TrustView } from './trust';
import { cloudErrorCode, cloudErrorMessage, type CloudTransport } from './transport';
import { waitsForAccess } from './access';
import { Vault, deploymentKey, type DeviceRecord, type SecretBox } from './vault';
import { SignOutCleanup } from './cleanup';
import { KeyLifecycle, type LibraryAccess, type RecoveryIO } from './lifecycle';
import type { CloudMachine, CloudPreview, CloudSharing, CloudState } from './view';
import { requestFacts, type FactSource } from './remote-inventory';
import type { RequestDevice } from './requests';

import { resolveCloudConfig, type CloudConfig, type CloudOrigins } from './origins.mjs';
import { listenForEnrollment } from './enrollment-return';
import { DEFAULT_ACCESS, joinCode, limitReport, machineAccess, newerChoice, newMachines, nextChoice, openLimited, OPEN, plausibleChoice, type LimitedReport, type MachineAccess, type NewMachines } from './machine-access';
import { confirmAnswer, inspectAnswer, reportSchema } from './schemas';
export type { CloudConfig } from './origins.mjs';
/**
 * What the person is asked to compare, only while the account requires approval of new machines. admit: a machine waiting to join
 * (its own screen shows `code`); admitter: a machine this one doesn't know that renewed the library key; verify: a linked
 * machine nothing approved here leads to. `selfKeyId` is this machine's own fingerprint.
 */
export type TrustCheck = { kind: 'admit' | 'admitter' | 'verify'; keyId: string; code: string; addedAt: number; selfKeyId: string };
export type CloudOptions = {
  config: CloudConfig | null;
  /** `<private root>/cloud`: the vault and this device's (non-secret) Cloud settings, one pair per deployment. */
  folder: string;
  box: SecretBox;
  transport: (url: string) => CloudTransport;
  /** Opens a page of the account site in the system browser. */
  openUrl: (url: string) => Promise<void>;
  /** This machine's personal-location inventory, from the backend worker. */
  localInventory: () => Promise<unknown>;
  /** Asks the person, in a dialog the renderer cannot answer for them, to compare codes. */
  confirmTrust: (check: TrustCheck) => Promise<boolean>;
  /** Asks the person, the same way, before new machines may join without approval again. `waiting`: the codes of those that join at once. */
  confirmOpen?: (waiting: string[]) => Promise<boolean>;
  /** A machine joined the account by itself, for a notice. Display text from that machine: untrusted. */
  onJoined?: (machine: { id: string; name: string }) => void;
  /** A machine waits for approval in an account that requires it, for a notice. */
  onWaiting?: (machine: { id: string; code: string }) => void;
  platform: string;
  appVersion: string;
  onChange?: () => void;
  /** Desktop hint from access:status. The server always checks again. Removal never needs reporting access. */
  canReport?: (kind: 'presence' | 'inventory') => boolean;
  log?: (event: string, fields?: Record<string, unknown>) => void;
  now?: () => number;
  /** Timers, shortened by tests. */
  timing?: Partial<Timing>;
  /**
   * Remote requests (packages/cloud/remote.ts): while this machine accepts remote installs, what it says about where it wants its
   * shared skills. Added to the shared inventory only for skills and locations the sharing choice shares; null for nothing.
   */
  requestFacts?: () => FactSource[] | null;
} & RecoveryIO;
/** What remote requests need of this machine's session (main process only): never sent, logged or shown. */
export type RemoteAccess = CloudOrigins & {
  /** The session (`generation`): another one is another connection, account or machine. */
  session: number; transport: CloudTransport;
  /** This machine with both private keys. */
  device: RequestDevice;
  /** The machines this one verified (trust.ts), read live; empty once the session ends. */
  pins: () => readonly Pin[];
  /** Connected and authenticated now. */
  online: () => boolean;
  /** Still this session. */
  alive: () => boolean;
};
/**
 * `retryMs` is the first retry of a failed session request, doubling up to `maxRetryMs` (also the pace while the clock is off).
 * `noticeMs`: how long a notice waits: for the name of a machine that joined, or for this one to link a waiting machine by itself.
 */
type Timing = { pollMs: number; heartbeatMs: number; publishDelayMs: number; retryMs: number; maxRetryMs: number; syncRetryMs: number; noticeMs: number };

const nameSharing = z.object({
  enabled: z.boolean(),
  /** The library (DeploymentService.cloudInventory `scope`) the choice was made for; nothing from another library is shared. */
  scope: z.string().nullable(),
  locations: z.array(locationSchema).max(4),
  skills: z.array(z.string().max(100)).max(5000),
  excluded: z.array(z.string().max(100)).max(5000),
  later: z.boolean(),
  /** When the inventory last reached Kiln Cloud; null while nothing of this machine's is there. */
  sharedAt: z.number().nullable(),
});
const nameSettings = z.object({
  schemaVersion: z.literal(2),
  name: z.string().trim().min(1).max(80),
  sharing: nameSharing,
  /** Kiln Cloud may hold an inventory that must be deleted (sharing off or paused); retried until it succeeds. */
  removalPending: z.boolean(),
  /** Inventory generations only grow, so a delayed upload never replaces a newer one. */
  inventoryGeneration: z.number().int().nonnegative(),
  /** What was last shared (without its time), so an unchanged inventory is not uploaded again. */
  sharedDigest: z.string(),
  sharedKeyGeneration: z.number().int().nonnegative(),
  /** The choice (`choiceDigest`) the shared inventory was made under: a changed choice isn't "shared" until its upload is done. */
  sharedChoice: z.string().default(''),
});
const unnamed = 'Unnamed machine';
const localKey = z.string().regex(/^[a-f0-9]{64}$/);
const deviceKey = z.string().min(1).max(64);
const settingsSchema = nameSettings.extend({
  schemaVersion: z.literal(3),
  // Marker only. GuidedSync must supply the current selection again after every restart.
  guided: z.literal(true).optional(),
  // This version wrote `linksSchema` beside it. An older Kiln drops the mark, so its settings are told apart from a lost file.
  links: z.literal(true).optional(),
  sharing: nameSharing.extend({
    scope: localKey.nullable(), library: localInventorySchema.shape.library,
    // Only these scope-bound keys decide consent. The folder names above are display labels, never a fallback.
    items: z.array(localKey), excludedItems: z.array(localKey),
  }),
});
/** What this machine keeps about the others. Not in the settings above, which an older Kiln writes back without what it doesn't know. */
const linksSchema = z.object({
  schemaVersion: z.literal(1),
  /** The account's choice about approving new machines, as this machine last saw or made it (machine-access.ts). */
  newMachines,
  /** What each other machine may do to this one. */
  access: z.record(deviceKey, machineAccess),
  /** Machines that joined later: ones a notice was shown for, and ones whose access the person has seen. */
  announced: z.array(deviceKey).max(500),
  seen: z.array(deviceKey).max(500),
  /** Waiting machines the person chose not to approve. */
  notApproved: z.array(deviceKey).max(500),
});
type Links = z.infer<typeof linksSchema>;
const defaultLinks = (): Links => ({ schemaVersion: 1, newMachines: OPEN, access: {}, announced: [], seen: [], notApproved: [] });
type Settings = z.infer<typeof settingsSchema>;
/** Neither generation of name-only consent can establish which item used a name at the time. */
const legacySettingsSchema = z.object({
  schemaVersion: z.literal(1), name: z.string().trim().min(1).max(80),
  sharing: z.object({ enabled: z.boolean(), locations: z.array(locationSchema).max(4), excluded: z.array(z.string().max(100)).max(5000), sharedAt: z.number().nullable() }),
  inventoryGeneration: z.number().int().nonnegative(),
});
function parseSettings(value: unknown): Settings {
  const old = z.discriminatedUnion('schemaVersion', [legacySettingsSchema, nameSettings]).safeParse(value);
  if (!old.success) return settingsSchema.parse(value);
  const { name, sharing, inventoryGeneration } = old.data;
  const settings = defaultSettings(name);
  settings.inventoryGeneration = inventoryGeneration;
  settings.sharing = { ...settings.sharing, enabled: sharing.enabled, locations: sharing.locations, sharedAt: sharing.sharedAt };
  settings.removalPending = sharing.enabled || sharing.sharedAt !== null || (old.data.schemaVersion === 2 && old.data.removalPending);
  return settings;
}
const defaultSettings = (name: string): Settings => ({ schemaVersion: 3, name, sharing: { enabled: false, scope: null, library: null, locations: [], skills: [], excluded: [], items: [], excludedItems: [], later: false, sharedAt: null }, removalPending: false, inventoryGeneration: 0, sharedDigest: '', sharedKeyGeneration: 0, sharedChoice: '' });
const choiceDigest = (s: Settings['sharing']) => sha256Hex(canonical({ scope: s.scope, library: s.library, locations: [...s.locations].sort(), items: [...s.items].sort(), excludedItems: [...s.excludedItems].sort(), later: s.later }));
const sameLibrary = (s: Settings['sharing'], local: LocalInventory) => s.scope === local.scope && s.library === local.library;
const itemKey = (scope: string, item: string) => sha256Hex(`kiln-report-item/1\n${scope}\n${item}`);
const managedIds = z.array(z.string().uuid());

/** An external folder can be attributed by name alone. Only a Kiln-owned copy of an approved item can
 * appear in a guided report. A newer draft's title is already withheld by DeploymentService.cloudInventory. */
function guidedCopies(local: LocalInventory) {
  const approved = new Set(local.skills.filter(skill => skill.approved).map(skill => skill.item));
  return local.copies.filter(copy => copy.state !== 'external' && copy.approved && approved.has(copy.item));
}

/** Use the same identity for a guided row and an older UUID row in the live comparison. Keep the original
 * decrypted inventory unchanged for legacy remote requests, whose install facts require a UUID. */
function compareReports(account: string, columns: CloudColumn[], local: Pick<LocalInventory, 'library' | 'skills'>) {
  if (!columns.some(c => c.inventory?.skills.some(s => s.item?.length === 64))) return compareInventories(columns, local);
  const keys = new Map<string, string>();
  function key(library: string, item: string) {
    if (item.length === 64) return item;
    const id = library + item;
    if (!keys.has(id)) keys.set(id, releaseItemKey(account, library, item));
    return keys.get(id)!;
  }
  const keyed = columns.map(column => {
    const inv = column.inventory, lib = inv?.library;
    if (!lib) return column;
    const skills = inv.skills.map(s => ({ ...s, item: s.item && key(lib, s.item) }));
    const excluded = column.excluded?.map(s => typeof s === 'string' ? s : { ...s, item: key(lib, s.item) });
    return { ...column, inventory: { ...inv, skills }, excluded };
  });
  const lib = local.library;
  return compareInventories(keyed, lib ? { library: lib, skills: local.skills.map(s => ({ ...s, item: key(lib, s.item) })) } : local);
}

/** Resolve before the wire format can drop local IDs. A remote grant may also cover an explicitly wanted first
 * install in a shared location. Under "later" allow those additions, never the whole catalog or an unseen namesake. */
function reportScope(s: Settings['sharing'], local: LocalInventory, facts?: FactSource[] | null): ItemScope | null {
  if (!s.enabled || !sameLibrary(s, local)) return null;
  const chosen = new Set(s.items), excluded = new Set(s.excludedItems), items = new Set<string>();
  const candidates = new Set(local.copies.filter(c => s.locations.includes(c.location)).map(c => c.item));
  if (facts && s.later) {
    const wanted = new Set(facts.filter(f => f.wanted.some(l => s.locations.includes(l))).map(f => f.item));
    const owners = itemsByName([...local.skills, ...local.copies]);
    for (const skill of local.skills) if (wanted.has(skill.item) && owners.get(skillKey(skill.name))?.size === 1) candidates.add(skill.item);
  }
  for (const item of facts ? new Set([...candidates, ...local.skills.map(skill => skill.item)]) : candidates) {
    const key = itemKey(local.scope, item);
    if (!excluded.has(key) && (chosen.has(key) || (s.later && candidates.has(item)))) items.add(item);
  }
  return { locations: s.locations, items };
}

export const nameSchema = z.string().trim().min(1, 'Name this machine.').max(80);
/** New callers return opaque preview keys. A bare folder name must resolve uniquely in that exact preview. */
const selection = z.union([z.strictObject({ key: z.string().min(1).max(64) }), z.string().min(1).max(100)]);
export const sharingSchema = z.object({
  enabled: z.boolean(),
  locations: z.array(locationSchema).max(4),
  /** Skills chosen in the preview; skills unticked there. */
  skills: z.array(selection).max(5000).default([]),
  excluded: z.array(selection).max(5000).default([]),
  /** Share skills that appear in these locations later too (unless unticked here). */
  later: z.boolean().default(false),
  /** The `CloudPreview.token` of the preview the choice was made in; needed to turn sharing on or change it, not to stop. */
  token: z.string().max(64).optional(),
});

type Phase = 'unconfigured' | 'unavailable' | 'recovery' | 'signedOut' | 'enrolling' | 'connecting' | 'pending' | 'confirm' | 'connected';
/**
 * `expiresAt` is on this computer's clock (the request's lifetime from when it started), so a clock that is off neither ends
 * it early nor shows the wrong time; the server enforces its own. `timer`/`polling`: the one poll loop. `openFailed`: the
 * browser couldn't be opened, so the page's link is shown to open by hand.
 */
export type AccountConfirmation = (accountHint: string, signal: AbortSignal) => Promise<boolean>;
type Handoff = {
  stage: 'browser' | 'confirming' | 'adding'; confirm: AccountConfirmation; controller: AbortController;
  returnTo?: { port: number; state: string }; accountHint?: string;
};
type Enrollment = {
  request: string; keyId: string; expiresAt: number; secrets: DeviceSecrets; name: string;
  timer?: ReturnType<typeof setTimeout>; deadline?: ReturnType<typeof setTimeout>; polling: boolean; openFailed: boolean;
} & ({ handoff: Handoff; code?: never } | { handoff?: never; code: string });
const enrollmentTimeout = 'Adding this machine timed out. Start again when you’re ready.';
const enrollmentMismatch = 'Kiln couldn’t verify this sign-in. Start again in Kiln.';
/**
 * What the person was shown in the sharing dialog (`preview`): the session and library it was for, and the locations and skills
 * (by local identity, with the folders each is in) a choice made from it may name. One at a time; spent by `share`, and
 * dropped when the library changes, sharing stops or the session ends.
 */
type OfferedCopy = Pick<LocalInventory['copies'][number], 'item' | 'name' | 'location'>;
type Offer = { token: string; generation: number; accountId: string; scope: string; library: string | null; libraryEpoch: number; locations: SkillLocation[]; copies: OfferedCopy[]; keys: Map<string, string> };
/** One connected session: work started under it uses its transport and stops once the session is gone. */
type Session = { generation: number; transport: CloudTransport; record: DeviceRecord };
type SyncOutcome = 'shared' | 'unchanged' | 'waiting' | 'paused' | 'off' | 'stopped';

/** A report older than this is shown as stale and never counts towards "matching". */
const STALE_REPORT_MS = 7 * 24 * 3_600_000;

export class CloudError extends Error { constructor(readonly code: string, message: string) { super(message); } }
const stalePreview = (why = 'What this machine would share changed since the list was shown.') => new CloudError('PREVIEW_STALE', `${why} Nothing was changed; review the list again.`);

/** Resolve against the offer only. Never look a name up in a newer inventory. */
function resolveChoice(offer: Offer, value: z.infer<typeof sharingSchema>) {
  if (value.locations.some(l => !offer.locations.includes(l))) throw stalePreview();
  const visible = offer.copies.filter(c => value.locations.includes(c.location));
  const items = new Set(visible.map(c => c.item)), byName = itemsByName(visible);
  const resolve = (choice: z.infer<typeof selection>) => {
    const matches = typeof choice === 'string' ? byName.get(skillKey(choice)) : undefined;
    const item = typeof choice !== 'string' ? offer.keys.get(choice.key) : matches?.size === 1 ? [...matches][0] : undefined;
    if (!item || !items.has(item)) throw stalePreview('That choice doesn’t identify one skill in the list.');
    return item;
  };
  const chosen = new Set(value.skills.map(resolve));
  if (value.excluded.map(resolve).some(item => chosen.has(item))) throw stalePreview('The same skill was chosen and left out.');
  return { visible, chosen };
}

/** Reordering and changes to the files of the same item are fine. A different item, folder or location needs review,
 * even with later enabled. Later starts after the choice is saved. */
const listedCopies = (copies: OfferedCopy[]) => copies.map(c => JSON.stringify([c.item, c.name, c.location])).sort().join('\n');

/** `offsetMs`: this computer's time minus Kiln Cloud's (positive: fast), or null when the server didn't say. */
function clockMessage(offsetMs: number | null) {
  const fix = 'Set the date and time automatically in the system settings. Kiln tries again when you come back to it, or choose Check again.';
  if (offsetMs === null) return `Kiln Cloud didn’t accept this computer’s clock, so it can’t connect. ${fix}`;
  const minutes = Math.max(1, Math.round(Math.abs(offsetMs) / 60_000)), unit = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const amount = minutes < 90 ? unit(minutes, 'minute') : minutes < 48 * 60 ? unit(Math.round(minutes / 60), 'hour') : unit(Math.round(minutes / 1440), 'day');
  return `This computer’s clock is about ${amount} ${offsetMs > 0 ? 'fast' : 'slow'}, so Kiln Cloud can’t connect. ${fix}`;
}

export class CloudService {
  private phase: Phase;
  private reason = '';
  private notice = '';
  private error = '';
  /** This deployment's keys exist on disk (shown while protected storage is unavailable). */
  private stored = false;
  private vault: Vault | null;
  private readonly cleanup: SignOutCleanup | null;
  private leaving = false;
  private record: DeviceRecord | null = null;
  private settings: Settings | null = null;
  private transport: CloudTransport | null = null;
  private active: Session | null = null;
  private enrollment: Enrollment | null = null;
  private stops: (() => void)[] = [];
  private fleetStop: (() => void) | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private token: { token: string; expiresAt: number; generation: number } | null = null;
  private online = false;
  private authenticated = false;
  private me: Me | null = null;
  private fleet: Fleet | null = null;
  private trustView: TrustView | null = null;
  /** Library keys by generation. `encrypt`: opened from a pinned, unremoved device; otherwise only for reading older data. */
  private keys = new Map<number, { key: string; encrypt: boolean }>();
  private keysVersion = 0;
  /** The machine that wrapped this one's current key, waiting for the person to confirm its fingerprint. */
  private admitter: Pin | null = null;
  /** Signing keys the person declined to confirm in this session. */
  private declined = new Set<string>();
  private inventories = new Map<string, { generation: number; keyGeneration: number; data: string }>();
  /** Reports sealed to some machines only, opened here. null: being opened, or it can't be. */
  private limited = new Map<string, InventoryPayload | null>();
  private decrypted = new Map<string, unknown>();
  private decryptedVersion = -1;
  private reading = new Set<string>();
  private vouching = new Set<string>();
  private linking = false;
  /** The linked machines at the last fleet update. */
  private listed = '';
  /** Why a machine that signed in couldn't be linked, shown until it is or it is gone. */
  private linkIssue = '';
  private linkRetry: ReturnType<typeof setTimeout> | null = null;
  private profileRetry: ReturnType<typeof setTimeout> | null = null;
  /** The other machines couldn't be told this one's choice about new machines yet. */
  private unsent = false;
  /** Machines whose notice waits, and whether it has waited long enough (`waited`). */
  private waits = new Map<string, boolean>();
  private links = defaultLinks();
  private local: LocalInventory | null = null;
  private localSeq = 0;
  private comparison: CloudComparison | null = null;
  private busy = { establish: false, rotate: false, profile: false };
  private again = { rotate: false, profile: false };
  /** The key being established or renewed right now; trusting a machine waits for it. */
  private keyWork: Promise<void> | null = null;
  private generation = 0;
  private shareEpoch = 0;
  private guided: { ids: string[]; libraryId?: string | null } | null = null;
  private switchingLibrary = false;
  /** Bumped whenever this machine starts using another library; a read of the local inventory started before is stale. */
  private libraryEpoch = 0;
  private previewSeq = 0;
  private offer: Offer | null = null;
  /** Why no session could be opened (a clock far off, keys refused), shown until one is; empty while offline or fine. */
  private authIssue = '';
  private authFailures = 0;
  private authTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAuthAt = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private queued: Promise<SyncOutcome> | null = null;
  private queuedForce = false;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;
  private readonly timing: Timing;
  /** The recovery key, recovering or starting over, and older keys and signers from key history (lifecycle.ts). */
  private readonly lifecycle: KeyLifecycle;

  private readonly origins: CloudOrigins | null;
  constructor(private options: CloudOptions) {
    // No caller, environment change or later server selection can redirect an existing session.
    const config = this.origins = options.config ? resolveCloudConfig(options.config) : null;
    this.now = options.now ?? Date.now;
    this.timing = { pollMs: 2000, heartbeatMs: CLOUD_LIMITS.heartbeatMs, publishDelayMs: 4000, retryMs: 5000, maxRetryMs: 300_000, syncRetryMs: 30_000, noticeMs: 20_000, ...options.timing };
    this.vault = config ? new Vault(options.folder, options.box, config) : null;
    this.cleanup = this.vault ? new SignOutCleanup(this.vault) : null;
    this.phase = config ? 'signedOut' : 'unconfigured';
    this.lifecycle = new KeyLifecycle({
      server: config?.convexUrl ?? '', accountUrl: config?.accountUrl ?? '', deployment: config ? deploymentKey(config.convexUrl) : '',
      io: { saveRecoveryFile: options.saveRecoveryFile, chooseRecoveryFile: options.chooseRecoveryFile, confirmFreshStart: options.confirmFreshStart },
      openUrl: url => options.openUrl(url),
      session: () => this.session(), alive: s => this.alive(s), phase: () => this.phase, me: () => this.me, fleet: () => this.fleet, view: () => this.trustView,
      held: generation => this.keys.get(generation), heldGenerations: () => [...this.keys.keys()], encryptionKey: () => this.encryptionKey(),
      saveRecord: generation => this.saveRecord(generation), changed: () => this.changed(), log: (event, fields) => this.log(event, fields),
      historyRead: () => { this.keysVersion++; this.reviewFleet(this.generation); },
      watchError: (generation, error) => this.onWatchError(generation, error), fail: (code, message) => { throw new CloudError(code, message); },
    });
  }

  private get config() { return this.origins!; }
  private log(event: string, fields?: Record<string, unknown>) { this.options.log?.(`cloud.${event}`, fields); }
  private changed() { this.comparison = null; this.options.onChange?.(); }
  /** Timers never keep the process alive on their own (the app, or a test, decides when it ends). */
  private later(ms: number, run: () => void) { const timer = setTimeout(() => { this.timers.delete(timer); run(); }, ms); timer.unref?.(); this.timers.add(timer); return timer; }
  private session() { return this.active; }
  private alive(s: Session) { return s === this.active; }
  /** Only sign-out keeps the underlying connection for retirement. Existing clients, retries and queued
   * subscription callbacks lose it immediately, even if the server takes seconds to answer. */
  private sessionTransport(raw: CloudTransport, generation: number): CloudTransport {
    const live = () => generation === this.generation && this.transport === raw;
    const check = () => { if (!live()) throw new CloudError('CLOUD_STATE', 'This Kiln Cloud session has ended.'); };
    const request = async (run: () => Promise<unknown>) => { check(); const result = await run(); check(); return result; };
    return {
      call: (kind, name, args) => request(() => raw.call(kind, name, args)),
      mutation: (name, args) => request(() => raw.mutation(name, args)),
      query: (name, args) => request(() => raw.query(name, args)),
      watch(name, args, value, error) {
        check();
        return raw.watch(name, args, v => { if (live()) value(v); }, e => { if (live()) error(e); });
      },
      onConnection(callback) { check(); return raw.onConnection(up => { if (live()) callback(up); }); },
      setAuth(fetch, changed) { check(); raw.setAuth(o => live() ? fetch(o) : Promise.resolve(null), v => { if (live()) changed(v); }); },
      close: async () => { if (live()) await raw.close(); },
    };
  }
  private stale(): never { throw new CloudError('CLOUD_STATE', 'Kiln Cloud changed meanwhile. Nothing was sent; try again.'); }

  /**
   * Picks up a stored device. Makes no network call unless this machine was added to an account before. Never deletes anything:
   * keys that can't be read now are kept for the person to try again or forget (state `unavailable` or `recovery`).
   */
  start() {
    if (!this.vault || this.leaving || ['connecting', 'pending', 'confirm', 'connected', 'enrolling'].includes(this.phase)) return;
    if (this.cleanup!.blocked()) {
      this.phase = 'signedOut';
      this.notice ||= 'Signed out here. If this machine is still listed, remove it on the account site.';
      this.changed();
      return;
    }
    const loaded = this.vault.load();
    this.stored = loaded.kind !== 'none';
    if (loaded.kind === 'none') { this.phase = 'signedOut'; return; }
    if (loaded.kind === 'locked') { this.phase = 'unavailable'; this.reason = `${loaded.reason} This machine’s Kiln Cloud keys are kept; unlock the keyring and try again.`; this.changed(); return; }
    if (loaded.kind === 'unreadable') { this.phase = 'recovery'; this.reason = loaded.reason; this.changed(); return; }
    this.record = loaded.record;
    // Lost or damaged settings never cost the keys: a default label, and sharing off until the person chooses again.
    const settings = this.readSettings();
    this.settings = settings ?? defaultSettings(`${({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' } as Record<string, string>)[this.options.platform] ?? 'This'} machine`);
    this.links = this.readLinks(Boolean(settings && !settings.links));
    try { this.writeSettings(); } catch { this.log('settings.saveFailed'); }
    this.reason = ''; this.notice = '';
    this.connect();
  }
  /** After a locked keyring or unreadable keys: read them again. */
  retry() {
    this.requirePhase(['unavailable', 'recovery']);
    this.phase = 'signedOut';
    this.start();
    return this.state();
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // What the renderer sees

  state(): CloudState {
    switch (this.phase) {
      case 'unconfigured': return { status: 'unconfigured' };
      case 'unavailable': return { status: 'unavailable', reason: this.reason, stored: this.stored };
      case 'recovery': return { status: 'recovery', reason: this.reason };
      case 'signedOut': {
        const notice = [this.notice, this.cleanup?.warning].filter(Boolean).join(' ');
        return { status: 'signedOut', ...(notice ? { notice } : {}), ...(this.cleanup?.token ? { cleanupToken: this.cleanup.token } : {}) };
      }
      case 'enrolling': {
        const e = this.enrollment!;
        const base = { status: 'enrolling' as const, keyId: e.keyId, expiresAt: e.expiresAt, name: e.name };
        if (e.handoff) return { ...base, handoff: e.handoff.stage, ...(this.error ? { error: this.error } : {}) };
        const error = this.error || (e.openFailed ? 'Kiln couldn’t open your browser. Open the link below in a browser yourself, or choose Open the page again.' : '');
        return { ...base, code: e.code, ...(e.openFailed ? { link: this.enrollUrl(e.request).href } : {}), ...(error ? { error } : {}) };
      }
      case 'connecting': return { status: 'connecting', ...this.member() };
      case 'pending': return { status: 'pending', ...this.member(), code: joinCode(this.selfKeyId()), ...this.lifecycle.pendingView() };
      case 'confirm': return { status: 'confirm', ...this.member(), admitter: { id: this.admitter!.deviceId, keyId: fingerprintOf(this.admitter!) } };
      case 'connected': return { status: 'connected', ...this.member(), ready: Boolean(this.encryptionKey()), machines: this.machines(), approval: this.links.newMachines.approval, ...(this.linksByItself() ? {} : { asking: true as const }), ...(this.unsent ? { approvalUnsent: true as const } : {}), comparison: this.compare(), ...this.lifecycle.connectedView() };
    }
  }
  /** What every state of a machine in the account shows. A session problem (`authIssue`) comes before anything else. */
  private member() {
    const error = this.authIssue || this.error || this.linkIssue;
    return { account: this.record!.accountHint, keyId: this.selfKeyId(), name: this.settings!.name, online: this.online && this.authenticated, sharing: this.sharing(), ...(error ? { error } : {}) };
  }
  private selfPin(): Pin { const r = this.record!; return { deviceId: r.deviceId, signingKey: r.secrets.signing.x, encryptionKey: r.secrets.encryption.x }; }
  private selfKeyId() { return fingerprintOf(this.selfPin()); }
  private sharing(): CloudSharing {
    const settings = this.settings!, s = settings.sharing;
    // Shared: Kiln Cloud confirmed the upload of what exactly this choice shares, under the account's current key (a renewal
    // deletes inventories, so it must be redone). A changed choice waits until its own upload is done.
    const status: CloudSharing['status'] = !s.enabled ? 'off' : s.scope === null || (this.local && !sameLibrary(s, this.local)) ? 'paused'
      : this.local && s.sharedAt !== null && settings.sharedDigest !== '' && settings.sharedChoice === choiceDigest(s) && settings.sharedKeyGeneration === this.fleet?.keyGeneration && !settings.removalPending ? 'shared' : 'waiting';
    return { enabled: s.enabled, locations: [...s.locations], skills: [...s.skills], excluded: [...s.excluded], later: s.later, sharedAt: s.sharedAt, status, removalPending: settings.removalPending, ...(settings.guided ? { guided: true } : s.enabled && s.scope === null ? { needsReview: true } : {}) };
  }
  private machines(): CloudMachine[] {
    const fleet = this.fleet, record = this.record!, now = this.now(), view = this.trustView, sharing = this.sharing();
    const self: CloudMachine = {
      id: record.deviceId, self: true, name: this.settings!.name, platform: this.options.platform, appVersion: this.options.appVersion, status: 'trusted', keyId: this.selfKeyId(), code: joinCode(this.selfKeyId()),
      online: this.online && this.authenticated, lastSeenAt: this.online && this.authenticated ? now : null, addedAt: fleet?.devices.find(d => d.id === record.deviceId)?.createdAt ?? now, access: 'change',
      sharing: sharing.status === 'shared' ? { locations: sharing.locations, reportedAt: sharing.sharedAt!, complete: this.ownExcluded().length === 0 } : null,
    };
    if (!fleet || !view) return [self];
    const { seen, notApproved, access } = this.links;
    const others = fleet.devices.filter(d => d.id !== record.deviceId).map((d): CloudMachine => {
      const trust = view.status.get(d.id) ?? 'unverified';
      const status = trust === 'pending' ? 'pending' : trust === 'changed' ? 'changed' : trust === 'pinned' || trust === 'vouched' || trust === 'linked' ? 'trusted' : 'unverified';
      const profile = status === 'trusted' || status === 'unverified' ? this.profileOf(d) : null, inventory = this.inventoryOf(d.id), keyId = fingerprintOf(pinOf(d));
      const later = d.createdAt > self.addedAt, chosen = Object.hasOwn(access, d.id);
      return {
        id: d.id, self: false, name: profile?.name ?? (d.status === 'pending' ? 'New machine' : unnamed), platform: profile?.platform ?? '', appVersion: profile?.appVersion ?? '',
        status, keyId, code: this.codeOf(d), online: d.lastSeenAt !== null && now - d.lastSeenAt < CLOUD_LIMITS.offlineAfterMs, lastSeenAt: d.lastSeenAt, addedAt: d.createdAt, access: this.accessOf(d.id),
        ...(status === 'pending' && notApproved.includes(d.id) ? { declined: true } : {}),
        ...(status === 'trusted' && later && !chosen && !seen.includes(d.id) ? { isNew: true } : {}),
        ...(later ? { later: true } : {}), ...(chosen ? { chosen: true } : {}),
        sharing: d.inventory ? inventory ? { locations: inventory.locations, reportedAt: inventory.reportedAt, complete: inventory.complete } : { locations: [], reportedAt: d.inventory.completedAt, complete: false, ...(this.hidden(d.id) ? { hidden: true } : { unreadable: true }) } : null,
      };
    });
    const order = { trusted: 0, unverified: 1, changed: 2, pending: 3 } as const;
    return [self, ...others.sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name))];
  }
  /** The choice this machine shares under, when it applies to the library in use; null when off or made for another library. */
  private consent() {
    const scope = this.local && reportScope(this.settings!.sharing, this.local);
    if (!this.settings!.guided || !this.local) return scope;
    return scope ?? { locations: this.local.locations, items: new Set<string>() };
  }
  /** Skills in this machine's shared locations that the person left out. */
  private ownExcluded(consent = this.consent()) {
    if (!consent || !this.local) return [];
    const eligible = this.settings!.guided ? new Set(guidedCopies(this.local)) : null;
    return this.local.copies.filter(c => consent.locations.includes(c.location) && (!sharedUnder(consent, c) || (eligible && !eligible.has(c))))
      .map(({ item, name }) => ({ item, name }));
  }
  private compare(): CloudComparison {
    if (this.comparison) return this.comparison;
    const local = this.local, consent = this.consent();
    const visible = local && this.settings!.guided ? { ...local, copies: guidedCopies(local) } : local;
    // This machine's own column is live: what it shares (and what it left out) when sharing, otherwise everything it has.
    const own: CloudColumn = visible
      ? { id: this.record!.deviceId, inventory: buildInventory(visible, consent ?? { locations: [...skillLocations], items: new Set(visible.copies.map(c => c.item)) }, this.now()), excluded: this.ownExcluded(consent) }
      : { id: this.record!.deviceId, inventory: null, stale: true };
    const columns: CloudColumn[] = [own];
    for (const d of this.fleet?.devices ?? []) {
      if (d.id === this.record!.deviceId || d.status !== 'trusted' || ['changed', 'removed'].includes(this.trustView?.status.get(d.id) ?? '')) continue;
      const inventory = this.inventoryOf(d.id);
      columns.push({ id: d.id, inventory, unreadable: Boolean(d.inventory) && !inventory && !this.hidden(d.id), stale: inventory ? this.now() - inventory.reportedAt > STALE_REPORT_MS : false });
    }
    const comparison = compareReports(this.record!.accountId, columns, local ?? { library: null, skills: [] });
    // The comparison uses library/item IDs to distinguish collisions. The renderer needs only a stable row key.
    for (const row of comparison.rows) if (row.collision) row.key = `collision:${sha256Hex(row.key)}`;
    return this.comparison = comparison;
  }
  /**
   * Everything in this machine's personal locations exactly as it would be sent, for the sharing dialog. Nothing is sent. The
   * answer's `token` is what `share` needs to turn sharing on or change it, with a choice from this list (see `Offer`); opening
   * the dialog again replaces it.
   */
  async preview(): Promise<CloudPreview> {
    this.requirePhase(['connected']);
    this.requireManualSharing();
    const s = this.session(); if (!s) this.stale();
    const libraryEpoch = this.libraryEpoch, epoch = this.shareEpoch, seq = ++this.previewSeq;
    this.offer = null;
    const local = await this.readLocal();
    if (!this.alive(s!) || this.phase !== 'connected' || epoch !== this.shareEpoch || seq !== this.previewSeq) this.stale();
    const sharing = this.settings!.sharing, consent = reportScope(sharing, local);
    const groups = new Map<string, LocalInventory['copies']>();
    for (const copy of local.copies) {
      const group = groups.get(copy.item) ?? [];
      group.push(copy);
      groups.set(copy.item, group);
    }
    const token = randomBytes(18).toString('base64url'), keys = new Map<string, string>();
    const skills: CloudPreview['skills'] = [];
    for (const [item, copies] of groups) {
      const key = randomBytes(18).toString('base64url'), { name, title } = copies[0];
      keys.set(key, item);
      const locations = [...new Set(copies.map(c => c.location))];
      const folders = copies.some(c => c.name !== name) ? copies.map(c => ({ name: c.name, location: c.location })) : undefined;
      const shared = consent ? consent.items.has(item) : !sharing.enabled;
      skills.push({ key, name, title, locations, shared, ...(folders ? { folders } : {}) });
    }
    const copies = local.copies.map(({ item, name, location }) => ({ item, name, location }));
    this.offer = { token, generation: s!.generation, accountId: s!.record.accountId, scope: local.scope, library: local.library, libraryEpoch, locations: [...local.locations], copies, keys };
    return { token, locations: [...local.locations], skills: skills.sort((a, b) => (a.title || a.name).localeCompare(b.title || b.name)), otherLibrary: sharing.enabled && sharing.scope !== null && !consent };
  }
  private requirePhase(phases: Phase[]) {
    if (!phases.includes(this.phase)) throw new CloudError('CLOUD_STATE', this.phase === 'unconfigured' ? 'Kiln Cloud isn’t set up in this build.' : 'Kiln Cloud changed. Try again.');
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Adding this machine

  async enroll(input: { name: string }, confirm?: AccountConfirmation) {
    this.requirePhase(['signedOut', 'unavailable']);
    if (this.leaving || this.cleanup!.blocked()) throw new CloudError('CLOUD_STATE', 'Finish local sign-out cleanup before adding this machine.');
    // Stored keys that can't be read now are never replaced by a new enrollment; the person forgets them first.
    if (this.phase === 'unavailable' && this.stored) throw new CloudError('CLOUD_STATE', 'This machine’s Kiln Cloud keys are stored but locked. Unlock the keyring and try again, or sign out here first.');
    const name = nameSchema.parse(input.name);
    const reason = this.vault!.unavailable();
    if (reason) { this.phase = 'unavailable'; this.reason = reason; this.stored = this.vault!.exists(); this.changed(); throw new CloudError('PROTECTED_STORAGE_UNAVAILABLE', reason); }
    if (this.vault!.exists()) throw new CloudError('CLOUD_STATE', 'This machine already has Kiln Cloud keys. Restart Kiln, or sign out here first.');
    if (confirm && !this.config.accountUrl.startsWith('https://')) throw new CloudError('CLOUD_STATE', 'Browser sign-in requires HTTPS.');
    this.notice = ''; this.error = '';
    const generation = ++this.generation;
    const secrets = createDeviceSecrets(), transport = this.transport ??= this.options.transport(this.config.convexUrl);
    const keys = { signingKey: secrets.signing.x, encryptionKey: secrets.encryption.x };
    // The server binds the approval method to the request. A code fallback always starts over with fresh keys.
    const started = startAnswer.parse(await transport.call('action', 'enrollment:start', { protocol: CLOUD_PROTOCOL, ...keys, ...(confirm ? { handoff: true } : {}) }));
    if (generation !== this.generation || this.transport !== transport) this.stale();
    const issued = readEnrollmentRequest(started.request);
    if (!issued || issued.signingKey !== keys.signingKey || issued.encryptionKey !== keys.encryptionKey) throw new CloudError('CLOUD_MISMATCH', 'Kiln Cloud answered with a request for other keys. Nothing was added.');
    const expiresAt = this.now() + CLOUD_LIMITS.enrollmentTtlMs;
    const enrollment: Enrollment = {
      request: started.request, keyId: fingerprintOf(keys), expiresAt: confirm ? Math.min(issued.expiresAt, expiresAt) : expiresAt,
      secrets, name, polling: false, openFailed: false,
      ...(confirm ? { handoff: { stage: 'browser' as const, confirm, controller: new AbortController() } } : { code: started.code }),
    };
    this.enrollment = enrollment; this.phase = 'enrolling';
    this.log('enroll.started');
    this.setEnrollmentDeadline(enrollment, enrollment.expiresAt);
    // Only the legacy path polls while the browser is open. A handoff waits for explicit native consent.
    if (!confirm) this.schedulePoll(enrollment, this.timing.pollMs);
    this.changed();
    await this.openEnrollmentPage(enrollment);
    return this.state();
  }
  private enrollUrl(request: string) {
    const url = new URL('/enroll', this.config.accountUrl);
    url.searchParams.set('request', request);
    return url;
  }
  private async openEnrollmentPage(e: Enrollment) {
    if (!this.currentEnrollment(e)) return;
    const url = this.enrollUrl(e.request), handoff = e.handoff;
    if (handoff) {
      if (handoff.stage !== 'browser') return;
      this.error = '';
      try {
        handoff.returnTo ??= await listenForEnrollment(handoff.controller.signal, ticket => this.inspectHandoff(e, ticket));
      } catch {
        if (this.enrollment === e) {
          this.error = 'Kiln couldn’t open a local connection for sign-in. Try again or use a code instead.';
          this.changed();
        }
        return;
      }
      if (!this.currentEnrollment(e)) return;
      url.searchParams.set('port', String(handoff.returnTo.port));
      url.searchParams.set('state', handoff.returnTo.state);
    }
    let failed = false;
    try { await this.options.openUrl(url.href); }
    catch { failed = true; this.log('enroll.browserFailed'); }
    if (this.enrollment !== e) return;
    if (handoff && handoff.stage === 'browser') {
      if (failed) this.error = 'Kiln couldn’t open your browser. Try again or use a code instead.';
      this.changed();
    } else if (e.openFailed !== failed) { e.openFailed = failed; this.changed(); }
  }

  /** A malformed or foreign ticket cannot spend the listener, surface server text, or prompt the user. */
  private async inspectHandoff(e: Enrollment, ticket: string) {
    if (!this.currentEnrollment(e) || e.handoff?.stage !== 'browser') return;
    const request = e.request, ticketHash = sha256Hex(ticket);
    try {
      const signature = signStatement(e.secrets.signing, 'enroll.inspect', { request, ticketHash });
      const answer = inspectAnswer.parse(await this.transport!.call('mutation', 'enrollment:inspectHandoff', { request, ticket, signature }));
      if (!this.currentEnrollment(e)) return;
      const expiresAt = Math.min(answer.expiresAt, e.expiresAt, this.now() + 120_000);
      if (answer.keyId !== e.keyId || answer.accountHint.includes(ticket) || expiresAt <= this.now()) throw new Error();
      return () => { void this.confirmHandoff(e, ticket, answer.accountHint, expiresAt); };
    } catch {
      if (this.enrollment === e) {
        this.error = 'Kiln couldn’t verify the browser sign-in. Open the page again or use a code instead.';
        this.changed();
      }
    }
  }
  private async confirmHandoff(e: Enrollment, ticket: string, accountHint: string, expiresAt: number) {
    const handoff = e.handoff!;
    if (!this.currentEnrollment(e, expiresAt)) return;
    handoff.stage = 'confirming'; this.error = '';
    this.setEnrollmentDeadline(e, expiresAt);
    this.changed();
    try {
      const consent = await handoff.confirm(accountHint, handoff.controller.signal);
      if (!this.currentEnrollment(e, expiresAt)) return;
      if (!consent) return this.cancelEnrollment();
      handoff.stage = 'adding';
      this.changed();
      const request = e.request, signature = signStatement(e.secrets.signing, 'enroll.confirm', { request, ticketHash: sha256Hex(ticket) });
      let result: unknown;
      try {
        result = await this.transport!.call('mutation', 'enrollment:confirmHandoff', { request, ticket, signature });
      } catch (error) {
        if (!this.currentEnrollment(e, expiresAt)) return;
        if (cloudErrorCode(error)) return this.stopEnrollment(e, enrollmentMismatch);
        // A lost reply may have spent the single-use ticket. Only this device could approve this
        // request. Check the signed redeem result, never replay consent or accept a different account.
        this.error = 'Kiln lost the connection. Checking whether this machine was added…';
        this.changed();
        handoff.accountHint = accountHint;
        return this.poll(e);
      }
      if (!this.currentEnrollment(e, expiresAt)) return;
      const answer = confirmAnswer.parse(result);
      if (answer.keyId !== e.keyId || answer.accountHint !== accountHint) return this.stopEnrollment(e, enrollmentMismatch);
      handoff.accountHint = accountHint;
      this.setEnrollmentDeadline(e, e.expiresAt);
      void this.poll(e);
    } catch { this.stopEnrollment(e, enrollmentMismatch); }
  }
  async reopenEnrollment() {
    this.requirePhase(['enrolling']);
    await this.openEnrollmentPage(this.enrollment!);
    return this.state();
  }
  async openAccount() { this.requirePhase(['signedOut', 'enrolling', 'pending', 'confirm', 'connecting', 'connected', 'unavailable', 'recovery']); await this.options.openUrl(new URL('/', this.config.accountUrl).href); }
  cancelEnrollment() {
    if (this.enrollment) this.stopEnrollment(this.enrollment, '');
    return this.state();
  }
  private currentEnrollment(e: Enrollment, expiresAt = e.expiresAt) {
    if (this.enrollment !== e) return false;
    if (this.now() < expiresAt) return true;
    this.stopEnrollment(e, enrollmentTimeout);
    return false;
  }
  private setEnrollmentDeadline(e: Enrollment, expiresAt: number) {
    if (e.deadline) { clearTimeout(e.deadline); this.timers.delete(e.deadline); }
    e.deadline = this.later(expiresAt - this.now(), () => this.stopEnrollment(e, enrollmentTimeout));
  }
  private releaseEnrollment() {
    const e = this.enrollment;
    this.enrollment = null;
    e?.handoff?.controller.abort();
    for (const timer of [e?.timer, e?.deadline]) if (timer) { clearTimeout(timer); this.timers.delete(timer); }
  }
  private stopEnrollment(e: Enrollment, message: string) {
    if (this.enrollment !== e) return;
    this.releaseEnrollment();
    this.phase = 'signedOut'; this.error = ''; this.notice = message;
    this.generation++;
    void this.closeTransport();
    this.changed();
  }
  private schedulePoll(enrollment: Enrollment, ms: number) {
    if (enrollment.timer) { clearTimeout(enrollment.timer); this.timers.delete(enrollment.timer); }
    enrollment.timer = this.later(ms, () => { enrollment.timer = undefined; void this.poll(enrollment); });
  }
  private async poll(enrollment: Enrollment) {
    if (!this.currentEnrollment(enrollment) || enrollment.polling || (enrollment.handoff && !enrollment.handoff.accountHint)) return;
    const stop = (message: string) => this.stopEnrollment(enrollment, message);
    enrollment.polling = true;
    try {
      // Proof that this desktop holds the private key the request was made for; the request alone redeems nothing.
      const signature = signStatement(enrollment.secrets.signing, 'enroll.redeem', { request: enrollment.request });
      const answer = redeemAnswer.parse(await this.transport!.call('mutation', 'enrollment:redeem', { request: enrollment.request, signature }));
      enrollment.polling = false;
      if (!this.currentEnrollment(enrollment)) return;
      if (answer.state !== 'enrolled') {
        // Nobody can decline a request (convex/enrollment.ts): it waits until approved here, used or expired.
        if (answer.state === 'expired') return stop(enrollmentTimeout);
        if (answer.state === 'used') return stop('That request was already used. If this machine is listed on the account site, remove it there, then start again.');
        if (this.error) { this.error = ''; this.changed(); }
        this.schedulePoll(enrollment, this.timing.pollMs);
        return;
      }
      if (enrollment.handoff && answer.accountHint !== enrollment.handoff.accountHint) return stop(enrollmentMismatch);
      const self: Pin = { deviceId: answer.deviceId, signingKey: enrollment.secrets.signing.x, encryptionKey: enrollment.secrets.encryption.x };
      const record: DeviceRecord = { schemaVersion: 2, server: this.config.convexUrl, httpUrl: this.config.httpUrl, accountUrl: this.config.accountUrl, accountId: answer.accountId, accountHint: answer.accountHint, deviceId: answer.deviceId, secrets: enrollment.secrets, pins: [self], removed: [], keyGeneration: 0 };
      // Storing can fail for a while (a locked or busy keyring). The next poll reads the same answer again until this machine's
      // first session or the request's end (convex/enrollment.ts `redeem`), so this is retried rather than the keys discarded.
      try { this.vault!.save(record); }
      catch { throw new CloudError('PROTECTED_STORAGE_UNAVAILABLE', 'Kiln couldn’t store this machine’s keys in protected storage. Unlock the keyring if it’s locked; Kiln keeps trying while the request lasts.'); }
      this.record = record; this.releaseEnrollment(); this.stored = true;
      this.settings = defaultSettings(enrollment.name); this.links = defaultLinks();
      // The keys are stored, so the machine is added whatever happens next; settings that can't be written are only defaults.
      try { this.writeSettings(); } catch { this.log('enroll.settingsFailed'); }
      this.log('enroll.finished', { status: answer.status });
      this.connect();
    } catch (error) {
      enrollment.polling = false;
      if (!this.currentEnrollment(enrollment)) return;
      this.error = error instanceof CloudError ? error.message : cloudErrorMessage(error); this.changed();
      this.schedulePoll(enrollment, this.timing.retryMs);
    }
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // The live connection

  private connect() {
    const generation = ++this.generation;
    const transport = this.transport ??= this.options.transport(this.config.convexUrl);
    this.active = { generation, record: this.record!, transport: this.sessionTransport(transport, generation) };
    this.phase = 'connecting'; this.changed();
    if (generation !== this.generation) return;
    this.stops.push(transport.onConnection(connected => {
      if (generation !== this.generation) return;
      const resumed = connected && !this.online;
      this.online = connected;
      if (resumed && this.authenticated) this.syncSoon(0);
      this.changed();
    }));
    this.authorize(generation);
    this.stops.push(transport.watch('devices:me', {}, value => this.onMe(generation, value), error => this.onWatchError(generation, error)));
    this.stops.push(this.lifecycle.watch(generation, transport));
    this.heartbeatTimer = setInterval(() => void this.heartbeat(generation), this.timing.heartbeatMs); this.heartbeatTimer.unref?.();
    void this.readLocal().catch(() => {});
  }
  /** One handler for every (re)authentication, so a reconnect always resumes the same work: presence, removals and sharing. */
  private authorize(generation: number) {
    if (this.authTimer) { clearTimeout(this.authTimer); this.timers.delete(this.authTimer); this.authTimer = null; }
    this.transport?.setAuth(options => this.fetchToken(generation, options.forceRefreshToken), authenticated => {
      if (generation !== this.generation) return;
      this.authenticated = authenticated; this.changed();
      if (authenticated) { void this.heartbeat(generation); this.syncSoon(0); }
    });
  }
  /**
   * A device session for Convex: a challenge asked for with a fresh proof of the device key, then signed. There is no other way
   * to ask. Every answer belongs to the session that asked (`generation`): a late one, refusal or not, never touches a newer session.
   */
  private async fetchToken(generation: number, force: boolean): Promise<string | null> {
    const record = this.record, transport = this.transport;
    if (!record || !transport || generation !== this.generation) return null;
    if (!force && this.token?.generation === generation && this.token.expiresAt - 60_000 > this.now()) return this.token.token;
    const issuedAt = this.now();
    this.lastAuthAt = issuedAt;
    try {
      const proof = signStatement(record.secrets.signing, 'session.request', { deviceId: record.deviceId, issuedAt, audience: DEVICE_AUDIENCE });
      const challenge = challengeAnswer.parse(await transport.call('mutation', 'sessions:challenge', { deviceId: record.deviceId, issuedAt, proof }));
      if (generation !== this.generation) return null;
      const signature = signStatement(record.secrets.signing, 'session.open', { challengeId: challenge.challengeId, nonce: challenge.nonce, deviceId: record.deviceId, audience: DEVICE_AUDIENCE });
      const session = sessionAnswer.parse(await transport.call('action', 'sessions:open', { challengeId: challenge.challengeId, signature }));
      if (generation !== this.generation) return null;
      // Kept until a lifetime after it was asked for, on this computer's clock (the server's `expiresAt` is on its own).
      const token = { token: session.token, expiresAt: issuedAt + CLOUD_LIMITS.sessionTtlSeconds * 1000, generation };
      // A slow, older answer never replaces a fresher session.
      if (this.token?.generation !== generation || token.expiresAt >= this.token.expiresAt) this.token = token;
      this.authFailures = 0;
      if (this.authIssue) { this.authIssue = ''; this.changed(); }
      return session.token;
    } catch (error) {
      if (generation !== this.generation) return null;
      const code = cloudErrorCode(error);
      // Only a request signed with this device's key hears this (convex/sessions.ts), so it is about this device.
      if (code === 'DEVICE_REVOKED') { void this.revoked(generation); return null; }
      this.authFailures++;
      this.authIssue = this.sessionProblem(error, code);
      this.log('session.failed', { code: code ?? 'NETWORK' });
      this.changed();
      // Convex gives up on this token fetch; ask again later with a fresh setAuth (the same handler as always). A clock far off
      // is retried slowly: the person was told, and "Check again" or coming back to Kiln retries at once (`reauthorize`).
      const delay = code === 'CLOCK_SKEW' ? this.timing.maxRetryMs : Math.min(this.timing.maxRetryMs, this.timing.retryMs * 2 ** Math.min(this.authFailures - 1, 16));
      if (this.authTimer) { clearTimeout(this.authTimer); this.timers.delete(this.authTimer); }
      this.authTimer = this.later(delay, () => { this.authTimer = null; if (generation === this.generation && !this.authenticated) this.authorize(generation); });
      return null;
    }
  }
  /** What to tell the person when no session could be opened; nothing for a plain network failure while offline. */
  private sessionProblem(error: unknown, code: string | null) {
    if (code === 'CLOCK_SKEW') {
      const data = clockSkewData.safeParse((error as { data?: unknown } | null)?.data);
      return data.success ? clockMessage(this.now() - data.data.serverTime) : clockMessage(null);
    }
    if (code === 'INVALID_SIGNATURE') return 'Kiln Cloud didn’t accept this machine’s keys. If it was removed on the account site, sign out here and add it again.';
    if (code === null && !this.online) return '';
    return cloudErrorMessage(error);
  }
  /** Asks for a session again now, when the last attempt failed: "Check again", or (no more than every few seconds) coming back to Kiln. */
  private reauthorize(force: boolean) {
    if (!this.record || !this.transport || this.authenticated || !this.authFailures) return;
    if (!force && this.now() - this.lastAuthAt < this.timing.retryMs) return;
    this.authorize(this.generation);
  }
  private onWatchError(generation: number, error: Error) {
    if (generation !== this.generation) return;
    const code = cloudErrorCode(error);
    if (code === 'DEVICE_REVOKED') { void this.revoked(generation); return; }
    if (code === 'DEVICE_NOT_TRUSTED') { this.stopFleet(); return; }
    if (code === 'UNAUTHENTICATED') return; // A session is on its way (fetchToken retries).
    this.error = cloudErrorMessage(error); this.changed();
  }
  private async heartbeat(generation: number) {
    const s = this.session();
    if (!s || s.generation !== generation || !this.authenticated || !this.online || this.options.canReport?.('presence') === false) return;
    try { await s.transport.mutation('devices:heartbeat', {}); } catch (error) { if (cloudErrorCode(error) === 'DEVICE_REVOKED') void this.revoked(generation); }
  }

  private onMe(generation: number, value: unknown) {
    if (generation !== this.generation) return;
    const parsed = meAnswer.safeParse(value), record = this.record!;
    if (!parsed.success || parsed.data.deviceId !== record.deviceId || parsed.data.accountId !== record.accountId) { this.error = 'Kiln Cloud sent something this version of Kiln doesn’t understand.'; this.changed(); return; }
    const me = this.me = parsed.data;
    if (me.accountHint !== record.accountHint) { record.accountHint = me.accountHint; this.saveRecord(generation); }
    if (me.status === 'pending') {
      this.stopFleet(); this.keys.clear(); this.keysVersion++; this.admitter = null;
      this.phase = 'pending'; this.error = ''; this.changed();
      return;
    }
    void this.openKeys(generation, me).then(() => this.afterKeys(generation, me));
  }
  /** Opens every envelope a pinned device signed for this one (trust.ts `usableEnvelopes`), and refreshes what each key may do. */
  private async openKeys(generation: number, me: Me) {
    const record = this.record!;
    const usable = usableEnvelopes(me, record.secrets.encryption.x, record);
    // A key may encrypt when a pinned, unremoved device handed it over; one that only a removed device signed is for reading.
    const encrypt = new Map<number, boolean>();
    for (const e of usable) encrypt.set(e.keyGeneration, (encrypt.get(e.keyGeneration) ?? false) || e.encrypt);
    for (const [keyGeneration, held] of this.keys) if (held.encrypt !== (encrypt.get(keyGeneration) ?? held.encrypt)) { held.encrypt = encrypt.get(keyGeneration)!; this.keysVersion++; }
    for (const envelope of usable) {
      const held = this.keys.get(envelope.keyGeneration);
      if (held) continue;
      try {
        const key = await unwrapLibraryKey(envelope, record.secrets.encryption, { accountId: me.accountId, deviceId: me.deviceId, keyGeneration: envelope.keyGeneration });
        if (generation !== this.generation) return;
        this.keys.set(envelope.keyGeneration, { key, encrypt: encrypt.get(envelope.keyGeneration)! }); this.keysVersion++;
        // Its first key is one it made itself for a library that was there before: recovered or started over (lifecycle.ts). Nobody
        // is left who can say whether new machines needed approval, so they do until the person decides.
        if (!record.keyGeneration && envelope.by === record.deviceId && envelope.keyGeneration > 1) {
          this.links.newMachines = nextChoice(this.links.newMachines, true);
          try { this.writeSettings(); } catch { this.log('settings.saveFailed'); }
        }
        if (envelope.encrypt && envelope.keyGeneration > record.keyGeneration) { record.keyGeneration = envelope.keyGeneration; this.saveRecord(generation); }
      } catch { this.log('envelope.unreadable', { keyGeneration: envelope.keyGeneration }); }
    }
  }
  private afterKeys(generation: number, me: Me) {
    if (generation !== this.generation || this.me !== me) return;
    const record = this.record!, current = this.keys.get(me.keyGeneration);
    // Only an account without a library gets one here. Once it has one, a library nobody holds the key to is locked: a new
    // machine recovers it or starts a new one only when the person says so (lifecycle.ts), never by itself.
    const founder = !me.rotationNeeded && me.keyGeneration === 0 && me.envelopes.length === 0;
    if (founder) this.establish(generation, me);
    else if (!current?.encrypt) {
      // Handed over by a machine this one doesn't know yet: the one that linked it, or one that renewed the key.
      const candidate = admitterToConfirm(me, record.secrets.encryption.x, record, this.declined), s = this.session();
      if (candidate && s && !this.links.newMachines.approval) {
        this.pin(s, candidate); this.log('device.linked');
        void this.openKeys(generation, me).then(() => this.afterKeys(generation, me));
        return;
      }
      // This account requires approval, so the person checks that machine's fingerprint before this one uses the key.
      if (candidate) {
        this.admitter = candidate; this.stopFleet();
        if (this.phase !== 'confirm') { this.phase = 'confirm'; this.error = ''; }
        this.changed();
        return;
      }
    }
    this.admitter = null;
    if (this.phase !== 'connected') { this.phase = 'connected'; this.error = ''; }
    if (!this.fleetStop) this.fleetStop = this.transport!.watch('devices:fleet', {}, v => this.onFleet(generation, v), e => this.onWatchError(generation, e));
    if (me.rotationNeeded) this.rotate(generation);
    this.syncSoon(0);
    this.lifecycle.keysOpened();
    // What the other machines say (the choice about new ones, say) can be read only now, so the list is gone through again first.
    this.reviewFleet(generation);
    this.changed();
  }
  /** Goes through the machines again after keys were opened. A list from before a key renewal is left alone: the new one is on its way. */
  private reviewFleet(generation: number) { if (this.fleet && this.fleet.keyGeneration === this.me?.keyGeneration) this.onFleet(generation, this.fleet); }
  private establish(generation: number, me: Me) { if (!this.busy.establish) this.track(this.establishKey(generation, me)); }
  private rotate(generation: number) {
    if (this.busy.rotate) { this.again.rotate = true; return; }
    if (this.fleet && this.trustView) this.track(this.rotateKey(generation));
  }
  private track(work: Promise<void>) { const done = this.keyWork = work.finally(() => { if (this.keyWork === done) this.keyWork = null; }); }
  /**
   * The key this machine encrypts with, or null: the account's current generation, opened from a pinned device, never older than
   * a generation this machine already saw (rollback), and newer than any generation a removed device may hold.
   */
  private encryptionKey() {
    const fleet = this.fleet, record = this.record;
    if (!fleet || !record || fleet.rotationNeeded || this.phase !== 'connected') return null;
    const generation = fleet.keyGeneration;
    if (generation < record.keyGeneration || generation < minimumEncryptGeneration(record)) return null;
    if (this.me && this.me.keyGeneration !== generation) return null;
    const held = this.keys.get(generation);
    return held?.encrypt ? { generation, key: held.key } : null;
  }
  private async establishKey(generation: number, me: Me) {
    const s = this.session(); if (!s) return;
    this.busy.establish = true;
    try {
      const key = newLibraryKey(), keyGeneration = me.keyGeneration + 1, context = { accountId: me.accountId, deviceId: me.deviceId, encryptionKey: s.record.secrets.encryption.x, keyGeneration };
      const envelope = await wrapLibraryKey(key, context), history = this.lifecycle.forEstablish(s, keyGeneration, key);
      if (!this.alive(s)) return;
      await s.transport.mutation('devices:establish', { keyGeneration, ...envelope, signature: signEnvelope(s.record.secrets.signing, envelope, { ...context, by: me.deviceId }), ...history.args });
      if (!this.alive(s)) return;
      this.keys.set(keyGeneration, { key, encrypt: true }); this.keysVersion++; history.commit();
      if (keyGeneration > s.record.keyGeneration) { s.record.keyGeneration = keyGeneration; this.saveRecord(generation); }
      this.log('library.established', { keyGeneration });
    } catch (error) {
      // Another trusted device holds the key: this one waits for an envelope instead.
      if (this.alive(s) && cloudErrorCode(error) !== 'CONFLICT') { this.error = cloudErrorMessage(error); this.changed(); }
    } finally { if (this.alive(s)) this.busy.establish = false; }
  }
  /** After a machine that held the key was removed: a new key for exactly the trusted machines this one accepts, by their pinned keys. */
  private async rotateKey(generation: number) {
    const s = this.session(), fleet = this.fleet!, view = this.trustView!;
    if (!s) return;
    this.busy.rotate = true;
    try {
      const trusted = fleet.devices.filter(d => d.status === 'trusted'), unverified = trusted.filter(d => !view.accepted.has(d.id));
      if (unverified.length) { this.error = `${unverified.length === 1 ? 'A linked machine' : `${unverified.length} linked machines`} can’t be checked from here, so the library key wasn’t renewed. Check ${unverified.length === 1 ? 'its fingerprint' : 'their fingerprints'} in Machines, or remove ${unverified.length === 1 ? 'it' : 'them'} on the account site.`; this.changed(); return; }
      const key = newLibraryKey(), keyGeneration = fleet.keyGeneration + 1, envelopes = [];
      for (const device of trusted) {
        const pin = view.accepted.get(device.id)!, context = { accountId: s.record.accountId, deviceId: pin.deviceId, encryptionKey: pin.encryptionKey, keyGeneration };
        const envelope = await wrapLibraryKey(key, context);
        envelopes.push({ deviceId: device.id, ...envelope, signature: signEnvelope(s.record.secrets.signing, envelope, { ...context, by: s.record.deviceId }) });
      }
      const continuity = await this.lifecycle.forRotation(s, keyGeneration, key, [...view.accepted.values()].filter(p => trusted.some(d => d.id === p.deviceId) || p.deviceId === s.record.deviceId));
      if (!this.alive(s)) return;
      const result = z.object({ rotated: z.boolean(), keyGeneration: z.number() }).parse(await s.transport.mutation('devices:rotate', { keyGeneration, envelopes, ...continuity.args }));
      if (result.rotated && this.alive(s)) {
        this.keys.set(keyGeneration, { key, encrypt: true }); this.keysVersion++; continuity.commit();
        if (keyGeneration > s.record.keyGeneration) { s.record.keyGeneration = keyGeneration; this.saveRecord(generation); }
        if (this.error.includes('library key wasn’t renewed')) this.error = '';
        this.log('library.rotated', { keyGeneration });
      }
    } catch (error) {
      // CONFLICT: the trusted machines or the key changed meanwhile; the next fleet update says how, and the renewal runs again.
      if (this.alive(s) && cloudErrorCode(error) !== 'CONFLICT') { this.error = cloudErrorMessage(error); this.changed(); }
    } finally {
      if (this.alive(s)) this.busy.rotate = false;
      if (this.again.rotate && generation === this.generation) { this.again.rotate = false; if (this.needsRotation()) this.rotate(generation); }
    }
  }
  /** The server asks for a renewal, or this machine saw a device it verified leave while the key it may know is still current. */
  private needsRotation() {
    const fleet = this.fleet, record = this.record;
    return Boolean(fleet && record && fleet.keyGeneration > 0 && (fleet.rotationNeeded || minimumEncryptGeneration(record) > fleet.keyGeneration));
  }

  private onFleet(generation: number, value: unknown) {
    if (generation !== this.generation) return;
    const parsed = fleetAnswer.safeParse(value), record = this.record!;
    if (!parsed.success || parsed.data.self !== record.deviceId) { this.error = 'Kiln Cloud sent something this version of Kiln doesn’t understand.'; this.changed(); return; }
    const fleet = this.fleet = parsed.data;
    // Rollback: a generation older than one this machine already opened.
    if (fleet.keyGeneration < record.keyGeneration) { this.error = 'Kiln Cloud offered an older library key than this machine already has, so nothing is shared until that is resolved.'; this.changed(); return; }
    const view = this.evaluate(generation, fleet);
    let dirty = false;
    for (const pin of view.newPins) if (!record.pins.some(p => samePin(p, pin))) { record.pins = [...record.pins.filter(p => p.deviceId !== pin.deviceId), pin].slice(-200); dirty = true; }
    for (const gone of view.newlyRemoved) {
      const id = record.pins.find(p => p.signingKey === gone.signingKey)?.deviceId;
      if (id) this.forgetMachine(id);
      record.pins = record.pins.filter(p => p.signingKey !== gone.signingKey);
      if (!record.removed.some(r => r.signingKey === gone.signingKey)) record.removed = [...record.removed, gone].slice(-200);
      dirty = true;
    }
    if (dirty) {
      this.saveRecord(generation);
      // Keys from a device found removed may still be read, but never encrypted with again.
      const version = this.keysVersion;
      if (this.me) void this.openKeys(generation, this.me).then(() => {
        if (generation !== this.generation) return;
        if (version !== this.keysVersion) this.reviewFleet(generation);
        this.changed();
      });
    }
    if ([...view.status.values()].includes('changed')) this.error = 'Kiln Cloud listed a machine with keys other than the ones it had here before. It isn’t linked; remove it on the account site if you don’t recognise it.';
    else if (this.error.startsWith('Kiln Cloud listed a machine')) this.error = '';
    for (const id of [...this.inventories.keys()]) if (!fleet.devices.some(d => d.id === id && d.inventory)) this.inventories.delete(id);
    for (const device of fleet.devices) {
      const held = this.inventories.get(device.id);
      // Only newer generations are read: an older one offered later is a rollback and is ignored.
      if (device.id !== record.deviceId && device.inventory && (!held || device.inventory.generation > held.generation)) void this.readInventory(generation, device.id);
    }
    for (const pin of view.needsVouch) void this.vouch(generation, pin);
    this.linkWaiting();
    this.announce();
    void this.ensureProfile();
    if (this.needsRotation()) this.rotate(generation);
    this.lifecycle.fleetChanged();
    const mine = fleet.devices.find(d => d.id === record.deviceId), settings = this.settings!;
    // A lost choice (including damaged settings) never leaves a stale report shared indefinitely.
    if (mine?.inventory && !settings.sharing.enabled && !settings.removalPending) {
      settings.removalPending = true;
      try { this.writeSettings(); } catch { this.log('settings.saveFailed'); }
    }
    // A report sealed to some machines only has to be sealed again for one that joined.
    const listed = [...view.accepted.keys()].sort().join();
    const reseal = listed !== this.listed && [...view.accepted.keys()].some(id => this.accessOf(id) === 'none');
    this.listed = listed;
    if ((settings.sharing.enabled && (reseal || !mine?.inventory || settings.sharedKeyGeneration !== fleet.keyGeneration)) || settings.removalPending) this.syncSoon(0);
    this.changed();
  }
  /**
   * Which machines this one accepts. First by its own pins and what accepted machines signed, so the account's choice about new
   * machines is known before anything is taken from the list on its own; with approval on, nothing is.
   */
  private evaluate(generation: number, fleet: Fleet): TrustView {
    const record = this.record!, signed = this.trustView = evaluateTrust(fleet, record);
    this.followChoice(generation);
    if (!this.linksByItself()) return signed;
    this.trustView = evaluateTrust(fleet, record, true);
    // One that nobody signed for has to say what the others say. Otherwise the person checks it.
    if (!this.linksByItself() || this.choice().approval) return this.trustView = signed;
    this.followChoice(generation);
    return this.trustView;
  }
  /** States, signed, that an accepted device is the person's, so devices admitted elsewhere can accept it too. */
  private async vouch(generation: number, pin: Pin) {
    const s = this.session(), id = `${pin.deviceId}.${pin.signingKey}`;
    if (!s || s.generation !== generation || this.vouching.has(id) || this.phase !== 'connected') return;
    this.vouching.add(id);
    try {
      const signature = signStatement(s.record.secrets.signing, 'device.vouch', { accountId: s.record.accountId, deviceId: pin.deviceId, signingKey: pin.signingKey, encryptionKey: pin.encryptionKey, by: s.record.deviceId });
      await s.transport.mutation('devices:vouch', { deviceId: pin.deviceId, signature });
    } catch (error) { this.log('vouch.failed', { code: cloudErrorCode(error) ?? 'NETWORK' }); }
    finally { if (this.alive(s)) this.vouching.delete(id); }
  }
  /**
   * Decrypts with the matching key, cached until the keys change. Null when there is no key or the payload doesn't check out. Older
   * keys come from the key history too: a machine that has been off since before this one joined wrote its profile with one.
   */
  private decrypt<T>(cacheKey: string, schema: z.ZodType<T>, ciphertext: string, keyGeneration: number, aad: Uint8Array): T | null {
    if (this.decryptedVersion !== this.keysVersion) { this.decrypted.clear(); this.decryptedVersion = this.keysVersion; }
    if (this.decrypted.has(cacheKey)) return this.decrypted.get(cacheKey) as T | null;
    const key = this.keys.get(keyGeneration)?.key ?? this.lifecycle.libraryAccess()?.keys(keyGeneration)?.key;
    let value: T | null = null;
    if (key) try { value = schema.parse(JSON.parse(new TextDecoder().decode(decryptPayload(key, ciphertext, aad)))); } catch { value = null; }
    this.decrypted.set(cacheKey, value);
    return value;
  }
  private profileOf(device: Fleet['devices'][number]): DeviceProfile | null {
    const p = device.profile; if (!p) return null;
    return this.decrypt(`profile:${device.id}:${p.updatedAt}:${p.keyGeneration}:${p.ciphertext.slice(-24)}`, profileSchema, p.ciphertext, p.keyGeneration, payloadAad('profile', { accountId: this.record!.accountId, deviceId: device.id, keyGeneration: p.keyGeneration }));
  }
  /** Another machine's report as it was sent, before one for some machines only is opened. */
  private reportOf(deviceId: string) {
    const held = this.inventories.get(deviceId); if (!held) return null;
    return this.decrypt(`inventory:${deviceId}:${held.generation}`, reportSchema, held.data, held.keyGeneration, payloadAad('inventory', { accountId: this.record!.accountId, deviceId, keyGeneration: held.keyGeneration, generation: held.generation }));
  }
  /** That machine's report is for other machines only: the person there gave this one no access. */
  private hidden(deviceId: string) {
    const report = this.reportOf(deviceId);
    return report?.schemaVersion === 3 && !Object.hasOwn(report.to, this.record!.deviceId);
  }
  private inventoryOf(deviceId: string): InventoryPayload | null {
    const report = this.reportOf(deviceId);
    if (!report || report.schemaVersion === 2) return report;
    const { generation, keyGeneration } = this.inventories.get(deviceId)!, id = `${deviceId}:${generation}`, opened = this.limited.get(id);
    if (opened === undefined && Object.hasOwn(report.to, this.record!.deviceId)) void this.openReport(id, report, { accountId: this.record!.accountId, deviceId, keyGeneration, generation });
    return opened ?? null;
  }
  private async openReport(id: string, report: LimitedReport, context: Parameters<typeof openLimited>[2]) {
    const { deviceId, secrets } = this.record!, session = this.generation;
    this.limited.set(id, null);
    try {
      const payload = inventorySchema.parse(JSON.parse(new TextDecoder().decode(await openLimited(report, { deviceId, encryption: secrets.encryption }, context))));
      if (session !== this.generation || !this.limited.has(id)) return;
      for (const old of this.limited.keys()) if (old !== id && old.startsWith(`${context.deviceId}:`)) this.limited.delete(old);
      this.limited.set(id, payload);
      this.changed();
    } catch { this.log('inventory.unreadable', { code: 'SEALED' }); }
  }
  private async readInventory(generation: number, deviceId: string) {
    const s = this.session();
    if (!s || s.generation !== generation || this.reading.has(deviceId)) return;
    this.reading.add(deviceId);
    const previous = this.inventories.get(deviceId)?.generation;
    try {
      const answer = inventoryAnswer.parse(await s.transport.query('inventories:read', { deviceId }));
      if (!this.alive(s)) return;
      if (!answer) { this.inventories.delete(deviceId); return; }
      if (answer.deviceId !== deviceId) return;
      const held = this.inventories.get(deviceId);
      if (!held || answer.generation > held.generation) this.inventories.set(deviceId, { generation: answer.generation, keyGeneration: answer.keyGeneration, data: answer.data });
    } catch (error) { this.log('inventory.unreadable', { code: cloudErrorCode(error) ?? 'INVALID' }); }
    finally {
      if (this.alive(s)) {
        this.reading.delete(deviceId);
        this.changed();
        // A newer generation may have arrived while this one was being read.
        const meta = this.fleet?.devices.find(d => d.id === deviceId)?.inventory, held = this.inventories.get(deviceId);
        if (meta && held && held.generation !== previous && meta.generation > held.generation) void this.readInventory(generation, deviceId);
      }
    }
  }
  /** Keeps this machine's encrypted label, platform and version current under the current key. Never before that key is verified. */
  private async ensureProfile() {
    const s = this.session(), fleet = this.fleet, key = this.encryptionKey();
    if (!s || !fleet || !key || this.options.canReport?.('presence') === false) return;
    if (this.busy.profile) { this.again.profile = true; return; }
    const settings = this.settings!, mine = fleet.devices.find(d => d.id === s.record.deviceId);
    const current = mine?.profile?.keyGeneration === key.generation ? this.profileOf(mine) : null;
    const choice = this.links.newMachines, told = current?.newMachines?.version === choice.version && current.newMachines.approval === choice.approval;
    if (current?.name === settings.name && current.appVersion === this.options.appVersion && current.platform === this.options.platform
      && (choice.version ? told : !current.newMachines)) {
      if (this.unsent) { this.unsent = false; this.changed(); }
      return;
    }
    this.busy.profile = true;
    try {
      const profile: DeviceProfile = { schemaVersion: 1, name: settings.name, platform: this.options.platform, appVersion: this.options.appVersion, ...(choice.version ? { newMachines: choice } : {}) };
      const ciphertext = encryptPayload(key.key, utf8(JSON.stringify(profile)), payloadAad('profile', { accountId: s.record.accountId, deviceId: s.record.deviceId, keyGeneration: key.generation }));
      await s.transport.mutation('devices:setProfile', { ciphertext, keyGeneration: key.generation });
      if (this.alive(s) && this.unsent) { this.unsent = false; this.changed(); }
    } catch (error) {
      // After a key renewal the next list of machines brings the new key, and this runs again.
      if (cloudErrorCode(error) === 'CONFLICT') return;
      this.log('profile.failed', { code: cloudErrorCode(error) ?? 'NETWORK' });
      if (!this.alive(s)) return;
      if (choice.version && !told && !this.unsent) { this.unsent = true; this.changed(); }
      if (!waitsForAccess(error)) this.profileRetry ??= this.later(this.timing.syncRetryMs, () => { this.profileRetry = null; void this.ensureProfile(); });
    }
    finally {
      if (this.alive(s)) this.busy.profile = false;
      if (this.again.profile && this.alive(s)) { this.again.profile = false; void this.ensureProfile(); }
    }
  }
  private stopFleet() { if (this.fleetStop) this.unsubscribe(this.fleetStop); this.fleetStop = null; this.fleet = null; this.trustView = null; this.inventories.clear(); this.decrypted.clear(); this.limited.clear(); }

  // -------------------------------------------------------------------------------------------------------------------------
  // Actions from the Machines view

  /** Links a waiting machine in an account that requires approval, after the person compared its code (derived here from its keys). */
  async trust(input: { deviceId: string }) {
    this.requirePhase(['connected']);
    const { deviceId } = z.object({ deviceId: deviceKey }).parse(input);
    const s = this.session();
    await this.keyWork;
    if (!s || !this.alive(s)) this.stale();
    const listed = this.fleet?.devices.find(d => d.id === deviceId);
    if (!listed || listed.status !== 'pending') throw new CloudError('CLOUD_STATE', 'That machine isn’t waiting to join any more.');
    const target = pinOf(listed), keyId = fingerprintOf(target);
    // The server's own fingerprint must agree with its keys; otherwise the account site would show a different machine.
    if (listed.keyId !== keyId || this.trustView?.status.get(deviceId) !== 'pending') throw new CloudError('CLOUD_MISMATCH', 'Kiln Cloud listed that machine with keys that don’t match its fingerprint. Nothing was linked; remove it on the account site.');
    if (!this.encryptionKey()) throw new CloudError('CLOUD_STATE', 'The library key is being renewed. Try again in a moment.');
    const code = this.codeOf(listed);
    // The code is half a fingerprint. Two machines don't share one by accident, so comparing it would prove nothing.
    if (this.fleet!.devices.some(d => d.id !== deviceId && d.status === 'pending' && this.codeOf(d) === code))
      throw new CloudError('CLOUD_MISMATCH', 'Two waiting machines show the same code, which doesn’t happen by accident. Nothing was linked; remove both on the account site, and sign in again on yours.');
    if (!await this.options.confirmTrust({ kind: 'admit', keyId, code, addedAt: listed.createdAt, selfKeyId: this.selfKeyId() })) return this.state();
    // While the person was looking: the session, the machine and the key must all be as they were.
    const now = this.fleet?.devices.find(d => d.id === deviceId);
    if (!this.alive(s) || !now || now.status !== 'pending' || !samePin(pinOf(now), target)) throw new CloudError('CLOUD_STATE', 'Kiln Cloud changed while you were checking. Nothing was linked; try again.');
    if (!this.encryptionKey()) throw new CloudError('CLOUD_STATE', 'The library key was renewed while you were checking. Try again.');
    try { await this.admit(s, target); }
    catch (error) { throw error instanceof CloudError ? error : new CloudError(cloudErrorCode(error) ?? 'CLOUD_UNREACHABLE', cloudErrorMessage(error)); }
    if (this.alive(s) && this.links.notApproved.includes(deviceId)) { this.links.notApproved = this.links.notApproved.filter(id => id !== deviceId); try { this.writeLinks(); } catch { this.log('settings.saveFailed'); } }
    return this.state();
  }
  private codeOf(device: Pick<Fleet['devices'][number], 'id' | 'signingKey' | 'encryptionKey'>) { return joinCode(fingerprintOf(pinOf(device))); }
  /** Hands the library key to exactly this device and signs for it, so the rest of the account accepts it too. `wanted`: checked right before. */
  private async admit(s: Session, target: Pin, wanted = () => true) {
    const key = this.encryptionKey();
    if (!key) this.stale();
    const { accountId, deviceId: by, secrets } = s.record;
    const context = { accountId, deviceId: target.deviceId, encryptionKey: target.encryptionKey, keyGeneration: key!.generation };
    const envelope = await wrapLibraryKey(key!.key, context);
    const signature = signEnvelope(secrets.signing, envelope, { ...context, by });
    const admission = signStatement(secrets.signing, 'device.admit', { ...context, signingKey: target.signingKey, envelope: envelopeDigest(envelope), by });
    if (!this.alive(s) || !wanted()) this.stale();
    await s.transport.mutation('devices:admit', { deviceId: target.deviceId, keyGeneration: key!.generation, ...envelope, signature, admission });
    if (!this.alive(s)) return;
    this.pin(s, target);
    this.log('device.linked');
  }
  /**
   * The newest choice about new machines among this machine and the ones it accepts. A profile written with an older library key
   * never turns approval off: a machine removed since may know that key. The one that renewed the key says it with the new one.
   */
  private choice() {
    const mine = this.links.newMachines;
    let choice = mine;
    for (const device of this.fleet?.devices ?? []) if (this.trustView?.accepted.has(device.id)) {
      const theirs = this.profileOf(device)?.newMachines;
      if (theirs && plausibleChoice(mine, theirs) && !this.olderOff(device, theirs)) choice = newerChoice(choice, theirs);
    }
    return choice;
  }
  private olderOff(device: Fleet['devices'][number], theirs: NewMachines) {
    return !theirs.approval && device.profile!.keyGeneration < this.fleet!.keyGeneration;
  }
  /**
   * A change made here counts on from every choice this machine has seen, an older key's "off" included: a machine still on that
   * key keeps it as its own until a newer one reaches it. Taking that count as this machine's own would publish it under the
   * current key, where it could outrank "approval on".
   */
  private nextHere(approval: boolean) {
    const mine = this.links.newMachines;
    let version = mine.version;
    for (const device of this.fleet?.devices ?? []) if (this.trustView?.accepted.has(device.id)) {
      const theirs = this.profileOf(device)?.newMachines;
      if (theirs && plausibleChoice(mine, theirs) && this.olderOff(device, theirs)) version = Math.max(version, theirs.version);
    }
    return nextChoice({ ...mine, version }, approval);
  }
  /**
   * This machine may link others without asking: approval is off, and no machine it accepts says something it can't read. That
   * happens for a moment after waking up or a key renewal. One without a profile hasn't been open since it was linked.
   */
  private linksByItself() {
    return !this.links.newMachines.approval && Boolean(this.fleet) && this.fleet!.devices.every(d => d.id === this.record!.deviceId
      || !this.trustView?.accepted.has(d.id) || !d.profile || Boolean(this.profileOf(d)));
  }
  /**
   * Signing in is enough to join, unless the person wants to approve new machines: hands every waiting machine the library key.
   * Any linked machine that is running does this, so losing to another one (CONFLICT) is fine.
   */
  private linkWaiting() {
    const s = this.session();
    const may = () => this.online && this.linksByItself();
    if (this.linking || !s || this.phase !== 'connected' || !may() || !this.encryptionKey()) return;
    const waiting = () => (this.fleet?.devices ?? []).filter(d => d.status === 'pending' && this.trustView?.status.get(d.id) === 'pending' && d.keyId === fingerprintOf(pinOf(d)));
    if (!waiting().length) { if (this.linkIssue) { this.linkIssue = ''; this.changed(); } return; }
    this.linking = true;
    void (async () => {
      const tried = new Set<string>();
      let again = false;
      for (let next; (next = waiting().find(d => !tried.has(d.id)));) {
        tried.add(next.id);
        try { await this.admit(s, pinOf(next), may); if (this.alive(s)) this.linkIssue = ''; }
        catch (error) {
          if (!this.alive(s)) return;
          const code = error instanceof CloudError ? error.code : cloudErrorCode(error);
          this.log('link.failed', { code: code ?? 'NETWORK' });
          if (code === 'CONFLICT') continue;
          if (code && code !== 'CLOUD_STATE') this.linkIssue = `Another machine signed in, but it couldn’t be linked: ${cloudErrorMessage(error)}`;
          again ||= !waitsForAccess(error);
        }
        if (!this.alive(s) || !may() || !this.encryptionKey()) break;
      }
      if (!this.alive(s)) return;
      if (again) this.linkLater();
      this.changed();
    })().finally(() => { if (this.alive(s)) this.linking = false; });
  }
  /** One retry at a time. Offline it waits on: right after reconnecting, the list of machines here can still be the old one. */
  private linkLater() {
    this.linkRetry ??= this.later(this.timing.syncRetryMs, () => { this.linkRetry = null; if (this.online) this.linkWaiting(); else this.linkLater(); });
  }
  /** Takes over the newest choice about new machines that any linked machine carries, and passes it on in this one's profile. */
  private followChoice(generation: number) {
    if (generation !== this.generation || !this.trustView) return;
    const choice = this.choice(), mine = this.links.newMachines;
    if (choice.version === mine.version && choice.approval === mine.approval) return;
    this.links.newMachines = { ...choice };
    try { this.writeSettings(); } catch { this.log('settings.saveFailed'); }
    void this.ensureProfile();
  }
  /** Whether the account's new machines need approval. Every linked machine follows the newest choice. */
  async setApproval(input: { required: boolean }) {
    const { required } = z.object({ required: z.boolean() }).parse(input);
    this.requirePhase(['connected']);
    const s = this.session();
    if (!s || !this.encryptionKey()) throw new CloudError('CLOUD_STATE', 'This machine isn’t ready yet. Try again in a moment.');
    if (this.links.newMachines.approval === required) return this.state();
    // Every linked machine links who waits once this is off, also one that wasn't approved here.
    if (!required && !await (this.options.confirmOpen?.(this.machines().filter(m => m.status === 'pending').map(m => m.code)) ?? true)) return this.state();
    if (!this.alive(s)) this.stale();
    this.followChoice(s.generation);
    this.saveLinks({ newMachines: this.nextHere(required) });
    this.log('approval.changed', { required });
    this.changed();
    await this.ensureProfile();
    if (this.alive(s) && this.fleet) this.onFleet(s.generation, this.fleet);
    return this.state();
  }
  /** Leaves a waiting machine out. It keeps waiting, and can't read anything, until it is approved or removed from the account. */
  dontApprove(input: { deviceId: string }) {
    const { deviceId } = z.object({ deviceId: deviceKey }).parse(input);
    this.requirePhase(['connected']);
    if (this.fleet?.devices.find(d => d.id === deviceId)?.status !== 'pending') throw new CloudError('CLOUD_STATE', 'That machine isn’t waiting to join any more.');
    this.saveLinks({ notApproved: [...this.links.notApproved.filter(id => id !== deviceId), deviceId].slice(-500) });
    this.changed();
    return this.state();
  }
  /** What another machine may do to this one. Kept here and applied here; Kiln Cloud never learns it. */
  accessOf(deviceId: string): MachineAccess {
    if (!this.record || deviceId === this.record.deviceId) return 'change';
    // A machine that has left the account has no setting any more. What it published before is still the person's: ask.
    if (this.fleet && !this.fleet.devices.some(d => d.id === deviceId)) return 'ask';
    return Object.hasOwn(this.links.access, deviceId) ? this.links.access[deviceId] : DEFAULT_ACCESS;
  }
  setAccess(input: { deviceId: string; access: MachineAccess }) {
    const { deviceId, access } = z.object({ deviceId: deviceKey, access: machineAccess }).parse(input);
    this.requirePhase(['connected']);
    if (deviceId === this.record!.deviceId || this.trustView?.accepted.has(deviceId) !== true) throw new CloudError('CLOUD_STATE', 'That machine isn’t linked any more.');
    const before = this.accessOf(deviceId), settings = this.settings!;
    if (access === 'none' && before !== 'none') {
      // What it could read is withdrawn first: that always works, sending a report it can't read may have to wait. An upload on its
      // way stops before its next step, and one that is completing right now is withdrawn after it.
      this.shareEpoch++;
      const shared = settings.sharing.enabled || settings.sharing.sharedAt !== null || this.fleet?.devices.find(d => d.id === this.record!.deviceId)?.inventory;
      if (shared) {
        const pending = settings.removalPending;
        settings.removalPending = true;
        // On disk before the choice: stopping in between withdraws a report for nothing, but never leaves one that must go.
        try { this.writeSettings(); } catch (error) { settings.removalPending = pending; throw error; }
      }
    }
    this.saveLinks({ access: { ...this.links.access, [deviceId]: access } });
    this.log('access.changed', { access });
    this.changed();
    // Who can open this machine's report may have changed.
    this.syncSoon(0);
    return this.state();
  }
  /**
   * One notice per machine that joined, with its name if it says one soon. A machine nobody expected should not go unnoticed. One
   * that waits for the person gets a notice too: at once with approval on, otherwise when this machine still can't link it by itself.
   */
  private announce() {
    const links = this.links;
    const fresh = this.machines().filter(m => !links.announced.includes(m.id) && (m.status === 'pending'
      ? !m.declined && (links.newMachines.approval || (!this.linksByItself() && this.waited(m)))
      : m.isNew && (m.name !== unnamed || this.waited(m))));
    if (!fresh.length) return;
    links.announced = [...links.announced, ...fresh.map(m => m.id)].slice(-500);
    try { this.writeSettings(); } catch { this.log('settings.saveFailed'); }
    for (const { id, name, code, status } of fresh) if (status === 'pending') this.options.onWaiting?.({ id, code }); else this.options.onJoined?.({ id, name });
  }
  /** It has been like this for a while. Asking the first time starts the clock. */
  private waited({ id, status }: { id: string; status: string }) {
    const key = `${status}:${id}`, over = this.waits.get(key);
    if (over === undefined) { this.waits.set(key, false); this.later(this.timing.noticeMs, () => { this.waits.set(key, true); this.announce(); }); }
    return over === true;
  }
  /** The person has seen that these machines joined. They keep the default access until something else is chosen. */
  machinesSeen() {
    this.requirePhase(['connected']);
    const ids = this.machines().filter(m => m.isNew).map(m => m.id);
    if (!ids.length) return this.state();
    this.saveLinks({ seen: [...this.links.seen, ...ids].slice(-500) });
    this.changed();
    return this.state();
  }
  /** Keeps a choice made here. One that can't be saved doesn't count, so making it again isn't taken for "already done". */
  private saveLinks(change: Partial<Links>) {
    const before = this.links;
    this.links = { ...before, ...change };
    try { this.writeLinks(); } catch (error) { this.links = before; this.changed(); throw error; }
    // Saved from here on. The settings only get the mark that this file goes with them.
    try { this.writeOwnSettings(); } catch { this.log('settings.saveFailed'); }
  }
  private forgetMachine(id: string) {
    const { [id]: _, ...access } = this.links.access;
    this.links = { ...this.links, access, seen: this.links.seen.filter(x => x !== id) };
    try { this.writeSettings(); } catch { this.log('settings.saveFailed'); }
  }
  /**
   * Only in an account that requires approval: confirms by fingerprint a machine this one doesn't know that renewed the library
   * key (state `confirm`), or a linked machine nothing approved here leads to (`unverified`). Only then does this machine use a
   * key from it, or include it when renewing the key.
   */
  async verify(input: { deviceId: string }) {
    this.requirePhase(['confirm', 'connected']);
    const { deviceId } = z.object({ deviceId: z.string().min(1).max(64) }).parse(input);
    const s = this.session(); if (!s) this.stale();
    let candidate: Pin, kind: TrustCheck['kind'], addedAt = 0;
    if (this.phase === 'confirm') {
      if (!this.admitter || this.admitter.deviceId !== deviceId) throw new CloudError('CLOUD_STATE', 'That machine no longer needs confirming.');
      candidate = this.admitter; kind = 'admitter';
    } else {
      const listed = this.fleet?.devices.find(d => d.id === deviceId);
      if (!listed || listed.status !== 'trusted' || this.trustView?.status.get(deviceId) !== 'unverified') throw new CloudError('CLOUD_STATE', 'That machine doesn’t need checking.');
      if (listed.keyId !== fingerprintOf(pinOf(listed))) throw new CloudError('CLOUD_MISMATCH', 'Kiln Cloud listed that machine with keys that don’t match its fingerprint. Remove it on the account site.');
      candidate = pinOf(listed); kind = 'verify'; addedAt = listed.createdAt;
    }
    const confirmed = await this.options.confirmTrust({ kind, keyId: fingerprintOf(candidate), code: joinCode(fingerprintOf(candidate)), addedAt, selfKeyId: this.selfKeyId() });
    if (!this.alive(s!)) this.stale();
    if (!confirmed) {
      if (kind === 'admitter') { this.declined.add(candidate.signingKey); this.error = 'Not confirmed, so this machine doesn’t use the library key from it. If you don’t recognise that machine, remove it on the account site.'; this.changed(); }
      return this.state();
    }
    if (kind === 'admitter' && (this.phase !== 'confirm' || !this.admitter || !samePin(this.admitter, candidate))) this.stale();
    this.pin(s!, candidate);
    this.error = '';
    this.log(kind === 'admitter' ? 'admitter.confirmed' : 'device.verified');
    if (this.me) { const me = this.me, generation = s!.generation; await this.openKeys(generation, me); this.afterKeys(generation, me); }
    if (this.fleet) this.onFleet(s!.generation, this.fleet);
    return this.state();
  }
  // -------------------------------------------------------------------------------------------------------------------------
  // Recovery (lifecycle.ts, docs/KILN_CLOUD_RECOVERY.md)

  /** Makes a new recovery key: the person saves its file (native dialog), then Kiln Cloud gets its public half. Trusted machines only. */
  async makeRecoveryKey() { await this.lifecycle.makeRecoveryKey(); return this.state(); }
  /** A waiting machine in a locked account: opens the account site, where the person allows it to recover or start over. */
  async allowRecovery(input: { purpose: 'recover' | 'reset' }) {
    const { purpose } = z.object({ purpose: z.enum(['recover', 'reset']) }).parse(input);
    await this.lifecycle.allow(purpose); return this.state();
  }
  /** Recovers the locked library with a recovery file the person picks (native dialog), under the permission they gave. */
  async recover() { await this.lifecycle.recover(); return this.state(); }
  /** Starts a new library in a locked account, after the permission and a last native warning. */
  async startFresh() { await this.lifecycle.startFresh(); return this.state(); }
  /** The current and older library keys and who may have signed under them, for main-process code only (lifecycle.ts `LibraryAccess`). */
  libraryAccess(): LibraryAccess | null { return this.lifecycle.libraryAccess(); }

  private pin(s: Session, pin: Pin) {
    const record = s.record;
    record.pins = [...record.pins.filter(p => p.deviceId !== pin.deviceId), pin].slice(-200);
    record.removed = record.removed.filter(r => r.signingKey !== pin.signingKey);
    this.saveRecord(s.generation);
  }
  async rename(input: { name: string }) {
    this.requirePhase(['connected', 'pending', 'confirm', 'connecting']);
    this.settings!.name = nameSchema.parse(input.name); this.writeSettings();
    await this.ensureProfile(); this.changed();
    return this.state();
  }
  private requireManualSharing() {
    if (this.switchingLibrary) this.stale();
    if (this.settings?.guided) throw new CloudError('CLOUD_STATE', 'Manage the skills this machine reports in Cloud sync settings.');
  }
  /**
   * Main process only. GuidedSync has checked the session, library and confirmed setup. Change the
   * choice synchronously, before even reading the worker, so no earlier preview or upload can proceed.
   * [] owns the report and withdraws it. null leaves guided mode without reviving manual consent.
   */
  reportGuided(ids: string[] | null, libraryId?: string | null) {
    const settings = this.settings;
    if (!settings || !this.active || (ids !== null && (this.phase !== 'connected' || this.switchingLibrary))) return;
    const next = ids === null ? null : [...new Set(managedIds.parse(ids))].sort();
    const old = this.guided;
    const expected = libraryId === undefined && this.local?.library ? releaseLibraryId(this.active.record.accountId, this.local.library) : libraryId;
    if (next === null ? !settings.guided : old && old.libraryId === expected &&
        next.length === old.ids.length && next.every((id, i) => id === old.ids[i])) return;
    const previous = settings.sharing;
    const allowed = new Set(next);
    // Withdraw a broader report first, including if uploads are paused or an earlier upload is still in flight.
    if ((previous.enabled || previous.sharedAt !== null) &&
        (!old || old.libraryId !== expected || !next?.length || old.ids.some(id => !allowed.has(id)))) settings.removalPending = true;
    this.shareEpoch++; this.offer = null;
    this.guided = next === null ? null : { ids: next, libraryId: expected };
    settings.guided = next === null ? undefined : true;
    settings.sharing = { ...defaultSettings(settings.name).sharing, enabled: !!next?.length, sharedAt: previous.sharedAt };
    settings.sharedDigest = ''; settings.sharedChoice = ''; settings.sharedKeyGeneration = 0;
    try { this.writeSettings(); }
    catch (error) {
      // Never authorize a new selection if the legacy choice could not be retired durably.
      this.guided = null; settings.sharing.enabled = false;
      throw error;
    } finally {
      this.syncSoon(0);
      this.changed();
    }
  }
  /**
   * Turns sharing on, or changes what is shared, for the library in use: the chosen locations and skills, from the preview the
   * person saw (`token`, see `Offer`). The choice is bound to that library, so choosing another library later pauses sharing
   * instead of sending it. Refused (PREVIEW_STALE, nothing changed) when the preview is unknown, spent or replaced, was for
   * another session or library, or doesn't list a location or skill the choice names; and (CLOUD_STATE) when sharing was
   * stopped or the session ended while this machine's library was read. Off: see `stopSharing`.
   */
  async share(input: unknown) {
    this.requireManualSharing();
    const value = sharingSchema.parse(input);
    if (!value.enabled) return this.stopSharing();
    this.requirePhase(['connected']);
    const s = this.session(); if (!s) this.stale();
    if (!value.locations.length) throw new CloudError('INVALID_INPUT', 'Choose at least one location to share.');
    if (!value.skills.length && !value.later) throw new CloudError('INVALID_INPUT', 'Choose at least one skill to share.');
    const offer = this.offer;
    if (!offer || !value.token || value.token !== offer.token) throw stalePreview('This list isn’t the latest one shown.');
    if (offer.generation !== s!.generation || offer.accountId !== s!.record.accountId || offer.libraryEpoch !== this.libraryEpoch) { this.offer = null; throw stalePreview(); }
    const { visible, chosen } = resolveChoice(offer, value);
    const epoch = this.shareEpoch;
    // The library this machine uses now, read fresh: the choice applies only if it is still the one the preview showed.
    const local = await this.readLocal();
    if (!this.alive(s!) || this.phase !== 'connected') this.stale();
    if (offer.libraryEpoch !== this.libraryEpoch || local.scope !== offer.scope || local.library !== offer.library) { if (this.offer === offer) this.offer = null; throw stalePreview('This machine now uses another library.'); }
    if (epoch !== this.shareEpoch) throw new CloudError('CLOUD_STATE', 'Sharing changed while this machine’s skills were read, so this choice wasn’t saved. Open Share again to choose.');
    if (this.offer !== offer) throw stalePreview('This list isn’t the latest one shown.');
    this.offer = null;
    if (value.locations.some(l => !local.locations.includes(l)) || listedCopies(visible) !== listedCopies(local.copies.filter(c => value.locations.includes(c.location)))) throw stalePreview();
    const settings = this.settings!, previous = settings.sharing;
    // Every unselected visible item is excluded, even if an older caller omitted it. Keep exclusions for absent items
    // across edits so that reinstalling or renaming one never turns "later" into permission to share it.
    const excludedItems = new Set(sameLibrary(previous, local) ? previous.excludedItems : []);
    const labels = new Map(visible.map(c => [c.item, c.name]));
    for (const { item } of offer.copies) if (!labels.has(item)) excludedItems.add(itemKey(offer.scope, item));
    const skills: string[] = [], excluded: string[] = [], items: string[] = [];
    for (const [item, name] of labels) {
      const key = itemKey(offer.scope, item);
      if (chosen.has(item)) { items.push(key); skills.push(name); excludedItems.delete(key); }
      else { excludedItems.add(key); excluded.push(name); }
    }
    settings.sharing = { enabled: true, scope: offer.scope, library: offer.library, locations: [...new Set(value.locations)], skills, excluded, items, excludedItems: [...excludedItems], later: value.later, sharedAt: previous.sharedAt };
    // Anything already on its way under the previous choice stops before its next step.
    this.shareEpoch++;
    this.writeSettings(); this.changed();
    let outcome: SyncOutcome;
    try { outcome = await this.sync(true); }
    catch (error) {
      // The choice is saved; its upload is tried again, and the status says "waiting" until it is done.
      if (this.alive(s!) && !waitsForAccess(error)) this.syncSoon(this.timing.syncRetryMs);
      const message = error instanceof CloudError ? error.message : cloudErrorMessage(error);
      throw new CloudError(error instanceof CloudError ? error.code : cloudErrorCode(error) ?? 'CLOUD_UNREACHABLE', `Sharing is on, but this machine’s skills couldn’t be shared yet: ${message}`);
    }
    this.log('sharing.changed', { enabled: true, outcome });
    return this.state();
  }
  /**
   * Stops sharing: needs no preview, works offline and before a session opens. Whatever Kiln Cloud may hold of this machine is
   * deleted, an upload still on its way included (removal is idempotent), now or, when Kiln Cloud can't be reached, as soon as
   * it can (`removalPending`); the answer says which. A choice still being saved when this happens is refused.
   */
  private async stopSharing() {
    this.requirePhase(['connected', 'connecting', 'pending', 'confirm']);
    const settings = this.settings!;
    settings.sharing = { ...settings.sharing, enabled: false };
    settings.removalPending = true; settings.sharedDigest = ''; settings.sharedKeyGeneration = 0; settings.sharedChoice = '';
    this.shareEpoch++; this.offer = null;
    this.writeSettings(); this.changed();
    let outcome: SyncOutcome;
    try { outcome = await this.sync(false); }
    catch { if (this.settings === settings) this.syncSoon(this.timing.syncRetryMs); return this.state(); }
    this.log('sharing.changed', { enabled: false, outcome });
    return this.state();
  }
  /** A new access decision permits reporting again. No polling or repeated attempts on a billing refusal. */
  reportingResumed() {
    if (this.phase !== 'connected') return;
    void this.heartbeat(this.generation);
    void this.ensureProfile();
    this.syncSoon(0);
  }
  /** Something on this machine may have changed (an install, a focus after editing files): re-read, and share again if sharing. */
  localChanged() {
    for (const listener of [...this.localListeners]) listener();
    this.reportSoon();
  }
  private readonly localListeners = new Set<() => void>();
  /** CloudSync rereads its library catalog on local changes (Cloud notices don't change it). */
  onLocalChange(listener: () => void) {
    this.localListeners.add(listener);
    return () => { this.localListeners.delete(listener); };
  }
  /** Share this machine's facts again soon, without telling the local-change listeners. */
  reportSoon() {
    if (!['connected', 'connecting', 'pending', 'confirm'].includes(this.phase)) return;
    // Coming back to Kiln after fixing the clock: ask for a session at once instead of at the next slow retry.
    this.reauthorize(false);
    this.syncSoon(this.settings?.removalPending ? 0 : this.timing.publishDelayMs);
  }
  /** Cancel work before the worker can attach another library, even if opening it eventually fails. */
  libraryChanging() {
    this.switchingLibrary = true;
    this.shareEpoch++; this.libraryEpoch++; this.offer = null;
    this.local = null; this.localSeq++; this.comparison = null;
  }
  /**
   * This machine now uses another library. Whatever was being shared from the previous one stops, an open preview no longer
   * counts, and if the sharing choice was made for another library, sharing pauses and what Kiln Cloud holds from the previous
   * library is deleted.
   */
  libraryChanged() {
    this.switchingLibrary = false;
    this.shareEpoch++; this.libraryEpoch++; this.offer = null;
    this.local = null; this.localSeq++;
    if (!['connected', 'connecting', 'pending', 'confirm'].includes(this.phase)) return;
    if (this.settings?.guided) { this.reportGuided(null); return; }
    this.changed();
    this.syncSoon(0);
  }
  /**
   * For guest share links (packages/cloud/sharing.ts, apps/desktop/sharing.ts): this machine's live connection and a way to get its
   * current device session, while it is connected as a member of its account. Nothing else: no keys, no library, no records. Kiln
   * Cloud decides per call whether this device may make, list or revoke links. Null when not connected.
   */
  ownerSession(): CloudOrigins & { transport: CloudTransport; token: () => Promise<string | null>; accountId: string; deviceId: string; accountHint: string; session: number } | null {
    if (this.phase !== 'connected' || !this.active || !this.record) return null;
    const generation = this.generation;
    // Who and which session this is, so a caller can bind what it keeps (sharing consent, links) to exactly this connection.
    return {
      transport: this.active.transport, ...this.config,
      token: async () => {
        const token = await this.fetchToken(generation, false);
        return generation === this.generation && this.phase === 'connected' ? token : null;
      },
      accountId: this.record.accountId, deviceId: this.record.deviceId, accountHint: this.record.accountHint, session: generation,
    };
  }
  /**
   * For remote requests (packages/cloud/remote.ts), main process only: this machine's identity with its private keys, the machines
   * it verified and its connection, while it is a member of its account (connected, or connecting again: switching remote requests
   * off and revoking permissions work offline). Null otherwise.
   */
  remoteAccess(): RemoteAccess | null {
    const s = this.session();
    if ((this.phase !== 'connected' && this.phase !== 'connecting') || !s) return null;
    const record = s.record, live = () => this.alive(s) && (this.phase === 'connected' || this.phase === 'connecting');
    return {
      session: s.generation, ...this.config, transport: s.transport,
      device: {
        accountId: record.accountId, deviceId: record.deviceId, keyId: this.selfKeyId(),
        get signing() { if (!live()) throw new CloudError('CLOUD_STATE', 'This Kiln Cloud session has ended.'); return record.secrets.signing; },
        get encryption() { if (!live()) throw new CloudError('CLOUD_STATE', 'This Kiln Cloud session has ended.'); return record.secrets.encryption; },
      },
      pins: () => live() ? record.pins : [],
      online: () => live() && this.phase === 'connected' && this.online && this.authenticated,
      alive: live,
    };
  }
  /** Another machine's shared inventory as this one last read it, with its generation; `stale` while a newer one is listed. */
  machineInventory(deviceId: string): { generation: number; inventory: InventoryPayload; stale: boolean } | null {
    if (this.phase !== 'connected' || !this.record || deviceId === this.record.deviceId) return null;
    const held = this.inventories.get(deviceId), inventory = held ? this.inventoryOf(deviceId) : null;
    if (!held || !inventory) return null;
    const meta = this.fleet?.devices.find(d => d.id === deviceId)?.inventory;
    return { generation: held.generation, inventory, stale: !meta || meta.generation > held.generation };
  }
  /** The receiving desktop binds its foreground confirmation to the sharing choice that was visible then. */
  remoteSharingEpoch() { return this.shareEpoch; }
  /**
   * Shares this machine's inventory again now, under the person's own sharing choice (a remote refresh request the person
   * confirmed). The new generation, or null when nothing was shared (sharing off or paused, offline, another session).
   */
  async shareNow(request?: { valid(): boolean; authorize(): Promise<void> }): Promise<number | null> {
    if (this.phase !== 'connected') return null;
    const generation = this.generation, epoch = this.shareEpoch;
    const valid = () => generation === this.generation && epoch === this.shareEpoch && this.phase === 'connected'
      && this.online && this.authenticated && !!this.settings?.sharing.enabled && !this.settings.removalPending && (!request || request.valid());
    // A confirmed refresh must never force an unrelated queued sync, clear an inventory or follow a change of sharing scope.
    const run = this.chain.catch(() => {}).then(async () => {
      if (!valid()) return null;
      const outcome = await this.syncOnce(true, { valid, authorize: request?.authorize });
      return outcome === 'shared' && valid() ? this.settings?.inventoryGeneration ?? null : null;
    });
    this.chain = run;
    return run;
  }
  async refresh() {
    this.requirePhase(['connected', 'pending', 'confirm', 'connecting']);
    this.reauthorize(true);
    const generation = this.generation;
    await this.readLocal();
    if (generation !== this.generation) return this.state();
    await this.sync(false).catch(() => {});
    if (generation !== this.generation || !this.record) return this.state();
    for (const device of this.fleet?.devices ?? []) if (device.id !== this.record.deviceId && device.inventory) void this.readInventory(generation, device.id);
    return this.state();
  }
  private syncSoon(ms: number) {
    if (this.syncTimer) { clearTimeout(this.syncTimer); this.timers.delete(this.syncTimer); }
    const generation = this.generation;
    this.syncTimer = this.later(ms, () => {
      this.syncTimer = null;
      if (generation !== this.generation) return;
      // Active choices read inside syncOnce, after pending withdrawals. Deleting a report must not
      // depend on a healthy worker or a readable library.
      const settings = this.settings;
      const read = settings?.removalPending || (settings?.sharing.enabled && (settings.sharing.scope || this.guided))
        ? Promise.resolve() : this.readLocal().catch(() => {});
      void read.then(() => generation === this.generation ? this.sync(false) : undefined).catch(error => {
        if (generation !== this.generation) return;
        this.error = error instanceof CloudError ? error.message : cloudErrorMessage(error); this.changed();
        if (!waitsForAccess(error)) this.syncSoon(this.timing.syncRetryMs);
      });
    });
  }
  /** Reads this machine's inventory from the worker. Only the newest read becomes what the Machines view shows. */
  private async readLocal() {
    const seq = ++this.localSeq, generation = this.generation;
    const local = localInventorySchema.parse(await this.options.localInventory());
    if (seq === this.localSeq && generation === this.generation) { this.local = local; this.changed(); }
    return local;
  }
  /** Runs one sharing step at a time: a step asked for while one waits joins it. */
  private sync(force: boolean): Promise<SyncOutcome> {
    if (this.queued) { this.queuedForce ||= force; return this.queued; }
    const generation = this.generation;
    const run: Promise<SyncOutcome> = this.chain.catch(() => {}).then(() => {
      if (generation !== this.generation) return 'stopped';
      if (this.queued === run) this.queued = null;
      const f = this.queuedForce || force; this.queuedForce = false;
      return this.syncOnce(f);
    });
    this.queued = run; this.chain = run;
    return run;
  }
  /**
   * Brings Kiln Cloud in line with the sharing choice: deletes what must go (sharing off, or the choice was made for another
   * library), then encrypts and uploads what this machine shares, unless it is unchanged since it was last shared under the same
   * key. Every step checks that its session and sharing choice are still current; a step that isn't stops without sending.
   */
  private async syncOnce(force: boolean, remote?: { valid(): boolean; authorize?: () => Promise<void> }): Promise<SyncOutcome> {
    const s = this.session(), settings = this.settings;
    if (!s || !settings || this.switchingLibrary) return 'off';
    const epoch = this.shareEpoch, live = () => this.alive(s) && epoch === this.shareEpoch && (!remote || remote.valid());
    try {
      let local: LocalInventory | null = null;
      const sharing = settings.sharing;
      if (!settings.removalPending && sharing.enabled && (sharing.scope !== null || this.guided)) {
        local = await this.readLocal();
        if (!live()) return 'stopped';
        const libraryId = this.guided && local.library && releaseLibraryId(s.record.accountId, local.library);
        if (this.guided && libraryId && (this.guided.libraryId === undefined || this.guided.libraryId === libraryId)) {
          // Bind once per selection. Installation events re-read the copies, including a newly enrolled
          // standard location, but never add another item or follow a library identity change.
          if (!sharing.scope) {
            this.guided.libraryId = libraryId;
            const scope = local.scope;
            sharing.scope = scope; sharing.library = local.library;
            sharing.items = this.guided.ids.map(id => itemKey(scope, id));
          }
          if (sameLibrary(sharing, local)) sharing.locations = [...local.locations];
          this.comparison = null;
        }
        if (remote && !sameLibrary(sharing, local)) return 'stopped';
        // Joining the account library on an empty machine assigns its first identity. There are no item choices
        // to transfer. Pin that identity before reporting additions under the explicit future-skills opt-in.
        if (sharing.scope === local.scope && !sharing.library && local.library && sharing.later && !sharing.items.length
          && !sharing.excludedItems.length && !local.copies.length && !local.skills.length) {
          sharing.library = local.library;
          this.writeSettings(); this.changed();
        }
        // Chosen for another library: nothing from this one is sent, and what the previous one shared is deleted.
        if (!sameLibrary(sharing, local) && (sharing.sharedAt !== null || this.fleet?.devices.find(d => d.id === s.record.deviceId)?.inventory)) { settings.removalPending = true; settings.sharedDigest = ''; settings.sharedChoice = ''; this.writeSettings(); this.changed(); }
      }
      if (settings.removalPending) {
        if (!this.authenticated || !this.online) return 'waiting';
        await s.transport.mutation('inventories:remove', {});
        if (!this.alive(s)) return 'stopped';
        settings.removalPending = false; settings.sharing.sharedAt = null; settings.sharedDigest = ''; settings.sharedKeyGeneration = 0; settings.sharedChoice = '';
        this.writeSettings(); this.changed();
        this.log('inventory.removed');
        if (!live()) return 'stopped';
        if (!local && sharing.enabled) { this.syncSoon(0); return 'waiting'; }
      }
      if (!settings.sharing.enabled) return 'off';
      if (!local || !sameLibrary(settings.sharing, local)) return 'paused';
      if (this.options.canReport?.('inventory') === false) return 'waiting';
      const facts = local.library && !settings.guided ? this.options.requestFacts?.() : null;
      const scope = reportScope(settings.sharing, local, facts);
      if (!scope) return 'paused';
      const fleet = this.fleet, key = this.encryptionKey();
      if (!fleet || !key || !this.authenticated || !this.online) return 'waiting';
      const copies = settings.guided ? guidedCopies(local) : local.copies;
      const payload = buildInventory({ ...local, copies }, scope, this.now(), settings.guided === true);
      if (settings.guided) {
        if (!payload.library) return 'paused';
        if (copies.length !== local.copies.length) payload.complete = false;
        for (const skill of payload.skills) if (skill.item) skill.item = releaseItemKey(s.record.accountId, payload.library, skill.item);
      }
      // Restrict the remote report by item before handing the name-based facts helper any library rows. A namesake
      // that isn't installed, or that was left out, can never contribute a revision, an ID or an install preference.
      if (facts && payload.library) {
        const skills = local.skills.filter(skill => sharedUnder(scope, skill));
        const requests = requestFacts(payload, { skills }, { locations: scope.locations, skills: skills.map(s => s.name), excluded: [], later: false }, facts);
        if (requests) payload.requests = requests;
      }
      // Every linked machine holds the library key, so leaving one out takes a key of the report's own, sealed to the others.
      const accepted = [...(this.trustView?.accepted.values() ?? [])].filter(p => p.deviceId !== s.record.deviceId);
      const readers = accepted.filter(p => this.accessOf(p.deviceId) !== 'none'), limited = readers.length < accepted.length;
      const digest = sha256Hex(canonical({ ...payload, reportedAt: 0, ...(limited ? { readers: readers.map(p => p.deviceId + p.encryptionKey).sort() } : {}) } as unknown as CanonicalValue)), choice = choiceDigest(settings.sharing);
      const mine = fleet.devices.find(d => d.id === s.record.deviceId);
      if (!force && digest === settings.sharedDigest && settings.sharedKeyGeneration === key.generation && mine?.inventory) {
        // What Kiln Cloud has is exactly what this choice shares, so it counts as shared under it.
        if (settings.sharedChoice !== choice) { settings.sharedChoice = choice; this.writeSettings(); this.changed(); }
        return 'unchanged';
      }
      if (remote?.authorize) await remote.authorize();
      if (!live()) return 'stopped';
      const inventoryGeneration = Math.max(this.now(), settings.inventoryGeneration + 1, (mine?.inventory?.generation ?? 0) + 1);
      settings.inventoryGeneration = inventoryGeneration; this.writeSettings();
      const context = { accountId: s.record.accountId, deviceId: s.record.deviceId, keyGeneration: key.generation, generation: inventoryGeneration }, plain = utf8(JSON.stringify(payload));
      const body = limited ? utf8(JSON.stringify(await limitReport(plain, readers, context))) : plain;
      if (!live()) return 'stopped';
      const data = encryptPayload(key.key, body, payloadAad('inventory', context));
      if (data.length > CLOUD_LIMITS.inventoryChars) throw new CloudError('INVENTORY_TOO_LARGE', 'There are too many skills in these locations to share. Leave some out.');
      const chunks: string[] = [];
      for (let i = 0; i < data.length; i += CLOUD_LIMITS.chunkChars) chunks.push(data.slice(i, i + CLOUD_LIMITS.chunkChars));
      if (!live()) return 'stopped';
      const { inventoryId } = beginAnswer.parse(await s.transport.mutation('inventories:begin', { generation: inventoryGeneration, keyGeneration: key.generation, chunks: chunks.length, size: data.length, digest: sha256Hex(data) }));
      for (const [index, chunk] of chunks.entries()) {
        if (!live()) return 'stopped';
        await s.transport.mutation('inventories:put', { inventoryId, index, data: chunk });
      }
      if (!live()) return 'stopped';
      if (remote?.authorize) await remote.authorize();
      if (!live()) return 'stopped';
      await s.transport.mutation('inventories:complete', { inventoryId });
      if (!this.alive(s)) return 'stopped';
      settings.sharedKeyGeneration = key.generation; settings.sharing.sharedAt = this.now();
      // The choice changed (or sharing stopped) while this was completing: Kiln Cloud has an inventory, but not the current
      // choice's, so it isn't "shared" and the next step uploads (or deletes) again.
      const current = epoch === this.shareEpoch;
      settings.sharedDigest = current ? digest : ''; settings.sharedChoice = current ? choice : '';
      this.writeSettings();
      if (this.error && !this.error.startsWith('Kiln Cloud listed a machine')) this.error = '';
      this.changed();
      this.log('inventory.shared', { skills: payload.skills.length, chunks: chunks.length });
      return current ? 'shared' : 'stopped';
    } catch (error) {
      if (!this.alive(s)) return 'stopped';
      const code = error instanceof CloudError ? error.code : cloudErrorCode(error);
      if (code === 'DEVICE_REVOKED') { void this.revoked(s.generation); return 'stopped'; }
      // The key changed under the upload: the next fleet update shares again under the new one.
      if (code === 'CONFLICT') return 'waiting';
      throw error;
    }
  }

  /** Local authority ends synchronously. Only the detached, already authenticated connection may retire
   * the old device. Its answer never removes anything locally or acts on a newer enrollment. */
  async signOut() {
    this.requirePhase(['connected', 'pending', 'confirm', 'connecting', 'enrolling', 'unavailable', 'recovery']);
    if (this.phase === 'enrolling') return this.cancelEnrollment();
    const retire = this.authenticated && !!this.active;
    const fingerprint = this.record ? ` (${this.selfKeyId()})` : '';
    const unconfirmed = `Signed out here. Removal wasn’t confirmed. If this machine${fingerprint} is still listed, remove it on the account site.`;
    const transport = this.end(retire ? 'Signed out here. Asking Kiln Cloud to remove this machine…' : unconfirmed);
    const generation = this.generation;
    if (transport && retire) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let removed = false;
      try {
        const answer = await Promise.race([transport.mutation('devices:retire', {}), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 10_000); timer.unref?.(); })]);
        removed = z.object({ ok: z.literal(true) }).safeParse(answer).success;
      } catch (error) { removed = cloudErrorCode(error) === 'DEVICE_REVOKED'; }
      finally { clearTimeout(timer); }
      if (generation === this.generation && this.phase === 'signedOut') {
        this.notice = removed ? 'Signed out here and removed from your Kiln Cloud account.' : unconfirmed;
        this.notifyExit();
      }
    }
    await this.closeDetached(transport);
    this.log('signed.out');
    return this.state();
  }
  private async revoked(generation: number) {
    if (generation !== this.generation || !this.active) return;
    const transport = this.end('This machine was removed from your Kiln Cloud account. Your local library and installed skills are unchanged.');
    await this.closeDetached(transport);
    this.log('device.revoked');
  }
  /** End before doing any I/O. Notify the desktop immediately so that queued worker writes, preference
   * applies, sharing and remote permissions are invalidated even when both file removals fail. */
  private end(notice: string) {
    this.leaving = true;
    try {
      const transport = this.detach();
      this.notice = notice;
      this.notifyExit();
      this.cleanup!.begin();
      if (this.cleanup!.token) this.notifyExit();
      return transport;
    } finally { this.leaving = false; }
  }
  private notifyExit() {
    try { this.changed(); } catch { this.log('exit.notifyFailed'); }
  }
  retryCleanup(token: string) {
    this.requirePhase(['signedOut']);
    if (this.leaving || !token || this.cleanup?.token !== token) this.stale();
    this.cleanup!.retry();
    this.notifyExit();
    return this.state();
  }
  /** Used also on quit, which must not forget stored choices or retire the device. */
  private detach() {
    this.generation++; this.shareEpoch++;
    this.guided = null;
    const transport = this.transport; this.transport = null; this.active = null;
    this.phase = this.vault ? 'signedOut' : 'unconfigured'; this.error = ''; this.reason = '';
    this.record = null; this.settings = null; this.links = defaultLinks(); this.me = null; this.token = null; this.releaseEnrollment(); this.admitter = null; this.stored = false; this.offer = null;
    this.keys.clear(); this.keysVersion++; this.declined.clear(); this.local = null; this.authenticated = false; this.online = false; this.lifecycle.reset();
    this.authIssue = ''; this.authFailures = 0; this.authTimer = null;
    this.busy = { establish: false, rotate: false, profile: false }; this.again = { rotate: false, profile: false };
    this.keyWork = null; this.reading.clear(); this.vouching.clear(); this.linking = false; this.linkRetry = null; this.profileRetry = null; this.unsent = false; this.linkIssue = ''; this.listed = ''; this.waits.clear();
    this.chain = Promise.resolve(); this.queued = null; this.queuedForce = false;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear(); this.syncTimer = null;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.stopFleet();
    for (const stop of this.stops.splice(0)) this.unsubscribe(stop);
    return transport;
  }
  private unsubscribe(stop: () => void) {
    try { stop(); } catch { this.log('unsubscribe.failed'); }
  }
  private async closeDetached(transport: CloudTransport | null) {
    try { await transport?.close(); } catch { this.log('close.failed'); }
  }
  private async closeTransport() { const transport = this.transport; this.transport = null; await this.closeDetached(transport); }
  dismissNotice() { if (!this.cleanup?.token) this.notice = ''; this.changed(); return this.state(); }
  async close() { await this.closeDetached(this.detach()); }

  // -------------------------------------------------------------------------------------------------------------------------
  // Stored state

  /** Writes the device record, only for the session it belongs to: a late answer never resurrects a signed-out device's keys. */
  private saveRecord(generation: number) {
    if (generation !== this.generation || !this.record) return;
    try { this.vault!.save(this.record); } catch (error) { this.log('vault.saveFailed', { message: error instanceof Error ? error.name : 'error' }); }
  }
  /** A leftover settings file must never grant a later enrollment permission to report. */
  private settingsOwner() { return sha256Hex(`kiln-settings/1\n${this.record!.deviceId}\n${this.record!.secrets.signing.x}`); }
  private readSettings(): Settings | null {
    try {
      const value = JSON.parse(fs.readFileSync(this.vault!.settingsFile, 'utf8'));
      if (value.enrollment !== undefined && value.enrollment !== this.settingsOwner()) return null;
      const settings = parseSettings(value);
      if (settings.guided) settings.sharing = { ...defaultSettings(settings.name).sharing, sharedAt: settings.sharing.sharedAt };
      return settings;
    } catch { return null; }
  }
  /** `older`: the settings were last written by a Kiln without this file. */
  private readLinks(older: boolean): Links {
    let absent = false;
    try {
      const value = JSON.parse(fs.readFileSync(this.vault!.linksFile, 'utf8'));
      if (value.enrollment === this.settingsOwner()) return linksSchema.parse(value);
      // An older Kiln signed out and in again, and left this behind.
      absent = typeof value.enrollment === 'string';
    } catch (error) { absent = (error as NodeJS.ErrnoException).code === 'ENOENT'; }
    // Before per-machine access there was only this machine's Cloud sync settings, so the machines it already had keep exactly that.
    if (absent && older) return { ...defaultLinks(), access: Object.fromEntries(this.record!.pins.filter(p => p.deviceId !== this.record!.deviceId).map(p => [p.deviceId, 'change' as const])) };
    // New here, or lost: the other machines start with viewing. Whether new ones need approval is in this machine's own profile too.
    return defaultLinks();
  }
  private writeSettings() {
    // First, so settings without it are always an older Kiln's.
    this.writeLinks(); this.writeOwnSettings();
  }
  private writeLinks() {
    if (!this.settings || !this.record) return;
    this.writeStored(this.vault!.linksFile, this.links);
  }
  private writeOwnSettings() {
    if (!this.settings || !this.record) return;
    // A previous build, damaged guide store or stale selection must not turn guided items into
    // manual consent. Only GuidedSync can authorize reporting again, even for the same library.
    const sharing = this.settings.guided
      ? { ...defaultSettings(this.settings.name).sharing, sharedAt: this.settings.sharing.sharedAt }
      : this.settings.sharing;
    this.writeStored(this.vault!.settingsFile, { ...this.settings, sharing, links: true });
  }
  private writeStored(file: string, value: object) {
    try {
      fs.mkdirSync(this.options.folder, { recursive: true, mode: 0o700 });
      atomicWrite(file, JSON.stringify({ ...value, enrollment: this.settingsOwner() }, null, 2));
    } catch { throw new CloudError('CLOUD_SETTINGS', 'Kiln couldn’t save this machine’s Cloud settings. Check file permissions and try again.'); }
  }
}
