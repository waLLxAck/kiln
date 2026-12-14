import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createPackageFromFiles } from '@electron/asar';
import { parse as parseYaml } from 'yaml';
import { buildEnv } from './build-fixture';

const script = fileURLToPath(new URL('../scripts/verify-stable-release.mjs', import.meta.url));
const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const commit = 'a'.repeat(40);
const cloud = { convexUrl: 'https://api.example.com', httpUrl: 'https://actions.example.com', accountUrl: 'https://account.example.com' };
const info = { commit, builtAt: '2026-12-13T12:00:00.000Z', cloud };

test('only the normal distribution step has hosted origins, on tags and manual dry runs', () => {
  const workflow = parseYaml(fs.readFileSync('.github/workflows/release.yml', 'utf8'));
  const { build, publish } = workflow.jobs;
  assert.ok('workflow_dispatch' in workflow.on);
  assert.deepEqual(build.strategy.matrix.include.map((entry: { dist: string }) => entry.dist).sort(), ['dist:linux', 'dist:mac', 'dist:win']);
  const configured = [workflow, build, ...build.steps].filter(step => Object.keys(step.env ?? {}).some(name => name.startsWith('KILN_CLOUD_')));
  assert.equal(configured.length, 1);
  const [step] = configured;
  assert.equal(step.if, undefined);
  assert.deepEqual(step.env, {
    KILN_PUBLIC_BUILD: '1',
    KILN_CLOUD_CONVEX_URL: 'https://energized-chihuahua-510.convex.cloud',
    KILN_CLOUD_HTTP_URL: 'https://energized-chihuahua-510.convex.site',
    KILN_CLOUD_ACCOUNT_URL: 'https://kiln-cloud-account.vercel.app',
  });
  assert.match(step.run, /npm run \$\{\{ matrix.dist \}\} -- --publish never\s+node scripts\/verify-stable-release\.mjs/);
  assert.equal(publish.needs, 'build');
  assert.equal(publish.if, "github.event_name == 'push'");
});

// Real ASAR archives and small local payloads. No Electron launch, Git checkout, signing or network.
function fixture(t: TestContext, platform: string) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln release '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const release = path.join(cwd, 'release'), source = path.join(cwd, 'source');
  fs.mkdirSync(path.join(source, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ version }));
  const app = async (dir: string, build: object = info, extra = {}) => {
    const resources = path.join(release, dir);
    fs.mkdirSync(resources, { recursive: true });
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ version, main: 'dist/desktop/main.cjs', ...extra }));
    fs.writeFileSync(path.join(source, 'dist/build-info.json'), JSON.stringify(build));
    fs.writeFileSync(path.join(resources, 'app-update.yml'), 'provider: github\nowner: waLLxAck\nrepo: kiln\nreleaseType: release\n');
    // Avoid glob expansion of Windows paths in the ASAR library. It resolves once the last source file is read, with the
    // archive's stream ended but maybe not written: wait for it, or the verifier (started by spawnSync, which blocks the
    // writes still queued) can read a short archive as zeros on a slow disk.
    await finished(await createPackageFromFiles(source, path.join(resources, 'app.asar'),
      ['package.json', 'dist', 'dist/build-info.json'].map(name => path.join(source, name))));
  };
  const feed = (name: string, urls: string[], extras: string[] = []) => {
    const files = urls.map(url => {
      const data = Buffer.from(url);
      fs.writeFileSync(path.join(release, url), data);
      return { url, sha512: createHash('sha512').update(data).digest('base64'), size: data.length };
    });
    fs.writeFileSync(path.join(release, name), JSON.stringify({ version, files, path: urls[0], sha512: files[0].sha512 }));
    for (const url of extras) fs.writeFileSync(path.join(release, url), url);
    return [name, ...urls, ...extras].sort();
  };
  const verify = (expected: RegExp | string[]) => {
    const result = spawnSync(process.execPath, [script, platform], {
      cwd, encoding: 'utf8', env: { ...buildEnv(cwd), GITHUB_SHA: commit, KILN_PUBLIC_BUILD: '1',
        KILN_CLOUD_CONVEX_URL: cloud.convexUrl, KILN_CLOUD_HTTP_URL: cloud.httpUrl, KILN_CLOUD_ACCOUNT_URL: cloud.accountUrl },
    });
    if (result.error) throw result.error;
    if (expected instanceof RegExp) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, expected);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(fs.readdirSync(path.join(cwd, 'upload')).sort(), expected);
    }
  };
  return { app, feed, verify, release };
}

test('the Windows installer needs its blockmap and unsigned public metadata from this build', async t => {
  const { app, feed, verify } = fixture(t, 'Windows');
  const dir = 'win-unpacked/resources', exe = `Kiln-Setup-${version}.exe`;
  await app(dir, info, { kilnRelease: { channel: 'signed' } });
  verify(/normal unsigned/);
  for (const bad of [{ ...info, releaseDir: 'local' }, { ...info, cloud: undefined }, { ...info, commit: 'b'.repeat(40) }]) {
    await app(dir, bad);
    verify(/unexpected public build metadata/);
  }
  await app(dir);
  feed('latest.yml', [exe]);
  verify(/\.exe\.blockmap/);
  verify(feed('latest.yml', [exe], [`${exe}.blockmap`]));
});

test('Linux stages both in-place updates and the tarball only with matching feed digests', async t => {
  const { app, feed, verify, release } = fixture(t, 'Linux');
  await app('linux-unpacked/resources');
  const image = `Kiln-${version}-x86_64.AppImage`, deb = `kiln_${version}_amd64.deb`, tar = `Kiln-${version}-x64.tar.gz`;
  feed('latest-linux.yml', [image], [deb, tar]);
  verify(/Missing update payload/);
  feed('latest-linux.yml', [deb, image], [tar]);
  fs.appendFileSync(path.join(release, image), 'changed');
  verify(/Wrong digest/);
  verify(feed('latest-linux.yml', [image, deb], [tar]));
});

test('both macOS architectures must carry the same public origins and have their own update zip', async t => {
  const { app, feed, verify } = fixture(t, 'macOS');
  await app('mac-arm64/Kiln.app/Contents/Resources');
  const intel = 'mac/Kiln.app/Contents/Resources';
  await app(intel, { ...info, cloud: { ...cloud, accountUrl: 'https://wrong.example.com' } });
  verify(/unexpected public build metadata/);
  await app(intel);
  const names = (ext: string) => ['arm64', 'x64'].map(arch => `Kiln-${version}-${arch}.${ext}`);
  feed('latest-mac.yml', [names('zip')[0]], [names('zip')[1], ...names('dmg')]);
  verify(/Missing update payload/);
  verify(feed('latest-mac.yml', [...names('zip'), ...names('dmg')]));
});
