/**
 * The Kiln Cloud account site (apps/account) without a browser or Clerk: the page shown when the build has no configuration,
 * the machines table as time passes with no new heartbeat, keeping the enrollment request across sign-in, which account is
 * approving, what "Don't add it" can and can't do, and the sensitive call that Clerk's reverification retries.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { ConvexError } from 'convex/values';
import { Brand, DeviceTable, NotAdded, NotConfigured, Signer, type Device } from '../apps/account/src/App';
import { randomBytes } from 'node:crypto';
import { CLOUD_LIMITS, ENROLLMENT_REQUEST, enrollmentRequestPayload, enrollmentRequestText } from '../packages/protocol/cloud';
import { createDeviceSecrets } from '../packages/cloud/crypto';
import { errorCode, errorMessage, forgetRequest, isOnline, recoverRequest, rememberRequest, REQUEST_KEY, REQUEST_TTL_MS, requestFromSearch, returnTo, REVERIFY_HINT, sensitiveCaller, settle, SiteError } from '../apps/account/src/model';

test('the unconfigured site renders without a Clerk provider', () => {
  // This used to throw "Show can only be used within the <ClerkProvider /> component" and leave a blank page.
  const html = renderToString(createElement(NotConfigured, { missing: ['VITE_CLERK_PUBLISHABLE_KEY', 'VITE_CONVEX_URL'] }));
  assert.match(html, /This account site isn’t configured/);
  assert.match(html, /VITE_CLERK_PUBLISHABLE_KEY<\/code>.* and .*VITE_CONVEX_URL/);
  assert.doesNotThrow(() => renderToString(createElement(Brand)));
});

test('a machine stops showing as online once its last heartbeat is older than the limit, without any new data', () => {
  const offlineAfterMs = 180_000, seen = Date.UTC(2026, 11, 12, 10, 0, 0);
  const devices: Device[] = [{ id: 'd1', keyId: 'ABCD-EFGH-JKMN-PQRS', status: 'trusted', createdAt: seen - 86_400_000, revokedAt: null, lastSeenAt: seen }];
  const at = (now: number) => renderToString(createElement(DeviceTable, { devices, now, offlineAfterMs }));
  assert.match(at(seen + 60_000), />Online</);
  assert.doesNotMatch(at(seen + offlineAfterMs), />Online</, 'the same query result, later: offline');
  assert.doesNotMatch(at(seen + 3_600_000), />Online</);
  assert.equal(isOnline(null, seen, offlineAfterMs), false);
  assert.equal(isOnline(seen, seen + offlineAfterMs - 1, offlineAfterMs), true);
  assert.match(renderToString(createElement(DeviceTable, { devices: [{ ...devices[0], lastSeenAt: null }], now: seen, offlineAfterMs })), />Never</);
});

function memory() {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k), items };
}

test('the enrollment request survives a sign-in redirect that drops it from the address, for a while', () => {
  // A request as the server issues it (the MAC doesn't matter to the site, which never checks it).
  const keys = createDeviceSecrets(), start = 1_000_000;
  const id = enrollmentRequestText(enrollmentRequestPayload({ signingKey: keys.signing.x, encryptionKey: keys.encryption.x, issuedAt: Date.now(), nonce: randomBytes(16) }), randomBytes(ENROLLMENT_REQUEST.macBytes));
  assert.equal(id.length, ENROLLMENT_REQUEST.chars);
  assert.equal(requestFromSearch(`?request=${id}`), id);
  assert.equal(requestFromSearch(`?request=${encodeURIComponent(id)}`), id);
  assert.equal(requestFromSearch('?request=../../evil'), null, 'only requests are accepted');
  assert.equal(requestFromSearch(`?request=${id.slice(1)}`), null);
  assert.equal(requestFromSearch(`?request=${id}%3Cscript%3E`), null);
  assert.equal(requestFromSearch(''), null);
  const store = memory();
  rememberRequest(store, id, start);
  assert.equal(recoverRequest(store, start + 60_000), id, 'back from Clerk on /enroll without the query');
  assert.equal(REQUEST_TTL_MS, CLOUD_LIMITS.enrollmentTtlMs, 'kept no longer than a request can live');
  assert.equal(recoverRequest(store, start + REQUEST_TTL_MS), null, 'not after the request could have expired');
  assert.equal(store.items.has(REQUEST_KEY), false);
  rememberRequest(store, id, start); forgetRequest(store);
  assert.equal(recoverRequest(store, start), null, 'forgotten once approved, declined or closed');
  store.setItem(REQUEST_KEY, '{not json'); assert.equal(recoverRequest(store, start), null);
  const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => { throw new Error('blocked'); } };
  assert.doesNotThrow(() => { rememberRequest(broken, id, start); assert.equal(recoverRequest(broken, start), null); forgetRequest(broken); });
  // Clerk is asked to come back to this exact page, request included.
  assert.equal(returnTo({ origin: 'https://account.example.com', pathname: '/enroll', search: `?request=${id}` }), `https://account.example.com/enroll?request=${id}`);
});

test('the approval page names the account that approves and offers another before anything is approved', () => {
  let switched = 0;
  const html = renderToString(createElement(Signer, { email: 'alice@example.com', onSwitch: () => { switched++; } }));
  assert.match(html, /Approving as <b>alice@example\.com<\/b>/);
  assert.match(html, /The machine joins this account/);
  assert.match(html, /<button[^>]*type="button"[^>]*>Use another account<\/button>/, 'a plain button, so it never submits the code');
  assert.match(renderToString(createElement(Signer, { email: null, onSwitch: () => {} })), /Approving as <b>the signed-in account<\/b>/);
  assert.match(renderToString(createElement(Signer, { email: 'a@b.c', busy: true, onSwitch: () => {} })), /disabled=""/);
  assert.equal(switched, 0);
});

test('“Don’t add it” changes nothing on the server and says who can cancel', () => {
  // React marks where text and values meet with empty comments; they are not part of what people read.
  const text = (expiresAt: number | null) => renderToString(createElement(NotAdded, { expiresAt })).replace(/<!-- -->/g, '');
  const html = text(Date.UTC(2026, 11, 12, 10, 30));
  assert.match(html, /Nothing changed in your account/);
  assert.match(html, /can’t cancel the request: only the Kiln app that made it can/);
  assert.match(html, /<b>Cancel<\/b> in the Kiln window that shows the code/);
  assert.match(html, /Nobody can approve it without the code shown on that machine, and it expires at /);
  assert.doesNotMatch(html, /[Dd]eclined/);
  assert.match(text(null), /expires within ten minutes/);
});

test('a sensitive call sends a fresh token as both sign-in and proof, and asks Clerk to verify again when the server wants it', async () => {
  const tokens = ['token-1', 'token-2'], sent: { name: string; args: Record<string, unknown>; token: string }[] = [];
  let verified = false;
  const call = sensitiveCaller({
    getToken: async () => tokens.shift() ?? null,
    run: async (name, args, token) => {
      sent.push({ name, args, token });
      if (!verified) throw new ConvexError({ code: 'REVERIFICATION_REQUIRED', message: 'Confirm it’s you to continue.' });
      return { ok: true };
    },
  });
  // What Clerk's useReverification does: call, see the hint, let the person verify, call again with the same arguments.
  const first = await call('enrollment:approve', { request: 'r1', code: 'ABCD-EFGH' });
  assert.deepEqual(first, REVERIFY_HINT);
  verified = true;
  assert.deepEqual(settle(await call('enrollment:approve', { request: 'r1', code: 'ABCD-EFGH' })), { ok: true });
  assert.deepEqual(sent.map(s => [s.token, s.args.sessionToken, s.args.request, s.args.code]), [['token-1', 'token-1', 'r1', 'ABCD-EFGH'], ['token-2', 'token-2', 'r1', 'ABCD-EFGH']], 'a new token after verifying; the request and code kept');
  await assert.rejects(call('account:revoke', { deviceId: 'd' }), (error: unknown) => errorCode(error) === 'SIGNED_OUT');
  assert.throws(() => settle(REVERIFY_HINT), (error: unknown) => error instanceof SiteError && error.code === 'STILL_UNVERIFIED');
});

test('failures read as what happened', () => {
  assert.equal(errorMessage(new ConvexError({ code: 'LIMIT_REACHED', message: 'This account already has the most machines it can hold.' })), 'This account already has the most machines it can hold.');
  assert.equal(errorCode(Object.assign(new Error('User cancelled attempted verification'), { code: 'reverification_cancelled' })), 'CANCELLED');
  assert.equal(errorCode(new Error('{"code":"Unauthenticated","message":"Could not verify OIDC token claim"}')), 'AUTH_REJECTED');
  assert.match(errorMessage(new Error('{"code":"InvalidAuthHeader"}')), /didn’t accept your sign-in/);
  assert.equal(errorMessage(new TypeError('Failed to fetch')), 'Kiln Cloud could not be reached. Try again.');
});
