// Kiln's own secrets in skills (packages/domain/portable.ts `privateMaterial`): a Kiln Cloud recovery key is recognised by its
// bytes wherever it is (SKILL.md, any metadata field, any file whatever it is called, in UTF-8, UTF-16 or inside a binary file) and
// never leaves the machine: publishing for manual sync (cloudLocal freeze and bundles) and sharing (the desktop share module, both
// sending and saving a received skill) refuse it, and the cleaned draft they offer takes it out. No message or log carries it.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import { HomeFiles } from '../packages/home/service';
import { newRecoverySecret, recoveryFileText } from '../packages/cloud/recovery';
import { nonportableReason, privateBytesLabel, privateMaterial, privateTextLabel, scanFindings, scrubForPortable, withoutPrivateMaterial } from '../packages/domain/portable';
import { BUNDLE_FORMAT, BUNDLE_VERSION, encodeBundle, validateBundle, type PortableBundle } from '../packages/cloud/bundles';
import { Sharing } from '../apps/desktop/sharing';
import { encodeSharedSkill, type SharedSkill } from '../packages/protocol/shares';
import type { FreezePreview } from '../packages/domain/cloud-local';
import { revisionHash } from '../packages/domain/content';
import { renderedDigest } from '../packages/domain/portable';

let scratch = '';
before(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-private-material-')); });
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** A synthetic recovery key file, exactly as Kiln writes one, for an account that doesn't exist. */
function syntheticKey() {
  const secret = newRecoverySecret();
  const text = recoveryFileText({ kind: 'kiln-cloud-recovery-key', version: 1, server: 'https://example-123.convex.cloud', accountId: 'k17account0example', accountHint: 'a•••@example.com', recoveryId: 'ABCD-EFGH-JKMN-PQRS', secret, createdAt: 1_765_000_000_000 });
  const lines = text.split('\n'), body = lines.find(line => line.startsWith('eyJ'))!;
  const armour = lines.slice(lines.findIndex(l => l.startsWith('-----BEGIN')), lines.findIndex(l => l.startsWith('-----END')) + 1).join('\n');
  return { text, secret, body, armour };
}
const skill = (name: string, body = 'Do it carefully.') => `---\nname: ${name}\ndescription: Does ${name} with clear evidence.\n---\n\n# Procedure\n${body}\n`;
const b64 = (data: string | Buffer) => Buffer.from(data).toString('base64');
const code = (expected: string) => (error: unknown) => { assert.equal((error as { code?: string }).code, expected, (error as Error).message); return true; };
type Any = any;
function machine(name: string) {
  const root = fs.mkdtempSync(path.join(scratch, `${name}-`)), home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const wb = new Workbench(path.join(root, 'library'), path.join(root, 'private'));
  const router = new Router(wb, { composer: null, describer: null, home: new HomeFiles({ home, privateRoot: path.join(root, 'private-home'), env: {} }) });
  const call = (method: string, args: unknown = {}): Any => router.call(method, args);
  return { root, wb, router, call, close: () => wb.close() };
}
const approve = (m: ReturnType<typeof machine>, id: string) => m.wb.approve({ id, revision: m.wb.getItem(id).revision, reviewer: 'tester', scope: 'test', note: 'ok', waivedChecks: 'test' });
/** Nothing that could open the library: the secret, the encoded body, or the armour around it. */
function holdsNoKey(value: unknown, key: ReturnType<typeof syntheticKey>, what: string) {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(key.secret), `${what}: no secret`);
  assert.ok(!text.includes(key.body.slice(0, 30)), `${what}: no encoded body`);
}

test('a recovery key is recognised by its bytes in any place, name or encoding; ordinary text is not', () => {
  const key = syntheticKey();
  assert.equal(nonportableReason('Kiln Cloud recovery key EXAMPLE.txt'), null, 'the file name alone says nothing');
  assert.equal(privateTextLabel(key.text), 'Kiln Cloud recovery key');
  assert.equal(privateBytesLabel(Buffer.from(key.text)), 'Kiln Cloud recovery key');
  assert.equal(privateBytesLabel(Buffer.from(key.text, 'utf16le')), 'Kiln Cloud recovery key', 'UTF-16LE');
  assert.equal(privateBytesLabel(Buffer.from(key.text, 'utf16le').swap16()), 'Kiln Cloud recovery key', 'UTF-16BE');
  assert.equal(privateBytesLabel(Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1]), Buffer.from(key.text), Buffer.alloc(64)])), 'Kiln Cloud recovery key', 'inside a binary file');
  assert.equal(privateTextLabel(`Notes:\n${key.body}\nmore`), 'Kiln Cloud recovery key', 'the body without its armour');
  assert.equal(privateTextLabel(`> ${key.body.slice(0, 10)}\n> ${key.body.slice(10)}`), 'Kiln Cloud recovery key', 'the body re-wrapped and quoted');
  assert.equal(privateTextLabel(JSON.stringify({ kind: 'kiln-cloud-recovery-key', version: 1, secret: key.secret })), 'Kiln Cloud recovery key', 'its decoded form');
  assert.equal(privateTextLabel('-----begin kiln cloud recovery key-----'), 'Kiln Cloud recovery key', 'any case');
  // Not a key: Kiln's own source naming the file kind, other base64, other armour.
  for (const text of ["kind: z.literal('kiln-cloud-recovery-key')", 'eyJhbGciOiJIUzI1NiJ9', '-----BEGIN PGP PUBLIC KEY BLOCK-----', 'A recovery key file is a short text file.']) assert.equal(privateTextLabel(text), null, text);
  assert.equal(privateBytesLabel(Buffer.alloc(1024)), null);
});

test('the scrub leaves out files holding a key, cuts it out of SKILL.md and metadata, and says where without saying what', () => {
  const key = syntheticKey();
  const value = {
    title: 'Deploy helper', kind: 'skill' as const, description: `Uses ${key.body}`, tags: ['ops', key.body.slice(0, 40)], collection: '', source: '', licence: 'MIT',
    content: skill('deploy-helper', `Keep this:\n\n${key.armour}\nThen deploy.`),
    files: { 'Kiln Cloud recovery key EXAMPLE.txt': b64(key.text), 'notes.md': b64('# Notes\n'), 'blob.bin': b64(Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(key.text, 'utf16le')])) },
  };
  const found = privateMaterial(value.content, value.files, value);
  assert.deepEqual(found.map(f => f.path), ['SKILL.md', 'metadata:description', 'metadata:tags', 'Kiln Cloud recovery key EXAMPLE.txt', 'blob.bin']);
  const findings = scanFindings(value.content, value.files, value).filter(f => f.label === 'Kiln Cloud recovery key');
  assert.deepEqual(findings.map(f => f.path).sort(), found.map(f => f.path).sort(), 'reviewers see every place, binary files included');
  const { value: clean, changes } = scrubForPortable(value);
  assert.deepEqual(Object.keys(clean.files), ['notes.md']);
  assert.deepEqual(changes.filter(c => c.kind === 'secret').map(c => c.path), ['SKILL.md', 'metadata:description', 'metadata:tags']);
  assert.deepEqual(privateMaterial(clean.content, clean.files, clean), [], 'the cleaned form holds no key');
  assert.match(clean.content, /^---\nname: deploy-helper\n/, 'the rest of SKILL.md is kept');
  assert.match(clean.content, /Keep this:\n\n\[Kiln Cloud recovery key removed\]\nThen deploy\./);
  assert.deepEqual(clean.tags, ['ops']);
  holdsNoKey({ changes, findings, found }, key, 'what the person is shown');
  assert.equal(withoutPrivateMaterial('nothing here'), 'nothing here');
});

test('manual sync: freezing is blocked, a cleaned draft takes the key out, and bundles carrying one are never sealed or accepted', () => {
  const key = syntheticKey(), a = machine('sync');
  try {
    const item = a.wb.create({ title: 'Deploy helper', kind: 'skill', content: skill('deploy-helper'), files: { 'Kiln Cloud recovery key EXAMPLE.txt': b64(key.text), 'notes.md': b64('# Notes\n') } });
    approve(a, item.id);
    const preview: FreezePreview = a.call('cloudLocal.previewFreeze', { itemId: item.id, revision: item.revision });
    assert.equal(preview.ready, false);
    assert.deepEqual(preview.blocked.map(b => b.code), ['SCRUB_CHANGES_IDENTITY', 'PRIVATE_MATERIAL']);
    assert.match(preview.blocked[1].message, /Kiln Cloud recovery key \(Kiln Cloud recovery key EXAMPLE\.txt\)/);
    assert.match(preview.blocked[1].message, /make a new recovery key/);
    assert.throws(() => a.call('cloudLocal.freeze', { itemId: item.id, revision: item.revision, expect: preview.digest, acknowledgeFindings: true, confirm: true }), code('SCRUB_CHANGES_IDENTITY'));
    holdsNoKey(preview.blocked, key, 'the blocks');

    const cleaned = a.call('cloudLocal.saveCleanedDraft', { itemId: item.id, revision: item.revision, expect: preview.digest, confirm: true });
    const revision = a.wb.getRevision(item.id, cleaned.revision);
    assert.deepEqual(Object.keys(revision.files), ['notes.md']);
    assert.match(revision.summary, /removed Kiln Cloud recovery key EXAMPLE\.txt/);
    approve(a, item.id);
    const again: FreezePreview = a.call('cloudLocal.previewFreeze', { itemId: item.id, revision: cleaned.revision });
    assert.equal(again.ready, true, JSON.stringify(again.blocked));

    // In SKILL.md: the cleaned draft keeps the skill and cuts the key out.
    const inText = a.wb.create({ title: 'Recovery notes', kind: 'skill', content: skill('recovery-notes', `My key:\n${key.text}`), files: {} });
    approve(a, inText.id);
    const textPreview: FreezePreview = a.call('cloudLocal.previewFreeze', { itemId: inText.id, revision: inText.revision });
    assert.ok(textPreview.blocked.some(b => b.code === 'PRIVATE_MATERIAL'));
    const textCleaned = a.call('cloudLocal.saveCleanedDraft', { itemId: inText.id, revision: inText.revision, expect: textPreview.digest, confirm: true });
    const textRevision = a.wb.getRevision(inText.id, textCleaned.revision);
    assert.deepEqual(privateMaterial(textRevision.content, textRevision.files, textRevision), []);
    assert.match(textRevision.summary, /removed a Kiln Cloud recovery key from SKILL\.md/);
    holdsNoKey(textRevision.summary, key, 'the draft summary');

    // A bundle made some other way (another client, a forged release) is refused before sealing and on receipt.
    const authoring = { title: 'Deploy helper', description: '', tags: [], collection: '', source: '', licence: 'MIT', content: skill('deploy-helper'), files: { 'notes.txt': b64(key.text) } };
    const bundle: PortableBundle = { format: BUNDLE_FORMAT, version: BUNDLE_VERSION, library: 'a'.repeat(32), item: item.id, kind: 'skill', name: 'deploy-helper', hashVersion: 2, revision: revisionHash({ ...authoring, kind: 'skill' } as never, 2), rendered: renderedDigest(authoring.content, authoring.files), authoring } as PortableBundle;
    assert.throws(() => validateBundle(bundle), code('BUNDLE_NOT_PORTABLE'));
    assert.throws(() => encodeBundle(bundle), code('BUNDLE_NOT_PORTABLE'));
    assert.throws(() => a.call('cloudLocal.stage', { bundle, releaseId: null }), code('BUNDLE_NOT_PORTABLE'));
    try { validateBundle(bundle); } catch (error) { holdsNoKey((error as Error).message, key, 'the refusal'); }
  } finally { a.close(); }
});

test('sharing: the preview is blocked and cleanable, and a received skill holding a key is never saved; nothing is logged', async () => {
  const key = syntheticKey(), a = machine('share-send'), b = machine('share-receive'), logs: string[] = [];
  try {
    const deps = (m: ReturnType<typeof machine>, chooseFile?: () => Promise<string | null>) => new Sharing({
      rpc: async (method, args) => m.router.call(method, args), config: () => null, owner: () => null,
      guest: () => { throw new Error('no network in this test'); }, library: () => m.wb.canonical,
      clipboard: { writeText: () => {}, readText: () => '' }, chooseFile, notesFile: path.join(m.root, 'private', 'cloud', 'share-notes.json'),
      log: (event, fields) => logs.push(JSON.stringify({ event, ...fields })),
    });
    const A = deps(a);
    const item = a.wb.create({ title: 'Deploy helper', kind: 'skill', content: skill('deploy-helper'), description: `See ${key.body}`, files: { 'notes.md': b64('# Notes\n') } });
    approve(a, item.id);
    const preview = await A.call('share.preview', { itemId: item.id, revision: item.revision }) as { ready: boolean; blocked: { code: string; message: string }[]; token: string; findings: unknown[] };
    assert.equal(preview.ready, false);
    assert.ok(preview.blocked.some(x => x.code === 'PRIVATE_MATERIAL'));
    holdsNoKey(preview.blocked, key, 'the share preview');
    await A.call('share.cleanDraft', { token: preview.token, confirm: true });
    const cleaned = a.wb.getRevision(item.id, a.wb.getItem(item.id).revision);
    assert.equal(privateTextLabel(cleaned.description), null, 'the cleaned draft’s description holds no key');

    // A .kilnskill someone sent, with a key in a file named like notes: shown with the reason, never saved.
    const file = path.join(b.root, 'received.kilnskill');
    const received: SharedSkill = { title: 'Notes', description: 'Shared notes.', tags: [], licence: 'MIT', source: '', content: skill('shared-notes'), files: [{ path: 'notes.txt', bytes: Buffer.from(key.text) }], sharedAt: 1_700_000_000_000 };
    fs.writeFileSync(file, encodeSharedSkill(received));
    const B = deps(b, async () => file);
    const shown = await B.call('share.importFile', {}) as { handle: string; problems: string[] };
    assert.match(shown.problems[0], /Kiln Cloud recovery key \(notes\.txt\)/);
    holdsNoKey(shown, key, 'the received skill as the window shows it');
    await assert.rejects(B.call('share.save', { handle: shown.handle, confirm: true }), code('UNSAFE_FILES'));
    assert.equal(b.wb.listItems().length, 0, 'nothing was saved');
    holdsNoKey(logs, key, 'the logs');
  } finally { a.close(); b.close(); }
});
