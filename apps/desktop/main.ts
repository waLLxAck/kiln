import { app, BrowserWindow, clipboard, ClipboardItem, dialog, globalShortcut, ipcMain, Menu, nativeImage, net, Notification, powerMonitor, protocol, safeStorage, screen, session, shell, Tray } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { AgentConsent, agentConsentDetail, usesAgent } from './agent-consent';
import { Backend } from './backend';
import { createDiagnostics } from './diagnostics';
import type { Revision, UpdateStatus } from '../../packages/protocol/schema';

import { invariant, WorkbenchError } from '../../packages/domain/errors';
import { idSchema, hashSchema } from '../../packages/protocol/schema';
import { resolveVariables } from '../../packages/domain/content';
import { atomicWrite, noLinks, now, readJson } from '../../packages/storage/files';
import { defaultLibrary, privateRoot, selectLibrary } from '../../packages/storage/config';
import { InstallerUpdates, installerPattern as INSTALLER, newerVersion } from '../../packages/updates/service';
import { createGitHubUpdates, RELEASES } from './github-updates';
import { desktopCli } from '../../packages/agent/cli';
import { folderInstallerVerifier, isSignedReleaseBuild, remoteWriteTrust } from './release-trust';
import { desktopPath } from '../../packages/providers/path';
import { commandSections } from './src/command-names';
import { notifyRunFinished, openRunScript } from './run-notifications';
import { CloudConnection } from './cloud-config';
import { DesktopEnrollment, returnToKiln } from './cloud-enrollment';
import { machineAccess } from '../../packages/cloud/machine-access';
import { CloudError, CloudService, nameSchema } from '../../packages/cloud/service';
import { convexTransport } from '../../packages/cloud/transport';
import { AccessReader, billingUrl } from '../../packages/cloud/access';
import { electronSecretBox } from '../../packages/cloud/vault';
import { confirmOpenJoining } from './machine-dialogs';
import { chooseRecoveryFile, confirmFreshStart, saveRecoveryFile } from './recovery-dialogs';
import { reportTriggers } from '../../packages/fleet/triggers';
import { inventoryRpc, paletteMayCall } from './call-policy';
import { approvedWritesAllowed, confirmSuggestion, DestinationChoices, guideBinding, guidedWritesAllowed } from './guided-policy';
import { Sharing, SharingError, carriesShareLink, convexGuestApi } from './sharing';
import { CloudSync, SyncError, type SyncDeps } from '../../packages/cloud/sync';
import { GuidedSync } from '../../packages/cloud/guided';
import { CloudConflicts } from '../../packages/cloud/conflicts';
import { CloudPreferences, PREFERENCE_TRIGGERS } from '../../packages/cloud/preferences';
import { ReleaseError } from '../../packages/cloud/releases';
import { CloudRemote } from '../../packages/cloud/remote';
import { RemoteWriteController } from '../../packages/domain/cloud-gate';
import { confirmRemote } from './remote-dialogs';
import { desktopSettingsFile, linuxPasswordStore, readPasswordStorePreference } from './password-store';

// Before the app is ready: the keyring safeStorage uses on Linux. The Secret Service where Chromium would use none (password-store.ts).
const keyring = process.platform === 'linux' ? linuxPasswordStore(process.env,
  app.commandLine.hasSwitch('password-store') ? app.commandLine.getSwitchValue('password-store') : null,
  readPasswordStorePreference(desktopSettingsFile(privateRoot()))) : null;
if (keyring?.append) app.commandLine.appendSwitch('password-store', keyring.append);
protocol.registerSchemesAsPrivileged([{ scheme: 'kiln', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
if (process.env.KILN_LOCAL || process.env.KILN_DESKTOP_DATA) {
  const isolatedUserData = process.env.KILN_DESKTOP_DATA ?? path.join(process.env.KILN_LOCAL!, 'desktop');
  fs.mkdirSync(isolatedUserData, { recursive: true }); app.setPath('userData', isolatedUserData);
}
let main: BrowserWindow;
let palette: BrowserWindow | undefined;
let tray: Tray;
let backend: Backend;
/** Kiln Cloud (packages/cloud/service.ts): off without a configured deployment, and silent until this machine is added. */
let cloud: CloudService | undefined;
let connection: CloudConnection;
let enrollment: DesktopEnrollment;
/** The session's live access decision for both sync and the Machines notice. */
let cloudAccess: AccessReader | undefined;
/** Guest share links (sharing.ts): `share.*` only, never through the worker. */
let sharing: Sharing | undefined;
/** Manual skill sync (packages/cloud/sync.ts): `cloudSync.*` only, from the main window, never through the worker. */
let cloudSync: CloudSync | undefined;
let guidedSync: GuidedSync | undefined;
let cloudConflicts: CloudConflicts | undefined;
let switchingLibrary = false;
let suspended = false;
const destinationChoices = new DestinationChoices();
/** Synced theme and distillation types (packages/cloud/preferences.ts): `cloudPrefs.*` only, from the main window. */
let cloudPrefs: CloudPreferences | undefined;
/** Remote requests (packages/cloud/remote.ts): `cloudRemote.*` only, from the main window, never through the worker. */
let cloudRemote: CloudRemote | undefined;
/**
 * The one switch that lets a remote request write on this machine (packages/domain/cloud-gate.ts). Closed until `cloudRemote`
 * opens it; its buffer goes to the backend worker and nowhere else.
 */
const remoteWrites = new RemoteWriteController();
let local = '';
let canonical = '';
const diagnostics = createDiagnostics(path.join(app.getPath('userData'), 'logs'));
const log = diagnostics.log;
const agentConsent = new AgentConsent(path.join(app.getPath('userData'), 'agent-consent.json'));
const updates = new InstallerUpdates(path.join(app.getPath('userData'), 'updates'), app.getVersion(), log, folderInstallerVerifier());
const github = createGitHubUpdates(log);
let quitting = false;
const devUrl = process.env.KILN_DEV_URL;
const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) app.quit();
app.on('second-instance', () => { main?.show(); main?.focus(); });
app.on('before-quit', () => { quitting = true; });
app.on('will-quit', () => {
  remoteWrites.close(); cloudConflicts?.close(); guidedSync?.close(); cloudRemote?.close(); cloudAccess?.close();
  globalShortcut.unregisterAll(); backend?.close(); cloudSync?.close(); cloudPrefs?.close(); void cloud?.close();
});

/** One notice of each kind at a time; clicking it opens Machines. */
const cloudNotices: { sync?: Notification; joined?: Notification } = {};
function notifyMachines(kind: keyof typeof cloudNotices, message: string) {
  if (!main || main.isDestroyed() || quitting || !Notification.isSupported()) return;
  try {
    cloudNotices[kind]?.close();
    const notice = cloudNotices[kind] = new Notification({ title: 'Kiln Cloud', body: message });
    notice.on('close', () => { if (cloudNotices[kind] === notice) delete cloudNotices[kind]; });
    notice.on('click', () => {
      if (main.isDestroyed() || cloudNotices[kind] !== notice) return;
      if (main.isMinimized()) main.restore();
      main.show(); main.focus(); main.webContents.send('kiln:command', { name: 'navigate', id: 'machines' });
    });
    notice.show();
  } catch { log('cloud.notification.failed'); }
}
/** GuidedSync supplies only an aggregate count, never skill names, paths or file contents. */
const notifySynced = (message: string) => notifyMachines('sync', message);

/** Quick search: a list beside a preview with variable fields needs more room than a plain list. */
const PALETTE = { width: 860, height: 560 };
function createWindow(compact: boolean) {
  const window = new BrowserWindow({ width: compact ? PALETTE.width : 1440, height: compact ? PALETTE.height : 940, minWidth: compact ? 600 : 1000, minHeight: compact ? 350 : 650, show: false, icon: path.join(app.getAppPath(), 'assets/kiln.png'), title: 'Kiln', backgroundColor: '#17171d', autoHideMenuBar: true, ...(compact ? { frame: false, resizable: false, skipTaskbar: true } : {}), webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.on('unresponsive', () => log('window.unresponsive', { compact }));
  window.on('responsive', () => log('window.responsive', { compact }));
  window.webContents.on('render-process-gone', (_event, details) => log('renderer.gone', { compact, reason: details.reason, exitCode: details.exitCode }));
  window.on('close', event => { if (!quitting) { event.preventDefault(); window.hide(); } });
  void window.loadURL(devUrl ? `${devUrl}${compact ? '/#palette' : ''}` : `kiln://app/index.html${compact ? '#palette' : ''}`);
  if (!compact) window.once('ready-to-show', () => window.show());
  return window;
}
/** Quick search goes away when you click elsewhere, like a menu, but not while one of its dialogs (Fill in variables) is open. */
async function hideOnBlur(window: BrowserWindow) {
  if (window.isDestroyed() || !window.isVisible() || window.isFocused()) return;
  const dialogOpen = await window.webContents.executeJavaScript(`Boolean(document.querySelector('dialog[open]'))`).catch(() => true);
  if (!dialogOpen && !window.isDestroyed() && !window.isFocused()) window.hide();
}
function openPalette() {
  if (!palette || palette.isDestroyed()) { const window = palette = createWindow(true); window.on('blur', () => void hideOnBlur(window)); }
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  palette.setPosition(Math.round(area.x + (area.width - PALETTE.width) / 2), Math.round(area.y + area.height * .2));
  palette.show(); palette.focus();
}
async function registerShortcut(shortcut: string) {
  const previous = (await backend.call('settings')).shortcut;
  globalShortcut.unregisterAll();
  let registered = false;
  try { registered = globalShortcut.register(shortcut, openPalette); } catch { /* Invalid accelerator is surfaced below. */ }
  if (!registered) {
    try { globalShortcut.register(previous, openPalette); } catch { /* Settings remain unchanged when neither shortcut is available. */ }
    throw new WorkbenchError('SHORTCUT_UNAVAILABLE', 'This shortcut is invalid or already in use. Choose another in Settings.');
  }
}
async function pickDirectory(title?: string) { const result = await dialog.showOpenDialog(main, { title, properties: ['openDirectory', 'createDirectory'] }); return result.canceled ? null : result.filePaths[0]; }
/** Newest installer in the update source (its top level or one folder down, matching `release/<version>/`) whose version is above the running app. Local files only; nothing is downloaded. */
/** Where this build was made, recorded by scripts/build.mjs. Lets the installed app default to that repository's release folder. */
function buildInfo(): { sourceRoot?: string; releaseDir?: string; commit?: string; builtAt?: string; cloud?: { convexUrl?: string; httpUrl?: string; accountUrl?: string } } {
  try { return readJson(path.join(app.getAppPath(), 'dist', 'build-info.json')) as ReturnType<typeof buildInfo>; } catch { return {}; }
}
/** Watching a folder runs the Windows NSIS installer from it; that developer path exists only on Windows. */
const updaterSupported = process.platform === 'win32';
/**
 * Where updates come from. Published builds follow GitHub releases. A local build watches its repository's release folder, for
 * developers; Settings can choose another folder, switch to GitHub ("github") or turn checks off ("off").
 */
function updateSource(): { kind: UpdateStatus['sourceKind']; folder: string } {
  if (process.env.KILN_DISABLE_AUTO_UPDATE === '1') return { kind: 'off', folder: '' };
  const file = path.join(local, 'settings.json'); const chosen = local && fs.existsSync(file) ? String((readJson(file) as { updateSource?: string }).updateSource ?? '') : '';
  if (chosen === 'off') return { kind: 'off', folder: '' };
  if (chosen === 'github') return { kind: 'github', folder: '' };
  if (chosen) return { kind: 'setting', folder: chosen };
  const releaseDir = buildInfo().releaseDir;
  return releaseDir ? { kind: 'build', folder: releaseDir } : { kind: 'github', folder: '' };
}
/** GitHub checks run on their own timer only while GitHub is the source. */
function syncUpdateTimer() { if (updateSource().kind === 'github') github.start(); else github.stop(); }
/** `force` checks GitHub now; otherwise its last result is returned, so opening Settings or focusing the window never touches the network. */
async function checkUpdate(force = false): Promise<UpdateStatus> {
  const current = app.getVersion(), status: UpdateStatus = { current, source: '', sourceKind: 'none', packaged: app.isPackaged, available: null, stage: updates.status(), commit: buildInfo().commit ?? '', supported: updaterSupported };
  const { kind, folder: source } = updateSource();
  if (kind === 'off') return { ...status, sourceKind: 'off' };
  if (kind === 'github') {
    if (force) await github.check('manual');
    const { error, ...state } = github.status();
    return { ...status, ...state, ...(error ? { error } : {}), source: RELEASES, sourceKind: 'github', supported: true, install: github.install };
  }
  if (!updaterSupported) return status;
  status.source = source; status.sourceKind = kind;
  try {
    if (!fs.existsSync(source)) return { ...status, error: 'The update folder does not exist.' };
    const candidates: { version: string; path: string }[] = [];
    const scan = (folder: string, depth: number) => { for (const entry of fs.readdirSync(folder, { withFileTypes: true })) { const full = path.join(folder, entry.name); if (entry.isFile()) { const match = entry.name.match(INSTALLER); if (match) candidates.push({ version: match[1], path: full }); } else if (entry.isDirectory() && depth > 0 && !entry.isSymbolicLink()) scan(full, depth - 1); } };
    scan(source, 1);
    candidates.sort((a, b) => newerVersion(a.version, b.version) ? -1 : newerVersion(b.version, a.version) ? 1 : 0);
    status.available = candidates.find(c => newerVersion(c.version, current)) ?? null;
  } catch (error) { status.error = error instanceof Error ? error.message : String(error); }
  return status;
}
/** Both windows re-read the current library. No settings or paths cross in the notification. */
function preferencesChanged() {
  for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.webContents.send('kiln:preferences-applied');
}
async function desktopCall(method: string, args: unknown, sender: BrowserWindow) {
  if (usesAgent(method, args)) await agentConsent.require(() => dialog.showMessageBox(sender, {
    type: 'warning', title: 'Using your agent CLI', message: 'Allow Kiln to run your installed agent CLI?',
    detail: agentConsentDetail(),
    buttons: ['Cancel', 'Agree and continue'], defaultId: 0, cancelId: 0, checkboxLabel: "Don’t show again", checkboxChecked: false,
  }), { session: method === 'agent.chat' ? 'chat' : method === 'agent.compare' || method === 'cloudConflict.ask' ? 'compare' : undefined });
  switch (method) {
    // IPC waits for `opening` before dispatching this, including the private library paths.
    case 'desktop.ready': return true;
    case 'desktop.resetAgentConsent': agentConsent.reset(); return true;
    case 'desktop.exportSession': {
      const { id } = z.object({ id: idSchema }).parse(args);
      const answer = await dialog.showMessageBox(sender, { type: 'warning', title: 'Export private conversation', message: 'This transcript may contain private messages, local paths and tool output.', detail: 'Exporting creates a separate file for you to review and share. It will not be added to your library or pushed to GitHub.', buttons: ['Cancel', 'Export conversation'], defaultId: 0, cancelId: 0 });
      if (answer.response !== 1) return null;
      const result = await dialog.showSaveDialog(sender, { defaultPath: 'kiln-conversation.jsonl', filters: [{ name: 'Session transcript', extensions: ['jsonl'] }] });
      if (result.canceled || !result.filePath) return null;
      const text = await backend.call<string>('rpc', 'agent.exportSession', { id });
      atomicWrite(result.filePath, text); return { destination: result.filePath };
    }
    case 'desktop.theme': {
      const value = z.object({ theme: z.enum(['light', 'dark', 'system']) }).parse(args);
      await backend.call('saveSettings', value, canonical);
      return value;
    }
    case 'desktop.openUrl': {
      // Only the pages setup needs; everything else the user opens from their own items.
      const { url } = z.object({ url: z.string().url() }).parse(args);
      invariant(['https://cli.github.com/', 'https://github.com/'].some(prefix => url.startsWith(prefix)), 'INVALID_URL', 'Only GitHub pages can be opened from here.');
      await shell.openExternal(url); return true;
    }
    case 'desktop.openContentUrl': {
      const { url } = z.object({ url: z.string().url() }).parse(args);
      invariant(['https:', 'http:'].includes(new URL(url).protocol), 'INVALID_URL', 'Only web links can be opened.');
      await shell.openExternal(url); return true;
    }
    case 'desktop.agentSettings': {
      const value = z.object({ codexModel: z.string().max(80), codexEffort: z.string().max(20), commitModel: z.string().max(80).optional(), commitEffort: z.string().max(20).optional() }).parse(args);
      await backend.call('saveSettings', value, canonical);
      return value;
    }
    case 'desktop.openAgentJob': { const { id } = z.object({ id: idSchema }).parse(args); const folder = path.join(local, 'agent-jobs', id); noLinks(folder); const error = await shell.openPath(folder); invariant(!error, 'OPEN_FAILED', error); return true; }
    case 'desktop.openLogs': { await diagnostics.flush(); const error = await shell.openPath(diagnostics.folder); invariant(!error, 'OPEN_FAILED', error); return true; }
    case 'desktop.telemetry': {
      const value = z.object({ event: z.enum(['renderer.stall', 'renderer.longTask', 'renderer.error', 'renderer.rejection', 'renderer.click']), durationMs: z.number().min(0).max(86400000).optional(), target: z.string().max(80).optional() }).parse(args);
      log(value.event, { durationMs: value.durationMs, target: value.target, window: sender === main ? 'main' : 'palette' }); return true;
    }
    case 'desktop.chooseDirectory':
      if ((args as { purpose?: unknown }).purpose === 'skillDestination') {
        invariant(sender === main && !switchingLibrary, 'CLOUD_STATE', 'Choose a skills folder in the current library.');
        return destinationChoices.choose(() => pickDirectory('Choose a personal skills folder for Kiln to manage'));
      }
      return pickDirectory();
    case 'targets.checkDestination':
      invariant(sender === main && !switchingLibrary, 'CLOUD_STATE', 'Choose a skills folder in the current library.');
      return destinationChoices.check(args, checked => backend.call('rpc', method, checked));
    case 'targets.prepareDestinations':
      invariant(sender === main && !switchingLibrary, 'CLOUD_STATE', 'Choose skills folders in the current library.');
      return backend.call('rpc', method, destinationChoices.prepare(args));
    case 'desktop.updateCheck': return checkUpdate(z.object({ force: z.boolean().default(false) }).parse(args ?? {}).force);
    case 'desktop.updateSource': {
      const library = canonical;
      // clear: the default for this build (GitHub, or a local build's release folder); github: GitHub releases; off: stop checking; path: watch that folder; otherwise ask for one.
      const value = z.object({ clear: z.boolean().default(false), off: z.boolean().default(false), github: z.boolean().default(false), path: z.string().min(1).max(1000).optional() }).parse(args ?? {});
      if (value.path) invariant(fs.existsSync(value.path) && fs.statSync(value.path).isDirectory(), 'INVALID_FOLDER', 'The update folder does not exist.');
      const chosen = value.off ? 'off' : value.github ? 'github' : value.clear ? '' : value.path ?? await pickDirectory(); if (chosen === null) return checkUpdate();
      await backend.call('saveSettings', { updateSource: chosen }, library);
      syncUpdateTimer(); return checkUpdate(updateSource().kind === 'github');
    }
    case 'desktop.updatePrepare': {
      const { version } = z.object({ version: z.string() }).parse(args);
      if (updateSource().kind === 'github') { await github.download(version); return checkUpdate(); }
      invariant(updaterSupported, 'UPDATE_UNSUPPORTED', 'Watching a folder for installers works on Windows only. Download the new version from the releases page.');
      const status = await checkUpdate(); invariant(status.available, 'NO_UPDATE', 'No newer installer was found in the update folder.');
      invariant(status.available.version === version, 'UPDATE_CHANGED', 'The available update changed. Check again before preparing it.');
      updates.prepare(status.available);
      return checkUpdate();
    }
    case 'desktop.updateRestart': {
      if (updateSource().kind === 'github') { await github.restart(() => { quitting = true; }); return true; }
      invariant(updaterSupported, 'UPDATE_UNSUPPORTED', 'In-app updates are only available on Windows. Download the new version from the releases page.');
      await updates.restart(installer => new Promise<void>((resolve, reject) => {
        const child = spawn(installer, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
      }), () => { setTimeout(() => { quitting = true; app.quit(); }, 400); });
      return true;
    }
    case 'desktop.palette': openPalette(); return true;
    case 'desktop.hide': sender.hide(); return true;
    case 'desktop.command': {
      // Quick search asks the main window to act (capture, open or test an item, go to a section…); the renderer handles it in useKilnCommands.
      const command = z.union([
        z.object({ name: z.enum(['open-item', 'test-item', 'ask-item', 'score-item', 'tune-item']), id: idSchema }),
        z.object({ name: z.literal('navigate'), id: z.enum(commandSections) }),
        z.object({ name: z.enum(['capture', 'sync-installs', 'new-collection', 'toggle-theme', 'check-updates']) }),
      ]).parse(args);
      // An item that no longer exists fails here, in the palette, rather than as a blank page in the main window.
      if (command.name !== 'navigate' && 'id' in command) await backend.call('rpc', 'items.read', { id: command.id });
      main.show(); main.focus(); main.webContents.send('kiln:command', command); palette?.hide(); return true;
    }
    case 'desktop.workbench': {
      const { id } = z.object({ id: idSchema.optional() }).parse(args);
      if (id) {
        await backend.call('rpc', 'items.read', { id });
        await main.webContents.executeJavaScript(`location.hash = ${JSON.stringify('item=' + encodeURIComponent(id) + '&open=' + Date.now())}`);
      }
      main.show(); main.focus(); palette?.hide(); return true;
    }
    case 'desktop.attach': {
      const { root } = z.object({ root: z.string().min(1) }).parse(args); noLinks(root);
      invariant(!switchingLibrary, 'LIBRARY_CHANGED', 'Wait for Kiln to finish opening the current library.');
      switchingLibrary = true;
      destinationChoices.clear();
      // Guest share links: consent, links being made and received skills belong to one library instance. Dropped before the switch
      // (nothing queued after this can reach the next library) and again after it (nothing that started meanwhile survives).
      try {
        cloud?.libraryChanging(); cloudRemote?.libraryChanging(); cloudConflicts?.libraryChanging(); guidedSync?.libraryChanging();
        sharing?.libraryChanged(); cloudPrefs?.libraryChanging(); cloudSync?.libraryChanging();
        ({ local, canonical } = await backend.call('attach', root)); selectLibrary(root);
      } finally {
        switchingLibrary = false;
        sharing?.libraryChanged(); cloudRemote?.libraryChanged(); cloudPrefs?.libraryChanged();
        cloud?.libraryChanged(); cloudSync?.libraryChanged(); guidedSync?.libraryChanged(); cloudConflicts?.libraryChanged();
      }
      backend.onLibraryChanged?.();
      return backend.call('snapshot');
    }
    case 'desktop.copy': {
      const a = z.object({ id: idSchema, revision: hashSchema, variables: z.record(z.string(), z.string()).default({}) }).parse(args);
      const revision = await backend.call<Revision>('getRevision', a.id, a.revision); const text = resolveVariables(revision.content, a.variables);
      if (revision.kind === 'image') {
        const asset = Object.entries(revision.files).find(([name]) => /\.(png|jpe?g|gif|webp)$/i.test(name));
        invariant(asset, 'ASSET_MISSING', 'This item has no supported image.');
        const image = nativeImage.createFromBuffer(Buffer.from(asset[1], 'base64'));
        invariant(!image.isEmpty(), 'INVALID_IMAGE', 'The imported bytes are not a supported image.'); await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })]);
      } else await clipboard.writeText(text);
      await backend.call('observe', { schemaVersion: 1, eventId: randomUUID(), itemId: a.id, revision: a.revision, kind: 'copied', source: 'kiln', confidence: 'observed', occurredAt: now() }); return true;
    }
    case 'desktop.copyTrial': {
      const { id } = z.object({ id: idSchema }).parse(args); const file = path.join(local, 'runs', id, 'prompt.md'); noLinks(file);
      invariant(fs.existsSync(file), 'LOCAL_OUTPUT_MISSING', 'This run folder belongs to another machine or was removed.');
      await clipboard.writeText(fs.readFileSync(file, 'utf8')); return true;
    }
    case 'desktop.copyConversion': {
      const a = z.object({ id: idSchema, revision: hashSchema }).parse(args);
      const revision = await backend.call<Revision>('getRevision', a.id, a.revision);
      await clipboard.writeText(`Use the source prompt from Kiln item ${a.id}, revision ${a.revision}. Propose a reusable skill with: name, description, trigger, required inputs, repeatable procedure, checks, limitations. Do not approve or install it.\n\n${revision.content}`);
      return true;
    }
    case 'desktop.openRun': {
      const { id } = z.object({ id: idSchema }).parse(args); const folder = path.join(local, 'runs', id); noLinks(folder);
      invariant(fs.existsSync(folder), 'LOCAL_OUTPUT_MISSING', 'This run folder is unavailable on this machine.');
      const error = await shell.openPath(folder); invariant(!error, 'OPEN_FAILED', error); return true;
    }
    case 'desktop.trialOutput': {
      const { id } = z.object({ id: idSchema }).parse(args); const folder = path.join(local, 'runs', id); noLinks(folder);
      const read = (name: string) => fs.existsSync(path.join(folder, name)) ? fs.readFileSync(path.join(folder, name), 'utf8') : '';
      return { output: read('output.md'), reference: read('output-reference.json'), prompt: read('prompt.md') };
    }
    case 'desktop.openItem': {
      const { id } = z.object({ id: idSchema }).parse(args); const revision = await backend.call<Revision>('getRevision', id);
      const firstLine = revision.content.trim().split('\n')[0];
      // Links always open in the browser; tools and resources distilled from videos do too when they lead with their URL.
      if (revision.kind === 'link' || (['tool', 'resource', 'source'].includes(revision.kind) && /^https?:\/\/\S+$/i.test(firstLine))) { const url = new URL(firstLine); invariant(['https:', 'http:'].includes(url.protocol), 'INVALID_URL', 'Only web URLs can be opened.'); await shell.openExternal(url.href); }
      else if (revision.kind === 'reference') { shell.showItemInFolder(await backend.call('referencePath', id)); }
      else if (['image', 'file'].includes(revision.kind)) {
        const asset = Object.entries(revision.files)[0]; invariant(asset, 'ASSET_MISSING', 'No imported asset is attached.');
        const file = path.join(local, 'previews', revision.hash, path.basename(asset[0])); atomicWrite(file, Buffer.from(asset[1], 'base64')); shell.showItemInFolder(file);
      } else shell.showItemInFolder(path.join(path.join(canonical, 'items', id), 'content.md'));
      await backend.call('observe', { schemaVersion: 1, eventId: randomUUID(), itemId: id, revision: revision.hash, kind: 'opened', source: 'kiln', confidence: 'observed', occurredAt: now() }); return true;
    }
    case 'desktop.importFile': {
      const { kind } = z.object({ kind: z.enum(['image', 'file', 'reference']) }).parse(args);
      const result = await dialog.showOpenDialog(main, { properties: ['openFile'], ...(kind === 'image' ? { filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }] } : {}) });
      return result.canceled ? null : backend.call('importFile', result.filePaths[0], kind);
    }
    case 'desktop.importResource': {
      const a = z.object({ root: z.string(), relative: z.string() }).parse(args);
      return backend.call('importResource', a.root, a.relative);
    }
    case 'desktop.addAttachment': {
      const a = z.object({ id: idSchema, expect: hashSchema, relative: z.string().min(1) }).parse(args);
      const result = await dialog.showOpenDialog(main, { properties: ['openFile'] });
      return result.canceled ? null : backend.call('addAttachment', a.id, a.expect, result.filePaths[0], a.relative);
    }
    case 'desktop.removeAttachment': {
      const a = z.object({ id: idSchema, expect: hashSchema, relative: z.string().min(1) }).parse(args);
      return backend.call('removeAttachment', a.id, a.expect, a.relative);
    }
    case 'desktop.importBundle': {
      const result = await dialog.showOpenDialog(main, { properties: ['openFile'], filters: [{ name: 'Kiln export', extensions: ['json'] }] });
      return result.canceled ? null : backend.call('importLibrary', result.filePaths[0]);
    }
    case 'desktop.export': {
      const result = await dialog.showSaveDialog(main, { defaultPath: `kiln-export-${new Date().toISOString().slice(0, 10)}.json`, filters: [{ name: 'Kiln export', extensions: ['json'] }] });
      return result.canceled || !result.filePath ? null : backend.call('exportLibrary', result.filePath);
    }
    case 'desktop.revealPath': {
      // Only paths inside an enrolled environment can be revealed; nothing is launched.
      const { path: target } = z.object({ path: z.string().min(1) }).parse(args); const targets = await backend.call<{ root: string }[]>('rpc', 'targets.list');
      invariant(targets.some(t => path.resolve(target).toLowerCase().startsWith(path.resolve(t.root).toLowerCase() + path.sep)), 'INVALID_PATH', 'This path is outside every enrolled environment.');
      invariant(fs.existsSync(target), 'OPEN_FAILED', 'This folder no longer exists.'); shell.showItemInFolder(path.resolve(target)); return true;
    }
    case 'desktop.chooseFile': {
      // Any text file on this machine can be added to the Config files tab; the picker is the only way to name one.
      const result = await dialog.showOpenDialog(main, { properties: ['openFile'], filters: [{ name: 'Text files', extensions: ['md', 'txt', 'ps1', 'psm1', 'json', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'sh'] }, { name: 'All files', extensions: ['*'] }] });
      return result.canceled ? null : result.filePaths[0];
    }
    case 'desktop.revealHomeFile': {
      // Only files the Config files tab lists can be revealed or opened; scripts are revealed, never run.
      const { key, open } = z.object({ key: z.string().min(1).max(120), open: z.boolean().default(false) }).parse(args);
      const file = await backend.call<{ path: string; exists: boolean }>('rpc', 'home.read', { key });
      invariant(file.exists, 'OPEN_FAILED', 'This file does not exist yet. Create it first.');
      if (open && /\.(md|txt|json|ya?ml|toml|ini|cfg|conf)$/i.test(file.path)) { const error = await shell.openPath(file.path); invariant(!error, 'OPEN_FAILED', error); }
      else shell.showItemInFolder(file.path);
      return true;
    }
    case 'desktop.openAttachment': {
      // Documents and images open in their default app; anything executable is only revealed in Explorer.
      const a = z.object({ id: idSchema, relative: z.string().min(1) }).parse(args); const revision = await backend.call<Revision>('getRevision', a.id);
      const content = revision.files[a.relative]; invariant(content, 'ASSET_MISSING', 'This file is not part of the current revision.');
      const file = path.join(local, 'previews', revision.hash, ...a.relative.split('/')); atomicWrite(file, Buffer.from(content, 'base64'));
      if (/\.(png|jpe?g|gif|webp|bmp|svg|avif|pdf|txt|md|json|csv|ya?ml|toml)$/i.test(a.relative)) { const error = await shell.openPath(file); invariant(!error, 'OPEN_FAILED', error); }
      else shell.showItemInFolder(file);
      return true;
    }
    // Kiln Cloud: fixed actions answered by the main process, which alone holds this machine's keys. Results are display data.
    case 'cloud.state': {
      const server = connection.view();
      return server ? { ...cloud!.state(), server } : cloud!.state();
    }
    case 'cloud.configure': {
      invariant(!enrollment.busy, 'CLOUD_STATE', 'Finish or cancel adding this machine before changing servers.');
      const changed = await connection.choose(args, async ({ message, detail, button }) =>
        (await dialog.showMessageBox(main, { type: 'warning', title: 'Review server addresses', message, detail, buttons: ['Cancel', button], defaultId: 0, cancelId: 0 })).response === 1);
      if (changed) main.webContents.send('kiln:cloud-changed');
      return changed;
    }
    case 'cloud.enroll':
      invariant(!connection.changing, 'CLOUD_STATE', 'Finish reviewing the server or restart Kiln to apply the saved choice.');
      return enrollment.start(z.object({ name: nameSchema }).parse(args));
    case 'cloud.useCode':
      invariant(!connection.changing, 'CLOUD_STATE', 'Finish reviewing the server or restart Kiln to apply the saved choice.');
      return enrollment.useCode(z.strictObject({ name: nameSchema, keyId: z.string().max(32).optional() }).parse(args));
    case 'cloud.reopen': await cloud!.reopenEnrollment(); return cloud!.state();
    case 'cloud.cancel': return enrollment.cancel();
    case 'cloud.account': await cloud!.openAccount(); return true;
    // Billing and access (docs/KILN_CLOUD_BILLING.md): read-only status, and the account site's billing page in the browser.
    case 'cloud.access': return cloudAccess!.read(z.object({ force: z.boolean().optional() }).parse(args ?? {}).force ?? false);
    case 'cloud.billing': {
      const site = connection.active?.accountUrl;
      invariant(site, 'NOT_CONFIGURED', 'Kiln Cloud isn’t set up in this build.');
      await shell.openExternal(billingUrl(site)); return true;
    }
    case 'cloud.trust': return cloud!.trust(z.object({ deviceId: z.string() }).parse(args));
    case 'cloud.verify': return cloud!.verify(z.object({ deviceId: z.string() }).parse(args));
    case 'cloud.dontApprove': return cloud!.dontApprove(z.object({ deviceId: z.string() }).parse(args));
    case 'cloud.setApproval': return cloud!.setApproval(z.object({ required: z.boolean() }).parse(args));
    // What each other machine may do to this one (packages/cloud/machine-access.ts). Kept here only.
    case 'cloud.setAccess': return cloud!.setAccess(z.object({ deviceId: z.string(), access: machineAccess }).parse(args));
    case 'cloud.machinesSeen': return cloud!.machinesSeen();
    case 'cloud.retry': return cloud!.retry();
    case 'cloud.retryCleanup': return cloud!.retryCleanup(z.object({ token: z.string().min(1).max(64) }).parse(args).token);
    case 'cloud.preview': return cloud!.preview();
    case 'cloud.share': return cloud!.share(args);
    case 'cloud.rename': return cloud!.rename(z.object({ name: z.string().max(200) }).parse(args));
    case 'cloud.refresh': return cloud!.refresh();
    case 'cloud.signOut': return enrollment.busy ? enrollment.cancel() : cloud!.signOut();
    case 'cloud.dismiss': return cloud!.dismissNotice();
    // Recovery: the file, its path and its secret stay in the main process (native dialogs); the renderer gets display data.
    case 'cloud.recoveryKey': return cloud!.makeRecoveryKey();
    case 'cloud.allowRecovery': return cloud!.allowRecovery(z.object({ purpose: z.enum(['recover', 'reset']) }).parse(args));
    case 'cloud.recover': return cloud!.recover();
    case 'cloud.startFresh': return cloud!.startFresh();
    // What changed? may edit: the switch under its panel and in Settings. A choice about agent access is the main window's alone.
    case 'desktop.compareEdits': {
      invariant(sender === main, 'INVALID_SENDER', 'Change this in the main window.');
      const saved = await backend.call('saveSettings', { compareEdits: z.object({ on: z.boolean() }).parse(args).on }, canonical);
      preferencesChanged();
      return saved;
    }
    case 'desktop.settings': {
      const library = canonical;
      const value = z.object({ shortcut: z.string().min(1).max(100), launchAtLogin: z.boolean(), theme: z.enum(['light', 'dark', 'system']).optional(), agentProvider: z.enum(['codex', 'claude']).optional() }).parse(args);
      await registerShortcut(value.shortcut);
      app.setLoginItemSettings({ openAtLogin: value.launchAtLogin });
      return backend.call('saveSettings', value, library);
    }
    default:
      // The worker's inventory route is for the Cloud service above, never for a window.
      if (method.startsWith('cloudGuide.') || method.startsWith('cloudConflict.')) {
        invariant(sender === main, 'INVALID_SENDER', 'Kiln Cloud sync is available in the main window.');
        invariant(!switchingLibrary, 'LIBRARY_CHANGED', 'Wait for Kiln to finish opening the current library.');
        if (method === 'cloudConflict.suggest') {
          const owner = cloud?.ownerSession();
          invariant(owner, 'NOT_CONNECTED', 'Connect this machine to Kiln Cloud first.');
          const section = await confirmSuggestion(args, async message => (await dialog.showMessageBox(main, {
            type: 'question', title: 'Ask your agent for a suggestion', message,
            buttons: ['Cancel', 'Send this section'], defaultId: 0, cancelId: 0,
          })).response === 1);
          invariant(!switchingLibrary && owner.session === cloud?.ownerSession()?.session, 'PREVIEW_STALE', 'Compare the versions again.');
          return cloudConflicts!.call(method, section);
        }
        return method.startsWith('cloudGuide.') ? guidedSync!.call(method, args) : cloudConflicts!.call(method, args);
      }
      if (method.startsWith('cloudPrefs.')) {
        // Synced preferences answer the main window only; keys and records stay here.
        invariant(sender === main, 'INVALID_SENDER', 'Synced settings are available in the main window.');
        return cloudPrefs!.call(method, args);
      }
      if (method.startsWith('cloudSync.')) {
        // Manual sync answers the main window only: quick search has no part in it.
        invariant(sender === main, 'INVALID_SENDER', 'Kiln Cloud sync is available in the main window.');
        return cloudSync!.call(method, args);
      }
      if (method.startsWith('cloudRemote.')) {
        // Remote requests answer the main window only; keys, the ledger, receipts and the gate stay here.
        invariant(sender === main, 'INVALID_SENDER', 'Remote requests are available in the main window.');
        return cloudRemote!.call(method, args);
      }
      invariant(!method.startsWith('cloud.') && !method.startsWith('cloudLocal.'), 'UNKNOWN_METHOD', 'Unknown Kiln Cloud action.');
      if (method.startsWith('share.')) {
        // Share links answer the main window only: quick search has no part in them.
        invariant(sender === main, 'INVALID_SENDER', 'Share links are available in the main window.');
        return sharing!.call(method, args);
      }
      // A share link's key never goes into the library (captures, edits, chats), where it could be committed or synced.
      invariant(!carriesShareLink(args), 'SHARE_LINK_NOT_STORED', 'That’s a private Kiln share link, so Kiln didn’t save it. Paste it into the Kiln window, or use Settings → Open a shared skill, to see what it shares.');
      if (method === 'settings.distill' || method === 'settings.youtube') return backend.call('rpc', method, args, canonical);
      return backend.call('rpc', method, args);
  }
}

if (singleInstance) void app.whenReady().then(async () => {
  // Apps opened from the Dock, Finder or a desktop launcher get a minimal PATH; take the login shell's so codex, claude, git and gh are found.
  // Set before the backend worker starts, which copies the environment.
  if (app.isPackaged) { process.env.PATH = await desktopPath(); log('path.resolved', { entries: process.env.PATH.split(path.delimiter).length }); }
  // The installers include a standalone yt-dlp (scripts/yt-dlp.mjs), so video distillation works without installing it. A yt-dlp of the
  // user's own is still preferred (findYtDlp). A source build uses the copy `npm run yt-dlp` downloads, if there is one.
  const ytDlp = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  process.env.KILN_BUNDLED_YT_DLP = app.isPackaged ? path.join(process.resourcesPath, 'yt-dlp', ytDlp) : path.join(app.getAppPath(), 'vendor', 'yt-dlp', process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux', ytDlp);
  // Machine reports name the app version they were written by.
  process.env.KILN_APP_VERSION = app.getVersion();
  const cli = desktopCli(process.execPath, app.getAppPath(), isSignedReleaseBuild() ? 'signed' : app.isPackaged ? 'unsigned' : 'development');
  backend = new Backend(defaultLibrary(), privateRoot(), log, cli, { remoteWrites: remoteWrites.buffer });
  // A restarted worker forgot every proposal: remote writes close until they are checked again.
  backend.onWorkerStarted = () => cloudRemote?.workerRestarted();
  backend.onWorkerStopped = () => cloudRemote?.workerStopped();
  const localChanged = () => { cloud?.localChanged(); guidedSync?.localChanged(); };
  backend.onLibraryChanged = () => {
    localChanged();
    for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.webContents.send('kiln:library-changed');
  };
  // The window opens while the worker opens the library. Its calls wait for this, apart from `backend.status`, which says what Kiln is doing.
  const openBackend = () => {
    const opened = backend.opened.then(() => backend.call<{ local: string; canonical: string }>('paths')).then(paths => { ({ local, canonical } = paths); });
    void opened.then(async () => {
      syncUpdateTimer();
      try { await registerShortcut((await backend.call('settings')).shortcut); } catch { log('shortcut.failed'); }
    }).catch(error => log('startup.failed', { message: String(error) }));
    return opened;
  };
  let opening = openBackend();
  // Change events are coalesced: the Machines view reads `cloud.state` once per burst.
  let cloudNotice: ReturnType<typeof setTimeout> | undefined;
  const notifyCloud = () => { clearTimeout(cloudNotice); cloudNotice = setTimeout(() => { for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.webContents.send('kiln:cloud-changed'); }, 100); };
  const cloudFolder = path.join(privateRoot(), 'cloud');
  // One for every Cloud client. It logs the keyring Electron picked when Kiln first needs it, so a locked keyring never prompts at start.
  const secrets = electronSecretBox(safeStorage, process.platform, log);
  connection = new CloudConnection(cloudFolder, process.env, buildInfo().cloud, log);
  const server = connection.view();
  let trustedBuild = false, checkingBuild = false;
  // Never open RemoteWriteController for sync. Unattended work also requires the current operator's permission.
  const settled = () => !quitting && !suspended && !switchingLibrary && !connection.changing;
  const writeTrust = () => settled() && guidedWritesAllowed(
    trustedBuild, !!server?.hostedPilot, cloudAccess?.entitlement() ?? 'unknown', cloudAccess?.currentAccess() ?? null);
  // What an approval made on this machine may write without that trust (guided.ts approvedHere).
  const approvalTrust = () => settled() && approvedWritesAllowed(cloudAccess?.entitlement() ?? 'unknown', cloudAccess?.currentAccess() ?? null);
  let lastBinding = '';
  const wakeGuide = () => {
    const state = cloud?.state();
    if (!state || quitting || switchingLibrary) return;
    const binding = guideBinding(state, cloud?.ownerSession()?.session, cloud?.libraryAccess()?.keyGeneration(), cloudAccess?.entitlement(), writeTrust(), approvalTrust());
    if (lastBinding === binding) return;
    lastBinding = binding;
    guidedSync?.cloudChanged(); cloudConflicts?.cloudChanged();
    if (state.status === 'connected' && !server?.hostedPilot && !trustedBuild && !checkingBuild) {
      checkingBuild = true;
      void remoteWriteTrust().then(result => {
        if (result.allowed) { trustedBuild = true; wakeGuide(); }
      }).catch(() => log('cloud.sync.trustFailed')).finally(() => { checkingBuild = false; });
    }
  };
  cloud = new CloudService({
    config: connection.active, folder: cloudFolder, box: secrets,
    transport: convexTransport, openUrl: url => shell.openExternal(url),
    localInventory: () => backend.call('rpc', 'cloudLocal.inventory', {}),
    // While remote installs are allowed here: where the person wants the skills they share (packages/cloud/remote-inventory.ts).
    requestFacts: () => cloudRemote?.inventoryFacts() ?? null,
    // Machines of one account link by themselves. These are asked only while the account requires approval: the renderer can ask,
    // but the person answers in a native dialog, comparing a code the main process derived from the keys themselves.
    confirmTrust: async ({ kind, keyId, code, selfKeyId }) => {
      const access = 'A linked machine can read your Kiln Cloud library. It can only change another machine if that machine allows it.';
      const copy = {
        admit: { title: 'Approve a new machine', message: `Does the new machine show ${code}?`, detail: `Approve it only if Kiln shows this code on that machine’s screen. Its full fingerprint is ${keyId}.`, button: 'Approve' },
        admitter: { title: 'Check the machine that linked this one', message: `Does your other machine show ${keyId}?`, detail: `In Kiln on that machine, open Machines and then the Kiln Cloud menu. This machine’s fingerprint is ${selfKeyId}.`, button: 'It matches' },
        verify: { title: 'Check this machine', message: `Does that machine show ${keyId}?`, detail: `In Kiln on that machine, open Machines and then the Kiln Cloud menu. This machine’s fingerprint is ${selfKeyId}.`, button: 'It matches' },
      }[kind];
      return (await dialog.showMessageBox(main, { type: 'question', title: copy.title, message: copy.message, detail: `${copy.detail}\n\n${access}`, buttons: ['Cancel', copy.button], defaultId: 0, cancelId: 0 })).response === 1;
    },
    saveRecoveryFile: file => saveRecoveryFile(dialog, main, file),
    confirmOpen: waiting => confirmOpenJoining(dialog, main, waiting),
    onJoined: ({ name }) => notifyMachines('joined', `${name} joined your account. It can view this machine but not change it.`),
    onWaiting: ({ code }) => notifyMachines('joined', `A new machine wants to join your account. It shows the code ${code}.`),
    chooseRecoveryFile: () => chooseRecoveryFile(dialog, main),
    confirmFreshStart: info => confirmFreshStart(dialog, main, info),
    platform: process.platform, appVersion: app.getVersion(), log,
    canReport: kind => cloudAccess?.canReport(kind) ?? false,
    // Guest share links drop what belongs to a Kiln Cloud session as soon as it ends or changes (sharing.ts `ownerChanged`).
    onChange: () => {
      const state = cloud?.state();
      if (state?.status === 'signedOut') {
        // Revoke queued tickets first. A failed unsubscribe or local cleanup in one client must never
        // keep the next client's consent, worker writes or subscriptions alive.
        remoteWrites.close();
        lastBinding = ''; destinationChoices.clear();
        for (const stop of [() => cloudConflicts?.cloudChanged(), () => guidedSync?.cloudChanged(),
          () => cloudPrefs?.cloudChanged(), () => cloudRemote?.cloudChanged(),
          () => { cloudNotices.sync?.close(); cloudNotices.joined?.close(); },
          () => sharing?.ownerChanged(), () => cloudSync?.cloudChanged(), () => cloudAccess?.connect(false)]) {
          try { stop(); } catch { log('cloud.exit.clientFailed'); }
        }
        notifyCloud();
        return;
      }
      cloudAccess?.connect(state?.status === 'connected' && state.online);
      cloudSync?.cloudChanged(); cloudPrefs?.cloudChanged(); sharing?.ownerChanged(); cloudRemote?.cloudChanged(); wakeGuide(); notifyCloud();
    },
  });
  enrollment = new DesktopEnrollment(cloud, server?.hostedPilot && !server.custom
    ? (_account, signal) => returnToKiln(main, signal) : undefined);
  cloudAccess = new AccessReader(() => cloud?.ownerSession() ?? null, Date.now, resume => {
    // A usage change (including an upload's own reservation) only updates the display. Never start another upload for it.
    if (resume) {
      cloudSync?.cloudChanged();
      if (cloudAccess?.canReport('presence')) cloud?.reportingResumed();
    }
    wakeGuide(); notifyCloud();
  });
  // Worker calls made here, not by a window, that change what this machine would share (an install or undo of a sync batch, an
  // approval, a library joining): the Cloud service reads the inventory again, as after the window's own (call-policy.ts).
  const reportingRpc = inventoryRpc((method, args) => backend.call('rpc', method, args), () => cloud?.localChanged());
  // Manual sync: keys, sessions, bundles and the export path stay here; the renderer gets display data and consent tokens.
  const syncDeps: SyncDeps = {
    rpc: reportingRpc, cloud: cloud!, folder: cloudFolder, library: () => canonical,
    entitlement: () => cloudAccess!.entitlement(),
    uploadsSince: () => cloudAccess!.currentAccess()?.uploadsSince ?? null,
    saveExport: async ({ fileName }) => {
      const result = await dialog.showSaveDialog(main, { title: 'Export your Kiln Cloud skills', defaultPath: fileName, filters: [{ name: 'Kiln export', extensions: ['json'] }] });
      return result.canceled || !result.filePath ? null : result.filePath;
    },
    log, onChange: notifyCloud,
  };
  cloudSync = new CloudSync(syncDeps);
  guidedSync = new GuidedSync({
    ...syncDeps, sync: cloudSync, writeTrust, approvalTrust, notify: notifySynced,
    report: ids => cloud!.reportGuided(ids, ids?.length ? cloudSync!.libraryId() : null),
  });
  cloudConflicts = new CloudConflicts({ ...syncDeps, sync: cloudSync, guide: guidedSync });
  // Remote requests: off until turned on here; each permission and each request confirmed in a native dialog. The gate opens only on
  // a build `remoteWriteTrust` accepts (a signed release with a verified update chain); there is no override.
  cloudRemote = new CloudRemote({
    cloud: cloud!, rpc: (method, args) => backend.call('rpc', method, args),
    syncRows: () => { const view = cloudSync?.view(); return view?.status === 'ready' ? view.rows : null; },
    folder: cloudFolder, box: secrets, gate: remoteWrites,
    writeTrust: remoteWriteTrust, confirm: prompt => confirmRemote(dialog, main, prompt),
    log, onChange: () => notifyCloud(),
  });
  powerMonitor.on('suspend', () => { suspended = true; cloudRemote?.suspend(); });
  powerMonitor.on('resume', () => { suspended = false; cloudRemote?.resume(); localChanged(); });
  // Synced preferences: only the theme and distillation types, only once turned on here; applied values reach every window at once.
  cloudPrefs = new CloudPreferences({
    rpc: (method, args) => backend.call('rpc', method, args), cloud: cloud!, folder: cloudFolder, library: () => canonical,
    onApplied: preferencesChanged,
    log, onChange: () => notifyCloud(),
  });
  sharing = new Sharing({
    rpc: reportingRpc, config: () => connection.active,
    owner: () => cloud?.ownerSession() ?? null, guest: (convexUrl, siteUrl) => convexGuestApi(convexUrl, siteUrl), library: () => canonical,
    clipboard: { writeText: text => clipboard.writeText(text), readText: () => clipboard.readText() },
    chooseFile: async () => (await dialog.showOpenDialog(main, { title: 'Open a shared skill', properties: ['openFile'], filters: [{ name: 'Kiln shared skill', extensions: ['kilnskill'] }] })).filePaths[0] ?? null,
    notesFile: path.join(cloudFolder, 'share-notes.json'), log,
  });
  void opening.then(() => cloud!.start()).catch(error => log('cloud.start.failed', { message: error instanceof Error ? error.name : 'error' }));
  // The worker reports each finished run; a notification shows when Kiln is not in front, and opens the result.
  backend.onAgentFinished = event => void notifyRunFinished(event, { window: () => main, log, open: async finished => {
    if (main.isMinimized()) main.restore(); main.show(); main.focus();
    try { await backend.call('rpc', 'items.read', { id: finished.itemId }); } catch { return; }
    await main.webContents.executeJavaScript(openRunScript(finished));
  } });
  log('app.started', { version: app.getVersion(), pid: process.pid,
    ...(keyring ? { keyring: { source: keyring.source, store: keyring.store, desktop: process.env.XDG_CURRENT_DESKTOP ?? null } } : {}) });
  let tick = Date.now();
  setInterval(() => { const elapsed = Date.now() - tick; tick = Date.now(); if (elapsed > 1500) log('main.stall', { durationMs: elapsed - 1000 }); }, 1000).unref();
  setInterval(() => log('app.load', { memory: process.memoryUsage(), processes: app.getAppMetrics().map(p => ({ type: p.type, cpu: p.cpu.percentCPUUsage, memory: p.memory })) }), 15000).unref();
  protocol.handle('kiln', request => {
    const url = new URL(request.url); invariant(url.host === 'app', 'INVALID_ORIGIN', 'Unknown app origin.');
    const root = path.resolve(__dirname, '../renderer');
    const file = path.resolve(root, '.' + decodeURIComponent(url.pathname));
    invariant(file.startsWith(root + path.sep), 'INVALID_PATH', 'Invalid app resource.');
    return net.fetch(pathToFileURL(file).href);
  });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  ipcMain.handle('kiln:call', async (event, method: unknown, args: unknown) => {
    const started = Date.now(); const requestId = randomUUID(); let operation = '';
    try {
      const sender = BrowserWindow.fromWebContents(event.sender);
      invariant(sender && (sender === main || sender === palette) && event.senderFrame === event.sender.mainFrame, 'INVALID_SENDER', 'Unknown request sender.');
      const url = new URL(event.senderFrame.url);
      invariant(devUrl ? url.origin === new URL(devUrl).origin : url.protocol === 'kiln:' && url.host === 'app', 'INVALID_ORIGIN', 'Request from an untrusted page.');
      const name = z.string().max(100).parse(method);
      // Quick search only searches, previews, copies and hands commands to the main window; Kiln Cloud, GitHub publishing and
      // everything else answer the main window only (call-policy.ts).
      invariant(sender === main || paletteMayCall(name), 'INVALID_SENDER', 'This is available in the main Kiln window.');
      // Answered here, never by the worker, so it works while the worker is busy, opening the library or restarting; polled, so not logged.
      if (name === 'backend.status') return { ok: true, data: backend.status() };
      if (name === 'desktop.ready' && backend.retryOpening()) opening = openBackend();
      operation = name;
      if (name !== 'desktop.telemetry') { log('request.started', { requestId, method: name }); await opening; }
      // Withdraw queued remote tickets before a personal target or its local install preference can change.
      const choices = ['cloudSync.wanted', 'cloudSync.place', 'cloudSync.include', 'targets.enroll', 'targets.prepareDestinations', 'targets.remove'].includes(name) ? cloudRemote : undefined;
      choices?.choicesChanging();
      let data;
      try { data = await desktopCall(name, args ?? {}, sender); }
      finally { choices?.choicesChanged(); }
      // Installs, removals and approvals change what this machine would share; the Cloud service re-reads it (debounced).
      if (reportTriggers.has(name) || choices || ['items.update', 'cloudSync.adopt', 'cloudSync.approve', 'cloudSync.cleanDraft',
        'cloudSync.keepDraft', 'cloudSync.rollback', 'cloudSync.syncApply', 'cloudConflict.save', 'cloudConflict.accept'].includes(name)) localChanged();
      // A synced value may have changed here; nothing is sent unless it is synced (packages/cloud/preferences.ts).
      if (PREFERENCE_TRIGGERS.has(name)) { cloudPrefs?.localChanged(); preferencesChanged(); }
      return { ok: true, data };
    } catch (error) {
      const code = error instanceof WorkbenchError || error instanceof CloudError || error instanceof SharingError || error instanceof SyncError || error instanceof ReleaseError ? String(error.code) : error instanceof z.ZodError ? 'INVALID_INPUT' : typeof (error as { code?: unknown })?.code === 'string' && /^[A-Z_]{2,40}$/.test((error as { code: string }).code) ? (error as { code: string }).code : 'OPERATION_FAILED';
      log('request.failed', { requestId, method: operation, code });
      if ((operation.startsWith('cloudGuide.') || operation.startsWith('cloudConflict.')) && !(error instanceof SyncError)
          && !(error instanceof WorkbenchError && ['LIBRARY_CHANGED', 'NOT_CONNECTED', 'AGENT_CANCELLED', 'PREVIEW_STALE'].includes(code))) {
        const message = code === 'INVALID_INPUT' ? 'Check the selected skill and confirm your choice.' : 'Kiln could not finish this sync action. Refresh and try again.';
        return { ok: false, error: { code, message } };
      }
      return { ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } };
    } finally { if (operation && operation !== 'desktop.telemetry') log('request.finished', { requestId, method: operation, durationMs: Date.now() - started }); }
  });
  main = createWindow(false);
  main.webContents.on('did-start-loading', () => destinationChoices.clear());
  // Skill folders may have been edited outside Kiln while it was in the background. Each check rescans the library and its
  // installed copies (over a second on a large Windows library), so switching windows back and forth checks at most every 30 s.
  // A focus inside that window runs one check when it ends, so a quick return after editing a folder isn't missed.
  let focusCheckedAt = 0, focusLater: ReturnType<typeof setTimeout> | undefined;
  const focusCheck = () => { clearTimeout(focusLater); focusLater = undefined; focusCheckedAt = Date.now(); localChanged(); };
  main.on('focus', () => {
    const wait = focusCheckedAt + 30_000 - Date.now();
    if (wait <= 0) focusCheck();
    else focusLater ??= setTimeout(focusCheck, wait);
  });
  // macOS menu bar icons are monochrome templates that the system tints; Windows and Linux use the colour logo.
  const icon = process.platform === 'darwin' ? nativeImage.createFromPath(path.join(app.getAppPath(), 'assets/kilnTemplate.png')) : nativeImage.createFromPath(path.join(app.getAppPath(), 'assets/kiln.png')).resize({ width: 20, height: 20 });
  if (process.platform === 'darwin') icon.setTemplateImage(true);
  tray = new Tray(icon); tray.setToolTip('Kiln · Prompt & Skill Workbench');
  tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Open Kiln', click: () => main.show() }, { label: 'Quick search', click: openPalette }, { type: 'separator' }, { label: 'Quit Kiln', click: () => app.quit() }]));
  tray.on('double-click', () => main.show());
  app.on('activate', () => main.show());
}).catch(error => { console.error('Kiln startup failed:', error); dialog.showErrorBox('Kiln could not start', String(error)); app.quit(); });
