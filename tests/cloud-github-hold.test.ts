/**
 * The GitHub hold (packages/domain/cloud-local.ts, docs/KILN_CLOUD_GITHUB_HOLD.md): a skill revision received from Kiln Cloud, and
 * one made from it by turning model invocation on or off, reaches GitHub only through an explicit Publish to GitHub of that exact
 * revision, and is never published back to Kiln Cloud on its own. These tests damage, truncate and remove the private records the
 * hold keeps and check that nothing is released by it.
 *
 * "GitHub" is a bare repository next to the library: pushes are real Git pushes, but local. No network and no Kiln Cloud service.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import { initialiseRepository } from '../packages/git/standard';
import type { FreezePreview } from '../packages/domain/cloud-local';

const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: Does ${name} with clear evidence.\n---\n\n# Procedure\n${body}\n`;
const code = (expected: string) => (error: unknown) => { assert.equal((error as { code?: string }).code, expected, `expected ${expected}, got ${(error as Error).message}`); return true; };
type Held = { itemId: string; revision: string }[];
type Catalog = { holdProblems: string[]; skills: { itemId: string; approved: { revision: string; received: boolean; heldFromGitHub: boolean } | null; received: string[] }[] };

/** This machine's library on "GitHub", and another machine's library that freezes bundles exactly as publishing does. */
function setup() {
  const root = fs.mkdtempSync(path.join(process.env.KILN_TEST_TMP ?? os.tmpdir(), 'kiln-github-hold-'));
  const source = new Workbench(path.join(root, 'source'), path.join(root, 'source-private')), sourceRouter = new Router(source, { composer: null });
  const created = initialiseRepository({ parent: root, name: 'library' }); assert.ok(created.committed, created.message);
  const origin = path.join(root, 'origin.git'); execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', origin]);
  execFileSync('git', ['-C', created.root, 'remote', 'add', 'origin', origin]);
  const wb = new Workbench(created.root, path.join(root, 'private')), router = new Router(wb, { composer: null });
  assert.equal(wb.repositoryState().ready, true);
  const cloud = path.join(wb.local, 'cloud');
  const h = {
    root, wb, router, source, cloud,
    /** Every path GitHub has, one per line. */
    onGitHub() { try { return execFileSync('git', ['-C', origin, 'ls-tree', '-r', '--name-only', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } },
    revisionOnGitHub(itemId: string, revision: string) { return h.onGitHub().split('\n').some(line => line.endsWith(`items/${itemId}/revisions/${revision}.json`)); },
    /** An approved skill on the other machine, received here as a draft (`keepDraft`): nothing approved here yet. */
    receive(name: string, body = 'Read every changed line.') {
      const item = source.create({ title: name, kind: 'skill', content: skill(name, body) });
      source.approve({ id: item.id, revision: item.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
      const preview = sourceRouter.call('cloudLocal.previewFreeze', { itemId: item.id, revision: item.revision }) as { digest: string };
      const { bundle } = sourceRouter.call('cloudLocal.freeze', { itemId: item.id, revision: item.revision, expect: preview.digest, acknowledgeFindings: false, confirm: true }) as { bundle: unknown };
      const { stageId } = router.call('cloudLocal.stage', { bundle, releaseId: 'release-1' }) as { stageId: string };
      const incoming = router.call('cloudLocal.previewIncoming', { stageId }) as { digest: string };
      router.call('cloudLocal.keepDraft', { stageId, expect: incoming.digest, confirm: true });
      return { id: item.id, revision: item.revision };
    },
    approveReceived(itemId: string) {
      router.call('cloudLocal.approve', { itemId, revision: wb.getItem(itemId).revision, reviewer: 'Local user', note: 'Reviewed', waivedChecks: 'Reviewed the files.', confirm: true });
    },
    /** An ordinary skill of this library, approved through the router as the Approve button does. */
    own(name: string) {
      const item = wb.create({ title: name, kind: 'skill', content: skill(name, 'Check the plan first.') });
      router.call('approvals.approve', { id: item.id, revision: item.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
      return item;
    },
    held: () => (router.call('approvals.githubHeld') as Held).map(x => `${x.itemId}:${x.revision}`).sort(),
    catalog: () => router.call('cloudLocal.catalog') as unknown as Catalog,
    jobs: () => router.publisher.list(),
    close() { source.close(); wb.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
  return h;
}
const holdFile = (cloud: string, itemId: string, revision: string) => path.join(cloud, 'github-holds', itemId, `${revision}.json`);

test('a damaged received file holds a received skill and its flag change back from GitHub (the reproduction)', async () => {
  const h = setup();
  try {
    const item = h.receive('careful-review');
    h.approveReceived(item.id);
    fs.writeFileSync(path.join(h.cloud, 'received.json'), '{');
    const flipped = h.router.call('skills.invocation', { itemId: item.id, model: false }) as { revision: string; approval: string };
    assert.equal(flipped.approval, 'carried');
    await h.router.publisher.idle();
    assert.deepEqual(h.jobs(), [], 'no commit or push was queued');
    assert.equal(h.onGitHub().includes(item.id), false, 'not on GitHub');
    assert.deepEqual(h.held(), [`${item.id}:${item.revision}`, `${item.id}:${flipped.revision}`].sort());
    const catalog = h.catalog(), row = catalog.skills.find(s => s.itemId === item.id)!;
    assert.equal(row.approved?.heldFromGitHub, true);
    assert.ok(catalog.holdProblems.some(p => p.includes('received.json')), 'the damaged file is reported, not reset');
    assert.equal(fs.readFileSync(path.join(h.cloud, 'received.json'), 'utf8'), '{', 'the damaged file is left as it was');
  } finally { h.close(); }
});

test('the hold is recorded before the received revision enters the library; losing every private record still holds it', async () => {
  const h = setup();
  try {
    // A hold that can't be recorded stops the receive before the library changes.
    fs.mkdirSync(h.cloud, { recursive: true }); fs.writeFileSync(path.join(h.cloud, 'github-holds'), 'not a folder');
    assert.throws(() => h.receive('blocked-skill'));
    assert.equal(h.wb.listItems().some(i => i.title === 'blocked-skill'), false, 'nothing was taken in');
    fs.rmSync(path.join(h.cloud, 'github-holds'));

    const item = h.receive('careful-review');
    assert.ok(fs.existsSync(holdFile(h.cloud, item.id, item.revision)), 'a hold record per revision');
    h.approveReceived(item.id);
    // The receipt is lost (a failed or partial write after the library changed, or the files deleted): still held.
    fs.rmSync(h.cloud, { recursive: true, force: true });
    const flipped = h.router.call('skills.invocation', { itemId: item.id, model: false }) as { revision: string };
    // The flag change's own record is lost too.
    fs.rmSync(path.join(h.cloud, 'github-holds'), { recursive: true, force: true });
    h.router.call('approvals.unapprove', { id: item.id, revision: flipped.revision });
    h.router.call('approvals.approve', { id: item.id, revision: flipped.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
    // Turning it back on makes the received revision current again, approved by carrying.
    const back = h.router.call('skills.invocation', { itemId: item.id, model: true }) as { revision: string; approval: string };
    assert.equal(back.revision, item.revision);
    await h.router.publisher.idle();
    assert.deepEqual(h.jobs(), [], 'no commit or push was queued');
    assert.equal(h.onGitHub().includes(item.id), false);
    assert.deepEqual(h.held(), [`${item.id}:${item.revision}`, `${item.id}:${flipped.revision}`].sort());
  } finally { h.close(); }
});

test('damaged, truncated and swapped hold records hold; ordinary approvals still reach GitHub', async () => {
  const h = setup();
  try {
    const item = h.receive('careful-review');
    h.approveReceived(item.id);
    const flipped = h.router.call('skills.invocation', { itemId: item.id, model: false }) as { revision: string };
    const record = holdFile(h.cloud, item.id, flipped.revision), text = fs.readFileSync(record, 'utf8');
    const invalidParent = JSON.stringify({ ...JSON.parse(text), from: null, released: { at: new Date().toISOString() } });
    for (const damaged of ['{', text.slice(0, Math.floor(text.length / 2)), JSON.stringify({ ...JSON.parse(text), revision: 'a'.repeat(64) }), invalidParent, '']) {
      fs.writeFileSync(record, damaged);
      assert.ok(h.held().includes(`${item.id}:${flipped.revision}`), `held with a record of ${JSON.stringify(damaged.slice(0, 20))}`);
      assert.ok(h.catalog().holdProblems.length > 0, 'reported');
    }
    // Both legacy files damaged as well.
    fs.writeFileSync(path.join(h.cloud, 'received.json'), '{"schemaVersion":1,"entr');
    fs.writeFileSync(path.join(h.cloud, 'github-hold.json'), 'null');
    h.router.call('approvals.unapprove', { id: item.id, revision: flipped.revision });
    h.router.call('approvals.approve', { id: item.id, revision: flipped.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });

    const own = h.own('plan-first');
    await h.router.publisher.idle();
    const jobs = h.jobs();
    assert.deepEqual(jobs.map(j => [j.itemId, j.status, j.error ?? '']), [[own.id, 'done', '']], 'only the ordinary approval was published');
    assert.ok(h.revisionOnGitHub(own.id, own.revision), 'the ordinary approval is on GitHub');
    assert.equal(h.onGitHub().includes(item.id), false, 'the received skill is not');
  } finally { h.close(); }
});

test('approving another revision of a received skill does not carry the held revisions to GitHub', async () => {
  const h = setup();
  try {
    const item = h.receive('careful-review');
    h.approveReceived(item.id);
    const flipped = h.router.call('skills.invocation', { itemId: item.id, model: false }) as { revision: string };
    // The person rewrites it here and approves their own revision: that one goes to GitHub, the received ones stay here.
    const r = h.wb.getRevision(item.id);
    const edited = h.wb.update({ id: item.id, expect: flipped.revision, summary: 'Rewritten here', value: { title: r.title, kind: r.kind, description: r.description, tags: r.tags, collection: r.collection, source: r.source, licence: r.licence, content: skill('careful-review', 'My own procedure, rewritten.'), files: r.files } });
    h.router.call('approvals.approve', { id: item.id, revision: edited.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
    await h.router.publisher.idle();
    const [job] = h.jobs();
    assert.equal(job.status, 'done', job.error);
    assert.ok(h.revisionOnGitHub(item.id, edited.revision));
    assert.equal(h.revisionOnGitHub(item.id, item.revision), false, 'the received revision is not on GitHub');
    assert.equal(h.revisionOnGitHub(item.id, flipped.revision), false, 'nor its flag change');
    const approvals = h.onGitHub().split('\n').filter(l => l.includes('/approvals/'));
    const received = h.wb.approvals().filter(a => a.itemId === item.id && a.revision !== edited.revision).map(a => a.id);
    assert.equal(received.length, 2);
    for (const id of received) assert.equal(approvals.some(l => l.endsWith(`${id}.json`)), false, 'nor their approvals');
  } finally { h.close(); }
});

test('Publish to GitHub releases exactly the chosen revision, even with damaged hold records', async () => {
  const h = setup();
  try {
    const item = h.receive('careful-review');
    h.approveReceived(item.id);
    const flipped = h.router.call('skills.invocation', { itemId: item.id, model: false }) as { revision: string };
    fs.writeFileSync(path.join(h.cloud, 'received.json'), '{');
    fs.writeFileSync(path.join(h.cloud, 'github-hold.json'), '{');
    fs.writeFileSync(holdFile(h.cloud, item.id, flipped.revision), '{');
    assert.throws(() => h.router.call('approvals.publishGitHub', { itemId: item.id, revision: flipped.revision }), 'the choice must be confirmed');
    h.router.call('approvals.publishGitHub', { itemId: item.id, revision: flipped.revision, confirm: true });
    await h.router.publisher.idle();
    const [job] = h.jobs();
    assert.equal(job.status, 'done', job.error);
    assert.ok(h.revisionOnGitHub(item.id, flipped.revision), 'the chosen revision is on GitHub');
    assert.equal(h.revisionOnGitHub(item.id, item.revision), false, 'the received revision it came from is not');
    assert.deepEqual(h.held(), [`${item.id}:${item.revision}`], 'only the chosen revision is released');
    const kept = fs.readdirSync(path.dirname(holdFile(h.cloud, item.id, flipped.revision))).filter(n => n.includes('.damaged-'));
    assert.equal(kept.length, 1, 'the damaged record is kept aside, not overwritten');
    assert.equal(fs.readFileSync(path.join(h.cloud, 'received.json'), 'utf8'), '{', 'damaged legacy files are left as they were');
    // Releasing the received revision as well publishes it too.
    h.router.call('approvals.publishGitHub', { itemId: item.id, revision: item.revision, confirm: true });
    await h.router.publisher.idle();
    assert.ok(h.revisionOnGitHub(item.id, item.revision));
    assert.deepEqual(h.held(), []);
  } finally { h.close(); }
});

test('a flag change of a received draft is held when it is approved the ordinary way', async () => {
  const h = setup();
  try {
    const item = h.receive('careful-review');
    // Not approved here: the flag change is a draft.
    const flipped = h.router.call('skills.invocation', { itemId: item.id, model: false }) as { revision: string; approval: string };
    assert.equal(flipped.approval, 'draft');
    h.router.call('approvals.approve', { id: item.id, revision: flipped.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
    // Installing approves on the way too.
    await h.router.publisher.idle();
    assert.deepEqual(h.jobs(), []);
    assert.equal(h.onGitHub().includes(item.id), false);
    assert.deepEqual(h.held(), [`${item.id}:${flipped.revision}`]);
  } finally { h.close(); }
});

test('received revisions and their flag changes are never offered back to Kiln Cloud, whatever happened to the records', () => {
  const h = setup();
  try {
    const item = h.receive('careful-review');
    h.approveReceived(item.id);
    const flipped = h.router.call('skills.invocation', { itemId: item.id, model: false }) as { revision: string };
    const preview = (revision: string) => h.router.call('cloudLocal.previewFreeze', { itemId: item.id, revision }) as FreezePreview;
    assert.deepEqual(preview(item.revision).received, { releaseId: 'release-1' });
    assert.ok(preview(flipped.revision).received, 'the flag change came from Kiln Cloud as well');
    fs.writeFileSync(path.join(h.cloud, 'received.json'), '{');
    fs.rmSync(path.join(h.cloud, 'github-holds'), { recursive: true, force: true });
    assert.ok(preview(item.revision).received, 'still known as received');
    assert.ok(preview(flipped.revision).received);
    const row = h.catalog().skills.find(s => s.itemId === item.id)!;
    assert.equal(row.approved?.revision, flipped.revision);
    assert.equal(row.approved?.heldFromGitHub, true);
    // An ordinary skill is not affected.
    const own = h.own('plan-first');
    assert.equal((h.router.call('cloudLocal.previewFreeze', { itemId: own.id, revision: own.revision }) as FreezePreview).received, null);
    assert.equal(h.catalog().skills.find(s => s.itemId === own.id)?.approved?.heldFromGitHub, false);
  } finally { h.close(); }
});

test('holds and releases recorded before this change are still honoured', async () => {
  const h = setup();
  try {
    const item = h.receive('careful-review');
    h.approveReceived(item.id);
    const second = h.receive('second-skill');
    h.approveReceived(second.id);
    // As an earlier build kept them: received.json and github-hold.json only.
    fs.rmSync(path.join(h.cloud, 'github-holds'), { recursive: true, force: true });
    const at = new Date().toISOString();
    fs.writeFileSync(path.join(h.cloud, 'received.json'), JSON.stringify({ schemaVersion: 1, entries: { [`${item.id}:${item.revision}`]: { releaseId: 'release-1', receivedAt: at }, [`${second.id}:${second.revision}`]: { releaseId: null, receivedAt: at } } }));
    fs.writeFileSync(path.join(h.cloud, 'github-hold.json'), JSON.stringify({ schemaVersion: 1, derived: {}, released: { [`${second.id}:${second.revision}`]: { at } } }));
    assert.deepEqual(h.held(), [`${item.id}:${item.revision}`]);
    assert.deepEqual(h.catalog().holdProblems, []);
    assert.throws(() => h.router.call('approvals.publishGitHub', { itemId: item.id, revision: 'b'.repeat(64), confirm: true }), code('APPROVAL_REQUIRED'));
  } finally { h.close(); }
});

test('releasing a parent never releases an invocation change, even after losing its record', async () => {
  const h = setup();
  try {
    const item = h.receive('exact-only');
    h.approveReceived(item.id);
    h.router.call('approvals.publishGitHub', { itemId: item.id, revision: item.revision, confirm: true });
    await h.router.publisher.idle();
    const next = h.router.call('skills.invocation', { itemId: item.id, model: false }) as { revision: string };
    fs.unlinkSync(holdFile(h.cloud, item.id, next.revision));
    h.router.call('approvals.unapprove', { id: item.id, revision: next.revision });
    h.router.call('approvals.approve', { id: item.id, revision: next.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
    await h.router.publisher.idle();
    assert.equal(h.revisionOnGitHub(item.id, item.revision), true);
    assert.equal(h.revisionOnGitHub(item.id, next.revision), false);
    assert.deepEqual(h.held(), [`${item.id}:${next.revision}`]);
    assert.equal(h.jobs().length, 1);
  } finally { h.close(); }
});

test('a queued snapshot and its retry recheck the consent of every historical revision before committing', async () => {
  const h = setup();
  try {
    const item = h.receive('queued-review');
    h.approveReceived(item.id);
    // Simulate an earlier local release whose push never ran. A new, genuinely rewritten revision may publish normally.
    h.router.cloudLocal.releaseGitHubHold(item.id, item.revision);
    const r = h.wb.getRevision(item.id);
    const edit = h.wb.update({ id: item.id, expect: item.revision, value: { title: r.title, kind: 'skill', content: skill('queued-review', 'Rewritten here.') } });
    h.router.call('approvals.approve', { id: item.id, revision: edit.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'ok' });
    const [job] = h.jobs();
    const record = holdFile(h.cloud, item.id, item.revision);
    const released = JSON.parse(fs.readFileSync(record, 'utf8'));
    fs.writeFileSync(record, JSON.stringify({ ...released, released: { at: '' } }));
    await h.router.publisher.idle();
    assert.equal(job.status, 'failed');
    assert.match(job.error!, /held back from GitHub/);
    assert.equal(job.commit, '');
    h.router.publisher.retry(job.id);
    await h.router.publisher.idle();
    assert.equal(job.status, 'failed');
    assert.equal(h.onGitHub().includes(item.id), false);
    h.router.call('approvals.publishGitHub', { itemId: item.id, revision: item.revision, confirm: true });
    await h.router.publisher.idle();
    assert.equal(h.revisionOnGitHub(item.id, item.revision), true);
  } finally { h.close(); }
});

test('a long GitHub queue keeps interrupted approvals visible and checks a held revision on retry', async () => {
  const h = setup();
  try {
    const item = h.receive('long-queue');
    h.approveReceived(item.id);
    const jobs = path.join(h.wb.local, 'publish', 'jobs');
    const first = crypto.randomUUID();
    for (let i = 0; i < 105; i++) {
      const id = i === 0 ? first : crypto.randomUUID();
      const job = { id, itemId: item.id, revision: item.revision, action: 'approve', title: 'Test', message: '', composer: '', commit: '', status: i < 2 ? 'queued' : 'done', startedAt: new Date(i * 1000).toISOString() };
      fs.writeFileSync(path.join(jobs, id + '.json'), JSON.stringify(job));
    }
    const router = new Router(h.wb, { composer: null });
    assert.equal(router.publisher.list().filter(j => j.status === 'failed').length, 2);
    const retry = router.publisher.retry(first);
    assert.ok(router.publisher.list().some(j => j.id === first && j.status === 'queued'));
    await router.publisher.idle();
    assert.match(retry.error!, /held back from GitHub/);
    assert.equal(retry.commit, '');
    assert.equal(h.onGitHub().includes(item.id), false);
  } finally { h.close(); }
});
