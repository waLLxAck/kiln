import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Server } from 'node:net';
import test from 'node:test';
import type { BrowserWindow, MessageBoxOptions } from 'electron';
import { DesktopEnrollment, confirmEnrollment } from '../apps/desktop/cloud-enrollment';
import { approve, backend, call, clerkToken, everything, person, type Backend } from './cloud-fixture';
import { admit, connected, deskLocal, machine, status, until, vaultFile, type Machine } from './cloud-machines';
import { TestCloud } from './cloud-transport';

test('Kiln foregrounds the main window and requires explicit native consent for the returned account', async () => {
  const actions: string[] = [], controller = new AbortController();
  let minimized = true, response = 0;
  const window = {
    isDestroyed: () => false, isVisible: () => true, isMinimized: () => minimized,
    restore() { minimized = false; actions.push('restore'); }, show() { actions.push('show'); }, focus() { actions.push('focus'); },
  } as BrowserWindow;
  const dialog = { async showMessageBox(owner: BrowserWindow, options: MessageBoxOptions) {
    assert.equal(owner, window);
    actions.push('ask');
    assert.deepEqual(options.buttons, ['Cancel', 'Add this machine']);
    assert.equal(options.defaultId, 0);
    assert.equal(options.cancelId, 0);
    assert.equal(options.signal, controller.signal);
    assert.match(options.message + options.detail, /a•••@example.com/);
    return { response, checkboxChecked: false };
  } };
  const ask = () => confirmEnrollment(dialog, window, 'a•••@example.com', controller.signal);
  assert.equal(await ask(), false);
  assert.deepEqual(actions, ['restore', 'show', 'focus', 'ask']);
  response = 1;
  assert.equal(await ask(), true);
  controller.abort();
  assert.equal(await ask(), false);
  assert.equal(actions.filter(a => a === 'ask').length, 2);
});

function browser(desk: Machine) {
  const url = new URL(desk.urls.at(-1)!);
  assert.equal(url.origin + url.pathname, 'https://account.kiln.test/enroll');
  assert.deepEqual([...url.searchParams.keys()], ['request', 'port', 'state']);
  assert.equal(url.hash, '');
  const origin = 'http://127.0.0.1:' + url.searchParams.get('port');
  const path = origin + '/kiln/return/' + url.searchParams.get('state');
  const request = url.searchParams.get('request')!;
  const issue = async (db: Backend, subject = 'ada') =>
    (await call.action<{ ticket: string }>(person(db, subject), 'enrollment:handoff', { request, sessionToken: clerkToken(subject) })).ticket;
  const post = (ticket: string) => fetch(path, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }),
  });
  return { path, request, issue, post };
}

test('a hosted sign-in waits for consent, recovers lost confirmation and redeem replies, and stores only protected device keys', async t => {
  const db = backend(), cloud = new TestCloud(db), desk = machine(cloud, deskLocal());
  t.after(() => desk.service.close());
  let agree!: (answer: boolean) => void;
  const prompts: string[] = [];
  const enrollment = new DesktopEnrollment(desk.service, async hint => {
    prompts.push(hint);
    return new Promise<boolean>(resolve => { agree = resolve; });
  });
  const state = await enrollment.start({ name: 'Desk' });
  assert.equal(state.status, 'enrolling');
  assert.ok(!('code' in state) && !('link' in state));
  const page = browser(desk);
  const ticket = await page.issue(db);
  await cloud.settle();
  assert.deepEqual(cloud.calls.map(c => c.name), ['enrollment:start']);
  assert.equal((await page.post(ticket)).status, 204);
  await until(cloud, () => prompts.length === 1, 'one foreground confirmation');
  assert.deepEqual(prompts, ['a•••@example.com']);
  assert.deepEqual(cloud.calls.map(c => c.name), ['enrollment:start', 'enrollment:inspectHandoff']);
  assert.equal(JSON.stringify([desk.urls, desk.service.state()]).includes(ticket), false);
  assert.equal(fs.existsSync(vaultFile(desk.folder)), false);
  await assert.rejects(page.post(ticket));
  const drop = new Set(['enrollment:confirmHandoff', 'enrollment:redeem']);
  cloud.lose = name => drop.delete(name);
  agree(true);
  await until(cloud, () => status(desk) === 'connected' && connected(desk).ready, 'signed-in founder');
  assert.equal(connected(desk).account, prompts[0]);
  assert.equal(prompts.length, 1);
  assert.equal(drop.size, 0);
  assert.equal((await everything(db)).devices.length, 1);
  const record = desk.box.decrypt(fs.readFileSync(vaultFile(desk.folder)));
  assert.equal(record.includes(ticket), false);
});

test('a blocked browser can be reopened, then Use a code instead discards its listener and starts a fresh manual request', async t => {
  const db = backend(), cloud = new TestCloud(db), desk = machine(cloud, deskLocal());
  t.after(() => desk.service.close());
  const enrollment = new DesktopEnrollment(desk.service, async () => assert.fail());
  desk.browserFails = true;
  const first = await enrollment.start({ name: 'Desk' });
  assert.equal(first.status, 'enrolling');
  assert.match(first.error ?? '', /open your browser/);
  assert.equal(first.code, undefined);
  assert.equal(first.link, undefined);
  desk.browserFails = false;
  await desk.service.reopenEnrollment();
  const page = browser(desk), oldTicket = await page.issue(db);
  const manual = await enrollment.useCode({ name: first.name, keyId: first.keyId });
  assert.equal(manual.status, 'enrolling');
  assert.ok(manual.code);
  assert.notEqual(manual.keyId, first.keyId);
  await assert.rejects(page.post(oldTicket));
  const url = new URL(desk.urls.at(-1)!);
  assert.deepEqual([...url.searchParams.keys()], ['request']);
  const request = url.searchParams.get('request')!;
  assert.notEqual(request, page.request);
  assert.equal((await approve(db, 'grace', { request, code: manual.code })).ok, true);
  await until(cloud, () => status(desk) === 'connected', 'manual approval');
  assert.equal(connected(desk).account, 'g•••@example.com');
});

test('decline, cancellation, sign-out, expiry and quit dismiss the prompt and late consent never authorizes another attempt', async t => {
  const db = backend(), cloud = new TestCloud(db), desk = machine(cloud, deskLocal());
  t.after(() => desk.service.close());
  let finish!: (value: boolean) => void, prompt!: AbortSignal;
  const enrollment = new DesktopEnrollment(desk.service, async (_hint, signal) => {
    prompt = signal;
    return new Promise<boolean>(resolve => { finish = resolve; });
  });
  for (const action of ['decline', 'cancel', 'signOut', 'timeout', 'late', 'quit']) {
    await enrollment.start({ name: 'Desk' });
    const page = browser(desk);
    cloud.lose = (name, result) => {
      if (name === 'enrollment:inspectHandoff' && action === 'timeout') Object.assign(result as object, { expiresAt: Date.now() + 120 });
      return false;
    };
    assert.equal((await page.post(await page.issue(db))).status, 204);
    assert.ok(!prompt.aborted);
    await assert.rejects(enrollment.useCode({ name: 'Desk', keyId: 'wrong' }), { code: 'CLOUD_STATE' });
    if (action === 'decline') finish(false);
    if (action === 'cancel') enrollment.cancel();
    if (action === 'signOut') await desk.service.signOut();
    if (action === 'late') { desk.clockOffset = 121_000; finish(true); }
    if (action === 'quit') await desk.service.close();
    await until(cloud, () => status(desk) === 'signedOut', action + ' ends the attempt');
    desk.clockOffset = 0;
    assert.ok(prompt.aborted);
    assert.equal(desk.transport()!.closed, true);
    const replacement = await enrollment.start({ name: 'Desk' });
    finish(true);
    await cloud.settle(1);
    assert.deepEqual(desk.service.state(), replacement);
    enrollment.cancel();
  }
  assert.ok(!cloud.calls.some(c => ['enrollment:confirmHandoff', 'enrollment:redeem'].includes(c.name)));
  assert.equal((await everything(db)).devices.length, 0);
  assert.equal(fs.existsSync(vaultFile(desk.folder)), false);
});

test('a return delayed past cancellation cannot prompt or interfere with a new sign-in, even on the same computer', async t => {
  const db = backend(), cloud = new TestCloud(db), desk = machine(cloud, deskLocal());
  t.after(() => desk.service.close());
  const prompts: string[] = [];
  const enrollment = new DesktopEnrollment(desk.service, async hint => { prompts.push(hint); return true; });
  const first = await enrollment.start({ name: 'Desk' });
  assert.equal(first.status, 'enrolling');
  const page = browser(desk), ticket = await page.issue(db);
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  cloud.gate = async name => { if (name === 'enrollment:inspectHandoff') await pause; };
  desk.transport()!.close = async () => {}; // The server may finish the inspection anyway.
  const returning = page.post(ticket).then(r => r.ok, () => false);
  await until(cloud, () => cloud.calls.some(c => c.name === 'enrollment:inspectHandoff'), 'inspection');
  enrollment.cancel();
  cloud.gate = null;
  await enrollment.start({ name: 'Desk' });
  const next = browser(desk);
  await assert.rejects(enrollment.useCode({ name: 'Desk', keyId: first.keyId }), { code: 'CLOUD_STATE' });
  release();
  assert.ok(!await returning);
  await assert.rejects(fetch(page.path));
  assert.ok(!(await next.post(ticket)).ok);
  assert.deepEqual(prompts, []);
  assert.ok((await next.post(await next.issue(db, 'grace'))).ok);
  await until(cloud, () => status(desk) === 'connected', 'new account');
  assert.deepEqual(prompts, ['g•••@example.com']);
  assert.equal(connected(desk).account, prompts[0]);
});

test('invalid inspection results cannot prompt and neither confirmation nor redeem can switch the account', async t => {
  for (const corrupt of ['enrollment:inspectHandoff', 'enrollment:confirmHandoff', 'enrollment:redeem']) {
    const db = backend(), cloud = new TestCloud(db), desk = machine(cloud, deskLocal());
    t.after(() => desk.service.close());
    let prompts = 0;
    const enrollment = new DesktopEnrollment(desk.service, async () => { prompts++; return true; });
    await enrollment.start({ name: 'Desk' });
    const page = browser(desk), ticket = await page.issue(db);
    cloud.lose = (name, result) => {
      if (name === corrupt) Object.assign(result as object, name === 'enrollment:inspectHandoff'
        ? { keyId: 'AAAA-BBBB-CCCC-DDDD' } : { accountHint: 'b•••@example.com' });
      return false;
    };
    const reply = await page.post(ticket);
    if (corrupt === 'enrollment:inspectHandoff') {
      assert.ok(!reply.ok);
      assert.equal(prompts, 0);
      cloud.gate = async () => { throw { data: { code: 'INVALID', message: ticket } }; };
      assert.ok(!(await page.post(ticket)).ok);
      assert.ok(!JSON.stringify(desk.service.state()).includes(ticket));
      assert.equal(prompts, 0);
      enrollment.cancel();
    } else {
      await until(cloud, () => status(desk) === 'signedOut', 'account mismatch');
      assert.equal(prompts, 1);
      if (corrupt === 'enrollment:confirmHandoff') assert.ok(!cloud.calls.some(c => c.name === 'enrollment:redeem'));
    }
    assert.equal(fs.existsSync(vaultFile(desk.folder)), false);
    await assert.rejects(fetch(page.path));
  }
});

test('the second browser sign-in still waits for mutual machine trust and grants no reporting permission', async t => {
  const db = backend(), cloud = new TestCloud(db), desk = machine(cloud, deskLocal()), laptop = machine(cloud, deskLocal());
  t.after(async () => { await laptop.service.close(); await desk.service.close(); });
  for (const device of [desk, laptop]) {
    const enrollment = new DesktopEnrollment(device.service, async () => true);
    await enrollment.start({ name: device === desk ? 'Desk' : 'Laptop' });
    const page = browser(device);
    assert.ok((await page.post(await page.issue(db))).ok);
    if (device === desk) await until(cloud, () => status(desk) === 'connected' && connected(desk).ready, 'founder');
    else await until(cloud, () => status(laptop) === 'pending', 'new machine waiting for trust');
  }
  assert.equal(laptop.checks.length, 0);
  await admit(cloud, desk, laptop);
  assert.equal(connected(laptop).sharing.enabled, false);
});

test('when local connections are blocked the person can still start code approval without sending anything to a browser first', async t => {
  const db = backend(), cloud = new TestCloud(db), desk = machine(cloud, deskLocal());
  t.after(() => desk.service.close());
  const enrollment = new DesktopEnrollment(desk.service, async () => assert.fail());
  const blocked = t.mock.method(Server.prototype, 'listen', () => { throw new Error('private system error'); });
  const first = await enrollment.start({ name: 'Desk' });
  blocked.mock.restore();
  assert.equal(first.status, 'enrolling');
  assert.match(first.error ?? '', /local connection/);
  assert.equal(first.code, undefined);
  assert.equal(first.link, undefined);
  assert.equal(desk.urls.length, 0);
  const manual = await enrollment.useCode({ name: first.name, keyId: first.keyId });
  assert.equal(manual.status, 'enrolling');
  assert.ok(manual.code);
  assert.equal(desk.urls.length, 1);
  enrollment.cancel();
});
