# Kiln Cloud sync UX decision log

Q1–Q32 record the agreed design for guided sync.
For current behavior, see [Kiln Cloud skill sync](KILN_CLOUD_SYNC.md).

## Confirmed decisions

### First sign-in

**Q1. One personal library.** Give each account one Cloud library. Every trusted machine can browse it,
contribute skills and choose what to install. GitHub is optional.

**Q2. Guided setup.** Start setup automatically after sign-in. Let the user inspect and change the selection.
Require explicit confirmation before the first upload.

**Q3. Initial selection.** Preselect eligible approved skills, including those with no installed copies.
List skills discovered only in installed folders separately for review and approval. Keep drafts local.

**Q4. Distribution scope.** Give each skill one scope.

| Scope | Stored in Kiln Cloud | Intended machines |
| --- | --- | --- |
| Core | Yes | All machines by default, with individual exclusions |
| Selected machines | Yes | Only the machines the user chooses |
| Local only | No | This machine alone |

### Adding another machine

**Q5. Core first.** Offer Core first. Next, show optional skills from across all machines, labeled with
the devices that use them. Start these unchecked. Let the user pick individual skills or skip the step.
There is no device mirroring.

**Q6. One Library.** Make local and Cloud skills discoverable together in Library, including skills
that have never been installed here.

**Q7. Approval and installation.** Carry approval across trusted machines for the exact revision approved
in this account. Give one installation review covering selected skills, destinations, scripts and warnings.
One confirmation installs eligible items. Skills received through guest links require local approval.

**Q8. Existing copies.** Recognize identical copies without reinstalling. Offer updates for older copies.
Keep local edits for comparison. Offer unique skills for review before adding them to Cloud.

**Q9. Encrypted status.** Explain during setup that confirming sync enables automatic encrypted status
reports for Cloud-managed skill IDs only. No extra opt-in is needed. Omit local-only skills and unrelated
copies that happen to share a name.

**Q10. Visibility.** The **Selected machines** scope controls where a skill is installed. Any trusted
machine can inspect the skill, see its assignments and change which machines use it.

### Approvals and updates

**Q11. Living Core.** Machines follow changes to Core membership by default. Remember each machine's
exclusions across syncs.

**Q12. Choose at approval.** Ask connected users where a skill belongs during approval. Suggest Core
for a new skill and remember the existing scope for later revisions.

**Q13. Scope each update.** Publish an approved shared change automatically within its chosen scope.
Hold conflicts and sensitive content for review. Keep local-only changes and drafts on the machine.

**Q14. Safe automatic updates.** Require local authorization and a trusted build. Automatically update
only unchanged, Kiln-managed copies of trusted revisions. Stop for review on local edits, new executable
scripts, permission changes or other sensitive differences.

**Q15. Revision history.** Keep earlier revisions available for recovery. Omit per-machine version pinning.

**Q16. Protect both versions.** If local and incoming changes diverge, preserve both until the user
resolves them. Never silently overwrite local work.

**Q17. Batch new Core installs.** Publish a newly approved Core skill to Cloud immediately. Accumulate
pending installs by machine until the user chooses **Sync all machines**. Installed copies already
following the skill receive eligible updates under Q14 without waiting for another batch. With no other
trusted machine there is nothing to hold: new Core skills are released at once, and machines added later
install them when they join.

### Customization, offline work and removal

**Q18. Customize here.** When approving an edit to Core, offer **Update Core** and **Customize for this
machine**. A customization changes only this machine's copy and leaves the shared revision intact.

**Q19. Keep the base.** Remember the exact Core revision behind each customization. When Core changes,
let the user compare and merge improvements, keep the customization or **Return to Core**.

**Q20. Offline assignments.** Save assignments in Cloud even when a destination is offline. Show them
as pending until it reconnects, checks local permissions and reports the outcome.

**Q21. Two removal actions.** Show affected machines before confirmation. Preserve history for recovery,
protect edited files for review and retain customizations as machine-specific skills.

- **Remove from this machine** removes the skill here and records a Core exclusion. Other machines keep it.
- **Remove from Core** schedules removal from machines following Core on their next sync.

To keep the skill on a subset of machines, change its scope to **Selected machines** and choose them.

**Q22. Resolve conflicts.** Show a three-way diff of the common ancestor, local edits and incoming changes.
Merge independent edits when safe. For each conflicting hunk, let the user accept local, incoming or both,
or edit manually with Git conflict markers. Only on explicit request, ask the configured AI provider for a
suggestion. Show the resulting diff for review and require approval before applying it. Unresolved markers
block approval.

### Machine preferences and existing users

**Q23. Personal folders.** Let users choose this machine's default personal skill folders even before
installing a CLI. Show Claude Code, Codex, Antigravity and OpenCode first. Expand **More tools** for
other destinations and allow custom folders. Preserve existing choices and allow per-skill overrides.

**Q24. Selected machines follow updates.** Assigned machines follow approved shared updates under the
same rules as Core. A machine can also customize its own copy.

**Q25. Authorize once per machine.** During setup, offer separate opt-ins for automatic updates,
installs and removals requested by trusted machines, and notifications. Check permissions and trust
for each operation. In the unsigned pilot, require local confirmation for installs, updates and removals
even when automation is enabled in preferences.

**Q26. Existing connections.** Offer setup to already connected users without requiring reconnection.
Recognize existing publications, approvals and installs. After **Later**, keep **Set up Cloud sync**
available in Machines so the user can resume.

## Example scenarios

- **A new laptop.** Review Core, then select Docker Management labeled Desktop and Server. Skip Windows
  Automation. An identical copy already on the laptop needs no reinstall. An edited copy waits for review.
- **Ten new Core skills.** Approve all ten on the desktop, then choose **Sync all machines** once.
  A laptop with two exclusions has eight pending installs while offline. On reconnection it checks its
  permissions before applying them.
- **A laptop customization.** Keep Linux instructions on the laptop. When the desktop updates the shared
  instructions, compare both edits against the saved base. Merge the changes or keep the laptop version.

## Confirmed decisions for everyday use

| Question | Decision |
| --- | --- |
| Q27. What belongs in the sidebar after sign-in? | Replace **Connect to Kiln Cloud** with a persistent, clickable Cloud status showing progress or issues. |
| Q28. How should Library show scope and status? | Offer **All**, **Core**, **Selected machines** and **Local only** filters, plus distribution and sync status badges. Show devices, revisions and customizations in skill details. |
| Q29. Should Machines be the management dashboard? | Show device cards and a skill-by-machine comparison matrix for reviewing differences, assignments and exceptions. |
| Q30. What should clicking Cloud status open? | Offer a quick sync panel with pending changes, conflicts, offline machines and **Sync all machines**. Allow unrelated changes to proceed during a conflict. |
| Q31. Should Library support bulk changes? | Let users change scope or assign machines for multiple skills and review the combined changes once. |
| Q32. How should GitHub and Cloud coexist, with what consent and precedence? | Keep both independently usable. When both are connected, let Cloud manage distribution and GitHub keep an optional version-controlled copy. Require separate consent to publish Cloud content to GitHub. When both change, review the differences before replacing either version. |

## Topics still to discuss

The interview has yet to cover remaining conflict and recovery policies, and what happens when a Cloud
subscription expires.
