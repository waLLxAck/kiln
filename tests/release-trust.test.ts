// Release trust (packages/updates/release-integrity.ts, release-probes.ts; docs/KILN_CLOUD_RELEASE_TRUST.md), with keys generated
// for each run, fake update payloads and stub platform tools. Nothing here signs with, fetches or trusts a real identity.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import {
  checkUpdateCandidate, evaluateRemoteWriteTrust, FUSE_SENTINEL, fuseProblem, hashFile, installManifestBytes, installProblem, INSTALL_MANIFEST, keyIdOf,
  manifestUpdateVerifier, parseFuseWire, pinnedKeys, publicKeyOf, readFuseWire, RELEASE_DOWNLOADS, releaseManifestBytes, ReleaseTrustError, rootOwnedProblem,
  signDetached, verifyDetached, verifyFolderInstaller, verifyReleaseManifest, type FileDigest, type ReleasePins, type TrustProbes,
} from '../packages/updates/release-integrity';
import { debuggingSwitch, linuxInstallProblem, macAppProblem, macRequirement, windowsSignatureProblem, type Run } from '../packages/updates/release-probes';
import { RELEASE_PINS } from '../packages/updates/release-pins';
import { GitHubUpdates, type Updater } from '../packages/updates/github';
import { InstallerUpdates } from '../packages/updates/service';
import { WorkbenchError } from '../packages/domain/errors';

let scratch = '';
before(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-release-trust-')); });
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** A release key made for this run only, and pins that trust it. */
function releaseKey() {
  const seed = new Uint8Array(randomBytes(32)), publicKey = publicKeyOf(seed);
  const pins: ReleasePins = { manifestKeys: [publicKey], windowsPublisher: 'CN=Example Publisher, O=Example Publisher, C=GB', windowsIssuer: 'Example CA', macTeamId: 'ABCDE12345' };
  return { seed, publicKey, pins };
}
const code = (expected: string) => (error: unknown) => { assert.ok(error instanceof ReleaseTrustError, String(error)); assert.equal(error.code, expected, error.message); return true; };
/** A fake release: an installer, a feed and the signed manifest for them, as published. */
async function fakeRelease(key: ReturnType<typeof releaseKey>, version: string, files: Record<string, Buffer> = { [`Kiln-Setup-${version}.exe`]: randomBytes(200_000) }) {
  const dir = fs.mkdtempSync(path.join(scratch, `release-${version}-`)), digests: Record<string, FileDigest> = {};
  for (const [name, bytes] of Object.entries(files)) { fs.writeFileSync(path.join(dir, name), bytes); digests[name] = await hashFile(path.join(dir, name)); }
  const manifest = releaseManifestBytes({ release: version, files: digests });
  const signature = signDetached(manifest, key.seed, 'release-manifest');
  const installer = Object.keys(files)[0], digest = digests[installer];
  const info = { version, files: [{ url: installer, sha512: digest.sha512, size: digest.size }], path: installer, sha512: digest.sha512 };
  return { dir, manifest, signature, info, installer: path.join(dir, installer), digest };
}
/** GitHub's release downloads, answered from memory. Records what was asked. */
function releaseHost(releases: Record<string, { manifest: Uint8Array; signature: string }>) {
  const asked: string[] = [];
  const fetchBytes = async (url: string, max: number) => {
    asked.push(url);
    const match = url.match(/\/v(\d+\.\d+\.\d+)\/(kiln-release-manifest\.json(?:\.sig)?)$/);
    const release = match && releases[match[1]];
    if (!release) throw new ReleaseTrustError('MANIFEST_MISSING', 'This release has no signed manifest (GitHub answered 404).');
    const bytes = match![2].endsWith('.sig') ? new TextEncoder().encode(release.signature) : release.manifest;
    if (bytes.length > max) throw new ReleaseTrustError('MANIFEST_INVALID', 'too large');
    return bytes;
  };
  return { fetchBytes, asked };
}

test('detached signatures: only a pinned key, only for their purpose, only over the exact bytes', () => {
  const key = releaseKey(), other = releaseKey(), bytes = new TextEncoder().encode('{"hello":"world"}\n');
  const signature = signDetached(bytes, key.seed, 'release-manifest');
  assert.equal(verifyDetached(bytes, signature, key.pins, 'release-manifest'), keyIdOf(Buffer.from(key.publicKey, 'base64')));
  assert.throws(() => verifyDetached(new TextEncoder().encode('{"hello":"World"}\n'), signature, key.pins, 'release-manifest'), code('SIGNATURE_INVALID'));
  assert.throws(() => verifyDetached(bytes, signature, key.pins, 'install-manifest'), code('SIGNATURE_INVALID'), 'a release signature is not an install signature');
  assert.throws(() => verifyDetached(bytes, signature, other.pins, 'release-manifest'), code('SIGNATURE_UNTRUSTED'));
  assert.throws(() => verifyDetached(bytes, signature, { manifestKeys: [] }, 'release-manifest'), code('NO_RELEASE_KEY'));
  assert.throws(() => verifyDetached(bytes, 'not json', key.pins, 'release-manifest'), code('SIGNATURE_INVALID'));
  // A signature claiming the pinned key's ID but made by another key.
  const forged = JSON.parse(signDetached(bytes, other.seed, 'release-manifest'));
  forged.keyId = keyIdOf(Buffer.from(key.publicKey, 'base64'));
  assert.throws(() => verifyDetached(bytes, JSON.stringify(forged), key.pins, 'release-manifest'), code('SIGNATURE_INVALID'));
  // Mistyped pins trust nothing rather than everything.
  assert.equal(pinnedKeys({ manifestKeys: ['not-a-key', '', 'AAAA', Buffer.alloc(32, 0xff).toString('base64'), Buffer.alloc(32).toString('base64')] }).size, 0);
  assert.ok(!signature.includes(Buffer.from(key.seed).toString('base64')), 'the signature file never holds the private key');
});

test('committed pins are immutable, distinct and well formed when configured, and cannot authorize unsigned builds', async () => {
  assert.ok(Object.isFrozen(RELEASE_PINS));
  assert.ok(Object.isFrozen(RELEASE_PINS.manifestKeys));
  assert.equal(pinnedKeys(RELEASE_PINS).size, RELEASE_PINS.manifestKeys.length);
  if (RELEASE_PINS.windowsPublisher !== null) assert.match(RELEASE_PINS.windowsPublisher, /^CN=.+$/);
  if (RELEASE_PINS.macTeamId !== null) assert.match(RELEASE_PINS.macTeamId, /^[A-Z0-9]{10}$/);
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const probes = { ...allGood(platform), pins: RELEASE_PINS };
    const configured = RELEASE_PINS.manifestKeys.length > 0 && (platform !== 'win32' || !!RELEASE_PINS.windowsPublisher) && (platform !== 'darwin' || !!RELEASE_PINS.macTeamId);
    assert.equal((await evaluateRemoteWriteTrust(probes)).allowed, configured, platform);
    assert.equal((await evaluateRemoteWriteTrust({ ...probes, channel: () => null })).allowed, false, platform);
  }
});

test('empty pins refuse remote writes on every platform and signed builds install no update or folder installer', async () => {
  const pins: ReleasePins = { manifestKeys: [], windowsPublisher: null, windowsIssuer: '', macTeamId: null };
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const decision = await evaluateRemoteWriteTrust({ ...allGood(platform), pins });
    assert.equal(decision.allowed, false, platform);
    assert.match(decision.reason, /no release key pinned/);
    assert.match(decision.reason, /Syncing from this machine still works/);
  }
  const verifier = manifestUpdateVerifier({ current: '1.0.0', pins, fetchBytes: async () => assert.fail('must not fetch') });
  await assert.rejects(verifier.candidate({ version: '2.0.0', files: [] }), code('NO_RELEASE_KEY'));
  const release = await fakeRelease(releaseKey(), '2.0.0');
  await assert.rejects(verifyFolderInstaller(release.installer, '2.0.0', verifier), code('NO_RELEASE_KEY'));
  for (const platform of ['win32', 'darwin'] as const) {
    const partial = manifestUpdateVerifier({ current: '1.0.0', platform, pins: { ...pins, manifestKeys: releaseKey().pins.manifestKeys }, fetchBytes: async () => assert.fail('must not fetch') });
    await assert.rejects(partial.candidate(release.info), code('UPDATE_UNTRUSTED'));
  }
});

test('an update is the signed release only if every offered file matches, the version matches and it is newer', async () => {
  const key = releaseKey(), release = await fakeRelease(key, '2.0.0', { 'Kiln-Setup-2.0.0.exe': randomBytes(100_000), 'latest.yml': Buffer.from('version: 2.0.0\n') });
  const signed = verifyReleaseManifest(release.manifest, release.signature, key.pins);
  const ok = checkUpdateCandidate(release.info, signed, '1.9.9');
  assert.equal(ok.version, '2.0.0');
  assert.deepEqual(ok.files.map(f => f.name), ['Kiln-Setup-2.0.0.exe']);
  // A full URL with a query names the same asset.
  checkUpdateCandidate({ ...release.info, files: [{ ...release.info.files[0], url: `https://example.com/x/Kiln-Setup-2.0.0.exe?download=1` }], path: undefined }, signed, '1.9.9');
  const tamperedHash = Buffer.from(release.digest.sha512, 'base64'); tamperedHash[0] ^= 1;
  for (const [name, info] of [
    ['a tampered feed hash', { ...release.info, files: [{ ...release.info.files[0], sha512: tamperedHash.toString('base64') }] }],
    ['a different size', { ...release.info, files: [{ ...release.info.files[0], size: release.digest.size + 1 }] }],
    ['a file the manifest does not list', { ...release.info, files: [...release.info.files, { url: 'Kiln-Setup-2.0.0-extra.exe', sha512: release.digest.sha512, size: release.digest.size }] }],
    ['a legacy path that differs', { ...release.info, sha512: tamperedHash.toString('base64') }],
    ['an extra unsigned NSIS web package', { ...release.info, packages: { x64: { path: 'payload.7z' } } }],
    ['no files', { version: '2.0.0', files: [] }],
    ['another version', { ...release.info, version: '2.0.1' }],
  ] as const) assert.throws(() => checkUpdateCandidate(info as never, signed, '1.9.9'), code('UPDATE_UNTRUSTED'), name);
  assert.throws(() => checkUpdateCandidate(release.info, signed, '2.0.0'), code('UPDATE_NOT_NEWER'), 'the same version');
  assert.throws(() => checkUpdateCandidate(release.info, signed, '2.1.0'), code('UPDATE_NOT_NEWER'), 'a rollback');
  // A manifest edited after signing, or signed by another key, is refused before anything is compared.
  const edited = new TextEncoder().encode(new TextDecoder().decode(release.manifest).replace('"2.0.0"', '"2.0.9"'));
  assert.throws(() => verifyReleaseManifest(edited, release.signature, key.pins), code('SIGNATURE_INVALID'));
  assert.throws(() => verifyReleaseManifest(release.manifest, release.signature, releaseKey().pins), code('SIGNATURE_UNTRUSTED'));
});

test('the verifier fetches the manifest of exactly the offered version from Kiln’s releases, and checks the file before install', async () => {
  const key = releaseKey(), release = await fakeRelease(key, '2.0.0'), old = await fakeRelease(key, '1.5.0');
  const host = releaseHost({ '2.0.0': release, '1.5.0': old });
  let platformChecks = 0;
  const verifier = manifestUpdateVerifier({ current: '1.9.9', pins: key.pins, fetchBytes: host.fetchBytes, platformCheck: async () => { platformChecks++; } });
  const update = await verifier.candidate(release.info);
  assert.deepEqual(host.asked, [`${RELEASE_DOWNLOADS}/v2.0.0/kiln-release-manifest.json`, `${RELEASE_DOWNLOADS}/v2.0.0/kiln-release-manifest.json.sig`]);
  await verifier.downloaded(release.installer, update);
  assert.equal(platformChecks, 1);
  // Rollback: an older release, correctly signed, offered as the update.
  await assert.rejects(verifier.candidate(old.info), code('UPDATE_NOT_NEWER'));
  // A release with no manifest (any build published before signing, or a feed pointing elsewhere).
  await assert.rejects(verifier.candidate({ ...release.info, version: '2.0.1' }), code('MANIFEST_MISSING'));
  // The downloaded file changed after download: refused, and the platform check never runs on it.
  const copy = path.join(scratch, 'downloaded.exe'); fs.copyFileSync(release.installer, copy);
  await verifier.downloaded(copy, update);
  const bytes = fs.readFileSync(copy); bytes[1000] ^= 0xff; fs.writeFileSync(copy, bytes);
  await assert.rejects(verifier.downloaded(copy, update), code('UPDATE_UNTRUSTED'));
  assert.equal(platformChecks, 2);
  // A link in its place is not followed.
  if (process.platform !== 'win32') {
    const link = path.join(scratch, 'link.exe'); fs.symlinkSync(release.installer, link);
    await assert.rejects(verifier.downloaded(link, update), code('UPDATE_UNTRUSTED'));
  }
  // The platform's own check refusing (Authenticode on Windows) refuses the update.
  const strict = manifestUpdateVerifier({ current: '1.9.9', pins: key.pins, fetchBytes: host.fetchBytes, platformCheck: async () => { throw new ReleaseTrustError('UPDATE_UNTRUSTED', 'Windows says no'); } });
  await assert.rejects(strict.downloaded(release.installer, await strict.candidate(release.info)), /Windows says no/);
});

/** electron-updater, as far as GitHubUpdates uses it: offers `info`, "downloads" by emitting `update-downloaded` with `file`. */
function fakeUpdater(info: { version: string; files?: { url: string; sha512?: string; size?: number }[] }, file: () => string) {
  const events = new EventEmitter(), state = { checks: 0, downloads: 0, installs: 0, info };
  const updater = {
    checkForUpdates: async () => { state.checks++; return { updateInfo: state.info }; },
    downloadUpdate: async () => { state.downloads++; setImmediate(() => events.emit('update-downloaded', { version: state.info.version, downloadedFile: file() })); },
    quitAndInstall: () => { state.installs++; },
    on: (event: string, listener: (...args: any[]) => void) => events.on(event, listener),
  } as unknown as Updater;
  return { updater, state, events };
}
const settle = async (updates: GitHubUpdates, wanted: string) => { for (let i = 0; i < 200 && updates.status().stage.state !== wanted; i++) await new Promise(r => setTimeout(r, 5)); assert.equal(updates.status().stage.state, wanted, JSON.stringify(updates.status())); };
const noFetch = async () => { throw new Error('the app install kind must not use the HEAD check'); };

test('a signed build downloads, readies and installs only the signed, newer update, checking the file again before install', async () => {
  const key = releaseKey(), release = await fakeRelease(key, '2.0.0'), host = releaseHost({ '2.0.0': release });
  const downloaded = path.join(scratch, 'pending-2.0.0.exe'); fs.copyFileSync(release.installer, downloaded);
  const fake = fakeUpdater(release.info, () => downloaded), logs: string[] = [];
  const verifier = manifestUpdateVerifier({ current: '1.0.0', pins: key.pins, fetchBytes: host.fetchBytes });
  const updates = new GitHubUpdates('1.0.0', 'app', event => logs.push(event), noFetch, async () => fake.updater, 1000, verifier);
  await updates.check('manual');
  assert.equal(updates.status().available?.version, '2.0.0'); assert.equal(updates.status().error, '');
  await updates.download('2.0.0');
  assert.equal(fake.state.checks, 2, 'checked again right before downloading'); assert.equal(fake.state.downloads, 1);
  await settle(updates, 'ready');
  let quitting = false;
  await updates.restart(() => { quitting = true; }); await new Promise(r => setImmediate(r));
  await assert.rejects(updates.restart(() => assert.fail('already restarting')), /already restarting/);
  assert.equal(quitting, true); assert.equal(fake.state.installs, 1);
  assert.ok(logs.includes('update.downloaded'));
});

test('a late updater error while rechecking a signed download prevents the handoff', async () => {
  const key = releaseKey(), release = await fakeRelease(key, '2.0.0');
  const fake = fakeUpdater(release.info, () => release.installer);
  let checks = 0;
  const verifier = manifestUpdateVerifier({
    current: '1.0.0', pins: key.pins, fetchBytes: releaseHost({ '2.0.0': release }).fetchBytes,
    platformCheck: async () => { if (++checks === 2) fake.events.emit('error', new Error('download invalidated')); },
  });
  const updates = new GitHubUpdates('1.0.0', 'app', () => {}, noFetch, async () => fake.updater, 1000, verifier);
  await updates.check('manual'); await updates.download('2.0.0'); await settle(updates, 'ready');
  await assert.rejects(updates.restart(() => assert.fail('must not quit')), /changed while it was being checked/);
  assert.equal(updates.status().stage.state, 'failed');
  assert.equal(fake.state.installs, 0);
});

test('a signed build installs nothing that changed after download, nothing older, and nothing without a signed manifest', async () => {
  const key = releaseKey(), release = await fakeRelease(key, '2.0.0'), host = releaseHost({ '2.0.0': release });
  const verifier = () => manifestUpdateVerifier({ current: '1.0.0', pins: key.pins, fetchBytes: host.fetchBytes });

  // Tampered between "downloaded" and "restart": the restart refuses and nothing is installed.
  const swapped = path.join(scratch, 'pending-swapped.exe'); fs.copyFileSync(release.installer, swapped);
  const a = fakeUpdater(release.info, () => swapped);
  const first = new GitHubUpdates('1.0.0', 'app', () => {}, noFetch, async () => a.updater, 1000, verifier());
  await first.check('manual'); await first.download('2.0.0'); await settle(first, 'ready');
  fs.writeFileSync(swapped, randomBytes(release.digest.size));
  let quitting = false;
  await assert.rejects(first.restart(() => { quitting = true; }), (error: unknown) => error instanceof WorkbenchError && error.code === 'UPDATE_UNTRUSTED');
  assert.equal(quitting, false); assert.equal(a.state.installs, 0); assert.equal(first.status().stage.state, 'failed');

  // A download that doesn't match its manifest never becomes ready.
  const wrong = path.join(scratch, 'pending-wrong.exe'); fs.writeFileSync(wrong, randomBytes(1000));
  const b = fakeUpdater(release.info, () => wrong);
  const second = new GitHubUpdates('1.0.0', 'app', () => {}, noFetch, async () => b.updater, 1000, verifier());
  await second.check('manual'); await second.download('2.0.0'); await settle(second, 'failed');
  assert.match((second.status().stage as { message: string }).message, /won’t install this update/);
  await assert.rejects(second.restart(() => {}), (error: unknown) => error instanceof WorkbenchError && error.code === 'UPDATE_NOT_READY');

  // The feed swapped to another file between the check and the download: nothing is downloaded.
  const c = fakeUpdater(release.info, () => release.installer);
  const third = new GitHubUpdates('1.0.0', 'app', () => {}, noFetch, async () => c.updater, 1000, verifier());
  await third.check('manual');
  c.state.info = { ...release.info, files: [{ url: 'Kiln-Setup-2.0.0.exe', sha512: Buffer.alloc(64, 7).toString('base64'), size: 5 }] };
  await third.download('2.0.0');
  assert.equal(c.state.downloads, 0); assert.equal(third.status().stage.state, 'failed');

  // An update with no signed manifest (or an older one) is never offered.
  const unsigned = fakeUpdater({ version: '3.0.0', files: [{ url: 'Kiln-Setup-3.0.0.exe', sha512: release.digest.sha512, size: release.digest.size }] }, () => release.installer);
  const fourth = new GitHubUpdates('1.0.0', 'app', () => {}, noFetch, async () => unsigned.updater, 1000, verifier());
  await fourth.check('manual');
  assert.equal(fourth.status().available, null); assert.match(fourth.status().error, /found version 3\.0\.0 but won’t install it/);
  await assert.rejects(fourth.download('3.0.0'), (error: unknown) => error instanceof WorkbenchError && error.code === 'UPDATE_CHANGED');
  assert.equal(unsigned.state.downloads, 0);
  const older = fakeUpdater({ version: '0.9.0', files: release.info.files }, () => release.installer);
  const fifth = new GitHubUpdates('1.0.0', 'app', () => {}, noFetch, async () => older.updater, 1000, verifier());
  await fifth.check('manual'); assert.equal(fifth.status().available, null);

  // Builds that aren't signed releases keep updating as before: no verifier, ready as soon as electron-updater says so.
  const d = fakeUpdater(release.info, () => '');
  const plain = new GitHubUpdates('1.0.0', 'app', () => {}, noFetch, async () => d.updater);
  await plain.check('manual'); await plain.download('2.0.0'); await settle(plain, 'ready');
});

test('a signed folder update must match the published NSIS installer for exactly the claimed newer version', async () => {
  const key = releaseKey(), old = await fakeRelease(key, '1.0.0'), next = await fakeRelease(key, '2.0.0');
  const { fetchBytes } = releaseHost({ '1.0.0': old, '2.0.0': next });
  let checks = 0;
  const verifier = manifestUpdateVerifier({ current: '1.0.0', pins: key.pins, fetchBytes, platformCheck: async () => { checks++; } });
  await verifyFolderInstaller(next.installer, '2.0.0', verifier);
  await assert.rejects(verifyFolderInstaller(old.installer, '2.0.0', verifier), code('UPDATE_UNTRUSTED'));
  await assert.rejects(verifyFolderInstaller(old.installer, '1.0.0', verifier), code('UPDATE_NOT_NEWER'));
  assert.equal(checks, 1);
});

test('installers from a folder run only after the signed build’s check passes, when copied and again before launch', async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'folder-')), installer = path.join(root, 'Kiln Setup 2.0.0.exe');
  fs.writeFileSync(installer, Buffer.alloc(64 * 1024, 42));
  const checked: string[] = [];
  let allow = true;
  const updates = new InstallerUpdates(path.join(root, 'updates'), '1.0.0', () => {}, async (file, version) => { checked.push(`${path.basename(file)}@${version}`); if (!allow) throw new Error('Windows says this program isn’t validly signed.'); });
  updates.prepare({ version: '2.0.0', path: installer }); await updates.settled();
  assert.equal(updates.status().state, 'ready'); assert.deepEqual(checked, ['Kiln Setup 2.0.0.exe@2.0.0']);
  allow = false;
  let launched = false;
  await assert.rejects(updates.restart(async () => { launched = true; }, () => {}), /validly signed/);
  assert.equal(launched, false); assert.equal(checked.length, 2);
  // Refused when copied: never becomes ready.
  const refused = new InstallerUpdates(path.join(root, 'updates-2'), '1.0.0', () => {}, async () => { throw new Error('signed by another publisher'); });
  refused.prepare({ version: '2.0.0', path: installer }); await refused.settled();
  assert.equal(refused.status().state, 'failed');
});

test('a Linux install manifest covers every file, link and folder; changes, extra files and other versions are refused', { skip: process.platform === 'win32' && 'a Linux install, with links' }, async () => {
  const key = releaseKey(), app = fs.mkdtempSync(path.join(scratch, 'linux-unpacked-'));
  fs.mkdirSync(path.join(app, 'resources', 'app.asar.unpacked', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(app, 'kiln-workbench'), randomBytes(5000));
  fs.writeFileSync(path.join(app, 'resources', 'app.asar'), randomBytes(5000));
  fs.writeFileSync(path.join(app, 'resources', 'app.asar.unpacked', 'dist', 'cli.cjs'), 'cli');
  fs.symlinkSync('kiln-workbench', path.join(app, 'kiln'));
  const sign = async () => {
    const bytes = await installManifestBytes(app, { release: '2.0.0', arch: 'x64' });
    fs.writeFileSync(path.join(app, 'resources', INSTALL_MANIFEST), bytes);
    fs.writeFileSync(path.join(app, 'resources', `${INSTALL_MANIFEST}.sig`), signDetached(bytes, key.seed, 'install-manifest'));
  };
  await sign();
  assert.equal(await installProblem(app, key.pins, { release: '2.0.0', arch: 'x64' }), null);
  fs.writeFileSync(path.join(app, 'resources', 'package-type'), 'deb');
  fs.writeFileSync(path.join(app, 'resources', 'app-update.yml'), 'provider: github\n');
  assert.equal(await installProblem(app, key.pins, { release: '2.0.0' }), null, 'files written after packing are allowed');
  assert.match(await installProblem(app, key.pins, { release: '2.0.1' }) ?? '', /another version/);
  assert.match(await installProblem(app, releaseKey().pins, { release: '2.0.0' }) ?? '', /doesn’t trust/);
  const mutate = async (change: () => void, undo: () => void, expected: RegExp) => { change(); try { assert.match(await installProblem(app, key.pins, { release: '2.0.0' }) ?? '', expected); } finally { undo(); } };
  const asar = path.join(app, 'resources', 'app.asar'), original = fs.readFileSync(asar);
  await mutate(() => { const b = Buffer.from(original); b[10] ^= 1; fs.writeFileSync(asar, b); }, () => fs.writeFileSync(asar, original), /was changed/);
  await mutate(() => fs.writeFileSync(path.join(app, 'resources', 'evil.js'), 'x'), () => fs.unlinkSync(path.join(app, 'resources', 'evil.js')), /didn’t/);
  await mutate(() => { fs.unlinkSync(path.join(app, 'kiln')); fs.symlinkSync('/bin/sh', path.join(app, 'kiln')); }, () => { fs.unlinkSync(path.join(app, 'kiln')); fs.symlinkSync('kiln-workbench', path.join(app, 'kiln')); }, /points somewhere else/);
  await mutate(() => fs.renameSync(path.join(app, 'resources', 'app.asar.unpacked', 'dist', 'cli.cjs'), path.join(scratch, 'cli.cjs')), () => fs.renameSync(path.join(scratch, 'cli.cjs'), path.join(app, 'resources', 'app.asar.unpacked', 'dist', 'cli.cjs')), /missing/);
  const sig = path.join(app, 'resources', `${INSTALL_MANIFEST}.sig`), signature = fs.readFileSync(sig);
  await mutate(() => fs.unlinkSync(sig), () => fs.writeFileSync(sig, signature), /no signed list/);
  assert.equal(await installProblem(app, key.pins, { release: '2.0.0' }), null, 'back as signed');

  // Only a root-owned folder that nobody else can write counts as the installed package.
  const stats = new Map<string, { uid: number; mode: number; link: boolean }>();
  const stat = async (file: string) => stats.get(file) ?? { uid: 0, mode: 0o40755, link: false };
  assert.equal(await rootOwnedProblem(app, stat), null);
  stats.set(path.join(app, 'resources', 'app.asar'), { uid: 1000, mode: 0o100644, link: false });
  assert.match(await rootOwnedProblem(app, stat) ?? '', /without administrator rights/);
  stats.clear(); stats.set(path.dirname(app), { uid: 0, mode: 0o40777, link: false });
  assert.match(await rootOwnedProblem(app, stat) ?? '', /folder above it/);
  // The real folder (made by this test, owned by its user) is not.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) assert.match(await rootOwnedProblem(app) ?? '', /without administrator rights/);

  // AppImages, tar.gz copies and anything not root-owned refuse, with what to do instead.
  const exec = path.join(app, 'kiln-workbench');
  assert.match(await linuxInstallProblem({ execPath: exec, env: { APPIMAGE: '/home/me/Kiln.AppImage' }, release: '2.0.0', arch: 'x64', pins: key.pins }) ?? '', /Install Kiln’s signed \.deb/);
  fs.writeFileSync(path.join(app, 'resources', 'package-type'), 'tar.gz');
  assert.match(await linuxInstallProblem({ execPath: exec, env: {}, release: '2.0.0', arch: 'x64', pins: key.pins }) ?? '', /Only Kiln’s signed \.deb/);
  fs.writeFileSync(path.join(app, 'resources', 'package-type'), 'deb');
  assert.equal(await linuxInstallProblem({ execPath: exec, env: {}, release: '2.0.0', arch: 'x64', pins: key.pins, rootOwned: async () => null }), null);
});

test('fuses are read from the binary, wherever the wire falls, and must turn off RunAsNode, NODE_OPTIONS and --inspect', async () => {
  const wire = (fuses: string) => Buffer.concat([Buffer.from(FUSE_SENTINEL, 'latin1'), Buffer.from([1, fuses.length]), Buffer.from(fuses, 'latin1')]);
  const good = '000001011', mac = '000011011';
  assert.equal(fuseProblem(parseFuseWire(wire(good)), 'linux'), null);
  assert.match(fuseProblem(parseFuseWire(wire(good)), 'darwin') ?? '', /doesn’t check its archive/);
  assert.equal(fuseProblem(parseFuseWire(wire(mac)), 'darwin'), null);
  assert.equal(fuseProblem(parseFuseWire(wire(mac)), 'win32'), null);
  for (const value of ['100001011', 'r00001011', '?00001011', '']) {
    assert.match(fuseProblem(parseFuseWire(wire(value)), 'linux') ?? '', /RunAsNode/);
  }
  assert.match(fuseProblem(parseFuseWire(wire('001001011')), 'linux') ?? '', /NODE_OPTIONS/);
  assert.match(fuseProblem(parseFuseWire(wire('000101011')), 'linux') ?? '', /--inspect/);
  assert.match(fuseProblem(parseFuseWire(wire('000000011')), 'linux') ?? '', /outside its archive/);
  assert.equal(fuseProblem(parseFuseWire(wire('00rr01')), 'linux'), null, 'removed options and inspect fuses are off');
  assert.match(fuseProblem({ version: 2, fuses: [] }, 'linux') ?? '', /unknown kind/);
  assert.throws(() => parseFuseWire(Buffer.from('no fuses here')), code('FUSES_UNKNOWN'));
  assert.throws(() => parseFuseWire(Buffer.from(FUSE_SENTINEL)), code('FUSES_UNKNOWN'));
  // In a file larger than one read, with the wire across the boundary between reads.
  const file = path.join(scratch, 'electron-binary');
  const before = Buffer.alloc(4 * 1024 * 1024 - 7, 0x41);
  fs.writeFileSync(file, Buffer.concat([before, wire(mac), Buffer.alloc(1024, 0x42)]));
  const read = await readFuseWire(file);
  assert.equal(String.fromCharCode(...read.fuses), mac);
  fs.writeFileSync(file, Buffer.alloc(100_000, 0x41));
  await assert.rejects(readFuseWire(file), code('FUSES_UNKNOWN'));
  // Electron as installed for development: its fuses let other programs attach.
  const electron = path.join('node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/Frameworks/Electron Framework.framework/Electron Framework' : 'electron');
  if (fs.existsSync(electron)) assert.match(fuseProblem(await readFuseWire(electron), process.platform) ?? '', /RunAsNode/);
});

/** Probes for a copy that passes every check, to change one at a time. */
function allGood(platform: NodeJS.Platform): TrustProbes {
  return {
    platform, packaged: true, appPath: '/opt/Kiln/resources/app.asar', channel: () => 'signed', pins: releaseKey().pins, debugging: () => null,
    fuses: async () => ({ version: 1, fuses: [...Buffer.from(platform === 'linux' ? '000001011' : '000011011')] }), platformCheck: async () => null,
  };
}
test('remote installs are allowed only for a packaged, signed, pinned, undebugged copy that the operating system vouches for', async () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) assert.deepEqual((await evaluateRemoteWriteTrust(allGood(platform))).allowed, true, platform);
  const refused = async (change: Partial<TrustProbes>, expected: RegExp, platform: NodeJS.Platform = 'win32') => {
    const decision = await evaluateRemoteWriteTrust({ ...allGood(platform), ...change });
    assert.equal(decision.allowed, false); assert.match(decision.reason, expected); assert.match(decision.reason, /Syncing from this machine still works/);
  };
  await refused({ packaged: false }, /development copy/);
  await refused({ channel: () => null }, /isn’t a signed release build/);
  await refused({ channel: () => 'beta' }, /isn’t a signed release build/);
  await refused({ pins: { ...releaseKey().pins, windowsPublisher: null } }, /no Windows publisher/);
  await refused({ pins: { ...releaseKey().pins, macTeamId: 'nope' } }, /no Apple Developer team/, 'darwin');
  await refused({ appPath: '/opt/Kiln/resources/app' }, /packaged archive/);
  await refused({ debugging: () => '--remote-debugging-port' }, /--remote-debugging-port, which lets another program control it/);
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    await refused({ fuses: async () => ({ version: 1, fuses: [...Buffer.from('100011011')] }) }, /RunAsNode/, platform);
  }
  await refused({ fuses: async () => ({ version: 1, fuses: [...Buffer.from('001111011')] }) }, /attach/);
  await refused({ platformCheck: async () => 'Windows says this program isn’t validly signed.' }, /validly signed/);
  await refused({ platformCheck: async () => { throw new Error('powershell timed out /secret/path'); } }, /couldn’t check this copy’s signature\./);
  await refused({ fuses: async () => { throw new ReleaseTrustError('FUSES_UNKNOWN', 'Kiln couldn’t find Electron’s fuses in its own program.'); } }, /couldn’t find Electron’s fuses/);
  await refused({}, /signed Kiln release for macOS, Windows or Linux/, 'freebsd');
  // An unexpected error's text (which could hold a path) is never shown.
  const decision = await evaluateRemoteWriteTrust({ ...allGood('linux'), platformCheck: async () => { throw new Error('/home/someone/private'); } });
  assert.ok(!decision.reason.includes('/home/someone'));
});

test('platform probes: codesign with the pinned team’s Developer ID requirement and Gatekeeper; Authenticode with the pinned publisher', async () => {
  const calls: { file: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const mac = (answers: Record<string, { code: number; stdout?: string; stderr?: string }>): Run => async (file, args, options) => {
    calls.push({ file, args, env: options.env });
    const key = `${path.basename(file)} ${args[0]}`;
    return { code: answers[key]?.code ?? 0, stdout: answers[key]?.stdout ?? '', stderr: answers[key]?.stderr ?? '' };
  };
  const exec = '/Applications/Kiln.app/Contents/MacOS/Kiln';
  const display = { code: 0, stderr: 'Executable=/Applications/Kiln.app/Contents/MacOS/Kiln\nCodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1\nTeamIdentifier=ABCDE12345\n' };
  const notarized = { code: 0, stderr: '/Applications/Kiln.app: accepted\nsource=Notarized Developer ID\n' };
  assert.equal(await macAppProblem(exec, 'ABCDE12345', mac({ 'codesign --display': display, 'spctl --assess': notarized })), null);
  assert.deepEqual({ ...calls[0] }, { file: '/usr/bin/codesign', args: ['--verify', '--deep', '--strict', '--test-requirement', `=${macRequirement('ABCDE12345')}`, '/Applications/Kiln.app'], env: undefined });
  assert.match(macRequirement('ABCDE12345'), /anchor apple generic and certificate 1\[field\.1\.2\.840\.113635\.100\.6\.2\.6\] exists and certificate leaf\[field\.1\.2\.840\.113635\.100\.6\.1\.13\] exists and certificate leaf\[subject\.OU\] = "ABCDE12345"/);
  assert.match(await macAppProblem(exec, 'ABCDE12345', mac({ 'codesign --verify': { code: 3 } })) ?? '', /changed or not signed/);
  assert.match(await macAppProblem(exec, 'ABCDE12345', mac({ 'codesign --display': { code: 0, stderr: display.stderr.replace('ABCDE12345', 'ZZZZZ99999') }, 'spctl --assess': notarized })) ?? '', /another publisher/);
  assert.match(await macAppProblem(exec, 'ABCDE12345', mac({ 'codesign --display': { code: 0, stderr: display.stderr.replace('0x10000(runtime)', '0x0(none)') }, 'spctl --assess': notarized })) ?? '', /hardened runtime/);
  assert.match(await macAppProblem(exec, 'ABCDE12345', mac({ 'codesign --display': display, 'spctl --assess': { code: 0, stderr: 'accepted\nsource=Unnotarized Developer ID\n' } })) ?? '', /notarized/);
  assert.match(await macAppProblem('/usr/local/bin/kiln', 'ABCDE12345', mac({})) ?? '', /app bundle/);
  assert.match(await macAppProblem(exec, 'not-a-team', mac({})) ?? '', /no Apple Developer team/);

  const pins = { windowsPublisher: 'CN=Example Publisher, O=Example Publisher, C=GB', windowsIssuer: 'Example CA' };
  const win = (status: string, subject = pins.windowsPublisher, issuer = 'CN=Example CA 01'): Run => async (file, args, options) => {
    calls.push({ file, args, env: options.env });
    return { code: 0, stdout: `kiln-authenticode\n${status}\n${subject}\n${issuer}\n`, stderr: '' };
  };
  const target = 'C:\\Users\\me\\AppData\\Local\\Programs\\Kiln\\Kiln.exe';
  calls.length = 0;
  assert.equal(await windowsSignatureProblem(target, pins, win('Valid'), { SystemRoot: 'D:\\Windows' }), null);
  assert.equal(calls[0].file, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(calls[0].env?.KILN_SIGNED_FILE, target);
  assert.equal(calls[0].env?.PSModulePath, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules');
  assert.ok(!calls[0].args.join(' ').includes(target), 'the path is never part of the script');
  calls.length = 0;
  await windowsSignatureProblem(target, pins, win('Valid'), { SystemRoot: 'C:\\Windows\\..\\evil' });
  assert.equal(calls[0].file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'an odd SystemRoot is not trusted');
  assert.match(await windowsSignatureProblem(target, pins, win('NotSigned')) ?? '', /isn’t validly signed/);
  assert.match(await windowsSignatureProblem(target, pins, win('HashMismatch')) ?? '', /isn’t validly signed/);
  assert.match(await windowsSignatureProblem(target, pins, win('Valid', 'CN=Example Publisher Ltd, O=Someone Else, C=GB')) ?? '', /another publisher/);
  assert.match(await windowsSignatureProblem(target, pins, win('Valid', pins.windowsPublisher, 'CN=Other CA')) ?? '', /another authority/);
  assert.match(await windowsSignatureProblem(target, pins, async () => ({ code: 1, stdout: '', stderr: 'boom' })) ?? '', /isn’t validly signed/);
  assert.match(await windowsSignatureProblem(target, { windowsPublisher: null, windowsIssuer: '' }, win('Valid')) ?? '', /no Windows publisher/);

  assert.equal(debuggingSwitch(() => false, ['/opt/Kiln/kiln-workbench', 'kiln://open'], []), null);
  assert.equal(debuggingSwitch(name => name === 'remote-debugging-port', ['/opt/Kiln/kiln-workbench'], []), '--remote-debugging-port');
  assert.equal(debuggingSwitch(() => false, ['/opt/Kiln/kiln-workbench', '--inspect=0'], []), '--inspect');
  assert.equal(debuggingSwitch(() => false, ['/opt/Kiln/kiln-workbench'], ['--inspect-brk']), '--inspect-brk');
});

test('the signing tool takes its key only from the environment, never prints it, and verifies what it signed', () => {
  const dir = fs.mkdtempSync(path.join(scratch, 'cli-')), keyFile = path.join(dir, 'key.txt'), assets = path.join(dir, 'assets');
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [path.join('node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/release-manifest.ts', ...args], { encoding: 'utf8', env: { ...process.env, KILN_RELEASE_SIGNING_KEY: '', ...env } });
  const made = run(['keygen', '--out', keyFile]);
  assert.equal(made.status, 0, made.stderr);
  if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  const secret = fs.readFileSync(keyFile, 'utf8').trim(), publicKey = /Public key: (\S+)/.exec(made.stdout)![1];
  assert.ok(!made.stdout.includes(secret) && !made.stderr.includes(secret));
  assert.equal(run(['keygen', '--out', keyFile]).status, 1, 'an existing key file is never replaced');
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(assets, 'Kiln-Setup-9.9.9.exe'), randomBytes(10_000)); fs.writeFileSync(path.join(assets, 'latest.yml'), 'version: 9.9.9\n');
  assert.match(run(['sign-release', '--dir', assets, '--release', '9.9.9']).stderr, /Set KILN_RELEASE_SIGNING_KEY/);
  const signed = run(['sign-release', '--dir', assets, '--release', '9.9.9'], { KILN_RELEASE_SIGNING_KEY: secret });
  assert.equal(signed.status, 0, signed.stderr);
  for (const name of fs.readdirSync(assets)) assert.ok(!fs.readFileSync(path.join(assets, name)).includes(secret), `${name} holds no key`);
  assert.ok(!signed.stdout.includes(secret) && !signed.stderr.includes(secret));
  assert.equal(run(['verify-release', '--dir', assets, '--release', '9.9.9', '--public-key', publicKey]).status, 0);
  const untrusted = run(['verify-release', '--dir', assets, '--release', '9.9.9']);
  assert.notEqual(untrusted.status, 0);
  assert.match(untrusted.stderr, RELEASE_PINS.manifestKeys.length ? /SIGNATURE_UNTRUSTED|doesn’t trust/ : /No release key is pinned/);
  assert.match(run(['public-key', '--require-pinned'], { KILN_RELEASE_SIGNING_KEY: secret }).stderr, /is not pinned/);
  fs.appendFileSync(path.join(assets, 'latest.yml'), 'x');
  assert.match(run(['verify-release', '--dir', assets, '--release', '9.9.9', '--public-key', publicKey]).stderr, /latest\.yml doesn't match/);
});
