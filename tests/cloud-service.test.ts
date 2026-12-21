/**
 * The desktop's Kiln Cloud service (packages/cloud/service.ts) end to end against the real Convex functions on convex-test
 * (tests/cloud-transport.ts): adding machines, mutual trust, protected storage, sharing and the read-only comparison, revocation
 * of a connected machine, another account's isolation, reconnects, signing out, a clock far off, a browser that won't open, an
 * "enrolled" answer lost on the way or not stored at once, and that nothing touches the network by default.
 * Trust under a misbehaving server and the sharing lifecycle's races are in cloud-trust.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { approve, backend, everything, redeem, revoke } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { add, admit, connected, deskLocal, extraCopy, keyIdOf, laptopLocal, machine, selfId, settingsFile, share, status, testBox, until, vaultFile } from './cloud-machines';
import { electronSecretBox } from '../packages/cloud/vault';
import { readEnrollmentRequest } from '../packages/protocol/cloud';
import { DesktopEnrollment } from '../apps/desktop/cloud-enrollment';

test('desktop Cancel invalidates a pending start before a late reply can open a browser or replace a retry', async t => {
  const cloud = new TestCloud(backend()), desk = machine(cloud, deskLocal());
  const enrollment = new DesktopEnrollment(desk.service);
  t.after(() => desk.service.close());
  const name = 'Linux machine';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  cloud.gate = async method => { if (method === 'enrollment:start') await gate; };
  const first = enrollment.start({ name });
  assert.equal(status(desk), 'signedOut');
  assert.equal(enrollment.busy, true);
  await assert.rejects(enrollment.start({ name }), { code: 'CLOUD_STATE' });
  assert.equal(cloud.calls.length, 1);
  // As with a real HTTP request, closing a transport cannot take back the server's eventual answer.
  desk.transport()!.close = async () => {};
  assert.equal(enrollment.cancel().status, 'signedOut');
  assert.equal(enrollment.busy, false);
  cloud.gate = null;
  const retry = await enrollment.start({ name });
  assert.equal(retry.status, 'enrolling');
  release();
  await assert.rejects(first, { code: 'CLOUD_STATE' });
  assert.equal(desk.urls.length, 1);
  assert.deepEqual(desk.service.state(), retry);
  await assert.rejects(enrollment.start({ name }), { code: 'CLOUD_STATE' });
  assert.equal(enrollment.cancel().status, 'signedOut');
  assert.equal(desk.transport()!.closed, true);
  assert.equal(fs.existsSync(vaultFile(desk.folder)), false);
});

test('failed starts keep transport details private and leave enrollment ready to retry', async t => {
  const cloud = new TestCloud(backend()), desk = machine(cloud, deskLocal());
  const enrollment = new DesktopEnrollment(desk.service);
  t.after(() => desk.service.close());
  cloud.gate = async () => { throw new Error('internal response'); };
  await assert.rejects(enrollment.start({ name: 'Desk' }), { code: 'CLOUD_UNREACHABLE', message: /^(?!.*internal response).*try again/ });
  assert.equal(enrollment.busy, false);
  assert.deepEqual(desk.urls, []);
  cloud.gate = null;
  assert.equal((await enrollment.start({ name: 'Desk' })).status, 'enrolling');
  assert.equal(desk.urls.length, 1);
});

test('an unconfigured build and a signed-out machine make no Cloud calls at all', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const unconfigured = machine(cloud, deskLocal(), { config: null });
  unconfigured.service.start();
  assert.deepEqual(unconfigured.service.state(), { status: 'unconfigured' });
  await assert.rejects(unconfigured.service.enroll({ name: 'Desk' }), /isn’t set up/);
  const signedOut = machine(cloud, deskLocal());
  signedOut.service.start();
  assert.equal(status(signedOut), 'signedOut');
  await signedOut.service.refresh().catch(() => {});
  assert.equal(cloud.transports.length, 0, 'no transport was ever created');
  assert.equal(cloud.calls.length, 0);
  assert.equal(signedOut.box.reads, 0, 'nothing was even read from protected storage');
});

test('Kiln refuses to add a machine without protected storage, before any network call', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const box = testBox(); box.unavailable = () => 'No keyring was found.';
  const m = machine(cloud, deskLocal(), { box });
  m.service.start();
  await assert.rejects(m.service.enroll({ name: 'Desk' }), /No keyring/);
  assert.equal(status(m), 'unavailable');
  assert.equal(cloud.calls.length, 0);
  // Electron's safeStorage on Linux: the basic_text fallback (a hard-coded key) and an unknown store are refused.
  const fake = (backendName: string, available = true) => electronSecretBox({ isEncryptionAvailable: () => available, encryptString: s => Buffer.from(s), decryptString: b => b.toString(), getSelectedStorageBackend: () => backendName }, 'linux');
  assert.match(fake('basic_text').unavailable() ?? '', /keyring/);
  assert.match(fake('unknown').unavailable() ?? '', /keyring/);
  assert.equal(fake('gnome_libsecret').unavailable(), null);
  assert.equal(fake('kwallet6').unavailable(), null);
  assert.match(fake('gnome_libsecret', false).unavailable() ?? '', /keyring/, 'a Secret Service that doesn’t answer');
  assert.match(electronSecretBox({ isEncryptionAvailable: () => false, encryptString: s => Buffer.from(s), decryptString: b => b.toString() }, 'darwin').unavailable() ?? '', /protected storage/);
  assert.equal(electronSecretBox({ isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s), decryptString: b => b.toString() }, 'win32').unavailable(), null);
});

test('two machines enroll without GitHub, trust each other by fingerprint both ways and compare what they share, while the server sees no names', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = machine(cloud, deskLocal()), laptop = machine(cloud, laptopLocal());
  desk.service.start(); laptop.service.start();

  await add(cloud, t, desk, 'Desk', 'ada');
  assert.equal(desk.urls[0].startsWith(`${CONFIG_URL}/enroll?request=`), true, 'only the fixed account page is opened');
  await until(cloud, () => status(desk) === 'connected', 'the founder to connect');
  // Keys are stored only through protected storage; the files hold no key material in the clear.
  const stored = fs.readFileSync(vaultFile(desk.folder));
  const record = JSON.parse(desk.box.decrypt(stored));
  for (const secret of [record.secrets.signing.d, record.secrets.encryption.d]) {
    assert.equal(stored.includes(Buffer.from(secret)), false);
    assert.equal(fs.readFileSync(settingsFile(desk.folder), 'utf8').includes(secret), false);
  }

  await add(cloud, t, laptop, 'Laptop', 'ada');
  assert.equal(status(laptop), 'pending', 'a second machine waits for trust');
  const laptopKey = keyIdOf(laptop);
  await until(cloud, () => connected(desk).ready && connected(desk).machines.some(m => m.status === 'pending'), 'the desk to see the waiting laptop');
  const waiting = connected(desk).machines.find(m => m.status === 'pending')!;
  assert.equal(waiting.keyId, laptopKey, 'both screens show the same fingerprint, derived from the keys');

  // Declining the fingerprint check sends nothing.
  desk.answer = false;
  await desk.service.trust({ deviceId: waiting.id });
  assert.equal(desk.transport()!.calls.filter(c => c.name === 'devices:admit').length, 0);
  desk.answer = true;
  // The laptop doesn't use a key from the desk until the person also confirms the desk's fingerprint on the laptop.
  laptop.answer = false;
  await desk.service.trust({ deviceId: waiting.id });
  await until(cloud, () => status(laptop) === 'confirm', 'the laptop to ask about the desk');
  const asked = laptop.service.state() as { admitter: { id: string; keyId: string } };
  assert.equal(asked.admitter.keyId, keyIdOf(desk));
  await laptop.service.verify({ deviceId: asked.admitter.id });
  assert.equal(laptop.checks.at(-1)!.kind, 'admitter');
  assert.notEqual(status(laptop) === 'connected' && connected(laptop).ready, true, 'declined: the laptop doesn’t use the key');
  assert.equal(laptop.transport()!.calls.some(c => c.name === 'devices:setProfile' || c.name.startsWith('inventories:')), false, 'and nothing encrypted was sent');
  // After a restart it asks again, and this time the person confirms.
  const restarted = laptop.restart(); restarted.service.start();
  await until(cloud, () => status(restarted) === 'confirm', 'the restarted laptop to ask again');
  await restarted.service.verify({ deviceId: (restarted.service.state() as { admitter: { id: string } }).admitter.id });
  await until(cloud, () => status(restarted) === 'connected' && connected(restarted).ready, 'the laptop to be trusted');
  assert.deepEqual(desk.checks.map(x => [x.kind, x.keyId]), [['admit', laptopKey], ['admit', laptopKey]]);
  assert.equal(restarted.checks.at(-1)!.kind, 'admitter');
  assert.equal(restarted.checks.at(-1)!.selfKeyId, laptopKey);
  const laptopM = restarted;
  await until(cloud, () => connected(desk).machines.find(m => !m.self)?.name === 'Laptop' && connected(laptopM).machines.find(m => !m.self)?.name === 'Desk', 'each to read the other’s encrypted name');
  const seenFromLaptop = connected(laptopM).machines.find(m => !m.self)!;
  assert.equal(seenFromLaptop.platform, 'linux');
  assert.equal(seenFromLaptop.permission, 'view');
  assert.equal(seenFromLaptop.status, 'trusted');
  assert.equal(seenFromLaptop.keyId, keyIdOf(desk), 'every machine shows each fingerprint the same way');
  assert.equal(connected(desk).machines.find(m => !m.self)!.keyId, laptopKey);

  // Nothing is shared until the person turns sharing on.
  assert.equal((await everything(t)).inventories.length, 0);
  const deskId = selfId(desk), laptopId = selfId(laptopM);
  assert.equal(connected(laptopM).comparison.rows.find(r => r.key === 'review')?.cells[deskId].state, 'notShared');
  const preview = await desk.service.preview();
  assert.deepEqual(preview.skills.map(s => s.name).sort(), ['deploy', 'private-notes', 'review']);
  assert.equal(preview.otherLibrary, false);
  const shared = await share(desk, { locations: ['agents', 'claude'], skills: ['review', 'deploy'], excluded: ['private-notes'] });
  assert.equal(shared.status === 'connected' && shared.sharing.status, 'shared', 'shared means Kiln Cloud has it');
  await share(laptopM, { locations: ['agents'], skills: ['review', 'deploy', 'translate'] });
  await until(cloud, () => connected(desk).comparison.rows.some(r => r.cells[laptopId]?.copies.length) && connected(laptopM).comparison.rows.some(r => r.cells[deskId]?.copies.length), 'both to read each other’s inventory');

  // Both machines show the same states: there is no local precedence.
  for (const m of [desk, laptopM]) {
    const view = connected(m).comparison, row = (key: string) => view.rows.find(r => r.key === key)!;
    assert.equal(row('review').cells[deskId].state, 'matching');
    assert.equal(row('review').cells[laptopId].state, 'matching');
    assert.equal(row('review').joinedBy, 'identity', 'clones of one library are joined by item');
    assert.equal(row('review').drift, false);
    assert.equal(row('deploy').cells[deskId].state, 'edited', 'changed outside Kiln on the desk');
    assert.equal(row('deploy').cells[laptopId].state, 'differs', 'the libraries approve different revisions: no reference, never "outdated" by one machine’s say');
    assert.equal(row('deploy').versions, 'differ');
    assert.equal(row('translate').cells[laptopId].state, 'matching', 'only one copy exists, so it is the reference');
    // The desk knows it has no translate; the laptop only knows the desk left something out, so it can't say "missing".
    assert.equal(row('translate').cells[deskId].state, m === desk ? 'missing' : 'unknown');
    assert.equal(row('translate').inLibrary, false, 'account-only: in neither library');
    assert.equal(view.rows.some(r => r.key === 'private-notes'), false, 'a left-out skill no other machine shares isn’t compared anywhere');
  }
  assert.deepEqual(connected(laptopM).machines.find(m => !m.self)!.sharing, { locations: ['agents', 'claude'], reportedAt: connected(laptopM).machines.find(m => !m.self)!.sharing!.reportedAt, complete: false }, 'the laptop learns that the desk left something out, not what');

  // The server holds ciphertext only: no machine names, skill names, titles or account email in the clear.
  const all = JSON.stringify(await everything(t));
  for (const plain of ['Desk', 'Laptop', 'review', 'deploy', 'translate', 'private-notes', 'Code review', 'ada@example.com']) assert.equal(all.includes(plain), false, `${plain} is not stored in the clear`);
  // Nothing was installed, approved or committed: the service has no way to ask the worker for anything but the inventory.
  assert.deepEqual([...new Set(cloud.calls.map(c => c.name))].filter(n => !/^(enrollment|sessions|devices|inventories|recovery):/.test(n)), []);

  await desk.service.close(); await laptopM.service.close();
});
const CONFIG_URL = 'https://account.kiln.test';

test('revoking a connected machine cuts it off at once, deletes its keys there, and the others renew the library key', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = machine(cloud, deskLocal()), laptop = machine(cloud, laptopLocal());
  desk.service.start(); laptop.service.start();
  await add(cloud, t, desk, 'Desk', 'ada');
  await until(cloud, () => status(desk) === 'connected', 'desk');
  await add(cloud, t, laptop, 'Laptop', 'ada');
  await admit(cloud, desk, laptop);
  await share(laptop, { locations: ['agents'], skills: [], later: true });
  const laptopId = selfId(laptop);
  await until(cloud, () => connected(desk).machines.find(m => m.id === laptopId)?.sharing?.locations.length === 1, 'desk to read the laptop inventory');
  const generationBefore = (await everything(t)).accounts[0] as { keyGeneration: number };
  assert.equal(generationBefore.keyGeneration, 1);

  // The person removes the laptop on the account site (fresh sign-in), while the laptop is connected.
  await revoke(t, 'ada', laptopId);
  await cloud.settle();
  await until(cloud, () => status(laptop) === 'signedOut', 'the laptop to notice');
  assert.match((laptop.service.state() as { notice?: string }).notice ?? '', /removed from your Kiln Cloud account/);
  assert.equal(fs.existsSync(vaultFile(laptop.folder)), false, 'its keys are deleted');
  assert.equal(fs.existsSync(settingsFile(laptop.folder)), false);
  assert.equal(laptop.transport()!.closed, true, 'its connection is closed');
  // The desk renews the key for the machines that remain, and the laptop disappears from its fleet with its inventory.
  await until(cloud, () => connected(desk).machines.length === 1, 'the desk to drop the laptop');
  const account = async () => (await everything(t)).accounts[0] as { keyGeneration: number; rotationNeeded: boolean };
  await until(cloud, async () => { const a = await account(); return !a.rotationNeeded && a.keyGeneration === generationBefore.keyGeneration + 1; }, 'the desk to renew the key', 4000, () => JSON.stringify({ error: (desk.service.state() as { error?: string }).error, calls: desk.transport()!.calls.slice(-8) }));
  assert.equal((await everything(t)).inventories.length, 0);
  await until(cloud, () => connected(desk).ready, 'the desk to use the new key');
  assert.equal(connected(desk).error, undefined);
  // The desk remembers the laptop as removed: it never accepts its keys again, even after a restart.
  const record = JSON.parse(desk.box.decrypt(fs.readFileSync(vaultFile(desk.folder))));
  assert.equal(record.removed.length, 1);
  assert.equal(record.keyGeneration, 2);
  assert.equal(record.pins.some((p: { deviceId: string }) => p.deviceId === laptopId), false);
  // A stale laptop process cannot get a new session with its old key.
  const callsBefore = laptop.transport()!.calls.length;
  await laptop.service.refresh().catch(() => {});
  assert.equal(laptop.transport()!.calls.length, callsBefore);
  await desk.service.close();
});

test('another account sees nothing of this one, and signing out then in again switches cleanly', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = machine(cloud, deskLocal()), stranger = machine(cloud, laptopLocal());
  desk.service.start(); stranger.service.start();
  await add(cloud, t, desk, 'Desk', 'ada');
  await until(cloud, () => status(desk) === 'connected' && connected(desk).ready, 'desk');
  await share(desk, { locations: ['agents'], skills: ['review'] });
  await add(cloud, t, stranger, 'Other', 'grace');
  await until(cloud, () => status(stranger) === 'connected', 'the other account’s founder');
  const theirs = connected(stranger);
  assert.equal(theirs.machines.length, 1, 'only its own machine');
  assert.equal(theirs.comparison.rows.every(r => Object.keys(r.cells).length === 1), true);
  assert.notEqual(theirs.account, connected(desk).account);

  // Sign out: the device removes itself on the server, and its keys and choices are forgotten here.
  await desk.service.signOut();
  assert.equal(status(desk), 'signedOut');
  assert.equal(fs.existsSync(vaultFile(desk.folder)), false);
  assert.equal(fs.existsSync(settingsFile(desk.folder)), false);
  const devices = (await everything(t)).devices as { status: string }[];
  assert.equal(devices.filter(d => d.status === 'revoked').length, 1);
  assert.equal((await everything(t)).inventories.length, 0, 'what it shared is deleted');
  // Then in again with the other person's account: a new device in that account, nothing carried over.
  await add(cloud, t, desk, 'Desk', 'grace');
  assert.equal(status(desk), 'pending', 'grace already has a trusted machine, so this one waits');
  assert.equal((desk.service.state() as { account: string }).account, theirs.account);
  await desk.service.close(); await stranger.service.close();
});

test('a dropped connection shows as offline, and on reconnect the machine gets a new session and shares what changed', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = machine(cloud, deskLocal());
  desk.service.start();
  await add(cloud, t, desk, 'Desk', 'ada');
  await until(cloud, () => status(desk) === 'connected' && connected(desk).online && connected(desk).ready, 'desk online');
  await share(desk, { locations: ['agents'], skills: [], later: true });
  const latest = async () => ((await everything(t)).inventories as { generation: number; status: string }[]).find(i => i.status === 'complete')?.generation ?? 0;
  await until(cloud, async () => await latest() > 0, 'the first inventory');
  const first = await latest();

  await desk.transport()!.setOnline(false);
  assert.equal(connected(desk).online, false);
  desk.local = { ...desk.local, copies: [...desk.local.copies, extraCopy()] };
  desk.service.localChanged();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(await latest(), first, 'nothing was sent while offline');
  assert.equal(connected(desk).sharing.status, 'shared', 'what Kiln Cloud has is still the last shared inventory');

  const sessions = () => desk.transport()!.calls.filter(c => c.name === 'sessions:open').length, opened = sessions();
  await desk.transport()!.setOnline(true);
  await until(cloud, () => connected(desk).online, 'back online');
  assert.equal(sessions() > opened, true, 'a new session was fetched');
  // The reconnect resumes sharing through the same handler as the first authentication (it used to drop the publish).
  await until(cloud, async () => await latest() > first, 'the changed inventory to be shared');
  await desk.service.close();
});

test('stored keys survive a locked keyring, unreadable data and another deployment, and are only erased on purpose', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = machine(cloud, deskLocal());
  desk.service.start();
  await add(cloud, t, desk, 'Desk', 'ada');
  await until(cloud, () => status(desk) === 'connected' && connected(desk).ready, 'desk');
  await share(desk, { locations: ['agents'], skills: ['review'] });
  const deskKey = keyIdOf(desk), file = vaultFile(desk.folder), bytes = fs.readFileSync(file);
  await desk.service.close();

  // A locked keyring at startup: the keys stay, nothing is sent, and "try again" picks them up once it is unlocked.
  desk.box.locked = true;
  let again = desk.restart(); again.service.start();
  assert.deepEqual({ ...again.service.state(), reason: '' }, { status: 'unavailable', reason: '', stored: true });
  assert.deepEqual(fs.readFileSync(file), bytes);
  await assert.rejects(again.service.enroll({ name: 'Desk' }), /locked/, 'a new enrollment never replaces stored keys');
  desk.box.locked = false;
  again.service.retry();
  await until(cloud, () => status(again) === 'connected' && connected(again).ready, 'the desk to come back with its keys');
  assert.equal(keyIdOf(again), deskKey);
  assert.equal(connected(again).sharing.enabled, true, 'its sharing choice is kept');
  await again.service.close();

  // Keys this keyring can't decrypt (another user account, a reset keyring): recovery, no network, nothing deleted.
  const callsBefore = cloud.calls.length;
  const other = machine(cloud, deskLocal(), { folder: desk.folder, box: testBox() });
  other.service.start();
  assert.equal(status(other), 'recovery');
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(cloud.calls.length, callsBefore, 'no network while the keys can’t be read');

  // Another deployment is another file: this one is untouched by it.
  const staging = { convexUrl: 'https://kiln-staging.convex.cloud', accountUrl: 'https://account.kiln.test' };
  const elsewhere = machine(null, deskLocal(), { folder: desk.folder, box: desk.box, config: staging });
  elsewhere.service.start();
  assert.equal(status(elsewhere), 'signedOut');
  assert.deepEqual(fs.readFileSync(file), bytes);

  // Damaged settings never cost the keys: defaults, sharing off.
  fs.writeFileSync(settingsFile(desk.folder), '{ not json');
  again = machine(cloud, deskLocal(), { folder: desk.folder, box: desk.box });
  again.service.start();
  await until(cloud, () => status(again) === 'connected', 'the desk with damaged settings');
  assert.equal(keyIdOf(again), deskKey);
  assert.equal(connected(again).sharing.enabled, false);
  await again.service.close();

  // Forgetting on purpose from recovery deletes this deployment's keys, and only them.
  await other.service.signOut();
  assert.equal(status(other), 'signedOut');
  assert.equal(fs.existsSync(file), false);
  assert.match((other.service.state() as { notice?: string }).notice ?? '', /account site/);
});

const errorOf = (m: { service: { state(): unknown } }) => (m.service.state() as { error?: string }).error ?? '';

test('a clock far off gets a lasting error and slow retries, never an unsigned request; stopping sharing and signing out still work', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = machine(cloud, deskLocal());
  desk.service.start();
  await add(cloud, t, desk, 'Desk', 'ada');
  await until(cloud, () => status(desk) === 'connected' && connected(desk).ready, 'desk');
  await share(desk, { locations: ['agents'], skills: ['review'] });
  await desk.service.close();
  const challengesBefore = (await everything(t)).challenges.length;

  const again = desk.restart(); again.clockOffset = 2 * 3_600_000; again.service.start();
  await until(cloud, () => status(again) === 'connecting' && /about 2 hours fast/.test(errorOf(again)), 'the clock error', 4000, () => JSON.stringify(again.service.state()).slice(0, 300));
  const asked = () => again.transport()!.calls.filter(c => c.name === 'sessions:challenge').length, first = asked();
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.ok(asked() - first <= 4, `retried slowly (${asked() - first} more in 400 ms with a 150 ms pace)`);
  assert.match(errorOf(again), /about 2 hours fast/, 'the error stays');
  assert.equal(again.transport()!.calls.some(c => c.name === 'sessions:open'), false);
  assert.equal((await everything(t)).challenges.length, challengesBefore, 'no challenge was handed out');

  // Stopping sharing needs no preview and works before any session opens.
  const stopped = await again.service.share({ enabled: false, locations: [] });
  assert.equal(stopped.status, 'connecting');
  const { sharing } = stopped as Extract<typeof stopped, { status: 'connecting' }>;
  assert.deepEqual({ enabled: sharing.enabled, pending: sharing.removalPending }, { enabled: false, pending: true });
  assert.equal((await everything(t)).inventories.length, 1, 'not deleted yet');
  // With the clock fixed, Check again connects at once, and the removal goes through.
  again.clockOffset = 0;
  await again.service.refresh();
  await until(cloud, () => status(again) === 'connected' && !connected(again).error && !connected(again).sharing.removalPending, 'connected after the clock was fixed', 4000, () => JSON.stringify(again.service.state()).slice(0, 300));
  assert.equal((await everything(t)).inventories.length, 0);
  await again.service.close();

  // Slow the other way; signing out while connecting deletes the keys here and says to remove the machine on the account site.
  const third = again.restart(); third.clockOffset = -20 * 60_000; third.service.start();
  await until(cloud, () => status(third) === 'connecting' && /about 20 minutes slow/.test(errorOf(third)), 'the slow clock');
  const out = await third.service.signOut();
  assert.equal(out.status, 'signedOut');
  assert.match((out as { notice?: string }).notice ?? '', /account site/);
  assert.equal(fs.existsSync(vaultFile(third.folder)), false);
});

test('a browser that won’t open doesn’t stop adding a machine: the page’s link is shown, and opening it again works', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = machine(cloud, deskLocal());
  desk.service.start();
  desk.browserFails = true;
  const started = await desk.service.enroll({ name: 'Desk' });
  assert.equal(started.status, 'enrolling');
  const enrolling = started as Extract<typeof started, { status: 'enrolling' }>;
  assert.ok(enrolling.code);
  assert.match(enrolling.error ?? '', /couldn’t open your browser/);
  assert.equal(enrolling.link?.startsWith(`${CONFIG_URL}/enroll?request=`), true);
  assert.equal((await desk.service.reopenEnrollment()).status, 'enrolling', 'failing again changes nothing');
  desk.browserFails = false;
  const reopened = await desk.service.reopenEnrollment() as typeof enrolling;
  assert.deepEqual({ error: reopened.error, link: reopened.link, opened: desk.urls }, { error: undefined, link: undefined, opened: [enrolling.link] });
  // The person approves on the page; Kiln was polling all along.
  const approval = await approve(t, 'ada', { request: new URL(enrolling.link!).searchParams.get('request')!, code: enrolling.code });
  assert.equal(approval.ok, true);
  await until(cloud, () => status(desk) === 'connected', 'the machine to finish adding itself');
  await desk.service.close();
});

/** What the server holds after one machine was added: its devices, `device.enrolled` records and the approved request. */
async function added(t: ReturnType<typeof backend>) {
  const all = await everything(t);
  return { devices: all.devices as { _id: string; signingKey: string }[], enrolled: (all.audit as { kind: string }[]).filter(a => a.kind === 'device.enrolled').length, requests: all.enrollments as { request: string; status: string }[] };
}
const storedRecord = (m: { box: { decrypt(data: Buffer): string }; folder: string }) => JSON.parse(m.box.decrypt(fs.readFileSync(vaultFile(m.folder))));

test('an “enrolled” answer lost after the server added the machine is read again, and the machine finishes as that same device', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = machine(cloud, deskLocal());
  desk.service.start();
  let answers = 0;
  // The first answer naming the new device never arrives, as if the connection dropped after the server committed it.
  cloud.lose = (name, result) => name === 'enrollment:redeem' && (result as { state: string }).state === 'enrolled' && answers++ === 0;
  await add(cloud, t, desk, 'Desk', 'ada');
  await until(cloud, () => status(desk) === 'connected' && connected(desk).ready, 'the founder to connect and establish the library');
  assert.equal(answers, 2, 'one answer lost, the next one stored');

  const server = await added(t), record = storedRecord(desk);
  assert.equal(server.devices.length, 1, 'one request made one device');
  assert.equal(server.enrolled, 1, 'and recorded it once');
  assert.equal(record.deviceId, server.devices[0]._id);
  assert.equal(record.secrets.signing.x, server.devices[0].signingKey);
  // Its first session closed the request: the answer can't be read again, even with the right key.
  const request = new URL(desk.urls.at(-1)!).searchParams.get('request')!;
  assert.deepEqual(server.requests.map(r => [r.request, r.status]), [[readEnrollmentRequest(request)!.id, 'redeemed']], 'the one request, stored once it was approved');
  assert.deepEqual(await redeem(t, { secrets: record.secrets }, { request }), { state: 'used' });
  await desk.service.close();
});

test('protected storage that fails while the machine stores its keys is retried with the same answer, and nothing is added twice', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = machine(cloud, deskLocal());
  desk.service.start();
  const started = await desk.service.enroll({ name: 'Desk' }) as { status: string; code: string };
  // The keyring locks after Kiln checked it, so the first answers can't be stored.
  desk.box.locked = true;
  const request = new URL(desk.urls.at(-1)!).searchParams.get('request')!;
  assert.equal((await approve(t, 'ada', { request, code: started.code })).ok, true);
  await until(cloud, () => /couldn’t store this machine’s keys/.test(errorOf(desk)), 'the storage error', 4000, () => JSON.stringify(desk.service.state()).slice(0, 300));
  const polls = () => desk.transport()!.calls.filter(c => c.name === 'enrollment:redeem').length, before = polls();
  await until(cloud, () => polls() >= before + 3, 'more attempts while the keyring stays locked');
  assert.equal(status(desk), 'enrolling', 'still adding, keys kept in memory');
  assert.equal(fs.existsSync(vaultFile(desk.folder)), false);
  assert.deepEqual({ devices: (await added(t)).devices.length, enrolled: (await added(t)).enrolled }, { devices: 1, enrolled: 1 }, 'every attempt read the device the first one made');

  desk.box.locked = false;
  await until(cloud, () => status(desk) === 'connected', 'the machine to finish once the keyring opens');
  const server = await added(t);
  assert.deepEqual({ devices: server.devices.length, enrolled: server.enrolled }, { devices: 1, enrolled: 1 });
  assert.equal(storedRecord(desk).deviceId, server.devices[0]._id);
  await desk.service.close();
});

test('settings that can’t be written after the keys are stored don’t leave the machine half added', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = machine(cloud, deskLocal());
  desk.service.start();
  // A directory where the settings file goes: writing it fails every time.
  fs.mkdirSync(settingsFile(desk.folder), { recursive: true });
  await add(cloud, t, desk, 'Desk', 'ada');
  await until(cloud, () => status(desk) === 'connected', 'the machine to connect with default settings');
  assert.equal(storedRecord(desk).deviceId, (await added(t)).devices[0]._id);
  assert.equal(fs.statSync(settingsFile(desk.folder)).isDirectory(), true);
  await desk.service.close();
});

test('the live connection asks the desktop only for fresh device sessions: Convex’s cache-only request is answered “none”', async () => {
  const { deviceSessions } = await import('../packages/cloud/transport');
  const asked: boolean[] = [];
  const fetcher = deviceSessions(async ({ forceRefreshToken }) => { asked.push(forceRefreshToken); return 'session'; });
  // Convex 1.51 asks first without forcing; answering that with a session would put it on its cached-token path, which times the
  // renewal from a clock skew counted from process start. "None" sends it to its fresh-token path, which asks once, forced.
  assert.equal(await fetcher({ forceRefreshToken: false }), null);
  assert.deepEqual(asked, [], 'the desktop is not asked, so no challenge is spent');
  assert.equal(await fetcher({ forceRefreshToken: true }), 'session');
  assert.deepEqual(asked, [true]);
});
