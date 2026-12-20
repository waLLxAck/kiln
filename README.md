# Capture notes

- Before: v0.31.1, `5699e2dbb572c296054038cdc9ead4f42409ad55`.
- After: `release/0.31.2`, `42a1141b682441a99725ad897c9d65f24b934cb9` (product fix; `43314f4a082cf047397494ad5d33319514a66144` bumps version numbers only).
- Both: the built renderer in Electron on Linux under a virtual display (Xvfb), dark theme, with a made-up "Meeting notes" skill. In `after-use-this-version.png`, the spec reuses its sample `videobreakdown` / `scripts/probe.py` mock file content inside the review diff.
- Simulated: the Kiln Cloud state, sync guide state, and conflict preview/save replies.
  - Before (`before-still-needs-attention.png`, `before-no-conflict.png`): adapted from `tests/desktop/cloud-publish-review.spec.ts` so `cloudConflict.save` leaves `state.conflicts` as it was while updating the local revision to Cloud's, and the second `cloudConflict.preview` fails with `NO_CONFLICT` ("There is no different verified Cloud version to compare.").
  - After (`after-use-this-version.png`, `approve-later.png`): captured directly by `tests/desktop/cloud-publish-review.spec.ts`.
- Real two-machine settlement behavior is checked in `tests/cloud-guided.test.ts`.
