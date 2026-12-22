# Developing Kiln

Building, testing, packaging and releasing Kiln. For how the code is organised, see [ARCHITECTURE.md](ARCHITECTURE.md); for what has been verified, see [IMPLEMENTATION.md](IMPLEMENTATION.md). User-facing behaviour is described in the [user guide](GUIDE.md).

## Requirements

Windows, macOS or Linux, Node.js 24 LTS (22.16 or newer), npm, Git. GitHub features additionally require GitHub CLI; the app itself runs without it, with a local library. Official Codex/Claude clients are optional for manual handoffs; Kiln does not store their authentication or request a model API key.

## Monorepo

One npm workspace repository contains the product and its marketing site, with one root lockfile:

| Workspace | Location | Responsibility |
| --- | --- | --- |
| `@kiln/desktop` | `apps/desktop/` | Electron shell and React desktop UI |
| `@kiln/cli` | `apps/cli/` | Command-line interface |
| `@kiln/marketing` | `apps/marketing/` | Independently built marketing website |
| `@kiln/account` | `apps/account/` | Kiln Cloud account site: sign-in, approving and removing machines, recovery, access, deleting hosted data; and the separate guest page for share links (`apps/account/share/`) |
| `@kiln/core` | `packages/` | Shared domain, protocol, storage, agents, Git, deployment and configuration modules |

The Kiln Cloud backend's Convex functions are in `convex/` at the root.

Root scripts coordinate builds and retain the existing desktop packaging paths. Shared TypeScript source is bundled into the desktop and CLI; the marketing site has its own Vite configuration and output directory. Site changes do not require starting Electron.

## Commands

```sh
npm ci
npm run dev                 # Desktop + renderer
npm run dev:marketing       # Marketing site at http://127.0.0.1:5174
npm run build               # Desktop + CLI
npm run build:marketing     # Static website in dist/marketing
npm run build:all           # Product + website
npm run preview:marketing   # Serve the built website
npm run dev:account         # Kiln Cloud account site at http://127.0.0.1:5175
npm run build:account       # Static account site in dist/account
npm run check
npm test
npm run test:cloud          # Kiln Cloud only (tests/cloud-*.test.ts): backend, desktop services, sync, export, sharing, requests, access
npm run test:desktop
npm run yt-dlp              # the bundled yt-dlp for this platform, into vendor/ (package and dist:* fetch it themselves)
npm run package
npm run dist:win            # on Windows: release/Kiln-Setup-<version>.exe
npm run dist:mac            # on macOS: arm64 and x64 .dmg and .zip
npm run dist:linux          # on Linux: .AppImage, .deb and .tar.gz
```

Each installer builds on its own platform; `.github/workflows/release.yml` builds all three on GitHub's runners.

Each installer includes a standalone [yt-dlp](https://github.com/yt-dlp/yt-dlp), so video distillation needs no separate install. `package` and `dist:*` run `scripts/yt-dlp.mjs`, which downloads that platform's build (no Python needed) with yt-dlp's `LICENSE` and `THIRD_PARTY_LICENSES.txt`, and a `SOURCE.txt` linking to its source (the standalone build is GPLv3+), into `vendor/yt-dlp/<os>/`, and rejects any file whose SHA-256 differs from `scripts/yt-dlp.json`. electron-builder copies the folder to `resources/yt-dlp` (`extraResources`), the desktop app passes that path on as `KILN_BUNDLED_YT_DLP`, and a working yt-dlp of the user's own still comes first (`findYtDlp` in `packages/agent/youtube.ts`). The packaged smoke check runs the bundled copy. `npm run dev` and `npm start` use `vendor/yt-dlp` after `npm run yt-dlp`. To move to a newer yt-dlp, run `node scripts/yt-dlp.mjs --pin <version>`, distill a video with it, and commit the updated `scripts/yt-dlp.json`.

`npm run test:desktop` runs isolated Electron tests. The real-install test is skipped by default and must be explicitly enabled; it should only be run against an authorized machine (see [IMPLEMENTATION.md](IMPLEMENTATION.md#executed-checks)). Build outputs and local verification evidence are ignored by Git.

Local libraries (no GitHub) are covered by `tests/local-library.test.ts` (domain gating, the CLI, and that nothing is committed, fetched or published) and by `tests/desktop/setup.spec.ts` and `tests/desktop/local-library.spec.ts` in Electron. Those use `tests/desktop/offline.ts`: a stub `gh` that only records how it was called, no GitHub tokens, update checks off, and, for Kiln Cloud, loopback servers that must receive nothing while signed out.

The CLI runs with `npm run cli -- <command>`; after building, `npm link` makes `kiln` and `workbench` available. Its commands and options are in the [user guide](GUIDE.md#command-line-interface).

## Run a local build

On Windows, run `release/0.19.1/win-unpacked/Kiln.exe` or install the setup executable from `release/0.19.1`; keep the unpacked executable beside its supporting files. On macOS and Linux, `npm run dist:mac` and `npm run dist:linux` leave `release/mac-arm64/Kiln.app` (or `mac/` for Intel) and `release/linux-unpacked/kiln-workbench` next to the packages (on Linux, the AppImage, the .deb and a `tar.gz` of that same folder).

## Updates

Published builds update from GitHub releases through `electron-updater`, the same setup T3 Code uses. electron-builder's `publish` block in `package.json` puts `app-update.yml` into the packaged app and writes the feeds `latest.yml` (Windows), `latest-linux.yml` and `latest-mac.yml` next to the installers. A release must include them, or the in-app updater won't see it.

- `apps/desktop/github-updates.ts` decides whether this copy can install an update itself. Windows NSIS installs, AppImages (`APPIMAGE` is set) and `.deb` packages (`resources/package-type`) can. The `.deb` install asks for the administrator password through `pkexec`. macOS builds can't, because they are ad-hoc signed and macOS only lets apps signed with an Apple Developer ID replace themselves. The Linux tar.gz can't either, because it has no installer. Those copies open the release page instead.
- `packages/updates/github.ts` checks 15 seconds after launch and then every 30 minutes. A check is one small request, and nothing is downloaded until the user clicks **Download**. Installable copies check through electron-updater. The others send a `HEAD` request to `github.com/waLLxAck/kiln/releases/latest`, follow the redirect and read the tag from the final URL, which avoids the rate-limited API. The renderer only reads the last result, so focusing the window or opening Settings never touches the network.
- **Restart to update** runs `quitAndInstall` silently and Kiln starts again. `KILN_DISABLE_AUTO_UPDATE=1` turns checks off. Unpackaged runs never install.

### Local builds (developers)

A build made without `KILN_PUBLIC_BUILD=1` records the checkout it came from and watches that repository's `release` folder instead of GitHub. Settings → Updates can switch any build to GitHub releases, choose a different folder, or stop checking. The folder watcher runs the Windows installer, so it only works on Windows.

It looks for a newer `Kiln-Setup-<version>.exe` (or the older `Kiln Setup <version>.exe`) at the top level of the folder or one folder down. Checks run on startup and window focus. **Prepare update** copies the installer into Kiln's private update cache and verifies it while the app stays open. A progress indicator becomes **Restart to update** when ready. Preparation never launches the installer; closing Kiln normally does not install it, and the ready state survives reopening even if the original release folder disappears.

Only **Restart to update** verifies the cached installer again, starts it silently for the current user, and quits Kiln so Windows can replace the running files. The installer then relaunches Kiln. Save your work before restarting. If verification or starting the installer fails, Kiln stays open and offers a retry. Settings → Updates can choose a different source folder or stop checking.

Build a newer installer with `npm run dist:win` after increasing `version` in `package.json`. When building from a worktree, set `KILN_SOURCE_ROOT` to the main checkout. Published installers are built with `KILN_PUBLIC_BUILD=1`, which records no source folder, so they follow GitHub releases instead.

## Code switches

`KILN_PUBLIC_BUILD=1` omits local build paths and enforces [public Cloud origin checks](KILN_CLOUD_RELEASE_TRUST.md#public-build-configuration). The `multiMachine` switch in `apps/desktop/src/features.ts` controls the older Git-based desktop fleet view. It is off, so the desktop never starts `fleet.start`. The CLI still supports explicit `machines report`, `machines list` and `machines mark` through Git. Those reports and marks grant no Cloud access.

Without Cloud configuration, Machines shows this machine and offers **Connect to your own server**. Cloud machine tiles and opt-in reports work independently of the Git switch.

## Releases

The [signed release rehearsal](KILN_CLOUD_RELEASE_TRUST.md#rehearse-offline) uses disposable fixtures in Linux CI. The separate manual signed workflow requires platform signing identities and produces workflow artifacts only. Ordinary builds continue to refuse remote installs.

Pushing a version tag such as `v0.20.0` runs `.github/workflows/release.yml`. It builds Windows, Linux and macOS on their own runners, starts each native packaged app once, and publishes every installer together with the `latest*.yml` update feeds, one `SHA256SUMS.txt` and the notes from [`docs/releases/`](releases/). Both macOS architectures have their binaries and signatures inspected; only the runner's native architecture is launched, so publication does not depend on Rosetta. The packaged smoke check waits for the setup screen and reads the isolated library through the backend; showing the startup splash alone does not pass. Running the workflow by hand is a dry run: it builds everything and uploads the files as workflow artifacts without publishing.

To reproduce the regular release outside Actions, set all three public `KILN_CLOUD_*` URL variables from the [release workflow](../.github/workflows/release.yml) before building. Without them the app has no default server. The [release check](../scripts/verify-stable-release.mjs) verifies the packaged defaults, GitHub updater and feed files before staging the downloads.

Build each platform on its own machine and upload with `gh` as follows.

```sh
KILN_PUBLIC_BUILD=1 npm run dist:linux -- --publish never     # AppImage, .deb, tar.gz and latest-linux.yml in release/
KILN_PUBLIC_BUILD=1 npm run dist:win -- --publish never       # Kiln-Setup-<version>.exe, its .blockmap and latest.yml
KILN_PUBLIC_BUILD=1 npm run dist:mac -- --publish never       # dmg, zip and latest-mac.yml
gh release create v<version> --title "Kiln <version>" --notes-file docs/releases/<version>.md    # once, from any machine
gh release upload v<version> release/<installers> release/latest*.yml                        # from each build machine
```

Then download every file into one folder (`gh release download v<version>`), run `sha256sum -- * > SHA256SUMS.txt` there, and upload it with `gh release upload v<version> SHA256SUMS.txt`.

Keep the file names electron-builder gives them, because the feeds refer to them. On Arch, the `.deb` step needs `libcrypt.so.1` (`libxcrypt-compat`).

## Performance diagnostics

See [Measuring Kiln](PERFORMANCE.md) for the synthetic worker and Cloud benchmark, results and scan timings.

Performance logs live in the `logs` folder under Electron's user-data directory (Settings → Open performance logs; paths are in the [user guide](GUIDE.md#panels-and-performance-logs)). `performance.jsonl` records request start/end/error codes, background queue and execution timings, requests still pending after two seconds, renderer tasks over 100 ms, event-loop delays over 500 ms, unresponsive/recovered windows, renderer exits, and CPU/memory samples every 15 seconds. One previous 5 MB log is retained as `performance.jsonl.1`. Nothing is uploaded. Request arguments, skill bodies, and credentials are excluded.

After a freeze, inspect the timestamps and match `requestId` or backend `id` across records. `backend.slow` is recorded by the main process while the worker is still busy. `queueMs` distinguishes waiting from execution. The worker sends a heartbeat every second; `worker.stall` means it went silent (stuck in synchronous work) and names the call it began last (`background` when none was running, such as a publish commit), and `worker.recovered` gives the stall's length. `worker.ready` and `workbench.opened` time opening the library. Backend calls past their deadline (30 s for pure reads, two minutes for other calls; clones, pushes, pulls and imports have none) are rejected with `TIMEOUT` and logged as `backend.timeout`. A call that hadn't started by then is dropped by the worker and logged as `backend.skipped`; an answer to one that had started arrives afterwards and is logged as `backend.late`. The worker runs pure reads beside its ordered queue and yields between ordered calls, so reads and dropped calls are dealt with between changes. A crashed worker is logged as `backend.restarting` and restarted (three times within two minutes at most, then `backend.stopped`); calls it had begun fail with `BACKEND_RESTARTING` and the rest go to the new worker. `backend.coalesced` counts identical reads answered by one read. A renderer stall is recorded on recovery; Electron's unresponsive event can report a window that has not recovered. Main-loop stalls are recorded after recovery. A forced process kill or machine shutdown can prevent the final events from reaching disk. Logs diagnose symptoms; they do not guarantee a record of every OS-level hang.

Library, Git, import and search work run in a background worker with ordered mutations. Pure reads (snapshot, item reads, search, installations, settings; see `apps/desktop/backend-routes.ts`) and read-only GitHub/provider checks run beside that queue, so they never wait behind a mutation that is waiting on Git or the network. The renderer can ask `backend.status`, which the main process answers without the worker, for the pending count, the running call and whether the worker is restarting. The window opens while the worker opens the library. The shared [renderer API](../apps/desktop/src/api.ts) waits for `desktop.ready` before starting renderer read deadlines (20 s by default, with per-method overrides); readiness includes resolving the private library paths. Its readiness promise is shared and retained after success, but cleared after failure so another read can retry. Status probes bypass readiness. Job polling and provider detection start after the first snapshot. For the opening and retry UI, see [Open the app](GUIDE.md#open-the-app); regression coverage is in `tests/renderer-api.test.ts` and `tests/desktop/startup.spec.ts`. Unchanged snapshots skip skill reconciliation and index rebuilding; filesystem changes invalidate that cache.

Verification: `npm test`, `npm run build`, and `npx playwright test tests/desktop/performance.spec.ts tests/desktop/workbench.spec.ts`. The performance fixture creates and imports 217 temporary skills, checks main-loop responsiveness and saved panel widths, and deliberately blocks the renderer to verify diagnostics.

## Kiln Cloud

The stable 0.34.0 desktop release includes the public addresses for the optional [Kiln Cloud](GUIDE.md#kiln-cloud) development pilot. Access is by invitation for synthetic, non-sensitive testing only. Personal, expiring links work. Public signup, payments and email-restricted sharing are disabled. The pilot keeps remote requests paused.

Hosted [sign-in](GUIDE.md#link-two-machines) returns from the system browser to the running desktop on the same computer, which then [links by itself](KILN_CLOUD_PLAN.md#linked-machines-and-access). **Use a code instead** starts a separate request. Saved servers take precedence over the release default and keep using codes, as does Kiln 0.26.0.

[Guided sync](KILN_CLOUD_SYNC.md) needs the matching [Convex functions and schema](KILN_CLOUD_SETUP.md#2-convex). Test both **Later** for manual sync and **Confirm and sync** for guided setup. Unsigned builds and the hosted pilot require local confirmation for installs, updates and removals.

The public repository contains a [free self-managed deployment template](KILN_SELF_HOST.md) with the server, account and guest sites and desktop integration. Operators supply Clerk, Convex and hosting. Managed deployment and payment processing are private. Local libraries, GitHub and `kiln sync` remain independent. See the [support notes](KILN_CLOUD_SUPPORT.md) and [design history](KILN_CLOUD_PLAN.md).

To set a default server in your own build, supply `KILN_CLOUD_CONVEX_URL` and `KILN_CLOUD_ACCOUNT_URL` for the desktop. Custom API origins also need `KILN_CLOUD_HTTP_URL`. Omit all three for a build without a default server. [Setup](KILN_CLOUD_SETUP.md) covers the account and guest build variables, access lists and preview checks. Use `KILN_SELF_HOST_USERS` on the server. Reserve unrestricted development access for isolated fixtures with synthetic data.

**Local checks** use synthetic accounts. Run `npm run test:cloud`, including the [inventory consent](KILN_CLOUD_INVENTORY.md), [export and restore](KILN_CLOUD_EXPORT.md) and [request](KILN_CLOUD_REQUESTS.md) suites. `npm run test:desktop` includes the Machines renderer with test backends. The opt-in [integration runs](KILN_CLOUD_LOCAL_TEST.md) use a local Convex backend and a stand-in issuer. For the account page alone, run `node --import tsx --test tests/cloud-account.test.ts tests/cloud-account-disclosure.test.ts tests/cloud-access-ui.test.ts` and `npm run build:account` with the account variables unset.

**Remote requests** are integrated into Machines and default to off. A self-managed pair can test a confirmed refresh of the receiver's existing report. Tests simulate eligible release checks for install requests. There are no real signing identities in [the pins](../packages/updates/release-pins.ts), so ordinary builds refuse both sending and accepting remote installs. [Release trust](KILN_CLOUD_RELEASE_TRUST.md) and the [worker checks](KILN_CLOUD_OPERATIONS.md) are independent requirements. Test **Sync here** directly on the receiving machine.

## Marketing site

The marketing homepage is a founder’s printout reviewed in red pen: skill folders tidy themselves into a Kiln skills panel, then a captured video prompt is tested, fixed, rerun and approved onto the same panel. It uses real HTML text and controls, with keyboard and tap fallbacks for every drag and calm end states for reduced motion. `node scripts/verify-marketing.mjs` checks it and the support page in Chromium. See [the marketing site](../apps/marketing/README.md).

The site is published at [wallxack.github.io/kiln](https://wallxack.github.io/kiln/) by the [Pages workflow](../.github/workflows/pages.yml) on every push to `main` and whenever a release is published. The download links always point at the newest published release: the build reads its assets from the GitHub API, so nothing changes by hand when a version ships. It installs only the marketing workspace and builds with `BASE_PATH=/kiln/`; set the same variable locally to check a build served under that path.

## Screenshots

The README and website screenshots are made by a workflow from a fictional demo library; see [docs/screenshots](screenshots/README.md).
