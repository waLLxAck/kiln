import { validateAgent } from './agent-format';
import { mcpChecks } from './mcp-format';
import { parse } from 'yaml';
import type { Authoring } from '../protocol/schema';

/** One problem found in an item's text, with the 1-based line it is about when there is one. A `warning` never blocks anything. */
export type ContentCheck = { message: string; line?: number; warning?: true };
type Checked = Pick<Authoring, 'kind' | 'content' | 'files' | 'agent'>;
/**
 * The entries that tools and the OS write next to a skill's files and write again when needed: Python's bytecode cache
 * (running a skill's script makes one) and Finder's folder settings. They are never part of an item: imports and the library's
 * working files leave them out, and no attachment may be named so (contentChecks). An installed copy is read without them
 * everywhere (its state hash, the comparison, Keep), so they never make it read as edited, and removing a copy takes them with
 * it. A repository or dependencies stay part of a copy: they make it differ, so nothing deletes them unasked.
 */
export const DISPOSABLE_ENTRIES = ['__pycache__', '.DS_Store'];

/** 1-based line number of a character offset. */
const lineAt = (text: string, offset: number) => { let line = 1; for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++; return line; };
/** Line of a top-level `key:` inside the frontmatter, which starts on line 2. */
function keyLine(frontmatter: string, key: string) {
  const index = frontmatter.split(/\r?\n/).findIndex(l => new RegExp(`^${key}\\s*:`).test(l));
  return index < 0 ? 1 : index + 2;
}

/**
 * The problems `validateContent` reports, without its storage checks (paths and base64 of bundled files), so the
 * renderer can run them while you type. Pure apart from the YAML and TOML parsers: safe for the renderer bundle.
 * Messages come in the same order `validateContent` reports them; it removes duplicates.
 */
export function contentChecks(value: Checked): ContentCheck[] {
  const problems: ContentCheck[] = [];
  if (value.kind === 'agent') problems.push(...validateAgent(value).map(message => ({ message })));
  if (value.kind === 'skill') {
    const match = value.content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!match) problems.push({ message: 'SKILL.md needs YAML frontmatter with name and description.', line: 1 });
    else {
      try {
        const meta = parse(match[1]);
        if (!meta || typeof meta.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(meta.name) || meta.name.length > 64) problems.push({ message: 'Skill name must be lowercase words separated by hyphens (up to 64 characters).', line: keyLine(match[1], 'name') });
        if (typeof meta?.description !== 'string' || !meta.description.trim() || meta.description.length > 1024) problems.push({ message: 'Add a description explaining when to use the skill (up to 1,024 characters).', line: keyLine(match[1], 'description') });
      } catch (error) {
        const position = (error as { linePos?: { line: number }[] }).linePos?.[0]?.line;
        problems.push({ message: 'Skill frontmatter is invalid YAML.', line: position ? position + 1 : 1 });
      }
    }
    // A link in code, or to something with a space in it, is an example rather than a file. Blanked in place, so lines still count.
    // A fence closes with at least as many of the same mark, alone on its line, or runs to the end.
    const prose = value.content.replace(/^ {0,3}(?:(`{3,})[^`\n]*\n[\s\S]*?(?:^ {0,3}\1`*[ \t]*\r?$|(?![\s\S]))|(~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\2~*[ \t]*\r?$|(?![\s\S])))|`[^`\n]*`/gm, code => code.replace(/[^\n]/g, ' '));
    for (const match of prose.matchAll(/\]\(([^)\s]+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)/g)) {
      const reference = match[1].split('#')[0].replace(/^\.\//, '');
      const present = Object.hasOwn(value.files, reference) || (reference.endsWith('/') && Object.keys(value.files).some(name => name.startsWith(reference)));
      if (reference && !/^(https?:|mailto:)/i.test(reference) && !present) problems.push({ message: reference.startsWith('../') ? `This link leaves the skill’s folder, so it won’t work once installed: ${reference}` : `This link points at a file the skill doesn’t have: ${reference}`, line: lineAt(value.content, match.index ?? 0), warning: true });
    }
  }
  if (value.kind === 'link') {
    try { const url = new URL(value.content.trim().split('\n')[0]); if (!['http:', 'https:'].includes(url.protocol)) problems.push({ message: 'Links must use HTTP or HTTPS.', line: 1 }); } catch { problems.push({ message: 'The first line must be a valid web URL.', line: 1 }); }
  }
  for (const name of Object.keys(value.files)) {
    const entry = name.split('/').find(part => DISPOSABLE_ENTRIES.includes(part));
    if (entry) problems.push({ message: `Remove the attachment ${name}: ${entry === '.DS_Store' ? 'macOS writes .DS_Store' : 'Python writes __pycache__'} by itself, and installed copies leave it out.` });
  }
  if (value.kind === 'mcp') problems.push(...mcpChecks(value.content));
  if (value.kind === 'reference' && !value.content.trim()) problems.push({ message: 'Add an absolute file path. This is a reference, not a backup.', line: 1 });
  return problems;
}
