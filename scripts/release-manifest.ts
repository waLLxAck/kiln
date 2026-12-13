// Signs and verifies Kiln's release manifests (docs/KILN_CLOUD_RELEASE_TRUST.md, packages/updates/release-integrity.ts).
//
// The private key is read only from the environment variable KILN_RELEASE_SIGNING_KEY (a 32-byte Ed25519 seed in base64) or,
// for `keygen`, written to a new owner-only file. It is never accepted as an argument, never printed and never written to a
// manifest, a signature or a log. Public keys and key IDs are not secret.
//
//   npx tsx scripts/release-manifest.ts keygen --out <new file>         make a key; prints its public key and ID
//   npx tsx scripts/release-manifest.ts public-key [--require-pinned]   the public key of KILN_RELEASE_SIGNING_KEY
//   npx tsx scripts/release-manifest.ts sign-release --dir <folder> --release <x.y.z> [--commit <sha>]
//   npx tsx scripts/release-manifest.ts verify-release --dir <folder> --release <x.y.z> [--public-key <base64>] [--require-feeds]
//   npx tsx scripts/release-manifest.ts install-manifest --app-dir <unpacked app> --release <x.y.z> --arch <x64|arm64>
//   npx tsx scripts/release-manifest.ts verify-install --app-dir <unpacked or installed app> --release <x.y.z> [--public-key <base64>]
//
// Verification uses the keys pinned in packages/updates/release-pins.ts unless --public-key names one (to check a build before
// its key is pinned; such a build still refuses remote installs and in-app updates).
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { writeNewRecoveryFile as writePrivateKeyFile } from '../apps/desktop/recovery-dialogs';
import { RELEASE_PINS } from '../packages/updates/release-pins';
import {
  hashFile, installManifestBytes, installProblem, keyIdOf, parseSigningKey, pinnedKeys, publicKeyOf, RELEASE_MANIFEST, releaseManifestBytes, SIGNATURE_SUFFIX, signDetached,
  checkUpdateCandidate, verifyReleaseManifest, INSTALL_MANIFEST, type FileDigest, type ReleasePins, type UpdateInfoLike,
} from '../packages/updates/release-integrity';

const [command, ...rest] = process.argv.slice(2);
const flags = new Map<string, string>();
for (let i = 0; i < rest.length; i++) {
  const name = rest[i];
  if (!['--require-pinned', '--require-feeds', '--out', '--dir', '--app-dir', '--release', '--arch', '--commit', '--public-key'].includes(name) || flags.has(name)) fail('Unexpected or repeated argument.');
  if (name === '--require-pinned' || name === '--require-feeds') { flags.set(name, 'yes'); continue; }
  const value = rest[++i];
  if (value === undefined) fail(`${name} needs a value.`);
  flags.set(name, value);
}
function fail(message: string): never { console.error(message); process.exit(1); }
const flag = (name: string) => flags.get(name) ?? fail(`${name} is required.`);
const release = () => { const value = flag('--release'); if (!/^\d+\.\d+\.\d+$/.test(value)) fail('--release must be a version like 1.2.3.'); return value; };
/** The signing key, from the environment only. */
function signingKey() {
  const text = process.env.KILN_RELEASE_SIGNING_KEY;
  if (!text) fail('Set KILN_RELEASE_SIGNING_KEY (a secret) to sign. Kiln never takes the key as an argument.');
  let seed: Uint8Array;
  try { seed = parseSigningKey(text); } catch { return fail('KILN_RELEASE_SIGNING_KEY is not a 32-byte Ed25519 seed in base64.'); }
  if (flags.has('--require-pinned') && !RELEASE_PINS.manifestKeys.includes(publicKeyOf(seed))) {
    fail('The signing key is not pinned in packages/updates/release-pins.ts.');
  }
  return seed;
}
/** The pins to verify against: the committed ones, or one public key named on the command line. */
function pins(): ReleasePins {
  const key = flags.get('--public-key');
  const chosen = key ? { ...RELEASE_PINS, manifestKeys: [key] } : RELEASE_PINS;
  if (!pinnedKeys(chosen).size) fail(key ? '--public-key is not an Ed25519 public key in base64.' : 'No release key is pinned in packages/updates/release-pins.ts. Pass --public-key to check against one.');
  return chosen;
}
/** Release assets: the regular files at the top of a folder, except the manifest and its signature. */
function assets(dir: string) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  if (entries.some(e => !e.isFile())) fail('The release directory must contain ordinary files only.');
  return entries.map(e => e.name).filter(name => name !== RELEASE_MANIFEST && name !== `${RELEASE_MANIFEST}${SIGNATURE_SUFFIX}`).sort();
}

/** Check the candidate the client will see, including each architecture and the legacy path/hash pair. */
function verifyFeeds(dir: string, signed: ReturnType<typeof verifyReleaseManifest>) {
  const version = signed.manifest.release;
  const required = {
    'latest.yml': [`Kiln-Setup-${version}.exe`],
    'latest-linux.yml': [`Kiln-${version}-x86_64.AppImage`, `kiln_${version}_amd64.deb`],
    'latest-mac.yml': [`Kiln-${version}-arm64.zip`, `Kiln-${version}-x64.zip`],
  };
  for (const [name, installers] of Object.entries(required)) {
    const info: UpdateInfoLike = parseYaml(fs.readFileSync(path.join(dir, name), 'utf8'));
    checkUpdateCandidate(info, signed, '0.0.0');
    if (installers.some(asset => !info.files?.some(file => file.url === asset))) fail(`${name} is missing a required update payload.`);
  }
}

switch (command) {
  case 'keygen': {
    const out = path.resolve(flag('--out'));
    const seed = randomBytes(32), text = `${seed.toString('base64')}\n`;
    // Same exclusive creation, Windows ACL, flush and read-back rules as an offline recovery key.
    try { await writePrivateKeyFile(out, text); } catch { fail('Could not save a private key file. Choose a new name on a volume with owner-only permissions.'); }
    const publicKey = publicKeyOf(seed);
    console.log(`Wrote a new release signing key to ${out} (keep it secret; store its contents as KILN_RELEASE_SIGNING_KEY).`);
    console.log(`Public key: ${publicKey}`);
    console.log(`Key ID: ${keyIdOf(Buffer.from(publicKey, 'base64'))}`);
    break;
  }
  case 'public-key': {
    const publicKey = publicKeyOf(signingKey()), id = keyIdOf(Buffer.from(publicKey, 'base64'));
    console.log(`Public key: ${publicKey}`);
    console.log(`Key ID: ${id}`);
    break;
  }
  case 'sign-release': {
    const dir = path.resolve(flag('--dir')), seed = signingKey(), files: Record<string, FileDigest> = Object.create(null);
    for (const name of assets(dir)) files[name] = await hashFile(path.join(dir, name));
    if (!Object.keys(files).length) fail('The folder holds no release files.');
    const bytes = releaseManifestBytes({ release: release(), commit: flags.get('--commit') ?? '', files });
    fs.writeFileSync(path.join(dir, RELEASE_MANIFEST), bytes, { flag: 'wx' });
    fs.writeFileSync(path.join(dir, `${RELEASE_MANIFEST}${SIGNATURE_SUFFIX}`), signDetached(bytes, seed, 'release-manifest'), { flag: 'wx' });
    console.log(`Signed ${Object.keys(files).length} files for ${release()} with key ${keyIdOf(Buffer.from(publicKeyOf(seed), 'base64'))}.`);
    break;
  }
  case 'verify-release': {
    const dir = path.resolve(flag('--dir'));
    const present = assets(dir);
    const bytes = fs.readFileSync(path.join(dir, RELEASE_MANIFEST)), signature = fs.readFileSync(path.join(dir, `${RELEASE_MANIFEST}${SIGNATURE_SUFFIX}`), 'utf8');
    const { manifest, keyId } = verifyReleaseManifest(new Uint8Array(bytes), signature, pins());
    if (manifest.release !== release()) fail(`The manifest is for ${manifest.release}, not ${release()}.`);
    const listed = manifest.files.map(f => f.name);
    for (const name of present) if (!listed.includes(name)) fail(`${name} is in the folder but not in the signed manifest.`);
    for (const file of manifest.files) {
      if (!present.includes(file.name)) fail(`${file.name} is in the signed manifest but missing.`);
      const digest = await hashFile(path.join(dir, file.name));
      if (digest.size !== file.size || digest.sha256 !== file.sha256 || digest.sha512 !== file.sha512) fail(`${file.name} doesn't match the signed manifest.`);
    }
    if (flags.has('--require-feeds')) verifyFeeds(dir, { manifest, keyId });
    console.log(`Verified ${manifest.files.length} files of ${manifest.release}, signed with key ${keyId}.`);
    break;
  }
  case 'install-manifest': {
    const appDir = path.resolve(flag('--app-dir')), seed = signingKey(), arch = flag('--arch');
    const bytes = await installManifestBytes(appDir, { release: release(), arch });
    const file = path.join(appDir, 'resources', INSTALL_MANIFEST);
    fs.writeFileSync(file, bytes, { flag: 'wx' });
    fs.writeFileSync(`${file}${SIGNATURE_SUFFIX}`, signDetached(bytes, seed, 'install-manifest'), { flag: 'wx' });
    console.log(`Signed the install manifest of ${path.basename(appDir)} (${JSON.parse(Buffer.from(bytes).toString('utf8')).entries.length} entries).`);
    break;
  }
  case 'verify-install': {
    const problem = await installProblem(path.resolve(flag('--app-dir')), pins(), { release: release(), arch: flags.get('--arch') });
    if (problem) fail(problem);
    console.log('The app matches its signed install manifest.');
    break;
  }
  default:
    fail('Commands: keygen, public-key, sign-release, verify-release, install-manifest, verify-install. See the top of this file.');
}
