# GitHub publication consent for Kiln Cloud skills

Keeping a Cloud skill as a draft, approving it, installing it or changing model invocation grants no permission
to publish it to GitHub. In a GitHub library open **Machines → Skills in Kiln Cloud**, find the local approval,
choose **Publish to GitHub…** and check the revision shown. Confirming allows that revision of that item on this
machine. Check the publication status for the result of the commit and push. A failed push may be retried.
Consent to publish to GitHub leaves the revision excluded from publication back to Kiln Cloud.

## How the worker decides

- `packages/domain/cloud-local.ts` writes a private record under
  `<local>/cloud/github-holds/<item>/<revision>.json` before keeping or approving a received revision.
  A record contains the item, revision, reason, parent where applicable and timestamps. Only a valid release
  for that exact revision permits GitHub publication. Legacy `received.json` and `github-hold.json` are read
  for compatibility.
- The worker also checks provenance on received or restored revisions, local Cloud review approvals including
  revoked ones, carried approvals and changes limited to the model invocation flag. A missing receipt does not
  erase that evidence. Traversal handles cycles. Permission for a parent never releases a child.
- A damaged or mismatched record holds the revision. The desktop shows a warning without exposing the private
  filename or parser error. A damaged record is set aside with a `.damaged-` suffix before a replacement is
  written. Keep private records in place. Review the exact approval before giving fresh permission.
- `approvals.publishGitHub` requires a connected repository, explicit confirmation and an active local approval
  of the selected hash. `packages/git/publish.ts` excludes other held revisions from a snapshot and checks the
  primary and included historical revisions again before committing, including on retry. The recent history
  limit applies only to completed work. Interrupted jobs appear as failed and require retry.
- Permission controls what Kiln can commit. It cannot retract existing Git history or govern commits and pushes
  made independently of Kiln. These records protect against ordinary loss or damage. Someone able to rewrite
  the library and all private evidence also controls local approvals.

Run `node --import tsx --test tests/cloud-github-hold.test.ts tests/publish.test.ts` with local fixtures.
The tests cover damaged and missing records, inherited approval, a queued snapshot containing a historical
revision and a queue of 105 interrupted jobs.
