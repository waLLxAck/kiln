import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DestinationChoices } from '../apps/desktop/guided-policy';
import { personalTarget } from '../apps/desktop/src/skill-folders';
import { Router } from '../packages/domain/router';
import { Workbench } from '../packages/domain/workbench';
import { localCopies } from '../packages/fleet/model';
import { destinationPresets, skillLocation, targetSkillsFolder } from '../packages/providers/skill-locations';
import { localInventorySchema } from '../packages/cloud/schemas';
import { REQUEST_LOCATIONS } from '../packages/protocol/requests';
import type { SyncTarget } from '../packages/cloud/sync';

const bridge = { platform: process.platform, call: async (_method: string, _args: unknown): Promise<unknown> => assert.fail('Unexpected renderer call') };
(globalThis as { window?: unknown }).window = { kiln: bridge };
const { GuidedLocations, hasDestinations, initialDestinations, prepareDestinations } = await import('../apps/desktop/src/GuidedLocations');

const skill = '---\nname: check-diff\ndescription: Check a change against the requirements.\n---\n\nRead the diff carefully.\n';
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-guided-locations-'));
  const home = path.join(root, 'home'), oldHome = process.env.KILN_HOME;
  fs.mkdirSync(home);
  process.env.KILN_HOME = home;
  const wb = new Workbench(path.join(home, 'library'), path.join(home, 'private'));
  const router = new Router(wb, { composer: null });
  const choices = new DestinationChoices();
  bridge.call = async (method, args) => {
    assert.equal(method, 'targets.prepareDestinations', 'selection never asks for CLI detection');
    return router.call(method, choices.prepare(args));
  };
  t.after(() => {
    wb.close();
    if (oldHome === undefined) delete process.env.KILN_HOME; else process.env.KILN_HOME = oldHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const catalog = () => router.cloudLocal.catalog().targets.map(({ mapping, ...target }): SyncTarget => ({ ...target, label: target.name, shared: false }));
  return { root, home, wb, router, catalog, choices };
}

test('setup offers popular destinations first, one shared folder, and defaults only on a fresh machine', () => {
  const fresh = initialDestinations([]);
  assert.deepEqual(fresh.map(x => x.place), ['~/.claude/skills', '~/.codex/skills']);
  assert.equal(hasDestinations(fresh), true);
  assert.equal(hasDestinations(initialDestinations([], [])), false);
  const render = (targets: SyncTarget[]) => renderToStaticMarkup(createElement(GuidedLocations, { targets, value: initialDestinations(targets), onChange: () => {} }));
  const html = render([]);
  assert.deepEqual([...html.matchAll(/<code[^>]*>([^<]+)<\/code>/g)].map(m => m[1]).slice(0, 4),
    ['~/.claude/skills', '~/.codex/skills', '~/.gemini/config/skills', '~/.config/opencode/skills']);
  assert.equal(html.match(/checked=""/g)?.length, 2);
  assert.equal(html.match(/>~\/\.agents\/skills</g)?.length, 1);
  assert.match(html, /More tools<\/summary>/);
  assert.match(html, /Search more tools/);
  assert.match(html, /GitHub Copilot CLI.*Goose/);
  assert.match(html, /Add custom location/);
  const agents: SyncTarget = { targetId: randomUUID(), name: 'Home', profile: 'Personal', shared: false, label: 'Agents', place: '~\\.agents\\skills', location: 'agents' };
  const same = { ...agents, place: '~/.agents/skills' };
  const work = { ...agents, targetId: randomUUID(), name: 'Work profile', place: '~/other/.agents/skills' };
  assert.equal(render([agents, same, work]).match(/checked=""/g)?.length, 2);
  assert.deepEqual(initialDestinations([agents, same, work], [work.targetId]).filter(x => x.checked).map(x => x.targetId), [work.targetId]);
  assert.equal(hasDestinations(initialDestinations([agents], [])), false);
});

test('every preset enrolls without CLI detection, previews without creating folders and installs at the exact displayed path', async t => {
  const { home, wb, router, catalog } = fixture(t);
  const selections = destinationPresets.map(p => ({ place: p.place, checked: true }));
  const before = fs.readdirSync(home), oldPath = process.env.PATH;
  let ids: string[];
  try {
    process.env.PATH = '';
    ids = await prepareDestinations([...selections, ...selections], []);
    assert.deepEqual(await prepareDestinations(selections, []), ids, 'repeat review reuses every target');
  } finally { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; }
  assert.equal(ids.length, selections.length);
  assert.deepEqual(fs.readdirSync(home), before);
  const item = wb.create({ kind: 'skill', title: 'Check the diff', content: skill });
  wb.approve({ id: item.id, revision: item.revision, reviewer: 'tester', note: 'Reviewed.', scope: 'test', waivedChecks: 'test' });
  const targets = catalog();
  const bindings = router.cloudLocal.catalog().targets.map(t => t.mapping);
  assert.equal(new Set(bindings).size, ids.length);
  for (const [i, targetId] of ids.entries()) {
    const folder = path.join(home, selections[i].place.slice(2));
    assert.equal(targets.find(t => t.targetId === targetId)!.place.split(path.sep).join('/'), selections[i].place);
    const plan = router.cloudLocal.previewInstall({ itemId: item.id, revision: item.revision, targetId });
    assert.equal(plan.destination, path.join(folder, 'check-diff'));
    assert.equal(fs.existsSync(folder), false);
    const result = router.cloudLocal.applyInstall({ planId: plan.planId, expectState: null, confirm: true, targetId });
    assert.equal(result.check.verified, true);
    assert.equal(fs.readFileSync(path.join(folder, 'check-diff', 'SKILL.md'), 'utf8'), skill);
    assert.equal(result.receipt.targetId, targetId);
  }
  assert.equal(router.deployments.installations().length, ids.length);
  const receipts = router.deployments.receipts();
  assert.deepEqual(await prepareDestinations(initialDestinations(targets, [ids[1]]), targets), [ids[1]]);
  assert.equal(wb.targets().length, targets.length, 'unchecking never removes a target');
  assert.deepEqual(router.deployments.receipts(), receipts);
  assert.deepEqual(router.cloudLocal.catalog().targets.map(t => t.mapping), bindings);
  assert.deepEqual(wb.installs(), {});
  const inventory = localInventorySchema.parse(router.deployments.cloudInventory());
  assert.deepEqual(inventory.locations, [...REQUEST_LOCATIONS]);
  assert.equal(inventory.copies.length, 4, 'custom locations do not become remote request locations');
});

test('a picked direct folder stays separate from client mappings, agent installs and portable wishes', async t => {
  const { home, wb, router, catalog, choices } = fixture(t);
  const folder = path.join(home, 'My skills'); fs.mkdirSync(folder);
  const chosen = await choices.choose(async () => folder);
  const picked = await choices.check({ path: chosen }, async args => router.call('targets.checkDestination', args) as { place: string });
  assert.deepEqual(picked, { place: '~/My skills' });
  assert.deepEqual(wb.checkDestination({ path: folder }), picked, 'the worker and workbench use the same configured home');
  assert.equal(wb.targets().length, 0, 'picking a folder alone enrolls nothing');
  const [targetId] = await prepareDestinations([{ ...picked, checked: true }], []);
  assert.deepEqual(wb.prepareDestinations({ destinations: [picked] }), [targetId]);
  choices.clear();
  assert.deepEqual(await prepareDestinations([{ ...picked, checked: true }], catalog()), [targetId], 'back from Review reuses the enrolled target');
  const [target] = wb.targets();
  assert.equal(target.root, folder);
  assert.equal(skillLocation(target), 'custom');
  assert.equal(targetSkillsFolder(target), '');
  assert.equal(router.deployments.personalTarget('codex-native'), undefined);
  assert.equal(router.deployments.personalTarget('codex'), undefined);
  assert.equal(personalTarget([target], [], 'codex', true), undefined);
  const item = wb.create({ kind: 'skill', title: 'Check the diff', content: skill });
  const result = router.deployments.installSkill({ itemId: item.id, targetId, confirm: true });
  assert.equal(result.destination, path.join(folder, 'check-diff'));
  assert.deepEqual(fs.readdirSync(folder), ['check-diff']);
  assert.deepEqual(wb.installs(), {});
  assert.equal(router.deployments.scan(targetId).root, folder);
  const { locations, copies } = localCopies({ home, targets: wb.targets(), installations: router.deployments.installations(), receipts: router.deployments.receipts(), approvals: wb.approvals(), items: [item] });
  assert.deepEqual({ locations, copies }, { locations: [], copies: {} });
  assert.deepEqual(router.deployments.cloudInventory().locations, []);
  const resource = wb.create({ title: 'Directions', kind: 'instruction', content: 'Be careful.' });
  assert.throws(() => router.deployments.plan({ itemId: resource.id, revision: resource.revision, targetId }), /skills only/);
  const targets = catalog();
  assert.deepEqual(await prepareDestinations(initialDestinations(targets), targets), [targetId]);
  router.deployments.removeSkill({ itemId: item.id, targetId, confirm: true });
  assert.deepEqual(fs.readdirSync(folder), []);
  assert.deepEqual(wb.installs(), {});
});

test('old Agents targets keep their receipts, names and profiles and never silently turn into Codex-specific targets', async t => {
  const { home, wb, router, catalog } = fixture(t);
  const agents = wb.enroll({ provider: 'codex', name: 'My agents', profile: 'Work', root: home, scope: 'personal' });
  const item = wb.create({ kind: 'skill', title: 'Check the diff', content: skill });
  const installed = router.deployments.installSkill({ itemId: item.id, targetId: agents.id, confirm: true });
  const targets = catalog(), old = initialDestinations(targets);
  assert.deepEqual(old, [{ targetId: agents.id, place: '~/.agents/skills', checked: true }]);
  const ids = await prepareDestinations([...old, { place: '~/.agents/skills', checked: true }, { place: '~/.codex/skills', checked: true }], targets);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], agents.id);
  assert.deepEqual(wb.targets().find(t => t.id === agents.id), agents);
  assert.equal(router.deployments.personalTarget('codex-native')?.id, ids[1]);
  assert.equal(fs.existsSync(path.join(home, '.codex')), false);
  assert.equal(router.deployments.installations()[0].receiptId, installed.receipt.id);
  assert.equal(installed.destination, path.join(home, '.agents', 'skills', 'check-diff'));
  assert.deepEqual(wb.installs(), { [item.id]: ['codex'] });
  await assert.rejects(prepareDestinations(old, []), /changed/);
  assert.throws(() => wb.prepareDestinations({ destinations: [{ targetId: agents.id, place: '~/.codex/skills' }] }, home), /changed/);
});

test('custom destinations reject unsafe paths, moved selections and projects before any enrollment', t => {
  const { home, root, wb, router } = fixture(t);
  const folder = path.join(home, 'Skills'), project = path.join(home, 'project'), ordinary = path.join(home, 'Documents');
  for (const dir of [folder, project, ordinary]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(ordinary, 'unrelated.txt'), 'leave alone');
  const projectTarget = wb.enroll({ name: 'Project', root: project, scope: 'project', provider: 'claude' });
  const check = (chosen: string) => router.call('targets.checkDestination', { path: chosen });
  for (const dir of [home, root, project, wb.root, wb.local, ordinary, path.join(home, 'missing'), 'not absolute']) assert.throws(() => check(dir));
  const nested = path.join(ordinary, 'one', 'subfolder');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(ordinary, 'one', 'SKILL.md'), skill);
  assert.throws(() => check(nested), /individual skill/);
  assert.deepEqual(check(ordinary), { place: '~/Documents' });
  assert.throws(() => wb.enroll({ provider: 'codex', root: project, name: 'test', scope: 'project', skillFolder: 'custom' }));
  assert.throws(() => router.call('targets.prepareDestinations', { destinations: [{ place: '~/project/.claude/skills', targetId: projectTarget.id }] }));
  assert.throws(() => router.call('targets.prepareDestinations', { destinations: [{ place: '~/.claude/skills' }, { place: '~/../outside' }] }));
  const checked = check(folder);
  fs.rmdirSync(folder); fs.symlinkSync(ordinary, folder, 'junction');
  assert.throws(() => router.call('targets.prepareDestinations', { destinations: [{ place: '~/.claude/skills' }, checked] }), /links/);
  fs.symlinkSync(ordinary, path.join(home, '.gemini'), 'junction');
  assert.throws(() => router.call('targets.prepareDestinations', { destinations: [{ place: '~/.gemini/config/skills' }] }), /links/);
  assert.deepEqual(wb.targets(), [projectTarget]);
  assert.deepEqual(fs.readdirSync(ordinary).sort(), ['one', 'unrelated.txt']);
});

test('a direct folder replaced with a link after preview cannot redirect an install', async t => {
  const { home, root, wb, router } = fixture(t);
  const [targetId] = await prepareDestinations([{ place: '~/.config/opencode/skills', checked: true }], []);
  const item = wb.create({ kind: 'skill', title: 'Check the diff', content: skill });
  wb.approve({ id: item.id, revision: item.revision, reviewer: 'tester', note: 'Reviewed.', scope: 'test', waivedChecks: 'test' });
  const preview = router.cloudLocal.previewInstall({ itemId: item.id, revision: item.revision, targetId });
  const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(home, '.config'), 'junction');
  assert.throws(() => router.cloudLocal.applyInstall({ planId: preview.planId, expectState: null, confirm: true }), { code: 'SYMLINK_REJECTED' });
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.deepEqual(router.deployments.receipts(), []);
});
