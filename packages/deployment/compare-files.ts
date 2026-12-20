import { isBinaryFile, isTextFile, looksLikeText } from '../domain/text';

/** The dialog's text is cut here; a `full` comparison, for the agent, is not. */
const COMPARE_TEXT_LIMIT = 200_000;
/** One path present on either side or both. `library` and `installed` hold decoded text for text files, null otherwise. */
export type ComparedFile = { path: string; status: 'same' | 'changed' | 'only_library' | 'only_installed'; text: boolean; library: string | null; installed: string | null; librarySize: number | null; installedSize: number | null; /** `full` only: the bytes (base64) on each side of a binary file, or of text UTF-8 would change, so the agent's copies are exact. */ data?: { library: string | null; installed: string | null } };

/**
 * Two versions of a skill or agent, file by file, each side a map of path to base64 (`installed` null when it can't be read). The same
 * for an installed copy beside the library and for this machine's version beside Kiln Cloud's. `full`: every text file whole and every
 * binary file's bytes, for the agent's copy of both sides; otherwise text is cut for display and binary files are named by size.
 */
export function compareFiles(library: Record<string, string>, installed: Record<string, string> | null, full = false): ComparedFile[] {
  const decode = (base64: string) => { const text = Buffer.from(base64, 'base64').toString('utf8'); return !full && text.length > COMPARE_TEXT_LIMIT ? text.slice(0, COMPARE_TEXT_LIMIT) + '\n… truncated for display' : text; };
  const size = (base64: string) => Buffer.from(base64, 'base64').length;
  // Text that reads back as the same bytes. Any other (a UTF-16 PowerShell script, say) also travels as bytes in a full comparison,
  // so the agent's copy, and an edited version built from it, keeps it exactly.
  const roundTrips = (base64: string | undefined) => { if (base64 === undefined) return true; const bytes = Buffer.from(base64, 'base64'); return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes); };
  return [...new Set([...Object.keys(library), ...Object.keys(installed ?? {})])].sort().map(file => {
    // A .diff or a .pth is text too: what a file of no known binary type holds decides, so neither side of a script or patch is
    // hidden as binary. An image stays binary even when empty.
    const a = library[file], b = installed?.[file], text = file === '.instruction' || isTextFile(file) || (!isBinaryFile(file) && [a, b].every(data => data === undefined || looksLikeText(Buffer.from(data, 'base64'))));
    const status: ComparedFile['status'] = a === undefined ? 'only_installed' : b === undefined ? 'only_library' : a === b ? 'same' : 'changed';
    return { path: file, status, text, library: a === undefined ? null : text ? decode(a) : null, installed: b === undefined ? null : text ? decode(b) : null, librarySize: a === undefined ? null : size(a), installedSize: b === undefined ? null : size(b), ...(full && (!text || ![a, b].every(roundTrips)) ? { data: { library: a ?? null, installed: b ?? null } } : {}) };
  });
}
