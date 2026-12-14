import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { idSchema, targetSchema, type Target } from '../protocol/schema';
import { destinationPresets, targetSkillsFolder, type DestinationPreset } from '../providers/skill-locations';
import { contained, noLinks } from '../storage/files';
import { invariant } from './errors';

type Roots = { home: string; library: string; privateRoot: string; projects: string[] };
const pathKey = (folder: string) => process.platform === 'win32' ? path.resolve(folder).toLowerCase() : path.resolve(folder);
const inside = (folder: string, root: string) => pathKey(folder) === pathKey(root) || pathKey(folder).startsWith(pathKey(root) + path.sep);
const skillsRoot = (target: Target) => path.resolve(target.root, targetSkillsFolder(target));
const displayPath = (folder: string, home: string) => (inside(folder, home) ? '~/' + path.relative(home, folder) : folder).split(path.sep).join('/');
const presetFor = (folder: string, home: string) => destinationPresets.find(p => pathKey(path.join(home, p.place.slice(2))) === pathKey(folder));

/** New destinations are personal. Check every existing ancestor, including dangling links, without creating any of them. */
function checkFolder(folder: string, roots: Roots, preset: DestinationPreset | undefined, mustExist: boolean) {
  const home = path.resolve(roots.home);
  invariant(inside(folder, home) && pathKey(folder) !== pathKey(home), 'INVALID_PATH', 'Choose a skills folder inside your home folder.');
  for (const root of [roots.library, roots.privateRoot, ...roots.projects]) {
    invariant(!inside(folder, root) && !inside(root, folder), 'INVALID_TARGET', 'Choose a personal skills folder separate from Kiln and your projects.');
  }
  noLinks(home);
  invariant(fs.statSync(home, { throwIfNoEntry: false })?.isDirectory(), 'INVALID_PATH', 'Your home folder is unavailable.');
  let current = home;
  for (const part of path.relative(home, folder).split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    invariant(!stat?.isSymbolicLink(), 'SYMLINK_REJECTED', 'Choose a skills folder without links or junctions.');
    invariant(stat ? stat.isDirectory() : !mustExist, 'INVALID_PATH', 'Choose an existing skills folder.');
    if (!preset) {
      invariant(part.toLowerCase() !== '.git' && !fs.existsSync(path.join(current, '.git')), 'INVALID_TARGET', 'Choose a personal folder outside a Git project.');
      invariant(!fs.existsSync(path.join(current, 'SKILL.md')), 'INVALID_TARGET', 'Choose the folder that holds your skills, outside any individual skill.');
    }
  }
  if (!preset && mustExist) {
    // A managed location is also scanned for skills. Avoid enrolling a general-purpose folder by mistake.
    const entries = fs.readdirSync(folder, { withFileTypes: true }).filter(e => !['.DS_Store', 'desktop.ini', 'Thumbs.db'].includes(e.name));
    invariant(!entries.length || entries.some(e => e.isDirectory() && fs.lstatSync(path.join(folder, e.name, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()),
      'INVALID_TARGET', 'Choose an empty folder or one that contains skill folders with SKILL.md files.');
  }
}

export function checkDestination(input: unknown, roots: Roots) {
  const { path: chosen } = z.strictObject({ path: z.string().min(1).max(4096) }).parse(input);
  invariant(path.isAbsolute(chosen), 'INVALID_PATH', 'Choose a folder by its full path.');
  const folder = path.resolve(chosen), place = displayPath(folder, roots.home);
  checkFolder(folder, roots, presetFor(folder, roots.home), true);
  // Apply the same relative path rules used when preparing the selection.
  contained(roots.home, place.slice(2));
  return { place };
}

function newTarget(folder: string, home: string, preset?: DestinationPreset): Target {
  const location = preset?.standard;
  // The codex provider already supports skills-only targets. The custom marker keeps these out of all client mappings.
  return targetSchema.parse({
    id: randomUUID(), name: preset?.name ?? 'Personal skills', machine: 'local', scope: 'personal',
    provider: location === 'claude' || location === 'copilot' ? location : 'codex',
    root: location ? path.resolve(home) : folder,
    skillFolder: !location ? 'custom' : location === 'codex' ? '.codex/skills' : undefined,
  });
}

/** Resolve the entire selection before enrolling anything. An existing choice must still name the exact folder shown. */
export function resolveDestinations(input: unknown, roots: Roots, targets: Target[]) {
  const { destinations } = z.strictObject({
    destinations: z.array(z.strictObject({ place: z.string().min(1).max(4096), targetId: idSchema.optional() })).max(64),
  }).parse(input);
  const personal = targets.filter(t => t.scope === 'personal');
  const byFolder = new Map(personal.map(t => [pathKey(skillsRoot(t)), t]));
  const selected = new Map<string, Target>();
  for (const { place, targetId } of destinations) {
    if (targetId) {
      const target = personal.find(t => t.id === targetId);
      invariant(target && displayPath(skillsRoot(target), roots.home) === place, 'TARGET_CHANGED', 'A selected folder changed. Refresh and choose it again.');
      const folder = skillsRoot(target);
      noLinks(folder);
      selected.set(pathKey(folder), target);
      continue;
    }
    invariant(place.startsWith('~/'), 'INVALID_PATH', 'Choose a personal skills folder.');
    const folder = contained(roots.home, place.slice(2)), key = pathKey(folder);
    const preset = presetFor(folder, roots.home);
    checkFolder(folder, roots, preset, !preset);
    if (!selected.has(key)) selected.set(key, byFolder.get(key) ?? newTarget(folder, roots.home, preset));
  }
  return [...selected.values()];
}
