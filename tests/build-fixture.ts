import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Real entry points with independent guidance, dist and release folders and no developer .env files. */
export function buildFixture(scratch: string, extra: string[] = []) {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url))), repo = path.join(scratch, 'project');
  for (const name of ['package.json', 'tsconfig.json', 'apps/account', 'apps/cli', 'apps/desktop', 'convex', 'packages', 'scripts', ...extra]) {
    fs.cpSync(path.join(root, name), path.join(repo, name), {
      recursive: true, filter: source => !/^(?:node_modules|dist|\.env.*)$/.test(path.basename(source)) && !fs.lstatSync(source).isSymbolicLink(),
    });
  }
  // A junction needs no symlink privilege on Windows.
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(repo, 'node_modules'), 'junction');
  return repo;
}

/** No ambient credentials, Git settings, Vite values or build flags. */
export function buildEnv(scratch: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|SYSTEMROOT|COMSPEC|PATHEXT|TEMP|TMPDIR|TMP|WINDIR)$/i.test(name))),
    HOME: scratch, USERPROFILE: scratch, npm_config_offline: 'true', npm_config_update_notifier: 'false',
  };
}
