// Verify electron-builder's normal public output before staging the files for upload.
// Called with RUNNER_OS in the distribution step, while the build's public origins are still in scope.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { extractFile } from '@electron/asar';
import { parse as parseYaml } from 'yaml';
import { recordedCloudConfig } from '../packages/cloud/origins.mjs';

const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
assert.match(version, /^\d+\.\d+\.\d+$/, 'Expected a stable package version.');
assert.equal(process.env.KILN_PUBLIC_BUILD, '1', 'Expected a public build.');
const cloud = recordedCloudConfig(process.env);
assert.ok(cloud?.httpUrl, 'The stable build requires all three public Kiln Cloud origins.');

const target = {
  Windows: {
    resources: ['win-unpacked/resources'],
    feed: 'latest.yml',
    updates: [`Kiln-Setup-${version}.exe`],
    extras: [`Kiln-Setup-${version}.exe.blockmap`],
  },
  Linux: {
    resources: ['linux-unpacked/resources'],
    feed: 'latest-linux.yml',
    updates: [`Kiln-${version}-x86_64.AppImage`, `kiln_${version}_amd64.deb`],
    extras: [`Kiln-${version}-x64.tar.gz`],
  },
  macOS: {
    resources: ['mac-arm64/Kiln.app/Contents/Resources', 'mac/Kiln.app/Contents/Resources'],
    feed: 'latest-mac.yml',
    updates: [`Kiln-${version}-arm64.zip`, `Kiln-${version}-x64.zip`],
    extras: [`Kiln-${version}-arm64.dmg`, `Kiln-${version}-x64.dmg`],
  },
}[process.argv[2]];
assert.ok(target, 'Pass Windows, Linux or macOS.');

for (const dir of target.resources) {
  const archive = path.join('release', dir, 'app.asar');
  const metadata = JSON.parse(extractFile(archive, 'package.json').toString('utf8'));
  assert.ok(metadata.version === version && metadata.main === 'dist/desktop/main.cjs' && metadata.kilnRelease === undefined,
    `${archive} must contain the normal unsigned Kiln ${version} app.`);
  const { commit, builtAt, ...info } = JSON.parse(extractFile(archive, path.join('dist', 'build-info.json')).toString('utf8'));
  // Reject local update folders and any unreviewed fields without echoing their values.
  assert.ok(isDeepStrictEqual(info, { cloud }) && typeof builtAt === 'string' && Number.isFinite(Date.parse(builtAt)) &&
    /^(?:[a-f0-9]{40})?$/.test(commit) && (!process.env.GITHUB_SHA || commit === process.env.GITHUB_SHA),
    `${archive} has unexpected public build metadata or Cloud origins.`);
  const updater = parseYaml(fs.readFileSync(path.join('release', dir, 'app-update.yml'), 'utf8'));
  assert.ok(updater.provider === 'github' && updater.owner === 'waLLxAck' && updater.repo === 'kiln' && updater.releaseType === 'release',
    `${dir} must use the stable Kiln GitHub updater.`);
  console.log(`Verified ${archive} and its GitHub updater.`);
}

// Check the files electron-updater selects by extension, as well as the legacy path/sha512 pair.
// A macOS feed can also list DMGs. Stage only the reviewed filenames, never an arbitrary feed URL.
const { feed, updates, extras } = target;
const assets = [...updates, ...extras];
for (const name of assets) {
  const file = fs.statSync(path.join('release', name));
  assert.ok(file.isFile() && file.size > 0, `Missing or empty release file: ${name}`);
}
const info = parseYaml(fs.readFileSync(path.join('release', feed), 'utf8'));
assert.equal(info.version, version, `Wrong version in ${feed}.`);
assert.ok(Array.isArray(info.files) && updates.every(name => info.files.some(file => file.url === name)), `Missing update payload in ${feed}.`);
assert.ok(info.files.some(file => file.url === info.path && file.sha512 === info.sha512), `Invalid path or digest in ${feed}.`);
for (const { url, sha512, size } of info.files) {
  assert.ok(assets.includes(url), `Unstaged update payload in ${feed}.`);
  const file = path.join('release', url);
  const hash = createHash('sha512');
  for await (const bytes of fs.createReadStream(file)) hash.update(bytes);
  assert.equal(hash.digest('base64'), sha512, `Wrong digest for ${url}.`);
  if (size !== undefined) assert.equal(fs.statSync(file).size, size, `Wrong size for ${url}.`);
}

fs.mkdirSync('upload');
for (const name of [...assets, feed]) {
  fs.copyFileSync(path.join('release', name), path.join('upload', name));
}
