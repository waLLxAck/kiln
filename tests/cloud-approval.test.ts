/**
 * Who gets in while the account requires approval, and what each machine keeps about the others, when something gets in the way:
 * a machine that was asleep when the choice changed, a renewed key, a lost library, a paused service, an older Kiln, and a
 * machine that plays unfair. Real Convex functions on convex-test; cloud-linking.test.ts has the ordinary course.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { backend, call, clerkToken, person, revoke, type Backend } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { admit, approveJoin, connected, founder, joins, keyIdOf, linksFile, other, runOn031, selfId, settingsFile, share, status, until, waiting, type Machine } from './cloud-machines';
import { newerChoice, nextChoice } from '../packages/cloud/machine-access';
import { profileSchema } from '../packages/cloud/schemas';
import { confirmOpenJoining } from '../apps/desktop/machine-dialogs';

const links = (m: Machine) => JSON.parse(fs.readFileSync(linksFile(m.folder), 'utf8'));
const sent = (m: Machine, name: string) => m.transport()!.calls.filter(c => c.name === name).length;
const close = (...machines: Machine[]) => Promise.all(machines.map(m => m.service.close()));
const deviceId = (m: Machine) => (m.service as unknown as { record: { deviceId: string } }).record.deviceId;
async function pair(options?: Parameters<typeof founder>[2]) {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t, options), laptop = await joins(cloud, t, 'Laptop');
  await admit(cloud, desk, laptop);
  await until(cloud, () => other(laptop, selfId(desk))?.name === 'Desk' && other(desk, selfId(laptop))?.name === 'Laptop', 'the names to arrive');
  return { t, cloud, desk, laptop };
}
/** A machine joins and is removed again, so the library key is renewed. */
async function renewKey(t: Backend, cloud: TestCloud, desk: Machine, ip: string) {
  const old = await joins(cloud, t, 'Old', ip);
  await admit(cloud, desk, old);
  const id = selfId(old);
  await old.service.close();
  await revoke(t, 'ada', id);
  await until(cloud, () => connected(desk).ready && !other(desk, id), 'a renewed key');
}

test('a machine that wakes up learns that approval is on before it links anyone, also after the key was renewed', async () => {
  const { t, cloud, desk, laptop } = await pair();
  await laptop.transport()!.setOnline(false);
  // The advice for an unexpected machine: remove it, then require approval. It signs in again.
  const intruder = await joins(cloud, t, 'Intruder', '3');
  await admit(cloud, desk, intruder);
  const intruderId = selfId(intruder);
  await revoke(t, 'ada', intruderId);
  await until(cloud, () => connected(desk).ready && !other(desk, intruderId), 'the desk to renew the key');
  await desk.service.setApproval({ required: true });
  const again = await joins(cloud, t, 'Intruder again', '4');
  await until(cloud, () => waiting(desk).length === 1, 'it to wait');
  const before = sent(laptop, 'devices:admit');
  await laptop.transport()!.setOnline(true);
  await until(cloud, () => connected(laptop).approval, 'the laptop to follow the choice');
  await cloud.settle(10);
  assert.equal(sent(laptop, 'devices:admit'), before, 'the laptop linked nobody');
  assert.equal(status(again), 'pending');
  await close(desk, laptop, intruder, again);
});

test('a machine Kiln Cloud lists as linked without any approval isn’t accepted by one that only now learns approval is on', async () => {
  const { t, cloud, desk, laptop } = await pair();
  await laptop.transport()!.setOnline(false);
  await desk.service.setApproval({ required: true });
  const planted = await joins(cloud, t, 'Planted', '3');
  await until(cloud, () => waiting(desk).length === 1, 'it to wait');
  const id = deviceId(planted);
  await t.run(ctx => ctx.db.patch(id as never, { status: 'trusted', trustedAt: Date.now() } as never));
  await laptop.transport()!.setOnline(true);
  await until(cloud, () => connected(laptop).approval && Boolean(other(laptop, id)), 'the laptop to follow the choice');
  await cloud.settle(6);
  assert.deepEqual([other(laptop, id)?.status, other(desk, id)?.status], ['unverified', 'unverified']);
  await close(desk, laptop, planted);
});

test('a machine that joins while the key is being renewed learns that approval is on from what was said before, and links nobody', async () => {
  const t = backend(), cloud = new TestCloud(t), desk = await founder(cloud, t);
  await desk.service.setApproval({ required: true });
  const old = await joins(cloud, t, 'Old', '5');
  await approveJoin(cloud, desk, old);
  const stranger = await joins(cloud, t, 'Stranger', '3'), mini = await joins(cloud, t, 'Mini', '4');
  await until(cloud, () => waiting(desk).length === 2, 'both to wait');
  // The key is renewed, and what the desk says about new machines doesn't arrive under the new one for a while.
  const transport = desk.transport()!, mutation = transport.mutation.bind(transport);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  transport.mutation = async (name, args) => { if (name === 'devices:setProfile') await held; return mutation(name, args); };
  const oldId = selfId(old); await old.service.close(); await revoke(t, 'ada', oldId);
  await until(cloud, () => connected(desk).ready && !other(desk, oldId), 'the desk to renew the key');
  await approveJoin(cloud, desk, mini);
  await cloud.settle(10);
  assert.equal(status(stranger), 'pending');
  assert.deepEqual([connected(mini).approval, connected(mini).asking], [true, true]);
  release();
  await cloud.settle(10);
  assert.equal(sent(mini, 'devices:admit'), 0);
  assert.equal(status(stranger), 'pending');
  await close(desk, mini, stranger);
});

test('turning approval on stops a link that is being prepared', async () => {
  const t = backend(), cloud = new TestCloud(t), desk = await founder(cloud, t);
  const service = desk.service as unknown as { admit(...args: unknown[]): Promise<void> }, admitted = service.admit.bind(service);
  service.admit = (...args) => { const done = admitted(...args); void desk.service.setApproval({ required: true }); return done; };
  const laptop = await joins(cloud, t, 'Laptop');
  await until(cloud, () => connected(desk).approval && waiting(desk).length === 1, 'approval to be on');
  await cloud.settle(6);
  assert.equal(sent(desk, 'devices:admit'), 0);
  assert.equal(status(laptop), 'pending');
  await close(desk, laptop);
});

test('a library that starts over asks before it links anyone, since nobody can say what was chosen before', async () => {
  const t = backend(), cloud = new TestCloud(t), desk = await founder(cloud, t);
  await desk.service.setApproval({ required: true });
  const fresh = await joins(cloud, t, 'New laptop'), stranger = await joins(cloud, t, 'Stranger', '3');
  await until(cloud, () => waiting(desk).length === 2, 'both to wait');
  await revoke(t, 'ada', selfId(desk));
  const lock = () => { const s = fresh.service.state(); return s.status === 'pending' ? s.library : undefined; };
  await until(cloud, () => Boolean(lock()?.locked), 'the library to be locked');
  await call.action(person(t, 'ada'), 'recovery:authorize', { deviceId: deviceId(fresh), purpose: 'reset', sessionToken: clerkToken('ada') });
  await until(cloud, () => lock()?.allowed === 'reset', 'the permission');
  fresh.io.confirmFreshStart = async () => true;
  await fresh.service.startFresh();
  await until(cloud, () => status(fresh) === 'connected' && connected(fresh).ready && waiting(fresh).length === 1, 'the new library');
  await cloud.settle(10);
  assert.equal(connected(fresh).approval, true);
  assert.equal(status(stranger), 'pending');
  await close(desk, fresh, stranger);
});

test('“No access” withdraws the report that machine could read, even while new reports can’t be sent', async () => {
  let paused = false;
  const { cloud, desk, laptop } = await pair({ canReport: kind => kind !== 'inventory' || !paused });
  const [deskId, laptopId] = [selfId(desk), selfId(laptop)];
  await share(desk, { locations: ['agents'], skills: ['review'] });
  await until(cloud, () => other(laptop, deskId)?.sharing?.locations.length === 1, 'the laptop to read the report');
  paused = true;
  desk.service.setAccess({ deviceId: laptopId, access: 'none' });
  await until(cloud, () => !other(laptop, deskId)?.sharing && laptop.service.machineInventory(deskId) === null, 'the report to go', 4000, () => JSON.stringify(other(laptop, deskId)?.sharing));
  paused = false;
  desk.service.reportingResumed();
  await until(cloud, () => other(laptop, deskId)?.sharing?.hidden === true, 'a report the laptop can’t read', 4000, () => JSON.stringify(other(laptop, deskId)?.sharing));
  await close(desk, laptop);
});

for (const step of ['inventories:put', 'inventories:complete']) test(`“No access” stops a first report that is on its way to that machine (${step})`, async () => {
  const { cloud, desk, laptop } = await pair(), [deskId, laptopId] = [selfId(desk), selfId(laptop)];
  let arrived = () => {}, release = () => {};
  const there = new Promise<void>(resolve => { arrived = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  cloud.gate = async name => { if (name === step) { arrived(); await held; } };
  const shared = share(desk, { locations: ['agents'], skills: ['review'] });
  await there;
  // From here on, a report the laptop can read must not stay, also when nothing new can be sent.
  const read: unknown[] = [];
  desk.service.setAccess({ deviceId: laptopId, access: 'none' });
  cloud.gate = async () => { read.push(laptop.service.machineInventory(deskId)); };
  release();
  await shared;
  await until(cloud, () => other(laptop, deskId)?.sharing?.hidden === true, 'a report the laptop can’t read', 4000, () => JSON.stringify(other(laptop, deskId)?.sharing));
  if (step === 'inventories:put') assert.deepEqual(read.filter(Boolean), [], 'the first one never arrived');
  assert.ok(sent(desk, 'inventories:remove') > 0);
  await close(desk, laptop);
});

test('a choice that can’t be saved doesn’t count, so it can be made again', async () => {
  const { cloud, desk, laptop } = await pair(), laptopId = selfId(laptop), file = linksFile(desk.folder);
  const saved = fs.readFileSync(file);
  fs.rmSync(file); fs.mkdirSync(`${file}/full`, { recursive: true });
  await assert.rejects(desk.service.setApproval({ required: true }), { code: 'CLOUD_SETTINGS' });
  assert.throws(() => desk.service.setAccess({ deviceId: laptopId, access: 'change' }), { code: 'CLOUD_SETTINGS' });
  assert.deepEqual([connected(desk).approval, desk.service.accessOf(laptopId)], [false, 'view']);
  fs.rmSync(file, { recursive: true }); fs.writeFileSync(file, saved);
  await desk.service.setApproval({ required: true });
  assert.deepEqual(links(desk).newMachines, { approval: true, version: 1 });
  await until(cloud, () => connected(laptop).approval, 'the laptop to follow');
  await close(desk, laptop);
});

test('a choice is the same after a restart, also when only the settings beside it couldn’t be saved', async () => {
  const { cloud, desk, laptop } = await pair(), laptopId = selfId(laptop), file = settingsFile(desk.folder);
  const saved = fs.readFileSync(file);
  fs.rmSync(file); fs.mkdirSync(`${file}/full`, { recursive: true });
  const says = (m: Machine) => [connected(m).approval, m.service.accessOf(laptopId)], stored = () => [links(desk).newMachines.approval, links(desk).access[laptopId] ?? 'view'];
  await desk.service.setApproval({ required: true }).catch(() => {});
  assert.deepEqual(stored(), says(desk));
  try { desk.service.setAccess({ deviceId: laptopId, access: 'ask' }); } catch { /* Either way, both must say the same. */ }
  assert.deepEqual(stored(), says(desk));
  assert.deepEqual(says(desk), [true, 'ask'], 'what was saved counts');
  fs.rmSync(file, { recursive: true }); fs.writeFileSync(file, saved);
  const again = desk.restart(); again.service.start();
  await until(cloud, () => status(again) === 'connected' && connected(again).ready && Boolean(other(again, laptopId)), 'the desk to start again');
  assert.deepEqual(says(again), [true, 'ask']);
  await close(again, laptop);
});

test('“No access” is never saved without the report that must go, so a restart right then withdraws it', async () => {
  const { cloud, desk, laptop } = await pair(), [deskId, laptopId] = [selfId(desk), selfId(laptop)];
  await share(desk, { locations: ['agents'], skills: ['review'] });
  await until(cloud, () => other(laptop, deskId)?.sharing?.locations.length === 1, 'the laptop to read the report');
  // Kiln stops while it saves the choice: whatever is on disk whenever the choice is there must say that the report goes.
  const settings = JSON.parse(fs.readFileSync(settingsFile(desk.folder), 'utf8')) as { removalPending: boolean };
  assert.equal(settings.removalPending, false);
  const moments: { access?: string; removalPending: boolean }[] = [], write = fs.renameSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    write(from, to);
    moments.push({ access: links(desk).access[laptopId], removalPending: JSON.parse(fs.readFileSync(settingsFile(desk.folder), 'utf8')).removalPending });
  }) as typeof fs.renameSync;
  try { desk.service.setAccess({ deviceId: laptopId, access: 'none' }); } finally { fs.renameSync = write; }
  assert.ok(moments.some(m => m.access === 'none'));
  assert.deepEqual(moments.filter(m => m.access === 'none' && !m.removalPending), []);
  await close(desk, laptop);
});

test('turning approval on reaches the others even when telling them fails at first, and Kiln says so until then', async () => {
  const { cloud, desk, laptop } = await pair();
  const unsent = () => (connected(desk) as { approvalUnsent?: true }).approvalUnsent;
  assert.equal(unsent(), undefined);
  let failing = true;
  cloud.gate = async name => { if (failing && name === 'devices:setProfile') throw new Error('fetch failed: the connection was reset'); };
  await desk.service.setApproval({ required: true });
  assert.deepEqual([connected(desk).approval, unsent()], [true, true]);
  failing = false;
  // Nothing else happens on the account: no machine joins, leaves or reconnects.
  for (let i = 0; i < 200 && unsent(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(unsent(), undefined);
  await until(cloud, () => connected(laptop).approval, 'the laptop to follow');
  await close(desk, laptop);
});

test('running an older Kiln in between doesn’t raise what other machines may do, or turn approval off', async () => {
  const { cloud, desk, laptop } = await pair();
  const laptopId = selfId(laptop);
  desk.service.setAccess({ deviceId: laptopId, access: 'none' });
  await desk.service.setApproval({ required: true });
  await laptop.service.close(); await desk.service.close();
  // Kiln 0.31 reads the fields it knows and writes only those.
  runOn031(desk);
  const again = desk.restart(); again.service.start();
  await until(cloud, () => status(again) === 'connected' && Boolean(other(again, laptopId)), 'the desk to start again');
  assert.deepEqual([again.service.accessOf(laptopId), connected(again).approval], ['none', true]);

  // Damaged: the strict side, never what machines had before there was a list.
  await again.service.close();
  fs.writeFileSync(linksFile(desk.folder), '{');
  const damaged = again.restart(); damaged.service.start();
  await until(cloud, () => status(damaged) === 'connected' && Boolean(other(damaged, laptopId)), 'the desk to start once more');
  assert.deepEqual([damaged.service.accessOf(laptopId), connected(damaged).approval], ['view', true]);
  await close(damaged);
});

test('signing out leaves no list of other machines behind', async () => {
  const { desk, laptop } = await pair();
  assert.equal(fs.existsSync(linksFile(desk.folder)), true);
  await desk.service.signOut();
  assert.equal(fs.existsSync(linksFile(desk.folder)), false);
  await close(desk, laptop);
});

test('a machine can’t wear out the approval choice with a made-up version', async () => {
  const { cloud, desk, laptop } = await pair();
  await desk.service.setApproval({ required: true });
  await until(cloud, () => connected(laptop).approval, 'the laptop to follow');
  const modified = laptop.service as unknown as { links: { newMachines: unknown }; ensureProfile(): Promise<void> };
  const before = sent(laptop, 'devices:setProfile');
  modified.links.newMachines = { approval: false, version: 1_000_000_000 };
  await modified.ensureProfile();
  assert.equal(sent(laptop, 'devices:setProfile'), before + 1, 'the laptop says so');
  await cloud.settle(6);
  assert.deepEqual(links(desk).newMachines, { approval: true, version: 1 }, 'ignored');
  await desk.service.setApproval({ required: false });
  await desk.service.setApproval({ required: true });
  await cloud.settle(6);
  assert.deepEqual(links(desk).newMachines, { approval: true, version: 3 });
  assert.ok(sent(desk, 'devices:setProfile') < 8, `${sent(desk, 'devices:setProfile')} profile writes`);
  // A version that can't be counted up from stays valid, and the stricter side of a tie wins.
  const last = { approval: false, version: 1_000_000_000 };
  assert.deepEqual(newerChoice(last, nextChoice(last, true)), { approval: true, version: 1_000_000_000 });
  await close(desk, laptop);
});

test('a machine that joins without saying its name is still announced', async () => {
  const t = backend(), cloud = new TestCloud(t), desk = await founder(cloud, t);
  const gate = cloud.gate;
  cloud.gate = async name => { await gate?.(name); if (name === 'devices:setProfile') throw new Error('held back'); };
  const laptop = await joins(cloud, t, 'Laptop');
  await admit(cloud, desk, laptop);
  await until(cloud, () => desk.joined.length > 0, 'the notice');
  assert.deepEqual(desk.joined, ['Unnamed machine']);
  await close(desk, laptop);
});

test('failed links are retried at one pace, however often the list of machines changes', async () => {
  const t = backend(), cloud = new TestCloud(t), desk = await founder(cloud, t);
  const transport = desk.transport()!, mutation = transport.mutation.bind(transport);
  let tries = 0;
  transport.mutation = (name, args) => name === 'devices:admit' ? (tries++, Promise.reject(Object.assign(new Error('no'), { data: { code: 'INTERNAL', message: 'x' } }))) : mutation(name, args);
  const laptop = await joins(cloud, t, 'Laptop');
  await until(cloud, () => waiting(desk).length === 1, 'it to wait');
  const service = desk.service as unknown as { generation: number; fleet: unknown; onFleet(generation: number, fleet: unknown): void };
  for (let i = 0; i < 20; i++) { service.onFleet(service.generation, structuredClone(service.fleet)); await new Promise(resolve => setTimeout(resolve, 4)); }
  tries = 0;
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(tries > 2 && tries < 15, `${tries} tries in ten retry periods`);
  await close(desk, laptop);
});

test('two waiting machines that show the same code are both refused', async () => {
  const t = backend(), cloud = new TestCloud(t), desk = await founder(cloud, t);
  await desk.service.setApproval({ required: true });
  const laptop = await joins(cloud, t, 'Laptop'), twin = await joins(cloud, t, 'Twin', '3');
  await until(cloud, () => waiting(desk).length === 2, 'both to wait');
  const before = desk.checks.length, service = desk.service as unknown as { codeOf(device: unknown): string };
  service.codeOf = () => keyIdOf(laptop).slice(0, 9);
  await assert.rejects(desk.service.trust({ deviceId: deviceId(laptop) }), /same code/);
  assert.equal(desk.checks.length, before, 'nobody is asked to compare it');
  await close(desk, laptop, twin);
});

test('before approval is turned off, the person sees the code of every machine that then joins', async () => {
  const ask = async (waiting: string[], response: number) => {
    let shown = '';
    const answer = await confirmOpenJoining({ showMessageBox: (async (_window: unknown, options: Electron.MessageBoxOptions) => { shown = options.detail!; assert.equal(options.defaultId, 0); return { response, checkboxChecked: false }; }) as never }, {} as never, waiting);
    return { answer, shown };
  };
  assert.doesNotMatch((await ask([], 1)).shown, /waiting/);
  const one = await ask(['1a2b-3c4d'], 0);
  assert.equal(one.answer, false);
  assert.match(one.shown, /shows 1a2b-3c4d is waiting/);
  const two = await ask(['1a2b-3c4d', '5e6f-7a8b'], 1);
  assert.equal(two.answer, true);
  assert.match(two.shown, /2 machines are waiting[^]*1a2b-3c4d\n5e6f-7a8b/);
});

test('a machine that stays off never stops the others from linking, also after its key was renewed', async () => {
  const { t, cloud, desk, laptop } = await pair();
  await laptop.service.close();
  await renewKey(t, cloud, desk, '5');
  // This one joined after the renewal. It can read what the one that is off says only with a key from the key history.
  const mini = await joins(cloud, t, 'Mini', '3');
  await admit(cloud, desk, mini);
  await until(cloud, () => connected(mini).machines.every(m => m.name !== 'Unnamed machine') && connected(mini).machines.length === 3, 'every name');
  assert.equal(connected(mini).asking, undefined);
  await desk.service.close();
  const studio = await joins(cloud, t, 'Studio', '4');
  await admit(cloud, mini, studio);
  await close(mini, studio);
});

test('more renewals than the server keeps keys for don’t stop the first machine either', async () => {
  const { t, cloud, desk, laptop } = await pair();
  await laptop.service.close();
  for (const ip of ['3', '4', '5', '6', '7']) await renewKey(t, cloud, desk, ip);
  const again = desk.restart(); again.service.start();
  const studio = await joins(cloud, t, 'Studio', '8');
  await admit(cloud, again, studio);
  await close(desk, again, studio);
});

test('a machine that was linked while Kiln was closed on it doesn’t hold the others up', async () => {
  const { t, cloud, desk, laptop } = await pair();
  await laptop.service.close(); await desk.service.close();
  const tablet = await joins(cloud, t, 'Tablet', '3'), tabletId = deviceId(tablet);
  await tablet.service.close();
  const desk2 = desk.restart(); desk2.service.start();
  await until(cloud, () => status(desk2) === 'connected' && other(desk2, tabletId)?.status === 'trusted', 'the desk to link the closed tablet');
  const laptop2 = laptop.restart(); laptop2.service.start();
  await until(cloud, () => status(laptop2) === 'connected' && other(laptop2, tabletId)?.status === 'trusted', 'the laptop to accept it');
  await desk2.service.close();
  const studio = await joins(cloud, t, 'Studio', '4');
  await admit(cloud, laptop2, studio);
  await close(laptop2, studio);
});

test('a machine that can’t find out whether approval is on asks, and says so when that lasts', async () => {
  const { t, cloud, desk, laptop } = await pair({ timing: { noticeMs: 120 } });
  const service = desk.service as unknown as { profileOf(device: { id: string }): unknown; reviewFleet(generation: number): void; generation: number };
  const profileOf = service.profileOf.bind(desk.service), laptopId = selfId(laptop);
  service.profileOf = device => device.id === laptopId ? null : profileOf(device);
  await laptop.service.close();
  const studio = await joins(cloud, t, 'Studio', '4');
  await until(cloud, () => waiting(desk).length === 1, 'it to wait');
  assert.deepEqual([connected(desk).approval, connected(desk).asking], [false, true]);
  assert.deepEqual(desk.asked, [], 'no notice right away: usually it links a moment later');
  await until(cloud, () => desk.asked.length > 0, 'the notice');
  assert.deepEqual(desk.asked, [keyIdOf(studio).slice(0, 9)]);
  service.profileOf = profileOf;
  service.reviewFleet(service.generation);
  await admit(cloud, desk, studio);
  await close(desk, studio);
});

test('an old library key can’t turn approval off: a removed machine may know it', async () => {
  const { t, cloud, desk, laptop } = await pair(), laptopId = selfId(laptop);
  await laptop.service.close();
  await renewKey(t, cloud, desk, '5');
  await desk.service.setApproval({ required: true });
  const service = desk.service as unknown as { profileOf(device: { id: string }): object | null; reviewFleet(generation: number): void; generation: number };
  const profileOf = service.profileOf.bind(desk.service);
  // What a removed machine could write in the laptop's name, with the help of the server.
  service.profileOf = device => { const p = profileOf(device); return p && device.id === laptopId ? { ...p, newMachines: { approval: false, version: 9 } } : p; };
  service.reviewFleet(service.generation);
  await cloud.settle(6);
  assert.equal(other(desk, laptopId)!.name, 'Laptop', 'its profile is read');
  assert.deepEqual(links(desk).newMachines, { approval: true, version: 1 });
  // Said with the current key, it is the person's choice.
  const back = laptop.restart(); back.service.start();
  await until(cloud, () => !connected(desk).approval, 'the desk to follow');
  await close(desk, back);
});

test('a choice written with an older key doesn’t beat a newer key’s “approval on”, in whichever order the machines are listed', async () => {
  const { t, cloud, desk, laptop } = await pair(), mini = await joins(cloud, t, 'Mini', '6');
  await admit(cloud, desk, mini);
  const [laptopId, miniId] = [selfId(laptop), selfId(mini)];
  await laptop.service.close();
  await renewKey(t, cloud, desk, '7');
  type Device = { id: string; profile?: { keyGeneration: number } | null };
  const service = desk.service as unknown as { profileOf(device: Device): object | null; choice(): unknown; fleet: { keyGeneration: number; devices: Device[] } };
  const generation = (id: string) => service.fleet.devices.find(d => d.id === id)!.profile!.keyGeneration;
  await until(cloud, () => generation(miniId) === service.fleet.keyGeneration, 'the mini to use the new key');
  assert.ok(generation(laptopId) < service.fleet.keyGeneration);
  const says: Record<string, object> = { [laptopId]: { approval: false, version: 9 }, [miniId]: { approval: true, version: 1 } };
  service.profileOf = device => says[device.id] ? { name: 'x', newMachines: says[device.id] } : null;
  const order = [...service.fleet.devices];
  for (const devices of [order, [...order].reverse()]) {
    service.fleet.devices = devices;
    assert.deepEqual(service.choice(), { approval: true, version: 1 });
  }
  // With approval off anyway it isn't this machine's choice either: shared under the current key, it could outrank “approval on”.
  // Its count only makes the next change made here newer.
  says[miniId] = { approval: false, version: 1 };
  const mine = links(desk).newMachines;
  assert.deepEqual(service.choice(), { approval: false, version: Math.max(1, mine.version) });
  assert.ok(mine.version < 9);
  await desk.service.setApproval({ required: true });
  assert.deepEqual(links(desk).newMachines, { approval: true, version: 10 });
  await close(desk, mini);
});

test('losing the list of the others raises nothing, while an update from an older Kiln keeps what they could do', async () => {
  const { t, cloud, desk, laptop } = await pair();
  const laptopId = selfId(laptop);
  desk.service.setAccess({ deviceId: laptopId, access: 'none' });
  await desk.service.setApproval({ required: true });
  await laptop.service.close(); await desk.service.close();
  const start = async (m: Machine) => {
    const next = m.restart(); next.service.start();
    await until(cloud, () => status(next) === 'connected' && connected(next).ready && Boolean(other(next, laptopId)), 'the desk to start');
    await next.service.close();
    return next;
  };
  const kept = fs.readFileSync(linksFile(desk.folder), 'utf8');
  fs.rmSync(linksFile(desk.folder));
  const lost = await start(desk);
  assert.deepEqual([links(lost).access, links(lost).newMachines.approval], [{}, true], 'viewing only, and approval as its own profile says');

  // Kiln 0.31 signed out and in again, so the file it doesn't know is an earlier enrollment's.
  fs.writeFileSync(linksFile(desk.folder), JSON.stringify({ ...JSON.parse(kept), enrollment: 'another' }));
  runOn031(lost);
  const updated = await start(lost);
  assert.deepEqual(links(updated).access, { [laptopId]: 'change' });

  // Removed while 0.31 was running, which doesn't tidy up that file either.
  const last = updated.restart();
  await revoke(t, 'ada', laptopId);
  last.service.start();
  await until(cloud, () => status(last) === 'connected' && connected(last).ready && !other(last, laptopId), 'the laptop to be gone');
  (last.service as unknown as { links: { access: object } }).links.access = { [laptopId]: 'change' };
  assert.equal(last.service.accessOf(laptopId), 'ask');
  await close(last);
});

test('a later Kiln can say more in its profile without becoming unreadable here', () => {
  const profile = { schemaVersion: 1, name: 'Desk', platform: 'linux', appVersion: '9.0.0' };
  assert.deepEqual(profileSchema.parse({ ...profile, later: 'field' }), profile);
});
