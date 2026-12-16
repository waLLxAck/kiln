import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentService, type ChatResult } from '../packages/agent/service';
import type { RunInput } from '../packages/agent/codex';
import { comparePrompt, compareResult, comparisonFingerprint, comparisonMaterial, type CompareResult } from '../packages/agent/compare';
import { claudeArguments } from '../packages/agent/claude';
import { z } from 'zod';
import type { Comparison } from '../packages/deployment/service';
import { Workbench } from '../packages/domain/workbench';

// "What changed?": the agent reads both versions of a copy as files, returns a plain explanation with a recommendation, and answers
// follow-up questions in the same CLI session.
const wait = async (service: AgentService) => { for (let i = 0; i < 300 && service.running; i++) await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(service.running, 0); };
const thread = '01a07777-0000-7000-8000-00000000c0de';
const explained: CompareResult = { summary: 'The installed copy adds a preflight script.', differences: [{ side: 'installed', title: 'A preflight script', detail: 'It checks ffmpeg before every run.' }], recommendation: 'installed', why: 'The preflight fixes real failures on this machine.', lose: 'Using the library version drops the preflight.' };

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-compare-agent-'));
  const codexHome = path.join(root, 'codex-home'); fs.mkdirSync(codexHome);
  const previous = process.env.CODEX_HOME; process.env.CODEX_HOME = codexHome;
  const wb = new Workbench(path.join(root, 'library'), path.join(root, 'private'));
  const rollout = path.join(codexHome, 'sessions', '2026', '12', '15', `rollout-2026-12-15T10-00-00-${thread}.jsonl`);
  const item = wb.create({ title: 'Video review', kind: 'skill', content: '---\nname: video-review\ndescription: Review a video.\n---\n\nRun `video --help` first.\n', files: {}, collection: 'Personal', source: '', licence: 'Unknown' });
  const comparison = (installed: string): Comparison => ({
    destination: path.join(root, 'claude', 'skills', 'video-review'), revision: item.revision, exists: true, installedHash: `state of ${installed}`, linkedTo: null,
    changedAt: '2026-12-10T10:02:00Z', savedAt: '2026-11-18T09:17:00Z', approved: true, wrote: null, same: null,
    files: [
      { path: 'SKILL.md', status: 'changed', text: true, library: wb.getRevision(item.id).content, installed, librarySize: 80, installedSize: 120 },
      { path: 'patches/preflight.sh', status: 'only_installed', text: true, library: null, installed: 'command -v ffmpeg\n', librarySize: null, installedSize: 18 },
      { path: '../escape.md', status: 'only_installed', text: true, library: null, installed: 'outside', librarySize: null, installedSize: 7 },
    ],
  });
  return { root, wb, item, rollout, comparison, close: () => { wb.close(); if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; } };
}

test('What changed? writes both versions as files, asks for a recommendation, and follow-ups resume the same session', async () => {
  const { root, wb, item, rollout, comparison, close } = fixture();
  try {
    const calls: RunInput[] = [];
    const service = new AgentService(wb, () => {}, async input => {
      calls.push(input);
      if (!input.resume) { input.onEvent({ type: 'thread.started', thread_id: thread }); fs.mkdirSync(path.dirname(rollout), { recursive: true }); fs.writeFileSync(rollout, '{}\n'); return explained; }
      return 'The preflight only matters on Windows with Git Bash.';
    }, async () => []);
    const installed = '---\nname: video-review\ndescription: Review a video.\n---\n\nRun `sh patches/preflight.sh`, then `video --help`.\n';
    const first = service.compare({ itemId: item.id, targetId: item.id, label: 'Claude' }, comparison(installed)); await wait(service);
    const done = service.job({ id: first.id });
    assert.equal(done.status, 'completed', done.error);
    assert.deepEqual(done.result, explained);
    assert.deepEqual(done.compare, { targetId: item.id, label: 'Claude', fingerprint: comparisonFingerprint(comparison(installed)), mode: process.platform === 'win32' ? 'text' : 'read' });
    assert.equal(done.proposal, undefined);

    // Both sides are files in the conversation's folder; a path that would leave its folder is not written.
    const workdir = calls[0].workdir!;
    assert.equal(fs.readFileSync(path.join(workdir, 'installed', 'SKILL.md'), 'utf8'), installed);
    assert.equal(fs.readFileSync(path.join(workdir, 'installed', 'patches', 'preflight.sh'), 'utf8'), 'command -v ffmpeg\n');
    assert.match(fs.readFileSync(path.join(workdir, 'library', 'SKILL.md'), 'utf8'), /Run `video --help` first\./);
    assert.equal(fs.existsSync(path.join(workdir, 'escape.md')), false);
    const material = fs.readFileSync(path.join(workdir, 'comparison.md'), 'utf8');
    assert.match(material, /Installed copy: the folder in Claude at .*video-review\./);
    assert.match(material, /Changed more recently: the installed copy\./);
    assert.match(material, /-Run `sh patches\/preflight\.sh`, then `video --help`\.\n\+Run `video --help` first\./);
    assert.match(material, /### patches\/preflight\.sh \(only in the installed copy\)/);
    // The comparison is in the prompt too, so an agent that cannot read files (Codex on Windows) still has it.
    assert.ok(calls[0].prompt.startsWith(comparePrompt));
    assert.ok(calls[0].prompt.endsWith(`<comparison>\n${material}\n</comparison>`));
    assert.equal(calls[0].textOnly, process.platform === 'win32' ? true : undefined, 'Codex (the default) answers without tools on Windows and may read the files elsewhere');
    assert.ok(calls[0].schema, 'the first turn asks for the structured explanation');
    assert.equal(calls[0].persist, true); assert.equal(calls[0].writable, undefined);
    assert.deepEqual(service.compareThread({ itemId: item.id, targetId: item.id }).map(j => j.id), [first.id]);

    // A follow-up continues the session, with no schema, and lands in the same conversation.
    assert.throws(() => service.compare({ itemId: item.id, targetId: item.id, question: 'Is it safe?' }, comparison(installed)), /Ask What changed\? first/);
    const follow = service.compare({ itemId: item.id, targetId: item.id, question: 'Does the preflight matter on macOS?', conversationId: first.conversationId }, comparison(installed)); await wait(service);
    assert.equal(calls[1].resume, thread); assert.equal(calls[1].schema, undefined); assert.equal(calls[1].workdir, workdir);
    assert.match(calls[1].prompt, /<question>\nDoes the preflight matter on macOS\?\n<\/question>/);
    assert.doesNotMatch(calls[1].prompt, /Your earlier explanation/);
    assert.equal((service.job({ id: follow.id }).result as ChatResult).reply, 'The preflight only matters on Windows with Git Bash.');
    assert.deepEqual(service.compareThread({ itemId: item.id, targetId: item.id }).map(j => j.id), [first.id, follow.id]);

    // Without the CLI's session on disk, the follow-up starts fresh and carries the earlier explanation in its prompt.
    fs.rmSync(rollout);
    service.compare({ itemId: item.id, targetId: item.id, question: 'And on Linux?', conversationId: first.conversationId }, comparison(installed)); await wait(service);
    assert.equal(calls[2].resume, undefined);
    assert.match(calls[2].prompt, /Your earlier explanation \(the session could not be resumed\): The installed copy adds a preflight script\. You recommended keeping the installed copy: The preflight fixes real failures on this machine\./);
    assert.ok(calls[2].prompt.includes(`<comparison>\n${fs.readFileSync(path.join(workdir, 'comparison.md'), 'utf8')}\n</comparison>`), 'a fresh session gets the comparison again');
    assert.equal(calls[1].prompt.includes('<comparison>'), false, 'a resumed one already has it');

    // A follow-up after either side changed is refused before the CLI starts: the explanation was about other files.
    assert.throws(() => service.compare({ itemId: item.id, targetId: item.id, question: 'Still?', conversationId: first.conversationId }, comparison(installed + 'More.\n')), /has changed since this explanation/);
    assert.equal(calls.length, 3);

    // A new What changed? starts a new conversation, which the dialog then shows.
    const again = service.compare({ itemId: item.id, targetId: item.id, label: 'Claude' }, comparison(installed + 'More.\n')); await wait(service);
    assert.deepEqual(service.compareThread({ itemId: item.id, targetId: item.id }).map(j => j.id), [again.id]);
    assert.notEqual(service.job({ id: again.id }).compare!.fingerprint, done.compare!.fingerprint);
    assert.deepEqual(service.compareThread({ itemId: item.id, targetId: '00000000-0000-4000-8000-000000000999' }), []);
  } finally { close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a turn that waited for a free slot reads both versions again, and a follow-up about files that changed meanwhile is refused', async () => {
  const { root, wb, item, rollout, comparison, close } = fixture();
  try {
    let release!: () => void, held!: Promise<void>;
    const hold = () => { held = new Promise<void>(resolve => { release = resolve; }); };
    const calls: RunInput[] = [];
    const service = new AgentService(wb, () => {}, async input => {
      // Runs about the copies labelled Busy hold both slots until released.
      if (fs.readFileSync(path.join(input.workdir!, 'comparison.md'), 'utf8').includes(' in Busy at ')) { await held; return explained; }
      calls.push(input);
      if (!input.resume) { input.onEvent({ type: 'thread.started', thread_id: thread }); fs.mkdirSync(path.dirname(rollout), { recursive: true }); fs.writeFileSync(rollout, '{}\n'); return explained; }
      return 'An answer.';
    }, async () => []);
    const installed = 'Edited.\n', now = comparison(installed), edited = comparison(installed + 'Edited again.\n');
    const first = service.compare({ itemId: item.id, targetId: item.id, label: 'Claude' }, now); await wait(service);
    assert.equal(service.job({ id: first.id }).status, 'completed');

    const busy = () => { for (const target of ['00000000-0000-4000-8000-00000000b001', '00000000-0000-4000-8000-00000000b002']) service.compare({ itemId: item.id, targetId: target, label: 'Busy' }, now); };
    hold(); busy();
    // Asked while the files were as explained; the installed copy changes before a slot frees.
    const follow = service.compare({ itemId: item.id, targetId: item.id, question: 'Is it safe?', conversationId: first.conversationId }, now, async () => edited);
    assert.equal(service.job({ id: follow.id }).status, 'queued');
    release(); await wait(service);
    assert.equal(service.job({ id: follow.id }).status, 'failed');
    assert.match(service.job({ id: follow.id }).error!, /has changed since this explanation/);
    assert.equal(calls.length, 1, 'the CLI never ran for the refused follow-up');

    // A new explanation that waited is about the files as they are when it starts.
    hold(); busy();
    const fresh = service.compare({ itemId: item.id, targetId: item.id, label: 'Claude' }, now, async () => edited);
    assert.equal(service.job({ id: fresh.id }).status, 'queued');
    release(); await wait(service);
    assert.equal(service.job({ id: fresh.id }).status, 'completed', service.job({ id: fresh.id }).error);
    assert.equal(service.job({ id: fresh.id }).compare!.fingerprint, comparisonFingerprint(edited));
    assert.equal(fs.readFileSync(path.join(calls[1].workdir!, 'installed', 'SKILL.md'), 'utf8'), installed + 'Edited again.\n');
  } finally { close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('on Windows, Codex explains from the comparison in its prompt, without tools; Claude Code keeps its read-only file tools', async () => {
  const { root, wb, item, comparison, close } = fixture();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const calls: RunInput[] = [];
    const service = new AgentService(wb, () => {}, async input => { calls.push(input); return explained; }, async () => []);
    const first = service.compare({ itemId: item.id, targetId: item.id, label: 'Codex' }, comparison('Edited.\n')); await wait(service);
    assert.equal(service.job({ id: first.id }).provider, 'codex');
    assert.equal(calls[0].textOnly, true);
    assert.match(calls[0].prompt, /<comparison>\n# Two versions of “Video review”/);
    // It cannot open a file, so every text file is in the prompt whole: both sides of a changed one, a file only on one side once.
    assert.match(calls[0].prompt, /## Whole files\n\n### SKILL\.md \(installed copy\)\n\n```\nEdited\.\n\n```\n\n### SKILL\.md \(library version\)\n\n```\n---\nname: video-review/);
    assert.match(calls[0].prompt, /You cannot open files here/);
    assert.equal(calls[0].prompt.match(/command -v ffmpeg/g)?.length, 1);
    assert.equal(service.job({ id: first.id }).compare!.mode, 'text');
    wb.saveSettings({ agentProvider: 'claude' });
    service.compare({ itemId: item.id, targetId: item.id, label: 'Claude' }, comparison('Edited.\n')); await wait(service);
    assert.equal(calls[1].textOnly, undefined);
    assert.doesNotMatch(calls[1].prompt, /## Whole files/, 'an agent that can read the folders gets diffs');
  } finally { Object.defineProperty(process, 'platform', platform); close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('with What changed? can edit on, a skill turn may build an edited version, reviewed like Tune and saved as one draft on the version it was about', async () => {
  const { root, wb, item, rollout, comparison, close } = fixture();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    // Codex on Windows, which otherwise gets no tools: editing needs them.
    Object.defineProperty(process, 'platform', { value: 'win32' });
    wb.saveSettings({ compareEdits: true });
    const installed = '---\nname: video-review\ndescription: Review a video.\n---\n\nFühre `sh patches/preflight.sh` aus, dann `video --help`.\n';
    const translated = installed.replace('Führe `sh patches/preflight.sh` aus, dann', 'Run `sh patches/preflight.sh`, then');
    const calls: RunInput[] = [];
    const service = new AgentService(wb, () => {}, async input => {
      calls.push(input);
      if (!input.prompt.includes('<question>')) { input.onEvent({ type: 'thread.started', thread_id: thread }); fs.mkdirSync(path.dirname(rollout), { recursive: true }); fs.writeFileSync(rollout, '{}\n'); return explained; }
      // Asked for changes, it builds on the installed copy; asked something else, it leaves proposal/ alone.
      if (input.prompt.includes('Translate')) {
        const proposal = path.join(input.workdir!, 'proposal');
        fs.cpSync(path.join(input.workdir!, 'installed'), proposal, { recursive: true });
        fs.writeFileSync(path.join(proposal, 'SKILL.md'), translated);
        return 'I translated SKILL.md to English in the edited version.';
      }
      return 'Yes.';
    }, async () => []);
    const first = service.compare({ itemId: item.id, targetId: item.id, label: 'Codex' }, comparison(installed)); await wait(service);
    assert.equal(service.job({ id: first.id }).status, 'completed', service.job({ id: first.id }).error);
    assert.equal(calls[0].workspaceWrite, true); assert.equal(calls[0].textOnly, undefined);
    assert.match(calls[0].prompt, /Build it in proposal\/ in the current folder/);
    assert.doesNotMatch(calls[0].prompt, /## Whole files/);
    assert.equal(service.job({ id: first.id }).compare!.mode, 'edit');
    assert.equal(service.job({ id: first.id }).proposal, undefined, 'nothing to review until it builds an edited version');

    const asked = service.compare({ itemId: item.id, targetId: item.id, question: 'Translate it to English.', conversationId: first.conversationId }, comparison(installed)); await wait(service);
    assert.match(calls[1].prompt, /Build it in proposal\//, 'every turn says what the agent may do');
    assert.equal(service.job({ id: asked.id }).proposal?.state, 'ready');
    const review = service.compareProposal({ id: asked.id });
    assert.equal(review.report, 'I translated SKILL.md to English in the edited version.');
    assert.deepEqual(review.files.filter(f => f.status !== 'same').map(f => [f.path, f.status]), [['SKILL.md', 'changed'], ['patches/preflight.sh', 'added']]);
    assert.equal(review.files[0].after, translated);

    // A later answer that leaves proposal/ alone still offers it; the older turn's offer is gone.
    const later = service.compare({ itemId: item.id, targetId: item.id, question: 'Is that all?', conversationId: first.conversationId }, comparison(installed)); await wait(service);
    assert.equal(service.job({ id: later.id }).proposal?.state, 'ready');
    assert.throws(() => service.compareProposal({ id: asked.id }), /A later answer has a newer edited version/);

    // Not while a turn runs: it may still be changing proposal/.
    let release!: () => void;
    const busy = new AgentService(wb, () => {}, async () => { await new Promise<void>(resolve => { release = resolve; }); return 'Working.'; }, async () => []);
    const running = busy.compare({ itemId: item.id, targetId: item.id, question: 'Anything else?', conversationId: first.conversationId }, comparison(installed));
    assert.equal(busy.job({ id: running.id }).status, 'running');
    assert.throws(() => busy.compareAccept({ id: later.id }), /Wait for the current answer/);
    assert.throws(() => busy.compareDiscard({ id: later.id }), /Wait for the current answer/);
    await new Promise(resolve => setTimeout(resolve, 50)); release(); await wait(busy);
    assert.throws(() => busy.compareAccept({ id: later.id }), /A later answer has a newer edited version/, 'the finished turn offers the folder now');

    const before = wb.getItem(item.id).revision;
    const saved = service.compareAccept({ id: later.id, summary: 'Translated to English' });
    assert.notEqual(saved.revision, before);
    const revision = wb.getRevision(item.id);
    assert.equal(revision.content, translated);
    assert.equal(Buffer.from(revision.files['patches/preflight.sh'], 'base64').toString(), 'command -v ffmpeg\n');
    assert.deepEqual(service.job({ id: later.id }).proposal, { ...service.job({ id: later.id }).proposal!, state: 'accepted', revision: saved.revision });
    assert.equal(fs.existsSync(path.join(calls[1].workdir!, 'proposal')), false, 'saved, the folder is gone');
    assert.throws(() => service.compareAccept({ id: later.id }), /already a draft/);
  } finally { Object.defineProperty(process, 'platform', platform); close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('both folders hold each side byte for byte: an empty image and a UTF-16 script are written exactly', async () => {
  const { root, wb, item, comparison, close } = fixture();
  try {
    const calls: RunInput[] = [];
    const service = new AgentService(wb, () => {}, async input => { calls.push(input); return explained; }, async () => []);
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Write-Host ok\r\n', 'utf16le')]);
    const base = comparison('Edited.\n');
    const withBytes: Comparison = { ...base, files: [...base.files,
      { path: 'empty.png', status: 'only_installed', text: false, library: null, installed: null, librarySize: null, installedSize: 0, data: { library: null, installed: '' } },
      { path: 'helper.ps1', status: 'only_installed', text: true, library: null, installed: utf16.toString('utf8'), librarySize: null, installedSize: utf16.length, data: { library: null, installed: utf16.toString('base64') } }] };
    service.compare({ itemId: item.id, targetId: item.id, label: 'Claude' }, withBytes); await wait(service);
    const installed = path.join(calls[0].workdir!, 'installed');
    assert.equal(fs.readFileSync(path.join(installed, 'empty.png')).length, 0);
    assert.deepEqual(fs.readFileSync(path.join(installed, 'helper.ps1')), utf16);
  } finally { close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a turn that edits and then fails or is cancelled still updates the offer, and one that removes the edited version withdraws it', async () => {
  const { root, wb, item, comparison, close } = fixture();
  try {
    wb.saveSettings({ compareEdits: true });
    const skill = (body: string) => `---\nname: video-review\ndescription: Review a video.\n---\n\n${body}\n`;
    const runner = async (input: RunInput) => {
      const question = input.prompt.match(/<question>\n([^]*?)\n<\/question>/)?.[1];
      if (!question) return explained;
      const proposal = path.join(input.workdir!, 'proposal');
      if (question.startsWith('Cancel')) {
        fs.writeFileSync(path.join(proposal, 'SKILL.md'), skill('Third.'));
        await new Promise((_, reject) => input.signal.addEventListener('abort', () => reject(new Error('Cancelled'))));
      }
      if (question.startsWith('Build')) { fs.mkdirSync(proposal, { recursive: true }); fs.writeFileSync(path.join(proposal, 'SKILL.md'), skill('First.')); return 'Built.'; }
      if (question.startsWith('Break')) { fs.rmSync(path.join(proposal, 'SKILL.md')); throw new Error('The CLI stopped.'); }
      if (question.startsWith('Rewrite')) { fs.mkdirSync(proposal, { recursive: true }); fs.writeFileSync(path.join(proposal, 'SKILL.md'), skill('Second.')); throw new Error('The CLI stopped.'); }
      if (question.startsWith('Remove')) { fs.rmSync(proposal, { recursive: true, force: true }); return 'Removed.'; }
      return 'Yes.';
    };
    const service = new AgentService(wb, () => {}, runner, async () => []);
    const ask = async (conversationId: string, question: string) => { const turn = service.compare({ itemId: item.id, targetId: item.id, question, conversationId }, comparison('Edited.\n')); await wait(service); return service.job({ id: turn.id }); };
    const first = service.compare({ itemId: item.id, targetId: item.id, label: 'Claude' }, comparison('Edited.\n')); await wait(service);
    const conversation = service.job({ id: first.id }).conversationId!;
    const built = await ask(conversation, 'Build it.');
    assert.equal(built.proposal?.state, 'ready');
    // Failed after deleting SKILL.md: the offer is now that turn's, and says why there is nothing to save.
    const broke = await ask(conversation, 'Break it.');
    assert.equal(broke.status, 'failed');
    assert.equal(broke.proposal?.state, 'invalid');
    assert.match(broke.proposal!.problem!, /no SKILL\.md/);
    assert.throws(() => service.compareProposal({ id: built.id }), /A later answer has a newer edited version/);
    // Failed after a whole rewrite: what it left is what is offered and reviewed.
    const rewrote = await ask(conversation, 'Rewrite it.');
    assert.equal(rewrote.proposal?.state, 'ready');
    assert.match(service.compareProposal({ id: rewrote.id }).files[0].after!, /Second\./);
    // Cancelled after writing: the same.
    const cancelling = service.compare({ itemId: item.id, targetId: item.id, question: 'Cancel after writing.', conversationId: conversation }, comparison('Edited.\n'));
    for (let i = 0; i < 100 && !fs.readFileSync(path.join(wb.local, 'agent-jobs', `compare-${conversation}`, 'proposal', 'SKILL.md'), 'utf8').includes('Third.'); i++) await new Promise(resolve => setTimeout(resolve, 10));
    service.cancel(cancelling.id); await wait(service);
    assert.equal(service.job({ id: cancelling.id }).status, 'cancelled');
    assert.equal(service.job({ id: cancelling.id }).proposal?.state, 'ready');
    assert.match(service.compareProposal({ id: cancelling.id }).files[0].after!, /Third\./);
    // Removed: the earlier offer is withdrawn, not left pointing at a folder that is gone.
    const removed = await ask(conversation, 'Remove it.');
    assert.equal(removed.proposal?.state, 'invalid');
    assert.match(removed.proposal!.problem!, /removed it/);
    // A folder broken outside a turn is reported by the review, not thrown.
    const again = await ask(conversation, 'Build it again.');
    fs.rmSync(path.join(wb.local, 'agent-jobs', `compare-${conversation}`, 'proposal', 'SKILL.md'));
    const review = service.compareProposal({ id: again.id });
    assert.equal(review.state, 'invalid'); assert.match(review.problem!, /no SKILL\.md/); assert.deepEqual(review.files, []);
  } finally { close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a saved edited version stays saved when its folder cannot be removed', async () => {
  const { root, wb, item, comparison, close } = fixture();
  try {
    wb.saveSettings({ compareEdits: true });
    const logged: string[] = [];
    const service = new AgentService(wb, event => logged.push(event), async input => {
      if (!input.prompt.includes('<question>')) return explained;
      const proposal = path.join(input.workdir!, 'proposal'); fs.mkdirSync(proposal, { recursive: true });
      fs.writeFileSync(path.join(proposal, 'SKILL.md'), '---\nname: video-review\ndescription: Review a video.\n---\n\nEdited.\n');
      return 'Built.';
    }, async () => []);
    const first = service.compare({ itemId: item.id, targetId: item.id, label: 'Claude' }, comparison('Edited.\n')); await wait(service);
    const asked = service.compare({ itemId: item.id, targetId: item.id, question: 'Build it.', conversationId: service.job({ id: first.id }).conversationId }, comparison('Edited.\n')); await wait(service);
    const workdir = path.join(wb.local, 'agent-jobs', `compare-${service.job({ id: first.id }).conversationId}`);
    fs.chmodSync(workdir, 0o500);
    try {
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const saved = service.compareAccept({ id: asked.id });
        assert.equal(wb.getItem(item.id).revision, saved.revision);
        assert.equal(service.job({ id: asked.id }).proposal?.state, 'accepted');
        assert.ok(logged.includes('agent.compare.proposal.cleanup'));
      }
    } finally { fs.chmodSync(workdir, 0o700); }
  } finally { close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('an edited version is never saved over a library version that changed since, can be discarded, and is only offered for skills that can edit', async () => {
  const { root, wb, item, comparison, close } = fixture();
  try {
    wb.saveSettings({ compareEdits: true });
    const workdirs: string[] = [];
    const runner = async (input: RunInput) => {
      workdirs.push(input.workdir!);
      if (!input.prompt.includes('<question>')) return explained;
      const proposal = path.join(input.workdir!, 'proposal');
      fs.mkdirSync(proposal, { recursive: true });
      fs.writeFileSync(path.join(proposal, input.prompt.includes('no SKILL') ? 'notes.md' : 'SKILL.md'), '---\nname: video-review\ndescription: Review a video.\n---\n\nEdited.\n');
      return 'Done.';
    };
    const service = new AgentService(wb, () => {}, runner, async () => []);
    const first = service.compare({ itemId: item.id, targetId: item.id, label: 'Claude' }, comparison('Edited.\n')); await wait(service);
    const asked = service.compare({ itemId: item.id, targetId: item.id, question: 'Change it.', conversationId: first.conversationId }, comparison('Edited.\n')); await wait(service);
    assert.equal(service.job({ id: asked.id }).proposal?.state, 'ready');
    // The library moves on (an edit in Kiln, say): the edited version was built against the version before it.
    const current = wb.getItem(item.id);
    wb.update({ id: item.id, expect: current.revision, summary: 'Edited in Kiln', value: { ...wb.authoring(item.id), content: wb.getRevision(item.id).content + 'More.\n' } });
    assert.throws(() => service.compareAccept({ id: asked.id }), /library version has changed since this edit was made/);
    service.compareDiscard({ id: asked.id });
    assert.equal(service.job({ id: asked.id }).proposal?.state, 'discarded');
    assert.equal(fs.existsSync(path.join(workdirs[1], 'proposal')), false, 'discarded, the folder is gone');
    assert.throws(() => service.compareAccept({ id: asked.id }), /discarded/);

    // A folder that is not a skill is reported, not offered.
    const again = service.compare({ itemId: item.id, targetId: item.id, label: 'Claude' }, comparison('Edited.\n')); await wait(service);
    const broken = service.compare({ itemId: item.id, targetId: item.id, question: 'Change it, no SKILL.md.', conversationId: again.conversationId }, comparison('Edited.\n')); await wait(service);
    assert.equal(service.job({ id: broken.id }).proposal?.state, 'invalid');
    assert.throws(() => service.compareAccept({ id: broken.id }), /no edited version to save/);

    // Off, the run only reads again.
    wb.saveSettings({ compareEdits: false });
    const calls: RunInput[] = [];
    const reading = new AgentService(wb, () => {}, async input => { calls.push(input); return explained; }, async () => []);
    reading.compare({ itemId: item.id, targetId: item.id, label: 'Claude' }, comparison('Edited.\n')); await wait(reading);
    assert.equal(calls[0].workspaceWrite, undefined);
    assert.match(calls[0].prompt, /turning on \*\*What changed\? can edit\*\*/);
  } finally { close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a conversation whose first turn was archived still opens, and its follow-ups still find it', async () => {
  const { root, wb, item, rollout, comparison, close } = fixture();
  try {
    const runner = async (input: RunInput) => {
      if (!input.resume && !input.prompt.includes('<question>')) { input.onEvent({ type: 'thread.started', thread_id: thread }); fs.mkdirSync(path.dirname(rollout), { recursive: true }); fs.writeFileSync(rollout, '{}\n'); return explained; }
      return 'Still the installed copy.';
    };
    const installed = 'Edited.\n';
    const service = new AgentService(wb, () => {}, runner, async () => []);
    const first = service.compare({ itemId: item.id, targetId: item.id, label: 'Claude' }, comparison(installed)); await wait(service);
    const follow = service.compare({ itemId: item.id, targetId: item.id, question: 'Why?', conversationId: first.conversationId }, comparison(installed)); await wait(service);
    // Archiving keeps an item's newest run of each kind: here the follow-up stays and the first turn moves to the archive.
    const jobs = path.join(wb.local, 'agent-jobs'), archive = path.join(jobs, 'archive', item.id);
    fs.mkdirSync(archive, { recursive: true }); fs.renameSync(path.join(jobs, `${first.id}.json`), path.join(archive, `${first.id}.json`));
    const reopened = new AgentService(wb, () => {}, runner, async () => []);
    assert.deepEqual(reopened.compareThread({ itemId: item.id, targetId: item.id }).map(j => j.id), [first.id, follow.id]);
    const more = reopened.compare({ itemId: item.id, targetId: item.id, question: 'And now?', conversationId: first.conversationId }, comparison(installed)); await wait(reopened);
    assert.equal(reopened.job({ id: more.id }).status, 'completed', reopened.job({ id: more.id }).error);
    assert.deepEqual(reopened.compareThread({ itemId: item.id, targetId: item.id }).map(j => j.id), [first.id, follow.id, more.id]);
  } finally { close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('Claude Code gets every structured schema without the draft 2020-12 $schema keyword its validator refuses, nested ones included', () => {
  const schema = z.toJSONSchema(compareResult) as Record<string, unknown>;
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema', 'zod names the draft, which is what Claude Code refused');
  const nested = { ...schema, properties: { ...(schema.properties as object), files: z.toJSONSchema(z.record(z.string(), z.string())) } };
  const args = claudeArguments({ folder: '/jobs/x', prompt: '', images: [], schema: nested, signal: new AbortController().signal, onEvent: () => {} });
  const sent = args[args.indexOf('--json-schema') + 1];
  assert.doesNotMatch(sent, /\$schema/);
  assert.deepEqual(JSON.parse(sent).required, ['summary', 'differences', 'recommendation', 'why', 'lose']);
});

test('comparison.md stays bounded for whole large files: diffs share one time budget, line endings are noted, and only files that exist are named', () => {
  const lines = Array.from({ length: 6000 }, (_, i) => `Line ${i} of a long guide.`);
  const ticks = '`x'.repeat(200_000);
  const big = (path: string, status: 'changed' | 'only_library' | 'only_installed', installed: string | null, library: string | null, text = true) => ({ path, status, text, installed, library, installedSize: installed?.length ?? null, librarySize: library?.length ?? null });
  // Four large files whose every line differs: diffed together, they take about one budget, not one each.
  const rewritten = (n: number) => big(`GUIDE-${n}.md`, 'changed', lines.map(l => `${l} Installed.`).join('\n'), lines.map(l => `${l} Library.`).join('\n'));
  const started = Date.now();
  const material = comparisonMaterial({ destination: '/skills/guide', revision: 'r'.repeat(64), exists: true, installedHash: 'h', linkedTo: null, changedAt: null, savedAt: null, approved: true, wrote: null, same: null,
    files: [big('CRLF.md', 'changed', lines.join('\r\n'), lines.join('\n')), big('MIXED.md', 'changed', 'One.\r\nTwo.\r\n', 'One.\nTwo, edited.\n'), rewritten(1), rewritten(2), rewritten(3), rewritten(4),
      big('ticks.md', 'only_library', null, ticks), big('notes.md', 'only_installed', 'x'.repeat(130_000), null), big('logo.png', 'changed', null, null, false)] }, { title: 'Guide', label: '' });
  assert.ok(Date.now() - started < 2500, `diffs took ${Date.now() - started} ms`);
  for (let n = 1; n <= 4; n++) assert.match(material, new RegExp(`### GUIDE-${n}\\.md \\(changed\\)\n\nToo long to quote here: read installed/GUIDE-${n}\\.md and library/GUIDE-${n}\\.md\\.`));
  assert.match(material, /### CRLF\.md \(changed\)\n\nOnly the line endings differ/);
  assert.match(material, /### MIXED\.md \(changed\)\n\nLine endings differ \(Windows CRLF on one side\); the diff below ignores them\.\n\n```diff\n[^]*-Two\.\n\+Two, edited\./);
  assert.match(material, /Too long to quote here: read library\/ticks\.md\./);
  assert.match(material, /Too long to quote here: read installed\/notes\.md\./);
  assert.match(material, /### logo\.png \(changed\)\n\nBinary file:/);
  assert.ok(material.length < 10_000);
});
