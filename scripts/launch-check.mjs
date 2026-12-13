// Starts a signed Kiln build without Playwright and checks it comes up: the process stays running and its backend opens an empty,
// isolated library. Signed builds turn off --inspect (Electron's fuses), which Playwright needs, so scripts/smoke-packaged.mjs runs
// on the unsigned build of the same commit and this runs on the signed one (.github/workflows/release-signed.yml).
//   node scripts/launch-check.mjs <path to the Kiln executable>
// On Linux, run it under a display, for example `xvfb-run -a node scripts/launch-check.mjs release/signed/linux-unpacked/kiln-workbench`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const executable = path.resolve(process.argv[2] ?? '');
assert.ok(fs.existsSync(executable), `No executable at ${executable}`);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-launch-'));
const library = path.join(root, 'library'), local = path.join(root, 'private');
const desktop = path.join(local, 'desktop'), log = path.join(desktop, 'logs', 'performance.jsonl');
const child = spawn(executable, [], { env: { ...process.env, KILN_LIBRARY: library, KILN_LOCAL: local, KILN_DESKTOP_DATA: desktop, KILN_DISABLE_AUTO_UPDATE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '', exited = null;
child.stdout.on('data', chunk => { output = (output + chunk).slice(-20_000); });
child.stderr.on('data', chunk => { output = (output + chunk).slice(-20_000); });
child.on('exit', (code, signal) => { exited = { code, signal }; });
const deadline = Date.now() + 120_000;
function ready() {
  if (!fs.existsSync(log)) return false;
  // The desktop creates its profile before the worker starts. Require a successful renderer read of the new library.
  const lines = fs.readFileSync(log, 'utf8').split('\n');
  lines.pop(); // possibly incomplete while the app is still appending
  const events = lines.map(line => JSON.parse(line));
  assert.ok(!events.some(({ event, method }) => event === 'startup.failed' || event === 'backend.failed' ||
    event === 'backend.stopped' || (event === 'request.failed' && method === 'snapshot')), 'Kiln failed to open the isolated library.');
  return fs.existsSync(library) && events.some(({ event }) => event === 'worker.ready') &&
    events.some(({ event, method }) => event === 'request.finished' && method === 'snapshot');
}
try {
  while (Date.now() < deadline && !exited && !ready()) await new Promise(r => setTimeout(r, 500));
  assert.equal(exited, null, `Kiln exited during startup: ${JSON.stringify(exited)}\n${output}`);
  assert.ok(ready(), `Kiln's renderer didn't read the library in time.\n${output}`);
  // Still running a while later: no crash once the window and worker are up.
  await new Promise(r => setTimeout(r, 15_000));
  assert.equal(exited, null, `Kiln exited after starting: ${JSON.stringify(exited)}\n${output}`);
  assert.ok(ready());
  console.log(`Kiln started from ${executable} and opened its library.`);
} finally {
  if (!exited) child.kill();
  await new Promise(r => setTimeout(r, 2000));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
