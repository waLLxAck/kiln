# Evidence for waLLxAck/kiln#49

Kiln's **Set up Cloud sync** dialog, Review step, with a plan that leaves two of three skills out.

- Scenario: `tests/desktop/cloud-setup-review.spec.ts`. The real built renderer and library worker (three made-up skills created in an empty library: one with `scripts/probe.py`). The account, its guide, the plan from `cloudGuide.preview` and the Publish preview are simulated, identically for both builds. The plan leaves out "Video breakdown" (review `publish`, scripts) and "Standup notes" (folder name taken); the row text comes from that simulated plan.
- Before: `main` d698bbd, its own build (`node scripts/build.mjs && npx vite build`). The spec stops at its first new assertion, after `review.png`.
- After: `fix/cloud-setup-review-actions` 14d71a1, its own build. `review.png` before any action; `review-after-publish.png` (the dialog body only) after **Review and publish…** → **Publish** in the Publish review, when setup has made the plan again.
- Rendering: Electron 44.2.0 under Xvfb (1600×1000 screen), window 1440×911, scale 1.
- Made-up skill and machine names. No account or personal data.
