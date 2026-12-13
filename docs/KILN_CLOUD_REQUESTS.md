# Kiln Cloud remote requests

Kiln Cloud phase 3 (docs/KILN_CLOUD_PLAN.md, "Remote requests"). One trusted desktop of an account (the **sender**, say Desk) asks another (the **target**, say Laptop) to:

- refresh its shared inventory, or
- install one exact published skill revision into one personal location.

The target allows this only for that sender, through a one-way, expiring, revocable **grant** it signed itself. The person at the target confirms every request. Convex only relays: it holds signed statements, sealed details it can't read, digests, coarse states and times.

This document covers the protocol, the Convex relay, the desktop's main-process client, the Machines interface and local authorization checks, limits, the threat model and the evidence.

| Part | File |
| --- | --- |
| Protocol shared byte for byte by server and desktop | `packages/protocol/requests.ts` |
| Convex functions (leases, grants, send, cancel, inbox, receive, claim, authorize, complete, reads) | `convex/requests.ts` |
| Tables, end-of-request helper, removal and reset hooks | `convex/lib/requestTables.ts` (spread into `convex/schema.ts`) |
| Clean-up (expiry, lapsed leases, expired grants, purge) | `convex/requestMaintenance.ts` (every minute, `convex/crons.ts`) |
| Desktop client (main process only) | `packages/cloud/requests.ts` (`RequestClient`, `RequestLedger`) |
| Desktop coordination, encrypted state, preview | `packages/cloud/remote.ts`, `remote-store.ts`, `remote-inventory.ts` |
| Machines and foreground confirmation | `apps/desktop/src/Remote.tsx`, `apps/desktop/remote-dialogs.ts` |
| Worker, write gate and recovery | [Local operations](KILN_CLOUD_OPERATIONS.md) |
| Tests | `tests/cloud-requests.test.ts`, `tests/cloud-remote.test.ts`, `tests/desktop/cloud-remote.spec.ts`, `tests/integration/requests-local.test.ts` |

Hooks into shared files are one import plus one call or spread each:

- `convex/schema.ts` spreads `requestTables`.
- `convex/crons.ts` runs the sweep.
- `convex/lib/access.ts` `removeDevice` calls `dropDeviceRequests`.
- `convex/recovery.ts` `reset` calls `dropLibraryRequests`.
- `convex/lifecycle.ts` lists the three tables in `HOSTED_DATA`, adds an account-deletion step `remote requests`, and adds a check.
- `convex/_generated/api.d.ts` has the new modules.

The [server policy](../convex/lib/policy.ts) checks `request.send` and `request.run` against the `request` capability and the `commands` switch. The hosted pilot keeps this switch paused.

## What can be asked, and what never

| Action | What the target does after the person confirms |
| --- | --- |
| `inventory.refresh` | Reports its shared inventory again (data it already opted in to share), and answers with the new inventory generation. |
| `skill.install` | Installs or updates exactly one published release, one revision record (library, item, revision hash, rendered digest), in one location. The location is one of `agents`, `claude`, `codex` or `copilot` (= `skillLocations`). |

Nothing else exists. There are:

- no paths, commands, router methods or settings;
- no deletion, adoption, approval, rollback or "force";
- no project installs, and no updates of edited or unmanaged copies.

The protocol has no field to carry them: the server's validators and the client's strict schemas both refuse unknown fields and old protocol versions. A request that names something else is refused before it is stored.

**Default: view only.** Without a grant, a machine can't be asked anything. A grant is:

- issued on the target, to exactly one sender;
- one-way: it never lets the target ask the sender anything;
- for a lifetime between 10 minutes and 30 days (default 7 days);
- for a chosen set of actions;
- optionally restricted to some published items and some locations (installs only).

A newer grant to the same sender replaces the older one at once. The target can revoke a grant at any time, including offline (below). Confirmation is required every time. Pre-authorized updates are not implemented.

## What the server sees

Per grant, the server sees:

- the account;
- the target and sender device IDs, and their key IDs;
- a random grant ID and its generation;
- the actions;
- **keyed digests** of the allowed items and locations;
- the scope key sealed to the sender (48 bytes of ciphertext);
- the issue and expiry times;
- the target's signature.

Per request, the server sees:

- the account and library epoch;
- random op and batch IDs;
- the sender, the target and their key IDs;
- the target's connection lease ID;
- the grant ID and its generation;
- the action;
- keyed digests of the item, the location and the expected prior state;
- the digest of the sealed details, and the sealed details themselves (HPKE ciphertext, at most 4096 base64url characters);
- the issue and expiry times;
- the sender's signature;
- the coarse state and end reason;
- the signed result: an outcome code, the digest of the sealed result details, the sealed result details, and the target's signature.

It never sees:

- a skill name, title, library identity or item UUID;
- a release ID, revision hash or rendered digest;
- a location name;
- a receipt, a reason, an inventory generation, or a path.

It never holds a key that opens them. Its digests are HMAC-SHA256 under a 32-byte random **scope key** per grant. The target makes the key and seals it to the sender, so the server can check restrictions without learning which items or locations they name. Plain digests of four location names, by contrast, could be inverted.

The relay logs nothing. Its refusals are short fixed messages and codes. Usage counters hold only coarse metric names (`request.sent`, `request.claimed`, `request.installed`, and so on).

## Protocol

Statements are signed with Ed25519, using the same canonical encoding as the rest of Kiln Cloud: `kiln-cloud/1\n<purpose>\n<canonical JSON>`. Verification is strict RFC 8032 (`zip215: false`). There are three purposes:

- `request.grant` (`GrantStatement`), signed by the target. It binds:
  - `protocol`, `accountId`, `libraryEpoch`;
  - `grantId`, `generation`;
  - `target`, `targetKeyId`, `sender`, `senderKeyId`;
  - `actions` (sorted, unique);
  - `items` and `locations` (sorted scope digests, or null for any);
  - `sealed` (the digest of the sealed scope key);
  - `issuedAt`, `expiresAt`.
- `request.envelope` (`RequestEnvelope`), signed by the sender. It binds:
  - `protocol`, `accountId`, `libraryEpoch`;
  - `op`, `batch`;
  - `sender`, `senderKeyId`, `target`, `targetKeyId`;
  - `lease`, `grantId`, `grantGeneration`;
  - `action`;
  - `item`, `location` (scope digests; null for a refresh);
  - `expect` (a keyed digest of the expected prior state and the inventory generation the preview used);
  - `payload` (the digest of the sealed details);
  - `issuedAt`, `expiresAt` (at most 15 minutes apart).
- `request.result` (`ResultStatement`), signed by the target. It binds:
  - `protocol`, `accountId`, `libraryEpoch`;
  - `op`, `request` (the SHA-256 of the exact signed envelope statement);
  - `sender`, `target`, `action`, `outcome`;
  - `payload` (the digest of the sealed result details);
  - `completedAt`.

Sealed details use HPKE: X25519, HKDF-SHA256 and AES-256-GCM, the suite `packages/cloud/crypto.ts` uses. Each kind of payload has its own `info`, a separately labelled string followed by the canonical JSON of its binding fields:

- `grantKeyInfo`: the scope key, to the sender.
- `requestPayloadInfo`: the request details, to the target. Bound to account, epoch, op, batch, sender, target, target key ID, action, grant ID and grant generation.
- `resultPayloadInfo`: the result details, to the sender. Bound to account, epoch, op, request digest, sender, target, action and outcome.

Ciphertext moved to another request, grant or result doesn't open. The sealed digests (`sealedDigest('grant' | 'request' | 'result', …)`) are separately labelled too.

Sealed request details (`packages/cloud/requests.ts`) are one of these:

- `installPayloadSchema`: `{v: 1, action: 'skill.install', release, location, expected, inventory}`.
  - `release` is a `ReleaseRef`: `libraryId`, `itemKey`, `releaseId`, `library`, `item`, `revision`, `hashVersion`, `rendered`.
  - `expected` is `{kind: 'absent'}` or `{kind: 'owned', rendered}`.
- `refreshPayloadSchema`: `{v: 1, action: 'inventory.refresh', inventory}`.

Sealed result details are one of these:

- `installResultSchema`: `{outcome, reason, location, revision, rendered, receipt, inventory}`.
- `refreshResultSchema`: `{outcome, reason, generation}`.

`receipt` is `receiptDigest(op, localReceiptId)`. The receipt itself never leaves the target. Reasons (`RESULT_REASONS`) are `declined`, `disabled`, `not-allowed`, `expired`, `unverified`, `not-current`, `withdrawn`, `unmapped`, `changed`, `unmanaged`, `incompatible`, `interrupted` and `error`.

Which outcomes count:

| Action | Success | Claimed: allowed | Not claimed: allowed |
| --- | --- | --- | --- |
| `inventory.refresh` | `refreshed` | `refreshed`, `skipped`, `failed` | `skipped`, `declined` |
| `skill.install` | `installed`, `current` | `installed`, `current`, `skipped`, `failed` | `skipped`, `declined` |

### Connection leases

A target receives only while it is connected and receiving. For each connection it opens a **lease**: 128 random bits it chooses (`requests:openLease`). It renews the lease every 40 seconds, and an unrenewed lease lapses after 2 minutes.

Every request names the lease the sender saw. It is delivered, acknowledged and claimable only under exactly that lease. Opening a new lease immediately ends every request still waiting for an older one (`reconnected`). A dropped connection therefore never receives, on reconnect, what was queued for it. The desktop's client also forgets its lease the moment the connection drops, so nothing from the old connection is shown or claimed meanwhile.

A lease ID is refused if it is open, or if any kept request names it. There is no deferred delivery and no "wanted later": a sender can only send while the target is connected.

### Reconnect and retry

Convex reports changes to the number of in-flight mutations through its connection subscription. The transport delivers the initial socket state and subsequent changes to that boolean. The desktop uses the Cloud service's authenticated online transition to start recovery. Changes to the mutation count alone cannot trigger another recovery pass.

Each request client runs one recovery pass at a time. A reconnect or lost answer during a pass queues one follow-up. One grant snapshot covers both held permissions and locally revoked grants. Concurrent attempts to withdraw the same grant or submit the same signed result share the pending mutation. A failed attempt releases its place so the desktop can retry while still online, with delays starting at five seconds and doubling up to five minutes. A real reconnect can retry sooner.

The protected ledger takes effect before the relay acknowledges a revocation. If an old client's pending grant reaches the relay after a restart, the grant subscription schedules another check against the ledger. Recovery can withdraw grants and report previous outcomes while receiving is off. It cannot enable requests, restore permissions, claim requests or repeat an install. Sign-out and client replacement discard the old client's retry timer.

## States

```
sent ──receive──▶ received ──claim (after local confirmation)──▶ claimed ──complete──▶ completed
  │                  │                                              │
  └──────────────────┴── cancel / expiry / lease / grant / reset / removal ──▶ cancelled | expired | revoked
                                                                    └── no result within a day ──▶ expired (unanswered)
```

End reasons (`END_REASONS`):

| Reason | Ends as |
| --- | --- |
| `cancelled` | `cancelled` |
| `expired`, `reconnected`, `offline`, `unanswered` | `expired` |
| `grant`, `replaced`, `removed`, `reset` | `revoked` |

Some rules on what can still change:

- An unclaimed request can be answered only `declined` or `skipped`, with nothing changed.
- A claimed request can't be cancelled.
- A claimed request whose grant is revoked afterwards can still report its result, because the write may already have happened.
- A claimed request whose sender or target is removed, or whose library is reset, is revoked and takes no result. The target keeps its receipt locally.

## Server checks (`convex/requests.ts`)

Every function checks the calling device's live session (`deviceAccess(ctx, 'trusted')`): only trusted devices of the account, refused at once after removal. Another account's IDs read as `NOT_FOUND`, and so do calls from the wrong participant: a sender can't claim, a target can't cancel, a third machine sees nothing.

| Function | Who | Checks beyond the session |
| --- | --- | --- |
| `openLease`, `renewLease` | target | `request.run` policy; rate limits; fresh, unused lease ID |
| `closeLease` | target | none (never billing) |
| `issueGrant` | target | `request.run`; shape and protocol; names the caller as target with its key ID; current library epoch; sender trusted, same account, matching key ID; clock within 2 min (`CLOCK_SKEW` carries `serverTime`); sealed key exactly 48 bytes with matching digest; caller's signature; generation newer than any earlier grant for the pair; rate limit. Same grant again: accepted again; another under its ID: `CONFLICT` |
| `revokeGrant` | target | none (never billing) |
| `grants` | both | lists active, unexpired grants; for grants held, the target's live lease or null |
| `send` | sender | Whole call: 1–50 ops, unique IDs, each well formed, the caller's own (account, sender, key ID), sealed digest, signature, and `request.send` policy since the earliest `issuedAt`. Then each op on its own: `DUPLICATE`, `STALE` (library epoch), `CLOCK`, `EXPIRED`, `TARGET` (trusted, same account, matching key ID), `GRANT` (active, unexpired, exact generation, right pair, epoch, action), `SCOPE`, `OFFLINE` (target's live lease must be the one named), `BUSY` (pending limits). Rate limit. The same op sent again answers its current state |
| `cancel` | sender | none (never billing); `CONFLICT` once claimed |
| `outbox` | sender | own requests only, newest first, with stored results |
| `inbox` | target | `request.run` policy, else `{accepting: false, reason}`. Only requests for this exact live lease, unexpired, created since access last resumed, under a still-usable grant, from a still-trusted sender |
| `receive` | target | `request.run` since creation; exact request digest; lease and expiry (ends it otherwise) |
| `claim` | target | Checks the exact digest, session, account, policy since creation, live lease, original expiry, library epoch, both keys, active grant generation and scope on **every** attempt. The first claim reserves a result slot subject to rate and concurrency limits. Repeating a claim cannot renew it. |
| `authorize` | target | An online mutation that repeats the same checks for an existing claim only. A refusal leaves its result slot intact until its original deadline. A success gives the server time and latest permitted start. |
| `complete` | target | Same signature again: accepted again; a different one: `CONFLICT`. Statement bound to exactly this op (account, epoch, op, request digest, sender, target, action); outcome allowed for claimed or unclaimed; answers only before the relevant deadline; `completedAt` in range; sealed digest; caller's signature; `request.run` since creation; rate limit |
| `claimed` | target | the target's claimed, unanswered requests (reconciliation after a crash) |
| `status` | both | participants only |

The server clock decides everything time-based. Desktops sign with the server's time: the client learns the offset from lease and send answers, and from `serverOffset` if the desktop already knows it.

The server enforces the following access rules.

- Without the request capability, `request.send` and `request.run` refuse with `PAYMENT_REQUIRED`.
- With the `commands` switch paused, they refuse with `PAUSED`.
- Work started before access last resumed is refused (`EXPIRED`) and never shown in the inbox. A request queued during a lapse or pause never runs afterwards.
- Revoking, cancelling, closing a lease and reading one's own state never depend on billing.

## Removal, fresh library, account deletion, clean-up

- **Device removal** (`dropDeviceRequests`, called from `removeDevice`):
  - its lease goes;
  - every grant it issued or holds is deleted;
  - every open request it sent or was sent, claimed ones included, ends `revoked`/`removed`.
- **Fresh library** (`dropLibraryRequests`, called from `recovery.ts` `reset` after the epoch moves):
  - every grant of the account is deleted;
  - every open request ends `revoked`/`reset`.

  The epoch checks would refuse them anyway; this makes it visible and frees the records.
- **Account deletion** (`lifecycle.ts` step `remote requests`): deletes the account's requests, grants and leases. All three tables are `deleted` in `HOSTED_DATA`.
- **Sweep** (`requestMaintenance.sweep`, every minute, bounded batches, reschedules itself while a batch is full):
  - waiting requests past expiry end `expired`;
  - claims without a result by their deadline end `unanswered`;
  - lapsed leases go, and their waiting requests end `offline`;
  - expired grants become `expired`, and their waiting requests end `grant`;
  - non-active grants and ended requests are deleted 7 days after they changed.

  Every check that matters is also made on each call, so the sweep only makes time-based ends visible.

## Limits (`REQUEST_LIMITS`)

| Limit | Value |
| --- | --- |
| Grant lifetime | 10 min to 30 days (default 7 days); 20 grant writes per minute |
| Grant restrictions | up to 100 items and 4 locations |
| Lease | lapses 2 min after it was opened or last renewed; renewed every 40 s; 20 opens and 10 renewals per minute |
| Request lifetime | 1 to 15 min (default 10 min) from `issuedAt`; server expiry is at most 15 min after acceptance |
| Clock skew allowed | 2 min |
| Batch | 50 requests; 120 sends per minute per sender |
| Waiting | 100 per target, 200 per sender |
| Claimed without result | 50 per target; 60 claims and 120 answers per minute |
| Sealed details | 4096 base64url characters each way |
| Result window after a claim | 1 day |
| History kept after the end | 7 days |
| Outbox | newest 200 |

## Using it from the desktop (main process)

`RequestClient` (`packages/cloud/requests.ts`) runs only in the Electron main process: it holds the device's private keys. Make one per signed-in account and device:

```ts
const client = new RequestClient({
  transport,                      // the device's live CloudTransport (packages/cloud/transport.ts)
  device: () => ({ accountId, deviceId, keyId, signing, encryption }),   // RequestDevice, read at every call
  libraryEpoch: () => status.libraryFrom ?? 1,                         // recovery:status
  pins: () => trustRecord.pins,   // packages/cloud/trust.ts: only these devices can send to or receive from this one
  ledger: RequestLedger.from(savedJson, { accountId, deviceId }),
  persist: async data => saveProtected('cloud-requests.json', data),  // OS-protected storage, awaited before anything depends on it
});
```

If the account or device changes under it, every call throws `ACCOUNT_CHANGED`: make a new client.

Error codes are `RequestError.code`:

- `ACCOUNT_CHANGED`, `LEASE_CHANGED`, `NO_LEASE`, `DISABLED`;
- `UNVERIFIED` (a signature, digest, key or answer failed a check);
- `NOT_ALLOWED`, `CONFIRMATION`, `EXPIRED`, `INVALID_INPUT`;
- `UNAVAILABLE` (network; safe to retry);
- any lib/access.ts or policy code (`CONFLICT`, `NOT_FOUND`, `DEVICE_REVOKED`, `PAYMENT_REQUIRED`, `PAUSED`, `RATE_LIMITED`, …).

### On the target (the machine that is asked)

| Call | Use |
| --- | --- |
| `issueGrant(GrantInput)` → `IssuedGrant` | Settings or Machines: "Let Desk ask this machine…". Only a pinned device. The grant is in the ledger before the server hears of it. A wrong clock is corrected once from `CLOCK_SKEW` |
| `issuedGrants()` | Grants in force here (not revoked or expired, current epoch) |
| `revokeGrant(grantId)` → `{local: true, server}` | Effective on this machine at once, even offline. `syncRevocations()` tells the server later |
| `setDisabled(boolean)`, `disabled` | The "Disable remote requests" switch: closes the lease, refuses everything, works offline, persisted |
| `startReceiving(ReceiverHandlers)` → stop | While signed in and connected. Opens a new lease on every (re)connection, follows the inbox for exactly that lease, renews it, and forgets it on disconnect. `onRequests(IncomingRequest[], RefusedRequest[])` gives the full current list each time. `onState(ReceiverState)` gives `receiving`, `offline`, `opening`, `disabled`, `blocked` (with `PAYMENT_REQUIRED`, `PAUSED`, …) or `stopped` |
| `acknowledge(IncomingRequest)` | When the request is shown (sender sees "awaiting confirmation") |
| `claim(IncomingRequest, LocalConfirmation)` | After native confirmation, checks the local record and claims online. Records the claim, then calls `authorize` before returning a successful answer. |
| `authorize(request, claimedAt)` | Revalidates before starting, checks the original claim time and returns a local deadline. `checkStart` rejects stale lease, session, permission, request, clock or ledger state. |
| `answer(IncomingRequest \| ClaimedRequest \| RefusedRequest, TargetOutcome)` | Signs, seals and keeps the answer before sending it. Success only for exactly the requested revision and rendered digest, with a local receipt ID |
| `refuse(RefusedRequest)` | A signed `declined`/`skipped` for a request refused locally that is `answerable` (signed by a pinned sender, still open) |
| `reconcile()` → `{resubmitted, needsAnswer, unverifiable}` | At start and after a lost answer. Resends kept answers unchanged, and lists claims with no kept answer |
| `installMatchesHead(InstallPayload, VerifiedHead)` | `null` when `ReleaseClient.head(libraryId, itemKey)` verifies exactly the requested release and revision record. Otherwise it returns a `ResultReason` to answer `skipped` with |

`IncomingRequest` is verified before it is ever handed over. It must be:

- well formed, of the current protocol;
- for this account, library epoch, device and key ID, and the current lease;
- signed by a pinned sender with the key ID it names;
- under a grant in **this machine's ledger**, issued to exactly that sender at that generation, not revoked or expired, covering the action and the scope. The keyed digests are recomputed from the opened details;
- carrying sealed details that match their digest, open under this request's context, and agree with the envelope;
- unexpired by the server's clock;
- not a reused ID with other contents.

Refused requests come with a reason. Those from unverified senders are never answered.

### On the sender

| Call | Use |
| --- | --- |
| `receivedGrants()` → `ReceivedGrant[]` | Which machines this one may ask, and whether each is connected (`lease`). Each grant is verified against the target's pinned key, and its scope key is opened |
| `prepare(RequestOffer[])` → `PreparedBatch` | `InstallOffer` (target, location, `ReleaseRef`, `ExpectedInstall`, inventory generation) or `RefreshOffer`. Build offers from the comparison model's eligible rows, never by hand. Offers no grant covers, or for a disconnected target, come back in `skipped` (`no-grant`, `offline`, `not-allowed`, `scope`, `invalid`) |
| `send(PreparedBatch)` → `SendResult[]` | Records each request in the ledger first, then sends. Retries once on a lost answer with the identical batch, so sending again is always safe. Each item is accepted or refused (`SendRefusal`) on its own |
| `cancel(op)` | Per item, before it is claimed |
| `outbox()`, `watchOutbox(onViews, onError)` → `SenderView[]` | Per item: `status`, `reason`, `result`, `cancellable`, `retryable` |
| `status(op)` | One request's state, for either side |

`SenderView.status` maps to the plan's wording:

| Status | Shown as |
| --- | --- |
| `sent` | sent |
| `received` | awaiting confirmation |
| `applying` | applying (claimed) |
| `verified` | verified |
| `skipped`, `declined`, `failed` | skipped, denied, failed (`reason` from the sealed result) |
| `cancelled`, `expired`, `revoked` | the relay's end reason |
| `unverified` | something came back that this device can't verify or match; never shown as success |
| `refused` | the relay refused to send it |

**`verified` needs all of the following:**

- the stored envelope is the one this device signed and kept in its ledger;
- the result is signed by the pinned target with the key ID the request named, for exactly that envelope digest, account, library epoch, devices and action;
- the sealed details open for this device under that result's context, and agree with the signed outcome;
- the outcome is a success for the action;
- the details match the request:
  - an install names the same location, revision and rendered digest, plus a receipt;
  - a refresh reports a newer inventory generation than the request was based on.

A device that lost its ledger entry never shows success. Retry only from a fresh preview (`retryable`). Never resend an old request.

## Desktop workflow

1. On the receiving machine, open **Machines → Kiln Cloud → Remote requests**. The switch starts off. A foreground dialog confirms enabling it. Disabling works offline and invalidates pending prompts and queued tickets. Enabling again resumes only permissions that remain valid. **Revoke** permanently withdraws a permission locally, and the relay learns of offline revocations on reconnect.
2. Give a verified machine a one-way permission for shared inventory refreshes, proposed installs, or both. Choose its lifetime and, for installs, one enrolled personal target per allowed location. A new grant replaces that sender's previous grant. The target ID and a digest of the local mapping stay in protected storage. Neither party can use an unsigned build or an unverified update chain for remote installs. Inventory refreshes are still available.
3. On the sender, select that machine. **Preview installs** combines signed release heads, the current grant and lease, and the other machine's encrypted inventory. For shared items that inventory can include approved revisions, wanted locations, ownership and local removals. These facts are visible to the account's other trusted devices. A request never changes the sharing selection. The preview explains skipped cells. Both send buttons cover only visible eligible cells. Each preview token is single-use. A retry preview is restricted again in the main process to locations with a verified signed failure from that batch.
4. On the receiver, **Review** opens the sender fingerprint, exact location, current and proposed revisions, file list, script and native program warnings, invocation changes and bounded text diffs. Kiln checks the current signed head, encrypted bundle, manifest, local approval, wanted target and expected disk state. A revision needing approval goes through the ordinary local review in **Skills in Kiln Cloud**. The request itself cannot approve anything. A separate foreground native dialog defaults to Cancel for every action.
5. After confirmation, the receiver rechecks its session, permission, lease, review and local choices. It saves operation evidence before claiming. The relay revalidates even if a previous claim committed and its reply was lost. A successful claim alone cannot authorize later work. After recording it and again before issuing a single-use worker ticket, the receiver requests fresh online authorization. It charges the entire round trip against a start window bounded by 15 seconds, entitlement, request, grant, lease and result deadlines. A release change or interruption can withdraw the ticket while queued. The worker checks it under the deployment lock before staging.
6. A refresh is tied to the sharing selection at confirmation. It rechecks online authority before upload and before publishing, and checks local validity between parts. It cannot enable sharing or delete an inventory. An interruption can leave an incomplete upload for normal cleanup.
7. The sender can cancel waiting entries independently. Expand **Signed result** for the verified signer, operation ID, time and applicable revision, rendered digest, receipt digest and inventory generation. The receiver keeps recent outcomes in **Remote requests**. Full receipts, paths and rollback stay local. Startup and reconnect reconcile unanswered claims against the journal or resubmit a kept signed result. They never repeat a write. The relay still enforces membership, result deadline and policy on completion.
8. The main process owns pins, session, network and an OS-protected per-device ledger. Only the main window may call the strict `cloudRemote.*` commands. The worker interface, keys and authorization tickets stay outside the renderer. Sign-out stops subscriptions, discards pending work and removes the device's protected request file. The local deployment journal and authored files survive.

### Client types


- **DTOs:** `RequestDevice`, `GrantInput`, `IssuedGrant`, `ReceivedGrant`, `RequestOffer` (`InstallOffer` | `RefreshOffer`), `ReleaseRef`, `ExpectedInstall`, `PreparedBatch`, `PreparedRequest`, `OfferSkip`, `SendResult`, `SendRefusal`, `SenderView`, `SenderStatus`, `VerifiedResult`.
- **Target side:** `IncomingRequest`, `ClaimedRequest`, `RefusedRequest`, `IncomingRefusalReason`, `LocalConfirmation`, `TargetOutcome`, `ResultReason`, `ReceiverState`, `ReceiverHandlers`.
- **Ledger and payloads:** `SignedResult`, `SentRequest`, `SeenRequest`, `LedgerData`, `RequestPayload` (`InstallPayload` | `RefreshPayload`), `ResultPayload`.
- **Errors:** `RequestError`, `RequestErrorCode`.

## Threat model

| Threat | What stops it |
| --- | --- |
| Another account, or a non-participant of this one | Live device session; every lookup is by account and participant; `NOT_FOUND` |
| A spoofed sender, or someone else's signature | Envelope sender, key ID and signature checked against the caller on `send`; again against the **pinned** key on the target |
| A wrong target or wrong keys | Server: target trusted, same account, exact key ID. Target: account, device, key ID, epoch, lease |
| Tampering with requests or results in transit or at rest | Signatures over complete statements; sealed digests; HPKE contexts bound to the exact op and statement; the result bound to the envelope digest |
| A malicious relay (serving other rows, swapping ciphertext, inventing grants) | The target trusts only its own ledger's grants and pins; the sender trusts only its ledger's envelope and the pinned target. Covered by tests |
| A compromised but pinned sender | Can only ask for what its grant allows. Each request is shown and needs confirmation; the target re-verifies the release itself |
| A compromised but pinned target lying about the result | The sender shows only what the target signed. A mismatching revision or location is `unverified`. The target itself is trusted for what it reports about its own disk |
| Replay, reused IDs, lost answers | Unique op IDs per account (`DUPLICATE`); identical resend is idempotent; the target's seen-digest record refuses reuse; claims and answers are idempotent per signature |
| Delayed delivery after a dropped connection | Per-connection leases; a new lease ends older waiting requests; lease IDs are never reused |
| Revocation during confirmation | Local ledger first (works offline); the server ends waiting requests; the claim rechecks the grant online |
| Lapse, pause, removal, fresh library | Policy with access epoch on send, inbox, receive, claim and complete; hooks end open requests |
| Inference from metadata | Keyed digests and no plaintext; the server still sees who asked whom, when, which action, and the outcome codes |

**Known gaps and decisions**:

- A claimed request whose grant is later revoked can still report its result. The write may have started, and the receipt needs reconciling.
- A target that lost its ledger refuses every request until it grants again. A sender that lost its ledger shows `unverified` for results.
- Pre-authorized updates of unchanged Kiln-owned copies (the plan's separate opt-in) are not implemented, and need independent review.
- The direct LAN transport is not implemented.
- A write that already consumed its ticket can finish after revocation. The device reconciles the receipt locally even if the account can no longer accept its answer.

## Running the tests

```sh
node --import tsx --test tests/cloud-requests.test.ts tests/cloud-remote.test.ts tests/cloud-operations.test.ts
# With a built renderer and an Electron display. KILN_RENDERER_DIR can point at a scratch build.
node_modules/.bin/playwright test tests/desktop/cloud-remote.spec.ts
KILN_CLOUD_LOCAL=1 node tests/integration/run-requests-local.mjs                # real local backend, opt-in
```

The local run uses Convex's local backend binary from `~/.cache/convex/binaries` (`docs/KILN_CLOUD_LOCAL_TEST.md`). On Linux it runs in a private network namespace with loopback only. It needs no account, credential or network, and checks the code generation for the new modules.

## Evidence

- `tests/cloud-remote.test.ts` covers two isolated homes, real local libraries and Cloud clients, simulated native confirmation and build trust, scope changes, interrupted claims, corrupted bundles, queued ticket withdrawal, and receipt recovery after restart.
- The same suite injects repeated connection notifications during revocation and result submission. It checks mutation counts, a lost acknowledgment, retry with a steady socket, multiple reconnects during recovery and late callbacks after sign-out.
- `tests/desktop/cloud-remote.spec.ts` runs the built renderer in a network-blocked Electron host against those local fixtures. It exercises unsigned refresh-only access, granting, declining, filtering, failed-only retry, signed results, revoking and disabling. The fixture supplies the native decisions and trust verdicts. This does not certify any packaged release.
- `tests/cloud-requests.test.ts` covers
  - the protocol: old versions, unknown fields and separate HPKE contexts;
  - the end-to-end install and refresh with confirmation mismatches;
  - split batch success with offline targets and per-item cancel;
  - another account, a wrong target, a spoofed sender, non-participants, tampered inbox rows and tampered results;
  - a lying pinned target;
  - unclaimed answers;
  - item and location restrictions checked through keyed digests;
  - revocation (during confirmation, server-only, offline, by replacement, after a claim);
  - reconnecting with a late delivery;
  - replays and reused IDs;
  - lost send, claim and answer, and a crash after a claim (restart and reconcile, no second claim);
  - committed claims with lost replies across disable, revocation, operator pause, access changes, reconnect, expiry, epoch and pin changes
  - late lease and authorization responses
  - pause, lapse and the access epoch
  - device removal;
  - expiry (local and server clocks, unswept grant expiry, sweep, purge);
  - fresh library and account deletion;
  - the disable switch, online and offline;
  - ledger binding;
  - redaction of every stored document and all console output.
- Deliberately breaking the client's result matching, and separately the claim's grant check, each made a test fail.
- `tests/integration/requests-local.test.ts` (loopback-only local backend `precompiled-2026-11-30-e48d3c8`, in a private network namespace): 8 steps pass. They cover codegen drift (none), enrollment of three desktops, a live receive, confirm, claim and verified result over WebSocket subscriptions, a dropped connection ending its requests, redaction of all tables, and removal.
