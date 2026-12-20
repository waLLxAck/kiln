/**
 * What the renderer sees of Kiln Cloud (`cloud.state`). Display data only: no keys, tokens, account or device IDs beyond the
 * opaque ones the Machines view needs to address a row, no paths. Built by packages/cloud/service.ts in the main process.
 *
 * Fingerprints (`keyId`) are always derived on this machine from the keys themselves, never copied from the server, so they can
 * be compared with what the other machine and the account site show.
 */
import type { CloudComparison, SkillLocation } from '../fleet/cloud-compare';
import type { MachineAccess } from './machine-access';

export type CloudMachine = {
  id: string; self: boolean; name: string; platform: string; appVersion: string;
  /**
   * trusted: linked, so it can read the account library; pending: signed in, not linked yet (on its way, or waiting for
   * approval); unverified: linked on the account while this one requires approval, and nothing approved here leads to it;
   * changed: listed with keys other than the ones it had here before (never linked, never given a key).
   */
  status: 'trusted' | 'pending' | 'unverified' | 'changed';
  /** The short code the machine shows on its own screen while it waits (machine-access.ts `joinCode`). */
  code: string;
  /** Waiting, and the person chose not to approve it here. */
  declined?: true;
  /** Joined after this machine, and the person hasn't looked at its access yet. */
  isNew?: true;
  /** Joined after this machine. `chosen`: the person chose what it may do here, rather than it having the default. */
  later?: true; chosen?: true;
  /** This machine's fingerprint for it, to compare with its own screen and the account site's list. */
  keyId: string;
  online: boolean; lastSeenAt: number | null; addedAt: number;
  /** What that machine may do to this one: chosen and kept here only. This machine itself: change. */
  access: MachineAccess;
  /** `hidden`: that machine doesn't let this one read its report. */
  sharing: { locations: SkillLocation[]; reportedAt: number; complete: boolean; unreadable?: true; hidden?: true } | null;
};
export type CloudSharing = {
  enabled: boolean;
  /** Confirmed Cloud sync setup manages this report instead of the manual sharing dialog. */
  guided?: true;
  locations: SkillLocation[];
  /** Display labels only. Use the current preview's keys to change the choice. */
  skills: string[]; excluded: string[]; later: boolean;
  /** An older choice identified skills only by name. Sharing stays paused until the person reviews the items. */
  needsReview?: true;
  /** When this machine's inventory last reached Kiln Cloud; null while nothing is there. */
  sharedAt: number | null;
  /**
   * shared: Kiln Cloud confirmed it holds what exactly this choice shares, under the current library key; waiting: on, but
   * that isn't confirmed (not uploaded yet, a changed choice still uploading, no current key, offline, not connected);
   * paused: the choice was made for another library, so nothing from this one is shared until the person chooses again; off.
   * With `sharedAt` set, a waiting machine's previous inventory is still in Kiln Cloud.
   */
  status: 'shared' | 'waiting' | 'paused' | 'off';
  /** Sharing was turned off (or paused), and what was shared is deleted from Kiln Cloud as soon as it can be reached. */
  removalPending: boolean;
};
/**
 * What every state of a machine in the account has. `error` is what the person should know now; a session that can't be opened
 * (a clock far off, keys refused) comes first and stays until one is. `sharing` is there in every such state, so sharing can be
 * stopped before a session opens or while offline.
 */
type Member = { account: string; keyId: string; name: string; online: boolean; sharing: CloudSharing; error?: string };
/**
 * A waiting machine in an account whose library is locked: it exists, but no trusted machine holds its key any more
 * (docs/KILN_CLOUD_RECOVERY.md). `recoverable`: the account has a recovery key (`recoveryId`, made `recoveryCreatedAt`).
 * `allowed`: what the person allowed this machine on the account site, for a few minutes. `working`: recovering or starting over.
 */
export type CloudLibraryLock = { locked: true; recoverable: boolean; recoveryId: string | null; recoveryCreatedAt: number | null; allowed: 'recover' | 'reset' | null; working: boolean };
/**
 * The account's recovery key, as a trusted machine sees it. none: there is none; saving: saved here, Kiln Cloud doesn't have it
 * yet; unverified: made by a machine this one can't verify, so no key is sealed to it from here; updating: the newest library
 * key is being sealed to it; ready. `removedSince`: a machine removed since it was made may know the key it was made for, so a
 * new one is safer. `problem`: what went wrong in the background.
 */
export type CloudRecoveryKey = { state: 'none' | 'saving' | 'unverified' | 'updating' | 'ready'; recoveryId: string | null; createdAt: number | null; removedSince: boolean; canMake: boolean; problem?: string };
export type CloudState =
  | { status: 'unconfigured' }
  /** Protected storage is missing or locked. `stored`: this machine's keys are kept and can be read once it is available. */
  | { status: 'unavailable'; reason: string; stored: boolean }
  /** This machine's keys are stored but can't be read now. Kept until the person tries again or forgets them. */
  | { status: 'recovery'; reason: string }
  | { status: 'signedOut'; notice?: string; /** Only retries this local cleanup. */ cleanupToken?: string }
  /** Only manual enrollment has a code or a link. The browser return and native account confirmation stay in main. */
  | ({ status: 'enrolling'; keyId: string; expiresAt: number; name: string; error?: string } & (
    { handoff: 'browser' | 'confirming' | 'adding'; code?: never; link?: never }
    | { handoff?: never; code: string; link?: string }
  ))
  /** In an account, without a session yet: starting up, offline, or refused (see `error`). */
  | ({ status: 'connecting' } & Member)
  /** Signed in, waiting for a linked machine to hand over the library key. `code`: what that machine shows if it asks first. */
  | ({ status: 'pending'; code: string; library?: CloudLibraryLock } & Member)
  /** This account requires approval, and a machine this one doesn't know renewed its key: the person checks its fingerprint. */
  | ({ status: 'confirm'; admitter: { id: string; keyId: string } } & Member)
  | ({ status: 'connected'; /** Holds the current library key: it can link machines and share. */ ready: boolean; machines: CloudMachine[]; /** New machines join only after approval. */ approval: boolean; /** Waiting machines need the person here: approval is on, or this machine can’t read yet whether it is. */ asking?: true; /** The other machines couldn’t be told of that choice yet. Kiln keeps trying. */ approvalUnsent?: true; comparison: CloudComparison; recoveryKey?: CloudRecoveryKey } & Member);
/** Everything in this machine's personal skill locations, exactly as it would be sent, for the sharing dialog. */
export type CloudPreview = {
  /**
   * Sent back with the choice made from this list (`cloud.share`). It names this session, this library and what the list shows;
   * a choice with another token, or naming anything not listed, is refused as PREVIEW_STALE.
   */
  token: string;
  locations: SkillLocation[];
  /** One row per local item. Return { key } with this token only. No local UUID, path, or saved consent key.
   * `folders` discloses multiple folder names for one item. A draft's title is always omitted. */
  skills: { key: string; name: string; title: string; locations: SkillLocation[]; shared: boolean; folders?: { name: string; location: SkillLocation }[] }[];
  /** The current choice was made for another library. */
  otherLibrary: boolean;
};
