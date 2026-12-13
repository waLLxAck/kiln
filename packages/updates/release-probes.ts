/**
 * How Kiln asks the operating system whether the running app (or a downloaded installer) is signed by the pinned publisher
 * (docs/KILN_CLOUD_RELEASE_TRUST.md). Tools run by full path, never through a shell; a path goes to PowerShell through the
 * environment, never into its script. `run` is passed in, so tests answer for the tools.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { installProblem, rootOwnedProblem, type ReleasePins } from './release-integrity';

export type RunResult = { code: number; stdout: string; stderr: string };
export type Run = (file: string, args: string[], options: { env?: NodeJS.ProcessEnv; timeout: number }) => Promise<RunResult>;
/** execFile without a shell, with a time limit and bounded output. */
export const runTool: Run = (file, args, options) => new Promise(resolve => {
  execFile(file, args, { env: options.env, timeout: options.timeout, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
    const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : -1) : 0;
    resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// macOS

/**
 * The designated requirement a release must meet: Apple's Developer ID Application certificate chain (Apple root, the Developer
 * ID intermediate's OID, the Developer ID Application leaf's OID) issued to the pinned team.
 */
export const macRequirement = (teamId: string) =>
  `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${teamId}"`;
/** The .app bundle around a macOS executable (`Kiln.app/Contents/MacOS/Kiln`), or null. */
export function macBundleOf(execPath: string) {
  const bundle = path.posix.resolve(execPath, '..', '..', '..');
  return bundle.endsWith('.app') && path.posix.dirname(execPath) === path.posix.join(bundle, 'Contents/MacOS') ? bundle : null;
}
/**
 * Null when macOS confirms the whole bundle is intact and signed by the pinned team's Developer ID with the hardened runtime, and
 * Gatekeeper accepts it as notarized. Otherwise why not.
 */
export async function macAppProblem(execPath: string, teamId: string, run: Run = runTool): Promise<string | null> {
  if (!/^[A-Z0-9]{10}$/.test(teamId)) return 'This build has no Apple Developer team pinned.';
  const bundle = macBundleOf(execPath);
  if (!bundle) return 'Kiln isn’t running from its app bundle.';
  const verify = await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--test-requirement', `=${macRequirement(teamId)}`, bundle], { timeout: 120_000 });
  if (verify.code !== 0) return 'macOS says this copy of Kiln is changed or not signed by Kiln’s publisher.';
  const shown = await run('/usr/bin/codesign', ['--display', '--verbose=2', bundle], { timeout: 60_000 });
  const details = `${shown.stdout}\n${shown.stderr}`;
  if (shown.code !== 0 || !new RegExp(`^TeamIdentifier=${teamId}$`, 'm').test(details)) return 'macOS reports another publisher for this copy of Kiln.';
  if (!/flags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/.test(details)) return 'This copy of Kiln isn’t signed with the hardened runtime.';
  const gatekeeper = await run('/usr/sbin/spctl', ['--assess', '--type', 'execute', '--verbose=2', bundle], { timeout: 120_000 });
  if (gatekeeper.code !== 0 || !/source=Notarized Developer ID/.test(`${gatekeeper.stdout}\n${gatekeeper.stderr}`)) return 'Gatekeeper doesn’t accept this copy of Kiln as notarized.';
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Windows

/** `C:\Windows`, unless the system says Windows lives in another drive's `\Windows`. Tools are run from there by full path. */
export function windowsFolder(env: NodeJS.ProcessEnv = process.env) {
  const root = env.SystemRoot ?? '';
  return /^[A-Za-z]:\\Windows$/i.test(root) ? root : 'C:\\Windows';
}
export type Authenticode = { status: string; subject: string; issuer: string };
/** Windows' own verdict on a file's Authenticode signature (WinVerifyTrust through Get-AuthenticodeSignature). */
export async function authenticodeOf(file: string, run: Run = runTool, env: NodeJS.ProcessEnv = process.env): Promise<Authenticode> {
  const home = path.win32.join(windowsFolder(env), 'System32', 'WindowsPowerShell', 'v1.0');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    "Import-Module -Name ([System.IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Security.psd1'))",
    '$s = Get-AuthenticodeSignature -LiteralPath $env:KILN_SIGNED_FILE',
    '$c = $s.SignerCertificate',
    "[Console]::Out.Write('kiln-authenticode' + [char]10 + [string]$s.Status + [char]10 + $(if ($c) { $c.Subject } else { '' }) + [char]10 + $(if ($c) { $c.Issuer } else { '' }) + [char]10)",
  ].join('; ');
  // Only the system's modules: nothing from the person's module folders can stand in for Microsoft's.
  const result = await run(path.win32.join(home, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', script], { env: { ...env, PSModulePath: path.win32.join(home, 'Modules'), KILN_SIGNED_FILE: file }, timeout: 60_000 });
  const lines = result.stdout.split(/\r?\n/);
  if (result.code !== 0 || lines[0] !== 'kiln-authenticode') return { status: 'Unknown', subject: '', issuer: '' };
  return { status: lines[1] ?? '', subject: lines[2] ?? '', issuer: lines[3] ?? '' };
}
/** Null when Windows says the file's signature is valid and from the pinned publisher (and issuer, when one is pinned). */
export async function windowsSignatureProblem(file: string, pins: Pick<ReleasePins, 'windowsPublisher' | 'windowsIssuer'>, run: Run = runTool, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (!pins.windowsPublisher) return 'This build has no Windows publisher pinned.';
  const signature = await authenticodeOf(file, run, env);
  if (signature.status !== 'Valid') return 'Windows says this program isn’t validly signed.';
  if (signature.subject !== pins.windowsPublisher) return 'This program is signed by another publisher.';
  if (pins.windowsIssuer && !signature.issuer.includes(pins.windowsIssuer)) return 'This program’s signing certificate comes from another authority.';
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Linux

/**
 * Null when this is the signed .deb as installed by the system: not an AppImage or tar.gz (which the person's own programs can
 * change), owned by root with nothing writable by anyone else, and every file what the release key signed for this version.
 */
export async function linuxInstallProblem(options: {
  execPath: string; env: NodeJS.ProcessEnv; release: string; arch: string; pins: Pick<ReleasePins, 'manifestKeys'>;
  rootOwned?: (appDir: string) => Promise<string | null>;
}): Promise<string | null> {
  const appDir = path.dirname(options.execPath);
  if (options.env.APPIMAGE || options.env.APPDIR || /^\/tmp\/\.mount_/.test(appDir)) return 'An AppImage can be changed by any program running as you. Install Kiln’s signed .deb package to accept remote installs on Linux.';
  let packageType = '';
  try { packageType = fs.readFileSync(path.join(appDir, 'resources', 'package-type'), 'utf8').trim(); } catch { /* Not a package. */ }
  if (packageType !== 'deb') return 'Only Kiln’s signed .deb package can show it is unchanged on Linux. Install it to accept remote installs.';
  const owned = await (options.rootOwned ?? rootOwnedProblem)(appDir);
  if (owned) return owned;
  return installProblem(appDir, options.pins, { release: options.release, arch: options.arch });
}

// ---------------------------------------------------------------------------------------------------------------------------
// Any platform

/** Command-line switches that let another program drive a running Electron app. The fuses cover NODE_OPTIONS and --inspect. */
const DEBUGGING_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address', 'inspect', 'inspect-brk', 'inspect-port', 'inspect-publish-uid', 'js-flags'];
/** The first such switch this process was started with, or null. */
export function debuggingSwitch(hasSwitch: (name: string) => boolean, argv: readonly string[], execArgv: readonly string[]): string | null {
  for (const name of DEBUGGING_SWITCHES) if (hasSwitch(name)) return `--${name}`;
  for (const arg of [...argv.slice(1), ...execArgv]) {
    const name = /^--?([a-z-]+)/i.exec(arg)?.[1]?.toLowerCase();
    if (name && (DEBUGGING_SWITCHES.includes(name) || name.startsWith('inspect') || name.startsWith('remote-debugging'))) return `--${name}`;
  }
  return null;
}
