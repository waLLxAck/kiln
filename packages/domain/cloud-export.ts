/**
 * Writing a Kiln library export file from verified portable skills, in the backend worker (CloudLocal `export`,
 * docs/KILN_CLOUD_EXPORT.md). The file is what `library import` reads: each skill as an unapproved item with exactly its revision.
 *
 * Bounded: each skill's text is made and measured as it is added (`ExportText.add`), so a file that would be larger than
 * `EXPORT_LIMITS.fileBytes` (under the 150 MB import limit) is refused before the next skill is even read, and the file is never
 * one string. The text is exactly `JSON.stringify(file, null, 2) + '\n'`, as single-file exports always were.
 *
 * Written beside the destination as a private `.partial`, flushed, read back against its SHA-256, then given its name
 * without replacing anything that has it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Item, Revision } from '../protocol/schema';
import type { PortableBundle } from '../cloud/bundles';
import { EXPORT_LIMITS } from '../cloud/export-plan';
import { noLinks, retryBusy } from '../storage/files';
import { invariant, WorkbenchError } from './errors';

export const EXPORT_EXCLUDED = ['Approvals: imported skills start unapproved', 'Trials, scores and analyses', 'Machine paths, installs and receipts', 'Keys and account data'];
const TOO_LARGE = 'This export would be larger than Kiln imports (150 MB). Export fewer skills at a time.';

export type ExportEntry = { item: Item; revisions: Revision[] };

/** One skill as an export holds it: an unapproved item and exactly the bundle's revision, no machine state. */
export function exportEntry(bundle: PortableBundle, order: number, exportedAt: string): ExportEntry {
  const { files, content, ...metadata } = bundle.authoring;
  const revision: Revision = { schemaVersion: 1, ...(bundle.hashVersion === 2 ? { hashVersion: 2 as const } : {}), itemId: bundle.item, hash: bundle.revision, parent: null, createdAt: exportedAt, author: 'Kiln', summary: 'Exported from Kiln Cloud', ...metadata, kind: 'skill', content, files };
  const item: Item = { schemaVersion: 1, id: bundle.item, ...metadata, kind: 'skill', status: 'captured', revision: bundle.revision, favourite: false, order, createdAt: exportedAt, updatedAt: exportedAt, deletedAt: null, origin: null };
  return { item, revisions: [revision] };
}

/** Stands for the items in the file's outline; NUL characters can't be in anything else the outline holds before the items. */
const ITEMS = '\u0000kiln-export-items\u0000';

/** An export file's text, built skill by skill within `limit` bytes. */
export class ExportText {
  private entries: string[] = [];
  private bytes = 0;
  private collections = new Set<string>();
  constructor(readonly exportedAt: string, private readonly limit: number = EXPORT_LIMITS.fileBytes) {}
  get count() { return this.entries.length; }
  /** Adds one skill, or refuses (`EXPORT_TOO_LARGE`) when it would take the file over the limit. */
  add(entry: ExportEntry) {
    // An array element two levels in: every line indented by four spaces (JSON strings never hold a raw line break).
    const text = `    ${JSON.stringify(entry, null, 2).replace(/\n/g, '\n    ')}`;
    const bytes = Buffer.byteLength(text) + (this.entries.length ? 2 : 0);
    invariant(this.bytes + bytes <= this.limit, 'EXPORT_TOO_LARGE', TOO_LARGE);
    this.entries.push(text); this.bytes += bytes;
    if (entry.item.collection) this.collections.add(entry.item.collection);
  }
  /** The whole file in parts, in order, and its exact size in bytes. */
  parts(): { parts: string[]; bytes: number } {
    const outline = `${JSON.stringify({ schemaVersion: 1, exportedAt: this.exportedAt, items: this.entries.length ? [ITEMS] : [], collections: [...this.collections], approvals: [], trials: [], analyses: [], scores: [], activity: [], excluded: EXPORT_EXCLUDED }, null, 2)}\n`;
    if (!this.entries.length) return { parts: [outline], bytes: Buffer.byteLength(outline) };
    const marker = `    ${JSON.stringify(ITEMS)}`, at = outline.indexOf(marker);
    invariant(at > 0, 'EXPORT_FAILED', 'The export could not be assembled.');
    const head = outline.slice(0, at), tail = outline.slice(at + marker.length), parts = [head];
    this.entries.forEach((entry, n) => { if (n) parts.push(',\n'); parts.push(entry); });
    parts.push(tail);
    const bytes = Buffer.byteLength(head) + this.bytes + Buffer.byteLength(tail);
    invariant(bytes <= this.limit, 'EXPORT_TOO_LARGE', TOO_LARGE);
    return { parts, bytes };
  }
}

/** The SHA-256 of a file, read in pieces. */
function fileDigest(file: string) {
  const hash = createHash('sha256'), buffer = Buffer.alloc(4 * 1024 * 1024), fd = fs.openSync(file, 'r');
  try { for (let read; (read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, read)); } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException)?.code ?? '';
const EXISTS = 'A file with this name appeared while the export was saved. Nothing was replaced: choose another name.';
/** File systems without hard links (FAT, some network drives) refuse `link` with one of these. */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK']);

/**
 * Writes `parts` as a new file at `destination` (absolute; refused if anything has that name, or a link is on the way). Written
 * to `<name>.<random>.partial` beside it, created exclusively, flushed and read back against the SHA-256 of what was written,
 * then linked to its name, which fails rather than replaces when the name was taken meanwhile. Where the folder has no hard links,
 * an exclusive copy is made and read back. The partial file is removed whatever happens.
 */
export function writeNewFile(destination: string, parts: readonly string[], expectBytes: number): { bytes: number; sha256: string } {
  invariant(path.isAbsolute(destination), 'INVALID_PATH', 'Choose where to save the export.');
  noLinks(destination);
  invariant(!fs.existsSync(destination), 'FILE_EXISTS', 'Choose a new file name for the export.');
  const temp = `${destination}.${randomUUID()}.partial`, hash = createHash('sha256');
  let bytes = 0;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      for (const part of parts) { const chunk = Buffer.from(part); fs.writeFileSync(fd, chunk); hash.update(chunk); bytes += chunk.length; }
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const sha256 = hash.digest('hex');
    invariant(bytes === expectBytes && fileDigest(temp) === sha256, 'EXPORT_WRITE_FAILED', 'The export didn’t read back as it was written. Nothing was saved; try again.');
    publish(temp, destination, sha256);
    return { bytes, sha256 };
  } finally {
    try { retryBusy(() => fs.rmSync(temp, { force: true })); } catch { /* Best effort: a stray .partial file is never read as an export. */ }
  }
}
function publish(temp: string, destination: string, sha256: string) {
  try { fs.linkSync(temp, destination); return; } catch (error) {
    if (errorCode(error) === 'EEXIST') throw new WorkbenchError('FILE_EXISTS', EXISTS);
    if (!NO_LINKS.has(errorCode(error))) throw error;
  }
  // A failed copyFile does not tell us whether we created the destination. Only remove a file we opened ourselves,
  // and only while the name still identifies that file.
  let fd: number;
  try { fd = fs.openSync(destination, 'wx', 0o600); } catch (error) {
    if (errorCode(error) === 'EEXIST') throw new WorkbenchError('FILE_EXISTS', EXISTS);
    throw error;
  }
  let created: fs.BigIntStats | undefined;
  try {
    try {
      created = fs.fstatSync(fd, { bigint: true });
      const input = fs.openSync(temp, 'r'), buffer = Buffer.alloc(4 * 1024 * 1024);
      try {
        for (let read; (read = fs.readSync(input, buffer, 0, buffer.length, null)) > 0;) fs.writeFileSync(fd, buffer.subarray(0, read));
      } finally { fs.closeSync(input); }
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    invariant(fileDigest(destination) === sha256, 'EXPORT_WRITE_FAILED', 'The export didn’t read back as it was written. Try again.');
  } catch (error) {
    try {
      const current = fs.lstatSync(destination, { bigint: true });
      if (created && current.dev === created.dev && current.ino === created.ino) retryBusy(() => fs.unlinkSync(destination));
    } catch { /* The name may be gone already. */ }
    throw error;
  }
}
