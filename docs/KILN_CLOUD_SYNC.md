# Kiln Cloud manual skill sync

Phase 2 of [KILN_CLOUD_PLAN.md](KILN_CLOUD_PLAN.md): publish approved skills to the account library, review and install them on
another machine, and keep both machines' work safe. It is built on [encrypted bundles](KILN_CLOUD_BUNDLES.md) and
[releases](KILN_CLOUD_RELEASES.md). Installs require a local preview and confirmation. Kiln can retry confirmed publications and send future approvals for skills you choose.

## Where it is

**Machines → Skills in Kiln Cloud** (a tab beside the machine tiles, once this machine is connected). It lists the account
library beside this one: every skill in either, including skills that are **only in Kiln Cloud** and not in this library.

| Column | Shows |
| --- | --- |
| Skill | Title and folder name; "left out here" when it is excluded from Sync here on this machine |
| Here | Approved revision, a newer draft, "Draft" or "Not in this library"; **not on GitHub** for a received approval held back from GitHub |
| Kiln Cloud | How the two relate (below), whether the current version came from this machine, waiting versions, "older state served", "publishes approvals", a waiting or failed publication |
| On this machine | One chip per personal target, with the profile and skills folder to distinguish similar locations. Solid means wanted here. Dashed means unselected. State: installed, outdated, edited outside Kiln, not installed by Kiln, deleted outside Kiln. Clicking a chip changes whether it is wanted |

| Relation | Meaning |
| --- | --- |
| Up to date | The approved revision here is the current one in Kiln Cloud |
| Title or description differs | Same files, different metadata (a metadata-only revision): installed bytes don't change |
| Newer in Kiln Cloud | Another machine published a revision this machine hasn't approved |
| Newer here | This machine published; it approved something newer since |
| Changed here and in Kiln Cloud | Both changed since they last agreed |
| Only in Kiln Cloud / Only in this library | One side only |
| Withdrawn | Not offered for new installs; installed copies stay |
| Can't open here yet | This machine can't verify or decrypt the current version |

Each row has one contextual button (Review…, Compare…, Publish…, Install…) and a menu with every action, disabled with the
reason when it doesn't apply: Publish to Kiln Cloud, Review what's in Kiln Cloud, Compare versions, Install here, History,
**Publish future approvals**, **Sync on this machine**, **Publish to GitHub** (for a held received approval), Open in library,
Withdraw from Kiln Cloud. Filters: All, Needs a look, In this library, Only in Kiln Cloud, and a name filter. The bar has
**Check again**, **Export…** and **Sync here…**, the usage meter, "Read-only" when the server limits access, and the publications
waiting to go out with **Try again** and **Drop**.

## The flows

**Joining an account library on a new machine.** In **Machines → Skills in Kiln Cloud**, compare the skill count, example
titles and short library code. **Export…** uses the same codes. Check the details again in the confirmation dialog.
**Join** permanently connects the current local library to the selected account library. It writes `cloudLibrary` in
`workbench/workbench.json`. Joining installs, approves and replaces nothing. A library that already has an identity keeps
it (`LIBRARY_MISMATCH`). Publishing a first account release can establish an identity too. Making a guest link leaves
this choice open.

Kiln reads every page of the account's libraries and counts each listed skill once, including withdrawn or unreadable
skills. The count can exceed the number available to install or export. Head pages must advance in item order and match
the library's change counter. Kiln checks signatures and opens revision records until it can show up to two safe titles,
even if the first readable skill is on a later page. It also checks remembered heads for rollback. Discovery downloads
no skill files. A verified revision must match both the library and item digests for this account. Libraries that can't
be identified safely are counted separately and cannot be joined.

The window sends back a temporary choice handle. Kiln checks the account session, local library, access, change counter
and verified details again before joining. The worker checks which library is open before writing. If anything changed,
use **Check again** and make a fresh choice. The server only sees the account-scoped digest of the library identity.

**Publish.** Only an approved revision of this library can be published; a received one can't (no echo). The preview shows
every file with its size, scripts and native programs flagged, the total size, how agents may invoke it, likely secrets and
personal paths (publishing them needs an explicit acknowledgement), and what a cleaned draft would remove (**Save a cleaned
draft** makes an ordinary draft to review and approve). If the skill is withdrawn, publishing needs **"replace the withdrawal"**
ticked. **Publish** freezes exactly that revision (the worker re-checks everything the preview showed, under the library lock),
queues it privately with the head state seen at the preview, then uploads. The answer is `current`, `candidate` (the skill
changed in Kiln Cloud since the preview: it waits beside the current one for a choice), or `waiting` (offline: it goes out by
itself once Kiln Cloud is back).

**Publish future approvals** (per skill, opt-in, in the Publish dialog or the row menu). Each later approval of that skill on
this machine is queued at the next refresh, naming the head as seen then. A revision with likely secrets, one that can't be
published as it is, a withdrawn head or an older state served waits as **held** for the person to publish it themselves.

**Review an incoming version.** Downloads, verifies and decrypts the release, stages it in the worker's private cache (never in
the library) and compares it with this library: metadata changes, invocation before and after, every file added, removed or
changed with a line diff (scripts flagged), likely secrets, validation problems, other skills that install under the same name,
and which library it comes from. Then:
- **Keep as draft** takes it in as an unapproved draft of the same item (same ID and revision hash). Nothing is approved or
  installed; copies stay on what they hold.
- **Approve here** keeps it if needed and approves exactly that revision through the usual review rules (a reason, linked
  passing typical and boundary tests or a stated waiver). Approving installs nothing, never pushes to GitHub and never
  publishes back. A refused approval (no waiver) can be corrected in the same review.
- A local unapproved draft is never replaced: the review says so and both actions are refused (`LOCAL_DRAFT_CONFLICT`).

**Sync here** installs the current Kiln Cloud version of each included skill where it is wanted on this machine. The preview
lists each install (location, folder, new or replacing Kiln's older copy, files and size) and every skill and location left
alone, with the reason: not reviewed or approved here yet, only metadata differs, withdrawn, older state served, nothing
current, no location chosen (the dialog offers the locations), location not set up, **edited outside Kiln**, **not installed by
Kiln**, a linked folder, **deleted or renamed outside Kiln**, renamed in the new version, up to date, or the worker's own
refusal. **Install** carries out the preview one install at a time: before each, the item's head is read again and must still
name exactly that release and revision, current and not withdrawn; the worker re-checks the approval, target, files and
expected state under its lock; each install is read back against its receipt (`verified`) and reported. One skipped or failed
install leaves the others alone. **Undo** rolls an install back while its files are exactly what Kiln wrote.

**Choosing locations.** Each choice names the exact personal target and a fingerprint of its mapping. Two profiles of
the same kind need a specific choice. A missing or remapped target stays unresolved until you choose again. Changing
a choice invalidates earlier previews and stops any remaining installs in progress. When an approved title or description
changes but the files match a verified receipt, Kiln keeps the installed folder and receipt as they are.

**Compare versions** (concurrent publications, or a withdrawn current version): every version with its title, revision,
time and machine, **Review…** for each, **Make current** for one, and **Set aside** for others (kept in history). A choice made
against a head that changed meanwhile is refused.

**Withdraw**: the current version is no longer offered for new installs; it stays stored and installed copies stay. The
preview is bound to the head's `seq`: if anything changed since, it is refused. A publication prepared before the withdrawal
can't undo it (it waits as a candidate); only a publication confirmed as replacing it, or **Make current**, lifts it.

**History**: the current version, waiting ones and the last three earlier ones, each reviewable; reviewing an earlier one and
keeping it as a draft is how to go back.

**Export…** works throughout the read-only window. Choose an account library and save its current skills in one or
more readable JSON files. Waiting, withdrawn and earlier retained versions can be exported separately. Joining the
library or changing its current version is unnecessary. See [Export and restore](KILN_CLOUD_EXPORT.md) for limits,
privacy, omissions, retries and recovery after a restart.

**Publish to GitHub…** in a connected GitHub library asks for confirmation of one exact, locally approved revision.
The approval itself, a change to model invocation, or a different approval of the same skill gives no permission to
push a received revision. See [GitHub publication consent](KILN_CLOUD_GITHUB_HOLD.md) for private records and retries.

## Safety rules

- **Previews are consent.** The main process binds each preview token to the library path and
  the account session (deployment, account, device and connection). Tokens last 15 minutes. Publish and install
  consume their tokens. A review stays open through keeping a draft and correcting a refused approval. An export
  plan stays usable between files, with an idle timeout. A token from before a library switch, sign-out or
  account change is refused (`PREVIEW_STALE`, `NOT_CONNECTED`). What the person saw is re-checked when it is used: the freeze
  digest (revision, approval, what was disclosed), the incoming digest, install plans and expected states, the head's `seq`.
- **Publications are immutable and queued before the network.** A queue entry names the revision, the preview's digest, the
  head state seen at the preview (`prior`), whether findings were acknowledged and a release ID chosen once. A retry
  re-validates the approval, digest, library and findings first; a lost answer is recovered by looking up that release ID, so
  nothing publishes twice; the prior is never updated, so anything that changed meanwhile makes it a candidate. One try runs
  per entry at a time. Unreachable or unauthenticated tries wait; anything else fails with the reason.
- **No echo.** A revision received from Kiln Cloud is never published back (the worker records received revisions), by hand or
  by "Publish future approvals".
- **Signing out or removing a machine** stops work and forgets the waiting publications and opt-ins of that account
  on that deployment. Other accounts and deployments keep their own choices. A different enrollment discards stale
  pending work before it can be tried. An unconfigured build stops work. Local copies, approvals and drafts stay.
- **Read-only access** during the export window still allows review, local approval, install, undo and export. Uploads,
  new publication opt-ins, retries and choosing a current version are blocked. A publication queued before a lapse
  or upload pause requires fresh review if the server's upload period changed. The desktop uses the current connection's
  access state and the server enforces permissions on each request.
- **Nothing is trusted from the server.** Heads are verified with this machine's own pins and remembered against rollback
  (releases doc); a tip counts only when signed data explains it. "Older state served" offers nothing.

## Process boundaries

| Where | What |
| --- | --- |
| Main process | `packages/cloud/sync.ts` `CloudSync`: sessions, keys (through `CloudService.libraryAccess()`), the release client, consent tokens, the private store. `apps/desktop/main.ts` routes `cloudSync.*` from the main window only (`INVALID_SENDER` otherwise), with the Save dialog for export. |
| Library worker | `cloudLocal.*` (`packages/domain/cloud-local.ts`): catalog, freeze, stage, compare, keep, approve, plan, install, verify, roll back, export, identity, GitHub holds. Reached only by the main process; refused from windows. |
| Renderer | `apps/desktop/src/CloudSync.tsx`: display data and tokens only. Receives local target labels and folder hints, review diffs and saved basenames. Keys, sessions, export destinations and arbitrary worker calls stay out of the renderer. |
| CLI | Refuses every `cloud*` method. |

Every input is a strict schema (`z.strictObject`): UUIDs, 64-hex revisions, 32-hex tokens and release IDs, the four personal
location kinds and exact target IDs. Publish, install and export each require `confirm: true`. Unknown methods are refused.

Private state lives in `<private>/cloud/sync-<deployment>-<account digest>.json` (mode 0600): per library, opt-ins, wanted
locations, exclusions, last publications and the queue; per account, the head memory and the key generation already
re-wrapped. After a key renewal, content keys of every release this machine can open are re-wrapped under the new generation
once.

## Related features and limits

Manual sync installs into personal locations. [Remote requests](KILN_CLOUD_REQUESTS.md) use their own grant and
confirmation flow. [Synced preferences](GUIDE.md#sync-settings) are opt-in per machine and library under **Settings →
Sync settings**. A newly enrolled machine has no prior local head history against which to detect a consistent fork.

## Tests

```sh
node --import tsx --test tests/cloud-sync*.test.ts tests/cloud-github-hold.test.ts tests/cloud-export.test.ts
KILN_CLOUD_LOCAL=1 node tests/integration/run-sync-local.mjs  # two desktops on the local Convex backend (~20 s, opt-in)
npm run build && npx playwright test tests/desktop/cloud-sync.spec.ts   # the real renderer against the real service
```

- `tests/cloud-sync.test.ts`: the real CloudService (enrolled, mutually trusted), Workbench, Router and CloudSync per desktop,
  each with its own library, home and private folders, on the real Convex functions and HTTP routes. Publish (files, scripts,
  invocation, one upload per publication, nothing readable stored); the desk sleeps; the laptop with an empty library discovers
  and joins; review, approval rules, no install, no echo; Sync here, read back, verify, undo; a kept draft and an edited copy
  survive new versions (with an invocation change and a new script); export, also read-only. Races: a stale withdraw preview,
  a publication prepared before a withdrawal waiting as a candidate, replacing a withdrawal only explicitly, choosing a version;
  offline publication waiting and going out once; library switch and sign-out invalidating previews and forgetting the queue.
  It also sends and opens a guest link before joining and checks that failed and cancelled uploads leave the choice open.
  A GitHub library: a received approval and its flag change are never committed or pushed until Publish to GitHub.
- `tests/cloud-sync-session.test.ts` covers changes of account, deployment and target during a request, sign-out
  during freeze, and isolated preview and install failures. The places, targets and inventory tests cover ambiguous,
  remapped and missing locations and byte-identical copies.
- `tests/cloud-github-hold.test.ts` covers damaged consent records, historical revisions in queued commits, approval
  inheritance and more than 100 interrupted jobs. `tests/cloud-export.test.ts` verifies large exports and worker restores.
- `tests/integration/sync-local.test.ts`: the same story over the real transport (WebSocket device sessions, live
  subscriptions), real HTTP part transfers and the local backend binary, in a private network namespace; the laptop sees the
  desk's new versions live.
- `tests/desktop/cloud-sync.spec.ts`: Machines → Skills in Kiln Cloud in the built renderer (bare host, all network blocked):
  join, review with the script's diff, approve, choose a location, install, undo, the row menu, publish, export, and the layout
  at Kiln's smallest window. Two one-skill libraries are distinguished in Join, its confirmation and Export.
  Screenshots in `test-results/cloud-sync-*.png`.
