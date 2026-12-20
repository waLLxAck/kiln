/**
 * What being linked does and doesn't allow (docs/KILN_CLOUD_PLAN.md "Linked machines and access").
 *
 * Machines of one account link by themselves once they sign in. Being linked lets a machine read the encrypted account library;
 * it gives no say over another machine. Each machine keeps its own list of what every other one may do to it (`MachineAccess`).
 * The list never leaves this machine: nobody, Kiln Cloud included, can raise their own access.
 *
 * - none: that machine can't read this one's report, and its changes are never offered here.
 * - view: it can see which skills this machine reports. Its changes stay in the account library. New machines start here.
 * - ask: its changes are offered here and wait for the person.
 * - change: its changes are installed here under this machine's Cloud sync settings.
 *
 * `NewMachines` is the account-wide choice to approve machines before they join. Any linked machine can hand over the library
 * key, so the choice only means something when all of them follow it: each keeps the newest version it has seen and carries it in
 * its own encrypted profile. Kiln Cloud can't read or change it, and can't roll back a machine that has already seen it.
 */
import { z } from 'zod';
import { canonical, CLOUD_PROTOCOL, payloadAad, utf8 } from '../protocol/cloud';
import { decryptPayload, encryptPayload, newLibraryKey, openFrom, sealFor, type KeyPair } from './crypto';
import type { Pin } from './trust';

export const machineAccess = z.enum(['none', 'view', 'ask', 'change']);
export type MachineAccess = z.infer<typeof machineAccess>;
/** For a machine the person hasn't chosen anything for. */
export const DEFAULT_ACCESS: MachineAccess = 'view';
const rank: Record<MachineAccess, number> = { none: 0, view: 1, ask: 2, change: 3 };
/** A change several machines contributed to gets the least any of them is allowed. */
export const leastAccess = (levels: readonly MachineAccess[]) => levels.reduce((a, b) => rank[a] <= rank[b] ? a : b, 'change' as MachineAccess);
/** Changes from this machine are offered here at all. */
export const offersChanges = (access: MachineAccess) => rank[access] >= rank.ask;

/** How Kiln records an approval here because it follows a linked machine's version, rather than the person approving it. */
export const ACCOUNT_APPROVAL = { reviewer: 'Kiln Cloud', scope: 'Trusted account approval' };
/** Both must match: a person's approval can have any scope, this one too. */
export const approvedByAccount = (a: { reviewer: string; scope: string }) => a.reviewer === ACCOUNT_APPROVAL.reviewer && a.scope === ACCOUNT_APPROVAL.scope;

const maxVersion = 1_000_000_000;
export const newMachines = z.strictObject({
  /** The person approves each new machine on one that is already linked. */
  approval: z.boolean(),
  /** Counts the changes, so machines agree on the newest. 0: never changed. */
  version: z.number().int().nonnegative().max(maxVersion),
});
export type NewMachines = z.infer<typeof newMachines>;
export const OPEN: NewMachines = { approval: false, version: 0 };
/** The newer choice. Two machines that changed it at the same time end with the stricter one. */
export function newerChoice(a: NewMachines, b: NewMachines): NewMachines {
  if (a.version !== b.version) return a.version > b.version ? a : b;
  return a.approval ? a : b;
}
/** What a change made here counts as. */
export const nextChoice = (now: NewMachines, approval: boolean): NewMachines => ({ approval, version: Math.min(now.version + 1, maxVersion) });
/** Nobody changes this choice a thousand times while a machine is away. A linked machine that claims so is ignored, or it could end the counting. */
export const plausibleChoice = (now: NewMachines, theirs: NewMachines) => theirs.version - now.version <= 1000;

/** The first half of a machine's fingerprint: short enough to compare at a glance on two screens. */
export const joinCode = (keyId: string) => keyId.slice(0, 9);

// ---------------------------------------------------------------------------------------------------------------------------
// Reports some machines may not read

const sealedKey = z.strictObject({ enc: z.string().regex(/^[A-Za-z0-9_-]{43}$/), ciphertext: z.string().regex(/^[A-Za-z0-9_-]{64}$/) });
/**
 * A report for some of the account's machines only. Every linked machine holds the library key a report is encrypted with, so
 * this one is encrypted once more under a key of its own, sealed to each machine that may read it.
 */
export const limitedReport = z.strictObject({
  schemaVersion: z.literal(3),
  to: z.record(z.string().min(1).max(64), sealedKey),
  body: z.string().regex(/^[A-Za-z0-9_-]+$/),
});
export type LimitedReport = z.infer<typeof limitedReport>;
export type ReportContext = { accountId: string; deviceId: string; keyGeneration: number; generation: number };
const keyInfo = (context: ReportContext, reader: string) => utf8(`kiln-cloud/${CLOUD_PROTOCOL} report-key ${canonical({ ...context, reader })}`);

export async function limitReport(payload: Uint8Array, readers: readonly Pin[], context: ReportContext): Promise<LimitedReport> {
  const key = newLibraryKey(), to: LimitedReport['to'] = {};
  for (const reader of readers) to[reader.deviceId] = await sealFor(reader.encryptionKey, key, keyInfo(context, reader.deviceId));
  return { schemaVersion: 3, to, body: encryptPayload(key, payload, payloadAad('inventory', context)) };
}
/** Throws when the report isn't for this machine or was altered. */
export async function openLimited(report: LimitedReport, reader: { deviceId: string; encryption: KeyPair }, context: ReportContext): Promise<Uint8Array> {
  const sealed = Object.hasOwn(report.to, reader.deviceId) ? report.to[reader.deviceId] : undefined;
  if (!sealed) throw new Error('This report isn’t for this machine.');
  return decryptPayload(await openFrom(reader.encryption, sealed, keyInfo(context, reader.deviceId)), report.body, payloadAad('inventory', context));
}
