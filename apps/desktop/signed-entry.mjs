// Signed builds only. Electron waits for this ES module's top-level await before becoming ready.
// Never import the desktop (single-instance lock, IPC, Cloud, protected storage) on the CLI path.
import { createRequire } from 'node:module';

const load = createRequire(import.meta.url);
if (process.argv[1] === '--log-level=3' && process.argv[2] === '--kiln-cli' && process.argv[3] === '--') {
  // The fixed log level keeps native diagnostics out of stderr. Chromium stops parsing switches at "--".
  delete process.env.ELECTRON_RUN_AS_NODE;
  await load('../cli/workbench.cjs').runCli(process.argv.slice(4), 'signed');
  // Electron needs an explicit exit. Wait for both pipes, including large JSON responses.
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise(resolve => stream.write('', resolve))));
  process.exit(process.exitCode ?? 0);
} else if (process.argv.includes('--kiln-cli') || process.env.ELECTRON_RUN_AS_NODE) {
  // An old wrapper or malformed invocation must not start the desktop.
  const error = { code: 'INVALID_INPUT', message: 'Use --log-level=3 --kiln-cli -- followed by a Kiln command.' };
  await new Promise(resolve => process.stderr.write(JSON.stringify({ schemaVersion: 1, ok: false, error }) + '\n', resolve));
  process.exit(1);
} else {
  load('./main.cjs');
}
