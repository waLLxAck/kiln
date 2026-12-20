/**
 * Where this device's Kiln Cloud secrets live: one file per Kiln Cloud deployment in `<private root>/cloud/`, encrypted by the
 * operating system's protected storage (Electron `safeStorage`: Keychain on macOS, DPAPI on Windows, the Secret Service or
 * KWallet on Linux). Nothing in it is ever logged or sent to the renderer.
 *
 * Kiln refuses to enroll when protected storage is missing, and on Linux when Electron would fall back to `basic_text` (a
 * hard-coded key, which protects nothing). A test or a build without protected storage simply cannot add a machine.
 *
 * Reading never deletes anything. A keyring that is locked or not running yet, a file Kiln cannot decrypt (another user account,
 * a reinstalled keyring) or cannot parse is reported as such, so the desktop can offer to try again or, only when the person
 * asks, forget the keys. A file for another deployment is simply another file, untouched by this one. Only signing out,
 * forgetting on purpose or this device's removal from the account deletes the file, and only this deployment's.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../protocol/cloud';
import { atomicWrite } from '../storage/files';
import { recoveryPinSchema } from './recovery';
import { resolveCloudConfig, type CloudConfig, type CloudOrigins } from './origins.mjs';

/** The operating system's protected storage, as `safeStorage` offers it. Tests pass their own. */
export type SecretBox = {
  /** Why secrets cannot be stored, or null when they can. */
  unavailable(): string | null;
  encrypt(text: string): Buffer;
  decrypt(data: Buffer): string;
};

const key32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const pair = z.strictObject({ d: key32, x: key32 });
const id = z.string().min(1).max(64);
const pin = z.strictObject({ deviceId: id, signingKey: key32, encryptionKey: key32 });
export const deviceRecordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  /** Also bind the encrypted record to the reviewed HTTP actions and account origins, even if copied. */
  server: z.string().url(),
  httpUrl: z.string().url(),
  accountUrl: z.string().url(),
  accountId: id,
  accountHint: z.string().max(200),
  deviceId: id,
  secrets: z.strictObject({ signing: pair, encryption: pair }),
  /**
   * Devices verified by fingerprint, or accepted through statements of verified ones (packages/cloud/trust.ts): exact
   * identities, this device's own included. Only they may hand this device a key it encrypts with.
   */
  pins: z.array(pin).max(200),
  /** Pinned devices that were removed from the account, and the newest key generation each may have held. */
  removed: z.array(z.strictObject({ signingKey: key32, keyGeneration: z.number().int().nonnegative() })).max(200),
  /** The newest library key generation this device opened from a pinned device: a server offering an older one is rolling back. */
  keyGeneration: z.number().int().nonnegative(),
  /**
   * The account's recovery key as this device verified it (packages/cloud/continuity.ts): new library keys are sealed to it and
   * to nothing else. Public keys only; the recovery secret is never stored here.
   */
  recovery: recoveryPinSchema.optional(),
  /**
   * A recovery key the person saved that Kiln Cloud hasn't confirmed yet (a lost answer, offline): its public half and root
   * statement only, retried until Kiln Cloud has it or another machine made a newer one.
   */
  recoveryPending: z.strictObject({
    pin: recoveryPinSchema, keyGeneration: z.number().int().positive(), keyCommit: z.string().regex(/^[a-f0-9]{64}$/), rootSignature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
    replaces: z.string().nullable(), createdAt: z.number().int().nonnegative(),
  }).optional(),
});
export type DeviceRecord = z.infer<typeof deviceRecordSchema>;
export type VaultLoad =
  | { kind: 'none' }
  /** Protected storage is not available right now (no keyring yet, locked, not running). The file is kept. */
  | { kind: 'locked'; reason: string }
  /** The file exists but cannot be read: another user account or keyring, or damage. The file is kept. */
  | { kind: 'unreadable'; reason: string }
  | { kind: 'ok'; record: DeviceRecord };

/**
 * Electron's safeStorage as a SecretBox. On Linux, `getSelectedStorageBackend()` names the store; `basic_text` (and `unknown`)
 * mean no real protection, so Kiln refuses them.
 */
export function electronSecretBox(safeStorage: { isEncryptionAvailable(): boolean; encryptString(text: string): Buffer; decryptString(data: Buffer): string; getSelectedStorageBackend?(): string }, platform = process.platform,
  log?: (event: string, fields: Record<string, unknown>) => void): SecretBox {
  // The first check also says, once, which store Electron picked: Kiln reads the keyring only when it needs it.
  let logged = !log;
  const check = () => {
    // On Linux Kiln asks for the Secret Service where Chromium would pick no keyring (apps/desktop/password-store.ts), so a
    // keyring that doesn't answer shows up here as unavailable encryption, not as `basic_text`. Both mean no keyring.
    const keyring = 'No keyring was found (GNOME Keyring, KWallet or another Secret Service). Kiln won’t store this machine’s keys without one.';
    if (!safeStorage.isEncryptionAvailable()) return platform === 'linux' ? keyring : 'This computer has no protected storage for secrets, so Kiln can’t keep this machine’s keys safe.';
    if (platform === 'linux') {
      const backend = safeStorage.getSelectedStorageBackend?.() ?? 'unknown';
      if (backend === 'basic_text' || backend === 'unknown') return keyring;
    }
    return null;
  };
  return {
    unavailable() {
      const reason = check();
      if (!logged) {
        logged = true;
        log!('keyring.checked', { available: reason === null, ...(platform === 'linux' ? { backend: safeStorage.getSelectedStorageBackend?.() ?? 'unknown' } : {}) });
      }
      return reason;
    },
    encrypt: text => safeStorage.encryptString(text),
    decrypt: data => safeStorage.decryptString(data),
  };
}

/** The existing recovery protocol identifies a server by its API origin. Never use this alone for local authority. */
export const deploymentKey = (server: string) => sha256Hex(`kiln-cloud-deployment/1\n${server}`).slice(0, 16);

/** Local keys and consent belong to all three origins. An older API-only record cannot prove this binding. */
export function connectionKey(config: CloudConfig) {
  const { convexUrl, httpUrl, accountUrl } = resolveCloudConfig(config);
  return sha256Hex(`kiln-cloud-connection/1\n${convexUrl}\n${httpUrl}\n${accountUrl}`).slice(0, 32);
}

export class Vault {
  private readonly origins: CloudOrigins;
  private readonly key: string;
  constructor(private folder: string, private box: SecretBox, config: CloudConfig) {
    this.origins = resolveCloudConfig(config);
    this.key = connectionKey(this.origins);
  }
  private matches(record: DeviceRecord) {
    return record.server === this.origins.convexUrl && record.httpUrl === this.origins.httpUrl && record.accountUrl === this.origins.accountUrl;
  }
  get file() { return path.join(this.folder, `device-${this.key}.bin`); }
  get settingsFile() { return path.join(this.folder, `settings-${this.key}.json`); }
  /** What this machine keeps about the others (service.ts `Links`). A file of its own, which an older Kiln leaves as it is. */
  get linksFile() { return path.join(this.folder, `links-${this.key}.json`); }
  /** Before files were named by deployment. Adopted when it decrypts and names this deployment; left alone otherwise. */
  private get legacyFile() { return path.join(this.folder, 'device.bin'); }
  unavailable() { return this.box.unavailable(); }
  exists() { return fs.existsSync(this.file); }

  load(): VaultLoad {
    this.adoptLegacy();
    if (!fs.existsSync(this.file)) return { kind: 'none' };
    const reason = this.box.unavailable();
    if (reason) return { kind: 'locked', reason };
    let text: string;
    try { text = this.box.decrypt(fs.readFileSync(this.file)); }
    catch { return { kind: 'unreadable', reason: 'Kiln couldn’t decrypt this machine’s Kiln Cloud keys. The keyring may be locked, or they were saved by another user account or keyring.' }; }
    try {
      const record = deviceRecordSchema.parse(JSON.parse(text));
      if (!this.matches(record)) return { kind: 'unreadable', reason: 'This machine’s Kiln Cloud keys name another deployment.' };
      return { kind: 'ok', record };
    } catch { return { kind: 'unreadable', reason: 'This machine’s Kiln Cloud keys are damaged or from a newer version of Kiln.' }; }
  }
  save(record: DeviceRecord) {
    if (!this.matches(record)) throw new Error('The device keys belong to another server.');
    const reason = this.box.unavailable(); if (reason) throw new Error(reason);
    fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    atomicWrite(this.file, this.box.encrypt(JSON.stringify(deviceRecordSchema.parse(record))));
    // Already encrypted by the OS; owner-only as well where permissions exist.
    if (process.platform !== 'win32') fs.chmodSync(this.file, 0o600);
  }
  /** Forgets this device for this deployment: its keys are gone, so it can never act for the account again. */
  clear() { fs.rmSync(this.file, { force: true }); }

  private adoptLegacy() {
    if (fs.existsSync(this.file) || !fs.existsSync(this.legacyFile) || this.box.unavailable()) return;
    try {
      if (!fs.lstatSync(this.legacyFile).isFile()) return;
      const record = deviceRecordSchema.parse(JSON.parse(this.box.decrypt(fs.readFileSync(this.legacyFile))));
      if (!this.matches(record)) return;
      // A single move avoids leaving a copy that could be adopted again after sign-out.
      if (process.platform !== 'win32') fs.chmodSync(this.legacyFile, 0o600);
      fs.renameSync(this.legacyFile, this.file);
      const settings = path.join(this.folder, 'settings.json');
      if (!fs.existsSync(this.settingsFile) && fs.lstatSync(settings, { throwIfNoEntry: false })?.isFile()) fs.renameSync(settings, this.settingsFile);
    } catch { /* Keep any file we couldn't migrate. */ }
  }
}
