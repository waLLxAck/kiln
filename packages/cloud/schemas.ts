/**
 * What the desktop accepts from Kiln Cloud. Every server answer and every decrypted payload is parsed with a strict schema before
 * use, so a changed, compromised or confused server can only make a call fail, never put unexpected data into Kiln. Unknown
 * fields are rejected rather than passed on. Decrypted payloads are what another of the person's devices wrote.
 */
import { z } from 'zod';
import { CLOUD_LIMITS, ENROLLMENT_REQUEST } from '../protocol/cloud';
import { limitedReport, newMachines } from './machine-access';

const b64 = (length: number) => z.string().regex(/^[A-Za-z0-9_-]+$/).length(Math.ceil((length * 4) / 3));
const id = z.string().regex(/^[a-z0-9]{10,64}$/);
const time = z.number().int().nonnegative();
const keyId = z.string().regex(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * What starting an enrollment answers (convex/enrollment.ts `start`): the request as the server issued it, which the desktop
 * reads to check it names its own keys (packages/protocol/cloud.ts `readEnrollmentRequest`), and its code, told only here.
 */
export const startAnswer = z.strictObject({ request: z.string().regex(/^[A-Za-z0-9_-]+$/).length(ENROLLMENT_REQUEST.chars), expiresAt: time, code: z.string().regex(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/) });
/** Shown verbatim in a native confirmation. Refuse invisible controls, blank hints and layout changes. */
const accountHint = z.string().min(1).max(200).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u).refine(s => s === s.trim());
export const inspectAnswer = z.strictObject({ accountHint, keyId, expiresAt: time });
export const confirmAnswer = z.strictObject({ ok: z.literal(true), role: z.enum(['founder', 'member']), accountHint, keyId });
/** What polling an enrollment request answers (convex/enrollment.ts `redeem`). Nobody can decline a request, so there is no such state. */
export const redeemAnswer = z.discriminatedUnion('state', [
  z.strictObject({ state: z.enum(['waiting', 'expired', 'used']) }),
  z.strictObject({ state: z.literal('enrolled'), deviceId: id, accountId: id, accountHint: z.string().max(200), status: z.enum(['pending', 'trusted']) }),
]);
export const challengeAnswer = z.strictObject({ challengeId: id, nonce: b64(32) });
/** The data of a CLOCK_SKEW refusal (convex/sessions.ts): the server's time, so the desktop can say how far off its clock is. */
export const clockSkewData = z.object({ code: z.literal('CLOCK_SKEW'), serverTime: time });
export const sessionAnswer = z.strictObject({ token: z.string().min(20).max(4096), expiresAt: time });

export const meAnswer = z.strictObject({
  deviceId: id, accountId: id, accountHint: z.string().max(200), status: z.enum(['pending', 'trusted']), keyId,
  keyGeneration: z.number().int().nonnegative(), rotationNeeded: z.boolean(),
  envelopes: z.array(z.strictObject({ keyGeneration: z.number().int().positive(), enc: b64(32), ciphertext: b64(48), signature: b64(64), by: id, bySigningKey: b64(32), byEncryptionKey: b64(32), byKeyId: keyId })).max(CLOUD_LIMITS.keptKeyGenerations + 1),
});
export type Me = z.infer<typeof meAnswer>;

const encrypted = z.strictObject({ ciphertext: z.string().regex(/^[A-Za-z0-9_-]+$/).max(CLOUD_LIMITS.profileChars), keyGeneration: z.number().int().positive(), updatedAt: time });
export const fleetAnswer = z.strictObject({
  self: id, keyGeneration: z.number().int().nonnegative(), rotationNeeded: z.boolean(),
  devices: z.array(z.strictObject({
    id, keyId, signingKey: b64(32), encryptionKey: b64(32), status: z.enum(['pending', 'trusted']), createdAt: time,
    trustedAt: time.nullable(), trustedBy: id.nullable(),
    admission: z.strictObject({ signature: b64(64), keyGeneration: z.number().int().positive(), envelope: digest }).nullable(),
    profile: encrypted.nullable(), lastSeenAt: time.nullable(),
    inventory: z.strictObject({ generation: z.number().int().positive(), keyGeneration: z.number().int().positive(), completedAt: time, size: z.number().int().positive() }).nullable(),
    vouches: z.array(z.strictObject({ by: id, signature: b64(64) })).max(CLOUD_LIMITS.maxDevices),
  })).max(CLOUD_LIMITS.maxDevices),
});
export type Fleet = z.infer<typeof fleetAnswer>;
export type FleetDevice = Fleet['devices'][number];

export const inventoryAnswer = z.strictObject({ deviceId: id, generation: z.number().int().positive(), keyGeneration: z.number().int().positive(), completedAt: time, data: z.string().regex(/^[A-Za-z0-9_-]+$/).max(CLOUD_LIMITS.inventoryChars) }).nullable();
export const beginAnswer = z.strictObject({ inventoryId: id });

// ---------------------------------------------------------------------------------------------------------------------------
// Decrypted payloads, written by the person's own devices

export const skillLocations = ['agents', 'claude', 'codex', 'copilot'] as const;
export const locationSchema = z.enum(skillLocations);
/**
 * A device's label (chosen by the person, never the hostname), platform and Kiln version. `newMachines` is the account's choice
 * about approving new machines as this device knows it (machine-access.ts). Left out until someone changes it, because Kiln 0.31
 * and earlier can't read a profile with a field they don't know. From 0.32 on such a field is ignored, so later ones can add some.
 */
export const profileSchema = z.object({ schemaVersion: z.literal(1), name: z.string().trim().min(1).max(80), platform: z.enum(['win32', 'darwin', 'linux']).or(z.string().max(20)), appVersion: z.string().max(40), newMachines: newMachines.optional() });
export type DeviceProfile = z.infer<typeof profileSchema>;

const copyState = z.enum(['installed', 'outdated', 'changed', 'external']);
/** A library's identity as its clones share it (a digest of its `kiln.json` repository ID), or null for a library without one. */
const libraryRef = z.string().regex(/^[a-f0-9]{32}$/);
/** A library item's stable ID: the same in every clone of the library. */
const itemId = z.string().uuid();
const copySchema = z.strictObject({ location: locationSchema, state: copyState, digest: digest.nullable(), revision: digest.optional() });
/**
 * What a device shares about its personal skill locations: which of them it shares, whether it left anything in them out, and
 * per shared skill its folder name, stable identity (library and item, when its library has one), title (only when the
 * approved revision is the current one, so a draft's title never leaves), the rendered digest of the revision its library
 * approves, and each copy's state and digest. No paths, no file contents, no settings, and nothing about skills left out.
 */
export const inventorySchema = z.strictObject({
  schemaVersion: z.literal(2),
  reportedAt: time,
  library: libraryRef.nullable(),
  locations: z.array(locationSchema).max(4),
  /** False when the person left some skills in these locations out: absent then means "not shared", never "missing". */
  complete: z.boolean(),
  skills: z.array(z.strictObject({
    // Manual reports carry a library UUID. Guided reports carry the account-bound release item key.
    // This does not change the UUID-only schema for remote install facts below.
    item: itemId.or(digest).nullable(),
    name: z.string().min(1).max(100),
    title: z.string().max(200),
    approved: digest.nullable(),
    copies: z.array(copySchema).min(1).max(4),
  })).max(5000),
  /**
   * Only while this machine accepts remote installs from another of the person's machines (docs/KILN_CLOUD_REMOTE.md), and only
   * about skills this sharing choice shares, in the locations it shares: where the person wants each one installed here, where
   * Kiln installed it and it was removed here (never installed again remotely), where the copy is Kiln's own, and the revision
   * approved here. Senders propose nothing these facts don't support.
   */
  requests: z.strictObject({
    wanted: z.array(z.strictObject({
      item: itemId,
      wanted: z.array(locationSchema).max(4),
      removed: z.array(locationSchema).max(4),
      owned: z.array(locationSchema).max(4),
      revision: digest.nullable(),
    })).max(5000),
  }).optional(),
});
export type InventoryPayload = z.infer<typeof inventorySchema>;
/** What a device uploads: its report for every linked machine, or one only some of them can open (machine-access.ts). */
export const reportSchema = z.discriminatedUnion('schemaVersion', [inventorySchema, limitedReport]);

/**
 * This machine's own personal-location inventory, worked out by the backend worker (DeploymentService.cloudInventory). It never
 * leaves the machine as is: the main process filters it to what the person chose to share before encrypting it.
 */
export const localInventorySchema = z.strictObject({
  /** This library on this machine (a digest of its folder and repository ID). Sharing consent is for one scope; never sent. */
  scope: digest,
  library: libraryRef.nullable(),
  locations: z.array(locationSchema).max(4),
  copies: z.array(z.strictObject({ item: itemId, name: z.string().min(1).max(100), title: z.string().max(200), location: locationSchema, state: copyState, digest: digest.nullable(), revision: digest.optional(), approved: digest.nullable() })),
  /** Every skill in this machine's library with the digest of its approved revision: what "in this library" means. Never sent. */
  skills: z.array(z.strictObject({ item: itemId, name: z.string().min(1).max(100), title: z.string().max(200), approved: digest.nullable() })),
});
export type LocalInventory = z.infer<typeof localInventorySchema>;
