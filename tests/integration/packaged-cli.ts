// Run after verifying a native package. Real Kiln executable and agent wrapper, synthetic library and provider, no Node on PATH.
//   npx tsx tests/integration/packaged-cli.ts <executable> signed|unsigned
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { desktopCli, SIGNED_CLI_ARGS } from '../../packages/agent/cli';
import { AgentService, type AgentJob } from '../../packages/agent/service';
import { Workbench } from '../../packages/domain/workbench';

const [, , target, build] = process.argv;
assert.ok(target && (build === 'signed' || build === 'unsigned'));
const executable = path.resolve(target), windows = process.platform === 'win32';
const archive = path.resolve(path.dirname(executable), process.platform === 'darwin' ? '../Resources' : 'resources', 'app.asar');
const location = desktopCli(executable, archive, build);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kiln cli 'test' ")));
const library = path.join(root, "agent's library $HOME"), local = path.join(root, 'private data');
const desktop = path.join(root, 'must not start desktop'), unused = path.join(root, 'must not use default');
const env: NodeJS.ProcessEnv = {
  HOME: root, USERPROFILE: root, CFFIXED_USER_HOME: root, APPDATA: root, LOCALAPPDATA: root,
  TEMP: root, TMP: root, TMPDIR: root, PATH: path.join(root, 'empty path'),
  SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
  KILN_HOME: root, KILN_LOCAL: unused, KILN_LIBRARY: unused, KILN_DESKTOP_DATA: desktop, KILN_DISABLE_AUTO_UPDATE: '1',
  CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
  // A missing system bus can make Chromium write diagnostics to stderr before JavaScript runs.
  DBUS_SYSTEM_BUS_ADDRESS: 'unix:path=/dev/null', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null',
};
function run(file: string, args: string[], cwd = root, extra: NodeJS.ProcessEnv = {}, error?: string) {
  // The .cmd file and every argument in this check come from this fixture.
  const batch = windows && file.endsWith('.cmd');
  const result = spawnSync(batch ? process.env.ComSpec! : file,
    batch ? ['/d', '/s', '/c', '.\\kiln.cmd', ...args.map(arg => `"${arg}"`)] : args, {
      cwd, env: { ...env, ...extra }, windowsVerbatimArguments: batch, windowsHide: true,
      encoding: 'utf8', timeout: 30_000, maxBuffer: 4_000_000,
    });
  if (result.error) throw result.error;
  assert.equal(result.status, error ? 1 : 0, result.stderr);
  if (error) {
    assert.equal(result.stdout, '');
    const failure = JSON.parse(result.stderr);
    assert.equal(failure.ok, false);
    assert.equal(failure.error.code, error, failure.error.message);
    return;
  }
  const response = JSON.parse(result.stdout);
  assert.equal(response.ok, true);
  assert.equal(response.schemaVersion, 1);
  return response.data;
}

try {
  const prefix = 'script' in location ? [location.script] : SIGNED_CLI_ARGS;
  const extra = build === 'unsigned' ? { ELECTRON_RUN_AS_NODE: '1' } : {};
  const command = (args: string[], error?: string) =>
    run(executable, [...prefix, '--library', library, '--local', local, ...args], root, extra, error);
  const title = "Mira's sketches & notes", original = 'Sample draft.';
  fs.writeFileSync(path.join(root, 'first draft.md'), original);
  const item = command(['items', 'create', '--title', title, '--file', 'first draft.md']);
  assert.equal(item.title, title);
  assert.equal(command(['items', 'list', '--query', 'sketches', '--json']).items[0].id, item.id);
  assert.deepEqual(command(['items', 'duplicates']).groups, []);
  assert.equal(command(['usage', 'scan']).complete, true);
  command(['items', 'list', '--unknown'], 'INVALID_INPUT');
  command(['cloudLocal', 'remoteApply'], 'UNKNOWN_METHOD');
  if (build === 'signed') {
    command(['agent', 'start'], 'CAPABILITY_UNSUPPORTED');
    command(['providers', 'install'], 'CAPABILITY_UNSUPPORTED');
    // The old Node invocation, Node options, a script as an argument and an incomplete marker cannot run caller code.
    const marker = path.join(root, 'unexpected script');
    const script = path.join(root, 'probe.cjs');
    fs.writeFileSync(script, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "unexpected")`);
    const legacy = spawnSync(executable, [script], { cwd: root, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 30_000 });
    assert.equal(legacy.status, 1, legacy.stderr);
    assert.match(legacy.stderr, /INVALID_INPUT/);
    run(executable, ['--log-level=3', '--kiln-cli', script], root, {}, 'INVALID_INPUT');
    command([script], 'INVALID_INPUT');
    command(['--require', script], 'INVALID_INPUT');
    command(['--eval', fs.readFileSync(script, 'utf8')], 'INVALID_INPUT');
    const list = run(executable, [...prefix, '--library', library, '--local', local, 'items', 'list'], root,
      { NODE_OPTIONS: '--require=./probe.cjs', ELECTRON_RUN_AS_NODE: '1' });
    assert.equal(list.items[0].id, item.id);
    assert.equal(fs.existsSync(marker), false);
  }

  // Keep the workbench open, as in the desktop. Only the provider is a stand-in. It runs the wrapper from a real chat turn.
  const wb = new Workbench(library, local);
  try {
    const content = 'Test a long response across pipes.\n'.repeat(10_000);
    const service = new AgentService(wb, () => {}, async ({ workdir, prompt, writable }) => {
      assert.ok(workdir);
      assert.deepEqual(writable, [library, workdir]);
      const wrapper = path.join(workdir, windows ? 'kiln.cmd' : 'kiln');
      assert.ok(prompt.includes(wrapper));
      if (build === 'signed') assert.doesNotMatch(fs.readFileSync(wrapper, 'utf8'), /ELECTRON_RUN_AS_NODE|\.cjs/);
      const read = run(wrapper, ['items', 'read', item.id, '--full'], workdir);
      assert.equal(read.content, original);
      fs.writeFileSync(path.join(workdir, 'edited draft.md'), content);
      const update = ['items', 'update', item.id, '--file', 'edited draft.md', '--expect', read.hash, '--summary', 'Edited in chat'];
      const updated = run(wrapper, update, workdir);
      assert.notEqual(updated.revision, item.revision);
      run(wrapper, update, workdir, {}, 'REVISION_CONFLICT');
      assert.equal(run(wrapper, ['items', 'read', item.id, '--full'], workdir).content, content);
      assert.ok(fs.existsSync(path.join(workdir, 'local')));
      return 'Edited';
    }, async () => [], undefined, location);
    const finished = new Promise<AgentJob>(resolve => { service.onFinished = resolve; });
    service.chat({ itemId: item.id, message: 'Edit this draft.' });
    const job = await finished;
    assert.equal(job.status, 'completed', job.error);
    assert.equal(job.changes?.[0].from, item.revision);
    assert.equal(job.changes?.[0].to, wb.getItem(item.id).revision);
    assert.equal(wb.getRevision(item.id).content, content);
  } finally { wb.close(); }
  assert.equal(fs.existsSync(unused), false);
  assert.equal(fs.existsSync(desktop), false);
  console.log(`Verified ${build} packaged CLI and agent chat.`);
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
