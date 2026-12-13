/**
 * The guest share page (apps/account/share, docs/KILN_CLOUD_SHARING.md) in a real browser, against the real Convex functions:
 *
 *   KILN_SHARE_PAGE=1 npx tsx --test tests/integration/share-page.test.ts
 *   Add KILN_SHARE_SAME_ORIGIN=1 to serve the account site and HTTP actions together on a non-adjacent port.
 *
 * Opt-in (it builds the account site and starts headless Chromium from Playwright's cache). It needs no account, credential or
 * network: the Convex functions run on convex-test in this process behind two loopback HTTP bridges that speak what a deployment
 * speaks (`/api/mutation|action` for ConvexHttpClient, the HTTP routes on the next port as `<name>.convex.site` would), the built
 * page is served from a third loopback port as the account site, the email provider is answered in this process, every browser
 * request to anywhere else is refused and recorded, and the loopback guard refuses any other connection from this process.
 */
import '../integration/loopback-guard.mjs';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import { convexTest } from 'convex-test';
import schema from '../../convex/schema';
import { asToken, backend as configure, call, challenge, enroll, newDevice, type Backend } from '../cloud-fixture';
import { TestCloud, type TestTransport } from '../cloud-transport';
import { DEVICE_AUDIENCE, utf8 } from '../../packages/protocol/cloud';
import { signStatement } from '../../packages/cloud/crypto';
import { decodeSharedSkill, parseShareLink, type SharedSkill } from '../../packages/protocol/shares';
import { createShare, revokeShare, type OwnerSession } from '../../packages/cloud/sharing';

const enabled = process.env.KILN_SHARE_PAGE === '1', sameOrigin = process.env.KILN_SHARE_SAME_ORIGIN === '1';
const here = path.dirname(fileURLToPath(import.meta.url)), repo = path.join(here, '..', '..');
const HOUR = 60 * 60_000, DAY = 24 * HOUR;

// The email provider, answered here.
const emails: { to: string[]; text: string; subject: string }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url === 'https://api.resend.com/emails') { emails.push(JSON.parse(String(init?.body))); return new Response('{"id":"email_test"}', { status: 200 }); }
  return realFetch(input, init);
}) as typeof fetch;
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;

function modules() {
  const root = path.join(repo, 'convex'), out: Record<string, () => Promise<unknown>> = {};
  for (const entry of fs.readdirSync(root, { recursive: true }) as string[]) {
    const file = entry.split(path.sep).join('/');
    const generated = file === '_generated/api.js' || file === '_generated/server.js';
    if (!generated && (file.startsWith('_generated/') || !file.endsWith('.ts') || file.endsWith('.d.ts'))) continue;
    out[`../convex/${file}`] = () => import(pathToFileURL(path.join(root, file)).href);
  }
  return out;
}
const body = (request: http.IncomingMessage) => new Promise<Buffer>((resolve, reject) => { const chunks: Buffer[] = []; request.on('data', c => chunks.push(c)); request.on('end', () => resolve(Buffer.concat(chunks))); request.on('error', reject); });
const listen = (server: http.Server, port = 0) => new Promise<number>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)); });

let scratch = '', t: Backend, SITE = '', CONVEX = '', CONVEX_SITE = '';
const servers: http.Server[] = [];
let tamper = false;
let session: OwnerSession;
const skill: SharedSkill = {
  title: 'Careful review', description: 'Reviews changes with evidence.', tags: ['review'], licence: 'MIT', source: 'https://example.com/skills/careful-review',
  content: '---\nname: careful-review\ndescription: Reviews changes with evidence.\n---\n\n# Procedure\n<img src="http://127.0.0.1:9/pixel.png" onerror="window.pwned=1">\n<script>window.pwned=2</script>\n[open](javascript:window.pwned=3)\n',
  files: [{ path: 'notes.html', bytes: utf8('<img src=x onerror="window.pwned=4"><b>bold?</b>') }, { path: 'scripts/check.sh', bytes: utf8('#!/bin/sh\necho ok\n') }],
  sharedAt: 1_700_000_000_000,
};
const plain = (s: SharedSkill) => ({ ...s, files: s.files.map(f => ({ path: f.path, text: Buffer.from(f.bytes).toString('base64') })) });

before(async () => {
  if (!enabled) return;
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-share-page-'));
  // The deployment: Convex functions on one port, its HTTP routes on the next (as shareSiteUrl expects of a local backend).
  const convexServer = http.createServer(async (request, response) => {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Convex-Client', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
    if (request.method === 'OPTIONS') { response.writeHead(204, cors); return response.end(); }
    const kind = ({ '/api/mutation': 'mutation', '/api/action': 'action', '/api/query': 'query' } as const)[request.url as '/api/query'];
    if (!kind || request.method !== 'POST') { response.writeHead(404, cors); return response.end(); }
    const sent = JSON.parse((await body(request)).toString('utf8')) as { path: string; args: [Record<string, unknown>] };
    try {
      const value = await call[kind](t, sent.path, sent.args[0]);
      response.writeHead(200, { ...cors, 'Content-Type': 'application/json' }); response.end(JSON.stringify({ status: 'success', value, logLines: [] }));
    } catch (error) {
      response.writeHead(560, { ...cors, 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ status: 'error', errorMessage: (error as Error).message, errorData: (error as { data?: unknown }).data, logLines: [] }));
    }
  });
  const siteServer = http.createServer(async (request, response) => {
    if (sameOrigin && !request.url?.startsWith('/shares/part')) return staticServer.emit('request', request, response);
    const headers: Record<string, string> = {};
    for (const name of ['origin', 'content-type', 'authorization', 'access-control-request-method', 'access-control-request-headers']) if (typeof request.headers[name] === 'string') headers[name] = request.headers[name] as string;
    const raw = await body(request);
    const answer = await t.fetch(request.url!, { method: request.method, headers, ...(raw.length ? { body: new Uint8Array(raw) as unknown as BodyInit } : {}) });
    let bytes = Buffer.from(await answer.arrayBuffer());
    if (tamper && request.method === 'POST' && answer.status === 200) { bytes = Buffer.from(bytes); bytes[Math.floor(bytes.length / 2)] ^= 1; }
    response.writeHead(answer.status, Object.fromEntries(answer.headers)); response.end(bytes);
  });
  for (let attempt = 0; ; attempt++) {
    const port = await listen(convexServer);
    try { await listen(siteServer, sameOrigin ? 0 : port + 1); break; }
    catch (error) { await new Promise(resolve => convexServer.close(resolve)); if (attempt > 10) throw error; }
  }
  servers.push(convexServer, siteServer);
  CONVEX = `http://127.0.0.1:${(convexServer.address() as AddressInfo).port}`;
  CONVEX_SITE = `http://127.0.0.1:${(siteServer.address() as AddressInfo).port}`;

  // The account site, built for this deployment and served as a static host would.
  const out = path.join(scratch, 'account');
  const built = spawnSync(process.execPath, [path.join(repo, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '-c', 'apps/account/vite.config.ts', '--outDir', out, '--emptyOutDir', '--logLevel', 'error'], { cwd: repo, env: { ...process.env, VITE_CONVEX_URL: CONVEX, VITE_CONVEX_HTTP_URL: sameOrigin ? CONVEX_SITE : '' }, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  const staticServer = http.createServer((request, response) => {
    const pathname = new URL(request.url!, 'http://x').pathname;
    const file = pathname === '/share/' ? path.join(out, 'share', 'index.html') : path.join(out, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(out) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { response.writeHead(404); return response.end(); }
    response.writeHead(200, { 'Content-Type': types[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    response.end(fs.readFileSync(file));
  });
  SITE = sameOrigin ? CONVEX_SITE : `http://127.0.0.1:${await listen(staticServer)}`;
  if (!sameOrigin) servers.push(staticServer);

  process.env.KILN_BILLING_FREE_DEVELOPMENT = '1';
  process.env.KILN_ACCOUNT_SITE_URL = SITE;
  process.env.RESEND_API_KEY = 're_test_KilnFakeKeyForTestsOnly01';
  process.env.KILN_SHARE_EMAIL_FROM = 'Kiln <codes@kiln.test>';
  configure();
  t = convexTest(schema, modules());
  const device = newDevice();
  await enroll(t, device, 'user_ada');
  const { challengeId, nonce } = await challenge(t, device);
  const token = (await call.action<{ token: string }>(t, 'sessions:open', { challengeId, signature: signStatement(device.secrets.signing, 'session.open', { challengeId, nonce, deviceId: device.id!, audience: DEVICE_AUDIENCE }) })).token;
  const transport = new TestCloud(t).factory(CONVEX) as TestTransport;
  transport.setAuth(async () => token, () => {});
  await transport.authenticate(false);
  session = { transport, token: async () => token, siteUrl: CONVEX_SITE, accountUrl: SITE };
});
after(async () => {
  for (const server of servers) await new Promise(resolve => server.close(resolve));
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
});

const make = (email: string | null = null, lifetimeMs = 7 * DAY) => createShare({
  session, skill, lifetimeMs, email, retryMs: 1,
  put: async request => (await asToken(t, request.token)).fetch(`/shares/part?share=${request.shareId}&index=${request.index}`, { method: 'PUT', body: request.body as unknown as BodyInit }),
});

test('the share page opens, previews and downloads a link in a browser with no account, no third party and nothing left behind', { skip: !enabled && 'opt-in: KILN_SHARE_PAGE=1', timeout: 300_000 }, async () => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ acceptDownloads: true });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: SITE });
    const allowed = new Set([SITE, CONVEX, CONVEX_SITE]), refused: string[] = [];
    const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
    await context.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith('blob:') || url.startsWith('data:') || allowed.has(new URL(url).origin)) return route.continue();
      refused.push(url); return route.abort('blockedbyclient');
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth
      && [...document.querySelectorAll('button, input')].every(el => el.getBoundingClientRect().right <= innerWidth)), 'no horizontal scrolling for the form or preview');
    const problems: string[] = [];
    const consoleMessages: string[] = [];
    let downloads = 0;
    page.on('download', () => { downloads++; });
    page.on('request', request => requests.push({ url: request.url(), headers: request.headers(), body: request.postData() ?? '' }));
    page.on('console', message => { consoleMessages.push(message.text()); if (message.type() === 'error' || /Refused|Content Security Policy|TrustedHTML/i.test(message.text())) problems.push(message.text()); });
    page.on('pageerror', error => problems.push(error.message));

    // The built page: its own bundle only, and a policy that lets it reach this deployment and nothing else.
    const shareHtml = fs.readFileSync(path.join(scratch, 'account', 'share', 'index.html'), 'utf8');
    const scripts = [...shareHtml.matchAll(/src="([^"]+\.js)"/g)].map(m => fs.readFileSync(path.join(scratch, 'account', m[1]), 'utf8')).join('\n');
    assert.equal(/clerk|posthog|googletagmanager|sentry|segment\.com/i.test(scripts + shareHtml), false, 'no Clerk, analytics or third-party code on the share page');
    assert.match(shareHtml, new RegExp(`connect-src ${CONVEX} ${CONVEX_SITE};`));
    assert.match(shareHtml, /img-src 'none'/); assert.match(shareHtml, /<meta name="referrer" content="no-referrer"/);

    const made = await make();
    const { secrets } = parseShareLink(made.link)!;
    await page.goto(made.link);
    await page.getByRole('heading', { name: 'Careful review', level: 1 }).waitFor();
    assert.equal(page.url(), `${SITE}/share/`, 'the fragment left the address bar');
    // Keyboard: the new heading takes focus, and Tab reaches the first action.
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'H1');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Download for Kiln');
    assert.equal(await page.evaluate(() => location.hash), '');
    assert.equal(await page.evaluate(() => (window as { pwned?: number }).pwned), undefined, 'nothing in the skill ran');
    assert.equal(await page.locator('img, script:not([src]), iframe, object, embed, a[href^="javascript"]').count(), 0, 'nothing in the skill became markup');
    assert.match(await page.locator('pre.skill').innerText(), /<script>window\.pwned=2<\/script>/, 'shown as text');
    await page.getByText('Show').first().click();
    assert.match(await page.locator('.files pre').first().innerText(), /<img src=x onerror=/);
    await page.getByText(/It includes a file that can run on a computer \(scripts\/check\.sh\)/).waitFor();

    // Downloads: the snapshot as Kiln opens it, and a plain folder.
    await page.evaluate(() => {
      const original = URL.createObjectURL;
      URL.createObjectURL = () => { URL.createObjectURL = original; throw new Error('synthetic download failure'); };
    });
    await page.getByRole('button', { name: 'Download for Kiln' }).click();
    await page.getByRole('status').getByText('Couldn’t prepare the download').waitFor();
    assert.equal(downloads, 0);
    const [kilnskill] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download for Kiln' }).click()]);
    assert.equal(kilnskill.suggestedFilename(), 'careful-review.kilnskill');
    assert.deepEqual(plain(decodeSharedSkill(new Uint8Array(fs.readFileSync(await kilnskill.path())))), plain(skill));
    const [folder] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download as a folder (.zip)' }).click()]);
    const zip = fs.readFileSync(await folder.path());
    assert.equal(zip.subarray(0, 4).toString('latin1'), 'PK\x03\x04');
    for (const name of ['careful-review/SKILL.md', 'careful-review/notes.html', 'careful-review/scripts/check.sh']) assert.ok(zip.includes(Buffer.from(name)), name);
    // "Copy link for Kiln" puts the whole link back for pasting into the app.
    await page.getByRole('button', { name: 'Copy link for Kiln' }).click();
    await page.getByText('Link copied.').waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), made.link);

    // A changed part on the way: refused, nothing shown, no secret in the fault.
    tamper = true;
    await page.goto(made.link);
    await page.getByRole('heading', { name: 'This shared skill couldn’t be opened' }).waitFor();
    await page.getByRole('alert').getByText('arrived changed').waitFor();
    tamper = false;
    const faultHtml = await page.content();
    for (const secret of [secrets.key, secrets.capability]) assert.equal(faultHtml.includes(secret), false);

    // Restricted to one address: a code typed by that address, after a wrong address changes nothing.
    const restricted = await make('grace@example.com');
    await page.setViewportSize({ width: 320, height: 640 });
    await page.clock.install();
    await page.goto(restricted.link);
    await page.getByRole('heading', { name: 'Confirm your email address' }).waitFor();
    await fits();
    await page.getByLabel('Your email address').fill('m'.repeat(60) + '@example.com');
    await page.getByRole('button', { name: 'Email me a code' }).click();
    await page.getByRole('heading', { name: 'Check your email' }).waitFor();
    await new Promise(resolve => setTimeout(resolve, 50)); await t.finishInProgressScheduledFunctions();
    assert.equal(emails.length, 0, 'nothing sent to an address the link isn’t for');
    await fits();
    // A failed resend must unlock both options and mustn't echo a server message or a Convex log line.
    await page.clock.fastForward(61_000);
    const resend = page.getByRole('button', { name: 'Send a new code' });
    const echo = `${restricted.link} grace@example.com TEST-1234`;
    await page.route(`${CONVEX}/api/action`, route => route.fulfill({ status: 560, headers: { 'Access-Control-Allow-Origin': '*' },
      json: { status: 'error', errorMessage: echo, logLines: [`[LOG] ${echo}`], errorData: { code: echo, message: echo } } }), { times: 1 });
    await resend.click();
    await page.getByRole('alert').getByText('Check your connection').waitFor();
    assert.ok(await resend.isEnabled());
    assert.ok(!((await page.content()) + consoleMessages.join(' ')).includes('TEST-1234'));
    await resend.click();
    await page.getByRole('button', { name: /Send again in/ }).waitFor();
    assert.equal(await page.getByRole('alert').count(), 0);
    await page.getByRole('button', { name: 'Use another address' }).click();
    assert.equal(await page.getByLabel('Your email address').inputValue(), '');
    await page.getByLabel('Your email address').fill('grace@example.com');
    await page.getByRole('button', { name: 'Email me a code' }).click();
    await page.getByRole('heading', { name: 'Check your email' }).waitFor();
    for (let i = 0; i < 50 && !emails.length; i++) { await new Promise(resolve => setTimeout(resolve, 20)); await t.finishInProgressScheduledFunctions(); }
    assert.equal(emails.length, 1);
    assert.deepEqual(emails[0].to, ['grace@example.com']);
    const code = /([0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4})/.exec(emails[0].text)![1];
    for (const secret of [restricted.link, parseShareLink(restricted.link)!.secrets.key, parseShareLink(restricted.link)!.secrets.capability, 'Careful review', SITE]) assert.equal(JSON.stringify(emails[0]).includes(secret), false);
    await page.getByLabel('Code from the email').fill('AAAA-AAAA');
    await page.getByRole('button', { name: 'Confirm' }).click();
    await page.getByRole('alert').getByText('That code isn’t right').waitFor();
    await page.getByLabel('Code from the email').fill(code.toLowerCase());
    await page.getByRole('button', { name: 'Confirm' }).click();
    await page.getByRole('heading', { name: 'Careful review', level: 1 }).waitFor();
    await page.getByText('grace@example.com', { exact: true }).waitFor();
    await fits();

    // The code is consumed before the first part fails. Retry must reopen with the same grant.
    const enterCode = async () => {
      const made = await make('lin@example.com');
      const before = emails.length;
      await page.goto(made.link);
      await page.getByLabel('Your email address').fill('lin@example.com');
      await page.getByRole('button', { name: 'Email me a code' }).click();
      await page.getByRole('heading', { name: 'Check your email' }).waitFor();
      for (let i = 0; i < 50 && emails.length === before; i++) { await new Promise(resolve => setTimeout(resolve, 20)); await t.finishInProgressScheduledFunctions(); }
      assert.equal(emails.length, before + 1);
      const code = /([0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4})/.exec(emails[before].text)![1];
      await page.getByLabel('Code from the email').fill(code);
      return { ...made, code };
    };
    const retry = await enterCode();
    const verifies = () => requests.filter(r => r.body.includes('"shares:verifyCode"')).length;
    const beforeVerify = verifies();
    const firstRequest = requests.length;
    tamper = true;
    await page.getByRole('button', { name: 'Confirm' }).click();
    await page.getByRole('alert').getByText('arrived changed').waitFor({ timeout: 3000 });
    assert.equal(await page.locator('pre, input, a[download]').count(), 0);
    assert.equal(await page.getByRole('button', { name: /Download for Kiln|Confirm/ }).count(), 0);
    const failedPage = await page.content();
    for (const text of [retry.code, 'lin@example.com', skill.title, ...Object.values(parseShareLink(retry.link)!.secrets)]) assert.ok(!failedPage.includes(text));
    tamper = false;
    await page.getByRole('button', { name: 'Retry download' }).click();
    await page.getByRole('heading', { name: 'Careful review', level: 1 }).waitFor();
    await page.getByText('lin@example.com', { exact: true }).waitFor();
    assert.equal(verifies(), beforeVerify + 1);
    const restrictedParts = requests.slice(firstRequest).filter(r => r.url === `${CONVEX_SITE}/shares/part` && r.body.includes('"grant"'));
    assert.equal(restrictedParts.length, 2);
    assert.ok(JSON.parse(restrictedParts[0].body).grant === JSON.parse(restrictedParts[1].body).grant);

    // A grant rejected by the service after verification returns to the email prompt. A revoked link ends the flow.
    const denied = await enterCode();
    await page.route(`${CONVEX_SITE}/shares/part`, route => route.fulfill({ status: 401, headers: { 'Access-Control-Allow-Origin': '*' },
      json: { code: 'UNAUTHENTICATED', message: echo } }), { times: 1 });
    await page.getByRole('button', { name: 'Confirm' }).click();
    await page.getByRole('heading', { name: 'Confirm your email address' }).waitFor();
    await page.getByRole('alert').getByText('confirm your email again').waitFor();
    assert.equal(await page.locator('pre, #code').count(), 0);
    await revokeShare(session, denied.shareId);
    await page.getByRole('button', { name: 'Email me a code' }).click();
    await page.getByRole('heading', { name: 'This link was turned off' }).waitFor();
    assert.equal(await page.locator('input, button').count(), 0);

    // Hold a part in flight. Cancel, then replace a second download with a different fragment in this same document.
    const holdPart = async () => {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const url = `${CONVEX_SITE}/shares/part`;
      await page.route(url, async route => { await held; await route.abort().catch(() => {}); }, { times: 1 });
      const failed = page.waitForEvent('requestfailed', request => request.url() === url);
      await Promise.all([page.waitForRequest(url), page.goto(made.link)]);
      return async () => { try { await failed; } finally { release(); } };
    };
    const cancelled = await holdPart();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await cancelled();
    await page.getByRole('heading', { name: 'Shared skill closed' }).waitFor();
    const replaced = await holdPart();
    await page.evaluate(hash => { location.hash = hash; }, new URL(restricted.link).hash);
    await replaced();
    await page.getByRole('heading', { name: 'Confirm your email address' }).waitFor();
    assert.equal(page.url(), `${SITE}/share/`);
    assert.equal(await page.getByLabel('Your email address').inputValue(), '');
    assert.equal(await page.locator('pre').count(), 0);
    const lastOpen = requests.filter(r => r.body.includes('"shares:open"')).at(-1)!;
    assert.ok(!lastOpen.body.includes('"grant"'));

    // An in-flight address is fixed, and cancellation drops a late response without sending the code anywhere else.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const action = `${CONVEX}/api/action`;
    await page.route(action, async route => { await held; await route.abort().catch(() => {}); }, { times: 1 });
    await page.getByLabel('Your email address').fill('lin@example.com');
    const stopped = page.waitForEvent('requestfailed', request => request.url() === action);
    await Promise.all([page.waitForRequest(action), page.getByRole('button', { name: 'Email me a code' }).click()]);
    assert.ok(await page.getByLabel('Your email address').isDisabled());
    await page.getByRole('button', { name: 'Cancel' }).click();
    try { await stopped; } finally { release(); }
    assert.equal(await page.locator('input').count(), 0);

    // Turned off, incomplete, expired: said plainly.
    await revokeShare(session, made.shareId);
    await page.goto(made.link);
    await page.getByRole('heading', { name: 'This link was turned off' }).waitFor();
    await page.goto(`${SITE}/share/#k1.short`);
    await page.getByRole('heading', { name: 'This link is incomplete' }).waitFor();
    const brief = await make(null, HOUR);
    skew = 2 * HOUR;
    try {
      await page.goto(brief.link);
      await page.getByRole('heading', { name: 'This link has expired' }).waitFor();
    } finally { skew = 0; }

    // What went over the wire: only this deployment and site; never a key, never a fragment, never a referrer.
    assert.deepEqual(refused, [], 'no request left for anywhere else');
    assert.equal(downloads, 2, 'only the two explicitly requested, fully checked files were downloaded');
    for (const link of [made.link, restricted.link, retry.link, denied.link, brief.link]) {
      const s = parseShareLink(link)!.secrets;
      for (const request of requests) {
        assert.equal(request.url.includes(s.key) || request.body.includes(s.key) || JSON.stringify(request.headers).includes(s.key), false, `the key never leaves the page (${request.url})`);
        assert.equal(request.url.includes(s.capability), false, 'the capability is never in a URL');
      }
    }
    for (const request of requests.filter(r => !r.url.startsWith(SITE) || r.url === `${CONVEX_SITE}/shares/part`)) {
      assert.equal(request.headers.referer, undefined, `no referrer to ${request.url}`);
      assert.equal(request.headers.cookie, undefined);
    }
    for (const request of requests) {
      for (const sensitive of ['grace@example.com', 'lin@example.com', code, retry.code, denied.code, 'AAAA-AAAA']) {
        assert.ok(!(request.url + JSON.stringify(request.headers)).includes(sensitive));
        if (request.body.includes(sensitive)) assert.equal(request.url, `${CONVEX}/api/action`);
        assert.ok(!consoleMessages.join(' ').includes(sensitive));
      }
    }
    assert.ok(requests.some(r => r.url === `${CONVEX_SITE}/shares/part` && r.body.includes('"index":0')), 'parts by POST with the capability in the body');
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie]), [0, 0, '']);
    assert.deepEqual(problems.filter(p => !/Failed to load resource/.test(p)), [], 'no CSP, Trusted Types or script errors');
  } finally { await browser.close(); }
});
