// electron-builder's afterPack hook for signed release builds only (electron-builder.signed.cjs; docs/KILN_CLOUD_RELEASE_TRUST.md).
//
// Linux: sets Electron's fuses now (electron-builder sets them again, to the same values, right after this hook, so the bytes
// don't change), then lists and hashes every file of the unpacked app into resources/kiln-release-files.json and signs it with
// the release key. The key reaches the signing script only through the environment it inherits, never as an argument.
// macOS and Windows: nothing here; the operating system's code signature covers the app, and electron-builder signs after this.
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Arch } = require('builder-util');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== process.platform) throw new Error('Signed builds must use their native platform.');
  if (context.electronPlatformName !== 'linux') return;
  if (!process.env.KILN_RELEASE_SIGNING_KEY) throw new Error('A signed Linux build needs KILN_RELEASE_SIGNING_KEY (a secret) to sign its install manifest.');
  const packager = context.packager;
  await packager.addElectronFuses(context, await packager.generateFuseConfig(packager.config.electronFuses));
  const script = path.join(__dirname, 'release-manifest.ts'), tsx = require.resolve('tsx/cli');
  const result = spawnSync(process.execPath, [tsx, script, 'install-manifest', '--require-pinned', '--app-dir', context.appOutDir, '--release', packager.appInfo.version, '--arch', Arch[context.arch]], { stdio: 'inherit', env: process.env });
  if (result.status !== 0) throw new Error('Signing the Linux install manifest failed.');
};
