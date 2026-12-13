import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import { HomeFiles } from '../packages/home/service';
import { renderedDigest } from '../packages/domain/portable';
import { CloudOperations } from '../packages/domain/cloud-operations';
import { closedGate, GATE_BYTES, RemoteWriteController, sharedGate, type RemoteWriteGate } from '../packages/domain/cloud-gate';
import { readJson, writeJson } from '../packages/storage/files';

// Kiln Cloud phase 3, the receiving machine's local half of remote requests (packages/domain/cloud-operations.ts), and the
// exact-plan binding of manual sync installs (cloud-local.ts applyInstall). Isolated machines, no network: the main process's part
// (signed requests, grants, the person's confirmation, the online claim) is played by the test, which hands the worker a
// verified request, a gate and tickets as the main process will.

let scratch = '';
before(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-cloud-operations-')); });
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const skill = (name: string, body = 'Do it carefully.') => `---\nname: ${name}\ndescription: Does ${name} with clear evidence.\n---\n\n# Procedure\n${body}\n`;
const b64 = (text: string | Buffer) => Buffer.from(text).toString('base64');
const code = (expected: string) => (error: unknown) => { assert.equal((error as { code?: string }).code, expected, `expected ${expected}, got ${(error as Error).message}`); return true; };
const opId = () => `op_${randomUUID().replace(/-/g, '')}`;
type Any = any;

function machine(name: string, gate: RemoteWriteGate | undefined = undefined) {
  const root = fs.mkdtempSync(path.join(scratch, `${name}-`)), home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const options = { composer: null, describer: null, home: new HomeFiles({ home, privateRoot: path.join(root, 'private-home'), env: {} }), ...(gate ? { remoteWrites: gate } : {}) };
  const open = () => { const wb = new Workbench(path.join(root, 'library'), path.join(root, 'private')); return { wb, router: new Router(wb, options) }; };
  const m = {
    root, home, ...open(), claude: undefined as Any, library: '',
    call: (method: string, args: unknown = {}): Any => m.router.call(method, args),
    installed: (folder: string) => path.join(home, '.claude', 'skills', folder),
    /** A worker restart: a new library handle and router on the same folders, nothing kept in memory. */
    restart: () => { m.wb.close(); Object.assign(m, open()); },
    close: () => m.wb.close(),
  };
  m.claude = m.wb.enroll({ name: 'Claude', root: home, provider: 'claude', scope: 'personal', profile: 'Personal' });
  m.library = m.call('cloudLocal.identity', { create: true, confirm: true }).library;
  return m;
}
type Machine = ReturnType<typeof machine>;
const create = (m: Machine, name: string, values: { body?: string; files?: Record<string, string> } = {}) =>
  m.wb.create({ title: name, kind: 'skill', content: skill(name, values.body), files: values.files ?? {} });
const approve = (m: Machine, id: string) => m.wb.approve({ id, revision: m.wb.getItem(id).revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
const update = (m: Machine, id: string, body: string) => { m.wb.update({ id, expect: m.wb.getItem(id).revision, summary: body, value: { ...m.wb.authoring(id), content: skill(m.wb.getItem(id).title, body) } }); approve(m, id); return m.wb.getItem(id).revision; };
/** Manual sync's install (cloudLocal.previewInstall / applyInstall). */
function install(m: Machine, itemId: string) {
  const plan = m.call('cloudLocal.previewInstall', { itemId, revision: m.wb.getItem(itemId).revision, targetId: m.claude.id });
  assert.equal(plan.blocked, null, plan.blocked);
  return m.call('cloudLocal.applyInstall', { planId: plan.planId, expectState: plan.expectedState, confirm: true });
}
/** A verified request as the main process passes it: the sender's location mapped to a local target, never a path. */
function request(m: Machine, itemId: string, values: Record<string, unknown> = {}) {
  const revision = m.wb.getRevision(itemId);
  return { operationId: opId(), action: 'install', library: m.library, itemId, revision: revision.hash, rendered: renderedDigest(revision.content, revision.files), location: 'claude', targetId: m.claude.id, prior: { state: 'absent' }, expiresAt: Date.now() + 5 * 60_000, ...values };
}
const applyWith = (m: Machine, proposal: Any, authorization: Any, intent = proposal.intent) => m.call('cloudLocal.remoteApply', { operationId: proposal.operationId, intent, authorization, confirm: true });
const receiptsFor = (m: Machine, destination: string) => m.router.deployments.receipts().filter(r => r.destination === destination);
const siblings = (m: Machine) => fs.existsSync(path.join(m.home, '.claude', 'skills')) ? fs.readdirSync(path.join(m.home, '.claude', 'skills')) : [];
const planFile = (m: Machine, planId: string) => path.join(m.wb.local, 'plans', `${planId}.json`);
const recordFile = (m: Machine, operationId: string) => path.join(m.wb.local, 'cloud', 'operations', `${operationId}.json`);
/** Runs `action` with fs.renameSync failing for files renamed into `folder` (an atomic write there), as a crash at that point would. */
function failingRenames<T>(folder: string, action: () => T): T {
  const original = fs.renameSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => { if (String(to).includes(`${path.sep}${folder}${path.sep}`)) throw new Error(`Simulated crash writing ${folder}`); return original(from, to); }) as typeof fs.renameSync;
  try { return action(); } finally { fs.renameSync = original; }
}

// ---------------------------------------------------------------------------------------------------------------------------
// Manual sync: the plan applied is the plan previewed

test('manual sync: a plan file swapped on disk is refused under the lock, and a plan this worker never previewed is not applied', () => {
  const m = machine('swap');
  try {
    const a = create(m, 'alpha-skill'), b = create(m, 'beta-skill'); approve(m, a.id); approve(m, b.id);
    const pa = m.call('cloudLocal.previewInstall', { itemId: a.id, revision: a.revision, targetId: m.claude.id });
    const pb = m.call('cloudLocal.previewInstall', { itemId: b.id, revision: b.revision, targetId: m.claude.id });
    assert.equal(pa.blocked, null); assert.equal(pb.blocked, null);
    // The reported attack: A's plan file now holds B's plan under A's ID. Both are unblocked plans into empty folders.
    const original = readJson(planFile(m, pa.planId));
    writeJson(planFile(m, pa.planId), { ...(readJson(planFile(m, pb.planId)) as object), id: pa.planId });
    assert.throws(() => m.call('cloudLocal.applyInstall', { planId: pa.planId, expectState: null, confirm: true }), code('PLAN_TAMPERED'));
    assert.deepEqual(siblings(m), [], 'neither skill was installed, and nothing was staged');
    assert.equal(m.router.deployments.receipts().length, 0);

    // The real plan back: the main process may also say what it showed, and a mismatch is refused.
    writeJson(planFile(m, pa.planId), original);
    assert.throws(() => m.call('cloudLocal.applyInstall', { planId: pa.planId, expectState: null, itemId: b.id, confirm: true }), code('PLAN_TAMPERED'));
    assert.throws(() => m.call('cloudLocal.applyInstall', { planId: pa.planId, expectState: null, targetId: randomUUID(), confirm: true }), code('PLAN_TAMPERED'));
    const applied = m.call('cloudLocal.applyInstall', { planId: pa.planId, expectState: null, itemId: a.id, revision: a.revision, targetId: m.claude.id, confirm: true });
    assert.equal(applied.check.verified, true);
    assert.deepEqual(siblings(m), ['alpha-skill']);
    assert.equal(m.call('cloudLocal.applyInstall', { planId: pa.planId, expectState: null, confirm: true }).receipt.id, applied.receipt.id, 'asking again returns its receipt');

    // After a restart the worker no longer knows B's preview: the plan file alone installs nothing.
    m.restart();
    assert.throws(() => m.call('cloudLocal.applyInstall', { planId: pb.planId, expectState: null, confirm: true }), code('PLAN_NOT_FOUND'));
    assert.deepEqual(siblings(m), ['alpha-skill']);
    const again = m.call('cloudLocal.previewInstall', { itemId: b.id, revision: b.revision, targetId: m.claude.id });
    assert.equal(m.call('cloudLocal.applyInstall', { planId: again.planId, expectState: null, confirm: true }).check.verified, true);
  } finally { m.close(); }
});

test('a skill may bundle a file named .instruction: it installs as an ordinary file, and a failed staging leaves no .kiln-stage sibling', () => {
  const m = machine('sentinel');
  try {
    const item = create(m, 'noted-skill', { files: { '.instruction': b64('Read me first.\n'), 'notes/a.md': b64('a\n') } }); approve(m, item.id);
    const frozen = m.call('cloudLocal.previewFreeze', { itemId: item.id, revision: item.revision });
    assert.equal(frozen.ready, true, 'the attachment is portable');
    const applied = install(m, item.id);
    assert.equal(applied.check.state, 'verified');
    assert.equal(fs.readFileSync(path.join(m.installed('noted-skill'), '.instruction'), 'utf8'), 'Read me first.\n');
    assert.equal(fs.statSync(m.installed('noted-skill')).isDirectory(), true);
    assert.deepEqual(siblings(m), ['noted-skill']);

    // A staging failure (here a write that fails) before the folder is touched: the stage is removed and nothing needs recovery.
    update(m, item.id, 'Second.');
    const plan = m.call('cloudLocal.previewInstall', { itemId: item.id, revision: m.wb.getItem(item.id).revision, targetId: m.claude.id });
    const write = fs.writeFileSync;
    fs.writeFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => { if (String(file).includes('.kiln-stage-') && String(file).endsWith('SKILL.md')) throw new Error('Simulated disk full'); return (write as Any)(file, ...rest); }) as typeof fs.writeFileSync;
    try { assert.throws(() => m.call('cloudLocal.applyInstall', { planId: plan.planId, expectState: plan.expectedState, confirm: true }), /Simulated disk full/); }
    finally { fs.writeFileSync = write; }
    assert.deepEqual(siblings(m), ['noted-skill'], 'no .kiln-stage- folder is left behind');
    assert.match(fs.readFileSync(path.join(m.installed('noted-skill'), 'SKILL.md'), 'utf8'), /Do it carefully/, 'the installed copy is untouched');
    assert.deepEqual(m.router.deployments.recover(), [], 'its journal is closed');

    // The copy was never touched, so it is still Kiln's: no partial receipt disowns it, and it still verifies and rolls back.
    const destination = m.installed('noted-skill'), verify = () => m.call('cloudLocal.verify', { receiptId: applied.receipt.id });
    assert.deepEqual(receiptsFor(m, destination).map(r => [r.id, r.status]), [[applied.receipt.id, 'applied']], 'no partial receipt');
    assert.deepEqual({ state: verify().state, verified: verify().verified }, { state: 'verified', verified: true });
    const journals = () => fs.readdirSync(path.join(m.wb.local, 'journals')).filter(f => f.endsWith('.json')).map(f => readJson(path.join(m.wb.local, 'journals', f)) as Any);
    const failed = journals().filter(j => j.receipt.planId === plan.planId);
    assert.deepEqual(failed.map(j => [j.phase, j.touched, j.failed]), [['complete', false, 'Simulated disk full']], 'the failure is kept in its closed journal');

    // A crash part-way through staging (here the clean-up fails too): the journal stays open, proving the folder untouched, and
    // recovery removes the stage this attempt made without writing a receipt.
    const crashed = m.call('cloudLocal.previewInstall', { itemId: item.id, revision: m.wb.getItem(item.id).revision, targetId: m.claude.id });
    const rm = fs.rmSync;
    fs.writeFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => { if (String(file).includes('.kiln-stage-') && String(file).endsWith('SKILL.md')) throw new Error('Simulated disk full'); return (write as Any)(file, ...rest); }) as typeof fs.writeFileSync;
    fs.rmSync = ((file: fs.PathLike, ...rest: unknown[]) => { if (String(file).includes('.kiln-stage-')) throw new Error('Simulated crash'); return (rm as Any)(file, ...rest); }) as typeof fs.rmSync;
    try { assert.throws(() => m.call('cloudLocal.applyInstall', { planId: crashed.planId, expectState: crashed.expectedState, confirm: true }), /Simulated disk full/); }
    finally { fs.writeFileSync = write; fs.rmSync = rm; }
    assert.equal(siblings(m).filter(f => f.startsWith('noted-skill.kiln-stage-')).length, 1, 'a partial stage is left by the crash');
    assert.deepEqual(journals().filter(j => j.receipt.planId === crashed.planId).map(j => [j.phase, j.touched]), [['prepared', false]]);
    assert.deepEqual(m.router.deployments.recover().map((r: Any) => r.status), ['not started: nothing was replaced']);
    assert.deepEqual(siblings(m), ['noted-skill'], 'recovery removed that stage');
    assert.equal(receiptsFor(m, destination).length, 1, 'and wrote no receipt');
    assert.equal(verify().verified, true, 'the copy is still Kiln’s');

    // Retry from a fresh preview: an update over the owned copy, as before the failure; then a local rollback to the first.
    const retry = m.call('cloudLocal.previewInstall', { itemId: item.id, revision: m.wb.getItem(item.id).revision, targetId: m.claude.id });
    assert.deepEqual({ blocked: retry.blocked, operation: retry.operation, expected: retry.expectedState }, { blocked: null, operation: 'replace', expected: applied.receipt.hash });
    const second = m.call('cloudLocal.applyInstall', { planId: retry.planId, expectState: retry.expectedState, confirm: true });
    assert.deepEqual({ verified: second.check.verified, previous: second.receipt.previousRevision }, { verified: true, previous: item.revision });
    assert.match(fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8'), /Second\./);
    assert.equal(verify().state, 'superseded');
    assert.equal(m.call('cloudLocal.rollback', { receiptId: second.receipt.id, expectState: second.receipt.hash, confirm: true }).state, 'verified');
    assert.match(fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8'), /Do it carefully/, 'rolled back to the first install');
    assert.deepEqual(siblings(m), ['noted-skill']);
  } finally { m.close(); }
});

// ---------------------------------------------------------------------------------------------------------------------------
// Remote requests: off unless the main process opens its gate

test('remote writes are off by default: without the main process’s gate nothing is planned, recorded or written', () => {
  const m = machine('off');
  try {
    const item = create(m, 'careful-review'); approve(m, item.id);
    const req = request(m, item.id);
    const refused = m.call('cloudLocal.remotePropose', req);
    assert.deepEqual({ state: refused.state, code: refused.code, written: refused.written }, { state: 'denied', code: 'REMOTE_WRITES_OFF', written: false });
    const plans = path.join(m.wb.local, 'plans');
    assert.deepEqual(fs.existsSync(plans) ? fs.readdirSync(plans) : [], [], 'no plan made');
    assert.equal(fs.existsSync(path.join(m.wb.local, 'cloud', 'operations')), false, 'nothing recorded');
    assert.equal(m.call('cloudLocal.remoteApply', { operationId: req.operationId, intent: 'a'.repeat(64), authorization: { epoch: 1, slot: 0, ticket: 1 }, confirm: true }).state, 'unknown');
    assert.equal(fs.existsSync(m.installed('careful-review')), false);
    // A buffer that isn't a controller's, or none at all, is a closed gate.
    assert.equal(sharedGate(new SharedArrayBuffer(8)).epoch(), 0);
    assert.equal(sharedGate(new ArrayBuffer(GATE_BYTES)).holds({ epoch: 1, slot: 0, ticket: 1 }), false);
    assert.equal(closedGate.epoch(), 0);
  } finally { m.close(); }

  const root = fs.mkdtempSync(path.join(scratch, 'cli-'));
  const run = spawnSync(process.execPath, ['--import', 'tsx', path.join(process.cwd(), 'apps', 'cli', 'main.ts'), '--library', path.join(root, 'library'), '--local', path.join(root, 'private'), 'cloudLocal', 'remoteApply', '--input', path.join(root, 'none.json')], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(JSON.parse(run.stderr).error.code, 'UNKNOWN_METHOD', 'the CLI refuses remote requests like every Kiln Cloud route');
});

test('a confirmed install is planned here, applied once under a fresh ticket and read back; duplicates and lost answers get the same result', () => {
  const gate = new RemoteWriteController(), m = machine('install', gate.reader());
  gate.open();
  try {
    const item = create(m, 'careful-review', { files: { 'scripts/check.sh': b64('#!/bin/sh\necho ok\n') } }); approve(m, item.id);
    const req = request(m, item.id);
    const proposal = m.call('cloudLocal.remotePropose', req);
    assert.equal(proposal.state, 'awaiting-confirmation');
    assert.deepEqual({ location: proposal.location, folder: proposal.folder, operation: proposal.operation, replaces: proposal.replaces }, { location: 'claude', folder: 'careful-review', operation: 'create', replaces: null });
    assert.deepEqual(proposal.files.map((f: Any) => [f.path, f.change, f.script]), [['SKILL.md', 'added', false], ['scripts/check.sh', 'added', true]], 'scripts are pointed out');
    assert.equal(JSON.stringify(proposal).includes(m.home), false, 'no path is shown or sent');
    assert.deepEqual(m.call('cloudLocal.remotePropose', req), proposal, 'the same request delivered again: the same proposal, no second plan');
    assert.deepEqual(m.call('cloudLocal.remotePropose', { ...req, expiresAt: req.expiresAt + 1 }).code, 'OPERATION_DUPLICATE', 'another request under that ID is refused');
    assert.equal(m.call('cloudLocal.remoteStatus', { operationId: req.operationId }).state, 'awaiting-confirmation');
    assert.equal(fs.existsSync(m.installed('careful-review')), false, 'nothing is written before confirmation');
    assert.throws(() => m.call('cloudLocal.remoteApply', { operationId: req.operationId, intent: proposal.intent, authorization: gate.issue() }), /confirm/i, 'confirmation is required');

    const ticket = gate.issue();
    const result = applyWith(m, proposal, ticket);
    gate.revoke(ticket);
    assert.deepEqual({ state: result.state, code: result.code, written: result.written, check: result.check }, { state: 'verified', code: null, written: true, check: { state: 'verified', verified: true } });
    assert.equal(result.receipt.revision, item.revision);
    assert.equal(JSON.stringify(result).includes(m.home), false, 'the result names no path');
    assert.equal(fs.readFileSync(path.join(m.installed('careful-review'), 'scripts', 'check.sh'), 'utf8'), '#!/bin/sh\necho ok\n');
    const record = readJson(recordFile(m, req.operationId)) as Any;
    assert.deepEqual({ phase: record.phase, planId: record.binding.planId, intent: record.intent }, { phase: 'done', planId: result.receipt && m.router.deployments.receipts()[0].planId, intent: proposal.intent }, 'the operation, its plan and binding are kept privately');

    // Duplicates and a lost answer: the same result, never a second write, even with the gate closed now.
    const mtime = fs.statSync(path.join(m.installed('careful-review'), 'SKILL.md')).mtimeMs;
    gate.close();
    assert.equal(applyWith(m, proposal, ticket).receipt.id, result.receipt.id);
    assert.equal(m.call('cloudLocal.remotePropose', req).receipt.id, result.receipt.id, 'the same request again answers with its result');
    m.restart();
    const status = m.call('cloudLocal.remoteStatus', { operationId: req.operationId });
    assert.deepEqual({ state: status.state, receipt: status.receipt.id, check: status.check.state }, { state: 'verified', receipt: result.receipt.id, check: 'verified' });
    assert.equal(receiptsFor(m, m.installed('careful-review')).length, 1, 'one receipt');
    assert.equal(fs.statSync(path.join(m.installed('careful-review'), 'SKILL.md')).mtimeMs, mtime, 'no second write');

    // The result is read back on every call: an edit made later shows, the outcome stays what it was.
    fs.appendFileSync(path.join(m.installed('careful-review'), 'SKILL.md'), 'Edited here.\n');
    const later = m.call('cloudLocal.remoteStatus', { operationId: req.operationId });
    assert.deepEqual({ state: later.state, check: later.check }, { state: 'verified', check: { state: 'drifted', verified: false } });
    assert.equal(m.call('cloudLocal.remoteStatus', { operationId: opId() }).state, 'unknown');
  } finally { m.close(); }
});

test('a remote update replaces only an unchanged Kiln-owned copy of an older approved revision, and rollback stays local', () => {
  const gate = new RemoteWriteController(), m = machine('update', gate.reader());
  gate.open();
  try {
    const item = create(m, 'careful-review'), first = item.revision; approve(m, item.id);
    const installed = install(m, item.id);
    const current = m.call('cloudLocal.remotePropose', request(m, item.id, { prior: { state: 'installed', digest: installed.receipt.hash } }));
    assert.deepEqual({ state: current.state, code: current.code }, { state: 'skipped', code: 'ALREADY_INSTALLED' });

    const second = update(m, item.id, 'Second version.');
    const stale = m.call('cloudLocal.remotePropose', request(m, item.id));
    assert.deepEqual({ state: stale.state, code: stale.code }, { state: 'skipped', code: 'STATE_CHANGED' }, 'the sender thought the folder was empty');
    const wrong = m.call('cloudLocal.remotePropose', request(m, item.id, { prior: { state: 'installed', digest: installed.receipt.hash, revision: second } }));
    assert.equal(wrong.code, 'STATE_CHANGED', 'nor a different revision');
    const proposal = m.call('cloudLocal.remotePropose', request(m, item.id, { prior: { state: 'installed', digest: installed.receipt.hash, revision: first } }));
    assert.deepEqual({ operation: proposal.operation, replaces: proposal.replaces.revision, skill: proposal.files[0].change }, { operation: 'replace', replaces: first, skill: 'changed' });
    const result = applyWith(m, proposal, gate.issue());
    assert.equal(result.state, 'verified');
    assert.deepEqual({ revision: result.receipt.revision, previous: result.receipt.previousRevision }, { revision: second, previous: first });
    assert.match(fs.readFileSync(path.join(m.installed('careful-review'), 'SKILL.md'), 'utf8'), /Second version/);
    // Rollback is a local action on this machine, through manual sync's route.
    const rolled = m.call('cloudLocal.rollback', { receiptId: result.receipt.id, expectState: result.receipt.hash, confirm: true });
    assert.equal(rolled.state, 'verified');
    assert.match(fs.readFileSync(path.join(m.installed('careful-review'), 'SKILL.md'), 'utf8'), /Do it carefully/);
  } finally { m.close(); }
});

test('nothing is written without the exact confirmation and a live ticket: mismatch, revoked, reopened, closed, expired, cancelled', () => {
  const gate = new RemoteWriteController(), m = machine('denied', gate.reader());
  gate.open();
  try {
    const item = create(m, 'careful-review'); approve(m, item.id);
    const propose = () => m.call('cloudLocal.remotePropose', request(m, item.id));

    const mismatch = propose();
    const wrong = applyWith(m, mismatch, gate.issue(), 'f'.repeat(64));
    assert.deepEqual({ state: wrong.state, code: wrong.code }, { state: 'denied', code: 'INTENT_MISMATCH' });
    assert.equal(applyWith(m, mismatch, gate.issue()).code, 'INTENT_MISMATCH', 'one attempt: the operation has ended');

    assert.equal(applyWith(m, propose(), gate.issue(1)).code, 'OPERATION_EXPIRED', 'online authority expired while queued');
    const revoked = propose(), ticket = gate.issue();
    gate.revoke(ticket);
    assert.equal(applyWith(m, revoked, ticket).code, 'AUTHORIZATION_REVOKED');
    const forged = propose();
    assert.equal(applyWith(m, forged, { epoch: gate.epoch, slot: 5, ticket: 12345 }).code, 'AUTHORIZATION_REVOKED', 'a ticket the main process never issued');

    // Disable and enable again (sign-out, disconnect): a proposal from before is dead even with a fresh ticket.
    const queued = propose(), abandoned = propose();
    gate.close(); gate.open();
    assert.equal(applyWith(m, queued, gate.issue()).code, 'AUTHORIZATION_REVOKED');
    propose();
    assert.equal((readJson(recordFile(m, abandoned.operationId)) as Any).result.code, 'AUTHORIZATION_REVOKED', 'the next proposal ends the ones left waiting');
    const waiting = propose();
    gate.close();
    assert.equal(m.call('cloudLocal.remoteStatus', { operationId: waiting.operationId }).code, 'REMOTE_WRITES_OFF');
    gate.open();

    const declined = propose();
    assert.equal(m.call('cloudLocal.remoteCancel', { operationId: declined.operationId }).state, 'denied');
    assert.equal(applyWith(m, declined, gate.issue()).code, 'CANCELLED');

    const late = m.call('cloudLocal.remotePropose', request(m, item.id, { expiresAt: Date.now() - 1 }));
    assert.deepEqual({ state: late.state, code: late.code }, { state: 'expired', code: 'OPERATION_EXPIRED' });

    assert.equal(fs.existsSync(m.installed('careful-review')), false, 'nothing was installed by any of them');
    assert.equal(m.router.deployments.receipts().length, 0);
  } finally { m.close(); }

  // A proposal outlives neither its own expiry nor the 10-minute cap (a clock the test moves).
  const g2 = new RemoteWriteController(), n = machine('clock');
  g2.open();
  try {
    let clock = Date.now();
    const ops = new CloudOperations(n.wb, n.router.deployments, g2.reader(), () => clock);
    const item = create(n, 'careful-review'); approve(n, item.id);
    const proposal = ops.propose(request(n, item.id, { expiresAt: clock + 60 * 60_000 })) as Any;
    assert.equal(Date.parse(proposal.expiresAt) <= clock + 10 * 60_000, true);
    clock += 11 * 60_000;
    const expired = ops.apply({ operationId: proposal.operationId, intent: proposal.intent, authorization: g2.issue(), confirm: true });
    assert.deepEqual({ state: expired.state, code: expired.code }, { state: 'expired', code: 'OPERATION_EXPIRED' });
    assert.equal(fs.existsSync(n.installed('careful-review')), false);
  } finally { n.close(); }
});

test('a ticket withdrawn while the write waits for the library lock is honoured under the lock', async () => {
  const gate = new RemoteWriteController(), m = machine('waiting', gate.reader());
  gate.open();
  try {
    const item = create(m, 'careful-review'); approve(m, item.id);
    const proposal = m.call('cloudLocal.remotePropose', request(m, item.id)), ticket = gate.issue();
    // Another thread holds the library lock, then (as the main process would on sign-out) withdraws the ticket and lets go.
    const holder = new Worker(`
      const { parentPort, workerData, threadId } = require('node:worker_threads');
      const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
      const file = path.join(workerData.canonical, '.mutation.lock');
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, threadId, host: os.hostname(), processStart: Date.now() - process.uptime() * 1000, token: 'holder', started: new Date().toISOString() }), { flag: 'wx' });
      parentPort.postMessage('locked');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      Atomics.store(new Int32Array(workerData.buffer), 1 + workerData.slot, 0);
      fs.unlinkSync(file);
    `, { eval: true, workerData: { canonical: m.wb.canonical, buffer: gate.buffer, slot: ticket.slot } });
    await new Promise(resolve => holder.once('message', resolve));
    assert.equal(gate.reader().holds(ticket), true, 'still authorized when the call starts waiting');
    const result = applyWith(m, proposal, ticket);
    await new Promise(resolve => holder.once('exit', resolve));
    assert.deepEqual({ state: result.state, code: result.code, written: result.written }, { state: 'denied', code: 'AUTHORIZATION_REVOKED', written: false });
    assert.equal(fs.existsSync(m.installed('careful-review')), false);
    assert.deepEqual(siblings(m), []);
  } finally { m.close(); }
});

test('this machine’s state is checked again under the lock: drift, links, unmanaged and removed copies, approval, mapping, merge and plan', (t) => {
  const gate = new RemoteWriteController(), m = machine('state', gate.reader());
  gate.open();
  const outcome = (r: Any) => ({ state: r.state, code: r.code, written: r.written });
  try {
    // Drift after the confirmation: the edit stays.
    const drift = create(m, 'drift-skill'); approve(m, drift.id);
    const first = install(m, drift.id); update(m, drift.id, 'Second.');
    const proposal = m.call('cloudLocal.remotePropose', request(m, drift.id, { prior: { state: 'installed', digest: first.receipt.hash } }));
    fs.appendFileSync(path.join(m.installed('drift-skill'), 'SKILL.md'), 'Edited here.\n');
    assert.deepEqual(outcome(applyWith(m, proposal, gate.issue())), { state: 'skipped', code: 'TARGET_DRIFTED', written: false });
    assert.match(fs.readFileSync(path.join(m.installed('drift-skill'), 'SKILL.md'), 'utf8'), /Edited here/);
    assert.equal(m.call('cloudLocal.remotePropose', request(m, drift.id, { prior: { state: 'installed', digest: first.receipt.hash } })).code, 'TARGET_DRIFTED', 'and refused when proposed');

    // Approval withdrawn on this machine after the confirmation.
    const unapproved = create(m, 'unapproved-skill'); approve(m, unapproved.id);
    const before = m.call('cloudLocal.remotePropose', request(m, unapproved.id));
    m.wb.unapprove({ id: unapproved.id, revision: unapproved.revision });
    assert.deepEqual(outcome(applyWith(m, before, gate.issue())), { state: 'skipped', code: 'APPROVAL_REQUIRED', written: false });
    assert.equal(m.call('cloudLocal.remotePropose', request(m, unapproved.id)).code, 'APPROVAL_REQUIRED', 'a request never approves');

    // The plan file swapped after the confirmation for another approved skill's plan.
    const one = create(m, 'one-skill'), two = create(m, 'two-skill'); approve(m, one.id); approve(m, two.id);
    const p1 = m.call('cloudLocal.remotePropose', request(m, one.id));
    const p2 = m.call('cloudLocal.previewInstall', { itemId: two.id, revision: two.revision, targetId: m.claude.id });
    const record = readJson(recordFile(m, p1.operationId)) as Any;
    writeJson(planFile(m, record.binding.planId), { ...(readJson(planFile(m, p2.planId)) as object), id: record.binding.planId });
    assert.deepEqual(outcome(applyWith(m, p1, gate.issue())), { state: 'denied', code: 'PLAN_TAMPERED', written: false });
    assert.equal(fs.existsSync(m.installed('one-skill')) || fs.existsSync(m.installed('two-skill')), false);

    // A link put in place of the empty folder after the confirmation, and one there already.
    const linked = create(m, 'linked-skill'); approve(m, linked.id);
    const elsewhere = path.join(m.root, 'elsewhere'); fs.mkdirSync(elsewhere);
    const lp = m.call('cloudLocal.remotePropose', request(m, linked.id));
    fs.symlinkSync(elsewhere, m.installed('linked-skill'), 'dir');
    assert.deepEqual(outcome(applyWith(m, lp, gate.issue())), { state: 'skipped', code: 'SYMLINK_REJECTED', written: false });
    assert.equal(m.call('cloudLocal.remotePropose', request(m, linked.id)).code, 'SYMLINK_REJECTED');
    assert.deepEqual(fs.readdirSync(elsewhere), [], 'nothing written through the link');

    // A folder Kiln didn't write, and copies Kiln wrote that were removed here (by hand, and by a local rollback).
    const external = create(m, 'external-skill'); approve(m, external.id);
    fs.mkdirSync(m.installed('external-skill')); fs.writeFileSync(path.join(m.installed('external-skill'), 'SKILL.md'), 'mine');
    assert.equal(m.call('cloudLocal.remotePropose', request(m, external.id)).code, 'TARGET_UNMANAGED');
    const removed = create(m, 'removed-skill'); approve(m, removed.id); install(m, removed.id);
    fs.rmSync(m.installed('removed-skill'), { recursive: true });
    assert.equal(m.call('cloudLocal.remotePropose', request(m, removed.id)).code, 'REMOVED_HERE');
    const rolled = create(m, 'rolled-skill'); approve(m, rolled.id);
    const r = install(m, rolled.id);
    m.call('cloudLocal.rollback', { receiptId: r.receipt.id, expectState: r.receipt.hash, confirm: true });
    assert.equal(m.call('cloudLocal.remotePropose', request(m, rolled.id)).code, 'REMOVED_HERE', 'a rollback here stays');
    assert.equal(fs.existsSync(m.installed('rolled-skill')), false);

    // What the sender names must be this library, this exact revision, and a personal location mapped as it says.
    const plain = create(m, 'plain-skill'); approve(m, plain.id);
    assert.equal(m.call('cloudLocal.remotePropose', request(m, plain.id, { library: 'f'.repeat(32) })).code, 'LIBRARY_MISMATCH');
    assert.equal(m.call('cloudLocal.remotePropose', request(m, plain.id, { rendered: 'e'.repeat(64) })).code, 'RENDERED_MISMATCH');
    assert.equal(m.call('cloudLocal.remotePropose', request(m, plain.id, { location: 'agents' })).code, 'TARGET_CHANGED');
    const project = path.join(m.root, 'project'); fs.mkdirSync(project);
    const projectTarget = m.wb.enroll({ name: 'Project', root: project, provider: 'claude', scope: 'project', profile: 'Project' });
    assert.equal(m.call('cloudLocal.remotePropose', request(m, plain.id, { targetId: projectTarget.id })).code, 'TARGET_NOT_PERSONAL');
    assert.equal(m.call('cloudLocal.remotePropose', request(m, plain.id, { targetId: randomUUID() })).code, 'TARGET_NOT_ENROLLED');
    // Never a path, a force, a rollback or an action of the sender's choosing.
    for (const extra of [{ destination: '/tmp/x' }, { force: true }, { action: 'rollback' }, { action: 'approve' }, { command: 'sh' }]) {
      assert.throws(() => m.call('cloudLocal.remotePropose', request(m, plain.id, extra)), (e: Any) => e.name === 'ZodError' || e.issues, JSON.stringify(extra));
    }

    if (spawnSync('git', ['--version']).status !== 0) t.diagnostic('git unavailable: merge check skipped');
    else {
      const pending = m.call('cloudLocal.remotePropose', request(m, plain.id));
      assert.equal(spawnSync('git', ['init', '-q', m.wb.root]).status, 0);
      fs.writeFileSync(path.join(m.wb.root, '.git', 'MERGE_HEAD'), `${'1'.repeat(40)}\n`);
      assert.deepEqual(outcome(applyWith(m, pending, gate.issue())), { state: 'skipped', code: 'GIT_CONFLICT', written: false });
      assert.equal(m.call('cloudLocal.remotePropose', request(m, plain.id)).code, 'GIT_CONFLICT');
      fs.rmSync(path.join(m.wb.root, '.git'), { recursive: true });
    }
    assert.equal(fs.existsSync(m.installed('plain-skill')), false);

    // Entries of one batch are independent: the others still install.
    const fine = m.call('cloudLocal.remotePropose', request(m, plain.id));
    assert.equal(applyWith(m, fine, gate.issue()).state, 'verified');
  } finally { m.close(); }
});

test('a crash after the switch and before the answer: reconciled from the journal into one receipt, never written twice', () => {
  const gate = new RemoteWriteController(), m = machine('crash-after', gate.reader());
  gate.open();
  try {
    const item = create(m, 'careful-review'); approve(m, item.id);
    const req = request(m, item.id), proposal = m.call('cloudLocal.remotePropose', req), ticket = gate.issue();
    // The files are switched into place and the journal says so; the receipt is never written (the process "dies" there).
    const interrupted = failingRenames('receipts', () => applyWith(m, proposal, ticket));
    assert.deepEqual({ state: interrupted.state, code: interrupted.code, written: interrupted.written }, { state: 'failed', code: 'RECOVERY_REQUIRED', written: true });
    assert.equal(m.router.deployments.receipts().length, 0);
    assert.equal((readJson(recordFile(m, req.operationId)) as Any).phase, 'applying', 'recorded before the switch, not ended');
    const file = path.join(m.installed('careful-review'), 'SKILL.md'), mtime = fs.statSync(file).mtimeMs;

    // On wake (a new worker, nothing in memory), the sender asks again: the journal is finished, the receipt recorded once.
    m.restart();
    const status = m.call('cloudLocal.remoteStatus', { operationId: req.operationId });
    assert.deepEqual({ state: status.state, code: status.code, written: status.written, check: status.check.state }, { state: 'verified', code: null, written: true, check: 'verified' });
    assert.equal(applyWith(m, proposal, ticket).receipt.id, status.receipt.id, 'a redelivered apply gets that result');
    assert.equal(m.call('cloudLocal.remotePropose', req).receipt.id, status.receipt.id, 'and so does the request delivered again');
    assert.equal(receiptsFor(m, m.installed('careful-review')).length, 1, 'one receipt');
    assert.equal(fs.statSync(file).mtimeMs, mtime, 'no second write');
    assert.deepEqual(siblings(m), ['careful-review'], 'no staging or backup left behind');
    assert.deepEqual(m.router.deployments.recover(), []);
  } finally { m.close(); }
});

test('a crash before anything was written never resumes on wake', () => {
  const gate = new RemoteWriteController(), m = machine('crash-before', gate.reader());
  gate.open();
  try {
    const item = create(m, 'careful-review'); approve(m, item.id);
    // Proposed, then the worker restarts before the person confirms.
    const req = request(m, item.id), proposal = m.call('cloudLocal.remotePropose', req);
    m.restart();
    const woke = applyWith(m, proposal, gate.issue());
    assert.deepEqual({ state: woke.state, code: woke.code, written: woke.written }, { state: 'expired', code: 'INTERRUPTED', written: false });
    assert.equal(m.call('cloudLocal.remotePropose', req).code, 'INTERRUPTED', 'the same request again is not proposed again');
    assert.equal(m.call('cloudLocal.remoteStatus', { operationId: req.operationId }).code, 'INTERRUPTED');

    // Recorded as started, then the journal write fails (a crash at that point): nothing was staged, so nothing happens later.
    const second = m.call('cloudLocal.remotePropose', request(m, item.id));
    const stopped = failingRenames('journals', () => applyWith(m, second, gate.issue()));
    assert.deepEqual({ state: stopped.state, code: stopped.code, written: stopped.written }, { state: 'expired', code: 'INTERRUPTED', written: false });
    m.restart();
    assert.equal(m.call('cloudLocal.remoteStatus', { operationId: second.operationId }).code, 'INTERRUPTED');
    assert.equal(fs.existsSync(m.installed('careful-review')), false);
    assert.deepEqual(siblings(m), []);
    assert.equal(m.router.deployments.receipts().length, 0);

    // A record changed on disk is never trusted, and never treated as absent.
    const third = m.call('cloudLocal.remotePropose', request(m, item.id));
    const record = readJson(recordFile(m, third.operationId)) as Any;
    writeJson(recordFile(m, third.operationId), { ...record, binding: { ...record.binding, destination: path.join(m.root, 'elsewhere') } });
    assert.equal(applyWith(m, third, gate.issue()).code, 'RECORD_DAMAGED');
    assert.equal(fs.existsSync(m.installed('careful-review')), false);
  } finally { m.close(); }
});

test('a ticket authorizes one write once: reused, stale, cancelled, refused and crashed tickets never authorize another operation', () => {
  const gate = new RemoteWriteController(), m = machine('single-use', gate.reader());
  gate.open();
  const outcome = (r: Any) => ({ state: r.state, code: r.code, written: r.written });
  /** What the worker may leave in the buffer: only tickets the main process issued and still holds, never a value of its own. */
  const slots = () => [...new Int32Array(gate.buffer).slice(1)].filter(v => v !== 0);
  try {
    const names = ['alpha-skill', 'beta-skill', 'gamma-skill', 'delta-skill', 'epsilon-skill', 'zeta-skill', 'eta-skill'];
    const items = Object.fromEntries(names.map(name => { const item = create(m, name); approve(m, item.id); return [name, item]; }));
    const propose = (name: string) => m.call('cloudLocal.remotePropose', request(m, items[name].id));

    // The reported case: two proposals, one ticket. The first write uses it up; the second is refused and writes nothing.
    const first = propose('alpha-skill'), second = propose('beta-skill'), ticket = gate.issue();
    const used = applyWith(m, first, ticket);
    assert.equal(used.state, 'verified');
    assert.equal(gate.reader().holds(ticket), false, 'used up by the write');
    assert.deepEqual(outcome(applyWith(m, second, ticket)), { state: 'denied', code: 'AUTHORIZATION_REVOKED', written: false });
    assert.equal(fs.existsSync(m.installed('beta-skill')), false);
    // The same request delivered again still gets its own result, before and after the main process frees the slot.
    assert.equal(applyWith(m, first, ticket).receipt.id, used.receipt.id);
    gate.revoke(ticket);
    assert.equal(applyWith(m, first, ticket).receipt.id, used.receipt.id);
    assert.equal(receiptsFor(m, m.installed('alpha-skill')).length, 1);

    // The freed slot holds a fresh ticket now: a stale revoke, or the stale ticket presented again, leaves it alone.
    const third = propose('gamma-skill'), fourth = propose('delta-skill'), fresh = gate.issue();
    assert.equal(fresh.slot, ticket.slot, 'the slot was reused');
    gate.revoke(ticket);
    assert.equal(applyWith(m, fourth, ticket).code, 'AUTHORIZATION_REVOKED');
    assert.equal(gate.reader().holds(fresh), true, 'the fresh ticket is untouched');
    assert.deepEqual(slots(), [fresh.ticket]);
    assert.equal(applyWith(m, third, fresh).state, 'verified');
    assert.deepEqual(slots(), [], 'nothing left held, nothing minted');

    // A ticket presented with a call that ends without writing (declined, or refused) is withdrawn with it.
    const declined = propose('epsilon-skill'), forDeclined = gate.issue();
    m.call('cloudLocal.remoteCancel', { operationId: declined.operationId });
    assert.equal(applyWith(m, declined, forDeclined).code, 'CANCELLED');
    assert.equal(gate.reader().holds(forDeclined), false);
    assert.equal(applyWith(m, propose('epsilon-skill'), forDeclined).code, 'AUTHORIZATION_REVOKED');
    const mismatch = propose('epsilon-skill'), forMismatch = gate.issue();
    assert.equal(applyWith(m, mismatch, forMismatch, 'f'.repeat(64)).code, 'INTENT_MISMATCH');
    assert.equal(applyWith(m, propose('epsilon-skill'), forMismatch).code, 'AUTHORIZATION_REVOKED');
    // A ticket the main process withdrew (a failed claim) never comes back, and a fresh one still works.
    const withdrawn = gate.issue(); gate.revoke(withdrawn);
    assert.equal(applyWith(m, propose('epsilon-skill'), withdrawn).code, 'AUTHORIZATION_REVOKED');
    assert.equal(applyWith(m, propose('epsilon-skill'), gate.issue()).state, 'verified');
    assert.deepEqual(slots(), []);

    // A crash after the switch: the ticket was used before the record, so it authorizes nothing else, before or after a restart,
    // while the same operation still answers with its one result.
    const crashing = propose('zeta-skill'), forCrash = gate.issue();
    assert.equal(failingRenames('receipts', () => applyWith(m, crashing, forCrash)).code, 'RECOVERY_REQUIRED');
    assert.equal(gate.reader().holds(forCrash), false);
    const other = propose('eta-skill');
    assert.equal(applyWith(m, other, forCrash).code, 'AUTHORIZATION_REVOKED');
    m.restart();
    const recovered = m.call('cloudLocal.remoteStatus', { operationId: crashing.operationId });
    assert.equal(recovered.state, 'verified');
    assert.equal(applyWith(m, crashing, forCrash).receipt.id, recovered.receipt.id);
    assert.equal(applyWith(m, propose('eta-skill'), forCrash).code, 'AUTHORIZATION_REVOKED');

    // A crash while recording the write, after the ticket was used: nothing staged, the ticket gone, the operation interrupted.
    const unrecorded = propose('eta-skill'), forUnrecorded = gate.issue();
    assert.throws(() => failingRenames('operations', () => applyWith(m, unrecorded, forUnrecorded)), /Simulated crash/);
    assert.equal(gate.reader().holds(forUnrecorded), false);
    m.restart();
    assert.deepEqual(outcome(m.call('cloudLocal.remoteStatus', { operationId: unrecorded.operationId })), { state: 'expired', code: 'INTERRUPTED', written: false });
    assert.equal(applyWith(m, propose('eta-skill'), forUnrecorded).code, 'AUTHORIZATION_REVOKED');
    assert.equal(fs.existsSync(m.installed('eta-skill')), false);
    assert.deepEqual(siblings(m).sort(), ['alpha-skill', 'epsilon-skill', 'gamma-skill', 'zeta-skill']);
    assert.deepEqual(slots(), []);
  } finally { m.close(); }
});

test('a recorded result’s check is the evidence now: a lost, replaced or tampered receipt, a removed copy or a withdrawn approval never reads verified', () => {
  const gate = new RemoteWriteController(), m = machine('evidence', gate.reader());
  gate.open();
  const view = (r: Any) => ({ state: r.state, code: r.code, written: r.written, check: r.check });
  try {
    const item = create(m, 'careful-review'), other = create(m, 'other-skill'); approve(m, item.id); approve(m, other.id);
    const req = request(m, item.id), proposal = m.call('cloudLocal.remotePropose', req);
    const result = applyWith(m, proposal, gate.issue());
    assert.deepEqual(result.check, { state: 'verified', verified: true });
    const unrelated = install(m, other.id);
    assert.equal(unrelated.check.verified, true, 'another skill’s valid, verified receipt');
    const destination = m.installed('careful-review'), skillFile = path.join(destination, 'SKILL.md'), content = fs.readFileSync(skillFile);
    const receiptFile = path.join(m.wb.local, 'receipts', `${result.receipt.id}.json`), receipt = readJson(receiptFile) as Any;
    const status = () => m.call('cloudLocal.remoteStatus', { operationId: req.operationId });

    // The reported case: the receipt and SKILL.md deleted, then a restart.
    fs.rmSync(receiptFile); fs.rmSync(skillFile);
    m.restart();
    const lost = { state: 'verified', code: null, written: true, check: { state: 'unrecorded', verified: false } };
    assert.deepEqual(view(status()), lost, 'the outcome is kept, the evidence is gone');
    assert.deepEqual(view(applyWith(m, proposal, gate.issue())), lost, 'a redelivered apply says the same');
    assert.deepEqual(view(m.call('cloudLocal.remotePropose', req)), lost, 'and so does the request delivered again');
    assert.deepEqual(view(m.call('cloudLocal.remoteCancel', { operationId: req.operationId })), lost);
    assert.equal(fs.existsSync(skillFile), false, 'nothing written again');
    assert.equal(fs.existsSync(receiptFile), false, 'no receipt made up');

    // Each piece of evidence back in turn.
    writeJson(receiptFile, receipt);
    assert.deepEqual(status().check, { state: 'drifted', verified: false }, 'receipt back, SKILL.md still gone');
    fs.writeFileSync(skillFile, content);
    assert.deepEqual(status().check, { state: 'verified', verified: true }, 'both back as recorded');

    // A receipt changed on disk, or replaced by another operation’s or another skill’s: never this operation’s evidence.
    for (const changed of [{ hash: unrelated.receipt.hash }, { planId: unrelated.receipt.planId }, { createdAt: new Date(0).toISOString() }, { previousHash: unrelated.receipt.hash }]) {
      writeJson(receiptFile, { ...receipt, ...changed });
      assert.deepEqual(status().check, { state: 'mismatched', verified: false }, JSON.stringify(changed));
    }
    writeJson(receiptFile, receipt);
    const recordPath = recordFile(m, req.operationId), record = readJson(recordPath) as Any;
    writeJson(recordPath, { ...record, result: { ...record.result, receipt: { ...record.result.receipt, id: unrelated.receipt.id } } });
    assert.deepEqual(status().check, { state: 'mismatched', verified: false }, 'the record pointed at an unrelated valid receipt');
    writeJson(recordPath, { ...record, result: { ...record.result, receipt: { ...record.result.receipt, ...unrelated.receipt } } });
    assert.equal(status().code, 'RECORD_DAMAGED', 'a receipt of another bundle in the record');

    // A tampered result is never trusted: it is damaged, not verified.
    for (const changed of [{ check: null }, { itemId: other.id }, { folder: 'other-skill' }, { message: 'Fine.' }, { code: 'NOT_VERIFIED' }, { state: 'skipped' }, { written: false }, { operationId: opId() }, { receipt: null }]) {
      writeJson(recordPath, { ...record, result: { ...record.result, ...changed } });
      const damaged = status();
      assert.deepEqual({ state: damaged.state, code: damaged.code, check: damaged.check }, { state: 'denied', code: 'RECORD_DAMAGED', check: null }, JSON.stringify(changed));
    }
    const refused = m.call('cloudLocal.remotePropose', request(m, other.id));
    const forged = readJson(recordFile(m, refused.operationId)) as Any;
    writeJson(recordFile(m, refused.operationId), { ...forged, phase: 'done', result: { ...result, operationId: refused.operationId, itemId: other.id, folder: 'other-skill' } });
    assert.equal(m.call('cloudLocal.remoteStatus', { operationId: refused.operationId }).code, 'RECORD_DAMAGED', 'another operation’s success copied into a record');
    writeJson(recordPath, record);
    assert.deepEqual(status().check, { state: 'verified', verified: true });

    // Drift, a withdrawn approval and a newer install each show now; the recorded outcome stays.
    fs.appendFileSync(skillFile, 'Edited here.\n');
    assert.deepEqual(status().check, { state: 'drifted', verified: false });
    fs.writeFileSync(skillFile, content);
    m.wb.unapprove({ id: item.id, revision: item.revision });
    assert.deepEqual(status().check, { state: 'verified', verified: false }, 'the files match, but the revision isn’t approved here now');
    approve(m, item.id);
    assert.deepEqual(status().check, { state: 'verified', verified: true });
    update(m, item.id, 'Second.'); install(m, item.id);
    assert.deepEqual(view(status()), { state: 'verified', code: null, written: true, check: { state: 'superseded', verified: false } });
    assert.equal(receiptsFor(m, destination).length, 2, 'only the local install wrote');
  } finally { m.close(); }
});

test('a remote update whose staging fails before the folder is touched leaves the copy Kiln’s, says so honestly, and a fresh request succeeds', () => {
  const gate = new RemoteWriteController(), m = machine('staging', gate.reader());
  gate.open();
  const outcome = (r: Any) => ({ state: r.state, code: r.code, written: r.written, receipt: r.receipt, check: r.check });
  const write = fs.writeFileSync, rm = fs.rmSync;
  /** Writing SKILL.md into a `.kiln-stage-` folder fails, as a full disk would; with `crash`, removing that stage fails too. */
  function failingStage<T>(action: () => T, crash = false): T {
    fs.writeFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => { if (String(file).includes('.kiln-stage-') && String(file).endsWith('SKILL.md')) throw new Error('Simulated disk full'); return (write as Any)(file, ...rest); }) as typeof fs.writeFileSync;
    if (crash) fs.rmSync = ((file: fs.PathLike, ...rest: unknown[]) => { if (String(file).includes('.kiln-stage-')) throw new Error('Simulated crash'); return (rm as Any)(file, ...rest); }) as typeof fs.rmSync;
    try { return action(); } finally { fs.writeFileSync = write; fs.rmSync = rm; }
  }
  try {
    const item = create(m, 'careful-review'), first = item.revision; approve(m, item.id);
    const installed = install(m, item.id), destination = m.installed('careful-review');
    const verify = () => m.call('cloudLocal.verify', { receiptId: installed.receipt.id });
    const second = update(m, item.id, 'Second version.');
    const prior = { state: 'installed', digest: installed.receipt.hash, revision: first };
    const failedHere = { state: 'failed', code: 'STAGING_FAILED', written: false, receipt: null, check: null };

    const proposal = m.call('cloudLocal.remotePropose', request(m, item.id, { prior }));
    assert.deepEqual(outcome(failingStage(() => applyWith(m, proposal, gate.issue()))), failedHere);
    assert.equal(verify().state, 'verified', 'the copy is still Kiln’s: not superseded');
    assert.equal(receiptsFor(m, destination).length, 1, 'no partial receipt');
    assert.deepEqual(siblings(m), ['careful-review']);
    m.restart();
    assert.deepEqual(outcome(m.call('cloudLocal.remoteStatus', { operationId: proposal.operationId })), failedHere, 'the same after a restart');

    // Interrupted mid-staging with the clean-up failing too: the journal proves the folder untouched, so the answer says nothing
    // was written, and once the stage can be removed it ends the same way.
    const crashed = m.call('cloudLocal.remotePropose', request(m, item.id, { prior }));
    assert.deepEqual(outcome(failingStage(() => applyWith(m, crashed, gate.issue()), true)), { state: 'failed', code: 'RECOVERY_REQUIRED', written: false, receipt: null, check: null });
    assert.equal(siblings(m).length, 2, 'the stage is left for recovery');
    m.restart();
    assert.deepEqual(outcome(m.call('cloudLocal.remoteStatus', { operationId: crashed.operationId })), failedHere);
    assert.deepEqual(siblings(m), ['careful-review'], 'recovery removed this attempt’s stage');
    assert.equal(verify().state, 'verified');

    // A fresh request from a fresh preview updates the owned copy, and rollback stays local.
    const fresh = m.call('cloudLocal.remotePropose', request(m, item.id, { prior }));
    assert.deepEqual({ state: fresh.state, operation: fresh.operation, replaces: fresh.replaces }, { state: 'awaiting-confirmation', operation: 'replace', replaces: { revision: first, digest: installed.receipt.hash } });
    const result = applyWith(m, fresh, gate.issue());
    assert.deepEqual({ state: result.state, revision: result.receipt.revision, previous: result.receipt.previousRevision, check: result.check }, { state: 'verified', revision: second, previous: first, check: { state: 'verified', verified: true } });
    assert.equal(verify().state, 'superseded');
    assert.equal(m.call('cloudLocal.rollback', { receiptId: result.receipt.id, expectState: result.receipt.hash, confirm: true }).state, 'verified');
    assert.match(fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8'), /Do it carefully/);
    assert.deepEqual(m.router.deployments.recover(), []);
  } finally { m.close(); }
});
