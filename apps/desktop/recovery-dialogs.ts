/**
 * The native side of Kiln Cloud recovery (docs/KILN_CLOUD_RECOVERY.md), for packages/cloud/lifecycle.ts `RecoveryIO`. Main
 * process only: the renderer asks for an action (`cloud.recoveryKey`, `cloud.recover`, `cloud.startFresh`) but never sees the
 * recovery file, its path or its contents, and can't answer these dialogs for the person. Nothing here is logged, and no error
 * carries a path or a byte of the file.
 *
 * Saving never touches a file that was already there. The key is written only into a file this call created (exclusively, so
 * an existing file, a link or a special file of that name makes it stop before writing anything), owner-only from the moment it
 * exists, flushed to disk and read back both through its own handle and by name. Only then does the caller register it. When
 * anything fails after the file was created, the file is emptied through its own handle (so whatever name it has by then, the
 * key is gone) and its name is removed only while it still leads to that same file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { BrowserWindow, Dialog } from 'electron';
import { RECOVERY_LIMITS } from '../../packages/protocol/recovery';

type Dialogs = Pick<Dialog, 'showSaveDialog' | 'showOpenDialog' | 'showMessageBox'>;

/** The file system calls used here, so tests can make one fail or swap the file at the worst moment. */
export type RecoveryFs = Pick<typeof fs, 'openSync' | 'writeSync' | 'fsyncSync' | 'fstatSync' | 'readSync' | 'closeSync' | 'ftruncateSync' | 'lstatSync' | 'unlinkSync' | 'fchmodSync'>;
/**
 * Makes a file this process just created readable by its owner only where mode bits don't decide that (Windows): a protected
 * access list that grants the current user alone. Called before the first byte of the key is written. Throws when it can't.
 */
export type RestrictToOwner = (file: string) => Promise<void>;
export type RecoveryFileOptions = { fs?: RecoveryFs; platform?: NodeJS.Platform; restrictToOwner?: RestrictToOwner };

/** The largest recovery file read, in bytes: the parser allows `fileChars` characters, at most 4 bytes each in UTF-8. */
export const RECOVERY_FILE_MAX_BYTES = RECOVERY_LIMITS.fileChars * 4;
/**
 * Codes the lifecycle passes on with its own fixed message (packages/cloud/lifecycle.ts `recoveryIoProblem`). Any other error is
 * reported generically.
 */
export type RecoveryIoCode = 'RECOVERY_FILE_EXISTS' | 'RECOVERY_UNSAFE_PLACE' | 'RECOVERY_SAVE_FAILED';
const problem = (code: RecoveryIoCode) => Object.assign(new Error(code), { code });

/** libuv's exclusive sharing mode on Windows (uv/win.h `UV_FS_O_EXLOCK`): no other handle can read or write the file while ours is open. */
const UV_FS_O_EXLOCK = 0x10000000;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const same = (a: fs.Stats, b: fs.Stats) => a.dev === b.dev && a.ino === b.ino;

// Windows device names and alternate data streams are not separate ordinary files, even with a .txt suffix.
function checkFileName(target: string) {
  if (!path.isAbsolute(target)) throw problem('RECOVERY_UNSAFE_PLACE');
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(target) || target.slice(2).includes(':') ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/i.test(path.basename(target)))) throw problem('RECOVERY_UNSAFE_PLACE');
}

/**
 * Asks where to save the recovery file and writes it there as a new file (`writeNewRecoveryFile`). `saved` false: the person
 * cancelled, and nothing was written.
 */
export async function saveRecoveryFile(dialog: Dialogs, window: BrowserWindow, file: { suggestedName: string; text: string }, options: RecoveryFileOptions = {}) {
  const result = await dialog.showSaveDialog(window, {
    title: 'Save the recovery key', defaultPath: file.suggestedName, buttonLabel: 'Save recovery key',
    message: 'Save it as a new file and keep it private and offline: a password manager, or a USB drive in a drawer. Kiln never uploads it.',
    filters: [{ name: 'Kiln Cloud recovery key', extensions: ['txt'] }], properties: ['createDirectory'],
  });
  if (result.canceled || !result.filePath) return { saved: false };
  await writeNewRecoveryFile(result.filePath, file.text, options);
  return { saved: true };
}

/**
 * Writes `text` into a new file at `target`, owner-only from creation, flushed and verified. Throws `RECOVERY_FILE_EXISTS` when
 * anything ordinary already has that name, `RECOVERY_UNSAFE_PLACE` for a link, folder or special file, and `RECOVERY_SAVE_FAILED`
 * otherwise. A file that was there before is never opened for writing, emptied or removed.
 */
export async function writeNewRecoveryFile(target: string, text: string, options: RecoveryFileOptions = {}) {
  const io = options.fs ?? fs, platform = options.platform ?? process.platform, windows = platform === 'win32';
  const bytes = Buffer.from(text, 'utf8');
  checkFileName(target);
  if (!bytes.length || bytes.length > RECOVERY_FILE_MAX_BYTES) throw problem('RECOVERY_SAVE_FAILED');
  // Only to give the right advice: O_EXCL below is what keeps an existing file safe, even if one appears after this look.
  const before = lstatOrNull(io, target);
  if (before) throw problem(before.isFile() ? 'RECOVERY_FILE_EXISTS' : 'RECOVERY_UNSAFE_PLACE');

  let fd: number;
  try {
    fd = io.openSync(target, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW | (windows ? UV_FS_O_EXLOCK : 0), 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') { const now = lstatOrNull(io, target); throw problem(now && now.isFile() ? 'RECOVERY_FILE_EXISTS' : 'RECOVERY_UNSAFE_PLACE'); }
    if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR') throw problem('RECOVERY_UNSAFE_PLACE');
    throw problem('RECOVERY_SAVE_FAILED');
  }

  let created: fs.Stats | null = null, open = true;
  try {
    created = io.fstatSync(fd);
    if (!created.isFile() || created.size !== 0 || created.nlink !== 1) throw problem('RECOVERY_UNSAFE_PLACE');
    if (windows) await (options.restrictToOwner ?? restrictToOwnerWindows)(target);
    else {
      // The umask can only take bits away from 0600; set it exactly, and only on a file this user owns.
      io.fchmodSync(fd, 0o600);
      if (typeof process.getuid === 'function' && created.uid !== process.getuid()) throw problem('RECOVERY_UNSAFE_PLACE');
    }
    const privateFile = (stat: fs.Stats) => stat.isFile() && stat.nlink === 1 && same(stat, created!) &&
      (windows || (stat.uid === created!.uid && (stat.mode & 0o777) === 0o600));
    // Some removable filesystems ignore chmod. Check protection before exposing any bytes.
    if (!privateFile(io.fstatSync(fd))) throw problem('RECOVERY_UNSAFE_PLACE');
    for (let written = 0; written < bytes.length;) {
      const count = io.writeSync(fd, bytes, written, bytes.length - written, written);
      if (!count) throw problem('RECOVERY_SAVE_FAILED');
      written += count;
    }
    io.fsyncSync(fd);
    // Read back through the handle that wrote it.
    const after = io.fstatSync(fd);
    if (!privateFile(after) || after.size !== bytes.length || !readBounded(io, fd, bytes.length + 1).equals(bytes)) throw problem('RECOVERY_SAVE_FAILED');
    // Windows: our handle shares nothing, so the check by name below needs it closed first.
    if (windows) { open = false; io.closeSync(fd); }
    // And by name, through a new handle: the name must still lead to exactly this file, holding exactly these bytes.
    const check = io.openSync(target, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
    try {
      const seen = io.fstatSync(check);
      if (!privateFile(seen) || seen.size !== bytes.length || !readBounded(io, check, bytes.length + 1).equals(bytes) ||
        !privateFile(io.lstatSync(target))) throw problem('RECOVERY_SAVE_FAILED');
    } finally { io.closeSync(check); }
    if (!windows) syncFolder(path.dirname(target));
    if (open) { open = false; io.closeSync(fd); }
  } catch (error) {
    removeOwnFile(io, target, fd, created, open, windows);
    const code = (error as { code?: unknown }).code;
    throw problem(code === 'RECOVERY_FILE_EXISTS' || code === 'RECOVERY_UNSAFE_PLACE' ? code : 'RECOVERY_SAVE_FAILED');
  }
}

/**
 * Undoes a failed save of a file this call created: the key is erased through the file's own handle first, whichever name it
 * has by now, then the name is removed only while it still leads to that file. Never touches anything else.
 */
function removeOwnFile(io: RecoveryFs, target: string, fd: number, created: fs.Stats | null, open: boolean, windows: boolean) {
  if (open) { try { io.ftruncateSync(fd, 0); io.fsyncSync(fd); } catch { /* Still try to remove it below. */ } }
  else if (created) {
    // Closed already (Windows, after writing): open the name again only if it is still this file, to erase it.
    try {
      const now = io.lstatSync(target);
      if (!now.isFile() || !same(now, created)) return;
      const again = io.openSync(target, fs.constants.O_RDWR | NOFOLLOW | NONBLOCK);
      try { if (same(io.fstatSync(again), created)) { io.ftruncateSync(again, 0); io.fsyncSync(again); } } finally { io.closeSync(again); }
    } catch { /* Gone or replaced: nothing of ours to erase by this name. */ }
  }
  // Windows can't remove a file its own exclusive handle holds open, so close first there. Elsewhere the open handle keeps the
  // file's identity from being reused while its name is checked.
  if (open && windows) { try { io.closeSync(fd); } catch { /* Already closed. */ } open = false; }
  if (created) {
    try { const now = io.lstatSync(target); if (now.isFile() && same(now, created)) io.unlinkSync(target); }
    catch { /* Gone, or not ours any more: leave it. */ }
  }
  if (open) { try { io.closeSync(fd); } catch { /* Already closed. */ } }
}

function lstatOrNull(io: RecoveryFs, target: string): fs.Stats | null {
  try { return io.lstatSync(target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw problem('RECOVERY_SAVE_FAILED');
  }
}
/** Reads at most `limit` bytes from the start of an open file. */
function readBounded(io: RecoveryFs, fd: number, limit: number) {
  const buffer = Buffer.alloc(limit);
  let total = 0;
  while (total < limit) {
    const n = io.readSync(fd, buffer, total, limit - total, total);
    if (!n) break;
    total += n;
  }
  return buffer.subarray(0, total);
}
/** Makes the new directory entry durable too, where the system allows syncing a folder (not every file system does). */
function syncFolder(folder: string) {
  let fd: number | null = null;
  try { fd = fs.openSync(folder, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0)); fs.fsyncSync(fd); }
  catch { /* Best effort: the file itself was flushed and verified. */ }
  finally { if (fd !== null) try { fs.closeSync(fd); } catch { /* Closed. */ } }
}

/** `C:\Windows`, unless the system says Windows lives in another drive's `\Windows`. Tools are run from there by full path. */
function windowsFolder() {
  const root = process.env.SystemRoot ?? '';
  return /^[A-Za-z]:\\Windows$/i.test(root) ? root : 'C:\\Windows';
}
/**
 * Owner-only on Windows: replaces the file's access list with one that grants the signed-in user alone and stops inheriting
 * from the folder, then reads it back. Runs Windows PowerShell by full path; the file's path goes in through the environment,
 * never into the script text. The file is still empty at this point. Only .NET types are used, no cmdlets, so nothing is loaded
 * from a module path (which is emptied): the access list is set and read through the file's security descriptor alone, which our
 * exclusive handle doesn't block (it shares no data access, and this needs none).
 */
export function restrictToOwnerWindows(file: string): Promise<void> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$p = $env:KILN_RECOVERY_FILE',
    '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl = [System.Security.AccessControl.FileSecurity]::new()',
    '$acl.SetAccessRuleProtection($true, $false)',
    "$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($me, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow))",
    '[System.IO.File]::SetAccessControl($p, $acl)',
    '$now = [System.IO.File]::GetAccessControl($p)',
    '$rules = @($now.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))',
    "if (-not $now.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $me.Value -or $rules[0].AccessControlType -ne 'Allow' -or $rules[0].IsInherited -or $rules[0].FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl) { exit 3 }",
  ].join('; ');
  const powershell = path.win32.join(windowsFolder(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    execFile(powershell, ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', script], { env: { ...process.env, PSModulePath: '', KILN_RECOVERY_FILE: file }, timeout: 30_000, windowsHide: true }, error => {
      if (error) reject(problem('RECOVERY_SAVE_FAILED')); else resolve();
    });
  });
}

/** Asks for a recovery file and returns its text, or null when the person cancels (`readRecoveryFile`). */
export async function chooseRecoveryFile(dialog: Dialogs, window: BrowserWindow, options: RecoveryFileOptions = {}) {
  const result = await dialog.showOpenDialog(window, { title: 'Choose your recovery key', buttonLabel: 'Use this recovery key', properties: ['openFile'], filters: [{ name: 'Kiln Cloud recovery key', extensions: ['txt'] }, { name: 'All files', extensions: ['*'] }] });
  if (result.canceled || !result.filePaths[0]) return null;
  return readRecoveryFile(result.filePaths[0], options);
}

/**
 * The text of an ordinary file, read through one handle and never past `RECOVERY_FILE_MAX_BYTES` (a larger file, or one that
 * grows while it is read, answers '', which the parser refuses as not a recovery file). A link, a folder, a device or a pipe is
 * refused (`RECOVERY_UNSAFE_PLACE`) without reading it; opening never waits on a pipe.
 */
export function readRecoveryFile(target: string, options: RecoveryFileOptions = {}): string {
  const io = options.fs ?? fs;
  checkFileName(target);
  let before: fs.Stats;
  try { before = io.lstatSync(target); } catch { throw problem('RECOVERY_SAVE_FAILED'); }
  if (before.isSymbolicLink() || !before.isFile()) throw problem('RECOVERY_UNSAFE_PLACE');
  if (before.size > RECOVERY_FILE_MAX_BYTES) return '';
  let fd: number;
  try { fd = io.openSync(target, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK); }
  catch (error) { throw problem((error as NodeJS.ErrnoException).code === 'ELOOP' ? 'RECOVERY_UNSAFE_PLACE' : 'RECOVERY_SAVE_FAILED'); }
  try {
    const opened = io.fstatSync(fd);
    // The name must still lead to the file that was looked at: a swap for a link, a pipe or a device is refused.
    if (!opened.isFile() || !same(opened, before)) throw problem('RECOVERY_UNSAFE_PLACE');
    if (opened.size > RECOVERY_FILE_MAX_BYTES) return '';
    const bytes = readBounded(io, fd, RECOVERY_FILE_MAX_BYTES + 1);
    const now = io.lstatSync(target);
    if (!now.isFile() || !same(now, opened)) throw problem('RECOVERY_UNSAFE_PLACE');
    return bytes.length > RECOVERY_FILE_MAX_BYTES ? '' : bytes.toString('utf8');
  } catch (error) {
    throw problem((error as NodeJS.ErrnoException).code === 'RECOVERY_UNSAFE_PLACE' ? 'RECOVERY_UNSAFE_PLACE' : 'RECOVERY_SAVE_FAILED');
  } finally {
    try { io.closeSync(fd); } catch { throw problem('RECOVERY_SAVE_FAILED'); }
  }
}

/**
 * The last warning before a new library replaces the locked one. Needs the box ticked and the button chosen. Starting over
 * deletes the previous library's hosted content (convex/recovery.ts `reset`), so the warning says so.
 */
export async function confirmFreshStart(dialog: Dialogs, window: BrowserWindow, info: { recoverable: boolean; account: string }) {
  const answer = await dialog.showMessageBox(window, {
    type: 'warning', title: 'Start a new library',
    message: 'Start a new Kiln Cloud library? The current one is deleted and can never be read again.',
    detail: `${info.recoverable ? 'This account has a recovery key. If you have its file, recover the library instead. ' : ''}Starting over deletes the previous library from Kiln Cloud for ${info.account}: ${info.recoverable ? 'its recovery key, ' : ''}every machine’s copy of its key, what your machines shared, and every release and upload stored for it. This can’t be undone. Files on your machines are not touched.`,
    checkboxLabel: 'I understand the previous library and everything stored for it in Kiln Cloud are deleted', checkboxChecked: false,
    buttons: ['Cancel', 'Delete it and start a new library'], defaultId: 0, cancelId: 0,
  });
  return answer.response === 1 && answer.checkboxChecked;
}
