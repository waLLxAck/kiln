import { MAX_ATTACHMENT_BYTES } from '../protocol/limits';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import type { Workbench } from './workbench';
import { invariant } from './errors';
import { revisionHash, validateContent } from './content';
import { authoringSchema, type Authoring } from '../protocol/schema';
import { bundleFiles, digest, safeRelative } from '../storage/files';
import { targetSkillsFolder } from '../providers/skill-locations';
import { providerIds, skillsFolder } from '../providers/service';
import { contentKey, factsCache } from './revision-facts';

const LIMIT = MAX_ATTACHMENT_BYTES;
/** Folder entries a skill import leaves out: version control, dependencies and OS litter. */
export const IGNORED_SKILL_ENTRIES = ['.git', 'node_modules', '__pycache__', '.DS_Store'];
export { DISPOSABLE_ENTRIES } from './content-checks';
/**
 * Reads a skill folder for import, following links so a skill that points at shared files elsewhere arrives complete.
 * Unlike the library's own bundle reader this dereferences symlinks and junctions; a cycle guard and the 25 MB cap keep it bounded.
 */
export function readSkillFolder(root: string): Record<string, string> {
  const files: Record<string, string> = {}; let size = 0; const seen = new Set<string>();
  const visit = (directory: string, relative: string, depth: number) => {
    let real: string; try { real = fs.realpathSync(directory).toLowerCase(); } catch { return; }
    if (seen.has(real) || depth > 12) return; seen.add(real);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (IGNORED_SKILL_ENTRIES.includes(entry.name)) continue;
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(directory, entry.name);
      let stat: fs.Stats; try { stat = fs.statSync(full); } catch { continue; } // A dangling link has nothing to copy.
      safeRelative(name);
      if (stat.isDirectory()) visit(full, name, depth + 1);
      else if (stat.isFile()) { size += stat.size; invariant(size <= LIMIT, 'ASSET_TOO_LARGE', `Skill folder exceeds 25 MB: ${root}`); files[name] = fs.readFileSync(full).toString('base64'); }
    }
  };
  visit(root, '', 0); bundleFiles(files); return files;
}
/** The frontmatter `name`, falling back to the folder name when the frontmatter is missing or malformed. */
export function skillTitle(folder: string, content: string) {
  try { const meta = parse(content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? ''); if (typeof meta?.name === 'string' && meta.name.trim()) return meta.name.trim(); } catch { /* Invalid metadata still gets a title. */ }
  return path.basename(folder);
}
/** A complete skill bundle from a folder holding SKILL.md, with every supporting and linked file. */
export function skillBundle(folder: string, source: string, extra: Partial<Pick<Authoring, 'collection' | 'tags' | 'licence'>> = {}): Authoring {
  const file = path.join(folder, 'SKILL.md');
  invariant(fs.existsSync(file) && fs.statSync(file).isFile(), 'INVALID_FILE', `No SKILL.md in ${folder}`);
  const content = fs.readFileSync(file, 'utf8');
  const files = readSkillFolder(folder); delete files['SKILL.md'];
  return authoringSchema.parse({ title: skillTitle(folder, content), kind: 'skill', content, files, source, licence: 'Unknown', collection: 'Imported skills', tags: ['imported'], ...extra });
}
/** Content identity independent of title, tags or source: the same SKILL.md and files anywhere count as the same skill. */
export { contentKey };

/** Folders where installed agents look for skills on this machine. */
export function localSkillRoots(home = process.env.KILN_HOME ?? os.homedir()) {
  return [...new Set([...providerIds.map(id => path.join(home, ...skillsFolder(id).split('/'))), path.join(home, '.codex', 'skills')])];
}
/** Where the apps keep skills they install and update themselves, inside their own skills folder. */
const VENDOR_FOLDERS = [['.claude', 'skills', 'synced'], ['.codex', 'skills', '.system']];
const isVendorFolder = (folder: string) => VENDOR_FOLDERS.some(parts => parts.join('/') === folder.split(path.sep).slice(-3).join('/'));
/** Folders an installer or Kiln left behind while replacing a skill: older copies, never skills of their own. */
const LEFTOVER = /^\.(replaced|kiln-stage|kiln-backup)-/;
/** Folders no scan or background discovery looks in: the apps' own skills, and what a replaced copy left behind. */
export const notTheirOwn = (folder: string) => LEFTOVER.test(path.basename(folder)) || isVendorFolder(folder);
/** The skills Claude and Codex installed themselves on this machine: each name with the content of its copies. */
export function vendorSkills(home = process.env.KILN_HOME ?? os.homedir()) {
  const found = new Map<string, Set<string>>();
  const visit = (folder: string, depth: number) => {
    let entries: fs.Dirent[]; try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; }
    if (entries.some(e => e.name === 'SKILL.md')) {
      try { const bundle = skillBundle(folder, 'local-import'), name = skillTitle(folder, bundle.content); found.set(name, (found.get(name) ?? new Set()).add(contentKey(bundle))); } catch { /* Unreadable: nothing to recognise. */ }
      return;
    }
    if (depth < 4) for (const entry of entries) if (entry.isDirectory()) visit(path.join(folder, entry.name), depth + 1);
  };
  for (const parts of VENDOR_FOLDERS) visit(path.join(home, ...parts), 0);
  return found;
}
export type LocalSkill = { root: string; name: string; path: string; realPath: string; linked: boolean; hasSkillFile: boolean; /** True when the library already holds identical content. */ imported: boolean; fileCount: number; validation: string[]; error: string | null };
/**
 * Every skill folder in the local agent folders, once each even when one folder is a link to another, marked when the library already
 * has it. Skills the apps install themselves and leftovers of replaced copies are left out: importing them only makes duplicates.
 */
export function scanLocalSkills(wb: Workbench, roots = [...new Set([...localSkillRoots(), ...wb.targets().map(t => path.join(t.root, targetSkillsFolder(t)))])]): { roots: string[]; entries: LocalSkill[] } {
  const known = new Set<string>();
  const facts = factsCache(wb);
  for (const item of wb.listItems().filter(i => i.kind === 'skill')) { try { known.add(facts.get(item).key); } catch { /* A damaged item cannot be matched; it is reported elsewhere. */ } }
  facts.save();
  const seen = new Set<string>(); const entries: LocalSkill[] = [];
  const visited = new Set<string>();
  /** Lists the folders under `root` and returns whether any skill was found beneath it. A folder without SKILL.md that only holds
   * skills is a container, not a skipped skill, so it is left out once its skills are listed;
   * an empty or broken folder is still reported. */
  const visit = (root: string, depth = 0): boolean => {
    if (!fs.existsSync(root) || depth > 12) return false;
    const identity = fs.realpathSync(root);
    if (visited.has(identity)) return false;
    visited.add(identity);
    let found = false;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (['.git', 'node_modules', '__pycache__'].includes(entry.name) || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      const full = path.join(root, entry.name);
      if (notTheirOwn(full)) continue;
      let realPath = full; let error: string | null = null;
      try { realPath = fs.realpathSync(full); } catch { error = 'The link points at a folder that no longer exists.'; }
      if (!error && !fs.statSync(realPath).isDirectory()) continue;
      if (!error && seen.has(realPath.toLowerCase())) continue; seen.add(realPath.toLowerCase());
      const hasSkillFile = !error && fs.existsSync(path.join(realPath, 'SKILL.md'));
      let imported = false, fileCount = 0, validation: string[] = [];
      if (hasSkillFile) {
        found = true;
        try { const bundle = skillBundle(realPath, `local:${full}`); imported = known.has(contentKey(bundle)); fileCount = Object.keys(bundle.files).length + 1; validation = validateContent(bundle); }
        catch (e) { error = e instanceof Error ? e.message : String(e); }
      }
      if (!hasSkillFile && !error && visit(full, depth + 1)) { found = true; continue; }
      entries.push({ root, name: entry.name, path: full, realPath, linked: entry.isSymbolicLink(), hasSkillFile, imported, fileCount, validation, error });
    }
    return found;
  };
  for (const root of roots) visit(root);
  return { roots, entries: entries.sort((a, b) => a.name.localeCompare(b.name)) };
}
/** Copies the chosen local skill folders into the library as drafts. Folders stay where they are; identical content is not duplicated. */
export function importLocalSkills(wb: Workbench, input: unknown) {
  const data = z.object({ paths: z.array(z.string().min(1)).min(1).max(2000), confirm: z.literal(true) }).parse(input);
  const known = new Map<string, string>();
  const facts = factsCache(wb);
  for (const item of wb.listItems().filter(i => i.kind === 'skill')) { try { known.set(facts.get(item).key, item.id); } catch { /* skip */ } }
  facts.save();
  const imported: string[] = [], unchanged: string[] = [], failed: { path: string; error: string }[] = [];
  for (const folder of data.paths) {
    try {
      invariant(path.isAbsolute(folder), 'INVALID_PATH', 'Skill folders must be absolute paths.');
      const real = fs.realpathSync(folder);
      const bundle = skillBundle(real, `local:${folder}`);
      const key = contentKey(bundle);
      if (known.has(key)) { unchanged.push(folder); continue; }
      const item = wb.create(bundle, `local:${folder}:${key}`);
      known.set(key, item.id); imported.push(item.id);
      wb.record('imported', `Imported “${bundle.title}” from ${folder}`, item.id, item.revision);
    } catch (e) { failed.push({ path: folder, error: e instanceof Error ? e.message : String(e) }); }
  }
  return { imported, unchanged, failed };
}
export { revisionHash };
