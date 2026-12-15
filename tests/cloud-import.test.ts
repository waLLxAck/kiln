import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import { HomeFiles } from '../packages/home/service';
import { bundleDigest, bundleItemKey, openBundle, sealBundle, type BundleContext } from '../packages/cloud/bundles';
import { newLibraryKey } from '../packages/cloud/crypto';
import { revisionHash } from '../packages/domain/content';
import { MAX_ATTACHMENT_BYTES } from '../packages/protocol/limits';
import type { FreezePreview } from '../packages/domain/cloud-local';

// Kiln Cloud phase 2, the local half of manual sync, on isolated machines (each its own library, private folder and home):
// freeze an approved revision on A, seal it with the library key, open it on B, preview, keep as a draft, approve locally, install
// exactly that revision, verify and roll back. No network: the sealed bytes are handed over as the Cloud service would.

let scratch = '';
before(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-cloud-import-')); });
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const ACCOUNT = 'k17account0test01';
const KEY = newLibraryKey();
const skill = (name: string, body = 'Do it carefully.') => `---\nname: ${name}\ndescription: Does ${name} with clear evidence.\n---\n\n# Procedure\n${body}\n`;
const b64 = (text: string | Buffer) => Buffer.from(text).toString('base64');
const code = (expected: string) => (error: unknown) => { assert.equal((error as { code?: string }).code, expected, `expected ${expected}, got ${(error as Error).message}`); return true; };
type Any = any;

function machine(name: string) {
  const root = fs.mkdtempSync(path.join(scratch, `${name}-`)), home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const wb = new Workbench(path.join(root, 'library'), path.join(root, 'private'));
  const router = new Router(wb, { composer: null, describer: null, home: new HomeFiles({ home, privateRoot: path.join(root, 'private-home'), env: {} }) });
  const claude = wb.enroll({ name: 'Claude', root: home, provider: 'claude', scope: 'personal', profile: 'Personal' });
  const call = (method: string, args: unknown = {}): Any => router.call(method, args);
  const installed = (folder: string) => path.join(home, '.claude', 'skills', folder);
  return { root, home, wb, router, claude, call, installed, close: () => wb.close() };
}
type Machine = ReturnType<typeof machine>;
const approve = (m: Machine, id: string) => m.wb.approve({ id, revision: m.wb.getItem(id).revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
const create = (m: Machine, name: string, values: { body?: string; files?: Record<string, string>; title?: string } = {}) =>
  m.wb.create({ title: values.title ?? name, kind: 'skill', content: skill(name, values.body), files: values.files ?? {} });

/** What the main process does to publish: preview, freeze, seal for one release. */
function publish(m: Machine, itemId: string, releaseId: string, options: { acknowledgeFindings?: boolean } = {}) {
  const revision = m.wb.getItem(itemId).revision;
  const preview: FreezePreview = m.call('cloudLocal.previewFreeze', { itemId, revision });
  const frozen = m.call('cloudLocal.freeze', { itemId, revision, expect: preview.digest, acknowledgeFindings: options.acknowledgeFindings ?? false, confirm: true });
  const context: BundleContext = { accountId: ACCOUNT, itemKey: bundleItemKey(frozen.library, frozen.item), releaseId, keyGeneration: 1 };
  return { preview, frozen, context, sealed: sealBundle(frozen.bundle, KEY, context) };
}
/** What the main process does to receive: open with the library key, hand the plain bundle to the worker's private cache. */
const receive = (m: Machine, sent: { sealed: Uint8Array; context: BundleContext }) => m.call('cloudLocal.stage', { bundle: openBundle(sent.sealed, KEY, sent.context), releaseId: sent.context.releaseId });
const keep = (m: Machine, stageId: string) => { const preview = m.call('cloudLocal.previewIncoming', { stageId }); return { preview, kept: m.call('cloudLocal.keepDraft', { stageId, expect: preview.digest, confirm: true }) }; };
const approveReceived = (m: Machine, itemId: string) => m.call('cloudLocal.approve', { itemId, revision: m.wb.getItem(itemId).revision, reviewer: 'tester', note: 'Read the diff and the script.', waivedChecks: 'Reviewed by hand.', confirm: true });
function install(m: Machine, itemId: string) {
  const plan = m.call('cloudLocal.previewInstall', { itemId, revision: m.wb.getItem(itemId).revision, targetId: m.claude.id });
  assert.equal(plan.blocked, null, plan.blocked);
  return m.call('cloudLocal.applyInstall', { planId: plan.planId, expectState: plan.expectedState, confirm: true });
}

test('A freezes exactly one approved revision: unapproved, stale, revoked and unacknowledged requests are refused, nothing names a path', () => {
  const a = machine('freeze');
  try {
    const item = create(a, 'careful-review', { files: { 'scripts/check.sh': b64('#!/bin/sh\necho ok\n'), 'reference.md': b64('# Notes\n') } });
    const first: FreezePreview = a.call('cloudLocal.previewFreeze', { itemId: item.id, revision: item.revision });
    assert.equal(first.ready, false);
    assert.deepEqual(first.blocked.map(b => b.code), ['APPROVAL_REQUIRED']);
    assert.throws(() => a.call('cloudLocal.freeze', { itemId: item.id, revision: item.revision, expect: first.digest, confirm: true }), code('APPROVAL_REQUIRED'));
    // Imported approvals are history, not trust.
    fs.writeFileSync(path.join(a.wb.canonical, 'approvals', '00000000-0000-4000-8000-0000000000aa.json'), JSON.stringify({ schemaVersion: 1, id: '00000000-0000-4000-8000-0000000000aa', itemId: item.id, revision: item.revision, reviewer: 'x', scope: 'x', note: 'x', evidence: [], waivedChecks: 'x', createdAt: new Date().toISOString(), trust: 'imported' }));
    a.wb.refresh();
    assert.equal(a.call('cloudLocal.previewFreeze', { itemId: item.id, revision: item.revision }).ready, false);

    approve(a, item.id);
    const preview: FreezePreview = a.call('cloudLocal.previewFreeze', { itemId: item.id, revision: item.revision });
    assert.equal(preview.ready, true, JSON.stringify(preview.blocked));
    assert.deepEqual(preview.files.map(f => [f.path, f.script]), [['SKILL.md', false], ['reference.md', false], ['scripts/check.sh', true]]);
    assert.equal(preview.totalBytes, preview.files.reduce((s, f) => s + f.size, 0));
    assert.deepEqual({ claude: preview.invocation.claude, codex: preview.invocation.codex }, { claude: true, codex: true });
    assert.equal(preview.library, null, 'a local library has no identity until it is first needed');
    assert.equal(preview.hashVersion, 2);
    assert.throws(() => a.call('cloudLocal.freeze', { itemId: item.id, revision: item.revision, expect: first.digest, confirm: true }), code('PREVIEW_STALE'));
    assert.throws(() => a.call('cloudLocal.freeze', { itemId: item.id, revision: item.revision, expect: preview.digest }), /confirm/i);

    const frozen = a.call('cloudLocal.freeze', { itemId: item.id, revision: item.revision, expect: preview.digest, confirm: true });
    assert.equal(frozen.revision, item.revision, 'the approved revision, under its own hash');
    assert.equal(frozen.bundle.authoring.files['scripts/check.sh'], b64('#!/bin/sh\necho ok\n'));
    assert.match(frozen.library, /^[a-f0-9]{32}$/);
    assert.deepEqual(a.call('cloudLocal.identity'), { library: frozen.library, origin: 'library' }, 'made once, kept in workbench.json');
    assert.equal(a.call('cloudLocal.inventory').library, frozen.library, 'inventories carry the same identity');
    assert.equal(bundleDigest(frozen.bundle), frozen.digest);
    const text = JSON.stringify(frozen);
    for (const leak of [a.root, a.home, os.homedir(), '"author"', '"createdAt"']) assert.equal(text.includes(leak), false, `bundle names ${leak}`);
    // The same revision frozen twice is the same bundle.
    assert.equal(a.call('cloudLocal.freeze', { itemId: item.id, revision: item.revision, expect: preview.digest, confirm: true }).digest, frozen.digest);

    // Approval withdrawn between preview and freeze.
    const again: FreezePreview = a.call('cloudLocal.previewFreeze', { itemId: item.id, revision: item.revision });
    a.wb.unapprove({ id: item.id, revision: item.revision });
    assert.throws(() => a.call('cloudLocal.freeze', { itemId: item.id, revision: item.revision, expect: again.digest, confirm: true }), code('PREVIEW_STALE'));

    // Likely secrets: shown, never removed, and only frozen once acknowledged.
    const keyed = create(a, 'cloud-login', { body: `Sign in with AKIA${'Q'.repeat(16)} then continue.` }); approve(a, keyed.id);
    const flagged: FreezePreview = a.call('cloudLocal.previewFreeze', { itemId: keyed.id, revision: keyed.revision });
    assert.deepEqual(flagged.findings.map(f => [f.kind, f.path, f.line]), [['token', 'SKILL.md', 7]]);
    assert.equal(JSON.stringify(flagged.findings).includes('Q'.repeat(16)), false);
    assert.throws(() => a.call('cloudLocal.freeze', { itemId: keyed.id, revision: keyed.revision, expect: flagged.digest, confirm: true }), code('FINDINGS_NOT_ACKNOWLEDGED'));
    assert.equal(a.call('cloudLocal.freeze', { itemId: keyed.id, revision: keyed.revision, expect: flagged.digest, acknowledgeFindings: true, confirm: true }).bundle.authoring.content.includes('AKIA'), true);

    // Material that never leaves a machine blocks freezing; only an explicit cleaned draft removes it, for review.
    const littered = create(a, 'tidy-notes', { files: { 'Thumbs.db': b64('win'), 'node_modules/pkg/index.js': b64('x'), 'notes.md': b64('# Notes\n') } }); approve(a, littered.id);
    const dirty: FreezePreview = a.call('cloudLocal.previewFreeze', { itemId: littered.id, revision: littered.revision });
    assert.deepEqual(dirty.blocked.map(b => b.code), ['SCRUB_CHANGES_IDENTITY']);
    assert.deepEqual(dirty.scrub.map(c => c.kind === 'file' ? c.path : c.kind), ['Thumbs.db', 'node_modules/pkg/index.js']);
    assert.throws(() => a.call('cloudLocal.freeze', { itemId: littered.id, revision: littered.revision, expect: dirty.digest, confirm: true }), code('SCRUB_CHANGES_IDENTITY'));
    assert.equal(a.wb.getItem(littered.id).revision, littered.revision, 'nothing was changed by previewing or refusing');
    const cleaned = a.call('cloudLocal.saveCleanedDraft', { itemId: littered.id, revision: littered.revision, expect: dirty.digest, confirm: true });
    assert.notEqual(cleaned.revision, littered.revision);
    assert.equal(cleaned.status, 'captured', 'a cleaned draft waits for review like any edit');
    assert.deepEqual(Object.keys(a.wb.getRevision(littered.id).files), ['notes.md']);
    assert.ok(a.wb.approvals().some(x => x.itemId === littered.id && x.revision === littered.revision), 'the original approval stays with the original revision');
    approve(a, littered.id);
    assert.equal(publish(a, littered.id, 'release-tidy').frozen.revision, cleaned.revision);
  } finally { a.close(); }
});

test('B opens the identical verified bundle, keeps it as a draft, approves it locally without publishing, installs, verifies and rolls back', () => {
  const a = machine('a'), b = machine('b');
  try {
    const item = create(a, 'careful-review', { files: { 'scripts/check.sh': b64('#!/bin/sh\necho ok\n') } }); approve(a, item.id);
    const sent = publish(a, item.id, 'release-1');
    assert.equal(bundleDigest(openBundle(sent.sealed, KEY, sent.context)), sent.frozen.digest, 'what B opens is byte for byte what A froze');

    const staged = receive(b, sent);
    assert.equal(staged.item, item.id);
    assert.deepEqual(fs.readdirSync(path.join(b.wb.canonical, 'items')), [], 'staging keeps the bundle out of the library');
    b.call('cloudLocal.identity', { adopt: sent.frozen.library, confirm: true });
    assert.throws(() => b.call('cloudLocal.identity', { adopt: 'f'.repeat(32), confirm: true }), code('LIBRARY_MISMATCH'));

    const preview = b.call('cloudLocal.previewIncoming', { stageId: staged.stageId });
    assert.equal(preview.state, 'new');
    assert.equal(preview.ready, true);
    assert.deepEqual(preview.library, { bundle: sent.frozen.library, local: sent.frozen.library, match: 'same' });
    assert.deepEqual(preview.files.map((f: Any) => [f.path, f.status, f.script]), [['SKILL.md', 'added', false], ['scripts/check.sh', 'added', true]]);
    assert.equal(preview.files[1].after, '#!/bin/sh\necho ok\n', 'scripts are shown in full before anything is kept');
    assert.throws(() => b.call('cloudLocal.keepDraft', { stageId: staged.stageId, expect: 'a'.repeat(64), confirm: true }), code('PREVIEW_STALE'));
    assert.deepEqual(fs.readdirSync(path.join(b.wb.canonical, 'items')), []);

    const kept = b.call('cloudLocal.keepDraft', { stageId: staged.stageId, expect: preview.digest, confirm: true });
    assert.deepEqual({ created: kept.created, status: kept.status, revision: kept.revision }, { created: true, status: 'captured', revision: item.revision });
    const received = b.wb.getRevision(item.id);
    assert.equal(received.hash, item.revision, 'same item ID, same revision hash on both machines');
    assert.equal(received.author, 'Kiln Cloud');
    assert.deepEqual(received.files, a.wb.getRevision(item.id).files);
    assert.equal(b.wb.approvals().length, 0, 'never approved on the way in');
    assert.equal(fs.existsSync(b.installed('careful-review')), false, 'never installed on the way in');
    assert.equal(b.call('cloudLocal.keepDraft', { stageId: staged.stageId, expect: b.call('cloudLocal.previewIncoming', { stageId: staged.stageId }).digest, confirm: true }).changed, false, 'keeping it again changes nothing');

    assert.throws(() => b.call('cloudLocal.previewInstall', { itemId: item.id, revision: item.revision, targetId: b.claude.id }), code('APPROVAL_REQUIRED'));
    const own = create(b, 'own-skill');
    assert.throws(() => b.call('cloudLocal.approve', { itemId: own.id, revision: own.revision, reviewer: 'tester', note: 'x', waivedChecks: 'x', confirm: true }), code('NOT_RECEIVED'));
    assert.throws(() => b.call('cloudLocal.approve', { itemId: item.id, revision: item.revision, reviewer: 'tester', confirm: true }), code('APPROVAL_REASON_REQUIRED'), 'the usual review rules');
    const approval = approveReceived(b, item.id);
    assert.deepEqual({ trust: approval.approval.trust, published: approval.publishedToGitHub, offered: approval.offeredToCloud }, { trust: 'local', published: false, offered: false });
    assert.deepEqual(b.router.publisher.list(), [], 'nothing queued for GitHub');
    const echo: FreezePreview = b.call('cloudLocal.previewFreeze', { itemId: item.id, revision: item.revision });
    assert.deepEqual(echo.received, { releaseId: 'release-1' }, 'publishing it back would only echo the release');

    const plan = b.call('cloudLocal.previewInstall', { itemId: item.id, revision: item.revision, targetId: b.claude.id });
    assert.deepEqual({ location: plan.location, folder: plan.folder, operation: plan.operation, blocked: plan.blocked }, { location: 'claude', folder: 'careful-review', operation: 'create', blocked: null });
    assert.deepEqual(plan.files.map((f: Any) => f.path), ['SKILL.md', 'scripts/check.sh']);
    assert.throws(() => b.call('cloudLocal.applyInstall', { planId: plan.planId, expectState: 'b'.repeat(64), confirm: true }), code('TARGET_DRIFTED'));
    assert.equal(fs.existsSync(b.installed('careful-review')), false, 'a stale expectation writes nothing');
    const applied = b.call('cloudLocal.applyInstall', { planId: plan.planId, expectState: plan.expectedState, confirm: true });
    assert.equal(applied.check.state, 'verified');
    assert.equal(applied.check.verified, true);
    assert.equal(fs.readFileSync(path.join(b.installed('careful-review'), 'SKILL.md'), 'utf8'), skill('careful-review'));
    assert.equal(fs.readFileSync(path.join(b.installed('careful-review'), 'scripts', 'check.sh'), 'utf8'), '#!/bin/sh\necho ok\n');
    assert.equal(b.call('cloudLocal.applyInstall', { planId: plan.planId, expectState: plan.expectedState, confirm: true }).receipt.id, applied.receipt.id, 'a plan is carried out once; asking again returns its receipt');
    assert.equal(b.call('cloudLocal.verify', { receiptId: applied.receipt.id }).state, 'verified');

    // An edit to the installed copy is seen, and rollback refuses to overwrite it.
    const file = path.join(b.installed('careful-review'), 'SKILL.md');
    fs.appendFileSync(file, 'Local note.\n');
    assert.equal(b.call('cloudLocal.verify', { receiptId: applied.receipt.id }).state, 'drifted');
    assert.throws(() => b.call('cloudLocal.rollback', { receiptId: applied.receipt.id, expectState: applied.receipt.hash, confirm: true }), code('TARGET_DRIFTED'));
    fs.writeFileSync(file, skill('careful-review'));
    const rolled = b.call('cloudLocal.rollback', { receiptId: applied.receipt.id, expectState: applied.receipt.hash, confirm: true });
    assert.equal(rolled.state, 'removed', 'a first install rolls back to nothing');
    assert.equal(fs.existsSync(b.installed('careful-review')), false);
    assert.equal(b.call('cloudLocal.verify', { receiptId: applied.receipt.id }).verified, false);
    assert.equal(b.wb.getItem(item.id).revision, item.revision, 'the library keeps the revision');
  } finally { a.close(); b.close(); }
});

test('an update never replaces a local draft or an edited installed copy, and a preview that no longer holds is refused under the lock', () => {
  const a = machine('a'), b = machine('b');
  try {
    const item = create(a, 'careful-review'); approve(a, item.id);
    keep(b, receive(b, publish(a, item.id, 'release-1')).stageId); approveReceived(b, item.id);
    const first = install(b, item.id);

    a.wb.update({ id: item.id, expect: item.revision, summary: 'Second', value: { ...a.wb.authoring(item.id), content: skill('careful-review', 'Second version.'), files: { 'scripts/run.sh': b64('#!/bin/sh\nexit 0\n') } } });
    approve(a, item.id);
    const r2 = a.wb.getItem(item.id).revision;
    const staged = receive(b, publish(a, item.id, 'release-2'));

    // B edited its installed copy meanwhile.
    const copy = path.join(b.installed('careful-review'), 'SKILL.md');
    fs.appendFileSync(copy, 'Edited on B.\n');
    const preview = b.call('cloudLocal.previewIncoming', { stageId: staged.stageId });
    assert.equal(preview.state, 'update');
    assert.deepEqual(preview.files.map((f: Any) => [f.path, f.status, f.script]), [['SKILL.md', 'changed', false], ['scripts/run.sh', 'added', true]]);
    assert.match(preview.files[0].before, /Do it carefully/);
    assert.match(preview.files[0].after, /Second version/);
    const kept = b.call('cloudLocal.keepDraft', { stageId: staged.stageId, expect: preview.digest, confirm: true });
    assert.deepEqual({ revision: kept.revision, status: kept.status }, { revision: r2, status: 'captured' });
    assert.ok(b.wb.approvals().some(x => x.itemId === item.id && x.revision === item.revision), 'the earlier approval stays');
    assert.equal(b.call('cloudLocal.verify', { receiptId: first.receipt.id }).state, 'drifted', 'the installed copy keeps its edit');
    approveReceived(b, item.id);
    const blocked = b.call('cloudLocal.previewInstall', { itemId: item.id, revision: r2, targetId: b.claude.id });
    assert.match(blocked.blocked, /^TARGET_DRIFTED/);
    assert.throws(() => b.call('cloudLocal.applyInstall', { planId: blocked.planId, expectState: blocked.expectedState, confirm: true }), code('TARGET_BLOCKED'));
    assert.match(fs.readFileSync(copy, 'utf8'), /Edited on B\./, 'the edited copy is untouched');

    // An edit to the library's working copy after the preview: saved as a draft first, then nothing is replaced.
    a.wb.update({ id: item.id, expect: r2, summary: 'Third', value: { ...a.wb.authoring(item.id), content: skill('careful-review', 'Third version.') } });
    approve(a, item.id);
    const third = receive(b, publish(a, item.id, 'release-3'));
    const before = b.call('cloudLocal.previewIncoming', { stageId: third.stageId });
    assert.equal(before.state, 'update');
    fs.appendFileSync(path.join(b.wb.itemDir(item.id), 'content.md'), 'Draft line on B.\n');
    assert.throws(() => b.call('cloudLocal.keepDraft', { stageId: third.stageId, expect: before.digest, confirm: true }), code('REVISION_CONFLICT'));
    const draft = b.wb.getItem(item.id);
    assert.notEqual(draft.revision, r2);
    assert.equal(draft.status, 'captured');
    assert.match(b.wb.getRevision(item.id).content, /Draft line on B\./, 'the edit was kept as a draft');
    const conflict = b.call('cloudLocal.previewIncoming', { stageId: third.stageId });
    assert.equal(conflict.state, 'draft-conflict');
    assert.deepEqual(conflict.blocked.map((x: Any) => x.code), ['LOCAL_DRAFT_CONFLICT']);
    assert.match(conflict.files.find((f: Any) => f.path === 'SKILL.md').before, /Draft line on B\./, 'compared against the draft it would displace');
    assert.throws(() => b.call('cloudLocal.keepDraft', { stageId: third.stageId, expect: conflict.digest, confirm: true }), code('LOCAL_DRAFT_CONFLICT'));
    assert.equal(b.wb.getItem(item.id).revision, draft.revision, 'the draft is still current');
  } finally { a.close(); b.close(); }
});

test('Git safeguards and identity: a merge in progress blocks receiving, another library’s item is never replaced', (t) => {
  const a = machine('a'), b = machine('b'), c = machine('c');
  try {
    const item = create(a, 'careful-review'); approve(a, item.id);
    const sent = publish(a, item.id, 'release-1');

    if (spawnSync('git', ['--version']).status !== 0) t.diagnostic('git unavailable: merge check skipped');
    else {
      assert.equal(spawnSync('git', ['init', '-q', b.wb.root]).status, 0);
      fs.writeFileSync(path.join(b.wb.root, '.git', 'MERGE_HEAD'), `${'1'.repeat(40)}\n`);
      const staged = receive(b, sent), preview = b.call('cloudLocal.previewIncoming', { stageId: staged.stageId });
      assert.deepEqual(preview.blocked.map((x: Any) => x.code), ['GIT_CONFLICT']);
      assert.throws(() => b.call('cloudLocal.keepDraft', { stageId: staged.stageId, expect: preview.digest, confirm: true }), code('GIT_CONFLICT'));
      assert.deepEqual(fs.readdirSync(path.join(b.wb.canonical, 'items')), []);
      fs.rmSync(path.join(b.wb.root, '.git', 'MERGE_HEAD'));
      assert.equal(keep(b, staged.stageId).kept.created, true, 'once the merge is finished');
    }

    // C belongs to another Cloud library. A new item may come in (flagged), but an item it already has is never replaced.
    const own = c.call('cloudLocal.identity', { create: true, confirm: true });
    assert.notEqual(own.library, sent.frozen.library);
    const first = receive(c, sent);
    assert.equal(c.call('cloudLocal.previewIncoming', { stageId: first.stageId }).library.match, 'different');
    keep(c, first.stageId); approveReceived(c, item.id);
    a.wb.update({ id: item.id, expect: item.revision, summary: 'Second', value: { ...a.wb.authoring(item.id), content: skill('careful-review', 'Second.') } }); approve(a, item.id);
    const second = receive(c, publish(a, item.id, 'release-2'));
    const preview = c.call('cloudLocal.previewIncoming', { stageId: second.stageId });
    assert.equal(preview.state, 'blocked');
    assert.deepEqual(preview.blocked.map((x: Any) => x.code), ['LIBRARY_MISMATCH']);
    assert.throws(() => c.call('cloudLocal.keepDraft', { stageId: second.stageId, expect: preview.digest, confirm: true }), code('LIBRARY_MISMATCH'));
    assert.equal(c.wb.getItem(item.id).revision, item.revision);

    // A changed cache file is refused.
    const file = path.join(c.wb.local, 'cloud', 'incoming', `${second.stageId}.json`);
    const record = JSON.parse(fs.readFileSync(file, 'utf8')); record.bundle.authoring.title = 'Swapped';
    fs.writeFileSync(file, JSON.stringify(record));
    assert.throws(() => c.call('cloudLocal.previewIncoming', { stageId: second.stageId }), code('BUNDLE_TAMPERED'));
    c.call('cloudLocal.discard', { stageId: second.stageId });
    assert.throws(() => c.call('cloudLocal.previewIncoming', { stageId: second.stageId }), code('STAGE_NOT_FOUND'));
  } finally { a.close(); b.close(); c.close(); }
});

test('a hash-version-1 revision travels under its own version and keeps its identity', () => {
  const a = machine('a'), b = machine('b');
  try {
    const id = '00000000-0000-4000-8000-0000000000c1', at = new Date().toISOString();
    const values = { title: 'Old skill', kind: 'skill' as const, description: 'Written before descriptions were hashed.', tags: ['legacy'], collection: 'Personal', source: '', licence: 'MIT', content: skill('old-skill'), files: { 'notes.md': b64('# Old\n') } };
    const hash = revisionHash(values, 1);
    const file = path.join(a.root, 'legacy.json');
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, items: [{ item: { schemaVersion: 1, id, ...values, status: 'captured', revision: hash, favourite: false, order: 1, createdAt: at, updatedAt: at, deletedAt: null, origin: null }, revisions: [{ schemaVersion: 1, itemId: id, hash, parent: null, createdAt: at, author: 'someone', summary: 'Captured', ...values }] }], approvals: [], trials: [] }));
    a.wb.importLibrary(file); approve(a, id);
    const sent = publish(a, id, 'release-legacy');
    assert.equal(sent.frozen.bundle.hashVersion, 1);
    assert.equal(sent.frozen.revision, hash);
    const { kept } = keep(b, receive(b, sent).stageId);
    assert.equal(kept.revision, hash);
    const stored = JSON.parse(fs.readFileSync(path.join(b.wb.itemDir(id), 'revisions', `${hash}.json`), 'utf8'));
    assert.equal('hashVersion' in stored, false, 'stored as a version-1 revision');
    assert.equal(b.wb.getRevision(id).hash, hash, 'and verifies as one');
    approveReceived(b, id);
    assert.equal(install(b, id).check.verified, true);
  } finally { a.close(); b.close(); }
});

test('export writes verified portable skills that library import reads, unapproved; anything unverifiable is skipped', () => {
  const a = machine('a'), b = machine('b'), d = machine('d');
  try {
    const one = create(a, 'careful-review'); approve(a, one.id);
    const two = create(a, 'safe-deploy', { files: { 'deploy.sh': b64('#!/bin/sh\n') } }); approve(a, two.id);
    const draft = create(a, 'not-approved');
    const staged = [receive(b, publish(a, one.id, 'r1')).stageId, receive(b, publish(a, two.id, 'r2')).stageId];

    const destination = path.join(b.root, 'account-export.json');
    const exported = b.call('cloudLocal.export', { destination, stageIds: staged, confirm: true });
    assert.deepEqual({ exported: exported.exported, skipped: exported.skipped }, { exported: 2, skipped: [] });
    assert.equal(fs.readFileSync(destination, 'utf8').includes(b.root), false, 'no paths in the export');
    assert.throws(() => b.call('cloudLocal.export', { destination, stageIds: staged, confirm: true }), code('FILE_EXISTS'));
    assert.throws(() => b.call('cloudLocal.export', { destination: 'relative.json', stageIds: staged, confirm: true }), code('INVALID_PATH'));

    const result = d.wb.importLibrary(destination);
    assert.equal(result.imported, 2);
    for (const item of [one, two]) {
      const imported = d.wb.getItem(item.id);
      assert.deepEqual({ revision: imported.revision, status: imported.status }, { revision: item.revision, status: 'captured' });
      assert.deepEqual(d.wb.getRevision(item.id).files, a.wb.getRevision(item.id).files);
    }
    assert.equal(d.wb.approvals().length, 0);

    const own = path.join(a.root, 'own-export.json');
    const local = a.call('cloudLocal.export', { destination: own, items: [{ itemId: one.id, revision: one.revision }, { itemId: draft.id, revision: draft.revision }], confirm: true });
    assert.equal(local.exported, 1);
    assert.deepEqual(local.skipped.map((s: Any) => s.itemId), [draft.id]);
  } finally { a.close(); b.close(); d.close(); }
});

test('a skill with a 25 MiB attachment travels between machines; installing it is refused before anything is written, a smaller one installs', () => {
  const a = machine('a'), b = machine('b');
  try {
    const data = randomBytes(MAX_ATTACHMENT_BYTES);
    const item = create(a, 'large-model', { files: { 'assets/model.bin': data.toString('base64') } }); approve(a, item.id);
    const sent = publish(a, item.id, 'release-large');
    assert.ok(sent.sealed.length < MAX_ATTACHMENT_BYTES + 64 * 1024);
    assert.equal(sent.preview.files.find(f => f.path === 'assets/model.bin')!.size, MAX_ATTACHMENT_BYTES);
    const { kept } = keep(b, receive(b, sent).stageId);
    assert.equal(kept.revision, item.revision);
    assert.equal(Buffer.from(b.wb.getRevision(item.id).files['assets/model.bin'], 'base64').equals(data), true);
    approveReceived(b, item.id);

    // An installed folder holds 25 MiB in all, SKILL.md included: shown in the preview, refused before staging.
    const plan = b.call('cloudLocal.previewInstall', { itemId: item.id, revision: item.revision, targetId: b.claude.id });
    assert.match(plan.blocked, /^TARGET_TOO_LARGE/);
    assert.ok(plan.totalBytes > MAX_ATTACHMENT_BYTES);
    assert.throws(() => b.call('cloudLocal.applyInstall', { planId: plan.planId, expectState: plan.expectedState, confirm: true }), code('TARGET_TOO_LARGE'));
    assert.deepEqual(fs.existsSync(path.join(b.home, '.claude', 'skills')) ? fs.readdirSync(path.join(b.home, '.claude', 'skills')) : [], [], 'nothing staged, nothing installed');

    // The largest attachment an installed folder can hold next to its SKILL.md.
    const room = MAX_ATTACHMENT_BYTES - Buffer.byteLength(skill('large-model'));
    const fits = randomBytes(room);
    a.wb.update({ id: item.id, expect: item.revision, summary: 'Fits', value: { ...a.wb.authoring(item.id), files: { 'assets/model.bin': fits.toString('base64') } } }); approve(a, item.id);
    keep(b, receive(b, publish(a, item.id, 'release-fits')).stageId); approveReceived(b, item.id);
    const applied = install(b, item.id);
    assert.equal(applied.check.verified, true);
    assert.equal(fs.readFileSync(path.join(b.installed('large-model'), 'assets', 'model.bin')).equals(fits), true);
  } finally { a.close(); b.close(); }
});

test('the CLI refuses Kiln Cloud routes, like the desktop does for its windows', () => {
  const root = fs.mkdtempSync(path.join(scratch, 'cli-'));
  const run = spawnSync(process.execPath, ['--import', 'tsx', path.join(process.cwd(), 'apps', 'cli', 'main.ts'), '--library', path.join(root, 'library'), '--local', path.join(root, 'private'), 'cloudLocal', 'export', '--input', path.join(root, 'none.json')], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(JSON.parse(run.stderr).error.code, 'UNKNOWN_METHOD');
  assert.equal(fs.existsSync(path.join(root, 'library')), false, 'refused before the library is opened');
  const main = fs.readFileSync(path.join(process.cwd(), 'apps', 'desktop', 'main.ts'), 'utf8');
  assert.match(main, /invariant\(!method\.startsWith\('cloud\.'\) && !method\.startsWith\('cloudLocal\.'\)/, 'the desktop never forwards cloudLocal.* from a window');
});
