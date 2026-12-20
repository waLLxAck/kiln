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
import { admit, approveJoin, connected, founder, joins, keyIdOf, linksFile, other, selfId, settingsFile, share, status, until, waiting, type Machine } from './cloud-machines';
import { newerChoice, nextChoice } from '../packages/cloud/machine-access';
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

test('a machine that can’t read yet whether approval is on links nobody by itself, and offers to approve by hand', async () => {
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
  assert.deepEqual([connected(mini).approval, connected(mini).asking], [false, true], 'the mini can’t say, so it asks');
  release();
  await until(cloud, () => connected(mini).approval, 'the choice to arrive');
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

test('running an older Kiln in between doesn’t raise what other machines may do, or turn approval off', async () => {
  const { cloud, desk, laptop } = await pair();
  const laptopId = selfId(laptop);
  desk.service.setAccess({ deviceId: laptopId, access: 'none' });
  await desk.service.setApproval({ required: true });
  await laptop.service.close(); await desk.service.close();
  // Kiln 0.31 reads the fields it knows and writes only those.
  const known = ['schemaVersion', 'guided', 'name', 'sharing', 'removalPending', 'inventoryGeneration', 'sharedDigest', 'sharedKeyGeneration', 'sharedChoice', 'enrollment'];
  const saved = JSON.parse(fs.readFileSync(settingsFile(desk.folder), 'utf8'));
  assert.deepEqual(Object.keys(saved).filter(key => !known.includes(key)), [], 'nothing in that file is lost on 0.31');
  fs.writeFileSync(settingsFile(desk.folder), JSON.stringify(saved));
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
  const modified = laptop.service as unknown as { settings: { newMachines: unknown }; ensureProfile(): Promise<void> };
  modified.settings.newMachines = { approval: false, version: 1_000_000_000 };
  await modified.ensureProfile();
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
