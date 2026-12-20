/** Shared by the main process and the editor. All offsets refer to the original, including
 * insertions between lines. Keep line endings (and a missing final newline) byte-for-byte. */
import { diffArrays } from 'diff';

export const MAX_CONFLICT_CHARS = 120_000;
export type ConflictHunk = { line: number; original: string | null; local: string; cloud: string };
export type MergePart = string | ConflictHunk;
export type Resolution = { choice: 'local' | 'cloud' | 'both' } | { choice: 'manual'; text: string };
type Edit = { start: number; end: number; text: string; side: 'local' | 'cloud' };

const lines = (value: string) => value.match(/[^\n]*\n|[^\n]+$/g) ?? [];
function edits(base: string[], next: string, side: Edit['side']): Edit[] | null {
  const changes = diffArrays(base, lines(next), { maxEditLength: 1_000 });
  if (!changes) return null;
  const out: Edit[] = [];
  let at = 0;
  for (const change of changes) {
    if (!change.removed && !change.added) { at += change.value.length; continue; }
    let edit = out.at(-1);
    if (!edit || edit.end !== at) { edit = { start: at, end: at, text: '', side }; out.push(edit); }
    if (change.removed) { at += change.value.length; edit.end = at; }
    else edit.text += change.value.join('');
  }
  return out;
}

/** More separate choices than anyone would go through: one choice of the whole text instead. */
const MAX_HUNKS = 200;
/** Without a common version nothing says which side made a change, so every place that differs is a choice and only equal lines are kept. */
function differences(local: string, cloud: string): MergePart[] | null {
  const base = lines(local), changes = edits(base, cloud, 'cloud');
  if (!changes || changes.length > MAX_HUNKS) return null;
  const parts: MergePart[] = [];
  let cursor = 0;
  for (const { start, end, text } of changes) {
    if (cursor < start) parts.push(base.slice(cursor, start).join(''));
    parts.push({ line: start + 1, original: null, local: base.slice(start, end).join(''), cloud: text });
    cursor = end;
  }
  if (cursor < base.length) parts.push(base.slice(cursor).join(''));
  return parts;
}

/** Too different to align cheaply: require an explicit whole-file choice. */
export function mergeSkill(original: string | null, local: string, cloud: string): MergePart[] {
  if (local === cloud || original === cloud) return [local];
  if (original === local) return [cloud];
  const whole = [{ line: 1, original, local, cloud }];
  if (original === null) return differences(local, cloud) ?? whole;
  const base = lines(original), left = edits(base, local, 'local'), right = edits(base, cloud, 'cloud');
  if (!left || !right) return whole;
  const sorted = [...left, ...right].sort((a, b) => a.start - b.start || a.end - b.end);
  const parts: MergePart[] = [];
  const slice = (start: number, end: number) => base.slice(start, end).join('');
  let cursor = 0;
  for (let i = 0; i < sorted.length;) {
    const first = sorted[i++], group = [first], start = first.start;
    let end = first.end;
    // Replacements on adjacent lines are disjoint. Two insertions in the same gap, or an
    // insertion inside a replacement, need a decision. Include transitive overlaps.
    while (i < sorted.length && (sorted[i].start < end || sorted[i].start === start)) {
      const next = sorted[i++];
      end = Math.max(end, next.end);
      group.push(next);
    }
    if (cursor < start) parts.push(slice(cursor, start));
    if (group.length === 1) parts.push(first.text);
    else {
      const project = (side: Edit['side']) => {
        let result = '', at = start;
        for (const edit of group) if (edit.side === side) {
          result += slice(at, edit.start) + edit.text;
          at = edit.end;
        }
        return result + slice(at, end);
      };
      const a = project('local'), b = project('cloud');
      parts.push(a === b ? a : { line: start + 1, original: slice(start, end), local: a, cloud: b });
    }
    cursor = end;
  }
  if (cursor < base.length) parts.push(slice(cursor, base.length));
  return parts;
}

export function hasMarkers(text: string) {
  return /^[ \t]*(?:<{7,}|>{7,}|\|{7,}|={7,}(?:[ \t]|$))/m.test(text);
}
const terminated = (text: string) => text && !text.endsWith('\n') ? text + '\n' : text;
export function marked(hunk: ConflictHunk) {
  return '<<<<<<< THIS MACHINE\n' + terminated(hunk.local) + '=======\n' + terminated(hunk.cloud) + '>>>>>>> KILN CLOUD\n';
}
export function resolveHunk(hunk: ConflictHunk, decision?: Resolution | null): string {
  if (!decision) return marked(hunk);
  if (decision.choice === 'manual') return decision.text;
  if (decision.choice === 'both') return hunk.cloud ? terminated(hunk.local) + hunk.cloud : hunk.local;
  return hunk[decision.choice];
}
export function mergeResult(parts: MergePart[], decisions: (Resolution | null)[]) {
  let index = 0;
  return parts.map(part => typeof part === 'string' ? part : resolveHunk(part, decisions[index++])).join('');
}
