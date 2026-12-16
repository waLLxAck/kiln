import type { UpdateStage } from '../protocol/schema';
import { invariant } from '../domain/errors';
import { newerVersion } from './service';
import type { UpdateInfoLike, UpdateVerifier, VerifiedUpdate } from './release-integrity';

export const RELEASES = 'https://github.com/waLLxAck/kiln/releases';
/** First check shortly after launch, then on a slow timer. A check is one small request to github.com; nothing is scanned or indexed. */
export const FIRST_CHECK_MS = 15_000, CHECK_EVERY_MS = 30 * 60_000;
/** A check that gets no answer in this long fails, so "Check now" never waits on a stalled connection. */
export const CHECK_TIMEOUT_MS = 15_000;
/**
 * A failed automatic check (often a network still coming back after sleep or sign-in) is tried again after these waits, without
 * showing an error; one that still fails after them is shown. "Check now" always shows why it failed.
 */
export const RETRY_MS = [60_000, 5 * 60_000];
const AUTOMATIC = new Set(['startup', 'timer', 'retry']);
/** app: downloads and installs in place; download: the new version is downloaded from its release page by hand. */
export type InstallKind = 'app' | 'download';
type Fetch = (url: string, init: { method: string; redirect: 'follow'; cache: 'no-store'; signal?: AbortSignal }) => Promise<{ status: number; url: string; headers: { get(name: string): string | null } }>;

/**
 * Newest published version: github.com redirects /releases/latest to the release's tag page, so one HEAD request answers it without
 * the rate-limited API. Pass a fetch that reports the final URL after a redirect: Node's does; Electron's net.fetch leaves it empty.
 * No release yet is null; an answer that names no tag is an error, never a silent "up to date".
 */
export async function latestRelease(fetcher: Fetch, timeoutMs = CHECK_TIMEOUT_MS): Promise<{ version: string; url: string } | null> {
  const response = await fetcher(`${RELEASES}/latest`, { method: 'HEAD', redirect: 'follow', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
  if (response.status === 404) return null;
  const location = response.url.includes('/releases/tag/') ? response.url : response.headers.get('location') ?? '';
  const match = location.match(/\/releases\/tag\/(v?(\d+\.\d+\.\d+))$/);
  if (!match) throw new Error(`GitHub answered ${response.status} without naming the latest release.`);
  return { version: match[2], url: `${RELEASES}/tag/${match[1]}` };
}

/** The parts of electron-updater's AppUpdater this uses, so tests can stand in for it. */
export type Updater = {
  checkForUpdates(): Promise<{ updateInfo: UpdateInfoLike } | null>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void;
  on(event: 'download-progress', listener: (info: { percent: number }) => void): unknown;
  on(event: 'update-downloaded', listener: (info: { version: string; downloadedFile?: string }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
};
type Log = (event: string, fields?: Record<string, unknown>) => void;
/** electron-updater takes no signal, so its check is raced against the same limit; a late answer is ignored. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(ms / 1000)} seconds`)), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
/**
 * Checks GitHub releases on a timer and, where the platform allows, downloads and installs them when the user asks. Never downloads
 * on its own. A signed build passes a `verifier` (packages/updates/release-integrity.ts): then an update is downloaded only once
 * its signed manifest checks out and it is newer, becomes ready only once the downloaded file matches, and is installed only
 * after the file is checked once more. A failed check leaves nothing to install.
 */
export class GitHubUpdates {
  private stage: UpdateStage = { state: 'idle' };
  private latest: { version: string; url: string } | null = null;
  private checkedAt = '';
  private error = '';
  private checking?: Promise<void>;
  private updater?: Promise<Updater>;
  private restarting = false;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private retry?: ReturnType<typeof setTimeout>;
  /** Checks in a row that got no answer. */
  private failures = 0;
  /** Someone asked for the check under way (Check now), so its failure is shown at once rather than retried quietly. */
  private asked = false;
  /** A signed build's update being downloaded or ready: what its manifest allows, and the file once downloaded. */
  private verified?: { update: VerifiedUpdate; file?: string };
  constructor(private current: string, readonly install: InstallKind, private log: Log, private fetcher: Fetch, private loadUpdater: () => Promise<Updater>, private timeoutMs = CHECK_TIMEOUT_MS, private verifier?: UpdateVerifier, private retryMs = RETRY_MS) {}
  /** The updater is loaded on first use, not at startup. */
  private load() {
    return this.updater ??= this.loadUpdater().then(updater => {
      updater.on('download-progress', ({ percent }) => { if (this.stage.state === 'preparing') this.stage = { ...this.stage, progress: Math.min(99, Math.floor(percent)) }; });
      updater.on('update-downloaded', ({ version, downloadedFile }) => {
        if (!this.verifier) { this.stage = { state: 'ready', version }; this.log('update.downloaded', { version }); return; }
        void this.checkDownloaded(version, downloadedFile);
      });
      updater.on('error', error => {
        if (this.stage.state === 'preparing' || (this.verifier && this.stage.state === 'ready')) {
          this.verified = undefined; this.stage = { state: 'failed', message: error.message };
        }
      });
      return updater;
    });
  }
  /** A signed build's update is ready only once the downloaded file is, byte for byte, one its signed manifest lists. */
  private async checkDownloaded(version: string, file: string | undefined) {
    const verified = this.verified;
    try {
      if (!verified || verified.update.version !== version || !file || this.stage.state !== 'preparing' || verified.file) throw new Error('The downloaded update isn’t the one that was checked.');
      verified.file = file;
      await this.verifier!.downloaded(file, verified.update);
      if (this.verified !== verified || this.stage.state !== 'preparing') return;
      this.stage = { state: 'ready', version }; this.log('update.downloaded', { version, verified: true });
    } catch (error) {
      if (this.verified !== verified) return;
      this.verified = undefined;
      this.untrusted(error);
    }
  }
  private untrusted(error: unknown) {
    const message = `Kiln won’t install this update: ${error instanceof Error ? error.message : String(error)}`;
    this.stage = { state: 'failed', message }; this.log('update.untrusted', { message });
  }
  start() {
    if (this.timers.length) return;
    this.timers.push(setTimeout(() => void this.check('startup'), FIRST_CHECK_MS), setInterval(() => void this.check('timer'), CHECK_EVERY_MS));
  }
  stop() { for (const timer of this.timers) clearTimeout(timer); this.timers = []; clearTimeout(this.retry); this.retry = undefined; }
  /** One check at a time; a download in progress or waiting for a restart is not interrupted. */
  check(reason: string): Promise<void> {
    if (this.stage.state === 'preparing' || this.stage.state === 'ready') return Promise.resolve();
    // Check now joining an automatic check that is already under way still hears why it failed.
    if (!AUTOMATIC.has(reason)) this.asked = true;
    return this.checking ??= (async () => {
      let answered = true;
      try {
        let release: { version: string; url: string } | null;
        if (this.install === 'app') {
          const result = await withTimeout(this.load().then(u => u.checkForUpdates()), this.timeoutMs);
          release = result ? { version: result.updateInfo.version, url: `${RELEASES}/tag/v${result.updateInfo.version}` } : null;
          // A signed build offers only an update whose signed manifest checks out (downloading checks it again).
          if (release && this.verifier && newerVersion(release.version, this.current)) {
            const found = release;
            try { await withTimeout(this.verifier.candidate(result!.updateInfo), this.timeoutMs * 2); }
            catch (error) {
              this.latest = null; this.error = `Kiln found version ${found.version} but won’t install it: ${error instanceof Error ? error.message : String(error)} Download it from the releases page if you trust it.`;
              this.log('update.untrusted', { reason, version: found.version, message: this.error });
              return;
            }
          }
        } else release = await latestRelease(this.fetcher, this.timeoutMs);
        this.latest = release && newerVersion(release.version, this.current) ? release : null;
        this.error = ''; this.log('update.checked', { reason, available: this.latest?.version ?? null });
      } catch (error) {
        answered = false; this.failures++;
        const message = `Could not reach GitHub: ${error instanceof Error ? error.message : String(error)}`;
        const wait = !this.asked && this.timers.length ? this.retryMs[this.failures - 1] : undefined;
        if (wait === undefined) this.error = message;
        else { clearTimeout(this.retry); this.retry = setTimeout(() => { this.retry = undefined; void this.check('retry'); }, wait); }
        this.log('update.checkFailed', { reason, message, failures: this.failures, retryMs: wait ?? null });
      }
      // checkedAt is the last check GitHub answered, so "the latest release" is never claimed from a check that failed.
      finally { if (answered) { this.failures = 0; this.checkedAt = new Date().toISOString(); clearTimeout(this.retry); this.retry = undefined; } this.checking = undefined; this.asked = false; }
    })();
  }
  status() { return { available: this.latest ? { version: this.latest.version, path: this.latest.url } : null, stage: this.stage, checkedAt: this.checkedAt, error: this.error }; }
  async download(version: string) {
    invariant(this.install === 'app', 'UPDATE_UNSUPPORTED', 'This copy of Kiln updates from the releases page. Download the new version there.');
    invariant(this.latest?.version === version, 'UPDATE_CHANGED', 'The available update changed. Check again before downloading it.');
    if (this.stage.state === 'preparing' || this.stage.state === 'ready') return;
    this.stage = { state: 'preparing', version, progress: 0 };
    const updater = await this.load();
    if (this.verifier) {
      // Checked again just before downloading: electron-updater downloads what its last check found, so that is what is verified.
      try {
        const result = await withTimeout(updater.checkForUpdates(), this.timeoutMs);
        if (!result) throw new Error('GitHub no longer offers this update.');
        const update = await withTimeout(this.verifier.candidate(result.updateInfo), this.timeoutMs * 2);
        if (update.version !== version) throw new Error('The available update changed. Check again before downloading it.');
        this.verified = { update };
      } catch (error) { this.verified = undefined; this.untrusted(error); return; }
    }
    void updater.downloadUpdate().catch((error: Error) => { this.stage = { state: 'failed', message: error.message }; this.log('update.downloadFailed', { message: error.message }); });
  }
  /** Quits and installs silently; Kiln starts again afterwards. `quitting` lets the windows close instead of hiding. */
  async restart(quitting: () => void) {
    invariant(this.stage.state === 'ready', 'UPDATE_NOT_READY', 'Download the update before restarting.');
    invariant(!this.restarting, 'UPDATE_BUSY', 'The update is already restarting.');
    this.restarting = true;
    const updater = await this.load();
    if (this.verifier) {
      // The file is checked once more right before it is handed to the installer: nothing changed it since it was downloaded.
      const verified = this.verified;
      try {
        if (!verified?.file || verified.update.version !== this.stage.version) throw new Error('The update to install isn’t the one that was checked.');
        await this.verifier.downloaded(verified.file, verified.update);
        if (this.verified !== verified || this.stage.state !== 'ready') throw new Error('The update changed while it was being checked.');
      } catch (error) {
        this.restarting = false;
        this.verified = undefined; this.untrusted(error);
        const stage = this.status().stage;
        invariant(false, 'UPDATE_UNTRUSTED', stage.state === 'failed' ? stage.message : 'Kiln won’t install this update.');
      }
    }
    this.log('update.restart', { from: this.current, to: this.stage.version });
    quitting(); this.stop();
    setImmediate(() => updater.quitAndInstall(true, true));
  }
}
