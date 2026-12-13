/**
 * Kiln Cloud guest sharing, protocol version 1 (docs/KILN_CLOUD_SHARING.md): a private, expiring link to one exact approved skill
 * revision, opened without a Kiln account. Shared byte for byte by the Convex functions (convex/shares.ts), the desktop
 * (packages/cloud/sharing.ts) and the guest page in a browser (apps/account/share), so it uses no Node-only API: SHA-256 through
 * @noble/hashes, encryption through Web Crypto (`crypto.subtle`, in Node 22, Electron, Convex and every current browser).
 *
 * A link is `<account site>/share/#k1.<capability>.<key>`. Both secrets are 32 independent random bytes and live only in the
 * fragment, which browsers never send to a server:
 * - the **read capability** is what a guest shows Kiln Cloud to fetch the encrypted snapshot. The server stores only its
 *   verifier (`capabilityVerifier`, SHA-256), never the capability itself;
 * - the **key** decrypts the snapshot. It never reaches Kiln Cloud in any form.
 *
 * The snapshot is an independent copy of one skill revision (`SharedSkill`): no account, library, item or revision identity, no
 * collection and no path. It is encoded strictly (`encodeSharedSkill`) and sealed with AES-256-GCM under a key derived from the
 * link's key (`sealShare`), bound to the capability's verifier, so a ciphertext served under another link does not open.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { canonical, enrollmentCodeFrom, fromBase64Url, normaliseCode, sameCode, sha256Hex, toBase64Url, utf8, type CanonicalValue } from './cloud';
import { PORTABLE_FILE_COUNT, pathProblems } from '../domain/portable-paths';

export const SHARE_PROTOCOL = 1;
const MiB = 1024 * 1024, HOUR = 60 * 60_000, DAY = 24 * HOUR;

export const SHARE_LIMITS = {
  /** Ciphertext travels and is stored in parts of this size (the last one shorter), like releases. */
  partBytes: 4 * MiB,
  /** The largest sealed snapshot: 16 MiB of manifest (SKILL.md escaped at worst) and 25 MiB of files, plus framing. */
  maxBytes: 48 * MiB,
  maxParts: 12,
  /** Snapshot contents: Kiln's own limits for a portable skill. */
  files: PORTABLE_FILE_COUNT,
  fileBytes: 25 * MiB,
  contentChars: 2_000_000,
  manifestBytes: 16 * MiB,
  /** How long a link may live. The desktop offers `lifetimeDays`; the server accepts anything in range. */
  minLifetimeMs: HOUR,
  maxLifetimeMs: 30 * DAY,
  defaultLifetimeDays: 7,
  lifetimeDays: [1, 3, 7, 14, 30] as readonly number[],
  /** Storage per account for share snapshots (published and reserved), unless the deployment sets `KILN_SHARE_QUOTA_BYTES`. */
  accountBytes: 1024 * MiB,
  /** Links per account that are uploading or active (not revoked or expired). */
  maxShares: 200,
  maxOpenUploads: 4,
  /** An upload must be finished within this long; afterwards the sweep deletes its parts and frees the reservation. */
  uploadTtlMs: HOUR,
  /** Owner-side rates, per device. */
  beginsPerMinute: 20,
  partWritesPerMinute: 120,
  /** Guest-side rates, per link: opening, downloading parts, asking for and typing email codes. */
  opensPerHour: 120,
  partReadsPerHour: 1_200,
  emailRequestsPerHour: 10,
  codesPerHour: 5,
  verifiesPerHour: 30,
  /** Codes sent to one address (over every link) per day, and by one account's links per day. */
  codesPerAddressPerDay: 10,
  codesPerAccountPerDay: 100,
  /** A new code for the same link and address is sent at most this often. */
  resendAfterMs: 60_000,
  codeTtlMs: 10 * 60_000,
  codeAttempts: 5,
  /** After a correct code, the guest may download for this long (never past the link's expiry). */
  grantTtlMs: HOUR,
  /** An expired or revoked link's record stays this long past its expiry, so its owner still sees what happened; then it goes. */
  keepRecordsMs: 30 * DAY,
  /**
   * The owner's list: every link that still works (at most `maxShares`, found by index whatever the history), plus this many of
   * the most recently ended (expired or revoked) ones.
   */
  listHistory: 50,
} as const;

/** The content type every share part is stored with: a storage domain of its own, never a release's. */
export const SHARE_PART_TYPE = 'application/vnd.kiln.share-part';
/** The HTTP route guests download parts from (POST, the capability in the body) and owners upload them to (PUT). */
export const SHARE_PART_PATH = '/shares/part';
export const SHARE_FRAGMENT_VERSION = 'k1';

// ---------------------------------------------------------------------------------------------------------------------------
// Secrets and the link

const SECRET = /^[A-Za-z0-9_-]{43}$/;
/** A 32-byte secret as canonical base64url (43 characters; no other spelling of the same bytes is accepted). */
export const isShareSecret = (value: unknown): value is string => {
  if (typeof value !== 'string' || !SECRET.test(value)) return false;
  try { const bytes = fromBase64Url(value); return bytes.length === 32 && toBase64Url(bytes) === value; } catch { return false; }
};
export type ShareSecrets = { capability: string; key: string };
type Random = (length: number) => Uint8Array;
const webRandom: Random = length => crypto.getRandomValues(new Uint8Array(length));
/** Two independent random secrets for one link: the read capability and the decryption key. */
export function newShareSecrets(random: Random = webRandom): ShareSecrets {
  const capability = toBase64Url(random(32)), key = toBase64Url(random(32));
  if (!isShareSecret(capability) || !isShareSecret(key) || capability === key) throw new Error('Could not make the link’s secrets.');
  return { capability, key };
}
export const shareFragment = (secrets: ShareSecrets) => `${SHARE_FRAGMENT_VERSION}.${secrets.capability}.${secrets.key}`;
/** The link to give someone: the account site's `/share/` page with both secrets in the fragment only. */
export function shareLink(siteOrigin: string, secrets: ShareSecrets) {
  const origin = new URL(siteOrigin).origin;
  return `${origin}/share/#${shareFragment(secrets)}`;
}
/** The secrets in a fragment (with or without its `#`), or null for anything else. */
export function parseShareFragment(fragment: string): ShareSecrets | null {
  const match = /^#?k1\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(fragment.trim());
  if (!match || !isShareSecret(match[1]) || !isShareSecret(match[2]) || match[1] === match[2]) return null;
  return { capability: match[1], key: match[2] };
}
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
/**
 * A share link pasted or typed somewhere: an HTTPS (or loopback HTTP) URL whose path is `/share/` and whose fragment holds both
 * secrets, with no query or credentials. Returns its origin and secrets, or null. Whether the origin is the one Kiln trusts is the
 * caller's check: Kiln only ever fetches from its own configured deployment, whatever host a link names.
 */
export function parseShareLink(text: string): { origin: string; secrets: ShareSecrets } | null {
  if (typeof text !== 'string' || text.length > 400) return null;
  let url: URL;
  try { url = new URL(text.trim()); } catch { return null; }
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname)))) return null;
  if (url.username || url.password || url.search || !['/share', '/share/'].includes(url.pathname)) return null;
  const secrets = parseShareFragment(url.hash);
  return secrets ? { origin: url.origin, secrets } : null;
}
/** Whether some text holds a share link anywhere (a paste, a capture, a chat message), so it is never stored as plain text. */
export { SHARE_LINK_PATTERN, SHARE_SECRET_PATTERN, containsShareLink, findShareLink, holdsShareSecret, withoutShareLinks } from './share-link';

/** What the server stores for a read capability, and looks a capability up by. */
export const capabilityVerifier = (capability: string) => sha256Hex(`kiln-share/${SHARE_PROTOCOL} read\n${capability}`);
/** What the server stores for a download grant it issued after a correct email code. */
export const grantVerifier = (grant: string) => sha256Hex(`kiln-share/${SHARE_PROTOCOL} grant\n${grant}`);
const HEX64 = /^[a-f0-9]{64}$/;
export const isHex64 = (value: unknown): value is string => typeof value === 'string' && HEX64.test(value);

/** The validated HTTP actions origin used by both desktop and browser clients. */
export { cloudHttpOrigin as shareSiteUrl } from './origins.mjs';

// ---------------------------------------------------------------------------------------------------------------------------
// Ciphertext layout

/** The byte length of each part of a ciphertext of `size` bytes, or null when the size is out of range. */
export function sharePartSizes(size: number): number[] | null {
  if (!Number.isSafeInteger(size) || size < 1 || size > SHARE_LIMITS.maxBytes) return null;
  const count = Math.ceil(size / SHARE_LIMITS.partBytes);
  if (count > SHARE_LIMITS.maxParts) return null;
  return Array.from({ length: count }, (_, i) => i < count - 1 ? SHARE_LIMITS.partBytes : size - SHARE_LIMITS.partBytes * (count - 1));
}
/** The digest over a snapshot's size and its parts' SHA-256s, declared when the upload starts and checked by every receiver. */
export const shareCiphertextDigest = (size: number, parts: readonly string[]) => sha256Hex(`kiln-share/${SHARE_PROTOCOL} ciphertext\n${canonical({ size, partBytes: SHARE_LIMITS.partBytes, parts: [...parts] })}`);
/** Why a declared layout is invalid, or null when it is consistent. */
export function shareLayoutProblem(size: number, parts: readonly string[], digest: string): string | null {
  const sizes = sharePartSizes(size);
  if (!sizes) return `A shared skill holds 1 byte to ${SHARE_LIMITS.maxBytes} bytes.`;
  if (!Array.isArray(parts) || parts.length !== sizes.length || !parts.every(isHex64)) return 'The parts don’t match the size.';
  if (!isHex64(digest) || shareCiphertextDigest(size, parts) !== digest) return 'The digest doesn’t match the parts.';
  return null;
}
/** Splits a ciphertext into its parts with their SHA-256s, and the overall digest. */
export function shareLayout(ciphertext: Uint8Array) {
  const sizes = sharePartSizes(ciphertext.length);
  if (!sizes) throw new ShareFormatError('SHARE_TOO_LARGE', 'This skill is too large to share by link.');
  let offset = 0;
  const parts = sizes.map(size => { const bytes = ciphertext.subarray(offset, offset + size); offset += size; return { bytes, sha256: hex(sha256(bytes)) }; });
  return { size: ciphertext.length, parts, digest: shareCiphertextDigest(ciphertext.length, parts.map(p => p.sha256)) };
}
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
export const sha256Bytes = (bytes: Uint8Array) => hex(sha256(bytes));

// ---------------------------------------------------------------------------------------------------------------------------
// The snapshot

export class ShareFormatError extends Error { constructor(readonly code: string, message: string) { super(message); } }
const refuse = (code: string, message: string): never => { throw new ShareFormatError(code, message); };

export const SHARED_SKILL_FORMAT = 'kiln-shared-skill';
export const SHARED_SKILL_VERSION = 1;
export type SharedFile = { path: string; bytes: Uint8Array };
/**
 * One skill revision as a guest receives it. Kiln's own values for a skill, without anything that identifies the sender's account,
 * library, item, revision, collection or machine. `sharedAt` is the sender's clock, for display.
 */
export type SharedSkill = {
  title: string; description: string; tags: string[]; licence: string;
  /** Where the skill came from, when that is a web address; empty otherwise. */
  source: string;
  /** SKILL.md. */
  content: string;
  /** Bundled files, in code-unit path order. */
  files: SharedFile[];
  sharedAt: number;
};
const MANIFEST_KEYS = ['content', 'description', 'files', 'format', 'licence', 'sharedAt', 'source', 'tags', 'title', 'version'];
const FILE_KEYS = ['path', 'sha256', 'size'];
const PLAIN_MAGIC = [0x4b, 0x4c, 0x53, 0x4b]; // "KLSK"
const SEALED_MAGIC = [0x4b, 0x4c, 0x53, 0x43]; // "KLSC"
const PLAIN_HEADER = 9, SALT = 32, NONCE = 12, TAG = 16, SEALED_HEADER = 4 + 1 + SALT + NONCE;
const codeUnitOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const trimmed = (value: unknown, max: number, min = 0) => typeof value === 'string' && value.length >= min && value.length <= max && value === value.trim();

/** Only a web address is kept as a shared skill's source; a local path or import marker says nothing useful to a guest. */
export const shareableSource = (source: string) => /^https?:\/\/[^\s]+$/i.test(source.trim()) && source.length <= 2000 ? source.trim() : '';

/** Why a snapshot's values are not valid, or null. Checked when encoding and again when decoding. */
export function sharedSkillProblem(skill: SharedSkill): string | null {
  if (!trimmed(skill.title, 160, 1)) return 'The title is missing or too long.';
  if (!trimmed(skill.description, 600)) return 'The description is too long.';
  if (!Array.isArray(skill.tags) || skill.tags.length > 30 || !skill.tags.every(tag => trimmed(tag, 60, 1))) return 'The tags are not valid.';
  if (typeof skill.licence !== 'string' || skill.licence.length > 200) return 'The licence is too long.';
  if (typeof skill.source !== 'string' || skill.source !== shareableSource(skill.source)) return 'The source must be a web address or empty.';
  if (typeof skill.content !== 'string' || !skill.content.length || skill.content.length > SHARE_LIMITS.contentChars) return 'SKILL.md is missing or too large.';
  if (!Number.isSafeInteger(skill.sharedAt) || skill.sharedAt < 0) return 'The time it was shared is not valid.';
  if (!Array.isArray(skill.files) || skill.files.length > SHARE_LIMITS.files) return `A shared skill holds at most ${SHARE_LIMITS.files} files besides SKILL.md.`;
  for (let i = 1; i < skill.files.length; i++) if (codeUnitOrder(skill.files[i - 1].path, skill.files[i].path) >= 0) return 'The files are not in order, or one is listed twice.';
  const problems = pathProblems(skill.files.map(f => f.path));
  if (problems.length) return `Unsafe file name: ${problems[0].path || ''} (${problems[0].message})`.slice(0, 300);
  let total = 0;
  for (const file of skill.files) { if (!(file.bytes instanceof Uint8Array)) return 'A file has no bytes.'; total += file.bytes.length; }
  if (total > SHARE_LIMITS.fileBytes) return 'A shared skill’s files are limited to 25 MiB.';
  return null;
}

/** The snapshot's canonical bytes: `"KLSK" | 0x01 | u32 BE manifest length | canonical JSON manifest | file bytes in order`. */
export function encodeSharedSkill(skill: SharedSkill): Uint8Array {
  const problem = sharedSkillProblem(skill);
  if (problem) refuse('SHARE_INVALID', problem);
  const manifest = {
    format: SHARED_SKILL_FORMAT, version: SHARED_SKILL_VERSION, title: skill.title, description: skill.description, tags: [...skill.tags],
    licence: skill.licence, source: skill.source, content: skill.content, sharedAt: skill.sharedAt,
    files: skill.files.map(f => ({ path: f.path, size: f.bytes.length, sha256: sha256Bytes(f.bytes) })),
  };
  const text = utf8(canonical(manifest as CanonicalValue));
  if (text.length > SHARE_LIMITS.manifestBytes) refuse('SHARE_TOO_LARGE', 'This skill’s text is too large to share by link.');
  const total = skill.files.reduce((sum, f) => sum + f.bytes.length, 0);
  const out = new Uint8Array(PLAIN_HEADER + text.length + total);
  out.set(PLAIN_MAGIC, 0); out[4] = SHARED_SKILL_VERSION;
  new DataView(out.buffer).setUint32(5, text.length);
  out.set(text, PLAIN_HEADER);
  let offset = PLAIN_HEADER + text.length;
  for (const file of skill.files) { out.set(file.bytes, offset); offset += file.bytes.length; }
  return out;
}

/** A snapshot from its canonical bytes, refusing anything a correct encoder would not have written. */
export function decodeSharedSkill(bytes: Uint8Array): SharedSkill {
  if (!(bytes instanceof Uint8Array)) refuse('SHARE_INVALID', 'A shared skill is bytes.');
  if (bytes.length > PLAIN_HEADER + SHARE_LIMITS.manifestBytes + SHARE_LIMITS.fileBytes) refuse('SHARE_TOO_LARGE', 'This shared skill is larger than Kiln allows.');
  if (bytes.length < PLAIN_HEADER || PLAIN_MAGIC.some((b, i) => bytes[i] !== b)) refuse('SHARE_INVALID', 'This is not a shared Kiln skill.');
  if (bytes[4] !== SHARED_SKILL_VERSION) refuse('SHARE_VERSION_UNSUPPORTED', 'This skill was shared by a newer version of Kiln. Update Kiln to open it.');
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(5);
  if (length > SHARE_LIMITS.manifestBytes || PLAIN_HEADER + length > bytes.length) refuse('SHARE_INVALID', 'The shared skill is cut short.');
  let text = '', parsed: unknown;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(PLAIN_HEADER, PLAIN_HEADER + length)); parsed = JSON.parse(text); }
  catch { refuse('SHARE_INVALID', 'The shared skill’s description is not valid text.'); }
  let same = false; try { same = canonical(parsed as CanonicalValue) === text; } catch { /* not canonical JSON at all */ }
  if (!same || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) refuse('SHARE_INVALID', 'The shared skill’s description is not in canonical form.');
  const m = parsed as Record<string, unknown>;
  if (Object.keys(m).sort().join(',') !== MANIFEST_KEYS.join(',') || m.format !== SHARED_SKILL_FORMAT || m.version !== SHARED_SKILL_VERSION) refuse('SHARE_INVALID', 'This is not a shared Kiln skill.');
  if (!Array.isArray(m.files) || m.files.length > SHARE_LIMITS.files) refuse('SHARE_INVALID', 'The shared skill lists too many files.');
  const listed = m.files as Record<string, unknown>[];
  let total = 0;
  for (const f of listed) {
    if (!f || typeof f !== 'object' || Object.keys(f).sort().join(',') !== FILE_KEYS.join(',') || typeof f.path !== 'string' || !Number.isSafeInteger(f.size) || (f.size as number) < 0 || (f.size as number) > SHARE_LIMITS.fileBytes || !isHex64(f.sha256)) refuse('SHARE_INVALID', 'The shared skill lists a file it can’t describe.');
    total += f.size as number;
  }
  if (total > SHARE_LIMITS.fileBytes) refuse('SHARE_TOO_LARGE', 'A shared skill’s files are limited to 25 MiB.');
  if (PLAIN_HEADER + length + total !== bytes.length) refuse('SHARE_INVALID', 'The shared skill’s files don’t match its list (missing or extra bytes).');
  let offset = PLAIN_HEADER + length;
  const files: SharedFile[] = listed.map(f => {
    const size = f.size as number, slice = bytes.slice(offset, offset + size); offset += size;
    if (sha256Bytes(slice) !== f.sha256) refuse('SHARE_TAMPERED', `The file ${String(f.path).slice(0, 200)} doesn’t match its digest.`);
    return { path: f.path as string, bytes: slice };
  });
  const skill: SharedSkill = { title: m.title as string, description: m.description as string, tags: m.tags as string[], licence: m.licence as string, source: m.source as string, content: m.content as string, files, sharedAt: m.sharedAt as number };
  const problem = sharedSkillProblem(skill);
  if (problem) refuse('SHARE_INVALID', problem);
  return skill;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Sealing (Web Crypto)

async function payloadKey(key: string, salt: Uint8Array, usage: 'encrypt' | 'decrypt') {
  if (!isShareSecret(key)) refuse('SHARE_KEY_INVALID', 'The link’s key is not valid.');
  const base = await crypto.subtle.importKey('raw', fromBase64Url(key) as BufferSource, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: utf8(`kiln-share/${SHARE_PROTOCOL} payload-key`) as BufferSource }, base, { name: 'AES-GCM', length: 256 }, false, [usage]);
}
const additionalData = (header: Uint8Array, capability: string) => {
  const label = utf8(`kiln-share/${SHARE_PROTOCOL} payload ${canonical({ verifier: capabilityVerifier(capability), version: SHARED_SKILL_VERSION })}`);
  const out = new Uint8Array(header.length + label.length); out.set(header); out.set(label, header.length); return out;
};

/**
 * Encrypts a snapshot's canonical bytes for one link: `"KLSC" | 0x01 | salt (32) | nonce (12) | AES-256-GCM ciphertext | tag (16)`,
 * the key HKDF-SHA256 of the link's key with the fresh salt, the additional data binding the header and the capability's verifier.
 */
export async function sealShare(plain: Uint8Array, secrets: ShareSecrets, random: Random = webRandom): Promise<Uint8Array> {
  const salt = random(SALT), nonce = random(NONCE);
  if (salt.length !== SALT || nonce.length !== NONCE) refuse('SHARE_INVALID', 'Could not make fresh randomness.');
  const header = new Uint8Array(SEALED_HEADER);
  header.set(SEALED_MAGIC, 0); header[4] = SHARED_SKILL_VERSION; header.set(salt, 5); header.set(nonce, 5 + SALT);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce as BufferSource, additionalData: additionalData(header, secrets.capability) as BufferSource, tagLength: TAG * 8 }, await payloadKey(secrets.key, salt, 'encrypt'), plain as BufferSource));
  const out = new Uint8Array(header.length + body.length); out.set(header); out.set(body, header.length);
  if (out.length > SHARE_LIMITS.maxBytes) refuse('SHARE_TOO_LARGE', 'This skill is too large to share by link.');
  return out;
}
/** Decrypts and authenticates a sealed snapshot with a link's secrets. Any change, or another link's secrets, fails one way. */
export async function openShare(sealed: Uint8Array, secrets: ShareSecrets): Promise<Uint8Array> {
  if (!(sealed instanceof Uint8Array) || sealed.length > SHARE_LIMITS.maxBytes) refuse('SHARE_TOO_LARGE', 'This shared skill is larger than Kiln allows.');
  if (sealed.length < SEALED_HEADER + TAG || SEALED_MAGIC.some((b, i) => sealed[i] !== b)) refuse('SHARE_INVALID', 'This is not a shared Kiln skill.');
  if (sealed[4] !== SHARED_SKILL_VERSION) refuse('SHARE_VERSION_UNSUPPORTED', 'This skill was shared by a newer version of Kiln. Update Kiln to open it.');
  const header = sealed.slice(0, SEALED_HEADER), salt = header.slice(5, 5 + SALT), nonce = header.slice(5 + SALT);
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce as BufferSource, additionalData: additionalData(header, secrets.capability) as BufferSource, tagLength: TAG * 8 }, await payloadKey(secrets.key, salt, 'decrypt'), sealed.slice(SEALED_HEADER) as BufferSource));
  } catch (error) {
    if (error instanceof ShareFormatError) throw error;
    // One message whatever went wrong, never the key or the bytes.
    return refuse('SHARE_DECRYPT_FAILED', 'This shared skill can’t be opened with this link. It was changed, or the link is incomplete.');
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// Email restriction

/**
 * An address as Kiln compares it: trimmed and lowercased (domains are case-insensitive, and no common provider treats the local
 * part's case as different), at most 254 characters, one `@`, a dotted domain. Null for anything else.
 */
export function normaliseShareEmail(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const email = input.trim().toLowerCase();
  if (email.length > 254 || email.length < 3) return null;
  const at = email.lastIndexOf('@');
  if (at < 1 || at !== email.indexOf('@')) return null;
  const local = email.slice(0, at), domain = email.slice(at + 1);
  if (local.length > 64 || !/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  if (!/^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain)) return null;
  return email;
}
/** For the sender's own list: "s•••@example.com". */
export function maskShareEmail(email: string) {
  const at = email.indexOf('@');
  return at > 0 ? `${email.slice(0, 1)}•••${email.slice(at)}` : 'one address';
}
/** A one-time code as people type it: eight characters in two groups (XXXX-XXXX), 40 bits. */
export const shareCodeFrom = (random: Uint8Array) => enrollmentCodeFrom(random);
export const normaliseShareCode = (input: string) => normaliseCode(input);
export const sameShareCode = (a: string, b: string) => sameCode(a, b);
