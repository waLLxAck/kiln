# Kiln Cloud bundles and the local half of manual sync

Handoff for the desktop integration (main process and UI). This covers the local half of [Phase 2 manual sync](KILN_CLOUD_PLAN.md):
freezing one approved skill revision, the bundle format and its device-side encryption, and the worker calls that preview, keep,
approve, install, verify, roll back and export what comes back. Nothing here talks to the network, Convex or a renderer.

The protocol has not had an independent review. The plan requires one before real user content goes through it.

## Where things run

| Piece | Runs in | Sees |
| --- | --- | --- |
| `packages/cloud/bundles.ts`: encode, decode, seal, open | main process (Cloud service) | the library key, ciphertext, plain bundles |
| `packages/domain/cloud-local.ts` through `cloudLocal.*` router methods | backend worker | plain bundles only; never a key, token or ciphertext |
| renderer | n/a | only what main chooses to show; `cloudLocal.*` and `cloud.*` from a window are refused (`apps/desktop/main.ts:352`) |

The CLI refuses every `cloud*` resource (`apps/cli/main.ts`), so the worker methods are reachable only from main.

## Publishing one revision

```ts
// main, for one explicitly chosen item and revision
const preview = await backend.call('rpc', 'cloudLocal.previewFreeze', { itemId, revision });       // show this; nothing written
// user confirms (and acknowledges preview.findings when there are any)
const frozen = await backend.call('rpc', 'cloudLocal.freeze', { itemId, revision, expect: preview.digest, acknowledgeFindings, confirm: true });
// packages/cloud/releases.ts (another agent's module) gives a fresh per-release content key and the context to seal for:
const prepared = releases.prepare({ library, itemKey: releaseItemKey(accountId, frozen.library, frozen.item) });
const ciphertext = sealBundle(frozen.bundle, prepared.contentKey, prepared.context);
await releases.publish(prepared, { ciphertext, revision: { schemaVersion: 1, library: frozen.library, item: frozen.item, revision: frozen.revision, hashVersion: frozen.bundle.hashVersion, rendered: frozen.rendered, name: frozen.name, title: frozen.bundle.authoring.title }, prior });
```

`previewFreeze` returns `FreezePreview` (exported type): the files with sizes, sha256 and script/native flags, file count and
total bytes, model invocation (`claude`, `codex`, `chars`), likely secrets and personal paths (`findings`, excerpts redacted),
what portability scrubbing would change (`scrub`), whether this exact revision was itself received from Cloud (`received`, so
the UI can say that publishing it would only echo it), `blocked`, `ready` and `digest`.

`freeze` is refused unless:

- the revision exists and has a local-trust approval on this machine (imported approvals don't count): `APPROVAL_REQUIRED`
- nothing changed since the preview, approval included: `PREVIEW_STALE`
- findings were acknowledged: `FINDINGS_NOT_ACKNOWLEDGED`
- it is a skill with a valid name and content, not deleted: `NOT_A_SKILL`, `INVALID_SKILL_NAME`, `VALIDATION_FAILED`, `ITEM_DELETED`
- its files are safe: `UNSAFE_FILES`
- it is already portable: `SCRUB_CHANGES_IDENTITY`

Private or non-portable material (session transcripts, `.git`/`node_modules`/`__pycache__`, `.DS_Store` and similar, Kiln
staging leftovers, local or Windows source paths, private authoring descriptions) is never removed silently, because that would
change what was approved. Instead `cloudLocal.saveCleanedDraft { itemId, revision, expect, confirm }` saves the cleaned value as a
new unapproved draft to review and approve. It needs the revision to be the item's current one.

The first `freeze` for an account publication gives a library with no identity a random 32-hex `cloudLibrary` stored in
`workbench/workbench.json`. A GitHub library that has a `repositoryId` and no stored `cloudLibrary` uses
`sha256("kiln-cloud-library/1\n" + repositoryId)[0..32]`, the same value `cloudLocal.inventory` already reported. Paths never
take part in it. Joining an account library adopts its existing identity. [Guest sharing](KILN_CLOUD_SHARING.md)
uses the same freeze checks without assigning an identity.

`frozen` is `{ bundle, digest, size, library, item, revision, rendered, name }`. `digest` is `bundleDigest(bundle)` (sha256 of the
plain encoding); `rendered` is the digest of the files an install writes, so a verified installed copy matches it.

## The bundle

`PortableBundle` (strict; unknown fields refused):

```ts
{ format: 'kiln-cloud-bundle', version: 1, library: string /* 32 hex */, item: string /* lowercase UUID */, kind: 'skill',
  name: string /* SKILL.md name */, hashVersion: 1 | 2, revision: string /* Kiln revision hash */, rendered: string,
  authoring: { title, description, tags, collection, source, licence, content, files /* path -> canonical base64 */ } }
```

`validateBundle` recomputes everything a bundle claims: `revisionHash(authoring, hashVersion) === revision`,
`renderedDigest === rendered` and `skillName(content) === name`, all as `BUNDLE_TAMPERED`. It also refuses unsafe file names
(traversal, absolute or drive paths, backslashes, device names, trailing dots or spaces, control, bidi and zero-width characters,
`__proto__`, a second `SKILL.md`, case or Unicode-normalisation collisions, a file where another needs a folder), non-canonical
base64, more than 1,000 files and more than 25 MiB of files (`BUNDLE_UNSAFE`), and non-portable content (`BUNDLE_NOT_PORTABLE`).
A version-1 revision hash (description not hashed) travels under `hashVersion: 1` and is stored as one.

Plain encoding, version 1:

```
"KLNB" | 0x01 | u32 BE manifest length | canonical JSON manifest | raw file bytes in code-unit path order
```

The manifest is the bundle with `files` as `[{ path, size, sha256 }]`. `decodeBundle` refuses another magic
(`BUNDLE_INVALID`) or version (`BUNDLE_VERSION_UNSUPPORTED`), a manifest that is not byte-for-byte canonical (whitespace, key
order, duplicate or unknown keys, BOM, invalid UTF-8, floats), unsorted or duplicate files, wrong sizes or digests, missing or
trailing bytes, and anything over `BUNDLE_LIMITS`. A 25 MiB attachment stays 25 MiB, because file bytes are not base64-encoded.

Sealed, version 1:

```
"KLNC" | 0x01 | salt (32) | nonce (12) | AES-256-GCM ciphertext | tag (16)
key = HKDF-SHA256(libraryKey bytes, salt, "kiln-cloud/1 bundle-key"), 32 bytes
AAD = header (magic, version, salt, nonce) || utf8("kiln-cloud/1 bundle " + canonical({ accountId, itemKey, releaseId, keyGeneration, version: 1 }))
```

```ts
sealBundle(bundle: PortableBundle, libraryKey: string, context: BundleContext): Uint8Array
openBundle(ciphertext: Uint8Array, libraryKey: string, context: BundleContext): PortableBundle   // decrypted, decoded, validated
type BundleContext = { accountId: string; itemKey: string; releaseId: string; keyGeneration: number }
```

- The key is any 32-byte base64url key: the release module's per-release `contentKey` (what `tests/cloud-releases.test.ts`
  interop uses) or a library key from `newLibraryKey()`. The bundle key is always derived from it with HKDF and a random salt.
- Context ids match `/^[A-Za-z0-9_-]{1,128}$/`; `keyGeneration` is a positive safe integer.
- The salt and nonce are fresh random bytes on every seal, so the same bundle seals to different ciphertexts.
- A ciphertext moved to another account, item, release or key generation, a wrong key, or any changed byte fails with one
  generic `BUNDLE_DECRYPT_FAILED`.
- Other errors: `BUNDLE_CONTEXT_INVALID`, `BUNDLE_KEY_INVALID`, `BUNDLE_TOO_LARGE`, `BUNDLE_INVALID`.

Other helpers:

- `bundleItemKey(library, item)`: `sha256("kiln-cloud-item/1\n" + library + "\n" + item)[0..32]`, an opaque item key that keeps
  Kiln item IDs from the server. The release module defines its own `releaseItemKey(accountId, library, item)`. Use that one
  for releases; `context.itemKey` is opaque to this module.
- `ciphertextDigest(bytes)`: what the outer signed manifest names.
- `expectBundle(bundle, { library?, item?, revision?, rendered?, name? })`: checks a bundle against the signed manifest and throws
  `BUNDLE_MISMATCH`.

The outer release manifest and its signature belong to another module. This one only provides what it signs over.

## Receiving

```ts
// main, after the release module verified the signed manifest and downloaded the ciphertext
const copy = await releases.download(head.current);    // { ciphertext, contentKey, context, revision }
const bundle = expectBundle(openBundle(copy.ciphertext, copy.contentKey, copy.context), copy.revision);
const staged = await backend.call('rpc', 'cloudLocal.stage', { bundle, releaseId });       // private cache, never the library
const preview = await backend.call('rpc', 'cloudLocal.previewIncoming', { stageId: staged.stageId });
// user reads the diff, then explicitly:
await backend.call('rpc', 'cloudLocal.keepDraft', { stageId, expect: preview.digest, confirm: true });
await backend.call('rpc', 'cloudLocal.approve', { itemId, revision, reviewer, note | evidence, waivedChecks, confirm: true });
const plan = await backend.call('rpc', 'cloudLocal.previewInstall', { itemId, revision, targetId });
await backend.call('rpc', 'cloudLocal.applyInstall', { planId: plan.planId, expectState: plan.expectedState, confirm: true });
```

| Method | Input | Result | Writes |
| --- | --- | --- | --- |
| `cloudLocal.identity` | `{ adopt?, create?, confirm? }` | `{ library, origin }` | only with `confirm`: `workbench.json` (`LIBRARY_MISMATCH` if it already has another) |
| `cloudLocal.stage` | `{ bundle, releaseId? }` | `{ stageId, item, revision, name, title, library }` | `local/cloud/incoming/<stageId>.json` (kept 30 days, at most 100) |
| `cloudLocal.stage` for export | `{ bundle, releaseId, export: { id, order } }` | `{ stageId }` | one bounded file in worker memory |
| `cloudLocal.discard` for export | `{ exportId }` | `{ discarded }` | clears only the matching buffer |
| `cloudLocal.discard` | `{ stageId }` | `{ stageId, discarded }` | removes the cache file |
| `cloudLocal.previewIncoming` | `{ stageId }` | see below | nothing |
| `cloudLocal.keepDraft` | `{ stageId, expect, confirm: true }` | `{ itemId, revision, status, created, changed }` | the library (one item and revision) |
| `cloudLocal.approve` | `{ itemId, revision, reviewer, scope?, note?, evidence?, waivedChecks?, confirm: true }` | `{ approval, publishedToGitHub: false, offeredToCloud: false }` | one local approval |
| `cloudLocal.previewInstall` | `{ itemId, revision, targetId }` | `{ planId, location, folder, destination, operation, expectedState, proposedHash, blocked, expiresAt, files, totalBytes }` | a deployment plan |
| `cloudLocal.applyInstall` | `{ planId, expectState, confirm: true }` | `{ receipt, check }` | the installed folder, journal, receipt |
| `cloudLocal.verify` | `{ receiptId }` | `{ state, verified, … }` | nothing |
| `cloudLocal.rollback` | `{ receiptId, expectState, confirm: true }` | `{ state: 'removed' \| … }` | the installed folder, receipt |
| `cloudLocal.export` | `{ destination, stageIds?, exportId?, items?, confirm: true }` | `{ destination, exported, skipped, bytes, sha256 }` | one new file |

`previewIncoming` returns:

- `state`: `new`, `current`, `update`, `draft-conflict` or `blocked`
- `blocked: Block[]` and `ready`
- `library: { bundle, local, match: 'same' | 'different' | 'none' }`
- `local`: the local item's revision and status, whether it is approved, whether it already has this revision, whether this
  revision is approved, and whether the item is deleted
- `files`: a per-file diff with status, text before and after (text capped at 200k characters), sizes and a `script` flag
- `metadata`: changes to title, description, tags, collection, source and licence
- `invocation: { before, after }`, `findings`, `problems` (content validation)
- `nameConflicts`: other skills here with the same SKILL.md name that hold that folder: approved (on any machine) or
  installed by Kiln now. A draft never approved can't be installed, so it holds none
- `evidence`: completed trials of this exact revision, usable for `approve`
- `digest`

Rules the worker enforces:

- **Nothing is approved or installed implicitly.** `keepDraft` creates an unapproved draft with the same item ID and revision
  hash, authored "Kiln Cloud". `approve` works only for a revision that `keepDraft` received (`NOT_RECEIVED` otherwise) and
  goes through `Workbench.approve`, so it needs a note, evidence or a waiver as usual. It never queues a GitHub publish and
  never offers the approval back to Cloud.
- **No local work is lost.** Receiving needs the item's current revision to be locally approved; otherwise it is a draft
  conflict and the draft stays (`LOCAL_DRAFT_CONFLICT`). An edit made after the preview is saved as a draft first, then
  refused (`REVISION_CONFLICT`). Installed copies are never touched by receiving. An edited installed copy blocks the install
  (`TARGET_DRIFTED`).
- **Git safeguards.** A merge in progress (`.git/MERGE_HEAD`) or an item with unresolved conflict heads blocks receiving
  (`GIT_CONFLICT`). Received drafts go through the normal library journal and are committed or pushed only by the usual Git
  flow, never by these methods.
- **Library identity.** An item that already exists here is never replaced by a bundle from another library
  (`LIBRARY_MISMATCH`). A new item from another library may be kept, and the preview shows `match: 'different'`.
- **Stale input is refused under the lock.** `keepDraft`, `freeze` and `saveCleanedDraft` recompute their preview's digest
  under the library lock (`PREVIEW_STALE`). Install plans expire after 15 minutes, `applyInstall` re-checks the destination
  state, ownership and rendered hash, and re-applying a finished plan returns its receipt.
- **Installs go to personal locations only** (`TARGET_NOT_PERSONAL`), through the existing deployment plan, apply, journal
  and receipts. An installed folder holds at most 25 MiB with SKILL.md included, so a skill whose attachments alone use the
  full 25 MiB is kept but not installable. `previewInstall` shows `TARGET_TOO_LARGE` and `applyInstall` refuses before
  staging.
- **Verify** reports `verified`, `superseded`, `rolled_back`, `missing`, `drifted` or `unreadable`. `verified` also needs the
  revision to still be approved here.
- **Rollback** of a first install removes the folder (`state: 'removed'`) and refuses a drifted copy.

The [export and restore flow](KILN_CLOUD_EXPORT.md) sends verified bundles to a separate, temporary worker buffer.
The export ID and ordered digests must match the entire file. A missing or changed stage aborts the write. Direct
worker callers can also export cached review stages or approved, portable local revisions. Each output is a new
`library import` file of at most 140,000,000 bytes. Imported skills keep their IDs and hashes and need fresh review.

## Wiring already in place

- `packages/domain/router.ts`: `router.cloudLocal` and the routes above.
- `apps/desktop/backend-routes.ts`: `previewFreeze`, `previewIncoming` and `verify` are pure reads; `export` is a long call.
- `packages/fleet/triggers.ts`: `keepDraft`, `approve`, `applyInstall` and `rollback` trigger a fleet report.
- `packages/deployment/service.ts`: `cloudInventory().library` now uses the same identity as bundles.
- `apps/desktop/main.ts` already refuses `cloudLocal.*` from windows; no change was needed.

## Desktop boundaries

The main process opens the bundle and checks `expectBundle` against the signed revision before passing it to the
worker. The encrypted context binds the release ID. Windows can request [manual sync](KILN_CLOUD_SYNC.md) previews
but cannot call `cloudLocal.*` or choose a filesystem path outside the native dialog. A received revision is excluded
from Cloud publication. Its [GitHub consent](KILN_CLOUD_GITHUB_HOLD.md) is a separate local decision.

## Tests

- `tests/cloud-bundles.test.ts` covers the format, seal and open, a maximum-size bundle, negative fixtures for decoding and
  validation, and scrubbing and findings.
- `tests/cloud-import.test.ts` runs two or three isolated machines (each with its own library, private folder and home) through
  freezing, receiving, approving, installing, verifying, rolling back, updates with drafts and edited installed copies, Git
  merge and library mismatch, hash-version-1 revisions, export and import, 25 MiB attachments, and the CLI refusal.
