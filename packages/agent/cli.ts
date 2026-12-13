import path from 'node:path';

/** Handed from the desktop to its worker. A signed executable takes only Kiln arguments, never a script path. */
export type CliLocation = { signedExecutable: string } | { node: string; script: string };

// Suppress native Chromium diagnostics (e.g. missing D-Bus) before they can corrupt the CLI's JSON stderr.
export const SIGNED_CLI_ARGS = ['--log-level=3', '--kiln-cli', '--'] as const;

export function desktopCli(executable: string, appPath: string, build: 'signed' | 'unsigned' | 'development'): CliLocation {
  if (build === 'signed') return { signedExecutable: executable };
  const root = build === 'unsigned' ? `${appPath}.unpacked` : appPath;
  return { node: executable, script: path.join(root, 'dist', 'cli', 'workbench.cjs') };
}

/** The agent's own private index stays in the session folder so it never contends with the desktop. */
export function cliWrapper(cli: CliLocation, library: string, local: string, platform = process.platform) {
  const windows = platform === 'win32';
  const quote = windows
    ? (value: string) => `"${value.replaceAll('%', '%%')}"`
    : (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  const command = 'signedExecutable' in cli
    ? `${quote(cli.signedExecutable)} ${SIGNED_CLI_ARGS.join(' ')}`
    : `${quote(cli.node)} ${quote(cli.script)}`;
  const run = `${command} --library ${quote(library)} --local ${quote(local)}`;
  if (windows) {
    const env = 'node' in cli ? 'set "ELECTRON_RUN_AS_NODE=1"\r\n' : '';
    return `@echo off\r\nsetlocal DisableDelayedExpansion\r\n${env}${run} %*\r\n`;
  }
  const env = 'node' in cli ? 'ELECTRON_RUN_AS_NODE=1 ' : '';
  return `#!/bin/sh\n${env}exec ${run} "$@"\n`;
}
