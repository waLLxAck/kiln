/** Guided sync decisions. Nothing in a shared rule authorizes a local write by itself. */
import { z } from 'zod';
import { DISTRIBUTION_LIMITS } from '../protocol/distribution';
import { approveText, type DistributionRule, type GuideChoice, type GuideSettings, type GuideStep, type TransferRequest } from './guided-contract';
import type { SyncRow } from './sync';

const itemId = z.string().regex(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/);
const revision = z.string().regex(/^[a-f\d]{64}$/);
const deviceIds = z.array(z.string().regex(/^[a-z0-9]{10,64}$/)).max(DISTRIBUTION_LIMITS.devices);
const targetIds = z.array(itemId).max(64);
const version = z.number().int().nonnegative();
const confirm = z.literal(true);
const settings = z.strictObject({
  updates: z.boolean(), installs: z.boolean(), removals: z.boolean(), notifications: z.boolean(), targetIds,
});
const choice = z.strictObject({
  itemId, action: z.enum(['core', 'selected', 'receive', 'skip', 'removeHere', 'removeCore', 'returnCore']),
  deviceIds: deviceIds.optional(),
});
const itemIds = z.array(itemId).min(1).max(DISTRIBUTION_LIMITS.skills)
  .refine(ids => new Set(ids).size === ids.length);
export const requests = {
  preview: z.strictObject({ version, setup: z.boolean(), settings, choices: z.array(choice).max(DISTRIBUTION_LIMITS.skills) }),
  bulkPreview: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('core'), itemIds }),
    z.strictObject({ action: z.literal('local'), itemIds }),
    z.strictObject({ action: z.literal('selected'), itemIds, version,
      deviceIds: deviceIds.min(1).refine(ids => new Set(ids).size === ids.length) }),
  ]),
  cancel: z.strictObject({ token: z.string().regex(/^[a-f\d]{32}$/) }),
  apply: z.strictObject({ token: z.string().regex(/^[a-f\d]{32}$/), confirm }),
  dispatch: z.strictObject({ version, confirm }),
  scope: z.strictObject({ version, itemId, scope: z.enum(['core', 'selected']), deviceIds, confirm }),
  approval: z.strictObject({
    version, itemId, revision, action: z.enum(['publish', 'customize', 'core', 'selected', 'local', 'receive']),
    deviceIds: deviceIds.optional(),
    reviewed: z.strictObject({ token: z.string().regex(/^[a-f\d]{32}$/), acknowledgeFindings: z.boolean() }).optional(),
    installHere: z.literal(true).optional(),
    confirm,
  }),
  keep: z.strictObject({ version, itemId, revision, confirm }),
};

/**
 * Which machine last changed what each assignment means here. Only the newest version of the map is kept in Kiln Cloud, signed
 * as a whole by its author, so a change made in a version this machine never read can be anyone's: `null`. It counts as a change
 * by every machine linked since, and `ask` when one of those may not change this machine, or has left and can't be asked about
 * any more (`keyGeneration`: the library key is renewed whenever one is removed). Kept in a file of its own, which an older Kiln
 * leaves as it is.
 */
export const assignments = z.strictObject({
  version, keyGeneration: version,
  rules: z.record(itemId, z.strictObject({ effect: z.string().max(40), by: z.string().min(1).max(64).nullable(), ask: z.literal(true).optional() })),
});
export type Assignments = z.infer<typeof assignments>;
/** `keyGeneration`: the account's now. `open`: every linked machine may change this one. `lost`: there was a record that can't be read. */
export type Linked = { keyGeneration: number; open: boolean; lost?: boolean };
const effectOf = (rule: DistributionRule, device: string) => [assigned(rule, device) ? 'assigned' : 'not', rule.pending ? 'pending' : '', rule.variants[device] ? 'variant' : ''].join(' ').trim();
/** The same record when nothing that matters here changed. `by`: who signed this version of the map. */
export function attribute(old: Assignments | undefined, snapshot: { version: number; rules: Record<string, DistributionRule>; by: string | null }, device: string, linked: Linked): Assignments {
  const { keyGeneration } = linked;
  if (old && old.version === snapshot.version) return old.keyGeneration === keyGeneration ? old : { ...old, keyGeneration };
  const by = old && snapshot.version === old.version + 1 ? snapshot.by : null;
  const ask = !by && (!linked.open || (old ? old.keyGeneration !== keyGeneration : linked.lost));
  return { version: snapshot.version, keyGeneration, rules: Object.fromEntries(Object.entries(snapshot.rules).map(([id, rule]) => {
    const effect = effectOf(rule, device), known = old?.rules[id];
    return [id, known?.effect === effect ? known : { effect, by, ...(ask ? { ask: true as const } : {}) }];
  })) };
}

/** The last revision and destinations this installation accepted, independent of the mutable desired state.
 * A local-only choice and a deleted copy must survive both a restart and reassignment from another machine.
 */
export const savedGuide = z.strictObject({
  setup: z.enum(['offer', 'later', 'complete']), settings,
  mappings: z.record(itemId, z.string().regex(/^[a-f\d]{32}$/)),
  managed: z.record(itemId, z.strictObject({ revision, targetIds, active: z.boolean() })),
  privateIds: z.record(itemId, z.literal(true)),
});
export type SavedGuide = z.infer<typeof savedGuide>;
export function initialGuide(): SavedGuide {
  return {
    setup: 'offer', settings: { updates: true, installs: true, removals: true, notifications: true, targetIds: [] },
    managed: {}, privateIds: {}, mappings: {},
  };
}
export const assigned = (rule: DistributionRule, device: string) =>
  rule.scope === 'core' ? !rule.excluded.includes(device) : rule.scope === 'selected' && rule.included.includes(device);
const without = (ids: string[], id: string) => ids.filter(i => i !== id);
const withId = (ids: string[], id: string) => ids.includes(id) ? ids : [...ids, id];

/** Only a change of scope edits the other machines' assignments. A new Core publication waits for dispatch. */
export function changeRule(old: DistributionRule | undefined, choice: GuideChoice, device: string): DistributionRule | undefined {
  const variants = { ...old?.variants };
  switch (choice.action) {
    case 'core':
      return { scope: 'core', included: [], excluded: without(old?.excluded ?? [], device), variants,
        pending: !old || old.scope !== 'core' || old.pending };
    case 'selected':
      return { scope: 'selected', included: [...new Set(choice.deviceIds)], excluded: [], pending: false, variants };
    case 'removeCore':
      return { scope: 'removed', included: [], excluded: [], pending: false, variants };
    case 'removeHere':
    case 'skip':
      if (!old || old.scope === 'removed') return old;
      return old.scope === 'core' ? { ...old, excluded: withId(old.excluded, device) }
        : { ...old, included: without(old.included, device) };
    case 'returnCore':
    case 'receive':
      if (choice.action === 'returnCore') delete variants[device];
      // A previous publication without a rule is available to this machine without silently adding the others.
      if (!old) return { scope: 'selected', included: [device], excluded: [], pending: false, variants };
      return old.scope === 'core' ? { ...old, excluded: without(old.excluded, device), variants }
        : { ...old, included: withId(old.included, device), variants };
  }
}

export function cloudProblem(row: SyncRow) {
  if (row.cloud.state === 'conflict' || row.cloud.candidates.length) return 'Resolve the competing Cloud versions first.';
  if (row.cloud.state !== 'current' || row.cloud.problems || !row.cloud.current?.readable || !row.cloud.current.revision)
    return 'Review the current version in Kiln Cloud first.';
  return '';
}
export function localProblem(row: SyncRow) {
  if (row.local?.deleted) return 'This skill is in the trash.';
  if (row.approveIn) return approveText[row.approveIn];
  if (row.local && row.local.approved !== row.local.revision) return 'Review local drafts and approve the exact revision first.';
  return '';
}
/** An unmanaged or linked copy that already has the files to share: the Cloud version, or the approved one before the first publication. */
export const holdsVersion = (row: SyncRow, copy: SyncRow['copies'][number]) =>
  Boolean(copy.matchesCurrent || (row.cloud.state === 'none' && copy.matchesApproved));
/** Reassigning a release must never substitute an unpublished revision or settle a conflict. */
export function bulkProblem(row: SyncRow, rule: DistributionRule | undefined, device: string) {
  if (row.queued) return 'Review the queued publication in Machines first.';
  if (row.cloud.state !== 'none' || rule) {
    const problem = cloudProblem(row);
    if (problem) return problem;
  }
  const local = localProblem(row);
  if (local) return local;
  const variant = rule?.variants[device];
  if (variant && (variant.revision !== row.local?.revision || variant.base !== row.cloud.current?.revision))
    return 'Compare the customized and shared versions first.';
  if (!variant && row.local && row.cloud.current && row.local.revision !== row.cloud.current.revision)
    return 'Compare the local and shared revisions first.';
  // A link to another copy listed here holds what that copy holds, even with an old receipt of its own: only that copy is checked.
  if (row.copies.some(c => !(c.linked && c.via) && (c.state === 'drifted' || (c.linked || c.state === 'external') && !holdsVersion(row, c))) || row.missing.length)
    return 'Review the edited, unmanaged or missing copy here first.';
  return '';
}
export function stepFor(row: SyncRow, action: GuideStep['action'], detail: string, problem = ''): GuideStep {
  return { itemId: row.itemId, title: row.title, action, detail, problem, targetIds: [], revision: row.cloud.current?.revision ?? null };
}
/** An explicit choice of no places is also an override. Never fall back from a missing target to a default.
 * Kiln never writes through a link: a linked folder that already holds the version (the approved one, when
 * publishing) is left as it is, and counted in `linked`. */
/** The folders a skill syncs to here: its own choice when it has one (even none), otherwise the defaults. */
export const chosenTargets = (row: SyncRow, defaults: string[]) => row.placesChosen ? row.places.flatMap(p => p.targetId ? [p.targetId] : []) : defaults;
export function destinations(row: SyncRow, defaults: string[], outgoing = false) {
  const chosen = chosenTargets(row, defaults);
  const holds = (id: string) => row.copies.some(c => c.targetId === id && c.linked && ((outgoing ? c.matchesApproved : c.matchesCurrent)
    // A link to the copy in another chosen place gets the version when that copy does.
    || Boolean(c.via) && c.via !== id && chosen.includes(c.via!)));
  const targetIds = chosen.filter(id => !holds(id));
  return {
    targetIds, linked: chosen.length - targetIds.length,
    problem: row.placesChosen ? row.places.find(p => p.problem)?.reason ?? '' : '',
  };
}

export type Task = { request: TransferRequest; step: GuideStep };
/**
 * The machines behind a task: who published the version, and who assigned or unassigned the skill here. `null`: not known. A version
 * the person approved here is their own choice. One Kiln approved for its publisher stays the publisher's until it is in place.
 */
export function changedBy({ request }: Task, row: SyncRow, previous: SavedGuide['managed'][string] | undefined, assignedBy: string | null): (string | null)[] {
  if (request.action === 'remove') return [assignedBy];
  const theirs = row.local?.approved !== request.revision || (row.local?.approvedByAccount && previous?.revision !== request.revision);
  return [...(theirs ? [row.cloud.current?.by ?? null] : []), ...(previous?.active ? [] : [assignedBy])];
}
/** Returns a task even for a denied write so a pilot build, a changed folder or a local edit gets actionable review. */
export function proposedTask(row: SyncRow, rule: DistributionRule, device: string, local: SavedGuide,
  mappings: SavedGuide['mappings'], trusted: boolean): Task | null {
  const { itemId } = row;
  if (local.privateIds[itemId] || rule.variants[device] || (rule.pending && !row.cloud.current?.byThisMachine)) return null;
  const previous = local.managed[itemId], remove = !assigned(rule, device);
  if (remove && !previous?.active) return null;
  // Paused here (Sync on this machine is off): no update is waiting, and nothing needs a look.
  if (!remove && !row.included) return null;
  const revision = remove ? previous.revision : row.cloud.current?.revision;
  const places = destinations(row, local.settings.targetIds);
  const targetIds = remove ? previous.targetIds : places.targetIds;
  // Every chosen place is a linked folder that already holds this version: nothing to write here.
  if (!remove && !targetIds.length && places.linked && !places.problem && !localProblem(row)) return null;
  const copies = row.copies.filter(c => targetIds.includes(c.targetId));
  const newInstall = !previous?.active || targetIds.some(id => !copies.some(c => c.targetId === id));
  const update = Boolean(row.local && row.local.approved !== revision) || copies.some(c => !c.current && !c.matchesCurrent);
  if (!remove && !newInstall && !update && !localProblem(row) && !places.problem && previous?.revision === revision) return null;
  const detail = remove ? 'Remove managed copies here.' : newInstall ? 'Install the assigned skill here.' : 'Update to the approved Cloud version.';
  const action = remove ? 'remove' : 'receive';
  const step: GuideStep = { ...stepFor(row, action, detail), targetIds, revision: revision ?? null };
  // Changed since this machine last synced it. When the approved version here is the shared one, installing it replaces nothing.
  const changedHere = Boolean(row.local && row.local.approved !== previous?.revision && (remove || row.local.approved !== revision));
  if (changedHere && !remove && row.relation === 'local-newer' && !cloudProblem(row) && !localProblem(row)) step.review = 'publish';
  if (row.approveIn === 'review' && !remove) step.review = 'incoming';
  const problem = cloudProblem(row) || localProblem(row) || places.problem
    || (!row.included && 'This skill was excluded from Sync here.')
    || (changedHere && (remove ? 'Review local changes before syncing this skill.'
      : step.review ? 'Newer here than in Kiln Cloud. Publish it to update the shared version.'
      : row.relation === 'cloud-newer' ? 'Kiln Cloud has a newer version. Review it before it replaces the version here.'
      : 'Changed here and in Kiln Cloud. Compare the versions before syncing.'))
    || (!row.local && previous && 'This skill was removed from your library. Review before restoring it.')
    || (row.missing.some(c => targetIds.includes(c.targetId)) && 'A previously installed copy is missing. Review it here.')
    || (previous?.active && previous.targetIds.some(id => targetIds.includes(id) && !copies.some(c => c.targetId === id))
        && 'A managed copy was removed. Review before installing it again.')
    || (copies.some(c => c.linked || !c.receiptId || c.state === 'drifted' || c.state === 'external') && 'Review edited or unmanaged copies here.')
    || (targetIds.some(id => !mappings[id] || local.mappings[id] !== mappings[id]) && 'Choose the installation folders again. A location changed.')
    || (!trusted && 'This build requires local review. Review and confirm the changes here.')
    || settingsProblem(local.settings, remove, newInstall, update)
    || '';
  return { step: { ...step, problem }, request: { action, itemId, revision: revision ?? '', targetIds, automatic: true } };
}
function settingsProblem(settings: GuideSettings, remove: boolean, install: boolean, update: boolean) {
  if (remove) return settings.removals ? '' : 'Review the removal here. Automatic removals are off.';
  if (install && !settings.installs) return 'Review this installation here. Automatic installations are off.';
  if (update && !settings.updates) return 'Review the update here. Automatic updates are off.';
  return '';
}
