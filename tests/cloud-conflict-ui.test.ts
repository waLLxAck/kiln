import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CloudConflictEditor } from '../apps/desktop/src/CloudConflictEditor';
import { mergeSkill } from '../packages/cloud/conflict-merge';
import type { ConflictPreview } from '../packages/cloud/conflict-contract';

const metadata = { title: 'Example', description: '', source: '', tags: [], licence: 'Unknown' };
const version = (content: string, char: string) => ({ content, metadata, revision: char.repeat(64) });
const local = version('Local edit\n', 'a'), original = version('Original text\n', 'b'), cloud = version('Shared edit\n', 'c');
const render = (overrides: Partial<ConflictPreview> = {}) => renderToStaticMarkup(createElement(CloudConflictEditor, {
  view: {
    local, original, cloud, parts: mergeSkill(original.content, local.content, cloud.content),
    options: [], variant: true, provider: 'Claude Code', blocked: '', aiBlocked: '', fileCount: 0,
    token: 'private-preview-token', releaseId: 'private-release-id', copy: { title: 'Copy', content: 'Copy text' }, ...overrides,
  },
  onClose() {}, onSelect() {}, async onSave() {}, async onSuggest() { return { text: '' }; },
}));
const flatten = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('conflict editor presents all versions, hunk decisions, agent disclosure and an approval-gated result', () => {
  const html = render(), text = flatten(html);
  for (const label of ['This machine', 'Original', 'Kiln Cloud', 'Return to Core', 'Keep local', 'Take Cloud',
    'Keep both as separate skills', 'Use local', 'Use Cloud', 'Use both', 'Edit manually', 'Resolve with AI',
    'Claude Code', 'No attachments are sent', 'Result compared with local', 'Decide later']) assert.ok(text.includes(label), label);
  assert.match(html, /&lt;&lt;&lt;&lt;&lt;&lt;&lt; THIS MACHINE/);
  assert.match(html, /&gt;&gt;&gt;&gt;&gt;&gt;&gt; KILN CLOUD/);
  assert.match(html, /type="checkbox" disabled=""/);
  assert.match(html, /disabled="">Save local draft/);
  assert.doesNotMatch(html, /private-preview-token|private-release-id/);
});

test('independent changes still require approval, and unsafe versions offer no merge or agent action', () => {
  const clean = render({ parts: ['Combined\n'], variant: false });
  assert.match(clean, /No overlapping edits/);
  assert.match(clean, /Combined/);
  assert.match(clean, /disabled="">Save local draft/);
  assert.doesNotMatch(clean, /Return to Core/);
  const blocked = render({ original: null, blocked: 'Bundled files changed.' });
  assert.match(blocked, /No verified original/);
  assert.match(blocked, /Bundled files changed/);
  assert.match(blocked, /disabled="">Take Cloud/);
  assert.doesNotMatch(blocked, /Resolve with AI/);
});
