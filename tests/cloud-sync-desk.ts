/**
 * One desktop for Sync here tests, as tests/cloud-sync.test.ts builds them and main.ts wires them: the real CloudService on the
 * real Convex functions (convex-test), the real library worker (Workbench + Router, cloudLocal.* behind it) with its own library,
 * home folder and private folders, and CloudSync on top. Part transfers go to the real HTTP routes with the device's own token.
 *
 * Billing runs in its free development mode (test billing, no Stripe key): a stand-in for a paying account.
 */
process.env.KILN_BILLING_FREE_DEVELOPMENT = '1';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { asToken, backend } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { add, admit, digest, machine, until, type Machine } from './cloud-machines';
import { CloudSync, type SyncView } from '../packages/cloud/sync';
import { ReleaseError, type ReleaseHttp } from '../packages/cloud/releases';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import type { LocalInventory } from '../packages/cloud/schemas';

const nothingShared = (): LocalInventory => ({ scope: digest('1'), library: null, locations: [], copies: [], skills: [] });
export const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: Does ${name} with clear evidence.\n---\n\n# Procedure\n${body}\n`;
export const code = async (promise: Promise<unknown>) => { try { await promise; } catch (error) { return (error as { code?: string }).code ?? (error as Error).message; } return 'no error'; };

export type Desk = {
  root: string; home: string; wb: Workbench; router: Router; m: Machine; sync: CloudSync;
  call<T = unknown>(method: string, args?: unknown): Promise<T>;
  view(): SyncView; row(itemId: string): SyncView['rows'][number];
  /** The library worker started again on the same folders, its record cache gone: what a restart sees after records were edited. */
  reopen(): void;
  close(): void;
};
/** A connected desktop with one personal Codex location (its home, Agents) and a library filled by `fill`, refreshed and ready. */
export async function desk(fill: (wb: Workbench) => void, t = backend(), cloud = new TestCloud(t), admitter?: Machine): Promise<Desk> {
  const root = fs.mkdtempSync(path.join(process.env.KILN_TEST_TMP ?? os.tmpdir(), 'kiln-places-'));
  const home = path.join(root, 'home'); fs.mkdirSync(home, { recursive: true });
  const library = path.join(root, 'library'), local = path.join(root, 'private', 'kiln');
  const wb = new Workbench(library, local);
  wb.enroll({ name: 'Codex', root: home, provider: 'codex', scope: 'personal', profile: 'Personal' });
  fill(wb);
  const d: Desk = {
    root, home, wb, router: new Router(wb, { composer: null }), m: undefined as never, sync: undefined as never,
    call: (method, args = {}) => d.sync.call(method, args) as never,
    view: () => d.sync.view(), row: itemId => { const row = d.sync.view().rows.find(r => r.itemId === itemId); assert.ok(row, `lists ${itemId}`); return row; },
    reopen() { d.wb.close(); fs.rmSync(path.join(d.wb.local, 'records-cache.json'), { force: true }); d.wb = new Workbench(library, local); d.router = new Router(d.wb, { composer: null }); },
    close() { d.sync.close(); void d.m.service.close(); d.wb.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
  const http = (_site: string, token: () => Promise<string | null>): ReleaseHttp => async request => {
    const bearer = await token();
    if (!bearer) throw new ReleaseError('UNAUTHENTICATED', 'No session.');
    return (await asToken(t, bearer)).fetch(`${request.path}?${new URLSearchParams(request.query)}`, { method: request.method, ...(request.body ? { body: request.body as unknown as BodyInit } : {}) });
  };
  d.m = machine(cloud, nothingShared(), { folder: path.join(root, 'private', 'cloud'), onChange: () => d.sync?.cloudChanged() });
  fs.mkdirSync(d.m.folder, { recursive: true });
  d.sync = new CloudSync({
    entitlement: () => 'active',
    rpc: async (method, args) => d.router.call(method, args),
    cloud: { state: () => d.m.service.state(), ownerSession: () => d.m.service.ownerSession(), libraryAccess: () => d.m.service.libraryAccess(), accessOf: id => d.m.service.accessOf(id) },
    folder: d.m.folder, library: () => d.wb.canonical, http,
  });
  await add(cloud, t, d.m, admitter ? 'Laptop' : 'Desk', 'user_ada');
  if (admitter) await admit(cloud, admitter, d.m);
  await until(cloud, () => (d.m.service.state() as { ready?: boolean }).ready === true, 'the desk to be ready');
  await d.sync.refresh();
  return d;
}

export const approve = (wb: Workbench, id: string) => wb.approve({ id, revision: wb.getItem(id).revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
export function edit(wb: Workbench, id: string, change: (value: { content: string; files: Record<string, string>; title: string; description: string }) => void) {
  const r = wb.getRevision(id);
  const value = { title: r.title, kind: r.kind, description: r.description, tags: r.tags, collection: r.collection, source: r.source, licence: r.licence, content: r.content, files: { ...r.files } };
  change(value);
  return wb.update({ id, expect: wb.getItem(id).revision, value });
}
/** Publishes the approved revision as the Publish dialog does. */
export async function publish(d: Desk, itemId: string) {
  const preview = await d.call<{ token: string; ready: boolean; blocked: string[] }>('cloudSync.publishPreview', { itemId });
  assert.equal(preview.ready, true, preview.blocked.join('; '));
  const result = await d.call<{ state: string; reason: string }>('cloudSync.publish', { token: preview.token, confirm: true });
  assert.equal(result.state, 'current', result.reason);
  return result;
}
export type Preview = {
  token: string | null;
  installs: { itemId: string; location: string; targetId: string; label: string; place: string; folder: string }[];
  skipped: { itemId: string; location: string | null; targetId: string | null; label: string | null; place: string | null; reason: string; choices: string[] }[];
};
export type Results = { results: { itemId: string; targetId: string; state: string; reason: string; receiptId?: string }[] };
/** Sync here as the dialog does it: a preview, then Install with its token (when there is anything to install). */
export async function syncHere(d: Desk, itemIds?: string[]) {
  const preview = await d.call<Preview>('cloudSync.syncPreview', itemIds ? { itemIds } : {});
  const applied = preview.token ? await d.call<Results>('cloudSync.syncApply', { token: preview.token, confirm: true }) : { results: [] };
  return { preview, results: applied.results };
}
/** Where a skill is installed under a home's Agents location. */
export const agentsCopy = (home: string, name: string) => path.join(home, '.agents', 'skills', name);
