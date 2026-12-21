/**
 * One desktop's guided sync. Distribution carries desired assignments only. Every byte goes through the ordinary
 * verified release and library paths, and only this desktop can grant permission to change its library or installations.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ZodError } from 'zod';
import { atomicWrite, noLinks } from '../storage/files';
import type { CloudLocal } from '../domain/cloud-local';
import { connectionKey } from './vault';
import { SyncError, type CloudSync, type SyncDeps, type SyncRow, type SyncView } from './sync';
import { DistributionClient, type DistributionSnapshot } from './distribution';
import { GuidedTransfer } from './guided-transfer';
import { guidedDelivery } from './guided-delivery';
import { leastAccess, offersChanges, type MachineAccess } from './machine-access';
import {
  assignments, assigned, attribute, bulkProblem, changedBy, changeRule, chosenTargets, cloudProblem, destinations, initialGuide, localProblem, proposedTask, requests, savedGuide, stepFor,
  type Assignments, type SavedGuide, type Task,
} from './guided-policy';
import type {
  DistributionMap, DistributionRule, GuideApprovalInput, GuideBulkInput, GuideBulkPreview, GuideChoice, GuideOutcome, GuidePreview, GuidePreviewInput,
  GuideScopeInput, GuideState, GuideStep, GuideTransfers, GuideWithheld, TransferRequest, TransferTicket,
} from './guided-contract';

type Deps = SyncDeps & {
  sync: CloudSync; writeTrust(): boolean; report(ids: string[] | null): void | Promise<void>; notify?(message: string): void;
  /** Whether an approval made here may write without writeTrust: build trust and the pilot's local confirmation aside, the
   * same live access and operator pauses. Without it, an approval installs nothing on its own. */
  approvalTrust?(): boolean;
};
type Binding = {
  key: string; scope: string; device: string; transport: NonNullable<ReturnType<SyncDeps['cloud']['ownerSession']>>['transport'];
};
type PlanItem = { choice: GuideChoice; step: GuideStep; rule?: DistributionRule; ticket?: TransferTicket };
type Plan = {
  input: GuidePreviewInput; snapshot: string; token: string; expiresAt: number; items: PlanItem[];
  bulk?: GuideBulkInput['action']; release?: () => void;
};
type Wake = 'periodic' | 'connection' | 'local' | 'subscription' | 'reconcile';
type Live = Binding & {
  libraryId: string | null; initialized: boolean; creating: boolean; local: SavedGuide; mappings: SavedGuide['mappings'];
  distribution: DistributionSnapshot; withheld: GuideWithheld[]; changed: number;
  /** Who last changed each assignment here. Kept beside `local`, which an action copies, edits and saves as a whole. */
  assignments: { saved?: Assignments; now?: Assignments; lost?: boolean }; stops: (() => void)[]; reported?: string; plan?: Plan;
  /** Announced assignment changes this session has not read yet. Publications alone don't count. */
  announced: number;
  approvals: Map<string, ReturnType<CloudLocal['catalog']>['skills'][number]['approved']>;
  problem: string; outcomes: GuideOutcome[]; review: GuideStep[]; failed: Map<string, { key: string; problem: string; review?: GuideStep['review'] }>;
  /** Skills chosen in setup or a batch that were refused and have no assignment, with what they were refused for.
   * Listed for review until the skill or its Cloud version changes, it is assigned, or it is kept local. */
  refused: Map<string, { step: GuideStep; approved: string | null; release: string | null }>;
  /** Item to the exact revision the person approved and shared from this machine this session, with the skill's folders (target
   * to the mapping each had then). Installing that revision into those folders needs no second review on an unsigned build. Kept until
   * a transfer of it succeeds, so a retry after an interruption (such as the publication's own change notice) still installs
   * it, or until a check finds that version already in place (another path installed it). */
  /** `inReview`: approved in the version's own review (`GuideApprovalInput.installHere`), whoever assigned or published it. */
  approvedHere: Map<string, { revision: string; targets: Record<string, string>; inReview?: true }>;
  /** `CloudSync.placesVersion()` when the view acted on was read: a change since means a folder choice it shows is out of date. */
  places: number;
  running?: Promise<unknown>; wake?: Wake; client: DistributionClient;
  /** Transfers finished in the batch being applied now, for the setup dialog's progress line. */
  progress?: { done: number; total: number };
};
/** The skill's row here and the default folders (so its folders), the place-choice version and where each folder was, as an approval arrived. */
type ApprovalBasis = { row?: SyncRow; places: number; defaults: string[] | null; mappings: Record<string, string> };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stale = () => new SyncError('PREVIEW_STALE', 'Kiln Cloud or this library changed. Review the latest changes and try again.');
const invalid = (reason: string): never => { throw new SyncError('INVALID_CHOICE', reason); };
/** Worker and storage errors may contain filenames, paths or raw input. */
function publicError(error: unknown) {
  if (error instanceof SyncError) return error;
  if (error instanceof ZodError) return new SyncError('INVALID_INPUT', 'Check the selected skills, machines and destinations.');
  switch ((error as { code?: string })?.code) {
    case 'PREVIEW_STALE': return stale();
    case 'CONFLICT': return new SyncError('CONFLICT', 'Another machine changed your sync choices. Review the latest choices.');
    case 'UNVERIFIED': case 'ROLLBACK': return new SyncError('UNVERIFIED', 'Kiln could not verify the latest sync choices. Sync has stopped.');
    case 'LOCAL_STORAGE': case 'ENOSPC': case 'EACCES': case 'EROFS':
      return new SyncError('LOCAL_STORAGE', 'Kiln could not save sync choices. Check local storage and permissions.');
    case 'RATE_LIMITED': return new SyncError('RATE_LIMITED', 'Too many changes. Wait a minute and try again.');
    default: return new SyncError('UNAVAILABLE', 'Could not sync with Kiln Cloud. Check your connection and try again.');
  }
}
const result = (step: GuideStep, ok: boolean, detail = step.problem || step.detail): GuideOutcome =>
  ({ itemId: step.itemId, title: step.title, ok, detail, ...(!ok && step.review ? { review: step.review } : {}) });
const emptySnapshot = (): DistributionSnapshot => ({ version: 0, rules: {}, by: null });
const released = (rules: DistributionMap): DistributionMap =>
  Object.fromEntries(Object.entries(rules).map(([id, rule]) => [id, rule.pending ? { ...rule, pending: false } : rule]));
const joinRequired = (view: SyncView) => !view.library.identity && Boolean(view.library.adoptable.length || view.library.unavailable);
const joinMessage = 'Join your existing Cloud library in Machines before sharing more skills.';
// A fallback only: assignment and release subscriptions, local changes and window focus start checks as needed.
const interval = 5 * 60_000;
const maxAutomaticBatch = 20;
// Below RELEASE_LIMITS.maxOpenUploads, which other machines of the account share.
const PARALLEL_TRANSFERS = 3;

export class GuidedSync {
  private live?: Live;
  private closed = false;
  private changing = false;
  private timer?: ReturnType<typeof setTimeout>;
  private periodic?: ReturnType<typeof setInterval>;
  private transfers: GuideTransfers;

  constructor(private deps: Deps) { this.transfers = new GuidedTransfer(deps); }
  private now() { return (this.deps.now ?? Date.now)(); }
  private binding(): Binding | undefined {
    if (this.closed || this.changing) return;
    const state = this.deps.cloud.state();
    if (state.status !== 'connected' || !state.ready || !state.online) return;
    const owner = this.deps.cloud.ownerSession(), access = this.deps.cloud.libraryAccess();
    if (!owner || !access) return;
    const { accountId, deviceId } = access.device();
    if ((owner.accountId && owner.accountId !== accountId) || (owner.deviceId && owner.deviceId !== deviceId)) return;
    const scope = hash([connectionKey(owner), accountId, deviceId, this.deps.library()]);
    return { key: hash([scope, owner.session, access.keyGeneration()]), scope, device: deviceId, transport: owner.transport };
  }
  private session() {
    const binding = this.binding();
    if (this.live && (this.live.key !== binding?.key || this.live.transport !== binding.transport ||
      (this.live.initialized && !this.live.creating && this.live.libraryId !== this.deps.sync.libraryId()))) this.reset();
    if (!binding) return;
    if (!this.live) {
      this.live = {
        ...binding, libraryId: null, initialized: false, creating: false, local: initialGuide(), mappings: {},
        distribution: emptySnapshot(), withheld: [], assignments: {}, approvals: new Map(), changed: 0, announced: 0, stops: [], problem: '', outcomes: [], review: [], failed: new Map(), refused: new Map(), approvedHere: new Map(), places: 0,
        client: new DistributionClient(this.deps),
      };
      this.periodic = setInterval(() => this.schedule('periodic'), interval);
      this.periodic.unref?.();
    }
    return this.live;
  }
  private guard(live: Live, writing = false) {
    const binding = this.binding();
    if (this.live !== live || binding?.key !== live.key || binding.transport !== live.transport ||
        (live.initialized && !live.creating && this.deps.sync.libraryId() !== live.libraryId)) throw stale();
    if (writing && this.deps.entitlement() !== 'active') throw new SyncError('READ_ONLY', 'Check your Kiln Cloud access before syncing.');
  }
  private reset() {
    clearTimeout(this.timer); this.timer = undefined;
    clearInterval(this.periodic); this.periodic = undefined;
    const old = this.live;
    this.live = undefined;
    old?.plan?.release?.();
    old?.stops.forEach(stop => stop());
  }
  private schedule(reason: Wake = 'reconcile') {
    if (!this.live || this.timer || this.closed || this.changing) return;
    if (this.live.running) { this.live.wake = reason; return; }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.live?.running) { this.live.wake = reason; return; }
      this.deps.log?.('cloud.guide.wake', { reason });
      void this.call('cloudGuide.refresh', {}).catch(() => {});
    }, 200);
    this.timer.unref?.();
  }
  cloudChanged() { if (this.session()) this.schedule('connection'); }
  localChanged() { this.live?.failed.clear(); this.schedule('local'); }
  libraryChanging() {
    this.changing = true;
    const clear = this.live?.reported !== undefined;
    this.reset();
    if (clear) void Promise.resolve(this.deps.report(null)).catch(() => {});
  }
  libraryChanged() { this.reset(); this.changing = false; this.cloudChanged(); }
  close() { this.closed = true; this.reset(); }

  private file(live: Live, libraryId = live.libraryId) {
    return path.join(this.deps.folder, `guide-${hash([live.scope, libraryId])}.json`);
  }
  private authorsFile(live: Live) { return path.join(this.deps.folder, `authors-${hash([live.scope, live.libraryId])}.json`); }
  private loadAuthors(live: Live): Live['assignments'] {
    const file = this.authorsFile(live);
    try {
      noLinks(file);
      const saved = assignments.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
      return { saved, now: saved };
    } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : { lost: true }; }
  }
  private load(live: Live) {
    const file = this.file(live);
    live.assignments = this.loadAuthors(live);
    try {
      noLinks(file);
      return savedGuide.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (error) {
      const local = initialGuide();
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        live.problem = 'Review setup again. Kiln could not read the saved sync choices on this machine.';
      } else if (live.libraryId) {
        // A manual publish or adoption may have given this same folder its first identity while Kiln was closed.
        // Carry a dismissal and privacy restrictions, never permissions, targets or managed IDs.
        const previous = this.file(live, null);
        try {
          noLinks(previous);
          const saved = savedGuide.parse(JSON.parse(fs.readFileSync(previous, 'utf8')));
          if (saved.setup === 'later') local.setup = 'later';
          local.privateIds = saved.privateIds;
        } catch { /* No valid dismissal for this local folder. */ }
      }
      return local;
    }
  }
  private save(live: Live, local: SavedGuide) {
    this.guard(live);
    const file = this.file(live);
    fs.mkdirSync(this.deps.folder, { recursive: true, mode: 0o700 });
    atomicWrite(file, JSON.stringify(savedGuide.parse(local)));
    fs.chmodSync(file, 0o600);
    live.local = local;
    const { now } = live.assignments;
    if (!now || now === live.assignments.saved) return;
    const authors = this.authorsFile(live);
    atomicWrite(authors, JSON.stringify(assignments.parse(now)));
    fs.chmodSync(authors, 0o600);
    live.assignments = { saved: now, now };
  }
  /** Every version of the assignments this machine reads or writes passes here, so it knows who changed what. */
  private assign(live: Live, snapshot: DistributionSnapshot) {
    live.distribution = snapshot;
    // Until setup is done the person decides about each assignment there, so no doubt about an author has to be remembered.
    const settingUp = live.local.setup !== 'complete';
    live.assignments.now = attribute(live.assignments.now, snapshot, live.device, {
      keyGeneration: this.deps.cloud.libraryAccess()?.keyGeneration() ?? 0, open: settingUp || this.open(), lost: !settingUp && live.assignments.lost,
    });
  }
  private async report(live: Live) {
    this.guard(live);
    if (live.local.setup !== 'complete') return;
    const present = new Set(this.deps.sync.view().rows.filter(row => row.local && !row.local.deleted).map(row => row.itemId));
    const ids = Object.keys(live.local.managed).filter(id => {
      const rule = live.distribution.rules[id];
      return present.has(id) && rule && assigned(rule, live.device) && live.local.managed[id].active && !live.local.privateIds[id];
    }).sort();
    const key = hash(ids);
    if (live.reported === key) return;
    await this.deps.report(ids);
    this.guard(live);
    live.reported = key;
  }
  private watch(live: Live) {
    if (live.stops.length) return;
    const changed = () => {
      if (this.live !== live) return;
      live.changed++;
      this.schedule('subscription');
    };
    if (!live.libraryId) {
      // Two empty machines may finish setup before either has published a release.
      live.stops.push(live.transport.watch('releases:libraries', {}, changed, changed));
      return;
    }
    live.stops.push(live.client.watch(live.libraryId, announced => {
      if (this.live !== live) return;
      if (announced === undefined || announced !== live.distribution.version) live.announced++;
      changed();
    }));
    // A publication to an existing skill need not change its assignment.
    live.stops.push(live.transport.watch('releases:feed', { library: live.libraryId }, changed, changed));
  }
  private async read(live: Live, expected?: number) {
    this.guard(live);
    const snapshot = live.libraryId ? await live.client.read(live.libraryId) : emptySnapshot();
    this.guard(live);
    this.assign(live, snapshot);
    if (expected !== undefined && snapshot.version !== expected) throw stale();
  }
  private async write(live: Live, rules: DistributionMap) {
    this.guard(live, true);
    if (this.solo(live)) rules = released(rules);
    if (hash(live.distribution.rules) === hash(rules)) return;
    if (!live.libraryId) throw stale();
    const updated = await live.client.write(live.libraryId, live.distribution.version, rules);
    this.guard(live);
    this.assign(live, updated);
  }
  private async prepare(live: Live) {
    this.guard(live);
    await this.deps.sync.refresh();
    this.guard(live);
    const view = this.deps.sync.view();
    live.places = this.deps.sync.placesVersion();
    if (view.status !== 'ready' || view.error || ['unknown', 'closed'].includes(view.access))
      throw new SyncError('NOT_READY', view.error || view.reason || 'Waiting for Kiln Cloud access.');
    if (!live.initialized) {
      live.libraryId = this.deps.sync.libraryId();
      live.local = this.load(live);
      live.initialized = true;
    }
    this.watch(live);
    await this.read(live);
    this.guard(live);
    if (live.libraryId && !live.distribution.version && view.rows.every(row => row.cloud.state === 'none')) {
      const libraries = await live.transport.query('releases:libraries', {});
      this.guard(live);
      if (Array.isArray(libraries) && libraries.length && !libraries.some(l => l?.library === live.libraryId))
        throw new SyncError('LIBRARY_MISMATCH', 'This folder belongs to a different library. Open your original library or join the Cloud library from a new folder.');
    }
    // The refresh above just read the catalog. Scanning the library again doubled every check (about 1.3 s each on Windows).
    const catalog = this.deps.sync.catalogSnapshot();
    if (!catalog || catalog.library !== view.library.identity) throw stale();
    live.mappings = Object.fromEntries(catalog.targets.map(t => [t.targetId, t.mapping]));
    live.approvals = new Map(catalog.skills.map(skill => [skill.itemId, skill.approved]));
    await this.report(live);
    this.guard(live);
    return view;
  }
  /** With no other trusted machine there is no batch to hold for Sync all machines. Machines added later receive Core skills. */
  private solo(live: Live) {
    const devices = this.devices();
    return devices.length > 0 && devices.every(d => d.id === live.device);
  }
  /** The rules this machine acts on. Alone, a batch held while another machine was trusted (even one that machine
   * published) is released here too: it shows no Sync all machines, installs, and the next write clears it. */
  private rules(live: Live): DistributionMap {
    return this.solo(live) ? released(live.distribution.rules) : live.distribution.rules;
  }
  private devices() {
    const state = this.deps.cloud.state();
    return state.status !== 'connected' ? [] : state.machines.filter(m => m.status === 'trusted')
      .map(m => ({ id: m.id, label: m.name, online: m.online, ...(m.sharing?.hidden ? { hidden: true as const } : {}) }));
  }
  private state(live = this.live): GuideState {
    const local = live?.local ?? initialGuide();
    const { version } = live?.distribution ?? emptySnapshot();
    const rules = live ? this.rules(live) : {};
    const view = live?.initialized ? this.deps.sync.view() : undefined;
    const rows = view?.rows ?? [], devices = live ? this.devices() : [];
    const setup = view && local.setup === 'complete' && joinRequired(view) ? 'offer' : local.setup;
    return structuredClone({
      setup: live?.initialized ? setup : 'unavailable', readOnly: view?.readOnly ?? true,
      busy: Boolean(live?.running), progress: live?.progress ?? null, problem: live?.problem ?? '',
      devices, thisDeviceId: live?.device ?? '', writeTrust: this.deps.writeTrust(),
      reports: live && view ? guidedDelivery(this.deps.cloud, view, live, devices, this.now()) : {},
      settings: local.settings, version, rules, localOnly: Object.keys(local.privateIds),
      pending: Object.keys(rules).filter(id => rules[id].pending),
      conflicts: rows.filter(row => {
        if (row.cloud.state === 'conflict') return true;
        // Decided already: only the approval is missing, or updates are paused here.
        if (row.approveIn || !row.included) return false;
        const variant = live && rules[row.itemId]?.variants[live.device];
        const current = row.cloud.current?.revision;
        if (variant) return variant.base !== current && row.local?.approved !== current;
        return row.relation === 'diverged' || Boolean(current && row.local && row.local.revision !== current &&
          row.local.approved !== row.local.revision);
      }).map(row => row.itemId),
      needsReview: live?.review ?? [], withheld: live?.withheld ?? [], outcomes: live?.outcomes ?? [],
    });
  }

  /** Serialize choices and reconciliation under the original connection. Late results never enter another library. */
  async call(method: string, input: unknown): Promise<unknown> {
    const live = this.session();
    const read = method === 'cloudGuide.state' || method === 'cloudGuide.refresh';
    if (!live) {
      if (read) return this.state();
      throw new SyncError('NOT_CONNECTED', 'Connect this machine to Kiln Cloud first.');
    }
    if (method === 'cloudGuide.state' && (live.initialized || live.running || live.problem)) return this.state(live);
    // What an approval is given against, as it arrives: before it waits for a check that is running, and anything after.
    const basis = method === 'cloudGuide.afterApproval' ? this.approvalBasis(live, input) : null;
    while (live.running) {
      await live.running.catch(() => {});
      this.guard(live);
    }
    // This fresh read covers a scheduled check that has not started yet. Changes during it still set wake.
    const scheduled = read && this.timer;
    if (scheduled) { clearTimeout(scheduled); this.timer = undefined; }
    const held = live.plan;
    const task = this.run(live, method, input, basis);
    live.running = task;
    if (!read) this.deps.onChange?.();
    let preview: GuidePreview | undefined;
    try { preview = await task; }
    catch (error) {
      const safe = publicError(error);
      if (this.live === live) { live.problem = safe.message; if (scheduled) this.schedule(); }
      if (!read) throw safe;
    } finally {
      // Even a failed refresh while confirming consumes the review.
      if (method === 'cloudGuide.apply') live.plan = undefined;
      live.progress = undefined;
      if (held !== live.plan) held?.release?.();
      live.running = undefined;
      if (this.live === live && live.wake) { this.schedule(live.wake); live.wake = undefined; }
      if (this.live === live) this.deps.onChange?.();
    }
    if (this.live !== live && !read) throw stale();
    return preview ?? this.state(this.session());
  }
  private approvalBasis(live: Live, input: unknown): ApprovalBasis | null {
    const parsed = requests.approval.safeParse(input);
    if (!parsed.success) return null;
    return {
      row: this.deps.sync.view().rows.find(r => r.itemId === parsed.data.itemId), places: this.deps.sync.placesVersion(),
      // Unread before the guide's first check this session: the saved defaults it then loads are the ones in force now.
      defaults: live.initialized ? [...live.local.settings.targetIds] : null,
      mappings: Object.fromEntries((this.deps.sync.catalogSnapshot()?.targets ?? []).map(t => [t.targetId, t.mapping])),
    };
  }
  private async run(live: Live, method: string, input: unknown, basis: ApprovalBasis | null): Promise<GuidePreview | undefined> {
    live.problem = '';
    if (method === 'cloudGuide.cancel') {
      const { token } = requests.cancel.parse(input);
      if (live.plan?.token === token) { live.plan = undefined; this.schedule(); }
      return;
    }
    if (method === 'cloudGuide.bulkPreview') return this.bulkPreview(live, requests.bulkPreview.parse(input));
    const approval = method === 'cloudGuide.afterApproval' ? requests.approval.parse(input) : null;
    if (approval && approval.action !== 'receive' && this.deps.sync.view().rows.some(r => r.itemId === approval.itemId && r.follow)) {
      // An old Publish future approvals opt-in would otherwise run during the refresh itself.
      await this.deps.sync.setFollow(approval.itemId, false);
      this.guard(live);
    }
    if (method === 'cloudGuide.defer') {
      if (!live.initialized) {
        this.guard(live);
        if (this.deps.sync.view().status !== 'ready') await this.deps.sync.refresh();
        this.guard(live);
        if (this.deps.sync.view().status !== 'ready') throw stale();
        live.libraryId = this.deps.sync.libraryId();
        live.local = this.load(live);
        live.initialized = true;
      }
      live.plan = undefined;
      if (live.local.setup === 'offer' || (live.local.setup === 'complete' && joinRequired(this.deps.sync.view())))
        this.save(live, { ...live.local, setup: 'later' });
      return;
    }
    const view = await this.prepare(live);
    this.guard(live);
    if (method === 'cloudGuide.state' || method === 'cloudGuide.refresh') {
      if (!live.plan || live.plan.expiresAt <= this.now()) await this.reconcile(live, view);
      return;
    }
    const held = live.plan;
    live.plan = undefined;
    this.guard(live, true);
    if (joinRequired(view) && approval?.action !== 'local' && !(method === 'cloudGuide.apply' && held?.bulk === 'local'))
      throw new SyncError('JOIN_REQUIRED', joinMessage);
    switch (method) {
      case 'cloudGuide.preview': return this.preview(live, view, requests.preview.parse(input));
      case 'cloudGuide.apply': {
        const args = requests.apply.parse(input);
        if (!held || held.token !== args.token || held.expiresAt <= this.now() ||
            held.snapshot !== this.fingerprint(live, view, held.input)) throw stale();
        await this.apply(live, view, held);
        break;
      }
      case 'cloudGuide.dispatch': {
        const args = requests.dispatch.parse(input);
        if (args.version !== live.distribution.version) throw stale();
        const rules = structuredClone(live.distribution.rules);
        const conflicts = new Set(this.state(live).conflicts);
        for (const row of view.rows) {
          const rule = rules[row.itemId];
          if (rule?.pending && !conflicts.has(row.itemId) && !cloudProblem(row)) rule.pending = false;
        }
        await this.write(live, rules);
        break;
      }
      case 'cloudGuide.scope': await this.scope(live, view, requests.scope.parse(input)); break;
      case 'cloudGuide.keep': {
        const { version, itemId, revision } = requests.keep.parse(input), rule = live.distribution.rules[itemId], variant = rule?.variants[live.device];
        if (version !== live.distribution.version || !variant || view.rows.find(r => r.itemId === itemId)?.cloud.current?.revision !== revision) throw stale();
        await this.write(live, { ...live.distribution.rules, [itemId]: { ...rule, variants: { ...rule.variants, [live.device]: { ...variant, base: revision } } } });
        break;
      }
      case 'cloudGuide.afterApproval': await this.afterApproval(live, view, approval!, basis!); break;
      default: throw new SyncError('UNKNOWN_METHOD', 'Unknown Kiln Cloud action.');
    }
    this.guard(live);
    await this.report(live);
    this.guard(live);
    this.schedule();
  }

  private fingerprint(live: Live, view: SyncView, input: GuidePreviewInput) {
    const ids = new Set(input.choices.map(c => c.itemId));
    return hash([
      live.libraryId, live.distribution, live.local, this.deps.uploadsSince?.(),
      this.devices().map(d => [d.id, d.label]).sort(), live.mappings,
      view.rows.filter(r => input.setup || ids.has(r.itemId)),
      view.queue.filter(entry => ids.has(entry.itemId)),
      [...ids].map(id => live.approvals.get(id)),
    ]);
  }
  private checkDevices(ids: string[]) {
    const known = new Set(this.devices().map(m => m.id));
    if (ids.some(id => !known.has(id))) invalid('Choose only linked machines in this account.');
  }
  /** Check Library choices against the same snapshot that supplies the before/after review.
   * A review never opts into setup, edits destinations or approves an incoming revision. */
  private async bulkPreview(live: Live, bulk: GuideBulkInput): Promise<GuideBulkPreview> {
    live.plan = undefined;
    const resume = this.deps.sync.holdPublications(bulk.itemIds);
    try {
      const view = await this.prepare(live);
      this.guard(live, true);
      if (joinRequired(view) && bulk.action !== 'local') throw new SyncError('JOIN_REQUIRED', joinMessage);
      const { version, rules } = live.distribution;
      if (bulk.action === 'selected') {
        if (bulk.version !== version) throw stale();
        this.checkDevices(bulk.deviceIds);
      }
      const choices: GuideChoice[] = bulk.itemIds.map(itemId => bulk.action === 'selected'
        ? { itemId, action: 'selected', deviceIds: bulk.deviceIds }
        : { itemId, action: bulk.action === 'local' ? 'skip' : 'core' });
      const input = { version, setup: false, settings: live.local.settings, choices };
      const devices = this.devices();
      const preview = await this.preview(live, view, input, bulk.action);
      this.guard(live, true);
      const plan = live.plan as Plan | undefined;
      if (!plan || plan.token !== preview.token) throw stale();
      const timer = setTimeout(() => {
        if (live.plan === plan) { live.plan = undefined; resume(); this.schedule(); }
      }, Math.max(0, plan.expiresAt - this.now()));
      timer.unref?.();
      plan.release = () => { clearTimeout(timer); resume(); };
      return { ...preview, version, before: structuredClone(rules), devices, thisDeviceId: live.device,
        localOnly: Object.keys(live.local.privateIds) };
    } catch (error) {
      resume();
      throw error;
    }
  }
  private async preview(live: Live, view: SyncView, input: GuidePreviewInput, bulk?: Plan['bulk']): Promise<GuidePreview> {
    if (live.distribution.version !== input.version) throw stale();
    const { settings, choices } = input;
    if (!input.setup && hash(settings) !== hash(live.local.settings)) invalid('Review setup to change automatic sync settings.');
    if (!bulk && (settings.targetIds.some(id => !live.mappings[id]) || new Set(settings.targetIds).size !== settings.targetIds.length))
      invalid('Choose valid personal installation folders on this machine.');
    const rows = new Map(view.rows.map(row => [row.itemId, row]));
    const selected = new Set(choices.map(c => c.itemId));
    if (selected.size !== choices.length) invalid('Choose each skill only once.');
    const rules = structuredClone(live.distribution.rules);
    if (input.setup && live.local.setup !== 'complete') {
      for (const [itemId, rule] of Object.entries(this.rules(live))) {
        if (!selected.has(itemId) && rows.has(itemId) && !rule.pending && assigned(rule, live.device) && !rule.variants[live.device])
          choices.push({ itemId, action: 'skip' });
      }
    }
    const snapshot = this.fingerprint(live, view, input);
    const items: PlanItem[] = [];
    for (const choice of choices) {
      this.guard(live, true);
      const row = rows.get(choice.itemId);
      const item = bulk ? await this.planBulkItem(live, row, choice)
        : await this.planItem(live, row ?? invalid('This skill is no longer available. Refresh your library.'), choice, settings.targetIds);
      this.guard(live, true);
      if (!item.step.problem && item.rule) rules[choice.itemId] = item.rule;
      items.push(item);
    }
    const token = randomBytes(16).toString('hex'), expiresAt = this.now() + 10 * 60_000;
    live.plan = { input, snapshot, token, expiresAt, items, bulk };
    return structuredClone({ token, expiresAt, steps: items.map(i => i.step), rules, settings });
  }

  private async planBulkItem(live: Live, row: SyncRow | undefined, choice: GuideChoice): Promise<PlanItem> {
    const { itemId, action } = choice;
    if (!row) return { choice, step: { itemId, title: 'Unavailable skill', action: 'skip', revision: null,
      targetIds: [], detail: '', problem: 'This skill is no longer available. Refresh your library.' } };
    const old = live.distribution.rules[itemId];
    const block = (problem: string) => ({ choice, step: stepFor(row, 'skip', '', problem) });
    if (action === 'skip') {
      if (row.local?.deleted) return block('This skill is in the trash.');
      if (!old && !row.follow && !row.queued && !row.local?.approved && row.cloud.state === 'none')
        return block('This draft is already local.');
      const detail = row.local ? 'Keep local files and stop syncing here.' : 'Stop syncing here. No local files to keep or download.';
      const step = stepFor(row, 'skip', detail + (row.queued ? ' Cancel queued uploads.' : ''));
      step.revision = row.local?.revision ?? null;
      return { choice, rule: changeRule(old, choice, live.device), step };
    }
    const problem = bulkProblem(row, old, live.device);
    if (problem) return block(problem);
    if (row.cloud.state === 'none') {
      // Only a brand-new publication uses a transfer. Reuse approval, risk and signature checks with no install.
      return this.planItem(live, row, choice, [], true);
    }
    // Core exclusions also apply when this desktop is itself excluded.
    if (action === 'core' && old?.scope === 'core' && !assigned(old, live.device))
      return block('Already in Core. This machine stays excluded. Review the assignment in Manage machines to change it.');
    const rule = changeRule(old, choice, live.device);
    const step = stepFor(row, 'assign', 'Use the published revision. Each machine checks its own sync permissions.');
    return { choice, rule, step };
  }

  private async planItem(live: Live, row: SyncRow, choice: GuideChoice, targets: string[], publishing = false,
    confirmed?: TransferRequest['reviewed']): Promise<PlanItem> {
    const { itemId, action } = choice;
    const old = live.distribution.rules[itemId], variant = old?.variants[live.device];
    const local = live.local.managed[itemId];
    if (choice.deviceIds) this.checkDevices(choice.deviceIds);
    if (action === 'selected' && !choice.deviceIds?.length) invalid('Choose at least one machine for this skill.');
    const rule = changeRule(old, choice, live.device);
    if (rule && action === 'core' && choice.deviceIds && !publishing) {
      if (!choice.deviceIds.length) invalid('Keep at least one machine in Core.');
      rule.excluded = this.devices().map(d => d.id).filter(id => !choice.deviceIds!.includes(id));
    }
    const skip = (detail: string, problem = ''): PlanItem => ({ choice, rule, step: stepFor(row, 'skip', detail, problem) });
    const assign = (detail: string): PlanItem => ({ choice, rule, step: stepFor(row, 'assign', detail) });
    const block = (problem: string) => skip('Review this skill separately.', problem);
    if (action === 'skip') return skip(old ? 'Skip this machine and keep local copies.' : 'Keep this skill local.');
    if (!rule) return block('This skill has no Cloud assignment yet.');
    const remove = action === 'removeCore' || action === 'removeHere';
    const outgoing = publishing || (row.cloud.state === 'none' && (action === 'core' || action === 'selected') && !old);
    if (!outgoing || row.cloud.state !== 'none') {
      const problem = cloudProblem(row);
      if (problem) return block(problem);
    }
    if (remove && !old) return block('This skill has no Cloud assignment yet.');
    if (remove && variant) return assign('Stop following the shared version and preserve the customization here.');
    const reviewed = publishing && row.cloud.current && live.libraryId
      ? await this.deps.rpc('cloudLocal.conflictBase', { itemId, revision: row.local?.revision, libraryId: live.libraryId }) : null;
    this.guard(live, true);
    const promote = publishing && row.cloud.current && (variant?.base === row.cloud.current.revision || reviewed === row.cloud.current.revision);
    if (variant && action !== 'returnCore' && !promote) {
      if (!outgoing && (action === 'selected' || action === 'core')) return assign('Keep the customized version here.');
      return block('Return to the shared version before replacing this customization.');
    }
    const follows = row.local?.revision === row.cloud.current?.revision;
    if (action === 'returnCore' && (!variant || (variant.revision !== row.local?.revision && !follows) || old.scope === 'removed'))
      return block('Review the current customization first.');
    if (old?.scope === 'removed' && action === 'receive') return block('Choose Core or selected machines to restore this skill.');
    if (!outgoing && !old && action === 'core') rule.pending = false;
    if (!outgoing && !remove && !assigned(rule, live.device)) return assign('Update the assigned machines.');
    if (!outgoing && !remove && rule.pending && !row.cloud.current?.byThisMachine && !this.solo(live))
      return assign('Wait for Sync all machines before installing here.');
    const problem = localProblem(row);
    if (problem) return block(problem);
    if (outgoing) {
      if (!row.local?.approved || row.can.publish) return block(row.can.publish || 'Approve this revision first.');
      // Made from the Cloud version (or published from here): nothing in Kiln Cloud is left to review first.
      if (!promote && row.relation !== 'local-newer' && row.cloud.current && (local?.active ? local.revision !== row.cloud.current.revision : row.relation === 'diverged'))
        return block('Review the new Cloud version before publishing local changes.');
    } else if (!remove && action !== 'returnCore' && row.local && row.local.approved !== row.cloud.current?.revision &&
      (row.relation === 'local-newer' || row.relation === 'diverged' || (local && row.local.approved !== local.revision)))
      return block('Compare the local and Cloud revisions before replacing local changes.');
    if (remove && !local?.active) return assign('Change the assignment and keep unmanaged copies.');
    if (remove && local.revision !== row.local?.approved) return block('Review the changed local skill before removing copies.');
    const places = destinations(row, targets, outgoing);
    if (!publishing && places.problem && (remove || assigned(rule, live.device))) return block(places.problem);
    const request: TransferRequest = {
      itemId, automatic: false, action: outgoing ? 'publish' : remove ? 'remove' : 'receive',
      revision: outgoing ? row.local!.approved! : remove ? local.revision : row.cloud.current!.revision!,
      targetIds: remove ? local.targetIds : !publishing && assigned(rule, live.device) ? places.targetIds : [],
      ...(action === 'returnCore' ? { returnCore: true } : {}),
      ...(confirmed && outgoing ? { reviewed: confirmed } : {}),
    };
    try {
      const ticket = await this.transfers.preview(request, () => this.guard(live, true));
      return { choice, rule, ticket, step: ticket.step };
    } catch (error) {
      this.guard(live, true);
      return block(publicError(error).message);
    }
  }
  private async beginBatch(live: Live, view: SyncView, { publish, setup }: { publish: boolean; setup?: boolean }) {
    // Two blank folders (or two clones with an identity but no releases) can both discover an empty account.
    // Claim the reviewed digest before changing even the reporting choice. Only verified discovery can join.
    const first = publish && (!live.libraryId || view.rows.every(row => row.cloud.state === 'none'));
    const scope = first ? this.deps.sync.guidedScope() : null;
    const check = () => { this.guard(live, true); scope?.check(); };
    check();
    if (scope) {
      const access = this.deps.cloud.libraryAccess();
      if (!access) throw stale();
      const decision = await live.transport.mutation('distribution:claimFirstLibrary', {
        libraryId: scope.libraryId, keyGeneration: access.keyGeneration(), uploadsSince: this.deps.uploadsSince?.() ?? 0,
      });
      check();
      if (!['claimed', 'existing', 'join', 'busy'].some(state => state === decision)) throw stale();
      if (decision !== 'claimed' && !(decision === 'existing' && live.libraryId === scope.libraryId)) {
        if (live.libraryId) throw new SyncError('LIBRARY_MISMATCH', 'Another library is being shared. Refresh Machines and open the matching library.');
        throw new SyncError('JOIN_REQUIRED', 'Another machine started sharing. Refresh Machines and join the Cloud library when it appears. If setup stopped, try again later.');
      }
    }
    if (setup && live.local.setup !== 'complete') {
      // Retire a legacy "include future skills" choice before any change can trigger an inventory upload.
      await this.deps.report([]);
      check();
      live.reported = hash([]);
    }
    if (!publish || live.libraryId) return;
    live.creating = true;
    try {
      live.libraryId = await this.deps.sync.ensureLibrary(check);
    } finally { live.creating = false; }
    this.guard(live, true);
    live.stops.splice(0).forEach(stop => stop());
    this.watch(live);
    await this.read(live, 0);
  }
  private progress(live: Live, done: number, total: number) {
    live.progress = total ? { done, total } : undefined;
    if (total) this.deps.onChange?.();
  }
  private remember(local: SavedGuide, step: GuideStep, active: boolean) {
    const { itemId, revision, targetIds } = step;
    if (!revision) throw stale();
    delete local.privateIds[itemId];
    local.managed[itemId] = { revision, targetIds: [...targetIds], active };
  }
  private async perform(live: Live, item: PlanItem, reached: string[] = []) {
    const guard = () => this.guard(live, true);
    if (item.step.problem) return result(item.step, false);
    if (!item.ticket) return result(item.step, true);
    const { itemId, revision } = item.step;
    try {
      guard();
      return await this.transfers.apply(item.ticket, guard, {
        batch: true, reached: id => reached.push(id), written: id => this.usedUp(live, itemId, revision ?? '', [id]),
      });
    } catch (error) {
      guard();
      return result(item.step, false, publicError(error).message);
    }
  }
  private async apply(live: Live, view: SyncView, plan: Plan) {
    const { input, items } = plan;
    const accepted = new Set(items.filter(item => !item.step.problem).map(item => item.choice.itemId));
    if (plan.bulk === 'local') this.deps.sync.keepLocal(accepted);
    const publish = items.some(item => item.step.action === 'publish' && !item.step.problem);
    await this.beginBatch(live, view, { publish, setup: input.setup });
    const local = structuredClone(live.local);
    if (input.setup) {
      local.setup = 'complete';
      local.settings = input.settings;
      local.mappings = Object.fromEntries(input.settings.targetIds.map(id => [id, live.mappings[id]]));
    }
    for (const row of view.rows) {
      if (plan.bulk !== 'local' && row.follow && (input.setup || accepted.has(row.itemId))) {
        this.guard(live, true);
        await this.deps.sync.setFollow(row.itemId, false);
      }
    }
    this.guard(live, true);
    const rules = { ...live.distribution.rules };
    // By item index. An interrupted batch leaves the items it never started without an outcome.
    const outcomes: GuideOutcome[] = [];
    const changes = live.announced, transfers = items.filter(item => item.ticket && !item.step.problem).length;
    const failures: unknown[] = [];
    let interrupted = '', done = 0, next = 0;
    this.progress(live, 0, transfers);
    const perform = async (index: number) => {
      const item = items[index], { step } = item;
      // Receiving or removing acts on the shared assignment, so re-read it first. Publishing this machine's own approval does
      // not depend on it: read it only if the live subscription reported a change. The final write is compare-and-set.
      if (item.ticket && !step.problem && (step.action !== 'publish' || live.announced !== changes)) {
        try { await this.read(live, input.version); }
        catch (error) {
          if (!plan.bulk) throw error;
          this.guard(live, true);
          interrupted ||= publicError(error).message;
          return;
        }
      }
      const reached: string[] = [];
      outcomes[index] = await this.perform(live, item, reached);
      // A transfer confirmed in a review uses up an approval here, even if a later item stops the batch.
      if (item.ticket && outcomes[index].ok) live.approvedHere.delete(item.choice.itemId);
      else if (item.ticket && live.approvedHere.has(item.choice.itemId)) await this.inPlace(live, item.choice.itemId, step.revision ?? '', reached);
      this.guard(live, true);
      if (item.ticket && !step.problem) this.progress(live, ++done, transfers);
    };
    const more = () => next < items.length && !interrupted && !failures.length;
    // The first publication may create this library's Cloud identity. Once it exists, transfers share it and run a few at a
    // time: each one waits on several round trips, and the server accepts up to RELEASE_LIMITS.maxOpenUploads at once.
    while (more() && !this.deps.sync.catalogSnapshot()?.library) await perform(next++);
    await Promise.all(Array.from({ length: PARALLEL_TRANSFERS }, async () => {
      while (more()) await perform(next++).catch(error => { failures.push(error); });
    }));
    if (failures.length) throw failures[0];
    for (const [index, { choice, step, rule, ticket }] of items.entries()) {
      const { itemId } = choice;
      if (!outcomes[index]?.ok) continue;
      if (rule) rules[itemId] = rule;
      if (choice.action === 'skip') {
        if (plan.bulk === 'local' || (!rule && view.rows.some(row => row.itemId === itemId && row.local))) local.privateIds[itemId] = true;
        delete local.managed[itemId];
      } else if (ticket && rule) {
        this.remember(local, step, assigned(rule, live.device));
        for (const id of step.targetIds) local.mappings[id] = live.mappings[id];
      } else if (rule && assigned(rule, live.device)) delete local.privateIds[itemId];
    }
    // Batch transfers don't reread the library or their releases one by one. Read both once to show the new copies and versions.
    if (done) { await this.deps.sync.refresh().catch(() => {}); this.guard(live, true); }
    // Keep the local restriction even if a concurrent assignment prevents writing the exclusion.
    if (plan.bulk === 'local') this.save(live, local);
    if (!interrupted) {
      try { await this.write(live, rules); }
      catch (error) {
        if (!plan.bulk) throw error;
        this.guard(live, true);
        interrupted = publicError(error).message;
      }
    }
    if (interrupted) {
      // Publication and assignment are separate commits. A failed map write cannot undo a release.
      live.outcomes = items.map(({ step }, index) => {
        if (step.problem) return result(step, false);
        const previous = outcomes[index];
        if (previous && !previous.ok) return previous;
        const detail = plan.bulk === 'local' ? 'Sync stopped here. The Cloud exclusion is unconfirmed.'
          : previous && step.action === 'publish' ? 'Published. The assignment is unconfirmed.' : 'Assignment unconfirmed.';
        return result(step, false, detail + ' ' + interrupted);
      });
      return;
    }
    if (plan.bulk !== 'local') {
      this.resumeSharing(live, local);
      this.save(live, local);
    }
    live.outcomes = outcomes;
    for (const { step, choice } of items) {
      const row = view.rows.find(r => r.itemId === step.itemId);
      if (step.problem && choice.action !== 'skip' && !rules[step.itemId] && row?.local) live.refused.set(step.itemId, {
        step, approved: row.local.approved, release: row.cloud.current?.releaseId ?? null,
      });
      else live.refused.delete(step.itemId);
    }
    if (plan.bulk) {
      const saved = new Set(outcomes.filter(o => o.ok).map(o => o.itemId));
      for (const id of saved) live.failed.delete(id);
      live.review = live.review.filter(step => !saved.has(step.itemId));
    } else {
      live.failed.clear();
      live.review = items.filter(i => i.step.problem).map(i => i.step);
    }
  }

  private resumeSharing(live: Live, local: SavedGuide) {
    const resumed = Object.keys(live.local.privateIds).filter(id => !local.privateIds[id]);
    if (resumed.length) this.deps.sync.resumeSharing(resumed);
  }

  private async scope(live: Live, view: SyncView, input: GuideScopeInput) {
    const { itemId, deviceIds, scope } = input;
    if (input.version !== live.distribution.version) throw stale();
    const old = live.distribution.rules[itemId], row = view.rows.find(r => r.itemId === itemId);
    if (!old || !row || cloudProblem(row)) throw stale();
    this.checkDevices(deviceIds);
    if (!deviceIds.length) invalid('Keep at least one machine or remove the skill from Core.');
    const next = changeRule(old, { itemId, action: scope, deviceIds }, live.device)!;
    if (scope === 'core') {
      const trusted = this.devices().map(d => d.id);
      next.excluded = [...old.excluded.filter(id => !trusted.includes(id)), ...trusted.filter(id => !deviceIds.includes(id))];
    }
    await this.write(live, { ...live.distribution.rules, [itemId]: next });
  }

  private async afterApproval(live: Live, view: SyncView, input: GuideApprovalInput, basis: ApprovalBasis) {
    const { action, itemId, revision, deviceIds } = input;
    const row = view.rows.find(r => r.itemId === itemId);
    if (!row || localProblem(row) || row.local?.approved !== revision) throw stale();
    const local = structuredClone(live.local);
    if (action === 'local') {
      delete local.managed[itemId];
      local.privateIds[itemId] = true;
      this.save(live, local);
      live.outcomes = [result(stepFor(row, 'skip', 'Kept local.'), true)];
      return;
    }
    if (input.version !== live.distribution.version) throw stale();
    const old = live.distribution.rules[itemId];
    if (action === 'customize') {
      if (!old || old.scope === 'removed' || cloudProblem(row) || !row.cloud.current?.revision) throw stale();
      const reviewed = await this.deps.rpc('cloudLocal.conflictBase', { itemId, revision, libraryId: live.libraryId });
      this.guard(live, true);
      const base = typeof reviewed === 'string' && /^[a-f\d]{64}$/.test(reviewed) ? reviewed :
        old.variants[live.device]?.base ?? local.managed[itemId]?.revision ?? row.cloud.current.revision;
      const rule = { ...old, variants: { ...old.variants, [live.device]: { base, revision } } };
      await this.write(live, { ...live.distribution.rules, [itemId]: rule });
      live.outcomes = [result(stepFor(row, 'assign', 'Kept the customization on this machine.'), true)];
      return;
    }
    if (action === 'publish' && (!old || old.scope === 'removed')) throw stale();
    // The skill's folders here and where each is (the latest catalog), taken before publishing can change them. Only those it had,
    // where they were, when the request came: a folder chosen or moved while the approval was prepared waits for review.
    const now = { ...live.mappings, ...Object.fromEntries((this.deps.sync.catalogSnapshot()?.targets ?? []).map(t => [t.targetId, t.mapping])) };
    const defaults = basis.defaults ?? live.local.settings.targetIds;
    const before = new Set(basis.row ? chosenTargets(basis.row, defaults) : basis.places === this.deps.sync.placesVersion() ? defaults : []);
    const folders = Object.fromEntries(chosenTargets(row, live.local.settings.targetIds)
      .filter(id => now[id] && before.has(id) && (basis.mappings[id] ?? now[id]) === now[id]).map(id => [id, now[id]]));
    // Only a version that installs here is confirmed: this machine is assigned and syncs the skill. One that doesn't withdraws
    // an earlier approval.
    const confirm = (rule: DistributionRule) => {
      if (assigned(rule, live.device) && row.included && basis.row?.included !== false)
        live.approvedHere.set(itemId, { revision, targets: folders, ...(action === 'receive' && input.installHere ? { inReview: true as const } : {}) });
      else live.approvedHere.delete(itemId);
    };
    if (action === 'receive') {
      if (!old || old.scope === 'removed' || cloudProblem(row) || row.cloud.current?.revision !== revision) throw stale();
      const rule = structuredClone(old);
      delete rule.variants[live.device];
      await this.write(live, { ...live.distribution.rules, [itemId]: rule });
      confirm(rule);
      live.outcomes = [];
      await this.reconcile(live, view);
      return;
    }
    const choice: GuideChoice = action === 'publish'
      ? { itemId, action: old.scope === 'selected' ? 'selected' : 'core', deviceIds: old.included }
      : { itemId, action, deviceIds };
    // Approval confirms publishing, and installing this exact revision here (approvedHere). Other local changes still require
    // this machine's signed-build policy or a separate preview.
    const item = await this.planItem(live, row, choice, [], true, input.reviewed);
    this.guard(live, true);
    if (action === 'publish') {
      item.rule = structuredClone(old);
      delete item.rule.variants[live.device];
    }
    if (!item.step.problem) {
      await this.beginBatch(live, view, { publish: true });
      await this.read(live, input.version);
    }
    const outcome = await this.perform(live, item);
    this.guard(live, true);
    live.outcomes = [outcome];
    if (!outcome.ok || !item.rule) return;
    await this.write(live, { ...live.distribution.rules, [itemId]: item.rule });
    // A failed publication above changes nothing.
    confirm(item.rule);
    this.remember(local, { ...item.step, targetIds: local.managed[itemId]?.targetIds ?? [] }, assigned(item.rule, live.device));
    this.resumeSharing(live, local);
    this.save(live, local);
    await this.deps.sync.refresh();
    this.guard(live);
    await this.reconcile(live, this.deps.sync.view());
  }

  /** Whether this machine's approval covers writing a revision into a folder: one synced when it was given, not yet written, and
   * where its saved mapping still holds (checked against a fresh catalog just before writing). */
  private covers(live: Live, itemId: string, revision: string, targetId: string) {
    const here = live.approvedHere.get(itemId);
    return Boolean(here && here.revision === revision && here.targets[targetId] !== undefined && here.targets[targetId] === live.local.mappings[targetId]);
  }
  /** Whether this machine's approval may cover a transfer: a receive of that exact revision, each folder either covered or (as the
   * view shows) holding it already. The transfer's preview then names the folders it writes, and each of those must be covered. */
  private approvedTransfer(live: Live, request: TransferRequest, row: SyncRow) {
    const here = live.approvedHere.get(request.itemId);
    return Boolean(here && this.deps.approvalTrust?.() && request.action === 'receive' && request.revision === here.revision
      && request.targetIds.every(id => this.covers(live, request.itemId, request.revision, id) || (row.cloud.current?.revision === here.revision
        && row.copies.some(c => c.targetId === id && (c.current || c.matchesCurrent)))));
  }
  /** That revision is in place in these folders, however it got there: an approval here no longer covers them. */
  private usedUp(live: Live, itemId: string, revision: string, targetIds: string[]) {
    const here = live.approvedHere.get(itemId);
    if (!here || here.revision !== revision || !targetIds.some(id => id in here.targets)) return;
    const targets = Object.fromEntries(Object.entries(here.targets).filter(([id]) => !targetIds.includes(id)));
    if (Object.keys(targets).length) live.approvedHere.set(itemId, { ...here, targets });
    else live.approvedHere.delete(itemId);
  }
  /** After a failed transfer: a folder can hold the new version though its call failed (a later step of that call did). Read
   * the library again, so folders it is in now no longer count as approved for another write. If it can't be read, every folder
   * the transfer sent a write to (`reached`) stops counting; those it never reached keep the approval. */
  private async inPlace(live: Live, itemId: string, revision: string, reached: readonly string[]) {
    const read = await this.deps.sync.refreshLocal().then(() => true, () => false);
    this.guard(live);
    if (!read) return this.usedUp(live, itemId, revision, [...reached]);
    const row = this.deps.sync.view().rows.find(r => r.itemId === itemId);
    if (row && row.cloud.current?.revision === revision)
      this.usedUp(live, itemId, revision, row.copies.filter(c => c.current || c.matchesCurrent).map(c => c.targetId));
  }

  private accessOf(deviceId: string): MachineAccess { return this.deps.cloud.accessOf?.(deviceId) ?? 'change'; }
  /** Every linked machine may change this one. */
  private open() {
    const state = this.deps.cloud.state();
    return state.status === 'connected' && state.machines.every(m => m.self || m.status === 'pending' || this.accessOf(m.id) === 'change');
  }
  /** The person approved installing exactly this version here in its own review: their choice, whoever assigned or published it. */
  private confirmedHere(live: Live, request: TransferRequest) {
    const here = live.approvedHere.get(request.itemId);
    return request.action === 'receive' && here?.revision === request.revision && Boolean(here.inReview);
  }
  /** What the machines behind a task may do here, the least of them, and which one that is. */
  private allowed(live: Live, task: Task, row: SyncRow): { access: MachineAccess; by: string } {
    const { itemId } = row, assignment = live.assignments.now?.rules[itemId];
    if (this.confirmedHere(live, task.request)) return { access: 'change', by: live.device };
    const makers = changedBy(task, row, live.local.managed[itemId], assignment?.by ?? null);
    const found = makers.map((id): { access: MachineAccess; by: string } => {
      if (id === live.device) return { access: 'change', by: id };
      if (id) return { access: this.accessOf(id), by: id };
      // Nobody can say who made this one. Every linked machine may change this one, or the person decides.
      return { access: !assignment?.ask && this.open() ? 'change' : 'ask', by: '' };
    });
    const access = leastAccess(found.map(f => f.access));
    return found.find(f => f.access === access) ?? { access, by: live.device };
  }

  private async reconcile(live: Live, view: SyncView) {
    if (live.local.setup !== 'complete' || !live.libraryId) return;
    if (live.assignments.saved !== live.assignments.now) this.save(live, live.local);
    const review: GuideStep[] = [], outcomes: GuideOutcome[] = [], withheld: GuideWithheld[] = [];
    const { version } = live.distribution, rules = this.rules(live);
    const trusted = this.deps.writeTrust();
    const ready: (Task & { key: string; row: SyncRow })[] = [];
    for (const row of view.rows) {
      const { itemId } = row, rule = rules[itemId];
      if (!rule) continue;
      // A stale view (a failed read) can show an older Cloud version, so only a new approval here retires this one. That version
      // shown in place in a folder it covers, however it got there, uses up that folder (whatever another still waits for).
      const here = live.approvedHere.get(itemId);
      if (here && row.local?.approved !== here.revision) live.approvedHere.delete(itemId);
      else if (here && row.cloud.current?.revision === here.revision)
        this.usedUp(live, itemId, here.revision, row.copies.filter(c => c.current || c.matchesCurrent).map(c => c.targetId));
      let task = proposedTask(row, rule, live.device, live.local, live.mappings, trusted);
      if (task && !trusted && this.approvedTransfer(live, task.request, row)) task = proposedTask(row, rule, live.device, live.local, live.mappings, true);
      if (!task) {
        // Nothing to write: the approved version is already in place here, however it got there. That used up the approval.
        if (here && row.cloud.current?.revision === here.revision) live.approvedHere.delete(itemId);
        live.failed.delete(itemId);
        continue;
      }
      const { step, request } = task, { access, by } = this.allowed(live, task, row);
      // What is newer here is this machine's own to share, whoever published the older version.
      if (!offersChanges(access) && step.review !== 'publish') {
        withheld.push({ itemId, title: row.title, action: step.action, by });
        live.failed.delete(itemId);
        continue;
      }
      if (access === 'ask') step.problem ||= by ? `${this.devices().find(d => d.id === by)?.label ?? 'Another machine'} changed this. Review it before it changes this machine.`
        : 'Another machine changed this while this one was offline. Review it here.';
      const key = hash([request, row, rule, live.local.settings, live.mappings]);
      const failure = live.failed.get(itemId);
      if (failure?.key === key && !step.problem) Object.assign(step, { problem: failure.problem }, failure.review ? { review: failure.review } : {});
      if (view.readOnly) step.problem ||= 'Check your Kiln Cloud access before syncing.';
      if (step.problem) review.push(step);
      else ready.push({ ...task, key, row });
    }
    for (const [itemId, refused] of live.refused) {
      const row = view.rows.find(r => r.itemId === itemId);
      if (!row?.local || row.local.deleted || rules[itemId] || live.local.privateIds[itemId] ||
        row.local.approved !== refused.approved || (row.cloud.current?.releaseId ?? null) !== refused.release) live.refused.delete(itemId);
      else if (!review.some(step => step.itemId === itemId)) review.push(refused.step);
    }
    // Collect all review items even if a live change interrupts the first transfer.
    live.review = review; live.withheld = withheld;
    if (ready.length > maxAutomaticBatch) this.schedule();
    for (const { step, request, key, row } of ready.slice(0, maxAutomaticBatch)) {
      const { itemId } = request;
      const changes = live.changed, places = live.places, uploads = this.deps.uploadsSince?.() ?? null;
      const approvedHere = this.approvedTransfer(live, request, row), reached: string[] = [];
      const allowed = () => this.deps.writeTrust() || (approvedHere && Boolean(this.deps.approvalTrust?.()));
      // The person may take away what the other machine can do here at any moment, also while its change is being prepared. A
      // version they approved here themselves is theirs for the whole transfer: writing it uses up that approval part way through.
      const confirmed = this.confirmedHere(live, request);
      const permitted = () => confirmed || this.allowed(live, { request, step }, row).access === 'change';
      // Checked before each step, so quitting, a library switch or an operator's pause stops an approved install too, and so
      // do a folder choice made since the view was read and uploads paused and resumed meanwhile (the transfer's scope check).
      const moved = () => changes !== live.changed || places !== this.deps.sync.placesVersion() || uploads !== (this.deps.uploadsSince?.() ?? null);
      const guard = () => {
        this.guard(live, true);
        if (!allowed() || !permitted() || moved()) throw stale();
      };
      let outcome: GuideOutcome;
      try {
        guard();
        const ticket = await this.transfers.preview(request, guard);
        guard();
        if (ticket.step.problem) outcome = result(ticket.step, false);
        // Writes on an approval here go only into folders it still covers: not one it already updated, which may hold another
        // version by now (History, say).
        else if (!this.deps.writeTrust() && !this.transfers.writes(ticket).every(id => this.covers(live, itemId, request.revision, id)))
          outcome = result({ ...step, problem: 'This build requires local review. Review and confirm the changes here.' }, false);
        else {
          // Re-read the signed assignment just before writing. A live invalidation during apply also trips the guard.
          await this.read(live, version);
          guard();
          if (request.targetIds.length) {
            const catalog = await this.deps.rpc('cloudLocal.catalog', {}) as ReturnType<CloudLocal['catalog']>;
            guard();
            if (request.targetIds.some(id => catalog.targets.find(t => t.targetId === id)?.mapping !== live.local.mappings[id])) throw stale();
          }
          outcome = await this.transfers.apply(ticket, guard, {
            batch: true, reached: id => reached.push(id), written: id => this.usedUp(live, itemId, request.revision, [id]),
          });
        }
      } catch (error) {
        this.guard(live);
        if (approvedHere) await this.inPlace(live, itemId, request.revision, reached);
        // Run again on what changed. Lost permission isn't this transfer failing: it waits for review, without a stored failure,
        // until the permission returns (which wakes the guide).
        if (moved() || live.distribution.version !== version || !allowed() || !permitted()) {
          this.schedule(); break;
        }
        outcome = result(step, false, publicError(error).message);
      }
      this.guard(live);
      outcomes.push(outcome);
      if (outcome.ok) {
        // The approval here confirmed one transfer. A failed one (a busy library, say) keeps it for the retry.
        live.approvedHere.delete(itemId);
        const local = structuredClone(live.local);
        this.remember(local, step, request.action !== 'remove');
        this.save(live, local);
        live.failed.delete(itemId);
      } else {
        if (approvedHere) await this.inPlace(live, itemId, request.revision, reached);
        live.failed.set(itemId, { key, problem: outcome.detail, review: outcome.review });
        review.push({ ...step, problem: outcome.detail, ...(outcome.review ? { review: outcome.review } : {}) });
      }
    }
    this.guard(live);
    if (outcomes.length) live.outcomes = outcomes;
    const count = outcomes.filter(o => o.ok).length;
    if (count) { await this.deps.sync.refreshLocal().catch(() => {}); this.guard(live); }
    if (count) {
      await this.report(live);
      this.guard(live);
      if (live.local.settings.notifications) this.deps.notify?.(`Kiln Cloud synced ${count} skill${count === 1 ? '' : 's'} on this machine.`);
    }
  }
}
