// Starts a packaged Kiln build against an empty, isolated library and checks that its window opens and the app knows which
// platform it is on. Wait for the usable interface: the startup splash alone does not prove the backend opened.
// release.yml runs it on each runner after building, since nobody clicks through those builds by hand.
//   node scripts/smoke-packaged.mjs <path to the Kiln executable>
// On Linux, run it under a display, for example `xvfb-run -a node scripts/smoke-packaged.mjs release/linux-unpacked/kiln-workbench`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractFile } from '@electron/asar';
import { _electron as electron } from '@playwright/test';
import { resolveCloudConfig } from '../packages/cloud/origins.mjs';

const executablePath = path.resolve(process.argv[2] ?? '');
assert.ok(fs.existsSync(executablePath), `No executable at ${executablePath}`);
const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const resources = path.resolve(path.dirname(executablePath), process.platform === 'darwin' ? '../Resources' : 'resources');
const { cloud } = JSON.parse(extractFile(path.join(resources, 'app.asar'), path.join('dist', 'build-info.json')).toString('utf8'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-smoke-'));
// The command line, on a library with a Git history: `doctor` and the sync preview work on a temporary copy and must be able to remove it.
// Electron's Node differs from the Node the tests run on (it can't rmSync read-only files on Windows), so only this check sees that.
// Signed builds can't run a script as Node; tests/integration/packaged-cli.ts covers their entry.
const cli = path.join(resources, 'app.asar.unpacked', 'dist', 'cli', 'workbench.cjs');
if (fs.existsSync(cli)) {
  const library = path.join(root, 'git-library'), temp = path.join(root, 'temp');
  for (const folder of [path.join(library, 'workbench'), temp]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(library, 'workbench', 'readme.txt'), 'A library with a commit.\n');
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Kiln', '-c', 'user.email=kiln@users.noreply.github.com', 'commit', '-qm', 'Start']]) execFileSync('git', ['-C', library, ...args]);
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', KILN_LIBRARY: library, KILN_LOCAL: path.join(root, 'git-private'), TEMP: temp, TMP: temp, TMPDIR: temp };
  for (const args of [['doctor'], ['sync', '--dry-run']]) assert.equal(JSON.parse(execFileSync(executablePath, [cli, ...args], { encoding: 'utf8', env, timeout: 120_000 })).ok, true, `kiln ${args.join(' ')} works`);
  assert.deepEqual(fs.readdirSync(temp), [], 'the temporary copies are removed');
}
// A runtime override would hide an incorrectly packaged default.
const app = await electron.launch({ executablePath, env: { ...process.env, KILN_LIBRARY: path.join(root, 'library'), KILN_LOCAL: path.join(root, 'private'),
  KILN_CLOUD_CONVEX_URL: '', KILN_CLOUD_HTTP_URL: '', KILN_CLOUD_ACCOUNT_URL: '' }, timeout: 90_000 });
try {
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.getByRole('heading', { name: cloud ? 'Welcome to Kiln' : 'Set up your Kiln repository', exact: true }).waitFor({ timeout: 150_000 });
  // Reading this state is local. Never start enrollment or open a browser during a release check.
  const state = await page.evaluate(() => window.kiln.call('cloud.state'));
  assert.equal(state.status, cloud ? 'signedOut' : 'unconfigured');
  if (cloud) {
    assert.deepEqual(state.server.active, resolveCloudConfig(cloud, { publicBuild: true }));
    assert.equal(state.server.custom, false, 'using the packaged server');
    assert.equal(state.server.restart, false);
  }
  const snapshot = await page.evaluate(() => window.kiln.call('snapshot'));
  assert.equal(path.resolve(snapshot.root), path.join(root, 'library'), 'the backend opened the isolated library');
  assert.equal(snapshot.items.length, 0, 'the new library is readable');
  const main = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, version: app.getVersion(), platform: process.platform, arch: process.arch, resources: process.resourcesPath, ytDlp: process.env.KILN_BUNDLED_YT_DLP }));
  assert.equal(main.packaged, true, 'runs as a packaged app');
  assert.equal(main.version, version, 'reports the package.json version');
  // Video distillation needs no separate install: the installer's own yt-dlp (scripts/yt-dlp.mjs) is where the app looks, and it starts.
  assert.equal(main.ytDlp, path.join(main.resources, 'yt-dlp', main.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'), 'the app points video distillation at the bundled yt-dlp');
  const ytDlpVersion = execFileSync(main.ytDlp, ['--version'], { encoding: 'utf8', timeout: 120_000 }).trim();
  assert.equal(ytDlpVersion, JSON.parse(fs.readFileSync(path.join('scripts', 'yt-dlp.json'), 'utf8')).version, 'the bundled yt-dlp starts and is the pinned version');
  for (const licence of ['LICENSE', 'THIRD_PARTY_LICENSES.txt', 'SOURCE.txt']) assert.ok(fs.existsSync(path.join(path.dirname(main.ytDlp), licence)), `yt-dlp's ${licence} ships beside it`);
  const bridge = await page.evaluate(async () => ({ title: document.title, platform: window.kiln.platform, update: await window.kiln.call('desktop.updateCheck') }));
  assert.match(bridge.title, /^Kiln/);
  assert.equal(bridge.platform, main.platform, 'the renderer sees the same platform');
  // Published builds follow GitHub releases. They install in place on Windows and from a .deb (resources/package-type); macOS builds
  // are not Developer ID signed and the tar.gz has no installer, so those open the release page. Reading the status makes no request.
  const debPackage = fs.existsSync(path.join(resources, 'package-type'));
  assert.equal(bridge.update.sourceKind, 'github', 'published builds follow GitHub releases');
  assert.equal(bridge.update.install, main.platform === 'win32' || (main.platform === 'linux' && debPackage) ? 'app' : 'download', 'installs in place only where the platform allows');
  const logs = path.join(root, 'private', 'desktop', 'logs', 'performance.jsonl');
  const events = fs.existsSync(logs) ? fs.readFileSync(logs, 'utf8') : '';
  if (main.platform !== 'win32') assert.match(events, /"path\.resolved"/, 'took PATH from the login shell');
  assert.deepEqual(errors, [], 'no renderer errors');
  const shot = path.resolve('artifacts', `smoke-${main.platform}-${main.arch}.png`);
  fs.mkdirSync(path.dirname(shot), { recursive: true });
  await page.screenshot({ path: shot });
  console.log(`ok  Kiln ${main.version} (${main.platform}-${main.arch}) opened: ${(await page.locator('body').innerText()).trim().split('\n')[0]}`);
} finally {
  await app.close();
  fs.rmSync(root, { recursive: true, force: true });
}
