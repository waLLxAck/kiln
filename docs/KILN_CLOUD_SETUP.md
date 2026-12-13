# Kiln Cloud setup

**Testing the hosted pilot?** Use the regular [0.26.0 download](../README.md#download) and [connect from the sidebar](GUIDE.md#link-two-machines). The hosted addresses are built in. The pilot runs in development for invited testers using only synthetic, non-sensitive data. It allows personal, expiring links and disables public signup, payments, email-restricted sharing and remote requests.

This guide covers development and self-managed evaluation with synthetic data. Local libraries, the CLI and GitHub workflows need no Cloud account.

Start with the [self-managed deployment template](KILN_SELF_HOST.md) or try the [local integration fixture](KILN_CLOUD_LOCAL_TEST.md) without provider accounts. You can run the public server and sites without a Kiln subscription. You supply Clerk, Convex and hosting and cover any provider costs. Managed deployment tools and payment processing are private. The [guide](GUIDE.md#kiln-cloud) and [support notes](KILN_CLOUD_SUPPORT.md) describe what users see. The [original plan](KILN_CLOUD_PLAN.md) is design history.

Machines integrates [inventory consent](KILN_CLOUD_INVENTORY.md), [manual sync](KILN_CLOUD_SYNC.md), [recovery](KILN_CLOUD_RECOVERY.md), [export](KILN_CLOUD_EXPORT.md) and [one-way requests](KILN_CLOUD_REQUESTS.md). Settings includes [optional preference sync](KILN_CLOUD_PREFERENCES.md). [Guest links](KILN_CLOUD_SHARING.md) have separate access checks. A self-managed service can allow confirmed report refreshes. Remote installs remain blocked because no real release signing identities are pinned.

| Piece | Location | Role |
| --- | --- | --- |
| Backend | `convex/` | Accounts, enrollment, devices, trust, encrypted profiles and inventories, device sessions, releases, preferences, share links, remote-request relay, access policy, deletion |
| Account site | `apps/account/` (`@kiln/account`) | Sign-in with Clerk, approving a new machine, removing one, recovery permissions, access, deleting hosted data |
| Guest share page | `apps/account/share/` (built into `dist/account/share/`) | Opens share links without an account; no Clerk and nothing third-party |
| Desktop | `packages/cloud/`, `apps/desktop/main.ts` | Keys in the main process, enrollment, trust, sharing, comparison, sync, export, preferences, share links, remote requests |

The person signs in only on the account site. A desktop never sees a Clerk session: it has its own Ed25519 signing key and X25519 encryption key, kept with Electron `safeStorage`, and gets short device sessions from the deployment by signing a single-use challenge (see "Device sessions" below).

## 1. Clerk

1. Create a Clerk application. A development instance is enough for testing.
2. In the Clerk dashboard, turn on the **Convex** integration. Note the **Frontend API URL** (the issuer, for example `https://verb-noun-12.clerk.accounts.dev`) and the **publishable key** (`pk_test_…` or `pk_live_…`).

Use the integration, not a custom JWT template. Its session tokens carry audience `convex` and Clerk's `fva` claim (minutes since the person last verified each factor).

Approving a machine and removing one require a recent verification: the second factor in the last 10 minutes, or the first factor for someone without a second factor (Clerk's `strict` reverification). Convex leaves `fva` out of `ctx.auth.getUserIdentity()`, so those two operations are actions that check it themselves (`convex/lib/clerk.ts`):

- The account site fetches a new Clerk session token and sends it as the action's `sessionToken` argument, and authenticates the same call with it.
- The action verifies the RS256 signature against `<issuer>/.well-known/jwks.json`. It checks the issuer, audience `convex`, expiry and `nbf`, that the token was issued in the last two minutes, and that the session is active and nobody is impersonating (`act`).
- The token's `sub` and `sid` must match the Convex identity of the caller, and `fva` must be recent.
- An internal mutation then rechecks the identity and records a SHA-256 digest of the token's signature bytes, so one token confirms one action. Only the canonical base64url text of the signature is accepted: other spellings of the last character decode to the same bytes and would otherwise pass as a new token. The token itself is never stored or logged.
- The record is kept for as long as the token could pass the check, which ends five seconds after the token's `exp` or two minutes after its `iat`, whichever comes first. The mutation refuses a confirmation from that moment, and the sweep deletes the record only after it.

When the check fails, the site shows Clerk's reverification prompt (`useReverification`) and retries with a new token. The typed code and the request are kept. A token without `fva` (a custom template, or the integration turned off) gets a "not configured" error instead of an endless prompt.

Set `KILN_ACCOUNT_ORIGINS` on the deployment to the account site's origin, for example `https://account.example.com`. A comma-separated list restricts confirmations to session tokens Clerk minted for those origins (`azp`).

Add the account site's domain to the Clerk application.

## 2. Convex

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
- A cron (`convex/crons.ts`) runs every five minutes. It removes approvals of expired enrollment requests (ten minutes after they expire; a request nobody approved is never stored), finished rate-limit windows and code counters, old challenges, spent confirmations, abandoned inventory uploads and audit entries older than 180 days. Each run deletes a bounded batch per table and runs again at once while a batch comes back full, so a backlog drains in minutes.
- For self-managed access, set `KILN_SELF_HOST_USERS` in the Convex environment to a comma-separated list of Clerk user IDs from that issuer. Keep real IDs out of source files, client settings and logs. Sign-in alone grants no access. Leave `KILN_PILOT_USERS`, payment configuration and `KILN_BILLING_FREE_DEVELOPMENT` unset. A missing, malformed or conflicting access list denies enrollment. The unrestricted development switch is for isolated, disposable fixtures only.
- The hosted pilot uses `KILN_PILOT_USERS` as its only access list. It disables remote requests and email delivery. Neither access list enables checkout. All deployments still enforce machine trust, storage limits and server permissions. Removing machines, revoking links and deleting data remain separate controls.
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
3. Every other path falls back to `index.html`. Kiln opens `/enroll?request=…` to approve a machine, `/` for the account page and `/billing` for access status and any subscription controls the service offers.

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
- Signing in returns to the same `/enroll?request=…` page. The request is also kept in the tab's session storage for at most 10 minutes (a request's lifetime), in case a sign-in redirect drops it. It holds only public data: approving still needs the code from Kiln and a recent verification.
- The approval page says which account approves ("Approving as …", the signed-in Clerk account's email) and offers **Use another account**, which signs out and returns to the same request. After approving, it also shows the masked address Kiln will display ("Approved for a•••@example.com"), so the person can check both screens name the same account.
- **Don't add it** only closes the page. The site can't cancel a request (see "Enrollment: abuse limits and caveats" below). It says so, and tells the person to choose **Cancel** in the Kiln window that shows the code, or to ignore a request they didn't start.
- An unfinished request is offered again on the account page only while the server still accepts it from this person and its expiry hasn't passed. Once it is approved, used, expired or locked by wrong codes, the site forgets it.
- If Clerk signs the person in but the deployment refuses the token (no or wrong `CLERK_JWT_ISSUER_DOMAIN`, or the integration is off), the site says so and offers to sign out, instead of loading forever.
- "Online" is worked out in the browser from each machine's last heartbeat and re-evaluated every 15 seconds. A live query result only changes when its data does, so a server-side flag would stay "online" after a machine went quiet.
- Only confirmed server access enables enrollment. A still-valid request in the same tab offers **Continue**. Otherwise start in **Machines → Add this machine to Kiln Cloud**. Approval reserves a place until redemption or expiry. Waiting devices and outstanding approvals count toward the account allowance and hard maximum. A locked, read-only account with no occupied places can add a single recovery machine.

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
| `device-<connection key>.bin` | The device record: account and device IDs, the private signing and encryption keys, the machines verified by fingerprint (pinned keys), removed machines and the newest library key generation seen. Encrypted with Electron `safeStorage` (Keychain on macOS, DPAPI on Windows, the Secret Service or KWallet on Linux), owner-only where permissions exist. |
| `settings-<connection key>.json` | Local label, enrollment hash, library scope, selected locations, display names, hashes of included and excluded item identities, future-sharing choice, inventory generation and pending removal state. Treat these settings as private. |
| `device-<connection key>.bin.signout` | Written if local deletion fails. A random retry ID and file identity hashes let Kiln block automatic reconnection and retry only this cleanup. |

Library keys are never written to disk: each start opens them again from the envelopes Kiln Cloud holds. Older records bound only to an API origin cannot authorize the new connection. On Linux without a keyring (Electron's `basic_text` or an unknown store), Kiln refuses to add the machine rather than keep its keys in plain text.

Kiln never deletes the keys because it can't read them:

- **Keyring locked or not running yet.** Machines shows **Kiln Cloud keys are locked** and makes no device session request. **Try again** reads them once the keyring is unlocked. Adding the machine again is refused while they are kept, so a new enrollment can't replace them.
- **Keys unreadable.** Machines shows **Kiln Cloud keys can't be read**, again without a device session request. **Try again** reads them again. **Forget…** attempts to delete this deployment's keys and settings without decrypting the keys. Remove the machine on the account site too.
- **Settings missing or damaged.** The keys still work; the label falls back to a default and sharing is off until chosen again.

Before signing out of the last trusted machine, use **Recovery key…** and wait for Kiln Cloud to confirm the file. Without a current file you may permanently lose access to the encrypted account library. If keys are locked or the machine is offline, try unlocking or reconnecting first. You can still leave immediately.

**Sign out on this machine…** stops access here immediately. Kiln tries to delete the device keys and sharing settings independently. An authenticated session also asks the server to remove this machine, even when local deletion fails. If removal isn't confirmed, use **Remove** on the account site. Server removal clears the machine report and permissions and disables guest links it created. Published skills, synced settings, downloaded copies and local work remain.

If **Retry cleanup** appears, check file permissions and retry. Kiln won't reload credentials while a sign-out record remains. If Kiln couldn't save the sign-out, restarting can restore the previous enrollment and permissions. Remove the machine on the account site before restarting.

Removing the last trusted machine locks the account library. To recover, authorize the waiting machine on the site and select the saved recovery file in Kiln. Starting over requires separate authorization and confirmation on the desktop, discards the old Cloud library and leaves local files intact. See [recovery](KILN_CLOUD_RECOVERY.md).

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

Set `KILN_SELF_HOST_USERS` **before adding the first machine**. Check that an unlisted test identity cannot enroll and that an allowed identity sees **Self-managed access** without checkout. Use separate disposable profiles, libraries and personal skill locations. Choose **Start with a local library** to try this without GitHub.

1. **Enroll Desktop.** In **Machines → Add this machine to Kiln Cloud**, choose a label and **Continue in browser**. Check the account and fingerprint and enter the displayed code. If the page doesn't open, use **Open the page again** or the address shown. The first machine creates the library key. Save an offline recovery file from **Kiln Cloud → Recovery key…**.
2. **Enroll Laptop.** Use the same account. Confirm that the waiting machine has no account content. On Desktop choose **Trust…** and compare Laptop's fingerprint with its screen. On Laptop choose **Confirm…** and compare Desktop's fingerprint with its screen. Both confirmations use native dialogs. For devices trusted elsewhere use **Verify…**.
3. **Publish one approved test skill.** On Desktop open **Machines → Skills in Kiln Cloud → Publish…**. Inspect files, invocation, scripts and any warnings. On Laptop, **Join** if prompted, **Review…**, **Approve here**, select the intended personal target and preview **Sync here…**. Check the result and local undo. Repeat with an edited copy and verify it is skipped. [GitHub publication](KILN_CLOUD_GITHUB_HOLD.md) requires a separate decision for received revisions.
4. **Compare reports.** On each machine choose **Kiln Cloud → Share this machine's skills…**. Pick personal locations and individual skills. Check **All machines** and open a row to see the observations. Try two distinct skills with the same folder name.
5. **Request a refresh on a self-managed service.** The hosted pilot blocks this operation. On Laptop open **Kiln Cloud → Remote requests…**, enable receiving and give verified Desktop time-limited permission to refresh the report. On Desktop choose Laptop and **Request inventory refresh**. Check that Laptop asks for confirmation and that the grant works only in that direction. Test decline, expiry, revocation and the local off switch. A refresh cannot widen the reporting choice.
6. **Check the install restriction.** Ordinary builds must refuse remote installs. The [release checks](KILN_CLOUD_RELEASE_TRUST.md) on both machines require signed builds and verified updates. With synthetic trust fixtures only, exercise **Preview installs…**, skipped targets and a batch. Confirm each request separately at the receiver. An install requires that exact locally approved published revision, a wanted and permitted personal target, fresh online authorization and [worker checks](KILN_CLOUD_OPERATIONS.md). Check receipt verification, cancellation of waiting work and retry from a fresh preview. No unattended installs, commands, remote approval or forced overwrites.
7. **Try optional settings and a guest link.** In **Settings → Sync settings** choose one field and leave the other off. From a skill's **Share** dialog inspect the snapshot and create a short-lived test link. Open it signed out, save as a draft in the configured desktop and revoke it. For restricted links use synthetic delivery fixtures. The deployment processes the address and code transiently, keeps keyed verifiers and queues them encrypted. The provider, Resend, receives the address and code without the link, decryption key or skill. Review its delivery logs and retention settings before use.
8. **Export before removal.** Choose **Skills in Kiln Cloud → Export…**, check omissions and save all numbered JSON files privately. Restore each to a fresh library and check the drafts. Export while the account is still on the list. See [export and restore](KILN_CLOUD_EXPORT.md).
9. **Remove Laptop** by fingerprint on the account site. Verify its next access fails, its report and grants disappear, links it created stop working and Desktop renews the key. Previously saved files remain. For a separate sign-out test, **Kiln Cloud → Sign out on this machine…** forgets local credentials. If the server can't confirm removal, remove that machine on the site too.

### What sharing sends

The [reporting choice](KILN_CLOUD_INVENTORY.md) belongs to one deployment and library. Enrollment sends public keys, presence and an encrypted profile. The report, release files, guest copies and preference values each require their own choice.

- **Choose by item.** Each row groups copies of one local item across selected personal locations. Folder names are labels. A single-use preview is tied to the session, library and list. Kiln rechecks item, location and folder combinations before saving. A changed list requires another preview.
- **Keep exclusions.** Choices follow items through updates and renames. **Also share skills added to these locations later** admits new items in those locations. Exclusions persist until explicitly changed. Older name-only choices pause reporting, clear future sharing and queue removal of the previous report. Switching libraries also pauses reporting and queues removal.
- **Inspect the report.** Trusted machines can see chosen folder names, locations, copy states, file and approval fingerprints and the title when the current revision is approved. A shared library identity allows item IDs. With install permission, reports can also disclose approved revisions, wanted locations, local removals and ownership to the account’s other trusted machines. Future sharing can include a wanted first install before a copy exists. The report contains no file contents, full local paths, project folders or exclusion lists. Kiln Cloud sees the encrypted payload, size, generation, device and times.
- **Check status.** **Sharing** indicates a confirmed upload for the current choice and key. While changes wait, an earlier report can remain visible. **Stop sharing** invalidates a pending choice and removes the report when the service can be reached, including after a restart. It leaves published versions and guest links alone.

### Offline

Local work remains available. A live session that disconnects can show stale details. A cold start can show **Connecting to Kiln Cloud…** or **Can't connect to Kiln Cloud** until the device gets a new session. Report removal, stopping preference sync locally, disabling remote requests and local sign-out can start offline. Check the account site if sign-out couldn't remove the device. Reconnection rechecks queued publication consent and access. An interrupted upload may need review. Offline devices cannot receive deferred installs. Cloud review, **Sync here**, export, remote requests and guest link operations require connectivity.

### Limits

| Limit | Value |
| --- | --- |
| Machines per account (waiting or trusted) | 20, including approved requests not yet redeemed |
| Enrollment request lifetime | 10 minutes (the desktop counts it on its own clock) |
| Session challenges | 30 a minute per device, counted only with a valid, fresh proof; each challenge lives 60 seconds |
| Device session | 10 minutes, renewed as Convex asks |
| Clock difference for session requests | 15 minutes |
| Shared inventory | 4 locations, 5,000 skills, 2,000,000 encrypted characters in at most 10 chunks of 250,000 |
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

Starting a request stores nothing. The desktop has no account yet, and Convex gives functions no client address worth trusting, so there is nothing to scope a per-client limit to. `enrollment:start` therefore needs none: it is an action without database access that checks the protocol version and the two public keys, then answers a request and its code (`convex/lib/requests.ts`):

- **The request** is 140 characters of base64url: a version, the two public keys, when it was issued and a random nonce, then a 16-byte HMAC-SHA256 tag under a key only the deployment has. Its SHA-256 is the request's ID. The desktop puts it in `/enroll?request=…` and signs it on every poll. It is not a secret and not a credential: it shows the key fingerprint and when the request was issued and expires, as the link always did. A request the deployment didn't issue, or one changed in any way, is refused.
- **The code** is the first 40 bits of HMAC-SHA256 over the same fields under a second key, shown as 8 characters from 32. The server works it out again when someone approves, so it is stored nowhere and is never in the link, and only the desktop that called `start` is told it.
- **Both keys come from `KILN_DEVICE_JWT_KEY`**, through HKDF-SHA256 under labels of their own. There is nothing new to configure or keep secret, and the desktop holds no signing material beyond its own device keys. Replacing that key (`--rotate`) ends requests nobody approved yet. Approved ones are kept by their record and still redeem.

Anonymous calls can't fill storage, and there is no shared allowance for them to use up: a flood of `enrollment:start` costs function calls and nothing else, and doesn't keep anyone from adding a machine. Polling `enrollment:redeem` before approval needs a signature by the request's own key, reads one index entry and writes nothing.

Storage begins with a verified person:

- **Approving is the first write.** A right code stores one record with the request's public keys, the account and the role. It reserves a place in the account until it is redeemed or expires (10 minutes), and the sweep deletes it ten minutes after that.
- **Every attempt costs a fresh verification.** Each spends a Clerk session token minted in the last two minutes, with a factor verified in the last ten. The spent token is recorded until it could no longer pass the check, so the records approval attempts leave are bounded by how many such tokens a person can get.
- **Wrong codes count per person.** Each signed-in person gets 5 wrong codes per request and 20 per hour across all requests. One account's guesses never use up another's attempts or close the request. A person who used up their 5 can't approve that request at all, even with the right code; the machine's owner cancels in Kiln and starts again for a new code.
- **Guessing stays bounded.** The code has 40 bits, and a request lives 10 minutes. Someone with many Clerk accounts gets 5 tries per account per request. Turn on Clerk's bot protection for sign-ups, so accounts can't be made in bulk. There is deliberately no total cap per request: that would let a stranger with a handful of accounts lock out the real owner.
- **No remote cancel.** Only the desktop that holds the request's private key has authority over it. It cancels by no longer polling, and the request then expires. There is no server function for the site or anyone else to close a request early, so nobody can deny another person's enrollment that way.
- **Someone else's public keys gain nothing.** Anyone who knows a machine's public keys can start a request for them, get its code and approve it into their own account. Only the holder of the private key can redeem it, and that desktop polls only its own request. Once the keys belong to a device, every other request for them reads as used.

Additional precautions for a networked preview

- **Usage monitoring.** The deployment URL is public and every call counts, including refused calls and calls that store nothing. Watch the deployment's function calls, storage and `RATE_LIMITED` errors in the Convex dashboard, and set usage alerts or spending limits on the Convex team if your plan offers them.
- **Clerk's attack protection.** Turn on bot protection for sign-up and failed-sign-in lockout. They bound how many accounts and verifications a guesser can get, and so how many approval attempts anyone can make.

If a machine joins the wrong account (someone else typed its code), the desktop shows "Approved for" with that account's masked address. Remove it on that account's site, or sign out on the machine.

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
npx tsx --test tests/cloud-server.test.ts    # Convex functions on convex-test: enrollment, requests that store nothing until approved (forged, altered, expired and foreign requests; key rotation), per-person code attempts, recent verification, replay (including re-encoded signatures), confirmation expiry, sweeping, limits, trust, revocation, isolation
npx tsx --test tests/cloud-guards.test.ts    # signed session challenges (nothing counted or revealed without a valid, fresh proof; CLOCK_SKEW; the device's allowance), uploads under old keys, vouching
npx tsx --test tests/cloud-account.test.ts tests/cloud-account-disclosure.test.ts   # the account site: unconfigured page, presence ageing, request kept across sign-in, approving account, "Don't add it", reverification retry
npx tsx --test tests/cloud-service.test.ts   # two desktops end to end over a convex-test transport, with a test-only secret box: protected storage, reconnects, a clock far off, a browser that won't open
npx tsx --test tests/cloud-trust.test.ts     # substituted keys, chains of trust, key renewal, sharing consent bound to the preview, and late answers (saves, session requests, sign-outs) against newer state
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
