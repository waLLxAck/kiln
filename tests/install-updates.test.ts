import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Workbench } from '../packages/domain/workbench';
import { DeploymentService } from '../packages/deployment/service';
import { WorkbenchError } from '../packages/domain/errors';
import { validateContent } from '../packages/domain/content';
import { digest } from '../packages/storage/files';
import { comparisonFingerprint } from '../packages/agent/compare';
import { randomUUID } from 'node:crypto';

// Update installed copies, and keep changes made outside Kiln.
const skill = (body: string) => `---\nname: careful-review\ndescription: Review a change for correctness and clear evidence.\n---\n\n# Procedure\n${body}\n`;
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-install-updates-'));
  const wb = new Workbench(path.join(root, 'library'), path.join(root, 'private'));
  const deployment = new DeploymentService(wb);
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  const codex = wb.enroll({ name: 'Codex skills', root: home, provider: 'codex', scope: 'personal', profile: 'Personal' });
  const claude = wb.enroll({ name: 'Claude skills', root: home, provider: 'claude', scope: 'personal', profile: 'Personal' });
  const agents = path.join(home, '.agents', 'skills', 'careful-review'), claudeCopy = path.join(home, '.claude', 'skills', 'careful-review');
  return { root, wb, deployment, home, codex, claude, agents, claudeCopy, close() { wb.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}
const hasCode = (code: string) => (error: unknown) => error instanceof WorkbenchError && error.code === code;
const edit = (wb: Workbench, id: string, content: string, summary = 'Edited') => wb.update({ id, expect: wb.getItem(id).revision, summary, value: { ...wb.authoring(id), content } });
const approve = (wb: Workbench, id: string) => wb.approve({ id, revision: wb.getItem(id).revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
const copy = (f: ReturnType<typeof fixture>, id: string, destination: string) => f.deployment.installations(id).find(i => i.destination === destination);

test('an installed copy behind a newer approval is outdated; drafts, edited and external copies are not', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.') });
    f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true });
    assert.equal(copy(f, item.id, f.agents)?.outdated, undefined, 'freshly installed');
    edit(f.wb, item.id, skill('Version two.'));
    assert.equal(copy(f, item.id, f.agents)?.outdated, undefined, 'an unapproved draft is not what Update writes');
    assert.equal(copy(f, item.id, f.agents)?.state, 'installed');
    approve(f.wb, item.id);
    assert.equal(copy(f, item.id, f.agents)?.state, 'installed');
    assert.equal(copy(f, item.id, f.agents)?.outdated, true, 'installed, then a newer revision was approved');
    // An identical external copy of the approved revision stays "found".
    fs.mkdirSync(f.claudeCopy, { recursive: true }); fs.writeFileSync(path.join(f.claudeCopy, 'SKILL.md'), skill('Version two.'));
    const external = copy(f, item.id, f.claudeCopy)!;
    assert.equal(external.state, 'external'); assert.equal(external.matches, true); assert.equal(external.outdated, undefined);
    // Edited outside Kiln stays drifted, never outdated.
    fs.appendFileSync(path.join(f.agents, 'SKILL.md'), 'Local note.\n');
    assert.equal(copy(f, item.id, f.agents)?.state, 'drifted');
    assert.equal(copy(f, item.id, f.agents)?.outdated, undefined);
  } finally { f.close(); }
});

test('Update installs the approved revision over unchanged copies with a new receipt and skips edited ones', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.') });
    for (const target of [f.codex, f.claude]) f.deployment.installSkill({ itemId: item.id, targetId: target.id, confirm: true });
    const before = f.deployment.receipts().length;
    fs.appendFileSync(path.join(f.claudeCopy, 'SKILL.md'), 'Local note.\n');
    const edited = fs.readFileSync(path.join(f.claudeCopy, 'SKILL.md'), 'utf8');
    edit(f.wb, item.id, skill('Version two.')); approve(f.wb, item.id);
    const approved = f.wb.getItem(item.id).revision;
    const result = f.deployment.updateInstalls({ itemId: item.id });
    assert.equal(result.approved, false);
    assert.deepEqual(result.updated.map(u => u.label), ['Agents']);
    assert.deepEqual(result.skipped.map(s => [s.label, s.reason]), [['Claude', 'edited outside Kiln']]);
    assert.equal(fs.readFileSync(path.join(f.agents, 'SKILL.md'), 'utf8'), skill('Version two.'));
    assert.equal(fs.readFileSync(path.join(f.claudeCopy, 'SKILL.md'), 'utf8'), edited, 'the edited copy is untouched');
    const receipt = f.deployment.receipts().at(-1)!;
    assert.equal(f.deployment.receipts().length, before + 1);
    assert.equal(receipt.revision, approved); assert.equal(receipt.destination, f.agents); assert.equal(receipt.status, 'applied');
    assert.ok(receipt.previousFiles, 'the replaced copy is kept in the receipt for rollback');
    const now = copy(f, item.id, f.agents)!;
    assert.equal(now.state, 'installed'); assert.equal(now.outdated, undefined); assert.equal(now.receiptId, receipt.id);
    // Running it again changes nothing.
    const again = f.deployment.updateInstalls({ itemId: item.id });
    assert.equal(again.updated.length, 0); assert.equal(again.current, 1);
    assert.equal(f.deployment.receipts().length, before + 1);
  } finally { f.close(); }
});

test('Update all outdated goes item by item through the same update; given copies limit it to those', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.') });
    for (const target of [f.codex, f.claude]) f.deployment.installSkill({ itemId: item.id, targetId: target.id, confirm: true });
    const other = f.wb.create({ title: 'Other', kind: 'skill', content: skill('Other.').replace('careful-review', 'other-skill') });
    f.deployment.installSkill({ itemId: other.id, targetId: f.codex.id, confirm: true });
    edit(f.wb, item.id, skill('Version two.')); approve(f.wb, item.id);
    // Only the Agents copy of the first item is asked for: Claude stays behind, the other item isn't touched.
    const one = f.deployment.updateOutdated({ copies: [{ itemId: item.id, targetId: f.codex.id }] });
    assert.deepEqual(one.map(r => [r.title, r.updated.map(u => u.label), r.skipped.length, r.approved]), [['Careful review', ['Agents'], 0, false]]);
    assert.equal(copy(f, item.id, f.claudeCopy)?.outdated, true);
    const rest = f.deployment.updateOutdated();
    assert.deepEqual(rest.map(r => [r.title, r.updated.map(u => u.label), r.current]), [['Careful review', ['Claude'], 1]]);
    assert.deepEqual(f.deployment.updateOutdated(), []);
  } finally { f.close(); }
});

test('Approve & update installs approves exactly the revision the user saw, then updates', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.') });
    f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true });
    const seen = edit(f.wb, item.id, skill('Version two.')).revision;
    edit(f.wb, item.id, skill('Version three.'));
    assert.throws(() => f.deployment.updateInstalls({ itemId: item.id, approve: true, expect: seen }), hasCode('REVISION_CONFLICT'));
    assert.equal(f.wb.approvals().length, 1, 'nothing approved on a conflict');
    const result = f.deployment.updateInstalls({ itemId: item.id, approve: true, expect: f.wb.getItem(item.id).revision });
    assert.equal(result.approved, true); assert.equal(result.revision, f.wb.getItem(item.id).revision);
    assert.equal(result.updated.length, 1);
    assert.equal(fs.readFileSync(path.join(f.agents, 'SKILL.md'), 'utf8'), skill('Version three.'));
  } finally { f.close(); }
});

test('Keep these changes saves the edited copy as a draft of the same item, and approving adopts the folder as it is', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.'), files: { 'notes.md': Buffer.from('old').toString('base64') } });
    f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true });
    const first = f.wb.getItem(item.id).revision;
    fs.writeFileSync(path.join(f.agents, 'SKILL.md'), skill('Edited in the folder.'));
    fs.mkdirSync(path.join(f.agents, 'scripts')); fs.writeFileSync(path.join(f.agents, 'scripts', 'check.sh'), 'echo ok\n');
    fs.rmSync(path.join(f.agents, 'notes.md'));
    assert.equal(copy(f, item.id, f.agents)?.state, 'drifted');
    const stat = fs.statSync(path.join(f.agents, 'SKILL.md'));
    const kept = f.deployment.keepCopy({ itemId: item.id, targetId: f.codex.id, expect: first });
    assert.equal(kept.exact, true); assert.deepEqual(kept.ignored, []);
    assert.equal(kept.summary, 'Kept changes from the Agents copy');
    const draft = f.wb.getRevision(item.id);
    assert.equal(draft.hash, kept.revision); assert.equal(draft.parent, first); assert.equal(draft.summary, kept.summary);
    assert.equal(draft.content, skill('Edited in the folder.'));
    assert.deepEqual(Object.keys(draft.files), ['scripts/check.sh']);
    assert.equal(draft.title, 'Careful review', 'the item keeps its title and metadata');
    assert.equal(f.wb.approvals().some(a => a.revision === kept.revision), false, 'kept changes are a draft');
    assert.equal(f.wb.listItems().length, 1, 'no new item');
    assert.equal(copy(f, item.id, f.agents)?.state, 'drifted', 'still edited until approved');
    // Keeping again from the old revision is a conflict, not an overwrite.
    assert.throws(() => f.deployment.keepCopy({ itemId: item.id, targetId: f.codex.id, expect: first }), hasCode('REVISION_CONFLICT'));
    const adopted = f.deployment.approveKept({ itemId: item.id, targetId: f.codex.id, expect: kept.revision });
    assert.equal(adopted.method, 'adopted'); assert.equal(adopted.approved, true);
    const now = copy(f, item.id, f.agents)!;
    assert.equal(now.state, 'installed'); assert.equal(now.matches, true); assert.equal(now.receiptId, adopted.receipt.id);
    assert.equal(adopted.receipt.revision, kept.revision);
    const after = fs.statSync(path.join(f.agents, 'SKILL.md'));
    assert.equal(after.ino, stat.ino, 'the folder was not moved or rewritten'); assert.equal(after.mtimeMs, stat.mtimeMs);
    assert.equal(fs.existsSync(path.join(f.wb.local, 'replaced')), false, 'nothing was set aside');
    assert.deepEqual(f.wb.installs()[item.id], ['codex']);
    assert.equal(f.deployment.approveKept({ itemId: item.id, targetId: f.codex.id, expect: kept.revision }).method, 'unchanged');
  } finally { f.close(); }
});

test('a differing external copy can be kept; approval refuses when the folder changed after keeping', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.') });
    f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true });
    fs.mkdirSync(f.claudeCopy, { recursive: true }); fs.writeFileSync(path.join(f.claudeCopy, 'SKILL.md'), skill('Written by hand.'));
    fs.writeFileSync(path.join(f.claudeCopy, '.DS_Store'), 'x');
    assert.equal(copy(f, item.id, f.claudeCopy)?.matches, false);
    const kept = f.deployment.keepCopy({ itemId: item.id, targetId: f.claude.id, expect: f.wb.getItem(item.id).revision });
    assert.equal(kept.summary, 'Kept changes from the Claude copy');
    // Finder's folder settings are no part of the copy: not kept, and no reason for the folder not to match.
    assert.deepEqual(kept.ignored, []); assert.equal(kept.exact, true);
    // Changed after keeping: approving refuses and approves nothing.
    fs.appendFileSync(path.join(f.claudeCopy, 'SKILL.md'), 'Changed after keeping.\n');
    assert.throws(() => f.deployment.approveKept({ itemId: item.id, targetId: f.claude.id, expect: kept.revision }), hasCode('TARGET_CHANGED'));
    assert.equal(f.wb.approvals().some(a => a.revision === kept.revision), false, 'nothing approved when the folder does not match');
    fs.writeFileSync(path.join(f.claudeCopy, 'SKILL.md'), skill('Written by hand.'));
    const adopted = f.deployment.approveKept({ itemId: item.id, targetId: f.claude.id, expect: kept.revision });
    assert.equal(adopted.method, 'adopted');
    assert.equal(copy(f, item.id, f.claudeCopy)?.state, 'installed');
    assert.equal(fs.readFileSync(path.join(f.claudeCopy, 'SKILL.md'), 'utf8'), skill('Written by hand.'));
    // The Agents copy Kiln installed earlier is now behind the kept revision, and Update brings it along.
    assert.equal(copy(f, item.id, f.agents)?.outdated, true);
    assert.deepEqual(f.deployment.updateInstalls({ itemId: item.id }).updated.map(u => u.label), ['Agents']);
    assert.equal(fs.readFileSync(path.join(f.agents, 'SKILL.md'), 'utf8'), skill('Written by hand.'));
  } finally { f.close(); }
});

test('a kept copy is exact only when nothing was left out, even an ignored folder holding no files', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.') });
    f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true });
    fs.writeFileSync(path.join(f.agents, 'SKILL.md'), skill('Edited in the folder.'));
    fs.mkdirSync(path.join(f.agents, 'node_modules'));
    const kept = f.deployment.keepCopy({ itemId: item.id, targetId: f.codex.id, expect: f.wb.getItem(item.id).revision });
    assert.deepEqual(kept.ignored, ['node_modules']); assert.equal(kept.exact, false, 'an ignored entry was not kept, so the folder is not the revision');
    assert.equal(f.wb.getRevision(item.id, kept.revision).content, skill('Edited in the folder.'));
    fs.rmdirSync(path.join(f.agents, 'node_modules')); fs.writeFileSync(path.join(f.agents, 'SKILL.md'), skill('Edited again.'));
    const again = f.deployment.keepCopy({ itemId: item.id, targetId: f.codex.id, expect: kept.revision });
    assert.deepEqual(again.ignored, []); assert.equal(again.exact, true);
  } finally { f.close(); }
});

test('keeping refuses links inside the copy, a renamed skill and a copy that already matches', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.') });
    f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true });
    const expect = f.wb.getItem(item.id).revision;
    assert.throws(() => f.deployment.keepCopy({ itemId: item.id, targetId: f.codex.id, expect }), hasCode('NOTHING_TO_KEEP'));
    const outside = path.join(f.root, 'secret.txt'); fs.writeFileSync(outside, 'private');
    fs.symlinkSync(outside, path.join(f.agents, 'secret.txt'));
    assert.throws(() => f.deployment.keepCopy({ itemId: item.id, targetId: f.codex.id, expect }), hasCode('SYMLINK_REJECTED'));
    fs.rmSync(path.join(f.agents, 'secret.txt'));
    fs.writeFileSync(path.join(f.agents, 'SKILL.md'), skill('Renamed.').replace('name: careful-review', 'name: other-name'));
    assert.throws(() => f.deployment.keepCopy({ itemId: item.id, targetId: f.codex.id, expect }), hasCode('NAME_CHANGED'));
    assert.equal(f.wb.getItem(item.id).revision, expect, 'nothing was saved');
  } finally { f.close(); }
});

test('an agent definition edited in place can be kept and adopted', () => {
  const f = fixture();
  try {
    const agent = (body: string) => `---\nname: reviewer\ndescription: Review code\n---\n${body}\n`;
    const item = f.wb.create({ title: 'Reviewer', kind: 'agent', content: agent('Read the diff.'), agent: { provider: 'claude', filename: 'reviewer.md' } });
    f.deployment.installSkill({ itemId: item.id, targetId: f.claude.id, confirm: true });
    const file = path.join(f.home, '.claude', 'agents', 'reviewer.md');
    fs.writeFileSync(file, agent('Read the diff twice.'));
    const kept = f.deployment.keepCopy({ itemId: item.id, targetId: f.claude.id, expect: f.wb.getItem(item.id).revision });
    assert.equal(kept.summary, 'Kept changes from the Claude copy'); assert.equal(kept.exact, true);
    assert.equal(f.wb.getRevision(item.id).content, agent('Read the diff twice.'));
    assert.equal(f.deployment.approveKept({ itemId: item.id, targetId: f.claude.id, expect: kept.revision }).method, 'adopted');
    assert.equal(f.deployment.installations(item.id)[0].state, 'installed');
  } finally { f.close(); }
});

test('a copy deleted outside Kiln can be installed again or forgotten', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.') });
    f.deployment.installSkill({ itemId: item.id, targetId: f.claude.id, confirm: true });
    const applied = () => f.deployment.receipts().filter(r => r.destination === f.claudeCopy).at(-1)?.status;
    fs.rmSync(f.claudeCopy, { recursive: true });
    assert.equal(copy(f, item.id, f.claudeCopy), undefined);
    assert.equal(applied(), 'applied', 'still recorded until someone decides');
    // Choosing Install puts the approved version back: nothing is there to lose.
    assert.equal(f.deployment.installSkill({ itemId: item.id, targetId: f.claude.id, confirm: true }).method, 'installed');
    assert.equal(copy(f, item.id, f.claudeCopy)?.state, 'installed');
    // Removing a deleted copy forgets it: Kiln stops expecting a copy there.
    fs.rmSync(f.claudeCopy, { recursive: true });
    assert.equal(f.deployment.removeSkill({ itemId: item.id, targetId: f.claude.id, confirm: true }).method, 'forgotten');
    assert.equal(applied(), 'uninstalled');
    assert.ok(!fs.existsSync(f.claudeCopy));
  } finally { f.close(); }
});

test('a copy Kiln wrote that already holds an approved version is recorded as it, with nothing to decide', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.') });
    f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true });
    const one = fs.readFileSync(path.join(f.agents, 'SKILL.md'), 'utf8');
    // Edited in place, and that edit approved without Keep these changes (or on another machine): the copy is the approved version.
    fs.writeFileSync(path.join(f.agents, 'SKILL.md'), skill('Version two.'));
    edit(f.wb, item.id, skill('Version two.'));
    assert.equal(copy(f, item.id, f.agents)?.state, 'drifted', 'not approved yet: still an edit');
    approve(f.wb, item.id);
    const settled = copy(f, item.id, f.agents)!;
    assert.equal(settled.state, 'installed');
    assert.equal(settled.outdated, undefined);
    assert.equal(f.deployment.receipts().filter(r => r.destination === f.agents).at(-1)?.revision, f.wb.getItem(item.id).revision);
    // Put back to the first approved version by another tool: recorded as that one, so it is simply outdated.
    fs.writeFileSync(path.join(f.agents, 'SKILL.md'), one);
    const older = copy(f, item.id, f.agents)!;
    assert.equal(older.state, 'installed');
    assert.equal(older.outdated, true);
    // An edit that matches no approved version stays an edit.
    fs.appendFileSync(path.join(f.agents, 'SKILL.md'), 'Local note.\n');
    assert.equal(copy(f, item.id, f.agents)?.state, 'drifted');
  } finally { f.close(); }
});

test('Python bytecode caches and Finder settings in a copy are no edit, while a repository or dependencies in it still are', () => {
  const f = fixture();
  try {
    const py = Buffer.from('print("measured")\n').toString('base64');
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.'), files: { 'scripts/measure.py': py } });
    f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true });
    // Running the skill's script leaves a bytecode cache, sometimes empty (as on the Windows machine that reported this), and
    // Finder leaves its folder settings.
    fs.mkdirSync(path.join(f.agents, 'scripts', '__pycache__'));
    assert.equal(copy(f, item.id, f.agents)?.state, 'installed', 'an empty bytecode cache folder is no edit');
    fs.writeFileSync(path.join(f.agents, 'scripts', '__pycache__', 'measure.cpython-313.pyc'), 'bytecode');
    fs.writeFileSync(path.join(f.agents, '.DS_Store'), 'finder');
    const installed = copy(f, item.id, f.agents)!;
    assert.equal(installed.state, 'installed');
    assert.equal(installed.matches, true);
    const compared = f.deployment.compare({ itemId: item.id, targetId: f.codex.id });
    assert.deepEqual(compared.files.map(file => `${file.path} ${file.status}`), ['SKILL.md same', 'scripts/measure.py same']);
    // An identical copy Kiln didn't write, caches and all, is found and taken over rather than called different.
    fs.cpSync(f.agents, f.claudeCopy, { recursive: true });
    assert.equal(copy(f, item.id, f.claudeCopy)?.state, 'external');
    assert.equal(copy(f, item.id, f.claudeCopy)?.matches, true);
    assert.equal(f.deployment.installSkill({ itemId: item.id, targetId: f.claude.id, confirm: true }).method, 'adopted');
    // Kept as it is, nothing was left out that the folder holds as part of the skill.
    fs.appendFileSync(path.join(f.agents, 'SKILL.md'), 'Local note.\n');
    const kept = f.deployment.keepCopy({ itemId: item.id, targetId: f.codex.id, expect: f.wb.getItem(item.id).revision });
    assert.deepEqual(kept.ignored, []); assert.equal(kept.exact, true);
    // Removal still takes the whole folder, caches included.
    f.deployment.removeSkill({ itemId: item.id, targetId: f.claude.id, confirm: true });
    assert.equal(fs.existsSync(f.claudeCopy), false);
    // A repository or installed dependencies are not disposable: the copy still differs, so nothing deletes them unasked.
    f.deployment.installSkill({ itemId: item.id, targetId: f.claude.id, confirm: true });
    fs.mkdirSync(path.join(f.claudeCopy, '.git'));
    assert.equal(copy(f, item.id, f.claudeCopy)?.state, 'drifted');
  } finally { f.close(); }
});

test('a link to a different folder says where it points and can be kept; installing the draft replaces only the link', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.') });
    f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true });
    // Claude's folder links into another client's own skills folder, which holds a patched version (as on the reporting machine).
    const elsewhere = path.join(f.home, '.codex', 'skills', 'careful-review');
    fs.mkdirSync(path.join(elsewhere, 'patches'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'SKILL.md'), skill('Patched.'));
    fs.writeFileSync(path.join(elsewhere, 'patches', 'README.md'), 'Local patches.\n');
    fs.mkdirSync(path.dirname(f.claudeCopy), { recursive: true });
    fs.symlinkSync(elsewhere, f.claudeCopy, 'junction');
    const linked = copy(f, item.id, f.claudeCopy)!;
    assert.deepEqual([linked.linked, linked.matches], [true, false]);
    const compared = f.deployment.compare({ itemId: item.id, targetId: f.claude.id });
    assert.equal(compared.linkedTo, fs.realpathSync(elsewhere));
    assert.deepEqual(compared.files.map(file => `${file.path} ${file.status}`), ['SKILL.md changed', 'patches/README.md only_installed']);
    assert.equal(f.deployment.compare({ itemId: item.id, targetId: f.codex.id }).linkedTo, null);
    // Keeping reads the folder the link points to. The link can't be recorded as installed as it is, so the result is not exact.
    const kept = f.deployment.keepCopy({ itemId: item.id, targetId: f.claude.id, expect: f.wb.getItem(item.id).revision });
    assert.deepEqual([kept.linked, kept.exact], [true, false]);
    const draft = f.wb.getRevision(item.id, kept.revision);
    assert.equal(draft.content, skill('Patched.'));
    assert.deepEqual(Object.keys(draft.files), ['patches/README.md']);
    // Installing the kept draft replaces the link with a real copy of the same files; the folder it pointed to stays as it was.
    approve(f.wb, item.id);
    f.deployment.installSkill({ itemId: item.id, targetId: f.claude.id, expectRevision: kept.revision, confirm: true });
    assert.equal(fs.lstatSync(f.claudeCopy).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(f.claudeCopy, 'patches', 'README.md'), 'utf8'), 'Local patches.\n');
    assert.equal(copy(f, item.id, f.claudeCopy)?.state, 'installed');
    assert.equal(fs.readFileSync(path.join(elsewhere, 'SKILL.md'), 'utf8'), skill('Patched.'));
  } finally { f.close(); }
});

test('a link that took the place of a copy Kiln installed can be kept and installed over; a failed install puts the link back', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.') });
    f.deployment.installSkill({ itemId: item.id, targetId: f.claude.id, confirm: true });
    // Another installer replaced Kiln's copy in Claude with a link to a patched version: Kiln's receipt for the folder stays open.
    const elsewhere = path.join(f.home, 'patched', 'careful-review');
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'SKILL.md'), skill('Patched.'));
    fs.rmSync(f.claudeCopy, { recursive: true });
    fs.symlinkSync(elsewhere, f.claudeCopy, 'junction');
    const kept = f.deployment.keepCopy({ itemId: item.id, targetId: f.claude.id, expect: f.wb.getItem(item.id).revision });
    approve(f.wb, item.id);
    // An install that fails after the link was removed, closing Kiln's old copy or installing, leaves the link as it was.
    const service = f.deployment as unknown as Record<'plan' | 'setAside', unknown>;
    for (const step of ['setAside', 'plan'] as const) {
      const original = service[step];
      service[step] = () => { throw new WorkbenchError('LIBRARY_BUSY', 'Busy.'); };
      assert.throws(() => f.deployment.installSkill({ itemId: item.id, targetId: f.claude.id, expectRevision: kept.revision, confirm: true }), hasCode('LIBRARY_BUSY'));
      service[step] = original;
      assert.equal(fs.lstatSync(f.claudeCopy).isSymbolicLink(), true, step);
      assert.equal(fs.realpathSync(f.claudeCopy), fs.realpathSync(elsewhere), step);
    }
    const installed = f.deployment.installSkill({ itemId: item.id, targetId: f.claude.id, expectRevision: kept.revision, confirm: true });
    assert.equal(installed.method, 'installed');
    assert.equal(fs.lstatSync(f.claudeCopy).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(f.claudeCopy, 'SKILL.md'), 'utf8'), skill('Patched.'));
    assert.equal(copy(f, item.id, f.claudeCopy)?.state, 'installed');
    assert.equal(fs.readFileSync(path.join(elsewhere, 'SKILL.md'), 'utf8'), skill('Patched.'));
  } finally { f.close(); }
});

test('an attachment named __pycache__ or .DS_Store is a problem to fix before approving or installing, and working files never gain one', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.'), files: { 'scripts/__pycache__/run.cpython-312.pyc': Buffer.from('cache').toString('base64') } });
    assert.match(validateContent(f.wb.getRevision(item.id)).join('\n'), /Remove the attachment scripts\/__pycache__\/run\.cpython-312\.pyc: Python writes __pycache__/);
    assert.throws(() => approve(f.wb, item.id), hasCode('VALIDATION_FAILED'));
    assert.throws(() => f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true }), (error: unknown) => hasCode('VALIDATION_FAILED')(error) && /Remove the attachment/.test((error as Error).message));
    assert.equal(fs.existsSync(f.agents), false);
    // Python and Finder writing into the library's working files make no draft: their files are no attachment.
    const clean = f.wb.create({ title: 'Clean review', kind: 'skill', content: skill('Clean.').replace('careful-review', 'clean-review'), files: { 'scripts/run.py': Buffer.from('print(1)\n').toString('base64') } });
    const files = path.join(f.wb.itemDir(clean.id), 'files');
    fs.mkdirSync(path.join(files, 'scripts', '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(files, 'scripts', '__pycache__', 'run.cpython-312.pyc'), 'cache');
    fs.writeFileSync(path.join(files, '.DS_Store'), 'finder');
    f.wb.refresh();
    assert.equal(f.wb.getItem(clean.id).revision, clean.revision);
    assert.deepEqual(Object.keys(f.wb.getRevision(clean.id).files), ['scripts/run.py']);
  } finally { f.close(); }
});

/**
 * What Kiln before 0.27.4 left: version one installed, then version two, with a .DS_Store attachment, approved and installed over it.
 * Version two's receipt counted that file and keeps version one to roll back to.
 */
function legacyInstall() {
  const f = fixture();
  const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('One.') });
  f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true });
  // Both receipts dated in the past, as they were, so what this test does next comes after them.
  const one = { ...f.deployment.receipts().at(-1)!, createdAt: new Date(Date.now() - 2000).toISOString() };
  fs.writeFileSync(path.join(f.wb.local, 'receipts', `${one.id}.json`), JSON.stringify(one));
  const files = { '.DS_Store': Buffer.from('finder').toString('base64'), 'notes.md': Buffer.from('Notes.\n').toString('base64') };
  const two = edit(f.wb, item.id, skill('Two.')).revision;
  f.wb.update({ id: item.id, expect: two, summary: 'Notes', value: { ...f.wb.authoring(item.id), files } });
  const revision = f.wb.getItem(item.id).revision;
  const approvals = path.join(f.wb.canonical, 'approvals'), [file] = fs.readdirSync(approvals);
  const record = JSON.parse(fs.readFileSync(path.join(approvals, file), 'utf8')), id = randomUUID();
  fs.writeFileSync(path.join(approvals, `${id}.json`), JSON.stringify({ ...record, id, revision }));
  fs.writeFileSync(path.join(f.agents, 'SKILL.md'), skill('Two.'));
  for (const [name, value] of Object.entries(files)) fs.writeFileSync(path.join(f.agents, name), Buffer.from(value, 'base64'));
  const receipt = { ...one, id: randomUUID(), planId: randomUUID(), revision, hash: digest({ 'SKILL.md': Buffer.from(skill('Two.')).toString('base64'), ...files }),
    previousHash: one.hash, previousFiles: { 'SKILL.md': Buffer.from(skill('One.')).toString('base64') }, previousRevision: one.revision, createdAt: new Date(Date.now() - 1000).toISOString() };
  fs.writeFileSync(path.join(f.wb.local, 'receipts', `${receipt.id}.json`), JSON.stringify(receipt));
  // A new service, as after a restart: nothing has listed the copies yet.
  return { ...f, deployment: new DeploymentService(f.wb), item, one, receipt };
}

test('a copy Kiln installed before 0.27.4 of a revision with a .DS_Store attachment reads as installed, and rolls back or uninstalls directly; an edit still shows', () => {
  const rolledBack = (f: ReturnType<typeof legacyInstall>) => {
    const reversal = f.deployment.rollback({ receiptId: f.receipt.id, expectState: f.receipt.hash, confirm: true });
    assert.deepEqual([reversal.status, reversal.revision], ['applied', f.one.revision]);
    assert.deepEqual(fs.readdirSync(f.agents), ['SKILL.md']);
    assert.equal(fs.readFileSync(path.join(f.agents, 'SKILL.md'), 'utf8'), skill('One.'));
    assert.equal(copy(f, f.item.id, f.agents)?.state, 'installed');
  };
  let f = legacyInstall();
  try {
    // A real edit still reads as one, and neither rollback nor uninstall overwrites it.
    fs.appendFileSync(path.join(f.agents, 'notes.md'), 'Local edit.\n');
    assert.throws(() => f.deployment.rollback({ receiptId: f.receipt.id, expectState: f.receipt.hash, confirm: true }), hasCode('TARGET_DRIFTED'));
    assert.throws(() => f.deployment.uninstall({ receiptId: f.receipt.id, expectState: f.receipt.hash, confirm: true }), hasCode('TARGET_DRIFTED'));
    assert.equal(copy(f, f.item.id, f.agents)?.state, 'drifted');
  } finally { f.close(); }
  // Before anything lists the copies: uninstalling removes the copy, and rolling back restores version one as the receipt recorded.
  f = legacyInstall();
  try {
    f.deployment.uninstall({ receiptId: f.receipt.id, expectState: f.receipt.hash, confirm: true });
    assert.equal(fs.existsSync(f.agents), false);
  } finally { f.close(); }
  f = legacyInstall();
  try { rolledBack(f); } finally { f.close(); }
  // Listed first, it reads as installed without a new receipt, so the receipt keeps its history and rolls back the same.
  f = legacyInstall();
  try {
    const count = f.deployment.receipts().length;
    assert.equal(copy(f, f.item.id, f.agents)?.state, 'installed');
    assert.equal(f.deployment.receipts().length, count);
    assert.equal(f.deployment.drift().find(r => r.destination === f.agents)?.drifted, false);
    rolledBack(f);
  } finally { f.close(); }
});

test('a comparison says what Kiln installed, when the copy last changed and which earlier version it holds', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Careful review', kind: 'skill', content: skill('Version one.') });
    const first = f.wb.getItem(item.id).revision;
    f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true });
    const one = fs.readFileSync(path.join(f.agents, 'SKILL.md'), 'utf8');
    fs.appendFileSync(path.join(f.agents, 'SKILL.md'), 'Local note.\n');
    const edited = f.deployment.compare({ itemId: item.id, targetId: f.codex.id });
    assert.equal(edited.wrote?.revision, first);
    assert.ok(edited.wrote!.at && edited.savedAt && edited.changedAt);
    assert.ok(Date.parse(edited.changedAt!) >= Date.parse(edited.wrote!.at) - 1000);
    assert.equal(edited.same, null, 'an edit is no revision');
    // A newer version is saved; the copy goes back to the first one: it is that older revision, not an edit.
    edit(f.wb, item.id, skill('Version two.'));
    fs.writeFileSync(path.join(f.agents, 'SKILL.md'), one);
    const older = f.deployment.compare({ itemId: item.id, targetId: f.codex.id });
    assert.deepEqual(older.same && { revision: older.same.revision, approved: older.same.approved }, { revision: first, approved: true });
    assert.equal(older.revision, f.wb.getItem(item.id).revision);
  } finally { f.close(); }
});

test('a patch or a .pth file is compared as text by what it holds; bytes that are not text, and known binary types, stay binary, whole for the agent', () => {
  const f = fixture();
  try {
    const item = f.wb.create({ title: 'Patched tool', kind: 'skill', content: skill('Apply the patch.'), files: { 'patches/fix.diff': Buffer.from('--- a\n+++ b\n-old\n+new\n').toString('base64') } });
    f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true });
    fs.writeFileSync(path.join(f.agents, 'patches', 'fix.diff'), '--- a\n+++ b\n-old\n+newer\n');
    fs.writeFileSync(path.join(f.agents, 'patches', 'utf8.pth'), 'import sys; sys.flags.utf8_mode\n');
    fs.writeFileSync(path.join(f.agents, 'patches', 'blob'), Buffer.from([1, 0, 2, 3]));
    fs.writeFileSync(path.join(f.agents, 'empty.png'), '');
    const shown = f.deployment.compare({ itemId: item.id, targetId: f.codex.id }), whole = f.deployment.compare({ itemId: item.id, targetId: f.codex.id, full: true });
    const file = (c: typeof shown, name: string) => c.files.find(x => x.path === name)!;
    assert.deepEqual(['patches/fix.diff', 'patches/utf8.pth', 'patches/blob', 'empty.png'].map(name => [name, file(shown, name).text]), [['patches/fix.diff', true], ['patches/utf8.pth', true], ['patches/blob', false], ['empty.png', false]]);
    assert.equal(file(shown, 'patches/fix.diff').installed, '--- a\n+++ b\n-old\n+newer\n');
    assert.equal(file(shown, 'patches/utf8.pth').installed, 'import sys; sys.flags.utf8_mode\n');
    // The dialog shows a binary file by size; the agent gets its bytes, so its copy of each side is complete.
    assert.equal(file(shown, 'patches/blob').data, undefined);
    assert.deepEqual(file(whole, 'patches/blob').data, { library: null, installed: Buffer.from([1, 0, 2, 3]).toString('base64') });
    assert.equal(file(whole, 'patches/fix.diff').data, undefined, 'text is sent as text');
    assert.deepEqual(file(whole, 'empty.png').data, { library: null, installed: '' }, 'an empty file is a file');
    // Text UTF-8 would change (a UTF-16 PowerShell script) is still shown as text, and travels as its bytes too.
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Write-Host ok\r\n', 'utf16le')]);
    fs.writeFileSync(path.join(f.agents, 'helper.ps1'), utf16);
    const again = f.deployment.compare({ itemId: item.id, targetId: f.codex.id, full: true });
    assert.equal(file(again, 'helper.ps1').text, true);
    assert.deepEqual(file(again, 'helper.ps1').data, { library: null, installed: utf16.toString('base64') });
  } finally { f.close(); }
});

test('the dialog gets a long file cut and the agent gets it whole, with the same fingerprint, which an edit past the cut still changes', () => {
  const f = fixture();
  try {
    const long = 'A line of the guide.\n'.repeat(12_000);
    const item = f.wb.create({ title: 'Long guide', kind: 'skill', content: skill('Read guide.md.'), files: { 'guide.md': Buffer.from(long).toString('base64') } });
    f.deployment.installSkill({ itemId: item.id, targetId: f.codex.id, confirm: true });
    fs.writeFileSync(path.join(f.agents, 'guide.md'), long + 'An ending added here.\n');
    const shown = f.deployment.compare({ itemId: item.id, targetId: f.codex.id }), whole = f.deployment.compare({ itemId: item.id, targetId: f.codex.id, full: true });
    const guide = (c: typeof shown) => c.files.find(file => file.path === 'guide.md')!;
    assert.match(guide(shown).installed!, /… truncated for display$/);
    assert.equal(guide(whole).installed, long + 'An ending added here.\n');
    assert.equal(comparisonFingerprint(shown), comparisonFingerprint(whole), 'an explanation made from whole files is current in the dialog');
    // The same length, edited past the cut: the dialog's text is unchanged, the fingerprint is not.
    fs.writeFileSync(path.join(f.agents, 'guide.md'), long + 'An ending changed here.\n'.slice(0, 22));
    const later = f.deployment.compare({ itemId: item.id, targetId: f.codex.id });
    assert.equal(guide(later).installed, guide(shown).installed);
    assert.notEqual(comparisonFingerprint(later), comparisonFingerprint(shown));
  } finally { f.close(); }
});
