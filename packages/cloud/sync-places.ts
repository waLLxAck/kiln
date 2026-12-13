/**
 * Where Sync here installs a skill on this machine (packages/cloud/sync.ts): one exact personal location (an enrolled target),
 * never "the first one that installs into Agents". Two targets can install into the same kind of location (two homes, both with
 * `~/.agents/skills`), so a choice is kept per target ID, bound to the location and folder that target had when it was chosen
 * (`mapping`, a local digest of its root and location: never uploaded, never shown).
 *
 * A choice that no longer points at exactly one place is never guessed: a location wanted before choices were per target is read
 * as its only target, and is refused while more than one target installs there; a chosen target that is gone or now maps
 * elsewhere is refused, and no other target takes its place. Each refusal is a `problem` the person resolves by choosing.
 *
 * Pure: no files, no Kiln Cloud. Tested in tests/cloud-sync-places.test.ts.
 */
import { skillLocationLabel } from '../providers/skill-locations';

export type PlaceLocation = keyof typeof skillLocationLabel;
/** A personal target as the catalog describes it. */
export type PlaceTarget = { targetId: string; location: PlaceLocation; mapping: string };
/** One chosen target, as kept in the private sync store. */
export type PlaceBinding = { targetId: string; location: PlaceLocation; mapping: string };
/** What is kept for one skill: explicit targets, and locations wanted before choices were per target (or that had none). */
export type PlaceChoice = { bindings?: PlaceBinding[]; locations?: PlaceLocation[] };
export type PlaceProblem = 'ambiguous' | 'missing' | 'gone' | 'changed';
/**
 * One wanted place, resolved against this machine's targets now: `targetId` set and `problem` null when it names exactly one
 * target as chosen. `choices`: the targets the person may pick to resolve a problem (never picked for them).
 */
export type Place = { location: PlaceLocation; targetId: string | null; problem: PlaceProblem | null; choices: string[]; binding: PlaceBinding | null };
/** Exactly what is kept of a target: its ID, location and mapping (the catalog's display fields stay out of the store). */
export const bindTarget = (target: PlaceTarget): PlaceBinding => ({ targetId: target.targetId, location: target.location, mapping: target.mapping });

/**
 * The places wanted for one skill. With nothing chosen yet, the places Kiln installed it (its receipts' targets) are wanted, each
 * by its own target. Bound targets come first, then locations; a location already covered by a bound target is not repeated.
 */
export function resolvePlaces(choice: PlaceChoice | null, installed: { targetId: string; location: PlaceLocation }[], targets: PlaceTarget[]): Place[] {
  const byId = new Map(targets.map(t => [t.targetId, t]));
  const of = (location: PlaceLocation) => targets.filter(t => t.location === location).map(t => t.targetId);
  if (!choice || (choice.bindings === undefined && choice.locations === undefined)) {
    const seen = new Set<string>(), out: Place[] = [];
    for (const copy of installed) {
      const target = byId.get(copy.targetId);
      if (!target || target.location !== copy.location || seen.has(target.targetId)) continue;
      seen.add(target.targetId);
      out.push({ location: target.location, targetId: target.targetId, problem: null, choices: [], binding: bindTarget(target) });
    }
    return out;
  }
  const out: Place[] = [], seen = new Set<string>();
  for (const binding of choice.bindings ?? []) {
    if (seen.has(binding.targetId)) continue;
    seen.add(binding.targetId);
    const target = byId.get(binding.targetId);
    if (!target) out.push({ location: binding.location, targetId: null, problem: 'gone', choices: of(binding.location), binding });
    else if (target.location !== binding.location || target.mapping !== binding.mapping) out.push({ location: binding.location, targetId: null, problem: 'changed', choices: of(binding.location), binding });
    else out.push({ location: target.location, targetId: target.targetId, problem: null, choices: [], binding });
  }
  for (const location of new Set(choice.locations ?? [])) {
    if (out.some(p => p.location === location)) continue;
    const candidates = of(location);
    if (candidates.length === 1) { const target = byId.get(candidates[0])!; out.push({ location, targetId: target.targetId, problem: null, choices: [], binding: bindTarget(target) }); }
    else out.push({ location, targetId: null, problem: candidates.length ? 'ambiguous' : 'missing', choices: candidates, binding: null });
  }
  return out;
}

/** Why a place is refused, in words. */
export function placeProblem(place: Place): string | null {
  const label = skillLocationLabel[place.location];
  switch (place.problem) {
    case null: return null;
    case 'ambiguous': return `More than one personal location on this machine installs into ${label}: choose which one.`;
    case 'missing': return 'This location isn’t set up on this machine.';
    case 'gone': return `The ${label} location chosen for it isn’t set up on this machine any more: choose where to install it.`;
    case 'changed': return `The ${label} location chosen for it points to another folder now: choose where to install it again.`;
  }
}

/** Keeps exactly `locations`, as the location-only choice did: each location with one target is bound to it now, others wait. */
export function chooseLocations(locations: PlaceLocation[], targets: PlaceTarget[]): Required<PlaceChoice> {
  const bindings: PlaceBinding[] = [], waiting: PlaceLocation[] = [];
  for (const location of new Set(locations)) {
    const candidates = targets.filter(t => t.location === location);
    if (candidates.length === 1) bindings.push(bindTarget(candidates[0]));
    else waiting.push(location);
  }
  return { bindings, locations: waiting };
}

/**
 * Wants (or no longer wants) one target. Every place resolved now keeps its own choice: places that name one target are bound to
 * it (so a later second target never changes them), refused places are kept as they are, so they stay refused until chosen. Wanting
 * a target resolves the refused places of its location: that is the person choosing which one.
 */
export function choosePlace(places: Place[], target: PlaceTarget, wanted: boolean): Required<PlaceChoice> {
  const bindings: PlaceBinding[] = [], locations: PlaceLocation[] = [];
  for (const place of places) {
    if (place.targetId === target.targetId || (place.binding?.targetId === target.targetId)) continue;
    if (wanted && place.problem && place.location === target.location) continue;
    if (place.binding) bindings.push(place.binding);
    else locations.push(place.location);
  }
  if (wanted) bindings.push(bindTarget(target));
  return { bindings, locations };
}
