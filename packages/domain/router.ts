import { scanAgents, importAgents } from './agents-import';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { idSchema, hashSchema, type SkillInvocation } from '../protocol/schema';
import { invariant } from './errors';
import { prepareLocalLibrary, Workbench } from './workbench';
import { DeploymentService, type UpdateResult } from '../deployment/service';
import { readInvocation, setModelInvocation } from './invocation';
import { checkpoint, gitDiff, gitStatus, inventory, sync } from '../git/service';
import { Publisher, type Composer } from '../git/publish';
import { codexDescriber, type Describer } from '../agent/summarise';
import { detectProviders, resetProviderDetection } from '../providers/service';
import { OfficialClients } from '../providers/clients';
import { browserSources } from '../providers/browsers';
import { WorkbenchError } from './errors';
import { conflicts, finishMerge, mergeFetched, resolveItemConflict } from '../git/conflicts';
import { findDefaultRepository, githubLoginStatus, githubState, listGitHubRepositories, listKilnRepositories, cloneGitHub, publishGitHub, startGitHubLogin } from '../git/github';
import { applyInfrastructure, defaultParent, infrastructurePlan, initialiseRepository, inspectRepositoryFolder, standardStatus } from '../git/standard';
import { diagnose, repair } from './doctor';
import { importLocalSkills, scanLocalSkills } from './skills-import';
import { previewSync } from './sync-preview';
import { applyMigration, migrationPlan } from '../git/migration';
import { HomeFiles } from '../home/service';
import { SessionStartMeter } from '../home/session-start';
import { FleetService, type FleetOptions } from '../fleet/service';
import { reportTriggers } from '../fleet/triggers';
import { ProjectInstalls } from '../deployment/projects';
import { RepoImports } from './repo-import';
import { McpServers } from '../deployment/mcp';
import { UsageService, type LibraryView } from '../usage/service';
import { factsCache } from './revision-facts';
import { CloudLocal } from './cloud-local';
import { CloudOperations } from './cloud-operations';
import type { RemoteWriteGate } from './cloud-gate';

import { BackgroundFetch, pullFetched, pushToGitHub, type PullResult } from '../git/sync';
import { GitQueue } from '../git/queue';
import { git } from '../git/run';

const sourceSchema = z.object({ source: z.string().min(1).optional() });
/** Methods that can change how published items are organised or which installs are wanted; see `Router.organiseSoon`. */
const organisingMethods = new Set(['items.move', 'items.reorder', 'items.meta', 'items.trash', 'items.update', 'items.consolidate', 'items.unconsolidate', 'items.distinct', 'collections.save', 'collections.create', 'collections.rename', 'collections.move', 'collections.delete', 'skills.install', 'skills.remove', 'skills.removeAllLocal', 'skills.sync', 'library.sync', 'skills.import', 'deploy.apply', 'deploy.uninstall', 'deploy.rollback', 'deploy.approveKept']);
export type RouterOptions = { log?: (event: string, fields?: Record<string, unknown>) => void; /** Overrides the commit-message writer (tests inject a stub); `null` skips the agent and uses the plain message. */ composer?: Composer | null; /** Writes revision notes the user left empty; defaults to the commit-message model, `null` (or `composer: null`) keeps the placeholder. */ describer?: Describer | null; home?: HomeFiles; /** Machine reports: app version, publish timing. Reporting after changes starts only with `fleet.start`. */ fleet?: Omit<FleetOptions, 'log'>; /** The desktop main process's gate for Kiln Cloud remote writes (cloud-gate.ts). Absent: every remote write is refused. Never set by the CLI. */ remoteWrites?: RemoteWriteGate };
/**
 * What `skills.invocation` did: `changed` is false when the skill already said so. `approval`: `carried` when the new revision is
 * approved (the approval carried over from a flag-only change), `draft` when it waits for the user. `update` is what happened to
 * installed copies, null for a draft.
 */
export type InvocationResult = { itemId: string; title: string; revision: string; changed: boolean; approval: 'carried' | 'draft'; invocation: SkillInvocation; update: UpdateResult | null };
export class Router {
  readonly clients: OfficialClients;
  readonly deployments: DeploymentService;
  readonly publisher: Publisher;
  /**
   * Every Git job that touches refs or the network, one at a time: approval and organisation commits and pushes, background
   * fetches, pulls and merges, machine reports, and the Settings buttons. See packages/git/queue.ts.
   */
  readonly gitQueue = new GitQueue();
  /** Background fetch with GitHub; idle unless the desktop app asks for it. Machine reports ride it instead of fetching again. */
  readonly fetcher: BackgroundFetch;
  private organiseTimer?: ReturnType<typeof setTimeout>;
  /** Items whose desired installs changed since the last organisation job was queued. */
  private installsChanged = new Set<string>();
  /** What organising calls touched since the last organisation job was considered (see `noteOrganised`). */
  private organiseHint: { ids: Set<string>; all?: boolean; distinct?: boolean } = { ids: new Set() };
  readonly home: HomeFiles;
  /** What each harness loads when a session starts on this machine (home/session-start.ts); caches file reads between calls. */
  readonly sessionStart: SessionStartMeter;
  readonly fleet: FleetService;
  /** Install into any project folder, enrolling it on first use. */
  readonly projects: ProjectInstalls;
  /** Skills and agents from GitHub repositories: scan, preview, import, and the list of public skill repositories (repo-import.ts). */
  readonly repos: RepoImports;
  /** MCP servers: import from client configs, install one entry per client config (deployment/mcp.ts). */
  readonly mcp: McpServers;
  /** Skill use and token spend from this machine's Claude Code and Codex logs (packages/usage); machine-private. */
  readonly usage: UsageService;
  /** Kiln Cloud's local half: freezing, receiving, approving and installing exact revisions (cloud-local.ts). Main process only. */
  readonly cloudLocal: CloudLocal;
  /** Kiln Cloud remote requests: propose, apply, status and cancel for one exact install, behind the main process's gate (cloud-operations.ts). Main process only. */
  readonly cloudOperations: CloudOperations;
  /** Names each skill revision installs under, for mapping logged uses to items; keyed by revision hash. */
  private usageNames = new Map<string, string[]>();
  private readonly describer: Describer | null;
  private readonly log: (event: string, fields?: Record<string, unknown>) => void;
  constructor(readonly wb: Workbench, options: RouterOptions = {}) {
    this.deployments = new DeploymentService(wb);
    this.fetcher = new BackgroundFetch(wb, this.gitQueue);
    // No commit carries a revision held back from GitHub (cloud-local.ts), not even beside another revision of the same item.
    this.publisher = new Publisher(wb, options.log, options.composer, this.gitQueue, this.fetcher, () => this.cloudLocal.githubHoldCheck());
    this.describer = options.describer !== undefined ? options.describer : options.composer === null ? null : codexDescriber;
    this.log = options.log ?? (() => {});
    this.clients = new OfficialClients({ stateFile: path.join(path.dirname(wb.local), 'official-clients.json'), onProcess: (pid, running) => this.log('agent.process', { pid, running }) });
    this.fleet = new FleetService(wb, this.deployments, { ...options.fleet, log: this.log }, { queue: this.gitQueue, fetcher: this.fetcher });
    this.home = options.home ?? new HomeFiles({ privateRoot: path.dirname(wb.local), projects: () => wb.targets().filter(t => t.scope === "project").map(t => t.root) });
    this.repos = new RepoImports(wb);
    this.projects = new ProjectInstalls(wb, this.deployments, () => this.home.savedProjects(), args => this.installSkill(args));
    this.mcp = new McpServers(wb, this.home);
    this.usage = new UsageService({ local: wb.local, home: this.home.home, env: this.home.env });
    this.cloudLocal = new CloudLocal(wb, this.deployments);
    this.cloudOperations = new CloudOperations(wb, this.deployments, options.remoteWrites);
    this.sessionStart = new SessionStartMeter({ home: this.home.home, env: this.home.env, projects: () => [...wb.targets().filter(t => t.scope === 'project').map(t => t.root), ...this.home.savedProjects()] });
  }
  /** Saves the revision at once, then fills in a generated note in the background when the user left "What changed?" empty. */
  private updateItem(args: unknown) {
    const data = z.object({ id: idSchema, expect: hashSchema, summary: z.string().default('') }).passthrough().parse(args);
    const before = data.summary.trim() || !this.describer ? null : this.wb.getRevision(data.id, data.expect);
    const updated = this.wb.update(args);
    if (before && updated.revision !== data.expect) {
      const after = this.wb.getRevision(updated.id), settings = this.wb.settings();
      const folder = path.join(this.wb.local, 'runs', `describe-${updated.revision.slice(0, 12)}`); fs.mkdirSync(folder, { recursive: true });
      const describe = (revision: typeof before) => `title: ${revision.title}\ncollection: ${revision.collection}\ntags: ${revision.tags.join(', ')}\nsource: ${revision.source}\nfiles: ${Object.keys(revision.files).join(', ') || 'none'}\n\n${revision.content}`;
      void this.describer!({ title: after.title, kind: after.kind, before: describe(before), after: describe(after), model: settings.commitModel, effort: settings.commitEffort, folder, signal: new AbortController().signal })
        .then(summary => this.wb.describeRevision(updated.id, updated.revision, summary))
        .catch(error => this.log('revision.describe.failed', { itemId: updated.id, message: error instanceof Error ? error.message : String(error) }))
        .finally(() => fs.rmSync(folder, { recursive: true, force: true }));
    }
    return updated;
  }
  call(method: string, args: unknown = {}) {
    const watch = organisingMethods.has(method) && this.autoSyncReady();
    const before = watch ? this.wb.installs() : null;
    const result = this.route(method, args);
    const settled = (value: unknown) => {
      if (before) {
        const after = this.wb.installs();
        for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) if (JSON.stringify(before[id]) !== JSON.stringify(after[id])) this.installsChanged.add(id);
        this.noteOrganised(method, args, value);
        this.organiseSoon();
      }
      // Guided transfers notify the account inventory through inventoryRpc. They must not also
      // enqueue a legacy Git machine report, even if that independent feature is enabled.
      const guided = method.startsWith('cloudLocal.') && (args as { guided?: unknown } | null)?.guided;
      if (reportTriggers.has(method) && !guided) this.fleet.changed();
      if (method === 'git.sync' || method === 'git.merge' || method === 'git.finishMerge' || method === 'sync.pull' || method === 'sync.push' || method === 'library.sync') this.fleet.afterPull();
    };
    // Calls that wait for the Git queue (pulls, merges, installing what is marked) are followed up once they have run.
    if (result instanceof Promise) return result.then(value => { settled(value); return value; });
    settled(result);
    return result;
  }
  private autoSyncReady() { return this.wb.repositoryState().ready; }
  /**
   * Which items an organising call touched, from its input and result, so deciding whether to publish looks at those alone (see
   * `Publisher.organise`). Collection changes can rename the collection of any item, so they ask for every published item.
   */
  private noteOrganised(method: string, args: unknown, result: unknown) {
    if (method.startsWith('collections.')) { this.organiseHint.all = true; return; }
    if (method === 'items.distinct' || method === 'items.consolidate' || method === 'items.unconsolidate') this.organiseHint.distinct = true;
    const add = (value: unknown) => {
      if (typeof value === 'string') this.organiseHint.ids.add(value);
      else if (Array.isArray(value)) value.forEach(add);
      else if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') this.organiseHint.ids.add((value as { id: string }).id);
    };
    for (const source of [args, result]) {
      if (Array.isArray(source)) { add(source); continue; }
      if (!source || typeof source !== 'object') continue;
      const record = source as Record<string, unknown>;
      for (const key of ['id', 'ids', 'itemId', 'itemIds', 'keep', 'kept', 'merged', 'restored', 'moved', 'items']) add(record[key]);
    }
  }
  /** Organisation of published items follows them to GitHub a moment later, so a burst of moves makes one commit. */
  private organiseSoon() {
    clearTimeout(this.organiseTimer);
    this.organiseTimer = setTimeout(() => this.flushOrganisation(), Number(process.env.KILN_ORGANISE_DELAY_MS) || 1500);
    this.organiseTimer.unref?.();
  }
  /** Queues the organisation job now instead of after the pause. Returns it, or null when nothing needs publishing. */
  flushOrganisation() {
    clearTimeout(this.organiseTimer); this.organiseTimer = undefined;
    const installIds = [...this.installsChanged], hint = this.organiseHint; this.installsChanged.clear(); this.organiseHint = { ids: new Set() };
    try { return this.autoSyncReady() ? this.publisher.organise(installIds, hint) : null; }
    catch (error) { this.log('publish.organise.failed', { message: error instanceof Error ? error.message : String(error) }); return null; }
  }
  /**
   * Pull, in its turn in the Git queue: brings in what the last fetch found, then pushes whatever this machine still has waiting
   * (approvals whose push GitHub refused, a merge just made). A push that fails is reported beside the pull, which still happened.
   */
  private async pull(): Promise<PullResult & { pushError?: string }> {
    const result = await pullFetched(this.wb);
    if (result.status === 'pulled' || result.status === 'merged') this.log('sync.pulled', { status: result.status, count: result.count });
    if (result.status === 'blocked' || result.status === 'diverged' || !(await gitStatus(this.wb.root)).ahead) { await this.publisher.settle(); return result; }
    try { await this.pushWaiting(); return result; }
    catch (error) { const pushError = error instanceof Error ? error.message : String(error); this.log('sync.push.failed', { message: pushError }); return { ...result, pushError }; }
  }
  /**
   * Catches this machine up with GitHub in one step (`kiln sync`): fetch, pull, then install what the library asks of this machine
   * and the skills approved since the last sync (`FleetService.sync`). Copies edited here are skipped unless `force` sets them aside.
   * When the fetch fails (offline) or the pull is refused, that is reported and what this checkout already has is installed anyway.
   */
  private async syncLibrary(input: unknown) {
    const { force } = z.object({ force: z.boolean().default(false) }).parse(input ?? {});
    let fetchError = '', pull: Awaited<ReturnType<Router['pull']>> | { status: 'unavailable'; reason: string };
    if (this.autoSyncReady()) {
      fetchError = (await this.fetcher.fetch()).error;
      try { pull = await this.gitQueue.run(() => this.pull()); }
      catch (error) { pull = { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) }; }
    } else pull = { status: 'unavailable', reason: 'This library is not a Git repository on GitHub; installing what it already has.' };
    const history = this.fleet.seenApprovals();
    const installs = await this.fleet.sync({ force, newApprovals: true, fetchAgeMs: 60_000 });
    const warning = 'problem' in history ? `Newly approved skills were not checked: Kiln's record of approvals it has already seen can't be read (${history.problem}). Repair or delete fleet/seen-approved.json in Kiln's private data, then sync again.` : '';
    // Publish every install wish that differs from the last commit, including ones left unpublished before this run.
    if (this.autoSyncReady()) {
      const file = path.relative(this.wb.root, path.join(this.wb.canonical, 'installs.json')).split(path.sep).join('/');
      let committed: Record<string, unknown> = {}; try { committed = JSON.parse(await git(this.wb.root, ['show', `HEAD:${file}`])); } catch { /* Never committed. */ }
      const current = this.wb.installs();
      for (const id of new Set([...Object.keys(committed), ...Object.keys(current)])) if (JSON.stringify(committed[id]) !== JSON.stringify(current[id])) this.installsChanged.add(id);
    }
    return { fetchError, pull, installs, ...(warning ? { warning } : {}) };
  }
  /** Pushes this machine's commits, merging GitHub's first when it has moved on, and marks failed approvals that went with them done. */
  private async pushWaiting() {
    try { return await pushToGitHub(this.wb, this.fetcher); }
    finally { await this.wb.refreshGit(); await this.publisher.settle(); }
  }
  private route(method: string, args: unknown) {
    switch (method) {
      case 'snapshot': { const snapshot = this.wb.snapshot(); return { ...snapshot, publish: this.publisher.list(), stamps: { installations: this.deployments.installationsStamp(snapshot) } }; }
      case 'publish.jobs': return this.publisher.list();
      case 'library.previewSync': return this.previewSync(args);
      case 'library.doctor': return this.doctor();
      case 'library.fix': return repair(this);
      case 'publish.retry': return this.publisher.retry(z.object({ id: idSchema }).parse(args).id);
      case 'settings.youtube': return this.wb.saveYouTubeAuth(args);
      case 'settings.youtubeSources': return browserSources(undefined, undefined, undefined, this.wb.settings());
      case 'settings.distill': return this.wb.saveDistillTypes(args);
      case 'home.list': return this.home.list();
      case 'home.read': return this.home.read(z.object({ key: z.string() }).parse(args).key);
      case 'home.save': return this.home.save(args);
      case 'home.backups': return this.home.backups(z.object({ key: z.string() }).parse(args).key);
      case 'home.backup': return this.home.backup(args);
      case 'home.restore': return this.home.restore(args);
      case 'home.addProject': return this.home.addProject(args);
      case 'home.add': return this.home.add(args);
      case 'home.remove': return this.home.remove(args);
      case 'github.status': return githubState(this.wb.root);
      case 'github.repositories': return listGitHubRepositories();
      case 'github.defaultRepository': return findDefaultRepository();
      case 'github.kilnRepositories': return listKilnRepositories();
      case 'repository.defaultParent': return defaultParent();
      case 'repository.inspect': return inspectRepositoryFolder(args);
      case 'skills.scanLocal': return scanLocalSkills(this.wb);
      case 'skills.importLocal': return importLocalSkills(this.wb, args);
      case 'github.login': return startGitHubLogin();
      case 'github.loginStatus': return githubLoginStatus();
      case 'github.clone': return cloneGitHub(args);
      case 'github.publish': return publishGitHub(args);
      case 'repository.status': return standardStatus(this.wb.root);
      // A library used without GitHub: only a folder of Kiln's own qualifies, checked in the domain (Workbench.localStatus).
      case 'repository.localStatus': return this.wb.localStatus();
      case 'repository.useLocally': z.object({ confirm: z.literal(true) }).parse(args); return this.wb.useLocally();
      case 'repository.prepareLocal': return prepareLocalLibrary(args);
      case 'repository.create': return initialiseRepository(args);
      case 'repository.infrastructurePlan': return infrastructurePlan(this.wb.root);
      case 'repository.upgrade': return applyInfrastructure(this.wb.root, z.object({ expect: z.string(), confirm: z.literal(true) }).parse(args).expect);
      case 'repository.migrationPlan': return migrationPlan(this.wb.root, sourceSchema.parse(args).source);
      case 'repository.migrate': { const a = z.object({ expect: z.string(), confirm: z.literal(true), source: z.string().min(1).optional() }).parse(args); return applyMigration(this.wb, a.expect, a.source); }
      case 'items.list': { const a = z.object({ query: z.string().default(''), archived: z.boolean().default(false) }).parse(args); return this.wb.search(a.query, a.archived); }
      case 'items.search': { const a = z.object({ query: z.string().default(''), archived: z.boolean().default(false), limit: z.number().int().positive().max(1000).optional() }).parse(args); return this.wb.rankedSearch(a.query, a); }
      case 'items.read': return this.wb.detail(z.object({ id: idSchema }).parse(args).id);
      case 'items.origins': return this.wb.origins(args);
      case 'items.revision': { const a = z.object({ id: idSchema, revision: hashSchema }).parse(args); return this.wb.getRevision(a.id, a.revision); }
      case 'items.create': return this.wb.create(args);
      case 'items.update': return this.updateItem(args);
      case 'items.meta': return this.wb.setMeta(args);
      case 'items.move': return this.wb.moveItems(args);
      case 'items.trash': return this.trash(args);
      case 'items.restore': return this.wb.restore(args);
      case 'items.purge': return this.wb.purge(args);
      case 'items.duplicates': return this.duplicates();
      case 'items.consolidate': return this.consolidate(args);
      case 'items.unconsolidate': return this.unconsolidate(args);
      case 'items.distinct': return this.wb.markDistinct(args);
      case 'repos.scan': return this.repos.scan(args);
      case 'repos.preview': return this.repos.preview(args);
      case 'repos.import': return this.repos.import(args);
      case 'repos.source': return this.repos.source(args);
      case 'repos.registries': return this.repos.registries();
      case 'repos.saveRegistries': return this.repos.saveRegistries(args);
      case 'repos.mine': return this.repos.mine(args);
      case 'agents.scan': return scanAgents(this.wb, args);
      case 'agents.import': return importAgents(this.wb, args);
      case 'skills.install': return this.installSkill(args);
      case 'skills.previewRemoval': return this.deployments.previewRemoval(args);
      case 'skills.removeAllLocal': return this.deployments.removeAllLocal(args);
      case 'skills.remove': return this.deployments.removeSkill(args);
      case 'skills.scan': return this.deployments.scan(z.object({ targetId: idSchema }).parse(args).targetId);
      case 'skills.cleanEntry': return this.deployments.cleanScanEntry(args);
      case 'skills.import': return this.deployments.importExternal(args);
      case 'skills.sync': return this.fleet.sync();
      case 'library.sync': return this.syncLibrary(args);
      // This machine's id and name only: no Git, nothing published (Machines while it manages this machine alone).
      case 'fleet.identity': return this.fleet.identity();
      case 'fleet.view': return this.fleet.view(args);
      case 'fleet.live': return this.fleet.live();
      case 'fleet.report': return this.fleet.report();
      case 'fleet.start': return this.fleet.start();
      case 'fleet.rename': return this.fleet.rename(args);
      case 'fleet.mark': return this.fleet.mark(args);
      case 'skills.update': return this.published(this.deployments.updateInstalls(args));
      case 'skills.invocation': return this.setInvocation(args);
      case 'context.sessionStart': return this.sessionStart.measure(args);
      case 'usage.scan': return this.usage.scan(args);
      case 'usage.report': return this.usageReport(args);
      case 'usage.item': return this.usage.item(args, this.usageLibrary(false));
      case 'usage.prices': return this.usage.prices(args);
      case 'skills.updateOutdated': return this.deployments.updateOutdated(args);
      case 'deploy.keepCopy': return this.deployments.keepCopy(args);
      case 'deploy.approveKept': return this.published(this.deployments.approveKept(args));
      case 'projects.known': return this.projects.known(args);
      case 'projects.preview': return this.projects.preview(args);
      case 'projects.install': return this.projects.apply(args);
      case 'projects.forget': return this.projects.forget(args);
      case 'mcp.scan': return this.mcp.scan();
      case 'mcp.import': return this.mcp.importServers(args);
      case 'mcp.status': return this.mcp.status(args);
      case 'mcp.preview': return this.mcp.preview(args);
      case 'mcp.install': return this.published(this.mcp.install(args));
      case 'mcp.remove': return this.mcp.remove(args);
      case 'mcp.rollback': return this.mcp.rollback(args);
      case 'mcp.receipts': return this.mcp.receipts(z.object({ itemId: idSchema.optional() }).parse(args).itemId);
      case 'targets.list': return this.wb.targets();
      case 'targets.checkDestination': return this.wb.checkDestination(args, this.home.home, this.home.savedProjects());
      case 'targets.prepareDestinations': return this.wb.prepareDestinations(args, this.home.home, this.home.savedProjects());
      case 'targets.remove': return this.wb.removeTarget(args);
      case 'items.reorder': return this.wb.reorderItems(args);
      case 'collections.save': return this.wb.saveCollections(args);
      case 'collections.create': return this.wb.createCollection(args);
      case 'collections.rename': return this.wb.renameCollection(args);
      case 'collections.move': return this.wb.moveCollection(args);
      case 'collections.delete': return this.wb.deleteCollection(args);
      case 'skills.draft': return this.wb.derive(args);
      case 'approvals.approve': return this.approve(args);
      case 'approvals.unapprove': return this.unapprove(args);
      case 'approvals.githubHeld': return this.cloudLocal.githubHolds();
      case 'approvals.publishGitHub': return this.publishToGitHub(args);
      case 'trials.create': return this.wb.prepareTrial(args);
      case 'trials.finish': return this.wb.finishTrial(args);
      case 'trials.delete': return this.wb.deleteTrial(args);
      case 'trials.judge': return this.wb.judgeTrial(args);
      case 'targets.enroll': return this.wb.enroll(args);
      case 'deploy.plan': return this.deployments.plan(args);
      case 'deploy.apply': return this.deployments.apply(args);
      case 'deploy.rollback': return this.deployments.rollback(args);
      case 'deploy.uninstall': return this.deployments.uninstall(args);
      case 'deploy.installations': return this.deployments.installations(z.object({ itemId: idSchema.optional() }).parse(args).itemId);
      // For the main process's Kiln Cloud service only; the desktop never forwards it from a window (apps/desktop/main.ts).
      case 'cloudLocal.inventory': return this.deployments.cloudInventory();
      // Synced preferences (packages/cloud/preferences.ts), for the same service only: the theme and distillation types, nothing else.
      case 'cloudLocal.preferences': return this.wb.syncedPreferences();
      case 'cloudLocal.applyPreferences': return this.wb.applySyncedPreferences(args);
      // Manual sync (cloud-local.ts), for the same service only. None of these is ever pushed to GitHub.
      case 'cloudLocal.identity': return this.cloudLocal.identity(args);
      case 'cloudLocal.catalog': return this.cloudLocal.catalog();
      case 'cloudLocal.previewFreeze': return this.cloudLocal.previewFreeze(args);
      case 'cloudLocal.freeze': return this.cloudLocal.freeze(args);
      case 'cloudLocal.saveCleanedDraft': return this.cloudLocal.saveCleanedDraft(args);
      case 'cloudLocal.conflictProvider': return this.cloudLocal.conflictProvider();
      case 'cloudLocal.conflictBase': return this.cloudLocal.conflictBase(args);
      case 'cloudLocal.conflictDraft': return this.cloudLocal.conflictDraft(args);
      case 'cloudLocal.stage': return this.cloudLocal.stage(args);
      case 'cloudLocal.discard': return this.cloudLocal.discard(args);
      case 'cloudLocal.previewIncoming': return this.cloudLocal.previewIncoming(args);
      case 'cloudLocal.keepDraft': return this.cloudLocal.keepDraft(args);
      case 'cloudLocal.approve': return this.cloudLocal.approve(args);
      case 'cloudLocal.previewInstall': return this.cloudLocal.previewInstall(args);
      case 'cloudLocal.guidedDestinations': return this.cloudLocal.guidedDestinations(args);
      case 'cloudLocal.guidedRemove': return this.cloudLocal.guidedRemove(args);
      case 'cloudLocal.applyInstall': return this.cloudLocal.applyInstall(args);
      case 'cloudLocal.verify': return this.cloudLocal.verify(args);
      case 'cloudLocal.rollback': return this.cloudLocal.rollback(args);
      case 'cloudLocal.export': return this.cloudLocal.export(args);
      // Remote requests (cloud-operations.ts), for the main process's request handler only: refused unless it opened its gate.
      case 'cloudLocal.remotePropose': return this.cloudOperations.propose(args);
      case 'cloudLocal.remoteApply': return this.cloudOperations.apply(args);
      case 'cloudLocal.remoteStatus': return this.cloudOperations.status(args);
      case 'cloudLocal.remoteCancel': return this.cloudOperations.cancel(args);
      case 'deploy.drift': return this.deployments.drift();
      case 'deploy.compare': return this.deployments.compare(args);
      case 'deploy.recover': return this.deployments.recover();
      case 'providers.detect': {
        if (z.object({ refresh: z.boolean().default(false) }).parse(args).refresh) resetProviderDetection();
        return detectProviders();
      }
      case 'providers.updates': return this.clients.updates(z.object({ force: z.boolean().default(false) }).parse(args).force);
      case 'providers.install': return this.clients.install(args);
      case 'observations.list': return this.wb.observations();
      case 'git.inventory': return inventory(z.object({ root: z.string().min(1) }).parse(args).root);
      case 'git.diff': return gitDiff(this.wb.root);
      case 'git.conflicts': return conflicts(this.wb);
      case 'git.merge': return this.gitQueue.run(() => mergeFetched(this.wb));
      case 'git.resolve': return resolveItemConflict(this.wb, args);
      case 'git.finishMerge': return this.gitQueue.run(async () => {
        const commit = finishMerge(this.wb); await this.wb.refreshGit();
        // The merge is what lets this machine's commits reach GitHub, so they go now; Push now remains if this fails.
        try { await this.pushWaiting(); } catch (error) { this.log('sync.push.failed', { message: error instanceof Error ? error.message : String(error) }); }
        return commit;
      });
      case 'git.checkpoint': return checkpoint(this.wb.root, this.wb.canonical, z.object({ message: z.string().trim().min(1).max(300) }).parse(args).message);
      case 'sync.status': return this.fetcher.status();
      case 'sync.fetch': return this.fetcher.fetch(z.object({ maxAgeMs: z.number().int().min(0).default(0) }).parse(args).maxAgeMs);
      case 'sync.pull': return this.gitQueue.run(() => this.pull());
      case 'sync.push': return this.gitQueue.run(() => this.pushWaiting());
      case 'git.sync': { const { action } = z.object({ action: z.enum(['fetch', 'pull', 'push']) }).parse(args); return this.gitQueue.run(() => sync(this.wb.root, this.wb.canonical, action)); }
      default: throw new WorkbenchError('CAPABILITY_UNSUPPORTED', `Unsupported operation: ${method}`);
    }
  }
  /** What `syncLibrary` would do (sync-preview.ts). Its own method, so nothing that follows a sync (reports, organisation commits) runs. */
  private async previewSync(input: unknown) {
    const { force } = z.object({ force: z.boolean().default(false) }).parse(input ?? {}), ready = this.autoSyncReady();
    return previewSync(this.wb, { force, ready, fetchError: ready ? (await this.fetcher.fetch()).error : '' });
  }
  /** Fetches, then lists what is wrong (doctor.ts). Offline, it answers from the last fetch. */
  private async doctor() {
    const fetchError = this.autoSyncReady() ? (await this.fetcher.fetch()).error : '';
    return { ...(fetchError ? { fetchError } : {}), ...await diagnose(this) };
  }
  /** Moves items to the trash or back, all or none. An approved one is refused: other machines install it, so withdraw its approval first. */
  trash(args: unknown) {
    const { ids, restore } = z.object({ ids: z.array(idSchema).min(1).max(500), restore: z.boolean().default(false) }).parse(args);
    const items = [...new Set(ids)].map(id => this.wb.getItem(id)), approved = new Set(this.wb.approvals().map(a => a.itemId));
    if (!restore) for (const item of items) invariant(!approved.has(item.id), 'ITEM_APPROVED', `“${item.title}” is approved. Withdraw its approval in Kiln first.`);
    return items.map(item => { const next = this.wb.setMeta({ id: item.id, expect: item.revision, deleted: !restore }); return { id: next.id, title: next.title, trashed: Boolean(next.deletedAt) }; });
  }
  /** Groups of likely copies, each copy with enough to tell them apart (the CLI prints this as it is). */
  duplicates() {
    const byId = new Map(this.wb.snapshot().items.map(i => [i.id, i]));
    return { groups: this.wb.duplicateGroups().map(group => ({ ...group, items: group.ids.flatMap(id => { const i = byId.get(id); return i ? [{ id, title: i.title, kind: i.kind, collection: i.collection, status: i.status, revision: i.revision, source: i.source, updatedAt: i.updatedAt }] : []; }) })) };
  }
  /** Consolidation (Workbench.consolidate), plus marks for other machines moved from the merged copies to the kept one. */
  consolidate(args: unknown) {
    const result = this.wb.consolidate(args);
    const marks = this.fleet.repoint(result.merged, result.kept.id);
    return { ...result, undo: { ...result.undo, marks } };
  }
  unconsolidate(args: unknown) {
    const { marks } = z.object({ keep: idSchema, marks: z.array(z.object({ machineId: idSchema, itemId: idSchema, location: z.string(), had: z.boolean() })).max(2000).default([]) }).passthrough().parse(args);
    const result = this.wb.unconsolidate(args);
    this.fleet.unpoint(marks.filter(m => result.restored.includes(m.itemId)), result.kept.id);
    return result;
  }
  /**
   * Queues the commit and push of an approval (or unapproval) to GitHub, unless the revision is held back: one received from Kiln
   * Cloud reaches GitHub only through `publishToGitHub`, an explicit separate choice, however it was approved.
   */
  private pushApproval(action: 'approve' | 'unapprove', itemId: string, revision: string) {
    if (!this.wb.repositoryState().ready || this.cloudLocal.githubHeld(itemId, revision)) return null;
    return this.publisher.enqueue(action, itemId, revision);
  }
  /** Approval is recorded at once; the commit and push to GitHub follow in the background and show up under `publish`. */
  approve(args: unknown) {
    const approval = this.wb.approve(args);
    this.pushApproval('approve', approval.itemId, approval.revision);
    return approval;
  }
  unapprove(args: unknown) {
    const item = this.wb.unapprove(args);
    this.pushApproval('unapprove', item.id, item.revision);
    return item;
  }
  /**
   * Publishes an approved revision held back from GitHub (received from Kiln Cloud) to GitHub: the person's explicit choice,
   * confirmed, for this exact revision only (other held revisions of the item stay out of its commit). The commit and push follow
   * in the background like any approval's.
   */
  publishToGitHub(args: unknown) {
    const data = z.strictObject({ itemId: idSchema, revision: hashSchema, confirm: z.literal(true) }).parse(args);
    invariant(this.wb.repositoryState().ready, 'REPOSITORY_NOT_READY', 'Connect this library to GitHub first.');
    invariant(this.wb.approvals().some(a => a.itemId === data.itemId && a.revision === data.revision && a.trust === 'local'), 'APPROVAL_REQUIRED', 'Approve this exact revision on this machine first.');
    this.cloudLocal.releaseGitHubHold(data.itemId, data.revision);
    return this.publisher.enqueue('approve', data.itemId, data.revision);
  }
  /** Update and keep actions may approve on the way; that approval is pushed to GitHub like an explicit Approve (unless held). */
  private published<T extends { itemId: string; approved: boolean; revision: string }>(result: T) {
    if (result.approved) this.pushApproval('approve', result.itemId, result.revision);
    return result;
  }
  /**
   * Model invocation on or off (invocation.ts). The switch lives in the skill's own files, so this saves a revision. When the
   * current revision is approved here, the change is flag-only by construction: the approval is carried over (and pushed like any
   * approval), then Kiln's unchanged copies are brought up to it through the one update path, which skips and names edited,
   * unmanaged and linked copies. A draft is only edited; approving it stays with the user.
   */
  setInvocation(args: unknown): InvocationResult {
    const data = z.object({ itemId: idSchema, model: z.boolean(), expect: hashSchema.optional() }).parse(args);
    const item = this.wb.getItem(data.itemId);
    invariant(item.kind === 'skill', 'NOT_A_SKILL', 'Only skills have a model-invocation switch.');
    invariant(!item.deletedAt, 'ITEM_DELETED', 'Restore this skill first.');
    invariant(!data.expect || data.expect === item.revision, 'REVISION_CONFLICT', 'This skill changed since you opened it. Reload it and try again.');
    const before = this.wb.authoring(item.id), next = setModelInvocation(before, data.model);
    const approved = this.wb.approvals().some(a => a.itemId === item.id && a.revision === item.revision && a.trust === 'local');
    if (next.content === before.content && JSON.stringify(next.files) === JSON.stringify(before.files)) return { itemId: item.id, title: item.title, revision: item.revision, changed: false, approval: approved ? 'carried' : 'draft', invocation: readInvocation(next), update: null };
    const updated = this.updateItem({ id: item.id, expect: item.revision, summary: data.model ? 'Model invocation turned on' : 'Model invocation turned off', value: next });
    // A flag change of a revision held back from GitHub is held too, approved or not: recorded before any approval of it exists.
    this.cloudLocal.carryGitHubHold(item.id, item.revision, updated.revision);
    if (!approved) return { itemId: item.id, title: item.title, revision: updated.revision, changed: true, approval: 'draft', invocation: readInvocation(next), update: null };
    this.wb.approveFlagChange({ id: item.id, revision: updated.revision, from: item.revision });
    this.pushApproval('approve', item.id, updated.revision);
    return { itemId: item.id, title: item.title, revision: updated.revision, changed: true, approval: 'carried', invocation: readInvocation(next), update: this.deployments.updateInstalls({ itemId: item.id }) };
  }
  /**
   * The Usage view: one capped scan of the session logs (skipped with `scan: false`), then the report from the cache. The
   * desktop calls it again while `scan.complete` is false; the CLI's `usage scan` reads everything first.
   */
  async usageReport(args: unknown) {
    const { scan } = z.object({ scan: z.boolean().default(true) }).passthrough().parse(args ?? {});
    const status = scan ? await this.usage.scan() : undefined;
    return this.usage.report(args, this.usageLibrary(true), status);
  }
  /**
   * Live skills with the names they install and are invoked as (folder name, SKILL.md name, title), Kiln's receipts and, for the
   * report, where this machine has copies of them: found as the installations list finds them, but without reading any copy.
   */
  usageLibrary(withCopies: boolean): LibraryView {
    const items = this.wb.listItems(), skills: LibraryView['skills'] = [], facts = factsCache(this.wb);
    for (const item of items) {
      if (item.kind !== 'skill' || item.deletedAt) continue;
      let names = this.usageNames.get(item.revision);
      if (!names) {
        // Imported skills remember their folder (`local:<folder>`) or file (`…/<name>/SKILL.md`) as the source.
        names = [item.title, item.source.match(/[\\/]([^\\/]+)[\\/]SKILL\.md$/)?.[1] ?? (item.source.startsWith('local:') ? path.basename(item.source.slice(6)) : '')];
        try { names.unshift(facts.get(item).name); } catch { /* A damaged revision still matches by title. */ }
        this.usageNames.set(item.revision, names = [...new Set(names.filter(Boolean))]);
      }
      skills.push({ id: item.id, title: item.title, status: item.status, names });
    }
    facts.save();
    return { skills, titles: Object.fromEntries(items.map(i => [i.id, i.title])), receipts: this.deployments.receipts(), ...(withCopies ? { copies: () => this.deployments.locate(skills.map(s => s.id)) } : {}) };
  }
  /** Installing an unapproved revision approves it first, so the same push to GitHub happens as with an explicit Approve (unless held). */
  installSkill(args: unknown) {
    const { itemId } = z.object({ itemId: idSchema }).passthrough().parse(args);
    const before = this.wb.getItem(itemId).revision;
    const wasApproved = this.wb.approvals().some(a => a.itemId === itemId && a.revision === before && a.trust === 'local');
    const result = this.deployments.installSkill(args);
    if (!wasApproved) this.pushApproval('approve', itemId, before);
    return result;
  }
}
