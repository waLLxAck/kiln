# Kiln Cloud skill sync

The [regular 0.33.0 download](../README.md#download) includes [guided setup](GUIDE.md#set-up-cloud-sync)
and [manual sync](#manual-sync). The hosted development pilot is invitation-only. Use synthetic,
non-sensitive data there. Self-managed servers need a [matching deployment](KILN_CLOUD_SETUP.md#2-convex)
with [`convex/distribution`](../convex/distribution.ts) and its schema. See the [decision log](KILN_CLOUD_SYNC_UX.md)
for the design.

## Guided setup

**Set up Cloud sync** opens when a linked machine is online with the library key and write access. Existing connections
get the same offer. **Later** defers it for this machine and library. Reopen it from **Machines**. Previously
authorized manual reports and publications can continue while setup is deferred.

1. **Join library** permanently links a local library without a Cloud identity to the account library you
   choose. Check the code, skill count and sample titles. Use the same account library on all your machines.
   Joining leaves skills, approvals and installed copies alone. The first guided publication claims the library
   identity. If two empty machines start together, refresh the second and join once the first release appears.
   If the first machine stopped before publishing, retry there. A different library can try again once the
   15-minute reservation and any unfinished uploads expire.
2. **Skills** starts with eligible local approvals, including uninstalled skills, existing publications and
   Core assignments. Kiln remembers exclusions. Uncheck a local skill to keep it local, or a shared skill to
   skip this machine and leave existing copies in place. Review **Installed without approval** in **Library**.
   **Needs attention** comes first and stays open. A skill blocked by a copy here names the folder and the problem:
   edited after Kiln installed it, a different or unmanaged copy, a link, or a moved copy. **Resolve…** opens that
   copy over setup with both versions side by side. Choose **Keep this version** (a new draft), **Use this version**
   (the approved one) or **Remove anyway** (**Remove link** for a link). A moved or deleted copy offers **Install again** or **Forget it**. Setup then checks again
   in place and keeps your other choices. The sidebar **Kiln Cloud** panel and the skill's **Machines and versions**
   in **Library** list the same copies with the same **Resolve…**.
   Under **Selected machines**, review peer assignments and opt into extras here. Existing assignments here
   start checked. **Choose individually** clears the selection. **Start fresh** clears it and moves on to folders.
3. **This machine** sets personal folders and separate choices for updates, installs, removals and notifications.
   A tool can be selected before its CLI is installed. **Add custom location…** accepts an existing empty folder
   or a parent of skill folders under your home directory, separate from projects and Kiln, without links.
   **Review changes** registers new locations and may scan them locally, even if you cancel later. Missing preset directories are
   created at install time. Unchecking a configured folder leaves its files in place.
4. Review the exact revisions, actions, destinations and warnings. **Confirm and sync** applies eligible
   changes, saves defaults and permissions, replaces the [manual reporting choice](KILN_CLOUD_INVENTORY.md)
   and turns off legacy **Publish future approvals** for this library. Check **Cloud sync results** for each skill.
   Skills listed under **Review first** offer the step that settles each one, here or later in **Manage sync**.
   Another skill approved or installed here under the same folder name holds that folder: consolidate or rename one first.
   A draft never approved holds none.

One machine can start up to [60 uploads per minute](../packages/protocol/releases.ts). If a large batch
hits the limit, completed uploads stay in Cloud. Wait a minute and review only the remaining skills in
smaller batches.

| Review action | Effect on confirmation |
| --- | --- |
| Publish | Upload the exact approved [encrypted bundle](KILN_CLOUD_BUNDLES.md) as a [release](KILN_CLOUD_RELEASES.md). Install or update here if folders are listed |
| Receive | Verify the current signed release, record its exact trusted account approval if needed and install in the listed folders. Kiln records that it ran no local trials |
| Assign | Save the indicated machine choices. A Core install on a peer may still await dispatch |
| Skip here | Keep local files. Record the local choice or assignment exception where applicable |
| Remove here | Remove only the reviewed, unchanged installations Kiln owns |
| Review first | Leave the skill as it is. Its row offers the step that settles it (its Publish review, its incoming review, Resolve for a copy in the way, or Library). Setup checks the plan again after a review or Resolve. Opening Library leaves setup for later, so open it again afterwards. Other eligible changes can proceed |

## Status and assignments

Click the sidebar Cloud status to check pending changes, conflicts and offline machines. A conflict
holds the affected skill. Other eligible changes can proceed. The notification preference belongs to
this machine. Where automatic changes are allowed, the desktop notification gives a count and opens
**Machines**. It omits skill names, paths and file contents. In the pilot, check the sidebar for pending work.

In **Library**, filter by **All skills**, **Core**, **Selected machines** or **Local only**. Check the badges
for scope and sync status. Open a skill to inspect assignments, revisions and customizations.
**Only in Kiln Cloud** lists readable skills without a local entry. You can include these in a bulk
selection. Check the changes and skips for each skill before **Confirm changes**.

- **Make Core** keeps existing Core exclusions. **Assign to machines** replaces each eligible skill’s
  assignments. Check **No longer assigned to** for machines that may lose managed copies.
- **Make local only** stops sync here, cancels queued uploads for those skills and keeps published
  versions, local files, other machines’ assignments and GitHub settings.
- A bulk change can publish eligible approvals or reuse existing releases. It grants no permission
  to install or approve incoming revisions.

After setup, use the cards and skill-by-machine matrix in **Machines → All machines** to compare
assignments, exceptions and [reported copies](KILN_CLOUD_INVENTORY.md#reports-and-comparison).
Filter by **Issues**, **Pending** or **Exceptions**. Choose **Local installs** to inspect folders here.
**Machines → Manage sync** reopens the choices after setup. For a single skill, use **Manage machines…**
in the row menu under **Skills in Kiln Cloud**. An explicit choice under **On this machine** overrides
the guided defaults, including a choice of zero folders. An ambiguous, missing or changed target needs
a fresh choice. Identical files need no rewrite. Matching an unmanaged folder grants no right to delete it.

## Publication and delivery

When approving a new skill online, check the scope before confirming. Eligible shared approvals publish
immediately. An approval can succeed locally even if publication fails. Check the result in **Machines**.
Drafts stay local. A [guest link](KILN_CLOUD_SHARING.md) creates an independent draft requiring local approval.

| Scope | What other linked machines see and do |
| --- | --- |
| Core | New machines follow by default with remembered exclusions. New Core publications wait for **Sync all machines** before guided installation on peers |
| Selected machines | Only the chosen machines follow the shared version. Every linked machine can inspect it and change assignments |
| Local only | The approval stays out of Cloud. The library’s GitHub rules still apply |

In **Machines → Review batch**, check the new Core skills and the counts by machine, then choose
**Sync all machines**. Eligible assignments go out together. Conflicts stay pending. A peer that chooses a pending skill
during setup still waits for dispatch. Existing publications taken into Core at setup can be reused
without another upload. Selected assignments and updates to skills already following the shared version
need no new batch.

Assignments survive an offline destination. Each connected desktop checks for changes and applies its own
permissions. On an unsigned build or the hosted pilot, confirm
installs, updates and removals locally, even with automation enabled. On the destination open **Machines →
Review changes** or **Manage sync**, check the wanted actions under **Waiting for your review** and continue
through **Confirm and sync**. Check **Last results** there. Approving and sharing a version with the
machine you're on confirms installing that exact version into the folders the skill syncs to there. So does approving
Kiln Cloud's current version there, from the review sync opens or in **Library**; the manual **Review…** in **Skills in Kiln Cloud** still offers **Install…** itself. Versions you haven't approved on that machine,
and folders added later, still wait for this review. Paused uploads or closed account access still stop that install. So does a pause of remote requests, except in the hosted pilot, which always pauses them and takes the approval as this machine's own confirmation.

**Manage machines… → Saved assignments on other machines** shows saved choices and the latest usable
[reports](KILN_CLOUD_INVENTORY.md#reports-and-comparison). **Pending · Waiting for Sync all machines**
precedes dispatch. After dispatch a machine may still show **Pending · Offline** or **Pending · Waiting
for a report**. **Assigned · Reported copies match** covers only reported copies. Check nonstandard folders
and unconfirmed removals directly on the destination.

Each machine decides [what every other machine can do to it](GUIDE.md#choose-what-each-machine-can-do). A change is
attributed to the machine that signed it: the release author for a new version, the assignment author for an install or
removal, and the less permitted of the two counts. **Can change** follows the local permissions below, **Can change, ask me
first** waits for review, and changes from a machine set to **Can view** or **No access** stay in the account library and
are listed as held back. Approving a version here in its review installs that version whatever the setting. New machines
start at **Can view**. Kiln reads the setting again before writing.

Automatic writes require a trusted signed build, active access, allowed server operations and the corresponding
local permissions. Kiln checks the assignment, exact revision, folder mapping, approval, ownership and current
files before writing. An empty destination can receive a new installation. Updates require unchanged managed
copies. Edited, deleted, moved or linked copies, local drafts and conflicting versions need review. Kiln never
writes through a linked folder, but one that already holds the version counts as synced. Scripts,
native programs, sensitive permissions or commands, invocation changes, likely secrets and personal paths keep
a skill out of automatic publication and receipt. Approving such a skill opens its **Publish to Kiln Cloud**
review, with every file, script and finding. **Publish** there updates the shared version, or adds the skill to
Core or the machines you chose, exactly as the approval would have. Close it with **Not now** and the skill waits
under **Needs attention** in Sync settings and in the item's **Machines and versions**, each with **Review and
publish…**. A version this machine approved itself installs here without a second review. On a machine that
hasn't approved it yet, such a skill waits under **Needs attention** with **Review…**: approving it there lets
sync install it. While Kiln is open,
it lists a refused choice until the skill changes, is shared or is kept local.

## Edits, conflicts and removal

- **Update Core** and **Update shared version** publish an approved edit within its existing scope.
  **Customize for this machine** leaves the shared content unchanged. The encrypted assignments record the
  customization’s revision and exact shared base. A new shared version leaves the customization in place.
  **Manage machines… → Return to Core…** or **Return to shared version…** previews following it again.
- **Compare changes…** is the installed-copy comparison window (`Compare.tsx`) about the local library version and a
  current or waiting Cloud version, with the verified original when available. **Combine them** combines independent
  edits. Resolve each overlap with **Use this machine's**, **Use Kiln Cloud's**, **Use both** or **Edit manually**.
  Without a verified original, each differing place is a choice, or the whole text when the two are too different.
  Clear all Git markers. Choose which skill details to keep. Only `SKILL.md` is combined, so this needs the other files to be the same on both sides;
  they carry over. When they differ, either version can still be taken whole, with its files. For edits on disk, first use
  **Keep this version** in the local comparison.
- **What changed?** is the same agent conversation as for an installed copy, with the same consent once per session.
  The configured agent reads both versions, with their files. An edit it makes is reviewed, then saved as a draft. The
  draft records the Cloud version it took into account only if it was made from exactly the two versions shown and all
  three have the same bundled files. Any other edit is an ordinary draft, which may need comparing again before it is
  published. Possible private paths in the title or any file disable it.
- **Resolve with AI** requires a separate confirmation per place. The configured agent receives the place's
  original, local and incoming text and whether the skill is customized. Kiln attaches no files. Review the diff
  and choose **Use suggestion** or **Discard**. Possible private paths can disable AI.
- **Save combined draft**, **Use this version** on Kiln Cloud's side and **Keep both as separate skills** each save
  a draft for separate approval. **Use this version** opens Kiln Cloud's current version in its own review for that; a version waiting beside it and the others are
  approved in **Library**. A draft that is Kiln Cloud's current version, or was combined with it, is no longer a conflict:
  it waits under **Needs attention** with **Approve…** (`SyncRow.approveIn`). Approving Kiln Cloud's version ends a
  customization it replaces. Using it also resumes paused sync. A separate skill needs a safe, unique name.
- **Keep this version** on this machine's side pauses incoming sync for an ordinary skill. Resume with
  **Sync on this machine**. For a customization it records the shared version it was compared with, so only a newer one
  asks again. Keeping both does the same for the skill you had. A paused skill needs no review. When an ordinary skill's local draft was made from the Cloud version shown, it
  pauses nothing and opens the skill in **Library** to approve. Once approved it is **Newer here**, not a conflict, and
  publishing it updates the shared version. Kiln tells by the revision history: the approved revision descends from
  Kiln Cloud's version, which was also approved here under the same skill name (what publishing checks too). Choosing the account version in
  **Compare versions…** is independent.
- **Manage machines… → Remove…** offers **Remove from this machine** and, for Core, **Remove from Core**.
  Check affected machines and preserved customizations, then **Review removal** and confirm. The first choice
  excludes this machine. The second schedules removal on followers. Switching to **Selected machines** can
  also schedule removal on machines you leave out. Kiln checks each receipt, revision and file digest.
  Customizations, edited files, the library item and retained history survive. A missing copy blocks automatic
  reinstallation. Removing an assignment leaves the Cloud release stored.

## Manual sync

**Machines → Skills in Kiln Cloud** remains available for manual publication, review, installation, history
and export. Before you confirm guided setup, [manual reporting](KILN_CLOUD_INVENTORY.md#manual-reporting)
is optional. Use **Needs a look** for differences or **Only in Kiln Cloud** for skills absent here. The row
menu lists individual actions, with reasons for unavailable ones.

| Relation | Meaning |
| --- | --- |
| Up to date | The approved revision here is current in Kiln Cloud |
| Title or description differs | Metadata differs while installed files match |
| Newer in Kiln Cloud | The current version has yet to be approved here |
| Newer here | The approval here was made from Kiln Cloud's current version: an edit of it (a kept installed copy, say) approved here, or a newer approval after this machine published it. It is no conflict. **Publish…** in Kiln Cloud's panel and **Review and publish…** share it |
| Changed here and in Kiln Cloud | Both changed since they last agreed |
| Only in Kiln Cloud / Only in this library | One side only |
| Withdrawn | Unavailable for new installs. Installed copies stay |
| Can’t open here yet | This machine can’t verify or decrypt the current version |

### Joining a library

Check the skill count, example titles and short library code against **Export…**. In the manual confirmation,
**Join** writes `cloudLibrary` in `workbench/workbench.json`. An existing identity stays fixed
(`LIBRARY_MISMATCH`). Making a guest link leaves this choice open.

Kiln reads all pages, counts each listed skill once, including withdrawn or unreadable skills, and verifies
revision records to find up to two safe example titles. Discovery downloads no skill files. Head pages must
advance in item order and match the library change counter. Kiln checks remembered heads for rollback and
verifies both account-scoped library and item digests. Unverifiable libraries are counted separately and
unavailable to join. The desktop rechecks the temporary choice handle, session, library, access, change
counter and verified details before writing. If anything changes, use **Check again**.

### Publishing and receiving

- **Publish to Kiln Cloud…** previews an approved local revision, files and sizes, scripts, native programs,
  invocation and likely secrets or personal paths. Acknowledge findings explicitly or **Save a cleaned draft**
  to review and approve. **Publish** freezes the exact revision under the library lock, queues it privately,
  then uploads. A concurrent publication can leave a candidate beside the current version. A waiting upload
  retries on reconnection. Check the queue for **Try again** or **Drop**.
- The legacy **Publish future approvals** option queues later approvals on refresh. Findings, withdrawal,
  rollback or an unpublishable revision can hold a publication for individual review. Scripts and permission
  changes alone don't hold it, unlike guided sync's Publish review. Guided approval choices
  supersede this option for that skill. Received revisions cannot be published back to Cloud.
- **Review what’s in Kiln Cloud…** verifies and decrypts the release in a private cache. Inspect metadata,
  invocation, file diffs, scripts, findings, validation issues, name collisions and library identity. **Keep as
  draft** retains its ID and revision. **Approve here** records an approval under the usual rules, including a
  reason and passing typical and boundary tests or a waiver. A refused approval can be corrected in the review.
  A local draft blocks both actions (`LOCAL_DRAFT_CONFLICT`). Neither action installs a copy.
- **Publish to GitHub…** requires confirmation of the exact received approval in a GitHub library. Changing
  invocation or approving another revision grants no consent for that revision. See [GitHub publication
  consent](KILN_CLOUD_GITHUB_HOLD.md).
- **Sync here…** previews included skills and wanted personal locations, new or replaced files, counts,
  sizes and reasons for skips. **Install** rechecks the current release and revision before each install.
  The worker rechecks the approval, target, files and expected state under lock, then reads the installed
  files back against the receipt. One failed install leaves others alone. **Undo** works while the files still
  match. **Install here…** opens the flow for one skill. **Sync on this machine** controls inclusion.
- **Compare versions…** shows concurrent publications with machine, time and revision. **Review…** each,
  **Make current** for the one you want and **Set aside** others. A changed head invalidates the choice.
- **Withdraw from Kiln Cloud…** stops new installs while keeping stored versions and installed copies.
  A publication prepared before withdrawal waits as a candidate. Only **Make current** or publishing with
  **replace the withdrawal** checked can lift the withdrawal.
- **History…** shows the current, waiting and last three earlier versions. Review an earlier version and keep
  it as a draft to go back. **Export…** can save these versions separately as readable JSON, even during
  read-only access and without joining. See [Export and restore](KILN_CLOUD_EXPORT.md).

## Safety rules

- Guided previews last 10 minutes and are single-use. They bind the session, library, distribution version,
  linked devices and their access, local choices, folder mappings and relevant rows. A change can require a new review.
  Manual publish, install and incoming previews last 15 minutes. An incoming review can stay open while
  correcting refused approval. Exports allow multiple files with an idle timeout.
- Guided transfers recheck authority between writes. An interrupted batch can leave completed folders, a
  publication or an unapproved draft. Review the current state before retrying. Guided publishing leaves no
  automatic retry in the manual queue.
- Manual publication retries revalidate approval, disclosure digest, findings, access period and library.
  The queue keeps the original head and one release ID. Kiln looks up that ID after a lost reply. Only one
  attempt runs per entry. Connectivity and authentication failures wait. Other failures show a reason.
- Sign-out or removal stops work and drops pending manual publications and publication opt-ins for that
  account and deployment. A new enrollment discards stale pending work. Local skills, approvals and drafts
  remain. Read-only access allows manual review, local approval, install, undo and export. Guided changes
  need write access.
- Kiln verifies signed releases and assignments against local trust and remembered versions. An older state
  stops sync. A newly enrolled machine lacks prior local history for detecting a consistent fork.

## Process boundaries

| Component | Responsibility |
| --- | --- |
| [Distribution](../packages/cloud/distribution.ts) | A signed, encrypted map per account library contains skill IDs, scopes, included and excluded machine IDs, pending flags and customization revision pairs. Convex checks access, author, key generation, upload period, version and predecessor. It stores the sealed map and signed key wraps |
| [Guided sync](../packages/cloud/guided.ts) | The main process watches assignments and releases, checks local permissions and plans [transfers](../packages/cloud/guided-transfer.ts). The account supplies no local paths or write permissions |
| [Cloud sync](../packages/cloud/sync.ts) | Sessions, keys through CloudService, release verification, manual choices, previews, queue and export |
| [Library worker](../packages/domain/cloud-local.ts) | Catalog, freeze, stage, compare, keep, approve, plan, install, verify, remove, roll back, export, identity and GitHub holds |
| [Desktop](../apps/desktop/main.ts) | Main window routes `cloudGuide.*`, `cloudConflict.*` and `cloudSync.*`. Native dialogs handle custom folder selection, AI consent and export destinations. Keys, sessions and worker-only `cloudLocal.*` calls stay out of the renderer. The CLI refuses Cloud methods |

Private files under `<private>/cloud/` include `guide-<digest>.json` for setup, permissions, defaults,
managed revisions and local exceptions, `distribution-<deployment>-<account digest>.json` for version history
used to detect rollback, and `sync-<deployment>-<account digest>.json` for manual choices, publication queue,
release head memory and key renewal. After key rotation, trusted clients can rewrap content keys.

[Remote requests](KILN_CLOUD_REQUESTS.md) use a separate grant and confirmation flow.
[Synced preferences](GUIDE.md#sync-settings) are opt-in per machine and library.

## Tests

```sh
node --import tsx --test tests/cloud-guided*.test.ts tests/cloud-distribution.test.ts tests/cloud-conflicts.test.ts tests/cloud-skill-ui.test.ts tests/cloud-inventory-consent.test.ts
node --import tsx --test tests/cloud-library.test.ts tests/cloud-machine-skills.test.ts
node --import tsx --test tests/cloud-sync*.test.ts tests/cloud-github-hold.test.ts tests/cloud-export.test.ts
npm run build && npx playwright test tests/desktop/cloud-guided-setup.spec.ts tests/desktop/cloud-skill-approval.spec.ts tests/desktop/cloud-sync.spec.ts
KILN_CLOUD_LOCAL=1 node tests/integration/run-sync-local.mjs
```

The guided suites cover setup, dispatch, local authorization, exact transfers, edits and removals. The desktop
setup and approval tests simulate the account. The opt-in local Convex integration checks the manual path.
