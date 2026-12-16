# Provenance

All captures: Electron desktop renderer on Linux (Arch), Xvfb :93 at 1440x1000 (page viewport 1440x911), Playwright `screenshot` with animations disabled.

- Before: worktree at v0.29.0 (8599f4312e311105b5724aa79d3217c21eba8a32), a throwaway spec adapted from `tests/desktop/cloud-publish-review.spec.ts`. The simulated guide returns 0.29.0's refusal texts: outcome "Review scripts and executable files individually." and needsReview "Review local changes before syncing this skill.". The banner, "Newer here. Review the local changes first." and Open in Library are rendered by 0.29.0's own renderer.
- After: release/0.29.1 at eb8e9a266a290b9ace1dc123627c73b92b77523c, `tests/desktop/cloud-publish-review.spec.ts` (both tests), from the 20-spec desktop run.
- Simulated in both: the Kiln Cloud account, guide state and Cloud versions (`window.kiln.call` routes). The library worker, item and its files are real.
