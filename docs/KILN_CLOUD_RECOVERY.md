# Kiln Cloud — recovery key and key continuity

This is the slice of [KILN_CLOUD_PLAN.md](KILN_CLOUD_PLAN.md) phases 0 and 2 that keeps a library readable when machines come and
go, and when all of them are lost. It builds on the phase 1 core ([KILN_CLOUD_SETUP.md](KILN_CLOUD_SETUP.md)): device keys,
admission, key envelopes and rotation are unchanged. This slice adds three things.

- **Key history.** Every library key generation has an encrypted record that carries all older library keys and the devices
  that signed under them. A machine that holds today's key can therefore read anything published under an older one, and can
  check who published it. This holds after any number of renewals, after restarts, and after the publisher was removed.
- **A recovery key.** This is a high-entropy secret the person saves offline as a file. It can make a new machine the library's
  key holder after every linked machine has been removed.
- **A locked library.** When no linked machine is left, the library is never started again on its own. The person either
  recovers it with the recovery key, or explicitly starts a new library after an irreversible warning. Either way, new
  machines need approval from then on, until the person turns that off: the account's earlier choice went with the old machines.

The server stays a relay. It verifies signatures and permissions and stores ciphertext, but it never sees a library key, a
recovery secret or the recovery file. Nothing the server sends is trusted unless the client can verify it itself.

## What the person sees

| Where | What |
| --- | --- |
| Desktop, Cloud menu → **Recovery key…** | The state: none, saving, waiting for confirmation, updating, ready. It also shows the ID (`XXXX-XXXX-XXXX-XXXX`) and when the key was made. **Make a recovery key** opens a native save dialog. The key is saved only as a new file, owner-only from the moment it exists, and read back to check it. Only then is the key registered. A name already in use (even by an identical file), a link, a folder or a special file is refused with “Choose a new file name”, and nothing is changed or registered. If a machine removed since then may have seen the library key it was made for, the dialog suggests making a new one. |
| Desktop, a short note on the Cloud card | Shown only when something needs attention: no recovery key, a machine removed since, or a problem. |
| Desktop, a waiting machine on a locked library | "No machine can let this one in." Buttons: **Allow recovery…**, which opens the account site; **Choose recovery key…**, a native open dialog; **Start over…** / **Allow a new library…**. Each step is enabled only after the person allowed it. |
| Account site | A "locked library" card lists the waiting machines, each with **Allow recovery** and **Allow a new library…** (with a confirmation). The machine that asked is highlighted. Allowing needs a recent verification. "If you lose your machines" explains both paths. |

Starting over needs a permission from the account site and a native warning on the machine. The warning says that the previous
library is deleted from Kiln Cloud (its recovery key, every machine's copy of its key, what the machines shared, every release
and upload) and that files on the machines are not touched. It needs a checkbox and the destructive button, so the renderer
cannot answer it. A cancelled warning changes nothing.

## Keys and records

### The recovery secret and the file

The secret is 32 random bytes. HKDF-SHA256 with salt `kiln-cloud/1 recovery-key` derives two keys from it:

- info `signing` gives the seed of an Ed25519 key, the **recovery signing key**;
- info `encryption` gives an X25519 key pair through HPKE `DeriveKeyPair`, the **recovery encryption key**.

The recovery ID is an 80-bit fingerprint of both public keys under the label `kiln-recovery-key/1`, written as Crockford base32
(`recoveryFingerprint`). It cannot be mistaken for a device fingerprint.

The file is short armored text. The body is base64url canonical JSON holding:

- the account, the deployment and the server URL;
- the recovery ID and the secret;
- when the key was made.

A `Check:` line holds the first 16 hex characters of `sha256("kiln-recovery-file/1\n" + body)`. This catches damage or edits
before anything is sent. It is not a security boundary: the signatures below are.

The secret exists in memory only while the key is made, or while the person recovers with it. It is never written to the vault,
the logs or the renderer, and it is never sent to the server.

### Statements

Every signature uses the phase 1 statement format, `kiln-cloud/1\n<purpose>\n<canonical JSON>`. Each purpose has its own
label, so a signature made for one purpose is never accepted for another. They are defined in
[packages/protocol/recovery.ts](../packages/protocol/recovery.ts).

| Purpose | Signed by | Binds |
| --- | --- | --- |
| `recovery.root` | recovery key | account, deployment, recovery ID, both public keys, the generation it was made at, `keyCommit` (a SHA-256 commitment to that generation's library key), and the device that made it |
| `recovery.key` | the device that made it | the same account, deployment, recovery ID, public keys, generation and device |
| `recovery.envelope` | the device that sealed it | a library key sealed to the recovery key, by envelope digest and generation |
| `recovery.open` | recovery key | account, deployment, recovery ID, the new device's ID and both its keys, the permission's ID and nonce, and the current generation |
| `recovery.finish` | recovery key | the same, plus the next generation and the digests of exactly the three records written: the device's own envelope, the history record and the new recovery envelope |
| `library.reset` | the new device | account, the device and its keys, the permission's ID and nonce, the new generation, its envelope and history record |
| `library.history` | the device that wrote the record | account, generation, the record's digest, and the record it continues (`previous`) |

### Recovery envelope

The current library key is sealed to the recovery encryption key with HPKE base mode (X25519, HKDF-SHA256, AES-256-GCM). The
info string binds account, deployment, recovery ID and generation. The envelope is then signed with `recovery.envelope`.

A trusted device refreshes it whenever the key rotates. It does this through `devices:rotate`'s optional `recovery` argument,
or through `recovery:refresh` later. A device seals only to the recovery key it has pinned. A device pins a recovery key only
when it can verify all of the following:

- the root statement;
- the maker's `recovery.key` statement from a device this device has accepted, or the recovery pin carried in an authenticated
  history record;
- for a key made at a generation this device holds, `keyCommit` against that key.

### Key history

There is one record per generation g. It is insert-only, and a repeat of the same digest by the same writer is a no-op. The
record is AES-256-GCM under the library key of g, with additional data binding account, generation and writer, and it is signed
with `library.history`. The plaintext holds:

```
{ schemaVersion, accountId, keyGeneration, by, libraryFrom,
  keys:    { "<older generation>": "<key>", … },          // every older key since libraryFrom, up to 1000
  signers: [ { deviceId|null, signingKey, encryptionKey|null, until|null } ],
  recovery: { recoveryId, deployment, signingKey, encryptionKey } | null }
```

- `signers` lists every device that ever held a key of this library. For a removed device, `until` is the last generation it
  may have held.
- `recovery` is the recovery key that the writer had pinned.

Older keys are never stored on disk. They are read again from the newest record on each start. A device takes the newest record
that meets all of these conditions:

- it holds that record's key;
- the record opens;
- the record is signed by its writer as listed in the record's own signers;
- the record's keys agree with the keys this device already holds.

See `readContinuity` in [packages/cloud/continuity.ts](../packages/cloud/continuity.ts).

Records are written:

- at the founder's first key, `establish`;
- at every rotation, from the previous record, adding the old key and moving removed devices to `until`;
- at recovery and reset.

A device that holds the current key but sees no record for it fills one in (`backfill`). It does this only when it has the
previous record, or when this is the library's first generation, so it never writes a record with holes.

## Flows

### Making a recovery key (trusted device)

1. Derive the keys and sign the root (`keyCommit` for the current key) and `recovery.key`.
2. Write the file through the native save dialog, then read it back. If saving fails, nothing is registered, and the person
   sees a generic error that names no path.
3. Persist the pending registration in the vault. Then call `recovery:create`, which carries the root, the statement, the
   recovery envelope for the current key, and `replaces` (the recovery ID this device last saw).
   - The server checks the ID against the keys, both signatures and the envelope, and compares and sets on `replaces`.
   - A lost answer is retried. The call is idempotent for the same ID.
   - A restart before registration finishes registers it on the next connection.
   - If another machine made a key meanwhile, this device gets `RECOVERY_REPLACED` and the person is told the file they just
     saved is no longer the current key.

### Locked library

The library is locked when `keyGeneration ≥ 1` and no device is trusted.

- `devices:establish` is refused once `keyGeneration > 0`, so a library is founded only once.
- Every newly enrolled device is pending.
- `enrollment:redeem`'s founder path requires generation 0.
- Pending devices cannot read inventories, history or envelopes.
- `recovery:status` tells a pending device only the public facts: locked, which recovery ID, when it was made, and its own live
  permission.

### Permission (account site)

`recovery:authorize` is an action that requires a recent Clerk verification (the same `freshHuman` check as approval). It gives
one pending device of the person's own account a permission to `recover` or to `reset`. The permission:

- lasts 10 minutes;
- can be used once;
- is bound to that device;
- carries a random nonce the proofs must sign.

The account must be locked. A recover permission also needs a recovery key. Giving a permission replaces that device's older
one, is rate-limited, and is audited. A device in another account gets NOT_FOUND.

### Recovering (new device)

1. Pick the file natively and parse it. Refuse it if it is damaged, for another deployment or account, or not the current
   recovery key.
2. Sign `recovery.open` for the permission and call `recovery:open`. The answer holds the root, the newest recovery envelope,
   up to three history records at or below its generation, and the account's devices (including removed ones) with their
   admissions.
3. Verify the root with the recovery key from the file, then open the envelope with the file's encryption key. HPKE binds the
   generation. Check:
   - when the envelope is at the root's generation: `keyCommit`;
   - otherwise: a history record under the opened key, which names exactly this recovery key in `recovery`.

   Any mismatch is `CLOUD_MISMATCH`, and nothing changes.
4. Rebuild the signers from that record, add later admissions (`recoveredSigners`), and mark every old device removed at the
   generation it could have held.
5. Make a fresh key for the next generation and write in one mutation, `recovery:finish`, signed with `recovery.finish`:
   - this device's own envelope;
   - the history record, carrying every older key;
   - a recovery envelope for the new generation.

   The server checks the proof against the permission's nonce and the current generation. It then makes the device trusted,
   bumps the generation and spends the permission.
6. A lost answer is retried. A repeat with the same records for a spent permission answers `done` without writing again.
   Another machine that recovered first gets CONFLICT.

The old devices stay revoked: a revoked device gets DEVICE_REVOKED and can never restore itself. The new key is sealed only to
the recovering device. Recovery always rotates, so whoever may have learned an old key cannot read what comes after.

### Starting over (new device)

The person gets a `reset` permission and confirms the native warning. The device then calls `recovery:reset`, signed with
`library.reset`. That call:

- forgets the old library's history, recovery key, envelopes and every device's inventories;
- sets `libraryFrom` to the new generation and makes the device the founder of a library that starts there.

In the same transaction it starts a clean-up job that isolates the old library
([`isolateLibrary`](../convex/lifecycle.ts)). Everything under a generation below
the new library's start is unreadable, because its keys are gone, so the job deletes it in bounded runs:

- release uploads under older generations, and their storage reservations;
- releases whose content keys were never wrapped at the new generation or later, with their parts, stored files and upload
  records; their bytes stop counting against the storage allowance as each one goes;
- those releases in heads: the tip, candidates, history, and a withdrawal or resolution naming them. A head's `seq` moves on and
  the library's feed is bumped, so machines notice;
- the old library's synced preferences.

It never touches releases of the new library (a release published after the reset carries the new generation, even while the job
is still running), machines, the account or its subscription. A second fresh start replaces an isolation still running.

[Deleting account data](KILN_CLOUD_SUPPORT.md#export-deletion-and-limits) cuts off every machine and removes hosted content.
On a paid service, check cancellation separately. A fresh start keeps the account, its machines and its access settings.
It removes only the unreadable data.

A reset while any device is trusted is CONFLICT. A reset without the warning, or with the checkbox unticked, sends nothing.

## The recovery file on disk

[apps/desktop/recovery-dialogs.ts](../apps/desktop/recovery-dialogs.ts) writes and reads the file; nothing else does.

- **Only a new file.** The chosen name is opened with exclusive creation (`O_CREAT | O_EXCL`, and `O_NOFOLLOW` where the system
  has it; on Windows, `CREATE_NEW` with no sharing). Anything already there, including a file with the same text, a link (even
  a dangling one), a folder or a device, stops the save before a byte is written. A file that appears between the check and the
  open is caught by the open itself.
- **Owner-only from the start.** On macOS and Linux the file is created with mode 0600 and set to 0600 through its own handle,
  whatever the umask, and must belong to the person. On Windows, before the key is written, its access list is replaced with one
  entry granting the signed-in user full control, with inheritance turned off, and read back (Windows PowerShell by full path,
  .NET types only, the path passed through the environment).
- **Checked before it counts.** The text is written through the same handle, flushed, and read back through it; the file must
  still be the one this save created (same device and inode, one link, the right size and mode). It is then opened again by name
  and compared once more, so a file moved away and replaced in between is noticed. The key is registered only after that.
- **A failure removes only what it made.** The new file's contents are erased through its own handle first; its name is removed
  only if it still points at that file. A file someone swapped in is left alone. The person is told to choose a new name; no
  message carries the path.
- **Reading** accepts only an ordinary file (no link, folder, pipe or device), opened without following links and checked to be
  the file that was looked at, and reads at most 64 KiB, so a file that grows meanwhile can't make it read more.

## The key never travels in a skill

A recovery key is recognised by its bytes, whatever file it is in and whatever that file is called (the armour lines, the start
of its encoded body, which is the same for every key, or its decoded form; in UTF-8, UTF-16 or inside a binary file):
[packages/domain/portable.ts](../packages/domain/portable.ts) `privateMaterial`.

- **Manual sync.** Freezing a revision that holds one in SKILL.md, any metadata field (title, description, source, licence,
  collection, tags) or any bundled file is blocked (`PRIVATE_MATERIAL`). **Save a cleaned draft** leaves such files out and cuts
  the key out of the text, and the person reviews and approves that draft. A bundle holding one is never sealed and never
  accepted on receipt (`BUNDLE_NOT_PORTABLE`), whatever made it.
- **Sharing.** The share preview is blocked the same way and offers the same cleaned draft. A received `.kilnskill` or share
  link holding someone's key is shown with the reason and never saved.
- The blocking message says where the key is, never what it is, and advises making a new recovery key if the library was ever
  pushed or shared, because the key is still in the library's history.

## How each requirement is met

| Requirement | How |
| --- | --- |
| Offline, high-entropy secret, saved privately | 256-bit secret. Native save dialog, then the file handling below. Never in the renderer, logs, vault or server, and never in a skill (see “The key never travels in a skill”). |
| Recovery after all devices are removed | The recovery envelope lives on the account, not on a device. `recovery:open` and `recovery:finish` need only a permission and the file. |
| No auto-reset or takeover | Locked state. `establish` is refused after generation 0. New devices are pending. A reset needs a fresh permission for that device, plus a native warning. |
| Proofs bound to context | Every statement names the account, and deployment where relevant. The open and finish proofs name the device, its keys, the permission's nonce and the generation. HPKE info binds the generation. |
| No trust in server-supplied keys | The recovery key is pinned only from statements this device can verify. The recovered key is checked against `keyCommit` or an authenticated history record. Unverified recovery keys are shown as "waiting for confirmation" and never sealed to. |
| A relay can't redirect recovery envelopes to itself | Devices seal only to their pinned recovery key, which a server can't forge: the maker's signature and the root signature are both required. A substituted key is never sealed to (tested). |
| Replay | Permissions are single use, bound to a device and carry a nonce. The finish proof names the exact records. A replay of the same finish is an idempotent `done` and writes nothing. |
| Revoked devices | Rows stay revoked, with `trustedBy` and `admission` kept so they still count as history signers. A revoked device gets DEVICE_REVOKED. Every recovery rotates to a key sealed only to the new device. |
| Permission leaks | `recovery:status` shows a grant only to the device it is for. `account:overview` shows `allowed` without the nonce. Other accounts get NOT_FOUND. |
| Old releases after more than 5 rotations, restarts, and the publisher removed | Each history record carries all older keys and signers. A newly admitted or recovered device reads them through `LibraryAccess`. Tested with 7 rotations, a restart and the publisher removed. |
| Historic signers without granting trust | `releaseTrust` maps every non-pinned history signer to a removed-style entry, capped at the last generation it may have held. When both are known, the stricter of that and the vault's own record wins. |
| Races, lost replies, failed writes | Compare-and-set on `replaces`. `retried` re-sends on connection errors only. The server's replay paths. A vault-persisted pending registration. History failures never fail a rotation. |
| Pending clients | Inventories, history and envelopes need a trusted device. `recovery:open` needs a live permission plus the recovery key's signature. |

## Main-process API for releases and other encrypted content

`CloudService.libraryAccess()` returns `LibraryAccess | null`, defined in
[packages/cloud/lifecycle.ts](../packages/cloud/lifecycle.ts). It returns null unless the machine is connected and holds the
current key. It lives in the main process only; nothing of it crosses IPC.

```ts
type LibraryAccess = {
  device: () => { accountId: string; deviceId: string; signing: KeyPair };
  keyGeneration: () => number;                         // the account's current generation
  keys: (generation: number) => { key: string; encrypt: boolean } | null;
  trust: () => { accountId: string; pins: Pin[]; removed: { signingKey: string; keyGeneration: number }[] };
  provenance: () => { generation: number | null; signers: HistoricSigner[] };
};
```

How it behaves:

- `keys(g)` answers the keys this device opened from its envelopes. For older generations it uses the authenticated history.
  `encrypt` is true only for the current generation, and only while this device may encrypt with it.
- `trust()` is the release trust:
  - pinned devices from the vault;
  - every other signer this device can authenticate, as `removed` with the newest generation it may have held. A release
    signed by such a signer verifies only for a generation at or below that one.
- Every function reads live state. After the session ends, `keys` answers nothing and `trust` throws `CLOUD_STATE`.

`device`, `keys`, `keyGeneration` and `trust` are exactly the `ReleaseClientOptions` fields of
[packages/cloud/releases.ts](../packages/cloud/releases.ts):

```ts
const access = cloud.libraryAccess();
if (access) new ReleaseClient({ transport, http, device: access.device, keys: access.keys, keyGeneration: access.keyGeneration, trust: access.trust });
```

The release continuity test in [tests/cloud-recovery.test.ts](../tests/cloud-recovery.test.ts) does exactly this.
`provenance()` is for display and audit: who could have signed, up to which generation, and from which record.

## Server functions

| Function | Who | What |
| --- | --- | --- |
| `recovery:status` | any device of the account | See "Locked library" above. Trusted devices also get the recovery key's full detail and the newest history generation. |
| `recovery:create` | trusted | Registers a recovery key: root, statement, envelope, `replaces`. Rate-limited and audited. |
| `recovery:refresh` | trusted | Stores a newer recovery envelope for the current key. |
| `recovery:history`, `recovery:putHistory` | trusted | Reads the newest three records at or below `atMost`. Inserts one record. |
| `recovery:authorize` → `authorizeConfirmed` | person, recent verification | Gives a permission to one pending device of the person's own account. |
| `recovery:open` | pending device with a permission | Reads the recovery copy. |
| `recovery:finish`, `recovery:reset` | pending device with a permission | Become the key holder by recovering, or start a new library. |

The tables are in [convex/lib/recoveryTables.ts](../convex/lib/recoveryTables.ts):

- `recoveryKeys`: one per account;
- `recoveryGrants`: expired grants are swept by maintenance;
- `keyHistory`: insert-only.

`accounts.libraryFrom` records where the current library began after a reset. The audit kinds are `recovery.created`,
`recovery.allowed`, `library.recovered` and `library.reset`.

## Residual risks and limitations

- **A removed device colluding with the server.** Suppose a device was removed after the current recovery key was made, and it
  kept the library key of that time. Together with a malicious server, it could serve a recovering device forged history:
  invented older keys or signers. It still never learns the key made at recovery, and anything published after it was removed
  stays out of its reach. To limit this, the desktop suggests making a new recovery key once a machine has been removed since
  the current one was made (`removedSince`).
- **An outdated recovery envelope.** If no linked machine refreshed it after the last renewal (for example, the last renewal
  came from an old Kiln), recovery opens the newest sealed generation. It then says that anything encrypted after that can't be
  read.
- **A forgotten signer.** A removed signer that no history writer knew about is not carried forward. Its releases do not verify
  on new devices.
- **Starting over** deletes the old library's releases in the background, not at once: for a few minutes after a reset the old
  releases still count against the allowance and still appear (unreadable) to a machine that lists them.
- **Downgrade.** The vault's device record gains optional fields. Kiln versions from before this slice use a strict schema and
  will refuse the vault.
- **Messages.** A problem message stays in the Recovery key dialog until the next action.
- **Windows file handling is tested only on Windows CI.** The access-list step runs Windows PowerShell; the Linux machine this
  was written on could only run it with a simulated platform. `npm test` on the Windows runner saves a real recovery file through
  it (tests/recovery-file.test.ts, tests/cloud-recovery.test.ts).
- **A key Kiln can't recognise.** A key inside a compressed or encrypted file, or rewritten by hand (re-encoded, split oddly),
  isn't recognised in a skill.
- **Unverified against live services.** Clerk's recent-verification step and the Convex deployment were not run against live
  services. The tests use convex-test and the fake Clerk of [tests/cloud-fixture.ts](../tests/cloud-fixture.ts).

## Tests

- [tests/cloud-recovery.test.ts](../tests/cloud-recovery.test.ts) runs against the real Convex functions, through convex-test,
  with simulated machines. It covers:
  - protocol units;
  - two and three devices;
  - a library locked after every device is removed;
  - wrong, damaged and foreign files;
  - release continuity across 7 rotations, a restart and the removed publisher;
  - relay tampering: a substituted recovery key, a forged sealed key with forged history, a flipped record, and an envelope at
    the wrong generation;
  - interrupted recovery: a failed write, a lost answer, a racing machine, all answers lost, and a restart;
  - starting over;
  - permissions: isolation, a recent verification, reuse, binding, expiry, the wrong signer and replay;
  - the hourly limit on permissions, per account, and that it lifts after the hour;
  - interrupted creation of a recovery key;
  - a recovery copy older than the last renewal.
- [tests/recovery-file.test.ts](../tests/recovery-file.test.ts): saving only as a new owner-only file; an existing valuable or
  identical file untouched; failed writes, flushes and read-backs; a file swapped in; links, folders, devices, pipes and oversized
  or growing files when reading; cancelling; the Windows order of steps (simulated).
- [tests/private-material.test.ts](../tests/private-material.test.ts): a synthetic key found in every place and encoding, the
  cleaned draft, and both manual sync and sharing refusing it, with no key in any message or log.
- [tests/cloud-recovery-ui.test.ts](../tests/cloud-recovery-ui.test.ts) renders the desktop's locked library, the note and the
  dialog, and the account site's card, and checks that no key or path is ever shown.
- [tests/desktop/cloud-recovery.spec.ts](../tests/desktop/cloud-recovery.spec.ts) runs the built renderer in Electron with a
  simulated Kiln Cloud. It covers allowing recovery, a refused file, recovering, the removed-machine notice and making a new
  key, and checks that the renderer only ever asks for steps.
