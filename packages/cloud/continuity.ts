/**
 * Key continuity (docs/KILN_CLOUD_RECOVERY.md): which older library keys and which signers a device may rely on, worked out from
 * key history records it can authenticate, never from the server's word.
 *
 * - A device reads the newest record whose key it holds (opened from an envelope it accepted, or the recovery key's sealed copy
 *   it authenticated). AES-GCM under that key means only a holder of it wrote the record, and the record carries every older key
 *   and every device that held one, so one record is enough after any number of renewals or restarts.
 * - Signers stay trusted for releases only up to the newest generation they may have held (`until`), the same rule as removed
 *   devices (packages/cloud/trust.ts, packages/cloud/releases.ts `signerAccepted`). What this device itself saw removed wins
 *   over a record (the smaller generation counts).
 * - A recovery key is sealed to only when it is the one this device pinned, one a record it trusts names, or one whose root
 *   statement checks out and that a device this device accepts says it made. A relay offering its own public key gets nothing.
 */
import { verifyStatement } from '../protocol/cloud';
import { keyCommitment, recoveryFingerprint, verifyRecoveryStatement } from '../protocol/recovery';
import type { HistoricSigner, HistoryPayload, RecoveryPin } from './recovery';
import { openHistory } from './recovery';
import type { Pin, Removed } from './trust';

export type HistoryRecord = { keyGeneration: number; ciphertext: string; previous: string | null; by: string; signature: string };
/** What a device knows about its library's past: from the newest record it could authenticate. */
export type Continuity = {
  /** The record's generation and digest, and the first generation of this library. */
  generation: number; digest: string; libraryFrom: number;
  /** Older keys, by generation. Read only: nothing new is ever encrypted with them. */
  keys: Map<number, string>;
  signers: HistoricSigner[];
  recovery: RecoveryPin | null;
};

/** The record's writer, as the record itself lists it, and its signature over exactly this ciphertext. */
function signedByWriter(record: HistoryRecord, payload: HistoryPayload, digest: string) {
  const writer = payload.signers.find(s => s.deviceId === record.by);
  return Boolean(writer) && verifyRecoveryStatement(writer!.signingKey, 'library.history', { accountId: payload.accountId, keyGeneration: record.keyGeneration, digest, previous: record.previous, by: record.by }, record.signature);
}

/**
 * The newest record among `records` this device can authenticate: its key is held, it opens, its writer signed it, and every
 * key it lists that this device also holds is the same. Null when none qualifies.
 */
export function readContinuity(records: HistoryRecord[], held: (generation: number) => string | null | undefined, accountId: string, digestOf: (ciphertext: string) => string): Continuity | null {
  for (const record of [...records].sort((a, b) => b.keyGeneration - a.keyGeneration)) {
    const key = held(record.keyGeneration); if (!key) continue;
    const payload = openHistory(record, key, accountId), digest = digestOf(record.ciphertext);
    if (!payload || !signedByWriter(record, payload, digest)) continue;
    if (payload.keys.some(k => { const mine = held(k.keyGeneration); return Boolean(mine) && mine !== k.key; })) continue;
    return { generation: record.keyGeneration, digest, libraryFrom: payload.libraryFrom, keys: new Map([...payload.keys.map(k => [k.keyGeneration, k.key] as const), [record.keyGeneration, key]]), signers: payload.signers, recovery: payload.recovery };
  }
  return null;
}

/**
 * The signers of the next record, written by the device that makes generation `next`:
 * - every signer of the previous record, as it was;
 * - devices this device saw removed (`removed`), until the generation it recorded for them;
 * - the devices it accepts now (`active`, itself included), still holding the key;
 * - previously active signers that are neither: they may have held every generation up to `next - 1`.
 */
export function nextSigners(previous: HistoricSigner[], active: Pin[], removed: Removed[], next: number): HistoricSigner[] {
  const bySigning = new Map<string, HistoricSigner>();
  for (const s of previous) bySigning.set(s.signingKey, { ...s });
  for (const r of removed) {
    if (r.keyGeneration < 1) continue;
    const known = bySigning.get(r.signingKey);
    bySigning.set(r.signingKey, known ? { ...known, until: Math.min(known.until ?? r.keyGeneration, r.keyGeneration) } : { deviceId: null, signingKey: r.signingKey, encryptionKey: null, until: r.keyGeneration });
  }
  const live = new Set(active.map(p => p.signingKey));
  for (const s of bySigning.values()) if (s.until === null && !live.has(s.signingKey)) s.until = Math.max(1, next - 1);
  for (const pin of active) {
    const known = bySigning.get(pin.signingKey);
    // A device this one saw removed is never active again, whatever it is listed as now.
    if (known && known.until !== null) continue;
    bySigning.set(pin.signingKey, { deviceId: pin.deviceId, signingKey: pin.signingKey, encryptionKey: pin.encryptionKey, until: null });
  }
  return [...bySigning.values()].sort((a, b) => (a.until ?? Infinity) - (b.until ?? Infinity) || a.signingKey.localeCompare(b.signingKey)).slice(-400);
}

/**
 * For release verification (packages/cloud/releases.ts `ReleaseTrust`): pinned devices as pinned, and every other signer the
 * record names as a removed one, up to its `until` (or the record's generation while it was still active then). What this
 * device saw removed itself wins when it is stricter.
 */
export function releaseTrust(trust: { accountId: string; pins: readonly Pin[]; removed: readonly Removed[] }, continuity: Continuity | null) {
  const pinned = new Set(trust.pins.map(p => p.signingKey)), removed = new Map(trust.removed.map(r => [r.signingKey, r.keyGeneration] as const));
  for (const s of continuity?.signers ?? []) {
    if (pinned.has(s.signingKey) && s.until === null) continue;
    const until = s.until ?? continuity!.generation, known = removed.get(s.signingKey);
    removed.set(s.signingKey, known === undefined ? until : Math.min(known, until));
  }
  return { accountId: trust.accountId, pins: [...trust.pins], removed: [...removed].map(([signingKey, keyGeneration]) => ({ signingKey, keyGeneration })) };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Recovery keys

export type RecoveryDetail = { recoveryId: string; deployment: string; signingKey: string; encryptionKey: string; keyGeneration: number; keyCommit: string; rootSignature: string; by: string; bySigningKey: string; statement?: string };
/** The recovery key's own root statement: it names this account and deployment and these exact keys. */
export function rootValid(detail: RecoveryDetail, accountId: string, deployment: string) {
  return detail.deployment === deployment && recoveryFingerprint(detail.signingKey, detail.encryptionKey) === detail.recoveryId
    && verifyRecoveryStatement(detail.signingKey, 'recovery.root', { accountId, deployment, recoveryId: detail.recoveryId, signingKey: detail.signingKey, encryptionKey: detail.encryptionKey, keyGeneration: detail.keyGeneration, keyCommit: detail.keyCommit, by: detail.by, bySigningKey: detail.bySigningKey }, detail.rootSignature);
}
/**
 * A recovery key the server lists, accepted only when its root checks out and a device this one accepts (by the exact signing
 * key it was accepted with) signed that it made it.
 */
export function acceptRecoveryKey(detail: RecoveryDetail & { statement: string }, accountId: string, deployment: string, accepted: ReadonlyMap<string, Pin>): RecoveryPin | null {
  if (!rootValid(detail, accountId, deployment)) return null;
  const maker = accepted.get(detail.by);
  if (!maker || maker.signingKey !== detail.bySigningKey) return null;
  const made = verifyRecoveryStatement(maker.signingKey, 'recovery.key', { accountId, deployment, recoveryId: detail.recoveryId, signingKey: detail.signingKey, encryptionKey: detail.encryptionKey, keyGeneration: detail.keyGeneration, by: detail.by }, detail.statement);
  return made ? { recoveryId: detail.recoveryId, deployment, signingKey: detail.signingKey, encryptionKey: detail.encryptionKey } : null;
}

/**
 * Whether `key` is really generation `keyGeneration` of the library the recovery root committed to: directly, or through the
 * key `continuity` lists for the root's generation (a record only a holder of `key` could have written).
 */
export function committedKey(root: { keyGeneration: number; keyCommit: string }, context: { accountId: string; deployment: string }, keyGeneration: number, key: string, continuity: Continuity | null) {
  const atRoot = root.keyGeneration === keyGeneration ? key : continuity?.generation === keyGeneration ? continuity.keys.get(root.keyGeneration) : undefined;
  return Boolean(atRoot) && keyCommitment({ ...context, keyGeneration: root.keyGeneration, key: atRoot! }) === root.keyCommit;
}

/** A device of the account as `recovery:open` lists it (removed ones included), with the admission that trusted it. */
export type ListedDevice = { id: string; signingKey: string; encryptionKey: string; trustedBy: string | null; admission: { signature: string; keyGeneration: number; envelope: string } | null };
/**
 * The signers a recovering device relies on, from the newest record it authenticated (`top`): none of them holds the key any
 * more, so each may have held it up to `top`'s generation at most (`until`). Devices admitted after that record was written, by
 * a device still active in it, count too: their admission was signed by that device. Admissions by devices that were already
 * gone then count for nothing, so a device removed long ago can't add new signers.
 */
export function recoveredSigners(top: Continuity, accountId: string, devices: ListedDevice[]): HistoricSigner[] {
  const out = new Map<string, HistoricSigner>(top.signers.map(s => [s.signingKey, { ...s, until: s.until ?? top.generation }]));
  const admitters = new Map<string, string>(top.signers.filter(s => s.until === null && s.deviceId).map(s => [s.deviceId!, s.signingKey]));
  for (let progress = true; progress;) {
    progress = false;
    for (const d of devices) {
      if (out.has(d.signingKey) || !d.admission || !d.trustedBy) continue;
      const by = admitters.get(d.trustedBy), k = d.admission.keyGeneration;
      if (!by || k > top.generation || k < top.libraryFrom) continue;
      if (!verifyStatement(by, 'device.admit', { accountId, deviceId: d.id, signingKey: d.signingKey, encryptionKey: d.encryptionKey, keyGeneration: k, envelope: d.admission.envelope, by: d.trustedBy }, d.admission.signature)) continue;
      // Admitted at the record's generation: it may have held it. Earlier and missing from the record: it was gone before.
      out.set(d.signingKey, { deviceId: d.id, signingKey: d.signingKey, encryptionKey: d.encryptionKey, until: k });
      if (k === top.generation) admitters.set(d.id, d.signingKey);
      progress = true;
    }
  }
  return [...out.values()];
}
