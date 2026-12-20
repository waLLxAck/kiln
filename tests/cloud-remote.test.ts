import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { remotePair } from './cloud-remote-fixture';
import { call } from './cloud-fixture';
import { approve, edit } from './cloud-sync-desk';
import { confirmRemote } from '../apps/desktop/remote-dialogs';
import type { PreviewView } from '../packages/cloud/remote';
import { share } from './cloud-machines';
import { watchSocket } from '../packages/cloud/transport';

function holdCall() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  return { held, release };
}

test('the Convex adapter reports the initial socket state and transitions only, even with late notifications', () => {
  const state = (connected: boolean, mutations: number) => ({
    isWebSocketConnected: connected, hasEverConnected: true, connectionCount: 1, connectionRetries: 0,
    hasInflightRequests: mutations > 0, inflightMutations: mutations, inflightActions: 0, timeOfOldestInflightRequest: null,
  });
  let publish!: (value: ReturnType<typeof state>) => void;
  const seen: boolean[] = [];
  const stop = watchSocket({
    connectionState: () => state(true, 0),
    subscribeToConnectionState(callback) { publish = callback; return () => {}; },
  }, up => seen.push(up));
  publish(state(true, 1)); publish(state(true, 2)); publish(state(true, 0));
  publish(state(false, 0)); publish(state(false, 1));
  publish(state(true, 1)); publish(state(true, 0));
  stop(); publish(state(false, 0));
  assert.deepEqual(seen, [true, false, true]);
});

test('off by default, late native Enable and Grant cannot undo Disable, including after restart', async t => {
  const f = await remotePair(), { A, B } = f;
  t.after(f.close);
  assert.equal(B.view().enabled, false);
  assert.equal(B.gate.epoch, 0);
  await assert.rejects(B.call('shell', {}));
  await assert.rejects(B.call('setEnabled', { enabled: true, command: 'no' }));
  B.controls.confirm = async () => { await B.call('setEnabled', { enabled: false }); return true; };
  assert.equal((await B.call('setEnabled', { enabled: true })).enabled, false);
  B.controls.confirm = async () => true;
  await f.enable();
  await assert.rejects(f.grant(true), /Unsigned/);
  B.controls.confirm = async () => { await B.call('setEnabled', { enabled: false }); return true; };
  await f.grant();
  B.restart();
  await f.wait(() => B.view().status === 'ready', 'restart');
  assert.equal(B.view().enabled, false);
  assert.deepEqual(B.view().issued, []);
  assert.deepEqual(A.view().held, []);
});

test('a machine with “No access” can’t ask for a refresh it couldn’t read, also when access ends while the request waits', async t => {
  const f = await remotePair(), { A, B } = f;
  t.after(f.close);
  await share(B.m, { locations: ['agents'], skills: [], later: true });
  await f.enable(); await f.grant();
  await f.refresh(); const waiting = await f.review();
  const asked = B.prompts.length;
  B.m.service.setAccess({ deviceId: A.id(), access: 'none' });
  await f.wait(() => { const s = B.m.service.state(); return s.status === 'connected' && s.sharing.status === 'shared'; }, 'the report for the others');
  await B.call('confirm', waiting);
  await f.wait(() => A.view().batches[0].entries[0].status === 'skipped', 'an answer');
  await f.refresh();
  await f.wait(() => A.view().batches.length === 2 && A.view().batches.every(b => b.entries[0].status === 'skipped'), 'the next one to be turned down');
  assert.equal(B.prompts.slice(asked).filter(p => p.kind === 'refresh').length, 0, 'nobody is asked to show what stays hidden');
});

test('unsigned desktops can request a shared refresh only, decline, cancel, and revoke offline', async t => {
  const f = await remotePair(), { A, B } = f;
  t.after(f.close);
  await share(B.m, { locations: ['agents'], skills: [], later: true });
  await f.enable(); const grantId = await f.grant();
  assert.equal(B.gate.epoch, 0);
  await f.refresh();
  const first = await f.review();
  await B.call('confirm', first);
  await f.wait(() => A.view().batches[0].entries[0].status === 'verified', 'verified refresh');
  assert.equal(B.prompts.at(-1)?.kind, 'refresh');
  await f.refresh(); const second = await f.review();
  await B.call('decline', { op: second.op });
  await f.wait(() => A.view().batches[0].entries[0].status === 'declined', 'decline');
  await f.refresh(); const third = await f.review();
  await A.call('cancel', { op: third.op });
  await f.wait(() => !B.view().incoming.length, 'cancellation');
  await B.m.transport()!.setOnline(false);
  await B.call('revoke', { grantId });
  assert.equal(B.view().issued.length, 0);
  await B.call('setEnabled', { enabled: false });
  await B.m.transport()!.setOnline(true);
  await f.wait(() => !A.view().held.length, 'offline revocation reaches relay');
  assert.equal(B.calls.filter(m => m === 'cloudLocal.remoteApply').length, 0);
});

test('revoking a protected grant ignores repeated connection notifications during the mutation', async t => {
  const f = await remotePair(), { A, B, cloud } = f;
  t.after(f.close);
  await f.enable();
  const grantId = await f.grant(), transport = B.m.transport()!;
  await f.wait(() => !!A.view().held.length, 'sender sees grant');
  let attempts = 0;
  cloud.gate = async name => {
    // Cap the feedback loop so regressions fail instead of starving the test runner.
    if (name === 'requests:revokeGrant' && ++attempts <= 12) {
      transport.notifyConnection();
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  await B.call('revoke', { grantId });
  await f.wait(() => !A.view().held.length, 'sender sees revocation');
  assert.equal(attempts, 1);
  assert.deepEqual(B.view().issued, []);
  B.restart();
  await f.wait(() => B.view().receiver.state === 'receiving', 'receiver restarted');
  assert.deepEqual(B.view().issued, []);
  assert.equal(B.gate.epoch, 0);
});

test('a noisy result mutation and a reconnect share one submission and retry the lost answer', async t => {
  const f = await remotePair(), { A, B, cloud } = f;
  t.after(f.close);
  await share(B.m, { locations: ['agents'], skills: [], later: true });
  await f.enable(); await f.grant();
  await f.refresh(); const args = await f.review();
  const transport = B.m.transport()!;
  const count = (name: string) => transport.calls.filter(c => c.name === name).length;
  const claims = count('requests:claimed'), opens = count('requests:openLease');
  const { held, release } = holdCall();
  let attempts = 0;
  cloud.gate = async name => {
    if (name !== 'requests:complete') return;
    if (++attempts <= 12) transport.notifyConnection();
    if (attempts === 1) await held;
  };
  let lost = false;
  cloud.lose = name => name === 'requests:complete' && !lost && (lost = true);
  const confirming = B.call('confirm', args);
  try {
    await f.wait(() => attempts > 0, 'held result');
    assert.equal(attempts, 1);
    assert.equal(count('requests:claimed'), claims);
    await transport.setOnline(false);
    transport.notifyConnection();
    assert.equal(B.view().online, false);
    await transport.setOnline(true);
    await f.wait(() => B.view().receiver.state === 'receiving', 'receiver reconnected');
    transport.notifyConnection();
    assert.equal(count('requests:openLease'), opens + 1);
    assert.equal(attempts, 1, 'reconciliation joins the original submission');
  } finally { release(); await confirming; }
  await f.wait(() => attempts >= 2 && A.view().batches[0].entries[0].status === 'verified', 'signed answer retried');
  await cloud.settle();
  assert.equal(attempts, 2);
  assert.equal(count('requests:claim'), 1);
  assert.equal(B.prompts.filter(p => p.kind === 'refresh').length, 1);
  assert.equal(B.gate.epoch, 0);
});

test('reconnecting while an install revoke is pending cannot reopen the gate or send another revoke', async t => {
  const f = await remotePair(), { A, B, cloud } = f;
  t.after(f.close);
  await f.installs();
  await f.wait(() => B.view().gateOpen && !!A.view().held.length, 'active install permission');
  const grantId = B.view().issued[0].grantId, transport = B.m.transport()!;
  const { held, release } = holdCall();
  let attempts = 0;
  cloud.gate = async name => {
    if (name === 'requests:revokeGrant') { attempts++; await held; }
  };
  const revoking = B.call('revoke', { grantId });
  try {
    await f.wait(() => attempts > 0, 'pending withdrawal');
    assert.equal(B.gate.epoch, 0);
    await transport.setOnline(false);
    await transport.setOnline(true);
    await f.wait(() => B.view().receiver.state === 'receiving', 'new lease');
    transport.notifyConnection();
    await cloud.settle();
    assert.equal(attempts, 1);
    assert.equal(A.view().held.length, 1, 'the relay still lists the grant');
    assert.deepEqual(B.view().issued, []);
    assert.equal(B.gate.epoch, 0, 'the protected ledger already withdrew it');
  } finally { release(); await revoking; }
  await f.wait(() => !A.view().held.length, 'withdrawal delivered');
  assert.equal(attempts, 1);
});

test('transient result and revoke failures retry with a steady socket, even after Disable', async t => {
  const f = await remotePair(undefined, 25), { A, B, cloud } = f;
  t.after(f.close);
  await share(B.m, { locations: ['agents'], skills: [], later: true });
  await f.enable(); const grantId = await f.grant();
  await f.refresh(); const args = await f.review();
  let submissions = 0, withdrawals = 0;
  cloud.gate = async name => {
    if (name === 'requests:complete' && ++submissions <= 2) throw new Error('lost before commit');
    if (name === 'requests:revokeGrant' && ++withdrawals <= 2) throw new Error('lost before commit');
  };
  await B.call('confirm', args);
  await f.wait(() => A.view().batches[0].entries[0].status === 'verified', 'automatic answer retry');
  assert.equal(submissions, 3);
  await Promise.all([B.call('revoke', { grantId }), B.call('revoke', { grantId })]);
  assert.equal(withdrawals, 1, 'concurrent revokes share the same attempt');
  assert.deepEqual(B.view().issued, []);
  await B.call('setEnabled', { enabled: false });
  await f.wait(() => !A.view().held.length, 'automatic revoke retry');
  assert.equal(withdrawals, 3);
  assert.equal(B.view().enabled, false);
  assert.deepEqual(B.view().issued, []);
  assert.equal(B.gate.epoch, 0);
});

test('reconnects during recovery queue one follow-up and late callbacks after sign-out do nothing', async t => {
  const f = await remotePair(), { B, cloud } = f;
  t.after(f.close);
  await f.enable(); await f.grant();
  const transport = B.m.transport()!, late = transport.connectionNotice();
  const { held, release } = holdCall();
  let reads = 0, grants = 0;
  cloud.gate = async name => {
    if (name === 'requests:claimed' && ++reads === 1) await held;
    if (name === 'requests:grants') grants++;
  };
  const reconnect = async () => {
    await transport.setOnline(false);
    transport.notifyConnection();
    await transport.setOnline(true);
    transport.notifyConnection();
    await f.wait(() => B.view().receiver.state === 'receiving', 'fresh lease');
  };
  try {
    await reconnect();
    await reconnect();
    await reconnect();
    assert.deepEqual({ reads, grants }, { reads: 1, grants: 1 });
  } finally { release(); }
  await f.wait(() => reads >= 2, 'one follow-up');
  await cloud.settle();
  assert.deepEqual({ reads, grants }, { reads: 2, grants: 2 });
  await B.m.service.signOut();
  const before = transport.calls.length;
  late();
  await cloud.settle();
  assert.equal(transport.calls.length, before);
  assert.equal(B.view().status, 'off');
  assert.equal(B.gate.epoch, 0);
});

test('published bundle, local approval and wanted personal location, native consent, one write and a signed result after a lost worker reply', async t => {
  const f = await remotePair(), { A, B } = f;
  t.after(f.close);
  const item = await f.installs();
  await f.sendInstall();
  const args = await f.review();
  const card = B.view().incoming[0];
  assert.equal(card.install?.revision, item.revision);
  assert.ok(card.install?.files.some(file => file.script && file.after?.includes('echo check')));
  const dest = path.join(B.home, '.agents', 'skills', 'careful-review', 'SKILL.md');
  assert.equal(fs.existsSync(dest), false);
  await assert.rejects(B.call('confirm', { ...args, intent: '0'.repeat(64) }), /changed/);
  B.controls.after = async method => { if (method === 'cloudLocal.remoteApply') throw new Error('reply lost'); };
  await B.call('confirm', args);
  assert.equal(B.prompts.at(-1)?.kind, 'install');
  assert.match(fs.readFileSync(dest, 'utf8'), /Check every line/);
  await f.wait(() => A.view().batches[0].entries[0].status === 'verified', 'receipt verified');
  await assert.rejects(B.call('confirm', args));
  assert.equal(B.calls.filter(m => m === 'cloudLocal.remoteApply').length, 1);
  assert.equal(B.calls.filter(m => m === 'cloudLocal.remoteStatus').length, 1);
});

test('foreground confirmation belongs to the restored main window, defaults to Cancel and fails closed when hidden', async () => {
  const prompt = { kind: 'refresh' as const, title: 'Refresh', message: 'Refresh?', detail: 'One request', button: 'Refresh' };
  const events: string[] = [];
  let minimized = true, visible = false;
  const window = {
    isDestroyed: () => false, isMinimized: () => minimized, isVisible: () => visible,
    restore() { events.push('restore'); minimized = false; }, show() { events.push('show'); visible = true; }, focus() { events.push('focus'); },
  } as Parameters<typeof confirmRemote>[1];
  const dialog: Parameters<typeof confirmRemote>[0] = {
    async showMessageBox(owner, options) {
      events.push('dialog'); assert.equal(owner, window);
      assert.equal(options.cancelId, 0); assert.equal(options.defaultId, 0);
      assert.deepEqual(options.buttons, ['Cancel', 'Refresh']);
      visible = false;
      return { response: 1, checkboxChecked: false };
    },
  };
  assert.equal(await confirmRemote(dialog, undefined, prompt), false);
  assert.equal(await confirmRemote(dialog, window, prompt), false);
  assert.deepEqual(events, ['restore', 'show', 'focus', 'dialog']);
});

test('a grant committed after Disable is refused locally and withdrawn from the relay', async t => {
  const f = await remotePair(), { A, B } = f;
  t.after(f.close); await f.enable();
  let disabled = false;
  f.cloud.gate = async name => {
    if (name !== 'requests:issueGrant' || disabled) return;
    disabled = true;
    await B.call('setEnabled', { enabled: false });
  };
  await assert.rejects(f.grant());
  await f.wait(() => f.cloud.calls.some(c => c.name === 'requests:revokeGrant') && !A.view().held.length, 'late grant withdrawn');
  assert.equal(disabled, true);
  assert.deepEqual(B.view().issued, []);
  B.restart(); await f.wait(() => B.view().status === 'ready', 'restart');
  assert.equal(B.view().enabled, false);
  assert.deepEqual(B.view().issued, []);
});

test('a grant committed after the replacement client finished startup is still withdrawn', async t => {
  const f = await remotePair(undefined, 25), { A, B, cloud } = f;
  t.after(f.close);
  await f.enable();
  cloud.gate = async name => {
    if (name !== 'requests:issueGrant') return;
    B.restart();
    await f.wait(() => B.view().receiver.state === 'receiving', 'replacement client');
    await cloud.settle();
    assert.deepEqual(B.view().issued, []);
  };
  await assert.rejects(f.grant(), /account changed/);
  await f.wait(() => cloud.calls.some(c => c.name === 'requests:revokeGrant') && !A.view().held.length, 'withdraw late grant');
  assert.deepEqual(B.view().issued, []);
  assert.equal(B.gate.epoch, 0);
});

for (const event of ['disable', 'revoke', 'suspend', 'library', 'sign out', 'sharing changed']) {
  test(`a late native refresh confirmation after ${event} cannot upload an inventory`, async t => {
    const f = await remotePair(), { B } = f;
    t.after(f.close);
    await share(B.m, { locations: ['agents'], skills: [], later: true });
    await f.enable(); const grantId = await f.grant();
    await f.refresh(); const args = await f.review();
    const count = () => f.cloud.calls.filter(c => c.name === 'inventories:begin').length;
    let before = count();
    B.controls.confirm = async () => {
      if (event === 'disable') await B.call('setEnabled', { enabled: false });
      if (event === 'revoke') await B.call('revoke', { grantId });
      if (event === 'suspend') B.remote.suspend();
      if (event === 'library') { B.remote.libraryChanging(); B.remote.libraryChanged(); }
      if (event === 'sign out') await B.m.service.signOut();
      if (event === 'sharing changed') {
        await B.m.service.share({ enabled: false, locations: [] });
        await share(B.m, { locations: ['agents'], skills: [], later: true });
      }
      before = count();
      return true;
    };
    await B.call('confirm', args);
    assert.equal(count(), before);
    assert.equal(f.cloud.calls.filter(c => c.name === 'requests:claim').length, 0);
    if (event === 'sign out') assert.deepEqual(fs.readdirSync(B.folder).filter(file => file.startsWith('remote-')), []);
    assert.equal(B.gate.epoch, 0);
  });
}

test('revocation during an inventory upload stops publication and never changes the sharing choice', async t => {
  const f = await remotePair(), { B } = f;
  t.after(f.close);
  await share(B.m, { locations: ['agents'], skills: [], later: true });
  await f.enable(); const grantId = await f.grant();
  await f.refresh(); const args = await f.review();
  const completed = () => f.cloud.calls.filter(c => c.name === 'inventories:complete').length;
  const before = completed();
  let revoked = false;
  f.cloud.gate = async name => {
    if (name === 'inventories:put' && !revoked) { revoked = true; await B.call('revoke', { grantId }); }
  };
  await B.call('confirm', args);
  assert.ok(revoked);
  assert.equal(completed(), before);
  const state = B.m.service.state();
  assert.ok(state.status === 'connected' && state.sharing.enabled && state.sharing.later);
});

test('corrupted release parts fail verification before proposal or confirmation and cannot be retried as failures', async t => {
  const f = await remotePair(), { A, B } = f;
  t.after(f.close); await f.installs(); B.controls.corrupt = true;
  await f.sendInstall();
  await f.wait(() => A.view().batches[0].done, 'skip');
  const [batch] = A.view().batches, [entry] = batch.entries;
  assert.equal(entry.status, 'skipped');
  assert.equal(entry.reason, 'unverified');
  assert.equal(entry.retryable, false);
  assert.equal(B.calls.includes('cloudLocal.remotePropose'), false);
  assert.equal(B.prompts.some(p => p.kind === 'install'), false);
  await assert.rejects(A.call('preview', { deviceId: B.id(), retryBatch: batch.id }), /no failed installs/);
});

for (const event of ['disable', 'server revocation', 'operator pause', 'worker crash', 'offline', 'new choice']) {
  test(`a queued install loses its worker ticket on ${event}`, async t => {
    const f = await remotePair(), { A, B } = f;
    t.after(f.close); await f.installs();
    const grantId = B.view().issued[0].grantId;
    await f.sendInstall(); const args = await f.review();
    let attempted = false;
    B.controls.before = async method => {
      if (method !== 'cloudLocal.remoteApply') return;
      attempted = true;
      if (event === 'disable') await B.call('setEnabled', { enabled: false });
      if (event === 'server revocation') await B.m.transport()!.mutation('requests:revokeGrant', { grantId });
      if (event === 'operator pause') await call.mutation(f.t, 'operations:pause', { switch: 'commands' });
      if (event === 'worker crash') B.remote.workerStopped();
      if (event === 'offline') await B.m.transport()!.setOnline(false);
      if (event === 'new choice') B.remote.choicesChanging();
      await f.wait(() => !B.gate.epoch, 'closed gate');
    };
    await B.call('confirm', args);
    assert.ok(attempted);
    assert.equal(B.gate.epoch, 0);
    assert.equal(fs.existsSync(path.join(B.home, '.agents', 'skills', 'careful-review')), false);
    assert.notEqual(A.view().batches[0].entries[0].status, 'verified');
  });
}

test('restart after the write and before acknowledgment reconciles a single receipt, even with requests now off', async t => {
  const f = await remotePair(), { A, B } = f;
  t.after(f.close); const item = await f.installs();
  await f.sendInstall(); const args = await f.review();
  B.controls.after = async method => {
    if (method !== 'cloudLocal.remoteApply') return;
    await B.call('setEnabled', { enabled: false });
    B.restart(); throw new Error('stopped after writing');
  };
  await B.call('confirm', args);
  await f.wait(() => A.view().batches[0].entries[0].status === 'verified', 'reconciled');
  const proof = A.view().batches[0].entries[0].result;
  assert.equal(proof?.revision, item.revision);
  assert.match(proof?.receiptDigest ?? '', /^[0-9a-f]{64}$/);
  assert.equal(B.view().enabled, false);
  assert.equal(B.view().recent[0].outcome, 'installed');
  assert.equal(B.calls.filter(c => c === 'cloudLocal.remoteApply').length, 1);
  assert.equal(B.calls.filter(c => c === 'cloudLocal.remoteStatus').length, 1);
  A.restart();
  await f.wait(() => A.view().batches[0]?.entries[0].status === 'verified', 'verified sender history after restart');
  assert.deepEqual(A.view().batches[0].entries[0].result, proof);
});

test('a sender preview is single use and cannot silently follow a replacement permission', async t => {
  const f = await remotePair(), { A, B } = f;
  t.after(f.close); await f.installs();
  const preview = await A.call<PreviewView>('preview', { deviceId: B.id() });
  const keys = preview.rows.flatMap(row => row.cells.filter(c => c.status === 'eligible').map(c => c.key));
  assert.equal(keys.length, 1);
  await f.grant(true);
  const args = { token: preview.token, keys, confirm: true };
  await assert.rejects(A.call('send', args), /permission|preview/i);
  await assert.rejects(A.call('send', args), /preview/i);
  assert.equal(B.view().incoming.length, 0);
});

test('a changed published skill waits for local approval and shows the prior bytes and deleted scripts before replacing', async t => {
  const f = await remotePair(), { A, B } = f;
  t.after(f.close); const item = await f.installs();
  await f.sendInstall(); await B.call('confirm', await f.review());
  await f.wait(() => !!A.m.service.machineInventory(B.id())?.inventory.skills.some(s => s.item === item.id && s.copies.length), 'installed inventory');
  const dest = path.join(B.home, '.agents', 'skills', 'careful-review', 'SKILL.md');
  const first = fs.readFileSync(dest, 'utf8');
  const next = edit(A.wb, item.id, value => {
    value.content = value.content.replace('Check every line.', 'Review the final diff.');
    delete value.files['scripts/check.sh'];
  });
  approve(A.wb, item.id); await A.sync.refresh();
  const preview = await A.sync.call('cloudSync.publishPreview', { itemId: item.id }) as { token: string };
  await A.sync.call('cloudSync.publish', { token: preview.token, confirm: true });
  await B.sync.refresh();
  await f.sendInstall();
  await f.wait(() => B.view().incoming[0]?.phase === 'review', 'local review required');
  const op = B.view().incoming[0].op;
  await assert.rejects(B.call('confirm', { op, intent: null }), /ready/);
  assert.equal(fs.readFileSync(dest, 'utf8'), first);
  const incoming = await B.sync.call('cloudSync.incomingPreview', { itemId: item.id }) as { token: string };
  await B.sync.call('cloudSync.approve', { token: incoming.token, note: 'I reviewed this change.', waivedChecks: 'Manual review.', confirm: true });
  await B.call('continue', { op });
  const args = await f.review(), view = B.view().incoming[0].install!;
  assert.equal(view.operation, 'replace');
  assert.equal(view.replaces, item.revision);
  assert.equal(view.revision, next.revision);
  assert.ok(view.files.some(v => v.change === 'removed' && v.script && v.before?.includes('echo check')));
  assert.equal(fs.readFileSync(dest, 'utf8'), first);
  await B.call('confirm', args);
  await f.wait(() => A.view().batches[0].entries[0].status === 'verified', 'verified replacement');
  assert.match(fs.readFileSync(dest, 'utf8'), /Review the final diff/);
  assert.equal(fs.existsSync(path.join(path.dirname(dest), 'scripts', 'check.sh')), false);
});

test('independent entries complete separately and a retry token covers only the verified failure', async t => {
  const f = await remotePair(), { A, B } = f;
  t.after(f.close);
  await f.publish('second-skill'); await f.installs();
  await f.wait(() => A.m.service.machineInventory(B.id())?.inventory.requests?.wanted.length === 2, 'both shared');
  await f.sendInstall();
  await f.wait(() => B.view().incoming.filter(r => r.phase === 'ready').length === 2, 'both ready');
  const [fail, succeed] = B.view().incoming;
  B.controls.before = async method => {
    if (method === 'cloudLocal.remoteApply') { B.controls.before = async () => {}; throw new Error('worker stopped'); }
  };
  await B.call('confirm', { op: fail.op, intent: fail.install!.intent });
  await B.call('confirm', { op: succeed.op, intent: succeed.install!.intent });
  await f.wait(() => A.view().batches[0]?.done, 'independent results');
  const batch = A.view().batches[0];
  const failed = batch.entries.find(e => e.op === fail.op)!, good = batch.entries.find(e => e.op === succeed.op)!;
  assert.equal(failed.status, 'failed');
  assert.equal(good.status, 'verified');
  const retry = await A.call<PreviewView>('preview', { deviceId: B.id(), retryBatch: batch.id });
  assert.deepEqual(retry.rows.flatMap(r => r.cells.map(c => c.key)), [failed.key]);
  const again = await A.call('send', { token: retry.token, keys: [failed.key, good.key], confirm: true });
  assert.equal(again.batches[0].entries.find(e => e.key === good.key)?.reason, 'not-previewed');
  const reviewed = await f.review();
  assert.notEqual(reviewed.op, fail.op);
  assert.equal(B.view().incoming.length, 1);
  assert.equal(B.view().incoming[0].install?.itemId, fail.install?.itemId);
});
