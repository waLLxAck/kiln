import fs from 'node:fs';
import path from 'node:path';
import { Workbench } from '../../packages/domain/workbench';
import { Router } from '../../packages/domain/router';
import { WorkbenchError } from '../../packages/domain/errors';
import { defaultLibrary, privateRoot } from '../../packages/storage/config';
import { parseArguments } from './arguments';
import { examine } from '../../packages/domain/doctor';
import { previewSync, type SyncPreview } from '../../packages/domain/sync-preview';
import type { SyncEntry } from '../../packages/fleet/service';

const help = `Kiln workbench · schema version 1

kiln <resource> <action> [ids...] [options]  (also: workbench)

doctor                      # everything wrong with this library and this machine's copies: what it is, why, and the command that deals with it.
                            # level blocking (can't sync), review (needs a decision) or cleanup (clutter). Changes nothing
fix                         # do the repairs doctor marks automatic: clear pushes that can't succeed, retry the others. The rest is listed
sync --dry-run              # what sync would pull, install, update and skip, worked out on a temporary copy. Changes nothing
sync [--force | -f]         # catch this machine up: fetch and pull the library from GitHub, then install every skill installs.json
                            # lists, everything marked for this machine, and skills approved since the last sync (also added to
                            # installs.json so other machines follow). Copies edited on this machine are skipped and listed;
                            # --force sets them aside (kept under the private replaced folder) and installs the approved revision

collections list            # names, item counts (count: directly inside, total: with subfolders), empty ones included; unfiled count
items list [--collection "Name" [--recursive] | --unfiled] [--query text] [--status captured] [--kind source] [--from <id>] [--limit 50] [--offset 0] [--full]
                            # case-sensitive collection; --recursive adds its subfolders; --from: items made from <id>; IDs, titles and kinds; --full adds metadata
items read <id> [id...] [--full] [--revision hash]
                            # 1–100 IDs in one call; --full includes content/files; --revision: one ID only; a source lists madeFrom

Sources are material an agent analysed (a pasted chat, a page, a video). Entries made from one point back to it:
  kiln items list --kind source
  kiln items list --from <source id>

Examples:
  kiln items list --collection "Game Design Practice"
  kiln items list --collection "Game Design Practice" --query puzzles
  kiln items read <id1> <id2> --full

Collections are folders; "/" makes a subfolder ("Game Design/Puzzles"). Organising never creates a revision: approvals and installs stay.
collections create --name "Game Design/Puzzles"
collections rename --from "Name" --to "New name"   # subfolders and items move with it; --to "Parent/Name" nests it
collections delete --name "Name" --keep-items      # items and subfolders move up one level (top level: unfiled)
collections delete --name "Name" --trash-items     # items, subfolders' too, move to the trash
items move <id> [id...] --collection "Name" | --unfiled   # 1–500 IDs; --unfiled leaves them in the library, outside every collection

items create --file draft.md --title "Title" [--kind prompt] [--from <id>] [--input meta.json]
                            # --from links the new item to the current revision of <id>; meta.json may set description, tags, collection, source
items update <id> --file draft.md --expect <hash> [--summary "what changed"] [--input meta.json]
items trash <id> [id...]     # 1–500 drafts, all or none; approved items are refused
items untrash <id> [id...]   # bring them back
items restore <id> --revision <hash> --expect <hash>
items duplicates            # groups of likely copies: same kind, same text, or same name with mostly the same text
items consolidate --input request.json   # { keep, expect, merge: [{ id, expect }], content?, tags?, collection? }; the others go to the trash as merged
items unconsolidate --input undo.json    # the undo object items consolidate returned, while nothing changed since
items distinct --input request.json      # { ids: [id, id], distinct?: false }: not duplicates (false: flag them again)
trials create --input request.json
trials finish --input judgement.json
skills draft --input draft.json
approvals request <id> --revision <hash>
approvals approve --input approval.json --human-reviewed
targets enroll --input target.json
deploy plan --input selection.json
deploy apply --input confirmed-plan.json
deploy rollback --input rollback.json
deploy drift | recover
skills install --input request.json
skills remove --input request.json
skills sync                 # install every skill listed in workbench/installs.json, and everything marked for this machine, into its skill locations
skills invocation <id> --model on|off [--expect <hash>]
                            # whether the model may invoke the skill on its own: edits SKILL.md (disable-model-invocation) and agents/openai.yaml
                            # (Codex). An approved skill keeps its approval (only the flag changed) and Kiln's installed copies are updated
context start [--project <folder>]
                            # estimate what Claude Code, Codex and Copilot CLI load at session start on this machine: skill descriptions,
                            # instruction files, SessionStart hooks (listed, never run) and MCP servers
mcp scan                    # MCP servers in Claude Code, Codex, Copilot CLI, VS Code and Cursor configs (personal and project) that the library
                            # lacks: each distinct definition once, with every place it was found; literal secrets become \${NAME} references
mcp import --all | <key> [key...] [--collection "MCP servers"]   # import scanned servers as draft mcp items; configs are untouched
mcp status <id>             # each client location: absent, installed (by Kiln), drifted (edited since), external (not Kiln's), outdated
mcp install <id> --client claude|codex|copilot|vscode|cursor [--project <folder>] [--replace]
                            # writes only this server's entry into that client's config (approving the revision first if needed);
                            # --replace writes over a different entry of the same name (kept in the receipt and in Config files versions)
mcp remove <id> --client <client> [--project <folder>] [--name <old name>] [--force]   # removes only that entry
mcp rollback --receipt <id> # puts back what the latest install replaced, if the entry is unchanged since
usage scan                  # read this machine's Claude Code and Codex session logs into the usage cache (incremental; first run reads everything)
usage report [--days 30]    # scan, then skills (uses, last used, active days, projects, trend, attributed tokens), unused installs and spend
usage skills [--days 30]    # scan, then only the skill rows and installed skills unused in the window (--days 0: all time)
usage spend [--days 30]     # scan, then tokens and estimated $ by model, project, harness, month, and Kiln's own runs by kind and item
usage item <id> [--days 30] # one library skill's uses from the cache (no scan)
usage prices [--input prices.json]   # the estimate price table; { "set": { "<model>": { input, cached, cacheWrite, cacheWrite1h, output } } } saves overrides ($/M tokens)
                            # usage data stays machine-private; dollar figures are estimates from list prices (subscriptions pay a flat fee)
skills scan --input request.json
targets remove --input request.json
items purge --input request.json
home list                   # ~/.claude/CLAUDE.md, ~/AGENTS.md, ~/.codex/AGENTS.md, PowerShell profiles, files you added
home read <key>             # text with LF line endings, plus the hash to pass as --expect
home save <key> --file text.md --expect <hash|null>   # writes in place; the previous bytes are kept
home backups <key> | home backup <key> --name <file>
home restore <key> --name <file> --expect <hash>
home add --path <file> | home remove <key>
git inventory --input folder.json
git checkpoint --input message.json
git sync --input action.json
machines status             # this machine: id, name, locations and copies as it would report them
machines list               # fetch, then every machine that reported to this library
machines report             # share this machine's installs now (commit and push its workbench/machines/<id>.json)
machines mark <machine id> --item <id> --location agents|claude|codex|copilot|project:<folder> [--unmark]
                            # ask a machine to install an approved item there on its next skills sync
repos scan <url>            # a GitHub repository (github.com/owner/repo, optionally /tree/<ref>/<folder>): its skills, agent
                            # definitions and AGENTS.md/CLAUDE.md files, each new, identical to a library item or different from one.
                            # Fetches one commit into Kiln's machine-private cache; nothing is imported
repos import <url> [--select key,key] [--collection "Name"]
                            # copy what the scan offers (or the listed keys or paths) into the library as drafts, linked to a source
                            # item for the repository; default collection owner/repo. Identical copies are skipped; nothing is installed
repos list                  # the public skill repositories offered under Browse skill repositories
providers detect
observations list
library export --file backup.json
library import --file backup.json

JSON results go to stdout. Diagnostics go to stderr.
Lists include archived items, exclude trash. Use nextOffset for the next page (limit: 1–500).
Single read returns one object; batch read returns { items: [...] } in requested order.
Use --library <folder> and --local <folder> to override storage. Unknown/unsupported flags fail.
Manual trials need no API key.
Deployment requires an enrolled root, exact approval and confirm:true.
`;
type Pulled = { fetchError: string; pull: { status: string; count?: number; reason?: string; items?: { title: string }[] } };
const pullSummary = (synced: Pulled) => {
  const { pull } = synced;
  return pull.status === 'pulled' || pull.status === 'merged' ? `${pull.status} ${pull.count} commit${pull.count === 1 ? '' : 's'} from GitHub`
    : pull.status === 'current' ? 'already up to date with GitHub' + (synced.fetchError ? ' as of the last fetch' : '')
    : pull.status === 'blocked' ? `not pulled: GitHub changed ${pull.items?.length ? pull.items.map(i => i.title).join(', ') : 'files'}, which also changed here without being approved; ask which version to keep, then open Kiln → Merge from GitHub`
    : pull.status === 'diverged' ? 'not pulled: this machine and GitHub both changed the same items; open Kiln → Merge from GitHub'
    : `not pulled: ${pull.reason ?? pull.status}`;
};
const place = (e: SyncEntry) => e.label ?? e.location ?? ({ claude: 'Claude', codex: 'Agents', 'codex-native': 'Codex', copilot: 'Copilot' } as const)[e.provider ?? 'claude'];
/** `kiln sync --dry-run`: the same outcomes in the conditional, with the copies already current only counted. */
function previewSummary(preview: SyncPreview) {
  const line = (e: SyncPreview['installs'][number]) => `${e.title} → ${place(e)}${e.newApproval ? ' (newly approved)' : ''}`;
  const starts = (text: string) => preview.installs.filter(e => e.result.startsWith(text)), reason = (e: SyncPreview['installs'][number]) => `${line(e)}: ${e.result.replace(/^[a-z ]+: /, '')}`;
  const trashed = starts('skipped: item is in the trash').length;
  return {
    dryRun: true, wouldPull: pullSummary(preview).replace(/^(pulled|merged) /, ''), ...(preview.fetchError ? { fetchError: preview.fetchError } : {}), ...(preview.warning ? { warning: preview.warning } : {}),
    wouldInstall: starts('would install').map(line), wouldUpdate: starts('would update').map(line), wouldReplace: starts('would replace').map(reason),
    wouldSkip: starts('skipped').filter(e => e.result !== 'skipped: item is in the trash').map(reason), wouldFail: starts('failed').map(reason),
    alreadyCurrent: starts('already installed').length, ...(trashed ? { inTrash: trashed } : {}), note: 'Nothing was changed.',
  };
}
/** `kiln sync` in a form that reads at a glance: what the pull did, then installs by outcome, one line per skill and place. */
function syncSummary(wb: Workbench, synced: { fetchError: string; warning?: string; pull: { status: string; count?: number; reason?: string; items?: { title: string }[]; pushError?: string }; installs: SyncEntry[] }) {
  const title = (id: string) => { try { return wb.getItem(id).title; } catch { return id; } };
  const { pull } = synced, pulled = pullSummary(synced);
  const line = (e: SyncEntry) => `${title(e.itemId)} → ${place(e)}${e.newApproval ? ' (newly approved)' : ''}`;
  const groups = { installed: [] as string[], replaced: [] as string[], skipped: [] as string[], failed: [] as string[] };
  let current = 0, trashed = 0, forceable = 0;
  for (const e of synced.installs) {
    if (e.result === 'already installed') current++;
    // installs.json still names items merged or moved to the trash; there is nothing to do for them.
    else if (e.result === 'skipped: item is in the trash') trashed++;
    else if (e.result === 'installed approved revision') groups.installed.push(line(e));
    else if (e.result.startsWith('replaced')) groups.replaced.push(`${line(e)}: ${e.result.replace(/^replaced: /, '')}`);
    else if (e.result.startsWith('skipped')) {
      groups.skipped.push(`${line(e)}: ${e.result.replace(/^skipped: /, '')}`);
      // Only folder conflicts are what --force resolves; a location not set up here is not.
      if (/^skipped: (edited|deleted|a different folder|a link)/.test(e.result)) forceable++;
    }
    else groups.failed.push(`${line(e)}: ${e.result.replace(/^failed: /, '')}`);
  }
  return { pull: pulled, ...(synced.fetchError ? { fetchError: synced.fetchError } : {}), ...(synced.warning ? { warning: synced.warning } : {}), ...(pull.pushError ? { pushError: pull.pushError } : {}), installed: groups.installed, replaced: groups.replaced, skipped: groups.skipped, failed: groups.failed, alreadyCurrent: current, ...(trashed ? { inTrash: trashed } : {}), ...(forceable ? { hint: `kiln sync --force sets the ${forceable} edited, deleted, linked or differing folder${forceable === 1 ? '' : 's'} above aside (kept under the private replaced folder) and installs the approved revisions.` } : {}), ...(groups.installed.length || groups.replaced.length ? { note: 'Start a new agent session to load the new skills.' } : {}) };
}
export async function runCli(args: string[], mode: 'node' | 'signed') {
if (args.includes('--help') || args.length === 0) { process.stdout.write(help); return; }
let wb: Workbench | undefined;
try {
  const { resource, action, ids, option } = parseArguments(args);
  // Kiln Cloud's local routes (packages/domain/cloud-local.ts) belong to the desktop's Cloud service, like the desktop's own
  // windows never reach them: a script or agent can't receive, approve or install a Cloud revision through the CLI.
  if (/^cloud/i.test(resource)) throw new WorkbenchError('UNKNOWN_METHOD', 'Kiln Cloud actions run in the Kiln desktop app.');
  const [id] = ids;
  const root = path.resolve(option('library', defaultLibrary()));
  // These two answer from a copy: opening the library itself can already save edits made outside Kiln.
  const looking = resource !== 'library' ? null : action === 'doctor' ? () => examine(root, option('local', privateRoot()))
    : action === 'sync' && option('dry-run') ? async () => previewSummary(await previewSync(root, option('local', privateRoot()), { force: Boolean(option('force')) })) : null;
  if (looking) { process.stdout.write(JSON.stringify({ schemaVersion: 1, ok: true, data: await looking() }, null, 2) + '\n'); return; }
  wb = new Workbench(root, option('local', privateRoot()));
  // Commit messages come from a plain template here; the desktop app asks Codex.
  const router = new Router(wb, { composer: null });
  const input = option('input') ? JSON.parse(fs.readFileSync(option('input'), 'utf8')) : {};
  let result: unknown;
  if (resource === 'items' && action === 'list') {
    const collection = option('collection'), inCollection = (name: string) => option('unfiled') ? !name : !collection || name === collection || (Boolean(option('recursive')) && name.startsWith(collection + '/'));
    const items = wb.search(option('query'), true).filter(item => inCollection(item.collection) && (!option('status') || item.status === option('status')) && (!option('kind') || item.kind === option('kind')) && (!option('from') || item.origin?.itemId === option('from')));
    const limit = Number(option('limit', '50')), offset = Number(option('offset', '0'));
    const page = items.slice(offset, offset + limit);
    result = { items: option('full') ? page : page.map(({ id, title, kind }) => ({ id, title, kind })), total: items.length, nextOffset: offset + limit < items.length ? offset + limit : null };
  } else if (resource === 'collections' && action === 'list') {
    const items = wb.listItems();
    const counts = new Map<string, number>();
    for (const item of items) counts.set(item.collection, (counts.get(item.collection) ?? 0) + 1);
    const names = wb.collections(items), total = (name: string) => names.filter(n => n === name || n.startsWith(name + '/')).reduce((sum, n) => sum + (counts.get(n) ?? 0), 0);
    result = { collections: names.map(name => ({ name, count: counts.get(name) ?? 0, total: total(name) })), unfiled: counts.get('') ?? 0 };
  } else if (resource === 'collections' && action === 'create') result = wb.createCollection({ name: option('name') });
  else if (resource === 'collections' && action === 'rename') result = wb.renameCollection({ from: option('from'), to: option('to') });
  else if (resource === 'collections' && action === 'delete') result = wb.deleteCollection({ name: option('name'), confirm: true, items: option('keep-items') ? 'keep' : 'trash' });
  else if (resource === 'items' && action === 'move') result = wb.moveItems({ ids, collection: option('unfiled') ? '' : option('collection') });
  else if (resource === 'items' && (action === 'trash' || action === 'untrash')) result = router.call('items.trash', { ids, restore: action === 'untrash' });
  else if (resource === 'items' && action === 'read') {
    const items = ids.map(itemId => {
      const revision = wb!.getRevision(itemId, option('revision') || undefined);
      const item = wb!.getItem(itemId), madeFrom = item.kind === 'source' ? { madeFrom: wb!.madeFrom(itemId).map(({ id, title, kind }) => ({ id, title, kind })) } : {};
      // The item says where it is filed now; the revision's collection is where it was when that revision was saved.
      return option('full') ? { ...revision, item, ...madeFrom } : { item, revision: revision.hash, contentBytes: Buffer.byteLength(revision.content), files: Object.keys(revision.files), ...madeFrom };
    });
    result = ids.length === 1 ? items[0] : { items };
  } else if (resource === 'items' && action === 'create') {
    const value = { ...input, title: option('title', input.title), kind: option('kind', input.kind ?? 'prompt'), content: fs.readFileSync(option('file'), 'utf8') };
    // --from records where the new item came from (an agent chat adding an entry for a video, for example) instead of creating an unlinked item.
    result = option('from') ? wb.createFrom({ id: option('from'), revision: wb.getItem(option('from')).revision, item: value, author: option('author', 'CLI') }) : wb.create(value, option('key') || undefined);
  } else if (resource === 'items' && action === 'update') {
    const current = wb.authoring(id);
    result = wb.update({ id, expect: option('expect'), summary: option('summary', 'CLI edit'), value: { ...current, ...input, content: fs.readFileSync(option('file'), 'utf8') } }, option('key') || undefined);
  } else if (resource === 'items' && action === 'restore') result = wb.restore({ id, expect: option('expect'), revision: option('revision') });
  else if (resource === 'approvals' && action === 'request') result = { item: wb.getItem(id), revision: wb.getRevision(id, option('revision')).hash, validation: wb.detail(id).validation, action: 'Human review required. Supply reviewer, scope, evidence or note, and explicit waived checks if needed.' };
  else if (resource === 'approvals' && action === 'approve') {
    if (!args.includes('--human-reviewed')) throw new WorkbenchError('HUMAN_REVIEW_REQUIRED', 'Only run approval after a human has reviewed the exact revision. Pass --human-reviewed to attest.');
    // Same path as the desktop: record the approval, then commit and push it. The CLI waits so the process exits with the push done.
    result = router.approve(input);
    await router.publisher.idle();
    const job = router.publisher.list()[0];
    if (job?.status === 'failed') process.stderr.write(JSON.stringify({ schemaVersion: 1, warning: `Approval recorded locally but not pushed: ${job.error}` }) + '\n');
    else if (job) result = { approval: result, commit: job.commit, message: job.message };
  } else if (resource === 'machines' && action === 'status') result = { machine: router.fleet.identity(), report: router.fleet.live(), targets: wb.targets(), deployments: router.deployments.drift(), coverage: 'External sessions unknown' };
  else if (resource === 'machines' && action === 'list') result = await router.fleet.view({ fetch: true });
  else if (resource === 'machines' && ['report', 'mark'].includes(action)) {
    if (action === 'mark') router.fleet.mark({ machineId: id, itemId: option('item'), location: option('location'), wanted: !option('unmark') });
    else router.fleet.report();
    // Wait for the commit and push so the process exits with the report on GitHub (or a reason it isn't).
    await router.fleet.idle(); result = router.fleet.publishState();
  }
  else if (resource === 'skills' && action === 'invocation') {
    result = router.call('skills.invocation', { itemId: id, model: option('model') === 'on', ...(option('expect') ? { expect: option('expect') } : {}) });
    // A carried approval is committed and pushed like any approval; wait so the process exits with it done.
    await router.publisher.idle();
  }
  else if (resource === 'repos' && action === 'scan') result = await router.repos.scan({ url: id });
  else if (resource === 'repos' && action === 'import') result = await router.repos.import({ url: id, confirm: true, ...(option('select') ? { select: option('select').split(',').map(key => key.trim()).filter(Boolean) } : {}), ...(option('collection') ? { collection: option('collection') } : {}) });
  else if (resource === 'repos' && action === 'list') result = router.repos.registries();
  else if (resource === 'mcp' && action === 'import') result = router.call('mcp.import', { keys: ids, all: Boolean(option('all')), ...(option('collection') ? { collection: option('collection') } : {}) });
  else if (resource === 'mcp' && action === 'status') result = router.call('mcp.status', { itemId: id });
  else if (resource === 'mcp' && ['install', 'remove'].includes(action)) {
    result = router.call(`mcp.${action}`, { itemId: id, client: option('client'), ...(option('project') ? { project: path.resolve(option('project')) } : {}), ...(option('name') ? { name: option('name') } : {}), ...(action === 'install' ? { replace: Boolean(option('replace')) } : { force: Boolean(option('force')) }), confirm: true });
    // Installing a draft approves it; wait so the process exits with that approval pushed.
    await router.publisher.idle();
  }
  else if (resource === 'mcp' && action === 'rollback') result = router.call('mcp.rollback', { receiptId: option('receipt'), confirm: true });
  else if (resource === 'context' && action === 'start') result = router.call('context.sessionStart', option('project') ? { project: path.resolve(option('project')) } : {});
  else if (resource === 'usage' && ['scan', 'report', 'skills', 'spend'].includes(action)) {
    // The CLI reads every log before answering; the desktop scans in capped passes instead.
    const scan = await router.usage.scanAll();
    const days = Number(option('days', '30'));
    const report = action === 'scan' ? null : await router.usageReport({ days, scan: false });
    result = !report ? scan : action === 'skills' ? { days: report.days, since: report.since, skills: report.skills, unused: report.unused } : action === 'spend' ? { days: report.days, since: report.since, spend: report.spend, prices: report.prices } : report;
  }
  else if (resource === 'usage' && action === 'item') result = router.call('usage.item', { itemId: id, days: Number(option('days', '30')) || 30 });
  else if (resource === 'library' && action === 'fix') result = await router.call('library.fix', {});
  else if (resource === 'library' && action === 'sync') {
    const started = new Date().toISOString();
    const synced = await router.call('library.sync', { force: Boolean(option('force')) }) as { fetchError: string; warning?: string; pull: { status: string; count?: number; reason?: string; items?: { title: string }[]; pushError?: string }; installs: SyncEntry[] };
    // installs.json gains the newly approved skills; commit and push that before exiting, as the desktop would shortly after.
    router.flushOrganisation(); await router.publisher.idle();
    const organised = router.publisher.list().find(job => job.action === 'organise' && job.startedAt >= started);
    result = { ...syncSummary(wb, synced), ...(organised?.status === 'failed' ? { publishError: `installs.json was updated here but not pushed, so other machines won't see the new install wishes yet: ${organised.error}` } : {}) };
  }
  else if (resource === 'library' && action === 'export') result = wb.exportLibrary(path.resolve(option('file')));
  else if (resource === 'library' && action === 'import') result = wb.importLibrary(path.resolve(option('file')));
  else if (resource === 'home' && ['read', 'backups'].includes(action)) result = await router.call(`home.${action}`, { key: id });
  else if (resource === 'home' && action === 'save') result = await router.home.save({ key: id, expect: option('expect', 'null') === 'null' ? null : option('expect'), content: fs.readFileSync(option('file'), 'utf8') });
  else if (resource === 'home' && ['backup', 'restore'].includes(action)) result = await router.call(`home.${action}`, { key: id, name: option('name'), ...(action === 'restore' ? { expect: option('expect', 'null') === 'null' ? null : option('expect') } : {}) });
  else if (resource === 'home' && action === 'add') result = router.home.add({ path: path.resolve(option('path')) });
  else if (resource === 'home' && action === 'remove') result = await router.home.remove({ key: id });
  else {
    const method = `${resource}.${action}`;
    // The signed executable exposes only CLI operations. Do not automatically expose new desktop routes
    // (including client installers) through its generic JSON-input commands.
    if (mode === 'signed' && ![
      'items.duplicates', 'items.consolidate', 'items.unconsolidate', 'items.distinct', 'items.purge',
      'trials.create', 'trials.finish', 'skills.draft', 'skills.install', 'skills.remove', 'skills.sync', 'skills.scan',
      'targets.enroll', 'targets.remove', 'deploy.plan', 'deploy.apply', 'deploy.rollback', 'deploy.drift', 'deploy.recover',
      'deploy.installations', 'mcp.scan', 'usage.prices', 'home.list', 'git.inventory', 'git.checkpoint', 'git.sync',
      'github.status', 'repository.localStatus', 'repository.useLocally', 'providers.detect', 'observations.list',
    ].includes(method)) throw new WorkbenchError('CAPABILITY_UNSUPPORTED', `Unsupported operation: ${method}`);
    result = await router.call(method, input);
  }
  process.stdout.write(JSON.stringify({ schemaVersion: 1, ok: true, data: result }, null, 2) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ schemaVersion: 1, ok: false, error: { code: error instanceof WorkbenchError ? error.code : 'INVALID_INPUT', message: error instanceof Error ? error.message : String(error) } }) + '\n');
  process.exitCode = 1;
} finally { wb?.close(); }
}
// tsx runs this source as ESM. The bundled CommonJS file is either a Node command or imported by the signed entry.
if (typeof module === 'undefined' || require.main === module) void runCli(process.argv.slice(2), 'node');
