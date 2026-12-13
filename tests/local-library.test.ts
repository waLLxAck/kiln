import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { buildSync } from 'esbuild';
import { localLibraryProblem, prepareLocalLibrary, Workbench } from '../packages/domain/workbench';
import { Router } from '../packages/domain/router';
import { initialiseRepository } from '../packages/git/standard';
import { gitStatusSync } from '../packages/git/service';
import { approvalStatus } from '../apps/desktop/src/approval-status';
import type { Snapshot } from '../packages/protocol/schema';

/**
 * A library used without GitHub (Setup's "Start with a local library"): only a folder of Kiln's own may be one, whoever asks, and a
 * local library never commits, pushes, fetches or queues a publish. Everything stays in temporary folders; no remote is contacted.
 */
const skill = (name: string) => `---\nname: ${name}\ndescription: Review a change for correctness and clear evidence.\n---\nRead the diff.\n`;
const approveArgs = (item: { id: string; revision: string }) => ({ id: item.id, revision: item.revision, reviewer: 'Human', scope: 'Test', note: 'Reviewed', waivedChecks: 'Fixture' });
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();
const modeFile = (wb: Workbench) => path.join(wb.local, 'library-mode.json');

let scratch = '';
let cli = '';
before(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-local-library-'));
  cli = path.join(scratch, 'workbench.cjs');
  buildSync({ entryPoints: ['apps/cli/main.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: cli, target: 'node22', logLevel: 'error' });
});
after(() => { fs.rmSync(scratch, { recursive: true, force: true }); });
/** A fresh folder for one test, with Kiln's private data beside it. */
function place(name: string) {
  const root = fs.mkdtempSync(path.join(scratch, `${name}-`));
  return { root, local: path.join(root, 'private') };
}

test('a fresh folder can be used locally; approvals stay on this machine and nothing reaches Git or the network', async () => {
  const { root, local } = place('fresh');
  const wb = new Workbench(path.join(root, 'kiln library'), local);
  let open = true;
  try {
    const router = new Router(wb, { composer: null });
    assert.deepEqual(router.call('repository.localStatus'), { available: true, reason: '' });
    assert.throws(() => router.call('repository.useLocally', {}), 'the choice must be confirmed');
    assert.equal(fs.existsSync(modeFile(wb)), false);
    const state = router.call('repository.useLocally', { confirm: true }) as Snapshot['repository'];
    assert.deepEqual(state, { standard: false, dedicated: false, git: false, remote: false, ready: false, local: true });
    assert.equal(JSON.parse(fs.readFileSync(modeFile(wb), 'utf8')).root, path.resolve(wb.root), 'the choice names its library');
    assert.equal(fs.existsSync(path.join(wb.root, 'library-mode.json')), false, 'the choice is machine-private, not part of the library');

    // Approving, organising and syncing: no publish job, no organisation commit, no fetch, no machine report.
    const item = wb.create({ title: 'careful-review', kind: 'skill', content: skill('careful-review') });
    router.approve(approveArgs(item));
    router.call('collections.create', { name: 'Reviews' });
    router.call('items.move', { ids: [item.id], collection: 'Reviews' });
    assert.equal(router.flushOrganisation(), null);
    await router.publisher.idle();
    assert.deepEqual(router.publisher.list(), []);
    const fetched = await router.call('sync.fetch', {}) as { checkedAt: string | null; error: string };
    assert.equal(fetched.checkedAt, null, 'no fetch was attempted');
    const synced = await router.call('library.sync', {}) as { pull: { status: string } };
    assert.equal(synced.pull.status, 'unavailable');
    router.fleet.report(); await router.fleet.idle();
    assert.equal(router.fleet.publishState().state, 'unavailable');
    assert.equal(fs.existsSync(path.join(wb.root, '.git')), false, 'the library never became a Git repository');

    // The desktop shows the approval as approved here, never as published or waiting for GitHub.
    const snapshot = router.call('snapshot') as Snapshot;
    assert.equal(snapshot.repository.local, true);
    assert.equal(approvalStatus(item, snapshot), 'approved_locally');
    assert.equal(approvalStatus(item, { ...snapshot, repository: { ...snapshot.repository, local: undefined } }), 'reviewed_locally');

    // The choice survives a restart.
    wb.close(); open = false;
    const again = new Workbench(path.join(root, 'kiln library'), local);
    try { assert.equal(again.repositoryState().local, true); } finally { again.close(); }
  } finally { if (open) wb.close(); }
});

test('an unrelated Git repository, or a folder inside one, is never made a local library, from the CLI either', () => {
  const { root, local } = place('git');
  const project = path.join(root, 'project'); fs.mkdirSync(project);
  git(project, 'init', '-q', '--initial-branch=main');
  fs.writeFileSync(path.join(project, 'package.json'), '{}');
  for (const library of [project, path.join(project, 'skills', 'kiln')]) {
    const wb = new Workbench(library, local);
    try {
      const router = new Router(wb, { composer: null });
      const status = router.call('repository.localStatus') as { available: boolean; reason: string };
      assert.equal(status.available, false);
      assert.match(status.reason, /is in a Git repository/);
      assert.throws(() => router.call('repository.useLocally', { confirm: true }), (error: Error & { code?: string }) => error.code === 'LOCAL_LIBRARY_UNAVAILABLE');
      assert.equal(fs.existsSync(modeFile(wb)), false);
      assert.equal(wb.repositoryState().local, undefined);
    } finally { wb.close(); }
    const input = path.join(root, 'confirm.json'); fs.writeFileSync(input, JSON.stringify({ confirm: true }));
    const result = spawnSync(process.execPath, [cli, '--library', library, '--local', local, 'repository', 'useLocally', '--input', input], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    assert.notEqual(result.status, 0, result.stdout);
    assert.equal(JSON.parse(result.stderr).error.code, 'LOCAL_LIBRARY_UNAVAILABLE');
    const wb2 = new Workbench(library, local);
    try { assert.equal(fs.existsSync(modeFile(wb2)), false, 'the CLI wrote no choice'); } finally { wb2.close(); }
  }
  // Without Git on PATH, Git can't say the folder is in a repository; its .git still does.
  const input = path.join(root, 'confirm.json');
  const noGit = spawnSync(process.execPath, [cli, '--library', path.join(project, 'skills'), '--local', local, 'repository', 'useLocally', '--input', input], { encoding: 'utf8', windowsHide: true, timeout: 30_000, env: { ...process.env, PATH: '' } });
  assert.notEqual(noGit.status, 0, noGit.stdout);
  assert.match(JSON.parse(noGit.stderr).error.message, /is in a Git repository/);
  // A .git that Git can't read (empty here; another owner's, say) counts too.
  const unreadable = path.join(root, 'unreadable'); fs.mkdirSync(path.join(unreadable, '.git'), { recursive: true });
  assert.equal(gitStatusSync(unreadable).attached, false);
  assert.match(localLibraryProblem(path.join(unreadable, 'kiln'), { attached: false }, true), /is in a Git repository/);
  assert.throws(() => prepareLocalLibrary({ parent: unreadable, name: 'kiln-library' }), /is in a Git repository/);
  assert.equal(fs.existsSync(path.join(unreadable, 'kiln-library')), false);
});

test('a skills repository that adopted the layout, a folder of other files, or a connected repository is not a local library', () => {
  const { root, local } = place('others');
  // Adopted in place, not in Git (a copy of one): kiln.json says it is not Kiln's own.
  const adopted = path.join(root, 'adopted'); fs.mkdirSync(path.join(adopted, 'mine', 'review'), { recursive: true });
  fs.writeFileSync(path.join(adopted, 'kiln.json'), JSON.stringify({ format: 'kiln-library', schemaVersion: 1, infrastructureVersion: 1, repositoryId: '6f1c1b56-2f0b-4b84-9b61-5cbbd2ac3c58', library: 'workbench', dedicated: false }));
  fs.writeFileSync(path.join(adopted, 'mine', 'review', 'SKILL.md'), skill('review'));
  // Somebody's documents.
  const documents = path.join(root, 'documents'); fs.mkdirSync(documents); fs.writeFileSync(path.join(documents, 'notes.txt'), 'mine');
  const cases: [string, RegExp][] = [[adopted, /skills repository, not a Kiln library/], [documents, /holds other files \(notes\.txt\)/]];
  for (const [library, reason] of cases) {
    const wb = new Workbench(library, local);
    try {
      const status = wb.localStatus();
      assert.equal(status.available, false); assert.match(status.reason, reason);
      assert.throws(() => wb.useLocally(), (error: Error & { code?: string }) => error.code === 'LOCAL_LIBRARY_UNAVAILABLE');
    } finally { wb.close(); }
  }
  // A Kiln repository on GitHub (a bare stand-in) is already connected.
  const created = initialiseRepository({ parent: root, name: 'connected' }); assert.ok(created.committed, created.message);
  const origin = path.join(root, 'origin.git'); execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', origin], { windowsHide: true });
  git(created.root, 'remote', 'add', 'origin', origin);
  const wb = new Workbench(created.root, local);
  try {
    assert.equal(wb.repositoryState().ready, true);
    assert.deepEqual(wb.localStatus(), { available: false, reason: 'This library is already connected to GitHub.' });
  } finally { wb.close(); }
});

test('a local library that later becomes a Git repository goes back to setup instead of staying local', () => {
  const { root, local } = place('later');
  const library = path.join(root, 'library');
  const wb = new Workbench(library, local);
  try {
    wb.useLocally();
    assert.equal(wb.repositoryState().local, true);
    git(library, 'init', '-q', '--initial-branch=main');
    wb.invalidateGit();
    assert.equal(wb.repositoryState().local, undefined);
    fs.rmSync(path.join(library, '.git'), { recursive: true, force: true }); wb.invalidateGit();
    assert.equal(wb.repositoryState().local, true, 'the choice holds again once it is a folder of its own');
    fs.writeFileSync(path.join(library, 'package.json'), '{}');
    assert.equal(wb.repositoryState().local, undefined, 'other files arriving end it too');
  } finally { wb.close(); }
  // A choice recorded for another folder (a copied private folder) does not count.
  const other = new Workbench(path.join(root, 'other'), local);
  try {
    fs.writeFileSync(modeFile(other), JSON.stringify({ mode: 'local', root: library, chosenAt: new Date().toISOString() }));
    assert.equal(other.repositoryState().local, undefined);
  } finally { other.close(); }
});

test('a local library in a new folder is created only outside Git and never over other files', () => {
  const { root } = place('new');
  const parent = path.join(root, 'Kiln');
  const { root: created } = prepareLocalLibrary({ parent, name: 'kiln-library' });
  assert.equal(created, path.join(parent, 'kiln-library'));
  assert.deepEqual(fs.readdirSync(created), []);
  // A local library made there before can be opened again; a folder of other files can't.
  fs.mkdirSync(path.join(created, 'workbench'));
  assert.equal(prepareLocalLibrary({ parent, name: 'kiln-library' }).root, created);
  fs.mkdirSync(path.join(parent, 'photos')); fs.writeFileSync(path.join(parent, 'photos', 'cat.png'), '');
  assert.throws(() => prepareLocalLibrary({ parent, name: 'photos' }), /holds other files/);
  // Inside a Git repository nothing is created, however deep the new folder would be.
  const repository = path.join(root, 'repository'); fs.mkdirSync(repository); git(repository, 'init', '-q', '--initial-branch=main');
  assert.throws(() => prepareLocalLibrary({ parent: path.join(repository, 'a', 'b'), name: 'kiln-library' }), /is in a Git repository/);
  assert.equal(fs.existsSync(path.join(repository, 'a')), false);
  assert.throws(() => prepareLocalLibrary({ parent: 'relative/folder', name: 'kiln-library' }), /parent folder/);
  assert.throws(() => prepareLocalLibrary({ parent, name: '../escape' }));
  assert.equal(localLibraryProblem(path.join(root, 'missing'), { attached: false }, false), '', 'a folder still to be created is Kiln’s own');
});
