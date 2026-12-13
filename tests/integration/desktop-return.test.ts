/** Run with tsx --test tests/integration/desktop-return.test.ts and Playwright Chromium installed. No external requests. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { listenForEnrollment } from '../../packages/cloud/enrollment-return';

test('the return page clears the fragment, submits once under CSP and stays readable in a small browser', async t => {
  const browser = await chromium.launch(), controller = new AbortController();
  t.after(async () => { controller.abort(); await browser.close(); });
  const page = await browser.newPage({ viewport: { width: 320, height: 260 } });
  page.setDefaultTimeout(4000);
  const fake = 'A'.repeat(43);
  let returns = 0, leaks = 0;
  const { port, state } = await listenForEnrollment(controller.signal, async value => {
    if (value === fake) return () => { returns++; };
  });
  const dest = 'http://127.0.0.1:' + port + '/kiln/return/' + state;
  page.on('console', e => { if (e.text().includes(fake)) leaks++; });
  await page.route('**/*', async route => {
    const req = route.request();
    if (req.url() === 'https://account.kiln.test/') {
      return route.fulfill({ contentType: 'text/html', body: `<script>location.replace('${dest}#${fake}')</script>` });
    }
    if (req.url() !== dest || (req.method() === 'POST' && await req.headerValue('referer'))) {
      leaks++;
      return route.abort();
    }
    return route.continue();
  });
  await page.goto('https://account.kiln.test/');
  await page.getByRole('status').filter({ hasText: /close this tab/ }).waitFor();
  assert.equal(returns, 1);
  assert.equal(leaks, 0);
  assert.ok(page.url() === dest && !(await page.locator('body').innerText()).includes(fake));
  assert.ok(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme === 'dark' &&
    document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight));
});
