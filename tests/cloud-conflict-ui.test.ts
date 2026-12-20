import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { mergeSkill } from '../packages/cloud/conflict-merge';
import type { ConflictPreview } from '../packages/cloud/conflict-contract';
import { compareFiles } from '../packages/deployment/compare-files';

// The comparison window's components import their styles, which only the bundler reads.
registerHooks({ load: (url, context, next) => url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context) });
(globalThis as { window?: unknown }).window ??= {};
const { CloudConflictEditor } = await import('../apps/desktop/src/CloudConflictEditor');

const metadata = { title: 'Example', description: '', source: '', tags: [], licence: 'Unknown' };
const version = (content: string, char: string) => ({ content, metadata, revision: char.repeat(64) });
const local = version('Same line\nLocal edit\n', 'a'), original = version('Same line\nOriginal text\n', 'b'), cloud = version('Same line\nShared edit\n', 'c');
const file = (content: string) => ({ 'SKILL.md': Buffer.from(content).toString('base64') });
type Changed = NonNullable<ConflictPreview['comparison']['cloud']>['changed'];
const render = (overrides: Partial<ConflictPreview> = {}, changed: Changed = 'both') => {
  const view = { local, original, cloud, parts: mergeSkill(original.content, local.content, cloud.content),
    options: [], variant: true, provider: 'Claude Code', mergeBlocked: '', aiBlocked: '', askBlocked: '', canEdit: false, fileCount: 0,
    token: 'private-preview-token', releaseId: 'private-release-id', copy: { title: 'Copy', content: 'Copy text' }, ...overrides };
  return renderToStaticMarkup(createElement(CloudConflictEditor, {
    view: { ...view, comparison: { destination: '', revision: view.local.revision, exists: true, installedHash: 'cloud:c', linkedTo: null, wrote: null, same: null, approved: false,
      changedAt: '2026-12-20T10:56:27Z', savedAt: '2026-10-29T20:32:05Z', files: compareFiles(file(view.cloud.content), file(view.local.content)), cloud: { revision: view.cloud.revision, by: '', changed } } },
    talk: { itemId: 'item', targetId: 'cloud', blocked: view.askBlocked, canEdit: view.canEdit, ask: async () => {} },
    onClose() {}, onSelect() {}, async onSave() {}, async onSuggest() { return { text: '' }; }, onOpenItem() {},
  }));
};
const flatten = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('the Resolve window is the installed-copy comparison: a card and a button per side, only what differs marked, and the agent beside it', () => {
  const html = render(), text = flatten(html);
  assert.match(html, /version-card copy" aria-label="This machine"/); assert.match(html, /version-card library" aria-label="Kiln Cloud"/);
  for (const label of ['Keep this version', 'Use this version', '1 of 1 file differ', 'What changed?', 'What changed? can edit', 'This machine uses a customization', 'then you approve it and this machine follows the shared version again', 'asks again when Kiln Cloud has a newer version', 'What this machine changed', 'What Kiln Cloud changed',
    'Combine them', 'Keep both as separate skills', 'Decide later']) assert.ok(text.includes(label), label);
  // Each version is shown once, side by side, with its changed line on its own colour and the equal line plain.
  assert.match(html, /split-text left changed">(?:<mark>)?Local/); assert.match(html, /split-text right changed">(?:<mark>)?Shared/);
  assert.match(html, /split-text left">Same line/);
  assert.equal(text.split('edit ').filter(part => part.trimEnd().endsWith('Local')).length, 1, 'the local text appears once');
  assert.doesNotMatch(html, /private-preview-token|private-release-id|a{64}/);
  assert.doesNotMatch(html, /&lt;&lt;&lt;&lt;|type="checkbox" disabled/, 'no Git markers and no separate approval box');
});

test('it says which side changed, and offers no merge when only one did', () => {
  const ahead = flatten(render({ original: cloud, variant: false, parts: mergeSkill(cloud.content, local.content, cloud.content) }, 'installed'));
  assert.match(ahead, /This machine in your library Newer/);
  assert.match(ahead, /Made from the version in Kiln Cloud, then edited here/); assert.match(ahead, /Nothing newer/);
  assert.match(ahead, /Opens it in Library, where you approve it/);
  assert.doesNotMatch(ahead, /Combine them|Pauses Kiln Cloud updates|no earlier version/);
  const unknown = flatten(render({ original: null, variant: false, parts: mergeSkill(null, local.content, cloud.content) }, 'unknown'));
  assert.match(unknown, /no earlier version that both started from/); assert.match(unknown, /Combine them/); assert.match(unknown, /Pauses Kiln Cloud updates/);
  const apart = flatten(render({ parts: ['Same line\nBoth\n'], variant: false }));
  assert.match(apart, /Each side changed different parts/);
  // What each choice leaves to do, said before it is made.
  const html = render({ variant: false });
  assert.match(html, /Saved here, then you approve it to use it/); assert.match(html, /Kiln Cloud updates to this one then pause here/);
  assert.doesNotMatch(render({ variant: false }, 'installed'), /updates to this one then pause/);
  const waiting = render({ variant: false, options: [{ releaseId: 'private-release-id', revision: 'c'.repeat(64), candidate: true }] });
  assert.match(waiting, /Saved here as a draft to approve in Library/, 'the review that opens is of the current version, not a waiting one');
  assert.doesNotMatch(waiting, /updates to this one then pause/, 'keeping both does not pause while a waiting version exists');
});

test('versions whose other files differ can each be used whole or kept as two, and only combining is left out', () => {
  const mergeBlocked = 'Files besides SKILL.md differ, so Kiln can’t combine the two here.';
  for (const changed of ['both', 'unknown'] as const) {
    const html = render({ mergeBlocked, canEdit: true, variant: false }, changed), text = flatten(html);
    assert.match(html, /class="button[^"]*">Use this version/); assert.match(html, /class="button[^"]*">Keep this version/);
    assert.match(text, /Keep both as separate skills/); assert.doesNotMatch(text, /Combine them/);
    assert.match(text, /Files besides SKILL\.md differ, so Kiln can’t combine the two here\. What changed\? can: tell it/);
    assert.doesNotMatch(html, /role="alert"/);
  }
  assert.doesNotMatch(flatten(render({ mergeBlocked })), /can: tell it/, 'not while the agent can’t edit');
  assert.doesNotMatch(flatten(render({ mergeBlocked, original: local }, 'library')), /besides SKILL/, 'nothing to combine when only one side changed');
});

test('versions that cannot be sent to the agent say why', () => {
  const quiet = flatten(render({ askBlocked: 'AI is unavailable here.' }));
  assert.match(quiet, /AI is unavailable here/); assert.doesNotMatch(quiet, /Your agent reads both|can edit/);
});
