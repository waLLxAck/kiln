/**
 * Kiln's real backend with real manual skill sync, for cloud-sync.spec.ts: this machine's library worker (Workbench and Router on
 * an isolated library, as in renderer-backend.ts), its real CloudService and CloudSync (packages/cloud/sync.ts) wired as main.ts
 * wires them, and a second desktop (the desk, its own library, private folders and Cloud service) that published two skills.
 * Both run on the real Convex functions on convex-test, in this process; billing is in its free development mode, a stand-in for
 * a paying account. Started with fork() under tsx and offline.ts's environment: nothing reaches a network.
 *
 * The renderer's calls arrive as `{ id, method, args }` and are routed as main.ts routes them: `cloud.state`/`cloud.refresh` to
 * the Cloud service, `cloud.access` to an AccessReader on its connection, `cloudSync.*` to CloudSync (whose worker calls tell the
 * Cloud service when they change this machine's skills, through call-policy.ts as in main.ts), `cloudLocal.*` refused (main-process only), everything else to the Router. Change
 * notices are sent to the test as `{ event: 'cloud-changed' }`, which it hands to the page as main.ts does. The test's own calls
 * (`test.*`, sent with `test: true`, which the page's bridge never sets) seed skills and read what was installed and exported.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { convexTest } from 'convex-test';
import { ZodError } from 'zod';
import schema from '../../convex/schema';
import { Workbench } from '../../packages/domain/workbench';
import { Router } from '../../packages/domain/router';
import { LocalDiscovery } from '../../apps/desktop/local-discovery';
import { CloudSync } from '../../packages/cloud/sync';
import { ReleaseClient, ReleaseError, type ReleaseHttp } from '../../packages/cloud/releases';
import { AccessReader } from '../../packages/cloud/access';
import { inventoryRpc } from '../../apps/desktop/call-policy';
import { asToken, backend as configure, type Backend } from '../cloud-fixture';
import { TestCloud } from '../cloud-transport';
import { add, admit, digest, machine, type Machine } from '../cloud-machines';

process.env.KILN_BILLING_FREE_DEVELOPMENT = '1';
process.env.KILN_TEST_TMP = path.join(path.dirname(process.env.KILN_LOCAL!), 'tmp');
fs.mkdirSync(process.env.KILN_TEST_TMP, { recursive: true });

function modules() {
  const root = path.resolve('convex'), out: Record<string, () => Promise<unknown>> = {};
  for (const entry of fs.readdirSync(root, { recursive: true }) as string[]) {
    const file = entry.split(path.sep).join('/');
    const generated = file === '_generated/api.js' || file === '_generated/server.js';
    if (!generated && (file.startsWith('_generated/') || !file.endsWith('.ts') || file.endsWith('.d.ts'))) continue;
    out[`../convex/${file}`] = () => import(pathToFileURL(path.join(root, file)).href);
  }
  return out;
}
configure();
const t: Backend = convexTest(schema, modules());
const cloud = new TestCloud(t);
const nothingShared = () => ({ scope: digest('1'), library: null, locations: [], copies: [], skills: [] });
const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: Does ${name} with clear evidence.\n---\n\n# Procedure\n${body}\n`;
const b64 = (text: string) => Buffer.from(text).toString('base64');
const http = (m: () => Machine) => (_site: string, token: () => Promise<string | null>): ReleaseHttp => async request => {
  if (!m().transport()?.online) throw new Error('fetch failed: network unreachable');
  const bearer = await token();
  if (!bearer) throw new ReleaseError('UNAUTHENTICATED', 'No session.');
  return (await asToken(t, bearer)).fetch(`${request.path}?${new URLSearchParams(request.query)}`, { method: request.method, ...(request.body ? { body: request.body as unknown as BodyInit } : {}) });
};
const changed = () => process.send!({ event: 'cloud-changed' });

// This machine: the window's library (empty), one personal location, and its Cloud service and sync.
const home = process.env.KILN_HOME!, exportFile = path.join(path.dirname(process.env.KILN_LOCAL!), 'export.kiln.json');
const wb = new Workbench(process.env.KILN_LIBRARY!, process.env.KILN_LOCAL!);
wb.useLocally();
wb.enroll({ name: 'Codex', root: home, provider: 'codex', scope: 'personal', profile: 'Personal' });
const router = new Router(wb, { composer: null });
const discovery = new LocalDiscovery(wb, () => {});
let sync: CloudSync | null = null;
const here: Machine = machine(cloud, nothingShared(), { folder: path.join(process.env.KILN_LOCAL!, 'cloud'), onChange: () => { const s = here.service.state(); access.connect(s.status === 'connected' && s.online); sync?.cloudChanged(); changed(); } });
fs.mkdirSync(here.folder, { recursive: true });
const access = new AccessReader(() => here.service.ownerSession(), Date.now, resume => { if (resume) sync?.cloudChanged(); changed(); });
sync = new CloudSync({
  entitlement: () => access.entitlement(), uploadsSince: () => access.currentAccess()?.uploadsSince ?? null,
  rpc: inventoryRpc(async (method, args) => router.call(method, args), () => here.service.localChanged()), cloud: here.service, folder: here.folder, library: () => wb.canonical,
  http: http(() => here), saveExport: async () => exportFile, onChange: changed,
});

// The desk: another machine of the account, with its own library, that published two skills and went to sleep.
const deskRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-sync-desk-'));
const deskWb = new Workbench(path.join(deskRoot, 'library'), path.join(deskRoot, 'private'));
const deskRouter = new Router(deskWb, { composer: null });
const desk: Machine = machine(cloud, nothingShared(), { folder: path.join(deskRoot, 'cloud') });
fs.mkdirSync(desk.folder, { recursive: true });
const deskSync = new CloudSync({ entitlement: () => 'active', rpc: async (method, args) => deskRouter.call(method, args), cloud: desk.service, folder: desk.folder, library: () => deskWb.canonical, http: http(() => desk) });

async function setUp() {
  await add(cloud, t, desk, 'Desk', 'user_ada');
  await add(cloud, t, here, 'Laptop', 'user_ada');
  await admit(cloud, desk, here);
  const approve = (w: Workbench, id: string) => w.approve({ id, revision: w.getItem(id).revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
  const review = deskWb.create({ title: 'Careful review', kind: 'skill', content: skill('careful-review', 'Read every changed line.'), files: { 'scripts/check.sh': b64('#!/bin/sh\necho checking\n') } });
  approve(deskWb, review.id);
  const deploy = deskWb.create({ title: 'Safe deploy', kind: 'skill', content: skill('safe-deploy', 'Deploy behind a flag.') });
  approve(deskWb, deploy.id);
  await deskSync.refresh();
  const multiple = process.env.KILN_TEST_MULTIPLE_LIBRARIES === '1';
  for (const item of multiple ? [review] : [review, deploy]) {
    const preview = await deskSync.call('cloudSync.publishPreview', { itemId: item.id }) as { token: string };
    await deskSync.call('cloudSync.publish', { token: preview.token, confirm: true });
  }
  if (multiple) {
    // A second one-skill library under the same account, with its own permanent identity.
    const other = new Workbench(path.join(deskRoot, 'other'), path.join(deskRoot, 'other-private'));
    const otherRouter = new Router(other, { composer: null });
    const otherSync = new CloudSync({ entitlement: () => 'active', rpc: async (method, args) => otherRouter.call(method, args), cloud: desk.service, folder: other.local, library: () => other.canonical, http: http(() => desk) });
    try {
      const item = other.create({ title: 'Safe deploy', kind: 'skill', content: skill('safe-deploy', 'Deploy behind a flag.') });
      approve(other, item.id);
      await otherSync.refresh();
      const preview = await otherSync.publishPreview(item.id);
      await otherSync.call('cloudSync.publish', { token: preview.token, confirm: true });
    } finally { otherSync.close(); other.close(); }
  }
  deskSync.close(); await desk.service.close();
  await sync!.refresh();
}

async function testCall(method: string): Promise<unknown> {
  switch (method) {
    case 'test.seed': {
      const item = wb.create({ title: 'Laptop notes', kind: 'skill', content: skill('laptop-notes', 'Write it down as it happens.') });
      wb.approve({ id: item.id, revision: item.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
      return { id: item.id };
    }
    case 'test.installed': {
      const root = path.join(home, '.agents', 'skills');
      return fs.existsSync(root) ? fs.readdirSync(root).sort() : [];
    }
    case 'test.exported': return fs.existsSync(exportFile) ? fs.readFileSync(exportFile, 'utf8') : null;
    case 'test.largeExport': {
      // Simulate a large account after signature checks. Keep the three real encrypted downloads small.
      const heads = ReleaseClient.prototype.heads;
      ReleaseClient.prototype.heads = async function (library) {
        const result = await heads.call(this, library);
        for (const head of result) if (head.current) head.current.manifest.size = 51_000_000;
        return result;
      };
      return null;
    }
    case 'test.parts': return fs.readdirSync(path.dirname(exportFile)).filter(f => /^export\.kiln-\d+-of-\d+\.json$/.test(f)).sort();
    case 'test.approvals': return wb.approvals().map(a => a.itemId);
  }
  throw Object.assign(new Error(`Unknown test call ${method}`), { code: 'UNKNOWN_METHOD' });
}
async function call(method: string, args: any = {}): Promise<unknown> {
  switch (method) {
    case 'backend.status': return { pending: 0 };
    case 'desktop.settings': case 'desktop.theme': return wb.saveSettings({ ...wb.settings(), ...args });
    case 'desktop.updateCheck': return { current: '0.26.0', source: '', sourceKind: 'none', packaged: true, available: null, stage: { state: 'idle' }, commit: '' };
    case 'desktop.chooseDirectory': return null;
    case 'agent.jobs': case 'agent.models': return [];
    case 'locations.refresh': return discovery.scan(true);
    case 'cloud.state': return here.service.state();
    case 'cloud.refresh': return here.service.refresh();
    case 'cloud.access': return access.read(Boolean(args?.force));
    case 'cloudGuide.state': return null; // The manual sync fixture has no guided setup or assignments.
    case 'cloudRemote.view': return null; // Remote requests are unavailable in this manual sync fixture.
  }
  // main.ts: the window reaches CloudSync's fixed actions, never the worker's cloudLocal.* or any other Cloud call.
  if (method.startsWith('cloudSync.')) return sync!.call(method, args);
  if (/^cloud/i.test(method)) throw Object.assign(new Error('Not available to the window.'), { code: 'INVALID_SENDER' });
  if (method.startsWith('desktop.')) return true;
  return router.call(method, args);
}
process.on('message', async (request: { id: number; method: string; args: unknown; test?: boolean }) => {
  try {
    const data = request.test ? await testCall(request.method) : await call(request.method, request.args);
    process.send!({ id: request.id, ok: true, data: JSON.parse(JSON.stringify(data ?? null)) });
  } catch (error) {
    const code = (error as { code?: string }).code ?? (error instanceof ZodError ? 'INVALID_INPUT' : 'OPERATION_FAILED');
    process.send!({ id: request.id, ok: false, error: { code, message: error instanceof ZodError ? 'Invalid request.' : error instanceof Error ? error.message : String(error) } });
  }
});
process.on('disconnect', () => { access.close(); sync?.close(); void here.service.close(); discovery.close(); wb.close(); deskWb.close(); fs.rmSync(deskRoot, { recursive: true, force: true }); process.exit(0); });
void setUp().then(() => process.send!({ ready: true }), error => { console.error(error); process.exit(1); });
