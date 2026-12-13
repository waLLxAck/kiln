import fs from 'node:fs';
import path from 'node:path';

/**
 * Environment for the desktop app with no way out: GitHub CLI "not installed" (a stand-in on PATH that records its calls and fails,
 * the state of a fresh machine without it), no GitHub credentials, no update checks, no Kiln Cloud unless `extra` configures one,
 * and private data, skill locations and Electron's profile under `root`. A test can count the GitHub CLI calls with `ghCalls`.
 */
export function offlineEnv(root: string, library: string, extra: Record<string, string> = {}) {
  const bin = path.join(root, 'bin'), home = path.join(root, 'home'), log = path.join(root, 'gh-calls.log');
  fs.mkdirSync(bin, { recursive: true }); fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log.replaceAll("'", "'\\''")}'\nexit 127\n`, { mode: 0o755 });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'].includes(key)) env[key] = value;
  return {
    ...env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, GH_CONFIG_DIR: path.join(root, 'gh-config'),
    KILN_LIBRARY: library, KILN_LOCAL: path.join(root, 'private'), KILN_HOME: home, KILN_PLAIN_COMMITS: '1', KILN_DISABLE_AUTO_UPDATE: '1',
    KILN_CLOUD_CONVEX_URL: '', KILN_CLOUD_HTTP_URL: '', KILN_CLOUD_ACCOUNT_URL: '', ...extra,
  };
}
/** The GitHub CLI calls the app made so far, one argument line each. */
export const ghCalls = (root: string) => fs.readFileSync(path.join(root, 'gh-calls.log'), 'utf8').split('\n').filter(Boolean);
