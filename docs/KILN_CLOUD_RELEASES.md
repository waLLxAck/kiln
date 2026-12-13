# Kiln Cloud releases

Kiln Cloud phase 2 storage (docs/KILN_CLOUD_PLAN.md): immutable, end-to-end encrypted, signed copies of one approved skill
revision. A trusted desktop publishes them, and other trusted desktops of the same account list, verify, download and install
them. This document covers the server (Convex), the reusable desktop client, how to call both, key rotation, limits, the
threat model and the evidence so far.

| Part | File |
| --- | --- |
| Protocol shared byte for byte by server and desktop | `packages/protocol/releases.ts` |
| Convex functions (begin, publish, withdraw, resolve, rewrap, reads) | `convex/releases.ts` |
| Authenticated part upload and download over HTTP | `convex/releaseHttp.ts` (routed in `convex/http.ts`) |
| Clean-up (abandoned uploads, deleted releases, orphaned files) | `convex/releaseMaintenance.ts` (scheduled in `convex/crons.ts`) |
| Tables | `convex/lib/releaseTables.ts` (spread into `convex/schema.ts`) |
| Desktop client | `packages/cloud/releases.ts` (`ReleaseClient`) |
| Bundle sealing (separate work) | `packages/cloud/bundles.ts` (`sealBundle`, `openBundle`, `expectBundle`) |
| Tests | `tests/cloud-releases.test.ts` (convex-test), `tests/integration/releases-local.test.ts` (real local backend) |

The schema, http and crons hooks are one import and one spread or line each. Nothing else in phase 1 changed.

## What the server sees

For each release the server can read:
- the account
- an opaque library ID (`releaseLibraryId(accountId, libraryIdentity)`, a SHA-256)
- an opaque item key (`releaseItemKey(accountId, libraryIdentity, itemUuid)`, a SHA-256)
- a random 128-bit release ID, and the head state it was published against: the release it replaces (`prior`), the head's
  `seq` then (`priorSeq`) and whether that release was withdrawn (`priorWithdrawn`)
- the library key generation
- the ciphertext size and the SHA-256 of each 4 MiB part
- the author's device ID and the time

It never sees a skill name, title, item UUID, library identity or path, a revision hash, permissions, file names or contents.
It never holds a key that opens them either. The tests check this byte for byte against every stored document and every
stored file (see Evidence below).

There are no storage URLs. Convex never hands out a link to a part, and nothing in any URL is a credential. Parts move over
`PUT`/`GET /releases/part`, with the device's short session token only in the `Authorization: Bearer` header. Every request
is checked live, so a device removed a second ago is refused with a token that has not expired yet.

## Cryptography

Each release has its own random 32-byte **content key**. Everything about the release is encrypted under it:

1. **Bundle.** The desktop seals the bundle (`packages/cloud/bundles.ts`) with the content key, for the context
   `{ accountId, itemKey, releaseId, keyGeneration }` (`bundleContext(manifest)`). That ciphertext opens only as this release
   of this item in this account. The library key itself never seals a bundle.
2. **Revision record.** The exact revision identity is AES-256-GCM encrypted under the content key with domain-separated
   additional data (`releaseAad('revision', …)`), and goes in the manifest's `revision` field. It holds:
   - `schemaVersion`
   - library identity and item UUID
   - Kiln's revision hash and hash version
   - rendered digest
   - SKILL.md `name` and title

   A receiver can list what a release is without downloading the bundle.
3. **Wrapped content key.** The content key is wrapped (AES-256-GCM, 60 bytes) under the account's library key for one key
   generation (`releaseAad('content-key', …)`). A release carries one wrap per kept generation.

There are four signed statements, all `kiln-cloud/1\n<purpose>\n<canonical JSON>`, Ed25519 with strict verification:

| Purpose | Signed by | Covers |
| --- | --- | --- |
| `release.manifest` | the author | protocol 1, account, library, item key, release ID, prior, prior `seq`, prior withdrawn, key generation, `keyCheck` (commits to the content key), encrypted revision, size, part digests, ciphertext digest, author, time |
| `release.key` | whoever wraps (the author at publication; any trusted device when re-wrapping) | account, library, item key, release ID, generation, `keyCheck`, **the SHA-256 of the signed manifest statement**, the wrap's digest, signer |
| `release.withdraw` | a trusted device | account, library, item key, release ID, head `seq`, key generation, signer |
| `release.resolve` | a trusted device | account, library, item key, head `seq`, chosen release, dismissed candidates, key generation, signer |

The server checks every signature against the **calling device's** registered key. Desktops check them against their **own**
pins (`packages/cloud/trust.ts`) and never trust a key the server lists.

`withdraw` and `resolve` name the head's `seq`, which goes up by one on every change. A replayed or stale statement is refused.

### Verification on the desktop (`verifyRelease`, `verifyHead`)

A release is accepted only when all of these hold:
- The manifest is well formed and names this account, library, item and release.
- **One of these:**
  - its author is a device this desktop accepts, and the author's signature verifies, **or**
  - the author is unknown to this desktop, and a wrap signed by a device it accepts names exactly this manifest. This is the
    **vouch**: an accepted device that re-wrapped the release attests that it verified it.

An author this desktop knows, pinned or remembered as removed, must have signed the manifest itself. So a removed device
can't be vouched into a key generation newer than the newest one it held. A wrap is used only if an accepted device signed
it for exactly this manifest, and only if it opens to a key matching the author's `keyCheck`.

A device that was removed still counts for the key generations it may have held (`signerAccepted`). What it signed while
trusted stays valid; nothing it signs for a newer generation does.

When downloading, every part is checked against its signed SHA-256, and the whole ciphertext against the signed digest,
before anything is returned.

`verifyHead` keeps a per-item `HeadMark` (`seq`, tip, withdrawn, superseded releases) in a `HeadMemory`. It flags a
**rollback**, and then offers nothing, when the server serves any of these:
- a lower `seq`
- a different state at the same `seq`
- a release this desktop saw superseded coming back as tip, unless a resolution signed after the remembered state explains it
- a withdrawal disappearing

A withdrawal blocks installs even when its signature can't be verified (fail-safe). `withdrawalVerified` says whether it
was verified.

A tip counts as current only when **signed data explains it** (`VerifiedHead.explained`). The server keeps the head, so a
relay could otherwise promote a waiting candidate, replay an old resolution or serve a state that no sequence of signed
statements produces. Every change adds one to `seq`, so a head must add up:
- **Without a resolution:** `seq` = the tip's signed `priorSeq` + 1, plus one per waiting candidate, plus one if withdrawn.
  A candidate is never current without a signed choice.
- **With a resolution** (verified, signed by an accepted device, naming this tip): `seq` lies between the resolution's `seq` + 1
  (+ 1 if withdrawn since) and that plus the number of waiting candidates. An unverified or replayed resolution explains nothing.
- **A withdrawal** must name a `seq` at or after the point the tip became current.

The memory chain is checked too: a tip that changed since the remembered state needs a signed resolution at or after the
remembered `seq` (and, at the same `seq`, a release this desktop saw waiting), or a signed `priorSeq` at or after it (and, at
the same `seq`, exactly the remembered prior state). Malformed saved memory is dropped entry by entry, never treated as current,
and only explained heads are remembered. A fresh device without memory can't tell a consistent forked history from the real
one (see Threat model).

## Heads, concurrent publications and withdrawals

Each item has one head (`releaseHeads`) with these fields:
- `tip`
- `withdrawn`, plus the signed `withdrawal`
- the signed `resolution`, if any
- `candidates` (at most 8)
- `history` (the 3 newest superseded releases)
- `seq`

Publication never overwrites anything:
- **Current.** If the manifest's signed prior state is exactly the head now (`prior` is the tip, `priorSeq` is the head's
  `seq`, `priorWithdrawn` matches) and no candidates are waiting, the new release becomes the tip and the old tip moves to
  history. Comparing the tip alone is not enough: a publication prepared before a withdrawal, or before a resolution that kept
  the same tip, would otherwise undo it.
- **Candidate.** Otherwise, for example when two desktops published against the same tip at once (Convex serializes the two
  mutations), the later one waits as a candidate. The head shows `conflict: true`.

  A ninth waiting candidate is refused with `CONFLICT` until the person chooses.
- **Resolve.** `resolve(head, choose, dismiss)` is the person's explicit, signed choice. `choose` (the tip or a candidate)
  becomes current. Dismissed candidates go to history and the rest keep waiting. Choosing the withdrawn tip reinstates it.
- **Withdraw.** `withdraw(head)` signs a withdrawal of the current tip. It is no longer offered for new installs, but it stays
  stored and readable. Installed copies stay in place; whether to remove them is a desktop decision. Only a publication whose
  signed prior state names the withdrawn head (the desktop asks the person to confirm replacing the withdrawal) or an explicit
  resolve replaces it; anything prepared before the withdrawal waits as a candidate.
- **History.** Superseded releases beyond the kept 3 are marked `deleting`, and the sweep deletes their files.

## Using it from the desktop (main process)

`ReleaseClient` takes callbacks, so it works with `CloudService`'s live connection without changing it:

```ts
import { ReleaseClient, MapHeadMemory, releaseHttp, convexSiteUrl } from '../../packages/cloud/releases';
import { releaseLibraryId, releaseItemKey } from '../../packages/protocol/releases';
import { sealBundle, openBundle, expectBundle } from '../../packages/cloud/bundles';

const releases = new ReleaseClient({
  transport,                                    // the CloudService's CloudTransport (same WebSocket, same device session)
  http: releaseHttp(convexSiteUrl(convexUrl)!,  // https://<name>.convex.site for a *.convex.cloud URL; else configure it
    async () => currentSessionToken()),         // the token the live connection is using right now
  device: () => ({ accountId, deviceId, signing }),   // this device's Ed25519 key pair from the vault
  keys: generation => libraryKeys.get(generation),    // { key, encrypt }: encrypt is false for a generation a removed device may know
  keyGeneration: () => me.keyGeneration,              // from devices:me
  trust: () => ({ accountId, pins, removed }),        // the trust record (packages/cloud/trust.ts)
  memory: MapHeadMemory.from(saved),                  // persist memory.toJSON() with the Cloud settings
});
```

In the desktop this is `packages/cloud/sync.ts` (docs/KILN_CLOUD_SYNC.md): it builds the client from `CloudService`'s
`ownerSession()` (the live transport and current device session) and `libraryAccess()` (device, keys, generation, trust), and
keeps the head memory in its private per-deployment, per-account store.

**Publish** one approved revision:

```ts
const library = releaseLibraryId(accountId, libraryIdentity);       // libraryIdentity: domain/library-identity.ts
const itemKey = releaseItemKey(accountId, libraryIdentity, item.id);
const prepared = releases.prepare({ library, itemKey });            // fresh content key + release ID under the current generation
const ciphertext = sealBundle(bundle, prepared.contentKey, prepared.context);
const revision = { schemaVersion: 1, library: libraryIdentity, item: item.id, revision: bundle.revision,
  hashVersion: bundle.hashVersion, rendered: bundle.rendered, name: bundle.name, title: bundle.authoring.title };
const head = await releases.head(library, itemKey);
const prior = priorOf(head);          // { releaseId, seq, withdrawn } as seen now (NO_PRIOR without a head); null after a rollback
const { state } = await releases.publish(prepared, { ciphertext, revision, prior: prior! });
// state: 'current', or 'candidate' when the head changed since `prior` was read (another desktop published, withdrew or chose)
```

Take `prior` when the person previews and keep it with the queued publication: a retry names the same head, so whatever
changed meanwhile turns it into a candidate instead of overwriting it. `publish` refuses a revision record that isn't bound to
this account's `library` and `itemKey` (`revisionBound`), and `openRevision` returns nothing for one that isn't.

`publish` does all of this:
- reserves the bytes (`begin`) and sends each 4 MiB part, retrying network errors, 429 and 5xx with backoff
- publishes once every part is stored and checked
- if the publish answer was lost, recovers it by reading the release back and checking it is this device's own
- abandons the upload on any failure

It refuses to publish a bundle sealed under a key generation that changed meanwhile (`NO_KEY`). In that case, seal again.

**List and watch:**
- `releases.heads(library)` returns verified heads.
- `releases.watch(library, onHeads, onError)` subscribes to the library's change counter (`releases:feed`) and lists again
  on every change. `onError` receives `DEVICE_REVOKED` the moment the device is removed. The returned stop function is safe
  to call twice.

Offer `head.current` only. It is `null` when the item is withdrawn, rolled back or unverified. Show `head.conflict` with
`head.tip` and `head.candidates`, whose decrypted `revision` records name and date each one.

**Install:**

```ts
const d = await releases.download(head.current!);       // every part verified
const opened = expectBundle(openBundle(d.ciphertext, d.contentKey, d.context), d.revision);
```

The other calls:
- `releases.libraries()` returns the account's library IDs, change counters and last changes. When the recent list fills
  its 100 slots, the client pages through `releases:libraries` by library ID and sorts the complete list by last change.
- `releases.discover()`: for a library without a Kiln Cloud identity yet, the account's libraries this device can open. For each,
  it verifies the first readable revision and accepts it only when `releaseLibraryId(accountId, revision.library)` is the listed
  ID, so a new machine finds the account library without knowing any ID beforehand and the server can't substitute another.
- `releases.published({ library, itemKey, releaseId })`: one release, verified and its revision record opened, without
  downloading parts (history, and recovering a publication whose answer was lost).
- `releases.withdraw(head)`
- `releases.resolve(head, choose, dismiss)`
- `releases.usage()`: stored, reserved, releases, uploads and allowance
- `releases.rewrap()`: see below
- `releases.abandon(uploadId)`: returns false when there was nothing to give up

Errors are `ReleaseError`s with a `code`:
- Kiln's server codes: `DEVICE_REVOKED`, `CONFLICT`, `NOT_FOUND`, `LIMIT_REACHED`, `RATE_LIMITED`, …
- `NO_KEY`
- `UNVERIFIED`: a check failed, and nothing from that answer was used
- `UNAVAILABLE`: safe to retry

Use the account-bound `releaseItemKey` (64 hex) for item keys. `packages/cloud/bundles.ts` `bundleItemKey` (32 hex) is
accepted too, but it is the same in every account.

## Key rotation and re-wrapping

Removing a device sets `rotationNeeded` (phase 1). From then on the server refuses every write that would encrypt under the
current key, because the removed device may know it:
- `begin` and `publish`
- `rewrap`

Each is refused with `CONFLICT`. Withdrawals and choices are signatures, not encryption, and still work.

Then:

1. A trusted desktop renews the library key for the remaining holders (`devices:rotate`, phase 1). Generation *g+1* is
   created and `rotationNeeded` clears.
2. That desktop, or any trusted desktop holding an older key, calls `releases.rewrap()`:
   - It pages through `releases:stale` (releases with no wrap at the current generation).
   - It verifies each one and opens its content key with the newest key it holds.
   - It wraps the content key again under *g+1*, signs `release.key` for exactly that manifest, and sends up to 50 per call.

   Only the 60-byte wraps change: no bundle is downloaded, re-encrypted or uploaded. Wraps older than 5 generations are
   dropped (`keptKeyGenerations`, like the library key envelopes). `rewrap` returns `{ rewrapped, unreadable }`.
   `unreadable` counts releases this desktop can't open, which another holder may be able to.
3. A desktop admitted later receives only the current generation. It reads every older release through the re-wraps. Thanks
   to the vouch in each re-wrap, that includes releases by devices removed before it joined.

**When to call it:** right after a rotation completes, and at startup or reconnect whenever `releases:stale` is not empty.
The call is idempotent.

**Limits of this scheme:**
- If every device that held an older key is gone before re-wrapping, the releases only wrapped under that key can't be
  opened by anyone. The library still has the skills, so they can be published again.
- A brand-new library key (`devices:establish` after losing every key holder) strands all earlier releases the same way.

## Limits and clean-up

| Limit | Value | Why |
| --- | --- | --- |
| Part size | 4 MiB | One Convex file, one HTTP request; well under HTTP actions' 20 MB request/response limit and action memory |
| Release size | 1 B – 64 MiB (16 parts) | Kiln's largest item, 2,000,000 characters plus 25 MiB of attachments in base64, seals to under 42 MB |
| Storage per account | 2 GiB, or `KILN_RELEASE_QUOTA_BYTES` | Published **and reserved** bytes count, so parallel uploads can't overfill it |
| Releases per account | 20,000 | |
| Open uploads per account | 8 | Each holds a reservation |
| Upload lifetime | 2 h | Then the sweep deletes its parts and frees the reservation |
| Candidates per item | 8 | |
| Superseded kept per item | 3 | |
| Rate limits per device | 60 begins, 240 part writes, 1,200 part reads per minute | Same `rateLimit` as phase 1 |
| Heads per page | 50 (max 100) | |

No function reads or writes a large body:
- Mutations see only digests and IDs.
- The HTTP actions handle one part at a time.
- The server verifies stored parts against Convex's own `_storage` record of each file's SHA-256 and size, so no bytes are
  read twice.

Every document stays far below 1 MB: a manifest has at most 16 part digests, a 2,048-character revision record and at most
5 wraps.

**Clean-up** (`releaseMaintenance:sweep`, every 5 minutes; each run is bounded and schedules itself again while a backlog
remains) deletes:
- abandoned uploads, with their parts and reservations
- releases marked `deleting`, with their parts, records and stored bytes
- orphaned part files: stored but never recorded because the route stopped in between. Only files with the release content
  type, unreferenced and over an hour old are deleted. A cursor means each file is looked at once.

`releases:abandon` frees an upload at once.

## Threat model and known gaps

The design assumes the server, or anyone who can read its database and storage, is curious or malicious. It can:
- **Withhold, delay or delete.** Availability is not protected.
- **Serve old state to a desktop that never saw newer state.** Rollback detection is per desktop and starts at its first
  listing. The server can also show different desktops different heads; there is no cross-device transparency log.
- **Learn metadata:** how many items have releases, their sizes, timing, which device published, conflicts and withdrawals.
- **Link item keys** for someone who knows the account ID, the library identity (a library on GitHub exposes its
  repository ID) and the item UUID. `releaseItemKey` is account-bound and uses random item UUIDs, so it is not linkable
  across accounts.

There are also gaps on the desktop side:
- **Vouch from a stale desktop.** A vouch from a trusted desktop that had not yet learned of a removal is accepted for an
  author the reader never knew. This is narrow: it also needs the server to insert a release the removed device signed
  after removal.
- **Protocol review.** The protocol has not had an external review.
- **Not verified live.** Nothing was verified against hosted Convex or a live Clerk instance (no hosted project, no live
  credentials). The local backend binary is precompiled-2026-11-30. The hosted 20 MB HTTP action limit is taken from
  Convex's documentation.
- **Desktop wiring and UI** are in `packages/cloud/sync.ts` and Machines → Skills in Kiln Cloud (docs/KILN_CLOUD_SYNC.md):
  `CloudService` accessors, `HeadMemory` persisted per deployment, account and library, `rewrap` once per key generation, and
  the publish, review, install, conflict, withdraw, history and export UI.
- **A fresh device has no memory.** It can't tell a consistent forked history from the real one; rollback detection starts at
  its first listing.
- **Quota is per deployment.** It is one environment setting, not per plan.

## Running the tests

```sh
npx tsx --test --test-timeout=300000 tests/cloud-releases.test.ts       # convex-test, ~20 s
npm run test:cloud                                                       # every cloud test
KILN_CLOUD_LOCAL=1 node tests/integration/run-releases-local.mjs         # real local backend, opt-in, ~25 s after the first push
```

The integration test uses `tests/integration/cloud-local-backend.ts` as is. It runs on a disposable copy of `convex/` and
`packages/protocol`, a throwaway local backend and a stand-in Clerk issuer on loopback. On Linux, the runner runs it inside
a private network namespace whose only interface is loopback. It needs no account, credential or network.

`convex/_generated` was regenerated the same way: push a temporary copy to a throwaway local backend and copy back what
drifted. The integration test fails if the checked-in code generation doesn't match.

## Evidence (2026-12-12)

`tests/cloud-releases.test.ts` (convex-test, real Convex functions and convex-test's file storage), 9 of 9 passing:

- **Protocol.** The layout, digests, statements and their domain separation are fixed.
- **25 MiB round trip.** A publishes a 25 MiB bundle in 7 parts; B, not connected meanwhile, lists, verifies and opens the
  identical bytes. B makes exactly one authenticated request per part. Usage matches to the byte. No secret appears in any
  document or stored file: name, title, item UUID, library identity, revision hash, rendered digest or content key. No URL or
  token appears in any release document.
- **Another account.** It can't read, list, download, withdraw, resolve, re-wrap or upload into a release by its ID. This
  holds for its trusted devices, its pending devices and a person signed in to the account site.
- **Revoked live device.**
  - Its open subscription fails with `DEVICE_REVOKED`, and its unexpired token is refused by queries, downloads and the
    HTTP route (401).
  - Its publishes are refused.
  - Until rotation, nothing is encrypted under the old key: uploads, re-wraps and stale-generation `begin` calls are all
    refused, and a bundle sealed before the rotation is refused (`NO_KEY`).
  - After rotation and `rewrap` (3 of 3 releases, no part stored again), the desk reads everything with only the new key.
  - A desk admitted afterwards, holding only generation 2 and never knowing B, verifies and opens B's release through the
    vouch.
  - Adversarial vouches are refused: a wrap kept beside an altered manifest, and a known-removed author pushed into
    generation 2.
- **Withdrawal.** It blocks installs without deleting; stale or replayed withdrawals are refused; a new publication
  replaces it.
- **Concurrent publication.** Both releases are kept, one as a candidate. An explicit signed choice resolves them, stale
  choices are refused, and the history keeps everything. The candidate cap and the deletion of releases past the kept
  history through the sweep are covered too.
- **Upload checks.** These are refused:
  - a bad layout
  - a flipped, short, misplaced or out-of-range part
  - a manifest signature by another device, a key signature by another device
  - a mismatched size, digest, item, author, generation, prior or protocol
  - publishing twice, or a part after publication

  Also covered:
  - the quota, with reserved bytes counted, set through the environment variable
  - the open-upload cap
  - an abandoned upload expired by the sweep, with its reservation freed
  - an orphaned part file deleted after an hour while an unrelated file stays
- **Forgeries.** The desktop accepts nothing the server can forge: substituted authors, swapped or re-signed keys, altered
  parts, another item or library, and rollbacks.
- **Interop.** A real 25 MiB bundle sealed by `packages/cloud/bundles.ts` round-trips and opens as exactly the published
  revision. Other contexts and the library key don't open it.

`tests/integration/releases-local.test.ts` on the real local backend, 12 of 12 passing inside a private network
namespace. Excerpt:

```
✔ the checked-in convex/_generated matches what Convex 1.51 generates for convex/ (releases included)
✔ three desktops enroll through the account site: two of one account, mutually admitted, and another account
✔ the laptop subscribes; the desk publishes a 25 MiB bundle sealed by bundles.ts in 4 MiB parts over authenticated HTTP
✔ the laptop downloads every part, verifies it and opens exactly the published bundle
✔ the HTTP routes take the session only in the Authorization header and never hand out a storage URL
✔ the server holds only ciphertext: no name, title, item, library, revision, content key or URL in any document or stored file
✔ another account can't read, list, download or upload into the release by its ID
✔ two desktops publish over the same release at once: one is current, the other waits as a candidate, an explicit signed choice resolves it
✔ a signed withdrawal reaches the live listing: nothing is offered for a new install, the release stays stored
✔ removing the laptop on the account site ends its live subscription, its unexpired session and its writes
✔ until the desk renews the key nothing new is encrypted under the one the laptop knew; re-wrapping keeps every release readable
ℹ published 25.0 MiB in 7 parts in 2.2 s
ℹ downloaded and verified in 0.9 s
ℹ the laptop's subscription failed with DEVICE_REVOKED
```

It exercises what convex-test can't:
- Convex's real `_storage` SHA-256 and size checks
- 4 MiB HTTP action bodies through the real router
- device tokens verified by Convex through the deployment's JWKS
- live queries over a WebSocket updating, then failing on revocation
- a scan of the backend's storage folder for plaintext
- the vouch on a desktop admitted after the removal
