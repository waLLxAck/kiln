# Kiln Cloud synced preferences

This is the settings sync slice of Kiln Cloud phase 2 (docs/KILN_CLOUD_PLAN.md, "Preferences"). It syncs exactly two settings
between a person's trusted machines: the **theme** and the **distillation types** (`distillOff`). Each one syncs only after the
person turns it on for that setting, on that machine, for the library in use. Every other setting stays on the machine.

| Part | File |
| --- | --- |
| Protocol shared byte for byte by server and desktop | `packages/protocol/preferences.ts` |
| Convex functions (`set`, `remove`, `rewrap`, `current`) | `convex/preferences.ts` |
| Table | `convex/lib/preferenceTables.ts` (spread into `convex/schema.ts`) |
| Access policy rows | `convex/lib/policy.ts` (`preference.*` in `OPERATIONS`) |
| Account deletion and fresh start | `convex/lifecycle.ts` (`HOSTED_DATA.preferences`, an account step, a library step) |
| Desktop service (main process) | `packages/cloud/preferences.ts` (`CloudPreferences`) |
| Local settings, the two values only | `packages/domain/workbench.ts` (`syncedPreferences`, `applySyncedPreferences`) behind `cloudLocal.preferences` and `cloudLocal.applyPreferences` in `packages/domain/router.ts` |
| Wiring | `apps/desktop/main.ts` (`cloudPrefs.*`, change triggers, `kiln:preferences-applied`), `apps/desktop/preload.ts` |
| Settings UI | `apps/desktop/src/CloudPreferences.tsx` (state), `apps/desktop/src/CloudPreferencesView.tsx` (card and choice), `apps/desktop/src/cloud-preferences.css` |
| Tests | `tests/cloud-preferences.test.ts` (server and settings), `tests/cloud-preferences-sync.test.ts` (two desktops), `tests/cloud-preferences-ui.test.ts` (UI) |

## The settings contract

`settings.json` lives in the private folder of each local library (`<private>/<digest of the library root>/settings.json`).
Kiln Cloud can read and write exactly two keys in it:

| Key | Values a desktop accepts from Kiln Cloud |
| --- | --- |
| `theme` | `light`, `dark` or `system` |
| `distillOff` | entry types from `packages/agent/distill.ts` `entryTypes`, each listed once, in that order, never all of them |

These never sync and are never read for Kiln Cloud:
- `shortcut` (quick search) and `launchAtLogin`
- `agentProvider`, `codexModel`, `codexEffort`, `commitModel` and `commitEffort`
- `updateSource`
- the YouTube browser and profile
- the library and skill folders, and every other local path
- credentials, tokens and permissions
- any key that is unknown to this build

The worker routes enforce this. `cloudLocal.preferences` returns `{ library, theme, distillOff }` and nothing else.
This read never runs a settings migration. The main process sends `{ library, values, expect, cancelled }` to
`cloudLocal.applyPreferences`. The worker rejects extra keys.
- `values` holds only those two keys, with the strict values in the table above.
- `library` must be the library the worker has open (otherwise `LIBRARY_CHANGED`).
- Each value is written only while the setting still equals `expect` (otherwise `PREFERENCE_CHANGED`). This local
  compare-and-swap means a change made on this machine meanwhile is never overwritten.
- `cancelled` is a single shared integer for that apply. Stop, switching libraries or ending the session can cancel it while
  the worker is busy. The worker checks and claims it atomically just before writing. Direct synchronous workbench calls
  may omit it.
- It updates only the supplied keys in the existing JSON. Entry types that a newer build knows and this one doesn't are
  kept in `distillOff` locally and excluded from uploads.

The renderer can't call either route: `apps/desktop/main.ts` refuses every `cloudLocal.*` call from a window.

All desktop settings writes run in the worker. The Settings form, theme toggle, model choices, update source,
distillation checkboxes and YouTube sign-in send patches. The worker merges each patch into the current library's latest
settings in one synchronous step. Unrelated saves preserve unknown keys and unknown distillation types. The obsolete
`experiments` map from 0.22.0 is dropped on a local save.

The main window and quick search derive their theme from the active library's snapshot, including on restart. They ignore
the old global `kiln-theme` browser value. Local and synced changes notify both windows via `kiln:preferences-applied`.
Attaching a library sends `kiln:library-changed`. Either event refreshes the snapshot even if quick search is still open
or its usual cache hasn't expired. Both windows follow OS appearance changes when the library uses `system`.

## Consent

- **Per field, per machine, per library.** Turning on the theme turns on nothing else. A choice belongs to one device
  enrollment, one Kiln Cloud account library (`libraryFrom`) and one local library (the SHA-256 of its resolved path). In
  another local library on the same machine, nothing syncs until the person turns it on there. Switching back resumes the
  earlier choice.
- **Explicit, with both values shown first.** *Choose what to sync…* makes one read of Kiln Cloud (`preferences:current`). It
  shows this machine's value and the account's value side by side, with what is sent and what never is. Turning a field on
  takes a choice:
  - *Use this machine's everywhere* sends this machine's value as the next version.
  - *Use Kiln Cloud's here* writes the account's value locally.
  - *Turn on* appears when the two values are already the same, and sends nothing.
- **Single-use and checked.** The choice carries a token. The token is refused (`PREVIEW_STALE`) if any of these happened since
  it was shown:
  - this machine's value changed;
  - the account's record changed;
  - the library, session or account changed;
  - it expired (15 minutes);
  - it was already used for that field.

  Nothing is saved as chosen until the write or apply succeeds.
- **No automatic sharing.** Signing in turns nothing on. Signing out or learning of removal deletes the identified
  enrollment's choice file for this deployment (`preferences-<deployment>-<account digest>-<device digest>.json`).
  Existing `preferences-<deployment>-<account digest>.json` files stay in use for their original device. Kiln verifies
  the device ID in the file before using or deleting it. Files for other deployments, accounts and enrollments stay
  in place. If the keyring is locked or the file cannot be verified, Kiln leaves it alone.

## When Kiln Cloud is contacted

It is never contacted while Kiln Cloud is unconfigured or signed out, or while no field is turned on for the library in use.
`cloudPrefs.state` makes no network call. The only exceptions are actions the person takes:
- *Choose what to sync…*, which is one read;
- turning a field on;
- settling a conflict;
- removing a setting from Kiln Cloud.

While at least one field is on, the main process:
1. Keeps one live read (`preferences:current`) of the account's two records.
2. Sends a changed local value as the next version.
3. Applies a newer value from Kiln Cloud when this machine hadn't changed it.
4. After a key renewal, re-wraps content keys under the new generation.

The tests count every call, live read and stored file to prove this.

## Protocol

Each field has one record per account and library. The device signs a `PreferenceWrite`
(`packages/protocol/preferences.ts`) with Ed25519. The statement format is `kiln-cloud/1\npreference.write\n<canonical JSON>`,
its own purpose that no other part of Kiln Cloud uses. The write contains:
- `protocol`, `accountId`, `libraryFrom` (the account library's epoch) and `field`
- `version` and `prior` (always `version - 1`)
- `op`: `set` or `delete`
- `keyGeneration`
- `keyCheck` and `value` (digests; both `null` for a deletion)
- `by` (the device) and `createdAt` (for display only)

How a value is sealed and its key wrapped:
- The value is sealed on the device under a fresh random 32-byte content key, with AES-256-GCM.
- The plaintext is exactly `{ protocol: 1, field, value }`.
- The additional data binds the account, library epoch, field, version and key generation.
- The content key is wrapped under the account's library key, like a release's content key.
- A `preference.key` statement signs each wrap, binding the record's digest, the generation, the wrap's digest and the signer.
- After a key renewal, only those 60 bytes are wrapped again. The sealed value and its signature never change.

What the server can see: the account, which of the two fields it is, the library epoch, version and prior version, whether it
is a value or a deletion, the key generation, digests, the writing device and times. It never sees a value, and it holds no
key that opens one. The tests check every stored document of every table for the plaintext values and the library key.

### What a desktop accepts

A served record counts only after all of these pass, in order:
1. A strict parse of the answer: at most one record per field, and no extra keys.
2. `writeProblem` passes, and the account, library epoch, field and version match what was served.
3. The author is a device this machine pinned (`signerAccepted` against pinned keys), within the key generations it could hold,
   and the write signature verifies. If not, a wrap signed by such a device vouches for this exact record.
4. The sealed value's digest matches the signed `value`.
5. A wrap from an accepted signer opens under a library key this machine holds, and its key commitment matches `keyCheck`.
6. The plaintext opens with its additional data and passes the strict schema for the field. An unknown theme, an unknown entry
   type, a duplicate or an extra key is refused.

On top of that, every desktop refuses:
- a library epoch older than one it has seen;
- a field at a version older than one it has verified, or a record that disappears after one was verified (a rollback);
- a different value under a version it already agreed on (a fork).

A refused record is never applied. The field shows a problem, and the local value stays as it is.

## Sync and conflicts

Per field, the main process keeps `base`: the version and value this machine last agreed with Kiln Cloud. On every change here
or in Kiln Cloud, it takes one of these actions:

| Kiln Cloud | This machine | Action |
| --- | --- | --- |
| same version as `base` | unchanged since `base` | nothing |
| same version as `base` | changed | send it as version `base + 1` (compare-and-swap on the server) |
| newer | equal to the new value | agree on it |
| newer | unchanged since `base` | apply it here (local compare-and-swap), tell every window at once (`kiln:preferences-applied`) |
| newer | changed too | **conflict**: nothing is written on either side until the person chooses |
| removed (tombstone) | anything | stop syncing the field on this machine, keep the local value, and show a notice |

In a conflict the card shows both values with three choices:
- *Keep this machine's* sends this machine's value as the next version.
- *Use Kiln Cloud's* applies the account's value here.
- *Keep them different* is a local override: the field stays listed and shows Kiln Cloud's value, but nothing is applied or sent
  until the person syncs it again.

A choice is refused if either value changed after it was shown. The resolution token binds the session, library,
field, current opt-in, served record, local value and `base` version. A synced field requires a conflict resolution
token to settle a conflict. A new preview cannot bypass that choice.

Offline, restarts and retries:
- **Offline.** An edit waits until the machine reconnects. If syncing is still on, Kiln compares both values and asks
  about any conflict before sending or applying a change.
- **Restart and reconnect.** The saved choice and `base` survive a restart. The main process can identify the enrollment
  from the local device record before a session opens, while offline or while waiting for library access. During that
  wait Settings shows this library's local values and saved choices, including *Kept different here*. Only *Stop syncing
  here* is available. The card never shows a saved `base` as the account's value. Hosted values, notices, previews,
  conflict actions and removal wait for a live session with library access.
- **Lost answer.** If the answer to a write is lost, the same signed request is sent again. The server answers `unchanged` for
  an identical record, and a desktop that sees its own signature at that version takes it as agreed. One write never becomes
  two versions.
- **Retries.** These are retried with backoff: no answer, `PAUSED`, `RATE_LIMITED` and `UNAVAILABLE`. A `CONFLICT` waits for the
  live read. Access refusals (`PAYMENT_REQUIRED`) are shown, and retried on the next Kiln Cloud change.

## Removing and stopping

- **Stop syncing here** (`cloudPrefs.stop`) clears just that field in the active library. It makes no cloud call and
  needs no library key. Settings sends a local token for the displayed deployment, account, device, library and choice.
  The token stays valid through a disconnect. A stale button cannot stop another library's choice.
  - Stop remains available while another call is pending. It invalidates queued and in-progress choices for that field,
    even before an opt-in finishes, and cancels any unclaimed worker apply. A mutation already sent to Kiln Cloud can
    still commit. A late answer cannot restore consent, reopen the dialog or overwrite the updated card.
  - Kiln saves the change locally before reporting success. The stopped field stays off through restarts, including
    when it was edited offline. Both machines keep their values and the other field can continue syncing.
  - While the library is switching, the enrollment is unknown or the file cannot be verified, Kiln refuses Stop. If
    saving fails, Kiln pauses that choice for the running app, including across reconnects, and shows an error. Retry
    Stop before quitting, because the previous choice may still be on disk.
- **Remove from Kiln Cloud** (`cloudPrefs.remove`, with confirmation) writes a signed tombstone that replaces exactly the
  version shown. Afterwards:
  - every machine stops syncing that field and keeps its value;
  - nothing prepared before the tombstone can land after it (the compare-and-swap refuses it);
  - removing it twice is `NOT_FOUND`;
  - only a new explicit choice, a write naming the tombstone's version, starts it again.

  It works with read-only access and while uploads are paused.

## Server rules (convex/preferences.ts)

| Function | Operation (`lib/policy.ts`) | Capability | Paused by | Rules |
| --- | --- | --- | --- | --- |
| `set` | `preference.write` | `publish` | `uploads` | signed `set` for this account, this device and the current library epoch; current key generation only, never while `rotationNeeded`; sealed value at most 512 characters and matching its digest; wrap signed for this record; 30 writes per device per minute; compare-and-swap on `prior` |
| `remove` | `preference.delete` | `delete` | — | signed `delete`; current key generation (allowed while `rotationNeeded`, since it seals nothing); compare-and-swap; nothing to remove is `NOT_FOUND` |
| `rewrap` | `preference.rewrap` | `read` | — | current generation, not while `rotationNeeded`; each field at most once; the exact current version of a `set` record; wrap signed by the caller; keeps the last `keptKeyGenerations` wraps |
| `current` | `preference.read` | `read` | — | the caller's account and current library epoch only |

All four functions need a live trusted device (`hostedAccess(ctx, 'trusted', …)`). The argument validators allow only the two
fields and the exact record shape, so another setting, an extra key or a plaintext field is refused before any code runs. A
retry of an identical record is answered `unchanged`. Every lookup is scoped to the caller's account.

## Cleanup

| Event | What happens to `preferences` |
| --- | --- |
| Account deleted | An account step deletes every row of the account. The registry (`HOSTED_DATA.preferences`) says `deleted`. |
| Fresh start (new library epoch) | `current` hides old-epoch rows at once. A library step then deletes rows with `libraryFrom` below the new epoch. Desktops drop every choice made for the old library, with a notice. |
| Machine removed | Its session is refused at once. It deletes its account's choice file for this deployment when it learns it was removed. Until the key is renewed, no new value can be sealed. |
| Signed out | The identified account's choice file for this deployment is deleted. Kiln Cloud keeps the account's records for the other machines. |

## Tests

| File | Covers |
| --- | --- |
| `tests/cloud-preferences.test.ts` | protocol binding and domain separation; a round trip with no plaintext stored; compare-and-swap and an idempotent retry; malicious and non-allowlisted input (other settings, extra keys, wrong account, device or library, bad versions, signatures, digests, sizes and wraps); isolation from another account; a removed device, rotation and rewrap; tombstones; the operator pause; fresh start and account deletion; the workbench keeping unknown keys, the strict apply, the local compare-and-swap and library binding |
| `tests/cloud-preferences-sync.test.ts` | Two desktops on convex-test cover opt-in, independent fields, conflicts, retries and removal. Stop is exercised across two offline restarts, loss of authority or library access, failed writes, damaged files, enrollment and library changes, pending reads, uploads and queued worker applies. Tampered, untrusted, rolled-back and forked records are refused. |
| `tests/cloud-preferences-ui.test.ts` | The card and dialog show the allowed actions, including local Stop while waiting or busy. Tokens stay out of the page. |
| `tests/desktop/cloud-preferences.spec.ts` | The built Electron renderer exercises offline Stop and delayed replies through a simulated bridge. The full app test covers both windows, concurrent local writes, switching libraries and restarting with a stale global theme. |

Run the service, settings and UI tests with `npx tsx --test tests/cloud-preferences*.test.ts`. They are part of
`npm run test:cloud`. After building the desktop, run `npx playwright test cloud-preferences.spec.ts` for the Electron test.

## Not here yet

- A build older than this one refuses a `distillOff` that names an entry type it doesn't know: it shows a problem and keeps its
  own value. A future protocol could carry unknown types through.
