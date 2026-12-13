import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { BUNDLE_LIMITS, bundleDigest, bundleItemKey, ciphertextDigest, decodeBundle, encodeBundle, expectBundle, openBundle, sealBundle, validateBundle, type BundleContext, type PortableBundle } from '../packages/cloud/bundles';
import { newLibraryKey } from '../packages/cloud/crypto';
import { canonical, type CanonicalValue } from '../packages/protocol/cloud';
import { revisionHash } from '../packages/domain/content';
import { fileProblems, renderedDigest, reviewFiles, scanFindings, scrubForPortable } from '../packages/domain/portable';
import { MAX_ATTACHMENT_BYTES } from '../packages/protocol/limits';
import type { Authoring } from '../packages/protocol/schema';

// Kiln Cloud phase 0 proof, device side: a frozen skill revision's portable encoding and its sealing with the library key. The
// worker flows that freeze and receive bundles are in cloud-import.test.ts.

const LIB = 'c'.repeat(32), ITEM = '00000000-0000-4000-8000-000000000001';
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const b64 = (text: string | Buffer) => Buffer.from(text).toString('base64');
const skill = (name: string, body = 'Do it carefully.') => `---\nname: ${name}\ndescription: Does ${name} with clear evidence.\n---\n\n# Procedure\n${body}\n`;
type Values = Omit<Authoring, 'kind' | 'agent'>;
function make(values: Partial<Values> = {}, options: { hashVersion?: 1 | 2; name?: string } = {}): PortableBundle {
  const authoring: Values = { title: 'Careful review', description: 'Review changes with evidence.', tags: ['review'], collection: 'Personal', source: 'local-import:careful-review', licence: 'MIT', content: skill('careful-review'), files: { 'scripts/check.sh': b64('#!/bin/sh\necho ok\n'), 'reference.md': b64('# Notes\n') }, ...values };
  const hashVersion = options.hashVersion ?? 2;
  return { format: 'kiln-cloud-bundle', version: 1, library: LIB, item: ITEM, kind: 'skill', name: options.name ?? 'careful-review', hashVersion, revision: revisionHash({ ...authoring, kind: 'skill' }, hashVersion), rendered: renderedDigest(authoring.content, authoring.files), authoring };
}
/** The documented plain layout, written independently of the encoder: "KLNB" | version | u32 BE length | manifest | file bytes. */
function frame(manifest: unknown, blobs: Buffer[], options: { magic?: string; version?: number; raw?: string } = {}) {
  const text = Buffer.from(options.raw ?? canonical(manifest as CanonicalValue));
  const header = Buffer.alloc(9); header.write(options.magic ?? 'KLNB', 0, 'ascii'); header[4] = options.version ?? 1; header.writeUInt32BE(text.length, 5);
  return new Uint8Array(Buffer.concat([header, text, ...blobs]));
}
function parts(bundle: PortableBundle) {
  const { authoring: { files, ...authored }, ...head } = bundle;
  const paths = Object.keys(files).sort((a, b) => (a < b ? -1 : 1)), blobs = paths.map(p => Buffer.from(files[p], 'base64'));
  return { manifest: { ...head, ...authored, files: paths.map((p, i) => ({ path: p, size: blobs[i].length, sha256: sha(blobs[i]) })) }, blobs };
}
const code = (expected: string) => (error: unknown) => { assert.equal((error as { code?: string }).code, expected, `expected ${expected}, got ${(error as Error).message}`); return true; };
const context: BundleContext = { accountId: 'k17abc0def1ghi2jkl', itemKey: bundleItemKey(LIB, ITEM), releaseId: 'r57xyz0release1', keyGeneration: 3 };

test('a bundle encodes to the documented canonical layout and decodes to itself; one revision has one encoding', () => {
  const bundle = make();
  const bytes = encodeBundle(bundle), { manifest, blobs } = parts(bundle);
  assert.deepEqual(Buffer.from(bytes), Buffer.from(frame(manifest, blobs)), 'magic, version, length, canonical manifest, then raw file bytes in code-unit order');
  assert.deepEqual(decodeBundle(bytes), bundle);
  assert.deepEqual(Buffer.from(encodeBundle(structuredClone(bundle))), Buffer.from(bytes), 'deterministic');
  assert.equal(bundleDigest(bundle), sha(Buffer.from(bytes)));
  // A hash-version-1 revision (no description in its identity) keeps its version.
  const v1 = make({}, { hashVersion: 1 });
  assert.notEqual(v1.revision, bundle.revision);
  assert.equal(decodeBundle(encodeBundle(v1)).hashVersion, 1);
  // Exact text survives: CRLF, non-ASCII and a lone surrogate.
  const exact = make({ content: `${skill('careful-review').replaceAll('\n', '\r\n')}Ünïcødé ✓ \ud800\r\n` });
  assert.equal(decodeBundle(encodeBundle(exact)).authoring.content, exact.authoring.content);
  assert.equal(JSON.stringify(bundle).includes('/home/') || JSON.stringify(bundle).includes('\\Users\\'), false);
});

test('a sealed bundle opens only with the same library key for exactly the same account, item, release and key generation', () => {
  const bundle = make(), key = newLibraryKey();
  const sealed = sealBundle(bundle, key, context);
  // Two devices holding the library key open the identical verified bundle.
  assert.deepEqual(openBundle(sealed, key, { ...context }), bundle);
  assert.deepEqual(openBundle(new Uint8Array(Buffer.from(sealed)), key, context), bundle);
  const again = sealBundle(bundle, key, context);
  assert.notDeepEqual(Buffer.from(again), Buffer.from(sealed), 'fresh salt and nonce every time');
  assert.notEqual(ciphertextDigest(again), ciphertextDigest(sealed));
  assert.equal(Buffer.from(sealed).includes(Buffer.from('Careful review')), false, 'no plaintext in the ciphertext');
  assert.equal(Buffer.from(sealed).includes(Buffer.from('#!/bin/sh')), false);

  assert.throws(() => openBundle(sealed, newLibraryKey(), context), code('BUNDLE_DECRYPT_FAILED'), 'another account’s key');
  for (const changed of [{ accountId: 'k17other0account1' }, { itemKey: bundleItemKey(LIB, '00000000-0000-4000-8000-000000000002') }, { releaseId: 'r57xyz0release2' }, { keyGeneration: 4 }]) {
    assert.throws(() => openBundle(sealed, key, { ...context, ...changed }), code('BUNDLE_DECRYPT_FAILED'), JSON.stringify(changed));
  }
  // Every region of the sealed bytes is authenticated: magic, version, salt, nonce, ciphertext, tag.
  for (const [at, expected] of [[0, 'BUNDLE_INVALID'], [4, 'BUNDLE_VERSION_UNSUPPORTED'], [5, 'BUNDLE_DECRYPT_FAILED'], [40, 'BUNDLE_DECRYPT_FAILED'], [60, 'BUNDLE_DECRYPT_FAILED'], [sealed.length - 1, 'BUNDLE_DECRYPT_FAILED']] as const) {
    const tampered = new Uint8Array(sealed); tampered[at] ^= 1;
    assert.throws(() => openBundle(tampered, key, context), code(expected), `byte ${at}`);
  }
  assert.throws(() => openBundle(sealed.subarray(0, sealed.length - 1), key, context), code('BUNDLE_DECRYPT_FAILED'), 'truncated');
  assert.throws(() => openBundle(new Uint8Array(Buffer.concat([sealed, Buffer.from([0])])), key, context), code('BUNDLE_DECRYPT_FAILED'), 'extended');
  assert.throws(() => openBundle(sealed.subarray(0, 64), key, context), code('BUNDLE_INVALID'), 'shorter than header and tag');
  assert.throws(() => openBundle(new Uint8Array(BUNDLE_LIMITS.sealedBytes + 1), key, context), code('BUNDLE_TOO_LARGE'), 'refused before decrypting');
  assert.throws(() => openBundle(sealed, 'not-a-key', context), code('BUNDLE_KEY_INVALID'));
  assert.throws(() => sealBundle(bundle, key.slice(0, -2), context), code('BUNDLE_KEY_INVALID'));
  for (const bad of [{ ...context, keyGeneration: 0 }, { ...context, accountId: '' }, { ...context, releaseId: 'has space' }, { ...context, extra: 1 } as BundleContext]) {
    assert.throws(() => sealBundle(bundle, key, bad), code('BUNDLE_CONTEXT_INVALID'));
    assert.throws(() => openBundle(sealed, key, bad), code('BUNDLE_CONTEXT_INVALID'));
  }
  // An invalid bundle is never sealed.
  assert.throws(() => sealBundle({ ...bundle, revision: 'f'.repeat(64) }, key, context), code('BUNDLE_TAMPERED'));
  // The outer release manifest names what the bundle must be.
  assert.deepEqual(expectBundle(openBundle(sealed, key, context), { library: LIB, item: ITEM, revision: bundle.revision, rendered: bundle.rendered, name: 'careful-review' }), bundle);
  assert.throws(() => expectBundle(bundle, { revision: 'a'.repeat(64) }), code('BUNDLE_MISMATCH'));
  // A release's whole signed revision record checks as is; each field it names must match.
  const signed = { schemaVersion: 1, library: LIB, item: ITEM, revision: bundle.revision, hashVersion: bundle.hashVersion, rendered: bundle.rendered, name: bundle.name, title: bundle.authoring.title };
  assert.equal(expectBundle(bundle, signed), bundle);
  assert.throws(() => expectBundle(bundle, { ...signed, hashVersion: 1 }), code('BUNDLE_MISMATCH'));
  assert.throws(() => expectBundle(bundle, { ...signed, title: 'Another title' }), code('BUNDLE_MISMATCH'));
  assert.throws(() => expectBundle(bundle, { ...signed, name: 'other-name' }), code('BUNDLE_MISMATCH'));
});

test('Kiln’s limits hold end to end: a 25 MiB attachment seals and opens, one byte more or one file too many is refused', () => {
  const big = randomBytes(MAX_ATTACHMENT_BYTES);
  const largest = make({ files: { 'assets/model.bin': big.toString('base64') } });
  const key = newLibraryKey(), sealed = sealBundle(largest, key, context);
  assert.ok(sealed.length < MAX_ATTACHMENT_BYTES + 64 * 1024, 'raw bytes: no base64 growth in the sealed bundle');
  const opened = openBundle(sealed, key, context);
  assert.equal(opened.revision, largest.revision);
  assert.equal(Buffer.from(opened.authoring.files['assets/model.bin'], 'base64').equals(big), true);
  assert.equal(reviewFiles(opened.authoring.content, opened.authoring.files).find(f => f.path === 'assets/model.bin')!.size, MAX_ATTACHMENT_BYTES);

  const over = { ...largest.authoring.files, 'one-more.txt': b64('x') };
  assert.throws(() => validateBundle(make({ files: over })), code('BUNDLE_UNSAFE'));
  assert.deepEqual(fileProblems(over).map(p => p.code), ['TOO_LARGE']);
  const thousand = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`notes/${String(i).padStart(4, '0')}.md`, b64(`# ${i}\n`)]));
  assert.equal(decodeBundle(encodeBundle(make({ files: thousand }))).authoring.files['notes/0999.md'], b64('# 999\n'));
  assert.throws(() => validateBundle(make({ files: { ...thousand, 'notes/1000.md': b64('#\n') } })), code('BUNDLE_UNSAFE'));
});

test('decoding refuses anything a correct encoder would not have written', () => {
  const bundle = make(), { manifest, blobs } = parts(bundle);
  const good = frame(manifest, blobs);
  assert.deepEqual(decodeBundle(good), bundle);
  const fixtures: [string, Uint8Array, string][] = [
    ['wrong magic', frame(manifest, blobs, { magic: 'KLNX' }), 'BUNDLE_INVALID'],
    ['newer version', frame(manifest, blobs, { version: 2 }), 'BUNDLE_VERSION_UNSUPPORTED'],
    ['whitespace in the manifest', frame(null, blobs, { raw: JSON.stringify(JSON.parse(canonical(manifest as CanonicalValue)), null, 1) }), 'BUNDLE_INVALID'],
    ['keys out of order', frame(null, blobs, { raw: JSON.stringify(manifest) }), 'BUNDLE_INVALID'],
    ['duplicate key', frame(null, blobs, { raw: canonical(manifest as CanonicalValue).replace('{', '{"name":"other",') }), 'BUNDLE_INVALID'],
    ['unknown field', frame({ ...manifest, author: 'someone' }, blobs), 'BUNDLE_INVALID'],
    ['unknown field in a file entry', frame({ ...manifest, files: manifest.files.map(f => ({ ...f, mode: 493 })) }, blobs), 'BUNDLE_INVALID'],
    ['__proto__ key', frame(null, blobs, { raw: canonical(manifest as CanonicalValue).replace('{', '{"__proto__":{"x":1},') }), 'BUNDLE_INVALID'],
    ['byte order mark', frame(null, blobs, { raw: `\ufeff${canonical(manifest as CanonicalValue)}` }), 'BUNDLE_INVALID'],
    ['invalid UTF-8', (() => { const f = Buffer.from(frame(manifest, blobs)); f[9 + 5] = 0xff; return new Uint8Array(f); })(), 'BUNDLE_INVALID'],
    ['trailing bytes', frame(manifest, [...blobs, Buffer.from([0])]), 'BUNDLE_INVALID'],
    ['missing bytes', frame(manifest, [blobs[0], blobs[1].subarray(1)]), 'BUNDLE_INVALID'],
    ['file swapped for another of the same size', frame(manifest, [blobs[0], Buffer.alloc(blobs[1].length, 0x41)]), 'BUNDLE_TAMPERED'],
    ['files out of order', frame({ ...manifest, files: [...manifest.files].reverse() }, [...blobs].reverse()), 'BUNDLE_INVALID'],
    ['manifest length past the end', (() => { const f = Buffer.from(good); f.writeUInt32BE(f.length, 5); return new Uint8Array(f); })(), 'BUNDLE_INVALID'],
    ['cut short', good.subarray(0, 8), 'BUNDLE_INVALID'],
    ['size above the limit', frame({ ...manifest, files: [{ ...manifest.files[0], size: MAX_ATTACHMENT_BYTES + 1 }] }, []), 'BUNDLE_INVALID'],
    ['a float', frame(null, blobs, { raw: canonical(manifest as CanonicalValue).replace('"hashVersion":2', '"hashVersion":2.0') }), 'BUNDLE_INVALID'],
  ];
  for (const [name, bytes, expected] of fixtures) assert.throws(() => decodeBundle(bytes), code(expected), name);
  assert.throws(() => decodeBundle(new Uint8Array(BUNDLE_LIMITS.plainBytes + 1)), code('BUNDLE_TOO_LARGE'));
  assert.throws(() => decodeBundle('KLNB' as unknown as Uint8Array), code('BUNDLE_INVALID'));
});

test('validation refuses unsafe names, collisions, private material, abnormal values and every kind of tampering', () => {
  const bundle = make(), file = b64('x\n');
  const refused: [string, unknown, string][] = [
    ['traversal', make({ files: { '../escape.md': file } }), 'BUNDLE_UNSAFE'],
    ['dot segment', make({ files: { 'a/./b.md': file } }), 'BUNDLE_UNSAFE'],
    ['absolute', make({ files: { '/etc/passwd': file } }), 'BUNDLE_UNSAFE'],
    ['drive letter', make({ files: { 'C:/x.md': file } }), 'BUNDLE_UNSAFE'],
    ['backslash', make({ files: { 'a\\b.md': file } }), 'BUNDLE_UNSAFE'],
    ['device name', make({ files: { 'con.txt': file } }), 'BUNDLE_UNSAFE'],
    ['trailing dot', make({ files: { 'notes.': file } }), 'BUNDLE_UNSAFE'],
    ['control character', make({ files: { 'a\u0007.md': file } }), 'BUNDLE_UNSAFE'],
    ['bidirectional override', make({ files: { 'evil\u202egnp.sh': file } }), 'BUNDLE_UNSAFE'],
    ['case collision', make({ files: { 'Notes.md': file, 'notes.md': file } }), 'BUNDLE_UNSAFE'],
    ['Unicode collision', make({ files: { 'caf\u00e9.md': file, 'cafe\u0301.md': file } }), 'BUNDLE_UNSAFE'],
    ['file where a folder is needed', make({ files: { docs: file, 'docs/a.md': file } }), 'BUNDLE_UNSAFE'],
    ['a second SKILL.md', make({ files: { 'skill.md': file } }), 'BUNDLE_UNSAFE'],
    ['non-canonical base64', make({ files: { 'a.md': 'eA' } }), 'BUNDLE_UNSAFE'],
    ['session transcript', make({ files: { 'runs/session.jsonl': file } }), 'BUNDLE_NOT_PORTABLE'],
    ['Git folder', make({ files: { '.git/config': file } }), 'BUNDLE_NOT_PORTABLE'],
    ['OS litter', make({ files: { '.DS_Store': file } }), 'BUNDLE_NOT_PORTABLE'],
    ['local source', make({ source: 'local:/home/someone/skills/careful-review' }), 'BUNDLE_NOT_PORTABLE'],
    ['Windows source', make({ source: 'C:\\Users\\someone\\skills\\careful-review' }), 'BUNDLE_NOT_PORTABLE'],
    ['description naming the source path', make({ source: 'local:/home/someone/x', description: 'Copy of /home/someone/x' }), 'BUNDLE_NOT_PORTABLE'],
    ['untrimmed title', make({ title: 'Careful review ' }), 'BUNDLE_INVALID'],
    ['untrimmed tag', make({ tags: [' review'] }), 'BUNDLE_INVALID'],
    ['content over the limit', make({ content: skill('careful-review', 'x'.repeat(2_000_001)) }), 'BUNDLE_INVALID'],
    ['revision of other values', { ...bundle, authoring: { ...bundle.authoring, title: 'Something else' } }, 'BUNDLE_TAMPERED'],
    ['description changed under hash version 2', { ...bundle, authoring: { ...bundle.authoring, description: 'Changed.' } }, 'BUNDLE_TAMPERED'],
    ['file changed', { ...bundle, authoring: { ...bundle.authoring, files: { ...bundle.authoring.files, 'reference.md': b64('# Changed\n') } } }, 'BUNDLE_TAMPERED'],
    ['rendered digest', { ...bundle, rendered: 'e'.repeat(64) }, 'BUNDLE_TAMPERED'],
    ['hash version swapped', { ...bundle, hashVersion: 1 }, 'BUNDLE_TAMPERED'],
    ['name not the frontmatter’s', make({}, { name: 'other-name' }), 'BUNDLE_TAMPERED'],
    ['no frontmatter', make({ content: '# Just text\n' }, { name: 'careful-review' }), 'BUNDLE_TAMPERED'],
    ['another kind', { ...bundle, kind: 'prompt' }, 'BUNDLE_INVALID'],
    ['another format', { ...bundle, format: 'kiln-bundle' }, 'BUNDLE_INVALID'],
    ['newer version', { ...bundle, version: 2 }, 'BUNDLE_INVALID'],
    ['uppercase library', { ...bundle, library: LIB.toUpperCase() }, 'BUNDLE_INVALID'],
    ['uppercase item', { ...bundle, item: '0000ABCD-0000-4000-8000-000000000001' }, 'BUNDLE_INVALID'],
    ['unknown field', { ...bundle, author: 'someone' }, 'BUNDLE_INVALID'],
    ['unknown authored field', { ...bundle, authoring: { ...bundle.authoring, agent: { provider: 'codex', filename: 'x.md' } } }, 'BUNDLE_INVALID'],
    ['not an object', 'bundle', 'BUNDLE_INVALID'],
  ];
  for (const [name, value, expected] of refused) assert.throws(() => validateBundle(value), code(expected), name);
  // A file named __proto__ is refused whichever way it would be lost or kept.
  const proto = make({ files: JSON.parse('{"__proto__":"eA=="}') });
  assert.throws(() => validateBundle(proto), (e: { code?: string }) => ['BUNDLE_UNSAFE', 'BUNDLE_TAMPERED'].includes(e.code ?? ''));
  // Description is outside hash version 1's identity, but still authenticated by the sealed bundle; it is not refused here.
  const v1 = make({}, { hashVersion: 1 });
  assert.equal(validateBundle({ ...v1, authoring: { ...v1.authoring, description: 'Changed.' } }).revision, v1.revision);
});

test('scrubbing names what never leaves a machine, without removing anything from what was approved; findings never repeat a secret', () => {
  const values: Authoring = { title: 'Deploy', kind: 'skill', description: 'Copy of /home/someone/skills/deploy', tags: [], collection: 'Personal', source: 'local:/home/someone/skills/deploy', licence: 'MIT',
    content: skill('deploy'), files: { 'session.jsonl': b64('{}'), '.DS_Store': b64('x'), 'node_modules/x/index.js': b64('1'), 'scripts/run.sh': b64('#!/bin/sh\n') } };
  const { value, changes } = scrubForPortable(values);
  assert.deepEqual(changes.map(c => c.kind === 'file' ? c.path : c.kind).sort(), ['.DS_Store', 'description', 'node_modules/x/index.js', 'session.jsonl', 'source'].sort());
  assert.deepEqual(Object.keys(value.files), ['scripts/run.sh']);
  assert.equal(value.source, 'local-import:deploy');
  assert.equal(values.files['.DS_Store'], b64('x'), 'the original is untouched');
  assert.equal(scrubForPortable(value).changes.length, 0);

  const aws = 'AKIA' + 'Q'.repeat(16), github = 'ghp_' + 'a1B2'.repeat(9), pem = '-----BEGIN OPENSSH PRIVATE KEY-----';
  const findings = scanFindings(`${skill('deploy')}\nUse ${aws} to sign in.\npassword: "Tr0ub4dor&3xyz!"\napi_key = your-api-key-here\n`, {
    '.env': b64(`GITHUB_TOKEN=${github}\n`), 'keys/deploy': b64(`${pem}\nabc\n`), 'docs/setup.md': b64('Open /home/someone/projects first.\n'), 'logo.png': b64('\x00\x01binary'),
  });
  const summary = findings.map(f => `${f.kind}:${f.path}:${f.line ?? '-'}`);
  for (const expected of ['token:SKILL.md:9', 'password:SKILL.md:10', 'credential-file:.env:-', 'token:.env:1', 'private-key:keys/deploy:1', 'personal-path:docs/setup.md:1']) assert.ok(summary.includes(expected), `${expected} in ${summary.join(', ')}`);
  assert.equal(summary.some(s => s.includes('SKILL.md:11')), false, 'a placeholder value is not a finding');
  const shown = JSON.stringify(findings);
  for (const secret of [aws, github, 'Tr0ub4dor&3xyz!']) assert.equal(shown.includes(secret), false, 'findings never repeat the secret');
  assert.equal(new Set(findings.map(f => f.id)).size, findings.length);
  assert.deepEqual(scanFindings(skill('deploy'), {}), []);

  const review = reviewFiles(skill('deploy'), { 'scripts/run.sh': b64('#!/bin/sh\n'), 'tool': b64('#!/usr/bin/env python3\n'), 'bin/helper.exe': b64('MZ\x90\x00'), 'lib/x': Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2]).toString('base64'), 'notes.md': b64('# n\n') });
  assert.deepEqual(review.map(r => [r.path, r.script, r.native]), [['SKILL.md', false, false], ['bin/helper.exe', false, true], ['lib/x', false, true], ['notes.md', false, false], ['scripts/run.sh', true, false], ['tool', true, false]]);
});
