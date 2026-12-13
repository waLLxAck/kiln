# Inventory reporting consent

This covers the desktop inventory in Machines. The choice is local to one deployment and library. The encrypted inventory payload stays at version 2.

## Preview and save

`CloudService.preview` groups copies by the worker’s local item UUID. Two items using one folder name get separate checkboxes, with their locations shown. One item installed under several names gets one checkbox listing those folders. The renderer receives a single-use preview token and a random key for each row. Neither identifies the item outside that preview.

`cloud.share` sends the token, selected locations, `skills` and `excluded` arrays of `{ key }`, and the explicit `later` flag. For compatibility a string in either array is a folder name. It must identify exactly one item in the selected locations of that preview, after case and Unicode normalization. Unknown, conflicting or ambiguous choices fail with `PREVIEW_STALE`.

The service re-reads the worker and checks the session, library, locations and the set of item, folder and location combinations in the selected locations. Installation changes that affect that list require a new preview, including when `later` is on. An update to the same item’s files can proceed. Stopping needs no preview and invalidates pending saves.

## Stored choice and upgrades

Version 3 of `settings-<connection key>.json` stores the local library scope, the shared library identity when present, selected locations, and hashes of the scope and item UUID for included and excluded items. Folder labels are for display only. The upload confirmation digest includes the item choices. Switching between identically named items changes that digest.

Every unselected preview item is excluded, including items outside the chosen locations. Exclusions survive renames, removal, later edits of the selection and restarts. Selecting the item again removes its exclusion. Only `later: true` admits new items in selected locations. A change of library pauses sharing and withdraws the old report. An empty machine with future sharing enabled can acquire its first account library identity while still empty. Kiln pins that identity before sharing additions.

Versions 1 and 2 stored names without item identities. Even a currently unique name may have been reused. An enabled legacy choice therefore pauses, clears future sharing, and queues deletion of the previous report. The device label, keys and inventory generation survive. The next preview starts with no items checked. An outstanding removal remains pending across restarts until the service reaches Kiln Cloud.

## Reports and comparison

The service resolves item membership before building the payload. Reports include only selected locations and eligible copies. The wire format carries item UUIDs only with a shared library identity. An anonymous library still filters by local UUID and sends `item: null`. No preview keys, local scope, consent hashes or exclusion lists leave the device. Withheld copies in reported locations set `complete: false`. The live comparison uses item identity for local exclusions whenever possible, so a hidden namesake cannot mask a reported copy.

Remote refresh uses the same choice. When remote installs are separately allowed, the report also filters install facts by local item and shared location. With future sharing enabled, an explicitly wanted first install in a shared location can contribute facts before a copy exists. An uninstalled namesake cannot qualify this way. Anonymous libraries send no install facts.

The local regression tests are in `tests/cloud-inventory-consent.test.ts` and `tests/desktop/cloud-details.spec.ts`. They exercise the in-memory Convex service and the isolated Electron renderer respectively.
