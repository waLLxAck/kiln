/**
 * What this machine keeps about Kiln Cloud remote requests (docs/KILN_CLOUD_REQUESTS.md), one file per deployment, account and
 * device, encrypted by the operating system's protected storage (vault.ts `SecretBox`: Keychain, DPAPI, the Secret Service or
 * KWallet; never Linux `basic_text`). Main process only. Nothing in it is ever logged or sent to the renderer or to Kiln Cloud.
 *
 * - `enabled`: the person's "Allow remote requests on this machine" switch. Off until they turn it on here; turning it off is
 *   saved before anything else happens, works offline and holds across restarts.
 * - `ledger`: the request ledger (packages/cloud/requests.ts `LedgerData`) for exactly one library epoch: grants this machine
 *   issued (with their secret scope keys), requests it saw (anti-replay), answers it signed and requests it sent. A new library
 *   epoch starts an empty ledger, which refuses every request until the person grants again.
 * - `mappings`: per grant, the personal location on this machine each allowed location installs into (a target ID chosen when the
 *   grant was made), and the library the choice was made in. A request is only ever mapped through this, never by guessing.
 * - `ops`: local evidence for each request this machine received, written before it is claimed: its signed digest, what it asked
 *   for and the worker operation it became. Reconciling after a crash or a lost answer matches the claimed request against this.
 * - `heads`: rollback memory for the release heads checked here (releases.ts `HeadMark`).
 *
 * A file that can't be decrypted (another keyring, damage) is never read as anything: it is set aside under a new name and the
 * machine starts again with remote requests off and no grants, which refuses every request.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../protocol/cloud';
import { REQUEST_LOCATIONS } from '../protocol/requests';
import { atomicWrite } from '../storage/files';
import type { CloudOrigins } from './origins.mjs';
import { connectionKey, type SecretBox } from './vault';
import type { LedgerData } from './requests';
import type { HeadMark } from './releases';

const hex32 = z.string().regex(/^[a-f0-9]{32}$/), hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const location = z.enum(REQUEST_LOCATIONS);
const time = z.number().int().nonnegative();

/** The personal location each allowed location installs into, for one grant, and the library it was chosen in. */
const mappingSchema = z.strictObject({ library: hex32, targets: z.partialRecord(location, z.string().min(1).max(100)), places: z.partialRecord(location, hex32).optional() });
export type GrantMapping = z.infer<typeof mappingSchema>;

/**
 * One received request, as this machine recorded it before anything was claimed. `phase`: `proposed` (shown, nothing claimed),
 * `claiming` (confirmed here; the claim may or may not have reached Kiln Cloud), `applying` (claimed; the worker is asked to apply
 * under a ticket), `answered` (a signed answer is in the ledger), `ended` (Kiln Cloud ended it before it was claimed).
 */
const opSchema = z.strictObject({
  op: hex32, request: hex64, grantId: hex32, sender: z.string().min(1).max(64), action: z.enum(['inventory.refresh', 'skill.install']),
  itemId: uuid.nullable(), revision: hex64.nullable(), rendered: hex64.nullable(), location: location.nullable(), targetId: z.string().max(100).nullable(),
  /** The worker operation (`cloudLocal.remote*`) of the latest proposal, how many were made, its request's digest and its intent. */
  worker: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/).nullable(), attempt: z.number().int().nonnegative().max(1000),
  operation: hex64.nullable(), intent: hex64.nullable(),
  outcome: z.string().max(40).optional(), reason: z.string().max(64).nullable().optional(),
  phase: z.enum(['proposed', 'claiming', 'applying', 'answered', 'ended']), at: time,
});
export type OpEvidence = z.infer<typeof opSchema>;

const fileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  accountId: z.string().min(1).max(64), deviceId: z.string().min(1).max(64),
  enabled: z.boolean(),
  libraryEpoch: z.number().int().positive().nullable(),
  ledger: z.unknown(),
  mappings: z.record(hex32, mappingSchema),
  ops: z.record(hex32, opSchema),
  heads: z.record(z.string().max(200), z.unknown()),
});
type FileData = z.infer<typeof fileSchema>;

const OP_KEEP_MS = 30 * 24 * 60 * 60_000, OP_MAX = 5000;
const short = (value: string) => sha256Hex(`kiln-cloud-remote/1\n${value}`).slice(0, 16);
/** The file for one deployment, account and device. */
export const remoteStoreFile = (folder: string, origins: CloudOrigins, accountId: string, deviceId: string) =>
  path.join(folder, `remote-${connectionKey(origins)}-${short(accountId)}-${short(deviceId)}.bin`);

export type StoreLoad = { kind: 'ok' } | { kind: 'unavailable'; reason: string } | { kind: 'reset'; reason: string };

export class RemoteStore {
  private data: FileData;
  /** Why this machine can't keep remote-request state now (no protected storage): requests stay off. */
  readonly problem: string | null;
  /** How loading went: `reset` when an unreadable file was set aside. */
  readonly loaded: StoreLoad;

  constructor(readonly file: string, private box: SecretBox, readonly owner: { accountId: string; deviceId: string }, private now: () => number = Date.now) {
    const empty = (): FileData => ({ schemaVersion: 1, accountId: owner.accountId, deviceId: owner.deviceId, enabled: false, libraryEpoch: null, ledger: null, mappings: {}, ops: {}, heads: {} });
    this.data = empty();
    const reason = box.unavailable();
    this.problem = reason;
    if (reason) { this.loaded = { kind: 'unavailable', reason }; return; }
    if (!fs.existsSync(file)) { this.loaded = { kind: 'ok' }; return; }
    try {
      const parsed = fileSchema.parse(JSON.parse(box.decrypt(fs.readFileSync(file))));
      if (parsed.accountId !== owner.accountId || parsed.deviceId !== owner.deviceId) throw new Error('another owner');
      this.data = parsed;
      this.loaded = { kind: 'ok' };
    } catch {
      // Never trusted, never deleted: kept aside for the person, and this machine starts with requests off and no grants.
      try { fs.renameSync(file, `${file}.unreadable-${this.now()}`); } catch { /* Left in place; overwritten only by a new save. */ }
      this.data = empty();
      this.loaded = { kind: 'reset', reason: 'Kiln couldn’t read this machine’s remote request settings, so remote requests are off and earlier permissions are gone. Allow them again if you want them.' };
    }
  }

  get enabled() { return this.data.enabled; }
  /** The library epoch the kept ledger belongs to (null before any). */
  get libraryEpoch() { return this.data.libraryEpoch; }
  /** Saved before it returns: a switch turned off stays off after a crash or a restart, with or without a network. */
  setEnabled(enabled: boolean) { this.data.enabled = enabled; this.save(); }

  /** The ledger for `epoch`; a different epoch (or none yet) starts empty. */
  ledgerFor(epoch: number): unknown { return this.data.libraryEpoch === epoch ? this.data.ledger : null; }
  saveLedger(epoch: number, ledger: LedgerData) {
    if (this.data.libraryEpoch !== epoch) {
      // A new library: grants, mappings and evidence of the previous one mean nothing any more.
      this.data.libraryEpoch = epoch; this.data.mappings = {}; this.data.ops = {};
    }
    this.data.ledger = ledger;
    this.save();
  }

  mapping(grantId: string): GrantMapping | null { return this.data.mappings[grantId] ?? null; }
  setMapping(grantId: string, mapping: GrantMapping | null) {
    if (mapping) this.data.mappings[grantId] = mappingSchema.parse(mapping); else delete this.data.mappings[grantId];
    this.save();
  }
  /** Mappings of grants the ledger no longer has. */
  pruneMappings(keep: Set<string>) {
    let changed = false;
    for (const grantId of Object.keys(this.data.mappings)) if (!keep.has(grantId)) { delete this.data.mappings[grantId]; changed = true; }
    if (changed) this.save();
  }

  history() { return Object.values(this.data.ops).filter(e => e.outcome).sort((a, b) => b.at - a.at); }
  op(op: string): OpEvidence | null { return this.data.ops[op] ?? null; }
  setOp(entry: OpEvidence) {
    this.data.ops[entry.op] = opSchema.parse(entry);
    const old = this.now() - OP_KEEP_MS, entries = Object.values(this.data.ops).sort((a, b) => b.at - a.at);
    entries.forEach((e, i) => { if (i >= OP_MAX || e.at < old) delete this.data.ops[e.op]; });
    this.save();
  }

  heads(): unknown { return this.data.heads; }
  saveHeads(heads: Record<string, HeadMark>) { this.data.heads = heads; this.save(); }

  private forgotten = false;
  /** Forget the per-device scope keys on sign-out. The local worker journal and authored skills are separate. */
  forget() {
    this.forgotten = true;
    fs.rmSync(this.file, { force: true });
  }

  private save() {
    if (this.problem || this.forgotten) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    atomicWrite(this.file, this.box.encrypt(JSON.stringify(fileSchema.parse(this.data))));
    if (process.platform !== 'win32') { try { fs.chmodSync(this.file, 0o600); } catch { /* Encrypted by the OS either way. */ } }
  }
}
