/**
 * Trust and sharing under pressure (packages/cloud/service.ts and trust.ts against the real Convex functions on convex-test):
 * a server that substitutes keys or hands out a key of its own, a chain of three machines with a removal and a key renewal,
 * restarts, and late or overlapping work: sign-out during a dialog, a revocation from an older session, opting out or switching
 * libraries while an upload is on its way, and removals that wait for Kiln Cloud to come back. Consent is scoped to the preview
 * the person saw (its token, its library and what it listed), and late answers (a save, a session request, a sign-out) never
 * act on what happened since.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { backend, call, everything, revoke, type Backend } from './cloud-fixture';
import { TestCloud } from './cloud-transport';
import { add, admit, approveJoin, connected, deskLocal, digest, holdReads, keyIdOf, laptopLocal, machine, selfId, settingsFile, share, status, until, uuid, vaultFile, type Machine } from './cloud-machines';
import { createDeviceSecrets, newLibraryKey, signEnvelope, wrapLibraryKey } from '../packages/cloud/crypto';
import { keyFingerprint } from '../packages/protocol/cloud';
import type { CloudState } from '../packages/cloud/view';

type Doc = Record<string, any>;
const table = async (t: Backend, name: string) => ((await everything(t))[name] as Doc[]);
const account = async (t: Backend) => (await table(t, 'accounts'))[0];
const deviceDoc = async (t: Backend, id: string) => (await table(t, 'devices')).find(d => d._id === id)!;
const patch = (t: Backend, id: string, value: Doc) => t.run(async ctx => { await ctx.db.patch(id as never, value as never); });
const record = (m: Machine) => JSON.parse(m.box.decrypt(fs.readFileSync(vaultFile(m.folder))));
async function founder(cloud: TestCloud, t: Backend, local = deskLocal()) {
  const desk = machine(cloud, local); desk.service.start();
  await add(cloud, t, desk, 'Desk', 'ada');
  await until(cloud, () => status(desk) === 'connected' && connected(desk).ready, 'the founder to hold the library key');
  return desk;
}

/** New machines need approval, as the person turned on in Machines. */
const requireApproval = (m: Machine) => m.service.setApproval({ required: true });

test('with approval on, three machines in a chain accept each other through signed statements; removing the middle one renews the key for the rest', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  await requireApproval(desk);
  const laptop = machine(cloud, laptopLocal()); laptop.service.start();
  await add(cloud, t, laptop, 'Laptop', 'ada');
  await approveJoin(cloud, desk, laptop);
  const mini = machine(cloud, { ...laptopLocal(), scope: digest('3') }); mini.service.start();
  await add(cloud, t, mini, 'Mini', 'ada');
  await until(cloud, () => connected(laptop).approval, 'the laptop to learn that new machines need approval');
  await approveJoin(cloud, laptop, mini);
  const [deskId, laptopId, miniId] = [selfId(desk), selfId(laptop), selfId(mini)];

  // The laptop approved the mini, the desk the laptop: each accepts the other through the laptop's signed statements.
  const trustedAll = (m: Machine) => connected(m).machines.filter(x => !x.self).every(x => x.status === 'trusted') && connected(m).machines.length === 3;
  await until(cloud, () => trustedAll(desk) && trustedAll(mini) && trustedAll(laptop), 'every machine to accept every other one', 4000, () => JSON.stringify([desk, laptop, mini].map(m => connected(m).machines.map(x => [x.name, x.status]))));
  await until(cloud, () => connected(mini).machines.find(x => x.id === deskId)?.name === 'Desk' && connected(desk).machines.find(x => x.id === miniId)?.name === 'Mini', 'names to be readable across the chain');
  for (const [m, ids] of [[desk, [laptopId, miniId]], [mini, [deskId, laptopId]]] as const) {
    const pins = record(m).pins.map((p: { deviceId: string }) => p.deviceId);
    for (const id of ids) assert.ok(pins.includes(id), 'accepted machines are pinned, so they stay accepted without the machine that vouched');
  }
  // Fingerprints are the same everywhere: what each machine shows for itself.
  for (const m of [desk, laptop, mini]) for (const other of connected(m).machines.filter(x => !x.self)) assert.equal(other.keyId, keyIdOf([desk, laptop, mini].find(x => selfId(x) === other.id)!));

  await share(mini, { locations: ['agents'], skills: [], later: true });
  await revoke(t, 'ada', laptopId);
  await until(cloud, () => status(laptop) === 'signedOut', 'the laptop to be cut off');
  await until(cloud, async () => { const a = await account(t); return a.keyGeneration === 2 && !a.rotationNeeded; }, 'a new key for the desk and the mini');
  await until(cloud, () => connected(desk).ready && connected(mini).ready && connected(desk).machines.length === 2 && connected(mini).machines.length === 2, 'both to use the new key', 4000, () => JSON.stringify([connected(desk).error, connected(mini).error]));
  await until(cloud, async () => (await table(t, 'inventories')).some(i => i.deviceId === miniId && i.keyGeneration === 2 && i.status === 'complete'), 'the mini to share again under the new key');
  await until(cloud, () => connected(desk).machines.find(x => x.id === miniId)?.sharing?.locations.length === 1 && connected(desk).machines.find(x => x.id === miniId)?.name === 'Mini', 'the desk to read the mini under the new key');
  for (const m of [desk, mini]) assert.equal(record(m).removed.length, 1, 'the laptop is remembered as removed');
  assert.equal(record(mini).keyGeneration, 2);

  // After a restart the mini needs no confirmation: its pins hold, and the laptop's key is never used to encrypt again.
  const again = mini.restart(); again.service.start();
  await until(cloud, () => status(again) === 'connected' && connected(again).ready, 'the restarted mini to connect');
  assert.equal(again.checks.length, 0, 'no fingerprint dialog after a restart');
  await desk.service.close(); await again.service.close();
});

test('with approval on, substituted keys are refused: an inconsistent fingerprint, a man in the middle, and a trusted machine whose keys change', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  await requireApproval(desk);
  const laptop = machine(cloud, laptopLocal()); laptop.service.start();
  await add(cloud, t, laptop, 'Laptop', 'ada');
  await until(cloud, () => connected(desk).machines.some(m => m.status === 'pending'), 'the waiting laptop');
  const laptopId = connected(desk).machines.find(m => m.status === 'pending')!.id, original = await deviceDoc(t, laptopId);
  const attacker = createDeviceSecrets(), attackerKey = keyFingerprint(attacker.signing.x, attacker.encryption.x);

  // The server's fingerprint doesn't belong to the keys it lists: refused before any dialog.
  desk.answer = false;
  await patch(t, laptopId, { keyId: attackerKey });
  await cloud.settle();
  assert.equal(connected(desk).machines.find(m => m.id === laptopId)?.keyId, keyIdOf(laptop), 'the desk shows the fingerprint of the listed keys, not the server’s');
  await assert.rejects(desk.service.trust({ deviceId: laptopId }), (e: { code?: string }) => e.code === 'CLOUD_MISMATCH');
  assert.equal(desk.checks.length, 0);

  // The server swaps in its own keys, consistently: the dialog shows a fingerprint the laptop's screen doesn't, so the person declines.
  await patch(t, laptopId, { signingKey: attacker.signing.x, encryptionKey: attacker.encryption.x, keyId: attackerKey });
  await until(cloud, () => connected(desk).machines.find(m => m.id === laptopId)?.keyId === attackerKey, 'the substituted keys');
  desk.answer = async check => check.keyId === keyIdOf(laptop);
  await desk.service.trust({ deviceId: laptopId });
  assert.equal(desk.checks.at(-1)!.keyId, attackerKey, 'derived from the keys that would get the library key');
  assert.notEqual(attackerKey, keyIdOf(laptop));
  assert.equal(cloud.calls.filter(c => c.name === 'devices:admit').length, 0, 'nothing was wrapped for the substituted keys');

  // With the real keys back, approving it works.
  await patch(t, laptopId, { signingKey: original.signingKey, encryptionKey: original.encryptionKey, keyId: original.keyId });
  await approveJoin(cloud, desk, laptop);

  // Later the server lists the trusted laptop with another encryption key: the desk marks it changed and won't renew the key for it.
  await patch(t, laptopId, { encryptionKey: attacker.encryption.x });
  await until(cloud, () => connected(desk).machines.find(m => m.id === laptopId)?.status === 'changed', 'the desk to notice the changed keys');
  assert.match(connected(desk).error ?? '', /keys other than the ones it had here before/);
  assert.equal(connected(desk).comparison.rows.every(r => !(laptopId in r.cells)), true, 'a changed machine is not compared');
  const rotations = cloud.calls.filter(c => c.name === 'devices:rotate').length;
  await t.run(async ctx => { const a = (await ctx.db.query('accounts').collect())[0]; await ctx.db.patch(a._id, { rotationNeeded: true }); });
  await until(cloud, () => /wasn’t renewed/.test(connected(desk).error ?? '') || connected(desk).machines.find(m => m.id === laptopId)?.status !== 'changed', 'the desk to refuse the renewal');
  assert.equal(cloud.calls.filter(c => c.name === 'devices:rotate').length, rotations, 'no envelope for keys nobody verified');
  assert.equal(connected(desk).ready, false, 'and nothing is encrypted while the renewal waits');
  await desk.service.close(); await laptop.service.close();
});

test('with approval on, a key handed out by a machine nobody approved is never used, not even by the founder', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  await requireApproval(desk);
  await share(desk, { locations: ['agents'], skills: ['review'] });
  const deskId = selfId(desk), deskRecord = record(desk), accountId = deskRecord.accountId;
  // The server adds a "trusted device" of its own and gives the desk a newer key signed by it.
  const fake = createDeviceSecrets(), key = newLibraryKey();
  const fakeId = await t.run(async ctx => ctx.db.insert('devices', { accountId, signingKey: fake.signing.x, encryptionKey: fake.encryption.x, keyId: keyFingerprint(fake.signing.x, fake.encryption.x), status: 'trusted', generation: 0, protocol: 1, createdAt: Date.now(), trustedAt: Date.now() } as never));
  const context = { accountId, deviceId: deskId, encryptionKey: deskRecord.secrets.encryption.x, keyGeneration: 2 };
  const envelope = await wrapLibraryKey(key, context);
  await t.run(async ctx => {
    await ctx.db.insert('keyEnvelopes', { accountId, deviceId: deskId, keyGeneration: 2, ...envelope, by: fakeId, signature: signEnvelope(fake.signing, envelope, { ...context, by: fakeId as string }), createdAt: Date.now() } as never);
    await ctx.db.patch(accountId, { keyGeneration: 2 } as never);
  });
  await until(cloud, () => status(desk) === 'confirm', 'the desk to ask about the unknown machine');
  const asked = desk.service.state() as Extract<CloudState, { status: 'confirm' }>;
  assert.equal(asked.admitter.keyId, keyFingerprint(fake.signing.x, fake.encryption.x), 'the person sees a fingerprint no machine of theirs shows');
  desk.answer = false;
  await desk.service.verify({ deviceId: asked.admitter.id });
  await cloud.settle();
  const docs = await table(t, 'devices');
  assert.equal(docs.find(d => d._id === deskId)!.profile.keyGeneration, 1, 'nothing was encrypted with the injected key');
  assert.equal((await table(t, 'inventories')).some(i => i.keyGeneration === 2), false);
  assert.notEqual(status(desk) === 'connected' && connected(desk).ready, true);
  await desk.service.close();
});

test('late work never acts on a newer session: sign-out during the dialog, and a revocation learnt by an older session', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  await requireApproval(desk);
  const laptop = machine(cloud, laptopLocal()); laptop.service.start();
  await add(cloud, t, laptop, 'Laptop', 'ada');
  await until(cloud, () => connected(desk).machines.some(m => m.status === 'pending'), 'the waiting laptop');
  const waiting = connected(desk).machines.find(m => m.status === 'pending')!;
  desk.answer = async () => { await desk.service.signOut(); return true; };
  await assert.rejects(desk.service.trust({ deviceId: waiting.id }), (e: { code?: string }) => e.code === 'CLOUD_STATE');
  assert.equal(cloud.calls.filter(c => c.name === 'devices:admit').length, 0, 'the answer arrived after sign-out: nothing was sent');
  assert.equal(fs.existsSync(vaultFile(desk.folder)), false, 'and no late write brought the keys back');

  // Back in as a new device: a revocation noticed by the previous session must not end this one.
  const old = (desk.service as unknown as { generation: number }).generation;
  desk.answer = true;
  await add(cloud, t, desk, 'Desk', 'ada');
  const now = status(desk);
  await (desk.service as unknown as { revoked(generation: number): Promise<void> }).revoked(old);
  assert.equal(status(desk), now);
  assert.equal(fs.existsSync(vaultFile(desk.folder)), true);
  await desk.service.close(); await laptop.service.close();
});

test('opting out while an upload is on its way stops it, and what was shared is deleted', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  let release: () => void = () => {}, held = false;
  cloud.gate = async name => { if (name === 'inventories:put' && !held) { held = true; await new Promise<void>(resolve => { release = resolve; }); } };
  const sharing = share(desk, { locations: ['agents'], skills: [], later: true });
  await until(cloud, () => held, 'the upload to start');
  const stopping = desk.service.share({ enabled: false, locations: [] });
  release();
  await Promise.all([sharing, stopping]);
  await cloud.settle();
  const inventories = await table(t, 'inventories');
  assert.equal(inventories.length, 0, 'the upload never completed, and nothing remains');
  assert.equal(cloud.calls.filter(c => c.name === 'inventories:complete').length, 0);
  assert.deepEqual({ status: connected(desk).sharing.status, pending: connected(desk).sharing.removalPending }, { status: 'off', pending: false });
  cloud.gate = null;
  await desk.service.close();
});

test('a removal waits for Kiln Cloud, across a restart; sharing while offline says it is waiting', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  await share(desk, { locations: ['agents'], skills: ['review'] });
  assert.equal((await table(t, 'inventories')).length, 1);
  await desk.transport()!.setOnline(false);
  const off = await desk.service.share({ enabled: false, locations: [] });
  assert.equal(off.status === 'connected' && off.sharing.removalPending, true, 'honest: not deleted yet');
  assert.equal((await table(t, 'inventories')).length, 1);

  // Restarted before Kiln Cloud could be reached: the removal is still owed, and happens on connect.
  const again = desk.restart(); again.service.start();
  await until(cloud, async () => (await table(t, 'inventories')).length === 0, 'the removal after the restart');
  await until(cloud, () => status(again) === 'connected' && !connected(again).sharing.removalPending, 'the removal to be recorded');

  await again.transport()!.setOnline(false);
  const waiting = await share(again, { locations: ['agents'], skills: ['review'] });
  assert.equal(waiting.status === 'connected' && waiting.sharing.status, 'waiting', 'never "shared" before Kiln Cloud has it');
  await again.transport()!.setOnline(true);
  await until(cloud, () => connected(again).sharing.status === 'shared', 'shared once back online');
  assert.equal((await table(t, 'inventories')).filter(i => i.status === 'complete').length, 1);
  await again.service.close();
});

test('switching libraries pauses sharing: nothing from the new library is sent, and the previous one’s inventory is deleted', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  await share(desk, { locations: ['agents'], skills: [], later: true });
  assert.equal((await table(t, 'inventories')).length, 1);
  const begins = () => cloud.calls.filter(c => c.name === 'inventories:begin').length, before = begins();
  // Another library, with a skill the person never chose to share (and `later` was on for the previous one).
  desk.local = { scope: digest('8'), library: null, locations: ['agents'], copies: [{ item: uuid(77), name: 'work-secret', title: 'Work secret', location: 'agents', state: 'installed', digest: digest('7'), approved: digest('7') }], skills: [] };
  desk.service.libraryChanged();
  await until(cloud, async () => (await table(t, 'inventories')).length === 0, 'the previous library’s inventory to be deleted');
  await until(cloud, () => connected(desk).sharing.status === 'paused', 'sharing to pause');
  desk.service.localChanged();
  await new Promise(resolve => setTimeout(resolve, 60)); await cloud.settle();
  assert.equal(begins(), before, 'no upload from the new library');
  const preview = await desk.service.preview();
  assert.equal(preview.otherLibrary, true, 'the dialog says the choice was for another library');
  assert.deepEqual(preview.skills.map(s => s.name), ['work-secret']);

  // Choosing again for this library shares it.
  await share(desk, { locations: ['agents'], skills: ['work-secret'] });
  assert.equal(connected(desk).sharing.status, 'shared');
  await desk.service.close();
});

const refused = (code: string) => (e: { code?: string }) => { assert.equal(e.code, code, String(e)); return true; };

test('turning sharing on needs the preview the person saw: a missing, made-up, replaced or spent token, or a name it didn’t list, sends nothing', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  const begins = () => cloud.calls.filter(c => c.name === 'inventories:begin').length;
  const attempt = (input: Record<string, unknown>) => assert.rejects(desk.service.share({ enabled: true, ...input }), refused('PREVIEW_STALE'));
  await attempt({ locations: ['agents'], skills: ['review'] });
  await attempt({ locations: ['agents'], skills: ['review'], token: 'made-up' });
  const first = await desk.service.preview(), second = await desk.service.preview();
  await attempt({ locations: ['agents'], skills: ['review'], token: first.token });
  // Only what the list showed: a skill it doesn't list (chosen or left out), or a location this machine doesn't have.
  await attempt({ locations: ['agents'], skills: ['work-secret'], token: second.token });
  await attempt({ locations: ['agents'], skills: ['review'], excluded: ['work-secret'], token: second.token });
  await attempt({ locations: ['agents', 'codex'], skills: ['review'], token: second.token });
  assert.equal(begins(), 0);
  assert.equal(connected(desk).sharing.enabled, false);
  // The list's own token, with a choice from it, works once.
  await desk.service.share({ enabled: true, locations: ['agents'], skills: ['review'], token: second.token });
  assert.equal(connected(desk).sharing.status, 'shared');
  await attempt({ locations: ['agents'], skills: ['review', 'deploy'], token: second.token });
  // A list shown before the library changed doesn't count afterwards, even for names the new library has too.
  const before = await desk.service.preview();
  desk.local = { ...deskLocal(), scope: digest('5') };
  desk.service.libraryChanged();
  await attempt({ locations: ['agents'], skills: ['review'], token: before.token });
  // Nor one shown before sharing was stopped.
  const beforeStop = await desk.service.preview();
  await desk.service.share({ enabled: false, locations: [] });
  await attempt({ locations: ['agents'], skills: ['review'], token: beforeStop.token });
  assert.equal(begins(), 1, 'only the one choice made from the current list was ever uploaded');
  await desk.service.close();
});

test('a choice applies only to the library its list showed, even when the switch is noticed while the choice is being saved', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  const begins = () => cloud.calls.filter(c => c.name === 'inventories:begin').length;
  // The worker has already switched libraries; the Cloud service hears about it only after the save read the library.
  let preview = await desk.service.preview(), release = holdReads(desk);
  let saving = desk.service.share({ enabled: true, locations: ['agents'], skills: ['review'], later: true, token: preview.token });
  assert.ok(desk.reading > 0, 'the save waits for this machine’s library');
  desk.local = { scope: digest('8'), library: null, locations: ['agents'], copies: [{ item: uuid(77), name: 'review', title: 'Work review', location: 'agents', state: 'installed', digest: digest('7'), approved: digest('7') }], skills: [] };
  release();
  await assert.rejects(saving, refused('PREVIEW_STALE'));
  // Switched away and back while the save waited: same library, but not the list the person saw.
  desk.local = deskLocal(); desk.service.libraryChanged();
  preview = await desk.service.preview(); release = holdReads(desk);
  saving = desk.service.share({ enabled: true, locations: ['agents'], skills: ['review'], token: preview.token });
  desk.service.libraryChanged();
  release();
  await assert.rejects(saving, refused('PREVIEW_STALE'));
  await cloud.settle();
  assert.equal(begins(), 0, 'nothing was uploaded');
  assert.equal(connected(desk).sharing.enabled, false);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile(desk.folder), 'utf8')).sharing.enabled, false);
  await desk.service.close();
});

test('a choice still being saved never undoes an opt-out made meanwhile', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  await share(desk, { locations: ['agents'], skills: ['review'] });
  assert.equal((await table(t, 'inventories')).length, 1);
  const begins = () => cloud.calls.filter(c => c.name === 'inventories:begin').length, before = begins();
  const preview = await desk.service.preview(), release = holdReads(desk);
  const late = desk.service.share({ enabled: true, locations: ['agents'], skills: ['review', 'deploy'], token: preview.token });
  const stopping = desk.service.share({ enabled: false, locations: [] });
  release();
  await assert.rejects(late, refused('CLOUD_STATE'));
  await stopping;
  await cloud.settle();
  assert.deepEqual({ enabled: connected(desk).sharing.enabled, status: connected(desk).sharing.status, pending: connected(desk).sharing.removalPending }, { enabled: false, status: 'off', pending: false });
  assert.equal((await table(t, 'inventories')).length, 0, 'what was shared is deleted');
  assert.equal(begins(), before, 'and the late choice uploaded nothing');
  const saved = JSON.parse(fs.readFileSync(settingsFile(desk.folder), 'utf8'));
  assert.deepEqual({ enabled: saved.sharing.enabled, skills: saved.sharing.skills }, { enabled: false, skills: ['review'] });
  await desk.service.close();
});

test('a changed choice is not shown as shared until Kiln Cloud has it', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  await share(desk, { locations: ['agents'], skills: ['review'] });
  assert.equal(connected(desk).sharing.status, 'shared');
  let release: () => void = () => {}, held = false;
  cloud.gate = async name => { if (name === 'inventories:complete' && !held) { held = true; await new Promise<void>(resolve => { release = resolve; }); } };
  const changing = share(desk, { locations: ['agents'], skills: ['review', 'deploy'] });
  await until(cloud, () => held, 'the new choice’s upload to be under way');
  assert.equal(connected(desk).sharing.status, 'waiting', 'the new choice isn’t shared yet');
  assert.notEqual(connected(desk).sharing.sharedAt, null, 'though the previous inventory is still there');
  release(); await changing;
  assert.equal(connected(desk).sharing.status, 'shared');
  // An upload that fails leaves the changed choice waiting, never "shared".
  cloud.gate = async name => { if (name === 'inventories:begin') throw new Error('fetch failed: network unreachable'); };
  await assert.rejects(share(desk, { locations: ['agents'], skills: ['review'] }), /couldn’t be shared yet/);
  assert.equal(connected(desk).sharing.status, 'waiting');
  cloud.gate = null;
  await desk.service.close();
});

test('a late answer to an older session’s session request never signs out the account added since', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  const old = desk.transport()!, original = old.call.bind(old);
  let release: () => void = () => {}, asked = false;
  // Like a request over HTTPS, this one goes on after the live connection is closed.
  old.call = async (kind, name, args) => {
    if (name !== 'sessions:challenge' || asked) return original(kind, name, args);
    asked = true; await new Promise<void>(resolve => { release = resolve; });
    return call.mutation(t, name, args);
  };
  void old.authenticate(true);
  await until(cloud, () => asked, 'the old session to ask for a challenge');
  await desk.service.signOut();
  await add(cloud, t, desk, 'Desk', 'grace');
  await until(cloud, () => status(desk) === 'connected', 'the new account’s machine to connect');
  const account = connected(desk).account;
  // The old device is retired now, so Kiln Cloud answers its signed request with DEVICE_REVOKED: an answer for the old session.
  release();
  await new Promise(resolve => setTimeout(resolve, 50)); await cloud.settle();
  assert.equal(status(desk), 'connected');
  assert.equal(connected(desk).account, account);
  assert.equal(fs.existsSync(vaultFile(desk.folder)), true);
  await desk.service.close();
});

test('a sign-out still waiting for Kiln Cloud never clears a machine added meanwhile', async () => {
  const t = backend(), cloud = new TestCloud(t);
  const desk = await founder(cloud, t);
  let release: () => void = () => {}, held = false;
  cloud.gate = async name => { if (name === 'devices:retire' && !held) { held = true; await new Promise<void>(resolve => { release = resolve; }); } };
  const out = desk.service.signOut();
  assert.equal(status(desk), 'signedOut', 'signed out here at once');
  assert.equal(fs.existsSync(vaultFile(desk.folder)), false);
  await until(cloud, () => held, 'the removal to be on its way');
  await add(cloud, t, desk, 'Desk', 'grace');
  await until(cloud, () => status(desk) === 'connected', 'the new account’s machine to connect');
  release(); await out;
  cloud.gate = null;
  assert.equal(status(desk), 'connected');
  assert.equal(fs.existsSync(vaultFile(desk.folder)), true);
  assert.equal(((await table(t, 'devices')) as { status: string }[]).filter(d => d.status === 'revoked').length, 1, 'the old machine was removed');
  await desk.service.close();
});
