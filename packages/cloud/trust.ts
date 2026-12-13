/**
 * Which devices this device believes are really the person's, without taking the server's word for anything.
 *
 * Trust starts from pins (packages/cloud/vault.ts): exact identities (device ID, signing key and encryption key) the person
 * verified by comparing fingerprints on both screens. A device pins itself; the device that trusts a new one pins it; and the new
 * one pins the device that trusted it, after the person compared that device's fingerprint too ("mutual admission"). Nothing is
 * pinned on the server's say-so: fingerprints are always derived here from the keys themselves.
 *
 * From the pins, a trusted device in the fleet is accepted when
 * - it matches a pin exactly (ID and both keys); or
 * - an accepted device signed for exactly its identity: its admission (`device.admit`) or a later statement (`device.vouch`).
 *   Every device vouches for the devices it accepts, so a device admitted by one machine accepts the founder and the rest of
 *   the fleet through the machine that admitted it. Accepted devices are pinned in turn, so they stay accepted after the device
 *   that vouched for them is removed.
 *
 * A listed device whose keys differ from its pin (or that reuses a pinned key under another ID) is `changed`: the server, or
 * someone who controls it, substituted keys. It is never accepted, and no library key is ever wrapped for it. A pinned device
 * that leaves the fleet was removed: its signing key is remembered as removed (with the key generation it may have held), it is
 * never accepted again, and the library key it may know is never used to encrypt anything again.
 *
 * Only accepted devices may hand this device a library key it encrypts with, and only accepted devices get a new key when this
 * device renews it. A server that adds a device of its own to the fleet therefore gets nothing.
 */
import { envelopeDigest, keyFingerprint, verifyStatement } from '../protocol/cloud';
import type { Fleet, FleetDevice, Me } from './schemas';

export type Pin = { deviceId: string; signingKey: string; encryptionKey: string };
/** A removed device: its signing key, and the newest library key generation it may have held (0 if it never held one). */
export type Removed = { signingKey: string; keyGeneration: number };
export type TrustRecord = { accountId: string; deviceId: string; pins: Pin[]; removed: Removed[] };
export type DeviceTrust = 'self' | 'pinned' | 'vouched' | 'pending' | 'unverified' | 'changed' | 'removed';

export const samePin = (a: Pin, b: Pin) => a.deviceId === b.deviceId && a.signingKey === b.signingKey && a.encryptionKey === b.encryptionKey;
export const pinOf = (device: Pick<FleetDevice, 'id' | 'signingKey' | 'encryptionKey'>): Pin => ({ deviceId: device.id, signingKey: device.signingKey, encryptionKey: device.encryptionKey });
/** The fingerprint people compare, always computed here from the keys, never taken from the server's `keyId`. */
export const fingerprintOf = (pin: Pick<Pin, 'signingKey' | 'encryptionKey'>) => keyFingerprint(pin.signingKey, pin.encryptionKey);

export type TrustView = {
  /** Per listed device. */
  status: Map<string, DeviceTrust>;
  /** Accepted devices (self included) with the identity they were accepted for. */
  accepted: Map<string, Pin>;
  /** Devices accepted through a signature that are not pinned yet: remember them. */
  newPins: Pin[];
  /** Pinned devices that left the fleet: forget the pin, remember the key as removed. */
  newlyRemoved: Removed[];
  /** Accepted devices (not self) that have no statement from this device yet: vouch for them. */
  needsVouch: Pin[];
};

/**
 * Evaluates a fleet against this device's pins. `keyGeneration` is the account's current generation, recorded for devices found
 * removed now (a trusted device may have held it).
 */
export function evaluateTrust(fleet: Fleet, trust: TrustRecord): TrustView {
  const pins = new Map(trust.pins.map(p => [p.deviceId, p]));
  const pinnedKeys = new Map(trust.pins.map(p => [p.signingKey, p.deviceId]));
  const removed = new Set(trust.removed.map(r => r.signingKey));
  const status = new Map<string, DeviceTrust>(), accepted = new Map<string, Pin>();
  const listed = new Set(fleet.devices.map(d => d.id));
  const changed = (device: FleetDevice) => {
    const pin = pins.get(device.id);
    if (pin && !samePin(pin, pinOf(device))) return true;
    // A pinned key reappearing under another ID, or one device listed with another's encryption key.
    const owner = pinnedKeys.get(device.signingKey);
    if (owner !== undefined && owner !== device.id) return true;
    return trust.pins.some(p => p.deviceId !== device.id && p.encryptionKey === device.encryptionKey);
  };
  for (const device of fleet.devices) {
    if (changed(device)) { status.set(device.id, 'changed'); continue; }
    if (removed.has(device.signingKey)) { status.set(device.id, 'removed'); continue; }
    if (device.status === 'pending') { status.set(device.id, 'pending'); continue; }
    if (device.id === trust.deviceId) { status.set(device.id, 'self'); accepted.set(device.id, pinOf(device)); continue; }
    if (pins.has(device.id)) { status.set(device.id, 'pinned'); accepted.set(device.id, pinOf(device)); }
  }
  // This device is accepted even before the server lists it (the first fleet answer after enrolling).
  const self = pins.get(trust.deviceId);
  if (self && !accepted.has(trust.deviceId) && !listed.has(trust.deviceId)) accepted.set(trust.deviceId, self);

  // Signed statements from accepted devices, until nothing new is accepted (at most one pass per device).
  const newPins: Pin[] = [];
  for (let progress = true; progress;) {
    progress = false;
    for (const device of fleet.devices) {
      if (status.has(device.id) || device.status !== 'trusted') continue;
      if (statementsFor(fleet.devices, device, trust.accountId, accepted).length) {
        status.set(device.id, 'vouched'); accepted.set(device.id, pinOf(device)); newPins.push(pinOf(device)); progress = true;
      }
    }
  }
  for (const device of fleet.devices) if (!status.has(device.id)) status.set(device.id, 'unverified');

  const newlyRemoved = trust.pins.filter(p => p.deviceId !== trust.deviceId && !listed.has(p.deviceId)).map(p => ({ signingKey: p.signingKey, keyGeneration: fleet.keyGeneration }));
  const needsVouch = [...accepted.values()].filter(pin => {
    if (pin.deviceId === trust.deviceId) return false;
    const device = fleet.devices.find(d => d.id === pin.deviceId);
    return Boolean(device) && !statementsFor(fleet.devices, device!, trust.accountId, new Map([[trust.deviceId, accepted.get(trust.deviceId)!]])).length;
  });
  return { status, accepted, newPins, newlyRemoved, needsVouch };
}

/** The valid statements about `device` by devices in `by`, checked with the keys those devices were accepted for. */
function statementsFor(devices: FleetDevice[], device: FleetDevice, accountId: string, by: Map<string, Pin | undefined>) {
  const valid: string[] = [];
  const identity = { accountId, deviceId: device.id, signingKey: device.signingKey, encryptionKey: device.encryptionKey };
  if (device.admission && device.trustedBy) {
    const signer = by.get(device.trustedBy);
    if (signer && verifyStatement(signer.signingKey, 'device.admit', { ...identity, keyGeneration: device.admission.keyGeneration, envelope: device.admission.envelope, by: signer.deviceId }, device.admission.signature)) valid.push(signer.deviceId);
  }
  for (const vouch of device.vouches) {
    const signer = by.get(vouch.by);
    // The voucher must itself be listed: statements by removed devices count for nothing.
    if (signer && devices.some(d => d.id === vouch.by) && verifyStatement(signer.signingKey, 'device.vouch', { ...identity, by: signer.deviceId }, vouch.signature)) valid.push(signer.deviceId);
  }
  return valid;
}

/**
 * The envelopes this device may open: signed for exactly this device, account, encryption key and generation by a pinned
 * device, checked with the pinned signing key (the server's copy of the signer's keys must match the pin). An envelope from a
 * removed device opens only for reading older data: `encrypt` is false, so nothing new is ever encrypted with a key it knows.
 */
export function usableEnvelopes(me: Me, encryptionKey: string, trust: TrustRecord) {
  const pins = new Map(trust.pins.map(p => [p.deviceId, p]));
  const removed = new Map(trust.removed.map(r => [r.signingKey, r]));
  const out: (Me['envelopes'][number] & { encrypt: boolean })[] = [];
  for (const envelope of me.envelopes) {
    const signer = pins.get(envelope.by);
    const gone = removed.get(envelope.bySigningKey);
    if (!signer && !gone) continue;
    const key = signer ? signer.signingKey : envelope.bySigningKey;
    if (signer && (signer.signingKey !== envelope.bySigningKey || signer.encryptionKey !== envelope.byEncryptionKey)) continue;
    if (verifyEnvelope(me, encryptionKey, envelope, key)) out.push({ ...envelope, encrypt: Boolean(signer) && !gone });
  }
  return out;
}
export function verifyEnvelope(me: Pick<Me, 'accountId' | 'deviceId'>, encryptionKey: string, envelope: Me['envelopes'][number], signingKey: string) {
  return verifyStatement(signingKey, 'library.key', { accountId: me.accountId, deviceId: me.deviceId, encryptionKey, keyGeneration: envelope.keyGeneration, envelope: envelopeDigest(envelope), by: envelope.by }, envelope.signature);
}

/**
 * When this device holds no usable key for the current generation: the device that wrapped it for this one, for the person to
 * confirm by fingerprint (a member's admitter, or a device that renewed the key). Its envelope must verify under the keys it
 * claims, so a confirmed fingerprint covers exactly the key that signed. Null when there is nothing to confirm.
 */
export function admitterToConfirm(me: Me, encryptionKey: string, trust: TrustRecord, declined: Set<string>) {
  const pinned = new Set(trust.pins.map(p => p.deviceId)), removed = new Set(trust.removed.map(r => r.signingKey));
  const candidates = me.envelopes
    .filter(e => e.keyGeneration === me.keyGeneration && !pinned.has(e.by) && !removed.has(e.bySigningKey) && !declined.has(e.bySigningKey) && e.bySigningKey !== e.byEncryptionKey)
    .filter(e => verifyEnvelope(me, encryptionKey, e, e.bySigningKey));
  const envelope = candidates[0];
  return envelope ? { deviceId: envelope.by, signingKey: envelope.bySigningKey, encryptionKey: envelope.byEncryptionKey } satisfies Pin : null;
}

/** The lowest key generation this device may encrypt with: above every generation a removed device may have held. */
export const minimumEncryptGeneration = (trust: Pick<TrustRecord, 'removed'>) => Math.max(0, ...trust.removed.filter(r => r.keyGeneration > 0).map(r => r.keyGeneration + 1));
