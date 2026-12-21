# Evidence for waLLxAck/kiln#48

Kiln Cloud's panel on the second machine of a two-machine harness, after it edited the version Kiln Cloud has and approved the edit.

- State: computed by the real sync and guide code of each commit (`tests/cloud-guided.test.ts` harness: worker routers, guided sync, in-memory Convex). Machine A ("Desk") publishes `code-review` to Core; machine B ("Laptop") installs it, edits that version, approves the edit. B's guide state, sync view and Cloud state were written to JSON.
- Before: `main` 69c3703. Relation `diverged`, listed in `guide.conflicts`, step "Changed here and in Kiln Cloud. Compare the versions before syncing."
- After: `t3/cloud-conflicts-stay` 344b201. Relation `local-newer`, no conflict, step with review `publish`: "Newer here than in Kiln Cloud. Publish it to update the shared version."
- Rendering: each state served to its own commit's built renderer (`tests/desktop/renderer-host.cjs`, Electron 44.2.0, Xvfb), viewport 1200×760, scale 1; Kiln Cloud's panel opened from the sidebar. Library calls go to a real worker on an empty library.
- Made-up skill and machine names. No account or personal data.
