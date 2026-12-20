/**
 * The library key's lifecycle beyond one device (docs/KILN_CLOUD_RECOVERY.md), for packages/cloud/service.ts: the recovery key,
 * recovering a locked library or starting a new one, and key continuity (older keys and signers, from key history records).
 *
 * Runs in the Electron main process only, through a narrow host the service builds (`LifecycleHost`): it never sees the
 * renderer, and nothing it holds (library keys, the recovery secret, its derived keys, the file's path) reaches the renderer or a
 * log. The recovery secret exists only inside `makeRecoveryKey` and `recover`, as long as one call runs.
 *
 * Every step belongs to the session that started it (`host.alive`): a late answer never writes another session's record.
 */
import { z } from 'zod';
import { envelopeDigest } from '../protocol/cloud';
import { RECOVERY_LIMITS, historyDigest, keyCommitment } from '../protocol/recovery';
import { acceptRecoveryKey, committedKey, nextSigners, readContinuity, recoveredSigners, releaseTrust, rootValid, type Continuity, type HistoryRecord } from './continuity';
import { newLibraryKey, signEnvelope, wrapLibraryKey, type KeyPair } from './crypto';
import {
  newRecoverySecret, openFromRecovery, parseRecoveryFile, publicOf, recoveryFileText, recoveryKeys, recoveryPinOf, samePinned, sealHistory, sealToRecovery, signRecovery,
  type HistoricSigner, type HistoryPayload, type RecoveryPin, type SealedHistory,
} from './recovery';
import type { Fleet, Me } from './schemas';
import { cloudErrorCode, cloudErrorMessage, type CloudTransport } from './transport';
import type { Pin, TrustView } from './trust';
import type { DeviceRecord } from './vault';
import type { CloudLibraryLock, CloudRecoveryKey } from './view';

type Session = { generation: number; transport: CloudTransport; record: DeviceRecord };
/** What the main process does for the lifecycle, natively: never through the renderer. */
export type RecoveryIO = {
  /**
   * Saves the recovery file where the person chooses (a native save dialog), owner-only, and reads it back to check it was written
   * exactly. `saved` false: the person cancelled. Throws when it couldn't be written or read back.
   */
  saveRecoveryFile?: (file: { suggestedName: string; text: string }) => Promise<{ saved: boolean }>;
  /** The text of a recovery file the person picks (a native open dialog), or null when they cancel. */
  chooseRecoveryFile?: () => Promise<string | null>;
  /** The last warning before starting a new library (a native dialog the renderer can't answer). */
  confirmFreshStart?: (info: { recoverable: boolean; account: string }) => Promise<boolean>;
};
/**
 * What the person is told when the native side (apps/desktop/recovery-dialogs.ts) couldn't save or read a recovery file: a fixed
 * message per known code, never the error's own text, so no path or file content can reach the window or the logs.
 */
export function recoveryIoProblem(error: unknown, action: 'save' | 'read'): { code: string; message: string } {
  const code = (error as { code?: unknown } | null)?.code;
  if (action === 'read') return { code: 'RECOVERY_FILE', message: code === 'RECOVERY_UNSAFE_PLACE' ? 'Kiln reads a recovery key only from an ordinary file, not a link, a folder or a device. Choose the saved .txt file itself.' : 'Kiln couldn’t read that file.' };
  if (code === 'RECOVERY_FILE_EXISTS') return { code, message: 'A file with that name is already there. Kiln saves a recovery key only as a new file and never replaces one, so nothing was changed or registered. Choose a new file name.' };
  if (code === 'RECOVERY_UNSAFE_PLACE') return { code, message: 'Kiln won’t save a recovery key there: that name belongs to a link, a folder or a special file. Nothing was changed or registered. Choose a new file name in an ordinary folder.' };
  return { code: 'RECOVERY_SAVE_FAILED', message: 'Kiln couldn’t save the recovery key there, or couldn’t read it back. Nothing was registered; choose another place.' };
}
export type LifecycleHost = {
  server: string; accountUrl: string; deployment: string;
  io: RecoveryIO;
  openUrl: (url: string) => Promise<void>;
  session(): Session | null;
  alive(s: Session): boolean;
  phase(): string;
  me(): Me | null;
  fleet(): Fleet | null;
  view(): TrustView | null;
  /** A library key this device opened from an envelope (service `keys`). */
  held(generation: number): { key: string; encrypt: boolean } | undefined;
  heldGenerations(): number[];
  /** The key this device encrypts with now (service `encryptionKey`), or null. */
  encryptionKey(): { generation: number; key: string } | null;
  saveRecord(generation: number): void;
  changed(): void;
  log(event: string, fields?: Record<string, unknown>): void;
  /** Older keys were read from the key history. */
  historyRead(): void;
  watchError(generation: number, error: Error): void;
  fail(code: string, message: string): never;
};

const id = z.string().min(1).max(64), b64 = (bytes: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((bytes * 4) / 3)}}$`));
const digest = z.string().regex(/^[a-f0-9]{64}$/), gen = z.number().int().nonnegative();
const historyRecord = z.strictObject({ keyGeneration: z.number().int().positive(), ciphertext: z.string().regex(/^[A-Za-z0-9_-]+$/).max(RECOVERY_LIMITS.historyChars), previous: digest.nullable(), by: id, signature: b64(64) });
const sealed = { enc: b64(32), ciphertext: b64(48), signature: b64(64) };
const detail = z.strictObject({ signingKey: b64(32), encryptionKey: b64(32), keyCommit: digest, rootSignature: b64(64), by: id, bySigningKey: b64(32), statement: b64(64) });
export const statusAnswer = z.strictObject({
  keyGeneration: gen, libraryFrom: z.number().int().positive(), locked: z.boolean(),
  grant: z.strictObject({ id, nonce: b64(32), purpose: z.enum(['recover', 'reset']), expiresAt: gen }).nullable(),
  historyAt: z.number().int().positive().nullable(),
  recovery: z.strictObject({ recoveryId: z.string().max(19), deployment: z.string().max(16), createdAt: gen, keyGeneration: z.number().int().positive(), envelopeGeneration: z.number().int().positive(), detail: detail.nullable() }).nullable(),
});
export type RecoveryStatus = z.infer<typeof statusAnswer>;
const openAnswer = z.strictObject({
  keyGeneration: z.number().int().positive(),
  recovery: z.strictObject({ recoveryId: z.string().max(19), deployment: z.string().max(16), signingKey: b64(32), encryptionKey: b64(32), keyGeneration: z.number().int().positive(), keyCommit: digest, rootSignature: b64(64), by: id, bySigningKey: b64(32) }),
  envelope: z.strictObject({ keyGeneration: z.number().int().positive(), ...sealed, by: id, bySigningKey: b64(32) }),
  history: z.array(historyRecord).max(RECOVERY_LIMITS.historyPerRead),
  devices: z.array(z.strictObject({ id, signingKey: b64(32), encryptionKey: b64(32), trustedBy: id.nullable(), admission: z.strictObject({ signature: b64(64), keyGeneration: z.number().int().positive(), envelope: digest }).nullable() })).max(RECOVERY_LIMITS.devicesPerRead),
});
const doneAnswer = z.strictObject({ keyGeneration: z.number().int().positive(), done: z.literal(true) });

/** Calls whose answer may be lost (a dropped connection): retried with the same arguments, which the server accepts as a retry. */
async function retried<T>(call: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try { return await call(); }
    catch (error) { if (cloudErrorCode(error) !== null || i >= attempts) throw error; }
  }
}

/**
 * The narrow main-process API for code that reads and writes the library's encrypted content (packages/cloud/releases.ts
 * `ReleaseClientOptions` takes these as they are). Every function reads live state: after the session ends, `keys` answers
 * nothing and `trust` throws.
 */
export type LibraryAccess = {
  device: () => { accountId: string; deviceId: string; signing: KeyPair };
  /** The account's current generation, as this device last read it. */
  keyGeneration: () => number;
  /** A key by generation: `encrypt` only for the current one, while this device may encrypt with it; older ones read only. */
  keys: (generation: number) => { key: string; encrypt: boolean } | null;
  /** Pinned devices, and every other signer this device can authenticate, up to the newest generation each may have held. */
  trust: () => { accountId: string; pins: Pin[]; removed: { signingKey: string; keyGeneration: number }[] };
  /** Where `trust` comes from: the signers of the newest key history record this device authenticated, and its generation. */
  provenance: () => { generation: number | null; libraryFrom?: number; signers: HistoricSigner[] };
};

export class KeyLifecycle {
  private status: RecoveryStatus | null = null;
  private continuity: Continuity | null = null;
  private loading: Promise<void> | null = null;
  private loadedAt = -1;
  private busy = { register: false, refresh: false, backfill: false, verify: false, action: false };
  /** Shown with the recovery key: what went wrong in the background, until it works. */
  private problem = '';

  constructor(private host: LifecycleHost) {}

  reset() { this.status = null; this.continuity = null; this.loading = null; this.loadedAt = -1; this.problem = ''; this.busy = { register: false, refresh: false, backfill: false, verify: false, action: false }; }

  /** Subscribes to `recovery:status` for the session; returns the unsubscribe. */
  watch(generation: number, transport: CloudTransport) {
    return transport.watch('recovery:status', {}, value => {
      if (generation !== this.host.session()?.generation) return;
      const parsed = statusAnswer.safeParse(value);
      if (!parsed.success) { this.host.log('recovery.statusUnreadable'); return; }
      this.status = parsed.data;
      this.update();
      this.host.changed();
    }, error => this.host.watchError(generation, error));
  }

  /** Background upkeep after any change: verify and pin the recovery key, finish a registration, refresh its copy, fill a gap in history. */
  update() {
    const s = this.host.session(), status = this.status;
    if (!s || !status || this.host.phase() !== 'connected') return;
    if (s.record.recoveryPending) void this.register(s).catch(() => {});
    this.verifyRecoveryKey(s);
    const key = this.host.encryptionKey();
    if (key && status.recovery && samePinned(s.record.recovery, this.listedPin()) && status.recovery.envelopeGeneration < key.generation) void this.refreshEnvelope(s);
    // Only with everything there is to know: the previous generation's record, or none needed (a library's first generation).
    const complete = key && (this.continuity?.generation === key.generation - 1 || (key.generation === status.libraryFrom && status.historyAt === null));
    if (key && complete && status.historyAt !== key.generation && !this.loading) void this.backfill(s);
  }
  fleetChanged() { this.update(); }

  // -------------------------------------------------------------------------------------------------------------------------
  // Continuity

  /** After the service opened its envelopes: reads the newest key history record it can, once per newest held generation. */
  keysOpened() {
    const s = this.host.session(); if (!s) return;
    const newest = Math.max(0, ...this.host.heldGenerations());
    if (newest < 1 || newest <= this.loadedAt || this.loading) { this.update(); return; }
    const run = this.loading = this.load(s, newest).finally(() => { if (this.loading === run) this.loading = null; if (this.host.alive(s)) { this.update(); this.host.changed(); } });
  }
  private async load(s: Session, atMost: number) {
    try {
      const records = z.array(historyRecord).max(RECOVERY_LIMITS.historyPerRead).parse(await s.transport.query('recovery:history', { atMost }));
      if (!this.host.alive(s)) return;
      const held = (g: number) => this.host.held(g)?.key ?? this.continuity?.keys.get(g);
      const found = readContinuity(records as HistoryRecord[], held, s.record.accountId, historyDigest);
      if (found && (!this.continuity || found.generation >= this.continuity.generation)) this.continuity = found;
      this.loadedAt = atMost;
      if (found) this.host.historyRead();
      // A key history record names the recovery key its writer verified: a device that joined later seals to it as well.
      if (found?.recovery && !s.record.recovery && found.recovery.deployment === this.host.deployment) { s.record.recovery = found.recovery; this.host.saveRecord(s.generation); }
    } catch (error) { this.host.log('history.unreadable', { code: cloudErrorCode(error) ?? 'INVALID' }); }
  }
  /** Every older key this device can read, newest first: from its envelopes and from history. */
  private olderKeys(below: number) {
    const all = new Map<number, string>(this.continuity?.keys ?? []);
    for (const g of this.host.heldGenerations()) { const held = this.host.held(g); if (held) all.set(g, held.key); }
    return [...all].filter(([g]) => g < below && g >= (this.continuity?.libraryFrom ?? 1)).sort((a, b) => b[0] - a[0]).slice(0, RECOVERY_LIMITS.historyKeys).map(([keyGeneration, key]) => ({ keyGeneration, key }));
  }
  private payload(s: Session, keyGeneration: number, signers: HistoricSigner[], fresh: boolean): HistoryPayload {
    return {
      schemaVersion: 1, accountId: s.record.accountId, keyGeneration, by: s.record.deviceId,
      libraryFrom: fresh ? keyGeneration : this.continuity?.libraryFrom ?? this.status?.libraryFrom ?? 1,
      keys: fresh ? [] : this.olderKeys(keyGeneration), signers, recovery: fresh ? null : s.record.recovery ?? null,
    };
  }
  private adopt(payload: HistoryPayload, sealed: SealedHistory, key: string) {
    this.continuity = { generation: payload.keyGeneration, digest: sealed.digest, libraryFrom: payload.libraryFrom, keys: new Map([...payload.keys.map(k => [k.keyGeneration, k.key] as const), [payload.keyGeneration, key]]), signers: payload.signers, recovery: payload.recovery };
    this.loadedAt = Math.max(this.loadedAt, payload.keyGeneration);
  }
  private selfPin(s: Session): Pin { return { deviceId: s.record.deviceId, signingKey: s.record.secrets.signing.x, encryptionKey: s.record.secrets.encryption.x }; }
  private previousDigest(keyGeneration: number) { return this.continuity?.generation === keyGeneration - 1 ? this.continuity.digest : null; }

  /** The founder's first record: a library of one generation, held by this device alone. */
  forEstablish(s: Session, keyGeneration: number, key: string) {
    const payload = this.payload(s, keyGeneration, [{ ...this.selfPin(s), until: null }], true);
    const history = sealHistory(payload, key, s.record.secrets.signing, null);
    return { args: { history: { ciphertext: history.ciphertext, previous: null, signature: history.signature } }, commit: () => this.adopt(payload, history, key) };
  }
  /**
   * The next generation's record and, when this device verified the recovery key, the new key sealed to it. Never fails a renewal:
   * a record that can't be made is left out (and written later, `backfill`).
   */
  async forRotation(s: Session, keyGeneration: number, key: string, accepted: Pin[]) {
    const args: { history?: { ciphertext: string; previous: string | null; signature: string }; recovery?: { recoveryId: string; envelope: { enc: string; ciphertext: string; signature: string } } } = {};
    let commit = () => {};
    try {
      const payload = this.payload(s, keyGeneration, nextSigners(this.continuity?.signers ?? [], accepted, s.record.removed, keyGeneration), false);
      const history = sealHistory(payload, key, s.record.secrets.signing, this.previousDigest(keyGeneration));
      args.history = { ciphertext: history.ciphertext, previous: history.previous, signature: history.signature };
      commit = () => this.adopt(payload, history, key);
    } catch { this.host.log('history.unwritten', { keyGeneration }); }
    const pin = s.record.recovery;
    if (pin && pin.recoveryId === this.status?.recovery?.recoveryId) args.recovery = { recoveryId: pin.recoveryId, envelope: await this.sealForRecovery(s, pin, keyGeneration, key) };
    return { args, commit };
  }
  private async sealForRecovery(s: Session, pin: RecoveryPin, keyGeneration: number, key: string) {
    const envelope = await sealToRecovery(key, pin, { accountId: s.record.accountId, deployment: pin.deployment, recoveryId: pin.recoveryId, keyGeneration });
    const signature = signRecovery(s.record.secrets.signing, 'recovery.envelope', { accountId: s.record.accountId, recoveryId: pin.recoveryId, keyGeneration, envelope: envelopeDigest(envelope), by: s.record.deviceId });
    return { ...envelope, signature };
  }
  /** Writes the current generation's record when the renewal that made it couldn't (an older Kiln, a record too large then). */
  private async backfill(s: Session) {
    const key = this.host.encryptionKey(), view = this.host.view();
    if (this.busy.backfill || !key || !view || this.host.fleet()?.rotationNeeded) return;
    this.busy.backfill = true;
    try {
      const fresh = key.generation === (this.status?.libraryFrom ?? 1);
      const payload = this.payload(s, key.generation, nextSigners(this.continuity?.signers ?? [], [...view.accepted.values()], s.record.removed, key.generation), fresh);
      const history = sealHistory(payload, key.key, s.record.secrets.signing, this.previousDigest(key.generation));
      await s.transport.mutation('recovery:putHistory', { keyGeneration: key.generation, history: { ciphertext: history.ciphertext, previous: history.previous, signature: history.signature } });
      if (this.host.alive(s)) { this.adopt(payload, history, key.key); this.host.log('history.written', { keyGeneration: key.generation }); }
    } catch (error) { if (cloudErrorCode(error) !== 'CONFLICT') this.host.log('history.failed', { code: cloudErrorCode(error) ?? 'NETWORK' }); }
    finally { if (this.host.alive(s)) this.busy.backfill = false; }
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // The recovery key, on trusted devices

  private listedPin(): RecoveryPin | null {
    const r = this.status?.recovery;
    return r?.detail ? { recoveryId: r.recoveryId, deployment: r.deployment, signingKey: r.detail.signingKey, encryptionKey: r.detail.encryptionKey } : null;
  }
  /** Pins the listed recovery key when a device this one accepts made it (its root and statement check out). */
  private verifyRecoveryKey(s: Session) {
    const r = this.status?.recovery, view = this.host.view();
    const listed = this.listedPin();
    if (!r?.detail || !view || samePinned(s.record.recovery, listed)) return;
    // Made by a device this one accepts, or named by the newest key history record this device authenticated.
    const accepted = acceptRecoveryKey({ recoveryId: r.recoveryId, deployment: r.deployment, keyGeneration: r.keyGeneration, ...r.detail }, s.record.accountId, this.host.deployment, view.accepted)
      ?? (samePinned(this.continuity?.recovery, listed) && listed!.deployment === this.host.deployment ? listed : null);
    if (!accepted) return;
    s.record.recovery = accepted;
    this.host.saveRecord(s.generation);
    this.host.log('recovery.pinned');
  }
  private async refreshEnvelope(s: Session) {
    const key = this.host.encryptionKey(), pin = s.record.recovery;
    if (this.busy.refresh || !key || !pin) return;
    this.busy.refresh = true;
    try {
      const envelope = await this.sealForRecovery(s, pin, key.generation, key.key);
      if (!this.host.alive(s)) return;
      await s.transport.mutation('recovery:refresh', { recoveryId: pin.recoveryId, keyGeneration: key.generation, envelope });
    } catch (error) { if (cloudErrorCode(error) !== 'CONFLICT') this.host.log('recovery.refreshFailed', { code: cloudErrorCode(error) ?? 'NETWORK' }); }
    finally { if (this.host.alive(s)) this.busy.refresh = false; }
  }

  /**
   * Makes a new recovery key: the person saves its file first (native dialog, read back to check), and only then does Kiln Cloud
   * get its public half, so a failure can never leave the account with a recovery key nobody has. Replaces the previous one.
   */
  async makeRecoveryKey() {
    const s = this.requireConnected();
    const save = this.host.io.saveRecoveryFile;
    if (!save) this.host.fail('UNSUPPORTED', 'This build can’t save a recovery key.');
    if (this.busy.action) this.host.fail('CLOUD_STATE', 'Kiln is already working on the recovery key.');
    const key = this.host.encryptionKey();
    if (!key) this.host.fail('CLOUD_STATE', 'This machine doesn’t hold the current library key yet. Try again in a moment.');
    if (s.record.recoveryPending) this.host.fail('CLOUD_STATE', 'The recovery key you saved is still being registered. Wait until it is, or until Kiln says it failed.');
    this.busy.action = true; this.problem = '';
    try {
      const { accountId, deviceId } = s.record, deployment = this.host.deployment, replaces = this.status?.recovery?.recoveryId ?? null;
      const secret = newRecoverySecret(), keys = await recoveryKeys(secret), pin = recoveryPinOf(publicOf(keys), deployment);
      if (!this.host.alive(s)) return { saved: false };
      const keyCommit = keyCommitment({ accountId, deployment, keyGeneration: key!.generation, key: key!.key });
      const rootSignature = signRecovery(keys.signing, 'recovery.root', { accountId, deployment, recoveryId: pin.recoveryId, signingKey: pin.signingKey, encryptionKey: pin.encryptionKey, keyGeneration: key!.generation, keyCommit, by: deviceId, bySigningKey: s.record.secrets.signing.x });
      const createdAt = Date.now();
      const text = recoveryFileText({ kind: 'kiln-cloud-recovery-key', version: 1, server: this.host.server, accountId, accountHint: s.record.accountHint, recoveryId: pin.recoveryId, secret, createdAt });
      let saved: boolean;
      // A failure says nothing about where: a path is never shown to the renderer or logged.
      try { ({ saved } = await save!({ suggestedName: `Kiln Cloud recovery key ${pin.recoveryId.slice(0, 4)}.txt`, text })); }
      catch (error) { const known = recoveryIoProblem(error, 'save'); return this.host.fail(known.code, known.message); }
      if (!saved || !this.host.alive(s)) return { saved: false };
      s.record.recoveryPending = { pin, keyGeneration: key!.generation, keyCommit, rootSignature, replaces, createdAt };
      this.host.saveRecord(s.generation);
      this.host.log('recovery.saved');
      this.host.changed();
      // Saved: a registration that fails now is retried (the record keeps its public half) unless another machine made one meanwhile.
      try { await this.register(s); }
      catch { if (this.problem) this.host.fail('RECOVERY_REPLACED', this.problem); return { saved: true, registered: false }; }
      return { saved: true, registered: !s.record.recoveryPending };
    } finally { if (this.host.alive(s)) this.busy.action = false; }
  }
  /**
   * Gives Kiln Cloud the saved recovery key's public half, with the current library key sealed to it. A retry after a lost answer
   * is the same call. Refused when another machine made one meanwhile: the saved file then opens nothing, and the person is told.
   */
  private async register(s: Session) {
    const pending = s.record.recoveryPending, key = this.host.encryptionKey();
    if (!pending || !key || this.busy.register) return;
    this.busy.register = true;
    try {
      const { accountId, deviceId } = s.record, pin = pending.pin;
      const statement = signRecovery(s.record.secrets.signing, 'recovery.key', { accountId, deployment: pin.deployment, recoveryId: pin.recoveryId, signingKey: pin.signingKey, encryptionKey: pin.encryptionKey, keyGeneration: pending.keyGeneration, by: deviceId });
      const envelope = await this.sealForRecovery(s, pin, key.generation, key.key);
      if (!this.host.alive(s)) return;
      await retried(() => s.transport.mutation('recovery:create', {
        recoveryId: pin.recoveryId, deployment: pin.deployment, signingKey: pin.signingKey, encryptionKey: pin.encryptionKey, keyGeneration: pending.keyGeneration, keyCommit: pending.keyCommit,
        rootSignature: pending.rootSignature, statement, envelope: { keyGeneration: key.generation, ...envelope }, replaces: pending.replaces,
      }));
      if (!this.host.alive(s) || s.record.recoveryPending !== pending) return;
      s.record.recovery = pin; delete s.record.recoveryPending;
      this.host.saveRecord(s.generation);
      this.problem = '';
      this.host.log('recovery.created');
    } catch (error) {
      if (!this.host.alive(s)) return;
      const message = cloudErrorMessage(error);
      if (cloudErrorCode(error) === 'CONFLICT' && message.startsWith('Another machine')) {
        delete s.record.recoveryPending; this.host.saveRecord(s.generation);
        this.problem = 'Another machine made a recovery key at the same time, so the file you just saved opens nothing. Delete it, and make a new one here if you want to replace theirs.';
      } else if (cloudErrorCode(error) === 'CONFLICT' || cloudErrorCode(error) === null) this.problem = '';
      else this.problem = message;
      this.host.log('recovery.registerFailed', { code: cloudErrorCode(error) ?? 'NETWORK' });
      throw error;
    } finally { if (this.host.alive(s)) { this.busy.register = false; this.host.changed(); } }
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // A locked library, from a new machine

  /** Opens the account site, where the person allows this machine to recover the library or start a new one. */
  async allow(purpose: 'recover' | 'reset') {
    const s = this.requireLocked();
    const url = new URL('/', this.host.accountUrl);
    url.searchParams.set('device', s.record.deviceId); url.searchParams.set('allow', purpose);
    await this.host.openUrl(url.href);
  }
  /**
   * Recovers the locked library with the person's recovery file, under the permission they gave on the account site. Checks that
   * the file is this account's current recovery key, that Kiln Cloud's sealed copy opens with it and is the library the recovery
   * key was made for (its commitment), then makes this machine the library's only key holder at a new generation.
   */
  async recover() {
    const s = this.requireLocked(), status = this.status!;
    const choose = this.host.io.chooseRecoveryFile;
    if (!choose) this.host.fail('UNSUPPORTED', 'This build can’t read a recovery key.');
    if (!status.recovery) this.host.fail('NO_RECOVERY_KEY', 'This account has no recovery key, so its library can’t be recovered. You can start a new library instead.');
    const grant = status.grant;
    if (!grant || grant.purpose !== 'recover') this.host.fail('NOT_ALLOWED', 'Allow this machine to recover the library on the account site first.');
    if (this.busy.action) this.host.fail('CLOUD_STATE', 'Kiln is already working on this.');
    this.busy.action = true;
    try {
      let text: string | null;
      try { text = await choose!(); } catch (error) { return this.host.fail('RECOVERY_FILE', recoveryIoProblem(error, 'read').message); }
      if (text === null || !this.host.alive(s)) return { recovered: false };
      const parsed = parseRecoveryFile(text);
      if (!parsed.ok) this.host.fail('RECOVERY_FILE', parsed.reason);
      const file = parsed.ok ? parsed.file : null!;
      if (file.server !== this.host.server) this.host.fail('RECOVERY_FILE', 'This recovery key is for another Kiln Cloud service.');
      if (file.accountId !== s.record.accountId) this.host.fail('RECOVERY_FILE', 'This recovery key belongs to another Kiln Cloud account.');
      const keys = await recoveryKeys(file.secret);
      if (keys.recoveryId !== file.recoveryId) this.host.fail('RECOVERY_FILE', 'This recovery key file is damaged. Use an unchanged copy.');
      if (keys.recoveryId !== status.recovery!.recoveryId) this.host.fail('RECOVERY_FILE', `This is an older recovery key (${keys.recoveryId}). The account’s current one is ${status.recovery!.recoveryId}; use that file.`);
      const { accountId, deviceId } = s.record, deployment = this.host.deployment, recoveryId = keys.recoveryId;
      const device = { deviceId, signingKey: s.record.secrets.signing.x, encryptionKey: s.record.secrets.encryption.x };
      const proof = signRecovery(keys.signing, 'recovery.open', { accountId, deployment, recoveryId, ...device, grant: grant!.id, nonce: grant!.nonce, keyGeneration: status.keyGeneration });
      const answer = openAnswer.parse(await this.call(() => s.transport.query('recovery:open', { grant: grant!.id, proof })));
      if (!this.host.alive(s)) return { recovered: false };
      // Nothing of what the server says is taken on its word: the keys must be the file's, the root signed by them.
      const r = answer.recovery;
      if (r.recoveryId !== recoveryId || r.signingKey !== keys.signing.x || r.encryptionKey !== keys.encryption.x || !rootValid(r, accountId, deployment)) this.host.fail('CLOUD_MISMATCH', 'Kiln Cloud answered with another recovery key. Nothing was changed.');
      const e = answer.envelope.keyGeneration, context = { accountId, deployment, recoveryId, keyGeneration: e };
      let key: string;
      try { key = await openFromRecovery(answer.envelope, keys, context); } catch { return this.host.fail('CLOUD_MISMATCH', 'Kiln Cloud’s copy of the library key doesn’t open with this recovery key. Nothing was changed.'); }
      const top = readContinuity(answer.history as HistoryRecord[], g => (g === e ? key : null), accountId, historyDigest)
        ?? (e === r.keyGeneration ? { generation: e, digest: '', libraryFrom: status.libraryFrom, keys: new Map([[e, key]]), signers: [], recovery: null } : null);
      if (!top || top.generation !== e || !committedKey(r, { accountId, deployment }, e, key, top)) this.host.fail('CLOUD_MISMATCH', 'The library key Kiln Cloud keeps for this recovery key isn’t the one it was made for. Nothing was changed.');
      const signers = recoveredSigners(top!, accountId, answer.devices);
      const pin = recoveryPinOf(publicOf(keys), deployment), n = answer.keyGeneration + 1, fresh = newLibraryKey();
      const own = await wrapLibraryKey(fresh, { ...device, accountId, keyGeneration: n });
      const ownEnvelope = { ...own, signature: signEnvelope(s.record.secrets.signing, own, { accountId, deviceId, encryptionKey: device.encryptionKey, keyGeneration: n, by: deviceId }) };
      const payload: HistoryPayload = {
        schemaVersion: 1, accountId, keyGeneration: n, by: deviceId, libraryFrom: top!.libraryFrom,
        keys: [...top!.keys].filter(([g]) => g < n).sort((a, b) => b[0] - a[0]).slice(0, RECOVERY_LIMITS.historyKeys).map(([keyGeneration, k]) => ({ keyGeneration, key: k })),
        signers: [...signers.filter(x => x.signingKey !== device.signingKey), { ...this.selfPin(s), until: null }].slice(-RECOVERY_LIMITS.historySigners), recovery: pin,
      };
      const history = sealHistory(payload, fresh, s.record.secrets.signing, e === answer.keyGeneration && top!.digest ? top!.digest : null);
      const recoveryEnvelope = await this.sealForRecovery(s, pin, n, fresh);
      const finishProof = signRecovery(keys.signing, 'recovery.finish', { accountId, deployment, recoveryId, ...device, grant: grant!.id, nonce: grant!.nonce, keyGeneration: n, envelope: envelopeDigest(ownEnvelope), history: history.digest, recoveryEnvelope: envelopeDigest(recoveryEnvelope) });
      if (!this.host.alive(s)) return { recovered: false };
      const done = doneAnswer.parse(await this.call(() => retried(() => s.transport.mutation('recovery:finish', {
        grant: grant!.id, keyGeneration: n, envelope: ownEnvelope, history: { ciphertext: history.ciphertext, previous: history.previous, signature: history.signature }, recoveryEnvelope, proof: finishProof,
      }))));
      if (!this.host.alive(s) || done.keyGeneration !== n) return { recovered: false };
      s.record.recovery = pin; delete s.record.recoveryPending;
      this.host.saveRecord(s.generation);
      this.adopt(payload, history, fresh);
      // The sealed copy was older than the library's last key (a renewal that didn't reach it): what came after can't be read.
      if (e < answer.keyGeneration) this.problem = `Recovered from the library key of ${answer.keyGeneration - e === 1 ? 'one renewal' : `${answer.keyGeneration - e} renewals`} before the last, so anything encrypted after that can’t be read.`;
      this.host.log('library.recovered', { keyGeneration: n });
      this.host.changed();
      return { recovered: true, keyGeneration: n };
    } finally { if (this.host.alive(s)) this.busy.action = false; }
  }
  /**
   * Starts a new library, after the permission on the account site and a last native warning here. The previous library's keys,
   * key history and recovery key are deleted on Kiln Cloud; what was encrypted under them can never be read again.
   */
  async startFresh() {
    const s = this.requireLocked(), status = this.status!;
    const grant = status.grant;
    if (!grant || grant.purpose !== 'reset') this.host.fail('NOT_ALLOWED', 'Allow this machine to start a new library on the account site first.');
    if (!this.host.io.confirmFreshStart) this.host.fail('UNSUPPORTED', 'This build can’t start a new library.');
    if (this.busy.action) this.host.fail('CLOUD_STATE', 'Kiln is already working on this.');
    this.busy.action = true;
    try {
      if (!await this.host.io.confirmFreshStart!({ recoverable: Boolean(status.recovery), account: s.record.accountHint }) || !this.host.alive(s)) return { started: false };
      const { accountId, deviceId } = s.record, n = status.keyGeneration + 1, key = newLibraryKey();
      const device = { deviceId, signingKey: s.record.secrets.signing.x, encryptionKey: s.record.secrets.encryption.x };
      const own = await wrapLibraryKey(key, { ...device, accountId, keyGeneration: n });
      const envelope = { ...own, signature: signEnvelope(s.record.secrets.signing, own, { accountId, deviceId, encryptionKey: device.encryptionKey, keyGeneration: n, by: deviceId }) };
      const payload: HistoryPayload = { schemaVersion: 1, accountId, keyGeneration: n, by: deviceId, libraryFrom: n, keys: [], signers: [{ ...this.selfPin(s), until: null }], recovery: null };
      const history = sealHistory(payload, key, s.record.secrets.signing, null);
      const signature = signRecovery(s.record.secrets.signing, 'library.reset', { accountId, ...device, grant: grant!.id, nonce: grant!.nonce, keyGeneration: n, envelope: envelopeDigest(envelope), history: history.digest });
      if (!this.host.alive(s)) return { started: false };
      const done = doneAnswer.parse(await this.call(() => retried(() => s.transport.mutation('recovery:reset', { grant: grant!.id, keyGeneration: n, envelope, history: { ciphertext: history.ciphertext, previous: null, signature: history.signature }, signature }))));
      if (!this.host.alive(s) || done.keyGeneration !== n) return { started: false };
      delete s.record.recovery; delete s.record.recoveryPending;
      this.host.saveRecord(s.generation);
      this.adopt(payload, history, key);
      this.host.log('library.reset', { keyGeneration: n });
      this.host.changed();
      return { started: true, keyGeneration: n };
    } finally { if (this.host.alive(s)) this.busy.action = false; }
  }
  private async call<T>(run: () => Promise<T>) {
    try { return await run(); }
    catch (error) { return this.host.fail(cloudErrorCode(error) ?? 'CLOUD_UNREACHABLE', cloudErrorMessage(error)); }
  }
  private requireConnected() {
    const s = this.host.session();
    if (!s || this.host.phase() !== 'connected') return this.host.fail('CLOUD_STATE', 'Kiln Cloud changed. Try again.');
    return s;
  }
  private requireLocked() {
    const s = this.host.session();
    if (!s || this.host.phase() !== 'pending' || !this.status) return this.host.fail('CLOUD_STATE', 'Kiln Cloud changed. Try again.');
    if (!this.status.locked) this.host.fail('CLOUD_STATE', 'A linked machine is in this account now. Open Kiln on it to link this one instead.');
    return s;
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // What the renderer sees, and what the main process may use

  pendingView(): { library?: CloudLibraryLock } {
    const status = this.status;
    if (!status?.locked) return {};
    return { library: { locked: true, recoverable: Boolean(status.recovery), recoveryId: status.recovery?.recoveryId ?? null, recoveryCreatedAt: status.recovery?.createdAt ?? null, allowed: status.grant?.purpose ?? null, working: this.busy.action } };
  }
  connectedView(): { recoveryKey?: CloudRecoveryKey } {
    const s = this.host.session(), status = this.status;
    if (!s || !status) return {};
    const r = status.recovery, pending = s.record.recoveryPending;
    const pinned = Boolean(r && s.record.recovery?.recoveryId === r.recoveryId);
    const state: CloudRecoveryKey['state'] = pending ? 'saving' : !r ? 'none' : !pinned ? 'unverified' : r.envelopeGeneration < status.keyGeneration ? 'updating' : 'ready';
    // A machine removed since the recovery key was made may know the library key it was made for: a new recovery key is safer.
    const removedSince = Boolean(r) && (s.record.removed.some(x => x.keyGeneration >= r!.keyGeneration) || (this.continuity?.signers.some(x => x.until !== null && x.until >= r!.keyGeneration) ?? false));
    return { recoveryKey: { state, recoveryId: pending?.pin.recoveryId ?? r?.recoveryId ?? null, createdAt: pending?.createdAt ?? r?.createdAt ?? null, removedSince: !pending && removedSince, canMake: Boolean(this.host.encryptionKey()) && !pending && !this.busy.action, ...(this.problem ? { problem: this.problem } : {}) } };
  }

  /** See `LibraryAccess`. Null unless this machine is connected and holds the current key. */
  libraryAccess(): LibraryAccess | null {
    const s = this.host.session();
    if (!s || this.host.phase() !== 'connected') return null;
    const live = () => this.host.alive(s) && this.host.phase() === 'connected';
    return {
      device: () => {
        if (!live()) this.host.fail('CLOUD_STATE', 'This Kiln Cloud session has ended.');
        return { accountId: s.record.accountId, deviceId: s.record.deviceId, signing: s.record.secrets.signing };
      },
      keyGeneration: () => (live() ? this.host.me()?.keyGeneration ?? 0 : 0),
      keys: g => {
        if (!live()) return null;
        const held = this.host.held(g), current = this.host.encryptionKey();
        if (held) return { key: held.key, encrypt: current?.generation === g && held.encrypt };
        const older = this.continuity?.keys.get(g);
        return older ? { key: older, encrypt: false } : null;
      },
      trust: () => {
        if (!live()) this.host.fail('CLOUD_STATE', 'Kiln Cloud changed. Try again.');
        return releaseTrust(s.record, this.continuity);
      },
      provenance: () => live() ? { generation: this.continuity?.generation ?? null, libraryFrom: this.continuity?.libraryFrom, signers: [...(this.continuity?.signers ?? [])] } : { generation: null, signers: [] },
    };
  }
}
