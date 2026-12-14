/**
 * Sync here (packages/cloud/sync.ts) on one desktop with the real worker and Convex functions (tests/cloud-sync-desk.ts):
 * - a title-only change, approved and published, never rewrites a copy that already holds exactly its files;
 * - with two personal locations of one kind (two homes), it installs only where exactly chosen: never the first of them, never
 *   another in place of one that is gone or now points elsewhere, and never after the choice changed since the preview.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SAME_FILES } from '../packages/cloud/sync';
import { agentsCopy, approve, code, desk, edit, publish, skill, syncHere, type Preview, type Results } from './cloud-sync-desk';

const receiptCount = (local: string) => fs.readdirSync(path.join(local, 'receipts')).filter(f => f.endsWith('.json')).length;

test('a title-only change, approved and published, leaves an installed copy with exactly its files, folder and receipt as they are', { timeout: 120_000 }, async () => {
  let id = '';
  const d = await desk(wb => { id = wb.create({ title: 'QA one', kind: 'skill', content: skill('qa-one', 'One.') }).id; approve(wb, id); });
  try {
    await publish(d, id);
    await d.call('cloudSync.wanted', { itemId: id, locations: ['agents'] });
    assert.deepEqual((await syncHere(d, [id])).results.map(r => r.state), ['installed']);
    const file = path.join(agentsCopy(d.home, 'qa-one'), 'SKILL.md'), before = fs.statSync(file), receipt = d.row(id).copies[0].receiptId, receipts = receiptCount(d.wb.local);

    edit(d.wb, id, v => { v.title = 'QA one, renamed'; });
    approve(d.wb, id);
    await d.sync.refresh();
    assert.equal(d.row(id).relation, 'metadata');
    await publish(d, id);
    const row = d.row(id);
    assert.equal(row.relation, 'same');
    assert.notEqual(row.copies[0].revision, row.cloud.current?.revision, 'the copy was written for the earlier revision');
    assert.equal(row.copies[0].current, true, 'and holds exactly the current files');
    const { preview, results } = await syncHere(d, [id]);
    assert.deepEqual([preview.token, preview.installs, results], [null, [], []], 'nothing to write');
    assert.deepEqual(preview.skipped.map(s => [s.reason, s.targetId]), [[SAME_FILES, row.places[0].targetId]]);
    const after = fs.statSync(file);
    assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs], 'SKILL.md untouched');
    assert.equal(d.row(id).copies[0].receiptId, receipt, 'the receipt stays the copy’s');
    assert.equal(receiptCount(d.wb.local), receipts, 'no receipt written');

    // A newer draft here (not approved) is neither installed nor replaced, and doesn't change what counts as the same files.
    edit(d.wb, id, v => { v.content = v.content.replace('One.', 'One, drafted.'); });
    const draft = d.wb.getItem(id).revision;
    await d.sync.refresh();
    assert.deepEqual((await syncHere(d, [id])).preview.skipped.map(s => s.reason), [SAME_FILES]);
    assert.equal(d.wb.getItem(id).revision, draft, 'the draft stays the item’s current revision');
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /drafted/);

    // A real change of files still installs, replacing Kiln’s copy.
    approve(d.wb, id);
    await d.sync.refresh();
    await publish(d, id);
    const update = await syncHere(d, [id]);
    assert.deepEqual(update.results.map(r => r.state), ['installed']);
    assert.match(fs.readFileSync(file, 'utf8'), /drafted/);

    // A copy edited outside Kiln is never taken for the same files, even when only the title changes next.
    fs.appendFileSync(file, 'A note added here.\n');
    edit(d.wb, id, v => { v.title = 'QA one, renamed again'; });
    approve(d.wb, id);
    await d.sync.refresh();
    await publish(d, id);
    assert.equal(d.row(id).copies[0].current, false);
    assert.deepEqual((await syncHere(d, [id])).preview.skipped.map(s => s.reason), ['Edited outside Kiln: left as it is.']);
    assert.match(fs.readFileSync(file, 'utf8'), /A note added here/);
  } finally { d.close(); }
});

test('two personal locations of one kind: Sync here installs only where exactly chosen, never into the first of them', { timeout: 120_000 }, async () => {
  let id = '';
  const d = await desk(wb => { id = wb.create({ title: 'QA one', kind: 'skill', content: skill('qa-one', 'One.') }).id; approve(wb, id); });
  try {
    await publish(d, id);
    const workRoot = path.join(d.root, 'work'); fs.mkdirSync(workRoot);
    const work = d.wb.enroll({ name: 'Codex work', root: workRoot, provider: 'codex', scope: 'personal', profile: 'Work' });
    await d.sync.refresh();
    const targets = d.view().targets, personal = targets.find(t => t.targetId !== work.id)!;
    assert.deepEqual(targets.map(t => [t.label, t.shared]).sort(), [['Agents · Personal', true], ['Agents · Work', true]], 'told apart by profile');
    assert.ok(targets.every(t => t.place.endsWith(path.join('.agents', 'skills'))) && targets[0].place !== targets[1].place, 'and by where they are');
    assert.ok(targets.every(t => !('mapping' in t) && !('root' in t)), 'the renderer gets display data only');

    // "Agents" names no single location here: refused until chosen, nothing written anywhere.
    await d.call('cloudSync.wanted', { itemId: id, locations: ['agents'] });
    const asked = d.row(id);
    assert.deepEqual(asked.places.map(p => [p.problem, p.targetId, [...p.choices].sort()]), [['ambiguous', null, [personal.targetId, work.id].sort()]]);
    assert.match(asked.can.sync ?? '', /choose which one/);
    const refused = await syncHere(d, [id]);
    assert.deepEqual([refused.preview.token, refused.results], [null, []]);
    assert.deepEqual(refused.preview.skipped.map(s => [s.reason, s.choices.length]), [['More than one personal location on this machine installs into Agents: choose which one.', 2]]);
    assert.equal(fs.existsSync(agentsCopy(d.home, 'qa-one')) || fs.existsSync(agentsCopy(workRoot, 'qa-one')), false);

    // Choosing Work installs there, and only there.
    await d.call('cloudSync.place', { itemId: id, targetId: work.id, wanted: true });
    const chosen = await syncHere(d, [id]);
    assert.deepEqual(chosen.preview.installs.map(i => [i.targetId, i.label, i.folder]), [[work.id, 'Agents · Work', 'qa-one']]);
    assert.deepEqual(chosen.results.map(r => [r.targetId, r.state]), [[work.id, 'installed']]);
    assert.deepEqual([fs.existsSync(agentsCopy(workRoot, 'qa-one')), fs.existsSync(agentsCopy(d.home, 'qa-one'))], [true, false]);

    // The other one is its own choice; Work is up to date by then.
    await d.call('cloudSync.place', { itemId: id, targetId: personal.targetId, wanted: true });
    const both = await syncHere(d, [id]);
    assert.deepEqual(both.results.map(r => [r.targetId, r.state]), [[personal.targetId, 'installed']]);
    assert.deepEqual(both.preview.skipped.map(s => [s.targetId, s.reason]), [[work.id, 'Up to date.']]);

    // A copy deleted outside Kiln is not put back, even when its location is chosen again.
    fs.rmSync(agentsCopy(workRoot, 'qa-one'), { recursive: true });
    await d.call('cloudSync.place', { itemId: id, targetId: work.id, wanted: false });
    await d.call('cloudSync.place', { itemId: id, targetId: work.id, wanted: true });
    const deleted = await d.call<Preview>('cloudSync.syncPreview', { itemIds: [id] });
    assert.equal(deleted.token, null);
    assert.deepEqual(deleted.skipped.map(s => [s.targetId, s.reason]), [[personal.targetId, 'Up to date.'], [work.id, 'Deleted or renamed outside Kiln: install it again from its page to bring it back.']]);
  } finally { d.close(); }
});

test('a chosen location keeps its identity: a later second one, a remapped or a removed one never take its place, and a changed choice voids the preview', { timeout: 120_000 }, async () => {
  let id = '', other = '';
  const d = await desk(wb => {
    id = wb.create({ title: 'QA one', kind: 'skill', content: skill('qa-one', 'One.') }).id; approve(wb, id);
    other = wb.create({ title: 'QA two', kind: 'skill', content: skill('qa-two', 'Two.') }).id; approve(wb, other);
  });
  try {
    await publish(d, id); await publish(d, other);
    // Chosen while this machine had one Agents location: that one exactly.
    await d.call('cloudSync.wanted', { itemId: id, locations: ['agents'] });
    const home = d.view().targets[0].targetId;
    const workRoot = path.join(d.root, 'work'); fs.mkdirSync(workRoot);
    const work = d.wb.enroll({ name: 'Codex work', root: workRoot, provider: 'codex', scope: 'personal', profile: 'Work' });
    await d.sync.refresh();
    assert.deepEqual(d.row(id).places.map(p => [p.targetId, p.problem]), [[home, null]], 'a second Agents location changes nothing');
    assert.deepEqual((await syncHere(d, [id])).results.map(r => [r.targetId, r.state]), [[home, 'installed']]);
    assert.equal(fs.existsSync(agentsCopy(workRoot, 'qa-one')), false);

    // The chosen location now points to another folder (its record edited, seen after a restart): refused, never written there
    // or to Work.
    const record = path.join(d.wb.local, 'targets', `${home}.json`), original = fs.readFileSync(record, 'utf8');
    const movedRoot = path.join(d.root, 'moved'); fs.mkdirSync(movedRoot);
    rewrite(record, JSON.stringify({ ...JSON.parse(original), root: movedRoot }));
    d.reopen();
    edit(d.wb, id, v => { v.content = v.content.replace('One.', 'One, updated.'); }); approve(d.wb, id);
    await d.sync.refresh(); await publish(d, id);
    const changed = d.row(id).places;
    assert.deepEqual(changed.map(p => [p.problem, p.targetId]), [['changed', null]]);
    const remapped = await syncHere(d, [id]);
    assert.equal(remapped.preview.token, null);
    assert.match(remapped.preview.skipped[0].reason, /points to another folder now/);
    assert.deepEqual([...remapped.preview.skipped[0].choices].sort(), [home, work.id].sort(), 'offered, never taken');
    assert.equal(fs.existsSync(agentsCopy(movedRoot, 'qa-one')) || fs.existsSync(agentsCopy(workRoot, 'qa-one')), false);

    // Removed: refused, and Work, the only Agents location left, is offered but never taken in its place.
    rewrite(record, original);
    d.reopen();
    d.wb.removeTarget({ id: home, confirm: true });
    await d.sync.refresh();
    const gone = await syncHere(d, [id]);
    assert.equal(gone.preview.token, null);
    assert.deepEqual(gone.preview.skipped.map(s => [s.reason, s.choices]), [['The Agents location chosen for it isn’t set up on this machine any more: choose where to install it.', [work.id]]]);
    assert.equal(fs.existsSync(agentsCopy(workRoot, 'qa-one')), false);

    // A preview, then the choice changes before Install: the preview no longer counts.
    await d.call('cloudSync.place', { itemId: other, targetId: work.id, wanted: true });
    const preview = await d.call<Preview>('cloudSync.syncPreview', { itemIds: [other] });
    assert.deepEqual(preview.installs.map(i => i.targetId), [work.id]);
    await d.call('cloudSync.place', { itemId: other, targetId: work.id, wanted: false });
    assert.equal(await code(d.call('cloudSync.syncApply', { token: preview.token, confirm: true })), 'PREVIEW_STALE');
    assert.equal(fs.existsSync(agentsCopy(workRoot, 'qa-two')), false);
    // Leaving a skill out voids it too.
    await d.call('cloudSync.place', { itemId: other, targetId: work.id, wanted: true });
    const again = await d.call<Preview>('cloudSync.syncPreview', {});
    assert.ok(again.installs.some(i => i.itemId === other));
    await d.call('cloudSync.include', { itemId: other, included: false });
    assert.equal(await code(d.call('cloudSync.syncApply', { token: again.token, confirm: true })), 'PREVIEW_STALE');
    await d.call('cloudSync.include', { itemId: other, included: true });

    // The location removed between preview and Install: nothing is written for it.
    const late = await d.call<Preview>('cloudSync.syncPreview', { itemIds: [other] });
    d.wb.removeTarget({ id: work.id, confirm: true });
    const applied = await d.call<Results>('cloudSync.syncApply', { token: late.token, confirm: true });
    assert.deepEqual(applied.results.map(r => [r.state, r.reason]), [['skipped', 'Where to install it changed since the preview. Look again.']]);
    assert.equal(fs.existsSync(agentsCopy(workRoot, 'qa-two')), false);
    assert.equal(await code(d.call('cloudSync.place', { itemId: other, targetId: work.id, wanted: true })), 'TARGET_NOT_FOUND');
  } finally { d.close(); }
});

/** Replaces a record file as an editor or a sync tool would: a new file, renamed into place, with a newer time. */
function rewrite(file: string, content: string) {
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, content); fs.renameSync(temporary, file);
  const later = new Date(Date.now() + 5_000);
  fs.utimesSync(file, later, later); fs.utimesSync(path.dirname(file), later, later);
}

test('direct personal destinations use distinct labels and install only into an explicitly chosen target', { timeout: 120_000 }, async () => {
  let id = '';
  const d = await desk(wb => { id = wb.create({ title: 'QA one', kind: 'skill', content: skill('qa-one', 'One.') }).id; approve(wb, id); });
  try {
    for (const name of ['first', 'second']) fs.mkdirSync(path.join(d.home, name));
    const places = ['~/.config/opencode/skills', '~/.gemini/config/skills', '~/first', '~/second'];
    const ids = d.wb.prepareDestinations({ destinations: places.map(place => ({ place })) }, d.home);
    await d.sync.refresh();
    const custom = d.view().targets.filter(t => t.location === 'custom');
    const [openCode, antigravity, first, second] = ids.map(id => custom.find(t => t.targetId === id)!);
    assert.deepEqual([openCode.label, antigravity.label], ['OpenCode', 'Antigravity']);
    assert.equal(first.label, `${first.name} · ${first.place}`);
    assert.equal(second.label, `${second.name} · ${second.place}`);
    assert.notEqual(first.label, second.label);
    await publish(d, id);
    await d.call('cloudSync.place', { itemId: id, targetId: second.targetId, wanted: true });
    const { preview, results } = await syncHere(d, [id]);
    assert.deepEqual(preview.installs.map(i => i.targetId), [second.targetId]);
    assert.deepEqual(results.map(r => r.state), ['installed']);
    assert.equal(fs.existsSync(path.join(d.home, 'second', 'qa-one', 'SKILL.md')), true);
    assert.deepEqual(fs.readdirSync(path.join(d.home, 'first')), []);
    assert.equal(fs.existsSync(path.join(d.home, '.config')), false);
    assert.equal(fs.existsSync(path.join(d.home, '.gemini')), false);
  } finally { d.close(); }
});
