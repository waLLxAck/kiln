# Kiln Cloud guest sharing

A personal, expiring link shares one skill **without requiring the recipient to have a Kiln account**.
The person sharing needs a trusted machine with [publishing access](../convex/lib/policy.ts).
Recipients can use a browser or a signed-out Kiln desktop.

In the [hosted development pilot](GUIDE.md#kiln-cloud), use only synthetic, non-sensitive skills.
Anyone with the link can open the copy. Send it privately. Email restrictions are available only on other servers with email delivery enabled.

A link shares one exact, locally approved revision as an independent encrypted snapshot. It is not a release
([KILN_CLOUD_RELEASES.md](KILN_CLOUD_RELEASES.md)): it uses none of the account's keys, reads nothing from releases or inventories,
never updates, and is never published anywhere by itself.

Making a link leaves the local library's identity unchanged, including when an upload fails or is cancelled. A new
machine can send a guest link and still [join an existing account library](KILN_CLOUD_SYNC.md) afterward. The worker
checks the exact revision, approval, findings and preview digest again under the library lock. The guest mode of
`cloudLocal.freeze` returns only the validated authoring data to the main process and never creates a library identity.

| Part | File |
| --- | --- |
| Protocol shared by server, desktop and browser (link, snapshot, sealing, layout, email rules) | `packages/protocol/shares.ts`, `packages/protocol/share-link.ts` |
| File-name rules shared with bundles | `packages/domain/portable-paths.ts` (used by `packages/domain/portable.ts`) |
| Convex functions (owner: settings, begin, finish, abandon, list, revoke; guest: open, requestCode, verifyCode) | `convex/shares.ts` |
| Part upload (owner) and download (guest) over HTTP | `convex/shareHttp.ts` (routed in `convex/http.ts`) |
| Email codes through Resend | `convex/shareEmail.ts`, keys in `convex/lib/shareKeys.ts` |
| Clean-up every 5 minutes | `convex/shareMaintenance.ts` (scheduled in `convex/crons.ts`) |
| Tables | `convex/lib/shareTables.ts` (spread into `convex/schema.ts`) |
| Owner client | `packages/cloud/sharing.ts` |
| Guest client (desktop and browser) | `packages/cloud/share-guest.ts` |
| Desktop main process (`share.*` routes) | `apps/desktop/sharing.ts`, hooked in `apps/desktop/main.ts` |
| Desktop UI | `apps/desktop/src/Sharing.tsx` (Share dialog, Your links, Open a shared skill), `sharing.css` |
| Guest page | `apps/account/share/` (a separate entry of the account site, `apps/account/vite.config.ts`) |
| Tests | `tests/cloud-shares.test.ts`, `tests/desktop/share-links.spec.ts` (+ `share-backend.ts`), `tests/integration/share-page.test.ts` |

## Using it

### Sharing (desktop)

1. Open a skill and choose **Share**. The button is on every skill. Kiln shares the current revision if it is approved on this
   machine, otherwise the newest revision approved here, and says so when a newer draft exists. Imported approvals don't count.
2. The dialog shows exactly what goes: every file with its size and a **script** or **program** flag, the total size, who
   approved it, how agents may start it, and anything that looks private (tokens, keys, passwords, connection strings, home-folder
   paths, credential files) in SKILL.md, the files *and* the metadata (title, description, tags, source, licence). Findings must
   be acknowledged with a checkbox before a link can be made; the checkbox starts unticked again whenever the preview is
   reloaded.
   The details that travel with the files are listed one by one (**Title**, **Description**, **Tags**, **Licence**, **Source**).
   A web source is sent unless **Include the source address** is unticked; a source that isn't a web address is never sent, and
   the dialog says so. The dialog also names the Kiln Cloud account the link will belong to (masked, e.g. `d•••@example.com`).
3. Anything Kiln won't share is shown as a reason, with the fix:
   - not approved here: approve this exact revision first;
   - a file that holds credentials (`.env`, private SSH keys, `.npmrc`, `credentials.json`, `secrets.yaml`, key stores…),
     version-control or dependency folders, OS litter, a local path as its source: **Save a cleaned draft**, which leaves them out
     as a new draft to review and approve. Removing them silently would change what was approved;
   - unsafe names (`../`, reserved names, a file inside a folder called `SKILL.md`, names that collide on Windows or macOS).
4. Choose how long it works (**7 days, recommended**; 1, 3, 14 or 30 days) and who can open it: **Anyone with the link** or
   **Only this email address**. The second is unavailable when the deployment has no email provider.
5. The dialog says, before anything is made: anyone who gets the link can open it until it expires or is revoked; revoking stops
   it at once but copies people already saved stay with them; later changes to the skill are not shared.
6. **Create link and copy** makes the link in the main process and puts it on the clipboard there. The window only ever sees
   `https://<account site>/share/#••••••••`, the expiry and the restriction. **Copy again** works while Kiln keeps running with
   the same Kiln Cloud account, connection and library; the link is kept in memory only, never on disk (see
   [Sessions, libraries and late answers](#sessions-libraries-and-late-answers)).
7. Send the link only to the person it's for, over a channel you trust. Never paste it into an issue, a support request or
   anywhere public. Support never needs it. If it went somewhere it shouldn't, revoke it in **Your links** and share again.

Consent is a one-use token from the preview, bound to the item, the revision, its digest, the shared details (title, description,
tags, licence, source), the library, the Kiln Cloud session and this run of Kiln, and valid for 15 minutes. A changed library or
session, a later edit or a second click refuses (`PREVIEW_STALE`, "…Open Share again."); the dialog then reloads the preview
itself.

**Your links** lists every link made by any machine in the account. It is a tab in the Share dialog and also
**Settings → Export & recovery → Your share links…**, which works with no skill open, after the shared skill was deleted, and on a
plan that can no longer make links. Each row shows the title (from this machine's own note, if it made it), state (active,
expired, revoked, unavailable), restriction (masked recipient on the machine that made it), expiry, how often it was opened,
**Copy again** where possible, and **Revoke** with a confirmation that repeats what revoking doesn't do. **Working links** holds
every link that hasn't expired or been revoked, **unavailable** ones included (revoking them stops them coming back), however
many links the account made before. **Recently ended** holds the 50 latest expired or revoked links, by expiry; older ones are
summarised in one line. Revoking works on any plan and from any trusted machine of the account. Without a connection the list
says so and offers **Open Machines**.

Kiln never emails links, never shares anything by itself, and never shares later revisions.

### Opening a link (browser)

The link opens `/share/` on the account site, which needs no sign-in and loads nothing third-party. It:

- reads the secrets from the fragment and replaces the current history entry to clear the address bar before opening the link;
- asks Kiln Cloud what the link opens; for a restricted link, asks for the email address, then for the code from the email;
- downloads the encrypted parts, checks each part's size and SHA-256, decrypts and authenticates on the computer, and checks the
  snapshot strictly (every file's digest, every name);
- shows the skill as text only (SKILL.md, text files under 256 KB behind **Show**), flags files that can run, and never renders
  HTML, images or links from the skill;
- offers **Download for Kiln** (a `.kilnskill` file: the snapshot's canonical bytes), **Download as a folder (.zip)** (a skill
  folder with SKILL.md) and **Copy link for Kiln**.

Opening another link in the same tab starts over with that link. **Cancel** clears the page and stops the requests. To start
again after cancelling or refreshing, use the original link. Kiln does not put it in browser storage. **Copy link for Kiln**
places the full link on the clipboard, where other apps or clipboard history may keep it. Both download formats are unencrypted.
Anyone with the file can read it even after expiry or revocation.

### Opening a link (desktop)

- **Paste** a link anywhere in the main window (or drop it), or paste it into Capture: Kiln opens **Open a shared skill** instead
  of capturing it. A share link is never stored as a capture or note; the main process refuses any request that carries one
  (`SHARE_LINK_NOT_STORED`). The window hands the pasted text straight to the main process (`share.inspect`) and keeps only the
  opaque handle and the site it got back. The link field in the dialog is emptied once it holds a complete link.
- Or **Settings → Export & recovery → Open a shared skill…**: paste the link, **Paste from clipboard**, or **Open a .kilnskill
  file…** (downloaded from the share page; the same checks, no network).
- Reading a link makes no request. Kiln shows which site it is from and waits for **Open**. Only links from this Kiln's own
  configured Kiln Cloud are opened; others are refused with the advice to use a browser. A build without Kiln Cloud can't open
  links (but can open `.kilnskill` files).
- **Open** downloads and checks the snapshot as the browser does, asking for the email and code first for a restricted link.
- The preview shows title, description, source, licence, tags, how agents may start it, files that can run, findings, SKILL.md
  and text files. **Save as draft** checks the bytes again and adds an **unapproved draft with a new ID** to the collection
  **Shared with me**. Nothing else in the library changes: no approval, no install, no Git publication, no running anything, no
  link to the sender's library. Kiln Cloud sign-in, device trust and special permissions are not involved: receiving works the
  same signed out, signed in, or while the account changes.
- **Save as draft** works once per opened link, and only into the library that was in use when the skill was opened. Switching
  library closes every open shared skill. After saving, or if saving fails, open the link again to save another copy (for a
  restricted link that means a new code). While a step runs, a second request for the same skill is refused (`BUSY`).
- The main process drops the link secrets when the preview is ready. It keeps the preview for up to one hour from reading the
  link. Closing the dialog, saving or switching library releases the handle. Late replies, including handles returned by a
  clipboard read or file picker after the dialog closed, are discarded.

### Interrupted downloads and email confirmation

In either client, **Retry download** checks the link again and starts at the first part. No partial skill is shown, offered for
download or saved as a draft. Each network request has a one-minute timeout. The clients use local error messages and ignore
server-supplied text and log lines. A link that has expired or been revoked needs a new link from its sender.

A successful code exchange consumes that code. The browser tab or desktop main process keeps the resulting grant in memory for
this link until the download succeeds, the guest cancels, the link expires or the grant expires, whichever comes first. A grant
lasts at most an hour. The desktop's `share.verifyCode` returns only the handle and a verification status. The dialog then calls
`share.open`, including for retries. If confirmation lapses or Kiln Cloud rejects the grant, ask for a fresh code.

An email address stays fixed while sending or checking a code. **Use another address** clears the code field. A failed resend
leaves the code form usable. Cancelling stops further requests and ignores late results. It cannot recall email already
requested or undo a save the guest already confirmed.

### Sessions, libraries and late answers

Everything the desktop holds for sending belongs to one **owner binding**: the deployment, the account site, the account, this
machine's device record, the connection's generation (`CloudService.ownerSession().session`, which changes on connect, sign-out
and removal) and the connection object itself. Separately, received skills and consent belong to one **library** (its folder and
an epoch that `desktop.attach` advances).

- When the binding changes (another account, a reconnect, sign-out, the machine removed, another deployment), the main process
  drops every pending consent and every link kept for **Copy again**, before it answers anything else. It notices on CloudService's
  change event and again at the start of every `share.*` call.
- When the library changes, it drops consent and kept links and closes every open shared skill (wiping its secrets).
- Each piece of work captures the binding and library before its first wait and checks them after every wait: after the preview's
  scan, after the freeze, before the upload begins, around every part, before finishing, after finishing and before the
  clipboard. A late answer never shares, keeps or copies anything: a link that finished under a binding that's gone is revoked
  at once, best effort (`share.discarded` in the log), and the call refuses `PREVIEW_STALE`.
- **Copy again** checks the binding and library too; otherwise the kept link is deleted and the call refuses `LINK_NOT_KEPT`.
  So **Copy again** never puts account A's link on the clipboard after a switch to account B, after sign-out, or in another
  library. A late `share.list` answer for an old session is dropped as well.
- The window briefly handles a link the guest types or pastes. The main process never returns a link, a download grant or a
  device session to it. Every `share.*` call must come from the main window (`INVALID_SENDER` otherwise).
- The notes behind Your links' titles (`<private folder>/cloud/share-notes.json`, schema 2) are kept per owner: under a
  SHA-256 of the deployment, account and device, never in a shared pool. Account B never sees account A's titles or masked
  recipients on the same machine. Version 1 notes are ignored.

### Share links inside skills

A skill that holds a share link would hand whoever opened it a second, unrelated skill. So:

- **Sending** refuses a skill whose SKILL.md, files or shared details hold a share link, or a bare `k1.<capability>.<key>`
  secret without the address (`SHARE_LINK_INSIDE`, shown in the preview and checked again before freezing and uploading).
  Unticking the source doesn't help when the link is elsewhere.
- **Receiving** (from a link or a `.kilnskill` file) shows every text, detail and finding with such links replaced by
  `[private Kiln share link removed]`, and **Save as draft** refuses (`UNSAFE_FILES`) rather than store a skill with one.
- No `share.*` answer carries a link: every string in previews, lists and received skills passes through the same redaction.
- **A Kiln Cloud recovery key** is treated the same way, recognised by its bytes in SKILL.md, the details or any file, whatever
  its name ([KILN_CLOUD_RECOVERY.md](KILN_CLOUD_RECOVERY.md), "The key never travels in a skill"). Sending is blocked
  (`PRIVATE_MATERIAL`, with the existing cleaned draft as the way out), and a received skill holding one is listed with the
  reason and never saved (`UNSAFE_FILES`); what the window shows of it has the key replaced by `[Kiln Cloud recovery key removed]`.
- A chosen `.kilnskill` file is read once through one descriptor and never past the largest snapshot (`SHARE_TOO_LARGE`).

## Link and cryptography

A link is `https://<account site>/share/#k1.<capability>.<key>`:

- `capability` and `key` are independent 32-byte random values (canonical base64url, 43 characters). Both live only in the
  fragment, which browsers never send to a server.
- The **read capability** is what a guest shows Kiln Cloud. The server stores only `SHA-256("kiln-share/1 read\n" + capability)`
  and finds the link by it.
- The **key** never reaches Kiln Cloud in any form. The snapshot is sealed as
  `"KLSC" | 0x01 | salt (32) | nonce (12) | AES-256-GCM ciphertext | tag (16)`, with the AES key derived by HKDF-SHA256 from the
  link's key and the fresh salt, and the additional data binding the header and the capability's verifier. A ciphertext served
  under another link, a wrong key, or any changed byte fails one way (`SHARE_DECRYPT_FAILED`).
- The snapshot (`"KLSK" | 0x01 | u32 manifest length | canonical JSON manifest | file bytes`) holds title, description, tags,
  licence, source (only a web address; anything else is dropped), SKILL.md, files in code-unit order with size and SHA-256, and
  the time it was shared. Nothing about the account, library, item, revision, collection, approvals, machine or paths. Decoding
  refuses anything a correct encoder would not have written.
- Ciphertext travels and is stored in parts of 4 MiB (at most 12, 48 MiB), declared up front with their SHA-256s and an overall
  digest, and checked by the server on upload and by every receiver on download.

## What each party sees

| Party | Sees | Never sees |
| --- | --- | --- |
| Kiln Cloud (Convex) | the sender's account and machine, ciphertext, part sizes and digests, lifetime, state, timestamps and counts. Requests include the capability and, when applicable, an address, code or grant | the decryption key, full link, decrypted skill or title |
| The email provider (Resend) | the recipient's address, the code, the sender address configured by the operator, and the time | the link, the key, the skill, who shared it |
| The account site's host | that someone loaded `/share/` (the fragment is never sent) | anything about the link |
| Anyone with an unrestricted link | the skill | anything else in the sender's library or account |

Kiln Cloud processes the address when the sender adds the restriction and when a guest requests or verifies a code. The share
tables keep a keyed address fingerprint, verification attempts and expiry times, and verifiers for the capability, code and
grant. Scheduled delivery holds the address and code sealed with AES-GCM under a key derived from the deployment secret.
The email action decrypts those fields to send the message. Its failure logs omit them.

## Email restriction

- A restricted link answers nothing about its snapshot (no size, parts or digest) until the guest proves the address.
- **Email me a code** with the right address emails an eight-character one-time code (40 bits) that works for 10 minutes and
  allows 5 tries; a wrong address gets exactly the same answer and no email, so the page reveals nothing about who a link is for.
  The email holds only the code.
- A correct code earns a download grant (a random 32-byte value, kept by the server only as a verifier), valid for one hour and
  never past the link's expiry, for that link only. Revoking a link removes its codes and grants.
- Limits, all per link unless said: 10 code requests an hour (every request counts, matching or not), 5 codes sent an hour,
  one per minute to the same address, 30 tries an hour; 10 codes a day to one address across all links; 100 a day for one
  account's links.
- Codes are sent only on a guest's explicit request with a valid capability and the correct address: no open relay, no
  enumeration, no link in any email, never automatic.
- Without email settings the deployment can't make restricted links (`NOT_CONFIGURED`) or issue new codes. A still-valid grant
  can finish downloading. The link remains restricted.

## Policy

- Making a link: a **trusted** machine (`deviceAccess(…, 'trusted')`) of an account whose entitlement allows `publish`
  ([server access policy](../convex/lib/policy.ts)). Otherwise `PAYMENT_REQUIRED` or `DEVICE_NOT_TRUSTED`.
- Listing and revoking: any trusted machine of the account, even if publishing access has ended.
- Opening: anyone with the link. A link stops working (state **unavailable**, no reason given) when the machine that made it is
  removed or its account can no longer read from Kiln Cloud; it works again if that changes, until it expires.
- Expiry, revocation, the creating machine and the owner's access are checked on **every** request, every part included: a
  guest who already began a download can't fetch another part after revocation or expiry. Revocation always wins over expiry,
  so a revoked link never reads as merely expired.

## Limits and clean-up

| | |
| --- | --- |
| Snapshot | 48 MiB sealed, 25 MiB of files, 1000 files, SKILL.md 2 M characters |
| Lifetime | 1 hour to 30 days (the desktop offers 1, 3, 7, 14, 30 days) |
| Per account | 200 working links, 4 unfinished uploads, 1 GiB stored (`KILN_SHARE_QUOTA_BYTES` overrides) |
| Owner rates | 20 new links a minute and 120 part uploads a minute per machine |
| Guest rates | 120 opens and 1200 part downloads an hour per link |

Room is reserved when an upload begins, in the same transaction as the checks. Uploads must finish within an hour.

### Retention

| What | Deleted |
| --- | --- |
| Encrypted parts | at revocation, at expiry (sweep), or when an upload is abandoned or not finished within an hour |
| A link's record (state, counters, fingerprints) | 30 days after its expiry, revoked or not |
| Codes | after a correct try, after 5 wrong tries, when replaced, or 10 minutes after they were sent |
| Grants | at revocation, or after an hour (never past the link's expiry) |
| Orphaned part files (stored but never recorded) | after an hour, by the sweep's storage scan (only the share part content type; release parts are never touched) |
| The desktop's note of what it shared (title, masked recipient), kept per deployment, account and machine | `<private folder>/cloud/share-notes.json`, after 60 days, signed in or not |

Copies people saved are theirs: revoking or expiry doesn't reach them.

## Operator setup

Follow [the self-managed setup](KILN_SELF_HOST.md) and [account site requirements](KILN_CLOUD_SETUP.md#3-account-site).
Keep delivery credentials in the Convex environment. Only public origins and the Clerk publishable key belong in the site build.

1. **Account site URL.** Run `npx convex env set KILN_ACCOUNT_SITE_URL https://account.example.com` with your own origin. Links
   point there and the part download route allows CORS from exactly that origin.
2. **Email codes** (optional; without them only unrestricted links exist):
   - Verify a sending domain with Resend and create an API key with sending access only.
   - Set `RESEND_API_KEY` through the deployment’s secret settings. Keep it out of shell history and client variables.
   - `npx convex env set KILN_SHARE_EMAIL_FROM "Kiln <codes@example.com>"` (a sender on the verified domain).
   Both must be valid or codes stay off. Tests never contact Resend.
3. **Quota** (optional): `npx convex env set KILN_SHARE_QUOTA_BYTES 1073741824`.
4. **Deploy** (`npx convex deploy`): the tables, HTTP routes and the 5-minute sweep come with it.
5. **Build the account site** with `npm run build:account`, `VITE_CONVEX_URL` and, for a custom API, `VITE_CONVEX_HTTP_URL`. The build writes `share/index.html` with
   a Content-Security-Policy that allows scripts and styles from the site itself and connections only to the deployment
   API and HTTP actions origins (no images, fonts, frames, workers, forms; Trusted Types
   with no policy). Build again whenever the deployment URL changes.
6. **Host `/share/`**: serve `dist/account/share/index.html` at `/share/` (not the single-page fallback; `/share` may redirect
   to `/share/`, which keeps the fragment). Recommended headers for `/share/*`:
   - `Cache-Control: no-store`
   - `Referrer-Policy: no-referrer` (the page also sets it)
   - `X-Content-Type-Options: nosniff`
   - `Content-Security-Policy: frame-ancestors 'none'` (a meta tag can't set it), or `X-Frame-Options: DENY`
   - `Strict-Transport-Security` as for the rest of the site.
7. **Rotating `KILN_DEVICE_JWT_KEY`** also changes the keys guest sharing derives from it: restricted links made before stop
   accepting codes (they fail closed), and pending code emails are not sent. Unrestricted links are unaffected.

Use the same API, account and HTTP actions origins in [Machines or the desktop defaults](KILN_CLOUD_SETUP.md#4-desktop).
The desktop and page infer HTTP actions for standard Convex hosts and adjacent local ports. For custom API hosts supply
`KILN_CLOUD_HTTP_URL` on the desktop and the same origin in `VITE_CONVEX_HTTP_URL` on the site.

## Network activity and offline

- A signed-out desktop makes no request for sharing until someone explicitly chooses **Open** on a link (or the share page is
  opened in a browser). Reading, pasting or importing a `.kilnskill` file makes none. Guest requests go only to the configured
  deployment, over HTTPS, without credentials, cookies, referrer or redirects.
- Making, listing and revoking links needs a connection; nothing is queued while offline. Opening a link needs one; a saved draft
  or a downloaded `.kilnskill` file doesn't.
- A desktop that made a link remembers it for **Copy again** only until it quits, signs out, reconnects, switches account or
  switches library. Lost links can't be recovered (Kiln Cloud can't rebuild them): revoke and share again.

## Threat model and known gaps

- **Anyone holding an unrestricted link can open it** until expiry or revocation, and can keep what they saved. Restricting to an
  address adds proof of the inbox, not of the person.
- A compromised account site could serve a page that leaks the fragment; the CSP limits what the genuine page can reach, not what
  a replaced one does. Host it like the rest of the account site.
- The timing of a code request differs slightly when the address matches (one extra database write and a scheduled job); the
  answer is identical. Per-link limits bound probing to 10 guesses an hour.
- The email address passes through the deployment transiently (request, sealed delivery) and the email provider by design.
- Opens and downloads are counted per link, not per person; the owner sees counts, not who opened it.
- Revocation and expiry stop downloads from Kiln Cloud; they can't reach a copy already decrypted.
- The skill's own text may still hold something private that the scan doesn't recognise. The preview shows everything that goes.
- Share links are recognised in text as written. A link that is base64-encoded, compressed, split or stored in a UTF-16 file is not
  recognised, so it can travel or be saved.
- The browser shows the skill as received, including any links inside its text. Its downloads preserve that text. The desktop
  redacts embedded share links in the preview and refuses to save a skill containing one.
- A link that finishes after its session ended is revoked with the old connection, best effort. If that fails, it stays a working
  link with no title in Your links, where it can be revoked.
- **Recently ended** orders revoked links by their expiry, not by when they were revoked, and shows 50. Working links are always
  complete unless an account somehow holds more than the 200 allowed; the list then says it is incomplete (`truncated`).

## Tests

```sh
npx tsx --test tests/cloud-shares.test.ts                                 # protocol, safeguards, server, desktop module
KILN_SHARE_PAGE=1 npx tsx --test tests/integration/share-page.test.ts     # the built page in headless Chromium (opt-in)
npm run build && npx playwright test tests/desktop/share-links.spec.ts    # the renderer in Electron (needs a display or Xvfb)
```

`tests/cloud-sync.test.ts` exercises a failed upload, cancellation, sending and opening a working guest link, joining
the published library and sending again from the joined library.

`tests/cloud-shares.test.ts` runs the real Convex functions on convex-test with the owner and guest clients and the desktop's
share module on two isolated libraries: links and their parsing, strict snapshot decoding and sealing, the portable safeguards
(a file under `SKILL.md`, synthetic `_test_` keys and `whsec_` secrets, metadata findings, credential files and the cleaned
draft), what the server stores (no capability, key, link, contents, address or code anywhere, scheduled jobs included), tamper,
isolation between accounts and from releases, expiry and revocation on every part, removal of the creating machine, access
policy, email restriction (no enumeration, one email with only the code, attempts, cooldown, grants scoped to one link, never
fail open), limits and quota, consent binding, clipboard handling in main, no link in results, notes or logs, no network before
**Open**, refusal of other clouds, and saving an independent draft. The email provider is answered in the test; any other
outbound request fails it. It also replays the session and library cases with a controllable owner:

- a preview made with account A, then the owner switched to B in the same app and library: creating with A's token never
  reaches B's `shares:begin`; the same for a reconnect, a new session generation, sign-out and another library; **Copy again**
  after the owner disappears or changes writes nothing to the clipboard; notes are filed per deployment, account and machine
  (another machine of the account sees no titles), and a late list answer from A's session is never shown to B;
- answers held back and released late (preview scan, freeze, part token, part upload, finish, list) after a switch: nothing
  shared, kept, copied or listed, and a link finished late is revoked;
- receiving signed out and across an owner switch, saving once only and only into the library it was previewed in, a second save
  or a late answer refused, closed entries wiped;
- interrupted opens and parts after verification, stale and rejected grants, cancellation during verification or a multipart
  download, inconsistent server replies, oversized streams and guest transport privacy;
- share links (full and bare secrets) in SKILL.md, files and metadata refused when sending; redacted and refused when received
  from a link or a `.kilnskill` file;
- history churn: 260 ended links and 198 working ones, plus an unavailable one on an account without a plan. Every working link is
  listed and revocable, history stops at 50 and says older ones exist.

`tests/integration/share-page.test.ts` builds the account site, serves it, and bridges the page to convex-test as a deployment
would; Chromium may reach nothing else. It checks the page has no Clerk or third-party code and the built CSP; that the fragment
leaves the address bar; that skill HTML stays text and nothing runs; keyboard focus; both downloads; **Copy link for Kiln**; a
tampered part, failed resend, retry with the same grant, rejected grant, cancellation, another link in the same tab, a
320-pixel viewport, and revoked, incomplete and expired links. It checks the key stays local, the capability stays out of URLs,
only verification requests contain an address or code, and the page sends no referrer or cookies and leaves browser storage empty.

`tests/desktop/share-links.spec.ts` drives the built renderer in Electron against the real backend, share module and Convex
functions (`share-backend.ts`): Share from a skill's page, Your links and revoking, paste routing to **Open a shared skill**, no
request before **Open**, the received preview, **Save as draft** into **Shared with me** with no approval, the restricted flow
from Settings, a failed integrity check and retry without another code, a late reply after closing a dialog, a revoked link,
no `#k1.` in the page, no blocked network request, and no secret in logs. It also checks the
listed details and the owning account in the Share dialog, and **Settings → Your share links…** after the shared skill was deleted
and the plan lapsed: the stopped link is listed under Working links, revoked, and moves to Recently ended.
