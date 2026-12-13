/**
 * Portable skill bundles for Kiln Cloud: one approved skill revision, frozen exactly, in a strict versioned encoding, and sealed
 * on the device with the account's library key. The server only ever stores the ciphertext; a separately signed outer release
 * manifest (another module) names the item, the revision and `ciphertextDigest`.
 *
 * Plain bundle, version 1 (`encodeBundle`):
 *
 *     "KLNB" | 0x01 | u32 BE manifest length | manifest | file bytes, in manifest order
 *
 * The manifest is the canonical JSON (protocol/cloud.ts `canonical`) of the bundle's metadata and SKILL.md text, with each
 * bundled file as `{ path, size, sha256 }` in code-unit order. Decoding refuses anything a correct encoder would not produce:
 * another magic or version, a manifest that is not exactly canonical (whitespace, duplicate or unknown keys, invalid UTF-8),
 * files out of order, sizes or digests that do not match, and trailing bytes. Then the bundle is validated like any other
 * (`validateBundle`): portable, safe file names, within Kiln's limits, and the Kiln revision hash and the rendered digest
 * recomputed. Raw file bytes keep a 25 MiB attachment at 25 MiB rather than a third larger.
 *
 * Sealed bundle, version 1 (`sealBundle`):
 *
 *     "KLNC" | 0x01 | salt (32 random bytes) | nonce (12 random bytes) | AES-256-GCM ciphertext | tag (16)
 *
 * The key is HKDF-SHA256 of the 32-byte library key with the bundle's own random salt and a bundle-only label, so it is never the
 * key that encrypts inventories and profiles, and nonces never repeat under one key. The additional data is the header plus a
 * label naming the purpose and the canonical context (account, item key, release, key generation): a ciphertext moved to another
 * account, item, release or generation does not open.
 *
 * The protocol has not had an independent review yet; docs/KILN_CLOUD_PLAN.md requires one before real user content.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { canonical, CLOUD_PROTOCOL, fromBase64Url, isBase64UrlOf, utf8, type CanonicalValue } from '../protocol/cloud';
import { MAX_ATTACHMENT_BASE64_LENGTH } from '../protocol/limits';
import { authoringSchema, type Authoring } from '../protocol/schema';
import { WorkbenchError, invariant } from '../domain/errors';
import { revisionHash, skillName } from '../domain/content';
import { codeUnitOrder, fileProblems, nonportableReason, PORTABLE_LIMITS, privateMaterial, renderedDigest } from '../domain/portable';
import { portableSource, shareableAuthoring } from '../domain/privacy';

export const BUNDLE_FORMAT = 'kiln-cloud-bundle';
export const BUNDLE_VERSION = 1;
const PLAIN_MAGIC = 'KLNB', SEALED_MAGIC = 'KLNC';
const PLAIN_HEADER = 9, SALT = 32, NONCE = 12, TAG = 16, SEALED_HEADER = 4 + 1 + SALT + NONCE;

export const BUNDLE_LIMITS = {
  /** Canonical manifest: 2,000,000 characters of SKILL.md, escaped in the worst case, plus metadata and the file list. */
  manifestBytes: 16 * 1024 * 1024,
  plainBytes: PLAIN_HEADER + 16 * 1024 * 1024 + PORTABLE_LIMITS.bytes,
  sealedBytes: SEALED_HEADER + PLAIN_HEADER + 16 * 1024 * 1024 + PORTABLE_LIMITS.bytes + TAG,
} as const;

const hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const ref32 = z.string().regex(/^[a-f0-9]{32}$/);
/** Lowercase, as Kiln writes item IDs; the same in every clone. */
const itemId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const skillNameSchema = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const metadata = {
  format: z.literal(BUNDLE_FORMAT),
  version: z.literal(BUNDLE_VERSION),
  /** The library's identity (domain/library-identity.ts), never a path. */
  library: ref32,
  item: itemId,
  kind: z.literal('skill'),
  /** SKILL.md's `name`: the folder it installs under. */
  name: skillNameSchema,
  /** Kiln's revision hash version (protocol/revision.ts): 2 includes the description, 1 does not. */
  hashVersion: z.union([z.literal(1), z.literal(2)]),
  revision: hex64,
  /** Digest of the files a deployment writes (SKILL.md and the bundled files), as installed copies hash. */
  rendered: hex64,
};
const authoredFields = {
  title: z.string().min(1).max(160),
  description: z.string().max(600),
  tags: z.array(z.string().min(1).max(60)).max(30),
  collection: z.string().max(1000),
  source: z.string().max(2000),
  licence: z.string().max(200),
  content: z.string().max(PORTABLE_LIMITS.contentChars),
};

/** A bundle in memory: Kiln's own representation, with bundled files as base64 like a revision's. JSON-safe. */
export const portableBundleSchema = z.strictObject({
  ...metadata,
  authoring: z.strictObject({ ...authoredFields, files: z.record(z.string(), z.string().max(MAX_ATTACHMENT_BASE64_LENGTH)) }),
});
export type PortableBundle = z.infer<typeof portableBundleSchema>;
const manifestSchema = z.strictObject({
  ...metadata, ...authoredFields,
  files: z.array(z.strictObject({ path: z.string().min(1).max(239), size: z.number().int().nonnegative().max(PORTABLE_LIMITS.bytes), sha256: hex64 })).max(PORTABLE_LIMITS.files),
});

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const issue = (error: unknown) => error instanceof z.ZodError ? error.issues.slice(0, 3).map(i => `${i.path.join('.') || 'bundle'}: ${i.message}`).join('; ') : String(error);
/** The values Kiln hashes, in Kiln's own form: what `authoringSchema` would store. */
const authoringOf = (bundle: PortableBundle): Authoring => ({ ...bundle.authoring, kind: 'skill' });

/**
 * Checks a bundle in memory as a receiver must, whatever produced it: the exact shape (unknown fields refused), Kiln's normal
 * form, safe portable file names within the limits, nothing private, and the revision hash, rendered digest and skill name
 * recomputed from the content. Returns the bundle as parsed; throws a WorkbenchError naming the first problem.
 */
export function validateBundle(value: unknown): PortableBundle {
  let bundle: PortableBundle;
  try { bundle = portableBundleSchema.parse(value); }
  catch (error) { throw new WorkbenchError('BUNDLE_INVALID', `This is not a Kiln skill bundle: ${issue(error)}`); }
  const authoring = authoringOf(bundle);
  // Normal form: exactly what Kiln stores (trimmed title, description and tags), so the same revision has one encoding.
  let normal: Authoring;
  try { normal = authoringSchema.parse(authoring); } catch (error) { throw new WorkbenchError('BUNDLE_INVALID', `This bundle’s values are not valid Kiln values: ${issue(error)}`); }
  const fields = ['title', 'description', 'collection', 'source', 'licence', 'content'] as const;
  invariant(fields.every(f => normal[f] === authoring[f]) && normal.tags.length === authoring.tags.length && normal.tags.every((t, i) => t === authoring.tags[i]), 'BUNDLE_INVALID', 'This bundle’s values are not in the form Kiln stores them.');
  const problems = fileProblems(authoring.files);
  invariant(!problems.length, 'BUNDLE_UNSAFE', `This bundle has unsafe files: ${problems.slice(0, 5).map(p => p.path ? `${p.path} (${p.message})` : p.message).join('; ')}`);
  const nonportable = Object.keys(authoring.files).filter(name => nonportableReason(name));
  invariant(!nonportable.length, 'BUNDLE_NOT_PORTABLE', `This bundle holds files that never leave a machine: ${nonportable.slice(0, 5).join(', ')}`);
  // Kiln's own secrets (a recovery key), by their bytes in SKILL.md, the metadata or any file: never sealed, never accepted.
  const secrets = privateMaterial(authoring.content, authoring.files, authoring);
  invariant(!secrets.length, 'BUNDLE_NOT_PORTABLE', `This bundle holds a ${secrets[0]?.label} (${secrets.slice(0, 5).map(f => f.path).join(', ')}), which never leaves a machine.`);
  const shared = shareableAuthoring(authoring);
  invariant(portableSource(authoring.source) === authoring.source && shared.source === authoring.source && shared.description === authoring.description, 'BUNDLE_NOT_PORTABLE', 'This bundle names a place on a machine.');
  let name = ''; try { name = skillName({ content: authoring.content } as Parameters<typeof skillName>[0]); } catch { /* Unreadable frontmatter: no name. */ }
  invariant(name === bundle.name, 'BUNDLE_TAMPERED', 'The bundle’s skill name does not match its SKILL.md.');
  invariant(revisionHash(authoring, bundle.hashVersion) === bundle.revision, 'BUNDLE_TAMPERED', 'The bundle’s content does not match its revision.');
  invariant(renderedDigest(authoring.content, authoring.files) === bundle.rendered, 'BUNDLE_TAMPERED', 'The bundle’s files do not match their digest.');
  return bundle;
}

/** The bundle's canonical bytes. Validates first: an invalid bundle is never encoded, so never sealed. */
export function encodeBundle(value: PortableBundle): Uint8Array {
  const bundle = validateBundle(value);
  const { authoring: { files, ...authored }, ...head } = bundle;
  const paths = Object.keys(files).sort(codeUnitOrder), blobs = paths.map(p => Buffer.from(files[p], 'base64'));
  const manifest = { ...head, ...authored, files: paths.map((p, i) => ({ path: p, size: blobs[i].length, sha256: sha256(blobs[i]) })) };
  const text = Buffer.from(utf8(canonical(manifest as CanonicalValue)));
  invariant(text.length <= BUNDLE_LIMITS.manifestBytes, 'BUNDLE_TOO_LARGE', 'This skill’s text is too large for a bundle.');
  const header = Buffer.alloc(PLAIN_HEADER);
  header.write(PLAIN_MAGIC, 0, 'ascii'); header[4] = BUNDLE_VERSION; header.writeUInt32BE(text.length, 5);
  return new Uint8Array(Buffer.concat([header, text, ...blobs]));
}

/** A bundle from its canonical bytes, refusing anything a correct encoder would not have written, then validated. */
export function decodeBundle(input: Uint8Array): PortableBundle {
  invariant(input instanceof Uint8Array, 'BUNDLE_INVALID', 'A bundle is bytes.');
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  invariant(bytes.length <= BUNDLE_LIMITS.plainBytes, 'BUNDLE_TOO_LARGE', 'This bundle is larger than Kiln allows.');
  invariant(bytes.length >= PLAIN_HEADER && bytes.toString('ascii', 0, 4) === PLAIN_MAGIC, 'BUNDLE_INVALID', 'This is not a Kiln skill bundle.');
  invariant(bytes[4] === BUNDLE_VERSION, 'BUNDLE_VERSION_UNSUPPORTED', 'This bundle was made by a newer version of Kiln. Update Kiln to receive it.');
  const length = bytes.readUInt32BE(5);
  invariant(length <= BUNDLE_LIMITS.manifestBytes && PLAIN_HEADER + length <= bytes.length, 'BUNDLE_INVALID', 'The bundle’s manifest is cut short.');
  const raw = bytes.subarray(PLAIN_HEADER, PLAIN_HEADER + length);
  let text: string, parsed: unknown;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw); parsed = JSON.parse(text); }
  catch { throw new WorkbenchError('BUNDLE_INVALID', 'The bundle’s manifest is not valid JSON text.'); }
  let manifest: z.infer<typeof manifestSchema>;
  try { manifest = manifestSchema.parse(parsed); } catch (error) { throw new WorkbenchError('BUNDLE_INVALID', `This is not a Kiln skill bundle: ${issue(error)}`); }
  let same = false; try { same = canonical(parsed as CanonicalValue) === text; } catch { /* Not canonical JSON at all. */ }
  invariant(same, 'BUNDLE_INVALID', 'The bundle’s manifest is not in canonical form.');
  const total = manifest.files.reduce((sum, f) => sum + f.size, 0);
  invariant(total <= PORTABLE_LIMITS.bytes, 'BUNDLE_TOO_LARGE', 'A portable skill’s files are limited to 25 MiB.');
  invariant(PLAIN_HEADER + length + total === bytes.length, 'BUNDLE_INVALID', 'The bundle’s files do not match its manifest (missing or extra bytes).');
  const entries: [string, string][] = [];
  let offset = PLAIN_HEADER + length;
  for (let i = 0; i < manifest.files.length; i++) {
    const file = manifest.files[i];
    invariant(i === 0 || codeUnitOrder(manifest.files[i - 1].path, file.path) < 0, 'BUNDLE_INVALID', 'The bundle’s files are not in canonical order.');
    const blob = bytes.subarray(offset, offset + file.size); offset += file.size;
    invariant(sha256(blob) === file.sha256, 'BUNDLE_TAMPERED', `The bundled file ${file.path} does not match its digest.`);
    entries.push([file.path, blob.toString('base64')]);
  }
  const { files: _files, format, version, library, item, kind, name, hashVersion, revision, rendered, ...authored } = manifest;
  return validateBundle({ format, version, library, item, kind, name, hashVersion, revision, rendered, authoring: { ...authored, files: Object.fromEntries(entries) } });
}

/** SHA-256 of the bundle's canonical bytes: the same for the same revision of the same item in the same library, on any machine. */
export const bundleDigest = (bundle: PortableBundle) => sha256(encodeBundle(bundle));
/** SHA-256 of a sealed bundle, for the outer release manifest. */
export const ciphertextDigest = (ciphertext: Uint8Array) => sha256(ciphertext);
/** A suggested opaque key for an item in the account catalog: names no title or path. */
export const bundleItemKey = (library: string, item: string) => sha256(`kiln-cloud-item/1\n${ref32.parse(library)}\n${itemId.parse(item)}`).slice(0, 32);
/**
 * Throws unless the opened bundle is the one the signed release manifest describes. Every field given is compared (other fields,
 * such as the manifest's own schema version, are ignored), so a release's whole signed revision record can be passed as is.
 */
export function expectBundle(bundle: PortableBundle, expected: Partial<Pick<PortableBundle, 'library' | 'item' | 'revision' | 'rendered' | 'name' | 'hashVersion'>> & { title?: string }) {
  for (const key of ['library', 'item', 'revision', 'rendered', 'name', 'hashVersion'] as const) {
    invariant(expected[key] === undefined || expected[key] === bundle[key], 'BUNDLE_MISMATCH', `The bundle is not the release it was published as (${key} differs).`);
  }
  invariant(expected.title === undefined || expected.title === bundle.authoring.title, 'BUNDLE_MISMATCH', 'The bundle is not the release it was published as (title differs).');
  return bundle;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Sealing

export type BundleContext = { accountId: string; itemKey: string; releaseId: string; keyGeneration: number };
const opaque = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const contextSchema = z.strictObject({ accountId: opaque, itemKey: opaque, releaseId: opaque, keyGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
function parseContext(context: BundleContext) {
  try { return contextSchema.parse(context); }
  catch (error) { throw new WorkbenchError('BUNDLE_CONTEXT_INVALID', `The bundle’s release context is incomplete: ${issue(error)}`); }
}
function bundleKey(libraryKey: string, salt: Uint8Array) {
  invariant(isBase64UrlOf(libraryKey, 32), 'BUNDLE_KEY_INVALID', 'The library key is not a 32-byte key.');
  return Buffer.from(hkdfSync('sha256', fromBase64Url(libraryKey), salt, utf8(`kiln-cloud/${CLOUD_PROTOCOL} bundle-key`), 32));
}
const additionalData = (header: Uint8Array, context: BundleContext) =>
  Buffer.concat([header, utf8(`kiln-cloud/${CLOUD_PROTOCOL} bundle ${canonical({ ...context, version: BUNDLE_VERSION })}`)]);

/** Encrypts a validated bundle with the library key for one release. Fresh random salt and nonce every time. */
export function sealBundle(bundle: PortableBundle, libraryKey: string, context: BundleContext): Uint8Array {
  const ctx = parseContext(context), plain = encodeBundle(bundle);
  const salt = randomBytes(SALT), nonce = randomBytes(NONCE);
  const header = Buffer.concat([Buffer.from(SEALED_MAGIC, 'ascii'), Buffer.from([BUNDLE_VERSION]), salt, nonce]);
  const cipher = createCipheriv('aes-256-gcm', bundleKey(libraryKey, salt), nonce, { authTagLength: TAG });
  cipher.setAAD(additionalData(header, ctx));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return new Uint8Array(Buffer.concat([header, body, cipher.getAuthTag()]));
}

/** Decrypts and authenticates a sealed bundle for exactly this release, then decodes and validates it. */
export function openBundle(ciphertext: Uint8Array, libraryKey: string, context: BundleContext): PortableBundle {
  const ctx = parseContext(context);
  invariant(ciphertext instanceof Uint8Array, 'BUNDLE_INVALID', 'A sealed bundle is bytes.');
  const bytes = Buffer.from(ciphertext.buffer, ciphertext.byteOffset, ciphertext.byteLength);
  invariant(bytes.length <= BUNDLE_LIMITS.sealedBytes, 'BUNDLE_TOO_LARGE', 'This bundle is larger than Kiln allows.');
  invariant(bytes.length >= SEALED_HEADER + TAG && bytes.toString('ascii', 0, 4) === SEALED_MAGIC, 'BUNDLE_INVALID', 'This is not a sealed Kiln skill bundle.');
  invariant(bytes[4] === BUNDLE_VERSION, 'BUNDLE_VERSION_UNSUPPORTED', 'This bundle was sealed by a newer version of Kiln. Update Kiln to receive it.');
  const header = bytes.subarray(0, SEALED_HEADER), salt = bytes.subarray(5, 5 + SALT), nonce = bytes.subarray(5 + SALT, SEALED_HEADER);
  const key = bundleKey(libraryKey, salt);
  let plain: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG });
    decipher.setAAD(additionalData(header, ctx)); decipher.setAuthTag(bytes.subarray(bytes.length - TAG));
    plain = Buffer.concat([decipher.update(bytes.subarray(SEALED_HEADER, bytes.length - TAG)), decipher.final()]);
  } catch { throw new WorkbenchError('BUNDLE_DECRYPT_FAILED', 'This bundle can’t be opened with this library key for this release. It was changed, or it belongs to another account, item, release or key generation.'); }
  return decodeBundle(new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength));
}
