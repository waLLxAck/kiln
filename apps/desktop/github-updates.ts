import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { CHECK_TIMEOUT_MS, GitHubUpdates, type InstallKind, type Updater } from '../../packages/updates/github';
import { isSignedReleaseBuild, releaseUpdateVerifier, signedUpdateCodeSignature } from './release-trust';
export { RELEASES } from '../../packages/updates/github';

/**
 * How this copy can take an update. Windows installs, AppImages and .deb packages update in place through electron-updater;
 * the .deb asks for the administrator password. Ordinary macOS builds are not signed with an Apple Developer ID, which macOS
 * requires before an app may replace itself, so they (and the Linux tar.gz, which has no installer) download from the releases
 * page; a signed release build for macOS (docs/KILN_CLOUD_RELEASE_TRUST.md) updates in place.
 */
export function installKind(): InstallKind {
  if (!app.isPackaged || !fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))) return 'download';
  if (process.platform === 'win32') return 'app';
  if (process.platform === 'darwin') return isSignedReleaseBuild() ? 'app' : 'download';
  if (process.platform !== 'linux') return 'download';
  if (process.env.APPIMAGE) return 'app';
  try { return fs.readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim() === 'deb' ? 'app' : 'download'; } catch { return 'download'; }
}
/**
 * electron-updater set to wait for the user: it never downloads or installs on its own, and never goes back to an older version.
 * In a signed build its Windows signature hook is Kiln's own pinned-publisher check, whatever app-update.yml (outside the signed
 * archive) says.
 */
async function loadUpdater(log: (event: string, fields?: Record<string, unknown>) => void): Promise<Updater> {
  const { autoUpdater } = await import('electron-updater');
  autoUpdater.autoDownload = false; autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowDowngrade = false; autoUpdater.allowPrerelease = false;
  if (isSignedReleaseBuild()) {
    autoUpdater.setFeedURL({ provider: 'github', owner: 'waLLxAck', repo: 'kiln' });
    autoUpdater.disableWebInstaller = true;
    if ('verifyUpdateCodeSignature' in autoUpdater) (autoUpdater as { verifyUpdateCodeSignature: typeof signedUpdateCodeSignature }).verifyUpdateCodeSignature = signedUpdateCodeSignature;
  }
  autoUpdater.logger = { info: () => {}, debug: () => {}, warn: (message: unknown) => log('update.warn', { message: String(message) }), error: (message: unknown) => log('update.error', { message: String(message) }) };
  return autoUpdater as unknown as Updater;
}
export function createGitHubUpdates(log: (event: string, fields?: Record<string, unknown>) => void) {
  // Node's fetch, not net.fetch: net.fetch reports an empty Response.url after a redirect, and the redirect target is the answer here.
  return new GitHubUpdates(app.getVersion(), installKind(), log, (url, init) => fetch(url, init), () => loadUpdater(log), CHECK_TIMEOUT_MS, releaseUpdateVerifier());
}
