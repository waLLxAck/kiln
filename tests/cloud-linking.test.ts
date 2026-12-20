/**
 * Linking and access (packages/cloud/service.ts, machine-access.ts) against the real Convex functions on convex-test: signing in
 * is enough to join, approval is an account-wide choice every linked machine follows, and what another machine may do here is
 * this machine's own list.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { backend, everything, revoke, type Backend } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { add, admit, approveJoin, connected, deskLocal, digest, keyIdOf, laptopLocal, machine, selfId, settingsFile, share, status, until, vaultFile, type Machine } from './cloud-machines';
import { createDeviceSecrets } from '../packages/cloud/crypto';
import { leastAccess, limitReport, newerChoice, openLimited } from '../packages/cloud/machine-access';
import { evaluateTrust, type TrustRecord } from '../packages/cloud/trust';
import type { Fleet } from '../packages/cloud/schemas';
import { keyFingerprint, utf8 } from '../packages/protocol/cloud';

type Doc = Record<string, any>;
const table = async (t: Backend, name: string) => ((await everything(t))[name] as Doc[]);
const record = (m: Machine) => JSON.parse(m.box.decrypt(fs.readFileSync(vaultFile(m.folder))));
const settings = (m: Machine) => JSON.parse(fs.readFileSync(settingsFile(m.folder), 'utf8'));
const other = (m: Machine, id: string) => connected(m).machines.find(x => x.id === id);
const admissions = (cloud: TestCloud) => cloud.calls.filter(c => c.name === 'devices:admit').length;
async function founder(cloud: TestCloud, t: Backend) {
  const desk = machine(cloud, deskLocal()); desk.service.start();
  await add(cloud, t, desk, 'Desk', 'ada');
  await until(cloud, () => status(desk) === 'connected' && connected(desk).ready, 'the founder to hold the library key');
  return desk;
}
async function joins(cloud: TestCloud, t: Backend, name: string, scope = '2') {
  const m = machine(cloud, { ...laptopLocal(), scope: digest(scope) }); m.service.start();
  await add(cloud, t, m, name, 'ada');
  return m;
}

test('a machine that signs in links by itself, can’t change the others, and is pointed out on them', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t), laptop = await joins(cloud, t, 'Laptop');
  await admit(cloud, desk, laptop);
  const [deskId, laptopId] = [selfId(desk), selfId(laptop)];
  await until(cloud, () => desk.joined.length > 0 && other(laptop, deskId)?.name === 'Desk', 'the names to arrive');
  assert.deepEqual(desk.joined, ['Laptop'], 'the desk gets one notice');
  assert.deepEqual(laptop.joined, [], 'the machine that joined gets none about the ones that were there');
  assert.equal(other(desk, laptopId)!.isNew, true);
  assert.equal(other(laptop, deskId)!.isNew, undefined);
  for (const [m, id] of [[desk, laptopId], [laptop, deskId]] as const) {
    assert.equal(other(m, id)!.status, 'trusted');
    assert.equal(m.service.accessOf(id), 'view', 'linked, but with no say over this machine');
  }

  // A third machine is linked by whichever is running, here the laptop, and everyone accepts it. Two racing is harmless.
  await desk.service.close();
  const mini = await joins(cloud, t, 'Mini', '3');
  await admit(cloud, laptop, mini);
  const again = desk.restart(); again.service.start();
  await until(cloud, () => status(again) === 'connected' && other(again, selfId(mini))?.name === 'Mini', 'the restarted desk to link the mini too');
  assert.deepEqual(again.joined, ['Mini'], 'told after a restart, and not again about the laptop');
  again.service.machinesSeen();
  assert.equal(connected(again).machines.some(m => m.isNew), false);
  assert.equal(again.checks.length + laptop.checks.length + mini.checks.length, 0);
  await Promise.all([again, laptop, mini].map(m => m.service.close()));
});

test('a new machine waits while no other is running, shows its code, and links as soon as one starts', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  await desk.service.close();
  const laptop = await joins(cloud, t, 'Laptop');
  await cloud.settle();
  const waiting = laptop.service.state();
  assert.ok(waiting.status === 'pending');
  assert.equal(waiting.code, keyIdOf(laptop).slice(0, 9));
  const again = desk.restart(); again.service.start();
  await admit(cloud, again, laptop);
  await again.service.close(); await laptop.service.close();
});

test('approval: every linked machine follows the choice, a code is compared once, and turning it off links who is waiting', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t), laptop = await joins(cloud, t, 'Laptop');
  await admit(cloud, desk, laptop);
  const before = admissions(cloud);
  await desk.service.setApproval({ required: true });
  await until(cloud, () => connected(laptop).approval, 'the laptop to follow');
  assert.equal(settings(laptop).newMachines.approval, true, 'and to remember it');

  const mini = await joins(cloud, t, 'Mini', '3');
  await until(cloud, () => connected(desk).machines.some(m => m.status === 'pending') && connected(laptop).machines.some(m => m.status === 'pending'), 'both to see the mini waiting');
  await cloud.settle();
  assert.equal(admissions(cloud), before, 'neither links it by itself');
  const waiting = connected(desk).machines.find(m => m.status === 'pending')!;

  // "Don't approve" leaves it out here; it stays in the list, still without a key.
  desk.service.dontApprove({ deviceId: waiting.id });
  assert.equal(other(desk, waiting.id)!.declined, true);
  desk.answer = false;
  await desk.service.trust({ deviceId: waiting.id });
  assert.equal(admissions(cloud), before, 'cancelled in the dialog: nothing was sent');
  desk.answer = true;
  await approveJoin(cloud, desk, mini);
  await until(cloud, () => connected(mini).approval, 'the mini to follow the choice too');
  assert.equal(other(desk, waiting.id)!.declined, undefined);

  // Turned off on another machine than it was turned on: the newest choice wins, and who waits is linked.
  const tablet = await joins(cloud, t, 'Tablet', '4');
  await until(cloud, () => connected(mini).machines.some(m => m.status === 'pending'), 'the tablet to wait');
  await mini.service.setApproval({ required: false });
  await admit(cloud, mini, tablet);
  await until(cloud, () => !connected(desk).approval && !connected(laptop).approval, 'the others to follow');
  await Promise.all([desk, laptop, mini, tablet].map(m => m.service.close()));
});

test('an account Kiln Cloud lists with other keys, a removed machine and a reused key are never linked, approval or not', () => {
  const [me, peer, rogue] = [createDeviceSecrets(), createDeviceSecrets(), createDeviceSecrets()];
  const device = (id: string, keys = peer, change: Partial<Fleet['devices'][number]> = {}): Fleet['devices'][number] => ({
    id, keyId: keyFingerprint(keys.signing.x, keys.encryption.x), signingKey: keys.signing.x, encryptionKey: keys.encryption.x, status: 'trusted', createdAt: 1,
    trustedAt: 1, trustedBy: null, admission: null, profile: null, lastSeenAt: 1, vouches: [], inventory: null, ...change,
  });
  const pin = (id: string, keys = peer) => ({ deviceId: id, signingKey: keys.signing.x, encryptionKey: keys.encryption.x });
  const trust = (change: Partial<TrustRecord> = {}): TrustRecord => ({ accountId: 'account0001', deviceId: 'self', pins: [pin('self', me)], removed: [], ...change });
  const fleet = (...devices: Fleet['devices']): Fleet => ({ self: 'self', keyGeneration: 1, rotationNeeded: false, devices: [device('self', me), ...devices] });
  const statusOf = (f: Fleet, r: TrustRecord, automatic: boolean) => evaluateTrust(f, r, automatic).status.get('peer');

  assert.equal(statusOf(fleet(device('peer')), trust(), true), 'linked');
  assert.equal(statusOf(fleet(device('peer')), trust(), false), 'unverified');
  assert.deepEqual(evaluateTrust(fleet(device('peer')), trust(), true).newPins, [pin('peer')], 'and pinned from then on');
  assert.equal(statusOf(fleet(device('peer', rogue)), trust({ pins: [pin('self', me), pin('peer')] }), true), 'changed');
  assert.equal(statusOf(fleet(device('peer')), trust({ removed: [{ signingKey: peer.signing.x, keyGeneration: 1 }] }), true), 'removed');
  assert.equal(statusOf(fleet(device('peer', me)), trust(), true), 'changed', 'this machine’s own keys under another ID');
  assert.equal(statusOf(fleet(device('peer', peer, { keyId: keyFingerprint(rogue.signing.x, rogue.encryption.x) })), trust(), true), 'unverified', 'a fingerprint that isn’t its keys’');
});

test('access is this machine’s own list: “No access” seals the report to the others, and a removed machine is forgotten', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t), laptop = await joins(cloud, t, 'Laptop');
  await admit(cloud, desk, laptop);
  const mini = await joins(cloud, t, 'Mini', '3');
  await admit(cloud, desk, mini);
  const [deskId, laptopId, miniId] = [selfId(desk), selfId(laptop), selfId(mini)];
  await until(cloud, () => Boolean(other(desk, miniId)) && Boolean(other(laptop, miniId)), 'everyone to be listed');
  await share(desk, { locations: ['agents'], skills: ['review'] });
  const reads = (m: Machine) => other(m, deskId)?.sharing;
  await until(cloud, () => reads(laptop)?.locations.length === 1 && reads(mini)?.locations.length === 1, 'both to read the desk’s report');

  desk.service.setAccess({ deviceId: laptopId, access: 'none' });
  await until(cloud, () => reads(laptop)?.hidden === true, 'the laptop to lose the report', 4000, () => JSON.stringify(reads(laptop)));
  await until(cloud, () => reads(mini)?.locations.length === 1 && !reads(mini)?.hidden, 'the mini to keep it', 4000, () => JSON.stringify(reads(mini)));
  assert.equal(laptop.service.machineInventory(deskId), null);
  assert.equal(connected(laptop).comparison.rows.find(r => r.key === 'review')?.cells[deskId].state, 'notShared');
  assert.equal(laptop.service.accessOf(deskId), 'view', 'only the desk’s list changed');

  // A machine that joins later can read a report that is limited to some.
  const tablet = await joins(cloud, t, 'Tablet', '4');
  await admit(cloud, mini, tablet);
  await until(cloud, () => reads(tablet)?.locations.length === 1, 'the tablet to read the desk’s report', 4000, () => JSON.stringify(reads(tablet)));
  assert.equal(reads(laptop)?.hidden, true);

  desk.service.setAccess({ deviceId: laptopId, access: 'change' });
  await until(cloud, () => reads(laptop)?.locations.length === 1, 'the laptop to read it again');
  assert.deepEqual(settings(desk).access, { [laptopId]: 'change' });
  assert.equal(JSON.stringify(await everything(t)).includes('"change"'), false, 'Kiln Cloud never sees the list');
  await revoke(t, 'ada', laptopId);
  await until(cloud, () => !other(desk, laptopId) && connected(desk).ready, 'the laptop to leave');
  assert.deepEqual(settings(desk).access, {});
  assert.equal(desk.service.accessOf(laptopId), 'ask', 'what it published before waits for the person');
  assert.throws(() => desk.service.setAccess({ deviceId: laptopId, access: 'change' }), /isn’t linked/);
  await Promise.all([desk, mini, tablet].map(m => m.service.close()));
});

test('machines linked before per-machine access keep what they could do; later ones start with viewing', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t), laptop = await joins(cloud, t, 'Laptop');
  await admit(cloud, desk, laptop);
  await desk.service.close();
  // As Kiln 0.31 left them: settings that don't know about access.
  const { access: _, announced: _a, seen: _s, notApproved: _n, newMachines: _m, ...old } = settings(desk);
  fs.writeFileSync(settingsFile(desk.folder), JSON.stringify(old));
  const again = desk.restart(); again.service.start();
  await until(cloud, () => status(again) === 'connected' && Boolean(other(again, selfId(laptop))), 'the desk to start again');
  assert.equal(again.service.accessOf(selfId(laptop)), 'change');
  assert.equal(other(again, selfId(laptop))!.isNew, undefined);
  const mini = await joins(cloud, t, 'Mini', '3');
  await admit(cloud, again, mini);
  assert.equal(again.service.accessOf(selfId(mini)), 'view');
  assert.equal(record(again).pins.length, 3);
  await Promise.all([again, laptop, mini].map(m => m.service.close()));
});

test('a refused join says why on the machine that tried, and clears once it works', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  const transport = desk.transport()!, mutation = transport.mutation.bind(transport);
  let refuse = true;
  transport.mutation = (name, args) => refuse && name === 'devices:admit' ? Promise.reject(Object.assign(new Error('no'), { data: { code: 'RATE_LIMITED', message: 'Too many requests.' } })) : mutation(name, args);
  const laptop = await joins(cloud, t, 'Laptop');
  await until(cloud, () => /couldn’t be linked/.test(connected(desk).error ?? ''), 'the desk to say so');
  refuse = false;
  await admit(cloud, desk, laptop);
  await until(cloud, () => !connected(desk).error, 'the message to go');
  await desk.service.close(); await laptop.service.close();
});

test('the pure rules: the least access counts, the newer choice wins, a limited report opens only for its readers', async () => {
  assert.equal(leastAccess([]), 'change');
  assert.equal(leastAccess(['change', 'view', 'ask']), 'view');
  assert.deepEqual(newerChoice({ approval: true, version: 1 }, { approval: false, version: 2 }), { approval: false, version: 2 });
  assert.deepEqual(newerChoice({ approval: false, version: 2 }, { approval: true, version: 2 }), { approval: true, version: 2 }, 'a tie ends with the stricter one');
  const [reader, outsider] = [createDeviceSecrets(), createDeviceSecrets()], context = { accountId: 'account0001', deviceId: 'desk', keyGeneration: 1, generation: 7 };
  const report = await limitReport(utf8('report'), [{ deviceId: 'reader', signingKey: reader.signing.x, encryptionKey: reader.encryption.x }], context);
  const open = (deviceId: string, encryption = reader.encryption, change = {}) => openLimited(report, { deviceId, encryption }, { ...context, ...change });
  assert.equal(new TextDecoder().decode(await open('reader')), 'report');
  await assert.rejects(open('outsider', outsider.encryption));
  await assert.rejects(open('reader', outsider.encryption));
  await assert.rejects(open('reader', reader.encryption, { generation: 8 }), 'bound to the report it came with');
});
