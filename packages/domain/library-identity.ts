/**
 * A library's identity for Kiln Cloud: the same in every clone and on every machine, and naming no path. Bundles, inventories and
 * the account catalog join items by this and the item's own ID (`Item.id`, a random UUID that every clone shares).
 *
 * Where it comes from, first match wins:
 * 1. `workbench/workbench.json` `cloudLibrary`: written once for a library without a repository ID (one used without GitHub), or
 *    adopted from the account library on a new machine. It travels with the folder and, once the library is on GitHub, with
 *    every clone, so publishing a local library to GitHub later keeps its identity.
 * 2. `kiln.json` `repositoryId`, as a digest: every clone of a GitHub library shares it without writing anything.
 *
 * Reading never writes. `ensureLibraryIdentity` writes only on an explicit request (freezing a bundle, adopting the account
 * library) and never changes an identity a library already has.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { noLinks, readJson, withLock, writeJson } from '../storage/files';
import { invariant } from './errors';

const REF = /^[a-f0-9]{32}$/;
export const libraryRefSchema = z.string().regex(REF);
/** The digest of a repository ID that inventories and bundles carry (deployment/service.ts `cloudInventory` derives it the same way). */
export const libraryRef = (repositoryId: string) => createHash('sha256').update(`kiln-cloud-library/1\n${repositoryId}`).digest('hex').slice(0, 32);

export type LibraryIdentity = { library: string | null; origin: 'library' | 'repository' | null };

/** This library's identity, or none yet. Reads two small files; writes nothing. */
export function libraryIdentity(root: string): LibraryIdentity {
  const config = path.join(root, 'workbench', 'workbench.json');
  try {
    noLinks(config);
    const value = (readJson(config) as { cloudLibrary?: unknown }).cloudLibrary;
    if (typeof value === 'string' && REF.test(value)) return { library: value, origin: 'library' };
  } catch { /* No workbench.json yet: look at kiln.json. */ }
  try {
    const marker = path.join(root, 'kiln.json'); noLinks(marker);
    const id = z.object({ repositoryId: z.string().uuid() }).parse(readJson(marker)).repositoryId;
    return { library: libraryRef(id), origin: 'repository' };
  } catch { return { library: null, origin: null }; }
}

/**
 * This library's identity, made now when it has none: a new random one, or `adopt` (the account library's, so a new machine's
 * library joins it). A library that already has an identity keeps it; adopting a different one is refused.
 */
export function ensureLibraryIdentity(canonical: string, adopt?: string): LibraryIdentity {
  if (adopt !== undefined) libraryRefSchema.parse(adopt);
  const root = path.dirname(canonical);
  return withLock(canonical, () => {
    const current = libraryIdentity(root);
    if (current.library) {
      invariant(adopt === undefined || adopt === current.library, 'LIBRARY_MISMATCH', 'This library already belongs to another Kiln Cloud library. Use a library of its own for this account.');
      return current;
    }
    const file = path.join(canonical, 'workbench.json');
    const config = fs.existsSync(file) ? z.record(z.string(), z.unknown()).parse(readJson(file)) : { schemaVersion: 1, application: 'Kiln' };
    writeJson(file, { ...config, cloudLibrary: adopt ?? randomBytes(16).toString('hex') });
    return libraryIdentity(root);
  });
}
