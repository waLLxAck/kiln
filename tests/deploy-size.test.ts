// A skill Kiln keeps (up to 25 MiB of attachments, plus SKILL.md) can be larger than an installed folder may be (25 MiB with
// SKILL.md, packages/deployment/service.ts `readDestination`). That is found when the install is planned, before anything is
// written: no `.kiln-stage-` folder, no receipt, no journal, and the destination as it was. Cloud bundles keep carrying it.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import { HomeFiles } from '../packages/home/service';
import { MAX_ATTACHMENT_BYTES } from '../packages/protocol/limits';
import { encodeBundle } from '../packages/cloud/bundles';

let scratch = '';
before(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-deploy-size-')); });
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
type Any = any;
const code = (expected: string) => (error: unknown) => { assert.equal((error as { code?: string }).code, expected, (error as Error).message); return true; };

function machine() {
  const root = fs.mkdtempSync(path.join(scratch, 'm-')), home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const wb = new Workbench(path.join(root, 'library'), path.join(root, 'private'));
  const router = new Router(wb, { composer: null, describer: null, home: new HomeFiles({ home, privateRoot: path.join(root, 'private-home'), env: {} }) });
  const claude = wb.enroll({ name: 'Claude', root: home, provider: 'claude', scope: 'personal', profile: 'Personal' });
  const call = (method: string, args: unknown = {}): Any => router.call(method, args);
  return { root, home, wb, router, claude, call, close: () => wb.close() };
}
/** Everything under a folder, as relative paths: what a failed install might have left. */
const tree = (dir: string): string[] => fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(p => String(p).replace(/\\/g, '/')).sort() : [];

test('a skill over 25 MiB with SKILL.md is blocked when planned, and nothing is staged, received or journalled', () => {
  const m = machine();
  try {
    const content = `---\nname: big-data\ndescription: Works with one large reference file.\n---\n\n# Procedure\nRead data.bin.\n`;
    const item = m.wb.create({ title: 'Big data', kind: 'skill', content, files: { 'data.bin': Buffer.alloc(MAX_ATTACHMENT_BYTES, 1).toString('base64') } });
    m.wb.approve({ id: item.id, revision: item.revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
    const skills = path.join(m.home, '.claude', 'skills'), before = tree(skills);
    const plan = m.call('deploy.plan', { itemId: item.id, revision: item.revision, targetId: m.claude.id });
    assert.match(plan.blocked, /^TARGET_TOO_LARGE: An installed skill folder holds at most 25 MiB, SKILL\.md included/);
    assert.throws(() => m.call('deploy.apply', { planId: plan.id, expectState: plan.expectedState, confirm: true }), code('TARGET_BLOCKED'));
    // Sync's path (`kiln sync`, auto-sync) says why in words and changes nothing either, with or without force.
    for (const force of [false, true]) assert.match(m.router.deployments.installApproved(item.id, m.claude, { force }), /^skipped: .*larger than an installed skill folder can be/);
    assert.deepEqual(tree(skills), before, 'no .kiln-stage- folder and no partial copy');
    assert.equal(m.call('deploy.installations', { itemId: item.id }).filter((c: Any) => c.receipt || c.state === 'installed').length, 0);
    const receipts = path.join(m.wb.local, 'receipts');
    assert.deepEqual(tree(receipts).filter(f => f.endsWith('.json')), [], 'no receipt, partial or otherwise');
    assert.deepEqual(tree(path.join(m.wb.local, 'journals')), [], 'no journal');
    // The bundle Kiln Cloud carries still holds it whole: the limit is the installed folder's, not the library's.
    const frozen = m.call('cloudLocal.freeze', { itemId: item.id, revision: item.revision, expect: m.call('cloudLocal.previewFreeze', { itemId: item.id, revision: item.revision }).digest, confirm: true });
    assert.ok(encodeBundle(frozen.bundle).length > MAX_ATTACHMENT_BYTES);

    // Install with Replace over a different folder of the same name: refused first, so that folder is never set aside.
    const existing = path.join(skills, 'big-data');
    fs.mkdirSync(existing, { recursive: true }); fs.writeFileSync(path.join(existing, 'SKILL.md'), 'mine\n');
    assert.throws(() => m.call('skills.install', { itemId: item.id, targetId: m.claude.id, replace: true, confirm: true }), code('TARGET_TOO_LARGE'));
    assert.deepEqual(tree(skills), ['big-data', 'big-data/SKILL.md']);
    assert.equal(fs.readFileSync(path.join(existing, 'SKILL.md'), 'utf8'), 'mine\n');
    assert.deepEqual(tree(path.join(m.wb.local, 'replaced')), [], 'nothing set aside');
  } finally { m.close(); }
});
