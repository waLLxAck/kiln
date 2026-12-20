import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDiff, buildSplit, detectLineEnding, markWords } from '../apps/desktop/src/diffModel';

const doc = (body: string) => `---\nname: review\ndescription: Review a change.\n---\n\n# Procedure\n${body}\n`;

test('a CRLF copy of an LF file is not a wall of removed and added lines', () => {
  const lf = doc('Read the diff. Verify claims.'), crlf = lf.replace(/\n/g, '\r\n');
  const model = buildDiff(crlf, lf);
  assert.equal(model.identical, true); assert.equal(model.lineEndingsOnly, true);
  assert.deepEqual(model.endings, { before: 'CRLF', after: 'LF' });
  assert.ok(model.rows.every(r => r.kind === 'context'), 'nothing is marked as changed');
  assert.equal(detectLineEnding('a\r\nb\nc'), 'mixed'); assert.equal(detectLineEnding('one line'), 'none');
});

test('a real change inside a CRLF file shows only the changed lines, with the differing words marked', () => {
  const lf = doc('Read the diff. Verify claims.'), crlf = doc('Read the diff twice. Verify claims.').replace(/\n/g, '\r\n');
  const model = buildDiff(crlf, lf);
  assert.equal(model.identical, false); assert.equal(model.lineEndingsOnly, false);
  const changed = model.rows.filter(r => r.kind !== 'context' && r.kind !== 'collapsed');
  assert.deepEqual(changed.map(r => [r.kind, (r as { text: string }).text]), [['removed', 'Read the diff twice. Verify claims.'], ['added', 'Read the diff. Verify claims.']]);
  const removed = changed[0] as { segments?: { text: string; changed: boolean }[] };
  assert.deepEqual(removed.segments?.filter(s => s.changed).map(s => s.text), [' twice']);
  assert.equal(model.rows.filter(r => r.kind === 'context').length, 6, 'every unchanged line stays visible in a short file');
});

test('long unchanged runs collapse to context lines around each change and the hidden lines stay recoverable', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  const before = lines.join('\n'), after = lines.map(l => l === 'line 20' ? 'line twenty' : l).join('\n');
  const model = buildDiff(before, after);
  const kinds = model.rows.map(r => r.kind);
  assert.deepEqual(kinds, ['collapsed', 'context', 'context', 'context', 'removed', 'added', 'context', 'context', 'context', 'collapsed']);
  const [first, last] = model.rows.filter(r => r.kind === 'collapsed') as { lines: string[] }[];
  assert.equal(first.lines.length, 16); assert.equal(first.lines[0], 'line 1');
  assert.equal(last.lines.length, 17); assert.equal(last.lines[0], 'line 24');
  // The leading run keeps its tail only and the trailing run its head only; a middle run keeps both ends.
  assert.deepEqual(model.rows.slice(1, 4).map(r => (r as { text: string }).text), ['line 17', 'line 18', 'line 19']);
  const middle = buildDiff(before, lines.map(l => l === 'line 5' || l === 'line 35' ? l + '!' : l).join('\n')).rows.map(r => r.kind);
  assert.deepEqual(middle, ['context', 'context', 'context', 'context', 'removed', 'added', 'context', 'context', 'context', 'collapsed', 'context', 'context', 'context', 'removed', 'added', 'context', 'context', 'context', 'context', 'context']);
});

test('two long unrelated texts are one replaced by the other, without holding the window', () => {
  const text = (word: string, n: number) => Array.from({ length: n }, (_, i) => `${word}${i} ${word}${i * 7} and some more ${word}`).join('\n') + '\n';
  const started = performance.now(), model = buildDiff(text('a', 4500), text('b', 4500));
  assert.deepEqual([...new Set(model.rows.map(r => r.kind))], ['removed', 'added']);
  assert.equal(model.rows.length, 9000);
  assert.equal(markWords(text('a', 400), text('b', 400)), null);
  assert.ok(performance.now() - started < 15_000, 'bounded, even on a busy machine');
});

test('a long file only one version has shows no line for the other', () => {
  for (const [before, after, kind] of [['', 'x\n'.repeat(4001), 'added'], ['x\n'.repeat(4001), '', 'removed']] as const) {
    const { rows } = buildDiff(before, after);
    assert.equal(rows.length, 4001); assert.ok(rows.every(row => row.kind === kind));
  }
});

test('word marks are skipped when the replaced text is unrelated, and a missing final newline is not a change', () => {
  assert.equal(markWords('alpha beta gamma\n', 'completely different words here\n'), null);
  const marks = markWords('keep this word\nand this line\n', 'keep that word\nand this line\n');
  assert.deepEqual(marks?.removed.map(l => l.filter(s => s.changed).map(s => s.text)), [['this'], []]);
  assert.deepEqual(marks?.added.map(l => l.filter(s => s.changed).map(s => s.text)), [['that'], []]);
  const rows = buildDiff('a\nb', 'a\nb\n').rows;
  assert.ok(rows.every(r => r.kind === 'context'));
  assert.deepEqual(buildDiff('', '').rows, []);
  assert.deepEqual(buildDiff('', 'new\n').rows, [{ kind: 'added', text: 'new' }]);
});

test('side by side, a reworded line sits beside its new wording, with line numbers counted on each side', () => {
  const before = ['one', 'two', 'three', 'four'].join('\n'), after = ['one', 'TWO', 'three', 'three and a half', 'four'].join('\n');
  const rows = buildSplit(buildDiff(before, after));
  assert.deepEqual(rows.map(r => r.kind === 'change' ? [r.left && `${r.left.no}:${r.left.text}`, r.right && `${r.right.no}:${r.right.text}`] : r.kind === 'context' ? `${r.left}|${r.right}:${r.text}` : 'collapsed'),
    ['1|1:one', ['2:two', '2:TWO'], '3|3:three', [undefined, '4:three and a half'], '4|5:four']);
});

test('side by side, a longer removed hunk leaves empty cells on the right, and a collapsed run keeps both counts', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const before = [...lines, 'gone a', 'gone b', 'end'].join('\n'), after = [...lines, 'kept', 'end'].join('\n');
  const rows = buildSplit(buildDiff(before, after));
  const collapsed = rows.find(r => r.kind === 'collapsed');
  assert.ok(collapsed && collapsed.kind === 'collapsed' && collapsed.left === 1 && collapsed.right === 1);
  const changes = rows.filter(r => r.kind === 'change');
  assert.deepEqual(changes.map(r => r.kind === 'change' && [r.left?.text, r.right?.text]), [['gone a', 'kept'], ['gone b', undefined]]);
  const end = rows.at(-1)!;
  assert.ok(end.kind === 'context' && end.left === 33 && end.right === 32 && end.text === 'end');
});
