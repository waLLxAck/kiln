# Kiln Cloud: the local integration test

`tests/integration/cloud-local.test.ts` runs Kiln Cloud phase 1 ([KILN_CLOUD_PLAN.md](KILN_CLOUD_PLAN.md)) end to end on this computer: two independent desktops, a real Convex backend running the real `convex/` functions, and a stand-in for Clerk. It needs no Convex or Clerk account, uses no existing credentials and makes no request off this computer. It is opt-in and not part of `npm test` or `npm run test:cloud`.

```sh
KILN_CLOUD_LOCAL=1 node tests/integration/run-cloud-local.mjs
```

A run takes about 20 seconds; about 5 of them wait for Convex to renew a device session.

Both this test and the [Linux desktop integration](#linux-desktop-integration) below use manual codes. To check the [hosted browser return](KILN_CLOUD_SETUP.md#hosted-browser-return) with simulated accounts and network responses, run `node --import tsx --test tests/integration/account-handoff.test.ts` with Playwright Chromium installed.

## Prerequisites

- `npm install` done (the repository's own `convex`, `tsx` and `typescript`).
- A Convex local backend binary in `~/.cache/convex/binaries/precompiled-*/convex-local-backend`. Any earlier `npx convex dev --local` downloads one; the newest is used. Or point `KILN_CONVEX_LOCAL_BACKEND` at a binary. Without one the test is skipped with a message. Checked with `precompiled-2026-11-30-e48d3c8`.
- Linux or macOS. On Linux with unprivileged user namespaces (the default on most distributions), the runner adds a private network namespace (below).

## What it covers

| Step | What is checked |
| --- | --- |
| Code generation | The checked-in `convex/_generated` is byte-identical to what the Convex CLI generates for `convex/` |
| Start | A configured but signed-out desktop makes no Cloud call and doesn't even read the keyring |
| Signed human approval | The link names the desktop's own keys and doesn't contain the code; nothing about the request is stored before a person approves it, nor after a wrong code; the account site sees the fingerprint the desktop shows; a wrong code is counted; a stale `fva`, an impersonation (`act`) and a replayed token are refused; a fresh token approves; the desktop redeems, gets an ES256 device session from the deployment's own issuer with exactly one challenge and one (forced) session request, and establishes the library key |
| Enroll | A second desktop joins as a member with one session and waits; the account site lists both with the fingerprints each desktop shows; both requests are spent |
| Approval | In an account that requires approval, the first compares the second's short code once and the second confirms nothing; each starts by giving the other **Can view**; each decrypts the other's name, platform and version; nothing encrypted is sent before |
| One encrypted inventory per machine | Each shares after a preview (passing the preview's consent `token` when `cloud.preview` returns one); the server holds exactly one complete inventory per machine, under the current key, and no machine or skill name, title, email, library ID, path or file content in any table |
| Same displayed drift and remote-only item | Both machines show the same rows, states and drift (an edit outside Kiln shows as `edited`; a skill only the other machine has shows as `missing` here, account-only in this library); apart from `inLibrary`, the two comparisons are deep-equal |
| Start again | A restarted desktop picks up its stored keys and reconnects with exactly one new device session and challenge, no new enrollment, the same comparison |
| Session renewal | With Convex set to renew 4 seconds after each session opens, the desktop's own Convex client asks for a fresh session on the same connection, 3 to 9 seconds after the first (not late, as Convex's cached-session path would be); it names the same device and generation and lasts at least as long; presence keeps arriving over it; the desktop is never reported signed out and no session request fails |
| Revoke an online peer | Removing the connected laptop on the account site signs it out through its live subscription; its keys and settings are deleted; its last unexpired session and new challenges are refused |
| Key rotation | The remaining desktop wraps a new library key for itself only, re-shares under it and keeps the new generation; the removed machine's envelopes and inventory are gone |
| Edits untouched | Every file in both libraries and both home folders, including the edit made outside Kiln, is byte-identical to before; the desktops called nothing but Cloud functions, and recovery state (`recovery:status`, `recovery:history`) was only read |

The desktops use the real `CloudService` over the real transport (`packages/cloud/transport.ts`: `ConvexHttpClient` for enrollment and challenges, `ConvexClient`'s WebSocket for device sessions and live queries, created with the options Kiln uses), wrapped only to record call names, the device sessions handed out, each session request (forced or not) and each authentication change Convex reports. Their libraries are real Kiln libraries (two clones with one identity, one with an extra skill), with skills really installed into each desktop's own home folder, and the inventory comes from `DeploymentService.cloudInventory()`. The keyring is a stand-in: AES-256-GCM under a key that exists only in the test process.

The "account site" is a `ConvexHttpClient` signed in with RS256 session tokens shaped like Clerk's Convex integration (`aud: convex`, `sid`, `fva`, `email`), signed by a stand-in issuer on a loopback port that serves `/.well-known/openid-configuration` and `/.well-known/jwks.json`. Convex verifies those tokens itself, and the approve and revoke actions fetch the same JWKS (`convex/lib/clerk.ts`).

## Safeguards

- **Isolation.** One fresh temporary folder (mode 0700, under `KILN_TEST_TMP` or the system temp folder) holds the backend's database and storage, the Convex CLI's `HOME` and XDG folders, a disposable copy of `convex/`, `packages/protocol/` and the two `packages/domain` modules the protocol imports (portable path rules) that is pushed and code-generated, and both desktops' libraries, homes and private data. The repository is never written to; the test checks that `convex/_generated` is unchanged afterwards.
- **No one's credentials.** The backend and the Convex CLI get an environment built from `PATH` plus the throwaway deployment's URL and admin key only: no `CONVEX_DEPLOYMENT`, deploy key, access token, `.env.local` or real `HOME`, so a logged-in Convex account is invisible. The instance secret, admin key, Clerk key and device-session key are generated for the run and kept in memory; `KILN_DEVICE_JWT_KEY` is set by the repository's own `scripts/cloud-device-key.mjs`, which passes it to the CLI on standard input.
- **Loopback only.** Every URL is checked to be loopback. The backend binds `127.0.0.1` with its beacon off and its control plane pointed at a closed loopback port. The CLI's version check and provisioning host point at a closed loopback port too, and `CI=1` keeps its error reporting off. `tests/integration/loopback-guard.mjs` refuses any TCP connection off this computer, in the test process and (through `node --import`) in every CLI process, and the run fails if anything was refused.
- **Network namespace.** On Linux, `run-cloud-local.mjs` runs everything inside `unshare --net --map-root-user`, whose only interface is loopback, so not even the backend binary could reach the network. Pass `--no-netns` to skip it; where it isn't available the runner says so and relies on the guard.
- **Cleanup.** The backend is stopped and the folder deleted when the test ends, on a crash and on Ctrl-C. `KILN_CLOUD_LOCAL_KEEP=1` keeps the folder for debugging and prints its path; it holds that run's throwaway admin key, so delete it afterwards.

The instance secret is passed to the backend on its command line (its only interface for it), visible to other local users of this computer for the run's duration. It protects only the throwaway backend bound to loopback.

## Options

| Variable | Effect |
| --- | --- |
| `KILN_CLOUD_LOCAL=1` | Required: without it the test reports itself skipped |
| `KILN_CONVEX_LOCAL_BACKEND` | The backend binary to use instead of the newest cached one |
| `KILN_TEST_TMP` | Where the temporary folder is made |
| `KILN_CLOUD_LOCAL_TYPECHECK` | `enable` (default), `try` or `disable`: the Convex CLI's type check during the push |
| `KILN_CLOUD_LOCAL_KEEP=1` | Keep the temporary folder |
| `KILN_CLOUD_LOCAL_RUST_LOG` | The backend's log level (`warn` by default); its recent output is in failure messages |

Arguments after `--` go to `node --test`, for example `-- --test-name-pattern="revoke"` (later steps depend on earlier ones, so a pattern mostly helps to read one step's output).

## Reading a failure

The steps form one story. When one fails, the later ones are reported as skipped with the name of the failed step, so the first failure is the one to read. Each desktop's Cloud log events are kept (`desk.events`, `laptop.events`) and some assertions include them.

## Linux desktop integration

Run from the repository root as an ordinary Linux user. This test is separate from `npm test`, `npm run test:cloud` and Playwright's desktop suite.

```sh
KILN_CLOUD_LOCAL=1 bash tests/integration/run-electron-local.sh
```

Install the repository dependencies, including Electron and its Linux runtime libraries, and have the cached Convex backend described above. The runner uses Bash, GNU coreutils, util-linux (`unshare`, `mount`, `setpriv`, `mcookie`), iproute2, Xvfb, xauth, D-Bus, GNOME Keyring and libsecret. For executables outside the usual locations, set `KILN_XVFB` and `KILN_CONVEX_LOCAL_BACKEND` to their paths. Missing prerequisites, disabled unprivileged user namespaces or an unavailable keyring fail the run. There is no network or password-store fallback.

The runner starts with an empty environment plus its own settings and the executable search path. It uses private user, mount, PID and network namespaces, brings up only loopback and mounts the checkout read-only. A temporary directory under `/tmp` holds the build, homes, libraries, authenticated Xvfb display credentials, D-Bus session socket, unlocked throwaway keyring and local deployment. The two journeys use different stand-in accounts and fresh pairs of profiles. All four profiles use that temporary Secret Service. The runner removes the directory on exit, including test failure. It ignores the keep and network override options from the service tests.

The test builds the normal desktop main, preload, worker and renderer in a disposable copy. Playwright launches the installed Electron executable directly with `--password-store=gnome-libsecret` and checks the selected backend and encryption availability on every launch. Each profile starts with a local library and one personal Codex target. The test uses Library, Machines, Settings and the same `window.kiln.call` bridge the renderer uses for skill operations.

Both journeys enroll machines through Machines. Playwright captures the external browser handoff and submits the displayed code to local Convex using the stand-in Clerk issuer. The second machine links by itself: the test checks that both list each other as linked, that the new one starts with **Can view** and that neither showed a native question. Billing uses the deployment's free development mode.

### Manual sync

1. Choose **Later** on both machines to keep using manual sync and inventory sharing.
2. Close the receiver, approve and publish a skill, then close the sender. Reopen the receiver, join the account library, review and approve the revision locally, and install it with explicit consent. Compare the installed file byte for byte with the original.
3. Share the inventory and restart the receiver. Check that it keeps its keys, verify the receipt, undo the installation and wait for the inventory to update without a manual refresh. Restart the sender and verify that both profiles remember **Later** after publishing or joining the library for the first time.
4. Enable theme sync and observe a live change. Pause only the disposable backend, restart the receiver, edit the theme and choose **Stop syncing here** while offline. Resume the backend and check that the local and account values stay separate through a new change and a restart. Sign out and check that neither desktop called GitHub CLI.

### Guided sync

1. Restart a connected profile with the setup offer unanswered. Check that it appears again. Choose **Later**, approve and install a **Local only** skill, then restart and reopen **Set up Cloud sync** in Machines. Select a different approved skill for Core. Check that the preview writes no skill files, confirm the installation in Shared Agents and choose **Sync all machines**.
2. Join the Cloud library on the second machine. Select Claude Code and turn off automatic removals. Confirm the exact revision and compare the installed bytes, approval and receipt. Check each peer’s decrypted inventory for the managed skill only, then restart the receiver and verify its choices.
3. Approve an edit with **Update Core**. The sender installs it in its own folder at once. Wait for the receiver to flag that revision for local review. Check that the file, library, approvals and receipts stay unchanged until confirmation, then verify the update and rejection of a reused preview token.
4. Check the delivery status on the sender before and after the update. Edit the receiver’s installed file and wait for the sender to flag it. Confirm **Remove from Core** and verify that Kiln removes the sender’s unchanged copy, preserves the receiver’s edit for review and leaves the private skill untouched.

This exercises an unpackaged Linux build. It does not drive a hosted sign-in page, click OS dialog widgets, or test a signed installer.
