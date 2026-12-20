import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeArguments } from '../packages/agent/claude';
import { codexArguments, type RunInput } from '../packages/agent/codex';
import { CloudConflicts } from '../packages/cloud/conflicts';
import type { ConflictPreview } from '../packages/cloud/conflict-contract';
import { hasMarkers, marked, mergeResult, mergeSkill, type ConflictHunk } from '../packages/cloud/conflict-merge';
import { BUNDLE_FORMAT, BUNDLE_VERSION, validateBundle, type PortableBundle } from '../packages/cloud/bundles';
import { acceptCloudEdit } from '../apps/desktop/cloud-edit';
import { AgentService } from '../packages/agent/service';
import type { CompareResult } from '../packages/agent/compare';
import type { Comparison } from '../packages/deployment/service';
import type { GuidedSync } from '../packages/cloud/guided';
import type { CloudSync, SyncDeps } from '../packages/cloud/sync';
import { revisionHash } from '../packages/domain/content';
import { renderedDigest } from '../packages/domain/portable';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import { approve, desk, edit, publish, skill } from './cloud-sync-desk';
import { CONFIG } from './cloud-machines';

test('combines independent changes including adjacent lines, deletion, repeated edits, CRLF and missing final newline', () => {
  for (const [base, left, right, output] of [
    ['A\nB\nC', 'L\nB\nC', 'A\nR\nC', 'L\nR\nC'],
    ['A\nB\nC', 'B\nC', 'A\nB\nC\nD', 'B\nC\nD'],
    ['A\r\nB\r\nC', 'A\r\nX\r\nB\r\nC', 'A\r\nB\r\nY', 'A\r\nX\r\nB\r\nY'],
    ['x\ny\nz\n', 'X\ny\nz\n', 'X\ny\nZ\n', 'X\ny\nZ\n'],
    ['a', '', 'a', ''], ['a', 'a', '', ''], ['a', 'b', 'b', 'b'],
  ]) assert.equal(mergeResult(mergeSkill(base, left, right), []), output);
});

test('overlapping edits are grouped transitively, same-gap inserts require a decision, and every Git marker blocks saving', () => {
  const result = mergeSkill('a\nb\nc\nd\ne\nf\n', 'L\nb\nC\nd\ne\nX\nf\n', 'R\nd\ne\nY\nf\n');
  const hunks = result.filter((part): part is ConflictHunk => typeof part !== 'string');
  assert.deepEqual(hunks, [
    { line: 1, original: 'a\nb\nc\n', local: 'L\nb\nC\n', cloud: 'R\n' },
    { line: 6, original: '', local: 'X\n', cloud: 'Y\n' },
  ]);
  assert.equal(mergeResult(result, [{ choice: 'local' }, { choice: 'both' }]), 'L\nb\nC\nd\ne\nX\nY\nf\n');
  assert.equal(mergeResult(result, [{ choice: 'cloud' }, { choice: 'manual', text: 'Z\n' }]), 'R\nd\ne\nZ\nf\n');
  assert.ok(hasMarkers(mergeResult(result, [null, { choice: 'local' }])));
  for (const marker of ['<<<<<<< THIS MACHINE', '=======', '  >>>>>>> KILN CLOUD', '||||||| original'])
    assert.ok(hasMarkers('ok\r\n' + marker + '\r\n'));
  assert.deepEqual(mergeSkill(null, 'mine', 'yours'), [{ line: 1, original: null, local: 'mine', cloud: 'yours' }]);
  // Without an original every place that differs is a choice, and taking one side everywhere gives back its exact text.
  const [mine, yours] = ['a\nb\nsame\r\nc\nd', 'A\nsame\r\nc\nnew\nd\n'], unknown = mergeSkill(null, mine, yours), places = unknown.filter(part => typeof part !== 'string');
  assert.deepEqual(places, [{ line: 1, original: null, local: 'a\nb\n', cloud: 'A\n' }, { line: 5, original: null, local: 'd', cloud: 'new\nd\n' }]);
  assert.ok(hasMarkers(mergeResult(unknown, [])), 'nothing is decided by itself');
  assert.equal(mergeResult(unknown, places.map(() => ({ choice: 'local' }))), mine);
  assert.equal(mergeResult(unknown, places.map(() => ({ choice: 'cloud' }))), yours);
  const lines = (word: string) => Array.from({ length: 900 }, (_, i) => i % 2 ? 'same' + i : word + i).join('\n');
  assert.equal(mergeSkill(null, lines('a'), lines('b')).length, 1, 'hundreds of places are one choice of the whole text');
  assert.equal(marked(hunks[1]), '<<<<<<< THIS MACHINE\nX\n=======\nY\n>>>>>>> KILN CLOUD\n');
});

const device = 'testdevice012345';
const baseId = 'b'.repeat(32), releaseId = 'c'.repeat(32), libraryId = 'd'.repeat(64);
const body = (a: string, b = 'second') => skill('example', a + '\nseparator\n' + b);
function fixture(t: TestContext, options: { /** Kiln Cloud's version has another notes.txt, and a file this machine's lacks. */ changedFile?: boolean; local?: string; noBase?: boolean; candidate?: boolean; /** Kiln Cloud still has the version the local edit was made from. */ ahead?: boolean; rpc?: (method: string, args: any) => unknown } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-merge-'));
  const wb = new Workbench(path.join(root, 'library'), path.join(root, 'private'));
  const router = new Router(wb, { composer: null });
  const { library } = router.cloudLocal.identity({ create: true, confirm: true });
  const attached = Buffer.from('unchanged attachment').toString('base64');
  const base = wb.create({ title: 'Example', kind: 'skill', content: body('original'), files: { 'notes.txt': attached } });
  const itemId = base.id;
  const local = edit(wb, itemId, r => { r.content = options.local ?? body('local'); });
  const pack = (content: string, changedFile = false) => {
    const { title, description, tags, collection, source, licence } = wb.getRevision(itemId);
    const files: Record<string, string> = changedFile ? { 'notes.txt': Buffer.from([0, 1, 2]).toString('base64'), 'scripts/new.py': attached } : { 'notes.txt': attached };
    const authoring = { title, description, tags, collection, source, licence, content, files };
    return validateBundle({ format: BUNDLE_FORMAT, version: BUNDLE_VERSION, library, item: itemId, name: 'example',
      kind: 'skill', hashVersion: 2, authoring, rendered: renderedDigest(content, files), revision: revisionHash({ ...authoring, kind: 'skill' }) });
  };
  const original = pack(body('original')), cloud = options.ahead ? original : pack(body('cloud', 'new second'), options.changedFile);
  const variant = { base: original.revision, revision: local.revision };
  const transport = {}, calls: string[] = [], prompts: RunInput[] = [];
  const state = { seq: 2, session: 1, now: 1000, error: false, variant: true, base: original.revision, candidate: options.candidate, prior: baseId, libraryId, included: true, onRefresh: undefined as (() => void) | undefined };
  const info = (bundle: PortableBundle, id: string) => ({ releaseId: id, revision: bundle.revision, readable: true, prior: id === releaseId ? state.prior : null });
  const deps = {
    rpc: async (method: string, args: unknown) => { calls.push(method); return options.rpc && ['cloudLocal.compare', 'cloudLocal.compareAccept'].includes(method) ? options.rpc(method, args) : router.call(method, args); },
    cloud: {
      ownerSession: () => ({ ...CONFIG, transport, session: state.session }),
      libraryAccess: () => ({ device: () => ({ deviceId: device, accountId: 'ada' }), keyGeneration: () => 1 }),
    } as unknown as SyncDeps['cloud'],
    library: () => wb.canonical, folder: root, entitlement: () => 'active' as const, now: () => state.now,
    guide: { call: async () => ({ thisDeviceId: device, setup: 'complete', localOnly: [],
      rules: { [itemId]: { variants: state.variant ? { [device]: { ...variant, base: state.base } } : {} } } }) } as unknown as GuidedSync,
    sync: {
      view: () => ({ library: { identity: library }, rows: [{ itemId, name: 'example', included: state.included }] }), libraryId: () => state.libraryId,
      refreshLocal: async () => { calls.push('refreshLocal'); state.onRefresh?.(); },
      call: async (method: string) => { calls.push(method); },
      history: async () => ({ seq: state.seq, tip: state.candidate ? info(original, baseId) : info(cloud, releaseId),
        withdrawn: false, problems: 0, candidates: state.candidate ? [info(cloud, releaseId)] : [],
        history: options.noBase ? [] : [info(original, baseId)] }),
      verifiedBundle: async (_id: string, id: string) => { calls.push('verified:' + id); return id === releaseId ? cloud : original; },
    } as unknown as CloudSync,
    runSuggestion: async (input: RunInput) => {
      prompts.push(input);
      if (state.error) throw new Error('private agent diagnostics');
      return { text: 'suggested\n' };
    },
  };
  const conflicts = new CloudConflicts(deps);
  t.after(() => { conflicts.close(); wb.close(); fs.rmSync(root, { force: true, recursive: true }); });
  const compare = () => conflicts.call('cloudConflict.preview', { itemId, releaseId }) as Promise<ConflictPreview>;
  const save = (token: string, decision: object, confirm = true) =>
    conflicts.call('cloudConflict.save', { token, decision, confirm }) as Promise<{ itemId: string; revision: string }>;
  return { wb, router, conflicts, itemId, local, original, cloud, state, prompts, calls, compare, save };
}

const merge = (text: string) => ({ mode: 'merge', metadata: 'local', resolutions: [{ choice: 'manual', text }] });
test('a superseded sibling is not a base, while a retained local customization base remains usable', async t => {
  const f = fixture(t);
  f.state.variant = false;
  f.state.prior = 'e'.repeat(32);
  const unrelated = await f.compare();
  assert.equal(unrelated.original, null);
  assert.equal(unrelated.comparison.cloud?.changed, 'unknown');
  assert.deepEqual(unrelated.parts.filter(part => typeof part !== 'string').map(part => [part.original, part.local, part.cloud]), [[null, 'local\n', 'cloud\n'], [null, 'second\n', 'new second\n']]);
  f.state.prior = baseId;
  assert.equal((await f.compare()).original?.revision, f.original.revision);
  const expired = fixture(t, { noBase: true });
  assert.equal((await expired.compare()).original?.revision, expired.original.revision);
  assert.ok(expired.calls.includes('items.revision'));
});

test('reviewed merge stays an unapproved draft, retains both inputs, and advances the exact base only after approval', async t => {
  const f = fixture(t), view = await f.compare();
  assert.equal(view.variant, true);
  assert.equal(view.original?.revision, f.original.revision);
  assert.deepEqual(f.calls.filter(m => m.startsWith('verified')), ['verified:' + releaseId, 'verified:' + baseId]);
  // Both sides file by file, as text for display. Encoded bytes stay in the main process.
  assert.deepEqual(view.comparison.files.map(file => [file.path, file.status]), [['SKILL.md', 'changed'], ['notes.txt', 'same']]);
  assert.equal(view.comparison.files[0].installed, f.local && view.local.content);
  assert.equal(view.comparison.cloud?.changed, 'both');
  assert.ok(!JSON.stringify(view).includes(f.cloud.authoring.files['notes.txt']));
  await assert.rejects(f.save(view.token, merge('new\n'), false), { code: 'INVALID_INPUT' });
  await assert.rejects(f.save(view.token, merge('=======\n')), { code: 'INVALID_RESOLUTION' });
  await assert.rejects(f.save(view.token, { ...merge('x'), resolutions: [] }), { code: 'INVALID_INPUT' });
  assert.ok(!f.calls.includes('cloudLocal.conflictDraft'));
  const saved = await f.save(view.token, merge('combined\n'));
  const value = f.wb.getRevision(f.itemId);
  assert.equal(value.parent, f.local.revision);
  assert.equal(value.content, body('combined', 'new second'));
  assert.deepEqual(value.files, f.cloud.authoring.files);
  assert.equal(f.wb.getRevision(f.itemId, f.local.revision).content, body('local'));
  assert.equal(f.wb.getItem(f.itemId).status, 'captured');
  assert.equal(f.wb.approvals().length, 0);
  assert.equal(f.calls.at(-1), 'refreshLocal');
  assert.ok(!f.calls.some(c => /publish|approve|install|choose/i.test(c)));
  await assert.rejects(f.save(view.token, merge('repeat\n')), { code: 'PREVIEW_STALE' });
  const args = { libraryId, itemId: f.itemId, revision: saved.revision };
  assert.equal(f.router.call('cloudLocal.conflictBase', args), null);
  approve(f.wb, f.itemId);
  assert.equal(f.router.call('cloudLocal.conflictBase', args), f.cloud.revision);
  const transfer = { itemId: f.itemId, revision: saved.revision, targetIds: [], name: 'example', base: { revision: f.cloud.revision, libraryId } };
  assert.doesNotThrow(() => f.router.cloudLocal.guidedDestinations(transfer));
  assert.throws(() => f.router.cloudLocal.guidedDestinations({ ...transfer, base: { ...transfer.base, revision: 'e'.repeat(64) } }), { code: 'REVISION_CONFLICT' });
  assert.equal(f.router.call('cloudLocal.conflictBase', { ...args, libraryId: 'e'.repeat(64) }), null);
  edit(f.wb, f.itemId, r => { r.content += 'another edit'; });
  assert.equal(f.router.call('cloudLocal.conflictBase', args), null);
});

test('reviewed ancestry of a customization does not bypass review of changed invocation permissions', async t => {
  const f = fixture(t, { noBase: true, local: body('local').replace('name: example', 'name: example\ndisable-model-invocation: true') });
  f.state.variant = false;
  const view = await f.compare();
  const { revision } = await f.save(view.token, { mode: 'merge', metadata: 'local', resolutions: [{ choice: 'local' }, { choice: 'manual', text: 'custom\n' }, { choice: 'cloud' }] });
  approve(f.wb, f.itemId);
  const key = { libraryId, itemId: f.itemId, revision };
  assert.equal(f.router.cloudLocal.conflictBase(key), f.cloud.revision);
  const destinations = { itemId: f.itemId, revision, name: 'example', targetIds: [], base: { revision: f.cloud.revision, libraryId } };
  // Refused as a change to review, which guided sync answers with the skill's own Publish review.
  assert.throws(() => f.router.cloudLocal.guidedDestinations(destinations), { code: 'INVOCATION_CHANGED' });
  assert.equal(f.router.cloudLocal.guidedDestinations({ ...destinations, reviewed: true }).resolved, true);
});

test('take Cloud records the exact received revision and hold, keep both forks a unique draft, and local pauses incoming sync only outside variants', async t => {
  const f = fixture(t);
  const first = await f.compare();
  await f.save(first.token, { mode: 'local' });
  assert.ok(!f.calls.includes('cloudSync.include'));
  f.state.variant = false;
  await f.save((await f.compare()).token, { mode: 'local' });
  assert.ok(f.calls.includes('cloudSync.include'));
  const copy = await f.save((await f.compare()).token, { mode: 'copy' });
  assert.notEqual(copy.itemId, f.itemId);
  assert.match(f.wb.getRevision(copy.itemId).content, /name: example-cloud\n/);
  assert.equal(f.wb.getItem(f.itemId).revision, f.local.revision);
  const chosen = await f.save((await f.compare()).token, { mode: 'cloud' });
  assert.equal(chosen.revision, f.cloud.revision);
  assert.equal(f.wb.getRevision(f.itemId).parent, f.local.revision);
  assert.equal(f.router.cloudLocal.githubHeld(f.itemId, chosen.revision), true);
  assert.equal(f.wb.approvals().length, 0);
});

test('candidate comparison never promotes, dismisses or establishes the current Cloud base', async t => {
  const f = fixture(t, { candidate: true });
  const view = await f.compare();
  assert.equal(view.options.length, 2);
  const { revision } = await f.save(view.token, merge('edited\n'));
  approve(f.wb, f.itemId);
  assert.equal(f.router.cloudLocal.conflictBase({ itemId: f.itemId, revision, libraryId }), null);
  assert.equal(f.calls.some(c => /choose|publish/.test(c)), false);
});

test('agent suggestion requires section consent, contains only reviewed text, cannot write and safely reports errors', async t => {
  const f = fixture(t), { token } = await f.compare();
  const request = { token, hunk: 0, confirm: true };
  const agent = (args: unknown) => f.conflicts.call('cloudConflict.suggest', args);
  await assert.rejects(agent({ ...request, confirm: false }), { code: 'INVALID_INPUT' });
  await assert.rejects(agent({ ...request, prompt: 'arbitrary' }), { code: 'INVALID_INPUT' });
  assert.equal(f.prompts.length, 0);
  assert.deepEqual(await agent(request), { text: 'suggested\n' });
  const input = f.prompts[0];
  assert.equal(input.textOnly, true);
  assert.ok(!fs.existsSync(input.folder));
  assert.match(input.prompt, /machine-specific/);
  assert.doesNotMatch(input.prompt, /notes.txt|separator|example/);
  assert.deepEqual(JSON.parse(input.prompt.split('\n').at(-1)!), { original: 'original\n', local: 'local\n', cloud: 'cloud\n' });
  const codex = codexArguments(input, { schema: 'schema', result: 'answer' });
  assert.ok(codex.includes('features.shell_tool=false') && codex.includes('web_search="disabled"') && codex.includes('sandbox_mode="read-only"'));
  const claude = claudeArguments(input);
  assert.equal(claude[claude.indexOf('--tools') + 1], '');
  f.state.error = true;
  await assert.rejects(agent(request), (error: Error) => !error.message.includes('private agent diagnostics') && error.message.includes('configured agent'));
  assert.equal(f.wb.getItem(f.itemId).revision, f.local.revision);
  assert.equal(f.wb.approvals().length, 0);
});

test('when other files differ too, either version is still taken whole with its files, and only combining is refused', async t => {
  for (const noBase of [false, true]) {
    const f = fixture(t, { changedFile: true, noBase }), view = await f.compare();
    f.state.variant = false;
    assert.match(view.mergeBlocked, /Files besides SKILL\.md differ, so/);
    assert.deepEqual(view.comparison.files.filter(file => file.status !== 'same').map(file => file.path).sort(), ['SKILL.md', 'notes.txt', 'scripts/new.py'], 'every file is there to review');
    const copy = await f.save((await f.compare()).token, { mode: 'copy' });
    assert.deepEqual(f.wb.getRevision(copy.itemId).files, f.cloud.authoring.files);
    assert.equal(f.wb.getItem(f.itemId).revision, f.local.revision);
    await assert.rejects(f.save((await f.compare()).token, merge('edited\n')), { code: 'FILES_CHANGED' });
    const chosen = await f.save((await f.compare()).token, { mode: 'cloud' }), saved = f.wb.getRevision(f.itemId);
    assert.equal(chosen.revision, f.cloud.revision);
    assert.equal(f.wb.getItem(f.itemId).revision, f.cloud.revision);
    assert.deepEqual([saved.content, saved.files], [f.cloud.authoring.content, f.cloud.authoring.files]);
    // This machine's version is the one before it, and nothing is approved or sent on.
    assert.equal(saved.parent, f.local.revision);
    assert.deepEqual(f.wb.getRevision(f.itemId, f.local.revision).files, f.original.authoring.files);
    assert.equal(f.router.cloudLocal.githubHeld(f.itemId, chosen.revision), true);
    assert.equal(f.wb.approvals().length, 0);
  }
});

test('the library refuses to combine versions whose other files differ, whoever asks', async t => {
  const f = fixture(t, { changedFile: true });
  const draft = (mode: string) => ({ expectedLibrary: f.wb.canonical, expect: f.local.revision, bundle: f.cloud, releaseId, libraryId, current: true, mode, metadata: 'cloud', content: f.cloud.authoring.content, title: 'Example', confirm: true });
  assert.throws(() => f.router.cloudLocal.conflictDraft(draft('merge')), { code: 'FILES_CHANGED' });
  assert.equal(f.wb.getItem(f.itemId).revision, f.local.revision);
  assert.equal(f.router.cloudLocal.conflictDraft(draft('cloud')).revision, f.cloud.revision);
});

test('both sides changing the other files the same way leaves nothing to keep SKILL.md from being combined', async t => {
  const f = fixture(t, { changedFile: true });
  edit(f.wb, f.itemId, r => { r.files = { ...f.cloud.authoring.files }; });
  const view = await f.compare();
  assert.equal(view.mergeBlocked, '');
  const { revision } = await f.save(view.token, merge('edited\n'));
  assert.deepEqual(f.wb.getRevision(f.itemId, revision).files, f.cloud.authoring.files);
});

test('differing files, secret material and private paths cannot reach the agent', async t => {
  const f = fixture(t, { changedFile: true }), view = await f.compare();
  await assert.rejects(f.conflicts.call('cloudConflict.suggest', { token: view.token, hunk: 0, confirm: true }));
  assert.equal(f.prompts.length, 0);
  const secret = fixture(t, { local: body('-----BEGIN KILN CLOUD RECOVERY KEY-----') });
  await assert.rejects(secret.compare(), { code: 'SENSITIVE' });
  const privatePath = fixture(t, { local: body('/Users/Example/private/work') });
  const held = await privatePath.compare();
  assert.match(held.aiBlocked, /private paths/); assert.match(held.askBlocked, /private paths/);
  await assert.rejects(privatePath.conflicts.call('cloudConflict.ask', { token: held.token, confirm: true }), { code: 'SENSITIVE' });
  // What changed? is told the title and gets every file, compiled ones too.
  const titled = fixture(t), compiled = fixture(t), clean = fixture(t);
  edit(titled.wb, titled.itemId, r => { r.title = '/Users/Example/private/work'; });
  edit(compiled.wb, compiled.itemId, r => { r.files['tool.pyc'] = Buffer.from('\0\x01/home/example/project/tool.py\0').toString('base64'); });
  edit(clean.wb, clean.itemId, r => { r.files['tool.pyc'] = Buffer.from('\0\x01tool.py\0').toString('base64'); });
  assert.match((await titled.compare()).askBlocked, /private paths/); assert.match((await compiled.compare()).askBlocked, /private paths/);
  assert.equal((await clean.compare()).askBlocked, '');
});

test('an edit made from the current Cloud version is compared with it, not called a conflict without an original', async t => {
  const f = fixture(t, { ahead: true });
  f.state.variant = false;
  const view = await f.compare();
  assert.equal(view.original?.revision, f.cloud.revision);
  assert.equal(view.comparison.cloud?.changed, 'installed');
  assert.deepEqual(view.parts, [view.local.content], 'nothing to choose: only this side changed');
});

test('What changed? about Cloud is one conversation over both versions, and an accepted edit records the Cloud version it took into account', async t => {
  const answer: CompareResult = { summary: 'Cloud rewords it.', differences: [], recommendation: 'library', why: 'It is clearer.', lose: '' };
  const runs: RunInput[] = [], sent: { method: string; args: any }[] = [];
  let agent!: AgentService;
  const f = fixture(t, { rpc: (method, args) => {
    sent.push({ method, args });
    if (method === 'cloudLocal.compareAccept') return acceptCloudEdit(agent, f.router, args);
    const { comparison, ...turn } = args;
    return agent.compare(turn, comparison as Comparison);
  } });
  f.state.variant = false;
  agent = new AgentService(f.wb, () => {}, async input => {
    runs.push(input);
    if (!input.prompt.includes('<question>')) return answer;
    const edited = path.join(input.workdir!, 'proposal');
    fs.cpSync(path.join(input.workdir!, 'installed'), edited, { recursive: true });
    fs.writeFileSync(path.join(edited, 'SKILL.md'), body('both', 'new second'));
    return 'Combined.';
  }, async () => []);
  const settled = async () => { for (let i = 0; i < 300 && agent.running; i++) await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(agent.running, 0); };
  const ask = (args: object) => f.conflicts.call('cloudConflict.ask', { confirm: true, ...args }) as Promise<{ id: string; conversationId: string }>;
  f.wb.saveSettings({ ...f.wb.settings(), compareEdits: true });

  const { token, canEdit } = await f.compare();
  assert.equal(canEdit, true);
  await assert.rejects(ask({ token, confirm: false }), { code: 'INVALID_INPUT' });
  await assert.rejects(ask({ token, comparison: {} }), { code: 'INVALID_INPUT' }, 'a window cannot supply the text');
  const first = await ask({ token }); await settled();
  assert.match(runs[0].prompt, /This machine’s version: revision .*a draft not approved yet\. Its files are under installed\//);
  assert.match(runs[0].prompt, /Kiln Cloud version: revision/);
  assert.match(runs[0].prompt, /-local\n\+cloud/);
  assert.equal(fs.readFileSync(path.join(runs[0].workdir!, 'library', 'SKILL.md'), 'utf8'), f.cloud.authoring.content);
  assert.deepEqual(agent.compareThread({ itemId: f.itemId, targetId: 'cloud' }).map(job => job.id), [first.id]);

  // The review would have ended by now, but asking keeps it open.
  f.state.now += 14 * 60_000;
  const second = await ask({ token, question: 'Combine them for me', conversationId: first.conversationId }); await settled();
  f.state.now += 14 * 60_000;
  assert.equal(agent.job({ id: second.id }).proposal?.state, 'ready', agent.job({ id: second.id }).proposal?.problem);
  const saved = await f.conflicts.call('cloudConflict.accept', { token, id: second.id, summary: 'Both', confirm: true }) as { revision: string };
  const draft = f.wb.getRevision(f.itemId);
  assert.equal(draft.hash, saved.revision); assert.equal(draft.content, body('both', 'new second')); assert.equal(draft.parent, f.local.revision); assert.equal(draft.summary, 'Both');
  assert.equal(f.wb.approvals().length, 0, 'still a draft');
  assert.equal(agent.job({ id: second.id }).proposal?.state, 'accepted');
  const key = { libraryId, itemId: f.itemId, revision: saved.revision };
  assert.equal(f.router.cloudLocal.conflictBase(key), null);
  approve(f.wb, f.itemId);
  assert.equal(f.router.cloudLocal.conflictBase(key), f.cloud.revision);
  await assert.rejects(ask({ token }), { code: 'PREVIEW_STALE' });
});

test('an edit made against another Cloud version is an ordinary draft that claims nothing about this one', async t => {
  const f = fixture(t), draft = { expect: f.local.revision, bundle: f.cloud } as unknown as Parameters<typeof acceptCloudEdit>[2]['draft'];
  const agent = { job: () => ({ itemId: f.itemId, revision: f.local.revision, compare: { targetId: 'cloud', label: '', fingerprint: 'older' } }),
    compareAccept: (_: unknown, save: Function) => save({ content: body('edited'), files: f.cloud.authoring.files, summary: 'Edited' }, { itemId: f.itemId, revision: f.local.revision }) } as unknown as AgentService;
  const saved = acceptCloudEdit(agent, f.router, { id: 'any', summary: 'Edited', fingerprint: 'current', draft });
  assert.equal(f.wb.getRevision(f.itemId).content, body('edited'));
  approve(f.wb, f.itemId);
  assert.equal(f.router.cloudLocal.conflictBase({ libraryId, itemId: f.itemId, revision: saved.revision }), null);
});

test('an edit that takes Cloud’s bundled files is an ordinary draft, and one of another skill is refused', async t => {
  const f = fixture(t, { changedFile: true }), other = f.wb.create({ title: 'Other', kind: 'skill', content: body('other') });
  const draft = { expect: f.local.revision, bundle: f.cloud } as unknown as Parameters<typeof acceptCloudEdit>[2]['draft'];
  const agent = (item: { id: string; revision: string }) => ({ job: () => ({ itemId: item.id, revision: item.revision, compare: { targetId: 'cloud', label: '', fingerprint: 'current' } }),
    compareAccept: (_: unknown, save: Function) => save({ content: body('edited'), files: f.cloud.authoring.files, summary: 'Edited' }, { itemId: item.id, revision: item.revision }) }) as unknown as AgentService;
  assert.throws(() => acceptCloudEdit(agent(other), f.router, { id: 'any', summary: 'Edited', fingerprint: 'current', draft }), { code: 'PREVIEW_STALE' });
  assert.equal(f.wb.getItem(other.id).revision, other.revision);
  const saved = acceptCloudEdit(agent({ id: f.itemId, revision: f.local.revision }), f.router, { id: 'any', summary: 'Edited', fingerprint: 'current', draft });
  assert.deepEqual(f.wb.getRevision(f.itemId).files, f.cloud.authoring.files);
  approve(f.wb, f.itemId);
  assert.equal(f.router.cloudLocal.conflictBase({ libraryId, itemId: f.itemId, revision: saved.revision }), null);
});

test('stale consent is refused across head, guide, item, account, library, expiry and cancellation', async t => {
  const f = fixture(t);
  for (const change of [
    () => f.state.seq++, () => f.state.variant = false, () => f.state.session++,
    () => { f.conflicts.libraryChanging(); f.conflicts.libraryChanged(); },
    () => f.state.now += 16 * 60_000,
    () => edit(f.wb, f.itemId, r => { r.content += 'newer'; }),
  ]) {
    const { token } = await f.compare();
    change();
    await assert.rejects(f.save(token, { mode: 'cloud' }), { code: 'PREVIEW_STALE' });
  }
  const { token } = await f.compare();
  await f.conflicts.call('cloudConflict.cancel', { token });
  await assert.rejects(f.save(token, { mode: 'cloud' }), { code: 'PREVIEW_STALE' });
  assert.ok(!f.calls.includes('cloudLocal.conflictDraft'));
});

test('library lock detects an unsaved external edit even after the main-process recheck', async t => {
  const f = fixture(t), { token } = await f.compare();
  fs.writeFileSync(path.join(f.wb.canonical, 'items', f.itemId, 'content.md'), body('modified on disk'));
  await assert.rejects(f.save(token, { mode: 'cloud' }), { code: 'PREVIEW_STALE' });
  assert.equal(f.wb.getRevision(f.itemId).content, body('modified on disk'));
  assert.equal(f.router.cloudLocal.githubHeld(f.itemId, f.cloud.revision), false);
});

test('isolated Cloud release history verifies the original and incoming bundles before a clean merge', async t => {
  let itemId = '';
  const desktop = await desk(wb => { itemId = wb.create({ kind: 'skill', title: 'Example', content: body('first') }).id; approve(wb, itemId); });
  t.after(() => desktop.close());
  const { wb, sync, router, m } = desktop, base = wb.getItem(itemId).revision;
  await publish(desktop, itemId);
  edit(wb, itemId, r => { r.content = body('first', 'remote'); });
  approve(wb, itemId);
  await publish(desktop, itemId);
  const remote = wb.getItem(itemId).revision;
  wb.restore({ id: itemId, revision: base, expect: remote });
  edit(wb, itemId, r => { r.content = body('mine'); });
  await sync.refreshLocal();
  const deviceId = m.service.libraryAccess()!.device().deviceId;
  const conflicts = new CloudConflicts({
    sync, rpc: async (method, args) => router.call(method, args), entitlement: () => 'active',
    cloud: m.service, library: () => wb.canonical, folder: m.folder,
    guide: { call: async () => ({ setup: 'complete', thisDeviceId: deviceId, rules: {}, localOnly: [] }) } as unknown as GuidedSync,
    runSuggestion: async () => assert.fail('never run an agent'),
  });
  t.after(() => conflicts.close());
  const view = await conflicts.call('cloudConflict.preview', { itemId }) as ConflictPreview;
  assert.equal(view.original?.revision, base);
  assert.equal(view.cloud.revision, remote);
  assert.equal(mergeResult(view.parts, []), body('mine', 'remote'));
  await conflicts.call('cloudConflict.save', { token: view.token, decision: { mode: 'merge', metadata: 'local', resolutions: [] }, confirm: true });
  assert.equal(wb.getRevision(itemId).content, body('mine', 'remote'));
  assert.equal(desktop.row(itemId).cloud.current?.revision, remote);
  assert.equal(desktop.row(itemId).local?.revision, wb.getItem(itemId).revision);
  assert.equal(desktop.row(itemId).local?.status, 'captured');
});

test('a library switch during refreshLocal skips follow-up keep and include calls', async t => {
  for (const mode of ['copy', 'cloud'] as const) {
    const f = fixture(t);
    f.state.variant = false;
    f.state.included = false;
    f.state.onRefresh = () => { f.state.libraryId = 'e'.repeat(64); };
    const view = await f.compare();
    const saved = await f.save(view.token, { mode });
    assert.equal(mode === 'cloud' ? saved.itemId === f.itemId : saved.itemId !== f.itemId, true);
    assert.ok(f.calls.includes('refreshLocal'));
    assert.ok(!f.calls.includes('cloudSync.include'));
  }
});
