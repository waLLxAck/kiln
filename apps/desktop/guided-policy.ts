import { z } from 'zod';
import type { CloudAccess, SyncEntitlement } from '../../packages/cloud/access';
import type { CloudState } from '../../packages/cloud/view';
import { invariant } from '../../packages/domain/errors';
import { destinationPresets } from '../../packages/providers/skill-locations';

/** A trusted build is necessary but cannot override a hosted pilot, an operator pause or missing live access. */
export function guidedWritesAllowed(trusted: boolean, pilot: boolean, entitlement: SyncEntitlement, access: CloudAccess | null) {
  return trusted && !pilot && !!access && access.reason !== 'pilot' && !access.paused.includes('commands') && approvedWritesAllowed(entitlement, access);
}
/**
 * A person's approval on this machine is the local confirmation an unsigned build or the hosted pilot asks for, so it may
 * stand in for those, and for the pilot's pause of remote requests. The pilot reports its standing pause and an operator's pause of
 * remote requests alike, so there both give way to an approval. Live access and paused uploads still hold everywhere.
 */
export function approvedWritesAllowed(entitlement: SyncEntitlement, access: CloudAccess | null) {
  return entitlement === 'active' && !!access && !access.closing && access.can.request && access.can.publish
    && !(access.paused.includes('commands') && access.reason !== 'pilot') && !access.paused.includes('uploads');
}

/** Inventory reads, heartbeats and usage reservations refresh the display. Only a changed connection,
 * list of linked machines, what one of them may change here, or permission should also wake the guide and recheck outstanding conflicts. */
export function guideBinding(state: CloudState, session: number | undefined, generation: number | undefined,
  entitlement: SyncEntitlement | undefined, canWrite: boolean, canApprove: boolean) {
  if (state.status !== 'connected') return state.status;
  // Another machine going on or offline, or being renamed, changes no assignment or permission here. The guide reads
  // names and presence live, so a full check (a library scan) for each presence notice only made Kiln feel busy.
  return JSON.stringify([session, generation, state.online, state.ready,
    state.machines.map(m => [m.id, m.status, m.access]), entitlement, canWrite, canApprove]);
}

/** A saved general CLI preference cannot approve sending text from an individual conflict. */
export async function confirmSuggestion(input: unknown, ask: (message: string) => Promise<boolean>) {
  const section = z.strictObject({
    token: z.string().regex(/^[a-f0-9]{32}$/), hunk: z.number().int().nonnegative(), confirm: z.literal(true),
  }).parse(input);
  const approved = await ask('Send the original, local and Kiln Cloud text for this section, and whether the skill is customized, to the configured agent? No files or metadata are attached. Review the suggestion before saving.');
  invariant(approved, 'AGENT_CANCELLED', 'Nothing was sent to the agent.');
  return section;
}

const destination = z.strictObject({ place: z.string().min(1).max(4096), targetId: z.string().uuid().optional() });
/** The renderer can name a preset, a previously enrolled target (rechecked by the worker), or the exact
 * result of checking a native picker choice. An unrelated directory dialog never grants this access. */
export class DestinationChoices {
  private picked: string | null = null;
  private checked = new Set<string>();
  private epoch = 0;

  clear() { this.epoch++; this.picked = null; this.checked.clear(); }
  async choose(pick: () => Promise<string | null>) {
    const epoch = ++this.epoch;
    this.picked = null;
    const path = await pick();
    if (epoch !== this.epoch) return null;
    this.picked = path;
    return path;
  }
  async check(input: unknown, worker: (args: { path: string }) => Promise<{ place: string }>) {
    const args = z.strictObject({ path: z.string().min(1).max(4096) }).parse(input), epoch = this.epoch;
    invariant(this.picked === args.path, 'INVALID_PATH', 'Select this skills folder in the folder chooser.');
    this.picked = null;
    const { place } = await worker(args);
    invariant(epoch === this.epoch, 'LIBRARY_CHANGED', 'Choose the skills folder again in this library.');
    this.checked.add(place);
    return { place };
  }
  prepare(input: unknown) {
    const args = z.strictObject({ destinations: z.array(destination).max(64) }).parse(input);
    for (const { place, targetId } of args.destinations) {
      invariant(targetId || destinationPresets.some(p => p.place === place) || this.checked.has(place),
        'INVALID_PATH', 'Choose each new skills folder in the folder chooser.');
    }
    return args;
  }
}
