/** The real browser actions and desktop mutations on convex-test, with the fixture's local Clerk issuer. */
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import type { Doc } from '../convex/_generated/dataModel';
import { HANDOFFS_PER_HOUR } from '../convex/enrollment';
import { HOSTED_DATA, isolateLibrary } from '../convex/lifecycle';
import { issueRequest } from '../convex/lib/requests';
import { signStatement } from '../packages/cloud/crypto';
import { CLOUD_LIMITS, CLOUD_PROTOCOL, fromBase64Url, keyFingerprint, sha256Hex, toBase64Url } from '../packages/protocol/cloud';
import {
  approve, backend, call, clerkToken, enroll, everything, newDevice, person, redeem, session, startEnrollment,
  type Backend, type Started, type TestDevice,
} from './cloud-fixture';

const A = 'user_Ada123', B = 'user_Bob456', email = 'ada@example.com', hint = 'a•••@example.com';
const variables = ['KILN_PILOT_USERS', 'KILN_SELF_HOST_USERS', 'KILN_BILLING_FREE_DEVELOPMENT', 'KILN_BILLING_DEVICE_ALLOWANCE'];
const saved = variables.map(name => [name, process.env[name]] as const);
beforeEach(() => {
  backend();
  for (const name of variables) delete process.env[name];
  process.env.KILN_PILOT_USERS = [A, B].join(',');
});
after(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const start = (t: Backend, device: TestDevice) => call.action<Started>(t, 'enrollment:start', {
  protocol: CLOUD_PROTOCOL, signingKey: device.secrets.signing.x, encryptionKey: device.secrets.encryption.x, handoff: true,
});
const issue = (t: Backend, { request }: Started, subject = A, sessionToken = clerkToken(subject)) =>
  call.action<{ ticket: string }>(person(t, subject, { email: subject === A ? email : 'bob@example.com' }), 'enrollment:handoff', { request, sessionToken });

function proof(device: TestDevice, { request }: Started, ticket: string, purpose: 'enroll.inspect' | 'enroll.confirm') {
  return { request, ticket, signature: signStatement(device.secrets.signing, purpose, { request, ticketHash: sha256Hex(ticket) }) };
}
const inspect = (t: Backend, device: TestDevice, req: Started, ticket: string) =>
  call.mutation(t, 'enrollment:inspectHandoff', proof(device, req, ticket, 'enroll.inspect'));
const confirm = (t: Backend, device: TestDevice, req: Started, ticket: string) =>
  call.mutation(t, 'enrollment:confirmHandoff', proof(device, req, ticket, 'enroll.confirm'));
const snapshot = (t: Backend) => t.run(async ctx => {
  const tables: Record<string, unknown[]> = {};
  for (const name of Object.keys(HOSTED_DATA)) tables[name] = await ctx.db.query(name as never).collect();
  return tables;
});
const rejects = (promise: Promise<unknown>, expected: string, ...hidden: string[]) => assert.rejects(promise, error => {
  const data = (error as { data?: { code?: string } }).data;
  assert.equal(data?.code, expected);
  for (const secret of hidden) assert.ok(!`${error} ${JSON.stringify(data)}`.includes(secret), 'error disclosed private material');
  return true;
});

test('only accepting in Kiln reserves a place, and a lost confirmation or redemption reply still leads to one device', async () => {
  const t = backend(), desktop = newDevice(), empty = await snapshot(t), req = await start(t, desktop);
  const page = await call.query(person(t, A), 'enrollment:forApproval', { request: req.request });
  assert.equal(page.handoff, true);
  assert.equal('code' in page, false);
  assert.deepEqual(await redeem(t, desktop, req), { state: 'waiting' });
  assert.deepEqual(await snapshot(t), empty);

  const token = clerkToken(A), before = Date.now(), issued = await issue(t, req, A, token), { ticket } = issued;
  assert.deepEqual(Object.keys(issued), ['ticket']);
  assert.match(ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(fromBase64Url(ticket).length, 32);
  assert.equal(toBase64Url(fromBase64Url(ticket)), ticket);
  const pending = await snapshot(t), stored = JSON.stringify(pending);
  for (const secret of [ticket, token, email, req.code, req.request]) assert.ok(!stored.includes(secret));
  assert.ok(stored.includes(sha256Hex(ticket)));
  assert.deepEqual(Object.keys(pending).filter(table => pending[table].length).sort(), ['confirmations', 'rateLimits']);
  const details = await inspect(t, desktop, req, ticket);
  const keyId = keyFingerprint(desktop.secrets.signing.x, desktop.secrets.encryption.x);
  assert.deepEqual(details, { accountHint: hint, keyId, expiresAt: details.expiresAt });
  assert.ok(details.expiresAt > before && details.expiresAt <= Math.min(req.expiresAt, Date.now() + 120_000));
  assert.deepEqual(await inspect(t, desktop, req, ticket), details);
  assert.deepEqual(await redeem(t, desktop, req), { state: 'waiting' });
  await rejects(issue(t, req, A, token), 'EXPIRED', token);
  assert.deepEqual(await snapshot(t), pending);

  const replies = await Promise.allSettled([confirm(t, desktop, req, ticket), confirm(t, desktop, req, ticket)]);
  assert.equal(replies.filter(r => r.status === 'fulfilled').length, 1);
  assert.deepEqual(replies.find(r => r.status === 'fulfilled')?.value, { ok: true, role: 'founder', keyId, accountHint: hint });
  assert.equal(replies.find(r => r.status === 'rejected')?.reason.data.code, 'EXPIRED');
  const approved = await snapshot(t);
  assert.equal(approved.enrollments.length, 1);
  assert.equal(approved.devices.length, 0);
  assert.ok(!JSON.stringify(approved).includes(sha256Hex(ticket)));
  await rejects(inspect(t, desktop, req, ticket), 'EXPIRED', ticket, hint);
  await rejects(approve(t, A, await startEnrollment(t, newDevice()), { token }), 'EXPIRED', token);
  assert.deepEqual(await snapshot(t), approved);

  const answer = await redeem(t, desktop, req);
  assert.deepEqual([answer.state, answer.status, answer.accountHint], ['enrolled', 'trusted', hint]);
  assert.deepEqual(await redeem(t, desktop, req), answer);
  assert.equal((await everything(t)).audit.length, 2);
  await session(t, desktop);
  assert.deepEqual(await redeem(t, desktop, req), { state: 'used' });
  const laptop = newDevice(), another = await start(t, laptop), next = await issue(t, another);
  assert.equal((await confirm(t, laptop, another, next.ticket)).role, 'member');
  assert.equal((await redeem(t, laptop, another)).status, 'pending');
  await rejects(call.query(await session(t, laptop), 'devices:fleet'), 'DEVICE_NOT_TRUSTED');
});

test('the deployment authenticates the approval method, including when a client knows the code and both private keys', async () => {
  const t = backend(), desktop = newDevice(), modern = await start(t, desktop), legacy = await startEnrollment(t, desktop);
  assert.equal('handoff' in await call.query(person(t, A), 'enrollment:forApproval', { request: legacy.request }), false);
  const empty = await snapshot(t);
  await rejects(issue(t, legacy), 'EXPIRED');
  assert.deepEqual(await approve(t, A, modern), { ok: false, reason: 'gone' });
  assert.deepEqual(await snapshot(t), empty);
  const { ticket } = await issue(t, modern);
  assert.deepEqual(await approve(t, A, modern), { ok: false, reason: 'gone' });
  assert.deepEqual(await redeem(t, desktop, modern), { state: 'waiting' });
  await rejects(confirm(t, desktop, legacy, ticket), 'EXPIRED');
  assert.equal((await approve(t, A, legacy)).ok, true);
  assert.equal((await redeem(t, desktop, legacy)).state, 'enrolled');
  await rejects(confirm(t, desktop, modern, ticket), 'EXPIRED');
  await rejects(issue(t, modern), 'EXPIRED');
  assert.equal((await everything(t)).devices.length, 1);
});

test('only fresh, eligible Clerk verification for this person and session can leave a record', async () => {
  const t = backend(), desktop = newDevice(), req = await start(t, desktop), before = await snapshot(t);
  const sessionToken = clerkToken(A);
  await rejects(call.action(t, 'enrollment:handoff', { request: req.request, sessionToken }), 'UNAUTHENTICATED', sessionToken);
  for (const token of [clerkToken(B), clerkToken(A, { session: 'other' }), clerkToken(A, { claims: { act: {} } }), 'bad-token']) {
    await rejects(issue(t, req, A, token), 'UNAUTHENTICATED', token);
  }
  await rejects(issue(t, req, A, clerkToken(A, { fva: [0, 30] })), 'REVERIFICATION_REQUIRED');
  await rejects(issue(t, req, 'user_NotInvited'), 'PAYMENT_REQUIRED');
  await rejects(issue(t, { ...req, request: req.request.slice(1) }), 'EXPIRED');
  const fabricated = toBase64Url(new Uint8Array(32));
  await rejects(inspect(t, desktop, req, fabricated), 'EXPIRED');
  await rejects(confirm(t, desktop, req, fabricated), 'EXPIRED');
  assert.deepEqual(await snapshot(t), before);
  const founder = newDevice();
  await enroll(t, founder, A);
  await rejects(call.action(await session(t, founder), 'enrollment:handoff', { request: req.request, sessionToken }), 'UNAUTHENTICATED');
  const legacy = await startEnrollment(t, newDevice());
  await approve(t, A, legacy, { token: sessionToken });
  await rejects(issue(t, req, A, sessionToken), 'EXPIRED');
});

test('a ticket, request, either key and the proof purpose cannot be swapped, and refusals neither disclose nor spend anything', async () => {
  const t = backend(), desktop = newDevice(), other = newDevice(), req = await start(t, desktop);
  const sameKeys = await start(t, desktop);
  const changed = await start(t, { secrets: { ...desktop.secrets, encryption: other.secrets.encryption } });
  const { ticket } = await issue(t, req), second = await issue(t, sameKeys), before = await snapshot(t);
  assert.notEqual(ticket, second.ticket);
  const read = proof(desktop, req, ticket, 'enroll.inspect'), accept = proof(desktop, req, ticket, 'enroll.confirm');
  for (const [name, valid, wrong] of [['inspectHandoff', read, accept], ['confirmHandoff', accept, read]] as const) {
    const endpoint = `enrollment:${name}`;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const alias = valid.signature.slice(0, -1) + alphabet[alphabet.indexOf(valid.signature.at(-1)!) + 1];
    assert.deepEqual(fromBase64Url(alias), fromBase64Url(valid.signature));
    for (const invalid of [
      wrong, { ...valid, signature: 'bad' }, { ...valid, signature: alias }, { ...valid, ticket: ticket + '=' }, { ...valid, request: 'bad' },
      { ...valid, ticket: second.ticket }, { ...valid, request: sameKeys.request },
      { ...valid, signature: signStatement(desktop.secrets.signing, 'enroll.redeem', { request: req.request }) },
    ]) await rejects(call.mutation(t, endpoint, invalid), 'INVALID_SIGNATURE', ticket, hint);
    await rejects(call.mutation(person(t, B), endpoint, valid), 'UNAUTHENTICATED', ticket, hint);
  }
  await rejects(inspect(t, other, req, ticket), 'INVALID_SIGNATURE');
  await rejects(confirm(t, other, req, ticket), 'INVALID_SIGNATURE');
  for (const swapped of [sameKeys, changed]) {
    await rejects(inspect(t, desktop, swapped, ticket), 'EXPIRED', ticket, hint);
    await rejects(confirm(t, desktop, swapped, ticket), 'EXPIRED', ticket, hint);
  }
  assert.deepEqual(await snapshot(t), before);
  assert.equal((await confirm(t, desktop, req, ticket)).ok, true);
});

test('expiry is bounded by two minutes and the request lifetime, including while waiting for a decision', async context => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  const t = backend(), desktop = newDevice(), req = await start(t, desktop);
  const soon = issueRequest(desktop.secrets.signing.x, desktop.secrets.encryption.x, Date.now() - CLOUD_LIMITS.enrollmentTtlMs + 5_000, true);
  const short = await issue(t, soon), normal = await issue(t, req);
  assert.equal((await inspect(t, desktop, soon, short.ticket)).expiresAt, soon.expiresAt);
  const expires = (await inspect(t, desktop, req, normal.ticket)).expiresAt;
  assert.equal(expires, Date.now() + 120_000);
  now += 5_000;
  await rejects(confirm(t, desktop, soon, short.ticket), 'EXPIRED');
  await rejects(issue(t, soon), 'EXPIRED');
  now += 115_000;
  const before = await snapshot(t);
  await rejects(inspect(t, desktop, req, normal.ticket), 'EXPIRED');
  await rejects(confirm(t, desktop, req, normal.ticket), 'EXPIRED');
  assert.deepEqual(await snapshot(t), before);
  now += 61_000;
  await call.mutation(t, 'maintenance:sweep');
  assert.equal((await everything(t)).confirmations.length, 0);
});

test('issuance is bounded per person across requests, and a stranger with the link cannot reserve it or exhaust my quota', async () => {
  const t = backend(), desktop = newDevice(), req = await start(t, desktop);
  for (let i = 0; i < HANDOFFS_PER_HOUR; i++) await issue(t, i ? await start(t, newDevice()) : req, B);
  const before = await snapshot(t);
  await rejects(issue(t, req, B), 'RATE_LIMITED');
  assert.deepEqual(await snapshot(t), before);
  const { ticket } = await issue(t, req);
  assert.equal((await confirm(t, desktop, req, ticket)).accountHint, hint);
  assert.equal((await everything(t)).accounts.length, 1);
});

test('the account must still be absent or be the same record, even if the identity and masked hint match', async () => {
  const t = backend(), desktop = newDevice(), req = await start(t, desktop);
  const first = await issue(t, req);
  await enroll(t, newDevice(), A);
  await rejects(inspect(t, desktop, req, first.ticket), 'EXPIRED');
  await rejects(confirm(t, desktop, req, first.ticket), 'EXPIRED');

  const second = await issue(t, req);
  await t.run(async ctx => {
    const { _id, _creationTime, ...fields } = (await ctx.db.query('accounts').unique())!;
    await ctx.db.delete(_id);
    await ctx.db.insert('accounts', fields);
  });
  const before = await snapshot(t);
  await rejects(inspect(t, desktop, req, second.ticket), 'EXPIRED');
  await rejects(confirm(t, desktop, req, second.ticket), 'EXPIRED');
  assert.deepEqual(await snapshot(t), before);
});

test('access, plan allowance and the enrollment switch are checked again without spending a refused ticket', async context => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  const t = backend(), desktop = newDevice(), req = await start(t, desktop);
  await enroll(t, newDevice(), A);
  process.env.KILN_BILLING_DEVICE_ALLOWANCE = '2';
  const { ticket } = await issue(t, req);
  await inspect(t, desktop, req, ticket);
  process.env.KILN_PILOT_USERS = B;
  const blocked = await snapshot(t);
  await rejects(issue(t, req), 'PAYMENT_REQUIRED');
  await rejects(inspect(t, desktop, req, ticket), 'PAYMENT_REQUIRED');
  await rejects(confirm(t, desktop, req, ticket), 'PAYMENT_REQUIRED');
  assert.deepEqual(await snapshot(t), blocked);
  process.env.KILN_PILOT_USERS = A;
  const legacy = await startEnrollment(t, newDevice());
  assert.equal((await approve(t, A, legacy)).ok, true, 'an outstanding handoff did not reserve the last place');
  const full = await snapshot(t);
  await rejects(issue(t, req), 'LIMIT_REACHED');
  await rejects(confirm(t, desktop, req, ticket), 'LIMIT_REACHED');
  assert.deepEqual(await snapshot(t), full);
  process.env.KILN_BILLING_DEVICE_ALLOWANCE = '3';
  assert.equal((await inspect(t, desktop, req, ticket)).accountHint, 'u•••@example.com');
  await call.mutation(t, 'operations:pause', { switch: 'enrollment' });
  await rejects(issue(t, req), 'PAUSED');
  await rejects(confirm(t, desktop, req, ticket), 'PAUSED');
  now += 100;
  await call.mutation(t, 'operations:resume', { switch: 'enrollment' });
  await rejects(inspect(t, desktop, req, ticket), 'EXPIRED');
  await rejects(confirm(t, desktop, req, ticket), 'EXPIRED');
  const fresh = await issue(t, req);
  assert.equal((await confirm(t, desktop, req, fresh.ticket)).role, 'member');
  process.env.KILN_PILOT_USERS = B;
  await rejects(redeem(t, desktop, req), 'PAYMENT_REQUIRED');
});

test('deletion before or after account creation and a fresh start clear just this owner’s tickets and leave verification spent', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  for (const scenario of ['no account', 'account', 'reset']) {
    const t = backend(), desktop = newDevice(), req = await start(t, desktop);
    if (scenario !== 'no account') await enroll(t, newDevice(), A);
    const token = clerkToken(A), mine = await issue(t, req, A, token), theirs = await issue(t, req, B);
    if (scenario === 'reset') {
      await t.run(async ctx => {
        const account = (await ctx.db.query('accounts').unique())!;
        await ctx.db.patch(account._id, { libraryFrom: 2, keyGeneration: 2 });
        await isolateLibrary(ctx, account as Doc<'accounts'>, 2);
      });
    } else {
      await call.action(person(t, A), 'lifecycle:deleteAccount', { sessionToken: clerkToken(A), confirm: 'DELETE' });
      await rejects(issue(t, req), 'CONFLICT');
    }
    const stored = JSON.stringify((await everything(t)).confirmations);
    assert.ok(!stored.includes(sha256Hex(mine.ticket)));
    assert.ok(stored.includes(sha256Hex(theirs.ticket)));
    await t.finishAllScheduledFunctions(() => context.mock.timers.tick(1));
    await rejects(inspect(t, desktop, req, mine.ticket), 'EXPIRED');
    await rejects(confirm(t, desktop, req, mine.ticket), 'EXPIRED');
    await rejects(issue(t, req, A, token), 'EXPIRED');
    assert.equal((await inspect(t, desktop, req, theirs.ticket)).accountHint, 'b•••@example.com');
  }
});
