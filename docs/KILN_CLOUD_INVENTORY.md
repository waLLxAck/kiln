# Inventory reporting consent

In **Machines → All machines**, a report describes installed copies. An assignment describes where a skill
should go. Before setup, this view compares reports. After setup, the [dashboard](GUIDE.md#check-status-and-manage-assignments)
compares assignments with reported copies. Check the receiving machine’s **Last results** and installed files to confirm delivery.
Reports contain no skill files and grant no permission to change a machine.

## Guided reporting

In [guided sync](KILN_CLOUD_SYNC.md#guided-setup), **Confirm and sync** enables automatic encrypted reporting
for this machine and library. It replaces the manual selection, including **Also share skills added to these
locations later**. Enrollment, **Join library**, **Review changes** and **Later** alone leave guided reporting
off. Existing manual sharing can continue until replaced. After setup, use **Manage sync** to change which
skills this machine follows. The manual **Share…** and **Stop sharing** controls are hidden.

[GuidedSync](../packages/cloud/guided.ts) supplies the IDs of present, active, managed library items assigned
here, excluding Local only items. [CloudService](../packages/cloud/service.ts) checks the library identity and
includes only eligible Kiln-managed copies with an approval. Draft-only items, external folders and unrelated
items with the same name stay out. An installed approved skill can still report copy status while a newer
draft exists. The draft’s title and text stay private. A guided report never includes remote install permissions
or requested destinations.

For an unchanged managed copy, the encrypted report can include the installed revision ID, even when
an update is available. Kiln checks the receipt against the files and an active approval before including
it. Edited copies can still report their state. A missing revision ID leaves the version unknown.

The service checks all reportable personal locations for those IDs when copies change, including newly
configured locations. **Managed skills · shared** indicates a confirmed report. **Managed skills · report
pending** means the latest choice is waiting. An earlier report can remain visible until withdrawal or upload
succeeds. A narrower selection queues withdrawal of the broader report. An empty managed selection withdraws
the report. Switching libraries clears the selection without restoring old manual consent.

The private settings file records a guided marker with manual sharing disabled. On restart, the guide must
supply the current IDs again. The guide keeps its own local state per connection, account, enrollment,
library folder and Cloud library identity.

## Manual reporting

Before confirming guided setup, use **Kiln Cloud → Share this machine’s skills…** to choose
locations and items. **Stop sharing** invalidates pending saves and queues report removal
until Kiln Cloud can be reached, including after a restart.

### Preview and save

`CloudService.preview` groups copies by local item UUID. Two items using one folder name get separate
checkboxes. One item in several folders gets one choice. The window receives a single-use token and a random
key per row. `cloud.share` takes the token, locations, `skills` and `excluded` arrays of `{ key }`, and an explicit
`later` flag for future items. This flag is independent of **Later** in guided setup.

For compatibility, a string in either array is a folder name. After case and Unicode normalization it must
identify exactly one item in the selected locations of that preview. Unknown, ambiguous or conflicting choices
fail with `PREVIEW_STALE`. The service rechecks the session, library and item, folder and location combinations.
A changed list requires a fresh preview even with future sharing enabled. An update to the same files can proceed.

### Stored choice and upgrades

Version 3 of `settings-<connection key>.json` stores local library scope, shared identity when present, selected
locations and hashes of the scope and UUID for included and excluded items. Folder labels are for display.
The upload confirmation digest includes item choices. Every unselected preview item is excluded, including
items outside the chosen locations. Exclusions survive renames, removals, edits and restarts until the item is
selected again. Only `later: true` admits new items in selected locations. Changing libraries pauses sharing
and queues withdrawal. An empty machine using future sharing can acquire its first shared identity while
empty. Kiln pins that identity before sharing additions.

Versions 1 and 2 stored names that may have been reused. An enabled name-only choice pauses, clears future
sharing and queues withdrawal. The label, keys and inventory generation survive. The next preview starts
with no items checked.

## Reports and comparison

- In **Manage machines…**, [Saved assignments on other machines](../apps/desktop/src/CloudSkillDelivery.tsx)
  compares the approved files and reported copies with the current release. The [comparison](../packages/cloud/guided-delivery.ts)
  needs a matching library and release item digest. It ignores superseded reports and reports over seven days old.
  A matching report describes the observed files. A missing report can leave an assignment pending even after
  installation, and an omitted copy cannot confirm removal.
- The [inventory](../packages/deployment/service.ts) covers the four standard personal location types
  Agents, Claude, Codex and Copilot. It omits projects and nonstandard destinations, including Antigravity,
  OpenCode and custom folders. A skill can be installed there without appearing in the report.
- The encrypted [version 2 payload](../packages/cloud/schemas.ts) includes report time, location types,
  folder names, copy states, file and approval fingerprints and the title when the current version is approved.
  It omits full paths, file contents, preview keys, local scope, consent hashes and exclusion lists. The service
  sees device, size, generation and timing. Withheld copies can set `complete: false`. Absence then cannot
  establish that a skill is missing.
- Guided rows use the account-scoped release item digest. Manual rows use a UUID for a shared library or
  `item: null` for an anonymous one. Filtering uses local UUIDs before encoding. Current desktops compare
  both identifiers in the shared library. Older clients expecting only UUIDs may show guided reports as unreadable.
- Every linked machine can open a report unless this machine set it to **No access**. While any machine is set that way,
  the report is sealed again for the others only ([version 3](../packages/cloud/machine-access.ts)), so the closed machine
  sees that a report exists and nothing in it. Kiln 0.31 and earlier show such a report as unreadable.
- A separately authorized [remote refresh](KILN_CLOUD_REQUESTS.md) respects the current selection. Only manual
  reports with a shared identity and install permission can include approved revisions, ownership, wanted
  locations and removals. Future sharing can include an explicitly wanted first install before a copy exists.
  An unrelated namesake cannot qualify it.

Local coverage includes [consent and transition tests](../tests/cloud-inventory-consent.test.ts) and
[desktop comparison tests](../tests/desktop/cloud-details.spec.ts).
