import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentService, type ChatResult } from '../packages/agent/service';
import type { RunInput } from '../packages/agent/codex';
import { comparePrompt, compareResult, comparisonFingerprint, type CompareResult } from '../packages/agent/compare';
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
    assert.deepEqual(done.compare, { targetId: item.id, label: 'Claude', fingerprint: comparisonFingerprint(comparison(installed)) });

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
    assert.equal(calls[0].prompt, comparePrompt);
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

    // A new What changed? starts a new conversation, which the dialog then shows.
    const again = service.compare({ itemId: item.id, targetId: item.id, label: 'Claude' }, comparison(installed + 'More.\n')); await wait(service);
    assert.deepEqual(service.compareThread({ itemId: item.id, targetId: item.id }).map(j => j.id), [again.id]);
    assert.notEqual(service.job({ id: again.id }).compare!.fingerprint, done.compare!.fingerprint);
    assert.deepEqual(service.compareThread({ itemId: item.id, targetId: '00000000-0000-4000-8000-000000000999' }), []);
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
