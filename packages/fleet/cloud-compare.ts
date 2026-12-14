/**
 * Kiln Cloud's read-only comparison of personal skill locations across the person's devices (docs/KILN_CLOUD_PLAN.md, phase 1).
 * Pure functions without Node, shared by the main process (which builds what this machine shares and compares it with the
 * inventories it decrypted) and tests.
 *
 * Rows: a skill is the folder name agents see, so copies line up by folder name. Copies from the same library (clones of one
 * GitHub library share its identity and item IDs) are joined by item only, never by name: when one item has different folder
 * names on different machines (a rename not pulled everywhere yet), its names are one row, and each machine's folder name is
 * disclosed where it isn't the row's (`names`). Copies from independent libraries (or without an identity) are joined by
 * folder name only, and the row says so (`joinedBy: 'name'`). Two different items of one library under one folder name are a
 * collision, on one machine or across machines: each item gets its own row, a machine holding the other one in a location
 * shows `other` there, and copies that can't be told apart (another library's, or without an identity) get rows of their own
 * instead of being guessed into one of them.
 *
 * States depend only on what the machines share, never on which machine looks, so every machine shows the same result. The
 * reference is the approved revision when every machine's library approves the same one; when they approve different ones, or
 * none and the copies differ, there is no reference and the row discloses it (`versions`). Per copy, in each location:
 *
 * - matching: its files are the reference's (or, without one, every copy is identical);
 * - outdated: Kiln wrote it and nobody changed it since, but its own machine's library approves a newer revision;
 * - differs: current on its own machine, but not what the others have (different approved versions, or no approval);
 * - edited: changed since Kiln wrote it, or a folder Kiln didn't write that differs from the reference;
 * - missing: absent from a location that machine shares, while it or another machine has it in that location;
 * - other: a different item of the same library (or a copy that can't be told apart from one) uses this folder name there.
 *
 * A machine that shares nothing, or none of the locations where a skill is, or whose inventory can't be read, is `notShared` /
 * `unreadable`; one that left some skills out of what it shares is `unknown` for skills it doesn't list (never "missing": the
 * names of left-out skills are never sent); this machine's own left-out skills are `excluded`. None of these, nor a stale
 * input, ever counts as matching.
 */
import type { InventoryPayload, LocalInventory } from '../cloud/schemas';

export type SkillLocation = InventoryPayload['locations'][number];
export type CopyState = 'matching' | 'outdated' | 'differs' | 'edited' | 'missing' | 'other';
export type CloudCellState = CopyState | 'unknown' | 'notShared' | 'unreadable' | 'excluded';
export type CloudCell = {
  state: CloudCellState;
  /** Per shared location where this skill is compared: the state of the copy there, or `missing`. */
  locations: Partial<Record<SkillLocation, CopyState>>;
  copies: InventoryPayload['skills'][number]['copies'];
  /**
   * One per entry of `copies`, in the same order: the digest of the files of the revision that copy's library approves on that
   * machine (null: it approves none), as the machine shared it. Set only when that machine has copies in this row; for display,
   * never part of the states.
   */
  approved?: (string | null)[];
  /** The folder names this item has on that machine, set only when they aren't the row's name (a rename not pulled there yet). */
  names?: string[];
  /** The input is older than it should be (a report not refreshed for a long time, or this machine's own not read yet). */
  stale?: true;
};
export type CloudRow = {
  key: string; name: string; title: string;
  /** In this machine's library; false for account-only rows. */
  inLibrary: boolean;
  /** identity: the same library item on every machine; name: matched by folder name across independent libraries. */
  joinedBy: 'identity' | 'name';
  /** Another item of the same library uses this folder name on some machine. */
  collision: boolean;
  /** same: every library approves one revision; differ: libraries approve different ones; none: no approval anywhere. */
  versions: 'same' | 'differ' | 'none';
  cells: Record<string, CloudCell>;
  drift: boolean;
};
export type RowStatus = 'same' | 'drift' | 'incomplete';
export type CloudComparison = { rows: CloudRow[]; totals: { rows: number; matching: number; drift: number; incomplete: number; accountOnly: number } };
/** A name selection for a single list, never persisted as consent. */
export type SharingScope = { locations: SkillLocation[]; skills: string[]; excluded: string[]; later: boolean };
export type SharingRef = { library: string | null };
/** The exact local items authorized for this read, including any newly installed items allowed by the saved choice. */
export type ItemScope = { locations: SkillLocation[]; items: ReadonlySet<string> };
type LocalSkill = Pick<LocalInventory['copies'][number], 'item' | 'name'>;

export const skillKey = (name: string) => name.normalize('NFC').toLowerCase();
/** The same item may have copies in several locations. Only different item IDs make a folder name ambiguous. */
export function itemsByName(skills: LocalSkill[]) {
  const byName = new Map<string, Set<string>>();
  for (const skill of skills) {
    const key = skillKey(skill.name);
    byName.set(key, (byName.get(key) ?? new Set()).add(skill.item));
  }
  return byName;
}
/** An item scope can never be satisfied by a name, even when the library has no identity on the wire. */
export function sharedUnder(scope: ItemScope | SharingScope, skill: LocalSkill | string) {
  if ('items' in scope) return typeof skill !== 'string' && scope.items.has(skill.item);
  if (typeof skill !== 'string') return false;
  const key = skillKey(skill);
  if (scope.excluded.some(e => skillKey(e) === key)) return false;
  return scope.skills.some(s => skillKey(s) === key) || scope.later;
}

/** Compatibility for a one-off name selection. A name shared by several items cannot select any of them. */
function namedItems(copies: LocalInventory['copies'], locations: SkillLocation[], scope: SharingScope): ItemScope {
  const byName = itemsByName(copies.filter(c => locations.includes(c.location)));
  const include = new Set(scope.skills.map(skillKey)), omit = new Set(scope.excluded.map(skillKey));
  const items = new Set<string>(), excluded = new Set<string>();
  for (const [name, ids] of byName) {
    if (omit.has(name)) for (const id of ids) excluded.add(id);
    else if (include.has(name) ? ids.size === 1 : scope.later) for (const id of ids) items.add(id);
  }
  for (const id of excluded) items.delete(id);
  return { locations, items };
}

/**
 * What a device shares: its copies in the chosen personal locations, of the chosen skills only. `complete` says whether that is
 * everything in those locations. The library list (skills not installed anywhere) and anything left out are never part of it.
 * One entry per item and folder name: two items under one folder name (in different locations) each keep their own copies and
 * approval, with or without an identity to send their item IDs with.
 */
export function buildInventory(local: Pick<LocalInventory, 'library' | 'locations' | 'copies'>, scope: ItemScope | SharingScope, reportedAt: number, withRevisions = false): InventoryPayload {
  const locations = local.locations.filter(l => scope.locations.includes(l));
  const allowed = 'items' in scope ? scope : namedItems(local.copies, locations, scope);
  const skills = new Map<string, InventoryPayload['skills'][number]>();
  let complete = true;
  for (const copy of local.copies) {
    if (!locations.includes(copy.location)) continue;
    if (!sharedUnder(allowed, copy)) { complete = false; continue; }
    const key = `${copy.item}\n${skillKey(copy.name)}`, skill = skills.get(key) ?? { item: local.library ? copy.item : null, name: copy.name, title: copy.title, approved: copy.approved, copies: [] };
    if (!skill.copies.some(c => c.location === copy.location)) skill.copies.push({ location: copy.location, state: copy.state, digest: copy.digest,
      ...(withRevisions && copy.revision && (copy.state === 'installed' || copy.state === 'outdated') ? { revision: copy.revision } : {}) });
    skills.set(key, skill);
  }
  const sorted = [...skills.values()].map(s => ({ ...s, copies: s.copies.sort((a, b) => a.location.localeCompare(b.location)) }));
  return {
    schemaVersion: 2, reportedAt, library: local.library, locations, complete,
    skills: sorted.sort((a, b) => a.name.localeCompare(b.name) || (a.item ?? '').localeCompare(b.item ?? '') || a.copies[0].location.localeCompare(b.copies[0].location)),
  };
}

const rank: Record<CopyState, number> = { matching: 0, missing: 1, outdated: 2, differs: 2, other: 3, edited: 3 };
const worst = (states: CopyState[]): CopyState => states.reduce<CopyState>((a, b) => (rank[b] > rank[a] ? b : a), 'matching');
const comparable = (state: CloudCellState): state is CopyState => state in rank;

export type CloudColumn = {
  id: string;
  inventory: InventoryPayload | null;
  /** The inventory exists but couldn't be decrypted or read. */
  unreadable?: boolean;
  /**
   * This machine only: skills in its shared locations the person left out (shown as `excluded` where another machine shares
   * them). A column that has this list knows everything it holds, so a skill it doesn't list is missing there, never unknown.
   * Left-out skills take no part in the other machines' states, which therefore match what those machines show themselves.
   */
  excluded?: (LocalSkill | string)[];
  stale?: boolean;
};
type Entry = { column: number; skill: InventoryPayload['skills'][number]; identity: string | null; key: string };
type Library = Pick<LocalInventory, 'library' | 'skills'>;

/** Rows for every skill any column lists, with each column's cell. `library` is this machine's own library list. */
export function compareInventories(columns: CloudColumn[], library: Library): CloudComparison {
  const entries: Entry[] = [];
  columns.forEach((column, index) => {
    const lib = column.inventory?.library ?? null;
    for (const skill of column.inventory?.skills ?? []) entries.push({ column: index, skill, identity: lib && skill.item ? `${lib}/${skill.item}` : null, key: skillKey(skill.name) });
  });
  // Folder names belong together when one item uses several of them across machines: the item is the same skill whatever its
  // folder is called. Each group of names is then one row, or one per item when it holds a collision.
  const parent = new Map<string, string>();
  const find = (key: string): string => { const up = parent.get(key); if (up === undefined || up === key) return key; const top = find(up); parent.set(key, top); return top; };
  const firstName = new Map<string, string>();
  for (const e of entries) {
    if (!e.identity) continue;
    const first = firstName.get(e.identity); if (first === undefined) { firstName.set(e.identity, e.key); continue; }
    const a = find(first), b = find(e.key); if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
  }
  const components = new Map<string, Entry[]>();
  for (const e of entries) { const top = find(e.key), list = components.get(top); if (list) list.push(e); else components.set(top, [e]); }
  // Skills this machine left out and no other machine shares get no row: they take no part in the comparison at all.
  const rows: CloudRow[] = [];
  for (const component of components.values()) {
    // One library with two items under these names: a collision, and each identity is its own row. Copies without an identity
    // could be either item, so they share a row of their own rather than being guessed into one.
    const perLibrary = new Map<string, Set<string>>();
    for (const e of component) if (e.identity) { const lib = e.identity.slice(0, e.identity.indexOf('/')); perLibrary.set(lib, (perLibrary.get(lib) ?? new Set()).add(e.identity)); }
    const collision = [...perLibrary.values()].some(set => set.size > 1);
    const groups = collision
      ? [...new Set(component.map(e => e.identity ?? ''))].map(identity => ({ id: identity, entries: component.filter(e => (e.identity ?? '') === identity) }))
      : [{ id: '', entries: component }];
    for (const group of groups) rows.push(row(columns, library, group.id, group.entries, component, collision));
  }
  rows.sort((a, b) => a.title.localeCompare(b.title) || a.key.localeCompare(b.key));
  const status = rows.map(r => rowStatus(r, columns.map(c => c.id)));
  return { rows, totals: { rows: rows.length, matching: status.filter(s => s === 'same').length, drift: status.filter(s => s === 'drift').length, incomplete: status.filter(s => s === 'incomplete').length, accountOnly: rows.filter(r => !r.inLibrary).length } };
}

function copyState(copy: InventoryPayload['skills'][number]['copies'][number], approved: string | null, reference: string | null, identical: boolean): CopyState {
  if (copy.state === 'changed') return 'edited';
  if (reference !== null && copy.digest === reference) return 'matching';
  if (copy.state === 'outdated') return 'outdated';
  if (reference !== null) return copy.state === 'external' ? 'edited' : 'differs';
  if (identical) return 'matching';
  return copy.state === 'external' && approved !== null && copy.digest !== approved ? 'edited' : 'differs';
}

/**
 * This library's skill a row shows, if any. Copies from this library are its items, matched by ID only: another item under the
 * same folder name is a different skill. Copies from independent libraries (or without an identity) are matched by folder name,
 * as the row discloses; in a collision, another library's item has its own row and isn't matched, and none of this library's
 * items that have a row of their own is claimed again for the row of copies that can't be told apart.
 */
function ownSkill(library: Library, entries: Entry[], component: Entry[], collision: boolean, groupId: string, keys: string[]) {
  const prefix = library.library ? `${library.library}/` : null;
  const items = (list: Entry[]) => new Set(prefix ? list.flatMap(e => (e.identity?.startsWith(prefix) ? [e.identity.slice(prefix.length)] : [])) : []);
  const mine = items(entries);
  if (mine.size) return library.skills.find(s => mine.has(s.item));
  if (collision && groupId) return undefined;
  const claimed = items(component);
  for (const key of keys) {
    const found = library.skills.filter(s => !claimed.has(s.item) && skillKey(s.name) === key);
    if (found.length === 1) return found[0];
  }
  return undefined;
}

function row(columns: CloudColumn[], library: Library, groupId: string, entries: Entry[], component: Entry[], collision: boolean): CloudRow {
  // The folder names this row's copies use, most used first; the row goes by the one this library uses, when it is among them.
  const spelled = new Map<string, { name: string; count: number }>();
  for (const e of entries) { const s = spelled.get(e.key); if (s) s.count++; else spelled.set(e.key, { name: e.skill.name, count: 1 }); }
  const names = [...spelled].sort(([, a], [, b]) => b.count - a.count || a.name.localeCompare(b.name));
  const own = ownSkill(library, entries, component, collision, groupId, names.map(([key]) => key));
  const [key, { name }] = names.find(([k]) => own && k === skillKey(own.name)) ?? names[0];
  const keys = new Set(spelled.keys()), members = new Set(entries);
  const identities = new Set(entries.map(e => e.identity));
  const joinedBy: CloudRow['joinedBy'] = identities.size === 1 && !identities.has(null) ? 'identity' : 'name';
  const approvals = new Set(entries.map(e => e.skill.approved).filter((a): a is string => a !== null));
  const digests = new Set(entries.flatMap(e => e.skill.copies.map(c => c.digest)));
  const versions: CloudRow['versions'] = approvals.size === 1 ? 'same' : approvals.size > 1 ? 'differ' : 'none';
  const reference = approvals.size === 1 ? [...approvals][0] : approvals.size === 0 && digests.size === 1 && !digests.has(null) ? [...digests][0] : null;
  const identical = digests.size === 1 && !digests.has(null);
  // Locations where some machine has this skill: a machine sharing one of them without a copy there is missing it there.
  const present = new Set(entries.flatMap(e => e.skill.copies.map(c => c.location)));

  const cells: Record<string, CloudCell> = {};
  columns.forEach((column, index) => {
    const stale = column.stale ? { stale: true as const } : {};
    const empty = (state: CloudCellState): CloudCell => ({ state, locations: {}, copies: [], ...stale });
    if (column.unreadable) { cells[column.id] = empty('unreadable'); return; }
    const inventory = column.inventory;
    if (!inventory || !inventory.locations.length) { cells[column.id] = empty('notShared'); return; }
    const here = entries.filter(e => e.column === index);
    // Only this machine supplies exclusions. Match its library by item (including renames), and fall back to a
    // name only when there is no shared identity. A left-out namesake must never hide a copy we actually share.
    if (!here.length && column.excluded?.length) {
      const prefix = inventory.library && `${inventory.library}/`;
      const sameLibrary = prefix && entries.some(e => e.identity?.startsWith(prefix));
      const excluded = column.excluded.some(e => typeof e === 'string' ? keys.has(skillKey(e))
        : sameLibrary ? identities.has(`${prefix}${e.item}`) : keys.has(skillKey(e.name)));
      if (excluded) { cells[column.id] = empty('excluded'); return; }
    }
    // In a collision: another item (or a copy that can't be told apart) uses one of these folder names on this machine, in a
    // location where this one is on some machine.
    const others = component.filter(e => e.column === index && !members.has(e) && keys.has(e.key)).flatMap(e => e.skill.copies.filter(c => present.has(c.location)));
    if (!here.length && !others.length) {
      // It shares none of the locations where this skill is, so it can't be missing from any of them.
      if (!inventory.locations.some(l => present.has(l))) { cells[column.id] = empty('notShared'); return; }
      if (!inventory.complete && !column.excluded) { cells[column.id] = empty('unknown'); return; }
    }
    const locations: CloudCell['locations'] = {};
    for (const e of here) for (const copy of e.skill.copies) {
      const state = copyState(copy, e.skill.approved, reference, identical), was = locations[copy.location];
      locations[copy.location] = was && rank[was] >= rank[state] ? was : state;
    }
    for (const copy of others) locations[copy.location] ??= 'other';
    // A machine that left skills out and doesn't list this one may have it elsewhere: never "missing" there.
    if (here.length || inventory.complete || column.excluded) for (const l of inventory.locations) if (present.has(l) && !locations[l]) locations[l] = 'missing';
    const folderNames = [...new Set(here.map(e => e.skill.name))].sort();
    const renamed = folderNames.some(n => skillKey(n) !== key) ? { names: folderNames } : {};
    const approved = here.length ? { approved: here.flatMap(e => e.skill.copies.map(() => e.skill.approved)) } : {};
    cells[column.id] = { state: worst(Object.values(locations)), locations, copies: here.flatMap(e => e.skill.copies), ...approved, ...renamed, ...stale };
  });
  // An anonymous local report may match several catalog items by name. It still has the selected copy's
  // actual display title and belongs here, even though the wire format cannot identify which catalog row it is.
  const localCopy = entries.find(e => !e.identity && columns[e.column].excluded !== undefined);
  const inLibrary = Boolean(own || (localCopy && library.skills.some(s => skillKey(s.name) === localCopy.key)));
  const title = localCopy?.skill.title || own?.title || [...entries.filter(e => e.key === key), ...entries].map(e => e.skill.title).find(Boolean) || name;
  const drift = Object.values(cells).some(c => comparable(c.state) && rank[c.state] > 0);
  return { key: collision ? `${key}#${groupId || 'name'}` : key, name, title, inLibrary, joinedBy, collision, versions, cells, drift };
}

/**
 * A row's status across some columns: drift when any of them differs; same only when at least two of them have it, every one
 * that shares could be compared (readable, not stale, nothing left out or unknown) and nothing differs; otherwise incomplete.
 * Machines that share nothing are left out of the question rather than making every row incomplete. The Machines view and the
 * totals use the same rule, so "matching" is never claimed on missing or stale inputs.
 */
export function rowStatus(row: CloudRow, columnIds: string[]): RowStatus {
  const cells = columnIds.map(id => row.cells[id]).filter(c => c && c.state !== 'notShared');
  if (cells.some(c => comparable(c.state) && rank[c.state] > 0)) return 'drift';
  const compared = cells.filter(c => c.state === 'matching' && !c.stale);
  return compared.length >= 2 && compared.length === cells.length ? 'same' : 'incomplete';
}
