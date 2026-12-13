// The recovery key file on disk (apps/desktop/recovery-dialogs.ts): saved only as a new, owner-only, verified file; a file that
// was already there is never written, emptied or removed, whatever fails; links, folders, pipes and devices are refused; reads are
// bounded. Failures are simulated through the file-system seam, with real files in a temporary folder.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chooseRecoveryFile, readRecoveryFile, RECOVERY_FILE_MAX_BYTES, saveRecoveryFile, writeNewRecoveryFile, type RecoveryFs } from '../apps/desktop/recovery-dialogs';
import { recoveryIoProblem } from '../packages/cloud/lifecycle';

const posix = process.platform !== 'win32';
const KEY = '-----BEGIN KILN CLOUD RECOVERY KEY-----\nc2VjcmV0LWJvZHktZm9yLWEtdGVzdA\nCheck: 0123456789abcdef\n-----END KILN CLOUD RECOVERY KEY-----\n';
const VALUABLE = 'my thesis, final version\n';
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-recovery-file-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const folder = () => fs.mkdtempSync(path.join(scratch, 'save-'));
const dialogs = (save?: string, open?: string) => ({
  showSaveDialog: (async () => ({ canceled: !save, filePath: save })) as never,
  showOpenDialog: (async () => ({ canceled: !open, filePaths: open ? [open] : [] })) as never,
  showMessageBox: (async () => ({ response: 0, checkboxChecked: false })) as never,
});
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
/** The real file system with some calls replaced. */
const faulty = (overrides: Partial<RecoveryFs>): RecoveryFs => ({
  openSync: fs.openSync, writeSync: fs.writeSync, fsyncSync: fs.fsyncSync, fstatSync: fs.fstatSync, readSync: fs.readSync, closeSync: fs.closeSync,
  ftruncateSync: fs.ftruncateSync, lstatSync: fs.lstatSync, unlinkSync: fs.unlinkSync, fchmodSync: fs.fchmodSync, ...overrides,
} as RecoveryFs);

test('a recovery key is saved as a new owner-only file holding exactly its text; cancelling writes nothing', async () => {
  const dir = folder(), file = path.join(dir, 'Kiln Cloud recovery key ABCD.txt');
  assert.deepEqual(await saveRecoveryFile(dialogs(), {} as never, { suggestedName: 'x.txt', text: KEY }), { saved: false });
  assert.deepEqual(fs.readdirSync(dir), [], 'cancelled: nothing written');
  const mask = posix ? process.umask(0) : 0;
  try { assert.deepEqual(await saveRecoveryFile(dialogs(file), {} as never, { suggestedName: 'x.txt', text: KEY }), { saved: true }); }
  finally { if (posix) process.umask(mask); }
  assert.equal(fs.readFileSync(file, 'utf8'), KEY);
  if (posix) assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'owner-only even with a permissive umask');
  assert.deepEqual(fs.readdirSync(dir), [path.basename(file)], 'no temporary or leftover files');
});

test('a file already at the chosen name is never written, emptied or removed, even when it holds the same text', async () => {
  const dir = folder(), valuable = path.join(dir, 'notes.txt'), identical = path.join(dir, 'key.txt');
  fs.writeFileSync(valuable, VALUABLE, { mode: 0o644 }); fs.writeFileSync(identical, KEY, { mode: 0o644 });
  const before = (file: string) => ({ text: fs.readFileSync(file, 'utf8'), mode: fs.statSync(file).mode, ino: fs.statSync(file).ino });
  const valuableBefore = before(valuable), identicalBefore = before(identical);
  await assert.rejects(saveRecoveryFile(dialogs(valuable), {} as never, { suggestedName: 'x.txt', text: KEY }), code('RECOVERY_FILE_EXISTS'));
  await assert.rejects(writeNewRecoveryFile(identical, KEY), code('RECOVERY_FILE_EXISTS'));
  assert.deepEqual(before(valuable), valuableBefore); assert.deepEqual(before(identical), identicalBefore);

  // The reviewer's case: the write fails. A file that was there is still never touched: creation is exclusive, so it stops first,
  // even when the look before opening missed the file (it appeared in between).
  let writes = 0, looks = 0;
  const failing = faulty({ writeSync: (() => { writes++; throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }) as never, lstatSync: ((p: string) => { if (p === valuable && looks++ === 0) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return fs.lstatSync(p); }) as never });
  await assert.rejects(writeNewRecoveryFile(valuable, KEY, { fs: failing }), code('RECOVERY_FILE_EXISTS'));
  assert.equal(writes, 0, 'nothing was written');
  assert.deepEqual(before(valuable), valuableBefore, 'the existing file is untouched');
});

test('a failed write, flush or read-back removes only the new file this save created', async () => {
  const dir = folder(), neighbour = path.join(dir, 'neighbour.txt');
  fs.writeFileSync(neighbour, VALUABLE);
  const cases: [string, Partial<RecoveryFs>][] = [
    ['no progress', { writeSync: (() => 0) as never }],
    ['write', { writeSync: (() => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }) as never }],
    ['flush', { fsyncSync: (() => { throw Object.assign(new Error('I/O error'), { code: 'EIO' }); }) as never }],
    ['read-back', { readSync: ((fd: number, buffer: Buffer, offset: number, length: number, position: number) => { const n = fs.readSync(fd, buffer, offset, length, position); if (n > 0) buffer[offset] ^= 1; return n; }) as never }],
  ];
  for (const [name, overrides] of cases) {
    const file = path.join(dir, `${name}.txt`);
    await assert.rejects(writeNewRecoveryFile(file, KEY, { fs: faulty(overrides) }), code('RECOVERY_SAVE_FAILED'), name);
    assert.equal(fs.existsSync(file), false, `${name}: the partial new file is gone`);
  }
  assert.equal(fs.readFileSync(neighbour, 'utf8'), VALUABLE);
  assert.deepEqual(fs.readdirSync(dir), ['neighbour.txt']);
  // Short writes are carried on, not mistaken for a finished file.
  const short = path.join(dir, 'short.txt');
  await writeNewRecoveryFile(short, KEY, { fs: faulty({ writeSync: ((fd: number, buffer: Buffer, offset: number, length: number, position: number) => fs.writeSync(fd, buffer, offset, Math.min(length, 5), position)) as never }) });
  assert.equal(fs.readFileSync(short, 'utf8'), KEY);
  // The lifecycle tells the person what to do without naming the place.
  for (const c of ['RECOVERY_FILE_EXISTS', 'RECOVERY_UNSAFE_PLACE', 'RECOVERY_SAVE_FAILED', 'ENOSPC']) {
    const said = recoveryIoProblem(Object.assign(new Error(`/home/someone/${c}`), { code: c }), 'save');
    assert.doesNotMatch(said.message, /home|someone|\//, 'no path in the message');
  }
  assert.equal(recoveryIoProblem({ code: 'RECOVERY_FILE_EXISTS' }, 'save').code, 'RECOVERY_FILE_EXISTS');
  assert.match(recoveryIoProblem({ code: 'RECOVERY_FILE_EXISTS' }, 'save').message, /new file name/);
  assert.equal(recoveryIoProblem(new Error('anything'), 'save').code, 'RECOVERY_SAVE_FAILED');
});

test('a filesystem ignoring owner-only permissions gets no key bytes, and an extra link invalidates the save', { skip: !posix }, async () => {
  const dir = folder(), file = path.join(dir, 'key.txt'), alias = path.join(dir, 'alias.txt');
  let writes = 0;
  await assert.rejects(writeNewRecoveryFile(file, KEY, { fs: faulty({
    fchmodSync: fd => fs.fchmodSync(fd, 0o644),
    writeSync: (() => { writes++; throw new Error(); }) as never,
  }) }), code('RECOVERY_UNSAFE_PLACE'));
  assert.equal(writes, 0);
  let linked = false;
  await assert.rejects(writeNewRecoveryFile(file, KEY, { fs: faulty({
    fsyncSync(fd) { fs.fsyncSync(fd); if (!linked) { linked = true; fs.linkSync(file, alias); } },
  }) }), code('RECOVERY_SAVE_FAILED'));
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(alias, 'utf8'), '');
});

test('read failures disclose no path or contents and relative paths are refused', async () => {
  const file = path.join(folder(), 'key.txt');
  fs.writeFileSync(file, KEY);
  const io = faulty({ readSync: (() => { throw new Error(file + KEY); }) as never });
  assert.throws(() => readRecoveryFile(file, { fs: io }), { message: 'RECOVERY_SAVE_FAILED' });
  for (const target of ['relative.txt', ...(posix ? [] : [file + ':stream', path.join(path.dirname(file), 'NUL.txt'), '\\\\server\\share\\key.txt'])]) {
    assert.throws(() => readRecoveryFile(target), code('RECOVERY_UNSAFE_PLACE'));
    await assert.rejects(writeNewRecoveryFile(target, KEY), code('RECOVERY_UNSAFE_PLACE'));
  }
});

test('a file swapped in after writing is neither trusted nor removed, and the key is erased from the file that was written', { skip: !posix && 'on Windows the file is held open with no sharing, so it can’t be moved away meanwhile' }, async () => {
  const dir = folder(), file = path.join(dir, 'key.txt'), moved = path.join(dir, 'moved-away.txt');
  let swapped = false;
  const swapping = faulty({ fsyncSync: ((fd: number) => {
    fs.fsyncSync(fd);
    if (swapped) return;
    swapped = true;
    // Someone with access to the folder moves the new file away and puts their own in its place before the read-back by name.
    fs.renameSync(file, moved); fs.writeFileSync(file, KEY);
  }) as never });
  await assert.rejects(writeNewRecoveryFile(file, KEY, { fs: swapping }), code('RECOVERY_SAVE_FAILED'));
  assert.equal(fs.readFileSync(file, 'utf8'), KEY, 'the swapped-in file is not removed');
  assert.equal(fs.readFileSync(moved, 'utf8'), '', 'the file this save wrote no longer holds the key');
});

test('links, folders and special files at the chosen name are refused without following them', { skip: !posix && 'symbolic links need privileges on Windows' }, async () => {
  const dir = folder(), valuable = path.join(dir, 'valuable.txt'), link = path.join(dir, 'link.txt'), dangling = path.join(dir, 'dangling.txt'), sub = path.join(dir, 'sub');
  fs.writeFileSync(valuable, VALUABLE); fs.symlinkSync(valuable, link); fs.symlinkSync(path.join(dir, 'nowhere.txt'), dangling); fs.mkdirSync(sub);
  for (const target of [link, dangling, sub]) await assert.rejects(writeNewRecoveryFile(target, KEY), code('RECOVERY_UNSAFE_PLACE'), target);
  assert.equal(fs.readFileSync(valuable, 'utf8'), VALUABLE, 'the link’s target is untouched');
  assert.equal(fs.existsSync(path.join(dir, 'nowhere.txt')), false, 'nothing was created through the dangling link');
  assert.ok(fs.lstatSync(link).isSymbolicLink() && fs.lstatSync(dangling).isSymbolicLink(), 'the links themselves are left as they were');
  // A link that appears between the look and the exclusive open is refused by the open itself.
  const racing = path.join(dir, 'racing.txt');
  let looked = false;
  const raced = faulty({ lstatSync: ((p: string) => { if (p === racing && !looked) { looked = true; fs.symlinkSync(valuable, racing); throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } return fs.lstatSync(p); }) as never });
  await assert.rejects(writeNewRecoveryFile(racing, KEY, { fs: raced }), code('RECOVERY_UNSAFE_PLACE'));
  assert.equal(fs.readFileSync(valuable, 'utf8'), VALUABLE);
});

test('on Windows the file is made owner-only before the key is written, and a failure there leaves nothing behind', async () => {
  const dir = folder(), file = path.join(dir, 'key.txt'), order: string[] = [];
  // The Windows path on any system: the exclusive-sharing flag is Windows-only, so it is taken off before the real open here.
  const windowsLike = (failRestrict: boolean) => ({
    platform: 'win32' as const,
    fs: faulty({ openSync: ((p: string, flags: number, mode?: number) => fs.openSync(p, flags & ~0x10000000, mode)) as never, writeSync: ((...args: Parameters<typeof fs.writeSync>) => { order.push('write'); return (fs.writeSync as (...a: unknown[]) => number)(...args); }) as never }),
    restrictToOwner: async (target: string) => { order.push('restrict'); assert.equal(fs.statSync(target).size, 0, 'still empty when restricted'); if (failRestrict) throw new Error('access list refused'); },
  });
  await writeNewRecoveryFile(file, KEY, windowsLike(false));
  assert.deepEqual(order.slice(0, 2), ['restrict', 'write']);
  assert.equal(fs.readFileSync(file, 'utf8'), KEY);
  const second = path.join(dir, 'second.txt');
  await assert.rejects(writeNewRecoveryFile(second, KEY, windowsLike(true)), code('RECOVERY_SAVE_FAILED'));
  assert.equal(fs.existsSync(second), false);
});

test('reading a recovery file: ordinary files only, through one handle, never more than the limit', { skip: !posix && 'links, pipes and devices are POSIX here' }, async () => {
  const dir = folder(), file = path.join(dir, 'key.txt'), link = path.join(dir, 'link.txt'), big = path.join(dir, 'big.txt'), pipe = path.join(dir, 'pipe');
  fs.writeFileSync(file, KEY); fs.symlinkSync(file, link); fs.writeFileSync(big, Buffer.alloc(RECOVERY_FILE_MAX_BYTES + 1, 65));
  execFileSync('mkfifo', [pipe]);
  assert.equal(await chooseRecoveryFile(dialogs(), {} as never), null, 'cancelled');
  assert.equal(await chooseRecoveryFile(dialogs(undefined, file), {} as never), KEY);
  assert.throws(() => readRecoveryFile(link), code('RECOVERY_UNSAFE_PLACE'), 'a link');
  assert.throws(() => readRecoveryFile(dir), code('RECOVERY_UNSAFE_PLACE'), 'a folder');
  assert.throws(() => readRecoveryFile(pipe), code('RECOVERY_UNSAFE_PLACE'), 'a pipe, without waiting for a writer');
  assert.throws(() => readRecoveryFile('/dev/zero'), code('RECOVERY_UNSAFE_PLACE'), 'a device');
  assert.equal(readRecoveryFile(big), '', 'too large to be a recovery file');
  // A file that grows after it was looked at is still read no further than the limit.
  const growing = faulty({ readSync: ((fd: number, buffer: Buffer, offset: number, length: number) => { buffer.fill(65, offset, offset + length); return length; }) as never });
  assert.equal(readRecoveryFile(file, { fs: growing }), '');
  // A name swapped for another file between the look and the open is refused.
  const other = path.join(dir, 'other.txt'); fs.writeFileSync(other, KEY);
  const swapped = faulty({ lstatSync: ((p: string) => fs.lstatSync(p === file ? other : p)) as never });
  assert.throws(() => readRecoveryFile(file, { fs: swapped }), code('RECOVERY_UNSAFE_PLACE'));
  assert.match(recoveryIoProblem({ code: 'RECOVERY_UNSAFE_PLACE' }, 'read').message, /ordinary file/);
});
