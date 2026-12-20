/** Account-side enrollment contracts, including the checks made again when Clerk retries after reverification. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConvexError } from 'convex/values';
import { HandoffCard } from '../apps/account/src/Handoff';
import { enrollmentFromSearch, enrollmentSearch, handoffDestination, requestFromSearch, returnTo, REVERIFY_HINT, sensitiveCaller, settle } from '../apps/account/src/model';

const request = randomBytes(105).toString('base64url'), state = randomBytes(32).toString('base64url'), ticket = randomBytes(32).toString('base64url');
const target = { port: 49321, state };
const legacy = `?request=${request}`, search = `${legacy}&port=${target.port}&state=${state}`;
const noncanonical = 'A'.repeat(42) + 'B'; // Same bytes as a final A, with a nonzero padding bit.

test('the original request and complete desktop handoff are distinct, exact URLs through Clerk', () => {
  assert.deepEqual(enrollmentFromSearch(legacy), { request });
  for (const port of [1024, target.port, 65535]) {
    const query = `${legacy}&port=${port}&state=${state}`;
    assert.deepEqual(enrollmentFromSearch(query), { request, handoff: { port, state } });
    assert.equal(returnTo(new URL(`https://account.example/enroll${query}#/sso-callback`)), `https://account.example/enroll${query}`);
  }
  for (const bad of [
    '', '?', '?request=', '?request=../', legacy.slice(0, -1), legacy + '=', legacy + '&', legacy + '&request=' + request,
    legacy + '&port=1234', legacy + '&state=' + state, legacy + '&host=example.com', search + '&state=' + state, search + '&port=1234',
    search + '&request=' + request, search + '&%70ort=1234', search + '&redirect_url=https://example.com', search + '&path=/other',
    search + '&callback=http://localhost/', search + '/..', search + '%00', search + '%26a=b', search + '#x',
    ...['', '0', '80', '1023', '65536', '0001024', '+1024', '1024.0', '1e4', '0x400', '%31' + '024', '1234@evil.test', '1234/..'].map(port => `${legacy}&port=${port}&state=${state}`),
    ...['', state.slice(1), state + '=', noncanonical, '../' + state, '%41' + state.slice(1), state.slice(1) + '+'].map(value => `${legacy}&port=1024&state=${value}`),
  ]) {
    assert.equal(enrollmentFromSearch(bad), null);
    assert.equal(requestFromSearch(bad), null, 'invalid handoffs cannot be treated as manual requests');
  }
});

test('a desktop handoff survives a sign-in that returns its parameters in another order', () => {
  // Clerk sorts the query when it comes back from Google: port, request, state.
  const parts = [`request=${request}`, `port=${target.port}`, `state=${state}`];
  for (const order of [[1, 0, 2], [0, 2, 1], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const enrollment = enrollmentFromSearch('?' + order.map(i => parts[i]).join('&'));
    assert.deepEqual(enrollment, { request, handoff: target });
    assert.equal(enrollmentSearch(enrollment!), search, 'written back as Kiln opened it');
  }
  assert.equal(enrollmentSearch({ request }), legacy);
  const sorted = `?port=${target.port}&request=${request}&state=${state}`;
  for (const bad of [
    sorted.slice(1), sorted + '&', sorted.replace('?', '?&'), sorted.replace('&', '&&'), sorted + '#x', sorted + '&port=' + target.port, sorted + '&state=' + state,
    '?port=1234&' + sorted.slice(1), '?a=b&' + sorted.slice(1), sorted + '&redirect_url=https://example.com', sorted.replace('port', '%70ort'),
    sorted.replace('port=', 'port=0'), sorted.replace(state, noncanonical), `?port=${target.port}&request=${request}`, `?state=${state}&request=${request}`,
    `?port=${target.port}&port=${target.port}&request=${request}`, `?port=${target.port}&state=${state}`,
  ]) {
    assert.equal(enrollmentFromSearch(bad), null);
    assert.equal(requestFromSearch(bad), null);
  }
});

test('only a canonical ticket by itself goes into the fixed loopback fragment', () => {
  const url = handoffDestination(target, { ticket });
  assert.equal(url, `http://127.0.0.1:49321/kiln/return/${state}#${ticket}`);
  assert.equal(new URL(url!).search, '');
  for (const bad of [
    null, undefined, ticket, { ticket, sessionToken: 'token' }, { redirect: 'https://example.com', ticket }, { sessionToken: ticket },
    ...[true, 1, null, [ticket], '', 'a.b.c', ticket + '=', ticket.slice(1), noncanonical, ticket + '?a', ticket + '#more', ticket + '/..'].map(ticket => ({ ticket })),
  ]) assert.equal(handoffDestination(target, bad), null);
  for (const port of [0, 1023, 65536, 3000.5, NaN]) assert.equal(handoffDestination({ port, state }, { ticket }), null);
  assert.equal(handoffDestination({ port: 4096, state: '../elsewhere' }, { ticket }), null);
});

test('the handoff sends only the same request and fresh Clerk proof, including on reverification', async () => {
  let calls = 0, proofs = 0;
  const issue = sensitiveCaller({
    getToken: async () => 'proof-' + ++proofs,
    run: async (name, args, token) => {
      assert.equal(name, 'enrollment:handoff');
      assert.equal(token, 'proof-' + ++calls);
      assert.deepEqual(args, { request, sessionToken: token });
      if (calls === 1) throw new ConvexError({ code: 'REVERIFICATION_REQUIRED' });
      return { ticket };
    },
  });
  const send = () => issue('enrollment:handoff', { request }, () => true);
  assert.deepEqual(await send(), REVERIFY_HINT);
  assert.deepEqual(settle(await send()), { ticket });
  assert.equal(proofs, 2);
});

test('switching accounts before a retry or while getting proof cannot spend another session’s token', async () => {
  let active = true, proofs = 0;
  const issue = sensitiveCaller({
    getToken: async () => { proofs++; active = false; return 'proof'; },
    run: async () => assert.fail('stale handoff'),
  });
  const send = () => issue('enrollment:handoff', { request }, () => active);
  await assert.rejects(send(), { code: 'CANCELLED' });
  await assert.rejects(send(), { code: 'CANCELLED' });
  assert.equal(proofs, 1);
});

test('missing permission, closed requests and a legacy server never offer approval or a handoff', () => {
  const open = { keyId: 'test', createdAt: Date.now(), expiresAt: Date.now() + 60_000, founder: true, devices: 0, attemptsLeft: 5, full: false, access: { ok: true as const, recovery: false }, handoff: true };
  for (const details of [
    null, { ...open, handoff: undefined }, { ...open, access: undefined }, { ...open, attemptsLeft: 0 }, { ...open, full: true },
    { ...open, expiresAt: Date.now() - 1 }, { ...open, access: { ok: false as const, code: 'PAUSED', message: 'Enrollment paused' } },
  ]) {
    const html = renderToStaticMarkup(createElement(HandoffCard, { request, target, sensitive: async () => assert.fail('no ticket'), email: 'test@example.com', details }));
    assert.match(html, /Use a code instead.*in Kiln.*new request/);
    assert.doesNotMatch(html, /<input|<form|Approve|Returning to Kiln/);
    if (details?.access?.ok === false) assert.match(html, /Enrollment paused/);
  }
});
