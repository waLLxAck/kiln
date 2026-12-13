/** Account and desktop access results, including a server that offers no payment actions. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BillingView } from '../apps/account/src/BillingCard';
import { hasSubscriptionService, returnNote, stripeHosted, type BillingStatus } from '../apps/account/src/billing';
import { AccessReader, accessNotice, type CloudAccess } from '../packages/cloud/access';
import type { CloudTransport } from '../packages/cloud/transport';

(globalThis as { window?: unknown }).window ??= {};
const { AccessLine } = await import('../apps/desktop/src/CloudAccess');

const allowance = { devices: 3, storageBytes: 2 * 1024 ** 3 }, usage = { devices: 1, storageBytes: 1024 };
const status = (reason: string, granted: boolean): BillingStatus => ({
  reason, state: granted ? 'active' : 'none', paid: granted, paidThrough: null, recheckAt: null,
  graceEndsAt: null, deletesAt: null, allowance, usage,
  billing: { mode: 'test', checkout: false, manage: false, development: false },
  checkout: null, renews: false, canSubscribe: false, canManage: false, syncedAt: null,
});
const standing = (reason: string, granted: boolean): CloudAccess => ({
  ...status(reason, granted), usage, deletesAt: null, closing: false, accessSince: null, paused: reason === 'pilot' ? ['commands'] : [],
  can: { read: granted, enroll: granted, report: granted, publish: granted, request: granted, export: granted, revoke: true, delete: true },
});
const render = (value: BillingStatus) => renderToStaticMarkup(createElement(BillingView, { status: value, back: 'checkout-done' }));

for (const [reason, granted, title] of [
  ['self-managed', true, 'Self-managed access'], ['pilot', true, 'Pilot access'],
  ['self-managed-denied', false, 'Self-managed access required'], ['pilot-denied', false, 'Pilot access required'],
  ['access-not-configured', false, 'Access isn’t configured'], ['unrecognized', false, 'Access unavailable'],
] as const) {
  test(`account and Machines show ${reason} without checkout, including after a stale provider redirect`, async () => {
    const value = status(reason, granted);
    assert.equal(hasSubscriptionService(value), false);
    assert.equal(returnNote('checkout-done', value), null);
    const card = render(value);
    assert.ok(card.includes(title));
    assert.doesNotMatch(card, /<button|subscribe|subscription|stripe|payment|checkout|renew|test mode/i);
    if (granted) assert.match(card, /up to 3 machines and 2 GB/);
    const access = standing(reason, granted);
    const transport = { query: async () => access } as unknown as CloudTransport;
    const reader = new AccessReader(() => ({ transport, session: 1 }));
    const view = await reader.read();
    assert.equal(view.status, 'ok');
    assert.equal(reader.entitlement(), granted ? 'active' : 'closed');
    assert.equal(reader.canReport('inventory'), granted);
    const line = renderToStaticMarkup(createElement(AccessLine, { view }));
    assert.ok(line.includes(title));
    assert.doesNotMatch(line, /subscribe|subscription|stripe|payment|checkout/i);
    if (!granted) assert.match(line, /Check again/);
    if (reason === 'pilot') assert.match(line, /Remote requests and email delivery are disabled/);
  });
}

test('an operator grant still respects pauses, usage warnings and deletion', () => {
  const access = standing('pilot', true);
  assert.match(accessNotice({ ...access, paused: ['commands', 'uploads'] })!.detail, /paused publishing and sharing/);
  assert.match(accessNotice({ ...access, usage: allowance })!.title, /storage is full/);
  assert.match(accessNotice({ ...access, closing: true })!.title, /being deleted/);
  assert.match(render({ ...status('self-managed', true), usage: allowance }), /Storage is full/);
});

test('a missing deadline cannot extend a paid period or turn an unknown response into a grant', async () => {
  for (const reason of ['paid', 'ending', 'unknown', 'pilot-denied']) {
    const transport = { query: async () => standing(reason, true) } as unknown as CloudTransport;
    const reader = new AccessReader(() => ({ transport, session: 1 }));
    assert.equal((await reader.read()).status, 'error');
    assert.equal(reader.entitlement(), 'unknown');
    assert.equal(reader.canReport('presence'), false);
  }
});

test('managed subscription controls require the matching server capabilities', () => {
  const service = { mode: 'test', checkout: true, manage: true, development: false } as const;
  const fresh = { ...status('no-subscription', false), billing: service, canSubscribe: true };
  assert.match(render(fresh), />Subscribe</);
  assert.doesNotMatch(render({ ...fresh, closing: true }), />Subscribe</);
  assert.doesNotMatch(render({ ...fresh, billing: { ...service, checkout: false } }), />Subscribe</);
  const paid = { ...status('paid', true), billing: { ...service, checkout: false }, canManage: true, paidThrough: Date.now() + 3600000, renews: true };
  assert.match(render(paid), /Manage subscription/);
  assert.match(render(paid), /Renews on/);
  assert.doesNotMatch(render({ ...paid, reason: 'self-managed', billing: service, canSubscribe: true }), /<button/);
  assert.equal(stripeHosted('https://checkout.stripe.com/example'), true);
  assert.equal(stripeHosted('https://checkout.stripe.com.invalid/example'), false);
  assert.equal(stripeHosted('http://checkout.stripe.com/example'), false);
});
