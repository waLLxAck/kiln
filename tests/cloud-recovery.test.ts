/**
 * Kiln Cloud recovery and key continuity (docs/KILN_CLOUD_RECOVERY.md): the desktop's real CloudService (with
 * packages/cloud/lifecycle.ts) on several simulated machines, against the real Convex functions on convex-test, with the native
 * recovery dialogs (apps/desktop/recovery-dialogs.ts) writing and reading real files in a temporary folder.
 *
 * Covered: making and saving a recovery key; recovering after every machine was removed; never resetting a library by itself;
 * starting a new one only on purpose; key continuity for releases across more than five renewals, restarts and the publisher's
 * removal; a relay that substitutes the recovery key, forges the sealed key or alters history; lost answers, failed writes,
 * restarts and races during recovery; account isolation and single-use permissions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { convexTest } from 'convex-test';
import schema from '../convex/schema';
import { asToken, backend as configure, call, challenge, clerkToken, enroll, newDevice, person, revoke, session, type Backend, type TestDevice } from './cloud-fixture';
import { TestCloud, type TestTransport } from './cloud-transport';
import { CONFIG, add, admit, approveJoin, connected, deskLocal, laptopLocal, machine, status, until, type Machine } from './cloud-machines';
import { chooseRecoveryFile, confirmFreshStart, saveRecoveryFile } from '../apps/desktop/recovery-dialogs';
import { CloudError } from '../packages/cloud/service';
import { Vault, deploymentKey, type DeviceRecord } from '../packages/cloud/vault';
import { newLibraryKey, signEnvelope, signStatement, wrapLibraryKey } from '../packages/cloud/crypto';
import {
  newRecoverySecret, openHistory, parseRecoveryFile, publicOf, recoveryFileText, recoveryKeys, recoveryPinOf, sealHistory, sealToRecovery, signRecovery, openFromRecovery,
  type HistoryPayload, type RecoveryFile,
} from '../packages/cloud/recovery';
import { nextSigners, readContinuity, recoveredSigners, releaseTrust } from '../packages/cloud/continuity';
import { DEVICE_AUDIENCE, canonical, envelopeDigest, fromBase64Url, sha256Hex, utf8 } from '../packages/protocol/cloud';
import { RECOVERY_LIMITS, historyDigest, keyCommitment, recoveryFingerprint, verifyRecoveryStatement } from '../packages/protocol/recovery';
import { releaseItemKey, releaseLibraryId } from '../packages/protocol/releases';
import { NO_PRIOR, ReleaseClient, signerAccepted, type ReleaseHttp, type ReleaseRevision } from '../packages/cloud/releases';
import type { CloudState } from '../packages/cloud/view';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Every module in convex/, so releases (another part of Kiln Cloud) are there for the continuity test. */
function modules() {
  const root = path.join(here, '..', 'convex'), out: Record<string, () => Promise<unknown>> = {};
  for (const entry of fs.readdirSync(root, { recursive: true }) as string[]) {
    const file = entry.split(path.sep).join('/');
    const generated = file === '_generated/api.js' || file === '_generated/server.js';
    if (!generated && (file.startsWith('_generated/') || !file.endsWith('.ts') || file.endsWith('.d.ts'))) continue;
    out[`../convex/${file}`] = () => import(pathToFileURL(path.join(root, file)).href);
  }
  return out;
}
type World = { t: Backend; cloud: TestCloud };
const world = (): World => { configure(); const t = convexTest(schema, modules()); return { t, cloud: new TestCloud(t) }; };
const tmp = () => fs.mkdtempSync(path.join(process.env.KILN_TEST_TMP ?? os.tmpdir(), 'kiln-recovery-'));

const code = (error: unknown) => error instanceof CloudError ? error.code : (error as { data?: { code?: string } }).data?.code ?? (error instanceof Error ? error.message : String(error));
async function rejects(promise: Promise<unknown>, expected: string, message?: RegExp) {
  try { await promise; } catch (error) {
    assert.equal(code(error), expected, String((error as Error)?.message));
    if (message) assert.match((error as Error).message ?? (error as { data?: { message?: string } }).data?.message ?? '', message);
    return;
  }
  assert.fail(`expected ${expected}`);
}

// ---------------------------------------------------------------------------------------------------------------------------
// Machines, files and the account site

const recordOf = (m: Machine): DeviceRecord => { const loaded = new Vault(m.folder, m.box, CONFIG).load(); assert.equal(loaded.kind, 'ok'); return (loaded as { record: DeviceRecord }).record; };
const deviceOf = (m: Machine): TestDevice => { const r = recordOf(m); return { secrets: r.secrets, id: r.deviceId, accountId: r.accountId }; };
const lockOf = (m: Machine) => { const s = m.service.state(); return s.status === 'pending' ? (s as Extract<CloudState, { status: 'pending' }>).library : undefined; };
const recoveryOf = (m: Machine) => { const s = m.service.state(); return s.status === 'connected' ? (s as Extract<CloudState, { status: 'connected' }>).recoveryKey : undefined; };
const generationOf = (m: Machine) => m.service.libraryAccess()?.keyGeneration() ?? 0;
const ready = (m: Machine) => status(m) === 'connected' && connected(m).ready;

type Dialogs = Parameters<typeof saveRecoveryFile>[0];
const dialogs = (paths: { save?: string; open?: string; answer?: { response: number; checkboxChecked: boolean } }): Dialogs => ({
  showSaveDialog: (async () => ({ canceled: !paths.save, filePath: paths.save })) as never,
  showOpenDialog: (async () => ({ canceled: !paths.open, filePaths: paths.open ? [paths.open] : [] })) as never,
  showMessageBox: (async () => paths.answer ?? { response: 0, checkboxChecked: false }) as never,
});
/** Each recovery key this machine makes is saved, through the real native-side code, to a new file in `dir`. */
function savesTo(m: Machine, dir: string) {
  const files: string[] = [];
  m.io.saveRecoveryFile = async file => {
    const target = path.join(dir, `${files.length + 1} ${file.suggestedName}`);
    files.push(target);
    return saveRecoveryFile(dialogs({ save: target }), {} as never, file);
  };
  return files;
}
const picks = (m: Machine, file: string) => { m.io.chooseRecoveryFile = () => chooseRecoveryFile(dialogs({ open: file }), {} as never); };
/** The account site: the person allows a waiting machine, after verifying a factor just now. */
const allow = (t: Backend, subject: string, deviceId: string, purpose: 'recover' | 'reset', options: Parameters<typeof clerkToken>[1] = {}) =>
  call.action(person(t, subject), 'recovery:authorize', { deviceId, purpose, sessionToken: clerkToken(subject, options) });

async function founder(w: World, subject = 'alice', local = deskLocal()) {
  const m = machine(w.cloud, local);
  await add(w.cloud, w.t, m, 'Desk', subject);
  await until(w.cloud, () => ready(m), 'the founder to hold the library key');
  return m;
}
async function withRecoveryKey(w: World, m: Machine, dir: string) {
  const files = savesTo(m, dir);
  await m.service.makeRecoveryKey();
  await until(w.cloud, () => recoveryOf(m)?.state === 'ready', 'the recovery key to be registered', 4000, () => JSON.stringify(recoveryOf(m)));
  const parsed = parseRecoveryFile(fs.readFileSync(files.at(-1)!, 'utf8'));
  assert.ok(parsed.ok);
  return { file: files.at(-1)!, contents: (parsed as { file: RecoveryFile }).file };
}
/** The server asks for a renewal (as after a removal); `m` renews the key for the machines it accepts. */
async function renew(w: World, m: Machine) {
  const before = generationOf(m), accountId = recordOf(m).accountId;
  await w.t.run(async ctx => { await ctx.db.patch(accountId as never, { rotationNeeded: true } as never); });
  await until(w.cloud, () => generationOf(m) === before + 1 && Boolean(m.service.libraryAccess()?.keys(before + 1)?.encrypt), `the key to be renewed past ${before}`);
}
async function removeAll(w: World, subject: string, machines: Machine[]) {
  for (const m of machines) await revoke(w.t, subject, recordOf(m).deviceId);
  await until(w.cloud, () => machines.every(m => status(m) === 'signedOut'), 'every machine to learn it was removed');
}
async function lockedMachine(w: World, subject = 'alice', local = laptopLocal()) {
  const m = machine(w.cloud, local);
  await add(w.cloud, w.t, m, 'New machine', subject);
  await until(w.cloud, () => lockOf(m)?.locked === true, 'the new machine to see the locked library', 4000, () => JSON.stringify(m.service.state()).slice(0, 300));
  return m;
}
async function dump(t: Backend) {
  return t.run(async ctx => {
    const out: Record<string, unknown[]> = {};
    for (const name of Object.keys((schema as unknown as { tables: Record<string, unknown> }).tables)) out[name] = await (ctx.db.query as (table: string) => { collect(): Promise<unknown[]> })(name).collect();
    return out;
  });
}
const rows = async (t: Backend, table: string) => (await dump(t))[table] as any[];

// ---------------------------------------------------------------------------------------------------------------------------
// Releases, through the release client as other main-process code would use `libraryAccess`

async function tokenFor(t: Backend, device: TestDevice) {
  const { challengeId, nonce } = await challenge(t, device);
  const signature = signStatement(device.secrets.signing, 'session.open', { challengeId, nonce, deviceId: device.id!, audience: DEVICE_AUDIENCE });
  return (await call.action<{ token: string }>(t, 'sessions:open', { challengeId, signature })).token;
}
async function releasesOf(w: World, m: Machine) {
  const device = deviceOf(m), token = await tokenFor(w.t, device), access = m.service.libraryAccess();
  assert.ok(access, 'a connected machine offers library access');
  const transport = w.cloud.factory('https://releases.convex.cloud') as TestTransport;
  transport.setAuth(async () => token, () => {});
  await transport.authenticate(false);
  const http: ReleaseHttp = async request => (await asToken(w.t, token)).fetch(`${request.path}?${new URLSearchParams(request.query)}`, { method: request.method, ...(request.body ? { body: request.body as unknown as BodyInit } : {}) });
  return new ReleaseClient({ transport, http, retryMs: 1, device: access!.device, keys: access!.keys, keyGeneration: access!.keyGeneration, trust: access!.trust });
}
function seal(bundle: Uint8Array, key: string, context: object) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', fromBase64Url(key), iv);
  cipher.setAAD(utf8(`stand-in bundle ${canonical(context as never)}`));
  return new Uint8Array(Buffer.concat([iv, cipher.update(bundle), cipher.final(), cipher.getAuthTag()]));
}
function open(ciphertext: Uint8Array, key: string, context: object) {
  const bytes = Buffer.from(ciphertext), decipher = createDecipheriv('aes-256-gcm', fromBase64Url(key), bytes.subarray(0, 12));
  decipher.setAAD(utf8(`stand-in bundle ${canonical(context as never)}`)); decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  return new Uint8Array(Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]));
}
const revisionFor = (library: string, item: string): ReleaseRevision => ({ schemaVersion: 1, library, item, revision: sha256Hex(`revision ${randomUUID()}`), hashVersion: 2, rendered: sha256Hex('rendered'), name: 'code-review', title: 'Review code' });
async function readRelease(client: ReleaseClient, library: string, bundle: Uint8Array) {
  const heads = await client.heads(library);
  assert.equal(heads.length, 1);
  assert.ok(heads[0].current, `the release verifies: ${JSON.stringify(heads[0].problems)}`);
  const downloaded = await client.download(heads[0].current!);
  assert.equal(Buffer.compare(Buffer.from(open(downloaded.ciphertext, downloaded.contentKey, downloaded.context)), Buffer.from(bundle)), 0, 'the identical bundle opens');
  return downloaded;
}

// ---------------------------------------------------------------------------------------------------------------------------

test('protocol: recovery keys derive the same keys everywhere, files refuse damage, history opens only with its key, signers never gain trust', async () => {
  const secret = newRecoverySecret(), a = await recoveryKeys(secret), b = await recoveryKeys(secret);
  assert.deepEqual(a, b, 'the same secret gives the same keys');
  assert.equal(a.recoveryId, recoveryFingerprint(a.signing.x, a.encryption.x));
  assert.notEqual((await recoveryKeys(newRecoverySecret())).recoveryId, a.recoveryId);
  assert.match(a.recoveryId, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/);
  // Seal and open with HPKE: bound to account, deployment, recovery key and generation.
  const key = newLibraryKey(), context = { accountId: 'acct', deployment: deploymentKey(CONFIG.convexUrl), recoveryId: a.recoveryId, keyGeneration: 3 };
  const sealed = await sealToRecovery(key, publicOf(a), context);
  assert.equal(await openFromRecovery(sealed, a, context), key);
  await assert.rejects(openFromRecovery(sealed, a, { ...context, keyGeneration: 4 }));
  await assert.rejects(openFromRecovery(sealed, a, { ...context, accountId: 'other' }));
  await assert.rejects(openFromRecovery(sealed, await recoveryKeys(newRecoverySecret()), context));
  // Signatures are strict and domain-separated.
  const payload = { accountId: 'acct', recoveryId: a.recoveryId, keyGeneration: 3, envelope: envelopeDigest(sealed), by: 'dev' };
  const signature = signRecovery(a.signing, 'recovery.envelope', payload);
  assert.equal(verifyRecoveryStatement(a.signing.x, 'recovery.envelope', payload, signature), true);
  assert.equal(verifyRecoveryStatement(a.signing.x, 'recovery.envelope', { ...payload, keyGeneration: 4 }, signature), false);
  assert.equal(verifyRecoveryStatement(a.signing.x, 'library.history', { accountId: 'acct', keyGeneration: 3, digest: payload.envelope, previous: null, by: 'dev' }, signature), false);

  // The file: text with a checksum; damage, edits and other formats are refused before anything is derived.
  const file: RecoveryFile = { kind: 'kiln-cloud-recovery-key', version: 1, server: CONFIG.convexUrl, accountId: 'acct', accountHint: 'a•••@example.com', recoveryId: a.recoveryId, secret, createdAt: 1_700_000_000_000 };
  const text = recoveryFileText(file);
  assert.deepEqual(parseRecoveryFile(text), { ok: true, file });
  assert.deepEqual(parseRecoveryFile(text.replace(/\n/g, '\r\n')), { ok: true, file }, 'Windows line endings');
  const body = text.split('\n').findIndex(l => l.startsWith('-----BEGIN')) + 1, lines = text.split('\n');
  const flipped = [...lines]; flipped[body] = flipped[body].replace(/^./, c => (c === 'A' ? 'B' : 'A'));
  assert.equal(parseRecoveryFile(flipped.join('\n')).ok, false);
  assert.equal(parseRecoveryFile('hello').ok, false);
  assert.equal(parseRecoveryFile(text + 'x'.repeat(20_000)).ok, false);

  // History: only the generation's key opens it, for the account, generation and writer it names.
  const signing = newDevice().secrets.signing;
  const history: HistoryPayload = { schemaVersion: 1, accountId: 'acct', keyGeneration: 3, by: 'dev', libraryFrom: 1, keys: [{ keyGeneration: 2, key: newLibraryKey() }, { keyGeneration: 1, key: newLibraryKey() }], signers: [{ deviceId: 'dev', signingKey: signing.x, encryptionKey: newDevice().secrets.encryption.x, until: null }], recovery: null };
  const record = sealHistory(history, key, signing, null);
  assert.deepEqual(openHistory({ keyGeneration: 3, ciphertext: record.ciphertext, by: 'dev' }, key, 'acct'), history);
  assert.equal(openHistory({ keyGeneration: 3, ciphertext: record.ciphertext, by: 'dev' }, newLibraryKey(), 'acct'), null);
  assert.equal(openHistory({ keyGeneration: 4, ciphertext: record.ciphertext, by: 'dev' }, key, 'acct'), null);
  assert.equal(openHistory({ keyGeneration: 3, ciphertext: record.ciphertext, by: 'other' }, key, 'acct'), null);
  assert.equal(openHistory({ keyGeneration: 3, ciphertext: record.ciphertext, by: 'dev' }, key, 'other'), null);
  const read = readContinuity([{ keyGeneration: 3, ciphertext: record.ciphertext, previous: null, by: 'dev', signature: record.signature }], g => (g === 3 ? key : null), 'acct', historyDigest);
  assert.equal(read?.keys.get(1), history.keys[1].key);
  assert.equal(readContinuity([{ keyGeneration: 3, ciphertext: record.ciphertext, previous: null, by: 'dev', signature: signRecovery(newDevice().secrets.signing, 'library.history', { accountId: 'acct', keyGeneration: 3, digest: record.digest, previous: null, by: 'dev' }) }], g => (g === 3 ? key : null), 'acct', historyDigest), null, 'signed by its writer');
  assert.equal(readContinuity([{ keyGeneration: 3, ciphertext: record.ciphertext, previous: null, by: 'dev', signature: record.signature }], g => (g === 3 ? key : g === 2 ? newLibraryKey() : null), 'acct', historyDigest), null, 'a record whose keys disagree with an envelope is refused');

  // Signers: removed ones keep only the generations they held; a removed device never becomes active again.
  const p = (n: number) => ({ deviceId: `d${n}`, signingKey: newDevice().secrets.signing.x, encryptionKey: newDevice().secrets.encryption.x });
  const [d1, d2, d3] = [p(1), p(2), p(3)];
  const second = nextSigners([{ ...d1, until: null }, { ...d2, until: null }], [d1, d3], [{ signingKey: d2.signingKey, keyGeneration: 4 }], 6);
  assert.deepEqual(second.find(s => s.signingKey === d2.signingKey)?.until, 4);
  assert.equal(second.find(s => s.signingKey === d3.signingKey)?.until, null);
  assert.equal(nextSigners(second, [d2], [], 7).find(s => s.signingKey === d2.signingKey)?.until, 4, 'still removed');
  const trust = releaseTrust({ accountId: 'acct', pins: [d1], removed: [{ signingKey: d2.signingKey, keyGeneration: 2 }] }, { generation: 6, digest: '', libraryFrom: 1, keys: new Map(), signers: second, recovery: null });
  assert.equal(signerAccepted(trust, d2.deviceId, d2.signingKey, 2), true);
  assert.equal(signerAccepted(trust, d2.deviceId, d2.signingKey, 3), false, 'what this machine saw removed wins when stricter');
  assert.equal(signerAccepted(trust, d3.deviceId, d3.signingKey, 6), true);
  assert.equal(signerAccepted(trust, d3.deviceId, d3.signingKey, 7), false, 'an unpinned active signer counts up to the record’s generation');
  // Admissions by devices already gone when the record was written add nobody.
  const gone = newDevice(), later = newDevice();
  const admission = signStatement(gone.secrets.signing, 'device.admit', { accountId: 'acct', deviceId: 'late', signingKey: later.secrets.signing.x, encryptionKey: later.secrets.encryption.x, keyGeneration: 6, envelope: 'e'.repeat(64), by: 'gone' });
  const top = { generation: 6, digest: '', libraryFrom: 1, keys: new Map(), recovery: null, signers: [{ deviceId: 'gone', signingKey: gone.secrets.signing.x, encryptionKey: gone.secrets.encryption.x, until: 2 }] };
  const listed = [{ id: 'late', signingKey: later.secrets.signing.x, encryptionKey: later.secrets.encryption.x, trustedBy: 'gone', admission: { signature: admission, keyGeneration: 6, envelope: 'e'.repeat(64) } }];
  assert.equal(recoveredSigners(top, 'acct', listed).some(s => s.signingKey === later.secrets.signing.x), false);
  assert.equal(recoveredSigners({ ...top, signers: [{ ...top.signers[0], until: null }] }, 'acct', listed).find(s => s.signingKey === later.secrets.signing.x)?.until, 6, 'an admission by a device still active then counts');
});

test('a recovery key saved on one machine recovers the library on a new one after every machine was removed; nothing resets on its own', async () => {
  const w = world(), dir = tmp();
  const desk = await founder(w), laptop = machine(w.cloud, laptopLocal());
  await add(w.cloud, w.t, laptop, 'Laptop', 'alice');
  await admit(w.cloud, desk, laptop);
  await until(w.cloud, () => recoveryOf(desk)?.state === 'none', 'the desk to say there is no recovery key');

  // Cancelling the save dialog registers nothing.
  desk.io.saveRecoveryFile = async () => ({ saved: false });
  await desk.service.makeRecoveryKey();
  assert.equal((await rows(w.t, 'recoveryKeys')).length, 0);
  // A file that can't be written registers nothing either, and says nothing of where.
  desk.io.saveRecoveryFile = file => saveRecoveryFile(dialogs({ save: path.join(dir, 'missing-folder', 'key.txt') }), {} as never, file);
  await rejects(desk.service.makeRecoveryKey(), 'RECOVERY_SAVE_FAILED', /^Kiln couldn’t save/);
  assert.equal((await rows(w.t, 'recoveryKeys')).length, 0);

  const { file, contents } = await withRecoveryKey(w, desk, dir);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'owner-only');
  assert.equal(contents.accountId, recordOf(desk).accountId);
  assert.equal(contents.server, CONFIG.convexUrl);
  await until(w.cloud, () => recoveryOf(laptop)?.state === 'ready', 'the laptop to verify the recovery key through the desk', 4000, () => JSON.stringify(recoveryOf(laptop)));
  assert.equal(recordOf(laptop).recovery?.recoveryId, contents.recoveryId, 'the laptop pinned it');
  // Neither the secret nor the file's path reaches the renderer's state, and the server holds only public keys and ciphertext.
  for (const m of [desk, laptop]) { const state = JSON.stringify(m.service.state()); assert.equal(state.includes(contents.secret), false); assert.equal(state.includes(dir), false); }
  assert.equal(JSON.stringify(await dump(w.t)).includes(contents.secret), false);
  assert.equal(fs.readdirSync(desk.folder).some(f => fs.readFileSync(path.join(desk.folder, f)).includes(contents.secret)), false, 'Kiln keeps no copy of the secret');

  // The laptop is removed, the desk renews the key (sealed to the recovery key too), then the desk is removed: locked.
  const deskDevice = deviceOf(desk), k1 = desk.service.libraryAccess()!.keys(1)!.key;
  await revoke(w.t, 'alice', recordOf(laptop).deviceId);
  await until(w.cloud, () => generationOf(desk) === 2, 'the desk to renew the key');
  await until(w.cloud, async () => (await rows(w.t, 'recoveryKeys'))[0]?.envelope.keyGeneration === 2, 'the renewed key to be sealed to the recovery key');
  await removeAll(w, 'alice', [desk]);
  assert.equal((await call.query(person(w.t, 'alice'), 'account:overview')).account.locked, true);

  // A new machine waits: it is not a founder, establishes nothing and reads nothing encrypted.
  const fresh = await lockedMachine(w);
  assert.deepEqual({ ...lockOf(fresh), recoveryCreatedAt: 0 }, { locked: true, recoverable: true, recoveryId: contents.recoveryId, recoveryCreatedAt: 0, allowed: null, working: false });
  const as = await session(w.t, deviceOf(fresh));
  await rejects(call.query(as, 'recovery:history', { atMost: 2 }), 'DEVICE_NOT_TRUSTED');
  await rejects(call.query(as, 'devices:fleet'), 'DEVICE_NOT_TRUSTED');
  const seen = await call.query(as, 'recovery:status');
  assert.equal(seen.recovery.detail, null, 'no keys or signatures for a waiting machine');
  assert.equal(seen.grant, null);
  await rejects(call.query(as, 'recovery:open', { grant: 'x', proof: 'y' }), 'EXPIRED');
  assert.equal(fresh.transport()!.calls.some(c => ['devices:establish', 'recovery:reset', 'recovery:finish'].includes(c.name)), false, 'nothing was started or reset by itself');
  picks(fresh, file);
  await rejects(fresh.service.recover(), 'NOT_ALLOWED');

  // The person allows it on the account site; the desktop only opens the page.
  await fresh.service.allowRecovery({ purpose: 'recover' });
  const opened = new URL(fresh.urls.at(-1)!);
  assert.equal(opened.searchParams.get('allow'), 'recover');
  assert.equal(opened.searchParams.get('device'), recordOf(fresh).deviceId);
  await allow(w.t, 'alice', recordOf(fresh).deviceId, 'recover');
  await until(w.cloud, () => lockOf(fresh)?.allowed === 'recover', 'the permission to arrive');
  assert.equal(JSON.stringify(await call.query(person(w.t, 'alice'), 'account:overview')).includes(seen.grant?.nonce ?? '§'), false);

  // Wrong files are refused before anything changes: damaged, inconsistent, another account, another service.
  const write = (name: string, text: string) => { const target = path.join(dir, name); fs.writeFileSync(target, text); return target; };
  const original = fs.readFileSync(file, 'utf8');
  const wrong: [string, RegExp][] = [
    [write('damaged.txt', original.replace(/Check: ([a-f0-9])/, (_, c: string) => `Check: ${c === 'a' ? 'b' : 'a'}`)), /damaged or was edited/],
    [write('inconsistent.txt', recoveryFileText({ ...contents, secret: newRecoverySecret() })), /file is damaged/],
    [write('other-account.txt', recoveryFileText({ ...contents, accountId: 'someone-else' })), /another Kiln Cloud account/],
    [write('other-service.txt', recoveryFileText({ ...contents, server: 'https://elsewhere.convex.cloud' })), /another Kiln Cloud service/],
  ];
  for (const [target, message] of wrong) { picks(fresh, target); await rejects(fresh.service.recover(), 'RECOVERY_FILE', message); }
  // A well-formed recovery key that simply isn't the account's current one.
  const stranger = newRecoverySecret(), strangerId = (await recoveryKeys(stranger)).recoveryId;
  picks(fresh, write('stranger.txt', recoveryFileText({ ...contents, secret: stranger, recoveryId: strangerId })));
  await rejects(fresh.service.recover(), 'RECOVERY_FILE', /older recovery key/);
  assert.equal(status(fresh), 'pending'); assert.equal(lockOf(fresh)?.allowed, 'recover', 'the permission is still unused');

  // The right file: this machine becomes the only key holder of a new generation, and reads the old ones.
  picks(fresh, file);
  await fresh.service.recover();
  await until(w.cloud, () => ready(fresh), 'the recovered machine to hold the new key', 4000, () => JSON.stringify(fresh.service.state()).slice(0, 400));
  const access = fresh.service.libraryAccess()!;
  assert.equal(access.keyGeneration(), 3);
  assert.equal(access.keys(3)?.encrypt, true);
  assert.deepEqual(access.keys(1), { key: k1, encrypt: false }, 'the first key is back, for reading only');
  assert.equal(access.keys(2)?.encrypt, false);
  assert.equal(recoveryOf(fresh)?.state, 'ready', 'the new key is sealed to the same recovery key');
  assert.equal((await rows(w.t, 'recoveryKeys'))[0].envelope.keyGeneration, 3);
  assert.deepEqual((await rows(w.t, 'keyEnvelopes')).filter(e => e.keyGeneration === 3).map(e => e.deviceId), [recordOf(fresh).deviceId], 'no removed machine gets the new key');
  const trust = access.trust();
  assert.ok(trust.removed.some(r => r.signingKey === deskDevice.secrets.signing.x && r.keyGeneration === 2), 'the desk counts only for what it signed while it held the key');
  assert.equal(signerAccepted(trust, deskDevice.id!, deskDevice.secrets.signing.x, 3), false);
  assert.equal(JSON.stringify(fresh.service.state()).includes(contents.secret), false);

  // The permission is spent, and a removed machine can't come back with its old keys.
  const grants = await rows(w.t, 'recoveryGrants');
  assert.equal(grants.length, 1); assert.ok(grants[0].usedAt);
  await rejects(challenge(w.t, deskDevice), 'DEVICE_REVOKED');
  await fresh.service.close();
});

test('releases stay readable on a machine added later, through more than five renewals, restarts, the publisher’s removal and a recovery', async () => {
  const w = world(), dir = tmp();
  let desk = await founder(w);
  const laptop = machine(w.cloud, laptopLocal());
  await add(w.cloud, w.t, laptop, 'Laptop', 'alice');
  await admit(w.cloud, desk, laptop);
  // The laptop publishes a release under generation 1.
  const accountId = recordOf(desk).accountId, libraryRef = randomBytes(16).toString('hex'), library = releaseLibraryId(accountId, libraryRef), item = randomUUID();
  const publisher = await releasesOf(w, laptop), itemKey = releaseItemKey(accountId, libraryRef, item);
  const prepared = publisher.prepare({ library, itemKey }), bundle = utf8(`{"skill":"code-review","note":"${randomUUID()}"}`);
  await publisher.publish(prepared, { ciphertext: seal(bundle, prepared.contentKey, prepared.context), revision: revisionFor(libraryRef, item), prior: NO_PRIOR });
  assert.equal(prepared.keyGeneration, 1);
  const laptopDevice = deviceOf(laptop);
  await withRecoveryKey(w, desk, dir);
  const { file } = { file: fs.readdirSync(dir).map(f => path.join(dir, f))[0] };

  // The publisher is removed; then six more renewals: generation 8, beyond the five kept envelopes and wrapped keys.
  await revoke(w.t, 'alice', laptopDevice.id!);
  await until(w.cloud, () => generationOf(desk) === 2 && status(laptop) === 'signedOut', 'the desk to renew after the removal');
  for (let i = 0; i < 6; i++) await renew(w, desk);
  assert.equal(generationOf(desk), 8);
  assert.ok((await rows(w.t, 'keyEnvelopes')).every(e => e.keyGeneration > 3), 'old envelopes are gone');
  // Nothing new is ever encrypted under an old key.
  assert.equal(desk.service.libraryAccess()!.keys(7)?.encrypt, false);
  assert.equal(desk.service.libraryAccess()!.keys(1)?.encrypt, false);
  await rejects(publisherAgain(), 'DEVICE_REVOKED');
  async function publisherAgain() { return challenge(w.t, laptopDevice); }

  // A restart: the desk reads its older keys again from key history (never from disk).
  desk = desk.restart();
  desk.service.start();
  await until(w.cloud, () => ready(desk) && Boolean(desk.service.libraryAccess()?.keys(1)), 'the restarted desk to read key history', 4000, () => JSON.stringify(desk.service.state()).slice(0, 300));
  assert.equal(fs.readdirSync(desk.folder).filter(f => f.startsWith('device-')).length, 1);
  await readRelease(await releasesOf(w, desk), library, bundle);

  // A machine added now, admitted at generation 8, reads the release from generation 1 signed by the removed laptop.
  const tablet = machine(w.cloud, laptopLocal());
  await add(w.cloud, w.t, tablet, 'Tablet', 'alice');
  await admit(w.cloud, desk, tablet);
  await until(w.cloud, () => Boolean(tablet.service.libraryAccess()?.keys(1)), 'the new machine to read key history');
  const reader = await releasesOf(w, tablet);
  await readRelease(reader, library, bundle);
  const tabletTrust = tablet.service.libraryAccess()!.trust();
  assert.equal(signerAccepted(tabletTrust, laptopDevice.id!, laptopDevice.secrets.signing.x, 1), true, 'what the laptop signed while it held the key');
  assert.equal(signerAccepted(tabletTrust, laptopDevice.id!, laptopDevice.secrets.signing.x, 2), false, 'nothing it could sign after its removal');
  assert.equal(tablet.service.libraryAccess()!.provenance().generation, 8);

  // Every machine removed, the library recovered on a new one: the release still opens there.
  await removeAll(w, 'alice', [desk, tablet]);
  const fresh = await lockedMachine(w);
  await allow(w.t, 'alice', recordOf(fresh).deviceId, 'recover');
  await until(w.cloud, () => lockOf(fresh)?.allowed === 'recover', 'the permission');
  picks(fresh, file);
  await fresh.service.recover();
  await until(w.cloud, () => ready(fresh) && Boolean(fresh.service.libraryAccess()?.keys(1)), 'the recovered machine');
  assert.equal(generationOf(fresh), 9);
  await readRelease(await releasesOf(w, fresh), library, bundle);
  // And after its own restart.
  const again = fresh.restart(); again.service.start();
  await until(w.cloud, () => ready(again) && Boolean(again.service.libraryAccess()?.keys(1)), 'the recovered machine after a restart');
  await readRelease(await releasesOf(w, again), library, bundle);
  await again.service.close();
});

test('a relay can’t redirect the recovery key, forge the sealed library key or alter key history', async () => {
  const w = world(), dir = tmp();
  const desk = await founder(w), laptop = machine(w.cloud, laptopLocal());
  await add(w.cloud, w.t, laptop, 'Laptop', 'alice');
  await admit(w.cloud, desk, laptop);
  const { file, contents } = await withRecoveryKey(w, desk, dir);
  await until(w.cloud, () => recoveryOf(laptop)?.state === 'ready', 'the laptop to pin it');
  const accountId = recordOf(desk).accountId, deployment = deploymentKey(CONFIG.convexUrl);

  // 1. The relay lists its own recovery key instead (root signed by itself, the desk named as maker). Nobody seals to it.
  const genuine = (await rows(w.t, 'recoveryKeys'))[0];
  const evil = await recoveryKeys(newRecoverySecret());
  const evilRoot = signRecovery(evil.signing, 'recovery.root', { accountId, deployment, recoveryId: evil.recoveryId, signingKey: evil.signing.x, encryptionKey: evil.encryption.x, keyGeneration: 1, keyCommit: genuine.keyCommit, by: genuine.by, bySigningKey: genuine.bySigningKey });
  await w.t.run(async ctx => { await ctx.db.patch(genuine._id, { recoveryId: evil.recoveryId, signingKey: evil.signing.x, encryptionKey: evil.encryption.x, rootSignature: evilRoot }); });
  await until(w.cloud, () => recoveryOf(desk)?.state === 'unverified' && recoveryOf(laptop)?.state === 'unverified', 'both machines to refuse the substituted key');
  await renew(w, desk);
  await until(w.cloud, () => generationOf(laptop) === 2, 'the laptop to get the renewed key');
  await w.cloud.settle();
  const after = (await rows(w.t, 'recoveryKeys'))[0];
  assert.equal(after.envelope.keyGeneration, 1, 'the renewed key was sealed to nothing the relay offered');
  assert.equal(recordOf(desk).recovery?.recoveryId, contents.recoveryId, 'the desk keeps the recovery key it verified');
  // The relay puts the real one back: the desk seals the current key to it again.
  await w.t.run(async ctx => { await ctx.db.replace(genuine._id, (({ _id, _creationTime, ...rest }) => rest)(genuine)); });
  await until(w.cloud, async () => (await rows(w.t, 'recoveryKeys'))[0].envelope.keyGeneration === 2 && recoveryOf(desk)?.state === 'ready', 'the recovery copy to be brought up to date');
  await renew(w, desk);
  await until(w.cloud, async () => (await rows(w.t, 'recoveryKeys'))[0].envelope.keyGeneration === 3, 'the renewal to be sealed to it');

  // Every machine gone; a new one allowed to recover.
  await removeAll(w, 'alice', [desk, laptop]);
  const fresh = await lockedMachine(w);
  await allow(w.t, 'alice', recordOf(fresh).deviceId, 'recover');
  await until(w.cloud, () => lockOf(fresh)?.allowed === 'recover', 'the permission');
  picks(fresh, file);
  const real = (await rows(w.t, 'recoveryKeys'))[0], history = await rows(w.t, 'keyHistory');
  const top = history.find(h => h.keyGeneration === 3)!;

  // 2. A library key the relay made up, sealed to the (public) recovery key, with a key history it wrote under it.
  const fake = newLibraryKey(), keys = await recoveryKeys(contents.secret);
  const sealed = await sealToRecovery(fake, publicOf(keys), { accountId, deployment, recoveryId: keys.recoveryId, keyGeneration: 3 });
  const forger = newDevice().secrets.signing;
  const forged = sealHistory({ schemaVersion: 1, accountId, keyGeneration: 3, by: top.by, libraryFrom: 1, keys: [{ keyGeneration: 2, key: newLibraryKey() }, { keyGeneration: 1, key: newLibraryKey() }], signers: [{ deviceId: top.by, signingKey: forger.x, encryptionKey: newDevice().secrets.encryption.x, until: null }], recovery: null }, fake, forger, null);
  await w.t.run(async ctx => {
    await ctx.db.patch(real._id, { envelope: { ...real.envelope, enc: sealed.enc, ciphertext: sealed.ciphertext } });
    await ctx.db.patch(top._id, { ciphertext: forged.ciphertext, digest: forged.digest, signature: forged.signature });
  });
  await rejects(fresh.service.recover(), 'CLOUD_MISMATCH', /isn’t the one it was made for/);
  // 3. The real sealed key with a history record altered in transit: it no longer opens.
  const flipped = top.ciphertext.slice(0, 40) + (top.ciphertext[40] === 'A' ? 'B' : 'A') + top.ciphertext.slice(41);
  await w.t.run(async ctx => {
    await ctx.db.patch(real._id, { envelope: real.envelope });
    await ctx.db.patch(top._id, { ciphertext: flipped });
  });
  await rejects(fresh.service.recover(), 'CLOUD_MISMATCH');
  // 4. A sealed copy for another generation than it claims: HPKE's context doesn't match.
  await w.t.run(async ctx => { await ctx.db.patch(top._id, { ciphertext: top.ciphertext, digest: top.digest, signature: top.signature }); await ctx.db.patch(real._id, { envelope: { ...real.envelope, keyGeneration: 2 } }); });
  await rejects(fresh.service.recover(), 'CLOUD_MISMATCH');
  assert.equal(status(fresh), 'pending');
  assert.equal(lockOf(fresh)?.allowed, 'recover', 'failed attempts spend nothing');

  // Everything restored: the same permission and file recover the real library.
  await w.t.run(async ctx => { await ctx.db.patch(real._id, { envelope: real.envelope }); });
  await fresh.service.recover();
  await until(w.cloud, () => ready(fresh), 'the recovery');
  assert.equal(generationOf(fresh), 4);
  await fresh.service.close();
});

test('interrupted recovery: a failed write changes nothing, a lost answer finishes exactly once, a restart picks it up, a racing machine loses', async () => {
  const w = world(), dir = tmp();
  const desk = await founder(w);
  const { file } = await withRecoveryKey(w, desk, dir);
  await removeAll(w, 'alice', [desk]);
  const first = await lockedMachine(w), second = await lockedMachine(w, 'alice', deskLocal());
  for (const m of [first, second]) { await allow(w.t, 'alice', recordOf(m).deviceId, 'recover'); picks(m, file); }
  await until(w.cloud, () => lockOf(first)?.allowed === 'recover' && lockOf(second)?.allowed === 'recover', 'both permissions');

  // The write never reaches Kiln Cloud (three tries): nothing changes, the permission stays.
  w.cloud.gate = async name => { if (name === 'recovery:finish') throw new Error('fetch failed: network unreachable'); };
  await rejects(first.service.recover(), 'CLOUD_UNREACHABLE');
  w.cloud.gate = null;
  assert.equal(status(first), 'pending');
  assert.equal((await rows(w.t, 'accounts'))[0].keyGeneration, 1);
  assert.equal((await rows(w.t, 'keyHistory')).length, 1);

  // The second machine gets as far as sending its records, and waits there.
  let release!: () => void, held = 0;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  w.cloud.gate = async name => { if (name === 'recovery:finish' && held++ === 0) await waiting; };
  const racing = second.service.recover();
  await until(w.cloud, () => held === 1, 'the second machine to send its records');
  // The first machine's answer is lost after Kiln Cloud committed it: its retry is recognised, and it finishes once.
  let lost = 0;
  w.cloud.lose = name => name === 'recovery:finish' && lost++ === 0;
  await first.service.recover();
  w.cloud.lose = null;
  assert.equal(lost, 2, 'one lost answer, one retry');
  await until(w.cloud, () => ready(first), 'the first machine to hold the key');
  assert.equal((await rows(w.t, 'accounts'))[0].keyGeneration, 2);
  assert.deepEqual((await rows(w.t, 'keyHistory')).map(h => h.keyGeneration).sort(), [1, 2], 'one record for the new generation');
  // The second machine's records arrive after: refused, it stays waiting, for the person to approve: a recovered library asks.
  release();
  await rejects(racing, 'CONFLICT', /trusted machine is in this account/);
  w.cloud.gate = null;
  assert.equal(status(second), 'pending');
  await until(w.cloud, () => lockOf(second) === undefined, 'the second machine to see the library is no longer locked');
  assert.equal(connected(first).approval, true);
  await approveJoin(w.cloud, first, second);
  assert.ok(second.service.libraryAccess()?.keys(1), 'the second machine reads the old key through history');

  // All three answers lost: the person sees a network error, but Kiln Cloud did it, and the machine finds out by itself; a
  // restart then reads everything again.
  await removeAll(w, 'alice', [first, second]);
  const third = await lockedMachine(w);
  await allow(w.t, 'alice', recordOf(third).deviceId, 'recover');
  await until(w.cloud, () => lockOf(third)?.allowed === 'recover', 'the permission');
  picks(third, file);
  w.cloud.lose = name => name === 'recovery:finish';
  await rejects(third.service.recover(), 'CLOUD_UNREACHABLE');
  w.cloud.lose = null;
  await until(w.cloud, () => ready(third), 'the machine to find it holds the key');
  const restarted = third.restart(); restarted.service.start();
  await until(w.cloud, () => ready(restarted) && Boolean(restarted.service.libraryAccess()?.keys(1)), 'the restarted machine to read history');
  assert.equal(restarted.service.libraryAccess()!.keyGeneration(), 3);
  assert.equal(recoveryOf(restarted)?.state, 'ready', 'it pinned the recovery key from its own history record');
  await restarted.service.close();
});

test('a new library only when the person allows it and confirms the warning; the previous one’s recovery key stops working', async () => {
  const w = world(), dir = tmp();
  const desk = await founder(w);
  const { file } = await withRecoveryKey(w, desk, dir);
  // While a linked machine exists, nobody can allow a reset or a recovery: that machine lets new ones in instead. Here it asks first,
  // so the new one is still waiting when the last linked machine is removed.
  await desk.service.setApproval({ required: true });
  const early = machine(w.cloud, laptopLocal());
  await add(w.cloud, w.t, early, 'Early', 'alice');
  await rejects(allow(w.t, 'alice', recordOf(early).deviceId, 'reset'), 'CONFLICT');
  await removeAll(w, 'alice', [desk]);
  await until(w.cloud, () => lockOf(early)?.locked === true, 'the waiting machine to see the library locked');

  await rejects(early.service.startFresh(), 'NOT_ALLOWED');
  await allow(w.t, 'alice', recordOf(early).deviceId, 'reset');
  await until(w.cloud, () => lockOf(early)?.allowed === 'reset', 'the permission');
  // A recovery needs a permission for recovering: a reset permission doesn't do.
  picks(early, file);
  await rejects(early.service.recover(), 'NOT_ALLOWED');
  // Cancelled, or confirmed without ticking the box: nothing happens.
  early.io.confirmFreshStart = info => confirmFreshStart(dialogs({ answer: { response: 0, checkboxChecked: true } }), {} as never, info);
  await early.service.startFresh();
  early.io.confirmFreshStart = info => confirmFreshStart(dialogs({ answer: { response: 1, checkboxChecked: false } }), {} as never, info);
  await early.service.startFresh();
  assert.equal(status(early), 'pending');
  assert.equal((await rows(w.t, 'recoveryKeys')).length, 1);
  assert.equal((await rows(w.t, 'accounts'))[0].keyGeneration, 1);

  let asked: { recoverable: boolean; account: string } | null = null;
  early.io.confirmFreshStart = info => { asked = info; return confirmFreshStart(dialogs({ answer: { response: 1, checkboxChecked: true } }), {} as never, info); };
  await early.service.startFresh();
  assert.deepEqual(asked, { recoverable: true, account: recordOf(early).accountHint }, 'the warning says a recovery key exists');
  await until(w.cloud, () => ready(early), 'the new library');
  const account = (await rows(w.t, 'accounts'))[0];
  assert.equal(account.keyGeneration, 2); assert.equal(account.libraryFrom, 2);
  assert.equal((await rows(w.t, 'recoveryKeys')).length, 0, 'the previous recovery key is gone');
  assert.deepEqual((await rows(w.t, 'keyHistory')).map(h => h.keyGeneration), [2], 'history starts again');
  assert.deepEqual((await rows(w.t, 'keyEnvelopes')).map(e => e.keyGeneration), [2]);
  assert.equal(early.service.libraryAccess()!.keys(1), null, 'nothing of the previous library can be read');
  assert.equal(recoveryOf(early)?.state, 'none', 'Kiln suggests a new recovery key');

  // The previous file opens nothing: the next locked library has no recovery key.
  await removeAll(w, 'alice', [early]);
  const later = await lockedMachine(w);
  assert.equal(lockOf(later)?.recoverable, false);
  await rejects(allow(w.t, 'alice', recordOf(later).deviceId, 'recover'), 'NOT_FOUND');
  assert.equal(w.cloud.calls.filter(c => c.name === 'recovery:reset').length, 1, 'only the confirmed reset was ever sent');
  await later.service.close();
});

test('permissions are per account, per machine, single-use and short-lived, and proofs bind all of it', async () => {
  const w = world(), dir = tmp();
  const desk = await founder(w);
  const { contents } = await withRecoveryKey(w, desk, dir);
  await removeAll(w, 'alice', [desk]);
  const x = newDevice(), z = newDevice(), bob = newDevice();
  await enroll(w.t, x, 'alice'); await enroll(w.t, z, 'alice'); await enroll(w.t, bob, 'bob');
  // Another account's person can't allow anything here, and vice versa.
  await rejects(allow(w.t, 'bob', x.id!, 'recover'), 'NOT_FOUND');
  await rejects(allow(w.t, 'alice', bob.id!, 'recover'), 'NOT_FOUND');
  // Bob's account has no library yet: nothing to recover there.
  // Only after a factor verified in the last few minutes; one sign-in token allows once.
  await rejects(allow(w.t, 'alice', x.id!, 'recover', { fva: [30, -1] }), 'REVERIFICATION_REQUIRED');
  const token = clerkToken('alice');
  await call.action(person(w.t, 'alice'), 'recovery:authorize', { deviceId: x.id, purpose: 'recover', sessionToken: token });
  await rejects(call.action(person(w.t, 'alice'), 'recovery:authorize', { deviceId: x.id, purpose: 'recover', sessionToken: token }), 'EXPIRED');

  const keys = await recoveryKeys(contents.secret), deployment = deploymentKey(CONFIG.convexUrl), accountId = x.accountId!;
  const asX = await session(w.t, x), asZ = await session(w.t, z), asBob = await session(w.t, bob);
  const status = await call.query(asX, 'recovery:status');
  const grant = status.grant;
  assert.equal(grant.purpose, 'recover');
  assert.equal((await call.query(asZ, 'recovery:status')).grant, null, 'the permission is shown only to its machine');
  const bobStatus = await call.query(asBob, 'recovery:status');
  assert.equal(bobStatus.recovery, null); assert.equal(bobStatus.grant, null);
  const proofFor = (device: TestDevice, fields: Partial<{ grant: string; nonce: string; keyGeneration: number; deployment: string; accountId: string }> = {}) =>
    signRecovery(keys.signing, 'recovery.open', { accountId: fields.accountId ?? accountId, deployment: fields.deployment ?? deployment, recoveryId: keys.recoveryId, deviceId: device.id!, signingKey: device.secrets.signing.x, encryptionKey: device.secrets.encryption.x, grant: fields.grant ?? grant.id, nonce: fields.nonce ?? grant.nonce, keyGeneration: fields.keyGeneration ?? status.keyGeneration });
  // Bound to the machine: another one of the account can't use it, even with a proof made for itself.
  await rejects(call.query(asZ, 'recovery:open', { grant: grant.id, proof: proofFor(z) }), 'EXPIRED');
  // Proofs bind the nonce, generation, deployment and account.
  await rejects(call.query(asX, 'recovery:open', { grant: grant.id, proof: proofFor(x, { nonce: grant.nonce.replace(/^./, (c: string) => (c === 'A' ? 'B' : 'A')) }) }), 'INVALID_SIGNATURE');
  await rejects(call.query(asX, 'recovery:open', { grant: grant.id, proof: proofFor(x, { keyGeneration: status.keyGeneration + 1 }) }), 'INVALID_SIGNATURE');
  await rejects(call.query(asX, 'recovery:open', { grant: grant.id, proof: proofFor(x, { deployment: 'f'.repeat(16) }) }), 'INVALID_SIGNATURE');
  // A trusted founder of another account can't open anything of this one.
  await rejects(call.query(asBob, 'recovery:open', { grant: grant.id, proof: proofFor(bob) }), 'CONFLICT');
  // The right proof works; the answer names this account's recovery key only.
  const opened = await call.query(asX, 'recovery:open', { grant: grant.id, proof: proofFor(x) });
  assert.equal(opened.recovery.recoveryId, contents.recoveryId);
  assert.equal(opened.devices.some((d: { id: string }) => d.id === bob.id), false);
  // Short-lived.
  await w.t.run(async ctx => { await ctx.db.patch(grant.id, { expiresAt: Date.now() - 1 }); });
  await rejects(call.query(asX, 'recovery:open', { grant: grant.id, proof: proofFor(x) }), 'EXPIRED');
  // A finish for a made-up generation, or signed by anything but the recovery key, is refused.
  await w.t.run(async ctx => { await ctx.db.patch(grant.id, { expiresAt: Date.now() + 60_000 }); });
  const key = newLibraryKey(), n = status.keyGeneration + 1;
  const own = await wrapLibraryKey(key, { accountId, deviceId: x.id!, encryptionKey: x.secrets.encryption.x, keyGeneration: n });
  const envelope = { ...own, signature: signEnvelope(x.secrets.signing, own, { accountId, deviceId: x.id!, encryptionKey: x.secrets.encryption.x, keyGeneration: n, by: x.id! }) };
  const pin = recoveryPinOf(publicOf(keys), deployment);
  const history = sealHistory({ schemaVersion: 1, accountId, keyGeneration: n, by: x.id!, libraryFrom: 1, keys: [], signers: [{ deviceId: x.id!, signingKey: x.secrets.signing.x, encryptionKey: x.secrets.encryption.x, until: null }], recovery: pin }, key, x.secrets.signing, null);
  const rsealed = await sealToRecovery(key, pin, { accountId, deployment, recoveryId: keys.recoveryId, keyGeneration: n });
  const recoveryEnvelope = { ...rsealed, signature: signRecovery(x.secrets.signing, 'recovery.envelope', { accountId, recoveryId: keys.recoveryId, keyGeneration: n, envelope: envelopeDigest(rsealed), by: x.id! }) };
  const finish = (signer: typeof keys.signing, keyGeneration = n) => ({
    grant: grant.id, keyGeneration, envelope, history: { ciphertext: history.ciphertext, previous: null, signature: history.signature }, recoveryEnvelope,
    proof: signRecovery(signer, 'recovery.finish', { accountId, deployment, recoveryId: keys.recoveryId, deviceId: x.id!, signingKey: x.secrets.signing.x, encryptionKey: x.secrets.encryption.x, grant: grant.id, nonce: grant.nonce, keyGeneration, envelope: envelopeDigest(envelope), history: history.digest, recoveryEnvelope: envelopeDigest(recoveryEnvelope) }),
  });
  await rejects(call.mutation(asX, 'recovery:finish', finish(x.secrets.signing)), 'INVALID_SIGNATURE');
  await rejects(call.mutation(asX, 'recovery:finish', finish(keys.signing, n + 1)), 'CONFLICT');
  await call.mutation(asX, 'recovery:finish', finish(keys.signing));
  // Single use: a retry of exactly these records is answered again; anything else, or another machine, is refused.
  assert.deepEqual(await call.mutation(asX, 'recovery:finish', finish(keys.signing)), { keyGeneration: n, done: true });
  await rejects(call.mutation(asZ, 'recovery:finish', finish(keys.signing)), 'EXPIRED');
  await rejects(allow(w.t, 'alice', z.id!, 'recover'), 'CONFLICT', /trusted machine/);
  // Permissions are counted per hour: see the next test.
  void bob; void openFromRecovery; void keyCommitment;
});

test('permissions to recover or start over are limited per account and hour, and the limit lifts after the hour', async () => {
  const w = world(), dir = tmp();
  const desk = await founder(w);
  await withRecoveryKey(w, desk, dir);
  await removeAll(w, 'alice', [desk]);
  const x = newDevice(), y = newDevice();
  await enroll(w.t, x, 'alice'); await enroll(w.t, y, 'alice');
  // Each permission replaces the machine's previous one, and every one counts, whichever machine and purpose it is for.
  for (let i = 0; i < RECOVERY_LIMITS.grantsPerHour; i++) await allow(w.t, 'alice', (i % 2 ? y : x).id!, i % 3 ? 'recover' : 'reset');
  await rejects(allow(w.t, 'alice', x.id!, 'recover'), 'RATE_LIMITED', /Too many permissions/);
  await rejects(allow(w.t, 'alice', y.id!, 'reset'), 'RATE_LIMITED');
  assert.equal((await rows(w.t, 'recoveryGrants')).length, 2, 'one live permission per machine, none added past the limit');
  // Another account has its own count.
  const bobDesk = await founder(w, 'bob');
  await removeAll(w, 'bob', [bobDesk]);
  const b = newDevice(); await enroll(w.t, b, 'bob');
  await allow(w.t, 'bob', b.id!, 'reset');
  // An hour later, permissions can be given again.
  const accountId = x.accountId!;
  await w.t.run(async ctx => {
    const row = ((await ctx.db.query('rateLimits').collect()) as { _id: never; key: string; windowStart: number }[]).find(r => r.key === `recovery.allow:${accountId}`);
    assert.ok(row, 'the count is kept per account');
    await ctx.db.patch(row!._id, { windowStart: row!.windowStart - 60 * 60_000 - 1, expiresAt: Date.now() - 1 } as never);
  });
  await allow(w.t, 'alice', x.id!, 'recover');
  assert.equal((await call.query(await session(w.t, x), 'recovery:status')).grant?.purpose, 'recover');
});

test('making a recovery key: a lost answer registers it once, a restart finishes one saved offline, two machines at once can’t silently replace each other', async () => {
  const w = world(), dir = tmp();
  const desk = await founder(w), laptop = machine(w.cloud, laptopLocal());
  await add(w.cloud, w.t, laptop, 'Laptop', 'alice');
  await admit(w.cloud, desk, laptop);
  let lost = 0;
  w.cloud.lose = name => name === 'recovery:create' && lost++ === 0;
  const first = await withRecoveryKey(w, desk, dir);
  w.cloud.lose = null;
  assert.equal(lost, 2, 'one lost answer, one retry');
  assert.equal((await rows(w.t, 'recoveryKeys')).length, 1);

  // Saved while Kiln Cloud can't be reached: kept as saved-not-registered (public half only), and registered after a restart.
  const files = savesTo(laptop, dir);
  w.cloud.gate = async name => { if (name === 'recovery:create') throw new Error('fetch failed: network unreachable'); };
  await laptop.service.makeRecoveryKey();
  assert.equal(recoveryOf(laptop)?.state, 'saving');
  const saved = parseRecoveryFile(fs.readFileSync(files[0], 'utf8'));
  assert.ok(saved.ok);
  const pending = recordOf(laptop).recoveryPending!;
  assert.equal(pending.pin.recoveryId, saved.file.recoveryId);
  assert.equal(JSON.stringify(recordOf(laptop)).includes(saved.file.secret), false, 'the secret isn’t kept, not even encrypted');
  assert.equal((await rows(w.t, 'recoveryKeys'))[0].recoveryId, first.contents.recoveryId, 'the previous one still works meanwhile');
  const laptopAgain = laptop.restart();
  w.cloud.gate = null;
  laptopAgain.service.start();
  await until(w.cloud, async () => (await rows(w.t, 'recoveryKeys'))[0]?.recoveryId === saved.file.recoveryId && recoveryOf(laptopAgain)?.state === 'ready', 'the saved recovery key to be registered after the restart');
  await until(w.cloud, () => recoveryOf(desk)?.state === 'ready' && recordOf(desk).recovery?.recoveryId === saved.file.recoveryId, 'the desk to verify the laptop’s new recovery key');

  // Both make one at the same time: the first registered wins, the second is told its file opens nothing.
  savesTo(desk, dir); savesTo(laptopAgain, dir);
  const releases: (() => void)[] = [];
  w.cloud.gate = async name => { if (name === 'recovery:create') await new Promise<void>(resolve => releases.push(resolve)); };
  const racing = [desk.service.makeRecoveryKey(), laptopAgain.service.makeRecoveryKey()];
  await until(w.cloud, () => releases.length === 2, 'both machines to send their recovery keys');
  w.cloud.gate = null;
  releases[0](); await w.cloud.settle(2); releases[1]();
  const results = await Promise.allSettled(racing);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  const refused = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
  assert.equal(code(refused.reason), 'RECOVERY_REPLACED');
  assert.match(refused.reason.message, /opens nothing/);
  assert.equal((await rows(w.t, 'recoveryKeys')).length, 1);
  for (const m of [desk, laptopAgain]) assert.equal(recordOf(m).recoveryPending, undefined);
  await until(w.cloud, () => [desk, laptopAgain].every(m => recoveryOf(m)?.state === 'ready'), 'both to agree on the winner');
  assert.equal(recordOf(desk).recovery?.recoveryId, recordOf(laptopAgain).recovery?.recoveryId);
  await desk.service.close(); await laptopAgain.service.close();
});

test('a recovery copy older than the last renewal still recovers what it can, and says what can’t be read', async () => {
  const w = world(), dir = tmp();
  const desk = await founder(w);
  const { file } = await withRecoveryKey(w, desk, dir);
  const k1 = desk.service.libraryAccess()!.keys(1)!.key;
  const sealedAt1 = (await rows(w.t, 'recoveryKeys'))[0].envelope;
  await renew(w, desk);
  await until(w.cloud, async () => (await rows(w.t, 'recoveryKeys'))[0].envelope.keyGeneration === 2, 'the renewal to be sealed');
  await removeAll(w, 'alice', [desk]);
  // As if the last renewal had never been sealed to the recovery key (an older Kiln renewed it).
  const row = (await rows(w.t, 'recoveryKeys'))[0];
  await w.t.run(async ctx => { await ctx.db.patch(row._id, { envelope: sealedAt1 }); });

  const fresh = await lockedMachine(w);
  await allow(w.t, 'alice', recordOf(fresh).deviceId, 'recover');
  await until(w.cloud, () => lockOf(fresh)?.allowed === 'recover', 'the permission');
  picks(fresh, file);
  await fresh.service.recover();
  await until(w.cloud, () => ready(fresh), 'the recovered machine to hold the new key', 4000, () => JSON.stringify(fresh.service.state()).slice(0, 400));
  const access = fresh.service.libraryAccess()!;
  assert.equal(access.keyGeneration(), 3);
  assert.deepEqual(access.keys(1), { key: k1, encrypt: false });
  assert.equal(access.keys(2), null, 'the key that was never sealed to the recovery key is gone');
  assert.match(recoveryOf(fresh)?.problem ?? '', /one renewal before the last/);
  await fresh.service.close();
});
