# Export and restore Kiln Cloud skills

Use a linked, connected machine that can open the releases. **Machines → Skills in Kiln Cloud → Export…**
works during the read-only export window. Check the end date on Machines and finish downloading before it expires.
Local editing and the separate **Settings → Export & recovery → Export library** action use the local library.

## Save the account library

1. Choose the account library. Compare the short library code, total skill count, last update and any verified example
   titles with the details shown in **Join**. The code distinguishes libraries even when the titles and counts match.
   Kiln counts each listed skill once across all pages, including skills with no current readable version. The linked
   library is selected when it has releases. You can export from another library without joining it or changing your
   local library. Libraries with no readable example remain in the chooser.
2. Start with **All current skills**. Review **Not included** for unreadable, withdrawn or unavailable releases.
   Use **Versions to export** for individual waiting, withdrawn and earlier retained versions. Saving one leaves the
   current version unchanged. Repeat for other libraries and versions you want to keep.
3. Choose a private destination. **These JSON files are readable by anyone with access to them.** They include skill
   text, authored metadata and attachments. They can contain sensitive text that someone chose to publish. Kiln adds
   no approval records, trials, scores, install receipts, account credentials, machine settings or key material.
4. For one file, Kiln checks the downloads before **Save…**. For larger exports, expand **Skills in this file** to
   check each group. Save files individually or use **Save all**. Choose a base name such as `backup.json` once.
   Three groups produce `backup-1-of-3.json`, `backup-2-of-3.json` and `backup-3-of-3.json` in the same folder.
   Each group is downloaded and verified when saved.
5. Check the saved skill and file counts and any omissions. Keep the files together. To restore, use **Settings →
   Export & recovery → Restore export** once per file, in any order. In a fresh library each skill starts as an
   unapproved draft with its original ID and revision hash. Importing again preserves existing work and keeps diverging
   revisions in History. Review and approve locally before installing.

## Interrupted or incomplete exports

- **Cancel** closes the pending preview. Cancelling the native picker writes nothing for that file. **Stop after this
  file** lets the active file finish. Files already saved remain on disk.
- **A name already exists.** Kiln never replaces it, even if the native picker offers to replace it. Choose a new name
  or folder, or save the remaining files individually.
- **An item failed verification or download.** Check the connection and that this machine is still linked. Use **Check again** for a small
  export or **Try again…** for a failed file. Other groups can still succeed. After reading the missing names you may
  explicitly save a partial group. A newly missing skill requires another decision. A partial file never counts as a
  complete group. Save a complete retry under a new name.
- **A write failed.** Check permissions and free space. Avoid symbolic links. On drives without hard links, allow
  space for two copies of the largest file during the save. After a crash, keep any earlier successful files, discard
  leftover `.partial` files in the chosen folder and retry interrupted groups with fresh names. A crash during the
  fallback copy can also leave an incomplete destination. Treat an unconfirmed file as incomplete.
- **Reopening Export** in the same session shows basenames of completed files for the same plan. These are reminders,
  not a check that the files still exist. After a restart, disconnect or library switch, Kiln retains no destination or
  progress. Reopen Export and save the missing groups individually. An unchanged set of releases produces the same
  groups. If releases changed, check the lists again or save a fresh set in another folder.
- **Expired or inaccessible versions.** Reopen an expired preview. For an unreadable release try a linked machine with
  the necessary key. Kiln cannot restore deleted hosted content or decrypt a release without its key. Never send a
  support operator the JSON export, your key, or a private path.

## Implementation and tests

`packages/cloud/sync.ts` lists account libraries, verifies heads and binds each plan to the live session, local library
and exact release IDs. The plan is valid for 15 minutes of inactivity between saves. The renderer can cancel a
pending preview by request ID and an open plan by token. Only the main process opens the native picker. It checks
the session again after the picker and returns a basename. Changing sessions invalidates outstanding work before
the next step. An already dispatched filesystem write can finish.

`packages/cloud/export-plan.ts` sorts by lowercased title and item ID, cutting a group at 50 skills or an estimated
128,000,000 bytes. The estimate allows four bytes for three bytes of signed ciphertext plus 256 KiB per entry for
metadata and formatting. `cloudLocal.stage` validates one decrypted portable bundle at a time. The worker holds one
file in memory, independent of the 100-entry incoming review cache. Its buffer expires after 15 idle minutes. Saving
requires the same export ID and all staged digests in order. Completion, cancellation and failure discard the buffer.

`packages/domain/cloud-export.ts` measures the actual UTF-8 JSON, including its outline, against 140,000,000 bytes.
The importer requires less than 150,000,000 bytes. The worker creates a private sibling temporary file exclusively
(mode 0600 on Unix), flushes it, reads it back and checks SHA-256. A hard link publishes the complete file without
replacing another name. Where hard links are unavailable the worker exclusively creates, copies, flushes and checks
the destination and attempts to remove its own incomplete copy on error.

Run `node --import tsx --test tests/cloud-export.test.ts`. The suite uses local Convex functions, two simulated
enrollments and the real desktop backend worker. It verifies 101 signed encrypted releases through clean draft
restore, simulates a 180 MB account to exercise the byte limit, and covers failures, collisions, cancellation,
restart, account discovery beyond the first 100 libraries and retained versions. It checks unreadable first pages,
failed signatures, rollback, invalid pagination, identical titles and stale choices. The offline desktop test in
`tests/desktop/cloud-sync.spec.ts` also checks the library labels, saves numbered files and reopens the dialog.
