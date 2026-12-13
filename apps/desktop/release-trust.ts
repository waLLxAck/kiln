/**
 * Release trust in the desktop's main process (docs/KILN_CLOUD_RELEASE_TRUST.md).
 *
 * `remoteWriteTrust()` answers whether this running copy of Kiln is a signed release that may accept Kiln Cloud remote writes.
 * The remote-write code calls it, here in the main process, before it opens the gate (packages/domain/cloud-gate.ts
 * `RemoteWriteController.open`) and refuses while `allowed` is false:
 *
 *   import { remoteWriteTrust } from './release-trust';
 *   const trust = await remoteWriteTrust();
 *   if (!trust.allowed) { controller.close(); return refuse('RELEASE_UNTRUSTED', trust.reason); }
 *   controller.open();
 *
 * It takes no arguments and reads no setting, environment variable or file the person or another program could use to turn it
 * on: only the build's own pins (packages/updates/release-pins.ts), its packaged release channel, its fuses and the operating
 * system's verdict on its signature. Development, unsigned and unconfigured builds always refuse. The renderer can't reach it.
 *
 * It also gives signed builds their update checks: GitHub updates (`releaseUpdateVerifier`) and installers from a folder
 * (`folderInstallerVerifier`). Builds that aren't signed releases keep updating as they always have.
 */
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { RELEASE_PINS } from '../../packages/updates/release-pins';
import {
  evaluateRemoteWriteTrust, manifestUpdateVerifier, readFuseWire, ReleaseTrustError, RELEASE_DOWNLOADS, verifyFolderInstaller, type FetchBytes, type TrustDecision, type UpdateVerifier,
} from '../../packages/updates/release-integrity';
import { debuggingSwitch, linuxInstallProblem, macAppProblem, macBundleOf, windowsSignatureProblem } from '../../packages/updates/release-probes';

/** `kilnRelease.channel` from the packaged package.json (inside app.asar), set only by the signed build configuration. */
function packagedChannel(): string | null {
  if (!app.isPackaged) return null;
  try {
    const value = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8')) as { kilnRelease?: { channel?: unknown } };
    return typeof value.kilnRelease?.channel === 'string' ? value.kilnRelease.channel : null;
  } catch { return null; }
}
/** Whether this is a packaged build made by the signed release configuration (not whether its signature checks out). */
export const isSignedReleaseBuild = () => packagedChannel() === 'signed';

/** The file that holds Electron's fuses: the framework on macOS, the executable elsewhere. */
function fuseFile() {
  if (process.platform !== 'darwin') return process.execPath;
  const bundle = macBundleOf(process.execPath);
  if (!bundle) throw new ReleaseTrustError('FUSES_UNKNOWN', 'Kiln isn’t running from its app bundle.');
  return path.join(bundle, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Electron Framework');
}
async function platformCheck(): Promise<string | null> {
  if (process.platform === 'darwin') return macAppProblem(process.execPath, RELEASE_PINS.macTeamId ?? '');
  if (process.platform === 'win32') return windowsSignatureProblem(process.execPath, RELEASE_PINS);
  if (process.platform === 'linux') return linuxInstallProblem({ execPath: process.execPath, env: process.env, release: app.getVersion(), arch: process.arch, pins: RELEASE_PINS });
  return 'Remote installs need a signed Kiln release for macOS, Windows or Linux.';
}

const RETRY_MS = 5 * 60_000;
let decided: { at: number; decision: Promise<TrustDecision> } | null = null;
/**
 * Whether this copy of Kiln may accept Kiln Cloud remote writes, and why (shown to the person when it may not). A copy found
 * trustworthy stays so while it runs; a refusal is looked at again after five minutes (a slow disk, a tool that timed out).
 */
export async function remoteWriteTrust(): Promise<{ allowed: boolean; reason: string }> {
  if (decided && (Date.now() - decided.at < RETRY_MS || (await decided.decision).allowed)) { const { allowed, reason } = await decided.decision; return { allowed, reason }; }
  const decision = evaluateRemoteWriteTrust({
    platform: process.platform, packaged: app.isPackaged, appPath: app.getAppPath(), channel: packagedChannel, pins: RELEASE_PINS,
    debugging: () => debuggingSwitch(name => app.commandLine.hasSwitch(name), process.argv, process.execArgv),
    fuses: () => readFuseWire(fuseFile()), platformCheck,
  });
  decided = { at: Date.now(), decision };
  const { allowed, reason } = await decision;
  return { allowed, reason };
}

/** Bytes of a release asset from GitHub, refusing more than `max`. Only Kiln's own release downloads. */
const fetchReleaseBytes: FetchBytes = async (url, max) => {
  if (!url.startsWith(`${RELEASE_DOWNLOADS}/`)) throw new ReleaseTrustError('UPDATE_UNTRUSTED', 'Kiln fetches release files only from its own releases.');
  const response = await fetch(url, { redirect: 'follow', cache: 'no-store', signal: AbortSignal.timeout(30_000) });
  if (!response.ok || !response.body) throw new ReleaseTrustError('MANIFEST_MISSING', `This release has no signed manifest (GitHub answered ${response.status}).`);
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > max) throw new ReleaseTrustError('MANIFEST_INVALID', 'The release manifest is too large.');
  const reader = response.body.getReader(), parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) { await reader.cancel(); throw new ReleaseTrustError('MANIFEST_INVALID', 'The release manifest is too large.'); }
    parts.push(value);
  }
  return new Uint8Array(Buffer.concat(parts));
};
/** Windows' Authenticode verdict and the pinned publisher, as a throwing check. */
async function windowsInstallerCheck(file: string) {
  const problem = await windowsSignatureProblem(file, RELEASE_PINS);
  if (problem) throw new ReleaseTrustError('UPDATE_UNTRUSTED', `The downloaded installer failed Windows’ signature check: ${problem}`);
}
/**
 * The checks a signed build makes on GitHub updates, or undefined for every other build (which keeps updating as before). With no
 * release key pinned, a signed build installs no update itself: it points to the releases page.
 */
export function releaseUpdateVerifier(): UpdateVerifier | undefined {
  if (!isSignedReleaseBuild()) return undefined;
  return manifestUpdateVerifier({ current: app.getVersion(), pins: RELEASE_PINS, platform: process.platform, fetchBytes: fetchReleaseBytes, platformCheck: process.platform === 'win32' ? windowsInstallerCheck : undefined });
}
/** electron-updater's own Windows signature hook in a signed build: the same check, so app-update.yml can't weaken it. */
export const signedUpdateCodeSignature = async (_publishers: string[], file: string): Promise<string | null> => {
  try { await windowsInstallerCheck(file); return null; } catch (error) { return error instanceof Error ? error.message : 'The installer failed Windows’ signature check.'; }
};
/**
 * A signed build's check of an installer chosen from a folder (packages/updates/service.ts): Windows must say it is validly
 * signed by the pinned publisher and its bytes must match the newer signed GitHub release. Undefined for other builds.
 */
export function folderInstallerVerifier(): ((file: string, version: string) => Promise<void>) | undefined {
  const verifier = releaseUpdateVerifier();
  if (!verifier) return undefined;
  return async (file, version) => {
    if (process.platform !== 'win32') throw new ReleaseTrustError('UPDATE_UNSUPPORTED', 'Installers from a folder are for Windows.');
    await verifyFolderInstaller(file, version, verifier);
  };
}
