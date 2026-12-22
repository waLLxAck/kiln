import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capture } from './process';
import { commonBinFolders } from '../providers/path';
import { youtubeAuthSchema, type YouTubeAuth } from '../protocol/schema';

/** Everything Kiln keeps from a video before asking an agent to distill it. */
export type VideoTranscript = { id: string; url: string; title: string; channel: string; durationSeconds: number; uploadDate: string; description: string; chapters: { title: string; start: number }[]; transcript: string; language: string };
export type TranscriptInput = { url: string; folder: string; signal: AbortSignal; onPhase: (phase: string) => void; auth?: Partial<YouTubeAuth> };
export type TranscriptFetcher = (input: TranscriptInput) => Promise<VideoTranscript>;

import { timestamp, youtubeId } from './video-link';
export { timestamp, youtubeId };

const CUE = /^(\d{2}:)?(\d{2}):(\d{2})\.(\d{3})\s+-->\s+/;
/**
 * Turns a YouTube VTT caption file into plain text. Mirrors the shell `yt` helper: drops headers, cue numbers, timing
 * lines and inline tags, decodes entities. Auto-captions repeat each line in the following cue, so identical
 * consecutive lines collapse to one. A `[m:ss]` marker precedes the text every `markerEverySeconds` of video so a
 * reader (or agent) can point back into the video; pass 0 for a bare transcript.
 */
export function cleanVtt(vtt: string, markerEverySeconds = 30): string {
  const out: string[] = []; let cueStart = -1, nextMarker = 0, lastText = '';
  for (const raw of vtt.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line === 'WEBVTT' || /^\d+$/.test(line) || /^NOTE\b/.test(line) || /^(Kind|Language):/.test(line)) continue;
    const cue = line.match(CUE); if (cue) { cueStart = (cue[1] ? Number(cue[1].slice(0, -1)) * 3600 : 0) + Number(cue[2]) * 60 + Number(cue[3]); continue; }
    if (cueStart < 0) continue; // The file's header, which can hold a block of styles, ends at the first cue.
    const text = line.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, '’').replace(/[\u200B\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
    if (!text || text === lastText) continue;
    if (markerEverySeconds > 0 && cueStart >= nextMarker) { out.push(`[${timestamp(cueStart)}]`); nextMarker = cueStart - (cueStart % markerEverySeconds) + markerEverySeconds; }
    out.push(text); lastText = text;
  }
  return out.join('\n');
}
const YT_DLP_MISSING = 'yt-dlp was not found. Kiln’s installers include it; in a build from source, run `npm run yt-dlp` once, or install yt-dlp (for example `pip install yt-dlp`), then retry.';
/** Subfolders of `folder` whose names match `pattern`, highest version first. None when `folder` cannot be read. */
const versionFolders = (folder: string, pattern: RegExp) => {
  try { return fs.readdirSync(folder).filter(name => pattern.test(name)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map(name => path.join(folder, name)); }
  catch { return []; }
};
/**
 * Folders yt-dlp is often installed to without being on PATH. `pip install --user` (what pip does by itself when it cannot write to the
 * Python folder) uses a per-version `Scripts` folder on Windows, or `~/Library/Python/<version>/bin` on macOS, that is never added to
 * PATH. Python.org and Microsoft Store installs keep their own `Scripts` folders. winget, Scoop and pipx add theirs to PATH, but an app
 * that was already running does not see that. Newer Python versions come first.
 */
export function ytDlpFolders(home = os.homedir(), platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform !== 'win32') return [...(platform === 'darwin' ? versionFolders(path.join(home, 'Library', 'Python'), /^\d+\.\d+$/).map(folder => path.join(folder, 'bin')) : []), ...commonBinFolders(home, platform)];
  const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming'), local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const pythons = [
    ...versionFolders(path.join(roaming, 'Python'), /^Python\d+$/),
    ...versionFolders(path.join(local, 'Programs', 'Python'), /^Python\d+$/),
    ...(env.ProgramFiles ? versionFolders(env.ProgramFiles, /^Python\d+$/) : []),
    ...versionFolders(path.join(local, 'Packages'), /^PythonSoftwareFoundation\.Python\.\d/).flatMap(store => versionFolders(path.join(store, 'LocalCache', 'local-packages'), /^Python\d+$/)),
  ];
  return [...pythons.map(folder => path.join(folder, 'Scripts')), path.join(local, 'Microsoft', 'WinGet', 'Links'), path.join(env.SCOOP || path.join(home, 'scoop'), 'shims'), path.join(home, '.local', 'bin')];
}
/**
 * The copies of yt-dlp to choose from, best first: the user's own on PATH or in one of `ytDlpFolders`, so a copy they keep up to date wins; then the one bundled with
 * Kiln (`KILN_BUNDLED_YT_DLP`, set by the desktop app). On Windows only `yt-dlp.exe` counts: every installer provides it, and it is the only
 * form that starts without a shell. Elsewhere a file that is not executable is passed over. Looked up on each fetch, so installing yt-dlp needs no restart.
 */
export function ytDlpCopies(searchPath = process.env.PATH ?? process.env.Path ?? '', platform: NodeJS.Platform = process.platform, home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const file = platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const isFile = (candidate: string) => { try { if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK); return fs.statSync(candidate).isFile(); } catch { return false; } };
  const lookIn = (folders: string[]) => folders.map(folder => path.join(folder, file)).filter(isFile);
  const onPath = searchPath.split(platform === 'win32' ? ';' : ':').map(folder => folder.replace(/^"|"$/g, '')).filter(folder => path.isAbsolute(folder));
  const bundled = env.KILN_BUNDLED_YT_DLP;
  return [...new Set([...lookIn(onPath), ...lookIn(ytDlpFolders(home, platform, env)), ...(bundled && isFile(bundled) ? [bundled] : [])])];
}
/** Options every call passes. A yt-dlp too old to know them cannot fetch from YouTube. */
const YT_DLP_OPTIONS = ['--js-runtimes', 'node', '--remote-components', 'ejs:github'];
/**
 * The first copy that starts and knows Kiln's options. One left behind by a Python that was removed or upgraded looks fine on disk but
 * fails, as does a very old one, and neither should hide a working copy. When none works, the first, so its own error is reported.
 */
export async function findYtDlp(signal: AbortSignal, copies = ytDlpCopies()): Promise<string | null> {
  if (copies.length > 1) for (const copy of copies) {
    const tried = await capture(copy, [...YT_DLP_OPTIONS, '--version'], { signal, timeoutMs: 30_000, limit: 2000 }).catch(() => null);
    if (signal.aborted) throw new Error('Cancelled');
    if (tried?.code === 0) return copy;
  }
  return copies[0] ?? null;
}
/** Runs yt-dlp. Cancelling or timing out stops its whole tree, and the run settles even if something it started keeps the pipes open. */
async function run(executable: string, args: string[], cwd: string, signal: AbortSignal, timeoutMs: number) {
  const result = await capture(executable, args, { cwd, signal, timeoutMs, limit: 8000 }).catch(error => { throw (error as NodeJS.ErrnoException).code === 'ENOENT' ? new Error(YT_DLP_MISSING) : error; });
  if (result.cancelled || signal.aborted) throw new Error('Cancelled');
  if (result.timedOut) throw new Error(`yt-dlp did not finish within ${Math.round(timeoutMs / 60000)} minutes.`);
  return { code: result.code, output: result.output };
}
/** An explicitly chosen browser takes precedence over the legacy home cookie file. No browser is read by default. */
export function youtubeCookieArgs(auth: Partial<YouTubeAuth> = {}, home = os.homedir()): string[] {
  const { youtubeBrowser, youtubeBrowserProfile } = youtubeAuthSchema.parse(auth);
  if (youtubeBrowser) return ['--cookies-from-browser', `${youtubeBrowser}${youtubeBrowserProfile ? `:${youtubeBrowserProfile}` : ''}`];
  const cookies = path.join(home, 'cookies.txt');
  return fs.existsSync(cookies) ? ['--cookies', cookies] : [];
}
/** Authentication failures should say how to recover inside Kiln, instead of exposing yt-dlp's command-line help. */
export function youtubeDownloadError(code: number | null, output: string, browser = ''): Error {
  if (/sign in to confirm.*not a bot/i.test(output)) return new Error(
    'YouTube requires verification before Kiln can fetch this video’s captions. ' +
    (browser ? `Open the video in ${browser}, sign in and complete any verification, then retry. Check Settings → YouTube for the correct browser and profile. ` : 'Open the video in your browser, sign in and complete any verification. In Settings → YouTube, choose that browser, save, then retry. ') +
    'If browser cookies cannot be read, export YouTube cookies to cookies.txt in your home folder and select “No browser” in Settings. See https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies.'
  );
  if (/HTTP Error 429/i.test(output)) return new Error(
    'YouTube is refusing requests from this connection for now (HTTP 429: Too Many Requests). Wait a few minutes, then retry. ' +
    (browser ? `If it keeps happening, check that you are signed in to YouTube in ${browser} (Settings → YouTube).` : 'If it keeps happening, choose the browser you are signed in to YouTube with in Settings → YouTube, so yt-dlp uses your cookies.')
  );
  return new Error(`yt-dlp exited (${code}). ${output.slice(-1200).trim()}`);
}
type CaptionFormat = { ext?: string; url?: string; name?: string };
/** A caption track to download: its key in yt-dlp's info JSON, whether it is YouTube's automatic captions, and its display name. */
export type CaptionChoice = { lang: string; automatic: boolean; name: string };
/**
 * Picks the captions to transcribe from yt-dlp's info JSON: a track in the language the video is spoken in, never one of YouTube's machine
 * translations. A translation is what asking for English gets on a video in another language; YouTube refuses those with HTTP 429 far more
 * readily than the original track, and they read worse. In order: subtitles written by people in the spoken language, the automatic
 * captions in that language, English subtitles, then any other subtitles. Null when the video has none of these.
 */
export function chooseCaptions(info: { language?: unknown; subtitles?: unknown; automatic_captions?: unknown }): CaptionChoice | null {
  const tracks = (value: unknown) => (value && typeof value === 'object' ? value : {}) as Record<string, CaptionFormat[] | undefined>;
  const people = tracks(info.subtitles), automatic = tracks(info.automatic_captions);
  const base = (lang: string) => lang.toLowerCase().split('-')[0];
  // A translated automatic track is fetched with a `tlang` parameter; the spoken language's own track (`<lang>-orig`, often also `<lang>`) has none.
  const untranslated = Object.keys(automatic).filter(lang => (automatic[lang] ?? []).some(format => format.url && !/[?&]tlang=/.test(format.url)));
  // A dubbed video has such a track for every audio language, so the one matching the video's own language comes first.
  const language = typeof info.language === 'string' ? base(info.language) : '', originals = untranslated.filter(lang => lang.endsWith('-orig'));
  const original = originals.find(lang => base(lang) === language) ?? originals[0] ?? untranslated.find(lang => base(lang) === language) ?? untranslated[0];
  const spoken = original ? base(original) : language;
  const written = Object.keys(people).filter(lang => lang !== 'live_chat');
  const inLanguage = (wanted: string) => wanted ? written.find(lang => lang.toLowerCase() === wanted) ?? written.find(lang => base(lang) === wanted) : undefined;
  const choice = (lang: string | undefined, isAutomatic: boolean): CaptionChoice | null =>
    lang ? { lang, automatic: isAutomatic, name: String((isAutomatic ? automatic : people)[lang]?.find(format => format.name)?.name ?? lang) } : null;
  return choice(inLanguage(spoken), false) ?? choice(original, true) ?? choice(inLanguage('en'), false) ?? choice(written[0], false);
}
/**
 * Fetches the video's details, then the captions `chooseCaptions` picks from them, with yt-dlp; the chosen browser or ~/cookies.txt is used
 * when present. Nothing but the info JSON and that one subtitle file is downloaded, and the second step reuses the saved details.
 */
export const fetchTranscript: TranscriptFetcher = async ({ url, folder, signal, onPhase, auth }) => {
  const id = youtubeId(url); if (!id) throw new Error('Not a YouTube link.');
  const executable = await findYtDlp(signal); if (!executable) throw new Error(YT_DLP_MISSING);
  const out = path.join(folder, 'video'); fs.mkdirSync(out, { recursive: true });
  const common = ['--skip-download', ...YT_DLP_OPTIONS, '--quiet', '--no-warnings', '-o', '%(id)s.%(ext)s', ...youtubeCookieArgs(auth)];
  const ytDlp = async (args: string[]) => {
    const result = await run(executable, [...common, ...args], out, signal, 180_000);
    if (result.code !== 0) throw youtubeDownloadError(result.code, result.output, auth?.youtubeBrowser);
  };
  onPhase('Fetching transcript with yt-dlp');
  await ytDlp(['--write-info-json', `https://www.youtube.com/watch?v=${id}`]);
  const infoFile = fs.readdirSync(out).find(f => f.endsWith('.info.json'));
  if (!infoFile) throw new Error('yt-dlp did not save the video’s details, so there is nothing to distill.');
  const info = JSON.parse(fs.readFileSync(path.join(out, infoFile), 'utf8')) as Record<string, unknown>;
  const captions = chooseCaptions(info);
  if (!captions) throw new Error('This video has no captions, so there is nothing to distill.');
  onPhase(`Fetching ${captions.name} captions with yt-dlp`);
  // --sub-langs takes regular expressions.
  await ytDlp([captions.automatic ? '--write-auto-subs' : '--write-subs', '--sub-langs', captions.lang.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), '--sub-format', 'vtt', '--load-info-json', infoFile]);
  const vtt = fs.readdirSync(out).find(f => f.endsWith(`.${captions.lang}.vtt`));
  if (!vtt) throw new Error(`yt-dlp did not save the video’s ${captions.name} captions. Retry this run.`);
  const transcript = cleanVtt(fs.readFileSync(path.join(out, vtt), 'utf8'));
  if (!transcript.trim()) throw new Error('The captions were empty after cleaning.');
  fs.writeFileSync(path.join(out, 'transcript.txt'), transcript);
  const chapters = Array.isArray(info.chapters) ? (info.chapters as { title?: string; start_time?: number }[]).map(c => ({ title: String(c.title ?? ''), start: Number(c.start_time ?? 0) })) : [];
  return { id, url: String(info.webpage_url ?? `https://www.youtube.com/watch?v=${id}`), title: String(info.title ?? id), channel: String(info.channel ?? info.uploader ?? ''), durationSeconds: Number(info.duration ?? 0), uploadDate: String(info.upload_date ?? ''), description: String(info.description ?? ''), chapters, transcript, language: captions.lang };
};
/** Markdown attachment stored with the video item: metadata, chapters, then the full transcript. */
export function transcriptMarkdown(video: VideoTranscript): string {
  const meta = [`# ${video.title}`, '', `- Channel: ${video.channel || 'unknown'}`, `- Duration: ${timestamp(video.durationSeconds)}`, video.uploadDate ? `- Published: ${video.uploadDate.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')}` : '', `- URL: ${video.url}`, `- Captions: ${video.language}`].filter(Boolean);
  const chapters = video.chapters.length ? ['', '## Chapters', ...video.chapters.map(c => `- ${timestamp(c.start)} ${c.title}`)] : [];
  return [...meta, ...chapters, '', '## Transcript', '', video.transcript, ''].join('\n');
}
