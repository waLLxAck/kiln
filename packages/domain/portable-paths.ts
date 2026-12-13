/**
 * File-name rules for skills that leave a machine (Kiln Cloud bundles, guest share links), with no Node or browser-only API, so
 * the desktop (portable.ts), the guest share page in a browser and the share protocol (protocol/shares.ts) refuse exactly the same
 * names. Only names: encodings, sizes and contents are each caller's own checks.
 */
import { safeRelativePath } from './relative-path';

export type PathProblem = { path: string; code: 'UNSAFE_PATH' | 'RESERVED_NAME' | 'NAME_COLLISION' | 'TOO_MANY_FILES'; message: string };

/** Bundled files besides SKILL.md that a portable skill may hold. Kiln itself has no count limit; a portable bundle does. */
export const PORTABLE_FILE_COUNT = 1000;
/** Bidirectional overrides and isolates, zero-width characters and DEL: names that read differently from what they are. */
const DECEPTIVE = /[\u007f​-‏‪-‮⁦-⁩﻿]/;
/** The name two paths would share on a case-insensitive or normalising file system (Windows, macOS). */
export const foldedName = (name: string) => name.normalize('NFC').toUpperCase().toLowerCase();
/**
 * The skill's own text and Kiln's stored copy of it. An installed skill folder always holds SKILL.md, so no bundled file may use
 * either name, and no bundled file may sit inside a folder of either name (`SKILL.md/notes.txt` could never be written).
 */
const IMPLICIT_FILES = ['skill.md', 'content.md'];

/** Everything wrong with a set of bundled file names, or nothing. */
export function pathProblems(names: readonly string[]): PathProblem[] {
  const problems: PathProblem[] = [], seen = new Map<string, string>(), folders = new Map<string, string>();
  if (names.length > PORTABLE_FILE_COUNT) problems.push({ path: '', code: 'TOO_MANY_FILES', message: `A portable skill holds at most ${PORTABLE_FILE_COUNT} files besides SKILL.md.` });
  for (const name of names) {
    if (typeof name !== 'string' || !safeRelativePath(name) || DECEPTIVE.test(name) || name.split('/').some(part => part === '__proto__')) {
      problems.push({ path: String(name), code: 'UNSAFE_PATH', message: 'This file name is not safe to write on every platform.' }); continue;
    }
    if (IMPLICIT_FILES.includes(name.toLowerCase())) problems.push({ path: name, code: 'RESERVED_NAME', message: 'Only the skill’s own text may be SKILL.md.' });
    const key = foldedName(name), other = seen.get(key);
    if (other !== undefined) problems.push({ path: name, code: 'NAME_COLLISION', message: `Collides with ${other} on Windows or macOS.` });
    else seen.set(key, name);
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) { const folder = foldedName(parts.slice(0, i).join('/')); if (!folders.has(folder)) folders.set(folder, name); }
  }
  // A file where another file needs a folder of the same name, including the skill's own SKILL.md.
  for (const [key, name] of seen) { const inside = folders.get(key); if (inside) problems.push({ path: name, code: 'NAME_COLLISION', message: `${inside} needs a folder where this file is.` }); }
  for (const implicit of IMPLICIT_FILES) {
    const inside = folders.get(implicit);
    if (inside) problems.push({ path: inside, code: 'NAME_COLLISION', message: 'This file would need a folder where the skill’s own SKILL.md is.' });
  }
  return problems;
}
