// Signed release builds of Kiln (docs/KILN_CLOUD_RELEASE_TRUST.md). Opt in only:
//
//   export KILN_PUBLIC_BUILD=1
//   npm run build && node scripts/yt-dlp.mjs && npx electron-builder --config electron-builder.signed.cjs --<win|mac|linux> --publish never
//
// with the signing identities in the environment (.github/workflows/release-signed.yml takes them from repository secrets).
// Ordinary builds (npm run dist:*, release.yml) don't use this file and stay as they are: unsigned, and refusing remote installs.
//
// On top of package.json's "build" this sets:
// - kilnRelease.channel = "signed" in the packaged package.json, inside app.asar, which tells the app to make its release checks;
// - Electron's fuses: no Node mode, NODE_OPTIONS or --inspect, code only from app.asar, and on macOS and Windows Electron checks
//   app.asar against the hash electron-builder embeds in the signed program. A fixed entry inside the archive runs Kiln's CLI;
// - macOS: Developer ID signing with the hardened runtime, notarized; Windows: Authenticode through Azure Trusted Signing or a
//   certificate file; both fail the build rather than produce an unsigned app;
// - Linux: a signed list of every file of the app (scripts/release-after-pack.cjs).
// Secrets are read from the environment by electron-builder and its signing tools; none is written into this config or the app.
const base = require('./package.json').build;

function required(names) {
  const missing = names.filter(name => !process.env[name]);
  if (missing.length) throw new Error(`A signed build on this platform needs ${missing.join(', ')} in the environment.`);
}

function windows() {
  if (process.platform !== 'win32') return base.win;
  const publisherName = process.env.KILN_WINDOWS_PUBLISHER_NAME;
  if (process.env.KILN_WINDOWS_SIGNING === 'azure') {
    // Azure Trusted Signing: the TrustedSigning module reads AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET itself.
    required(['KILN_WINDOWS_PUBLISHER_NAME', 'KILN_AZURE_ENDPOINT', 'KILN_AZURE_CODE_SIGNING_ACCOUNT', 'KILN_AZURE_CERTIFICATE_PROFILE', 'AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET']);
    return {
      ...base.win, forceCodeSigning: true,
      azureSignOptions: { publisherName, endpoint: process.env.KILN_AZURE_ENDPOINT, codeSigningAccountName: process.env.KILN_AZURE_CODE_SIGNING_ACCOUNT, certificateProfileName: process.env.KILN_AZURE_CERTIFICATE_PROFILE },
    };
  }
  if (process.env.KILN_WINDOWS_SIGNING === 'pfx') {
    // A code signing certificate file: electron-builder reads WIN_CSC_LINK and WIN_CSC_KEY_PASSWORD itself.
    required(['KILN_WINDOWS_PUBLISHER_NAME', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD']);
    return { ...base.win, forceCodeSigning: true, signtoolOptions: { publisherName, signingHashAlgorithms: ['sha256'], rfc3161TimeStampServer: process.env.KILN_WINDOWS_TIMESTAMP_URL || 'http://timestamp.digicert.com' } };
  }
  throw new Error('Set KILN_WINDOWS_SIGNING to "azure" or "pfx" for a signed Windows build.');
}

function mac() {
  if (process.platform !== 'darwin') return base.mac;
  // Developer ID Application certificate (CSC_LINK, CSC_KEY_PASSWORD) and notarization with an App Store Connect API key.
  required(['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']);
  const { identity: _adHoc, ...rest } = base.mac;
  return {
    ...rest, forceCodeSigning: true, hardenedRuntime: true, gatekeeperAssess: false, notarize: true,
    entitlements: 'assets/signing/entitlements.mac.plist', entitlementsInherit: 'assets/signing/entitlements.mac.plist',
  };
}

if (process.platform === 'linux') required(['KILN_RELEASE_SIGNING_KEY']);
if (process.env.KILN_PUBLIC_BUILD !== '1') throw new Error('Use KILN_PUBLIC_BUILD=1 when building and packaging a signed release.');

module.exports = {
  ...base,
  directories: { ...base.directories, output: 'release/signed' },
  files: [...base.files, { from: 'apps/desktop', to: 'dist/desktop', filter: ['signed-entry.mjs'] }],
  asarUnpack: [],
  extraMetadata: { main: 'dist/desktop/signed-entry.mjs', kilnRelease: { channel: 'signed' } },
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    onlyLoadAppFromAsar: true,
    // Electron checks app.asar's integrity on macOS and Windows only; Linux relies on the signed install manifest instead.
    ...(process.platform === 'linux' ? {} : { enableEmbeddedAsarIntegrityValidation: true }),
  },
  afterPack: './scripts/release-after-pack.cjs',
  win: windows(),
  mac: mac(),
};
