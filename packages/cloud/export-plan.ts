/**
 * Exporting the account library from Kiln Cloud as Kiln library export files (docs/KILN_CLOUD_EXPORT.md): how skills are split
 * into files before anything is downloaded, and the limits both halves keep.
 *
 * A file holds at most `EXPORT_LIMITS.skills` skills in one worker memory buffer, separate from the on-disk review cache.
 * Each batch has an estimated size of
 * `EXPORT_LIMITS.planBytes` at most, from each release's signed ciphertext size (`exportBytesBound`, an upper bound of what the
 * skill adds to the file), so nothing has to be downloaded to plan a 2 GiB library. The worker measures every skill exactly
 * again before writing and refuses a file over `EXPORT_LIMITS.fileBytes`, under the 150 MB `library import` reads.
 *
 * Plans are deterministic: skills in title order (code units of the lowercased title, then the item ID), cut greedily. The same
 * account library gives the same files, so an export can be finished later file by file.
 */

export const EXPORT_LIMITS = {
  /** Skills in one file. */
  skills: 50,
  /** Estimated bytes of one file's skills, when planning. */
  planBytes: 128_000_000,
  /** Exact bytes of one written file, checked by the worker before anything is written. */
  fileBytes: 140_000_000,
  /** `library import` refuses files of this size and over (Workbench.importLibrary). */
  importBytes: 150_000_000,
} as const;
export type ExportLimits = { skills: number; planBytes: number };

/**
 * Room for what an export entry has and a sealed bundle doesn't: its metadata twice (item and revision: title, description,
 * tags, collection, source and licence are at most about 5,000 characters, 30 KB escaped in the worst case), keys and indentation.
 */
const ENTRY_SLACK = 256 * 1024;

/**
 * An upper bound of the bytes one skill adds to an export file, from the size of its sealed bundle. A sealed bundle holds the
 * bundle's canonical JSON manifest (SKILL.md and metadata, escaped as JSON.stringify escapes them, and per file its path, size and
 * SHA-256) and the raw file bytes; the export holds the same text, each file as base64 (4 bytes for 3, padded) and the metadata
 * twice. So it is at most 4/3 of the sealed size, plus the metadata again.
 */
export function exportBytesBound(sealedBytes: number) {
  return Math.ceil((sealedBytes * 4) / 3) + ENTRY_SLACK;
}

export type ExportCandidate = { itemId: string; title: string; bytes: number };
export type ExportBatch<T extends ExportCandidate> = {
  /** 0-based position of the file in the plan. */
  index: number;
  /** Position of the batch's first skill in the whole export (its items' `order` in the file). */
  from: number;
  entries: T[];
  /** Estimated bytes of the batch's skills. */
  bytes: number;
};

const titleKey = (c: ExportCandidate) => c.title.toLowerCase();
const byCodeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const exportOrder = (a: ExportCandidate, b: ExportCandidate) => byCodeUnits(titleKey(a), titleKey(b)) || byCodeUnits(a.itemId, b.itemId);

/**
 * Splits skills into files: in `exportOrder`, a new file whenever the next skill would make the current one exceed either limit.
 * Every skill is in exactly one file; a skill larger than `planBytes` on its own (no bundle Kiln makes is) gets a file of its own.
 */
export function planExportBatches<T extends ExportCandidate>(candidates: readonly T[], limits: ExportLimits = EXPORT_LIMITS): ExportBatch<T>[] {
  const sorted = [...candidates].sort(exportOrder), batches: ExportBatch<T>[] = [];
  let current: ExportBatch<T> | null = null;
  for (const [position, candidate] of sorted.entries()) {
    if (!current || current.entries.length >= limits.skills || current.bytes + candidate.bytes > limits.planBytes) {
      current = { index: batches.length, from: position, entries: [], bytes: 0 };
      batches.push(current);
    }
    current.entries.push(candidate);
    current.bytes += candidate.bytes;
  }
  return batches;
}

/** `kiln-cloud-export-2026-12-12-03-of-17.json`: the file name suggested for one file of a plan. */
export function exportFileName(date: string, index: number, count: number, base = `kiln-cloud-export-${date}`) {
  if (count <= 1) return `${base}.json`;
  return `${base}-${exportFileNumber(index, count)}.json`;
}
/** `03-of-17`, zero-padded so the files sort in order. */
export function exportFileNumber(index: number, count: number) {
  const width = String(count).length;
  return `${String(index + 1).padStart(width, '0')}-of-${count}`;
}
