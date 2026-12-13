# Kiln Cloud remote requests: the receiving machine's local half

Kiln Cloud phase 3 (docs/KILN_CLOUD_PLAN.md, "Remote requests"). Another of the person's machines asks this one to install one
exact revision, already approved here, into one personal skill location. This document covers the worker-side operation API that
plans, applies, records and reconciles such a request on the receiving machine, the gate the main process uses to allow or stop
it, and the checks around it. See [Remote requests](KILN_CLOUD_REQUESTS.md) for the relay, sender, receiver and consent flow.

It also covers two fixes to manual sync installs from the bundle review: a plan applied must be the plan previewed, and a skill may
bundle a file named `.instruction`.

| Part | File |
| --- | --- |
| Operation API (propose, apply, status, cancel) | `packages/domain/cloud-operations.ts` (`CloudOperations`) |
| Write gate shared by main process and worker | `packages/domain/cloud-gate.ts` (`RemoteWriteController`, `sharedGate`, `closedGate`) |
| Router routes, gate option | `packages/domain/router.ts` (`cloudLocal.remote*`, `RouterOptions.remoteWrites`) |
| Deployment hooks | `packages/deployment/service.ts` (`apply(input, { check })`, `recover({ planId })`, `attempts(planId)`, single-file staging, stage clean-up, journal `touched`/`failed`) |
| Manual sync plan binding | `packages/domain/cloud-local.ts` (`previewInstall`, `applyInstall`) |
| Machine report trigger | `packages/fleet/triggers.ts` (`cloudLocal.remoteApply`, `cloudLocal.remoteStatus`) |
| Tests | `tests/cloud-operations.test.ts` |

Nothing in the desktop's main process, its worker start-up, the renderer or the CLI changed. Until the main process passes a gate,
every remote request is refused (`REMOTE_WRITES_OFF`) and nothing is planned or recorded.

## Fixes to manual sync installs

**A plan applied must be the plan previewed.** Before, `cloudLocal.applyInstall` read the plan file from the private `plans`
folder and the deployment checked that file only against itself. Writing plan B's contents into `plans/A.json` under A's ID made
`applyInstall({ planId: A })` install B and report it verified. Now `previewInstall` keeps what it showed in the worker's memory:
plan ID, item, revision, target, the target's root and skill location, destination, operation, the state it replaces, the files'
digest, expiry, library identity and size. `applyInstall` refuses a plan it never previewed (`PLAN_NOT_FOUND`, for example after a
worker restart: preview again). The deployment calls back under the library lock, after its own checks and immediately before it
stages anything, and every field must still match (`PLAN_TAMPERED`, `TARGET_CHANGED`, `LIBRARY_MISMATCH`, `PLAN_EXPIRED`,
`NOT_A_SKILL`, `TARGET_TOO_LARGE`). A plan applied again still returns its first receipt, which must also match the preview.

The contract stays compatible. `applyInstall({ planId, expectState, confirm: true })` works as before. The main process may also
pass `itemId`, `revision` and `targetId` as further expectations, the values it showed the person, and any mismatch is refused.
packages/cloud/sync.ts keeps working unchanged. Its owner may add those three fields to `syncApply`'s call (`plan.itemId`,
`plan.revision`, `plan.targetId` are already held in the consent).

**A skill may bundle a file named `.instruction`.** The deployment wrote any bundle with a `.instruction` key as a single file (the
form of agents and instruction resources). An approved skill with such an attachment passed freezing and preview, then failed
with `STAGING_FAILED` and left a `<folder>.kiln-stage-<id>` file beside the skills. A bundle is now a single file only when
`.instruction` is its only key. A skill always has `SKILL.md`, so it is always a folder and the attachment installs as an ordinary
file. Separately, when staging fails before the destination is touched, the deployment removes what it staged (named for that
receipt) and closes the journal, so no sibling is left and nothing needs recovery. A failure after the destination moved is still
left to `recover()` as before.

**A failure before the destination is touched keeps the copy Kiln's.** Before, such a failure still wrote a `partial` receipt.
That receipt became the folder's latest, so the installed copy's own receipt read as `superseded`, a fresh preview was blocked
(`TARGET_UNMANAGED`), and rollback of the copy was lost, although nothing there had changed. Now:

- The journal carries `touched: false` until just before the first rename at the destination, written to disk first.
- An attempt fails "untouched" when no rename at the destination succeeded (a rename that fails moves nothing) and no backup exists.
  Such an attempt writes **no receipt**. The copy keeps its owner, its receipt history and its rollback, and verifies as before.
- It removes the stage only if this attempt created it (`mkdir`/exclusive open succeeded). The journal closes with
  `failed: <error>` as the evidence, and the error is thrown to the caller as before.
- If the clean-up itself fails, or the process dies mid-staging, the journal stays open with `touched: false`. `recover()` then
  removes that attempt's stage and closes the journal the same way, again with no receipt (`not started: nothing was replaced`).
  The stage is named for the receipt and was checked absent before the journal was written. It holds only library bytes.
- A failure after something moved, or a journal from before this field existed, is unchanged: a `partial` receipt, and
  `recover()` finishes it, restores it or leaves it for inspection.
- With no receipt, the plan isn't used up by the failure. Applying it again re-runs every check under the lock. Manual sync's
  preview binding still applies. A remote operation never retries: its record has ended.

## Flow

```
Sender machine                 Kiln Cloud            Receiving machine: main process                 Receiving machine: worker
preview, sign request  ─────►  deliver to target ─► verify envelope, grant, entitlement,
                                                    replay; map location ID → targetId
                                                    cloudLocal.remotePropose(request) ─────────────► plan here, record 'proposed',
                                                                                                      keep binding in memory
                                                    ◄─────────────────────────────── proposal (intent digest, files, folder)
                                                    native prompt: sender, files incl. scripts,
                                                    invocation, location/folder, create/replace
                                                    declined → cloudLocal.remoteCancel
                                                    confirmed → fresh online claim (membership,
                                                    grant, revocation, entitlement)
                                                    ticket = gate.issue()
                                                    cloudLocal.remoteApply({ intent, ticket }) ────► recheck under lock, ticket last;
                                                                                                      record 'applying'; journal;
                                                                                                      switch; receipt; read back
                                                    ◄─────────────────────────────── result (verified / skipped / …)
                                                    gate.revoke(ticket) (no-op once used);
                                                    sign result; send
lost answer? ◄── ─── ─── ───   redeliver   ─── ─► cloudLocal.remoteStatus(operationId) ───────────► reconcile from record,
                                                                                                      journal and receipts
```

## The gate (`packages/domain/cloud-gate.ts`)

A `SharedArrayBuffer` of 33 `Int32` slots. The main process opens, closes, issues and revokes. The worker reads it and makes only
one kind of write: it uses up a ticket it was handed. The renderer never sees it.

- Slot 0 is the **epoch**: 0 while remote writes are off. `open()` picks a new epoch and never reuses one. Every proposal is
  bound to the epoch it was made in, so `close()` followed by `open()` invalidates all earlier proposals and tickets, including
  worker calls that are already queued.
- Slots 1–32 hold **tickets**. `issue()` authorizes one write under the current epoch, and `revoke(ticket)` withdraws it at once.
  A ticket withdrawn while the write is queued, or while it waits for the lock, stops it.
- A ticket is **single use**. Under the library lock, after every other check and the expiry once more, the worker calls
  `consume(ticket)` immediately before recording the operation. This is a compare-and-exchange of that slot from the ticket's own
  value to 0, with the epoch read again after. Only one caller can win, and only while the ticket is still held under its epoch.
  When an `apply` call ends any other way (refused, declined, a duplicate, an unknown ID, or a call that answers with a recorded
  result), the ticket it came with is withdrawn in the same way before the call returns. One ticket can never authorize a second
  operation, or a second attempt at the same one.
- The worker never writes a non-zero value. It can't issue, restore or extend a ticket. Ticket values come from the controller's
  counter, not the slot, and are not reissued until it wraps after 2³¹ tickets. A stale `revoke` or `consume` of an old ticket
  therefore can't clear a slot since given to a fresh one. `revoke` after the worker used a ticket is a harmless no-op.

```ts
// Main process (owner)
export class RemoteWriteController {
  readonly buffer: SharedArrayBuffer;
  get epoch(): number;                // 0 while closed
  open(): number;                     // new epoch; earlier proposals and tickets stay invalid
  close(): void;                      // off now; clears every ticket
  issue(startBy?: number): GateTicket; // remote installs pass the authorization deadline on the local clock
  revoke(ticket: GateTicket): void;   // withdraw, or free the slot after the write answered
  reader(): RemoteWriteGate;
}
// Worker
interface RemoteWriteGate {
  epoch(): number;
  holds(ticket: GateTicket): boolean;     // still authorized (read only)
  consume(ticket: GateTicket): boolean;   // use it up: CAS its slot from its value to 0; true only for the one winner
}
export function sharedGate(buffer: unknown): RemoteWriteGate;   // anything but a controller's buffer → closed
export const closedGate: RemoteWriteGate;                        // the default: consume() is always false
```

### Integration (main transport owner)

`apps/desktop/main.ts` owns one controller for the app lifetime. `backend.ts` passes its buffer to every worker, and
`backend-worker.ts` supplies a reader to the router, including on attach. `CloudRemote` opens the gate only for a live,
trusted receiver with local opt-in, a confirmed install permission, a live lease and a successful build trust check.
It closes on disable, permission withdrawal, disconnection, pause, worker exit, suspend, account or library change and quit.
Local changes to personal targets and install choices withdraw queued tickets before the change. Reopening never restores an old ticket.

The CLI builds its `Router` without `remoteWrites` and refuses every `cloud*` resource. The desktop never forwards `cloudLocal.*`
from a window. Both are tested.

## Operation API (`cloudLocal.remote*`, main process only)

All inputs are strict: an unknown field, such as a path, `force`, a command or another action, is rejected as invalid input.
Every result is an `OperationResult`. A proposal is the only other answer.

```ts
// cloudLocal.remotePropose
type OperationRequest = {
  operationId: string;          // [A-Za-z0-9_-]{16,128}, from the signed envelope
  action: 'install';            // the only action
  library: string;              // the account library identity (32 hex); must be this library's
  itemId: string; revision: string; rendered: string;   // exact revision and its rendered digest (renderedDigest)
  location: 'agents' | 'claude' | 'codex' | 'copilot';  // what the sender named…
  targetId: string;             // …mapped by the main process to a personal target the person chose
  prior: { state: 'absent' } | { state: 'installed'; digest: string; revision?: string };  // what the sender saw here
  expiresAt: number;            // the envelope's expiry, ms since epoch
};
type OperationProposal = {
  state: 'awaiting-confirmation'; operationId: string; intent: string;   // intent = digest of the binding
  itemId: string; revision: string; rendered: string; title: string; location: SkillLocation; folder: string;
  operation: 'create' | 'replace'; replaces: { revision: string; digest: string } | null;
  files: (FileReview & { change: 'added' | 'changed' | 'same' })[];       // sizes, sha256, script and native flags
  removed: string[]; totalBytes: number;
  invocation: { before: Invocation | null; after: Invocation };
  expiresAt: string;            // min(request expiry, now + 10 min, plan expiry)
};

// cloudLocal.remoteApply
type ApplyInput = { operationId: string; intent: string; authorization: GateTicket; confirm: true };
// cloudLocal.remoteStatus, cloudLocal.remoteCancel
type IdInput = { operationId: string };

type OperationResult = {
  operationId: string;
  state: 'awaiting-confirmation' | 'verified' | 'skipped' | 'denied' | 'expired' | 'failed' | 'unknown';
  code: string | null; message: string | null;   // fixed text per code; never a path or local error text
  written: boolean;                              // whether files here changed because of this operation
  itemId: string | null; revision: string | null; location: SkillLocation | null; folder: string | null;
  receipt: { id; revision; hash; previousHash; previousRevision; status; createdAt } | null;
  check: { state: 'verified' | 'drifted' | 'missing' | 'superseded' | 'unreadable' | 'unrecorded' | 'mismatched' | …;
           verified: boolean } | null;  // the evidence now, read again on every call
  at: string;
};
```

`state` is the outcome when the operation ended. It stays what it was, so a redelivered call gets the same answer. `check` is
never stored or replayed. Every call reads it again from the evidence on this machine:

- `unrecorded`: the receipt the result names is no longer recorded here.
- `mismatched`: that receipt is not this operation's, or not what the result says. Its plan, item, revision, target, folder or
  bundle hash differ from the binding, or its revision, hashes or time differ from the result's copy.
- Otherwise the receipt is read back. `superseded` means a newer receipt for the folder. `rolled_back`, `uninstalled` and
  `partial` are its status. `unreadable`, `missing` and `drifted` describe the files. `verified` means the files match the
  receipt.
- `verified: true` only for `verified` while the revision still has a local approval here.

**An install is done for the sender only while `state === 'verified'` and `check?.verified === true`.** The handler must sign a
success only then. Otherwise it reports the recorded outcome together with the current check, never a success from `state`
alone.

The worker also exports `CloudOperations`, `operationRequestSchema`, `operationIdSchema`, `OperationBinding` and
`OPERATION_TTL_MS` for the handler and its tests.

### What propose checks (nothing written but the plan and the record)

Request not expired. No merge from GitHub in progress (fail closed if that can't be told). This library has a Kiln Cloud identity
and it is the request's. The target exists, is personal and installs into the named location. The item is a skill, not in the
trash and has no unresolved Git conflict. The exact revision exists, is a skill and has a **local** approval (imported approvals
don't count, and nothing is ever approved here). Its rendered digest equals the request's. It fits in 25 MiB. Then the deployment
makes the plan, which refuses links on the way. The plan is refused when:

- Kiln wrote this folder before and it is empty now. The copy was removed on this machine, by hand, by uninstall or by a local
  rollback (`REMOVED_HERE`), and only this machine puts it back.
- Someone else's folder is there (`TARGET_UNMANAGED`), or the Kiln copy was edited (`TARGET_DRIFTED`).
- What is there is not what the sender saw (`STATE_CHANGED`). A first install needs an empty folder. An update needs an unchanged
  Kiln-owned copy with the sender's digest and, when given, revision.
- The same bytes are already there (`ALREADY_INSTALLED`).

The binding records the operation ID, request digest, library, item, revision, rendered digest, approval time, target ID, root,
location, destination and folder, plan ID, operation, expected and proposed state, the owning receipt and its revision, the epoch,
and the proposal and expiry times. Its digest is the `intent` the person confirms.

### What apply checks, in order

1. The operation was proposed by this worker, since its last restart, under this intent (`INTERRUPTED`, `INTENT_MISMATCH`).
2. The ticket is held and belongs to the proposal's epoch (`AUTHORIZATION_REVOKED`, `REMOTE_WRITES_OFF`), and the proposal hasn't
   expired. This is a cheap pre-check before waiting for the lock.
3. Under the library lock, after the deployment's own checks (approval through rendering, plan integrity, expiry, `expectState`,
   ownership), the operation runs its own:
   - not expired
   - the plan on disk is the bound plan, field for field, and is not blocked
   - the target has the same ID, is personal, has the same root and location
   - the library identity is the same, and no merge is in progress
   - the item is a skill, not deleted, with no Git conflict
   - the rendered digest is the same
   - the same local approval still exists (`APPROVAL_CHANGED` if it was replaced)
   - the destination state and its owning receipt are the same
   - a first install's folder still has no receipt history
   - no link is there
   - **last, the expiry once more, then the ticket, used up** (`consume`: single use, atomic)
4. The record is written as `applying` with the binding, before the journal and the first staged file.
5. Journal, stage, switch, receipt, then the files are read back against the receipt. The result is `verified` only when they
   match and the revision is still approved here.

Each operation gets one attempt. Any refusal ends it, and a retry needs a fresh preview, a new operation ID and a new ticket. A
redelivered `remoteApply` or `remotePropose` for an operation that has run answers with its recorded result and writes nothing,
even with the gate closed and with a used or withdrawn ticket. Another request under a known ID gets `OPERATION_DUPLICATE`. A
ticket presented with any `remoteApply` is used up or withdrawn by the time it answers.

### Crashes, restarts and lost answers

| When it stopped | What `remoteStatus` (or a redelivered call) answers | Files |
| --- | --- | --- |
| Proposed, worker restarted before apply | `expired` / `INTERRUPTED` | none written; never resumed |
| Ticket used, then recording `applying` failed | `expired` / `INTERRUPTED` (the ticket stays used) | none written |
| Recorded `applying`, journal never written | `expired` / `INTERRUPTED` | none written |
| Staging failed before the folder was touched | `failed` / `STAGING_FAILED`, `written: false`, no receipt | stage removed, folder untouched; the copy keeps its owner, receipt and rollback |
| Stopped mid-staging and the stage couldn't be removed yet | `failed` / `RECOVERY_REQUIRED`, `written: false` (the journal proves the folder untouched); once removed, `STAGING_FAILED` | stage removed by recovery, no receipt |
| Switched, receipt not yet written | journal recovery writes the one receipt → `verified` | not written again |
| Switch half done | journal recovery restores the previous copy → `failed` / `RESTORED`, or finishes it → `verified` | per journal |
| Files changed since, recovery can't decide | `failed` / `RECOVERY_REQUIRED`, record kept `applying` | left for inspection; asking again retries recovery |
| Applied, answer lost | the recorded result, with `check` read again now (receipt deleted → `unrecorded`, replaced → `mismatched`) | not written again |

Reconciliation recovers only the journal of that operation's plan (`DeploymentService.recover({ planId })`), so an unrelated
broken journal doesn't block it.

### States and codes

- `denied`: `REMOTE_WRITES_OFF`, `AUTHORIZATION_REVOKED`, `INTENT_MISMATCH`, `CANCELLED`, `PLAN_TAMPERED`, `RECORD_DAMAGED`,
  `OPERATION_DUPLICATE`.
- `expired`: `OPERATION_EXPIRED`, `PLAN_EXPIRED`, `INTERRUPTED`.
- `failed`: `APPLY_FAILED`, `STAGING_FAILED`, `RESTORED`, `RECOVERY_REQUIRED`, `NOT_VERIFIED`, `OPERATION_FAILED`. Also any refusal
  after files changed.
- `skipped`: every other refusal about this machine's state. For example `TARGET_DRIFTED`, `TARGET_UNMANAGED`, `REMOVED_HERE`,
  `STATE_CHANGED`, `ALREADY_INSTALLED`, `SYMLINK_REJECTED`, `GIT_CONFLICT`, `APPROVAL_REQUIRED`, `APPROVAL_CHANGED`,
  `RENDERED_MISMATCH`, `LIBRARY_MISMATCH`, `TARGET_CHANGED`, `TARGET_NOT_PERSONAL`, `TARGET_NOT_ENROLLED`, `ITEM_NOT_FOUND`,
  `NOT_A_SKILL`, `TARGET_TOO_LARGE`, `LIBRARY_BUSY`, `TOO_MANY_WAITING`, `PLAN_ALREADY_USED`.
- `unknown`: `OPERATION_NOT_FOUND`.
- `verified` and `awaiting-confirmation` have no code.

### Records

Records are stored at `<private>/cloud/operations/<operationId>.json`: phase (`proposed`, `applying`, `done`), request digest,
binding, intent and result. Every read validates the schema, that the intent is the binding's digest and that the IDs match. A
`proposed` or `applying` record has no result. A `done` record's result must be one this code could have written:

- It is for this operation, with the binding's item, revision, location and folder.
- Its message is its code's fixed text, and its state follows from its code.
- It has a receipt exactly when it has a check, and that receipt carries the binding's revision and bundle hash.
- `verified` needs no code, `written: true` and an `applied` receipt.

Anything else is `RECORD_DAMAGED` and never treated as absent. Records are kept 30 days and at most 2,000, pruned at most hourly
when proposing. Proposals waiting in memory are capped at 100. Expired proposals, or proposals from a closed epoch, end when the
next one arrives.

## Main-process checks

`packages/cloud/remote.ts` obtains a verified envelope and decrypted details from `RequestClient`. It resolves a personal target
using the local permission, checks the library, wanted choice, signed release head and bundle, and proposes one operation.
The main window shows the diff read from the exact local revisions. A native dialog identifies the sender, folder, location,
revision, operation and risks. Declining cancels the proposal. A late prompt reply cannot revive a previous session or permission.

After confirmation and an online claim, the main process revalidates the proposal and the current release, watches for withdrawal,
and obtains fresh online authorization for this claim. It passes the resulting local `startBy` deadline with the ticket.
The worker checks both deadlines under lock before consuming the ticket. The main process revokes the ticket in a finally block.

A signed success requires the matching operation, a verified read-back and a matching applied receipt. Only a digest of the receipt
is included. If an answer goes missing, `remoteStatus` reads the existing operation. Rollback, paths and full receipts stay local.

Phase 3 starts with confirmation for every request. The worker cannot tell whether a person confirmed. The main process is the
trust boundary for that, which is why the worker accepts calls only from the main process, binds the confirmed `intent` and
requires a ticket. Pre-authorized updates need their own grant type and review before the handler may skip the prompt.

## Limitations and follow-ups

- **Release trust.** The gate remains closed on development builds and wherever signature or update-chain verification is unavailable.
- **Confirmation is the main process's.** Nothing in the worker can verify that a person, not code, confirmed.
- **Approval binding.** The binding uses the newest local approval's `createdAt`. Approving the same revision again after the
  proposal ends it (`APPROVAL_CHANGED`).
- **Diff text.** The proposal lists files with sizes, digests and change status, not text. The prompt reads text from the
  revisions.
- **Failures after the switch began.** A failure before the destination is touched no longer writes a receipt (see the fixes
  above). A failure after something moved still writes a `partial` receipt. When `recover()` puts the previous copy back, it
  writes a `rolled_back` receipt for the failed attempt. Either becomes the folder's latest, so the restored copy reads as not
  Kiln-owned, although its bytes equal the old receipt's, until it is reinstalled locally. This fails closed, but it is coarse.
- **Journals from older versions.** A journal without `touched` is treated as possibly touched, as before.
- **Renamed revisions.** `check` compares the receipt's revision with the operation's. If the provenance migration
  (`domain/provenance.ts`) later renames that revision, the installed bytes don't change, but an earlier operation's check reads
  `mismatched`. That fails closed; a new request verifies normally.
- **Records and receipts aren't signed locally.** Validation catches a changed or inconsistent record and a receipt that isn't
  the operation's. Someone who can write this machine's private folder can still forge a consistent record and receipt. They can
  also write the skill folder directly, so the private folder stays the local trust root. `check` still reads the files.
- **Single attempt.** `LIBRARY_BUSY` while waiting for the lock ends the operation. The sender re-previews.
- **Library identity required.** A library without a Kiln Cloud identity refuses every request (`LIBRARY_MISMATCH`).
- **Result delivery.** A removed machine or expired result window can prevent delivery. Recovery still uses the local journal.

## Evidence

`tests/cloud-operations.test.ts`, on isolated machines (own library, private folder and home):

- **Manual sync.**
  - Plan file swap: the reported attack is refused (`PLAN_TAMPERED`), and neither skill is installed or staged.
  - Expectations from the main process are honored.
  - A plan from before a restart is refused (`PLAN_NOT_FOUND`).
  - A `.instruction` attachment installs as a file in the skill folder.
  - A staging failure leaves no `.kiln-stage-` sibling and nothing to recover.
- **Off by default.** No gate: `REMOTE_WRITES_OFF`, no plan file, no record, nothing written. Foreign buffers are closed gates. The
  CLI refuses `cloudLocal remoteApply`.
- **Install, once.**
  - The proposal names no path and points out scripts.
  - A redelivered request gets the same proposal, and a different request under the same ID gets `OPERATION_DUPLICATE`.
  - Nothing is written before confirmation, and `confirm` is required.
  - The result is verified and the record keeps plan and binding.
  - Redelivered apply and propose, a restart and `remoteStatus` give the same receipt, with one receipt and an unchanged mtime.
  - A later edit shows in `check` and the outcome stays `verified`.
- **Update.** Only over an unchanged Kiln-owned copy with the sender's digest and revision. `ALREADY_INSTALLED` and
  `STATE_CHANGED` are refused. Local rollback still works.
- **Denied.** Intent mismatch (one attempt), a revoked ticket, a forged ticket, a proposal from a previous epoch with a fresh
  ticket, abandoned proposals ended by the next one, a closed gate while waiting, a cancellation, an expired request, and expiry
  by the 10-minute cap (injected clock).
- **Withdrawn while waiting.** Another thread holds the library lock, withdraws the ticket after 400 ms and releases. The waiting
  apply is refused under the lock and nothing is written.
- **Local state under the lock.**
  - Drift after confirmation, with the edit kept.
  - Approval withdrawn after confirmation.
  - A plan file swapped after confirmation.
  - A link put in place after confirmation, and one already there, with nothing written through it.
  - An unmanaged folder.
  - A copy removed by hand, and one removed by local rollback.
  - Another library, a wrong rendered digest, a remapped location, a project target, an unknown target.
  - Extra fields (`destination`, `force`, `action: rollback/approve`, `command`).
  - A merge in progress, before and after confirmation.
  - An independent batch entry still installs.
- **Crash after switch.** The receipt write fails after the switch. The answer is `RECOVERY_REQUIRED`, with the record still
  `applying`. After a restart, `remoteStatus` finishes the journal into one receipt, `verified`. Redelivered calls give the same
  receipt, with no second write and no leftover siblings.
- **Crash before write.** A proposal from before a restart is never resumed (`INTERRUPTED`), and nor is its redelivery. A journal
  write failure after the record ends `INTERRUPTED` with nothing written. A record edited on disk gives `RECORD_DAMAGED`.
- **Single-use tickets.**
  - The reported case: two proposals and one ticket. The first is verified and uses the ticket up. The second gets
    `AUTHORIZATION_REVOKED` and writes nothing. Redelivering the first still returns its receipt.
  - The freed slot is reissued. A stale `revoke`, and the stale ticket presented again, leave the fresh ticket alone, and the
    fresh ticket then works.
  - Tickets presented with a declined (`CANCELLED`) or refused (`INTENT_MISMATCH`) call are withdrawn and authorize nothing
    later. So is one the main process revoked.
  - A crash after the switch uses the ticket, which then authorizes nothing else before or after a restart. The same operation
    still gets its one result.
  - A failure recording `applying` after the ticket was used: the ticket is gone, and the operation is `INTERRUPTED` after a
    restart with nothing written.
  - The buffer never holds a value the main process didn't issue.
- **Current evidence.**
  - The reported case: the receipt and `SKILL.md` deleted, then a restart. `remoteStatus`, a redelivered apply, propose and
    cancel all keep `state: 'verified'` with `check: unrecorded, verified: false`, and nothing is written again.
  - Restoring the receipt, then the files, brings `verified` back.
  - A receipt changed on disk (hash, plan, time, previous hash), or a record pointed at an unrelated valid receipt, gives
    `mismatched`.
  - A record carrying another bundle's receipt, a tampered result (check, item, folder, message, code, state, written, operation
    ID, receipt), or another operation's success copied into a record gives `RECORD_DAMAGED`.
  - Drift, a withdrawn approval and a newer local install each show in `check`.
- **Staging failure keeps ownership.**
  - Manual sync: a failure writing the stage of an update leaves the first receipt `verified`, with no partial receipt and a
    closed journal carrying the error.
  - A crash mid-staging (the clean-up fails too) leaves an open `touched: false` journal. `recover()` removes the stage and writes
    no receipt.
  - A fresh preview is an unblocked `replace` over the owned copy. It applies and verifies, and rollback restores the first
    install.
  - Remote: the same failure answers `failed` / `STAGING_FAILED`, `written: false`, also after a restart. The crash variant
    answers `RECOVERY_REQUIRED`, `written: false`, then `STAGING_FAILED` once recovered. A fresh request then updates the copy
    and verifies, and local rollback works.
- **The tests catch each bug.** On a scratch copy with each fix reverted in turn, the new tests fail on exactly the reported
  behaviour:
  - a second operation `verified` with one ticket
  - `check: verified` with the receipt and files gone
  - a `partial` receipt, and a check of `partial` instead of none
