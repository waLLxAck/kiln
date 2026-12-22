/** Two real library workers and mutually admitted account devices on the local Convex test transport. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { GuidedTransfer } from '../packages/cloud/guided-transfer';
import type { TransferRequest, TransferTicket } from '../packages/cloud/guided-contract';
import { RELEASE_LIMITS } from '../packages/protocol/releases';
import { writeJson } from '../packages/storage/files';
import { backend } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { agentsCopy, approve, desk, edit, publish, skill, type Desk } from './cloud-sync-desk';

const allow = () => {};
const file = (d: Desk, name: string) => path.join(agentsCopy(d.home, name), 'SKILL.md');
const transfer = (d: Desk) => new GuidedTransfer({
  sync: d.sync, cloud: d.m.service, folder: d.m.folder, library: () => d.wb.canonical,
  rpc: async (method, input) => d.router.call(method, input), entitlement: () => 'active',
});
async function pair(t: TestContext, names = ['review-notes']) {
  const db = backend(), cloud = new TestCloud(db);
  const ids: string[] = [];
  const a = await desk(wb => {
    for (const name of names) {
      const item = wb.create({ title: name, kind: 'skill', content: skill(name, 'Compare the notes.') });
      approve(wb, item.id);
      ids.push(item.id);
    }
  }, db, cloud);
  t.after(() => a.close());
  const b = await desk(() => {}, db, cloud, a.m);
  t.after(() => b.close());
  await a.sync.refresh();
  const send = transfer(a), receive = transfer(b);
  const request = (d: Desk, action: TransferRequest['action'], id = ids[0], automatic = false): TransferRequest => ({
    itemId: id, action, automatic, targetIds: [d.view().targets[0].targetId],
    revision: action === 'receive' ? d.row(id).cloud.current!.revision! : d.wb.getItem(id).revision,
  });
  const join = async () => {
    await b.sync.refresh();
    assert.equal(b.view().library.adoptable.length, 1);
    await b.sync.adopt(b.view().library.adoptable[0].library);
    assert.equal(a.sync.libraryId(), b.sync.libraryId());
  };
  return { a, b, send, receive, request, join, ids, id: ids[0], cloud };
}
async function apply(transfers: GuidedTransfer, ticket: TransferTicket) {
  assert.equal(ticket.step.problem, '');
  const result = await transfers.apply(ticket, allow);
  assert.equal(result.ok, true, result.detail);
}

test('one review creates the first library, publishes while the laptop sleeps and imports only exact signed versions with no GitHub work', async t => {
  const { a, b, send, receive, request, join, ids, cloud } = await pair(t, ['first-skill', 'second-skill']);
  await b.m.transport()!.setOnline(false);
  const tickets = await Promise.all(ids.map(id => send.preview(request(a, 'publish', id), allow)));
  assert.equal(a.sync.libraryId(), null);
  assert.deepEqual(a.router.call('cloudLocal.identity'), { library: null, origin: null });
  const library = await a.sync.ensureLibrary(allow);
  assert.match(library, /^[a-f0-9]{64}$/);
  for (const ticket of tickets) await apply(send, ticket);
  assert.equal((await send.apply(tickets[0], allow)).ok, false);
  assert.equal(cloud.calls.filter(c => c.name === 'releases:publish').length, 2);
  assert.equal(b.wb.listItems().length, 0);
  await b.m.transport()!.setOnline(true);
  await join();
  b.wb.enroll({ name: 'Claude', provider: 'claude', profile: 'Local', root: b.home, scope: 'personal' });
  await b.sync.refresh();
  const existing = file(b, 'second-skill');
  fs.mkdirSync(path.dirname(existing), { recursive: true });
  fs.writeFileSync(existing, a.wb.getRevision(ids[1]).content);
  const firstStat = fs.statSync(existing);
  const gitReport = t.mock.method(b.router.fleet, 'changed');
  const incoming = await Promise.all(ids.map(id => {
    const choice = request(b, 'receive', id, true);
    choice.targetIds = [b.view().targets.find(x => x.location === 'agents')!.targetId];
    return receive.preview(choice, allow);
  }));
  assert.equal(b.wb.listItems().length, 0);
  for (const ticket of incoming) await apply(receive, ticket);
  assert.equal(fs.statSync(existing).ino, firstStat.ino);
  assert.equal(fs.statSync(existing).mtimeMs, firstStat.mtimeMs);
  assert.equal(b.row(ids[1]).copies[0].receiptId, null);
  assert.equal(b.row(ids[1]).copies[0].matchesCurrent, true);
  for (const id of ids) {
    const row = b.row(id), approval = b.wb.approvals().find(approval => approval.itemId === id)!;
    assert.equal(approval.revision, a.wb.getItem(id).revision);
    assert.match(approval.note, new RegExp(row.cloud.current!.releaseId));
    assert.equal(row.local!.approvedReceived, true);
    assert.equal(row.local!.heldFromGitHub, true);
    assert.equal(fs.existsSync(path.join(b.home, '.claude', 'skills', row.name)), false);
    assert.equal(fs.readFileSync(file(b, row.name), 'utf8'), a.wb.getRevision(id).content);
  }
  assert.deepEqual(b.router.call('publish.jobs'), []);
  assert.equal(gitReport.mock.callCount(), 0);
  assert.equal(cloud.calls.some(c => c.name.startsWith('requests:') && c.kind === 'mutation'), false);
  const held = await receive.preview(request(b, 'remove', ids[1]), allow);
  await apply(receive, held);
  assert.equal(fs.statSync(existing).ino, firstStat.ino);
});

test('a large batch hitting the upload limit explains how to retry only the remaining skills', async t => {
  const { a, ids, send, request, cloud } = await pair(t, ['sent', 'remaining']);
  const [first, second] = await Promise.all(ids.map(id => send.preview(request(a, 'publish', id), allow)));
  await apply(send, first);
  const counter = await cloud.t.run(async ctx => {
    const row = (await ctx.db.query('rateLimits').collect()).find(r => r.key.startsWith('release.begin:'))!;
    await ctx.db.patch(row._id, { count: RELEASE_LIMITS.beginsPerMinute });
    return row._id;
  });
  const limited = await send.apply(second, allow);
  assert.equal(limited.ok, false);
  assert.match(limited.detail, /wait a minute.+remaining skills/i);
  assert.equal(a.view().queue.length, 0);
  assert.equal(cloud.calls.filter(c => c.name === 'releases:publish').length, 1);
  await cloud.t.run(ctx => ctx.db.patch(counter, { windowStart: Date.now() - 61_000 }));
  await apply(send, await send.preview(request(a, 'publish', ids[1]), allow));
  assert.equal(cloud.calls.filter(c => c.name === 'releases:publish').length, 2);
});

test('an approved update carries across machines, rolls back to the previous receipt and removes only the exact installed version', async t => {
  const { a, b, id, send, receive, request, join } = await pair(t);
  await apply(send, await send.preview(request(a, 'publish'), allow));
  await join();
  await apply(receive, await receive.preview(request(b, 'receive'), allow));
  const first = a.wb.getRevision(id), release = a.row(id).cloud.current!.releaseId;
  assert.equal(a.row(id).cloud.current!.prior, null);
  edit(a.wb, id, v => { v.content += 'Check discrepancies.\n'; });
  approve(a.wb, id);
  await a.sync.refresh();
  await apply(send, await send.preview(request(a, 'publish'), allow));
  await b.sync.refresh();
  assert.equal(b.row(id).cloud.current!.prior, release);
  await apply(receive, await receive.preview(request(b, 'receive', id, true), allow));
  assert.equal((await b.sync.verifiedBundle(id, release)).authoring.content, first.content);
  assert.equal(fs.readFileSync(file(b, 'review-notes'), 'utf8'), a.wb.getRevision(id).content);
  const undo = await b.sync.rollback(b.row(id).copies[0].receiptId!) as { state: string };
  assert.equal(undo.state, 'verified');
  assert.equal(fs.readFileSync(file(b, 'review-notes'), 'utf8'), first.content);
  const remove = await receive.preview(request(b, 'remove'), allow);
  assert.match(remove.step.problem, /customized/);
  await apply(send, await send.preview(request(a, 'remove'), allow));
  assert.equal(fs.existsSync(agentsCopy(a.home, 'review-notes')), false);
  assert.equal(a.wb.getRevision(id, first.hash).content, first.content);
  assert.equal(a.row(id).cloud.state, 'current');
  assert.equal(a.row(id).local?.approved, a.wb.getItem(id).revision);
});

test('a competing signed branch is never treated as an update to a discarded sibling in history', async t => {
  const { a, b, id, send, receive, request, join } = await pair(t);
  await apply(send, await send.preview(request(a, 'publish'), allow));
  await join();
  await apply(receive, await receive.preview(request(b, 'receive'), allow));
  for (const [machine, change] of [[a, 'One branch.'], [b, 'Another branch.']] as const) {
    edit(machine.wb, id, v => { v.content += change + '\n'; });
    approve(machine.wb, id);
    await machine.sync.refresh();
  }
  const late = await b.sync.publishPreview(id);
  await apply(send, await send.preview(request(a, 'publish'), allow));
  const branch = a.wb.getRevision(id);
  const candidate = await b.call<{ state: string }>('cloudSync.publish', { token: late.token, confirm: true });
  assert.equal(candidate.state, 'candidate');
  const choices = await b.sync.choosePreview(id);
  await b.call('cloudSync.choose', { token: choices.token, choose: choices.options.find(o => !o.tip)!.releaseId, confirm: true });
  await a.sync.refresh();
  const history = await a.sync.history(id);
  assert.ok(history.history.some(r => r.revision === branch.hash));
  const review = await send.preview(request(a, 'receive', id, true), allow);
  assert.match(review.step.problem, /Compare/);
  assert.equal((await send.apply(review, allow)).ok, false);
  assert.equal(fs.readFileSync(file(a, 'review-notes'), 'utf8'), branch.content);

  // Accept the chosen branch without installing it. The discarded install is signed and
  // approved here, but it was never a predecessor of the chosen release.
  await apply(send, await send.preview({ ...request(a, 'receive'), returnCore: true, targetIds: [] }, allow));
  const removal = await send.preview(request(a, 'remove'), allow);
  assert.match(removal.step.problem, /customized/);
  assert.equal((await send.apply(removal, allow)).ok, false);
  assert.equal(fs.readFileSync(file(a, 'review-notes'), 'utf8'), branch.content);
});

test('removing an earlier install rechecks both approvals, the target and the receipt after the last snapshot', async t => {
  const { a, id, send, request } = await pair(t);
  const first = a.wb.getRevision(id), original = a.wb.approvals()[0], second = approve(a.wb, id);
  await apply(send, await send.preview(request(a, 'publish'), allow));
  const receipt = path.join(a.wb.local, 'receipts', a.row(id).copies[0].receiptId! + '.json');
  const stored = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  edit(a.wb, id, v => { v.content += 'Second edition.\n'; });
  approve(a.wb, id);
  await a.sync.refresh();
  await apply(send, await send.preview({ ...request(a, 'publish'), targetIds: [] }, allow));

  const approvals = path.join(a.wb.canonical, 'approvals');
  const rpc = a.router.call.bind(a.router);
  const stale = async (change: () => void) => {
    const ticket = await send.preview(request(a, 'remove'), allow);
    assert.equal(ticket.step.problem, '');
    const interfere = t.mock.fn(change);
    const hook = t.mock.method(a.router, 'call', (method: string, input: unknown) => {
      if (method === 'cloudLocal.guidedRemove') interfere();
      return rpc(method, input);
    });
    const result = await send.apply(ticket, allow);
    hook.mock.restore();
    assert.equal(interfere.mock.callCount(), 1);
    assert.equal(result.ok, false);
    assert.equal(fs.readFileSync(file(a, 'review-notes'), 'utf8'), first.content);
  };
  await stale(() => writeJson(receipt, { ...stored, createdAt: new Date().toISOString() }));
  writeJson(receipt, stored);
  const target = a.wb.targets()[0], mapping = path.join(a.wb.local, 'targets', target.id + '.json');
  await stale(() => fs.writeFileSync(mapping, JSON.stringify({ ...target, root: a.root })));
  writeJson(mapping, target);
  await stale(() => { approve(a.wb, id); });
  await stale(() => writeJson(path.join(approvals, second.id + '.json'), { ...second, revokedAt: new Date().toISOString() }));
  assert.ok(a.wb.approvals().some(approval => approval.id === original.id));
  // Simulate an established library. An in-place revocation need not change the folder timestamp.
  fs.utimesSync(approvals, 1, 1);
  await stale(() => fs.writeFileSync(path.join(approvals, original.id + '.json'), JSON.stringify({ ...original, revokedAt: new Date().toISOString() })));
  assert.ok((await send.preview(request(a, 'remove'), allow)).step.problem);
});

test('a signed rename and rename back cannot authorize removing an earlier installation', async t => {
  const { a, id, send, request } = await pair(t);
  await apply(send, await send.preview(request(a, 'publish'), allow));
  const first = a.wb.getRevision(id);
  for (const name of ['renamed', 'review-notes']) {
    edit(a.wb, id, v => { v.content = skill(name, 'Second edition.'); });
    approve(a.wb, id);
    await publish(a, id);
  }
  await a.sync.refresh();
  const removal = await send.preview(request(a, 'remove'), allow);
  assert.match(removal.step.problem, /customized/);
  assert.equal(fs.readFileSync(file(a, 'review-notes'), 'utf8'), first.content);
});

test('mixed current and earlier installs stop on a late edit and report only completed removals', async t => {
  const { a, id, send, request } = await pair(t);
  a.wb.enroll({ name: 'Claude', provider: 'claude', profile: 'Local', root: a.home, scope: 'personal' });
  await a.sync.refresh();
  const agents = a.view().targets.find(x => x.location === 'agents')!.targetId;
  const claude = a.view().targets.find(x => x.location === 'claude')!.targetId;
  const targetIds = [claude, agents];
  await apply(send, await send.preview({ ...request(a, 'publish'), targetIds }, allow));
  const first = a.wb.getRevision(id);
  edit(a.wb, id, v => { v.content += 'Second edition.\n'; });
  approve(a.wb, id);
  await a.sync.refresh();
  await apply(send, await send.preview({ ...request(a, 'publish'), targetIds: [claude] }, allow));
  const ticket = await send.preview({ ...request(a, 'remove'), targetIds }, allow);
  assert.equal(ticket.step.problem, '');
  assert.match(ticket.step.detail, /1 copy is still on an earlier/);
  const rpc = a.router.call.bind(a.router), destination = file(a, 'review-notes');
  t.mock.method(a.router, 'call', (method: string, input: unknown) => {
    const result = rpc(method, input);
    if (method === 'cloudLocal.guidedRemove') fs.appendFileSync(destination, 'Late edit.\n');
    return result;
  });
  const result = await send.apply(ticket, allow);
  assert.equal(result.ok, false);
  assert.match(result.detail, /^1 folder.*changed before sync stopped/);
  assert.ok(!fs.existsSync(path.join(a.home, '.claude', 'skills', 'review-notes')));
  assert.equal(fs.readFileSync(destination, 'utf8'), first.content + 'Late edit.\n');
  assert.equal(a.wb.getRevision(id, first.hash).content, first.content);
});

test('manual and external removal invalidate an automatic update, including removal between approval and planning', async t => {
  const { a, b, ids, receive, request, join } = await pair(t, ['manual', 'external', 'between']);
  for (const id of ids) await publish(a, id);
  await join();
  for (const id of ids) {
    await apply(receive, await receive.preview(request(b, 'receive', id), allow));
    edit(a.wb, id, value => { value.content += 'Check for repeats.\n'; });
    approve(a.wb, id);
    await publish(a, id);
  }
  await b.sync.refresh();
  for (const [i, id] of ids.entries()) {
    const row = b.row(id), destination = agentsCopy(b.home, row.name);
    const ticket = await receive.preview(request(b, 'receive', id, true), allow);
    assert.equal(ticket.step.problem, '');
    const rpc = b.router.call.bind(b.router);
    const receiptId = row.copies[0].receiptId!;
    const { expected } = rpc('cloudLocal.verify', { receiptId }) as { expected: string };
    const uninstall = () => rpc('deploy.uninstall', { receiptId, expectState: expected, confirm: true });
    if (!i) uninstall();
    else if (i === 1) fs.rmSync(destination, { recursive: true });
    else t.mock.method(b.router, 'call', (method: string, args: unknown) => {
      const answer = rpc(method, args);
      if (method === 'cloudLocal.approve') uninstall();
      return answer;
    });
    const outcome = await receive.apply(ticket, allow);
    assert.equal(outcome.ok, false);
    assert.equal(fs.existsSync(destination), false);
    assert.equal(b.wb.getItem(id).revision, i === 2 ? a.wb.getItem(id).revision : row.local!.approved);
    await b.sync.refresh();
    assert.ok((await receive.preview(request(b, 'receive', id, true), allow)).step.problem);
  }
});

test('staged bytes, destination state, withdrawal and local drafts are checked again before import', async t => {
  const { a, b, ids, receive, request, join } = await pair(t, ['tampered', 'occupied', 'withdrawn', 'draft']);
  for (const id of ids) await publish(a, id);
  await join();
  const [tampered, occupied, withdrawn, draft] = ids;
  const preview = (id: string) => receive.preview(request(b, 'receive', id, true), allow);
  const staged = await preview(tampered);
  const cache = path.join(b.wb.local, 'cloud', 'incoming');
  const changed = path.join(cache, fs.readdirSync(cache)[0]);
  const record = JSON.parse(fs.readFileSync(changed, 'utf8'));
  record.bundle.authoring.content += 'Unverified edit.';
  fs.writeFileSync(changed, JSON.stringify(record));
  assert.equal((await receive.apply(staged, allow)).ok, false);
  assert.equal(b.wb.listItems().length, 0);

  const other = await preview(occupied);
  fs.mkdirSync(agentsCopy(b.home, 'occupied'), { recursive: true });
  fs.writeFileSync(file(b, 'occupied'), 'Owner edits');
  assert.equal((await receive.apply(other, allow)).ok, false);
  assert.equal(fs.readFileSync(file(b, 'occupied'), 'utf8'), 'Owner edits');
  assert.equal(b.wb.listItems().length, 0);

  const old = await preview(withdrawn);
  await a.sync.withdraw((await a.sync.withdrawPreview(withdrawn)).token);
  assert.equal((await receive.apply(old, allow)).ok, false);
  assert.equal(b.wb.listItems().length, 0);

  await apply(receive, await preview(draft));
  edit(a.wb, draft, v => { v.content += 'Update.\n'; });
  approve(a.wb, draft);
  await publish(a, draft);
  await b.sync.refresh();
  const update = await preview(draft);
  const local = edit(b.wb, draft, v => { v.content += 'Private unapproved work.\n'; });
  assert.equal((await receive.apply(update, allow)).ok, false);
  assert.equal(b.wb.getItem(draft).revision, local.revision);
  assert.match(b.wb.getRevision(draft).content, /Private unapproved work/);
  await b.sync.refresh();
  assert.match((await preview(draft)).step.problem, /draft/);
});

test('scripts, native code, secrets, changed invocation and name collisions wait for individual review on both sides', async t => {
  const { a, b, ids, send, receive, request, join } = await pair(t, ['script', 'binary', 'secret', 'flags', 'collision', 'permission']);
  const [script, binary, secret, flags, collision, permission] = ids;
  edit(a.wb, script, v => { v.files['scripts/check.sh'] = Buffer.from('#!/bin/sh\ntrue').toString('base64'); });
  edit(a.wb, binary, v => { v.files['assets/sample'] = Buffer.from([0x7f, 0x45, 0x4c, 0x46]).toString('base64'); });
  edit(a.wb, secret, v => { v.content += 'Remember /Users/alice/Documents/notes.txt\n'; });
  edit(a.wb, permission, v => { v.content = v.content.replace('name:', 'allowed-tools: Bash\nname:'); });
  for (const id of [script, binary, secret, permission]) approve(a.wb, id);
  await a.sync.refresh();
  for (const id of [script, binary, secret, permission]) {
    const blocked = await send.preview(request(a, 'publish', id), allow);
    assert.match(blocked.step.problem, /script|executable|secret|path|permissions/i);
    assert.equal((await send.apply(blocked, allow)).ok, false);
  }
  for (const id of [script, binary, permission, flags, collision]) await publish(a, id);
  // Approved here, so it holds the folder name (a draft never approved holds none, see cloud-guided.test.ts).
  const own = b.wb.create({ title: 'Mine', kind: 'skill', content: skill('collision', 'My private copy.') });
  approve(b.wb, own.id);
  await join();
  for (const id of [script, binary, collision, permission]) {
    const blocked = await receive.preview(request(b, 'receive', id, true), allow);
    assert.match(blocked.step.problem, /script|executable|folder name|permissions/i);
    assert.equal(blocked.step.holder, id === collision ? own.id : undefined);
    assert.equal((await receive.apply(blocked, allow)).ok, false);
  }
  assert.deepEqual(b.wb.listItems().map(i => i.id), [own.id]);
  await apply(receive, await receive.preview(request(b, 'receive', flags), allow));
  edit(a.wb, flags, v => { v.content = v.content.replace('name:', 'disable-model-invocation: true\nname:'); });
  approve(a.wb, flags);
  await a.sync.refresh();
  assert.match((await send.preview(request(a, 'publish', flags), allow)).step.problem, /invocation/);
  await publish(a, flags);
  await b.sync.refresh();
  assert.match((await receive.preview(request(b, 'receive', flags, true), allow)).step.problem, /invocation/);
});

test('losing live authorization or signing out stops before the next write, even while a worker call is in flight', async t => {
  const { a, b, ids, receive, send, request, join, cloud } = await pair(t, ['stop', 'signout', 'upload']);
  const [stop, signout, upload] = ids;
  await publish(a, stop); await publish(a, signout);
  await join();
  let valid = true;
  const guard = () => { if (!valid) throw new Error('Authorization ended'); };
  const outgoing = await send.preview(request(a, 'publish', upload), guard);
  cloud.lose = name => { if (name === 'releases:begin') valid = false; return false; };
  await assert.rejects(send.apply(outgoing, guard), /Authorization ended/);
  cloud.lose = null;
  assert.equal(cloud.calls.filter(c => c.name === 'releases:publish').length, 2);
  assert.equal(cloud.calls.some(c => c.name === 'releases:abandon'), false);
  assert.equal(a.view().queue.length, 0);
  valid = true;
  const keep = await receive.preview(request(b, 'receive', stop, true), guard);
  const rpc = b.router.call.bind(b.router);
  const mock = t.mock.method(b.router, 'call', async (method: string, args: unknown) => {
    const answer = await rpc(method, args);
    if (method === 'cloudLocal.keepDraft') valid = false;
    return answer;
  });
  await assert.rejects(receive.apply(keep, guard), /Authorization ended/);
  mock.mock.restore();
  assert.equal(b.wb.getItem(stop).status, 'captured');
  assert.equal(b.wb.approvals().length, 0);
  assert.equal(fs.existsSync(file(b, 'stop')), false);
  const pending = await receive.preview(request(b, 'receive', signout, true), allow);
  t.mock.method(b.router, 'call', async (method: string, args: unknown) => {
    const answer = await rpc(method, args);
    if (method === 'cloudLocal.previewInstall') await b.m.service.signOut();
    return answer;
  });
  assert.equal((await receive.apply(pending, allow)).ok, false);
  assert.equal(b.sync.libraryId(), null);
  assert.equal(fs.existsSync(file(b, 'signout')), false);
});

test('edited files, a changed receipt and a changed target choice cannot be removed with stale consent', async t => {
  const { a, send, request, id } = await pair(t);
  await apply(send, await send.preview(request(a, 'publish'), allow));
  const destination = file(a, 'review-notes');
  const plan = () => send.preview(request(a, 'remove'), allow);
  const changedChoice = await plan();
  await a.call('cloudSync.place', { itemId: id, targetId: a.view().targets[0].targetId, wanted: false });
  assert.equal((await send.apply(changedChoice, allow)).ok, false);
  const edited = await plan();
  const original = fs.readFileSync(destination, 'utf8');
  fs.writeFileSync(destination, 'Local notes');
  assert.equal((await send.apply(edited, allow)).ok, false);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'Local notes');
  fs.writeFileSync(destination, original);
  const receipt = await plan();
  const record = path.join(a.wb.local, 'receipts', a.row(id).copies[0].receiptId! + '.json');
  fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, 'utf8')), targetId: id }));
  assert.equal((await send.apply(receipt, allow)).ok, false);
  assert.equal(fs.readFileSync(destination, 'utf8'), original);
});

test('a reviewed merge can publish over its exact signed base, an unrelated approved edit cannot', async t => {
  const { a, b, receive, request, join, id } = await pair(t);
  await publish(a, id);
  await join();
  await apply(receive, await receive.preview(request(b, 'receive'), allow));
  edit(b.wb, id, v => { v.content += 'Local addition.\n'; });
  approve(b.wb, id);
  edit(a.wb, id, v => { v.content += 'Shared addition.\n'; });
  approve(a.wb, id);
  await publish(a, id);
  await b.sync.refresh();
  assert.match((await receive.preview(request(b, 'publish'), allow)).step.problem, /Compare/);
  const releaseId = b.row(id).cloud.current!.releaseId;
  const bundle = await b.sync.verifiedBundle(id, releaseId);
  const local = b.wb.getRevision(id);
  b.router.call('cloudLocal.conflictDraft', {
    expectedLibrary: b.wb.canonical, libraryId: b.sync.libraryId(), expect: local.hash, bundle, releaseId, current: true,
    mode: 'merge', metadata: 'local', title: local.title, content: local.content + 'Shared addition.\n', confirm: true,
  });
  approve(b.wb, id);
  await b.sync.refreshLocal();
  const merged = await receive.preview(request(b, 'publish'), allow);
  await apply(receive, merged);
  await a.sync.refresh();
  const published = await a.sync.verifiedBundle(id, a.row(id).cloud.current!.releaseId);
  assert.match(published.authoring.content, /Local addition\.\nShared addition\./);
});

test('a reviewed merge that changes invocation asks for its Publish review, which can publish it over the signed base', async t => {
  const { a, b, receive, request, join, id } = await pair(t);
  await publish(a, id);
  await join();
  await apply(receive, await receive.preview(request(b, 'receive'), allow));
  edit(b.wb, id, v => { v.content += 'Local addition.\n'; });
  approve(b.wb, id);
  edit(a.wb, id, v => { v.content += 'Shared addition.\n'; });
  approve(a.wb, id);
  await publish(a, id);
  await b.sync.refresh();
  const releaseId = b.row(id).cloud.current!.releaseId;
  const bundle = await b.sync.verifiedBundle(id, releaseId);
  const local = b.wb.getRevision(id);
  // The Cloud head isn't in this library's history: only the merge record links them, and it isn't safe for automatic transfer.
  b.router.call('cloudLocal.conflictDraft', {
    expectedLibrary: b.wb.canonical, libraryId: b.sync.libraryId(), expect: local.hash, bundle, releaseId, current: true, mode: 'merge', metadata: 'local',
    title: local.title, content: local.content.replace('name:', 'disable-model-invocation: true\nname:') + 'Shared addition.\n', confirm: true,
  });
  approve(b.wb, id);
  await b.sync.refreshLocal();
  const held = await receive.preview(request(b, 'publish'), allow);
  assert.deepEqual([held.step.problem, held.step.review], ['Review changes to model invocation, permissions or scripts before publishing it.', 'publish']);

  const review = await b.sync.publishPreview(id);
  const reviewed = await receive.preview({ ...request(b, 'publish'), reviewed: { token: review.token!, acknowledgeFindings: false } }, allow);
  await apply(receive, reviewed);
  await a.sync.refresh();
  const published = await a.sync.verifiedBundle(id, a.row(id).cloud.current!.releaseId);
  assert.match(published.authoring.content, /disable-model-invocation: true/);
  assert.match(published.authoring.content, /Local addition\.\nShared addition\./);
});

test('an evicted review is restored only from the exact signed version, and a local revocation stays revoked', async t => {
  const { a, b, id, receive, request, join } = await pair(t);
  await publish(a, id);
  await join();
  const ticket = await receive.preview(request(b, 'receive'), allow);
  const folder = path.join(b.wb.local, 'cloud', 'incoming');
  fs.unlinkSync(path.join(folder, fs.readdirSync(folder)[0]));
  await apply(receive, ticket);
  const revision = b.wb.getItem(id).revision;
  b.wb.unapprove({ id, revision });
  await b.sync.refreshLocal();
  const refused = await receive.preview(request(b, 'receive', id, true), allow);
  assert.ok(refused.step.problem);
  assert.equal((await receive.apply(refused, allow)).ok, false);
  assert.equal(b.wb.approvals().length, 0);
});

test('a skill Kiln installed holds its folder name until it is uninstalled, also once its approval is taken back', async t => {
  const d = await desk(() => {});
  t.after(() => d.close());
  const create = () => { const item = d.wb.create({ title: 'Same name', kind: 'skill', content: skill('same-name', 'Read it.') }); approve(d.wb, item.id); return item; };
  const other = create(), item = create(), targetId = d.wb.targets()[0].id;
  const check = () => d.router.call('cloudLocal.guidedDestinations', { itemId: item.id, revision: item.revision, name: 'same-name', targetIds: [targetId] });
  const plan = await d.router.call('deploy.plan', { itemId: other.id, revision: other.revision, targetId }) as { id: string; expectedState: string };
  const receipt = await d.router.call('deploy.apply', { planId: plan.id, expectState: plan.expectedState, confirm: true }) as { id: string; hash: string };
  d.wb.unapprove({ id: other.id, revision: other.revision });
  await assert.rejects(async () => check(), { code: 'NAME_CONFLICT' });
  await d.router.call('deploy.uninstall', { receiptId: receipt.id, expectState: receipt.hash, confirm: true });
  await check();
});
