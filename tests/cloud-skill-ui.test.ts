import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SyncView } from '../packages/cloud/sync';
import { desk, guideState, mini, rule, self, skill } from './guide-ui-fixture';

(globalThis as { window?: unknown }).window ??= {};
const { ApprovalChoices, approveRevision, defaultAction, guideProblem, offlineApproval } = await import('../apps/desktop/src/CloudSkillApproval');
const { CloudSkillScope, RemovalChoices } = await import('../apps/desktop/src/CloudSkillScope');

function fixture() {
  const guide = guideState(), row = skill('review', 'Review', 'both');
  row.local!.revision = 'd'.repeat(64);
  const view: SyncView = { status: 'ready', access: 'active', readOnly: false, reason: '', error: '', rows: [row], queue: [],
    library: { identity: 'library', adoptable: [], unavailable: 0 }, usage: null, github: false, holdWarnings: 0, targets: [], refreshedAt: 1 };
  const item = { kind: 'skill' as const, id: row.itemId, revision: row.local!.revision };
  return { guide, row, view, item, displayed: { guide, row, library: view.library.identity } };
}

test('an exact verified shared draft only needs local approval, which sync may then install and which ends a customization of it, preserving the follow choice and GitHub hold', async () => {
  const { guide, view, row, item, displayed } = fixture();
  row.local!.approved = null;
  row.local!.receivedRevisions = [item.revision];
  row.cloud.current!.revision = item.revision;
  row.follow = true;
  guide.rules.review.variants[self] = { base: 'old', revision: 'custom' };
  const render = () => renderToStaticMarkup(createElement(ApprovalChoices, {
    guide, row, choice: { action: defaultAction(guide, item.id), ids: [self] }, choose() {},
  }));
  assert.match(render(), /Approve it here without publishing again[^]*follows the shared version again instead of its customization/);
  assert.doesNotMatch(render(), /radio|Update Core|Customize for/);
  const writes: unknown[] = [];
  Object.assign(window, { kiln: { async call(name: string, args: unknown) {
    if (name === 'cloudSync.state') return view;
    if (name === 'cloudGuide.state') return guide;
    writes.push([name, args]);
    throw new Error('OFFLINE');
  } } });
  const approved = await approveRevision(item, displayed, { action: 'customize', ids: [] }, async () => writes.push('local'), assert.fail);
  // The approval stands even when sync couldn't be told: the note says the customization is still there.
  assert.deepEqual(writes, ['local', ['cloudGuide.afterApproval', { itemId: item.id, revision: item.revision, action: 'receive', version: guide.version, confirm: true }]]);
  assert.equal(approved.note, ' This machine still has its customization, because Kiln Cloud couldn’t be updated. Use Manage in Machines to follow the shared version.');
  // Once Kiln Cloud reports the customization is gone, the note confirms it.
  Object.assign(window, { kiln: { async call(name: string) {
    if (name === 'cloudSync.state') return view;
    if (name === 'cloudGuide.state') return guide;
    return { ...guide, rules: { ...guide.rules, review: { ...guide.rules.review, variants: {} } } };
  } } });
  const cleared = await approveRevision(item, displayed, { action: 'customize', ids: [] }, async () => {}, assert.fail);
  assert.equal(cleared.note, ' This machine follows the shared version again.');
  row.cloud.current!.readable = false;
  assert.doesNotMatch(render(), /without publishing again/);
});

test('approval keeps local preferences, shared assignments and customizations separate', () => {
  const { guide, row } = fixture();
  const render = (action = defaultAction(guide, row.itemId)) => renderToStaticMarkup(createElement(ApprovalChoices, {
    guide, row, choice: { action, ids: [self] }, choose() {},
  }));
  assert.equal(defaultAction(guide, 'brand-new'), 'core');
  assert.equal(defaultAction(guide, 'private'), 'local');
  assert.equal(defaultAction(guide, 'review'), 'publish');
  assert.match(render(), /aria-label="Update Core"[^>]*checked=""/);
  assert.match(render(), /Customize for this machine/);
  guide.rules.review = rule({ scope: 'selected', included: [self, desk] });
  assert.match(render(), /aria-label="Update shared version"[^>]*checked=""/);
  guide.rules.review.variants[self] = { base: 'abc', revision: 'def' };
  assert.match(render(), /aria-label="Customize for this machine"[^>]*checked=""/);
  guide.rules.review.scope = 'removed';
  assert.match(render(), /aria-label="Local only"[^>]*checked=""/);
  delete guide.rules.review;
  assert.match(render(), /aria-label="Update Core"[^>]*checked=""/);
  row.cloud.state = 'none';
  assert.match(render(), /aria-label="Core"[^>]*checked=""/);
  assert.match(render('selected'), /Desktop.*Offline/);
});

test('Core is published immediately but installation waits. Shared updates preserve scope, and private choices stay private', async () => {
  const { guide, view, item, displayed } = fixture();
  delete guide.rules.review;
  const writes: unknown[] = [];
  Object.assign(window, { kiln: { async call(name: string, args: unknown) {
    if (name === 'cloudSync.state') return view;
    if (name === 'cloudGuide.state') return guide;
    assert.equal(name, 'cloudGuide.afterApproval');
    writes.push(args);
    return { ...guide, pending: writes.length === 1 ? [item.id] : [] };
  } } });
  for (const action of ['core', 'publish', 'customize', 'local'] as const) {
    if (action === 'publish') guide.rules.review = rule({ scope: 'selected', included: [desk] });
    if (action === 'local') delete guide.rules.review;
    const { note } = await approveRevision(item, displayed, { action, ids: [self] }, async () => {}, assert.fail);
    assert.deepEqual(writes.at(-1), { action, itemId: item.id, revision: item.revision, version: 4, confirm: true });
    if (action === 'core') assert.match(note, /Saved to Core.*sync from Machines/);
    if (action === 'local') assert.match(note, /Kept out/);
  }
});

test('offline approval turns off cached legacy publication first, and a failed unfollow stops approval', async () => {
  const { row, view, item, displayed } = fixture();
  row.follow = true;
  const calls: string[] = [];
  let fail = false;
  Object.assign(window, { kiln: { async call(name: string) {
    if (name === 'cloudSync.state') return view;
    if (name === 'cloudGuide.state') return displayed.guide;
    calls.push(name);
    if (fail) throw new Error('Could not change publishing');
  } } });
  const local = async () => { calls.push('local'); };
  await offlineApproval(item.id)(local);
  assert.deepEqual(calls, ['cloudSync.follow', 'local']);
  fail = true;
  await assert.rejects(approveRevision(item, displayed, { action: 'customize', ids: [] }, local, assert.fail), /Could not change/);
  assert.deepEqual(calls, ['cloudSync.follow', 'local', 'cloudSync.follow']);
});

test('approval awaits unfollow and sends only the exact revision, selected machine IDs and reviewed version', async () => {
  const { guide, view, row, item, displayed } = fixture();
  delete guide.rules.review;
  row.follow = true;
  const writes: string[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  Object.assign(window, { kiln: { async call(name: string, args: unknown) {
    if (name === 'cloudSync.state') return view;
    if (name === 'cloudGuide.state') return guide;
    writes.push(name);
    if (name === 'cloudSync.follow') {
      assert.deepEqual(args, { itemId: 'review', follow: false });
      await wait;
    } else {
      assert.deepEqual(args, { itemId: 'review', revision: item.revision, action: 'selected', deviceIds: [desk], version: 4, confirm: true });
      return guide;
    }
  } } });
  const running = approveRevision(item, displayed, { action: 'selected', ids: [desk] }, async () => { writes.push('local'); return 'ok'; }, assert.fail);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(writes, ['cloudSync.follow']);
  release();
  assert.equal((await running).value, 'ok');
  assert.deepEqual(writes, ['cloudSync.follow', 'local', 'cloudGuide.afterApproval']);
});

test('stale approvals stop, access loss after local approval and partial failures never report Cloud success', async () => {
  const { guide, view, item, displayed } = fixture();
  let current = { ...guide, version: 7 }, approved = 0, sent = 0;
  const errors: string[] = [];
  const submit = (local: () => Promise<void>) => approveRevision(item, displayed, { action: 'publish', ids: [] }, local, e => errors.push(e));
  Object.assign(window, { kiln: { async call(name: string) {
    if (name === 'cloudSync.state') return view;
    if (name === 'cloudGuide.state') return current;
    sent++;
    return { ...guide, outcomes: [{ itemId: item.id, ok: false, detail: 'Review edited copies' }] };
  } } });
  await assert.rejects(submit(async () => { approved++; }), /changed/);
  assert.equal(approved, 0);
  current = guide;
  const lost = await submit(async () => { approved++; current = { ...guide, thisDeviceId: 'other' }; });
  assert.equal(sent, 0);
  assert.equal(lost.note, '');
  current = guide;
  const partial = await submit(async () => { approved++; });
  assert.equal(partial.note, '');
  assert.equal(approved, 2);
  assert.equal(sent, 1);
  assert.match(errors[0], /Approved on this machine.*changed/);
  assert.match(errors[1], /Review edited copies/);
  await submit(async () => { view.library.identity = 'another library'; });
  assert.equal(sent, 1);
  assert.match(errors[2], /Approved on this machine.*changed/);
});

test('Core removal discloses affected machines, preserved variants and only two choices', () => {
  const { guide } = fixture();
  guide.rules.review = rule({ excluded: [mini], variants: { [desk]: { base: 'abc', revision: 'def' } } });
  const html = renderToStaticMarkup(createElement(RemovalChoices, { guide, itemId: 'review', choice: 'removeCore', choose() {} }));
  assert.equal(html.match(/type="radio"/g)?.length, 2);
  assert.match(html, /Remove from this machine/);
  assert.match(html, /Remove from Core/);
  assert.match(html, /2 machines affected. 1 customized version preserved/);
  assert.match(html, /Desktop.*Customized copy stays/);
  assert.doesNotMatch(html, /Mac mini/);
});

test('scope remains inspectable with read-only access, while changed versions and stale access block writes', () => {
  const { row, guide, view } = fixture();
  guide.rules.review.variants[self] = { base: 'bbbbbbbb', revision: 'cccccccc' };
  const html = renderToStaticMarkup(createElement(CloudSkillScope, {
    guide, row, view: { ...view, readOnly: true }, onHistory() {}, onClose() {}, async onDone() {},
  }));
  assert.match(html, /read-only/);
  assert.match(html, /disabled="">Return to Core/);
  assert.match(html, /View history/);
  assert.match(html, /bbbbbbbb/);
  assert.equal(guideProblem(guide, { ...view, error: 'Offline' }), 'Offline');
});

test('an approval the guide can only publish from its own review opens that review with the chosen machines, not an error', async () => {
  const { guide, view, item, displayed } = fixture();
  delete guide.rules.review;
  const reviews: unknown[] = [], problems: string[] = [];
  Object.assign(window, { kiln: { async call(name: string) {
    if (name === 'cloudSync.state') return view;
    if (name === 'cloudGuide.state') return guide;
    assert.equal(name, 'cloudGuide.afterApproval');
    return { ...guide, outcomes: [{ itemId: item.id, title: 'Review', ok: false, review: 'publish',
      detail: 'Review scripts and executable files before publishing it.' }] };
  } } });
  const publish = async (request: unknown) => { reviews.push(request); };
  const { note } = await approveRevision(item, displayed, { action: 'selected', ids: [self, desk] }, async () => {}, p => problems.push(p), publish);
  assert.deepEqual(reviews, [{ itemId: item.id, reason: 'Review scripts and executable files before publishing it.',
    choice: { action: 'selected', deviceIds: [self, desk] } }]);
  assert.match(note, /check its files and publish it/);
  assert.equal(problems.length, 0);
  // Any other refusal is still reported.
  Object.assign(window, { kiln: { async call(name: string) {
    if (name === 'cloudSync.state') return view;
    if (name === 'cloudGuide.state') return guide;
    return { ...guide, outcomes: [{ itemId: item.id, title: 'Review', ok: false, detail: 'Resolve the Cloud versions before publishing.' }] };
  } } });
  await approveRevision(item, displayed, { action: 'core', ids: [self] }, async () => {}, p => problems.push(p), publish);
  assert.equal(reviews.length, 1);
  assert.match(problems[0], /Resolve the Cloud versions before publishing/);
});
