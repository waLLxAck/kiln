/** Pure helpers safe for both the renderer bundle and Node code; keep this file free of imports. */

/** Files Kiln shows as text (previews, diffs); everything else is treated as binary and shown by size. */
export const isTextFile = (name: string) => /\.(md|txt|json|ya?ml|js|ts|tsx|py|sh|ps1|cmd|bat|toml|csv|xml|html|css)$/i.test(name);
/** Types that are binary whatever their bytes, even an empty file: images, archives, documents, fonts, media, executables. */
export const isBinaryFile = (name: string) => /\.(png|jpe?g|gif|webp|bmp|ico|icns|tiff?|avif|heic|pdf|zip|gz|tgz|bz2|xz|7z|rar|tar|jar|whl|exe|dll|so|dylib|bin|o|a|class|pyc|wasm|woff2?|ttf|otf|eot|mp3|mp4|m4a|mov|avi|mkv|webm|wav|flac|ogg|docx?|xlsx?|pptx?|sqlite3?|db)$/i.test(name);
/** Above this size a file is not read as text by its contents (`looksLikeText`). */
const TEXT_SNIFF_LIMIT = 2 * 1024 * 1024;
/**
 * Text by what it holds, whatever its name (a .diff, a .pth, a file with no extension): UTF-8 with no NUL byte, up to 2 MB. Used where
 * a file's text matters more than how Kiln usually shows its type, such as comparing two versions of a skill.
 */
export function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.length > TEXT_SNIFF_LIMIT || bytes.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch { return false; }
}

/** Distinct `{{name}}` placeholders in a prompt, in first-seen order. */
export const variablesIn = (content: string) => [...new Set([...content.matchAll(/\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g)].map(m => m[1]))];
/** Every variable is optional: a missing or blank value leaves its `{{name}}` placeholder exactly as written, so the reader sees what was not filled. */
export function resolveVariables(content: string, variables: Record<string, string>) {
  return content.replace(/\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g, (placeholder, key: string) => Object.hasOwn(variables, key) && variables[key].trim() ? variables[key] : placeholder);
}
/** Kinds Score applies to: documents an agent reads and follows. Tune applies to skills only. */
export const scoreable = (kind: string) => ['prompt', 'skill', 'agent', 'instruction'].includes(kind);
