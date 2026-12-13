// Linux CI uses the Electron binary already installed for Playwright. No network, real credentials or publishing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { extractFile } from '@electron/asar';
import { buildEnv, buildFixture } from '../build-fixture';
import { FUSE_SENTINEL, publicKeyOf, RELEASE_MANIFEST, SIGNATURE_SUFFIX } from '../../packages/updates/release-integrity';

test('offline release rehearsal with empty and configured pins, packaged Linux CLI, fuses and update feeds', {
  skip: process.platform !== 'linux' && 'uses the Linux Electron distribution', timeout: 300_000,
}, t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-release-build-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const repo = buildFixture(scratch, ['assets', 'vite.config.ts', 'package-lock.json', 'electron-builder.signed.cjs', 'tests/release-trust.test.ts', 'tests/integration/packaged-cli.ts']);
  const version = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
  // Public test fixture. Only this disposable project ever trusts it.
  const seed = Buffer.alloc(32, 0x42), secret = seed.toString('base64');
  const env = { ...buildEnv(scratch), KILN_PUBLIC_BUILD: '1' };
  const signing = { KILN_RELEASE_SIGNING_KEY: secret };
  const cli = 'node_modules/tsx/dist/cli.mjs', manifest = [cli, 'scripts/release-manifest.ts'];
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}, refuse?: RegExp, binary = process.execPath) => {
    const result = spawnSync(binary, args, { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8', timeout: 120_000 });
    const output = result.stdout + result.stderr;
    assert.equal(output.includes(secret), false, 'the test seed appeared in output');
    if (result.error) throw result.error;
    if (refuse) { assert.notEqual(result.status, 0); assert.match(output, refuse); }
    else assert.equal(result.status, 0, output);
    return output;
  };
  const writePins = (configured: boolean) => {
    const pins = configured
      ? { windowsPublisher: 'CN=Test fixture', windowsIssuer: 'Test issuer', macTeamId: 'ABCDE12345' }
      : { windowsPublisher: null, windowsIssuer: '', macTeamId: null };
    fs.writeFileSync(path.join(repo, 'packages/updates/release-pins.ts'),
      `export const RELEASE_PINS = Object.freeze({ ...${JSON.stringify(pins)}, manifestKeys: Object.freeze(${JSON.stringify(configured ? [publicKeyOf(seed)] : [])}) });\n`);
  };
  writePins(false);
  run([cli, '--test', 'tests/release-trust.test.ts']);
  run([...manifest, 'public-key', '--require-pinned'], signing, /is not pinned/);
  run([cli, 'scripts/verify-release-build.ts', '--check-pins'], {}, /no release key pinned/);
  writePins(true);
  run([cli, '--test', 'tests/release-trust.test.ts']);
  run([...manifest, 'public-key', '--require-pinned'], signing);
  run([cli, 'scripts/verify-release-build.ts', '--check-pins']);

  run(['scripts/build.mjs']);
  run(['node_modules/vite/bin/vite.js', 'build']);
  const builder = ['node_modules/electron-builder/cli.js', '--linux', 'dir', '--publish', 'never', '-c.electronDist=node_modules/electron/dist', '-c.npmRebuild=false'];
  run(builder);
  const unsigned = path.join(repo, 'release/linux-unpacked/resources/app.asar');
  const ordinary = JSON.parse(extractFile(unsigned, 'package.json').toString('utf8'));
  assert.equal(ordinary.kilnRelease, undefined);
  assert.equal(ordinary.main, 'dist/desktop/main.cjs');
  run([cli, 'tests/integration/packaged-cli.ts', path.join(repo, 'release/linux-unpacked/kiln-workbench'), 'unsigned']);
  run([...builder, '--config', 'electron-builder.signed.cjs'], signing);
  const app = path.join(repo, 'release/signed/linux-unpacked'), archive = path.join(app, 'resources/app.asar');
  assert.equal(fs.readFileSync(archive).includes(secret), false);
  run([cli, 'scripts/verify-release-build.ts', app]);
  const verify = [...manifest, 'verify-install', '--app-dir', app, '--release', version, '--arch', process.arch];
  run(verify);
  const binary = path.join(app, 'kiln-workbench');
  const help = run(['--log-level=3', '--kiln-cli', '--', '--help'], {}, undefined, binary);
  assert.match(help, /Kiln workbench/);
  assert.equal(fs.existsSync(archive + '.unpacked/dist/cli/workbench.cjs'), false);
  const install = path.join(scratch, "Kiln's signed app");
  fs.symlinkSync(app, install, 'dir');
  run([cli, 'tests/integration/packaged-cli.ts', path.join(install, 'kiln-workbench'), 'signed']);
  fs.appendFileSync(archive, 'modified');
  run(verify, {}, /was changed/);
  // Replace just the disposable program with a fixture wire for the former signed configuration.
  fs.unlinkSync(binary);
  fs.writeFileSync(binary, Buffer.concat([Buffer.from(FUSE_SENTINEL, 'latin1'), Buffer.from([1, 9]), Buffer.from('100001011')]));
  run([cli, 'scripts/verify-release-build.ts', app], {}, /RunAsNode/);

  // The same file names as the workflow, with small deterministic payloads. Verify the final folder exactly as downloaded.
  const dir = path.join(scratch, 'downloads');
  fs.mkdirSync(dir);
  const feeds = {
    'latest.yml': [`Kiln-Setup-${version}.exe`],
    'latest-linux.yml': [`Kiln-${version}-x86_64.AppImage`, `kiln_${version}_amd64.deb`],
    'latest-mac.yml': [`Kiln-${version}-arm64.zip`, `Kiln-${version}-x64.zip`],
  };
  for (const [feed, names] of Object.entries(feeds)) {
    const files = names.map(url => {
      const bytes = Buffer.from(url);
      fs.writeFileSync(path.join(dir, url), bytes);
      return { url, size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') };
    });
    fs.writeFileSync(path.join(dir, feed), JSON.stringify({ version, files, path: names[0], sha512: files[0].sha512 }));
  }
  const sums = fs.readdirSync(dir).map(name => createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex') + '  ' + name);
  fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
  const release = ['--dir', dir, '--release', version];
  run([...manifest, 'sign-release', '--require-pinned', ...release], signing);
  run([...manifest, 'verify-release', '--require-feeds', ...release]);
  fs.appendFileSync(path.join(dir, 'SHA256SUMS.txt'), 'tamper');
  run([...manifest, 'verify-release', ...release], {}, /SHA256SUMS.txt doesn't match/);

  // A trusted signature over a broken feed is still unusable by the updater.
  fs.unlinkSync(path.join(dir, RELEASE_MANIFEST));
  fs.unlinkSync(path.join(dir, RELEASE_MANIFEST + SIGNATURE_SUFFIX));
  const macFeed = path.join(dir, 'latest-mac.yml'), mac = JSON.parse(fs.readFileSync(macFeed, 'utf8'));
  mac.files.pop();
  fs.writeFileSync(macFeed, JSON.stringify(mac));
  run([...manifest, 'sign-release', '--require-pinned', ...release], signing);
  run([...manifest, 'verify-release', '--require-feeds', ...release], {}, /missing a required update payload/);
});
