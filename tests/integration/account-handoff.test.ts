/**
 * Run with tsx --test tests/integration/account-handoff.test.ts and Playwright Chromium installed.
 * Real React StrictMode, Convex HTTP client and browser navigation. Clerk, subscriptions and every network response are local fakes.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { REQUEST_KEY } from '../../apps/account/src/model';

const site = 'https://account.test', request = 'A'.repeat(140), state = 'B'.repeat(42) + 'M', ticket = 'C'.repeat(42) + 'E';
const manual = site + '/enroll?request=' + request, link = manual + '&port=42123&state=' + state;
// What Clerk returns to after Google: the same parameters, sorted.
const sorted = site + '/enroll?port=42123&request=' + request + '&state=' + state;
const destination = 'http://127.0.0.1:42123/kiln/return/' + state;

// Changing the fixture and rendering again also exercises hooks whose return value changes identity between renders.
const fixture = `
  export const ClerkLoaded = ({children}) => children;
  export const ClerkFailed = () => null;
  const clerk = {
    session: { id: "first", status: "active" },
    signOut: async ({redirectUrl}) => { window.switched = redirectUrl; clerk.session = null; renderApp(); },
  };
  window.clerk = clerk;
  export const useClerk = () => ({ get session() { return clerk.session; }, signOut: clerk.signOut });
  export const Show = ({when, children}) => (when === "signed-in") === !!clerk.session ? children : null;
  export const SignIn = ({forceRedirectUrl, signUpForceRedirectUrl, routing}) =>
    <button data-signin={forceRedirectUrl} data-signup={signUpForceRedirectUrl} data-routing={routing}
      onClick={() => { clerk.session = {id: "second", status: "active"}; renderApp(); }}>Google</button>;
  export const UserButton = () => null;
  let proofs = 0;
  export const useAuth = () => ({ sessionId: clerk.session?.id, isSignedIn: !!clerk.session,
    getToken: async options => options.skipCache ? "fresh-" + ++proofs : "cached" });
  export const useUser = () => ({user: {username: clerk.session?.id}});
  export const useReverification = call => async (...args) => {
    const result = await call(...args);
    if (!result?.clerk_error) return result;
    await new Promise(resolve => { window.verified = resolve; });
    return call(...args);
  };
  export const useConvexAuth = () => ({isAuthenticated: true});
  export const useAction = () => {};
  window.details = {handoff: true, full: false, access: {ok: true}, attemptsLeft: 5, expiresAt: Date.now() + 60000};
  export const useQuery = (ref, args) => args.request ? {...details} : undefined;
`;

test('desktop sign-in in the account app', { timeout: 60_000 }, async t => {
  const built = await build({
    write: false, bundle: true, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"' },
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import { StrictMode } from 'react';
      import { createRoot } from 'react-dom/client';
      import { App } from './apps/account/src/App';
      const root = createRoot(document.body.appendChild(document.createElement('div')));
      window.renderApp = () => root.render(<StrictMode><App convexUrl={location.origin} /></StrictMode>);
      window.setup();
      renderApp();
    ` },
    plugins: [{ name: 'fixtures', setup(b) {
      b.onResolve({ filter: /^(@clerk|convex)\/react$/ }, () => ({ path: 'fixture', namespace: 'test' }));
      b.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: fixture, loader: 'tsx', resolveDir: process.cwd() }));
    } }],
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const calls: { path: string; args: unknown; authorization: string }[] = [], navigations: string[] = [], errors: string[] = [];
  let setup = '', reply: () => Promise<object> = async () => ({ status: 'success', value: { ticket } });
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', event => { if (event.text().includes(ticket) || event.text().includes('fresh-')) errors.push('logged secret'); });
  await page.route('**/*', async route => {
    const req = route.request(), url = req.url();
    if (url.startsWith(site + '/enroll')) return route.fulfill({ contentType: 'text/html', body: `<body><script>window.setup = () => {${setup}}</script><script src="/app.js"></script></body>` });
    if (url === site + '/app.js') return route.fulfill({ contentType: 'text/javascript', body: built.outputFiles[0].text });
    if (url === site + '/api/action') {
      const { path, args } = req.postDataJSON();
      calls.push({ path, args, authorization: req.headers().authorization });
      return route.fulfill({ json: await reply() });
    }
    navigations.push(url);
    return route.fulfill({ contentType: 'text/html', body: 'Local return' });
  });
  const render = () => page.evaluate('new Promise(done => { renderApp(); requestAnimationFrame(() => requestAnimationFrame(() => done())); })');
  const button = (name: string) => page.getByRole('button', { name, exact: true });

  await t.test('sign-in retains every parameter, reverify uses fresh proof, repeated renders navigate once', async () => {
    setup = `clerk.session = null; sessionStorage.setItem("${REQUEST_KEY}", "old");`;
    reply = async () => calls.length === 1
      ? { status: 'error', errorMessage: 'Verify', errorData: { code: 'REVERIFICATION_REQUIRED' } }
      : { status: 'success', value: { ticket }, logLines: ['[LOG] ' + ticket] };
    await page.goto(link);
    const login = button('Google');
    assert.equal(await login.getAttribute('data-signin'), link);
    assert.equal(await login.getAttribute('data-signup'), link);
    assert.equal(await login.getAttribute('data-routing'), 'hash');
    assert.equal(await page.locator('.card').count(), 0);
    await login.click();
    await page.waitForFunction('window.verified');
    await render(); await render();
    assert.equal(calls.length, 1);
    assert.doesNotMatch(await page.locator('body').innerText(), /code|fingerprint|approv/i);
    assert.equal(await page.evaluate(() => sessionStorage.length + localStorage.length), 0);
    assert.deepEqual(await page.evaluate(() => history.state), { kilnHandoffStarted: true });
    await page.evaluate('verified()');
    await page.waitForURL(destination + '#' + ticket);
    assert.deepEqual(navigations, [destination]);
    assert.deepEqual(calls, ['fresh-1', 'fresh-2'].map(sessionToken => ({ path: 'enrollment:handoff', args: [{ request, sessionToken }], authorization: 'Bearer ' + sessionToken })));
  });

  await t.test('a link Clerk returned in another order connects once, at the address Kiln opened', async () => {
    setup = ''; calls.length = 0; navigations.length = 0;
    let finish!: () => void;
    reply = () => new Promise(resolve => { finish = () => resolve({ status: 'success', value: { ticket } }); });
    await Promise.all([page.waitForRequest(site + '/api/action'), page.goto(sorted)]);
    assert.equal(page.url(), link);
    finish();
    await page.waitForURL(destination + '#' + ticket);
    assert.deepEqual(navigations, [destination]);
    assert.equal(calls.length, 1);

    setup = 'clerk.session = null;';
    await page.goto(sorted);
    assert.equal(await button('Google').getAttribute('data-signin'), link);
  });

  await t.test('failure and reload require an explicit retry, switching accounts invalidates an outstanding response', async () => {
    setup = ''; calls.length = 0; navigations.length = 0;
    reply = async () => ({ status: 'success', value: { ticket: 'invalid' } });
    await page.goto(link);
    await button('Try again').waitFor();
    await render(); await page.reload();
    await button('Try again').waitFor();
    assert.equal(calls.length, 1);
    assert.match(await page.locator('body').innerText(), /Use a code instead/);
    let finish!: () => void;
    reply = () => new Promise(resolve => { finish = () => resolve({ status: 'success', value: { ticket } }); });
    await Promise.all([page.waitForRequest(site + '/api/action'), button('Try again').click()]);
    await button('Use another account').click();
    await button('Google').waitFor();
    assert.equal(await page.evaluate('switched'), link);
    const response = page.waitForResponse(site + '/api/action');
    finish(); await response; await render();
    assert.equal(page.url(), link);
    assert.deepEqual(navigations, []);
    reply = async () => ({ status: 'success', value: { ticket } });
    await button('Google').click();
    await page.waitForURL(destination + '#' + ticket);
    assert.equal(calls.length, 3);
  });

  await t.test('denial, edited links and switching away during verification cannot issue or forward a ticket', async () => {
    calls.length = 0; navigations.length = 0;
    setup = 'details.access = {ok:false, code:"PAYMENT_REQUIRED", message:"Not invited"};';
    await page.goto(link);
    await page.getByText('Not invited').waitFor();
    await button('Use another account').waitFor();
    setup = '';
    for (const url of [manual, link + '&port=5000', link + '&redirect_url=https://example.org/', sorted + '&port=42123', sorted + '&redirect_url=https://example.org/']) {
      await page.goto(url);
      await page.getByText('Use a code instead').waitFor();
      assert.equal(await page.locator('form').count(), 0);
      assert.equal(await page.evaluate(() => sessionStorage.length), 0);
    }
    setup = 'delete details.handoff';
    await page.goto(link);
    await page.getByText('Use a code instead').waitFor();
    assert.equal(calls.length, 0);
    setup = '';
    reply = async () => ({ status: 'error', errorMessage: 'Verify', errorData: { code: 'REVERIFICATION_REQUIRED' } });
    await page.goto(link);
    await page.waitForFunction('window.verified');
    await button('Use another account').click();
    await button('Google').waitFor();
    await page.evaluate('verified()');
    await render();
    assert.equal(calls.length, 1);
    assert.deepEqual(navigations, []);
  });

  await t.test('a changed URL, expired session or manual fallback invalidates the pending proof', async () => {
    setup = ''; calls.length = 0; navigations.length = 0;
    reply = async () => ({ status: 'error', errorMessage: 'Verify', errorData: { code: 'REVERIFICATION_REQUIRED' } });
    for (const change of ['url', 'expiry', 'manual']) {
      const before = calls.length;
      await page.goto('about:blank'); // Each case opens a fresh history entry, not a reload of a paused attempt.
      await page.goto(link);
      await page.waitForFunction('window.verified');
      if (change === 'url') await page.evaluate(() => history.replaceState(history.state, '', location.href.replace('42123', '42124')));
      if (change === 'expiry') await page.evaluate('clerk.session.status = "expired"');
      if (change === 'manual') await button('Other ways to connect').click();
      await page.evaluate('verified()');
      await page.getByText('Use a code instead').waitFor();
      await render();
      assert.equal(calls.length, before + 1);
      assert.deepEqual(navigations, []);
    }
  });

  await t.test('true legacy links still require a typed code and call the original action', async () => {
    calls.length = 0;
    setup = 'delete details.handoff';
    reply = async () => ({ status: 'success', value: { ok: true, role: 'founder', keyId: 'test', accountHint: 'test' } });
    await page.goto(manual);
    await page.getByLabel('Code shown in Kiln').fill('ABCD-EFGH');
    assert.equal(calls.length, 0);
    await button('Approve').click();
    await page.getByRole('heading', { name: 'Approved' }).waitFor();
    assert.deepEqual(calls, [{ path: 'enrollment:approve', args: [{ request, code: 'ABCD-EFGH', sessionToken: 'fresh-1' }], authorization: 'Bearer fresh-1' }]);
    assert.equal(await page.evaluate(() => sessionStorage.length), 0);
  });
  assert.deepEqual(errors, []);
});
