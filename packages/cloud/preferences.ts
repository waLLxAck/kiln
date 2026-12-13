/**
 * Synced preferences (docs/KILN_CLOUD_PREFERENCES.md), in the desktop's main process: the theme and the distillation types, and
 * nothing else, each synced only after the person turned it on for that field on this machine, for the library in use.
 *
 * The renderer asks for a few fixed actions (`cloudPrefs.*`, routed by apps/desktop/main.ts from the main window only) and gets
 * display text and single-use tokens: never a key, a device session, a record or a generic way to reach Kiln Cloud or the worker.
 * Values are read and written through two worker routes that touch exactly these two keys of this library's settings.json
 * (`cloudLocal.preferences`, `cloudLocal.applyPreferences`); every other setting, known to this build or not, stays as it is.
 *
 * Kiln Cloud is reached only:
 * - when the person opens the choice (`preview`: one read) or acts on it (`enable`, `resolve`, `remove`), and
 * - while at least one field is synced for the library in use: a live read of the account's two records, an upload when the value
 *   changed here, and a re-wrap of content keys after a key renewal.
 * Never while Kiln Cloud is unconfigured, signed out or nothing is turned on. Signing out (or this machine being removed) deletes
 * the choices for this account and deployment, so signing in again syncs nothing until the person turns it on again.
 *
 * Each field is one signed, encrypted record per account and library (packages/protocol/preferences.ts). A change replaces exactly
 * the version this machine last agreed with Kiln Cloud (`base`); when both this machine and another one changed the same field,
 * nothing is overwritten on either side: both values are shown until the person chooses (this machine's, the account's, or to keep
 * them different here). Removing the value from Kiln Cloud leaves a signed tombstone: every machine stops syncing that field and
 * keeps its own value, and nothing turns it back on except a new explicit choice. A fresh start of the account library drops every
 * choice. A version older than one this machine verified before is refused as a rollback.
 */
import { createHash, createHmac, createPrivateKey, randomBytes, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { decryptPayload, encryptPayload, type KeyPair } from './crypto';
import { signerAccepted, type ReleaseTrust } from './releases';
import { cloudErrorCode, cloudErrorMessage, type CloudTransport } from './transport';
import { connectionKey } from './vault';
import type { CloudOrigins } from './origins.mjs';
import type { LibraryAccess } from './lifecycle';
import type { CloudState } from './view';
import { toBase64Url, utf8 } from '../protocol/cloud';
import {
  PREFERENCE_FIELDS, PREFERENCE_LIMITS, PREFERENCE_PROTOCOL, isSealedValue, preferenceAad, preferenceKeyCheck, preferenceKeyStatement, preferenceStatement,
  valueDigest, verifyPreferenceStatement, writeProblem, type PreferenceField, type PreferencePurpose, type PreferenceStatements, type PreferenceWrite,
} from '../protocol/preferences';
import { entryTypeInfo, entryTypes } from '../agent/distill';
import { atomicWrite, noLinks } from '../storage/files';

export const THEMES = ['light', 'dark', 'system'] as const;
export type Theme = typeof THEMES[number];
export type EntryType = typeof entryTypes[number];
/** The two values that can be synced, as this library's settings hold them. */
export type PreferenceValues = { theme: Theme; distillOff: EntryType[] };
type Value = PreferenceValues[PreferenceField];

/** Main-process calls that change a synced value on this machine (apps/desktop/main.ts calls `localChanged` after each). */
export const PREFERENCE_TRIGGERS = new Set(['desktop.settings', 'desktop.theme', 'settings.distill']);

export class PreferenceError extends Error { constructor(readonly code: string, message: string) { super(message); this.name = 'PreferenceError'; } }
const refuse = (code: string, message: string): never => { throw new PreferenceError(code, message); };

// ---------------------------------------------------------------------------------------------------------------------------
// Values: strict, so nothing but a theme name or a list of known entry types is ever applied or sent

const canonicalOff = (off: readonly string[]) => entryTypes.filter(type => off.includes(type));
const valueSchemas = {
  theme: z.enum(THEMES),
  /** Known types only, each once, in `entryTypes` order, never all of them (at least one type stays on). */
  distillOff: z.array(z.enum(entryTypes)).max(entryTypes.length - 1).refine(off => JSON.stringify(off) === JSON.stringify(canonicalOff(off)), 'List each entry type once, in order.'),
};
const localSchema = z.strictObject({ library: z.string().min(1).max(4096), theme: valueSchemas.theme, distillOff: valueSchemas.distillOff });
type Local = z.infer<typeof localSchema>;
/** What is sealed: the protocol, the field and its value. Nothing else can be in it. */
const plainSchema = (field: PreferenceField) => z.strictObject({ protocol: z.literal(PREFERENCE_PROTOCOL), field: z.literal(field), value: valueSchemas[field] });
const valueOk = (field: PreferenceField, value: unknown): value is Value => valueSchemas[field].safeParse(value).success;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const LABEL: Record<PreferenceField, string> = { theme: 'Theme', distillOff: 'Distillation types' };
const STOP_FAILED = 'Syncing is paused here, but Kiln couldn’t save your choice. Try Stop again before restarting Kiln or syncing may resume.';
const THEME_LABEL: Record<Theme, string> = { light: 'Light', dark: 'Dark', system: 'Follow system' };
/** How a value is shown in Settings. */
export function describePreference(field: PreferenceField, value: Value): string {
  if (field === 'theme') return THEME_LABEL[value as Theme];
  const on = entryTypes.filter(type => !(value as EntryType[]).includes(type)).map(type => entryTypeInfo[type].plural);
  return on.length === entryTypes.length ? 'All types' : on.join(', ');
}

// ---------------------------------------------------------------------------------------------------------------------------
// What is kept privately, per deployment and account

const count = z.number().int().nonnegative();
const hex64 = z.string().regex(/^[a-f0-9]{64}$/), deviceId = z.string().regex(/^[a-z0-9]{10,64}$/);
const fieldStateSchema = z.strictObject({
  /** `sync`: kept the same as Kiln Cloud. `override`: kept different here, showing the account's value only. */
  mode: z.enum(['sync', 'override']),
  /** When this choice was made, for display only. */
  since: count,
  /** The version and value this machine and Kiln Cloud last agreed on. */
  base: z.strictObject({ version: count, value: z.union([valueSchemas.theme, valueSchemas.distillOff]) }),
});
type FieldState = z.infer<typeof fieldStateSchema>;
const scopeSchema = z.strictObject({ libraryFrom: z.number().int().positive(), fields: z.strictObject({ theme: fieldStateSchema.optional(), distillOff: fieldStateSchema.optional() }) });
const storeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** The device these choices were made on. Another enrollment (even of the same account) starts with none. */
  deviceId,
  /** Rollback protection: the newest account library and, in it, the newest version of each field this machine verified. */
  seen: z.strictObject({ libraryFrom: count, theme: count, distillOff: count }),
  /** Choices per local library (`scopeOf`): a library this machine switches to syncs nothing until turned on there. */
  scopes: z.record(hex64, scopeSchema),
  notices: z.array(z.string().max(400)).max(8),
});
type StoreData = z.infer<typeof storeSchema>;

class Store {
  data: StoreData;
  readonly problem: string;
  readonly otherDevice: boolean;
  private saved: string | null = null;
  constructor(readonly file: string, device: string) {
    let raw: unknown, missing = false;
    try {
      this.saved = this.read();
      if (this.saved === null) missing = true;
      else raw = JSON.parse(this.saved);
    } catch { /* Unreadable files are never treated as absent. */ }
    const parsed = storeSchema.safeParse(raw);
    this.otherDevice = parsed.success && parsed.data.deviceId !== device;
    const valid = parsed.success && parsed.data.deviceId === device && Object.values(parsed.data.scopes).every(scope =>
      PREFERENCE_FIELDS.every(field => !scope.fields[field] || valueOk(field, scope.fields[field].base.value)));
    this.problem = missing || valid ? '' : 'Kiln can’t verify this machine’s saved sync choices. Check access to local storage and try again.';
    this.data = valid ? parsed.data : { schemaVersion: 1, deviceId: device, seen: { libraryFrom: 0, theme: 0, distillOff: 0 }, scopes: {}, notices: [] };
  }
  private read() {
    noLinks(this.file);
    try { return fs.readFileSync(this.file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  notice(text: string) { this.data.notices = [...this.data.notices.filter(n => n !== text), text].slice(-8); }
  save() {
    // A cached enrollment cannot authorize replacing a file that has changed under it.
    if (this.problem || this.read() !== this.saved) refuse('PREFERENCES_UNAVAILABLE', 'The saved sync choices changed. Reopen Kiln and check this machine’s settings.');
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const text = JSON.stringify(this.data, null, 2);
    atomicWrite(this.file, text);
    this.saved = text;
    try { fs.chmodSync(this.file, 0o600); } catch { /* Windows: the folder's ACL applies. */ }
  }
}
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/** Keep using a matching pre-existing account file. A new enrollment gets a separate file even after a locked sign-out. */
function enrollmentFile(folder: string, deployment: string, accountId: string, deviceId: string) {
  const base = path.join(folder, `preferences-${deployment}-${sha256(`kiln-cloud-preferences/1\n${accountId}`).slice(0, 16)}`);
  const file = `${base}-${sha256(deviceId).slice(0, 16)}.json`, previous = `${base}.json`;
  if (!fs.existsSync(file) && fs.existsSync(previous) && !new Store(previous, deviceId).otherDevice) return previous;
  return file;
}
/** The local library a choice is for. */
export const scopeOf = (library: string) => sha256(`kiln-cloud-preferences-scope/1\n${path.resolve(library)}`);

// ---------------------------------------------------------------------------------------------------------------------------
// What Kiln Cloud serves (convex/preferences.ts `current`), parsed strictly and verified here

const servedWrite = z.strictObject({
  protocol: z.number(), accountId: z.string().max(64), libraryFrom: z.number(), field: z.enum(PREFERENCE_FIELDS), version: z.number(), prior: z.number(),
  op: z.enum(['set', 'delete']), keyGeneration: z.number(), keyCheck: z.string().max(64).nullable(), value: z.string().max(64).nullable(), by: z.string().max(64), createdAt: z.number(),
});
const servedRecord = z.strictObject({
  field: z.enum(PREFERENCE_FIELDS), version: z.number().int().positive(), write: servedWrite, signature: z.string().max(100), authorSigningKey: z.string().max(64),
  sealed: z.string().max(PREFERENCE_LIMITS.sealedChars).nullable(),
  keys: z.array(z.strictObject({ keyGeneration: z.number().int().positive(), wrapped: z.string().max(100), by: z.string().max(64), bySigningKey: z.string().max(64), signature: z.string().max(100) })).max(PREFERENCE_LIMITS.keptKeyGenerations + 1),
  updatedAt: z.number(),
});
const servedSchema = z.strictObject({
  accountId: z.string().max(64), libraryFrom: z.number().int().positive(), keyGeneration: z.number().int().nonnegative(), rotationNeeded: z.boolean(),
  records: z.array(servedRecord).max(PREFERENCE_FIELDS.length),
});
type Served = z.infer<typeof servedSchema>;

/** One field in Kiln Cloud, as this machine verified it. */
type Hosted =
  | { kind: 'none'; version: 0 }
  | { kind: 'set'; version: number; signature: string; write: PreferenceWrite; value: Value; contentKey: Uint8Array; wrappedThrough: number }
  | { kind: 'removed'; version: number; signature: string; write: PreferenceWrite }
  | { kind: 'unreadable'; version: number; signature: string; reason: string };
type Snapshot = { accountId: string; libraryFrom: number; keyGeneration: number; rotationNeeded: boolean; fields: Record<PreferenceField, Hosted> };
const fingerprint = (hosted: Hosted) => `${hosted.kind}:${hosted.version}:${hosted.kind === 'none' ? '' : hosted.signature}`;

/** Verifies one record end to end: shape, binding, signer, sealed digest, key commitment and the strict plaintext. */
function verifyRecord(trust: ReleaseTrust, keys: LibraryAccess['keys'], served: Served, record: Served['records'][number]): Hosted {
  const w = record.write as PreferenceWrite;
  const bad = (reason: string): Hosted => ({ kind: 'unreadable', version: record.version, signature: record.signature, reason });
  const problem = writeProblem(w);
  if (problem) return bad(problem);
  if (w.accountId !== served.accountId || w.libraryFrom !== served.libraryFrom || w.field !== record.field || w.version !== record.version) return bad('This setting belongs to another account, library or version.');
  const authored = signerAccepted(trust, w.by, record.authorSigningKey, w.keyGeneration) && verifyPreferenceStatement(record.authorSigningKey, 'preference.write', w, record.signature);
  if (w.op === 'delete') {
    if (record.sealed !== null || record.keys.length) return bad('A removal carries no value.');
    return authored ? { kind: 'removed', version: w.version, signature: record.signature, write: w } : bad('This removal isn’t signed by a machine this one trusts.');
  }
  if (record.sealed === null || !isSealedValue(record.sealed) || valueDigest(record.sealed) !== w.value) return bad('The sealed setting doesn’t match what was signed.');
  const wraps = record.keys.filter(k => signerAccepted(trust, k.by, k.bySigningKey, k.keyGeneration) && verifyPreferenceStatement(k.bySigningKey, 'preference.key', preferenceKeyStatement(w, k.keyGeneration, k.wrapped, k.by), k.signature));
  // A wrap by a machine this one trusts vouches for the record too, so a value outlives its author's removal.
  if (!authored && !wraps.length) return bad('This setting isn’t signed by a machine this one trusts.');
  for (const k of [...wraps].sort((a, b) => b.keyGeneration - a.keyGeneration)) {
    const key = keys(k.keyGeneration);
    if (!key) continue;
    let contentKey: Uint8Array, plain: unknown;
    try {
      contentKey = decryptPayload(key.key, k.wrapped, preferenceAad('content-key', { ...w, keyGeneration: k.keyGeneration }));
      if (contentKey.length !== 32 || preferenceKeyCheck(w, contentKey) !== w.keyCheck) continue;
      plain = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decryptPayload(toBase64Url(contentKey), record.sealed, preferenceAad('value', w))));
    } catch { continue; }
    const parsed = plainSchema(w.field).safeParse(plain);
    if (!parsed.success) return bad('This setting holds a value this version of Kiln doesn’t accept.');
    return { kind: 'set', version: w.version, signature: record.signature, write: w, value: parsed.data.value as Value, contentKey, wrappedThrough: Math.max(...wraps.map(x => x.keyGeneration)) };
  }
  return bad('This machine can’t open this setting yet.');
}

function signPreference<P extends PreferencePurpose>(signing: KeyPair, purpose: P, payload: PreferenceStatements[P]) {
  const key = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: signing.d, x: signing.x }, format: 'jwk' });
  return toBase64Url(new Uint8Array(sign(null, preferenceStatement(purpose, payload), key)));
}

// ---------------------------------------------------------------------------------------------------------------------------
// What the renderer sees

export type PreferenceFieldView = {
  field: PreferenceField;
  label: string;
  /**
   * off: not synced here. synced: the same as Kiln Cloud. waiting: a change is on its way (or Kiln Cloud can't be reached).
   * conflict: changed here and elsewhere; choose. kept: kept different here. problem: see `detail`; nothing was changed.
   */
  state: 'off' | 'synced' | 'waiting' | 'conflict' | 'kept' | 'problem';
  local: string;
  /** Kiln Cloud's value as this machine verified it, when it is watching; null otherwise. */
  account: string | null;
  since: number | null;
  detail: string;
  /** Bound to the local enrollment and library, valid across a disconnect. */
  stopToken: string | null;
  /** For `cloudPrefs.resolve` while in conflict, and for `cloudPrefs.remove` while Kiln Cloud holds a value. */
  resolveToken: string | null;
  removeToken: string | null;
};
export type PreferencesView = {
  /** hidden: Kiln Cloud isn't set up in this build. signedOut: sign in first. waiting: not connected or no library key yet. */
  status: 'hidden' | 'signedOut' | 'waiting' | 'ready';
  reason: string;
  fields: PreferenceFieldView[];
  notices: string[];
};
export type PreferencesPreview = {
  /** Sent back with the choice (`cloudPrefs.enable`); refused when this machine's or the account's value changed since. */
  token: string;
  expiresAt: number;
  fields: {
    field: PreferenceField; label: string; local: string;
    account: string | null;
    accountState: 'none' | 'value' | 'removed' | 'unreadable';
    detail: string;
    /** The values are already the same: turning it on changes nothing on either side. */
    same: boolean;
    mode: 'off' | 'sync' | 'override';
    removeToken: string | null;
  }[];
};

const tokenSchema = z.string().regex(/^[a-f0-9]{32}$/);
const fieldSchema = z.enum(PREFERENCE_FIELDS);
const args = {
  none: z.strictObject({}),
  enable: z.strictObject({ token: tokenSchema, field: fieldSchema, use: z.enum(['mine', 'account']) }),
  stop: z.strictObject({ field: fieldSchema, token: tokenSchema.optional() }),
  resolve: z.strictObject({ token: tokenSchema, field: fieldSchema, choose: z.enum(['mine', 'account', 'here']) }),
  remove: z.strictObject({ token: tokenSchema, field: fieldSchema, confirm: z.literal(true) }),
};

// ---------------------------------------------------------------------------------------------------------------------------
// The service

type OwnerSession = CloudOrigins & { transport: CloudTransport; session: number; accountId: string; deviceId: string };
type Enrollment = { file: string; deployment: string; accountId: string; deviceId: string };
type Binding = Enrollment & { owner: OwnerSession | null };
export type PreferenceDeps = {
  /** The backend worker's RPC: `cloudLocal.preferences` and `cloudLocal.applyPreferences` only. */
  rpc: (method: 'cloudLocal.preferences' | 'cloudLocal.applyPreferences', args: unknown) => Promise<unknown>;
  cloud: {
    state(): CloudState; ownerSession(): OwnerSession | null; libraryAccess(): LibraryAccess | null;
    /** Also available while reconnecting, before the first subscription can report device removal. */
    remoteAccess?(): CloudOrigins & { device: { accountId: string; deviceId: string } } | null;
  };
  /** This machine's private Kiln Cloud folder. */
  folder: string;
  /** The library in use (its canonical folder), as the worker reports it. */
  library: () => string;
  /** A value from Kiln Cloud was written here: the windows show it at once. */
  onApplied?: (values: Partial<PreferenceValues>) => void;
  onChange?: () => void;
  log?: (event: string, fields?: Record<string, unknown>) => void;
  now?: () => number;
  timing?: { debounceMs?: number; retryMs?: number; maxRetryMs?: number; callMs?: number; offerMs?: number };
};
type Live = {
  key: string; transport: CloudTransport; access: LibraryAccess; accountId: string; deviceId: string; store: Store;
  stop: (() => void) | null; served: unknown; watchError: string;
};
type Choice = { live: Live; scope: string; check: () => void };
type Sealed = { field: PreferenceField; value: Value; version: number; prior: number; keyGeneration: number; key: string; signature: string; request: Record<string, unknown> };
type Offer = { key: string; scope: string; epoch: number; libraryFrom: number; expiresAt: number; fields: Partial<Record<PreferenceField, { local: string; hosted: string }>> };

export class CloudPreferences {
  private live: Live | null = null;
  /** Bumped whenever what this machine syncs for changes (session, library, sign-out): older work stops where it is. */
  private epoch = 0;
  private revisions = { theme: 0, distillOff: 0 };
  private pendingWrites = new Map<PreferenceField, Int32Array>();
  private changing = 0;
  private enrollment: Enrollment | null = null;
  private salt = randomBytes(32);
  /** Failed local writes stay paused for this process, even when reconnecting reloads the old choice. */
  private failedStops = new Set<string>();
  private offers = new Map<string, Offer>();
  private inflight = new Map<PreferenceField, Sealed>();
  private problems: Partial<Record<PreferenceField, string>> = {};
  /** Fields whose change waits for Kiln Cloud to be reachable (shown as waiting, not as a problem). */
  private offline = new Set<PreferenceField>();
  /** The version this machine just wrote, per field, until the live read shows it (an older one meanwhile is no rollback). */
  private awaiting: Partial<Record<PreferenceField, number>> = {};
  private error = '';
  private snapshot: Snapshot | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryMs = 0;
  private rewrapped = '';
  private closed = false;

  constructor(private deps: PreferenceDeps) {}
  private now() { return (this.deps.now ?? Date.now)(); }
  private timing(name: keyof NonNullable<PreferenceDeps['timing']>, fallback: number) { return this.deps.timing?.[name] ?? fallback; }
  private log(event: string, fields?: Record<string, unknown>) { this.deps.log?.(`cloud.preferences.${event}`, fields); }
  private changed() { this.deps.onChange?.(); }

  /** The renderer's fixed actions. */
  async call(method: string, input: unknown): Promise<unknown> {
    switch (method) {
      case 'cloudPrefs.state': args.none.parse(input ?? {}); return this.view();
      case 'cloudPrefs.refresh': args.none.parse(input ?? {}); this.schedule(0); return this.view();
      case 'cloudPrefs.preview': args.none.parse(input ?? {}); return this.choice(undefined, c => this.preview(c));
      case 'cloudPrefs.enable': { const a = args.enable.parse(input); return this.choice(a.field, c => this.enable(c, a)); }
      case 'cloudPrefs.stop': return this.stopField(args.stop.parse(input));
      case 'cloudPrefs.resolve': { const a = args.resolve.parse(input); return this.choice(a.field, c => this.resolve(c, a)); }
      case 'cloudPrefs.remove': { const a = args.remove.parse(input); return this.choice(a.field, c => this.remove(c, a)); }
      case 'cloudPrefs.dismiss': { args.none.parse(input ?? {}); const live = this.session(); if (live && live.store.data.notices.length) { live.store.data.notices = []; live.store.save(); } return this.view(); }
      default: return refuse('UNKNOWN_METHOD', 'Unknown Kiln Cloud action.');
    }
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Lifecycle

  /** End the old session immediately, even when another operation is holding the serial queue. */
  cloudChanged() {
    if (this.closed) return;
    const state = this.deps.cloud.state();
    if (state.status === 'signedOut') {
      this.reset();
      if (this.enrollment) {
        const { file, deviceId } = this.enrollment;
        try {
          if (!new Store(file, deviceId).problem) { fs.rmSync(file, { force: true }); this.log('forgotten'); }
        }
        catch { this.log('forget.failed'); } // A new enrollment also refuses the old device's file.
        this.enrollment = null;
      }
      return;
    }
    if (state.status === 'unconfigured') { this.reset(); this.enrollment = null; return; }
    if (this.session(this.binding(state))) this.schedule(0);
  }
  libraryChanging() { this.changing++; this.reset(); }
  /** This machine now uses another library: nothing confirmed or prepared for the previous one counts. */
  libraryChanged() {
    if (this.changing) this.changing--;
    this.reset();
    this.schedule(0);
  }
  /** The theme or the distillation types may have changed here. */
  localChanged() { this.schedule(this.timing('debounceMs', 250)); }
  close() { this.closed = true; this.reset(); }

  /** Invalidate even an opt-in that hasn't been saved or a write still queued in the worker. */
  private invalidate(field: PreferenceField) {
    this.revisions[field]++;
    const pending = this.pendingWrites.get(field);
    if (pending) Atomics.store(pending, 0, 1);
    this.pendingWrites.delete(field);
    for (const offer of this.offers.values()) delete offer.fields[field];
    this.inflight.delete(field); this.offline.delete(field); delete this.problems[field]; delete this.awaiting[field];
  }
  private reset() {
    this.epoch++;
    if (this.timer) clearTimeout(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.timer = null; this.retryTimer = null; this.retryMs = 0;
    this.offers.clear();
    for (const field of PREFERENCE_FIELDS) this.invalidate(field);
    const old = this.live;
    this.live = null; old?.stop?.();
    this.error = ''; this.snapshot = null; this.rewrapped = '';
    this.chain = Promise.resolve();
  }
  /** Local consent needs only this enrollment. Never use a remembered file to infer the current identity. */
  private binding(state = this.deps.cloud.state()): Binding | null {
    if (this.closed || (state.status !== 'connecting' && state.status !== 'connected')) return null;
    const owner = this.deps.cloud.ownerSession(), remote = this.deps.cloud.remoteAccess?.();
    if (owner && remote && (connectionKey(owner) !== connectionKey(remote) || owner.accountId !== remote.device.accountId || owner.deviceId !== remote.device.deviceId)) {
      this.enrollment = null;
      return null;
    }
    const origins = owner ?? remote, device = owner ?? remote?.device;
    if (!origins || !device?.accountId || !device.deviceId) return null;
    const { accountId, deviceId } = device, deployment = connectionKey(origins);
    if (this.enrollment?.deployment !== deployment || this.enrollment.accountId !== accountId || this.enrollment.deviceId !== deviceId) {
      this.enrollment = { deployment, accountId, deviceId, file: enrollmentFile(this.deps.folder, deployment, accountId, deviceId) };
    }
    if (this.changing || !this.deps.library()) return null;
    return { ...this.enrollment, owner: state.status === 'connected' && state.online && state.ready ? owner : null };
  }
  /** Losing authority ends all live work, even if this enrollment can still manage local choices. */
  private session(binding = this.binding()): Live | null {
    const owner = binding?.owner, access = owner && this.deps.cloud.libraryAccess();
    const device = access?.device();
    if (!owner || !access || !device || owner.accountId !== device.accountId || owner.deviceId !== device.deviceId) {
      if (this.live) this.reset();
      return null;
    }
    const key = `${binding.file}/${device.deviceId}/${owner.session}/${this.scope()}`;
    if (this.live && this.live.key === key && this.live.transport === owner.transport) return this.live;
    if (this.live) this.reset();
    const store = new Store(binding.file, device.deviceId);
    if (store.problem) return null;
    this.live = { key, transport: owner.transport, access, accountId: device.accountId, deviceId: device.deviceId, store, stop: null, served: null, watchError: '' };
    return this.live;
  }
  private require(): Live {
    const status = this.deps.cloud.state().status;
    if (status === 'unconfigured') refuse('NOT_CONFIGURED', 'Kiln Cloud isn’t set up in this build.');
    return this.session() ?? refuse('NOT_CONNECTED', 'Connect this machine to Kiln Cloud first (Machines). It needs the library key to sync settings.');
  }
  private scope() { return scopeOf(this.deps.library()); }
  private consent(live: Live, field: PreferenceField, scope = this.scope()) {
    const state = live.store.data.scopes[scope]?.fields[field];
    if (state && this.failedStops.size && this.failedStops.has(this.stopToken(live.store, scope, field)!)) return undefined;
    return state;
  }
  private anyConsent(live: Live, scope = this.scope()) { return PREFERENCE_FIELDS.some(field => this.consent(live, field, scope)); }

  /** Bind at dispatch, before queueing. A later Stop affects only its own field. */
  private choice<T>(field: PreferenceField | undefined, run: (choice: Choice) => Promise<T>) {
    const live = this.require(), scope = this.scope(), epoch = this.epoch, revisions = { ...this.revisions };
    const checkSession = () => {
      if (this.epoch !== epoch || this.session() !== live || this.scope() !== scope) {
        refuse('PREVIEW_STALE', 'This choice is out of date. Open it again.');
      }
    };
    const check = () => {
      checkSession();
      if (field ? revisions[field] !== this.revisions[field] : PREFERENCE_FIELDS.some(f => revisions[f] !== this.revisions[f])) {
        refuse('PREVIEW_STALE', 'This choice is out of date. Open it again.');
      }
    };
    return this.serial(async () => {
      check();
      const result = await run({ live, scope, check });
      checkSession();
      return result;
    });
  }

  /** One action or sync pass at a time, so a choice never interleaves with a pass that read older state. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.catch(() => {});
    return run;
  }
  private schedule(ms: number) {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    const epoch = this.epoch;
    this.timer = setTimeout(() => { this.timer = null; void this.serial(async () => { if (epoch === this.epoch) await this.pass(); }).catch(error => this.log('pass.failed', { message: error instanceof Error ? error.name : 'error' })); }, ms);
    this.timer.unref?.();
  }
  private retryLater() {
    if (this.closed || this.retryTimer) return;
    this.retryMs = Math.min(this.retryMs ? this.retryMs * 2 : this.timing('retryMs', 5_000), this.timing('maxRetryMs', 300_000));
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.schedule(0); }, this.retryMs);
    this.retryTimer.unref?.();
  }
  private within<T>(promise: Promise<T>): Promise<T> {
    const ms = this.timing('callMs', 30_000);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Kiln Cloud didn’t answer in time.')), ms);
      timer.unref?.();
      promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
    });
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Reading: this machine's values and Kiln Cloud's

  private async readLocal(): Promise<Local> {
    const local = localSchema.parse(await this.deps.rpc('cloudLocal.preferences', {}));
    if (scopeOf(local.library) !== this.scope()) refuse('LIBRARY_CHANGED', 'The library changed meanwhile. Try again.');
    return local;
  }
  /** Writes values that came from Kiln Cloud, each only while it is still `expect` here. */
  private async writeLocal(library: string, field: PreferenceField, value: Value, prior: Value) {
    const values = { [field]: value }, expect = { [field]: prior };
    // A per-write flag crosses the worker queue by reference. Stop can cancel until the worker claims the write.
    const cancelled = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    this.pendingWrites.set(field, cancelled);
    try {
      const local = localSchema.parse(await this.deps.rpc('cloudLocal.applyPreferences', { library, values, expect, cancelled: cancelled.buffer }));
      if (this.pendingWrites.get(field) !== cancelled || local.library !== library || this.deps.library() !== library) {
        return refuse('PREVIEW_STALE', 'This choice is out of date. Open it again.');
      }
      this.deps.onApplied?.(values);
      return local;
    } finally {
      Atomics.store(cancelled, 0, 1);
      if (this.pendingWrites.get(field) === cancelled) this.pendingWrites.delete(field);
    }
  }
  private verify(live: Live, raw: unknown): Snapshot {
    const parsed = servedSchema.safeParse(raw);
    if (!parsed.success) return refuse('UNREADABLE', 'Kiln Cloud sent settings this version of Kiln can’t read.');
    const served = parsed.data;
    if (served.accountId !== live.accountId) return refuse('UNREADABLE', 'Kiln Cloud sent settings of another account.');
    if (new Set(served.records.map(r => r.field)).size !== served.records.length) return refuse('UNREADABLE', 'Kiln Cloud sent a setting twice.');
    const trust = live.access.trust(), fields = {} as Record<PreferenceField, Hosted>;
    for (const field of PREFERENCE_FIELDS) {
      const record = served.records.find(r => r.field === field);
      fields[field] = record ? verifyRecord(trust, live.access.keys, served, record) : { kind: 'none', version: 0 };
    }
    return { accountId: served.accountId, libraryFrom: served.libraryFrom, keyGeneration: served.keyGeneration, rotationNeeded: served.rotationNeeded, fields };
  }
  /** One explicit read, for a choice the person is making now. */
  private async read(live: Live, check: () => void): Promise<Snapshot> {
    let raw: unknown;
    try { raw = await this.within(live.transport.query('preferences:current', {})); } catch (error) { check(); return refuse(cloudErrorCode(error) ?? 'UNAVAILABLE', cloudErrorMessage(error)); }
    check();
    return this.verify(live, raw);
  }
  /**
   * Rollback protection: a library older than one seen, or a field at a version older than one verified (or gone after one was),
   * is refused. A newer library (a fresh start of the account library) drops every choice made for the old one.
   */
  private observe(live: Live, snap: Snapshot): { stale: PreferenceField[]; restarted: boolean } {
    const data = live.store.data, stale: PreferenceField[] = [];
    let dirty = false, restarted = false;
    if (snap.libraryFrom < data.seen.libraryFrom) return { stale: [...PREFERENCE_FIELDS], restarted: false };
    if (snap.libraryFrom > data.seen.libraryFrom) { data.seen = { libraryFrom: snap.libraryFrom, theme: 0, distillOff: 0 }; dirty = true; }
    for (const [scope, state] of Object.entries(data.scopes)) if (state.libraryFrom < snap.libraryFrom) {
      delete data.scopes[scope]; restarted = true; dirty = true;
    }
    if (restarted) {
      for (const field of PREFERENCE_FIELDS) this.invalidate(field);
      data.notices = [...data.notices, 'Your Kiln Cloud library was started over, so this machine stopped syncing its theme and distillation types. Turn them on again to choose.'].slice(-8);
    }
    for (const field of PREFERENCE_FIELDS) {
      const hosted = snap.fields[field];
      if (hosted.kind === 'unreadable') continue;
      if (hosted.version < data.seen[field]) { stale.push(field); continue; }
      if (hosted.version > data.seen[field]) { data.seen[field] = hosted.version; dirty = true; }
    }
    if (dirty) live.store.save();
    return { stale, restarted };
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // The sync pass: runs after every change here, in Kiln Cloud or in the session, while a field is synced for this library

  private startWatch(live: Live) {
    if (live.stop) return;
    let watching = true;
    const unsubscribe = live.transport.watch('preferences:current', {}, value => {
      if (!watching || this.live !== live) return;
      live.served = value; live.watchError = ''; this.retryMs = 0;
      this.schedule(0);
    }, error => {
      if (!watching || this.live !== live) return;
      watching = false;
      live.watchError = cloudErrorMessage(error); live.stop?.(); live.stop = null;
      this.changed(); this.retryLater();
    });
    if (watching) live.stop = () => { watching = false; unsubscribe(); };
    else unsubscribe();
  }
  private stopWatch(live: Live) { live.stop?.(); live.stop = null; live.served = null; live.watchError = ''; this.snapshot = null; this.error = ''; }

  private async pass() {
    const live = this.session();
    if (!live) return;
    const epoch = this.epoch, scope = this.scope(), alive = () => this.epoch === epoch && this.session() === live && this.scope() === scope;
    if (!this.anyConsent(live, scope)) { if (live.stop) { this.stopWatch(live); this.changed(); } return; }
    this.startWatch(live);
    if (!live.served) return;
    let snap: Snapshot;
    try { snap = this.verify(live, live.served); } catch (error) { this.error = error instanceof Error ? error.message : 'Kiln Cloud’s settings couldn’t be read.'; this.changed(); return; }
    this.error = '';
    const { stale, restarted } = this.observe(live, snap);
    this.snapshot = snap;
    if (restarted && !this.anyConsent(live, scope)) { this.stopWatch(live); this.changed(); return; }
    let local: Local;
    try { local = await this.readLocal(); } catch { return; }
    if (!alive()) return;
    for (const field of PREFERENCE_FIELDS) {
      if (!alive()) return;
      const state = this.consent(live, field, scope);
      if (!state) { this.inflight.delete(field); this.offline.delete(field); delete this.problems[field]; continue; }
      const wrote = this.awaiting[field];
      if (wrote !== undefined) { if (snap.fields[field].version >= wrote) delete this.awaiting[field]; else continue; }
      if (stale.includes(field) || snap.fields[field].version < state.base.version || (snap.fields[field].kind === 'none' && state.base.version > 0)) {
        this.problems[field] = 'Kiln Cloud shows an older version of this setting than this machine has seen, so nothing was changed. If this lasts, turn syncing off and on again.';
        continue;
      }
      local = await this.syncField(live, snap, field, state, local, () => alive() && this.consent(live, field, scope) === state);
    }
    if (!alive()) return;
    if (this.anyConsent(live, scope)) await this.rewrap(live, snap);
    else this.stopWatch(live);
    if (alive()) this.changed();
  }

  private async syncField(live: Live, snap: Snapshot, field: PreferenceField, state: FieldState, local: Local, alive: () => boolean): Promise<Local> {
    const hosted = snap.fields[field], mine = local[field];
    if (hosted.kind === 'unreadable') { this.problems[field] = `${hosted.reason} Nothing was changed here.`; return local; }
    delete this.problems[field];
    if (hosted.kind === 'removed') {
      // A removal stops syncing everywhere, for every library on this machine; each keeps its own value.
      this.stopEverywhere(live, field);
      if (hosted.write.by !== live.deviceId) live.store.notice(`${LABEL[field]} was removed from Kiln Cloud on another machine, so this machine stopped syncing it and kept its own.`);
      live.store.save(); this.inflight.delete(field);
      return local;
    }
    if (state.mode === 'override' || hosted.kind === 'none') return local;
    const sent = this.inflight.get(field);
    if (sent && hosted.version === sent.version && hosted.signature === sent.signature) {
      // Our own write, whose answer was lost: it landed.
      this.agree(live, field, state, hosted.version, sent.value); this.inflight.delete(field);
      return local;
    }
    if (hosted.version === state.base.version) {
      // Only one record can ever hold a version: another value under the version agreed on is a fork, never applied.
      if (!same(hosted.value, state.base.value)) { this.problems[field] = 'Kiln Cloud shows a different value for a version this machine already has, so nothing was changed. If this lasts, turn syncing off and on again.'; return local; }
      if (same(mine, state.base.value)) { this.inflight.delete(field); this.offline.delete(field); return local; }
      await this.upload(live, snap, field, mine, hosted.version, state, alive);
      return local;
    }
    this.inflight.delete(field); this.offline.delete(field);
    if (same(mine, hosted.value)) { this.agree(live, field, state, hosted.version, hosted.value); return local; }
    if (!same(mine, state.base.value)) return local; // Changed here and in Kiln Cloud: shown as a conflict until the person chooses.
    try {
      const next = await this.writeLocal(local.library, field, hosted.value, mine);
      if (!alive()) return next;
      this.agree(live, field, state, hosted.version, hosted.value);
      this.log('applied', { field, version: hosted.version });
      return next;
    } catch (error) {
      // Changed here meanwhile: the next pass sees both values.
      if (!alive()) return local;
      if ((error as { code?: unknown })?.code !== 'PREFERENCE_CHANGED') this.problems[field] = 'This setting couldn’t be written on this machine.';
      this.schedule(this.timing('debounceMs', 250));
      return local;
    }
  }
  private agree(live: Live, field: PreferenceField, state: FieldState, version: number, value: Value) {
    state.base = { version, value };
    live.store.data.seen[field] = Math.max(live.store.data.seen[field], version);
    live.store.save();
  }
  private stopEverywhere(live: Live, field: PreferenceField) {
    this.invalidate(field);
    for (const scope of Object.values(live.store.data.scopes)) delete scope.fields[field];
    for (const [key, scope] of Object.entries(live.store.data.scopes)) if (!PREFERENCE_FIELDS.some(f => scope.fields[f])) delete live.store.data.scopes[key];
  }

  /** Seals and signs one value as the next version after `prior`, under the account's current library key. */
  private seal(live: Live, snap: Snapshot, field: PreferenceField, value: Value, prior: number): Sealed {
    const keyGeneration = snap.keyGeneration, key = live.access.keys(keyGeneration);
    if (snap.rotationNeeded || keyGeneration < 1 || live.access.keyGeneration() !== keyGeneration || !key?.encrypt) return refuse('NO_KEY', 'This machine is waiting for the current library key before it can send settings.');
    const { signing } = live.access.device(), version = prior + 1, contentKey = new Uint8Array(randomBytes(32)), contentKeyText = toBase64Url(contentKey);
    const scope = { accountId: live.accountId, libraryFrom: snap.libraryFrom, field, version, keyGeneration };
    const sealed = encryptPayload(contentKeyText, utf8(JSON.stringify({ protocol: PREFERENCE_PROTOCOL, field, value })), preferenceAad('value', scope));
    const write: PreferenceWrite = {
      protocol: PREFERENCE_PROTOCOL, accountId: live.accountId, libraryFrom: snap.libraryFrom, field, version, prior, op: 'set', keyGeneration,
      keyCheck: preferenceKeyCheck(scope, contentKey), value: valueDigest(sealed), by: live.deviceId, createdAt: this.now(),
    };
    const problem = writeProblem(write);
    if (problem) return refuse('INVALID_INPUT', problem);
    const signature = signPreference(signing, 'preference.write', write);
    const wrapped = encryptPayload(key.key, contentKey, preferenceAad('content-key', scope));
    const keySignature = signPreference(signing, 'preference.key', preferenceKeyStatement(write, keyGeneration, wrapped, live.deviceId));
    return { field, value, version, prior, keyGeneration, key: live.key, signature, request: { write, signature, sealed, key: { wrapped, signature: keySignature } } };
  }
  private async upload(live: Live, snap: Snapshot, field: PreferenceField, value: Value, prior: number, state: FieldState, alive: () => boolean) {
    let sent = this.inflight.get(field);
    try {
      // The same signed write again after a lost answer, so it can't land twice as two versions.
      if (!sent || sent.key !== live.key || sent.prior !== prior || sent.keyGeneration !== snap.keyGeneration || !same(sent.value, value)) sent = this.seal(live, snap, field, value, prior);
    } catch (error) { this.problems[field] = error instanceof Error ? error.message : 'This setting couldn’t be sealed.'; return; }
    this.inflight.set(field, sent);
    try {
      await this.within(live.transport.mutation('preferences:set', sent.request));
      if (!alive()) return;
      this.retryMs = 0; this.offline.delete(field);
      this.agree(live, field, state, sent.version, value); this.inflight.delete(field); this.awaiting[field] = sent.version;
      this.log('sent', { field, version: sent.version });
    } catch (error) {
      if (!alive()) return;
      const code = cloudErrorCode(error);
      if (!code) { this.offline.add(field); this.retryLater(); return; }
      this.inflight.delete(field);
      if (code === 'CONFLICT') { this.retryLater(); return; } // A newer version or key: the live read shows it.
      this.problems[field] = cloudErrorMessage(error);
      if (code === 'PAUSED' || code === 'RATE_LIMITED' || code === 'UNAVAILABLE') this.retryLater();
      this.log('send.failed', { field, code });
    }
  }
  /** After a key renewal: content keys wrapped again under the current generation, never the values or their signatures. */
  private async rewrap(live: Live, snap: Snapshot) {
    const g = snap.keyGeneration, key = live.access.keys(g);
    if (snap.rotationNeeded || g < 1 || live.access.keyGeneration() !== g || !key?.encrypt) return;
    const due = PREFERENCE_FIELDS.filter(field => this.consent(live, field)).map(field => snap.fields[field]).filter((h): h is Extract<Hosted, { kind: 'set' }> => h.kind === 'set' && h.wrappedThrough < g);
    const mark = `${live.key}/${g}/${due.map(h => `${h.write.field}:${h.version}`).join(',')}`;
    if (!due.length || this.rewrapped === mark) return;
    this.rewrapped = mark;
    const { signing } = live.access.device();
    const entries = due.map(h => {
      const wrapped = encryptPayload(key.key, h.contentKey, preferenceAad('content-key', { ...h.write, keyGeneration: g }));
      return { field: h.write.field, version: h.version, wrapped, signature: signPreference(signing, 'preference.key', preferenceKeyStatement(h.write, g, wrapped, live.deviceId)) };
    });
    try { await this.within(live.transport.mutation('preferences:rewrap', { keyGeneration: g, entries })); this.log('rewrapped', { generation: g, fields: entries.length }); }
    catch (error) { if (this.live !== live) return; this.log('rewrap.failed', { code: cloudErrorCode(error) ?? 'network' }); this.rewrapped = ''; if (!cloudErrorCode(error)) this.retryLater(); }
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // The person's choices

  private token(parts: (string | number)[]) { return createHmac('sha256', this.salt).update(JSON.stringify(parts)).digest('hex').slice(0, 32); }
  private stopToken(store: Store, scope: string, field: PreferenceField) {
    const held = store.data.scopes[scope], choice = held?.fields[field];
    return choice ? this.token(['stop', store.file, store.data.deviceId, scope, held.libraryFrom, field, choice.since]) : null;
  }
  private resolveToken(live: Live, scope: string, field: PreferenceField, hosted: Hosted, local: Value, base: FieldState['base']) { return this.token(['resolve', live.key, this.epoch, scope, field, this.revisions[field], fingerprint(hosted), JSON.stringify(local), base.version]); }
  private removeToken(live: Live, scope: string, field: PreferenceField, hosted: Hosted) { return this.token(['remove', live.key, this.epoch, scope, field, this.revisions[field], fingerprint(hosted)]); }
  private removable(hosted: Hosted) { return hosted.kind === 'set' || hosted.kind === 'unreadable'; }

  /** Opened by the person: one read of Kiln Cloud, and both values side by side for each field. */
  private async preview({ live, scope, check }: Choice): Promise<PreferencesPreview> {
    const epoch = this.epoch, snap = await this.read(live, check);
    check();
    const local = await this.readLocal();
    check();
    const { stale } = this.observe(live, snap);
    const token = randomBytes(16).toString('hex'), expiresAt = this.now() + this.timing('offerMs', 15 * 60_000);
    const offer: Offer = { key: live.key, scope, epoch, libraryFrom: snap.libraryFrom, expiresAt, fields: {} };
    const fields: PreferencesPreview['fields'] = PREFERENCE_FIELDS.map(field => {
      const hosted = snap.fields[field], state = this.consent(live, field, scope);
      // An already synced field can be in conflict. Only resolve, with its own token, may settle it.
      if (state?.mode !== 'sync') offer.fields[field] = { local: JSON.stringify(local[field]), hosted: fingerprint(hosted) };
      const rolledBack = stale.includes(field);
      const accountState = rolledBack ? 'unreadable' : hosted.kind === 'set' ? 'value' : hosted.kind === 'removed' ? 'removed' : hosted.kind;
      const detail = rolledBack ? 'Kiln Cloud shows an older version than this machine has seen.'
        : hosted.kind === 'unreadable' ? hosted.reason
        : hosted.kind === 'removed' ? 'Removed from Kiln Cloud. Turning it on sends this machine’s value.'
        : hosted.kind === 'none' ? 'Not in Kiln Cloud yet. Turning it on sends this machine’s value.' : '';
      return {
        field, label: LABEL[field], local: describePreference(field, local[field]),
        account: hosted.kind === 'set' && !rolledBack ? describePreference(field, hosted.value) : null,
        accountState, detail, same: hosted.kind === 'set' && !rolledBack && same(hosted.value, local[field]),
        mode: state ? state.mode : 'off', removeToken: this.removable(hosted) ? this.removeToken(live, scope, field, hosted) : null,
      };
    });
    this.offers.set(token, offer);
    for (const [key, held] of this.offers) if (held.expiresAt < this.now()) this.offers.delete(key);
    return { token, expiresAt, fields };
  }

  /**
   * Turns one field on, with the value the person chose: this machine's (sent to Kiln Cloud) or the account's (written here).
   * Refused when either value changed since the preview; saved only once it worked.
   */
  private async enable({ live, scope, check }: Choice, input: z.infer<typeof args.enable>) {
    const offer = this.offers.get(input.token);
    const seen = offer?.fields[input.field];
    if (!offer || !seen || offer.expiresAt < this.now() || offer.key !== live.key || offer.scope !== scope || offer.epoch !== this.epoch) return refuse('PREVIEW_STALE', 'This choice is out of date. Open it again.');
    const snap = await this.read(live, check), hosted = snap.fields[input.field];
    check();
    if (snap.libraryFrom !== offer.libraryFrom || fingerprint(hosted) !== seen.hosted) return refuse('PREVIEW_STALE', 'Kiln Cloud’s value changed since you looked. Open the choice again.');
    const local = await this.readLocal(), mine = local[input.field];
    check();
    if (offer.expiresAt < this.now() || JSON.stringify(mine) !== seen.local) return refuse('PREVIEW_STALE', 'This choice is out of date. Open it again.');
    const { stale } = this.observe(live, snap);
    check();
    if (stale.includes(input.field)) return refuse('ROLLBACK', 'Kiln Cloud shows an older version of this setting than this machine has seen. Nothing was changed.');
    let base: FieldState['base'];
    if (input.use === 'account') {
      if (hosted.kind !== 'set') return refuse('NOTHING_TO_USE', 'Kiln Cloud has no value for this setting to use here.');
      if (!same(mine, hosted.value)) await this.writeLocal(local.library, input.field, hosted.value, mine);
      base = { version: hosted.version, value: hosted.value };
    } else if (hosted.kind === 'set' && same(mine, hosted.value)) {
      base = { version: hosted.version, value: hosted.value };
    } else {
      const sealed = this.seal(live, snap, input.field, mine, hosted.version);
      try { await this.within(live.transport.mutation('preferences:set', sealed.request)); }
      catch (error) {
        check();
        const code = cloudErrorCode(error);
        if (code === 'CONFLICT') return refuse('PREVIEW_STALE', 'Kiln Cloud’s value changed meanwhile. Open the choice again.');
        return refuse(code ?? 'UNAVAILABLE', cloudErrorMessage(error));
      }
      base = { version: sealed.version, value: mine };
    }
    check();
    this.invalidate(input.field);
    if (base.version > hosted.version) this.awaiting[input.field] = base.version;
    const data = live.store.data, held = data.scopes[scope];
    if (!held || held.libraryFrom !== snap.libraryFrom) data.scopes[scope] = { libraryFrom: snap.libraryFrom, fields: {} };
    data.scopes[scope]!.fields[input.field] = { mode: 'sync', since: this.now(), base };
    data.seen[input.field] = Math.max(data.seen[input.field], base.version);
    live.store.save();
    this.log('enabled', { field: input.field, use: input.use });
    this.schedule(0);
    return this.view();
  }

  /** Stops syncing one field here, at once and without Kiln Cloud. This machine keeps its value; Kiln Cloud keeps its own. */
  private async stopField({ field, token }: z.infer<typeof args.stop>) {
    const binding = this.binding(), live = this.session(binding);
    if (!binding) return refuse('NOT_CONNECTED', 'Kiln can’t identify this machine’s settings for the current library. Try again when it’s available.');
    const store = live?.store ?? new Store(binding.file, binding.deviceId);
    if (store.problem) return refuse('PREFERENCES_UNAVAILABLE', store.problem);
    const scope = this.scope(), held = store.data.scopes[scope];
    const current = this.stopToken(store, scope, field);
    if (token && token !== current) return refuse('PREVIEW_STALE', 'This setting changed. Check the current library and try again.');
    this.invalidate(field);
    if (current && held?.fields[field]) {
      const choice = held.fields[field];
      delete held.fields[field];
      if (!PREFERENCE_FIELDS.some(f => held.fields[f])) delete store.data.scopes[scope];
      if (live && !this.anyConsent(live, scope)) this.stopWatch(live);
      try {
        store.save();
        this.failedStops.delete(current);
      } catch {
        store.data.scopes[scope] = held;
        held.fields[field] = choice;
        this.failedStops.add(current);
        this.changed();
        return refuse('PREFERENCES_NOT_SAVED', STOP_FAILED);
      }
      this.log('stopped', { field });
      this.changed();
    }
    return this.view();
  }

  /** A conflict, settled the way the person chose. Refused when anything changed since it was shown. */
  private async resolve({ live, scope, check }: Choice, input: z.infer<typeof args.resolve>) {
    const state = this.consent(live, input.field, scope);
    if (!state || state.mode !== 'sync') return refuse('PREVIEW_STALE', 'This setting isn’t synced here any more.');
    const snap = await this.read(live, check), hosted = snap.fields[input.field];
    check();
    const local = await this.readLocal(), mine = local[input.field];
    check();
    if (this.resolveToken(live, scope, input.field, hosted, mine, state.base) !== input.token || hosted.kind !== 'set') return refuse('PREVIEW_STALE', 'This changed since you looked. Look again.');
    const { stale } = this.observe(live, snap);
    check();
    if (stale.includes(input.field)) return refuse('ROLLBACK', 'Kiln Cloud shows an older version of this setting than this machine has seen. Nothing was changed.');
    if (input.choose === 'here') {
      state.mode = 'override'; state.since = this.now();
    } else if (input.choose === 'account') {
      await this.writeLocal(local.library, input.field, hosted.value, mine);
      check();
      state.base = { version: hosted.version, value: hosted.value };
    } else {
      const sealed = this.seal(live, snap, input.field, mine, hosted.version);
      try { await this.within(live.transport.mutation('preferences:set', sealed.request)); }
      catch (error) {
        check();
        const code = cloudErrorCode(error);
        return refuse(code === 'CONFLICT' ? 'PREVIEW_STALE' : code ?? 'UNAVAILABLE', code === 'CONFLICT' ? 'Kiln Cloud’s value changed again meanwhile. Look again.' : cloudErrorMessage(error));
      }
      check();
      state.base = { version: sealed.version, value: mine };
    }
    this.invalidate(input.field);
    if (input.choose === 'mine') this.awaiting[input.field] = state.base.version;
    live.store.data.seen[input.field] = Math.max(live.store.data.seen[input.field], state.base.version);
    live.store.save();
    this.log('resolved', { field: input.field, choose: input.choose });
    this.schedule(0);
    return this.view();
  }

  /**
   * Removes one field's value from Kiln Cloud, as a signed removal of exactly the version shown. Every machine stops syncing it
   * and keeps its own value. Needs Kiln Cloud; allowed during a billing lapse and while uploads are paused.
   */
  private async remove({ live, scope, check }: Choice, input: z.infer<typeof args.remove>) {
    const snap = await this.read(live, check), hosted = snap.fields[input.field];
    check();
    if (!this.removable(hosted) || this.removeToken(live, scope, input.field, hosted) !== input.token) return refuse('PREVIEW_STALE', 'Kiln Cloud’s value changed since you looked. Look again.');
    const write: PreferenceWrite = {
      protocol: PREFERENCE_PROTOCOL, accountId: live.accountId, libraryFrom: snap.libraryFrom, field: input.field, version: hosted.version + 1, prior: hosted.version,
      op: 'delete', keyGeneration: snap.keyGeneration, keyCheck: null, value: null, by: live.deviceId, createdAt: this.now(),
    };
    const problem = writeProblem(write);
    if (problem) return refuse('INVALID_INPUT', problem);
    try { await this.within(live.transport.mutation('preferences:remove', { write, signature: signPreference(live.access.device().signing, 'preference.write', write) })); }
    catch (error) {
      check();
      const code = cloudErrorCode(error);
      return refuse(code === 'CONFLICT' ? 'PREVIEW_STALE' : code ?? 'UNAVAILABLE', code === 'CONFLICT' ? 'Kiln Cloud’s value changed meanwhile. Look again.' : cloudErrorMessage(error));
    }
    check();
    this.stopEverywhere(live, input.field);
    live.store.data.seen[input.field] = Math.max(live.store.data.seen[input.field], write.version);
    live.store.save();
    this.log('removed', { field: input.field });
    this.schedule(0);
    return this.view();
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // The view

  async view(): Promise<PreferencesView> {
    const cloud = this.deps.cloud.state(), status = cloud.status;
    if (status === 'unconfigured') return { status: 'hidden', reason: '', fields: [], notices: [] };
    if (status === 'signedOut' || status === 'enrolling') return { status: 'signedOut', reason: 'Sign in to Kiln Cloud (Machines) to sync your theme and distillation types between your machines.', fields: [], notices: [] };
    const binding = this.binding(cloud), live = this.session(binding);
    const waiting: PreferencesView = { status: 'waiting', reason: status === 'connected' && cloud.online ? 'Waiting for access to this library in Kiln Cloud.' : 'Waiting for Kiln Cloud.', fields: [], notices: [] };
    if (!binding) return waiting;
    const scope = this.scope(), local = await this.readLocal().catch(() => null);
    const current = this.binding();
    if (this.session(current) !== live || current?.file !== binding.file || current.deviceId !== binding.deviceId || this.scope() !== scope) return this.view();
    const store = live?.store ?? new Store(binding.file, binding.deviceId);
    if (store.problem) return { ...waiting, reason: store.problem };
    if (!local) waiting.reason = 'Settings are loading.';
    const snap = live?.stop ? this.snapshot : null;
    const fields = PREFERENCE_FIELDS.map((field): PreferenceFieldView => {
      const state = store.data.scopes[scope]?.fields[field];
      const view: PreferenceFieldView = {
        field, label: LABEL[field], local: local ? describePreference(field, local[field]) : 'Unavailable',
        state: 'off', since: state?.since ?? null, detail: '', stopToken: this.stopToken(store, scope, field),
        account: null, resolveToken: null, removeToken: null,
      };
      if (!state) return { ...view, detail: 'Stays on this machine.' };
      if (view.stopToken && this.failedStops.has(view.stopToken)) return { ...view, state: 'problem', detail: STOP_FAILED };
      // During startup and reconnect, never substitute a stored base for a verified account value.
      if (!live || !local) return { ...view, state: state.mode === 'override' ? 'kept' : 'waiting', detail: 'You can stop syncing here while waiting.' };
      const hosted = snap?.fields[field], mine = local[field];
      if (hosted?.kind === 'set') view.account = describePreference(field, hosted.value);
      if (hosted && this.removable(hosted)) view.removeToken = this.removeToken(live, scope, field, hosted);
      if (state.mode === 'override') return { ...view, state: 'kept', detail: 'Kept different on this machine. Kiln Cloud’s value is shown, never applied.' };
      const problem = this.problems[field] || (live.watchError ? `Kiln Cloud can’t be read now: ${live.watchError}` : '');
      if (problem) return { ...view, state: 'problem', detail: problem };
      if (this.offline.has(field)) return { ...view, state: 'waiting', detail: 'Changed here while Kiln Cloud can’t be reached. Kiln sends it when it can.' };
      if (this.awaiting[field] !== undefined && (hosted?.version ?? 0) < this.awaiting[field]!) return { ...view, state: 'waiting', detail: 'Sending this machine’s value…' };
      if (!hosted || hosted.kind === 'none' || hosted.kind === 'removed') return { ...view, state: 'waiting', detail: 'Checking Kiln Cloud…' };
      if (hosted.kind === 'unreadable') return { ...view, state: 'problem', detail: hosted.reason };
      if (hosted.version === state.base.version && same(mine, state.base.value)) return { ...view, state: 'synced', detail: 'The same on every machine that syncs it.' };
      if (hosted.version > state.base.version && !same(mine, hosted.value) && !same(mine, state.base.value)) {
        return { ...view, state: 'conflict', detail: 'Changed here and on another machine. Nothing was overwritten: choose which to keep.', resolveToken: this.resolveToken(live, scope, field, hosted, mine, state.base) };
      }
      return { ...view, state: 'waiting', detail: hosted.version === state.base.version ? 'Sending this machine’s change…' : 'Applying the change from Kiln Cloud…' };
    });
    if (!live || !local) return { ...waiting, fields };
    const reason = this.error || (live.watchError && this.anyConsent(live, scope) ? `Kiln Cloud can’t be read now: ${live.watchError}` : '');
    return { status: 'ready', reason, fields, notices: [...live.store.data.notices] };
  }
}
