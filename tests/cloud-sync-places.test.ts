/**
 * Where Sync here installs (packages/cloud/sync-places.ts) and how Skills in Kiln Cloud shows it (apps/desktop/src/CloudSyncPlaces.tsx),
 * without Kiln Cloud or a browser: a choice is one exact personal location, a kind of location two share is never resolved for the
 * person, a chosen location that is gone or now points elsewhere is never replaced by another, and a copy that holds exactly the
 * current files reads as installed even when only its title changed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { chooseLocations, choosePlace, placeProblem, resolvePlaces, type PlaceTarget } from '../packages/cloud/sync-places';
import { LocationChips, SyncPlanLists, copyState, needsInstall, type SyncPlan } from '../apps/desktop/src/CloudSyncPlaces';
import type { SyncRow, SyncTarget } from '../packages/cloud/sync';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const home: PlaceTarget = { targetId: id(1), location: 'agents', mapping: 'a'.repeat(32) };
const work: PlaceTarget = { targetId: id(2), location: 'agents', mapping: 'b'.repeat(32) };
const claude: PlaceTarget = { targetId: id(3), location: 'claude', mapping: 'c'.repeat(32) };
const bind = (t: PlaceTarget) => ({ targetId: t.targetId, location: t.location, mapping: t.mapping });
const ok = (places: ReturnType<typeof resolvePlaces>) => places.filter(p => !p.problem).map(p => p.targetId);

test('a location wanted before choices were per target is read as its only target, and refused while two share it', () => {
  assert.deepEqual(ok(resolvePlaces({ locations: ['agents'] }, [], [home, claude])), [home.targetId], 'one Agents location: that one');
  const shared = resolvePlaces({ locations: ['agents'] }, [], [home, work, claude]);
  assert.deepEqual(shared.map(p => [p.problem, p.targetId, p.choices]), [['ambiguous', null, [home.targetId, work.targetId]]], 'never the first of them');
  assert.match(placeProblem(shared[0])!, /More than one personal location on this machine installs into Agents: choose which one/);
  assert.deepEqual(resolvePlaces({ locations: ['copilot'] }, [], [home]).map(p => p.problem), ['missing']);
  assert.equal(placeProblem(resolvePlaces({ locations: ['copilot'] }, [], [home])[0]), 'This location isn’t set up on this machine.');
  assert.deepEqual(resolvePlaces({ locations: [] }, [{ targetId: home.targetId, location: 'agents' }], [home]), [], 'nothing wanted stays nothing, whatever is installed');
});

test('with nothing chosen, the places Kiln installed it are wanted, each by its own target', () => {
  const installed = [{ targetId: work.targetId, location: 'agents' as const }, { targetId: work.targetId, location: 'agents' as const }, { targetId: id(9), location: 'agents' as const }];
  assert.deepEqual(ok(resolvePlaces(null, installed, [home, work])), [work.targetId], 'the target it is in, not the first Agents one; a forgotten target is not wanted');
});

test('a chosen target keeps its own identity: a second target of its kind, a remapped or removed one never take its place', () => {
  const chosen = chooseLocations(['agents', 'claude'], [home, claude]);
  assert.deepEqual(chosen, { bindings: [bind(home), bind(claude)], locations: [] }, 'bound to the only target of each kind when chosen');
  assert.deepEqual(ok(resolvePlaces(chosen, [], [home, work, claude])), [home.targetId, claude.targetId], 'a second Agents location later changes nothing');

  const moved = { ...home, mapping: 'd'.repeat(32) };
  const remapped = resolvePlaces(chosen, [], [moved, work, claude]);
  assert.deepEqual(remapped.map(p => [p.problem, p.targetId]), [['changed', null], [null, claude.targetId]]);
  assert.deepEqual(remapped[0].choices, [home.targetId, work.targetId], 'offered, not chosen');
  assert.match(placeProblem(remapped[0])!, /points to another folder now/);
  const recoded = resolvePlaces(chosen, [], [{ ...home, location: 'codex' }, work, claude]);
  assert.deepEqual(recoded.map(p => p.problem), ['changed', null], 'a target that now installs into another kind of location');

  const gone = resolvePlaces(chosen, [], [work, claude]);
  assert.deepEqual(gone.map(p => [p.problem, p.targetId, p.choices]), [['gone', null, [work.targetId]], [null, claude.targetId, []]], 'the replacement is a choice, never taken');
  assert.match(placeProblem(gone[0])!, /isn’t set up on this machine any more/);

  // Choosing resolves the refused place of that kind and keeps every other choice as it is.
  const resolved = choosePlace(gone, work, true);
  assert.deepEqual(resolved, { bindings: [bind(claude), bind(work)], locations: [] });
  assert.deepEqual(ok(resolvePlaces(resolved, [], [work, claude])), [claude.targetId, work.targetId]);
  // Not wanting a target leaves the refused places refused.
  assert.deepEqual(choosePlace(gone, claude, false), { bindings: [gone[0].binding!], locations: [] });
});

test('wanting one of two targets of a kind binds exactly it, and the other is still not wanted', () => {
  const ambiguous = resolvePlaces({ locations: ['agents', 'claude'] }, [], [home, work, claude]);
  const chosen = choosePlace(ambiguous, work, true);
  assert.deepEqual(chosen, { bindings: [bind(claude), bind(work)], locations: [] }, 'claude bound to its only target as it stands now; the Agents question answered');
  const places = resolvePlaces(chosen, [], [home, work, claude]);
  assert.deepEqual(ok(places), [claude.targetId, work.targetId]);
  assert.equal(places.some(p => p.targetId === home.targetId), false);
  assert.deepEqual(choosePlace(places, work, false), { bindings: [bind(claude)], locations: [] });
  // Stored bindings carry exactly the target's ID, location and mapping: nothing a display adds.
  const displayed = { ...work, label: 'Agents · Work', place: '~/work/.agents/skills', name: 'Codex work', profile: 'Work' } as PlaceTarget;
  assert.deepEqual(Object.keys(choosePlace([], displayed, true).bindings[0]).sort(), ['location', 'mapping', 'targetId']);
});

// ---------------------------------------------------------------------------------------------------------------------------
// The view

const text = (html: string) => html.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, '’').replace(/&amp;/g, '&').replace(/\s+/g, ' ').replace(/ ([:,])/g, '$1').trim();
const buttons = (html: string) => [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/g)].map(m => ({ label: text(m[2]), pressed: /aria-pressed="true"/.test(m[1]), title: /title="([^"]*)"/.exec(m[1])?.[1] ?? '', className: /class="([^"]*)"/.exec(m[1])?.[1] ?? '', disabled: /\sdisabled=""/.test(m[1]) }));
const targets: SyncTarget[] = [
  { targetId: home.targetId, location: 'agents', label: 'Agents · Personal', name: 'Codex', profile: 'Personal', place: '~/.agents/skills', shared: true },
  { targetId: work.targetId, location: 'agents', label: 'Agents · Work', name: 'Codex work', profile: 'Work', place: '~/work/.agents/skills', shared: true },
  { targetId: claude.targetId, location: 'claude', label: 'Claude', name: 'Claude', profile: 'Personal', place: '~/.claude/skills', shared: false },
];
const current = { releaseId: 'r'.repeat(32), revision: 'b'.repeat(64), name: 'qa-one', title: 'QA one, renamed', rendered: 'f'.repeat(64), publishedAt: 1, byThisMachine: true, readable: true };
function row(over: Partial<SyncRow>): SyncRow {
  return {
    itemId: id(10), itemKey: 'k'.repeat(64), title: 'QA one', name: 'qa-one',
    local: { revision: current.revision!, status: 'approved', deleted: false, approved: current.revision, approvedTitle: current.title, approvedReceived: false, heldFromGitHub: false, receivedRevisions: [] },
    cloud: { state: 'current', seq: 2, current, tip: current, candidates: [], history: 1, problems: 0 },
    relation: 'same', follow: false, included: true, wanted: [], places: [], copies: [], missing: [], queued: null,
    can: { publish: null, review: null, sync: null, withdraw: null, choose: null }, ...over,
  };
}
const copy = (over: Partial<SyncRow['copies'][number]>): SyncRow['copies'][number] => ({ targetId: home.targetId, location: 'agents', folder: 'qa-one', state: 'installed', linked: false, revision: 'a'.repeat(64), receiptId: id(20), current: false, ...over });

test('view: a copy holding exactly the current files reads as installed when only the title changed, and asks for no install', () => {
  const same = row({ wanted: ['agents'], places: [{ location: 'agents', targetId: home.targetId, problem: null, reason: null, choices: [] }], copies: [copy({ current: true })] });
  assert.equal(copyState(same, home.targetId), 'installed', 'an older revision with the same files');
  assert.equal(needsInstall(same), false);
  const older = row({ wanted: ['agents'], places: same.places, copies: [copy({ current: false })] });
  assert.equal(copyState(older, home.targetId), 'outdated');
  assert.equal(needsInstall(older), true);
  assert.equal(copyState(row({ copies: [copy({ state: 'drifted' })] }), home.targetId), 'drifted', 'an edited copy is never shown as current');
  assert.equal(copyState(row({ missing: [{ targetId: home.targetId, location: 'agents', folder: 'qa-one', receiptId: id(20) }] }), home.targetId), 'gone');
  assert.equal(needsInstall(row({ wanted: ['agents'], places: same.places, missing: [{ targetId: home.targetId, location: 'agents', folder: 'qa-one', receiptId: id(20) }] })), false, 'a copy deleted outside Kiln is not put back by the Install button');
  const html = renderToString(createElement(LocationChips, { row: same, targets, onToggle: () => {} }));
  const chips = buttons(html);
  assert.deepEqual(chips.map(c => [c.label, c.pressed]), [['Agents · Personal', true], ['Agents · Work', false], ['Claude', false]], 'two Agents locations are two choices, told apart');
  assert.match(chips[0].className, /installed/);
  assert.match(chips[0].title, /~\/\.agents\/skills: Installed \(qa-one\)/);
  assert.match(chips[1].title, /\(Codex work, Work\) in ~\/work\/\.agents\/skills: Not installed/);
});

test('view: a kind of location two share is asked about, with both offered and neither chosen', () => {
  const asked = row({ wanted: ['agents'], places: [{ location: 'agents', targetId: null, problem: 'ambiguous', reason: 'More than one personal location on this machine installs into Agents: choose which one.', choices: [home.targetId, work.targetId] }], can: { publish: null, review: null, sync: 'More than one personal location on this machine installs into Agents: choose which one.', withdraw: null, choose: null } });
  const html = renderToString(createElement(LocationChips, { row: asked, targets, onToggle: () => {} }));
  const chips = buttons(html);
  assert.deepEqual(chips.map(c => c.pressed), [false, false, false], 'nothing chosen for the person');
  assert.deepEqual(chips.map(c => /\bask\b/.test(c.className)), [true, true, false]);
  assert.match(chips[0].title, /choose which one\. Choose this one to install it here/);
  assert.match(text(html), /Agents: choose which/);
  assert.equal(needsInstall(asked), false);
  const gone = row({ wanted: ['agents'], places: [{ location: 'agents', targetId: null, problem: 'gone', reason: 'The Agents location chosen for it isn’t set up on this machine any more: choose where to install it.', choices: [work.targetId] }] });
  assert.match(text(renderToString(createElement(LocationChips, { row: gone, targets, onToggle: () => {} }))), /Agents: choose again/);
  assert.match(text(renderToString(createElement(LocationChips, { row: gone, targets: [], onToggle: () => {} }))), /No personal locations set up/);
});

test('view: the Sync here preview names each exact location and folder, explains what it leaves, and offers choices', () => {
  const plan: SyncPlan = {
    token: 't'.repeat(32),
    installs: [{ itemId: id(10), title: 'QA one', location: 'agents', targetId: work.targetId, label: 'Agents · Work', place: '~/work/.agents/skills', folder: 'qa-one', operation: 'create', revision: current.revision!, fileCount: 1, totalBytes: 120 }],
    skipped: [
      { itemId: id(11), title: 'Two homes', location: 'agents', targetId: null, label: 'Agents', place: null, reason: 'More than one personal location on this machine installs into Agents: choose which one.', choices: [home.targetId, work.targetId] },
      { itemId: id(12), title: 'Renamed title', location: 'agents', targetId: home.targetId, label: 'Agents · Personal', place: '~/.agents/skills', reason: 'Already holds exactly these files: only the title or description changed, so nothing is written.', choices: [] },
      { itemId: id(13), title: 'Fresh', location: null, targetId: null, label: null, place: null, reason: 'Choose where to install it.', choices: [claude.targetId] },
      { itemId: id(14), title: 'Current', location: 'claude', targetId: claude.targetId, label: 'Claude', place: '~/.claude/skills', reason: 'Up to date.', choices: [] },
    ],
  };
  const html = renderToString(createElement(SyncPlanLists, { plan, targets, busy: false, onChoose: () => {} }));
  const all = text(html);
  assert.match(all, /Will install QA one · Agents · Work qa-one in ~\/work\/\.agents\/skills · new here/);
  assert.match(all, /Renamed title · Agents · Personal in ~\/\.agents\/skills: Already holds exactly these files: only the title or description changed, so nothing is written\./);
  assert.doesNotMatch(all, /Current ·/, 'up-to-date copies are counted, not listed');
  assert.match(html, /role="group" aria-label="Where to install Two homes"/);
  const choices = buttons(html);
  assert.deepEqual(choices.map(c => c.label), ['Agents · Personal ~/.agents/skills', 'Agents · Work ~/work/.agents/skills', 'Claude'], 'shared kinds show where each one is');
  assert.match(choices[1].title, /Codex work · Work · ~\/work\/\.agents\/skills/);
  assert.match(all, /Fresh: Install in Claude/);
  assert.ok(renderToString(createElement(SyncPlanLists, { plan, targets, busy: true, onChoose: () => {} })).match(/disabled=""/g)!.length === 3, 'no second choice while one is being recorded');
  assert.match(text(renderToString(createElement(SyncPlanLists, { plan: { token: null, installs: [], skipped: [plan.skipped[3]] }, targets, busy: false, onChoose: () => {} }))), /Nothing to install: 1 already up to date/);
});
