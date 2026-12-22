import { privateAttachment, shareableAuthoring, shareableTrial } from './privacy';
import { migrateProvenance, unmigratedArchives } from './provenance';
import { MAX_ATTACHMENT_BYTES } from '../protocol/limits';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { youtubeAuthSchema, analysisSchema, scoreSchema, approvalSchema, authoringSchema, distinctSchema, hashSchema, idSchema, itemSchema, observationSchema, revisionSchema, statusSchema, standardTargetSchema, targetSchema, trialSchema, type Activity, type Analysis, type Authoring, type DuplicateGroup, type Installs, type Item, type ItemDetail, type Observation, type ProviderId, type RepositoryState, type Revision, type Score, type ScoreSummary, type Settings, type SkillListing, type Snapshot, type Usage } from '../protocol/schema';
import { atomicWrite, bundleFiles, digest, noLinks, now, readJson, safeRelative, withLock, writeJson } from '../storage/files';
import { RecordFolder } from '../storage/records';
import { SearchIndex } from '../storage/search';
import { gitStatus, gitStatusSync, isDedicated, isDedicatedAsync, type GitState } from '../git/service';
import { invariant, WorkbenchError } from './errors';
import { closeMatches } from './fuzzy';
import { checkedBundle, resolveVariables, revisionHash, skillName, validateContent } from './content';
import { keepLibraryLf, sameBytes, sameText } from './line-endings';
import { readFiles, writeWorkingFiles } from '../storage/bundles';
import { collectionPath, collectionTree, isWithin, leafOf, parentOf, placeCollection, relocate } from './collections';
import { defaultTags, distinctKeys, duplicateGroups, signature, type Signature } from './duplicates';
import { flagOnlyChange, listingChars, readInvocation } from './invocation';
import { entryTypes } from '../agent/distill';
import { checkDestination, resolveDestinations } from './skill-destinations';

const themeSetting = z.enum(['light', 'dark', 'system']);
const localExclusions = z.array(z.string()).catch([]).default([]);
const knownExclusions = (off: readonly string[]) => entryTypes.filter(type => off.includes(type));
function activeExclusions(off: readonly string[]) {
  const known = knownExclusions(off);
  return known.length < entryTypes.length ? known : [];
}
function mergeExclusions(previous: unknown, off: readonly string[]) {
  const stored = localExclusions.parse(previous);
  return [...knownExclusions(off), ...stored.filter(type => !(entryTypes as readonly string[]).includes(type))];
}
const settingsSchema = z.object({
  ...youtubeAuthSchema.shape,
  shortcut: z.string().min(1).default('CommandOrControl+Shift+Space'), launchAtLogin: z.boolean().default(false),
  theme: themeSetting.default('dark'), agentProvider: z.enum(['codex', 'claude']).default('codex'),
  codexModel: z.string().max(80).default('gpt-6.1-sol'), codexEffort: z.string().max(20).default('xhigh'),
  commitModel: z.string().max(80).default('gpt-6-luna'), commitEffort: z.string().max(20).default('low'),
  updateSource: z.string().max(1000).default(''), distillOff: localExclusions,
  compareEdits: z.boolean().default(false),
});
const savedSettingsSchema = settingsSchema.extend({
  shortcut: z.string().min(1).max(100),
  distillOff: z.array(z.enum(entryTypes)).refine(off => new Set(off).size < entryTypes.length, 'Keep at least one entry type for distillation.'),
});

/**
 * Cheap identity of an item's working files: the current revision plus size, mtime and ctime (which a tool that restores an mtime
 * still changes) of its revision file, content.md and everything under files/. Stats only, no reads. `newest` is the latest of those times: a match recorded moments after it could
 * miss a later edit that kept the size and landed in the same timestamp tick, so such a match is checked again by reading.
 */
function workingFingerprint(dir: string, revision: string) {
  const parts: string[] = [revision]; let newest = 0;
  const stat = (file: string) => { try { const s = fs.statSync(file); newest = Math.max(newest, s.mtimeMs, s.ctimeMs); return `${s.size}:${Math.round(s.mtimeMs)}:${Math.round(s.ctimeMs)}`; } catch { return 'missing'; } };
  parts.push(stat(path.join(dir, 'content.md')));
  // The revision file too: one changed on disk is verified again rather than trusted from an earlier look.
  parts.push(stat(path.join(dir, 'revisions', `${revision}.json`)));
  const walk = (folder: string, prefix: string) => {
    let entries: fs.Dirent[]; try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { parts.push(`${prefix}:missing`); return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full, `${prefix}${entry.name}/`); else parts.push(`${prefix}${entry.name}=${stat(full)}`);
    }
  };
  walk(path.join(dir, 'files'), '');
  return { value: parts.join('|'), newest };
}
/** How long after a file's last change a size-and-time match still needs reading to be sure (coarse file system clocks). */
const SETTLE_MS = 2000;
/** A snapshot reconciles external edits for at most this long; the rest wait for the next call, so other requests get a turn. */
const RECONCILE_BUDGET_MS = 1000;
/** Bytes of recently read revisions kept parsed (by file size). Revisions with large attachments are read again when needed. */
const REVISION_CACHE_BYTES = 32_000_000;
/** Bump when what `cleanPrivateContent` treats as private changes, so every revision is looked at again. */
const PRIVACY_CHECK = 2;
/**
 * What this machine knows about the library without reading it (library-cache.json in the private folder): parsed item.json by
 * size and time, working-file fingerprints that matched their revision, and the per-revision summaries that duplicates and
 * invocation need. Revisions never change under their hash, so those summaries stay valid; bump `schemaVersion` when one of them
 * is computed differently.
 */
const machineCacheSchema = z.object({
  schemaVersion: z.literal(1),
  items: z.record(z.string(), z.object({ key: z.string(), item: itemSchema })),
  fingerprints: z.record(z.string(), z.string()),
  signatures: z.record(z.string(), z.object({ text: z.string(), files: z.string(), names: z.array(z.string()), sketch: z.array(z.number()), length: z.number() })),
  invocations: z.record(z.string(), z.object({ claude: z.boolean(), codex: z.boolean(), chars: z.number() })),
});
/** What a local library's folder may hold: the Kiln layout, and the files an operating system leaves in any folder. */
const LOCAL_LIBRARY_ENTRIES = new Set(['kiln.json', 'KILN.md', 'README.md', 'LICENSE', 'LICENSE.md', 'LICENSE.txt', '.gitignore', '.gitattributes', 'workbench', '.kiln', '.github', '.DS_Store', 'Thumbs.db', 'desktop.ini']);
const samePath = (a: string, b: string) => process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
/**
 * Why a folder can't be a library used without GitHub (Setup's "Start with a local library"), or '' when it can. Only a folder of
 * Kiln's own qualifies. Kiln works in a Git repository only as a library connected to GitHub, and never takes over someone else's
 * repository; a skills repository that adopted the Kiln layout in place is a source to import from; a folder of other files isn't
 * Kiln's to fill. `git` is the folder's Git state (a folder inside a repository is attached too); `dedicated` as `isDedicated`.
 */
export function localLibraryProblem(root: string, git: Pick<GitState, 'attached'>, dedicated: boolean) {
  if (git.attached || inGitFolder(root)) return `${root} is in a Git repository. Kiln uses a Git repository only as a library connected to GitHub, so a local library needs a folder of its own.`;
  if (!fs.existsSync(root)) return '';
  if (!fs.statSync(root).isDirectory()) return `${root} is a file, not a folder.`;
  if (fs.existsSync(path.join(root, 'kiln.json')) && !dedicated) return `${root} is a skills repository, not a Kiln library. Import its skills into a library of its own instead.`;
  const other = fs.readdirSync(root).filter(name => !LOCAL_LIBRARY_ENTRIES.has(name));
  if (other.length) return `${root} holds other files (${other.slice(0, 3).join(', ')}${other.length > 3 ? ', …' : ''}). A local library needs a folder of its own.`;
  return '';
}
/** A `.git` in the folder or above it, for when Git is missing or can't read the repository (another owner, say): still not Kiln's. */
function inGitFolder(root: string) {
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    if (path.dirname(dir) === dir) return false;
  }
}
/**
 * The folder for a local library in a new place, `<parent>/<name>`: created empty, or a local library made there before. Refused
 * inside a Git repository or over other files (`localLibraryProblem`), before anything is created. The desktop then attaches it
 * and calls `useLocally` on it.
 */
export function prepareLocalLibrary(input: unknown) {
  const data = z.object({ parent: z.string().min(1).max(1000), name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/, 'Use letters, numbers, dots, dashes and underscores for the folder name.') }).parse(input);
  invariant(path.isAbsolute(data.parent), 'INVALID_PATH', 'Choose a parent folder.');
  const root = path.join(data.parent, data.name); noLinks(root);
  // Git answers for the nearest folder that exists: a new folder inside a repository would belong to it.
  let probe = root; while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  invariant(fs.statSync(probe).isDirectory(), 'INVALID_PATH', `${probe} is a file, not a folder.`);
  const problem = localLibraryProblem(root, gitStatusSync(probe), isDedicated(root));
  invariant(!problem, 'LOCAL_LIBRARY_UNAVAILABLE', problem);
  fs.mkdirSync(root, { recursive: true });
  return { root };
}
/** Library list order: favourites, then the saved order, then the most recently changed. */
const itemOrder =(a: Item, b: Item) => Number(b.favourite) - Number(a.favourite) || a.order - b.order || b.updatedAt.localeCompare(a.updatedAt);
/** Authored values equal field by field, so their revision identities are equal without hashing. False only means "hash to be sure". */
function sameAuthoring(a: Authoring, b: Authoring) {
  const names = Object.keys(a.files), tags = [...a.tags].sort(), other = [...b.tags].sort();
  return a.title === b.title && a.kind === b.kind && a.source === b.source && a.licence === b.licence && a.content === b.content
    && tags.length === other.length && tags.every((tag, i) => tag === other[i])
    && names.length === Object.keys(b.files).length && names.every(name => Object.hasOwn(b.files, name) && b.files[name] === a.files[name])
    && (a.kind !== 'agent' || (a.agent?.provider === b.agent?.provider && a.agent?.filename === b.agent?.filename));
}
const revisionKey = (stat: fs.Stats) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
/** A revision handed out from the cache: its own top-level object and tags, sharing the frozen, already checked bundle. */
const copyRevision = (value: Revision): Revision => ({ ...value, tags: [...value.tags], ...(value.agent ? { agent: { ...value.agent } } : {}) });
/** Summary a revision carries until a generated description replaces it. */
export const PENDING_SUMMARY = 'Edited';
/** Managed trials store `mode: 'codex'` for every provider (the schema predates Claude Code runs), so activity names the provider the trial records instead. */
const agentLabel = (provider: 'codex' | 'claude' | 'manual') => provider === 'claude' ? 'Claude Code' : provider === 'codex' ? 'Codex' : 'Agent';
export class Workbench {
  readonly canonical: string;
  readonly local: string;
  readonly index: SearchIndex;
  /** Kiln changed items itself, so the listing must be taken again. */
  private dirty = true;
  /** Whether the next read needs a refresh pass: Kiln's own changes, or folders the watcher reported. */
  private get stale() { return this.dirty || this.changedItems === null || this.changedItems.size > 0; }
  /** Items a time-limited pass left for later. Only a new request takes them up, not the later steps of the one that left them. */
  private deferred = new Set<string>();
  private gitCache?: { at: number; value: GitState; dedicated: boolean };
  /** A background re-read of the Git state, while one runs; `gitGeneration` drops results that an invalidation overtook. */
  private gitRefresh?: Promise<void>;
  private gitGeneration = 0;
  private watcher?: fs.FSWatcher;
  private indexedItems: Item[] = [];
  private indexedAllItems: Item[] = [];
  /** Duplicate-detection summary of each live item's current revision (see duplicates.ts). */
  private indexedSignatures = new Map<string, Signature>();
  /** Bumped by every refresh, so cached duplicate groups know when the items changed. */
  private generation = 0;
  private duplicateCache?: { key: string; groups: DuplicateGroup[] };
  /**
   * Per item: size and mtime of its working files when they last matched its revision. Unchanged files mean nothing to re-read.
   * `settled` is false for a match recorded moments after the files changed, which the next look checks by reading.
   */
  private fingerprints = new Map<string, { value: string; settled: boolean }>();
  /** Whether fingerprints, items or revision summaries changed since library-cache.json was written. */
  private cacheChanged = false;
  private cacheRestored = false;
  private persistTimer?: ReturnType<typeof setTimeout>;
  /** Items whose folders the watcher saw change since the last reconciliation; null means every item (first run, or an event without a path). */
  private changedItems: Set<string> | null = null;
  /** Duplicate-detection summary per revision hash; revisions never change, so each is read for this once. */
  private signatures = new Map<string, Signature>();
  /** Model-invocation switches per skill revision hash (invocation.ts), read once per revision like the signatures. */
  private invocations = new Map<string, SkillListing>();
  /** Usage counts from the observations folder, recomputed when that folder's records change. */
  private usageCache?: { version: number; value: Usage };
  /** Parsed record folders (records.ts): canonical ones by folder name, which is what the watcher reports, machine-private ones as `local:<name>`. */
  private folders = new Map<string, RecordFolder<unknown>>();
  /** Per record folder: its records grouped by item, as of a folder version. */
  private grouped = new WeakMap<RecordFolder<unknown>, { version: number; byItem: Map<string, unknown[]> }>();
  /** Revision files known to match their hash, by path: size and mtime when verified. Verifying decodes and hashes every attachment. */
  private verified = new Map<string, string>();
  /** Recently read revisions by path, least recently used first, up to REVISION_CACHE_BYTES of file size. */
  private parsedRevisions = new Map<string, { key: string; bytes: number; value: Revision }>();
  private parsedBytes = 0;
  warnings: string[] = [];
  constructor(readonly root: string, localRoot = path.join(os.homedir(), '.kiln')) {
    invariant(path.isAbsolute(root), 'INVALID_PATH', 'Library root must be absolute.');
    noLinks(root); noLinks(localRoot);
    const formatFile = path.join(root, 'kiln.json');
    if (fs.existsSync(formatFile)) z.object({ format: z.literal('kiln-library'), schemaVersion: z.literal(1), library: z.literal('workbench') }).parse(readJson(formatFile));
    this.canonical = path.join(root, 'workbench');
    this.local = path.join(localRoot, digest(path.resolve(root)).slice(0, 24));
    for (const dir of ['items', 'approvals', 'experiments', 'activity', 'analyses', 'scores']) fs.mkdirSync(path.join(this.canonical, dir), { recursive: true });
    for (const dir of ['runs', 'plans', 'receipts', 'targets', 'observations', 'journals', 'keys']) fs.mkdirSync(path.join(this.local, dir), { recursive: true });
    const marker = path.join(this.canonical, 'workbench.json');
    if (!fs.existsSync(marker)) writeJson(marker, { schemaVersion: 1, application: 'Kiln', assetsLimitBytes: 10_485_760 });
    const ignore = path.join(this.canonical, '.gitignore');
    if (!fs.existsSync(ignore)) atomicWrite(ignore, '.mutation.lock\n.git-index-*\n*.tmp\n.transactions/\n');
    else if (!fs.readFileSync(ignore, 'utf8').includes('.transactions/')) atomicWrite(ignore, fs.readFileSync(ignore, 'utf8') + '\n.transactions/\n');
    keepLibraryLf(root);
    const config = readJson(marker) as { schemaVersion: number };
    invariant(config.schemaVersion === 1, 'SCHEMA_UNSUPPORTED', 'This library was created by a newer version of Kiln.');
    this.index = new SearchIndex(path.join(this.local, 'search.sqlite'));
    this.refresh();
    // One-time tidy-ups retry on the next start; a library they cannot finish (held by another process, a damaged file) still opens.
    // The full refresh just listed every item. A repair marks that listing dirty before the next step.
    for (const tidy of [this.cleanPrivateContent, this.fileEntriesByKind, this.fileSources]) {
      try { tidy.call(this, this.stale || this.warnings.length ? this.listItems(true) : this.indexedAllItems); } catch (error) { this.warnings.push(`A start-up tidy-up was skipped and runs next time: ${error instanceof Error ? error.message : error}`); }
    }
    this.watch();
  }
  /** Where the desktop worker logs what the library cannot report through a call (the folder watcher failing). */
  diagnostics?: (event: string, fields?: Record<string, unknown>) => void;
  /** Optional desktop poll handling between items of a synchronous scan. */
  onScanProgress?: () => void;
  private closed = false;
  private watchFailures = 0;
  private watch() {
    try {
      this.watcher = fs.watch(this.canonical, { recursive: true }, (event, filename) => {
        this.noticed(filename?.toString().replaceAll('\\', '/') ?? '', event);
      });
      this.watchFailures = 0;
      // Windows reports EPERM when the watched folder goes away; without a listener that would end the worker.
      this.watcher.on('error', error => { this.diagnostics?.('workbench.watcherFailed', { code: (error as NodeJS.ErrnoException).code, message: error.message }); this.watcher?.close(); this.rewatch(); });
    } catch (error) { this.diagnostics?.('workbench.watcherFailed', { code: (error as NodeJS.ErrnoException).code, message: error instanceof Error ? error.message : String(error) }); this.rewatch(); }
  }
  /** Changes made while nothing watched are unknown, so everything is reconciled next time. Retries back off to a minute. */
  private rewatch() {
    this.watcher = undefined; this.dirty = true; this.changedItems = null;
    for (const folder of this.folders.values()) folder.forget();
    const delay = Math.min(2000 * 2 ** this.watchFailures++, 60_000);
    if (!this.closed) setTimeout(() => { if (!this.closed && !this.watcher) this.watch(); }, delay).unref();
  }
  close() { this.closed = true; this.persist(); this.watcher?.close(); this.index.close(); }
  /**
   * One change the library watcher saw. A path under items/ queues that item for reconciliation; whether anything really changed
   * is decided there, from item.json and the working-file fingerprint, so the echo of Kiln's own save costs a few stats. A record
   * file is re-checked in its folder's cache. An event without a path re-checks everything.
   */
  private noticed(name: string, event: string = 'rename') {
    if (!name) { this.changedItems = null; for (const folder of this.folders.values()) folder.forget(); return; }
    if (name.endsWith('.tmp')) return;
    const [top, entry] = name.split('/');
    // Windows also reports a 'change' of the items folder itself whenever something inside it changes; the entry that changed is
    // reported on its own, so only a rename of the folder (recreated, moved) means everything must be listed again.
    if (top === 'items') { if (!entry) { if (event !== 'change') this.changedItems = null; } else this.changedItems?.add(entry); return; }
    this.folders.get(top)?.forget(entry);
  }
  /**
   * One-time tidy-up for libraries distilled before entry types became item kinds: an entry derived from a video that still carries
   * its type as a tag (tool, technique, resource, insight) is re-filed under that kind, tag dropped. Skipped when another process
   * holds the library; it simply runs on the next start. Prompts are already the right kind and are left alone.
   */
  private fileEntriesByKind(items: Item[]) {
    const types = ['tool', 'technique', 'resource', 'insight'] as const;
    const pending = items.filter(i => i.origin && (i.kind === 'prompt' || i.kind === 'link') && types.some(t => i.tags.includes(t)));
    if (!pending.length) return;
    try {
      this.mutate(() => {
        for (const item of pending) {
          const kind = types.find(t => item.tags.includes(t))!;
          const revision = this.getRevision(item.id);
          const updated = this.saveRevision(item, authoringSchema.parse({ ...revision, collection: item.collection, kind, tags: item.tags.filter(t => !(types as readonly string[]).includes(t)) }), `Filed as ${kind}`);
          this.record('revised', `Filed as ${kind}`, item.id, updated.revision);
        }
      });
    } catch (error) { this.warnings.push(`Entries could not be re-filed by kind yet: ${error instanceof Error ? error.message : error}`); }
  }
  /**
   * One-time tidy-up for libraries analysed before sources existed: material that was distilled into entries becomes a source.
   * Recognised by the revision note every distillation writes, or by a video transcript. Approved items are left as they are,
   * because changing the kind makes a new revision; the rest keep their collection and everything made from them.
   */
  private fileSources(items: Item[]) {
    const distilled = / distilled \d+ entries into “/;
    // Each item revision is looked at once per machine: reading a history means parsing every revision with its attachments.
    const checkedFile = path.join(this.local, 'sources-checked.json');
    const checked = new Set<string>(fs.existsSync(checkedFile) ? z.array(z.string()).catch([]).parse(readJson(checkedFile)) : []);
    const candidates = items.filter(i => ['prompt', 'link', 'file', 'image'].includes(i.kind) && !i.origin && (i.description || i.tags.includes('youtube')) && !checked.has(`${i.id}:${i.revision}`));
    if (!candidates.length) return;
    const found = candidates.filter(item => { try { return (item.tags.includes('youtube') && Boolean(this.getRevision(item.id).files['transcript.md'])) || this.revisionHistory(item.id).some(r => distilled.test(r.summary)); } catch { return false; } });
    const approvedOnes = new Set(this.approvals().filter(a => a.trust === 'local').map(a => `${a.itemId}:${a.revision}`));
    // Items that are not sources, and approved ones that stay as they are, need no second look until they change.
    for (const item of candidates) if (!found.includes(item) || approvedOnes.has(`${item.id}:${item.revision}`)) checked.add(`${item.id}:${item.revision}`);
    writeJson(checkedFile, [...checked]);
    if (!found.length) return;
    const approved = new Set(this.approvals().filter(a => a.trust === 'local').map(a => `${a.itemId}:${a.revision}`));
    try {
      this.mutate(() => {
        for (const item of found) {
          if (approved.has(`${item.id}:${item.revision}`)) { this.warnings.push(`“${item.title}” was analysed into entries but stays a ${item.kind} while it is approved. Unapprove it and reopen Kiln to file it as a source.`); continue; }
          const updated = this.saveRevision(item, authoringSchema.parse({ ...this.getRevision(item.id), collection: item.collection, kind: 'source' }), 'Filed as source');
          this.record('revised', 'Filed as source', item.id, updated.revision);
        }
      });
    } catch (error) { this.warnings.push(`Analysed material could not be filed as sources yet: ${error instanceof Error ? error.message : error}`); }
  }
  itemDir(id: string) { return path.join(this.canonical, 'items', idSchema.parse(id)); }
  private itemFile(id: string) { return path.join(this.itemDir(id), 'item.json'); }
  /**
   * Symlink guard for a path under the canonical folder. The folders above it were checked once when the library opened.
   * Returns the path's own lstat, or nothing when it (or a folder on the way) does not exist.
   */
  private guard(file: string): fs.Stats | undefined {
    const relative = path.relative(this.canonical, file);
    invariant(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'INVALID_PATH', 'Path escapes the library.');
    let current = this.canonical, stat: fs.Stats | undefined;
    for (const part of relative.split(path.sep)) { current = path.join(current, part); try { stat = fs.lstatSync(current); } catch { return undefined; } invariant(!stat.isSymbolicLink(), 'SYMLINK_REJECTED', `Linked path must be handled by its existing manager: ${current}`); }
    return stat;
  }
  /** item.json parsed once per size and mtime; every snapshot reads every item, so this is the difference between a stat and a read plus parse. */
  private itemCache = new Map<string, { key: string; item: Item }>();
  getItem(id: string): Item { const file = this.itemFile(id); return this.readItem(id, file, this.guard(file)); }
  /** `stat` is item.json's own lstat, from `guard` or, when listing, from a folder already known not to be a link. */
  private readItem(id: string, file: string, stat: fs.Stats | undefined): Item {
    if (!stat?.isFile()) { invariant(!stat?.isSymbolicLink(), 'SYMLINK_REJECTED', `Linked path must be handled by its existing manager: ${file}`); throw new WorkbenchError('ITEM_NOT_FOUND', 'This item no longer exists.'); }
    const key = `${stat.size}:${stat.mtimeMs}`;
    const cached = this.itemCache.get(id); if (cached?.key === key) return cached.item;
    const item = itemSchema.parse(readJson(file)); this.itemCache.set(id, { key, item }); this.cacheChanged = true; return item;
  }
  getRevision(id: string, revision?: string): Revision {
    const item = this.getItem(id); const hash = hashSchema.parse(revision ?? item.revision);
    const { file, stat } = this.revisionFile(id, hash);
    return this.readRevision(file, stat, { id, hash });
  }
  private revisionFile(id: string, hash: string) {
    let file = path.join(this.itemDir(id), 'revisions', `${hash}.json`), stat = this.guard(file);
    if (!stat) { file = path.join(this.local, 'private-revisions', id, `${hash}.json`); noLinks(file); try { stat = fs.statSync(file); } catch { /* Reported below. */ } }
    invariant(stat, 'REVISION_NOT_FOUND', 'This revision is not available.');
    return { file, stat };
  }
  /** Revision facts follow the same file, link checks and change times as getRevision, including private history. */
  revisionStamp(id: string, hash: string) {
    const { file, stat } = this.revisionFile(id, hashSchema.parse(hash));
    invariant(stat.isFile(), 'REVISION_NOT_FOUND', 'This revision is not available.');
    return `${file.startsWith(this.canonical + path.sep) ? 'library' : 'private'}:${revisionKey(stat)}`;
  }
  /**
   * A revision file, parsed once per size and times while it stays in the recent-revisions cache. With `expect`, its identity is
   * checked and its hash verified, once per size, mtime and ctime (restoring an mtime after an edit still changes the ctime): that means decoding and hashing every attachment, which a snapshot,
   * an item page and every installed-copy check would otherwise repeat on each call.
   */
  private readRevision(file: string, stat: fs.Stats, expect?: { id: string; hash: string }): Revision {
    const key = revisionKey(stat);
    let entry = this.parsedRevisions.get(file);
    if (entry?.key === key) { this.parsedRevisions.delete(file); this.parsedRevisions.set(file, entry); }
    else {
      if (entry) { this.parsedRevisions.delete(file); this.parsedBytes -= entry.bytes; }
      const value = revisionSchema.parse(readJson(file));
      entry = { key, bytes: stat.size, value };
      if (stat.size <= REVISION_CACHE_BYTES / 4) {
        this.parsedRevisions.set(file, entry); this.parsedBytes += stat.size;
        for (const [name, old] of this.parsedRevisions) { if (this.parsedBytes <= REVISION_CACHE_BYTES) break; this.parsedRevisions.delete(name); this.parsedBytes -= old.bytes; }
      }
    }
    const value = entry.value;
    if (expect) {
      const verified = this.verified.get(file) === key;
      if (!verified) bundleFiles(value.files);
      invariant(value.itemId === expect.id && value.hash === expect.hash && (verified || revisionHash(value) === expect.hash), 'BUNDLE_TAMPERED', 'Revision content does not match its recorded hash. Restore it from history.');
      if (!verified) { this.verified.set(file, key); checkedBundle(value.files); }
    }
    return copyRevision(value);
  }
  /**
   * The current revision's values with the collection the item is filed in now. Moving an item between collections changes only
   * item.json, so the revision may still name an earlier collection; start edits from this rather than from `getRevision`.
   */
  authoring(id: string): Authoring {
    return { ...this.getRevision(id), collection: this.getItem(id).collection };
  }
  /** Whether authored values still match a revision. The collection is left out: it is organisation, kept on the item, and moving never makes a revision. */
  private matches(next: Authoring, revision: Revision) {
    if (next.description !== revision.description) return false;
    return sameAuthoring(next, revision) || revisionHash({ ...next, collection: revision.collection }, revision.hashVersion ?? 1) === revision.hash;
  }
  listItems(includeDeleted = false) {
    const folder = path.join(this.canonical, 'items'); this.guard(folder);
    // Each listed folder is a real one (a link is not a directory entry here), so item.json needs only its own lstat.
    return fs.readdirSync(folder, { withFileTypes: true }).filter(d => d.isDirectory()).flatMap(d => {
      try {
        const file = this.itemFile(d.name); let stat: fs.Stats | undefined; try { stat = fs.lstatSync(file); } catch { /* Reported as not found. */ }
        const item = this.readItem(d.name, file, stat); return includeDeleted || !item.deletedAt ? [item] : [];
      } catch (error) { this.warnings.push(`${d.name}: ${error instanceof Error ? error.message : error}`); return []; }
    }).sort(itemOrder);
  }
  /** A record folder's cache, made on first use. */
  private records<T>(name: string, local: boolean, parse: (value: unknown) => T, rewritten = false): RecordFolder<T> {
    const key = local ? `local:${name}` : name;
    let folder = this.folders.get(key) as RecordFolder<T> | undefined;
    if (!folder) {
      folder = new RecordFolder(path.join(local ? this.local : this.canonical, name), parse, rewritten); this.folders.set(key, folder as RecordFolder<unknown>);
      // What an earlier process read. Machine-private records written once (observations) are trusted by name; the rest are checked by size and time.
      const saved = this.savedRecords()[key];
      if (saved) { folder.restore(saved, local && !rewritten); this.persistedVersions.set(key, folder.version); }
    }
    return folder;
  }
  /** Parsed records from records-cache.json in the private folder, read once; an unreadable file is an empty cache. */
  private savedRecords() {
    if (!this.restoredRecords) {
      this.restoredRecords = {};
      try {
        const data = z.object({ schemaVersion: z.literal(1), folders: z.record(z.string(), z.record(z.string(), z.object({ key: z.string(), mtimeMs: z.number(), value: z.unknown() }))) }).parse(readJson(path.join(this.local, 'records-cache.json')));
        this.restoredRecords = data.folders as typeof this.restoredRecords;
      } catch { /* None yet. */ }
    }
    return this.restoredRecords;
  }
  private restoredRecords?: Record<string, Record<string, { key: string; mtimeMs: number; value: unknown }>>;
  /** Folder versions as last written to records-cache.json. */
  private persistedVersions = new Map<string, number>();
  private recordsChanged() { return [...this.folders].some(([key, folder]) => this.persistedVersions.get(key) !== folder.version); }
  private get approvalRecords() { return this.records('approvals', false, value => approvalSchema.parse(value), true); }
  private get trialRecords() { return this.records('experiments', false, value => trialSchema.parse(value), true); }
  private get activityRecords() { return this.records('activity', false, value => value as Activity); }
  private get analysisRecords() { return this.records('analyses', false, value => analysisSchema.parse(value)); }
  private get scoreRecords() { return this.records('scores', false, value => scoreSchema.parse(value)); }
  private get targetRecords() { return this.records('targets', true, value => targetSchema.parse(value)); }
  private get observationRecords() { return this.records('observations', true, value => observationSchema.parse(value)); }
  private get receiptRecords() { return this.records('receipts', true, value => value as Snapshot['receipts'][number], true); }
  /** Writes one record and has its folder look at it again, also where the file system keeps the folder's time. */
  private writeRecord(folder: RecordFolder<unknown>, id: string, value: unknown) { writeJson(path.join(folder.dir, `${id}.json`), value); folder.forget(`${id}.json`); }
  private removeRecord(folder: RecordFolder<unknown>, id: string) { fs.rmSync(path.join(folder.dir, `${id}.json`), { force: true }); folder.forget(`${id}.json`); }
  /** One item's records in a folder, from an index rebuilt only when the folder's records change. */
  private forItem<T extends { itemId: string | null }>(folder: RecordFolder<T>, id: string): T[] {
    const all = folder.all(this.warnings);
    let index = this.grouped.get(folder as RecordFolder<unknown>);
    if (index?.version !== folder.version) {
      const byItem = new Map<string, unknown[]>();
      for (const value of all) if (value.itemId) { const list = byItem.get(value.itemId); if (list) list.push(value); else byItem.set(value.itemId, [value]); }
      index = { version: folder.version, byItem }; this.grouped.set(folder as RecordFolder<unknown>, index);
    }
    return [...(index.byItem.get(id) ?? [])] as T[];
  }
  /** Recorded analyses, newest first; one item's when `itemId` is given. */
  analyses(itemId?: string) { return (itemId ? this.forItem(this.analysisRecords, itemId) : this.analysisRecords.all(this.warnings)).sort((a, b) => b.finishedAt.localeCompare(a.finishedAt)); }
  /** Keeps what an analysis produced beside the library. Written once per run; the record never changes afterwards. */
  recordAnalysis(input: Analysis) {
    const analysis = analysisSchema.parse(input); this.getItem(analysis.itemId);
    const file = path.join(this.canonical, 'analyses', `${analysis.id}.json`);
    if (!fs.existsSync(file)) this.writeRecord(this.analysisRecords, analysis.id, analysis);
    return analysis;
  }
  /** Recorded scores, newest first; one item's when `itemId` is given. */
  scores(itemId?: string) { return (itemId ? this.forItem(this.scoreRecords, itemId) : this.scoreRecords.all(this.warnings)).sort((a, b) => b.finishedAt.localeCompare(a.finishedAt)); }
  /** Keeps one score of an exact revision beside the library. Written once per run; the record never changes afterwards. */
  recordScore(input: Score) {
    const score = scoreSchema.parse(input); this.getItem(score.itemId); this.getRevision(score.itemId, score.revision);
    const file = path.join(this.canonical, 'scores', `${score.id}.json`);
    if (!fs.existsSync(file)) this.writeRecord(this.scoreRecords, score.id, score);
    return score;
  }
  /** The newest score of every live item, for the library's Score column and badges. */
  latestScores(): Record<string, ScoreSummary> {
    const live = new Set(this.indexedItems.map(i => i.id)), result: Record<string, ScoreSummary> = {};
    for (const s of this.scores()) if (live.has(s.itemId) && !result[s.itemId]) result[s.itemId] = { score: s.score, revision: s.revision, finishedAt: s.finishedAt };
    return result;
  }
  /** Items made directly from this one: entries distilled from a source, skills shaped from a prompt, chat additions. Trash excluded. */
  madeFrom(id: string) { return this.listItems().filter(i => i.origin?.itemId === id); }
  approvals(includeRevoked = false) { return this.approvalRecords.all(this.warnings).filter(a => includeRevoked || !a.revokedAt); }
  trials(includeDeleted = false) { return this.trialRecords.all(this.warnings).filter(t => includeDeleted || !t.deletedAt); }
  targets() { return this.targetRecords.all(this.warnings); }
  observations() { return this.observationRecords.all(this.warnings); }
  /** Every snapshot carries these counts; they are counted again only when the observations folder's records change. */
  usage(): Usage {
    const folder = this.observationRecords;
    if (this.usageCache?.version !== folder.check()) this.usageCache = { value: this.observations().reduce<Usage>((acc, o) => {
      if (o.itemId) {
        const n = acc[o.itemId] ??= { copied: 0, used: 0 }; n.used++; if (o.kind === 'copied') n.copied++;
        const at = Date.parse(o.occurredAt);
        if (Number.isFinite(at) && (!n.lastUsed || at > Date.parse(n.lastUsed))) n.lastUsed = new Date(at).toISOString();
      }
      return acc;
    }, {}), version: folder.version };
    return this.usageCache.value;
  }
  /** Usage with each merged copy's counts added to the item it was merged into (they stay on the copy too, for the trash). */
  private foldedUsage(): Usage {
    const usage = this.usage(), merged = this.indexedAllItems.filter(i => i.deletedAt && i.mergedInto && usage[i.id]);
    if (!merged.length) return usage;
    const folded: Usage = Object.fromEntries(Object.entries(usage).map(([id, n]) => [id, { ...n }]));
    for (const item of merged) {
      const target = this.mergedTarget(item.id); if (!target) continue;
      const n = folded[target] ??= { copied: 0, used: 0 }, source = usage[item.id]; n.copied += source.copied; n.used += source.used;
      if (source.lastUsed && (!n.lastUsed || source.lastUsed > n.lastUsed)) n.lastUsed = source.lastUsed;
    }
    return folded;
  }
  activity() { return this.activityRecords.all(this.warnings).sort((a, b) => b.at.localeCompare(a.at)); }
  /** The newest activity, as the snapshot shows it, without reading the older records of a long history (records.ts). */
  recentActivity(count = 300) { return this.activityRecords.newest(count, event => event.at, this.warnings); }
  record(kind: string, message: string, itemId: string | null = null, revision?: string) {
    const event: Activity = { id: randomUUID(), at: now(), itemId, kind, message, ...(revision ? { revision } : {}) };
    this.writeRecord(this.activityRecords, event.id, event);
  }
  private mutate<T>(action: () => T, key?: string, itemsChanged = true): T {
    if (itemsChanged) this.dirty = true;
    return withLock(this.canonical, () => {
      const file = key ? path.join(this.local, 'keys', `${digest(key)}.json`) : null;
      this.recoverSaves();
      if (file && fs.existsSync(file)) return readJson(file) as T;
      const result = action(); if (file) writeJson(file, result);
      return result;
    });
  }
  private saveRevision(item: Item, data: Authoring, summary: string) {
    this.dirty = true;
    const original = data;
    data = shareableAuthoring(data);
    if (JSON.stringify(original) !== JSON.stringify(data)) writeJson(path.join(this.local, 'private-sources', item.id, `${revisionHash(original)}.json`), { source: original.source, description: original.description, files: Object.fromEntries(Object.entries(original.files).filter(([name]) => privateAttachment(name))) });
    const revision = revisionHash(data);
    const record: Revision = { schemaVersion: 1, hashVersion: 2, itemId: item.id, hash: revision, parent: item.revision === revision ? null : item.revision, author: os.userInfo().username, createdAt: now(), summary, ...data };
    // Saved from shareable values, so the start-up privacy check has nothing to look at in it.
    this.cleanSaved.add(`${item.id}:${revision}`); this.persistSoon();
    const { content: _content, files: _files, ...metadata } = data;
    const updated: Item = { ...item, ...metadata, revision, status: item.revision === revision ? item.status : 'captured', updatedAt: now() };
    // The durable intent comes first. Recovery completes exactly this save before reconciling external edits.
    const journal = path.join(this.canonical, '.transactions', `${item.id}.json`);
    writeJson(journal, { item: updated, revision: record });
    this.completeSave(journal, updated, record);
    return updated;
  }
  private checkedFile() { return path.join(this.local, 'revisions-checked.json'); }
  private checkedRevisions(): string[] {
    try { return z.object({ version: z.literal(PRIVACY_CHECK), revisions: z.array(z.string()) }).parse(readJson(this.checkedFile())).revisions; } catch { return []; /* None yet, or from another check: look at everything. */ }
  }
  /** Revisions this process saved, to be recorded as checked. */
  private cleanSaved = new Set<string>();
  /** After provenance repair rewrote items and records in place: what was read of them is read again. */
  private forgetMigrated(ids: string[] | null) {
    if (ids) for (const id of ids) { this.itemCache.delete(id); this.fingerprints.delete(id); }
    else { this.itemCache.clear(); this.fingerprints.clear(); }
    // Approvals, trials, analyses, scores, activity and receipts may point at re-keyed revisions now.
    for (const folder of this.folders.values()) folder.forget();
    this.cacheChanged = true;
  }
  /**
   * Provenance-only cleanup preserves decisions (provenance.ts); removing private attachments creates an unapproved draft, and old
   * snapshots with them remain available locally. Each revision is looked at once per machine (revisions-checked.json):
   * revisions never change under their hash, and reading a whole history means parsing every revision with its attachments.
   * Provenance repair reads only items with something not yet looked at. The lock is taken only when something is left.
   */
  private cleanPrivateContent(items = this.listItems(true)) {
    const checkedFile = this.checkedFile(), stored = this.checkedRevisions();
    const checked = new Set([...stored, ...this.cleanSaved]); this.cleanSaved.clear();
    const clean = (value: Revision) => JSON.stringify(shareableAuthoring(value)) === JSON.stringify(value);
    const files = (id: string) => { try { return fs.readdirSync(path.join(this.itemDir(id), 'revisions')).filter(name => name.endsWith('.json')); } catch { return []; } };
    const ids = new Set(items.map(item => item.id));
    const unchecked = (id: string, revision: string) => !checked.has(`${id}:${revision}`) || files(id).some(name => !checked.has(`${id}:${name.slice(0, -5)}`));
    const pending = items.filter(item => unchecked(item.id, item.revision));
    // A revision checked as clean has no provenance to repair, so only these items' histories are read for it.
    const migrating = new Set([...pending.map(item => item.id), ...unmigratedArchives(this, ids)]);
    if (migrating.size) this.mutate(() => {
      try {
        const changed = migrateProvenance(this, migrating);
        if (changed.length) this.forgetMigrated(changed);
      } catch (error) {
        this.forgetMigrated(null);
        this.warnings.push(`Provenance cleanup could not finish and will retry next time: ${String(error)}`); return;
      }
      for (const listed of items.filter(item => migrating.has(item.id))) {
        try {
          const item = this.getItem(listed.id), revision = this.getRevision(item.id);
          if (!clean(revision)) this.saveRevision(item, authoringSchema.parse({ ...revision, collection: item.collection }), 'Moved private session data and machine provenance out of shared content');
          else checked.add(`${item.id}:${item.revision}`);
          for (const name of files(item.id)) {
            const hash = name.slice(0, -5); if (checked.has(`${item.id}:${hash}`)) continue;
            const file = path.join(this.itemDir(item.id), 'revisions', name);
            let old: Revision; try { old = revisionSchema.parse(readJson(file)); } catch { continue; }
            if (clean(old)) { checked.add(`${item.id}:${hash}`); continue; }
            invariant(revisionHash(old) === old.hash, 'BUNDLE_TAMPERED', 'Cannot archive a modified revision.');
            writeJson(path.join(this.local, 'private-revisions', item.id, `${old.hash}.json`), old);
            fs.unlinkSync(file);
          }
        } catch (error) { this.warnings.push(`${listed.title}: ${String(error)}`); }
      }
    });
    // Purged items drop out of the list.
    const kept = [...checked].filter(key => ids.has(key.slice(0, key.indexOf(':'))));
    if (kept.length !== stored.length || pending.length) writeJson(checkedFile, { version: PRIVACY_CHECK, revisions: kept });
  }
  private completeSave(journal: string, item: Item, revision: Revision) {
    invariant(item.id === revision.itemId && item.revision === revision.hash && revisionHash(revision) === revision.hash, 'INVALID_TRANSACTION', 'Invalid pending save.');
    validateContent(revision);
    const dir = this.itemDir(item.id), file = path.join(dir, 'revisions', `${revision.hash}.json`);
    if (!fs.existsSync(file)) writeJson(file, revision);
    atomicWrite(path.join(dir, 'content.md'), revision.content);
    const working = path.join(dir, 'files');
    noLinks(working);
    // A journal owns this working projection until item.json is committed. Rebuild it on retry, including file/directory transitions.
    if (fs.existsSync(working)) { readFiles(working); fs.rmSync(working, { recursive: true }); }
    writeWorkingFiles(working, revision.files);
    writeJson(this.itemFile(item.id), item);
    fs.unlinkSync(journal);
    // Kiln wrote these files itself, so their sizes and times now stand for this revision. Recording that, rather than forgetting
    // the item, keeps the watcher's echo of this save from reading and hashing the item all over again.
    try {
      const stat = fs.lstatSync(this.itemFile(item.id));
      this.itemCache.set(item.id, { key: `${stat.size}:${stat.mtimeMs}`, item }); this.cacheChanged = true;
      this.remember(item.id, workingFingerprint(dir, item.revision).value, true);
    } catch { this.itemCache.delete(item.id); this.fingerprints.delete(item.id); }
  }
  /** Records that an item's working files matched its revision. `settled` false: look again by reading next time. */
  private remember(id: string, fingerprint: string, settled: boolean) {
    const known = this.fingerprints.get(id);
    if (known?.value === fingerprint && known.settled === settled) return;
    this.fingerprints.set(id, { value: fingerprint, settled }); this.cacheChanged = true;
  }
  private recoverSaves() {
    const folder = path.join(this.canonical, '.transactions');
    if (!fs.existsSync(folder)) return;
    noLinks(folder);
    for (const name of fs.readdirSync(folder).filter(name => name.endsWith('.json'))) {
      const file = path.join(folder, name); noLinks(file);
      const pending = z.object({ item: itemSchema, revision: revisionSchema }).parse(readJson(file));
      this.completeSave(file, pending.item, pending.revision);
    }
  }
  /** Before a change to one item: its working files saved as a draft first when they were edited outside Kiln. */
  private reconcileItem(id: string) {
    const item = this.getItem(id), print = workingFingerprint(this.itemDir(id), item.revision);
    if (this.knownClean(id, print.value)) return item;
    const previous = this.getRevision(id);
    const contentFile = path.join(this.itemDir(id), 'content.md'); this.guard(contentFile);
    invariant(fs.statSync(contentFile).size <= 2_000_000, 'CONTENT_TOO_LARGE', 'External text content exceeds 2 MB. Keep large data in a referenced file.');
    const filesDir = path.join(this.itemDir(id), 'files');
    const next = this.workingAuthoring(item, previous, fs.existsSync(filesDir) ? readFiles(filesDir) : previous.files);
    if (this.matches(next, previous)) { this.remember(id, print.value, Date.now() - print.newest > SETTLE_MS); return item; }
    validateContent(next); const updated = this.saveRevision(item, next, 'External file edit');
    this.record('external_edit', 'External changes saved as an unapproved revision', id, updated.revision); return updated;
  }
  /** Whether an item's working files are known to hold its revision: the same sizes and times as at a match that had settled. */
  private knownClean(id: string, fingerprint: string) { const known = this.fingerprints.get(id); return known?.value === fingerprint && known.settled; }
  /**
   * An item's working files as authored values. Text that differs from the revision only in line endings (a Git for Windows
   * checkout with core.autocrlf) counts as the revision's own, so it is no edit; a real edit in such a file is kept with LF
   * when the revision had LF, so the next CRLF checkout does not differ again.
   */
  private workingAuthoring(item: Item, previous: Revision, files: Record<string, string>) {
    const file = path.join(this.itemDir(item.id), 'content.md'); this.guard(file);
    const raw = fs.readFileSync(file, 'utf8');
    const content = sameText(raw, previous.content) ? previous.content : previous.content.includes('\r') ? raw : raw.replaceAll('\r\n', '\n');
    const kept = Object.fromEntries(Object.entries(files).map(([name, value]) => [name, Object.hasOwn(previous.files, name) && sameBytes(value, previous.files[name]) ? previous.files[name] : value]));
    return authoringSchema.parse({ ...item, content, files: kept });
  }
  /** Whether the item's working files say exactly what its current revision does: no edit Kiln has not saved yet. Reads only. */
  isSaved(id: string) {
    try { const item = this.getItem(id), saved = this.getRevision(id); return this.matches(this.workingAuthoring(item, saved, readFiles(path.join(this.itemDir(id), 'files'))), saved); } catch { return false; }
  }
  /** Reconciles one item during a refresh: unchanged files cost stats; edited ones become an unapproved draft. Returns the item as it is now. */
  private reconcileWorking(item: Item): Item {
    const dir = this.itemDir(item.id);
    let print = workingFingerprint(dir, item.revision);
    if (this.knownClean(item.id, print.value)) return item;
    const previous = this.getRevision(item.id);
    const working = path.join(dir, 'files');
    if (!fs.existsSync(working)) { writeWorkingFiles(working, previous.files); print = workingFingerprint(dir, item.revision); }
    const next = this.workingAuthoring(item, previous, readFiles(working));
    if (this.matches(next, previous)) { this.remember(item.id, print.value, Date.now() - print.newest > SETTLE_MS); return item; }
    validateContent(next); const updated = this.saveRevision(item, next, 'External file edit');
    this.record('external_edit', 'External changes saved as an unapproved revision', item.id, updated.revision);
    return updated;
  }
  /** `announce: false` skips the "Captured" activity row for callers that record a more specific event themselves (derived and distilled items). */
  create(input: unknown, key?: string, announce = true): Item {
    const data = authoringSchema.parse(input); validateContent(data);
    return this.mutate(() => {
      // Trimmed but not matched against existing spellings: bulk imports create hundreds of items and must not read the library for each.
      data.collection = data.collection.trim() ? collectionPath(data.collection) : '';
      const timestamp = now();
      const item: Item = { schemaVersion: 1, id: randomUUID(), title: data.title, kind: data.kind, description: data.description, tags: data.tags, collection: data.collection, source: data.source, licence: data.licence, status: 'captured', revision: revisionHash(data), favourite: false, order: Date.now(), createdAt: timestamp, updatedAt: timestamp, deletedAt: null, origin: null };
      const saved = this.saveRevision(item, data, 'Captured into library'); if (announce) this.record('captured', `Captured “${item.title}”`, item.id, item.revision);
      return saved;
    }, key);
  }
  /** An empty summary is allowed: the revision is saved as “Edited” and the caller may describe it afterwards with `describeRevision`. */
  update(input: unknown, key?: string): Item {
    const data = z.object({ id: idSchema, expect: hashSchema, summary: z.string().trim().max(500).default(''), value: authoringSchema }).parse(input);
    validateContent(data.value);
    const summary = data.summary || PENDING_SUMMARY;
    return this.mutate(() => {
      const item = this.reconcileItem(data.id);
      invariant(item.revision === data.expect, 'REVISION_CONFLICT', 'This item changed elsewhere. Reload and compare before saving; your draft is still in the editor.');
      if (data.value.collection !== item.collection) data.value.collection = this.filedName(data.value.collection);
      // Only the collection changed: file the item there and keep its revision, and with it any approval.
      if (this.matches(data.value, this.getRevision(item.id))) return data.value.collection === item.collection ? item : this.fileItems([item], data.value.collection)[0];
      const updated = this.saveRevision(item, data.value, summary);
      this.record('revised', summary, item.id, updated.revision); return updated;
    }, key);
  }
  /** Replaces the placeholder summary of a saved revision, and of its activity row, with a generated description. Summaries are not part of the revision hash. */
  describeRevision(id: string, revision: string, summary: string) {
    const text = summary.replace(/\s+/g, ' ').trim().slice(0, 500); if (!text) return;
    return this.mutate(() => {
      const file = path.join(this.itemDir(id), 'revisions', `${hashSchema.parse(revision)}.json`); this.guard(file);
      if (!fs.existsSync(file)) return;
      const record = revisionSchema.parse(readJson(file)); if (record.summary !== PENDING_SUMMARY) return;
      writeJson(file, { ...record, summary: text });
      // The row was written with the revision or after it; older activity cannot hold it, so a long history is not read for this.
      const since = Date.parse(record.createdAt) || 0;
      for (const event of this.activityRecords.newest(Number.MAX_SAFE_INTEGER, e => e.at, undefined, since)) if (event.itemId === id && event.revision === revision && event.kind === 'revised' && event.message === PENDING_SUMMARY) this.writeRecord(this.activityRecords, event.id, { ...event, message: text });
    }, undefined, false);
  }
  /** Reconciles working files into revisions and rebuilds the index. A full pass looks at every item; the snapshot path passes false and trusts the folder watcher. */
  refresh(full = true) {
    this.restoreCache();
    // A full pass also has every record folder look at its files again, picking up other processes' rewrites in place.
    if (full) for (const folder of this.folders.values()) folder.forget();
    // Only folders the watcher reported (or everything, the first time) are looked at; a snapshot after a small change must not walk the whole library.
    const changed = full || !this.changedItems ? null : new Set([...this.changedItems, ...this.deferred]); this.changedItems = new Set(); this.deferred.clear();
    // The watcher's echo of a change Kiln made and has already taken in (its own save, a metadata write the last pass listed) changes nothing.
    if (!this.dirty && changed && [...changed].every(id => this.unchanged(id))) return;
    this.warnings = [];
    const started = Date.now(), saved = new Map<string, Item>();
    let listed: Item[] | undefined;
    try {
      // Nothing to reconcile after Kiln's own changes: the items are only listed again, without taking the lock.
      if (!changed || changed.size) listed = this.mutate(() => {
        const all = this.listItems(true), candidates = all.filter(item => !changed || changed.has(item.id));
        for (const [n, item] of candidates.entries()) {
          // A pass with hundreds of external edits (a large pull) is split across calls so other requests get a turn; a full refresh finishes.
          if (!full && Date.now() - started > RECONCILE_BUDGET_MS) { for (const rest of candidates.slice(n)) this.deferred.add(rest.id); break; }
          try { const current = this.reconcileWorking(item); if (current !== item) saved.set(item.id, current); }
          catch (error) { this.warnings.push(`${item.title}: ${error instanceof Error ? error.message : error}`); }
        }
        return all;
      });
    } catch (error) { this.warnings.push(error instanceof Error ? error.message : String(error)); }
    // The listing taken under the lock, with the drafts this pass saved, rather than a second walk over every item.
    const all = listed ? listed.map(item => saved.get(item.id) ?? item) : this.listItems(true);
    if (saved.size) all.sort(itemOrder);
    this.indexedAllItems = all;
    this.indexedItems = this.indexedAllItems.filter(item => !item.deletedAt);
    this.indexedSignatures.clear();
    // Revisions are immutable, so a summary computed once per revision hash stays valid; the index loads only revisions it has not seen.
    this.index.rebuild(this.indexedItems.map(item => {
      let loaded: Revision | undefined; const load = () => loaded ??= this.getRevision(item.id);
      let summary = this.signatures.get(item.revision);
      if (!summary) { try { summary = signature(load()); this.signatures.set(item.revision, summary); this.cacheChanged = true; } catch { /* Reported by the library warnings. */ } }
      if (summary) this.indexedSignatures.set(item.id, summary);
      if (item.kind === 'skill' && !this.invocations.has(item.revision)) { try { const revision = load(); this.invocations.set(item.revision, { ...readInvocation(revision), chars: listingChars(revision.content) }); this.cacheChanged = true; } catch { /* Reported by the library warnings. */ } }
      return { item, load };
    }));
    this.generation++;
    this.dirty = false;
    if (this.cacheChanged) this.persistSoon();
  }
  /** Whether a watched item is as the last pass left it: item.json unchanged and its working files known to hold its revision. */
  private unchanged(id: string) {
    const cached = this.itemCache.get(id);
    if (!cached) return false;
    let stat: fs.Stats; try { stat = fs.lstatSync(this.itemFile(id)); } catch { return false; }
    return `${stat.size}:${stat.mtimeMs}` === cached.key && this.knownClean(id, workingFingerprint(this.itemDir(id), cached.item.revision).value);
  }
  /** Loads library-cache.json once, before the first pass. Anything unreadable or from another schema simply starts empty. */
  private restoreCache() {
    if (this.cacheRestored) return; this.cacheRestored = true;
    let data: z.infer<typeof machineCacheSchema>;
    try { data = machineCacheSchema.parse(readJson(path.join(this.local, 'library-cache.json'))); } catch { return; }
    for (const [id, entry] of Object.entries(data.items)) if (!this.itemCache.has(id)) this.itemCache.set(id, entry);
    for (const [id, value] of Object.entries(data.fingerprints)) if (!this.fingerprints.has(id)) this.fingerprints.set(id, { value, settled: true });
    for (const [hash, value] of Object.entries(data.signatures)) if (!this.signatures.has(hash)) this.signatures.set(hash, value);
    for (const [hash, value] of Object.entries(data.invocations)) if (!this.invocations.has(hash)) this.invocations.set(hash, value);
  }
  private persistSoon() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => this.persist(), 3000); this.persistTimer.unref?.();
  }
  /** Writes what the cache knows about the items listed now; settled fingerprints only. Called a few seconds after a change and on close. */
  private persist() {
    clearTimeout(this.persistTimer); this.persistTimer = undefined;
    if (this.cleanSaved.size) {
      try { writeJson(this.checkedFile(), { version: PRIVACY_CHECK, revisions: [...new Set([...this.checkedRevisions(), ...this.cleanSaved])] }); this.cleanSaved.clear(); } catch { /* Checked again next start. */ }
    }
    if (this.recordsChanged()) {
      const folders: Record<string, unknown> = {};
      for (const [key, folder] of this.folders) { folders[key] = folder.saved(); this.persistedVersions.set(key, folder.version); }
      // Folders this process never opened keep what an earlier one saved.
      for (const [key, saved] of Object.entries(this.savedRecords())) if (!this.folders.has(key)) folders[key] = saved;
      try { writeJson(path.join(this.local, 'records-cache.json'), { schemaVersion: 1, folders }); } catch { /* Only a cache. */ }
    }
    if (!this.cacheChanged) return; this.cacheChanged = false;
    const data: z.infer<typeof machineCacheSchema> = { schemaVersion: 1, items: {}, fingerprints: {}, signatures: {}, invocations: {} };
    for (const item of this.indexedAllItems) {
      const cached = this.itemCache.get(item.id); if (cached) data.items[item.id] = cached;
      const known = this.fingerprints.get(item.id); if (known?.settled) data.fingerprints[item.id] = known.value;
      const summary = this.signatures.get(item.revision); if (summary) data.signatures[item.revision] = summary;
      const listing = this.invocations.get(item.revision); if (listing) data.invocations[item.revision] = listing;
    }
    try { writeJson(path.join(this.local, 'library-cache.json'), data); } catch { /* Only a cache: the next start reads a little more. */ }
  }
  search(query: string, includeArchived = false) {
    if (this.stale || this.deferred.size) this.refresh(false);
    const ids = query.trim() ? new Set(this.index.search(query)) : null;
    return this.indexedItems.filter(item => (!ids || ids.has(item.id)) && (includeArchived || !['archived', 'rejected'].includes(item.status)));
  }
  /**
   * Ranked search: best matches first (descriptions count too), a typo-tolerant fallback on titles and
   * tags when nothing matches exactly (`close`), and `total` so a capped list can say how much it left out.
   */
  rankedSearch(query: string, options: { archived?: boolean; limit?: number } = {}) {
    if (this.stale || this.deferred.size) this.refresh(false);
    const shown = (item: Item) => options.archived || !['archived', 'rejected'].includes(item.status);
    let items: Item[], close = false;
    if (!query.trim()) items = this.indexedItems.filter(shown);
    else {
      const byId = new Map(this.indexedItems.map(item => [item.id, item]));
      items = this.index.search(query, true).flatMap(id => { const item = byId.get(id); return item && shown(item) ? [item] : []; });
      if (!items.length) { items = closeMatches(query, this.indexedItems.filter(shown)); close = items.length > 0; }
    }
    return { items: options.limit ? items.slice(0, options.limit) : items, total: items.length, close };
  }
  /** Every revision of an item, newest first, through the recent-revisions cache: an open item page asks for this on every refresh. */
  private revisionHistory(id: string) {
    const read = (dir: string, present: boolean) => !present ? [] : fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.name.endsWith('.json')).flatMap(entry => {
      try { invariant(!entry.isSymbolicLink(), 'SYMLINK_REJECTED', `Linked record: ${entry.name}`); const file = path.join(dir, entry.name); return [this.readRevision(file, fs.statSync(file))]; }
      catch (error) { this.warnings.push(`${entry.name}: ${error instanceof Error ? error.message : error}`); return []; }
    });
    const canonical = path.join(this.itemDir(id), 'revisions'), archived = path.join(this.local, 'private-revisions', id);
    const legacy = fs.existsSync(archived); if (legacy) noLinks(archived);
    return [...read(canonical, Boolean(this.guard(canonical))), ...read(archived, legacy)].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  /**
   * Where items came from on this machine. The shared source of an imported item is only its folder name (see privacy.ts), so
   * two skills with one name read the same; the full source kept privately at import tells them apart. Items without one are left out.
   */
  origins(input: unknown): Record<string, string> {
    const { ids } = z.object({ ids: z.array(idSchema).max(5000) }).parse(input);
    const result: Record<string, string> = {};
    for (const id of new Set(ids)) {
      const folder = path.join(this.local, 'private-sources', id);
      let newest: { at: number; source: string } | null = null;
      try {
        for (const name of fs.readdirSync(folder)) {
          const file = path.join(folder, name), at = fs.statSync(file).mtimeMs, source = (readJson(file) as { source?: unknown }).source;
          if (typeof source === 'string' && source && (!newest || at > newest.at)) newest = { at, source };
        }
      } catch { /* Nothing private recorded for this item on this machine. */ }
      if (newest) result[id] = newest.source;
    }
    return result;
  }
  detail(id: string): ItemDetail {
    const item = this.getItem(id), revision = this.getRevision(id);
    const group = this.duplicateGroups().find(g => g.ids.includes(id));
    const byId = new Map(this.indexedAllItems.map(i => [i.id, i]));
    const duplicates = (group?.ids ?? []).filter(other => other !== id).flatMap(other => byId.get(other) ?? []);
    // Copies merged into this item count toward its use, as they do in the snapshot's usage.
    const merged = new Set(this.indexedAllItems.filter(i => i.mergedInto && this.mergedTarget(i.id) === id).map(i => i.id));
    // Records come from the per-item index of each cached folder: no record file is read unless it changed.
    const observations = [id, ...merged].flatMap(owner => this.forItem(this.observationRecords, owner));
    return { analyses: this.analyses(id), scores: this.scores(id), item, revision, revisions: this.revisionHistory(id), approvals: this.forItem(this.approvalRecords, id).filter(a => !a.revokedAt), trials: this.forItem(this.trialRecords, id).filter(t => !t.deletedAt), observations, validation: validateContent(revision), duplicates };
  }
  /** Where a copy merged by consolidation went, following later merges; null for anything not in the trash as a merged copy. */
  mergedTarget(id: string): string | null {
    let at = id, target: string | null = null;
    for (let hops = 0; hops < 20; hops++) {
      let item: Item; try { item = this.getItem(at); } catch { return target; }
      if (!item.deletedAt || !item.mergedInto) return target;
      target = at = item.mergedInto;
    }
    return target;
  }
  private distinctFile() { return path.join(this.canonical, 'distinct.json'); }
  /** Pairs of items marked as not duplicates. An unreadable file counts as none and is reported. */
  distinctPairs(): [string, string][] {
    const file = this.distinctFile();
    if (!fs.existsSync(file)) return [];
    try { return distinctSchema.parse(readJson(file)).pairs; } catch (error) { this.warnings.push(`distinct.json: ${error instanceof Error ? error.message : error}`); return []; }
  }
  /** Likely duplicates among live items, from the cached revision summaries. Recomputed only when items or distinct pairs change. */
  duplicateGroups(): DuplicateGroup[] {
    if (this.stale) this.refresh(false);
    let stamp = 'none'; try { const s = fs.statSync(this.distinctFile()); stamp = `${s.size}:${s.mtimeMs}`; } catch { /* No pairs marked. */ }
    const key = `${this.generation}:${stamp}`;
    if (this.duplicateCache?.key !== key) this.duplicateCache = { key, groups: duplicateGroups(this.indexedItems, this.indexedSignatures, distinctKeys(this.distinctPairs())) };
    return this.duplicateCache.groups;
  }
  /**
   * Marks items as not duplicates of one another (every pair among them), or takes that back with `distinct: false`. Stored in
   * the library so the mark follows the user to other machines; it changes no item.
   */
  markDistinct(input: unknown) {
    const data = z.object({ ids: z.array(idSchema).min(2).max(50), distinct: z.boolean().default(true) }).parse(input);
    const ids = [...new Set(data.ids)]; invariant(ids.length >= 2, 'INVALID_INPUT', 'Name at least two different items.');
    return this.mutate(() => {
      const titles = ids.map(id => this.getItem(id).title);
      const pairs = new Map(this.distinctPairs().map(([a, b]) => { const pair = (a < b ? [a, b] : [b, a]) as [string, string]; return [pair.join(':'), pair]; }));
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
        const pair = (ids[i] < ids[j] ? [ids[i], ids[j]] : [ids[j], ids[i]]) as [string, string];
        if (data.distinct) pairs.set(pair.join(':'), pair); else pairs.delete(pair.join(':'));
      }
      writeJson(this.distinctFile(), distinctSchema.parse({ schemaVersion: 1, pairs: [...pairs.values()].sort((x, y) => x[0].localeCompare(y[0]) || x[1].localeCompare(y[1])) }));
      const names = titles.map(t => `“${t}”`).join(', ');
      this.record('organised', data.distinct ? `Marked ${names} as not duplicates` : `Marked ${names} as possible duplicates again`, null);
      return { ids, distinct: data.distinct };
    }, undefined, false);
  }
  /**
   * Consolidation: keeps one copy and moves the others to the trash, marked as merged into it. The kept item may take the text
   * and bundled files of another copy, and its tags and collection are chosen; a changed text or tags save one new, unapproved
   * revision ("Consolidated from …"). It absorbs the others' favourite, their desired installs, and (through `mergedInto`) their
   * use and their installed copies on this machine. Approvals and tests stay with the items they were about; nothing is approved.
   * Every item must still be at the revision the caller saw. Returns what `unconsolidate` needs to put everything back.
   */
  consolidate(input: unknown) {
    const data = z.object({ keep: idSchema, expect: hashSchema, merge: z.array(z.object({ id: idSchema, expect: hashSchema })).min(1).max(20),
      content: idSchema.optional(), tags: z.array(z.string().trim().min(1).max(60)).max(30).optional(), collection: z.string().optional(), summary: z.string().trim().max(500).optional() }).parse(input);
    const ids = [data.keep, ...data.merge.map(m => m.id)];
    invariant(new Set(ids).size === ids.length, 'INVALID_INPUT', 'List each item once, and not the kept one among those merged.');
    invariant(!data.content || ids.includes(data.content), 'INVALID_INPUT', 'Take the text from one of the copies being consolidated.');
    if (data.collection?.trim()) collectionPath(data.collection);
    return this.mutate(() => {
      const fresh = (id: string, expect: string) => {
        const item = this.reconcileItem(id);
        invariant(!item.deletedAt, 'ITEM_DELETED', `“${item.title}” is in the trash. Restore it first, or leave it out.`);
        invariant(item.revision === expect, 'REVISION_CONFLICT', `“${item.title}” changed since you opened this. Review the copies again.`);
        return item;
      };
      const kept = fresh(data.keep, data.expect), merged = data.merge.map(m => fresh(m.id, m.expect));
      invariant(merged.every(m => m.kind === kept.kind), 'NOT_DUPLICATES', 'Only items of the same kind can be consolidated.');
      invariant(kept.kind !== 'source', 'NOT_DUPLICATES', 'Sources cannot be consolidated: what was made from each points back at it.');
      const approved = this.approvals().some(a => a.itemId === kept.id && a.revision === kept.revision && a.trust === 'local');
      const from = data.content && data.content !== kept.id ? this.getRevision(data.content) : null;
      const next = authoringSchema.parse({ ...this.authoring(kept.id), ...(from ? { content: from.content, files: from.files, description: from.description } : {}),
        tags: data.tags ?? defaultTags(kept, merged, approved), collection: data.collection === undefined ? kept.collection : this.filedName(data.collection) });
      validateContent(next);
      const names = merged.map(m => `“${m.title}”`).join(', '), summary = data.summary || `Consolidated from ${names}`;
      let current = kept, revised = false;
      if (!this.matches(next, this.getRevision(kept.id))) { current = this.saveRevision(kept, next, summary); this.record('revised', summary, kept.id, current.revision); revised = true; }
      else if (next.collection !== kept.collection) current = this.fileItems([kept], next.collection)[0];
      const at = now(), favourite = kept.favourite || merged.some(m => m.favourite);
      if (favourite !== current.favourite) { current = { ...current, favourite, updatedAt: at }; writeJson(this.itemFile(kept.id), current); this.itemCache.delete(kept.id); }
      // Desired installs follow the kept item; what each copy had is returned so an undo can give it back.
      const installs = this.installs(), before = installs[kept.id] ?? [], moved: Installs = {};
      for (const m of merged) if (installs[m.id]) { moved[m.id] = installs[m.id]; installs[kept.id] = [...new Set([...(installs[kept.id] ?? []), ...installs[m.id]])].sort(); delete installs[m.id]; }
      if (Object.keys(moved).length) writeJson(this.installsFile(), installs);
      for (const m of merged) {
        writeJson(this.itemFile(m.id), { ...m, deletedAt: at, mergedInto: kept.id, updatedAt: at }); this.itemCache.delete(m.id);
        this.record('merged', `Merged into “${current.title}”; recoverable from Trash`, m.id, m.revision);
      }
      this.record('consolidated', `Consolidated ${names} into this item`, kept.id, current.revision);
      return { kept: current, revised, merged: merged.map(m => m.id),
        undo: { keep: kept.id, before: kept.revision, after: current.revision, status: kept.status, favourite: kept.favourite, collection: kept.collection, merged: merged.map(m => m.id), installs: { kept: before, moved } } };
    });
  }
  /**
   * Undoes a consolidation while nothing has changed since: the merged copies come back from the trash with their desired installs,
   * and the kept item returns to its earlier revision (the same hash, so its approval applies again), collection and favourite.
   * Copies changed since (restored by hand, merged elsewhere) are left alone and reported.
   */
  unconsolidate(input: unknown) {
    const install = z.enum(['codex', 'claude', 'copilot', 'codex-native']);
    const data = z.object({ keep: idSchema, before: hashSchema, after: hashSchema, status: statusSchema, favourite: z.boolean(), collection: z.string(), merged: z.array(idSchema).min(1).max(20),
      installs: z.object({ kept: z.array(install), moved: z.record(idSchema, z.array(install)) }) }).parse(input);
    return this.mutate(() => {
      const kept = this.reconcileItem(data.keep);
      invariant(!kept.deletedAt && kept.revision === data.after, 'REVISION_CONFLICT', `“${kept.title}” changed after the consolidation. Restore the merged copies from Trash instead.`);
      const restored: string[] = [], skipped: string[] = [], at = now();
      let current = kept;
      if (data.before !== data.after) {
        current = this.saveRevision(kept, authoringSchema.parse({ ...this.getRevision(kept.id, data.before), collection: data.collection ? this.filedName(data.collection) : '' }), 'Undid consolidation');
        this.record('revised', 'Undid consolidation', kept.id, current.revision);
        // Back on the earlier revision: its status returns too, approved only while an approval still names it.
        const approvedAgain = this.approvals().some(a => a.itemId === kept.id && a.revision === data.before && a.trust === 'local');
        if (data.status !== 'approved' || approvedAgain) current = { ...current, status: data.status };
      } else if (data.collection !== kept.collection) current = this.fileItems([kept], data.collection)[0];
      writeJson(this.itemFile(kept.id), { ...current, favourite: data.favourite, updatedAt: at }); this.itemCache.delete(kept.id);
      const installs = this.installs();
      if (data.installs.kept.length) installs[kept.id] = data.installs.kept; else delete installs[kept.id];
      for (const id of data.merged) {
        let item: Item; try { item = this.getItem(id); } catch { skipped.push(id); continue; }
        if (!item.deletedAt || item.mergedInto !== kept.id) { skipped.push(id); continue; }
        const { mergedInto: _gone, ...rest } = item;
        writeJson(this.itemFile(id), { ...rest, deletedAt: null, updatedAt: at }); this.itemCache.delete(id);
        if (data.installs.moved[id]) installs[id] = data.installs.moved[id];
        this.record('restored', `Restored from Trash: undid its merge into “${kept.title}”`, id, item.revision); restored.push(id);
      }
      writeJson(this.installsFile(), installs);
      return { kept: this.getItem(kept.id), restored, skipped };
    });
  }
  setMeta(input: unknown) {
    this.dirty = true;
    const data = z.object({ id: idSchema, expect: hashSchema, favourite: z.boolean().optional(), order: z.number().optional(), status: statusSchema.optional(), deleted: z.boolean().optional() }).parse(input);
    return this.mutate(() => {
      const item = this.reconcileItem(data.id); invariant(item.revision === data.expect, 'REVISION_CONFLICT', 'Reload this item before changing it.');
      // "approved" is only a status while a live approval names the current revision; that keeps undoing an archive honest without letting metadata edits grant approval.
      invariant(data.status !== 'approved' || this.approvals().some(a => a.itemId === item.id && a.revision === item.revision), 'APPROVAL_REQUIRED', 'Use Approve on the item; approval always names an exact revision.');
      const next = { ...item, ...(data.favourite === undefined ? {} : { favourite: data.favourite }), ...(data.order === undefined ? {} : { order: data.order }), ...(data.status ? { status: data.status } : {}), ...(data.deleted === undefined ? {} : { deletedAt: data.deleted ? now() : null }), updatedAt: now() };
      // A merged copy that comes back from the trash is its own item again.
      if (data.deleted === false) delete next.mergedInto;
      writeJson(this.itemFile(item.id), next); this.record(data.deleted ? 'deleted' : 'organised', data.deleted ? 'Moved to trash; recoverable' : 'Updated library organisation', item.id, item.revision); return next;
    });
  }
  /** Moves items to the trash or brings them back, all or none: each is read and checked first, and a write that fails undoes the others. Approved items stay. */
  setTrashed(ids: string[], trashed: boolean): Item[] {
    this.dirty = true;
    return this.mutate(() => {
      const items = ids.map(id => this.reconcileItem(idSchema.parse(id))), written: Item[] = [], approved = new Set(this.approvals().map(a => a.itemId));
      if (trashed) for (const item of items) invariant(!approved.has(item.id), 'ITEM_APPROVED', `“${item.title}” is approved. Withdraw its approval in Kiln first.`);
      let moved: Item[];
      try {
        moved = items.map(item => {
          const next: Item = { ...item, deletedAt: trashed ? now() : null, updatedAt: now() };
          if (!trashed) delete next.mergedInto;
          written.push(item); writeJson(this.itemFile(item.id), next); return next;
        });
      } catch (error) {
        for (const item of written) { try { writeJson(this.itemFile(item.id), item); } catch { /* The one that failed: it was never changed. */ } }
        throw error;
      }
      // Recorded once every item has moved. The log missing an entry is no reason to call the move failed.
      try { for (const item of moved) this.record(trashed ? 'deleted' : 'organised', trashed ? 'Moved to trash; recoverable' : 'Updated library organisation', item.id, item.revision); }
      catch (error) { this.warnings.push(`Activity could not be recorded: ${error instanceof Error ? error.message : error}`); }
      return moved;
    });
  }
  /** Permanently removes an item that is already in the trash, together with its approvals and experiments. Installed copies are untouched. */
  purge(input: unknown) {
    this.dirty = true;
    const data = z.object({ id: idSchema, confirm: z.literal(true) }).parse(input);
    return this.mutate(() => {
      const item = this.getItem(data.id);
      invariant(item.deletedAt, 'NOT_IN_TRASH', 'Move this item to the trash before deleting it permanently.');
      for (const approval of this.approvals(true).filter(a => a.itemId === item.id)) this.removeRecord(this.approvalRecords, approval.id);
      for (const analysis of this.analyses(item.id)) this.removeRecord(this.analysisRecords, analysis.id);
      for (const score of this.scores(item.id)) this.removeRecord(this.scoreRecords, score.id);
      for (const trial of this.trials(true).filter(t => t.itemId === item.id)) { this.removeRecord(this.trialRecords, trial.id); fs.rmSync(path.join(this.local, 'runs', trial.id), { recursive: true, force: true }); }
      const installs = this.installs(); if (installs[item.id]) { delete installs[item.id]; writeJson(this.installsFile(), installs); }
      fs.rmSync(this.itemDir(item.id), { recursive: true, force: true });
      for (const folder of ['private-revisions', 'private-sources']) fs.rmSync(path.join(this.local, folder, item.id), { recursive: true, force: true });
      this.record('purged', `Deleted “${item.title}” permanently`, null);
      return { id: item.id, title: item.title };
    });
  }
  restore(input: unknown) {
    const data = z.object({ id: idSchema, expect: hashSchema, revision: hashSchema }).parse(input);
    // Restoring brings back the content, not the folder the item was in back then.
    const revision = { ...this.getRevision(data.id, data.revision), collection: this.getItem(data.id).collection };
    return this.update({ id: data.id, expect: data.expect, summary: `Restored revision ${data.revision.slice(0, 8)}`, value: revision });
  }
  approve(input: unknown) {
    this.dirty = true;
    const data = z.object({ id: idSchema, revision: hashSchema, reviewer: z.string().trim().min(1), scope: z.string().trim().min(1), note: z.string().default(''), evidence: z.array(idSchema).default([]), waivedChecks: z.string().default('') }).parse(input);
    return this.mutate(() => {
      const item = this.reconcileItem(data.id); invariant(!item.deletedAt && item.revision === data.revision, 'REVISION_CONFLICT', 'Only the current, non-deleted revision can be approved.');
      const revision = this.getRevision(data.id, data.revision), errors = validateContent(revision);
      invariant(errors.length === 0, 'VALIDATION_FAILED', errors.join('\n'));
      const evidence = this.trials().filter(t => data.evidence.includes(t.id));
      invariant(evidence.length === data.evidence.length && evidence.every(t => t.itemId === item.id && t.revision === data.revision && t.status === 'completed'), 'INVALID_EVIDENCE', 'Evidence must be completed trials of this exact revision.');
      invariant(data.note.trim() || evidence.length, 'APPROVAL_REASON_REQUIRED', 'Add evidence or an explicit approval reason.');
      const hasTypical = evidence.some(t => t.case === 'typical' && t.judgement === 'pass');
      const hasBoundary = evidence.some(t => t.case === 'boundary' && t.judgement === 'pass');
      invariant((hasTypical && hasBoundary) || data.waivedChecks.trim(), 'CHECKS_REQUIRED', 'Link passing typical and boundary trials, or explicitly explain why these checks are waived.');
      const approval = approvalSchema.parse({ ...data, schemaVersion: 1, id: randomUUID(), itemId: item.id, createdAt: now() });
      this.writeRecord(this.approvalRecords, approval.id, approval);
      writeJson(this.itemFile(item.id), { ...item, status: 'approved', updatedAt: now() });
      this.record('approved', `Approved by ${data.reviewer}: ${data.scope}`, item.id, item.revision); return approval;
    });
  }
  /**
   * Carries an approval over a change that only turned model invocation on or off (invocation.ts): the new revision is approved
   * as `Kiln`, with the earlier approval's scope, evidence and waived checks, and `carriedFrom` naming the revision it came from.
   * Refused unless `from` is approved here and the two revisions are identical once the flag lines are taken out of both.
   */
  approveFlagChange(input: unknown) {
    const data = z.object({ id: idSchema, revision: hashSchema, from: hashSchema }).parse(input);
    return this.mutate(() => {
      const item = this.reconcileItem(data.id); invariant(!item.deletedAt && item.revision === data.revision, 'REVISION_CONFLICT', 'Only the current, non-deleted revision can be approved.');
      const previous = this.approvals().filter(a => a.itemId === item.id && a.revision === data.from && a.trust === 'local').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      invariant(previous, 'APPROVAL_REQUIRED', 'The earlier revision is not approved on this machine.');
      const revision = this.getRevision(item.id, data.revision);
      invariant(flagOnlyChange(this.getRevision(item.id, data.from), revision), 'NOT_FLAG_ONLY', 'More than the model-invocation flag changed. Review and approve this revision yourself.');
      const errors = validateContent(revision); invariant(errors.length === 0, 'VALIDATION_FAILED', errors.join('\n'));
      const approval = approvalSchema.parse({ schemaVersion: 1, id: randomUUID(), itemId: item.id, revision: data.revision, reviewer: 'Kiln', scope: previous.scope,
        note: `Only the model-invocation flag changed from approved ${data.from.slice(0, 12)}; content otherwise identical.`, evidence: previous.evidence, waivedChecks: previous.waivedChecks, createdAt: now(), trust: 'local', carriedFrom: data.from });
      this.writeRecord(this.approvalRecords, approval.id, approval);
      writeJson(this.itemFile(item.id), { ...item, status: 'approved', updatedAt: now() });
      this.record('approved', 'Approval carried over: only the model-invocation flag changed', item.id, item.revision); return approval;
    });
  }
  unapprove(input: unknown) {
    const data = z.object({ id: idSchema, revision: hashSchema }).parse(input);
    return this.mutate(() => {
      const item = this.reconcileItem(data.id);
      invariant(!item.deletedAt && item.revision === data.revision, 'REVISION_CONFLICT', 'Reload this item before changing its approval.');
      const revokedAt = now();
      for (const approval of this.approvals().filter(a => a.itemId === item.id && a.revision === data.revision)) {
        this.writeRecord(this.approvalRecords, approval.id, { ...approval, revokedAt });
      }
      const next = { ...item, status: 'captured' as const, updatedAt: revokedAt };
      writeJson(this.itemFile(item.id), next);
      this.record('unapproved', 'Approval removed for this revision', item.id, item.revision);
      return next;
    });
  }
  derive(input: unknown) {
    const data = z.object({ id: idSchema, revision: hashSchema, name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64), description: z.string().trim().min(1).max(1024), trigger: z.string().trim().min(1), inputs: z.string().trim().min(1), procedure: z.string().trim().min(1), checks: z.string().trim().min(1), limitations: z.string().trim().min(1) }).parse(input);
    const content = `---\nname: ${data.name}\ndescription: ${JSON.stringify(data.description)}\n---\n\n# ${data.name}\n\n## When to use\n${data.trigger}\n\n## Inputs\n${data.inputs}\n\n## Procedure\n${data.procedure}\n\n## Checks\n${data.checks}\n\n## Limitations\n${data.limitations}\n`;
    return this.deriveSkill({ id: data.id, revision: data.revision, content, author: 'form' });
  }
  /** Creates a new skill item from complete SKILL.md text, linked to the source revision it was shaped from. */
  deriveSkill(input: unknown) {
    const data = z.object({ id: idSchema, revision: hashSchema, content: z.string().min(1).max(2_000_000), files: z.record(z.string(), z.string()).default({}), author: z.string().default('agent') }).parse(input);
    const source = this.getRevision(data.id, data.revision);
    const name = skillName({ content: data.content } as Revision) || source.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64) || 'new-skill';
    const item = this.create({ ...source, kind: 'skill', title: name, content: data.content, files: data.files, source: `kiln:${source.itemId}@${source.hash}` }, undefined, false);
    return this.mutate(() => {
      const updated = { ...item, origin: { itemId: source.itemId, revision: source.hash } };
      writeJson(this.itemFile(item.id), updated); this.record('derived', `Created draft skill from “${source.title}” (${data.author})`, item.id, item.revision); return updated;
    });
  }
  /** Creates any item from authoring fields and links it to the source revision it was distilled from. */
  createFrom(input: unknown) {
    const data = z.object({ id: idSchema, revision: hashSchema, item: authoringSchema, author: z.string().default('agent') }).parse(input);
    const source = this.getRevision(data.id, data.revision);
    const item = this.create(data.item, undefined, false);
    return this.mutate(() => {
      const updated = { ...item, origin: { itemId: source.itemId, revision: source.hash } };
      writeJson(this.itemFile(item.id), updated); this.record('derived', `Created “${item.title}” from “${source.title}” (${data.author})`, item.id, item.revision); return updated;
    });
  }
  prepareTrial(input: unknown) {
    const data = z.object({ id: idSchema, revision: hashSchema, provider: z.enum(['codex', 'claude', 'manual']), mode: z.enum(['manual','codex']).default('manual'), variables: z.record(z.string(), z.string()).default({}), task: z.string().trim().min(1), rubric: z.array(z.string().trim().min(1)).min(1), case: z.enum(['typical', 'boundary']), workspace: z.string().default(''), retainInput: z.boolean().default(false), agentVersion: z.string().default('unknown'), model: z.string().default('reported by official client') }).parse(input);
    return this.mutate(() => {
      const revision = this.getRevision(data.id, data.revision);
      const resolved = resolveVariables(revision.content, data.variables);
      const trial = trialSchema.parse({ schemaVersion: 1, id: randomUUID(), itemId: data.id, revision: data.revision, provider: data.provider, mode: data.mode, variables: data.retainInput ? data.variables : {}, task: data.retainInput ? data.task : 'Private input retained in local run folder', rubric: data.rubric, case: data.case, workspace: 'Local run folder (machine-private)', machine: 'local', permissionProfile: 'Official client defaults; user controls approvals', agentVersion: data.agentVersion, model: data.model, status: 'prepared', judgement: null, note: '', outputReference: '', createdAt: now(), completedAt: null });
      const folder = path.join(this.local, 'runs', trial.id); fs.mkdirSync(folder);
      const handoff = `${resolved}\n\n## Representative task\n${data.task}\n\n## Evaluation rubric\n${data.rubric.map(r => `- ${r}`).join('\n')}\n`;
      atomicWrite(path.join(folder, 'prompt.md'), handoff);
      writeJson(path.join(folder, 'environment.json'), { variables: data.variables, task: data.task, requestedWorkspace: data.workspace, revision: data.revision, provider: data.provider, authentication: 'Use the official client login', permissionProfile: trial.permissionProfile });
      this.writeRecord(this.trialRecords, trial.id, trial);
      const item = this.getItem(data.id); if (item.revision === data.revision && item.status === 'captured') { this.dirty = true; writeJson(this.itemFile(item.id), { ...item, status: 'testing' }); }
      this.record('trial_prepared', data.mode === 'codex' ? `Started a ${agentLabel(data.provider)} CLI experiment` : 'Prepared manual agent handoff; execution not yet observed', item.id, data.revision);
      this.observeUnlocked({ schemaVersion: 1, eventId: `${trial.id}-prepared`, itemId: item.id, revision: data.revision, kind: 'test_prepared', source: 'kiln', confidence: 'observed', sessionId: trial.id, occurredAt: now() });
      return { trial, folder, prompt: handoff };
    });
  }
  deleteTrial(input: unknown) {
    const { id } = z.object({ id: idSchema }).parse(input);
    return this.mutate(() => {
      const trial = this.trials(true).find(t => t.id === id);
      invariant(trial, 'TRIAL_NOT_FOUND', 'Trial not found.');
      if (trial.deletedAt) return trial;
      const deleted = { ...trial, deletedAt: now() };
      this.writeRecord(this.trialRecords, id, deleted);
      // A human judgement of this experiment goes with it, so it no longer counts as approval evidence.
      for (const review of this.trials().filter(t => t.outputReference === `review-of:${id}`)) this.writeRecord(this.trialRecords, review.id, { ...review, deletedAt: deleted.deletedAt });
      this.record('trial_deleted', 'Experiment deleted from the trial lists; historical evidence retained', trial.itemId, trial.revision);
      return deleted;
    });
  }
  finishTrial(input: unknown) {
    const data = z.object({ id: idSchema, judgement: z.enum(['pass', 'fail', 'uncertain']), note: z.string().trim().min(1), output: z.string().max(2_000_000).default(''), outputReference: z.string().max(2000).default(''), cancel: z.boolean().default(false) }).parse(input);
    return this.mutate(() => {
      const trial = this.trials().find(t => t.id === data.id); invariant(trial, 'TRIAL_NOT_FOUND', 'Trial not found.');
      invariant(trial.status === 'prepared', 'TRIAL_CLOSED', 'A completed trial is immutable. Prepare another trial to run again.');
      invariant(data.cancel || data.output.trim() || data.outputReference.trim(), 'OUTPUT_REQUIRED', 'Attach output or a transcript reference.');
      if (data.output) atomicWrite(path.join(this.local, 'runs', trial.id, 'output.md'), data.output);
      if (data.outputReference) writeJson(path.join(this.local, 'runs', trial.id, 'output-reference.json'), { reference: data.outputReference });
      const updated = { ...trial, judgement: data.cancel ? null : data.judgement, note: data.note, status: data.cancel ? 'cancelled' as const : 'completed' as const, outputReference: data.output || data.outputReference ? `local-run:${trial.id}` : '', completedAt: now() };
      this.writeRecord(this.trialRecords, trial.id, updated);
      this.record(data.cancel ? 'trial_cancelled' : 'trial_completed', data.cancel ? 'Handoff cancelled; any independently running agent must be stopped in its own window' : `${trial.mode === 'codex' ? `${agentLabel(trial.provider)} assessment` : 'Human judgement'}: ${data.judgement}`, trial.itemId, trial.revision);
      if (!data.cancel) this.observeUnlocked({ schemaVersion: 1, eventId: `${trial.id}-completed`, itemId: trial.itemId, revision: trial.revision, kind: 'test_completed', source: 'kiln', confidence: 'observed', sessionId: trial.id, occurredAt: now() });
      return updated;
    });
  }
  /**
   * The user's own verdict on an agent experiment of the current revision. It is stored as a separate, completed manual
   * trial (`outputReference: review-of:<agent trial>`), so the agent assessment stays untouched and the two remain distinct; it counts
   * as approval evidence like any manual trial. A newer verdict on the same experiment replaces the older one, which is kept as deleted.
   */
  judgeTrial(input: unknown) {
    const data = z.object({ id: idSchema, judgement: z.enum(['pass', 'fail']), note: z.string().trim().max(2000).default('') }).parse(input);
    return this.mutate(() => {
      const reviewed = this.trials().find(t => t.id === data.id); invariant(reviewed, 'TRIAL_NOT_FOUND', 'Experiment not found.');
      invariant(reviewed.mode === 'codex' && reviewed.status === 'completed', 'TRIAL_NOT_REVIEWABLE', 'Only a completed agent experiment can be marked as passed or failed.');
      const item = this.reconcileItem(reviewed.itemId);
      invariant(!item.deletedAt && item.revision === reviewed.revision, 'REVISION_CONFLICT', 'This experiment tested an earlier revision. Re-test the current revision before judging it.');
      const reference = `review-of:${reviewed.id}`, at = now();
      for (const earlier of this.trials().filter(t => t.outputReference === reference)) this.writeRecord(this.trialRecords, earlier.id, { ...earlier, deletedAt: at });
      const label = agentLabel(reviewed.provider), verdict = data.judgement === 'pass' ? 'passed' : 'failed';
      const trial = trialSchema.parse({ schemaVersion: 1, id: randomUUID(), itemId: item.id, revision: reviewed.revision, provider: 'manual', mode: 'manual', variables: {}, task: `Human review of the ${label} experiment`, rubric: reviewed.rubric, case: reviewed.case, workspace: 'Local run folder (machine-private)', machine: 'local', permissionProfile: 'Human review; no agent run', agentVersion: 'n/a', model: 'human', status: 'completed', judgement: data.judgement, note: data.note || `Marked as ${verdict} after reviewing the ${label} experiment.`, outputReference: reference, createdAt: at, completedAt: at });
      this.writeRecord(this.trialRecords, trial.id, trial);
      this.record('trial_completed', `Human judgement: ${data.judgement} (reviewed the ${label} assessment)`, item.id, item.revision);
      return trial;
    });
  }
  observe(input: unknown) { return this.mutate(() => this.observeUnlocked(observationSchema.parse(input)), undefined, false); }
  private observeUnlocked(event: Observation) {
    const file = path.join(this.local, 'observations', `${digest({ source: event.source, id: event.eventId })}.json`);
    if (fs.existsSync(file)) return { duplicate: true };
    writeJson(file, event); this.observationRecords.forget(path.basename(file)); return { duplicate: false };
  }
  enroll(input: unknown) {
    const data = standardTargetSchema.omit({ id: true, machine: true }).parse(input);
    invariant(!data.skillFolder || data.provider === 'codex', 'INVALID_TARGET', 'The Codex-specific folder belongs to a Codex environment.');
    invariant(path.isAbsolute(data.root) && fs.statSync(data.root).isDirectory(), 'INVALID_PATH', 'Choose an existing absolute target folder.'); noLinks(data.root);
    invariant(!path.resolve(data.root).startsWith(path.resolve(this.canonical)), 'INVALID_TARGET', 'The canonical library cannot also be a deployment target.');
    return this.mutate(() => {
      const existing = this.targets().find(t => path.resolve(t.root).toLowerCase() === path.resolve(data.root).toLowerCase() && t.provider === data.provider && t.scope === data.scope && t.skillFolder === data.skillFolder);
      if (existing) return existing;
      const target = targetSchema.parse({ ...data, id: randomUUID(), machine: 'local' }); this.writeRecord(this.targetRecords, target.id, target); return target;
    });
  }
  private destinationRoots(home: string, projects: string[]) {
    return { home, library: this.root, privateRoot: path.dirname(this.local), projects: [...projects, ...this.targets().filter(t => t.scope === 'project').map(t => t.root)] };
  }
  checkDestination(input: unknown, home = process.env.KILN_HOME ?? os.homedir(), projects: string[] = []) {
    return checkDestination(input, this.destinationRoots(home, projects));
  }
  prepareDestinations(input: unknown, home = process.env.KILN_HOME ?? os.homedir(), projects: string[] = []) {
    return this.mutate(() => {
      const targets = this.targets();
      const selected = resolveDestinations(input, this.destinationRoots(home, projects), targets);
      for (const target of selected) if (!targets.some(t => t.id === target.id)) this.writeRecord(this.targetRecords, target.id, target);
      return selected.map(t => t.id);
    }, undefined, false);
  }
  /** Forgets an enrolled environment. Files already installed there stay as they are; their receipts become historical. */
  removeTarget(input: unknown) {
    const data = z.object({ id: idSchema, confirm: z.literal(true) }).parse(input);
    return this.mutate(() => {
      const target = this.targets().find(t => t.id === data.id); invariant(target, 'TARGET_NOT_ENROLLED', 'This environment is not enrolled.');
      this.removeRecord(this.targetRecords, target.id);
      this.record('target_removed', `Stopped managing ${target.name}; installed files were left in place`);
      return target;
    }, undefined, false);
  }
  private installsFile() { return path.join(this.canonical, 'installs.json'); }
  /** Desired personal installs by item, shared through the repository. */
  installs(): Installs {
    const file = this.installsFile();
    if (!fs.existsSync(file)) return {};
    try { return z.record(idSchema, z.array(z.enum(['codex', 'claude', 'copilot', 'codex-native']))).parse(readJson(file)); } catch (error) { this.warnings.push(`installs.json: ${error instanceof Error ? error.message : error}`); return {}; }
  }
  setInstall(itemId: string, provider: ProviderId | 'codex-native', desired: boolean) {
    const installs = this.installs(); const current = new Set(installs[itemId] ?? []);
    if (desired) current.add(provider); else current.delete(provider);
    if (current.size) installs[itemId] = [...current].sort(); else delete installs[itemId];
    writeJson(this.installsFile(), installs); return installs;
  }
  settings(): Settings {
    const file = path.join(this.local, 'settings.json');
    const exists = fs.existsSync(file), previous = z.record(z.string(), z.unknown()).parse(exists ? readJson(file) : {});
    const stored = settingsSchema.parse(previous);
    if (previous.defaultsVersion !== 1) {
      if (!previous.codexModel && !previous.codexEffort) { stored.codexModel = 'gpt-6.1-sol'; stored.codexEffort = 'xhigh'; }
      if ((!previous.commitModel || previous.commitModel === 'gpt-5.6-luna') && (!previous.commitEffort || previous.commitEffort === 'medium')) { stored.commitModel = 'gpt-6-luna'; stored.commitEffort = 'low'; }
      if (exists) writeJson(file, { ...previous, ...stored, defaultsVersion: 1 });
    }
    // Unknown types (from a newer or older build) are ignored; turning every type off is read as the default, all on.
    stored.distillOff = activeExclusions(stored.distillOff);
    // Settings files from 0.22.0 may still hold an `experiments` map; those features are permanent now, so the key is ignored and dropped on the next save.
    return stored;
  }
  /** Every collection in sidebar order, subfolders after their parent. Custom names come from workbench.json; the rest from the items filed in them. */
  collections(items = this.listItems()) {
    const config = readJson(path.join(this.canonical, 'workbench.json')) as { collections?: string[] };
    return collectionTree([...(config.collections ?? []), ...items.map(i => i.collection)]);
  }
  private saveCollectionNames(names: string[]) {
    const file = path.join(this.canonical, 'workbench.json'), config = readJson(file) as Record<string, unknown>;
    const lower = new Set<string>(), unique = collectionTree(names).filter(name => !lower.has(name.toLowerCase()) && lower.add(name.toLowerCase()));
    writeJson(file, { ...config, collections: unique }); return unique;
  }
  /** An existing collection spelled the same apart from case wins, level by level, so "game design/puzzles" joins "Game Design". */
  private existingSpelling(name: string, names = this.collections(this.listItems(true))) {
    const known = new Map(names.map(n => [n.toLowerCase(), n]));
    let result = '';
    for (const part of name ? name.split('/') : []) { const next = result ? `${result}/${part}` : part; result = known.get(next.toLowerCase()) ?? next; }
    return result;
  }
  /** A typed collection as it is stored: levels trimmed, an existing spelling reused, '' for unfiled. */
  private filedName(collection: string) { return collection.trim() ? this.existingSpelling(collectionPath(collection)) : ''; }
  /** Files items under `collection` ('' leaves them unfiled). Only item.json changes: revisions, approvals and installs are untouched. */
  private fileItems(items: Item[], collection: string, note = (from: string) => from ? `Moved from “${from}” to ${collection ? `“${collection}”` : 'no collection'}` : `Filed in “${collection}”`) {
    return items.map(item => {
      if (item.collection === collection) return item;
      const next = { ...item, collection, updatedAt: now() };
      writeJson(this.itemFile(item.id), next); this.itemCache.delete(item.id);
      this.record('organised', note(item.collection), item.id, item.revision); return next;
    });
  }
  /** Adds an empty collection, or a subfolder when the name contains "/". Its parents appear with it. */
  createCollection(input: unknown) {
    const name = collectionPath(z.object({ name: z.string() }).parse(input).name);
    return this.mutate(() => {
      const names = this.collections();
      invariant(!names.some(n => n.toLowerCase() === name.toLowerCase()), 'DUPLICATE_COLLECTION', `A collection called “${name}” already exists.`);
      const spelled = this.existingSpelling(name, names);
      this.saveCollectionNames([...names, spelled]); this.record('collection_created', `Created the “${spelled}” collection`);
      return { name: spelled, collections: this.collections() };
    });
  }
  /**
   * Moves items into a collection, or out of every collection with an empty name. Organising never makes a revision, so approved
   * items stay approved and installed copies keep matching.
   */
  moveItems(input: unknown) {
    const value = z.object({ ids: z.array(idSchema).min(1).max(10_000), collection: z.string() }).parse(input);
    invariant(new Set(value.ids).size === value.ids.length, 'INVALID_INPUT', 'List each item once.');
    if (value.collection.trim()) collectionPath(value.collection);
    return this.mutate(() => {
      const collection = this.filedName(value.collection);
      const items = value.ids.map(id => this.reconcileItem(id));
      const moved = this.fileItems(items, collection).filter((item, index) => item !== items[index]);
      return { collection, moved: moved.map(i => i.id) };
    });
  }
  /**
   * Renames a collection everywhere: the sidebar list, its subfolders, and every item in them, trashed ones included. A path moves
   * it: "Puzzles" → "Game Design/Puzzles" makes it a subfolder. Items keep their revisions and approvals.
   */
  renameCollection(input: unknown) {
    const raw = z.object({ from: z.string(), to: z.string() }).parse(input);
    const value = { from: collectionPath(raw.from), to: collectionPath(raw.to) };
    invariant(value.from !== value.to, 'SAME_NAME', 'Choose a different name.');
    return this.mutate(() => {
      const { to, moved } = this.relocateCollection(value.from, value.to);
      this.record('collection_renamed', `Renamed the “${value.from}” collection to “${to}”${moved.length ? ` (${moved.length} item${moved.length === 1 ? '' : 's'})` : ''}`);
      return { from: value.from, to, moved };
    });
  }
  /** Renaming without the lock or the activity entry, so a move can rename and reorder in one mutation. The list keeps its order. */
  private relocateCollection(from: string, target: string) {
    const all = this.collections(this.listItems(true));
    invariant(all.includes(from), 'COLLECTION_NOT_FOUND', `There is no collection called “${from}”.`);
    const remaining = all.filter(name => !isWithin(name, from));
    invariant(!remaining.some(name => name.toLowerCase() === target.toLowerCase()), 'DUPLICATE_COLLECTION', `A collection called “${target}” already exists.`);
    const to = this.existingSpelling(target, remaining);
    const moved: string[] = [];
    for (const item of this.listItems(true).filter(i => isWithin(i.collection, from))) {
      const destination = relocate(item.collection, from, to);
      this.fileItems([this.reconcileItem(item.id)], destination, was => `Moved from “${was}” to “${destination}”`); moved.push(item.id);
    }
    this.saveCollectionNames(this.collections().map(name => relocate(name, from, to)));
    return { to, moved };
  }
  /**
   * Drag and drop in one step: puts a collection inside `parent` ('' for the top level), before its sibling `before` or last.
   * A new parent renames it, taking subfolders and items along; either way the saved order changes so it shows where it was dropped.
   */
  moveCollection(input: unknown) {
    const raw = z.object({ name: z.string(), parent: z.string(), before: z.string().nullish() }).parse(input);
    const name = collectionPath(raw.name), parent = raw.parent.trim() ? collectionPath(raw.parent) : '', before = raw.before?.trim() ? collectionPath(raw.before) : null;
    invariant(!isWithin(parent.toLowerCase(), name.toLowerCase()), 'INVALID_COLLECTION', `“${name}” cannot go inside itself.`);
    return this.mutate(() => {
      const all = this.collections(this.listItems(true)), spelled = this.existingSpelling(parent, all);
      invariant(all.includes(name), 'COLLECTION_NOT_FOUND', `There is no collection called “${name}”.`);
      invariant(!parent || all.includes(spelled), 'COLLECTION_NOT_FOUND', `There is no collection called “${parent}”.`);
      invariant(!before || (all.includes(before) && parentOf(before) === spelled && !isWithin(before, name)), 'INVALID_COLLECTION', `“${before}” is not a folder next to where “${name}” is going.`);
      const target = spelled ? `${spelled}/${leafOf(name)}` : leafOf(name);
      const { to, moved } = target === name ? { to: name, moved: [] as string[] } : this.relocateCollection(name, target);
      this.saveCollectionNames(placeCollection(this.collections(), to, before));
      if (to !== name) this.record('collection_renamed', `Moved the “${name}” collection to ${spelled ? `“${spelled}”` : 'the top level'}${moved.length ? ` (${moved.length} item${moved.length === 1 ? '' : 's'})` : ''}`);
      return { from: name, to, moved, collections: this.collections() };
    });
  }
  /** Replaces the custom collection list, which sets the sidebar order. Collections that still hold items stay listed regardless. */
  saveCollections(input: unknown) {
    const value = z.object({ names: z.array(z.string()).max(500) }).parse(input);
    const names = value.names.map(collectionPath);
    invariant(new Set(names.map(n => n.toLowerCase())).size === names.length, 'DUPLICATE_COLLECTION', 'Collection names must be unique.');
    return this.mutate(() => this.saveCollectionNames(names));
  }
  /**
   * Removes a collection and its subfolders from the sidebar. `items: 'keep'` moves everything up one level, subfolders included:
   * items directly in a top-level collection become unfiled, and no revision or approval changes. `items: 'trash'` moves the
   * items to the trash instead; they keep the name, so restoring one brings the collection back.
   */
  deleteCollection(input: unknown) {
    const raw = z.object({ name: z.string(), confirm: z.literal(true), items: z.enum(['keep', 'trash']) }).parse(input);
    const name = collectionPath(raw.name), parent = parentOf(name);
    return this.mutate(() => {
      const all = this.collections(this.listItems(true));
      invariant(all.includes(name), 'COLLECTION_NOT_FOUND', `There is no collection called “${name}”.`);
      const remaining = all.filter(n => !isWithin(n, name)), within = (i: Item) => isWithin(i.collection, name);
      const trashed: string[] = [], moved: string[] = [];
      if (raw.items === 'trash') {
        for (const item of this.listItems().filter(within).map(i => this.reconcileItem(i.id))) {
          writeJson(this.itemFile(item.id), { ...item, deletedAt: now(), updatedAt: now() }); this.itemCache.delete(item.id);
          this.record('deleted', `Moved to trash with the “${name}” collection; recoverable`, item.id, item.revision); trashed.push(item.id);
        }
      } else {
        // Trashed items move too, or restoring one would bring the deleted collection back.
        for (const item of this.listItems(true).filter(within)) {
          const destination = this.existingSpelling(relocate(item.collection, name, parent), remaining);
          this.fileItems([this.reconcileItem(item.id)], destination, from => `Moved from “${from}” to ${destination ? `“${destination}”` : 'no collection'} when “${name}” was deleted`); moved.push(item.id);
        }
      }
      const names = this.collections().filter(n => raw.items === 'keep' || !isWithin(n, name)).map(n => this.existingSpelling(relocate(n, name, parent), remaining));
      this.saveCollectionNames(names);
      const count = (n: number) => `${n} item${n === 1 ? '' : 's'}`;
      this.record('collection_deleted', trashed.length ? `Deleted the “${name}” collection; ${count(trashed.length)} moved to the trash` : moved.length ? `Deleted the “${name}” collection; ${count(moved.length)} moved to ${parent ? `“${parent}”` : 'no collection'}` : `Deleted the empty “${name}” collection`);
      return { name, items: raw.items, to: parent, trashed, moved };
    });
  }
  reorderItems(input: unknown) {
    this.dirty = true;
    const value = z.object({ ids: z.array(idSchema).max(10_000) }).parse(input);
    invariant(new Set(value.ids).size === value.ids.length, 'INVALID_ORDER', 'List each item once.');
    return this.mutate(() => {
      const items = value.ids.map(id => this.getItem(id));
      items.forEach((item, order) => writeJson(this.itemFile(item.id), { ...item, order })); return { reordered: items.length };
    });
  }
  /** Merge a validated patch in the worker, in the same synchronous step as the write. */
  saveSettings(input: unknown, library = this.canonical) {
    invariant(library === this.canonical, 'LIBRARY_CHANGED', 'The library changed meanwhile.');
    const current = this.settings();
    const value = savedSettingsSchema.parse({ ...current, ...z.record(z.string(), z.unknown()).parse(input) });
    // Keep keys and entry types from newer builds. Only the obsolete 0.22.0 experiments map is dropped.
    const { experiments: _dropped, ...kept } = this.settingsFile();
    const distillOff = Array.isArray(kept.distillOff) && JSON.stringify(value.distillOff) === JSON.stringify(current.distillOff)
      ? kept.distillOff : mergeExclusions(kept.distillOff, value.distillOff);
    writeJson(path.join(this.local, 'settings.json'), { ...kept, ...value, distillOff, defaultsVersion: 1 });
    return this.settings();
  }
  private settingsFile(): Record<string, unknown> {
    const file = path.join(this.local, 'settings.json');
    return fs.existsSync(file) ? z.record(z.string(), z.unknown()).parse(readJson(file)) : {};
  }
  /** Cloud reads never migrate or validate unrelated settings. */
  syncedPreferences() {
    return this.preferenceValues(this.settingsFile());
  }
  private preferenceValues(stored: Record<string, unknown>) {
    return { library: this.canonical, theme: themeSetting.default('dark').parse(stored.theme), distillOff: activeExclusions(localExclusions.parse(stored.distillOff)) };
  }
  /**
   * Writes preferences that came from Kiln Cloud: only `theme` and `distillOff`, and only those named in `values`, each only while
   * it is still what the caller last read here (`expect`), so a change made on this machine meanwhile is never overwritten.
   * Every other key in settings.json, known to this build or not, stays exactly as it is.
   */
  applySyncedPreferences(input: unknown) {
    const distillOff = z.array(z.enum(entryTypes)).max(entryTypes.length - 1)
      .refine(off => JSON.stringify(off) === JSON.stringify(knownExclusions(off)), 'List each entry type once, in order.');
    const fields = z.strictObject({ theme: themeSetting.optional(), distillOff: distillOff.optional() });
    const { library, values, expect, cancelled } = z.strictObject({
      library: z.string().min(1).max(4096), values: fields, expect: fields,
      cancelled: z.instanceof(SharedArrayBuffer).refine(buffer => buffer.byteLength === Int32Array.BYTES_PER_ELEMENT).optional(),
    }).parse(input);
    // Written for exactly the library the caller synced for: a switch meanwhile never lands another library's value here.
    invariant(library === this.canonical, 'LIBRARY_CHANGED', 'The library changed meanwhile.');
    const next = this.settingsFile(), current = this.preferenceValues(next);
    invariant(values.theme !== undefined || values.distillOff !== undefined, 'INVALID_SETTINGS', 'Nothing to apply.');
    if (values.theme !== undefined) invariant(expect.theme !== undefined && expect.theme === current.theme, 'PREFERENCE_CHANGED', 'The theme changed on this machine meanwhile.');
    if (values.distillOff !== undefined) invariant(JSON.stringify(expect.distillOff) === JSON.stringify(current.distillOff), 'PREFERENCE_CHANGED', 'The distillation types changed on this machine meanwhile.');
    if (values.theme !== undefined) next.theme = values.theme;
    // Entry types this build doesn't know (kept by a newer one) stay as they were; only the known ones follow Kiln Cloud.
    if (values.distillOff !== undefined) next.distillOff = mergeExclusions(next.distillOff, values.distillOff);
    // The main process can revoke the queued apply until this point. Claim it once, just before the synchronous write.
    if (cancelled) invariant(Atomics.exchange(new Int32Array(cancelled), 0, 1) === 0, 'PREVIEW_STALE', 'This choice is out of date. Open it again.');
    writeJson(path.join(this.local, 'settings.json'), next);
    return this.preferenceValues(next);
  }
  /** Browser choice and profile stay in machine-private settings; cookies are read by yt-dlp only. */
  saveYouTubeAuth(input: unknown) {
    return this.saveSettings(youtubeAuthSchema.parse(input));
  }
  /** Which entry types distillation produces, from the Settings checkboxes. Stored as the types turned off; at least one stays on. */
  saveDistillTypes(input: unknown) {
    const { types } = z.object({ types: z.array(z.string()).max(50) }).parse(input);
    const on = entryTypes.filter(type => types.includes(type));
    invariant(on.length > 0, 'INVALID_SETTINGS', 'Keep at least one entry type for distillation.');
    return this.saveSettings({ distillOff: entryTypes.filter(type => !on.includes(type)) });
  }
  /** Forget the Git state; the next read gets it again before answering. */
  invalidateGit() { this.gitCache = undefined; this.gitGeneration++; }
  /**
   * Reads the Git state again without blocking the thread. Background Git work (commits, pushes, fetches, pulls) awaits this after
   * moving refs, so the next snapshot is current without starting Git itself.
   */
  refreshGit(): Promise<void> {
    const generation = ++this.gitGeneration;
    return Promise.all([gitStatus(this.root), isDedicatedAsync(this.root)]).then(([value, dedicated]) => {
      if (generation === this.gitGeneration) this.gitCache = { at: Date.now(), value, dedicated };
    }, () => { /* Unreadable for now: the next read tries again. */ });
  }
  /**
   * A library can publish approvals only when it has the standard layout, is a Git repository, and has a GitHub remote. `local`:
   * the person chose to use it on this machine without GitHub, and it is still a folder of Kiln's own (`localLibraryProblem`). One
   * that became a Git repository since, or took in other files, goes back to setup rather than being treated as local.
   */
  repositoryState(): RepositoryState {
    const git = this.cachedGitStatus();
    const standard = fs.existsSync(path.join(this.root, 'kiln.json'));
    const dedicated = standard && Boolean(this.gitCache?.dedicated);
    const ready = dedicated && git.attached && Boolean(git.remote);
    const local = !ready && this.usedLocally() && !localLibraryProblem(this.root, git, Boolean(this.gitCache?.dedicated));
    return { standard, dedicated, git: git.attached, remote: Boolean(git.remote), ready, ...(local ? { local: true as const } : {}) };
  }
  /** Machine-private: this library is used here without GitHub (Setup's "Start with a local library"). */
  private get libraryModeFile() { return path.join(this.local, 'library-mode.json'); }
  private usedLocally() {
    try { const value = readJson(this.libraryModeFile) as { mode?: unknown; root?: unknown }; return value.mode === 'local' && (value.root === undefined || (typeof value.root === 'string' && samePath(value.root, this.root))); }
    catch { return false; }
  }
  /** Whether this library can be used here without GitHub, from the Git state read afresh; `reason` says why not. */
  localStatus(): { available: boolean; reason: string } {
    this.invalidateGit();
    const reason = this.repositoryState().ready ? 'This library is already connected to GitHub.' : localLibraryProblem(this.root, this.cachedGitStatus(), Boolean(this.gitCache?.dedicated));
    return { available: !reason, reason };
  }
  /**
   * Starts using this library on this machine without GitHub. Drafts, approvals (approved locally) and installs work; nothing is
   * committed or pushed, and GitHub is never contacted for it. Refused for anything but a folder of Kiln's own (`localStatus`),
   * so no caller, the CLI included, can make an unrelated Git repository or skills repository a local library.
   */
  useLocally() {
    const { available, reason } = this.localStatus();
    invariant(available, 'LOCAL_LIBRARY_UNAVAILABLE', reason);
    writeJson(this.libraryModeFile, { mode: 'local', root: path.resolve(this.root), chosenAt: now() });
    return this.repositoryState();
  }
  /**
   * The Git state as last read. Only the first read (and the first after `invalidateGit`) waits for Git; after that a state older
   * than ten seconds is returned at once and read again in the background.
   */
  private cachedGitStatus() {
    if (!this.gitCache) this.gitCache = { at: Date.now(), value: gitStatusSync(this.root), dedicated: isDedicated(this.root) };
    else if (Date.now() - this.gitCache.at > 10000 && !this.gitRefresh) this.gitRefresh = this.refreshGit().finally(() => { this.gitRefresh = undefined; });
    return this.gitCache.value;
  }
  snapshot(): Snapshot {
    if (this.stale || this.deferred.size) this.refresh(false);
    const git = this.cachedGitStatus();
    const snapshot: Snapshot = { schemaVersion: 1, root: this.root, items: this.indexedAllItems, trials: this.trials(), approvals: this.approvals(), targets: this.targets(), receipts: this.receiptRecords.all(), activity: this.recentActivity(300), warnings: [...new Set(this.warnings)], collections: this.collections(this.indexedItems), git, repository: this.repositoryState(), publish: [], settings: this.settings(), installs: this.installs(), coverage: 'App actions and human-recorded trials. External agent sessions: unknown coverage.', usage: this.foldedUsage(), duplicates: this.duplicateGroups(), invocation: this.invocation(), scores: this.latestScores() };
    // What was read for it is kept for the next start (records-cache.json).
    if (this.recordsChanged()) this.persistSoon();
    return snapshot;
  }
  /** What each live skill's current revision says about model invocation, from the per-revision cache (no file is read here). */
  invocation(): Record<string, SkillListing> {
    if (this.stale) this.refresh(false);
    const result: Record<string, SkillListing> = {};
    for (const item of this.indexedItems) { const value = item.kind === 'skill' ? this.invocations.get(item.revision) : undefined; if (value) result[item.id] = value; }
    return result;
  }
  exportLibrary(destination: string) {
    invariant(path.isAbsolute(destination), 'INVALID_PATH', 'Export path must be absolute.'); noLinks(destination);
    invariant(!fs.existsSync(destination), 'FILE_EXISTS', 'Choose a new export filename.');
    return this.mutate(() => {
      // Revisions are read straight from disk: `detail()` also hunts for duplicates across the whole library, which made exporting a few hundred items quadratic.
      const mapped = new Map<string, string>();
      const items = this.listItems(true).map(item => {
        const revisions = this.revisionHistory(item.id).map(revision => {
          invariant(revisionHash(revision) === revision.hash, 'BUNDLE_TAMPERED', 'Cannot export a modified revision.');
          const safe = shareableAuthoring(revision);
          const changed = JSON.stringify(safe) !== JSON.stringify(revision);
          const hash = changed ? revisionHash(authoringSchema.parse(safe)) : revision.hash;
          mapped.set(`${item.id}:${revision.hash}`, hash);
          return { ...safe, hash, ...(changed ? { hashVersion: 2 as const } : {}) };
        });
        return { item: { ...item }, revisions };
      });
      for (const entry of items) {
        for (const revision of entry.revisions) {
          const parent = revision.parent ? mapped.get(`${entry.item.id}:${revision.parent}`) ?? null : null;
          revision.parent = parent === revision.hash ? null : parent;
        }
        const unique = new Map<string, Revision>();
        for (const revision of entry.revisions) if (!unique.has(revision.hash)) unique.set(revision.hash, revision);
        entry.revisions = [...unique.values()];
        entry.item.revision = mapped.get(`${entry.item.id}:${entry.item.revision}`)!;
        entry.item.source = entry.revisions.find(r => r.hash === entry.item.revision)!.source;
        if (entry.item.origin) entry.item.origin = { ...entry.item.origin, revision: mapped.get(`${entry.item.origin.itemId}:${entry.item.origin.revision}`) ?? entry.item.origin.revision };
      }
      const approvals = this.approvals(true).filter(a => mapped.get(`${a.itemId}:${a.revision}`) === a.revision);
      const trials = this.trials(true).map(t => ({ ...shareableTrial(t), revision: mapped.get(`${t.itemId}:${t.revision}`) ?? t.revision }));
      const analyses = this.analyses().map(a => ({ ...a, revision: mapped.get(`${a.itemId}:${a.revision}`) ?? a.revision }));
      const scores = this.scores().map(s => ({ ...s, revision: mapped.get(`${s.itemId}:${s.revision}`) ?? s.revision }));
      const exported = { schemaVersion: 1, exportedAt: now(), items, collections: this.collections(), approvals, trials, analyses, scores, activity: this.activity().map(event => ({ ...event, message: event.kind.replaceAll('_', ' '), ...(event.revision && event.itemId ? { revision: mapped.get(`${event.itemId}:${event.revision}`) ?? event.revision } : {}) })), excluded: ['Machine paths and deployment ownership', 'Private inputs and session transcripts', 'Private activity details and observation logs', 'Approvals for privacy-transformed revisions'] };
      writeJson(destination, exported); return { destination, items: items.length, excluded: exported.excluded };
    });
  }
  importLibrary(file: string) {
    this.dirty = true;
    noLinks(file); invariant(fs.statSync(file).size < 150_000_000, 'IMPORT_TOO_LARGE', 'Export exceeds 150 MB.');
    const data = z.object({ schemaVersion: z.literal(1), items: z.array(z.object({ item: itemSchema, revisions: z.array(revisionSchema) })), collections: z.array(z.string().min(1)).default([]), approvals: z.array(approvalSchema), trials: z.array(trialSchema), analyses: z.array(analysisSchema).default([]), scores: z.array(scoreSchema).default([]), activity: z.array(z.unknown()).default([]) }).parse(readJson(file));
    for (const { item, revisions } of data.items) {
      invariant(revisions.some(r => r.hash === item.revision), 'INVALID_EXPORT', 'Current revision is missing.');
      for (const r of revisions) { validateContent(r); invariant(r.itemId === item.id && r.hash === revisionHash(r), 'BUNDLE_TAMPERED', 'Export contains a modified revision.'); }
    }
    const result = this.mutate(() => {
      let imported = 0; const conflicts: string[] = [];
      for (const { item, revisions } of data.items) {
        const exists = fs.existsSync(this.itemFile(item.id));
        for (const revision of revisions) {
          const destination = path.join(this.itemDir(item.id), 'revisions', `${revision.hash}.json`);
          if (!fs.existsSync(destination)) writeJson(destination, revision);
        }
        if (exists) { if (this.getItem(item.id).revision !== item.revision) conflicts.push(item.id); continue; }
        const current = revisions.find(r => r.hash === item.revision)!;
        atomicWrite(path.join(this.itemDir(item.id), 'content.md'), current.content);
        writeWorkingFiles(path.join(this.itemDir(item.id), 'files'), current.files);
        // Imported approvals remain historical evidence; imported content enters quarantine.
        writeJson(this.itemFile(item.id), { ...item, status: 'captured' }); imported++;
      }
      for (const trial of data.trials) {
        const file = path.join(this.canonical, 'experiments', `${trial.id}.json`);
        if (!fs.existsSync(file)) writeJson(file, trial);
      }
      for (const approval of data.approvals) {
        const file = path.join(this.canonical, 'approvals', `${approval.id}.json`);
        if (!fs.existsSync(file)) writeJson(file, { ...approval, trust: 'imported' });
      }
      for (const analysis of data.analyses) {
        const file = path.join(this.canonical, 'analyses', `${analysis.id}.json`);
        if (!fs.existsSync(file) && fs.existsSync(this.itemFile(analysis.itemId))) writeJson(file, analysis);
      }
      for (const score of data.scores) {
        const file = path.join(this.canonical, 'scores', `${score.id}.json`);
        if (!fs.existsSync(file) && fs.existsSync(this.itemFile(score.itemId))) writeJson(file, score);
      }
      for (const value of data.activity) {
        const event = z.object({ id: idSchema, at: z.string(), itemId: idSchema.nullable(), kind: z.string().max(100), message: z.string().max(5000), revision: hashSchema.optional() }).parse(value);
        const file = path.join(this.canonical, 'activity', `${event.id}.json`);
        if (!fs.existsSync(file)) writeJson(file, event);
      }
      const configFile = path.join(this.canonical, 'workbench.json');
      const config = readJson(configFile) as Record<string, unknown>;
      writeJson(configFile, { ...config, collections: [...new Set([...this.collections(), ...data.collections])] });
      this.record('imported', `Imported ${imported} items; ${conflicts.length} diverging items retained for explicit resolution`);
      return { imported, conflicts, approvals: 'Historical approvals are not trusted automatically. Review and approve imported revisions locally.' };
    });
    this.cleanPrivateContent();
    return result;
  }
  /**
   * Receives an exact skill revision made on another machine (Kiln Cloud, packages/domain/cloud-local.ts) as this item's current,
   * unapproved revision, under its own hash and hash version: nothing is scrubbed or re-hashed here, so values that do not hash to
   * `hash`, or that are not portable as they are, are refused. Only where no work is lost: a new item, or an item whose current
   * revision is approved on this machine (that approval and its installed copies stay as they are), or already this revision.
   * Working files edited outside Kiln are saved as a draft first, and then block it like any draft. `expect` is the current
   * revision the caller previewed (null for an item it found absent). `guard` runs under the library lock before anything is
   * written (Git checks). Only the dedicated conflict review can supply `reviewedDraft`, separately from untrusted
   * input, to resolve that exact local draft. Its immutable revision stays in history. Never approves and never installs.
   */
  adoptRevision(input: unknown, guard?: () => void, conflict?: { reviewedDraft: string; beforeSave: () => void }): { item: Item; created: boolean; changed: boolean } {
    const data = z.strictObject({ itemId: idSchema, expect: hashSchema.nullable(), hash: hashSchema, hashVersion: z.union([z.literal(1), z.literal(2)]), value: authoringSchema, summary: z.string().trim().min(1).max(500), author: z.string().trim().min(1).max(100) }).parse(input);
    const value = data.value;
    invariant(value.kind === 'skill', 'NOT_A_SKILL', 'Only skills can be received.');
    bundleFiles(value.files);
    invariant(JSON.stringify(shareableAuthoring(value)) === JSON.stringify(value), 'NOT_PORTABLE', 'These values hold private material and cannot be received as they are.');
    invariant(revisionHash(value, data.hashVersion) === data.hash, 'BUNDLE_TAMPERED', 'These values do not match their revision.');
    const record = (parent: string | null): Revision => ({ schemaVersion: 1, ...(data.hashVersion === 2 ? { hashVersion: 2 as const } : {}), itemId: data.itemId, hash: data.hash, parent, createdAt: now(), author: data.author, summary: data.summary, ...value });
    return this.mutate(() => {
      guard?.();
      const save = (item: Item, revision: Revision) => {
        conflict?.beforeSave();
        this.cleanSaved.add(`${item.id}:${revision.hash}`); this.persistSoon();
        const journal = path.join(this.canonical, '.transactions', `${item.id}.json`);
        writeJson(journal, { item, revision });
        this.completeSave(journal, item, revision);
        this.record('cloud_received', `${data.summary}; not approved on this machine`, item.id, revision.hash);
      };
      if (!fs.existsSync(this.itemFile(data.itemId))) {
        invariant(data.expect === null, 'REVISION_CONFLICT', 'This item is no longer in the library. Preview it again.');
        const timestamp = now(), { content: _content, files: _files, ...metadata } = value;
        const item: Item = { schemaVersion: 1, id: data.itemId, ...metadata, collection: this.filedName(value.collection), status: 'captured', revision: data.hash, favourite: false, order: Date.now(), createdAt: timestamp, updatedAt: timestamp, deletedAt: null, origin: null };
        save(item, record(null));
        return { item, created: true, changed: true };
      }
      const item = this.reconcileItem(data.itemId);
      invariant(item.revision === data.expect, 'REVISION_CONFLICT', 'This skill changed here since the preview (an edit was saved as a draft). Preview it again; nothing was replaced.');
      invariant(!item.deletedAt, 'ITEM_DELETED', 'This skill is in the trash here. Restore it first.');
      invariant(item.kind === 'skill', 'NOT_A_SKILL', 'This item is not a skill here.');
      invariant(!item.conflictHeads?.length, 'GIT_CONFLICT', 'This skill has an unresolved conflict from GitHub. Resolve it first.');
      if (item.revision === data.hash) return { item, created: false, changed: false };
      invariant(item.revision === conflict?.reviewedDraft || this.approvals().some(a => a.itemId === item.id && a.revision === item.revision && a.trust === 'local'), 'LOCAL_DRAFT_CONFLICT', 'This skill has a draft here that is not approved. Approve or restore it first; your draft was not replaced.');
      const { content: _content, files: _files, ...metadata } = value;
      // The item stays filed where it is here: collections are organisation, and moving never makes a revision.
      const updated: Item = { ...item, ...metadata, collection: item.collection, revision: data.hash, status: 'captured', updatedAt: now() };
      save(updated, record(item.revision));
      return { item: updated, created: false, changed: true };
    });
  }
  importFile(file: string, kind: 'file' | 'image' | 'reference') {
    noLinks(file); invariant(fs.statSync(file).isFile(), 'INVALID_FILE', 'Select a regular file.');
    if (kind === 'reference') {
      const item = this.create({ title: path.basename(file), kind, content: `Local file reference: ${path.basename(file)}` });
      writeJson(path.join(this.local, 'references', `${item.id}.json`), { path: file });
      return item;
    }
    invariant(fs.statSync(file).size <= MAX_ATTACHMENT_BYTES, 'ASSET_TOO_LARGE', 'Use a file reference for files over 25 MB.');
    const name = safeRelative(`assets/${path.basename(file)}`);
    return this.create({ title: path.basename(file), kind, content: `Imported ${path.basename(file)}`, files: { [name]: fs.readFileSync(file).toString('base64') } });
  }
  referencePath(id: string) {
    idSchema.parse(id);
    const file = path.join(this.local, 'references', `${id}.json`);
    invariant(fs.existsSync(file), 'REFERENCE_MISSING', 'This file reference is not mapped on this machine. Import a local reference to choose its file.');
    const data = z.object({ path: z.string() }).parse(readJson(file));
    invariant(path.isAbsolute(data.path) && fs.existsSync(data.path), 'REFERENCE_MISSING', 'Referenced file is missing on this machine.');
    return data.path;
  }
  addAttachment(id: string, expect: string, file: string, relative: string) {
    noLinks(file); safeRelative(relative);
    invariant(fs.statSync(file).isFile() && fs.statSync(file).size <= MAX_ATTACHMENT_BYTES, 'ASSET_TOO_LARGE', 'Choose a regular file no larger than 25 MB.');
    const revision = this.authoring(id);
    return this.update({ id, expect, summary: `Updated bundled file ${relative}`, value: { ...revision, files: { ...revision.files, [relative]: fs.readFileSync(file).toString('base64') } } });
  }
  removeAttachment(id: string, expect: string, relative: string) {
    safeRelative(relative); const revision = this.authoring(id); const files = { ...revision.files }; delete files[relative];
    return this.update({ id, expect, summary: `Removed bundled file ${relative}`, value: { ...revision, files } });
  }
  importResource(root: string, relative: string) {
    safeRelative(relative); const file = path.resolve(root, relative);
    invariant(file.startsWith(path.resolve(root) + path.sep), 'INVALID_PATH', 'Resource escapes the repository.'); noLinks(file);
    invariant(fs.statSync(file).isFile(), 'INVALID_FILE', 'Select a regular source file.');
    const basename = path.basename(file);
    if (!/\.(md|txt)$/i.test(file)) return this.importFile(file, /\.(png|jpe?g|gif|webp)$/i.test(file) ? 'image' : 'file');
    invariant(fs.statSync(file).size <= 2_000_000, 'ASSET_TOO_LARGE', 'Text resource exceeds 2 MB.');
    const kind = basename === 'SKILL.md' ? 'skill' : ['AGENTS.md', 'CLAUDE.md'].includes(basename) ? 'instruction' : 'prompt';
    const files = kind === 'skill' ? readFiles(path.dirname(file)) : {}; delete files['SKILL.md'];
    const value = authoringSchema.parse({ title: kind === 'skill' ? path.basename(path.dirname(file)) : basename, kind, content: fs.readFileSync(file, 'utf8'), files, source: `repository:${relative}`, licence: 'Unknown' });
    const exists = this.listItems().find(i => i.source === value.source && i.revision === revisionHash(value));
    return exists ?? this.create(value);
  }
}
