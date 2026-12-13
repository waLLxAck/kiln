import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import test from 'node:test';
import { listenForEnrollment } from '../packages/cloud/enrollment-return';

test('only the same-origin return for this attempt can present a ticket, once', async t => {
  const controller = new AbortController(), ticket = randomBytes(32).toString('base64url');
  t.after(() => controller.abort());
  let inspections = 0, accepted = 0;
  const { port, state } = await listenForEnrollment(controller.signal, async value => {
    inspections++;
    if (value === ticket) return () => { accepted++; };
  });
  assert.ok(port >= 1024 && port <= 65535);
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  const origin = 'http://127.0.0.1:' + port, path = '/kiln/return/' + state;
  const page = await fetch(origin + path);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('cache-control')!, /no-store/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.match(page.headers.get('content-security-policy')!, /default-src 'none'.*script-src 'sha256-.*style-src 'sha256-.*connect-src 'self'.*frame-ancestors 'none'/);
  assert.equal(page.headers.get('access-control-allow-origin'), null);
  const html = await page.text();
  assert.ok(!html.includes(state) && !html.includes(ticket));
  const body = JSON.stringify({ ticket }), headers = { Origin: origin, 'Content-Type': 'application/json' };
  const post = (overrides: RequestInit = {}, to = path) => fetch(origin + to, { method: 'POST', headers, body, ...overrides });
  const badHost = await new Promise<number | undefined>((resolve, reject) => {
    request(origin + path, { headers: { Host: 'localhost:' + port } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
  assert.equal(badHost, 404);
  for (const invalid of [
    await fetch(origin + path + '?extra=1'), await post({}, path + '/'), await post({ method: 'PUT' }),
    await post({ method: 'OPTIONS' }), await post({ headers: { ...headers, Origin: 'null' } }),
    await post({ headers: { ...headers, Origin: 'https://example.com' } }), await post({ headers: { 'Content-Type': 'application/json' } }),
    await post({ headers: { ...headers, 'Content-Type': 'text/plain' } }), await post({ body: '{' }),
    await post({ body: body + ' '.repeat(2048) }), await post({ body: JSON.stringify({ ticket, extra: true }) }),
    await post({ body: JSON.stringify({ ticket: ticket + '=' }) }), await post({ body: JSON.stringify({ ticket: 'B'.repeat(43) }) }),
  ]) {
    assert.equal(invalid.ok, false);
    assert.equal(invalid.headers.get('access-control-allow-origin'), null);
    assert.equal(await invalid.text(), '');
  }
  assert.equal(inspections, 0);
  assert.equal((await post({ body: JSON.stringify({ ticket: randomBytes(32).toString('base64url') }) })).ok, false);
  assert.equal(accepted, 0);
  assert.equal((await post()).status, 204);
  assert.equal(accepted, 1);
  await assert.rejects(post());
});

test('a bogus inspection still in flight cannot discard a legitimate browser return', async t => {
  const controller = new AbortController(), ticket = randomBytes(32).toString('base64url');
  t.after(() => controller.abort());
  let release!: () => void, checking!: () => void, accepted = 0;
  const paused = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { checking = resolve; });
  const { port, state } = await listenForEnrollment(controller.signal, async value => {
    if (value === ticket) return () => { accepted++; };
    checking();
    await paused;
  });
  const origin = 'http://127.0.0.1:' + port;
  const post = (value: string) => fetch(origin + '/kiln/return/' + state, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: value }),
  });
  const bad = post(randomBytes(32).toString('base64url')).then(r => r.ok, () => false);
  await started;
  const good = post(ticket);
  setTimeout(release, 50);
  assert.ok((await good).ok);
  assert.equal(await bad, false);
  assert.equal(accepted, 1);
});
