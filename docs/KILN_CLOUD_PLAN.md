# Kiln Cloud multi-machine sync design history

Original proposal based on Kiln 0.25.9 (`fcfe638`), reviewed 12 December 2026. For the current preview see the [self-managed deployment template](KILN_SELF_HOST.md) and [user guide](GUIDE.md#kiln-cloud). The public repository includes free self-managed sync. The hosted pilot is invitation-only and managed service operations are private.

**Keep the desktop app, CLI, GitHub publishing, machine reports and `kiln sync` free.** A private account library stays available when the original machine is off, shows which copies need attention and lets the owner request specific changes on trusted machines where the server permits requests.

**Use Clerk for people, Convex for shared state and encrypted files, and Kiln on each machine for all installation decisions.** Start with one owner, one hosted library and skills in personal locations. A new user should be able to start without GitHub. Teams, drafts in the cloud, unattended background daemons and project-folder installs can wait.

## The experience to build

1. On **Desktop**, choose **Machines → Add this machine**, sign in through the system browser, name it and select personal locations to report. Review the approved skills, included files, total size and preferences to share. Publish the selection. Nothing uploads just because someone signed in.
2. On **Laptop**, sign in to the same account, confirm the new device from Desktop or use the recovery key, then map local skill locations. Kiln shows the account library immediately after enrollment, including skills missing locally. The user can leave any skill or location out.
3. Choose **Sync here** on Laptop. Preview what will change for each selected location, review new revisions and confirm. Desktop can be asleep. Downloading a revision into Kiln and installing it into an agent folder are separate actions.
4. Later, from Desktop, choose **Sync selected on Laptop**. Laptop controls whether Desktop can make requests. It can require confirmation for each change. The sender sees progress, skipped entries with reasons and a retry action for failed entries only. Each success links to a verified result. Rollback stays on Laptop.

### Example after publishing `code-review`

| Location | Account version | Last observed | Action |
| --- | --- | --- | --- |
| Desktop · Claude | `8b32…` | `8b32…` | Up to date |
| Laptop · Agents | `8b32…` | `19ac…`, owned, unchanged | Request update |
| Laptop · Claude | `8b32…` | Edited outside Kiln | Compare on Laptop and keep or restore |
| Mini · Codex | `8b32…` | Offline, last seen yesterday | Skip now, offer sync when Mini returns |

A user can choose **Sync all eligible** after seeing the same preview. An intentionally omitted copy never counts as missing. An unknown or stale report never counts as a successful install.

## What to borrow from T3 Code

T3 Connect uses [Clerk, a relay for identity and connection setup, and a Cloudflare tunnel for ordinary traffic](https://github.com/pingdotgg/t3code/blob/64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff/docs/internals/06_t3-connect.md#L1-L6). Clients follow host-owned state and recover subscriptions on reconnect. Its [update flow](https://t3.codes/docs/updating) previews eligible hosts and sends a scoped operation to each. The [source review](T3_DEVICE_SYNC_RESEARCH.md) covers device proofs, one-way links, progress and replay. We found no continuous cross-host skill-folder replication in that release.

Borrow the preview, permissions and independent results. Kiln also needs durable copies of approved skills. Use outbound HTTPS and a live subscription from each running desktop to Kiln Cloud. A request goes from one named machine to another through our infrastructure. **Convex delivers the request through the recipient’s outbound connection.** Neither machine needs a listening port or public address.

## Where Kiln already helps

| Existing behavior | Work to do |
| --- | --- |
| [Setup](../apps/desktop/src/Setup.tsx) and [App](../apps/desktop/src/App.tsx) gate the desktop on [GitHub readiness](../packages/domain/workbench.ts#L1332-L1339). [Approval status](../apps/desktop/src/approval-status.ts) also assumes GitHub. | Separate “local library usable” from “GitHub connected” and “Cloud connected”. Keep Git actions gated on Git readiness. Show local approval and publication per destination independently. Offline or expired accounts retain a usable local library. |
| The [desktop flag](../apps/desktop/src/features.ts) disables multi-machine reporting. The [CLI](../apps/cli/main.ts#L97-L101) can already report and mark through Git. [FleetService](../packages/fleet/service.ts) combines reports with Git-backed wishes. | Reuse the [Machines view](../apps/desktop/src/Machines.tsx) and [comparison model](../packages/fleet/model.ts). Supply Cloud data independently. Simply enabling the flag would start Git reporting. Never turn Git marks, `installs.json` or a machine UUID into Cloud permission. |
| [Approval publishing](../packages/git/publish.ts) freezes a revision. [Privacy rules](../packages/domain/privacy.ts) exclude private material. [Exported approvals](REPOSITORY_FORMAT.md#machine-state) are historical evidence. | Share the snapshot checks. A Cloud publish references exactly one approved revision. Keep the Git queue and Cloud retries separate. A Cloud download never creates a trusted local approval. |
| [CLI sync](../packages/domain/router.ts#L174-L197) can pull, install newly approved items and update shared wishes. [DeploymentService](../packages/deployment/service.ts#L126-L183) already plans one exact revision, verifies ownership, journals writes and issues receipts. | Build remote requests on the exact-revision plan/apply path. Never remotely invoke `library.sync`, `skills.sync`, `installApproved` (selects latest), or the generic router. |

## Account and storage design

Use a small account website for Clerk sign-in, membership, access, recovery instructions and device revocation. Keep authentication pages out of Electron. The main process owns keys and the network session. The worker handles scans, comparisons, validation and deployment. The renderer sees validated display data and narrow user actions only. Retain [Electron's isolation and sender checks](https://www.electronjs.org/docs/latest/tutorial/security).

Place the account website in `apps/account`, server functions in `convex/` and the desktop integration in `packages/cloud/`. Keep the comparison logic in `packages/fleet/`. Give it the published manifest, desired locations and verified observations as inputs. The same comparison should drive the Machines table, the preview and the final eligibility check on the receiver. Use the existing `packages/protocol/` validators as a starting point for a separate, versioned Cloud format. Reject unknown operations and fields.

**Choose Convex for the first release.** Its [Node client](https://docs.convex.dev/client/javascript/overview) can subscribe to [changing query results](https://docs.convex.dev/realtime). [Atomic mutations](https://docs.convex.dev/database/advanced/occ) fit publishing against an expected version, admitting devices and claiming requests. This gives the TypeScript desktop a live Machines view without operating a separate WebSocket server. [Supabase Postgres with row security](https://supabase.com/docs/guides/database/postgres/row-level-security) and [Realtime](https://supabase.com/docs/guides/realtime/broadcast) is the alternative if team reporting, SQL access or database portability becomes the priority. Keep provider-specific code outside the comparison and deployment modules.

| Records | Purpose and access |
| --- | --- |
| `accounts`, `entitlements`, `devices` | Clerk issuer and subject map to one account. Store access status, device public keys, enrollment state, revocation generation, protocol version and server last-seen time. Separate presence updates from inventories. |
| `libraries`, `releases`, `heads`, `keyEnvelopes` | Immutable encrypted skill bundles and signed manifests, one current pointer or withdrawal per skill, versioned library keys wrapped for approved devices. Scope every lookup to the account and library. |
| `preferences`, `targets`, `reports` | Encrypted allowlisted preferences, selected skills per destination and encrypted observations. Only the reporting device can replace its inventory. Use opaque location IDs mapped locally. |
| `grants`, `requests`, `results`, `audit` | Destination-issued permissions, expiring operations, signed per-item results and minimal history. Index by recipient, state and expiry. Retain operation IDs through the retry window. Never upload full local receipts. |

The backend sees opaque routing IDs, grant type, device public keys, access metadata, sizes, status and timestamps. Encrypt display names, preferences, inventories, skill text, attachments and detailed requests and results on devices. State this distinction in the sharing preview. Use a user-chosen label instead of the system hostname. Exclude local credentials, browser profiles, paths, config files, MCP secrets, hooks, trial data, agent logs and session transcripts from sync. A user-authored skill may itself contain a secret. Show the file list and warn on likely secrets before upload.

Use [Convex file storage](https://docs.convex.dev/file-storage/upload-files) for ciphertext. [Convex documents are limited to 1 MB](https://docs.convex.dev/database/types), while [Kiln allows 25 MiB of attachments](../packages/protocol/limits.ts) and [Git reports can reach 2 MB](../packages/fleet/service.ts). Page inventories by generation and expose only completed generations. Reserve quota before upload, verify size, digest and ownership before publishing, and collect abandoned uploads. Serve private downloads through [authenticated HTTP actions](https://docs.convex.dev/file-storage/serve-files) so a copied storage URL cannot outlive access.

## Trust a machine separately from signing in

1. **Authenticate the person.** Use the [Clerk and Convex integration](https://docs.convex.dev/auth/clerk) for the website. Have Kiln open a fixed HTTPS enrollment page in the system browser. Bind a single-use, rate-limited, short-lived request to fresh device signing and encryption public keys. Show the account and a matching code on both screens. Let the desktop redeem the approved request only by proving possession of its private key. Never put a bearer credential in a link. Require [recent verification](https://clerk.com/docs/guides/secure/reverification) for enrollment or recovery. Sign-in alone cannot authorize installation.
2. **Admit the device.** The first machine establishes the library key and generates a high-entropy offline recovery key. Subsequent machines need an existing trusted device to verify the new key fingerprint on both screens and sign admission, or recovery with the saved key. Wrap the library key for each approved device. Store only a wrapped recovery copy online. Use reviewed libraries for authenticated encryption, [public-key wrapping](https://www.rfc-editor.org/rfc/rfc9180.html) and [signatures](https://doc.libsodium.org/public-key_cryptography/public-key_signatures). Have the protocol reviewed before accepting real user content.
3. **Authenticate each connection.** Exchange a signed single-use server challenge for a short-lived device session through a server-side issuer. Prototype [Convex custom JWT verification](https://docs.convex.dev/auth/advanced/custom-jwt) with a dedicated issuer, keys, algorithm and audience. Include the device ID and generation. Separate human and device permissions. [Check identity and membership](https://docs.convex.dev/auth/functions-auth), live device state, account, library and operation permissions on every query, mutation and file request. Ignore client assertions of ownership or paid status.
4. **Protect and revoke.** Use [OS-protected storage](https://www.electronjs.org/docs/latest/api/safe-storage) for local secrets. Refuse persistent enrollment on Linux with `basic_text` or without a secure store. Signing out locally stops subscriptions, clears device secrets and pending work, and preserves authored files. Revocation invalidates sessions, grants and pending requests, including on reconnect. Rotate library keys before publishing future content. A lost device may retain previously decrypted copies. Recovery without any trusted machine or recovery key means starting a new encrypted library from local copies. Support cannot decrypt the old one.

Treat a compromised account session, a compromised enrolled machine and a compromised relay as different risks. Pin approved keys at the receiver, authenticate the signed manifest and detect rollback against the last verified generation. The relay can delay or suppress messages. A compromised machine can read what it already has and exercise existing grants. Keep grants narrow and show a local **Disable remote requests** switch that works offline.

### Linked machines and access

This replaces the two fingerprint checks in step 2. They asked for confirmations on two computers before anything worked, and signing in again answered neither question people had: how do I finish, and what may this machine do?

- **Signing in links a machine.** A linked machine that is online wraps the library key for every new machine on the account. The new one pins the machine that handed it over. Each linked machine shows who joined.
- **Linking is not permission.** It lets a machine read the encrypted account library. Each machine keeps its own list of what every other one may do to it: **No access**, **Can view**, **Can change, ask me first** or **Can change**. New machines start at **Can view**. The list never leaves the machine, so neither another machine nor Kiln Cloud can raise its own access. It has a file of its own, so going back to 0.31 and updating again keeps it. If that file is lost or damaged, every machine drops to **Can view**. The exception is a file lost after 0.31 saved its settings again. That looks like a first update from 0.31, so the machines linked by then get **Can change**, as after any such update.
- **Who made a change counts, not who sent it.** Guided sync follows the signer of the release and of the assignment. A change by a machine without permission stays in the library and is listed as held back. If the author can't be established, the change is applied only when every linked machine may change this one. Otherwise it waits for the person. A change that was held back stays held back when its author is removed: only the person can let it in. Approving a version in its own review is that: it installs that exact version, whoever assigned or published it.
- **No access also covers reports.** All linked machines share the library key, so a report some may not read gets its own key, sealed to the machines that may.
- **Approval is a choice for the whole account.** Any linked machine can hand over the key, so all of them must follow the same rule. Each keeps the newest choice it has seen and carries it in its encrypted profile. On a tie the stricter one wins. A machine that can't read the profile of every machine it accepts, such as one that just woke up, links nobody by itself until it can, and asks the person if that lasts. A profile written with an older library key never turns approval off, because a removed machine may know that key. Recovering a library or starting a new one turns approval on, because the old choice can't be read any more. A choice far ahead of the one known here is ignored. Kiln Cloud can't read the choice, so it can't enforce it either: a machine that hasn't heard of it yet, or that is handing over the key at that moment, still links the new one. Kiln keeps telling the others until that works, and says so until then.

**The cost.** Without approval the keys of a new machine come from Kiln Cloud unchecked. Someone who can sign in to the account, or who controls the server, can add a machine that reads the library. They can't change another machine, and every linked machine shows the newcomer. Turning on approval brings back the comparison, as one short code on one machine. A machine that was off at that moment learns it from the others, so a server that holds their profiles back can keep it in the dark.

Kiln 0.31 and earlier never link by themselves and ignore access lists. They keep asking until they are updated.

## What “in sync” means

Keep three facts distinct for every skill. **Published** is the account's chosen revision. **Wanted** records where the user wants that skill. **Installed** is what a specific machine last verified on disk. A report can change the third fact only.

- **Publish.** Start with approved skills explicitly selected by the owner. Offer to publish future approvals for those skills. Freeze the portable snapshot, validate the bundle, recompute [Kiln's versioned revision hash](../packages/domain/content.ts) and sign its account, library, item ID, hash, prior version and ciphertext digest. Block publishing if scrubbing changes the approved identity. Save a cleaned draft for review. Publish only after the blob is complete and the prior version still matches.
- **Reconcile.** Join the account catalog with local items by library and stable item ID. Include account-only rows. A conflicting ID or destination name needs review. A signed withdrawal blocks new installs without deleting existing copies. Concurrent publishes preserve both candidates for comparison and explicit selection. A local draft always survives. Use the last common version for conflict detection, never device clocks.
- **Compare.** Verify both the revision identity and the digest of rendered files. A metadata-only edit can change a revision without changing installed bytes. Show it separately and avoid rewriting matching files. Offer first install for opted-in, empty locations and updates for clean, owned copies. Stop for missing mappings, renamed destinations, deliberate deletions, unmanaged folders, links, drift, withdrawn approval or incompatible clients. Show **Compare** and **Keep as draft** on the owning machine.
- **Reconnect.** Debounce change reports and refresh on startup, resume and after deployment. Use a separate expiring presence record. A new session fetches current state and outstanding requests. Reject old report generations. Queue immutable publishes locally with the expected previous version. On reconnect, verify that approval still holds before retrying a publish. Offline users can still edit locally. Waking up never triggers a delayed remote write.
- **Preferences.** Initially sync theme and distillation exclusions (`distillOff`) by opt-in, with per-field versions, conflict prompts and a local override. Merge into [local settings](../packages/domain/workbench.ts#L1139-L1152) without replacing unknown fields. Keep shortcut, startup, update source, model/provider choices, YouTube authentication, personal paths and all permissions local. Implemented: [KILN_CLOUD_PREFERENCES.md](KILN_CLOUD_PREFERENCES.md).

### Existing GitHub libraries

Offer a preview of selected approved revisions from one local library. Preserve its identity, receipts and draft history in place. GitHub retains its own publishing workflow. Only explicit Cloud publication changes the hosted version, and receiving a Cloud revision never auto-commits it to Git. Keep incoming snapshots in a private cache until the user imports or approves them. A conflicting local draft blocks promotion.

The [current approval route](../packages/domain/router.ts#L370-L374) queues a GitHub push. Split local review from publication for incoming Cloud items. Preserve [the exact-revision and evidence checks](../packages/domain/workbench.ts#L951-L968), require an explicit choice before publishing an imported item to another destination and prevent approval from echoing a release back to Cloud. Retain the current defaults for GitHub-only users.

## Remote requests

**Default to view only.** On Laptop, the owner can grant Desktop one-way access to request an inventory refresh or propose an exact install. Require confirmation on Laptop for new skills and revisions it has never approved. A separate opt-in can let Desktop update an unchanged Kiln-owned copy to a revision already approved on Laptop, for specific skills and locations, until an expiry. No reverse or transitive access.

1. **Preview on the sender.** Bind each operation to protocol version, account, library, sender and receiver key IDs, grant generation, operation ID, action, skill ID, exact revision, location ID, expected prior state, issue time and expiry. Encrypt private fields to the recipient, then sign the complete envelope using a versioned canonical encoding. One batch contains independent operations. Never send a path, command string or arbitrary router method.
2. **Deliver through Convex.** Check active membership, entitlement, target-issued grant, sender signature over the envelope, expiry and uniqueness. Deliver only to the named device via its subscription. Skip offline or stale devices. The receiving desktop must be running. A persistent “wanted” choice can prompt the user later, but it cannot trigger a deferred install.
3. **Decide locally.** Verify signature, target, scope, expiry and replay history. A refresh can only return the permitted inventory. For installs, also check the current published version and exact bundle. Show the sender, file diff including scripts, invocation changes and destination before asking for approval. Skills can influence future agent actions. A trusted publisher signature authenticates origin only. Record any explicit approval locally through the existing review flow. No remote approval, force, adoption, deletion, agent execution, shell, settings edit or app update.
4. **Apply once.** Obtain a fresh online claim that rechecks membership, grants, revocation and entitlement after any prompt. Recheck local policy, target mapping and disk state under the existing mutation lock at apply time. Persist the operation ID and plan ID before writing. Use [plan/apply](../packages/deployment/service.ts#L126-L183) and [journal recovery](../packages/deployment/service.ts#L683-L706). Abort on changed inputs or lost authorization before starting. If a write already started, finish or recover that journal.
5. **Report.** Show sent, awaiting confirmation, applying, verified, skipped, denied, expired or failed. Acknowledgment means received. Only show verified after re-reading the installed bytes and recording a receipt. Sign the result and refresh inventory. On lost acknowledgment, reconcile by operation ID and local receipt. Return the prior result for duplicates. Retry an expired or changed operation only from a fresh preview. Keep rollback and full audit details local.

Follow [OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html) and [bind approval to the exact action](https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html). Rate-limit enrollment, prompts, uploads and commands. Redact errors and log only IDs, times and outcome codes in hosted diagnostics.

**Optional direct network delivery.** If users need traffic to stay on a LAN or private network, add a second transport after the hosted path works. Require a separate opt-in on the receiver and mutually authenticate the paired keys. Carry the identical signed request, reuse the online authorization check and deduplicate by operation ID across both routes. Verify that a direct request after revocation fails and switching routes mid-request cannot install twice.

## Access and exit

Apply device and storage limits to each account. Only the server decides access. Signing in or returning from an external page never grants a machine permission.

- Enforce limits transactionally, including concurrent enrollments. Keep machine removal and deletion available when access ends.
- Allow export from a trusted device while it still has access. Allow immediate deletion with recent verification. Keep installations, local editing, GitHub sync and rollback independent of hosted access.

## Delivery order and release gates

| Phase | Implementation | Proof required to move on |
| --- | --- | --- |
| 0. Prove the design | Create a two-machine fixture using [the existing fleet tests](../tests/fleet.test.ts). Prototype Clerk enrollment, device sessions, key recovery, revocation on a live subscription and an encrypted maximum-size skill transfer. | A and B can decrypt an identical verified bundle. Another account cannot read it by ID. Revoking B blocks the next read even on an existing connection. |
| 1. Read-only Machines | Add the account website, Convex tables, [protocol](../packages/protocol/schema.ts) records, main-process credentials and Cloud adapter. Split setup readiness. Add account-only rows and per-device permissions to Machines. | A new laptop can enroll without GitHub. Two profiles see matching inventory, offline times and drift. Zero installs, Git report commits or unintended uploads. |
| 2. Manual sync beta | Add immutable publishing, withdrawals, settings, version conflicts, explicit import, local review, **Sync here**, export and recovery. | With A asleep, B fetches one selected revision, preserves a draft and an edited copy, verifies the install and rolls it back. A concurrent publish never loses work. |
| 3. Remote requests | Add one-way grants, signed requests, local consent, cancellation, receipt reconciliation, batch progress and revocation. Start with confirmation every time. Enable pre-authorized updates only after independent review. | B refuses unauthorized, replayed, expired, stale and revoked requests. A crash after writing but before acknowledgment produces one receipt and no second write. Other batch entries finish independently. |
| 4. Service evaluation | Exercise quotas, deletion, recovery drills, usage monitoring and separate switches for uploads and commands. | Verify access restrictions, export, restore and deletion. Test signed releases and authenticated updates on each supported platform. |

The [current downloads](../README.md#download) include an unsigned Windows installer and an unnotarized macOS app. Before enabling remote writes, sign the client and verify the update chain on each platform. Keep remote writes disabled where that check is unavailable.

For each phase run `npm run check`, `npm test` and `npm run test:desktop` for desktop changes. Add two isolated homes plus a third unrelated account, simulated disconnects and malicious fixtures. Cover links, path traversal, Windows name collisions, oversized bundles, untrusted approvals, a target changing during confirmation and account switching. Confirm the signed-out workflow makes no Kiln Cloud requests. Check logs and serialized records for private data. Test real packaged apps across operating systems before wider evaluation.

### First milestone

Demonstrate the same account on two isolated desktops, one approved skill and one edited copy. The second desktop sees the difference, previews the exact revision and leaves the edited files untouched. This checks manual sync independently of any remote write access.
