# Measuring Kiln

Run from the repository root after `npm ci`, with Git available. Allow a few minutes and at least 2 GiB of space in the OS temporary directory. For a disk benchmark, choose a temporary directory on the drive being measured. On many Linux machines `/tmp` is in memory.

```sh
npm run bench
npm run bench -- --iterations 10 --out artifacts/after.json
npm run bench -- --compare docs/performance/before.json artifacts/after.json
```

The default is one warmup and five measured iterations, written to `artifacts/benchmark.json`. Use the same machine, power mode, Node version, storage and iteration count for comparisons. Avoid other test runs and builds during measurement. The JSON includes the Git commit, fixture size, warmup, chronological samples, median and nearest-rank p90 in milliseconds. The warmup is excluded from both statistics. With fewer than ten samples, p90 is the maximum.

The benchmark builds the desktop worker from source. Before importing Kiln it redirects the home, library, private files and test storage to a new temporary directory, removes client overrides and restricts Git to local files. The directory is removed on exit. No account, credentials, real library or running desktop are needed.

## Workload

- The seed creates 651 items including 368 skills, 118 techniques and 73 prompts, 750 revisions with up to five per item, 84 approvals and 2,775 activity records. Item folders contain 10,898 files (429 MiB). The private folder includes 12,644 backup files (197 MiB).
- Personal locations start with 41 Claude skills in 7,361 files (155 MiB), 40 Agents skills in 187 files and 32 Codex-specific skills in 147 files. The latter two have real installation receipts. The large copies are external and match library drafts.
- Each iteration restarts the worker with the existing library and private caches. It times opening, the first and subsequent snapshot, discovery, session context, installations, inventory and a fetch from a local bare Git remote. Job and settings probes start when the worker signals that the second catalog scan has begun. Their times overlap the scan.
- Each iteration enrolls a fresh test machine with an in-memory Convex backend. The guide refreshes, previews and confirms a Core publication and installation. Publish preview and after-approval publish a second approved skill using the unsigned-build policy. The benchmark verifies the install and both Cloud versions. Setup adds a small copy to the shared fixture each round. The backend uses the real release functions and authenticated test HTTP routes. Enrollment and fixture generation are outside the timers.

## Results

[Baseline JSON](performance/before.json) and [optimized JSON](performance/after.json) record ten measured iterations on Linux, Node 26.8.1, Core i7-12700H, with a disk-backed temporary directory. The baseline used the new harness against the unmodified application at `95c607c`. To reproduce it, run the same command at `4d2a74a`, the harness-only commit. Run the comparison directly with `npm run bench -- --compare docs/performance/before.json docs/performance/after.json`.

| Scenario | Before median (ms) | Before p90 (ms) | After median (ms) | After p90 (ms) |
| --- | ---: | ---: | ---: | ---: |
| `worker.ready` | 587.2 | 737.1 | 460.9 | 478.9 |
| `firstSnapshot` | 68.2 | 81.1 | 47.5 | 53.6 |
| `snapshot` | 6.4 | 9.8 | 5.35 | 6.2 |
| `locations.refresh` | 3.2 | 4 | 18.65 | 19.3 |
| `context.sessionStart` | 23.6 | 30 | 15.5 | 19.2 |
| `deploy.installations` | 76.1 | 82.1 | 57.75 | 62.5 |
| `cloudLocal.inventory` | 109.85 | 126.2 | 58.45 | 67 |
| `sync.fetch` | 37.95 | 43.9 | 22.5 | 24 |
| `firstCatalog` | 1298 | 1498.9 | 85.85 | 101 |
| `cloudLocal.catalog` | 707.1 | 823.1 | 70.7 | 76.1 |
| `agent.jobs during catalog` | 706.9 | 823 | 3.95 | 4.5 |
| `settings during catalog` | 706.95 | 823.2 | 4.1 | 4.6 |
| `cloudGuide.refresh` | 808.75 | 953.1 | 94.25 | 99 |
| `cloudGuide.preview` | 824.35 | 1063.6 | 100.15 | 105.6 |
| `cloudGuide.apply` | 1983.95 | 2474.1 | 361.5 | 405.8 |
| `cloudSync.publishPreview` | 1609 | 2100.3 | 72.15 | 85.7 |
| `cloudGuide.afterApproval` | 1804.85 | 2073.6 | 290.1 | 301.7 |

These are individual RPC or service durations. The results exclude Electron rendering and production network latency. The local fetch measures the cost of Git and status refresh with an unchanged remote. It cannot predict a GitHub round trip. The two snapshots exercise an unchanged library, and the first catalog uses an existing revision-facts cache. A cache from an older build may need one pass to rebuild. Windows filesystem costs and end-to-end click times need a separate field run.

The optimized run had less background activity than the baseline. Even unchanged operations such as session context and local Git fetch were faster. Treat modest differences, including worker startup, as inconclusive. Two other after runs overlapped unrelated workloads and showed median catalog times of 171 and 111 ms, with job polls at 9 and 6 ms respectively. The table uses the entire final run with no individual samples removed.

The harness logged eight catalog reads across the five guided actions in each baseline iteration and seven in each final iteration. A follow-up scheduled by Apply can run during a slow publish preview. The count depends on timing. Fresh review, confirmation and post-write reads remain separate. In particular, the large time saving on publish preview includes avoiding a queue behind that follow-up.

## What the scans do

The Windows summary counted 56 catalog calls in 97 minutes. Of the 42 with individual timings in its recent history, ten followed the five-minute interval. In five pairs the second request arrived 541–557 ms after the first, matching the gap between the 200 ms guide timer and the 750 ms local fallback. Five more pairs were 693–754 ms apart. Start times here are finish times minus total duration, including queue time. The old events cannot establish the exact trigger or whether the contents changed between calls.

A separate filesystem trace of an unchanged catalog counted 394 revision reads (257 MB) on the baseline. The working set exceeded the 32 MB parsed-revision cache. Reusing the rendered digest already computed for deployments reduced this to zero on the next scan. Facts are bound to the item, revision, guarded file location, device, inode, size, mtime and ctime. Changed files go through revision verification again. Approval, hold, release, consent and pre-write copy checks still run. A whole-catalog cache keyed by the installations stamp would miss edits deep inside an installed copy.

Inventory now uses the digest observed when classifying each copy. This cut file stats under the skill folders from 15,616 to 7,808. Between items, the worker can answer job polls, which already ran beside the ordered queue. It defers the first other message, settings included, until the scan returns, so nothing overtakes a change or library switch queued earlier. An individual large bundle can still delay a poll.

Startup reuses the initial item list for three migration checks, listing again if an earlier repair changed it. It also lists the archive root once before looking inside existing archives. Working files still need fingerprinting on open. Snapshots already coalesce identical queued requests and use watcher notifications to limit reconciliation.

The faster guided actions can finish before the 750 ms discovery debounce expires. When the worker restarts, the next manual location refresh may have a new installation to record. This cost 34 ms at the median in an intermediate run. If receipts cover all the new paths, discovery now records them without checking origins and revision facts across the library. An unfamiliar path still triggers the full check. The extra discovery work still raised the measured median from 3.2 to 18.65 ms. Before the first install the warmup took 2.1 ms.

## Reading field logs

See [performance diagnostics](DEVELOPMENT.md#performance-diagnostics) for log location, rotation and timeouts.

- Match `backend.queued`, `backend.started` and `backend.finished` by ID. Finished duration includes queue time. Subtract `queueMs` to estimate service time. Network work can overlap other requests, so adding durations overcounts wall time.
- `cloud.guide.wake` gives the reason for a background check. `periodic` runs every five minutes. `local` covers focus (throttled to once per 30 seconds), resume, imports and local changes. `connection`, `subscription` and `reconcile` cover session changes, remote notifications and follow-up work. A fresh guided read covers a pending timer. Changes arriving during a read still schedule a follow-up.
- `cloud.sync.catalog` identifies the CloudSync caller category (`refresh`, `local`, `publishPreview` or `action`) and whether a local change is outstanding. A local change can start a guided read after 200 ms. At 750 ms, `cloud.sync.catalog.wait` means the fallback waited for that same change's in-flight scan. It retries a failure. Explicit reviews and write checks request fresh data. A trusted guided install also checks destination mappings directly with the worker, outside CloudSync.
- `catalog.scanned` reports counts and elapsed milliseconds for setup and installation inspection (`copiesMs`) and skill rows, approvals and holds (`skillsMs`). Git status and reply delivery follow those phases. The new events contain fixed categories, counts, flags and timings only.
- `renderer.stall` measures late one-second ticks while visible. Visibility changes, page restoration and focus reset the clock so a timer throttled in the background cannot count the whole gap on return. Correlate suspected freezes with long tasks and window-unresponsive events. Older logs lack visibility transitions, so timing alone cannot prove whether the renderer was blocked.
