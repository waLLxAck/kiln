/**
 * Kiln Cloud remote requests (docs/KILN_CLOUD_REQUESTS.md): the pure parts, no I/O.
 *
 * - `requestFacts`: what a machine that accepts remote installs adds to the inventory it already shares (the person's consented
 *   sharing scope, encrypted under the library key): per shared skill, where the person wants it here, where Kiln installed it
 *   before and it was removed here, where the copy is Kiln's own, and the revision approved here. Only for skills whose names that
 *   scope shares, only for the locations it shares: nothing about a skill left out, not even its item ID.
 * - `planInstalls`: what the sender may propose to one target, per published skill and location, from that target's last shared
 *   inventory and facts, its grant, and this machine's verified release heads. Nothing about the target is guessed: a skill the
 *   target doesn't say it wants is skipped, a copy that isn't Kiln's own and unchanged is skipped, and so is anything an
 *   incomplete inventory might hide.
 */
import { releaseItemKey, releaseLibraryId } from '../protocol/releases';
import type { RequestAction, RequestLocation } from '../protocol/requests';
import { REQUEST_LOCATIONS } from '../protocol/requests';
import { sharedUnder, skillKey, type SharingScope } from '../fleet/cloud-compare';
import type { InventoryPayload, LocalInventory } from './schemas';
import type { ExpectedInstall, ReleaseRef } from './requests';
import type { VerifiedHead } from './releases';

// ---------------------------------------------------------------------------------------------------------------------------
// The target's facts

/** One skill as the receiving machine's own Cloud sync view knows it (packages/cloud/sync.ts rows). */
export type FactSource = { item: string; wanted: RequestLocation[]; removed: RequestLocation[]; owned: RequestLocation[]; revision: string | null };
export type RequestFacts = NonNullable<InventoryPayload['requests']>;

const only = (list: readonly RequestLocation[], allowed: readonly string[]) => [...new Set(list)].filter(l => allowed.includes(l)).sort();

/**
 * The facts to add to an inventory about to be shared, or undefined for none. `payload` is the inventory built from `local` under
 * `scope`; its library must have an identity (items are named by it), and only skills `scope` shares and locations it shares count.
 */
export function requestFacts(payload: InventoryPayload, local: Pick<LocalInventory, 'skills'>, scope: SharingScope, sources: FactSource[]): RequestFacts | undefined {
  if (!payload.library) return undefined;
  const names = new Map(local.skills.map(s => [s.item, s.name]));
  const wanted: RequestFacts['wanted'] = [];
  for (const source of sources) {
    const name = names.get(source.item);
    if (!name || !sharedUnder(scope, name)) continue;
    const entry = { item: source.item, wanted: only(source.wanted, payload.locations), removed: only(source.removed, payload.locations), owned: only(source.owned, payload.locations), revision: source.revision };
    if (entry.wanted.length || entry.removed.length || entry.owned.length) wanted.push(entry);
  }
  return { wanted: wanted.sort((a, b) => a.item.localeCompare(b.item)).slice(0, 5000) };
}

// ---------------------------------------------------------------------------------------------------------------------------
// The sender's plan

/** Why one skill can't be proposed at one location. The renderer words them; they never leave this machine. */
export type SkipReason =
  | 'offline' | 'no-grant' | 'not-allowed' | 'location-not-allowed' | 'item-not-allowed'
  | 'not-published' | 'withdrawn' | 'unverified'
  | 'no-inventory' | 'stale-inventory' | 'other-library' | 'no-facts' | 'location-not-shared' | 'not-shared'
  | 'not-wanted' | 'removed' | 'edited' | 'unmanaged' | 'name-taken' | 'blocked-here';

/** What the target's last inventory says is at one location. */
export type PriorView =
  | { state: 'absent' }
  | { state: 'installed' | 'outdated' | 'changed' | 'external'; digest: string | null; owned: boolean };

export type PlanCell = {
  /** `itemId:location`, what the person selects. */
  key: string; location: RequestLocation;
  prior: PriorView | null;
  /** The target says it wants this skill here (null: it says nothing about this skill). */
  wanted: boolean | null;
  status: 'eligible' | 'current' | 'skipped';
  reason: SkipReason | null;
  /** Install (`create`) or update (`replace`) when eligible. */
  operation: 'create' | 'replace' | null;
  offer: { release: ReleaseRef; expected: ExpectedInstall; inventory: number } | null;
};
export type PlanRow = {
  itemId: string; title: string; name: string;
  /** The account's current release, as this machine verified it. */
  release: { releaseId: string; revision: string; rendered: string; publishedAt: number } | null;
  published: 'current' | 'none' | 'withdrawn' | 'unverified';
  /** This machine approved a newer revision than the published one (publish it first to offer it). */
  newerHere: boolean;
  /** The target hasn't approved this revision: it reviews it there before anything can be installed. */
  review: boolean;
  cells: PlanCell[];
};
export type PlanInput = {
  accountId: string;
  /** This machine's library identity (catalog `library`). */
  library: string | null;
  skills: { itemId: string; title: string; name: string; deleted: boolean; approved: { revision: string } | null }[];
  /** Verified heads by item key. */
  heads: Map<string, VerifiedHead>;
  online: boolean;
  /** The target's grant to this machine, with its restrictions opened (null: none). */
  grant: { actions: readonly RequestAction[]; locations: ReadonlySet<RequestLocation> | null; item: (libraryId: string, itemKey: string) => boolean } | null;
  inventory: { generation: number; payload: InventoryPayload; stale: boolean } | null;
  /** This build can't send installs (remoteWriteTrust): every cell is skipped. */
  blocked: boolean;
};

export function planInstalls(input: PlanInput): PlanRow[] {
  const rows: PlanRow[] = [];
  const inv = input.inventory, payload = inv?.payload ?? null, facts = payload?.requests ?? null;
  for (const skill of input.skills) {
    if (skill.deleted || !input.library) continue;
    const libraryId = releaseLibraryId(input.accountId, input.library), itemKey = releaseItemKey(input.accountId, input.library, skill.itemId);
    const head = input.heads.get(itemKey) ?? null;
    const record = head?.current?.revision ?? null;
    const usable = Boolean(head?.current && record && !head.rollback && !head.conflict && head.explained && record.library === input.library && record.item === skill.itemId);
    const published: PlanRow['published'] = head?.withdrawn ? 'withdrawn' : usable ? 'current' : head?.current || head?.tip ? 'unverified' : 'none';
    const release: ReleaseRef | null = usable && head?.current && record
      ? { libraryId, itemKey, releaseId: head.current.releaseId, library: record.library, item: record.item, revision: record.revision, hashVersion: record.hashVersion, rendered: record.rendered }
      : null;
    const name = record?.name ?? skill.name;
    const mine = payload?.skills.filter(s => s.item === skill.itemId) ?? [];
    const fact = facts?.wanted.find(w => w.item === skill.itemId) ?? null;
    const review = Boolean(release && fact && fact.revision !== release.revision) || Boolean(release && !fact && mine.length && !mine.some(s => s.approved === release.rendered));
    const cells = REQUEST_LOCATIONS.map((location): PlanCell => {
      const key = `${skill.itemId}:${location}`;
      const copies = mine.flatMap(s => s.copies).filter(c => c.location === location), copy = copies[0] ?? null;
      const prior: PriorView | null = !payload ? null : copy ? { state: copy.state, digest: copy.digest, owned: Boolean(fact?.owned.includes(location)) } : { state: 'absent' };
      const wanted = fact ? fact.wanted.includes(location) : null;
      const skip = (reason: SkipReason): PlanCell => ({ key, location, prior, wanted, status: 'skipped', reason, operation: null, offer: null });
      if (input.blocked) return skip('blocked-here');
      if (published === 'none') return skip('not-published');
      if (published === 'withdrawn') return skip('withdrawn');
      if (!release) return skip('unverified');
      if (!input.grant) return skip('no-grant');
      if (!input.grant.actions.includes('skill.install')) return skip('not-allowed');
      if (input.grant.locations && !input.grant.locations.has(location)) return skip('location-not-allowed');
      if (!input.grant.item(libraryId, itemKey)) return skip('item-not-allowed');
      if (!inv || !payload) return skip('no-inventory');
      if (inv.stale) return skip('stale-inventory');
      if (payload.library !== input.library) return skip('other-library');
      if (!payload.locations.includes(location)) return skip('location-not-shared');
      if (!facts) return skip('no-facts');
      if (copies.length > 1) return skip('unmanaged');
      if (copy) {
        if (copy.state === 'changed') return skip('edited');
        if (copy.state === 'external') return skip('unmanaged');
        if (copy.digest !== null && copy.digest === release.rendered) return { key, location, prior, wanted, status: 'current', reason: null, operation: null, offer: null };
        if (!fact?.owned.includes(location) || copy.digest === null) return skip('unmanaged');
        if (!fact.wanted.includes(location)) return skip('not-wanted');
        const cell: PlanCell = { key, location, prior, wanted, status: 'eligible', reason: null, operation: 'replace', offer: { release, expected: { kind: 'owned', rendered: copy.digest }, inventory: inv.generation } };
        return input.online ? cell : { ...cell, status: 'skipped', reason: 'offline', offer: null, operation: null };
      }
      // Nothing of this skill there. Another shared skill under the same folder name takes the folder.
      if (payload.skills.some(s => s.item !== skill.itemId && skillKey(s.name) === skillKey(name) && s.copies.some(c => c.location === location))) return skip('name-taken');
      if (!fact) return skip(payload.complete ? 'not-wanted' : 'not-shared');
      if (fact.removed.includes(location)) return skip('removed');
      if (!fact.wanted.includes(location)) return skip('not-wanted');
      if (!input.online) return skip('offline');
      return { key, location, prior, wanted, status: 'eligible', reason: null, operation: 'create', offer: { release, expected: { kind: 'absent' }, inventory: inv.generation } };
    });
    rows.push({
      itemId: skill.itemId, title: skill.title, name, review, cells, published,
      release: release && head?.current ? { releaseId: release.releaseId, revision: release.revision, rendered: release.rendered, publishedAt: head.current.publishedAt } : null,
      newerHere: Boolean(release && skill.approved && skill.approved.revision !== release.revision),
    });
  }
  return rows.sort((a, b) => a.title.localeCompare(b.title) || a.itemId.localeCompare(b.itemId));
}

/** The same offer, field by field: a consent covers exactly what was previewed. */
export const sameOffer = (a: PlanCell['offer'], b: PlanCell['offer']) => Boolean(a && b)
  && a!.release.releaseId === b!.release.releaseId && a!.release.revision === b!.release.revision && a!.release.rendered === b!.release.rendered
  && a!.release.libraryId === b!.release.libraryId && a!.release.itemKey === b!.release.itemKey && a!.release.hashVersion === b!.release.hashVersion
  && a!.expected.kind === b!.expected.kind && (a!.expected.kind !== 'owned' || (b!.expected.kind === 'owned' && a!.expected.rendered === b!.expected.rendered))
  && a!.inventory === b!.inventory;
