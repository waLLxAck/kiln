# Self-managed Kiln Cloud

You can run Kiln Cloud from the MIT-licensed source without a Kiln subscription. You supply a Convex deployment, a Clerk application and HTTPS hosting for the account and guest pages. You control access and pay any provider costs. The managed service and its payment processing are operated separately.

Use the [regular Kiln 0.33.0 download](../README.md#download) or a source build. You don’t need a hosted pilot invitation to use your own server. Updates preserve your saved server choice. Local libraries, GitHub and the CLI work independently of Kiln Cloud.

For [guided sync](GUIDE.md#set-up-cloud-sync), deploy the matching [Convex functions and schema](KILN_CLOUD_SETUP.md#2-convex), including `convex/distribution`. Review the skills and destinations on each machine before **Confirm and sync**, or choose **Later** for [manual sync](GUIDE.md#publish-approve-and-sync-here). The regular build requires local confirmation for installs, updates and removals.

Self-managed servers still use a code to add a machine. Invited testers using the hosted pilot can [connect from the welcome screen or sidebar](GUIDE.md#link-two-machines) without setting up a server.

## Connect a desktop to an existing server

1. Get the **API**, **HTTP actions** and **account** origins from the operator over a trusted channel. Each is a public address. You never need the operator’s admin key or a device signing key.
2. Choose **Machines → Connect to your own server**. If this machine is already enrolled, open the **Kiln Cloud** menu in Machines to find the same action.
3. Enter the origins and choose **Review addresses…**. Check all three in the system dialog. The API and HTTP actions receive device session tokens. The account site handles sign-in and serves the code that opens guest links. Cancel if any address is unfamiliar.
4. Choose **Save server**, quit Kiln completely and reopen it. Closing the window can leave Kiln running in the tray. The current session stays on its original server until you quit.
5. In **Machines**, choose **Add this machine to Kiln Cloud** and check the addresses again. Name the machine, choose **Continue in browser** and sign in. Check that the fingerprints match before entering the code from Kiln and choosing **Approve**. If Kiln already has an enrollment for this exact connection, it resumes it when you restart.
6. On the first machine, save a [recovery key](KILN_CLOUD_RECOVERY.md) and wait for confirmation. Add another machine with the same three origins and the same account. With Kiln open on the first one, it links by itself. See [what each machine can do](GUIDE.md#choose-what-each-machine-can-do).

Kiln keeps the reviewed public addresses in `<private data>/cloud/server.json`. A saved choice takes priority over the runtime environment and build defaults. A damaged or invalid choice leaves Cloud off. In **Connect to your own server**, use **Restore default…** to review the default or return to local use if there is none. Quit and reopen Kiln to apply the change.

**Changing any origin selects a separate connection.** Device keys, sharing choices, queued publications, synced preferences, guest-link notes and remote permissions stay with the original connection. Switching preserves the old enrollment on the server. To retire it, return to that connection and sign out or remove the machine on its account site. Keep another linked machine or a current recovery key before doing so. Older preview records that identify only the API are left untouched and require fresh enrollment. Check recovery before upgrading the last linked machine.

## Set up the service

Run the commands from the repository root with Node.js 22.16 or later and the dependencies installed with `npm ci`. Use a separate deployment and test identities while checking the setup.

### 1. Choose the origins

| Desktop field | Example | What to serve |
| --- | --- | --- |
| API origin | `https://api.example.com` | Convex client API, including WebSocket upgrades |
| HTTP actions origin | `https://kiln.example.com` | Convex HTTP routes for device verification, release parts and guest links |
| Account origin | `https://kiln.example.com` | Static account app and separate guest page |

Use lower-case HTTPS origins with no path, trailing slash, credentials, query, fragment or default port. An explicit non-default port is fine. Public builds reject IP literals, localhost names and single-label hosts. Development builds also accept HTTP on `localhost`, `127.0.0.1` or `[::1]`.

For `https://example-123.convex.cloud`, use the corresponding `https://example-123.convex.site` for HTTP actions. For a local HTTP backend on an explicit port, the default actions port is the next one. In those two cases only, you can omit the HTTP actions setting when the default is correct. Custom API domains and different ports require an explicit actions origin in the desktop and account site.

### 2. Configure identity and server access

Enable the **Convex** integration in Clerk. Configure your account site domain there. Record the Clerk Frontend API URL, the publishable key and the Clerk user IDs of the people you want to admit. Each user has a separate account library. Use the same Clerk identity on that person’s machines.

Select one fresh Convex deployment. You can use a Convex project you operate or your own Convex backend. For the latter, supply `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY` to the Convex CLI in a private operator environment. Keep admin credentials out of the desktop and website builds. Ensure the backend’s public API and HTTP actions addresses match your routing. Convex provides `CONVEX_SITE_URL` for the device issuer and must be able to read `/.well-known/jwks.json` there.

For a new Convex project, `npx convex dev --once` can create or link a development deployment. The first push can stop because the Clerk issuer is missing. Set the following values on that deployment before pushing again. Replace the examples with your own values. Enter the comma-separated Clerk IDs when setting the access list, for example `user_Ada123,user_Lin456`.

```sh
npx convex env set CLERK_JWT_ISSUER_DOMAIN https://your-instance.clerk.accounts.dev
npx convex env set KILN_ACCOUNT_SITE_URL https://kiln.example.com
npx convex env set KILN_ACCOUNT_ORIGINS https://kiln.example.com
npx convex env set KILN_SELF_HOST_USERS
npm run cloud:device-key
npx convex dev --once
```

Use the same deployment for every step. For a Convex production project, target production consistently with `npx convex env set --prod …`, `npm run cloud:device-key -- --prod` and `npx convex deploy`. The device-key script generates a separate signing key in memory and passes it through standard input. Keep the existing key across routine upgrades. Push the functions again after changing the issuer or the backend site URL.

Use Clerk IDs from that issuer in `KILN_SELF_HOST_USERS`. Keep `KILN_PILOT_USERS`, payment configuration and `KILN_BILLING_FREE_DEVELOPMENT` unset. Empty entries, malformed IDs and conflicting modes deny access. Check an allowed user and an unlisted user before inviting others. An account-site sign-in alone cannot authorize device enrollment.

### 3. Build and route the account and guest pages

In a clean build environment, provide `VITE_CLERK_PUBLISHABLE_KEY` from Clerk and the public addresses below. The website only needs public values. Anything named `VITE_*` can end up in browser code.

```sh
KILN_PUBLIC_BUILD=1 \
VITE_CONVEX_URL=https://api.example.com \
VITE_CONVEX_HTTP_URL=https://kiln.example.com \
npm run build:account
```

Serve `dist/account` at the account origin. If HTTP actions share this origin, apply these routing rules in order.

1. Proxy `/.well-known/jwks.json`, `/releases/part` and `/shares/part` to the Convex HTTP actions service. Preserve the method, query string, authorization and content headers, request body and response headers. Support preflight requests. Allow at least 4 MiB per part. Avoid redirects, caching and logging tokens or request bodies.
2. Serve `/share/` from `share/index.html` and `/assets/` from the built files. Keep the guest page free of injected scripts, analytics and sign-in code. Send the [guest security headers](KILN_CLOUD_SETUP.md#3-account-site).
3. Route the remaining account paths, including `/enroll?request=…`, to `index.html`. Keep the query string. The guest page and HTTP routes must take priority over this fallback.

For separate sites, send the first set of routes to the actions origin and host the static pages on the account origin. Set `KILN_ACCOUNT_SITE_URL` to the account origin for guest downloads. The guest page’s Content Security Policy permits connections only to the configured API and actions origins. Rebuild after changing either. Unrestricted links need no mail provider. See [guest sharing](KILN_CLOUD_SHARING.md) for optional email verification.

### 4. Build and check the desktop

To test from source, run `npm start` and use the connection steps above. To distribute a build with a default server, supply the matching public origins when building.

```sh
KILN_PUBLIC_BUILD=1 \
KILN_CLOUD_CONVEX_URL=https://api.example.com \
KILN_CLOUD_HTTP_URL=https://kiln.example.com \
KILN_CLOUD_ACCOUNT_URL=https://kiln.example.com \
npm run build
```

A runtime configuration replaces the whole build default. A partial or unsafe override disables that default. The installer needs no provider credentials. A public build keeps its host restrictions even when someone enters a server manually.

Verify a round trip with a harmless test skill. Run the [guided sync checks](KILN_CLOUD_SETUP.md#guided-sync-checks). For manual sync, publish an approved version on one machine, review and approve it on the second, then preview **Sync here**. Open an expiring guest link in a signed-out browser and revoke it. If enrollment works but transfers fail, check the actions origin and proxy rules before changing any keys. If adding a machine fails, check the Clerk issuer, user ID, protected storage and the device issuer’s public key endpoint.

Remote requests start off. Remote installs require verified signed releases on both machines. Running your own server does not change [release trust](KILN_CLOUD_RELEASE_TRUST.md). For operational checks, backups, data deletion and recovery, see [Cloud setup](KILN_CLOUD_SETUP.md), [operations](KILN_CLOUD_OPERATIONS.md) and [export](KILN_CLOUD_EXPORT.md).
