/**
 * Release integrity: whether this copy of Kiln is a signed release, and whether an update is one (docs/KILN_CLOUD_RELEASE_TRUST.md).
 * No Electron here, and every way to look at the machine is passed in, so tests run it with generated keys, fake payloads and
 * stub platform probes. The desktop's main process wires the real probes (apps/desktop/release-trust.ts).
 *
 * - A release manifest (`kiln-release-manifest.json`) lists every file of one release with its size, SHA-256 and SHA-512 (the
 *   form electron-updater's latest*.yml uses). A detached signature (`.sig`) by an Ed25519 key pinned in the source
 *   (release-pins.ts) makes it trustworthy. An update is installed only if the manifest for its exact version verifies, the
 *   version is newer than the running one, every file electron-updater was offered is listed with the same hash, and the file on
 *   disk still matches right before it is installed.
 * - A Linux install manifest (`resources/kiln-release-files.json`, signed the same way while packaging) lists every file of the
 *   installed app, so a copy can check it is the one the release key signed (Linux has no code signature an OS checks).
 * - Electron's fuses (read from the binary) must turn off the ways another program could drive this process, and on macOS and
 *   Windows make Electron check app.asar against the hash in the signed binary.
 */
import nodeFs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { z } from 'zod';
import { newerVersion } from './service';

// In the packaged main process Electron's normal fs presents app.asar as a directory.
// Verify the physical archive, exactly as the Node packaging hook hashed it.
const fs: typeof nodeFs = process.versions.electron ? require('original-fs') : nodeFs;

export const RELEASE_PRODUCT = 'ai.kiln.workbench';
export const RELEASE_MANIFEST = 'kiln-release-manifest.json';
export const INSTALL_MANIFEST = 'kiln-release-files.json';
export const SIGNATURE_SUFFIX = '.sig';
/** Release assets are fetched from here and nowhere else, whatever app-update.yml (outside the signed archive) says. */
export const RELEASE_DOWNLOADS = 'https://github.com/waLLxAck/kiln/releases/download';
export const MANIFEST_MAX_BYTES = 4 * 1024 * 1024, SIGNATURE_MAX_BYTES = 4096;

/** Who may publish Kiln (release-pins.ts). */
export type ReleasePins = { manifestKeys: readonly string[]; windowsPublisher: string | null; windowsIssuer: string; macTeamId: string | null };
export class ReleaseTrustError extends Error { constructor(readonly code: string, message: string) { super(message); this.name = 'ReleaseTrustError'; } }
const refuse = (code: string, message: string): never => { throw new ReleaseTrustError(code, message); };

// ---------------------------------------------------------------------------------------------------------------------------
// Keys and detached signatures

export type SignedPurpose = 'release-manifest' | 'install-manifest';
const utf8 = (text: string) => new TextEncoder().encode(text);
/** What a key signs: a label naming the purpose, then the file's exact bytes. A signature for one purpose never passes as another. */
const signedMessage = (purpose: SignedPurpose, bytes: Uint8Array) => {
  const label = utf8(`kiln-release-signature/1\n${purpose}\n`), out = new Uint8Array(label.length + bytes.length);
  out.set(label); out.set(bytes, label.length); return out;
};
const base64Bytes = (text: string, length: number) => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  const bytes = new Uint8Array(Buffer.from(text, 'base64'));
  return bytes.length === length && Buffer.from(bytes).toString('base64') === text ? bytes : null;
};
/** A key's ID: the start of a hash of the public key, so a signature names the key it was made with and nobody chooses the name. */
export const keyIdOf = (publicKey: Uint8Array) => createHash('sha256').update('kiln-release-key/1\n').update(publicKey).digest('hex').slice(0, 16);
/** The pinned keys that are valid Ed25519 public keys, by ID. Anything else is ignored, so a mistyped pin trusts nothing. */
export function pinnedKeys(pins: Pick<ReleasePins, 'manifestKeys'>) {
  const keys = new Map<string, Uint8Array>();
  for (const pin of pins.manifestKeys) {
    const key = typeof pin === 'string' ? base64Bytes(pin, 32) : null;
    if (!key) continue;
    try {
      const point = ed25519.Point.fromBytes(key);
      if (!point.isSmallOrder() && point.isTorsionFree()) keys.set(keyIdOf(key), key);
    } catch { /* Not a point: trusts nothing. */ }
  }
  return keys;
}
/** The private key (a 32-byte Ed25519 seed, base64) as the signing tools take it from the environment. Never logged or echoed. */
export function parseSigningKey(text: string): Uint8Array {
  return base64Bytes(text.trim(), 32) ?? refuse('SIGNING_KEY_INVALID', 'The release signing key must be a 32-byte Ed25519 seed in base64.');
}
export const publicKeyOf = (seed: Uint8Array) => Buffer.from(ed25519.getPublicKey(seed)).toString('base64');
const signatureSchema = z.strictObject({ format: z.literal('kiln-release-signature'), version: z.literal(1), purpose: z.enum(['release-manifest', 'install-manifest']), keyId: z.string().regex(/^[a-f0-9]{16}$/), signature: z.string().max(200) });
/** A detached signature file's text for these bytes. */
export function signDetached(bytes: Uint8Array, seed: Uint8Array, purpose: SignedPurpose): string {
  const signature = ed25519.sign(signedMessage(purpose, bytes), seed);
  return `${JSON.stringify({ format: 'kiln-release-signature', version: 1, purpose, keyId: keyIdOf(ed25519.getPublicKey(seed)), signature: Buffer.from(signature).toString('base64') })}\n`;
}
/** The ID of the pinned key that signed these bytes for this purpose; throws when none did. */
export function verifyDetached(bytes: Uint8Array, signatureText: string, pins: Pick<ReleasePins, 'manifestKeys'>, purpose: SignedPurpose): string {
  const keys = pinnedKeys(pins);
  if (!keys.size) refuse('NO_RELEASE_KEY', 'This copy of Kiln has no release key pinned, so it can’t check a release’s signature.');
  let parsed: z.infer<typeof signatureSchema>;
  try { parsed = signatureSchema.parse(JSON.parse(signatureText)); } catch { return refuse('SIGNATURE_INVALID', 'The release signature is not in Kiln’s format.'); }
  if (parsed.purpose !== purpose) refuse('SIGNATURE_INVALID', 'The release signature was made for something else.');
  const key = keys.get(parsed.keyId) ?? refuse('SIGNATURE_UNTRUSTED', 'The release is signed with a key this copy of Kiln doesn’t trust.');
  const signature = base64Bytes(parsed.signature, 64);
  let valid = false;
  try { valid = Boolean(signature) && ed25519.verify(signature!, signedMessage(purpose, bytes), key, { zip215: false }); } catch { valid = false; }
  if (!valid) refuse('SIGNATURE_INVALID', 'The release signature doesn’t match its files.');
  return parsed.keyId;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Release manifests

const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const sha512Base64 = z.string().regex(/^[A-Za-z0-9+/]{86}==$/);
const version = z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/);
/** A release asset's name: no folders, no leading dot, nothing that changes meaning in a URL. */
const assetName = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/);
const releaseManifestSchema = z.strictObject({
  format: z.literal('kiln-release-manifest'), version: z.literal(1), product: z.literal(RELEASE_PRODUCT), release: version, channel: z.literal('signed'),
  commit: z.string().regex(/^(?:[a-f0-9]{40})?$/), createdAt: z.string().max(40),
  files: z.array(z.strictObject({ name: assetName, size: z.number().int().nonnegative().max(8 * 1024 ** 3), sha256: sha256Hex, sha512: sha512Base64 })).min(1).max(500),
});
export type ReleaseManifest = z.infer<typeof releaseManifestSchema>;
export type FileDigest = { size: number; sha256: string; sha512: string };
const codeUnitOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A release manifest's bytes for these files (name → digest). Sorted, one line, so the same release always signs the same bytes. */
export function releaseManifestBytes(fields: { release: string; commit?: string; createdAt?: string; files: Record<string, FileDigest> }): Uint8Array {
  const manifest = releaseManifestSchema.parse({
    format: 'kiln-release-manifest', version: 1, product: RELEASE_PRODUCT, release: fields.release, channel: 'signed', commit: fields.commit ?? '', createdAt: fields.createdAt ?? new Date().toISOString(),
    files: Object.keys(fields.files).sort(codeUnitOrder).map(name => ({ name, ...fields.files[name] })),
  });
  return utf8(`${JSON.stringify(manifest)}\n`);
}
/** The manifest, once its signature by a pinned key checks out and its contents are well formed. */
export function verifyReleaseManifest(bytes: Uint8Array, signatureText: string, pins: Pick<ReleasePins, 'manifestKeys'>): { manifest: ReleaseManifest; keyId: string } {
  if (bytes.length > MANIFEST_MAX_BYTES) refuse('MANIFEST_INVALID', 'The release manifest is too large.');
  const keyId = verifyDetached(bytes, signatureText, pins, 'release-manifest');
  let manifest: ReleaseManifest;
  try { manifest = releaseManifestSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); }
  catch { return refuse('MANIFEST_INVALID', 'The signed release manifest is not in Kiln’s format.'); }
  for (let i = 1; i < manifest.files.length; i++) if (codeUnitOrder(manifest.files[i - 1].name, manifest.files[i].name) >= 0) refuse('MANIFEST_INVALID', 'The release manifest lists a file twice or out of order.');
  return { manifest, keyId };
}

/** What electron-updater says it is about to download (its UpdateInfo, from latest*.yml). */
export type UpdateInfoLike = { version: string; files?: readonly { url: string; sha512?: string; size?: number }[]; path?: string; sha512?: string; packages?: unknown };
/** An update that checked out: its version and the exact files it may consist of. */
export type VerifiedUpdate = { version: string; keyId: string; files: (FileDigest & { name: string })[] };
const assetOf = (url: string) => {
  const last = url.split(/[?#]/)[0].split('/').pop() ?? '';
  try { return decodeURIComponent(last); } catch { return ''; }
};
/**
 * Whether the update electron-updater found is the signed release: the same version as the manifest, newer than the running copy,
 * and every file it lists (and its legacy single path) named in the manifest with the same SHA-512 and size.
 */
export function checkUpdateCandidate(info: UpdateInfoLike, signed: { manifest: ReleaseManifest; keyId: string }, current: string): VerifiedUpdate {
  const { manifest } = signed;
  if (!version.safeParse(info.version).success || info.version !== manifest.release) refuse('UPDATE_UNTRUSTED', 'The update’s version doesn’t match its signed release.');
  if (!newerVersion(info.version, current)) refuse('UPDATE_NOT_NEWER', `Kiln only installs a newer version than ${current}.`);
  // Kiln ships complete installers. An NSIS web package is a separate payload outside the files being verified.
  if (info.packages != null) refuse('UPDATE_UNTRUSTED', 'Kiln does not use web installers.');
  const offered = [...(info.files ?? []).map(f => ({ name: assetOf(f.url), sha512: f.sha512, size: f.size })), ...(info.path ? [{ name: assetOf(info.path), sha512: info.sha512, size: undefined }] : [])];
  if (!offered.length) refuse('UPDATE_UNTRUSTED', 'The update lists no files.');
  const files: VerifiedUpdate['files'] = [];
  for (const file of offered) {
    const listed = manifest.files.find(f => f.name === file.name);
    if (!listed || file.sha512 !== listed.sha512 || (file.size !== undefined && file.size !== listed.size)) refuse('UPDATE_UNTRUSTED', 'The update’s files don’t match its signed release.');
    if (!files.includes(listed!)) files.push(listed!);
  }
  return { version: info.version, keyId: signed.keyId, files };
}

/** SHA-256, SHA-512 and size of a regular file, read through one handle that is never a link. */
export async function hashFile(file: string): Promise<FileDigest> {
  const before = fs.lstatSync(file);
  if (!before.isFile()) refuse('UPDATE_UNTRUSTED', 'The downloaded update is not an ordinary file.');
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev) refuse('UPDATE_UNTRUSTED', 'The downloaded update changed while Kiln was checking it.');
    const sha256 = createHash('sha256'), sha512 = createHash('sha512'), buffer = Buffer.alloc(1024 * 1024);
    let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
      if (!bytesRead) break;
      sha256.update(buffer.subarray(0, bytesRead)); sha512.update(buffer.subarray(0, bytesRead)); size += bytesRead;
    }
    const after = await fs.promises.lstat(file);
    if (!after.isFile() || after.dev !== stat.dev || after.ino !== stat.ino || size !== stat.size || after.size !== size || after.mtimeMs !== stat.mtimeMs) {
      refuse('UPDATE_UNTRUSTED', 'The file changed while Kiln was checking it.');
    }
    return { size, sha256: sha256.digest('hex'), sha512: sha512.digest('base64') };
  } finally { await handle.close(); }
}
/** Throws unless the file is, byte for byte, one of the update's signed files. */
export async function verifyDownloadedFile(file: string, update: VerifiedUpdate) {
  const digest = await hashFile(file);
  if (!update.files.some(f => f.size === digest.size && f.sha512 === digest.sha512 && f.sha256 === digest.sha256)) refuse('UPDATE_UNTRUSTED', 'The downloaded update doesn’t match its signed release.');
}

/** A fetch that answers with bytes, refusing more than `max`. */
export type FetchBytes = (url: string, max: number) => Promise<Uint8Array>;
/** The checks a signed build makes on every update (packages/updates/github.ts). */
export type UpdateVerifier = {
  /** Before anything is downloaded: the update is the signed release and newer. */
  candidate(info: UpdateInfoLike): Promise<VerifiedUpdate>;
  /** After the download and again right before it is installed: the file is that release's, and the platform's signature agrees. */
  downloaded(file: string, update: VerifiedUpdate): Promise<void>;
};
/** A folder name is no proof of version. Require the exact published Windows payload and the usual platform check. */
export async function verifyFolderInstaller(file: string, release: string, verifier: UpdateVerifier) {
  const { size, sha512 } = await hashFile(file);
  const update = await verifier.candidate({ version: release, files: [{ url: `Kiln-Setup-${release}.exe`, size, sha512 }] });
  await verifier.downloaded(file, update);
}
/**
 * Verifies updates against the signed manifest of their version, fetched from the fixed GitHub release. `platformCheck` adds the
 * operating system's own check of a downloaded installer (Authenticode and the pinned publisher on Windows).
 */
export function manifestUpdateVerifier(options: { current: string; pins: ReleasePins; fetchBytes: FetchBytes; platform?: NodeJS.Platform; platformCheck?: (file: string) => Promise<void> }): UpdateVerifier {
  return {
    async candidate(info) {
      if (!version.safeParse(info?.version).success) refuse('UPDATE_UNTRUSTED', 'The update has no valid version.');
      if (!pinnedKeys(options.pins).size) refuse('NO_RELEASE_KEY', 'This copy of Kiln has no release key pinned, so it doesn’t install updates itself. Download new versions from the releases page.');
      const missing = options.platform && pinsProblem(options.pins, options.platform);
      if (missing) refuse('UPDATE_UNTRUSTED', missing);
      const base = `${RELEASE_DOWNLOADS}/v${info.version}/${RELEASE_MANIFEST}`;
      const [bytes, signature] = await Promise.all([options.fetchBytes(base, MANIFEST_MAX_BYTES), options.fetchBytes(`${base}${SIGNATURE_SUFFIX}`, SIGNATURE_MAX_BYTES)]);
      return checkUpdateCandidate(info, verifyReleaseManifest(bytes, new TextDecoder().decode(signature), options.pins), options.current);
    },
    async downloaded(file, update) {
      if (!newerVersion(update.version, options.current)) refuse('UPDATE_NOT_NEWER', `Kiln only installs a newer version than ${options.current}.`);
      await verifyDownloadedFile(file, update);
      await options.platformCheck?.(file);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Linux install manifests

/**
 * Files electron-builder writes into an app's resources after it is packed: the update feed, the package type and the .deb's
 * AppArmor profile. They are outside the manifest; none can make Kiln run other code or accept an unsigned update (updates are
 * checked against the signed release manifest, fetched from Kiln's own releases whatever the feed names).
 */
export const LATE_FILES = new Set(['resources/app-update.yml', 'resources/package-type', 'resources/apparmor-profile']);
const MANIFEST_PATHS = new Set([`resources/${INSTALL_MANIFEST}`, `resources/${INSTALL_MANIFEST}${SIGNATURE_SUFFIX}`]);
const relativePath = z.string().min(1).max(500).refine(p => !p.startsWith('/') && p.split('/').every(part => part && part !== '.' && part !== '..'));
const installManifestSchema = z.strictObject({
  format: z.literal('kiln-install-manifest'), version: z.literal(1), product: z.literal(RELEASE_PRODUCT), release: version, platform: z.literal('linux'), arch: z.string().regex(/^[a-z0-9_]{1,20}$/),
  entries: z.array(z.union([
    z.strictObject({ path: relativePath, type: z.literal('file'), size: z.number().int().nonnegative(), sha256: sha256Hex }),
    z.strictObject({ path: relativePath, type: z.literal('link'), target: z.string().min(1).max(1000) }),
    z.strictObject({ path: relativePath, type: z.literal('dir') }),
  ])).max(50_000),
});
export type InstallManifest = z.infer<typeof installManifestSchema>;
type Entry = InstallManifest['entries'][number];
/** Every file, link and folder under an app folder, by path, in code-unit order. Nothing is followed. */
async function walk(root: string): Promise<Map<string, { type: 'file' | 'link' | 'dir' | 'other'; full: string; size: number }>> {
  const out = new Map<string, { type: 'file' | 'link' | 'dir' | 'other'; full: string; size: number }>();
  const visit = async (folder: string, relative: string) => {
    const names = (await fs.promises.readdir(folder)).sort(codeUnitOrder);
    for (const name of names) {
      const full = path.join(folder, name), rel = relative ? `${relative}/${name}` : name, stat = await fs.promises.lstat(full);
      const type = stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other';
      out.set(rel, { type, full, size: stat.size });
      if (type === 'dir') await visit(full, rel);
    }
  };
  await visit(root, '');
  return out;
}
/** The install manifest for an unpacked Linux app (electron-builder's appOutDir), after its fuses are set. */
export async function installManifestBytes(appDir: string, fields: { release: string; arch: string }): Promise<Uint8Array> {
  const entries: Entry[] = [];
  for (const [rel, entry] of await walk(appDir)) {
    if (MANIFEST_PATHS.has(rel) || LATE_FILES.has(rel)) continue;
    if (entry.type === 'other') refuse('INSTALL_INVALID', `A special file is in the app: ${rel}`);
    if (entry.type === 'dir') entries.push({ path: rel, type: 'dir' });
    else if (entry.type === 'link') entries.push({ path: rel, type: 'link', target: await fs.promises.readlink(entry.full) });
    else { const digest = await hashFile(entry.full); entries.push({ path: rel, type: 'file', size: digest.size, sha256: digest.sha256 }); }
  }
  const manifest = installManifestSchema.parse({ format: 'kiln-install-manifest', version: 1, product: RELEASE_PRODUCT, release: fields.release, platform: 'linux', arch: fields.arch, entries });
  return utf8(`${JSON.stringify(manifest)}\n`);
}
/** Reads at most `max` bytes of a regular file that is not a link; null when it isn't there. */
async function readSmall(file: string, max: number): Promise<Uint8Array | null> {
  let stat: nodeFs.Stats;
  try { stat = await fs.promises.lstat(file); } catch { return null; }
  if (!stat.isFile() || stat.size > max) refuse('INSTALL_INVALID', 'The install manifest is not an ordinary file of a sensible size.');
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try { const buffer = Buffer.alloc(max + 1); const { bytesRead } = await handle.read(buffer, 0, max + 1, 0); if (bytesRead > max) refuse('INSTALL_INVALID', 'The install manifest is too large.'); return new Uint8Array(buffer.subarray(0, bytesRead)); }
  finally { await handle.close(); }
}
/**
 * Null when the app folder is exactly what the release key signed for this version: every listed file with its hash, every
 * link with its target, every folder, and nothing else except the late files. Otherwise why not.
 */
export async function installProblem(appDir: string, pins: Pick<ReleasePins, 'manifestKeys'>, expect: { release: string; arch?: string }): Promise<string | null> {
  const manifestFile = path.join(appDir, 'resources', INSTALL_MANIFEST);
  const bytes = await readSmall(manifestFile, 16 * 1024 * 1024), signature = await readSmall(`${manifestFile}${SIGNATURE_SUFFIX}`, SIGNATURE_MAX_BYTES);
  if (!bytes || !signature) return 'This copy has no signed list of its files.';
  try { verifyDetached(bytes, new TextDecoder().decode(signature), pins, 'install-manifest'); }
  catch (error) { return error instanceof ReleaseTrustError ? error.message : 'Its signed list of files could not be checked.'; }
  let manifest: InstallManifest;
  try { manifest = installManifestSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); } catch { return 'Its signed list of files is not in Kiln’s format.'; }
  if (manifest.release !== expect.release || (expect.arch && manifest.arch !== expect.arch)) return 'Its signed list of files belongs to another version.';
  const present = await walk(appDir), listed = new Set<string>();
  for (const entry of manifest.entries) {
    listed.add(entry.path);
    const found = present.get(entry.path);
    if (!found || found.type !== entry.type) return 'A file of this copy is missing or was replaced.';
    if (entry.type === 'link' && await fs.promises.readlink(found.full) !== entry.target) return 'A link in this copy points somewhere else.';
    if (entry.type === 'file') {
      if (found.size !== entry.size) return 'A file of this copy was changed.';
      if ((await hashFile(found.full)).sha256 !== entry.sha256) return 'A file of this copy was changed.';
    }
  }
  for (const [rel, entry] of present) {
    if (listed.has(rel) || MANIFEST_PATHS.has(rel)) continue;
    if (LATE_FILES.has(rel) && entry.type === 'file' && entry.size <= 64 * 1024) continue;
    return 'This copy holds a file its release didn’t.';
  }
  return null;
}
/**
 * Null when nobody but root can change the app folder: it, every folder above it and everything in it belong to root and no
 * group or other user may write them. A copy the person's own programs can change (an AppImage, a tar.gz, a user folder) can't
 * show it is still the release, whatever its files hold now.
 */
export async function rootOwnedProblem(appDir: string, stat: (file: string) => Promise<{ uid: number; mode: number; link: boolean }> = async file => { const s = await fs.promises.lstat(file); return { uid: s.uid, mode: s.mode, link: s.isSymbolicLink() }; }): Promise<string | null> {
  const resolved = path.resolve(appDir);
  for (let folder = resolved; ; folder = path.dirname(folder)) {
    const s = await stat(folder);
    if (s.link || s.uid !== 0 || (s.mode & 0o022)) return 'Kiln’s folder, or a folder above it, can be changed without administrator rights.';
    if (path.dirname(folder) === folder) break;
  }
  for (const [, entry] of await walk(resolved)) {
    const s = await stat(entry.full);
    if (s.uid !== 0 || (!s.link && (s.mode & 0o022))) return 'A file in Kiln’s folder can be changed without administrator rights.';
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Electron fuses

/** @electron/fuses' sentinel: the fuse wire follows it in the Electron binary (one byte version, one byte length, then the fuses). */
export const FUSE_SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';
/** Indexes in the V1 wire (@electron/fuses `FuseV1Options`). */
export const FUSE = { runAsNode: 0, cookieEncryption: 1, nodeOptions: 2, nodeCliInspect: 3, asarIntegrity: 4, onlyLoadAppFromAsar: 5 } as const;
const ON = 0x31, OFF = 0x30, REMOVED = 0x72;
export type FuseWire = { version: number; fuses: number[] };
/** The fuse wire in a binary's bytes. */
export function parseFuseWire(bytes: Uint8Array): FuseWire {
  const at = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(FUSE_SENTINEL, 0, 'latin1');
  if (at < 0) refuse('FUSES_UNKNOWN', 'Kiln couldn’t find Electron’s fuses in its own program.');
  const start = at + FUSE_SENTINEL.length, length = bytes[start + 1];
  if (start + 2 > bytes.length || start + 2 + length > bytes.length) refuse('FUSES_UNKNOWN', 'Electron’s fuses in Kiln’s program are cut short.');
  return { version: bytes[start], fuses: Array.from(bytes.subarray(start + 2, start + 2 + length)) };
}
/** The fuse wire of an Electron binary on disk (the first, as @electron/fuses reads it), read in pieces. */
export async function readFuseWire(file: string): Promise<FuseWire> {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY);
  try {
    const chunk = 4 * 1024 * 1024, overlap = FUSE_SENTINEL.length + 2 + 255, buffer = Buffer.alloc(chunk + overlap);
    let position = 0, carried = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, carried, chunk, position);
      const filled = carried + bytesRead;
      const at = buffer.subarray(0, filled).indexOf(FUSE_SENTINEL, 0, 'latin1');
      if (at >= 0 && at + FUSE_SENTINEL.length + 2 <= filled) {
        const tail = Buffer.alloc(FUSE_SENTINEL.length + 2 + 255);
        const { bytesRead: got } = await handle.read(tail, 0, tail.length, position - carried + at);
        return parseFuseWire(tail.subarray(0, got));
      }
      if (!bytesRead) return refuse('FUSES_UNKNOWN', 'Kiln couldn’t find Electron’s fuses in its own program.');
      position += bytesRead;
      carried = Math.min(overlap, filled);
      buffer.copy(buffer, 0, filled - carried, filled);
    }
  } finally { await handle.close(); }
}
/**
 * Null when the fuses disable general Node execution, NODE_OPTIONS and --inspect and enforce archive loading.
 * On macOS and Windows Electron must also check the archive against the hash in the signed program.
 */
export function fuseProblem(wire: FuseWire, platform: NodeJS.Platform): string | null {
  if (wire.version !== 1) return 'Kiln’s program has fuses of an unknown kind.';
  const state = (index: number) => wire.fuses[index];
  const off = (index: number) => state(index) === OFF || state(index) === REMOVED;
  if (state(FUSE.runAsNode) !== OFF) return 'This copy of Kiln hasn’t disabled Electron’s RunAsNode mode.';
  if (!off(FUSE.nodeOptions) || !off(FUSE.nodeCliInspect)) return 'This copy of Kiln lets other programs attach to it (NODE_OPTIONS or --inspect).';
  if (state(FUSE.onlyLoadAppFromAsar) !== ON) return 'This copy of Kiln may load code from outside its archive.';
  if ((platform === 'darwin' || platform === 'win32') && state(FUSE.asarIntegrity) !== ON) return 'This copy of Kiln doesn’t check its archive against its signature.';
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Whether this copy may accept Kiln Cloud remote writes

export type TrustDecision = { allowed: boolean; reason: string };
/** What the evaluation looks at, passed in so tests stub each one. apps/desktop/release-trust.ts gives the real ones. */
export type TrustProbes = {
  platform: NodeJS.Platform;
  packaged: boolean;
  /** app.getAppPath(): Kiln's code must come from its archive. */
  appPath: string;
  /** The release channel recorded in the packaged package.json (`kilnRelease.channel`), or null. */
  channel: () => Promise<string | null> | string | null;
  pins: ReleasePins;
  /** A switch this process was started with that lets another program drive it (remote debugging, an inspector), or null. */
  debugging: () => string | null;
  fuses: () => Promise<FuseWire>;
  /** The operating system's own check of the running app and its publisher (macOS, Windows) or the signed install (Linux). */
  platformCheck: () => Promise<string | null>;
};
const SYNC_STILL_WORKS = 'Syncing from this machine still works.';
/** The platform's pinned identity, or why it has none. */
export function pinsProblem(pins: ReleasePins, platform: NodeJS.Platform): string | null {
  if (!pinnedKeys(pins).size) return 'This build has no release key pinned, so it can’t check its updates.';
  if (platform === 'darwin' && !(typeof pins.macTeamId === 'string' && /^[A-Z0-9]{10}$/.test(pins.macTeamId))) return 'This build has no Apple Developer team pinned.';
  if (platform === 'win32' && !(typeof pins.windowsPublisher === 'string' && /^CN=.+/.test(pins.windowsPublisher))) return 'This build has no Windows publisher pinned.';
  return null;
}
/**
 * Whether this running copy of Kiln is a signed release that may accept Kiln Cloud remote writes, and why. Refuses unless every
 * check passes; an error in any check refuses too. Development, unsigned and unconfigured builds always refuse.
 */
export async function evaluateRemoteWriteTrust(probes: TrustProbes): Promise<TrustDecision> {
  const no = (reason: string): TrustDecision => ({ allowed: false, reason: `${reason} ${SYNC_STILL_WORKS}` });
  try {
    if (!['darwin', 'win32', 'linux'].includes(probes.platform)) return no('Remote installs need a signed Kiln release for macOS, Windows or Linux.');
    if (!probes.packaged) return no('This is a development copy of Kiln: remote installs need a signed release.');
    if (await probes.channel() !== 'signed') return no('This copy of Kiln isn’t a signed release build, so it doesn’t accept remote installs.');
    const pins = pinsProblem(probes.pins, probes.platform);
    if (pins) return no(pins);
    if (path.basename(probes.appPath) !== 'app.asar') return no('Kiln isn’t running from its packaged archive.');
    const debugging = probes.debugging();
    if (debugging) return no(`Kiln was started with ${debugging}, which lets another program control it.`);
    const fuses = fuseProblem(await probes.fuses(), probes.platform);
    if (fuses) return no(fuses);
    const platform = await probes.platformCheck();
    if (platform) return no(platform);
    return { allowed: true, reason: probes.platform === 'linux' ? 'Signed Kiln release, installed by the system package and unchanged.' : 'Signed Kiln release from the pinned publisher, checked by the operating system.' };
  } catch (error) {
    return no(`Kiln couldn’t check this copy’s signature${error instanceof ReleaseTrustError ? `: ${error.message}` : '.'}`);
  }
}
