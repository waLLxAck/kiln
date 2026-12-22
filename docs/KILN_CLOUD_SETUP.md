# Kiln Cloud setup

**Testing the hosted pilot?** Use the regular [0.32.2 download](../README.md#download) and [connect from the welcome screen or sidebar](GUIDE.md#link-two-machines). Keep Kiln running while you sign in in the browser. The hosted addresses are built in. The pilot runs in development for invited testers using only synthetic, non-sensitive data. Personal, expiring links work. Public signup, payments and email-restricted sharing are disabled. Remote requests are paused.

Once linked, [review guided setup](GUIDE.md#set-up-cloud-sync) or choose **Later** for [manual sync](GUIDE.md#publish-approve-and-sync-here). The hosted pilot requires local confirmation for installs, updates and removals. Local libraries, the CLI and GitHub workflows need no Cloud account.

Start with the [self-managed deployment template](KILN_SELF_HOST.md) or try the [local integration fixture](KILN_CLOUD_LOCAL_TEST.md) without provider accounts. You can run the public server and sites without a Kiln subscription. You supply Clerk, Convex and hosting and cover any provider costs. Managed deployment tools and payment processing are private. The [guide](GUIDE.md#kiln-cloud) and [support notes](KILN_CLOUD_SUPPORT.md) describe what users see. The [original plan](KILN_CLOUD_PLAN.md) is design history.

Machines integrates [inventory consent](KILN_CLOUD_INVENTORY.md), [guided and manual skill sync](KILN_CLOUD_SYNC.md), [recovery](KILN_CLOUD_RECOVERY.md), [export](KILN_CLOUD_EXPORT.md) and [one-way requests](KILN_CLOUD_REQUESTS.md). Settings includes [optional preference sync](KILN_CLOUD_PREFERENCES.md). [Guest links](KILN_CLOUD_SHARING.md) have separate access checks. A self-managed service can allow confirmed report refreshes. Remote installs remain blocked because no real release signing identities are pinned.

| Piece | Location | Role |
| --- | --- | --- |
| Backend | `convex/` | Accounts, enrollment, devices, linking, encrypted profiles and inventories, device sessions, releases, encrypted skill assignments, preferences, share links, remote-request relay, access policy, deletion |
| Account site | `apps/account/` (`@kiln/account`) | Clerk sign-in, browser return to Kiln or manual code approval, machine removal, recovery permissions, access, deleting hosted data |
| Guest share page | `apps/account/share/` (built into `dist/account/share/`) | Opens share links without an account; no Clerk and nothing third-party |
| Desktop | `packages/cloud/`, `apps/desktop/main.ts` | Keys in the main process, enrollment, linking, access between machines, sharing, comparison, sync, export, preferences, share links, remote requests |

The person signs in only on the account site. A desktop never sees a Clerk session: it has its own Ed25519 signing key and X25519 encryption key, kept with Electron `safeStorage`, and gets short device sessions from the deployment by signing a single-use challenge (see "Device sessions" below).

## 1. Clerk

1. Create a Clerk application. A development instance is enough for testing.
2. In the Clerk dashboard, turn on the **Convex** integration. Note the **Frontend API URL** (the issuer, for example `https://verb-noun-12.clerk.accounts.dev`) and the **publishable key** (`pk_test_…` or `pk_live_…`).

Use the integration, not a custom JWT template. Its session tokens carry audience `convex` and Clerk's `fva` claim (minutes since the person last verified each factor).

Issuing a return ticket, approving a machine by code and removing a machine require recent verification. Clerk's `strict` reverification requires a second factor in the last 10 minutes, or the first factor for someone without a second factor. Convex leaves `fva` out of `ctx.auth.getUserIdentity()`, so these actions check it themselves (`convex/lib/clerk.ts`).

- The account site fetches a new Clerk session token and sends it as the action's `sessionToken` argument, and authenticates the same call with it.
- The action verifies the RS256 signature against `<issuer>/.well-known/jwks.json`. It checks the issuer, audience `convex`, expiry and `nbf`, that the token was issued in the last two minutes, and that the session is active and nobody is impersonating (`act`).
- The token's `sub` and `sid` must match the Convex identity of the caller, and `fva` must be recent.
- An internal mutation then rechecks the identity and records a SHA-256 digest of the token's signature bytes, so one token confirms one action. Only the canonical base64url text of the signature is accepted: other spellings of the last character decode to the same bytes and would otherwise pass as a new token. The token itself is never stored or logged.
- A token can pass until five seconds after its `exp` or two minutes after its `iat`, whichever comes first. The server retains the spent confirmation until both the token and any attached return ticket have expired.

When reverification is needed, the site shows Clerk's prompt (`useReverification`) and retries with a new token. It keeps the request and any manually entered code. A token without `fva` (a custom template, or the integration turned off) gets a "not configured" error instead of an endless prompt.

Set `KILN_ACCOUNT_ORIGINS` on the deployment to the account site's origin, for example `https://account.example.com`. A comma-separated list restricts confirmations to session tokens Clerk minted for those origins (`azp`).

Add the account site's domain to the Clerk application.

## 2. Convex

**Guided sync requires a matching deployment.** For the regular download, use the backend from `v0.27.0`, including [`convex/distribution`](../convex/distribution.ts), the [distribution table](../convex/lib/distributionTables.ts) and [schema](../convex/schema.ts). Run the [guided sync checks](#guided-sync-checks) on an isolated deployment first. A successful sign-in alone doesn’t exercise the distribution functions.

Convex refuses to push functions while `CLERK_JWT_ISSUER_DOMAIN` is unset, because the auth config (`convex/auth.config.ts`) reads it. On a new deployment, the first `npx convex dev` therefore creates the deployment and then stops with `Environment variable CLERK_JWT_ISSUER_DOMAIN is used in auth config file but its value was not set`. That is expected. Set the variables, then push again. From the repository root:

```sh
npx convex dev --once                # creates or links the deployment; on a new one it stops at the message above
npx convex env set CLERK_JWT_ISSUER_DOMAIN https://verb-noun-12.clerk.accounts.dev
npm run cloud:device-key             # makes KILN_DEVICE_JWT_KEY and sets it through standard input
npx convex dev --once                # pushes convex/ and regenerates convex/_generated
```

To create the deployment without the failed first push, create it explicitly first: `npx convex project create kiln-cloud`, then `npx convex deployment create dev/<name> --type dev --select`. Then set the variables and run `npx convex dev --once`.

- `CLERK_JWT_ISSUER_DOMAIN` is the Frontend API URL from step 1: HTTPS, no path. A trailing slash is ignored. Changing it takes effect on the next push, because Convex evaluates the auth config when functions are pushed.
- `KILN_DEVICE_JWT_KEY` is the P-256 private key (JWK) the deployment signs device sessions with. `scripts/cloud-device-key.mjs` generates it in memory and pipes it to `convex env set` on standard input. It is never written to a file, put on a command line or printed. The script refuses to replace a key that is already set unless you pass `--rotate`. Replacing a key ends every open device session once; desktops get a new session by themselves. The same key is also the root of the keys that sign enrollment requests (see "Enrollment: abuse limits and caveats"), so replacing it also ends requests nobody has approved yet; those desktops say the request expired and the person starts again. Use `-- --prod` or `-- --deployment <name>` for other deployments, and a different key for each deployment.
- `CONVEX_SITE_URL` is provided by Convex. Device sessions are issued by `<CONVEX_SITE_URL>/device`, audience `kiln-device`, with public keys at `<CONVEX_SITE_URL>/.well-known/jwks.json` (`convex/auth.config.ts`, `convex/http.ts`).
- `convex/_generated` is checked in. It was produced by Convex 1.51's code generation against a local backend; `npx convex dev` keeps it up to date. Keep the generated files.
- A cron (`convex/crons.ts`) runs every five minutes. It removes approvals ten minutes after the enrollment request expires, finished rate-limit windows and code counters, old challenges, expired confirmations and their return tickets, abandoned inventory uploads and audit entries older than 180 days. Each run deletes a bounded batch per table and runs again at once while a batch comes back full, so a backlog drains in minutes.
- For self-managed access, set `KILN_SELF_HOST_USERS` in the Convex environment to a comma-separated list of Clerk user IDs from that issuer. Keep real IDs out of source files, client settings and logs. Sign-in alone grants no access. Leave `KILN_PILOT_USERS`, payment configuration and `KILN_BILLING_FREE_DEVELOPMENT` unset. A missing, malformed or conflicting access list denies enrollment. The unrestricted development switch is for isolated, disposable fixtures only.
- The hosted pilot uses `KILN_PILOT_USERS` as its only access list. Pilot policy keeps remote requests paused and email delivery disabled. Neither access list enables checkout. All deployments still enforce machine trust, storage limits and server permissions. Removing machines, revoking links and deleting data remain separate controls.
- Guest share links (a private, expiring link to one skill, opened without an account) need `KILN_ACCOUNT_SITE_URL` and the account site's `/share/` page; email-restricted links also need `RESEND_API_KEY` and `KILN_SHARE_EMAIL_FROM`. Setup, hosting headers and retention are in [KILN_CLOUD_SHARING.md](KILN_CLOUD_SHARING.md).
- No secret belongs in the repository. `.gitignore` covers `.env.local`, `.convex/` (a local deployment's state, including its admin key), `*.pem` and `.kiln-device-key*.json`, the key file older versions of the script wrote. If you still have one, delete it.

## 3. Account site

The static build has two entry points, the account app and the separate guest page. Only public values belong in this build.

| Variable | Value |
| --- | --- |
| `VITE_CLERK_PUBLISHABLE_KEY` | The publishable key from step 1 |
| `VITE_CONVEX_URL` | The deployment API origin, for example `https://happy-otter-123.convex.cloud` |
| `VITE_CONVEX_HTTP_URL` | HTTP actions origin. Required for a custom API host. Inferred for standard Convex hosts and adjacent local ports. |

```sh
# For development put the public values in apps/account/.env.local (ignored by Git)
npm run dev:account                  # http://127.0.0.1:5175

# Build dist/account with the public values set in the environment
KILN_PUBLIC_BUILD=1 npm run build:account
```

`npx convex dev` may write `VITE_CONVEX_URL` to the `.env.local` at the repository root. Vite loads account environment files from `apps/account` only. Keep server secrets out of these files. The build checks these public values and rejects unexpected `VITE_` settings. A guest-only site can omit the Clerk key. See [public build configuration and the offline checks](KILN_CLOUD_RELEASE_TRUST.md#public-build-configuration).

Host `dist/account` at the root of an HTTPS origin such as `https://account.example.com`. If HTTP actions share this origin, [route those requests to Convex first](KILN_SELF_HOST.md#3-build-and-route-the-account-and-guest-pages). Apply the static site rules in this order.

1. **`/share/` serves `dist/account/share/index.html`**, the separate guest page, before any fallback. `/share` may redirect to `/share/` (a redirect keeps the fragment). If `/share/` falls back to the main `index.html`, share links open the signed-in site with Clerk instead of the guest page, and the guest page's Content-Security-Policy doesn't apply.
2. Built files (`/assets/…`) as they are.
3. Every other path falls back to `index.html`. Keep the query string intact for `/enroll`. Kiln opens `/` for the account page and `/billing` for access status and any subscription controls the service offers.

Headers for `/share/*` (a meta tag can't set the framing rule):

- `Cache-Control: no-store`
- `Referrer-Policy: no-referrer`
- `X-Content-Type-Options: nosniff`
- `Content-Security-Policy: frame-ancestors 'none'`, or `X-Frame-Options: DENY`
- `Strict-Transport-Security`, as for the rest of the site

Keep analytics, tag managers, third-party fonts, error reporters and injected scripts off `/share/`. The page reads the decryption key from the fragment. A compromised host could serve code that leaks it. The build generates a Content Security Policy from the configured API and HTTP actions origins allowing scripts and styles from this site and connections to the exact configured deployment and HTTP site. Without a deployment it allows no connections. Rebuild after changing either origin.

Use one origin for the account site everywhere:

| Setting | Where | Value |
| --- | --- | --- |
| `KILN_ACCOUNT_SITE_URL` | Convex environment | Account site's origin. Share link downloads allow CORS from exactly this origin. |
| `KILN_CLOUD_ACCOUNT_URL` | Desktop build or environment | The same origin. Share links are made with it, and Kiln opens only links from it |
| `KILN_ACCOUNT_ORIGINS` | Convex environment (optional) | The same origin; confirmations are then accepted only from Clerk sessions minted for it |
| `VITE_CONVEX_URL` and `KILN_CLOUD_CONVEX_URL` | Account site build, desktop | The same deployment API origin |
| `VITE_CONVEX_HTTP_URL` and `KILN_CLOUD_HTTP_URL` | Account site build, desktop | The same HTTP actions origin for file transfers |

How the site behaves:

- Without either required account variable the main page shows configuration help and offers no sign-in. A separately configured guest page can still work without Clerk.
- **Hosted sign-in.** Clerk returns to the full `/enroll?request=…&port=…&state=…` page. It may sort the parameters on the way back from Google. The page accepts them in any order and restores Kiln's. After verification, the browser [returns to the running desktop](#hosted-browser-return) on the same computer. Kiln then shows which account it connected to, with **Use another account**. Only a sign-in started in Kiln can add that machine.
- **Manual approval.** Kiln 0.26.0, self-managed servers and **Use a code instead** open `/enroll?request=…`. Check the account and fingerprint before entering the code from Kiln. **Use another account** signs out and returns to the same request. **Don't add it** dismisses the page. Cancel the request in Kiln.
- Only manual requests are saved in the tab’s session storage, for at most ten minutes. **Continue** on the account page resumes a request while the server still accepts it from that person.
- If Clerk signs the person in but the deployment refuses the token, check `CLERK_JWT_ISSUER_DOMAIN` and the Clerk integration.
- "Online" is worked out in the browser from each machine's last heartbeat and re-evaluated every 15 seconds. A live query result only changes when its data does, so a server-side flag would stay "online" after a machine went quiet.
- Only confirmed server access enables enrollment. Approval reserves a place until redemption or expiry. Waiting devices and outstanding approvals count toward the account allowance and hard maximum. A locked, read-only account with no occupied places can add a single recovery machine.

## 4. Desktop

To select a self-managed server in a regular download or source build, choose **Machines → Connect to your own server**. Get the API, HTTP actions and account origins from your operator. Check all three in the confirmation dialog. Quit Kiln completely and reopen it. A saved choice takes priority over environment and build defaults. **Restore default…** clears the choice on restart. An invalid saved choice keeps Cloud off until corrected.

To configure a desktop default, supply the API and account origins. For a custom API host also set `KILN_CLOUD_HTTP_URL` to its HTTP actions origin. Standard `*.convex.cloud` addresses use the matching `*.convex.site` origin. Local HTTP loopback uses the next port. Use origins without paths.

```sh
KILN_CLOUD_CONVEX_URL=https://happy-otter-123.convex.cloud KILN_CLOUD_ACCOUNT_URL=https://account.example.com npm run dev
```

- At run time a complete environment configuration replaces the build default. A partial override disables Cloud.
- Set while running `npm run build` (or a `dist:*` script), `scripts/build.mjs` records them in `dist/build-info.json`, and the packaged app uses that deployment. A saved custom server takes precedence.
- Use canonical HTTPS origins without a trailing slash or dot. Incomplete or invalid origins stop the build. At runtime an invalid override turns Cloud off and logs `cloud.config.invalid` without the supplied values.
- Set `KILN_PUBLIC_BUILD=1` when building for distribution. Both the packaged app and the account site build refuse localhost names, IP addresses and single-label hosts. Local development allows HTTP on `localhost`, `127.0.0.1` and `[::1]`.
- With no deployment, Machines stays local and Kiln makes no Cloud calls. A signed-out desktop makes no automatic Cloud calls. Starting enrollment contacts the configured site, as does choosing **Open** on a guest link from that site. Guest access requires no device session. A waiting device can finish trust or authorized recovery but cannot use the account library yet.

### Where the keys are, and when they can't be read

Kiln separates device keys and consent by the exact combination of API, HTTP actions and account origins. The connection key is the first 32 hex characters of SHA-256 over `kiln-cloud-connection/1` and those three origins, separated by newlines ([vault](../packages/cloud/vault.ts)). Switching servers preserves the previous enrollment and settings in `<private data>/cloud/`.

| File | Contents |
| --- | --- |
| `device-<connection key>.bin` | The device record: account and device IDs, the private signing and encryption keys, the machines it is linked to (pinned keys), removed machines and the newest library key generation seen. Encrypted with Electron `safeStorage` (Keychain on macOS, DPAPI on Windows, the Secret Service or KWallet on Linux), owner-only where permissions exist. |
| `settings-<connection key>.json` | Local label, enrollment hash, manual reporting choices or a guided marker, inventory generation and pending removal state. Treat these settings as private. |
| `guide-<digest>.json` | Setup status, permissions, default target IDs, mapping fingerprints, managed revisions and local exceptions for this enrollment and library |
| `distribution-<deployment>-<account digest>.json` | Last verified assignment versions and fingerprints for rollback detection |
| `device-<connection key>.bin.signout` | Written if local deletion fails. A random retry ID and file identity hashes let Kiln block automatic reconnection and retry only this cleanup. |

Library keys are never written to disk: each start opens them again from the envelopes Kiln Cloud holds. Older records bound only to an API origin cannot authorize the new connection. On Linux without a keyring (Electron's `basic_text` or an unknown store), Kiln refuses to add the machine rather than keep its keys in plain text. On desktops Electron doesn't recognise (Hyprland, Sway, i3, LXQt and other window managers) it would pick `basic_text` even with GNOME Keyring running, so Kiln starts with `--password-store=gnome-libsecret` there by itself (apps/desktop/password-store.ts), as T3 Code does. Recognised desktops keep Electron's choice, KWallet on KDE included. To choose the store yourself, put `{ "linuxPasswordStore": "kwallet6" }` (or `gnome-libsecret`, `kwallet`, `kwallet5`) in `~/.kiln/desktop-settings.json`, which outlasts updates; any other value means automatic. A `--password-store` on the command line wins over both. Each start logs the choice (`app.started`, `keyring`), and the first time Kiln needs the keyring it logs the store Electron picked (`keyring.checked`), in `logs/performance.jsonl` under Kiln's app data folder.

Kiln never deletes the keys because it can't read them:

- **Keyring locked or not running yet.** Machines shows **Kiln Cloud keys are locked** and makes no device session request. **Try again** reads them once the keyring is unlocked. Adding the machine again is refused while they are kept, so a new enrollment can't replace them.
- **Keys unreadable.** Machines shows **Kiln Cloud keys can't be read**, again without a device session request. **Try again** reads them again. **Forget…** attempts to delete this deployment's keys and settings without decrypting the keys. Remove the machine on the account site too.
- **Settings missing or damaged.** The keys still work. The label falls back to a default and manual sharing is off. Guided reporting requires the current managed IDs from a confirmed setup.

Before signing out of the last linked machine, use **Recovery key…** and wait for Kiln Cloud to confirm the file. Without a current file you may permanently lose access to the encrypted account library. If keys are locked or the machine is offline, try unlocking or reconnecting first. You can still leave immediately.

**Sign out on this machine…** stops access here immediately. Kiln tries to delete the device keys and sharing settings independently. An authenticated session also asks the server to remove this machine, even when local deletion fails. If removal isn't confirmed, use **Remove** on the account site. Server removal clears the machine report and permissions and disables guest links it created. Published skills, synced settings, downloaded copies and local work remain.

If **Retry cleanup** appears, check file permissions and retry. Kiln won't reload credentials while a sign-out record remains. If Kiln couldn't save the sign-out, restarting can restore the previous enrollment and permissions. Remove the machine on the account site before restarting.

Removing the last linked machine locks the account library. To recover, authorize the waiting machine on the site and select the saved recovery file in Kiln. Starting over requires separate authorization and confirmation on the desktop, discards the old Cloud library and leaves local files intact. See [recovery](KILN_CLOUD_RECOVERY.md).

### Device sessions

A connected desktop holds a ten-minute device session. To get one it asks `sessions:challenge` with a proof (`session.request`): a signature with its device key over its device ID, this computer's time and the audience `kiln-device`. There is no unsigned way to ask. The server checks, in order (`convex/sessions.ts`):

1. **The signature**, against the key the device enrolled with. A wrong signature, an unknown ID or another table's ID all get the same `INVALID_SIGNATURE`. Nothing is counted or stored, and nothing says whether the device exists or was removed. The desktop shows "Kiln Cloud didn't accept this machine's keys", suggests signing out and adding it again, and retries with growing delays (5 seconds, doubling to 5 minutes).
2. **Removal.** Only a request signed by the device's own key learns `DEVICE_REVOKED`. The desktop then deletes its keys and says the machine was removed.
3. **The clock.** The time in the proof must be within 15 minutes of the server's. Otherwise the answer is `CLOCK_SKEW` with the server's time. The desktop shows how far off the clock is ("about 2 hours fast"), stays **Can't connect to Kiln Cloud** until a session opens, and retries every 5 minutes, at once on **Check again**, and when Kiln comes back to the front. It never adjusts the time it signs to the server's.
4. **The device's allowance**: 30 challenges a minute, counted only for requests that passed the checks above. Someone who only knows a device ID can't use it up.

The desktop then signs the single-use challenge (`session.open`, valid for 60 seconds) and gets the token. Every answer belongs to the session that asked for it: an answer that arrives after signing out, or after the machine joined another account, is ignored.

Each connection opens one session. Convex first asks for a cached session without forcing a new one; the desktop's transport answers that request with "none" (`deviceSessions` in packages/cloud/transport.ts), so Convex asks once, forced, for a fresh session: one challenge, one signed request. Once the server confirms that session, Convex schedules its renewal from the session's own lifetime (`exp - iat`), 10 seconds before it expires, and renews it on the same connection with a new challenge. The desktop stays signed in throughout. The desktop never uses Convex's cached-session path (`initialAuthTokenReuse`). In Convex 1.51 that path times the renewal from a clock-skew estimate that counts from when the process started, so a desktop that connected several minutes after launch renewed only after its session had already expired. The local integration test checks this against a real backend. It expects one forced request and one challenge per connect, and a renewal within seconds of the requested time that keeps the desktop's live calls working (docs/KILN_CLOUD_LOCAL_TEST.md).

### Running two desktops

To run two desktops on one computer, give the second its own `KILN_LIBRARY`, `KILN_LOCAL` and `KILN_DESKTOP_DATA`.

## 5. Trying it

For this self-managed test, set `KILN_SELF_HOST_USERS` **before adding the first machine**. Check that an unlisted test identity cannot enroll and that an allowed identity sees **Self-managed access** without checkout. Use separate disposable profiles, libraries and personal skill locations. Choose **Start with a local library** to try this without GitHub. Before enrollment, approve three synthetic skills on Desktop and leave them uninstalled.

1. **Enroll Desktop.** In **Machines → Add this machine to Kiln Cloud**, choose a label and **Continue in browser**. Check the account and fingerprint and enter the displayed code. If the page doesn't open, use **Open the page again** or the address shown. The first machine creates the library key. Choose **Later** when setup opens. Save an offline recovery file from **Kiln Cloud → Recovery key…**.
2. **Enroll Laptop.** Use the same account. Confirm that the waiting machine has no account content. With Kiln open on Desktop, Laptop links by itself and Desktop shows that it joined. Check **Kiln Cloud → Access to this machine…** on both. Laptop starts at **Can view**. Then turn on **Require approval for new machines**, remove Laptop on the account site and add it again. Desktop must ask, show the same code as Laptop and link nothing until you choose **Approve…**.
3. **Check manual sync.** Choose **Later** on Laptop too. On Desktop, open **Machines → Skills in Kiln Cloud** and choose **Publish to Kiln Cloud…** from the first skill’s menu. Inspect files and warnings. On Laptop, **Join** if prompted, **Review…**, **Approve here**, pick a personal folder and preview **Sync here…**. Check installation and undo. Test **Kiln Cloud → Share this machine’s skills…** before guided setup replaces manual choices. [GitHub publication](KILN_CLOUD_GITHUB_HOLD.md) requires a separate decision for received revisions.
4. **Check guided sync.** Follow the [two-machine checks below](#guided-sync-checks). Use separate fresh profiles for manual remote install fixtures, which require manual report data.
5. **Request a refresh on a self-managed service.** The hosted pilot blocks this operation. On Laptop open **Kiln Cloud → Remote requests…**, enable receiving and give linked Desktop time-limited permission to refresh the report. On Desktop choose Laptop and **Request inventory refresh**. Check that Laptop asks for confirmation and that the grant works only in that direction. Test decline, expiry, revocation and the local off switch. A refresh cannot widen the reporting choice.
6. **Check the install restriction.** Ordinary builds must refuse remote installs. The [release checks](KILN_CLOUD_RELEASE_TRUST.md) on both machines require signed builds and verified updates. With synthetic trust fixtures only, exercise **Preview installs…**, skipped targets and a batch. Confirm each request separately at the receiver. An install requires that exact locally approved published revision, a wanted and permitted personal target, fresh online authorization and [worker checks](KILN_CLOUD_OPERATIONS.md). Check receipt verification, cancellation of waiting work and retry from a fresh preview. No unattended installs, commands, remote approval or forced overwrites.
7. **Try optional settings and a guest link.** In **Settings → Sync settings** choose one field and leave the other off. From a skill's **Share** dialog inspect the snapshot and create a short-lived test link. Open it signed out, save as a draft in the configured desktop and revoke it. For restricted links use synthetic delivery fixtures. The deployment processes the address and code transiently, keeps keyed verifiers and queues them encrypted. The provider, Resend, receives the address and code without the link, decryption key or skill. Review its delivery logs and retention settings before use.
8. **Export before removal.** Choose **Skills in Kiln Cloud → Export…**, check omissions and save all numbered JSON files privately. Restore each to a fresh library and check the drafts. Export while the account is still on the list. See [export and restore](KILN_CLOUD_EXPORT.md).
9. **Remove Laptop** by fingerprint on the account site. Verify its next access fails, its report and grants disappear, links it created stop working and Desktop renews the key. Previously saved files remain. For a separate sign-out test, **Kiln Cloud → Sign out on this machine…** forgets local credentials. If the server can't confirm removal, remove that machine on the site too.

### Guided sync checks

1. On Desktop reopen **Machines → Set up Cloud sync**. Check the existing publication and the second skill for Core. Leave the third skill local. Select a standard personal folder. **Review changes** registers folders locally and may scan them. Check that new uploads and assignments wait for **Confirm and sync**. Verify the existing release was reused.
2. On Laptop resume setup, choose **Join library** if needed and check the new pending Core skill. Complete review. Its guided install waits for dispatch. On Desktop check **Review batch**, then **Sync all machines** with Laptop offline. Reconnect Laptop. On this unsigned build, check **Machines → Review changes**, select the waiting install and confirm locally. Verify the files and **Last results** there.
3. Approve an edit with **Update Core**. Check that Laptop can review it without another batch. Verify that an edited copy is protected, a deleted copy stays absent and a skill with a script needs individual review. Check a **Selected machines** assignment, a per-skill folder override and a removal preview.
4. On Desktop check **Manage machines… → Saved assignments on other machines**. Compare **All machines** with the local files. Confirm that a Local only item, an unrelated namesake and a custom folder stay out of guided reports. Check that an existing trusted connection offers setup without another sign-in.
5. Check the sidebar status with Laptop offline. Filter **Library** by scope and preview a bulk assignment. Cancel and check that nothing changed. Confirm a fresh preview and compare the assignments in **Machines** with Laptop’s report after reconnecting. Verify that a conflict leaves both versions available while another skill can sync.

### What sharing sends

The [reporting choice](KILN_CLOUD_INVENTORY.md) belongs to one deployment and library. Enrollment sends public keys, presence and an encrypted profile. Guest copies and synced preferences have their own controls.

- **Guided sync.** Confirmation replaces manual sharing with automatic encrypted reports for assigned, managed skill IDs. Reports include verified installed revision IDs when available and omit external copies. Assignments and approved releases travel separately. Each machine keeps its folder paths and permissions locally.
- **Manual reporting.** A single-use preview binds the session, library, locations and items. Exclusions follow items through renames and updates. Future sharing can admit new items. With separate install permission, a shared library can also report approved revisions, wanted locations, removals and ownership. **Stop sharing** queues removal of a manual report, including offline.
- **Inspect the report.** Linked machines see folder names, standard location types, copy states, file and approval fingerprints and the title when the current revision is approved. Reports omit skill files, full paths, projects, nonstandard folders and exclusion lists. Kiln Cloud sees the encrypted payload, size, generation, device and times. Check the report age while changes wait.

### Offline

Local work remains available. A live session that disconnects can show stale details. A cold start can show **Connecting to Kiln Cloud…** or **Can't connect to Kiln Cloud** until the device gets a new session. Manual report removal, stopping preference sync locally, disabling remote requests and local sign-out can start offline. Check the account site if sign-out couldn't remove the device. Reconnection rechecks queued manual publication consent and access. An interrupted upload may need review. Guided assignments persist while a destination is offline. The destination checks them and its local permissions on reconnect. One-way remote requests require a live receiver. Cloud review, **Sync here**, export and guest link operations require connectivity.

### Limits

| Limit | Value |
| --- | --- |
| Machines per account (waiting or linked) | 20, including approved requests not yet redeemed |
| Enrollment request lifetime | 10 minutes |
| Hosted return ticket | Single use, up to 2 minutes within the request lifetime, 20 tickets per person per hour |
| Session challenges | 30 a minute per device, counted only with a valid, fresh proof; each challenge lives 60 seconds |
| Device session | 10 minutes, renewed as Convex asks |
| Clock difference for session requests | 15 minutes |
| Shared inventory | 4 locations, 5,000 skills, 2,000,000 encrypted characters in at most 10 chunks of 250,000 |
| [Guided assignments](../packages/protocol/distribution.ts) | Up to 2,048 skills and 655,360 sealed characters per library, 60 writes per minute per device |
| Encrypted machine profile (name, platform, Kiln version) | 4,096 characters |
| Key envelopes per device | Up to 5 generations including the current one. Encrypted key history is separate |

Enrollment's own limits, all per person, are in the next section. The other features' limits:

| Limit | Value | Set by |
| --- | --- | --- |
| Account allowance | 10 machines (never above the hard 20) and 2 GiB stored or reserved | `KILN_BILLING_DEVICE_ALLOWANCE`, `KILN_BILLING_STORAGE_BYTES` ([server configuration](../convex/lib/accessConfig.ts)) |
| Published versions | 64 MiB each, 2 GiB per account, 3 superseded versions kept per skill | `KILN_RELEASE_QUOTA_BYTES` ([KILN_CLOUD_RELEASES.md](KILN_CLOUD_RELEASES.md)) |
| Share links | 25 MiB of files (48 MiB sealed), 1 hour to 30 days, 200 working links and 1 GiB per account | `KILN_SHARE_QUOTA_BYTES` ([KILN_CLOUD_SHARING.md](KILN_CLOUD_SHARING.md)) |
| Remote request permissions | Protocol allows 10 minutes to 30 days. Desktop offers 1 hour, 1, 7 or 30 days. Requests last 1 to 15 minutes | Fixed (`packages/protocol/requests.ts`) |

## Enrollment: abuse limits and caveats

[`enrollment:start`](../convex/enrollment.ts) checks the protocol and both device public keys without reading or writing the database. Anonymous starts cost function calls but consume no shared enrollment allowance. The [request](../convex/lib/requests.ts) is 140 base64url characters encoding a version, the public keys, issue time, a random nonce and a 16-byte HMAC-SHA256 tag. Its SHA-256 digest identifies it. **Sign-in links never contain a code.**

Separate MAC keys bind the request to either a browser return or manual approval. The server derives these keys and the code key from `KILN_DEVICE_JWT_KEY` using distinct HKDF-SHA256 labels. Rotation invalidates unapproved requests. Approved requests can still be redeemed.

### Hosted browser return

1. Kiln opens a [temporary listener](../packages/cloud/enrollment-return.ts) on `127.0.0.1` and sends the system browser to the account site with the request, local port and random state. The desktop must stay running on that computer.
2. After [recent Clerk verification](#1-clerk) and an access check, `enrollment:handoff` issues a single-use ticket for that account and device request. The server stores hashes of the ticket and request with the spent confirmation. The ticket expires after two minutes or with the request, whichever comes first. It doesn’t count against the machine limit.
3. The account site returns the ticket in the fragment of a fixed loopback URL. The local page clears the fragment and posts the ticket to the same origin. Kiln signs `enroll.inspect` over the request and ticket hash to retrieve the masked account and fingerprint. The listener closes after successful inspection.
4. Kiln comes to the front and signs `enroll.confirm` separately, unless the attempt was cancelled or expired. The server rechecks access and consumes the ticket on approval. Inspection alone cannot add a device. Kiln then shows the account it connected to, with **Use another account**. Nothing is published or installed before Cloud sync setup.

### Manual approval

Kiln 0.26.0 and self-managed connections use codes. **Use a code instead** starts a separate manual request with new keys. Neither approval method can complete the other’s request.

- **Code.** Only the desktop receives the code from `start`. It uses the first 40 bits of HMAC-SHA256 over the request fields, rendered as eight characters. The server recomputes it on approval.
- **Attempts.** Each attempt spends a fresh Clerk verification. The server allows five wrong codes per person per request and 20 per person per hour across all requests. One person’s guesses cannot lock out another. After five wrong codes, cancel and start a new request in Kiln.

### Approval and redemption

Approval reserves a place on the account until redemption or request expiry. Both methods require a device signature over the request for `enrollment:redeem`. Manual enrollment polls while waiting, and polls before approval write nothing. Hosted enrollment redeems once the browser returns to Kiln. Cancel in Kiln to stop the attempt. The account site cannot cancel a machine’s request.

### Additional precautions for a networked preview

- **Usage monitoring.** The deployment URL is public and every call counts, including refused calls and calls that store nothing. Watch the deployment's function calls, storage and `RATE_LIMITED` errors in the Convex dashboard, and set usage alerts or spending limits on the Convex team if your plan offers them.
- **Clerk's attack protection.** Turn on bot protection for sign-up and failed-sign-in lockout. They bound how many accounts and verifications a guesser can get, and so how many approval attempts anyone can make.

If the account shown in Kiln is wrong, choose **Use another account**, sign out on that machine or remove it on the account site.

## Preview checks

Use an isolated deployment and test data. These checks cover the public template. The stable desktop release does not open the hosted pilot to the public.

- **Access.** Run section 5 with both allowed and unlisted identities. Verify that an invalid list disables access. Record the versions and results without account IDs.
- **An independent review of the protocol** (keys, signatures, encryption, recovery) before real user content goes through it, as the plan requires. Until then, describe Kiln Cloud's security only as designed and tested here, never as externally audited.
- **Hosting.** The account site and `/share/` served as in "3. Account site", with those headers and no third-party code on `/share/`; Clerk's bot protection and failed-sign-in lockout on; usage alerts on the Convex team.
- **Terms and support.** Published terms, a privacy policy that covers the backup retention, and a support contact, added to [KILN_CLOUD_SUPPORT.md](KILN_CLOUD_SUPPORT.md).
- **Signed builds before remote writes.** Keep remote installs blocked pending real signing identities, platform checks (including notarization for macOS) and a verified update chain. Test both sending and receiving on actual packaged clients. The [offline rehearsal](KILN_CLOUD_RELEASE_TRUST.md#rehearse-offline) uses disposable identities. It supplies no release authorization. Every request needs confirmation on the receiver.
- **Tests.** `npm run check`, `npm test`, `npm run test:cloud`, `npm run test:desktop` and the opt-in local runs (`tests/integration/run-*-local.mjs` with `KILN_CLOUD_LOCAL=1`) pass, and real packaged apps are tried on each operating system.
- **Distribution.** Check that the regular desktop release includes the public hosted addresses, keeps any saved server choice and makes no automatic Cloud calls while signed out. Test access separately with invited and unlisted test accounts.

## Tests

```sh
npm run test:cloud                   # all of the below
npx tsx --test tests/cloud-server.test.ts    # Manual enrollment, verification, replay, expiry, sweeping, limits, trust, revocation, isolation
npx tsx --test tests/cloud-enrollment-handoff.test.ts tests/cloud-return.test.ts  # Hosted tickets, device signatures and local return
npx tsx --test tests/cloud-account-handoff.test.ts tests/cloud-desktop-enrollment.test.ts  # Browser links, returning to Kiln and code fallback
npx tsx --test tests/cloud-guards.test.ts    # signed session challenges (nothing counted or revealed without a valid, fresh proof; CLOCK_SKEW; the device's allowance), uploads under old keys, vouching
npx tsx --test tests/cloud-account.test.ts tests/cloud-account-disclosure.test.ts   # the account site: unconfigured page, presence ageing, request kept across sign-in, approving account, "Don't add it", reverification retry
npx tsx --test tests/cloud-service.test.ts   # two desktops end to end over a convex-test transport, with a test-only secret box: protected storage, reconnects, a clock far off, a browser that won't open
npx tsx --test tests/cloud-linking.test.ts   # automatic linking, approval for new machines, access between machines, reports only some machines can open
npx tsx --test tests/cloud-approval.test.ts  # the approval choice on a machine that just woke up, after recovery, a downgrade or a damaged file, and against a made-up one
npx tsx --test tests/cloud-trust.test.ts     # with approval on: substituted keys, chains of trust, key renewal, sharing consent bound to the preview, and late answers (saves, session requests, sign-outs) against newer state
npx tsx --test tests/cloud-sign-out.test.ts  # failed deletion, restart, stale cleanup retries and pending remote writes
npx tsx --test tests/cloud-local.test.ts     # local inventory, comparison, local library mode, configuration
node --import tsx --test tests/cloud-entitlements.test.ts tests/cloud-access-ui.test.ts tests/cloud-self-host.test.ts  # access lists, notices, server selection and isolation
node --import tsx --test tests/cloud-inventory-consent.test.ts tests/cloud-export.test.ts
node --import tsx --test tests/cloud-requests.test.ts tests/cloud-remote.test.ts tests/cloud-operations.test.ts
npm run build:account
npm run test:desktop                 # includes Setup's "Start with a local library" (tests/desktop/setup.spec.ts)
```

The fixture (`tests/cloud-fixture.ts`) models a Clerk sign-in the way Convex shows it: the identity has `sid` and no `fva`. Sensitive actions get RS256 session tokens signed with a locally generated Clerk-style key, served from a stubbed JWKS URL. No test talks to Clerk or to a live Convex deployment.

### Checking against a real Convex backend without accounts

The Convex CLI ships a local backend binary. Pushing to it checks bundling, the auth config, schema, crons, HTTP routes and the CLI's type check, and runs the functions in Convex's own runtime. No Convex or Clerk account is needed. Point the CLI at the backend with `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY`, run it with a scratch `HOME` so it can't see a logged-in account, and work in a disposable copy of `convex/`, `packages/protocol/`, `package.json` and `tsconfig.json` with `node_modules` linked. For example:

```sh
B=$(ls -d ~/.cache/convex/binaries/precompiled-* | tail -1)/convex-local-backend   # downloaded by an earlier `npx convex dev --local`
SECRET=$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")
export CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3410 CONVEX_SELF_HOSTED_ADMIN_KEY=$($B keygen admin-key --instance-name kiln-check --instance-secret $SECRET)
$B --instance-name kiln-check --instance-secret $SECRET --port 3410 --site-proxy-port 3411 --interface 127.0.0.1 --disable-beacon --do-not-require-ssl &
npx convex env set CLERK_JWT_ISSUER_DOMAIN http://127.0.0.1:3420   # a stand-in issuer serving /.well-known/openid-configuration and jwks.json
npm run cloud:device-key
npx convex dev --once --typecheck enable
```

Checked this way on 12 December 2026, with the local backend `precompiled-2026-11-30-e48d3c8`:

- The first push with no issuer stops with Convex's `AuthConfigMissingEnvironmentVariable`.
- After setting the variables, the push and the type check succeed.
- A Clerk-style token yields an identity with `sid` and without `fva`.
- Approving checks a real RS256 token inside the action. A stale `fva`, another session, another person, impersonation, a replayed token and a device token are all refused.
- Device sessions are issued and verified through the deployment's own JWKS. Revoking a device ends its live session.
- Code generation matches the checked-in `convex/_generated`.

The opt-in local integration test does this on its own and then runs two desktops through the deployment ([KILN_CLOUD_LOCAL_TEST.md](KILN_CLOUD_LOCAL_TEST.md)): `KILN_CLOUD_LOCAL=1 node tests/integration/run-cloud-local.mjs`. The recorded run on 12 December 2026 used that backend and covered requests that store nothing until a person approves them, the code kept out of the link, a wrong code counted per person, signed session challenges, one device session per connect and its renewal before it expires, revocation of a connected machine and library key rotation. The sweep and `CLOCK_SKEW` are covered by the convex-test suites above only.

A live check with Clerk itself needs the steps above with your own accounts.
