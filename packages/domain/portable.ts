/**
 * What may leave this machine in a portable skill bundle (Kiln Cloud, packages/cloud/bundles.ts) and what a person should look at
 * before it does. Pure: no file system and no library, so the worker (previews, freezing, receiving) and the main process
 * (sealing and opening bundles) apply exactly the same rules.
 *
 * Three kinds of answer:
 * - **Scrub** (`scrubForPortable`): material that never leaves a machine — a source naming a local path, private session
 *   transcripts, version-control and dependency folders, operating-system litter, unfinished deployment folders, and Kiln's own
 *   secrets found by their bytes wherever they are (`privateMaterial`: a Kiln Cloud recovery key in SKILL.md, the metadata or any
 *   file, whatever it is called). Kiln never
 *   removes it silently from an approved revision: that would change the revision's identity. Freezing is blocked instead and the
 *   person may save a cleaned draft to review and approve.
 * - **Unsafe** (`fileProblems`): file names that cannot be written the same way on every platform or that hide what they are
 *   (traversal, reserved or control characters, Windows device names, bidirectional overrides, case or Unicode collisions, a file
 *   where another file needs a folder), invalid encodings, too many files, too many bytes. Always refused.
 * - **Review** (`reviewFiles`, `scanFindings`): every file with its size and digest, scripts and native binaries marked, and
 *   likely secrets or personal paths in the text. A person must acknowledge findings before a bundle is frozen; nothing is removed.
 */
import { createHash } from 'node:crypto';
import { MAX_ATTACHMENT_BYTES } from '../protocol/limits';
import type { Authoring } from '../protocol/schema';
import { listingChars, readInvocation } from './invocation';
import { portableSource, privateAttachment, shareableAuthoring } from './privacy';
import { PORTABLE_FILE_COUNT, pathProblems } from './portable-paths';
import { isTextFile } from './text';
import { digest } from '../storage/files';

export const PORTABLE_LIMITS = {
  /** Bundled files besides SKILL.md. Kiln itself has no count limit; a portable bundle does. */
  files: PORTABLE_FILE_COUNT,
  /** Total decoded bytes of bundled files: Kiln's own attachment limit. */
  bytes: MAX_ATTACHMENT_BYTES,
  /** SKILL.md text, as Kiln's own bundle schema allows. */
  contentChars: 2_000_000,
} as const;

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const decode = (base64: string) => Buffer.from(base64, 'base64');

/** Digest of the files a deployment writes for a skill (deployment/service.ts `renderedHash`): an installed copy with these bytes hashes the same. */
export function renderedDigest(content: string, files: Record<string, string>) {
  return digest({ 'SKILL.md': Buffer.from(content).toString('base64'), ...files });
}

// ---------------------------------------------------------------------------------------------------------------------------
// Scrubbing

const NONPORTABLE_FOLDERS = new Set(['.git', '.svn', '.hg', 'node_modules', '__pycache__']);
const LITTER = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
/**
 * Files that exist to hold credentials: environment files (not their templates), private SSH keys, package-manager and Git
 * credential stores, cloud credentials, secrets files and key stores. They never leave a machine: freezing or sharing a revision
 * that holds one is blocked, and a cleaned draft leaves it out (cloud-local.ts `saveCleanedDraft`). Names that only sometimes
 * hold a secret (`*.pem`, `*.key`, `*.asc`, `*.gpg`) are findings for a person to judge instead (`scanFindings`).
 */
const DEDICATED_CREDENTIALS = /(?:^|\/)(?:\.env(?:\.[^/]*)?|id_(?:rsa|dsa|ecdsa|ed25519)|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(?:\.json)?|secrets?\.(?:json|ya?ml|toml)|service[-_]account[^/]*\.json|[^/]*\.(?:p12|pfx|jks|keystore|ppk))$/i;
const CREDENTIAL_TEMPLATE = /(?:^|\/)\.env\.(?:example|sample|template|dist|defaults?)$/i;
export const credentialFile = (name: string) => DEDICATED_CREDENTIALS.test(name) && !CREDENTIAL_TEMPLATE.test(name);

/** Why a bundled file never leaves a machine, or null when it may. */
export function nonportableReason(name: string): string | null {
  if (privateAttachment(name)) return 'a private agent session transcript';
  if (credentialFile(name)) return 'a file that holds credentials';
  const parts = name.split('/'), base = parts[parts.length - 1].toLowerCase();
  if (parts.some(part => NONPORTABLE_FOLDERS.has(part.toLowerCase()))) return 'version control or dependency files';
  if (LITTER.has(base) || base.startsWith('._')) return 'operating system litter';
  if (/\.kiln-(?:stage|backup)-/.test(base)) return 'an unfinished Kiln deployment';
  return null;
}

export type ScrubChange =
  | { kind: 'source'; before: string; after: string; reason: string }
  | { kind: 'description'; reason: string }
  | { kind: 'file'; path: string; size: number; reason: string }
  /** A Kiln secret taken out of SKILL.md or a metadata field (`metadata:<field>`); `path` names the place, never the secret. */
  | { kind: 'secret'; path: string; label: string; reason: string };

/**
 * The portable form of an approved revision's values, and every change it took to get there. Empty `changes` means the revision
 * is already portable and its identity is untouched. A file holding a Kiln secret is left out whatever its name; a secret in
 * SKILL.md or a metadata field is cut out of the text (`withoutPrivateMaterial`), so a cleaned draft made from this never carries it.
 */
export function scrubForPortable<T extends Authoring>(value: T): { value: T; changes: ScrubChange[] } {
  const changes: ScrubChange[] = [];
  const shared = shareableAuthoring(value);
  if (shared.source !== value.source) changes.push({ kind: 'source', before: value.source, after: shared.source, reason: 'The source names a place on this machine.' });
  if (shared.description !== value.description) changes.push({ kind: 'description', reason: 'The description names a place on this machine.' });
  const files: Record<string, string> = {};
  for (const [name, content] of Object.entries(value.files)) {
    const bytes = decode(content), secret = privateBytesLabel(bytes);
    const reason = nonportableReason(name) ?? (secret ? `a ${secret}` : null);
    if (reason) changes.push({ kind: 'file', path: name, size: bytes.length, reason: `Leaves out ${reason}.` });
    else files[name] = content;
  }
  const cleaned = { ...shared, files } as T;
  const cut = (place: string, text: string) => {
    const label = privateTextLabel(text);
    if (!label) return text;
    changes.push({ kind: 'secret', path: place, label, reason: `Removes a ${label} from ${place === 'SKILL.md' ? 'SKILL.md' : `the ${place.slice('metadata:'.length)}`}.` });
    return withoutPrivateMaterial(text);
  };
  cleaned.content = cut('SKILL.md', cleaned.content);
  for (const field of ['title', 'description', 'source', 'licence', 'collection'] as const) cleaned[field] = cut(metadataPath(field), cleaned[field]);
  // A tag holding a key goes entirely: no tag is left saying it was removed.
  if (cleaned.tags.some(t => privateTextLabel(t))) cleaned.tags = cut(metadataPath('tags'), cleaned.tags.join('\n')).split('\n').map(t => t.trim()).filter(t => t && t !== REMOVED_MARK && !privateTextLabel(t));
  return { value: cleaned, changes };
}
/** Whether values are portable as they are: nothing to scrub, and the source names no place on a machine. */
export const isPortable = (value: Authoring) => !scrubForPortable(value).changes.length && portableSource(value.source) === value.source;

// ---------------------------------------------------------------------------------------------------------------------------
// Kiln's own secrets, found by their bytes

/**
 * A Kiln Cloud recovery key (apps/desktop/recovery-dialogs.ts, packages/cloud/recovery.ts `recoveryFileText`) never leaves the
 * machine it was saved on, whatever file it ended up in and whatever that file is called: anyone with it and the person's sign-in
 * can recover their library. Recognised by its armour lines, by the start of its encoded body (the canonical JSON of the file
 * always begins `{"accountHint":"`, which encodes to the fixed prefix below), or by its decoded form. Matching works on bytes
 * (Latin-1, and UTF-16 for text with NUL bytes), so it holds for any encoding of the text and for binary files that keep it as is.
 * A key inside a compressed or encrypted file can't be recognised.
 */
const RECOVERY_LABEL = 'Kiln Cloud recovery key';
const REMOVED_MARK = `[${RECOVERY_LABEL} removed]`;
const RECOVERY_ARMOUR = /(?:BEGIN|END)[ \t_-]{0,4}KILN[ \t_-]{0,4}CLOUD[ \t_-]{0,4}RECOVERY[ \t_-]{0,4}KEY/i;
const RECOVERY_BODY = 'eyJhY2NvdW50SGludCI6';
const RECOVERY_DECODED = /"kind"\s*:\s*"kiln-cloud-recovery-key"[\s\S]{0,2000}?"secret"\s*:\s*"[A-Za-z0-9_-]{43}"|"secret"\s*:\s*"[A-Za-z0-9_-]{43}"[\s\S]{0,2000}?"kind"\s*:\s*"kiln-cloud-recovery-key"/;
/** Which Kiln secret a text holds, or null. Never says where or what it is. */
export function privateTextLabel(text: string): string | null {
  if (!text) return null;
  if (RECOVERY_ARMOUR.test(text) || text.includes(RECOVERY_BODY) || text.replace(/[\s>]+/g, '').includes(RECOVERY_BODY) || RECOVERY_DECODED.test(text)) return RECOVERY_LABEL;
  return null;
}
/** Which Kiln secret a file's bytes hold, in whatever encoding, or null. */
export function privateBytesLabel(bytes: Uint8Array): string | null {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found = privateTextLabel(buffer.toString('latin1'));
  if (found || !buffer.includes(0)) return found;
  // UTF-16 text (Notepad's "Unicode"): ASCII letters with a NUL beside each.
  const even = buffer.length - (buffer.length % 2);
  const swapped = Buffer.from(buffer.subarray(0, even)).swap16();
  return privateTextLabel(buffer.subarray(0, even).toString('utf16le')) ?? privateTextLabel(swapped.toString('utf16le'));
}
/** Where a revision holds a Kiln secret: SKILL.md, `metadata:<field>` or a file's path, with what it is. Never the secret itself. */
export type PrivateMaterial = { path: string; label: string };
export function privateMaterial(content: string, files: Record<string, string>, metadata: FindingMetadata = {}): PrivateMaterial[] {
  const found: PrivateMaterial[] = [];
  const text = (place: string, value: unknown) => { const label = typeof value === 'string' ? privateTextLabel(value) : null; if (label) found.push({ path: place, label }); };
  text('SKILL.md', content);
  for (const field of METADATA_FIELDS) text(metadataPath(field), metadata[field]);
  if (Array.isArray(metadata.tags)) text(metadataPath('tags'), metadata.tags.join('\n'));
  for (const name of Object.keys(files).sort(codeUnitOrder)) { const label = privateBytesLabel(decode(files[name])); if (label) found.push({ path: name, label }); }
  return found;
}
/** What a person is told when a Kiln secret blocks a skill: where it is, and what to do, never the secret. */
export function privateMaterialMessage(found: PrivateMaterial[]) {
  const places = [...new Set(found.map(f => f.path === 'SKILL.md' || !f.path.startsWith('metadata:') ? f.path : `the ${f.path.slice('metadata:'.length)}`))].slice(0, 5).join(', ');
  return `This skill holds a ${found[0]?.label ?? RECOVERY_LABEL} (${places}). It never leaves this machine. Save a cleaned draft, which takes it out, then review and approve that. It is still in this library’s history: if the library is pushed or shared anywhere, make a new recovery key on a trusted machine (Machines → Recovery key…).`;
}
/**
 * The text without any recovery key in it: every armoured block (from its BEGIN line to its END line, or to the end of the
 * encoded body when the END line is missing), every encoded body and every decoded form become one line saying it was removed.
 */
export function withoutPrivateMaterial(text: string) {
  const mark = REMOVED_MARK, lines = text.split('\n'), out: string[] = [];
  const body = (line: string) => /^[\s>#*|/-]*(?:Check:\s*[a-f0-9]{16}|[A-Za-z0-9_-]{8,})\s*$/.test(line);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!privateTextLabel(line)) { out.push(line); continue; }
    if (out.at(-1) !== mark) out.push(mark);
    // An armoured block or an encoded body goes on over the following lines: take those out too.
    if (/BEGIN/i.test(line) || line.includes(RECOVERY_BODY)) {
      while (i + 1 < lines.length && (body(lines[i + 1]) || /END[ \t_-]{0,4}KILN/i.test(lines[i + 1]))) { i++; if (/END[ \t_-]{0,4}KILN/i.test(lines[i])) break; }
    }
  }
  let result = out.join('\n');
  // Forms spread over lines in some other way (a body re-wrapped mid-prefix, JSON across lines) leave no trace either.
  if (privateTextLabel(result)) result = result.replace(RECOVERY_DECODED, mark);
  if (privateTextLabel(result)) result = mark;
  return result;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Unsafe names and limits

export type FileProblem = { path: string; code: 'UNSAFE_PATH' | 'RESERVED_NAME' | 'NAME_COLLISION' | 'INVALID_ENCODING' | 'TOO_MANY_FILES' | 'TOO_LARGE'; message: string };

/** Everything wrong with a bundle's file names (portable-paths.ts), encodings and size, or nothing. */
export function fileProblems(files: Record<string, string>): FileProblem[] {
  const names = Object.keys(files), problems: FileProblem[] = pathProblems(names);
  const unsafe = new Set(problems.filter(p => p.code === 'UNSAFE_PATH').map(p => p.path));
  let bytes = 0;
  for (const name of names) {
    if (unsafe.has(name)) continue;
    const value = files[name];
    if (typeof value !== 'string' || value.length % 4 !== 0 || decode(value).toString('base64') !== value) { problems.push({ path: name, code: 'INVALID_ENCODING', message: 'The file’s bytes are not canonical base64.' }); continue; }
    bytes += decode(value).length;
  }
  if (bytes > PORTABLE_LIMITS.bytes) problems.push({ path: '', code: 'TOO_LARGE', message: 'A portable skill’s files are limited to 25 MiB.' });
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Review: files, invocation, likely secrets

export type FileReview = {
  path: string; size: number; sha256: string;
  /** Shown as text in previews and diffs. */
  text: boolean;
  /** A script an agent or a person might run: by extension or a `#!` line. */
  script: boolean;
  /** A native program or library (by extension or file signature). Never blocked; always pointed out. */
  native: boolean;
};
const SCRIPT = /\.(?:sh|bash|zsh|fish|ps1|psm1|cmd|bat|py|js|mjs|cjs|ts|rb|pl|php|lua)$/i;
const NATIVE = /\.(?:exe|dll|so|dylib|msi|com|scr|bin)$/i;
function nativeSignature(bytes: Buffer) {
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return true; // MZ: Windows
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x7f454c46) return true; // ELF
  if (bytes.length >= 4 && [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(bytes.readUInt32BE(0))) return true; // Mach-O
  return false;
}
/** SKILL.md first, then every bundled file in path order, with what a reviewer needs to know about each. */
export function reviewFiles(content: string, files: Record<string, string>): FileReview[] {
  const skill = Buffer.from(content);
  const rows: FileReview[] = [{ path: 'SKILL.md', size: skill.length, sha256: sha256(skill), text: true, script: false, native: false }];
  for (const name of Object.keys(files).sort(codeUnitOrder)) {
    const bytes = decode(files[name]);
    rows.push({ path: name, size: bytes.length, sha256: sha256(bytes), text: isTextFile(name), script: SCRIPT.test(name) || bytes.subarray(0, 2).toString('latin1') === '#!', native: NATIVE.test(name) || nativeSignature(bytes) });
  }
  return rows;
}
/** Sorts strings by UTF-16 code unit, the order canonical encodings use (never the locale's). */
export const codeUnitOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Whether the model may invoke the skill on its own, per client, and the size of the entry harnesses list for it. */
export function invocationOf(value: Pick<Authoring, 'content' | 'files'>) {
  return { ...readInvocation(value), chars: listingChars(value.content) };
}

export type Finding = {
  /** Stable for the same finding in the same place; never derived from the matched text. */
  id: string;
  kind: 'private-key' | 'credential-file' | 'token' | 'password' | 'connection-string' | 'personal-path';
  path: string;
  line: number | null;
  label: string;
  /** What was found, with the secret itself left out. */
  excerpt: string;
};
const CREDENTIAL_FILE = /(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]*\.(?:pem|key|p12|pfx|jks|keystore|ppk|asc|gpg)|id_(?:rsa|dsa|ecdsa|ed25519)|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(?:\.json)?|secrets?\.(?:json|ya?ml|toml)|\.aws\/credentials|service[-_]account[^/]*\.json)$/i;
/**
 * A host nobody can own (RFC 2606, RFC 6761), as documentation and tests write it: a password for it opens nothing. A bare `test`
 * or `example` can be a machine on a local network, so a name before the ending is required. The whole host must be reserved,
 * and no later `@` may follow: then this one could be part of an unescaped password, with the real host after it. Text that runs on
 * too long to tell stays a finding.
 */
const EXAMPLE_HOST = String.raw`(?:(?:[a-z0-9-]{1,63}\.){1,10}(?:example|test|invalid)|(?:[a-z0-9-]{1,63}\.){0,10}example\.(?:com|net|org))(?::\d{1,5})?[.,;:]*(?=$|[\s/?#'"\x60)<>\]}|\\])(?=[^\s'"@]{0,200}(?:[\s'"]|$))`;
const TOKEN_PATTERNS: { kind: Finding['kind']; label: string; pattern: RegExp }[] = [
  { kind: 'private-key', label: 'Private key', pattern: /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----/g },
  { kind: 'token', label: 'AWS access key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'token', label: 'GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{60,255})\b/g },
  { kind: 'token', label: 'Slack token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,200}\b/g },
  { kind: 'token', label: 'Anthropic API key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,200}/g },
  { kind: 'token', label: 'OpenAI API key', pattern: /\bsk-(?!ant-)(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,200}/g },
  { kind: 'token', label: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'token', label: 'Stripe key', pattern: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,200}\b/g },
  // Many providers name their keys `<prefix>_live_…` or `<prefix>_test_…`; a low-entropy test value is still a key's shape.
  { kind: 'token', label: 'API key', pattern: /\b[a-z][a-z0-9]{1,11}_(?:live|test|prod)_[A-Za-z0-9]{16,200}\b/g },
  { kind: 'token', label: 'Webhook signing secret', pattern: /\bwhsec_[A-Za-z0-9+/=_-]{16,200}/g },
  { kind: 'token', label: 'GitLab token', pattern: /\bglpat-[A-Za-z0-9_-]{20,200}/g },
  { kind: 'token', label: 'npm token', pattern: /\bnpm_[A-Za-z0-9]{36,200}\b/g },
  { kind: 'token', label: 'Hugging Face token', pattern: /\bhf_[A-Za-z0-9]{30,200}\b/g },
  { kind: 'token', label: 'Resend API key', pattern: /\bre_[A-Za-z0-9]{6,40}_[A-Za-z0-9]{16,200}\b/g },
  { kind: 'token', label: 'SendGrid API key', pattern: /\bSG\.[A-Za-z0-9_-]{16,100}\.[A-Za-z0-9_-]{16,200}/g },
  { kind: 'token', label: 'Google OAuth client secret', pattern: /\bGOCSPX-[A-Za-z0-9_-]{20,200}/g },
  { kind: 'token', label: 'Webhook URL', pattern: /\bhttps:\/\/(?:hooks\.slack\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]{12,200}|(?:discord|discordapp)\.com\/api\/webhooks\/[0-9]{5,30}\/[A-Za-z0-9_-]{20,200})/g },
  { kind: 'token', label: 'JSON web token', pattern: /\beyJ[A-Za-z0-9_-]{10,2000}\.eyJ[A-Za-z0-9_-]{10,4000}\.[A-Za-z0-9_-]{10,2000}/g },
  { kind: 'connection-string', label: 'Connection string with a password', pattern: new RegExp(String.raw`\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@'"]{1,100}:[^\s@/'"]{3,200}@(?!${EXAMPLE_HOST})[^\s'"]{1,200}`, 'gi') },
  { kind: 'personal-path', label: 'Path in a home folder', pattern: /(?:\/(?:home|Users)\/[A-Za-z0-9._-]{1,64}\/|[A-Za-z]:\\(?:Users|Documents and Settings)\\[^\\\s]{1,64}\\)/g },
];
const ASSIGNMENT = /\b(?:api[_-]?key|api[_-]?token|access[_-]?key|secret(?:[_-]?key)?|client[_-]?secret|(?:auth|access|refresh|session|id|bearer)[_-]?token|token|passw(?:or)?d|pwd|x-amz-(?:signature|credential|security-token)|sig)["']?\s*[:=]\s*["']?([A-Za-z0-9_\-/+=.~!@#%^&*]{12,200})/gi;
const PLACEHOLDER = /^(?:x+|\*+|\.+|<.*>|your[\w-]*|my[\w-]*|example[\w-]*|placeholder[\w-]*|changeme|dummy[\w-]*|test[\w-]*|sample[\w-]*|redacted|null|none|undefined|true|false)$/i;
function entropy(text: string) {
  const counts = new Map<string, number>(); for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0; for (const n of counts.values()) { const p = n / text.length; bits -= p * Math.log2(p); }
  return bits;
}
const SCAN_CHARS = 2_000_000;
const MAX_FINDINGS = 200;
const lineAt = (text: string, offset: number) => { let line = 1; for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line++; return line; };
/** Metadata fields are one value each (tags one per line): their findings name the field, not a line. */
const lineOf = (name: string, text: string, offset: number) => name.startsWith('metadata:') && name !== metadataPath('tags') ? null : lineAt(text, offset);
/** What a reviewer is told about a match: its start and length, never the secret. */
const redact = (match: string) => `${match.slice(0, 4)}… (${match.length} characters)`;

/** A revision's metadata, scanned like its text: a source URL can carry a token or a password as easily as SKILL.md can. */
export type FindingMetadata = Partial<Pick<Authoring, 'title' | 'description' | 'tags' | 'collection' | 'source' | 'licence'>>;
const METADATA_FIELDS = ['title', 'description', 'source', 'licence', 'collection'] as const;
/** Where a finding in metadata is: `metadata:<field>`, which no bundled file can be named (`:` is never a safe file name). */
export const metadataPath = (field: string) => `metadata:${field}`;

/**
 * Likely secrets and personal paths in SKILL.md, the revision's metadata (title, description, tags, collection, source, licence)
 * and the bundle's text files, and files whose names say they hold credentials. Findings are for a person to judge: a skill about
 * keys may name one on purpose. None of them is ever removed automatically.
 */
export function scanFindings(content: string, files: Record<string, string>, metadata: FindingMetadata = {}): Finding[] {
  const findings: Finding[] = [], ids = new Set<string>();
  const add = (finding: Omit<Finding, 'id'>, column: number) => {
    if (findings.length >= MAX_FINDINGS) return;
    // Two patterns matching the same place (a Stripe key is also a `_test_` key) are one finding.
    const id = sha256(`${finding.kind}\n${finding.path}\n${finding.line ?? ''}\n${column}`).slice(0, 16);
    if (ids.has(id)) return;
    ids.add(id); findings.push({ ...finding, id });
  };
  const texts: [string, string][] = [['SKILL.md', content]];
  for (const field of METADATA_FIELDS) { const value = metadata[field]; if (typeof value === 'string' && value) texts.push([metadataPath(field), value]); }
  if (Array.isArray(metadata.tags) && metadata.tags.length) texts.push([metadataPath('tags'), metadata.tags.join('\n')]);
  for (const name of Object.keys(files).sort(codeUnitOrder)) {
    if (CREDENTIAL_FILE.test(name)) add({ kind: 'credential-file', path: name, line: null, label: 'File that usually holds credentials', excerpt: name.split('/').pop()! }, 0);
    const bytes = decode(files[name]);
    if (bytes.includes(0)) continue;
    texts.push([name, bytes.toString('utf8')]);
  }
  // Kiln's own secrets, wherever they are: also in binary files, which the text scan below skips.
  for (const found of privateMaterial(content, files, metadata)) add({ kind: 'private-key', path: found.path, line: null, label: found.label, excerpt: found.label }, -1);
  for (const [name, full] of texts) {
    const text = full.length > SCAN_CHARS ? full.slice(0, SCAN_CHARS) : full;
    for (const { kind, label, pattern } of TOKEN_PATTERNS) {
      for (const match of text.matchAll(pattern)) {
        const at = match.index ?? 0;
        add({ kind, path: name, line: lineOf(name, text, at), label, excerpt: kind === 'private-key' || kind === 'personal-path' ? match[0] : redact(match[0]) }, at);
      }
    }
    for (const match of text.matchAll(ASSIGNMENT)) {
      const value = match[1], at = (match.index ?? 0) + match[0].length - value.length;
      if (PLACEHOLDER.test(value) || entropy(value) < 3.2 || !/\d/.test(value) && !/[^A-Za-z]/.test(value)) continue;
      if (findings.some(f => f.path === name && f.line === lineOf(name, text, at) && f.kind === 'token')) continue;
      add({ kind: 'password', path: name, line: lineOf(name, text, at), label: 'Value assigned to a secret-looking name', excerpt: redact(value) }, at);
    }
  }
  return findings;
}
