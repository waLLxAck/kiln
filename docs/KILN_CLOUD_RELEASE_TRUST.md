# Kiln Cloud release trust

The free app, manual sync and ordinary tag releases keep their existing update paths. **Unsigned and development builds
always refuse remote installs**, even after an operator configures the public keys. The repository ships with empty
[release pins](../packages/updates/release-pins.ts). Signing is opt-in and the signed workflow has read-only repository access.
It creates workflow artifacts and never publishes a release.

[Guided sync](KILN_CLOUD_SYNC.md#publication-and-delivery) can save assignments for an offline machine.
The [desktop policy](../apps/desktop/guided-policy.ts) still requires confirmation on the destination for
installs, updates and removals in the hosted pilot and on unsigned builds, regardless of automation preferences.
Approving and sharing a version with the machine you're on, or approving Kiln Cloud's current version there from the review sync opens or in **Library**, is that confirmation for installing exactly that version into the folders the skill syncs to there. The manual **Review…** in **Skills in Kiln Cloud** still offers **Install…** itself. A folder added later still needs it. The approval stands in only for that confirmation: paused uploads or closed account access still stop the install. So does a pause of remote requests, except in the hosted pilot, which always pauses remote requests and takes the approval as this machine's own confirmation.

The main process supplies [`remoteWriteTrust`](../apps/desktop/release-trust.ts) to the remote request controller.
Only a successful result permits the controller to consider opening the worker's write gate. The release check grants no
account, device or install permissions. Keep production requests disabled pending independent review and platform testing.
The renderer receives a reason on refusal. Concurrent callers share one check, failures can be retried after five minutes,
and a successful result lasts for this process.

## Rehearse offline

With dependencies installed, run these commands at the repository root. The second command requires Linux with the
Electron distribution installed by the desktop workspace's normal `npm ci`.

```sh
node_modules/.bin/tsx --test --test-timeout=300000 tests/release-trust.test.ts tests/recovery-file.test.ts tests/cloud-build-config.test.ts tests/github-updates.test.ts tests/updates.test.ts
node_modules/.bin/tsx --test --test-timeout=300000 tests/integration/release-build.test.ts
```

The [Linux rehearsal](../tests/integration/release-build.test.ts) runs the release suite twice in a temporary project, once
with empty pins and once with a public test identity. It uses the installed Electron distribution, disables dependency
rebuilding and publishing, packages the ordinary and signed variants, and checks the archive, fuses and Linux manifest.
Both packages run the [CLI and chat check](../tests/integration/packaged-cli.ts) with no Node on the child process's PATH.
The signed entry exits before Electron becomes ready, so this test needs a working Chromium sandbox but no display.
The rehearsal also verifies fixture feeds for all platforms, including both macOS architectures, and rejects tampering and
an incomplete feed. No fixture identity belongs in a release. The fixture project and its outputs are removed at the end.

[Build tests](../tests/cloud-build-config.test.ts) exercise the actual desktop bundler and account Vite build with synthetic
public origins, missing configuration and invalid inputs. They check the generated metadata, private-value markers, guest
entry and exact guest CSP. They exclude local environment files and leave the checkout's generated files alone.

## Public build configuration

Set `KILN_PUBLIC_BUILD=1` before building any public artifact. It omits checkout and release folder paths from desktop
metadata and enforces the same host rules on runtime overrides. Set both `KILN_CLOUD_CONVEX_URL` and
`KILN_CLOUD_ACCOUNT_URL` to include a deployment, or omit all Cloud URL settings for a build without a default server. The regular 0.34.1 desktop release includes the public addresses of the invitation-only development pilot.
This grants no account access or remote install permission. Public URLs must be canonical HTTPS origins with DNS labels. Omit trailing dots, paths, credentials, trailing
slashes, query strings, fragments and explicit default ports. Localhost and its subdomains, IP literals and single-label
hosts are refused. The desktop and guest page infer the HTTP actions origin for standard `.convex.cloud` API hosts.
Custom API hosts require `KILN_CLOUD_HTTP_URL` on the desktop and `VITE_CONVEX_HTTP_URL` on the site.
A [saved server](KILN_CLOUD_SETUP.md#4-desktop) takes priority over build and environment defaults after restart.
The temporary `127.0.0.1` listener for [hosted sign-in](KILN_CLOUD_SETUP.md#hosted-browser-return) runs on the user's computer. The public origin checks still apply to all configured servers.

Set `VITE_CONVEX_URL` for the guest site. A signed-in site also needs
`VITE_CLERK_PUBLISHABLE_KEY`. With no API or HTTP actions URL the guest CSP allows no connections. See the
[account site hosting requirements](KILN_CLOUD_SETUP.md#3-account-site), including the dedicated `/share/` route and
headers. Keep server credentials out of all client configuration.

## What "a signed release" means here

[packages/updates/release-integrity.ts](../packages/updates/release-integrity.ts) `evaluateRemoteWriteTrust` refuses at the
first failed check, in this order. Any error refuses too.

1. **Packaged.** `app.isPackaged`. Development copies refuse.
2. **Signed release build.** The packaged `package.json` inside `app.asar` says `kilnRelease.channel: "signed"`. Only
   [electron-builder.signed.cjs](../electron-builder.signed.cjs) writes that. It is a claim, and the remaining checks prove it.
3. **Pinned identity.** At least one release key is pinned, plus the platform's publisher: the Apple team ID on macOS, the
   Authenticode subject on Windows. The pins are compiled into the signed archive.
4. **Code from the archive.** `app.getAppPath()` is `…/app.asar`.
5. **Not driven from outside.** The process wasn't started with `--remote-debugging-port`, `--remote-debugging-pipe`,
   `--inspect*` or `--js-flags`. Fuses don't cover Chromium's remote debugging, so it is checked separately.
6. **Fuses.** Read from the Electron binary itself. `RunAsNode` must be explicitly off. An enabled, missing, removed or
   unknown value fails both the trust check and release verification. `EnableNodeOptionsEnvironmentVariable` and
   `EnableNodeCliInspectArguments` are off and `OnlyLoadAppFromAsar` is on. On macOS and Windows,
   `EnableEmbeddedAsarIntegrityValidation` is also on, so Electron refuses an `app.asar` that doesn't match the hash
   electron-builder embedded in the signed program.
7. **The operating system's verdict** ([packages/updates/release-probes.ts](../packages/updates/release-probes.ts)):
   - **macOS.** `/usr/bin/codesign --verify --deep --strict` must pass against the Developer ID requirement for the pinned
     team: `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "<TEAM>"`.
     `codesign --display` must show the same `TeamIdentifier` and the hardened-runtime flag. `/usr/sbin/spctl --assess` must
     accept the app as `Notarized Developer ID`. The seal covers every file in the bundle, `app.asar` and `Info.plist` (with the
     archive's hash) included.
   - **Windows.** `Get-AuthenticodeSignature` on `Kiln.exe` (WinVerifyTrust) must return `Valid`, the signer's subject must equal
     the pinned subject exactly, and the issuer must contain the pinned issuer text, if one is pinned. Windows PowerShell runs by
     full path from `%SystemRoot%`; a `SystemRoot` that isn't a drive's `\Windows` is ignored. Its module path is limited to the
     system's own, and the file's path reaches it through the environment, never through the script.
   - **Linux** (no OS code signature exists):
     - The copy must be the **.deb** as the system installed it. AppImages and tar.gz copies refuse, because any program
       running as the person can change them; they're told to install the .deb.
     - `/opt/Kiln`, every folder above it, and everything in it must belong to root, with no group or other write access.
     - Every file, link and folder must match `resources/kiln-release-files.json`, which is signed by a pinned release key for
       this version. Only the three files electron-builder adds after packing may be extra: `app-update.yml`, `package-type`
       and `apparmor-profile`.

## Updates in a signed build

Builds that aren't signed releases update exactly as before. A signed build (`kilnRelease.channel: "signed"`) adds the checks
below. With no release key pinned, it installs no update at all and points to the releases page.

- **GitHub updates** ([packages/updates/github.ts](../packages/updates/github.ts) with `manifestUpdateVerifier`):
  1. When electron-updater offers a version, Kiln fetches `kiln-release-manifest.json` and its `.sig` for that exact version.
     It always fetches from `https://github.com/waLLxAck/kiln/releases/download/v<version>/`, whatever `app-update.yml` (which
     lies outside the signed archive) names, and the size is capped.
  2. The manifest's signature must be by a pinned key. Its version must equal the offered version, which must be newer than the
     running one, so there is no rollback even to a correctly signed older release.
  3. Every file in electron-updater's feed (and its legacy `path`) must appear in the manifest with the same SHA-512 and size.
     Otherwise the update isn't offered.
  4. Just before downloading, Kiln checks again, since electron-updater downloads what its latest check found.
  5. Once downloaded, the file must match a manifest entry byte for byte (SHA-256, SHA-512 and size), read through one handle
     without following links. Only then does the update show as ready.
  6. Right before `quitAndInstall`, the file is checked again. On Windows, Authenticode must also be `Valid` and from the pinned
     publisher.

  electron-updater runs with `autoDownload`, `autoInstallOnAppQuit`, `allowDowngrade` and `allowPrerelease` all off. Its own
  Windows signature hook uses the same pinned check. The provider is fixed to Kiln's GitHub repository. Separate NSIS web
  installer payloads are refused.
  - **macOS:** Squirrel.Mac also requires the new app to meet the running app's designated requirement, meaning the same
    Developer ID team.
  - **Windows:** a downloaded installer must be signed by the pinned publisher.
- **Windows installers from a folder** in a signed build require access to the signed GitHub manifest at preparation and
  restart. The copied bytes must match the exact newer `Kiln-Setup-<version>.exe` in that manifest and pass the same
  Authenticode checks. Renaming an older signed installer cannot make it a new version. Ordinary developer builds retain
  their local-only folder workflow.
- **The releases page** is outside the app. A person who downloads and runs an installer by hand gets the operating system's own
  checks: Gatekeeper, SmartScreen and Authenticode. On Linux, they can check the release manifest themselves (see "Procedures").

## Formats

- **Release manifest** (`kiln-release-manifest.json`): one line of JSON with these fields:
  - `format: "kiln-release-manifest"`, `version: 1`, `product: "ai.kiln.workbench"`
  - `release` (the version), `channel: "signed"`, `commit`, `createdAt`
  - `files`: `{ name, size, sha256 (hex), sha512 (base64, as in latest*.yml) }`, sorted by name.

  It lists every asset of the release, the feeds included.
- **Linux install manifest** (`resources/kiln-release-files.json`): `format: "kiln-install-manifest"`, the version, the
  architecture and `entries`. Each entry is a file (size and SHA-256), a link (its target) or a folder, for every entry under the
  app folder.
- **Detached signature** (`<file>.sig`): `{ format: "kiln-release-signature", version: 1, purpose, keyId, signature }`.
  - The signature is Ed25519 (strict RFC 8032 verification) over `kiln-release-signature/1\n<purpose>\n` followed by the file's
    exact bytes. A release signature can never pass as an install signature, or the other way round.
  - `keyId` is the first 16 hex characters of SHA-256 over `kiln-release-key/1\n` and the public key.

## Platform support

| | macOS | Windows | Linux |
| --- | --- | --- | --- |
| Remote writes possible | Developer ID, hardened runtime, notarized | Authenticode by the pinned publisher | The signed .deb only, installed by root |
| Archive integrity at launch | Electron (asar integrity fuse) | Electron (asar integrity fuse) | None from Electron; checked against the install manifest when trust is evaluated |
| Updates in place (signed build) | Yes (zip, Squirrel) | Yes (NSIS) | AppImage and .deb, checked against the release manifest |
| AppImage, tar.gz | — | — | Refuse remote writes |

## Setup

Use only a reviewed revision on a trusted runner. Provision credentials separately from the offline rehearsal. Restrict
workflow dispatch and access to the signing secrets before using them. The dry run performs real platform signing and
notarization and must be treated as a release operation.

1. **Release key.** On an offline machine, run `npx tsx scripts/release-manifest.ts keygen --out <new file>`.
   - It writes a new owner-only file and prints the public key and key ID. The private key is never printed.
   - Keep an offline backup. Store the file's contents as the repository secret `KILN_RELEASE_SIGNING_KEY`.
2. **Windows identity**, one of:
   - **Azure Trusted Signing:**
     - Create a Trusted Signing account and a public-trust certificate profile.
     - Create an Entra app registration with the *Trusted Signing Certificate Profile Signer* role. Its secrets are
       `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET`.
     - Variables: `KILN_WINDOWS_SIGNING=azure`, `KILN_WINDOWS_PUBLISHER_NAME` (the CN), `KILN_AZURE_ENDPOINT`,
       `KILN_AZURE_CODE_SIGNING_ACCOUNT`, `KILN_AZURE_CERTIFICATE_PROFILE`.
     - electron-builder signs through the `TrustedSigning` PowerShell module.
   - **A code-signing certificate (.pfx):**
     - Secrets: `WIN_CSC_LINK` (base64) and `WIN_CSC_KEY_PASSWORD`.
     - Variables: `KILN_WINDOWS_SIGNING=pfx`, `KILN_WINDOWS_PUBLISHER_NAME`, and optionally `KILN_WINDOWS_TIMESTAMP_URL`.
     - An EV certificate on a hardware token can't run on a hosted runner.
3. **macOS identity:**
   - A *Developer ID Application* certificate as a base64 .p12: secrets `CSC_LINK` and `CSC_KEY_PASSWORD`.
   - An App Store Connect API key for notarization: secrets `APPLE_API_KEY_P8` (the .p8 contents), `APPLE_API_KEY_ID` and
     `APPLE_API_ISSUER`. The workflow writes the key to an owner-only temporary file and deletes it afterwards.
4. **Pin the identities** in `packages/updates/release-pins.ts`, in a reviewed commit:
   - Put the base64 public key from step 1 inside the frozen array, as in `manifestKeys: Object.freeze(['<public key>'])`.
     Keep the outer object frozen too. The release tests validate each configured key, including during rotation.
   - `windowsPublisher`: the signer's exact subject, as `(Get-AuthenticodeSignature Kiln.exe).SignerCertificate.Subject` prints
     it from a separately verified sample signed by that certificate. The publisher variable used by the signing tool is the CN.
   - `windowsIssuer`, optional: for Trusted Signing, `Microsoft ID Verified CS`.
   - `macTeamId`: the ten-character team ID.

   Builds made before this commit stay untrusted.
5. **Dispatch [Signed release (dry run)](../.github/workflows/release-signed.yml)** on the reviewed revision.
   It runs type checks and tests before exposing signing secrets. Each runner checks its pins, then smoke-tests an ordinary
   build using Playwright. The Windows smoke test builds NSIS so the unpacked app gets its updater configuration.
   Each native package step receives only its signing material. Only the Linux and final manifest steps use the Ed25519 seed.

   [Packaged checks](../scripts/verify-release-build.ts) inspect the release channel inside the archive, public metadata,
   version and actual fuse values. They check the signed entry against the source and require it, the GUI and CLI to be
   inside the archive. Windows checks both the installed binary and installer against the exact publisher
   and optional issuer. macOS checks the app inside each DMG and updater ZIP, including its architecture, stapled ticket,
   Developer ID, hardened runtime and Gatekeeper verdict. Linux verifies the signed install manifest in the unpacked app,
   extracted Debian package and tarball. After verification the native runner exercises the packaged CLI and a simulated
   chat turn. The [launch check](../scripts/launch-check.mjs) then requires worker readiness and a successful renderer
   snapshot on the native platform.

   Download the final `kiln-signed-release` artifact. It includes `SHA256SUMS.txt` over the payloads and feeds. The release
   manifest covers those files and the checksum list. The final job checks the detached signature, every digest and each
   updater feed against that manifest. The intermediate platform artifacts lack the combined manifest.

## Procedures

For a manual build, export `KILN_PUBLIC_BUILD=1` for both commands. `scripts/yt-dlp.mjs` fetches the yt-dlp the app includes. Before
the first signed macOS build, check that this yt-dlp still starts under the hardened runtime: it unpacks its own Python libraries,
which library validation can refuse. No signed build has included it yet. Build the app without signing credentials. Make
the appropriate credentials available to the packaging step only. On macOS supply `APPLE_API_KEY` as a private temporary
file containing the API key. Replace `--linux` with `--mac` or `--win` on the corresponding host.

```sh
export KILN_PUBLIC_BUILD=1
npm run build
node scripts/yt-dlp.mjs
npx tsx scripts/verify-release-build.ts --check-pins
npx electron-builder --config electron-builder.signed.cjs --linux --publish never
```

To verify the extracted final artifact against the source pins, pass its directory and the exact release version.
Use a folder containing only the files from the artifact. For the installed Linux package, also verify its file list.

```sh
npx tsx scripts/release-manifest.ts verify-release --require-feeds --dir <downloaded-assets> --release <version>
npx tsx scripts/release-manifest.ts verify-install --app-dir /opt/Kiln --release <version> --arch x64
```

- **Publishing a signed release** is not automated, on purpose. It needs a reviewed change to `release.yml`
  to publish the signed assets, `kiln-release-manifest.json` and `.sig` from the dry run's artifact. A release without
  the manifest stays installable by hand, but signed builds won't update to it.
- **Rotating the release key:**
  - Pin the new key next to the old one and ship a release signed with the old key.
  - Then sign with the new key, and remove the old pin in a later release.
  - Copies that skip the intermediate release can't update in place; they update from the releases page.
- **A compromised release key:**
  - Remove its pin and ship a release signed with a new key, published so people can install it by hand.
  - Old copies trust the compromised key until they update, so say so in the release notes.
  - Kiln has no revocation list. See "Limitations".
- **A Windows publisher change** (a renamed organization, a new certificate subject):
  - The current format supports a single exact subject. Change it in the release signed by the new identity.
  - Copies before that release verify the new installer against the old subject and refuse it, so they must update by hand.

## Packaged CLI and agent chat

A signed build uses its own runtime and accepts `--log-level=3 --kiln-cli --` as the first three arguments. For example, on Linux run
`/opt/Kiln/kiln-workbench --log-level=3 --kiln-cli -- items list`. The log level keeps Chromium diagnostics off the JSON error stream.
The separator keeps command options out of Chromium's switch parser.
The [signed entry](../apps/desktop/signed-entry.mjs) loads only the fixed CLI bundle inside `app.asar` for this invocation.
It waits for the command and output pipes and exits before desktop startup. It never loads the GUI module, takes the
single-instance lock, starts a backend worker, registers IPC or initializes Cloud or protected storage. An old `ELECTRON_RUN_AS_NODE=1`
invocation fails. The [chat wrapper](../packages/agent/cli.ts) is rewritten at each turn and passes the current library
and a private index under that chat's folder. It adds no agent permissions.

This shares the signed executable's OS identity. The CLI remains a local tool with the caller's file access. The
[command router](../apps/cli/main.ts) refuses Cloud actions and limits generic JSON dispatch in the signed entry to
explicit CLI operations. Keep this list current when adding commands. Review any work that would load a caller-supplied
module, add a script runner or expose protected storage here. The ordinary unsigned package still runs its unpacked
script in Electron's Node mode. The development CLI and npm commands use their existing entry points.

To repeat the native check on an already verified package, use a disposable account on each platform. Pass the actual
executable (`Contents/MacOS/Kiln` inside the Mac app, `Kiln.exe` on Windows or `kiln-workbench` on Linux).

```sh
npx tsx tests/integration/packaged-cli.ts "<executable>" signed
```

The check creates and searches an item, runs a generated chat wrapper with a stub provider, edits the item, checks a
large JSON read and a stale-revision error, and refuses script selection, Node preloading, Cloud and agent operations.
Use `unsigned` for the ordinary package's compatibility check. Neither test needs an agent account.

## Compatibility

- **The backend worker** (`worker_threads`) loads from `app.asar`, which `OnlyLoadAppFromAsar` allows.
- **`GrantFileProtocolExtraPrivileges` stays at Electron's default.** The packaged renderer loads from `kiln://app`.
- **Playwright** needs `--inspect`, which the signed fuses turn off. Desktop tests and the packaged smoke test therefore run on
  unsigned builds, and signed builds get `launch-check.mjs`.
- **Asar integrity on Linux** uses the signed install manifest. The main process uses Electron's `original-fs`
  to hash the physical archive the packaging hook signed.

## Limitations and objections

- **A self-check can't catch a copy whose checker was replaced.** On macOS and Windows the OS signature and asar integrity
  cover the checker. On Linux only root ownership protects it: anyone with root, or a malicious package, can change both the
  app and its check. The check proves the copy is the published one, as installed by the system. It doesn't defend against the
  machine's owner.
- **The trust decision is cached for the process's lifetime.** A file changed after a successful check, on a machine where that
  was possible, isn't noticed until Kiln restarts. On Linux that requires root.
- **No revocation or freeze protection.** An attacker controlling the network can withhold updates, so a machine stays on an
  older signed version. Kiln refuses older versions, but can't tell that a newer one exists. The update feed and manifests are
  on GitHub; Kiln has no transparency log or expiry for manifests.
- **Time of check and time of use.** The downloaded update is re-hashed right before electron-updater hands it over, not by the
  installer itself.
  - On macOS, Squirrel.Mac reads the zip through electron-updater's local proxy at install time and checks the new app's
    signature against the running app's requirement.
  - On Windows, NSIS runs the file by path after the check, so a program running as the person could swap it in that moment. It
    could equally replace Kiln itself.
- **Linux AppImages and tar.gz copies never accept remote writes.** This is by design, not a missing feature.
- **The Windows publisher pin is a single exact subject.** Azure Trusted Signing certificates rotate daily, but the subject
  stays the validated identity. A subject change requires a manual upgrade with the current pin format.
- **Remote writes remain off.** This gate doesn't open them, and the remote-write protocol still needs its own independent
  review.

## Launch evidence still required

The offline tests use synthetic keys, isolated files and stub operating-system verdicts. The Linux rehearsal packages an
unpacked application. It does not launch a native desktop or test an installed system package. Before enabling production
remote writes, complete all of the following.

- Run the signed workflow with approved real identities. Confirm the Windows ACL and Authenticode behavior, notarization,
  Gatekeeper and actual launches on supported Windows, macOS and Linux installations.
- Exercise a real version-to-version update, including Squirrel.Mac on both architectures, NSIS, AppImage and Debian.
  Check rollback and tamper refusals and verify the Linux gate on a root-owned installed Debian package.
- Repeat the packaged CLI check on installed copies, including both Mac architectures, Windows from PowerShell and
  Linux with the desktop already running. Confirm the chat edit is visible, stdout and stderr are separate, the CLI
  never opens a window or prompts for keyring access, and the old Node-mode invocation cannot execute a script.
- Review the remote request and key protocols independently and complete recovery and revocation drills. A verified
  build alone does not establish user consent or authorize an installation.

## Files

- [packages/updates/release-integrity.ts](../packages/updates/release-integrity.ts): formats, signatures, update checks,
  install manifests, fuses and the trust decision. No Electron.
- [packages/updates/release-probes.ts](../packages/updates/release-probes.ts): the macOS, Windows and Linux checks and the
  debugging switches.
- [packages/updates/release-pins.ts](../packages/updates/release-pins.ts): the pinned identities, empty for now.
- [apps/desktop/release-trust.ts](../apps/desktop/release-trust.ts): `remoteWriteTrust`, the update verifiers and the real probes.
- [packages/updates/github.ts](../packages/updates/github.ts) and [packages/updates/service.ts](../packages/updates/service.ts):
  the update paths, with an optional verifier.
- [apps/desktop/github-updates.ts](../apps/desktop/github-updates.ts): electron-updater settings, and in-place updates for a
  signed macOS build.
- [electron-builder.signed.cjs](../electron-builder.signed.cjs), [scripts/release-after-pack.cjs](../scripts/release-after-pack.cjs)
  and [assets/signing/entitlements.mac.plist](../assets/signing/entitlements.mac.plist): the signed build.
- [scripts/release-manifest.ts](../scripts/release-manifest.ts) and [scripts/launch-check.mjs](../scripts/launch-check.mjs):
  signing, verification and the launch check.
- [.github/workflows/release-signed.yml](../.github/workflows/release-signed.yml): the opt-in dry run.
