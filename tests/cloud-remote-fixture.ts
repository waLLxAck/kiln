/** Two isolated local libraries, real Cloud clients, Convex functions in memory and scripted native prompts. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { Router } from '../packages/domain/router';
import { Workbench } from '../packages/domain/workbench';
import { CloudSync } from '../packages/cloud/sync';
import { CloudRemote, type RemotePrompt, type RemoteView, type PreviewView } from '../packages/cloud/remote';
import { RemoteWriteController } from '../packages/domain/cloud-gate';
import type { ReleaseHttp } from '../packages/cloud/releases';
import { asToken, backend } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { add, admit, digest, machine, selfId, share, until } from './cloud-machines';
import { approve, skill } from './cloud-sync-desk';

export async function remotePair(onChange?: () => void, retryMs?: number) {
  const t = backend(), cloud = new TestCloud(t);
  const root = fs.mkdtempSync(path.join(process.env.KILN_TEST_TMP ?? os.tmpdir(), 'kiln-remote-'));
  function desktop(name: string) {
    const base = path.join(root, name), home = path.join(base, 'home'), folder = path.join(base, 'private', 'cloud');
    fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(folder, { recursive: true });
    const wb = new Workbench(path.join(base, 'library'), path.join(base, 'private'));
    wb.useLocally();
    wb.enroll({ name: 'Codex', root: home, provider: 'codex', scope: 'personal', profile: 'Personal' });
    const gate = new RemoteWriteController(), router = new Router(wb, { composer: null, remoteWrites: gate.reader() });
    const prompts: RemotePrompt[] = [], calls: string[] = [];
    const controls = {
      signed: false, corrupt: false, confirm: async (_prompt: RemotePrompt) => true,
      before: async (_method: string) => {}, after: async (_method: string) => {},
    };
    let sync: CloudSync, remote: CloudRemote;
    const m = machine(cloud, { scope: digest('1'), library: null, locations: [], copies: [], skills: [] }, {
      folder, onChange: () => { sync?.cloudChanged(); remote?.cloudChanged(); }, requestFacts: () => remote?.inventoryFacts() ?? null,
    });
    Object.defineProperty(m, 'local', { get: () => router.call('cloudLocal.inventory', {}) });
    const http = (_site: string, token: () => Promise<string | null>): ReleaseHttp => async req => {
      const bearer = await token();
      assert.ok(bearer);
      const response = await (await asToken(t, bearer)).fetch(req.path + '?' + new URLSearchParams(req.query), {
        method: req.method, ...(req.body ? { body: req.body as unknown as BodyInit } : {}),
      });
      if (controls.corrupt && req.method === 'GET') return new Response('altered');
      return response;
    };
    sync = new CloudSync({ cloud: m.service, http, folder, library: () => wb.canonical, rpc: async (method, args) => router.call(method, args), entitlement: () => 'active' });
    const start = () => {
      remote = new CloudRemote({
        cloud: m.service, gate, http, box: m.box, folder, syncRows: () => sync.view().rows,
        rpc: async (method, args) => {
          calls.push(method); await controls.before(method);
          const reply = await router.call(method, args);
          await controls.after(method); return reply;
        },
        writeTrust: async () => ({ allowed: controls.signed, reason: controls.signed ? 'Test verifier' : 'Unsigned test build' }),
        onChange, retryMs, confirm: async prompt => { prompts.push(prompt); return controls.confirm(prompt); },
      });
      remote.cloudChanged();
    };
    start();
    const call = <T = RemoteView>(action: string, args = {}) => remote.call('cloudRemote.' + action, args) as Promise<T>;
    return {
      wb, home, folder, m, sync, gate, controls, calls, prompts, router, call, get remote() { return remote; },
      restart() { remote.close(); start(); }, view: () => remote.view(), id: () => selfId(m),
      async close() { remote.close(); sync.close(); await m.service.close(); wb.close(); },
    };
  }
  const A = desktop('desk'), B = desktop('laptop');
  const close = async () => { await A.close(); await B.close(); fs.rmSync(root, { recursive: true, force: true }); };
  const wait = (condition: () => boolean, message: string) => until(cloud, condition, message, 6000, () => JSON.stringify({ A: A.view(), B: B.view() }).slice(0, 3000));
  try {
    await add(cloud, t, A.m, 'Desk', 'user_requests');
    await add(cloud, t, B.m, 'Laptop', 'user_requests');
    await admit(cloud, A.m, B.m);
    await wait(() => A.view().status === 'ready' && B.view().status === 'ready', 'request clients');
  } catch (error) { await close(); throw error; }
  async function enable() {
    await B.call('setEnabled', { enabled: true });
    await wait(() => B.view().receiver.state === 'receiving', 'lease');
  }
  async function grant(install = false) {
    const view = await B.call('view');
    const answer = await B.call('grant', { deviceId: A.id(), refresh: true, install, lifetime: '1h', locations: install ? view.targets.map(({ location, targetId }) => ({ location, targetId })) : [] });
    return answer.issued[0]?.grantId;
  }
  async function publish(name = 'careful-review') {
    const item = A.wb.create({ title: name, kind: 'skill', content: skill(name, 'Check every line.'), files: { 'scripts/check.sh': Buffer.from('#!/bin/sh\necho check\n').toString('base64') } });
    approve(A.wb, item.id);
    await A.sync.refresh();
    const preview = await A.sync.call('cloudSync.publishPreview', { itemId: item.id }) as { token: string };
    await A.sync.call('cloudSync.publish', { token: preview.token, confirm: true });
    await B.sync.refresh();
    const library = B.sync.view().library;
    if (!library.identity) await B.sync.call('cloudSync.adopt', { library: library.adoptable[0].library, confirm: true });
    const incoming = await B.sync.call('cloudSync.incomingPreview', { itemId: item.id }) as { token: string };
    await B.sync.call('cloudSync.approve', { token: incoming.token, note: 'Read it.', waivedChecks: 'Reviewed manually.', confirm: true });
    await B.sync.call('cloudSync.wanted', { itemId: item.id, locations: ['agents'] });
    return item;
  }
  async function installs() {
    A.controls.signed = B.controls.signed = true;
    const item = await publish();
    await share(B.m, { locations: ['agents'], skills: [], later: true });
    await enable(); await grant(true);
    await wait(() => !!A.m.service.machineInventory(B.id())?.inventory.requests?.wanted.length, 'scoped target facts');
    return item;
  }
  async function sendInstall() {
    const preview = await A.call<PreviewView>('preview', { deviceId: B.id() });
    const keys = preview.rows.flatMap(row => row.cells.filter(cell => cell.status === 'eligible').map(cell => cell.key));
    assert.ok(keys.length, JSON.stringify(preview.rows));
    return A.call('send', { token: preview.token, keys, confirm: true });
  }
  const refresh = () => A.call('refreshRequest', { deviceId: B.id() });
  async function review() {
    await wait(() => B.view().incoming.some(r => r.phase === 'ready'), 'ready card');
    const card = B.view().incoming.find(r => r.phase === 'ready')!;
    return { op: card.op, intent: card.install?.intent ?? null };
  }
  return { A, B, t, cloud, close, wait, enable, grant, publish, installs, sendInstall, refresh, review };
}
