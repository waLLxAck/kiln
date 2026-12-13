// Run the same publisher and fuse probes as the desktop. A diagnostic dump of the fuses alone cannot fail a dry run.
// npx tsx scripts/verify-release-build.ts --check-pins
// npx tsx scripts/verify-release-build.ts <Kiln.app or unpacked directory> [Windows installer]
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { extractFile, statFile } from '@electron/asar';
import { recordedCloudConfig } from '../packages/cloud/origins.mjs';
import { RELEASE_PINS } from '../packages/updates/release-pins';
import { fuseProblem, pinsProblem, readFuseWire } from '../packages/updates/release-integrity';
import { macAppProblem, windowsSignatureProblem } from '../packages/updates/release-probes';

function check(problem: string | null) { if (problem) throw new Error(problem); }
check(pinsProblem(RELEASE_PINS, process.platform));
const [target, installer] = process.argv.slice(2);
if (target === '--check-pins') {
  console.log('Release identities pinned for this platform.');
  process.exit(0);
}
if (!target) throw new Error('Provide the packaged app directory.');
const root = path.resolve(target), mac = process.platform === 'darwin', win = process.platform === 'win32';
const resources = path.join(root, mac ? 'Contents/Resources' : 'resources');
const archive = path.join(resources, 'app.asar');
const metadata = JSON.parse(extractFile(archive, 'package.json').toString('utf8'));
const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
if (metadata.version !== version || metadata.kilnRelease?.channel !== 'signed') throw new Error('Wrong packaged version or release channel.');
const { commit, builtAt, ...info } = JSON.parse(extractFile(archive, path.join('dist', 'build-info.json')).toString('utf8'));
const cloud = recordedCloudConfig({ ...process.env, KILN_PUBLIC_BUILD: '1' });
if (!isDeepStrictEqual(info, cloud ? { cloud } : {}) || !/^(?:[a-f0-9]{40})?$/.test(commit) ||
    (process.env.GITHUB_SHA && commit !== process.env.GITHUB_SHA) || !Number.isFinite(Date.parse(builtAt))) {
  throw new Error('The packaged build metadata does not match this public build.');
}
const entry = 'dist/desktop/signed-entry.mjs';
if (metadata.main !== entry) throw new Error('Wrong signed application entry.');
for (const file of [entry, 'dist/desktop/main.cjs', 'dist/cli/workbench.cjs']) {
  const info = statFile(archive, path.normalize(file), false);
  if (!('offset' in info) || info.unpacked || !info.size) throw new Error(`Expected ${file} inside app.asar.`);
}
if (!extractFile(archive, path.normalize(entry)).equals(fs.readFileSync('apps/desktop/signed-entry.mjs'))) {
  throw new Error('Signed application entry differs from the reviewed source.');
}
const binary = path.join(root, mac ? 'Contents/Frameworks/Electron Framework.framework/Electron Framework' : win ? 'Kiln.exe' : 'kiln-workbench');
const wire = await readFuseWire(binary);
check(fuseProblem(wire, process.platform));
if (win) {
  if (!installer) throw new Error('Provide the NSIS installer too.');
  check(await windowsSignatureProblem(binary, RELEASE_PINS));
  check(await windowsSignatureProblem(path.resolve(installer), RELEASE_PINS));
} else if (mac) {
  check(await macAppProblem(path.join(root, 'Contents/MacOS/Kiln'), RELEASE_PINS.macTeamId!));
}
console.log('Packaged channel, public metadata, CLI, fuses and applicable publisher checks passed.');
