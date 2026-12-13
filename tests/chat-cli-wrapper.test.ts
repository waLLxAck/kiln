import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Workbench } from '../packages/domain/workbench';
import { AgentService } from '../packages/agent/service';
import { cliWrapper, desktopCli } from '../packages/agent/cli';

test('signed wrappers have a fixed entry on both platforms, unsigned and development wrappers keep their script paths', () => {
  const archive = path.resolve('Program Files', 'Kiln', 'resources', 'app.asar');
  const executable = 'C:\\Program Files\\Kiln\\Kiln.exe';
  const signed = desktopCli(executable, archive, 'signed');
  assert.deepEqual(signed, { signedExecutable: executable });
  const batch = cliWrapper(signed, 'C:\\My %repo%', 'C:\\Chat folder\\local', 'win32');
  assert.match(batch, /setlocal DisableDelayedExpansion/);
  assert.ok(batch.endsWith('"C:\\Program Files\\Kiln\\Kiln.exe" --log-level=3 --kiln-cli -- --library "C:\\My %%repo%%" --local "C:\\Chat folder\\local" %*\r\n'));
  const shell = cliWrapper(desktopCli('/Applications/Kiln App', archive, 'signed'), '/lib', '/chat', 'darwin');
  assert.equal(shell, `#!/bin/sh\nexec '/Applications/Kiln App' --log-level=3 --kiln-cli -- --library '/lib' --local '/chat' "$@"\n`);
  for (const text of [batch, shell]) assert.doesNotMatch(text, /ELECTRON_RUN_AS_NODE|\.cjs/);
  const unsigned = desktopCli(executable, archive, 'unsigned');
  assert.deepEqual(unsigned, { node: executable, script: path.join(archive + '.unpacked', 'dist/cli/workbench.cjs') });
  assert.match(cliWrapper(unsigned, 'library', 'local', 'win32'), /set "ELECTRON_RUN_AS_NODE=1"/);
  const checkout = path.resolve('My Kiln');
  assert.deepEqual(desktopCli(executable, checkout, 'development'), { node: executable, script: path.join(checkout, 'dist/cli/workbench.cjs') });
});

test('the chat agent gets a Kiln CLI wrapper its shell can run, with awkward paths quoted', { skip: process.platform === 'win32' && 'Windows keeps the kiln.cmd batch wrapper' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln wrapper 'quoted' "));
  const wb = new Workbench(path.join(root, 'lib $HOME'), path.join(root, 'private'));
  try {
    const script = path.join(root, 'echo "args".cjs');
    fs.writeFileSync(script, 'console.log(JSON.stringify({ run: process.env.ELECTRON_RUN_AS_NODE, args: process.argv.slice(2) }));');
    const service = new AgentService(wb, () => {}, undefined, undefined, undefined, { node: process.execPath, script });
    const folder = path.join(root, 'chat folder'); fs.mkdirSync(folder);
    const cli = (service as unknown as { writeCli(folder: string): string }).writeCli(folder);
    assert.equal(path.basename(cli), 'kiln');
    assert.ok(fs.statSync(cli).mode & 0o100, 'the wrapper is executable');
    const out = JSON.parse(execFileSync(cli, ['items', 'read', "it's"], { encoding: 'utf8' }));
    assert.equal(out.run, '1');
    assert.deepEqual(out.args, ['--library', wb.root, '--local', path.join(folder, 'local'), 'items', 'read', "it's"]);
  } finally { wb.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
