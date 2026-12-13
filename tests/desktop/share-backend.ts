/**
 * Kiln's real backend with real guest sharing, for share-links.spec.ts: Workbench and Router on an isolated library (as in
 * renderer-backend.ts), the main process's share module (apps/desktop/sharing.ts) and the real Convex functions on convex-test,
 * all in this process. Started with fork() under tsx and offline.ts's environment. Nothing reaches a network: the email provider
 * is answered here and the clipboard is a variable.
 *
 * The renderer's calls arrive as `{ id, method, args }`; `share.*` go to the share module and everything else to the Router, with
 * main.ts's guard that refuses to store a share link. The test's own calls (`test.*`) arrive with `test: true`, which the page's
 * bridge never sets: they make links from another account, read the clipboard and the emailed codes, and count guest requests.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { convexTest } from 'convex-test';
import { ZodError } from 'zod';
import schema from '../../convex/schema';
import { Workbench } from '../../packages/domain/workbench';
import { Router } from '../../packages/domain/router';
import { LocalDiscovery } from '../../apps/desktop/local-discovery';
import { Sharing, carriesShareLink } from '../../apps/desktop/sharing';
import { asToken, backend as configure, call as convex, challenge, enroll, newDevice, type Backend } from '../cloud-fixture';
import { TestCloud, type TestTransport } from '../cloud-transport';
import { DEVICE_AUDIENCE, utf8 } from '../../packages/protocol/cloud';
import { signStatement } from '../../packages/cloud/crypto';
import { createShare, revokeShare, type OwnerPut, type OwnerSession } from '../../packages/cloud/sharing';
import type { GuestApi } from '../../packages/cloud/share-guest';

const ACCOUNT_SITE = 'https://account.kiln.test', CONVEX_URL = 'https://kiln-test.convex.cloud';
Object.assign(process.env, { KILN_BILLING_FREE_DEVELOPMENT: '1', KILN_ACCOUNT_SITE_URL: ACCOUNT_SITE, RESEND_API_KEY: 're_test_KilnFakeKeyForTestsOnly01', KILN_SHARE_EMAIL_FROM: 'Kiln <codes@kiln.test>' });
const emails: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url === 'https://api.resend.com/emails') { emails.push(String(JSON.parse(String(init?.body)).text)); return new Response('{"id":"email_test"}', { status: 200 }); }
  return realFetch(input, init);
}) as typeof fetch;

const wb = new Workbench(process.env.KILN_LIBRARY!, process.env.KILN_LOCAL!);
wb.useLocally();
const router = new Router(wb, { composer: null });
const discovery = new LocalDiscovery(wb, () => {});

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
type Owner = { session: OwnerSession; put: OwnerPut };
async function owner(subject: string): Promise<Owner> {
  const device = newDevice();
  await enroll(t, device, subject);
  const { challengeId, nonce } = await challenge(t, device);
  const token = (await convex.action<{ token: string }>(t, 'sessions:open', { challengeId, signature: signStatement(device.secrets.signing, 'session.open', { challengeId, nonce, deviceId: device.id!, audience: DEVICE_AUDIENCE }) })).token;
  const transport = cloud.factory(CONVEX_URL) as TestTransport;
  transport.setAuth(async () => token, () => {});
  await transport.authenticate(false);
  return {
    session: { transport, token: async () => token, siteUrl: 'https://kiln-test.convex.site', accountUrl: ACCOUNT_SITE },
    put: async request => (await asToken(t, request.token)).fetch(`/shares/part?share=${request.shareId}&index=${request.index}`, { method: 'PUT', body: request.body as unknown as BodyInit }),
  };
}

let guestCalls = 0, clipboard = '', chosenFile: string | null = null;
let corruptNextPart = false;
const logs: string[] = [];
const guest: GuestApi = {
  open: args => { guestCalls++; return convex.mutation(t, 'shares:open', args); },
  requestCode: args => { guestCalls++; return convex.action(t, 'shares:requestCode', args); },
  verifyCode: args => { guestCalls++; return convex.action(t, 'shares:verifyCode', args); },
  part: async args => {
    guestCalls++;
    const response = await t.fetch('/shares/part', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
    if (!corruptNextPart || !response.ok) return response;
    corruptNextPart = false;
    const bytes = new Uint8Array(await response.arrayBuffer());
    bytes[0] ^= 1;
    return new Response(bytes);
  },
};
const ready = Promise.all([owner('user_desk'), owner('user_friend')]);
let desk: Owner, friend: Owner;
const sharing = new Sharing({
  rpc: async (method, args) => router.call(method, args),
  config: () => ({ convexUrl: CONVEX_URL, accountUrl: ACCOUNT_SITE }),
  owner: () => desk ? { transport: desk.session.transport, token: desk.session.token, convexUrl: CONVEX_URL, accountUrl: ACCOUNT_SITE, accountId: 'user_desk', deviceId: 'desk-device', accountHint: 'd•••@example.com', session: 1 } : null,
  guest: () => guest,
  put: () => desk.put,
  library: () => wb.canonical,
  clipboard: { writeText: text => { clipboard = text; }, readText: () => clipboard },
  chooseFile: async () => chosenFile,
  notesFile: path.join(process.env.KILN_LOCAL!, 'cloud', 'share-notes.json'),
  log: (event, fields) => logs.push(JSON.stringify({ event, ...fields })),
});

const skill = (title: string) => ({
  title, description: 'Checks a change before it ships.', tags: ['review'], licence: 'MIT', source: 'https://example.com/skills/release-check',
  content: `---\nname: release-check\ndescription: Checks a change before it ships.\n---\n\n# Procedure\nRun the checks, then read the diff.\n<script>window.pwned = 1</script>\n`,
  files: [{ path: 'scripts/check.sh', bytes: utf8('#!/bin/sh\nnpm test\n') }], sharedAt: Date.now(),
});
async function testCall(method: string, args: any): Promise<unknown> {
  switch (method) {
    case 'test.link': {
      const made = await createShare({ session: friend.session, put: friend.put, skill: skill(args.title ?? 'Release check'), lifetimeMs: 7 * 24 * 60 * 60_000, email: args.email ?? null, retryMs: 1 });
      if (args.revoke) await revokeShare(friend.session, made.shareId);
      return { link: made.link };
    }
    case 'test.seed': {
      const item = wb.create({ title: args.title ?? 'Careful review', kind: 'skill', content: '---\nname: careful-review\ndescription: Reviews changes with evidence.\n---\n\n# Procedure\nRead the whole diff first.\n', files: { 'scripts/check.sh': Buffer.from('#!/bin/sh\necho ok\n').toString('base64') } });
      wb.approve({ id: item.id, revision: item.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
      return { id: item.id, revision: item.revision };
    }
    // The skill a link was made from is deleted for good: Your links must still find and revoke the link.
    case 'test.purge': { const item = wb.getItem(args.id); wb.setMeta({ id: item.id, expect: item.revision, deleted: true }); wb.purge({ id: item.id, confirm: true }); return true; }
    // No subscription: no new links, but listing and revoking still work.
    case 'test.plan': if (args.paid) process.env.KILN_BILLING_FREE_DEVELOPMENT = '1'; else delete process.env.KILN_BILLING_FREE_DEVELOPMENT; return true;
    case 'test.clipboard': return clipboard;
    case 'test.emails': await new Promise(resolve => setTimeout(resolve, 30)); await t.finishInProgressScheduledFunctions(); return emails;
    case 'test.guestCalls': return guestCalls;
    case 'test.corruptNextPart': corruptNextPart = true; return true;
    case 'test.logs': return logs;
    case 'test.items': return wb.listItems().map(i => ({ id: i.id, title: i.title, status: i.status, collection: i.collection }));
    case 'test.approvals': return wb.approvals().length;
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
    case 'cloud.state': return { status: 'signedOut' };
  }
  if (method.startsWith('share.')) return sharing.call(method, args);
  // main.ts: nothing that carries a share link is stored.
  if (carriesShareLink(args)) throw Object.assign(new Error('That’s a private Kiln share link, so Kiln didn’t save it. Paste it into the Kiln window, or use Settings → Open a shared skill, to see what it shares.'), { code: 'SHARE_LINK_NOT_STORED' });
  if (method.startsWith('cloud.')) throw Object.assign(new Error('Not simulated in this test.'), { code: 'UNKNOWN_METHOD' });
  if (method.startsWith('desktop.')) return true;
  return router.call(method, args);
}
process.on('message', async (request: { id: number; method: string; args: unknown; test?: boolean }) => {
  try {
    const data = request.test ? await testCall(request.method, request.args) : await call(request.method, request.args);
    process.send!({ id: request.id, ok: true, data: JSON.parse(JSON.stringify(data ?? null)) });
  } catch (error) {
    const code = (error as { code?: string }).code ?? (error instanceof ZodError ? 'INVALID_INPUT' : 'OPERATION_FAILED');
    process.send!({ id: request.id, ok: false, error: { code, message: error instanceof ZodError ? 'Invalid request.' : error instanceof Error ? error.message : String(error) } });
  }
});
process.on('disconnect', () => { discovery.close(); wb.close(); process.exit(0); });
void ready.then(([a, b]) => { desk = a; friend = b; process.send!({ ready: true }); });
