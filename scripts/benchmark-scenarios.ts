import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Backend } from '../apps/desktop/backend';
import { LocalDiscovery } from '../apps/desktop/local-discovery';
import { Workbench } from '../packages/domain/workbench';
import { DeploymentService } from '../packages/deployment/service';
import { initialiseRepository } from '../packages/git/standard';
import { GuidedSync } from '../packages/cloud/guided';
import type { GuidePreview, GuideState } from '../packages/cloud/guided-contract';
import { CloudSync, type SyncDeps } from '../packages/cloud/sync';
import { backend, asToken } from '../tests/cloud-fixture';
import { add, digest, machine, until } from '../tests/cloud-machines';
import { approve, edit, skill } from '../tests/cloud-sync-desk';
import { TestCloud } from '../tests/cloud-transport';

function size(folder: string) {
  let bytes = 0, files = 0;
  for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) if (entry.isFile()) {
    files++; bytes += fs.statSync(path.join(entry.parentPath, entry.name)).size;
  }
  return { files, bytes };
}

export function seed(temp: string, root: string, home: string, local: string) {
  const created = initialiseRepository({ parent: temp, name: 'library' });
  assert(created.committed, created.message);
  const origin = path.join(temp, 'origin.git');
  for (const args of [['init', '--bare', '--initial-branch=main', origin], ['remote', 'add', 'origin', origin], ['push', '-u', 'origin', 'main']])
    execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  const wb = new Workbench(root, local), deploy = new DeploymentService(wb);
  const enroll = (name: string, provider: string, skillFolder?: string) => wb.enroll({ name, root: home, provider, skillFolder, profile: 'Personal', scope: 'personal' });
  const agents = enroll('Agents', 'codex'), codex = enroll('Codex', 'codex', '.codex/skills');
  enroll('Claude', 'claude');
  const choices = [];
  console.log('Creating a temporary library, installed copies and backups…');
  try {
    const kinds = { skill: 368, technique: 118, prompt: 73, tool: 21, source: 18, insight: 29, resource: 22, instruction: 2 };
    for (const [kind, count] of Object.entries(kinds)) for (let i = 0; i < count; i++) {
      const title = `sample-${kind}-${i}`, body = `Check the evidence for example ${i} in ${kind}.\n`;
      const content = kind === 'skill' ? skill(title, body) : body;
      const heavy = i >= 84 && i < 125;
      const n = kind !== 'skill' ? 0 : i < 40 ? 3 + Number(i >= 13) : heavy ? 178 + Number(i < 106) : i >= 125 ? 5 + Number(i < 289) : 0;
      const data = Buffer.alloc(heavy ? 22200 : i < 40 ? 7000 : 21000, 65 + i % 26).toString('base64');
      const files = Object.fromEntries(Array.from({ length: n }, (_, j) => [`refs/${j % 18}/file-${j}.txt`, data]));
      const item = wb.create({ title, kind, content, files });
      if (kind !== 'skill') continue;
      if (i < 84) approve(wb, item.id);
      if (i < 40) for (const target of i < 32 ? [agents, codex] : [agents]) {
        const plan = deploy.plan({ itemId: item.id, revision: item.revision, targetId: target.id });
        deploy.apply({ planId: plan.id, expectState: plan.expectedState, confirm: true });
      }
      if (i >= 40 && i < 58) choices.push(item);
      if (i >= 58 && i < 84) for (let j = 0; j < (i < 81 ? 4 : i === 81 ? 3 : 2); j++) edit(wb, item.id, v => { v.content += `Step ${j}.\n`; });
      if (heavy) {
        const copy = path.join(home, '.claude', 'skills', title);
        fs.cpSync(path.join(wb.itemDir(item.id), 'files'), copy, { recursive: true });
        fs.writeFileSync(path.join(copy, 'SKILL.md'), content);
      }
    }
    const activity = path.join(wb.canonical, 'activity');
    for (let i = size(activity).files; i < 2775; i++) wb.record('captured', 'Benchmark activity');
    const backups = path.join(local, 'repair-backups'), data = Buffer.alloc(16340, 65);
    fs.mkdirSync(backups);
    for (let i = 0; i < 12644; i++) fs.writeFileSync(path.join(backups, String(i)), data);
    const discovery = new LocalDiscovery(wb, () => {}, { watch: false });
    try { assert.deepEqual(discovery.scan(true).imported, []); } finally { discovery.close(); }
    assert.equal(wb.snapshot().items.length, 651);
    assert.equal(deploy.installations().length, 113);
    const sizes = Object.fromEntries(['items', 'activity', 'approvals'].map(name => [name, size(path.join(wb.canonical, name))]));
    for (const name of ['claude', 'agents', 'codex']) sizes[name] = size(path.join(home, '.' + name, 'skills'));
    assert.equal(sizes.items.files, 10898);
    console.log('Fixture', sizes);
    return { choices, targetId: agents.id, size: sizes };
  } finally { wb.close(); }
}

type Run = {
  workerFile: string; root: string; local: string; fixture: ReturnType<typeof seed>; index: number;
  measure<T>(name: string, action: () => Promise<T>): Promise<T>;
};
export async function run({ workerFile, root, local, fixture, index, measure }: Run) {
  let started: (() => void) | undefined;
  const log = (event: string, fields?: Record<string, unknown>) => {
    if (event === 'backend.started' && fields?.method === 'cloudLocal.catalog') started?.();
  };
  const worker = await measure('worker.ready', async () => {
    const w = new Backend(root, local, log, { node: process.execPath, script: '' }, { workerFile });
    try { await w.opened; return w; } catch (error) { await w.close(); throw error; }
  });
  const rpc = (method: string, args: unknown = {}) => worker.call('rpc', method, args);
  try {
    const first = await measure('firstSnapshot', () => rpc('snapshot'));
    assert.equal(first.items.length, 651);
    assert.equal(first.approvals.length, 84);
    for (const method of ['snapshot', 'locations.refresh', 'context.sessionStart', 'deploy.installations', 'cloudLocal.inventory'])
      await measure(method, () => rpc(method));
    const fetching = await measure('sync.fetch', () => rpc('sync.fetch'));
    assert(fetching.checkedAt && !fetching.error, fetching.error);
    await measure('firstCatalog', () => rpc('cloudLocal.catalog'));
    // Start the probes only once the catalog is executing, so they cannot get ahead of it in the message queue.
    const running = new Promise<void>(resolve => { started = resolve; });
    const scan = measure('cloudLocal.catalog', () => rpc('cloudLocal.catalog'));
    await Promise.race([running, scan]);
    started = undefined;
    const [catalog] = await Promise.all([scan, measure('agent.jobs during catalog', () => rpc('agent.jobs')), measure('settings during catalog', () => worker.call('settings'))]);
    assert.equal(catalog.skills.length, 368);
    await guided(rpc, root, fixture, index, measure);
  } finally { await worker.close(); }
}

async function guided(rpc: SyncDeps['rpc'], root: string, fixture: Run['fixture'], index: number, measure: Run['measure']) {
  const db = backend(), cloud = new TestCloud(db);
  const m = machine(cloud, { scope: digest('1'), library: null, locations: [], copies: [], skills: [] });
  let reads = 0;
  const deps: SyncDeps = {
    folder: m.folder, cloud: m.service, library: () => path.join(root, 'workbench'), entitlement: () => 'active',
    rpc: (method, args) => { if (method === 'cloudLocal.catalog') reads++; return rpc(method, args); },
    http: (_, token) => async request => {
      const bearer = await token(); assert(bearer);
      return (await asToken(db, bearer)).fetch(`${request.path}?${new URLSearchParams(request.query)}`, {
        method: request.method, body: request.body as BodyInit | undefined,
      });
    },
  };
  const sync = new CloudSync(deps);
  // An unsigned build: an approval made here still installs (guided.ts approvedHere).
  const guide = new GuidedSync({ ...deps, sync, writeTrust: () => false, approvalTrust: () => true, report: ids => m.service.reportGuided(ids) });
  const call = <T = GuideState>(name: string, args = {}) => measure(name, () => guide.call(name, args) as Promise<T>);
  try {
    await add(cloud, db, m, 'Benchmark', 'user_bench');
    await until(cloud, () => { const s = m.service.state(); return s.status === 'connected' && s.ready; }, 'enrollment');
    const state = await call('cloudGuide.refresh');
    assert.equal(state.problem, '');
    const item = fixture.choices[index % (fixture.choices.length - 1)], next = fixture.choices.at(-1)!;
    const preview = await call<GuidePreview>('cloudGuide.preview', { version: state.version, setup: true,
      settings: { ...state.settings, targetIds: [fixture.targetId] }, choices: [{ itemId: item.id, action: 'core' }] });
    assert.deepEqual(preview.steps.filter(s => s.problem), []);
    const applied = await call('cloudGuide.apply', { token: preview.token, confirm: true });
    assert.equal(applied.setup, 'complete');
    assert(fs.existsSync(path.join(process.env.HOME!, '.agents', 'skills', item.title, 'SKILL.md')));
    assert.deepEqual(applied.outcomes.map(o => o.ok), [true]);
    const publish = await measure('cloudSync.publishPreview', () => sync.publishPreview(next.id));
    assert(publish.ready, publish.blocked.join(', '));
    const approved = await call('cloudGuide.afterApproval', { itemId: next.id, revision: next.revision, version: applied.version, action: 'core', confirm: true });
    assert.deepEqual(approved.outcomes.map(o => o.ok), [true]);
    assert.equal(sync.view().rows.filter(r => r.relation === 'same').length, 2);
    if (index === 0) {
      // The warmup approves it first, so its install here is checked once (unmeasured). Later rounds find that copy in place.
      const settled = await guide.call('cloudGuide.refresh', {}) as GuideState;
      assert.deepEqual(settled.needsReview.filter(s => s.itemId === next.id), []);
      assert.match(fs.readFileSync(path.join(process.env.HOME!, '.agents', 'skills', next.title, 'SKILL.md'), 'utf8'), /Check the evidence for example/);
    }
    console.log('Catalog reads across guided actions', reads);
  } finally { guide.close(); sync.close(); await m.service.close(); }
}
