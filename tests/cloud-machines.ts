/**
 * Desktops for the Kiln Cloud service tests (cloud-service.test.ts, cloud-trust.test.ts): the real CloudService
 * (packages/cloud/service.ts) with a stand-in keyring, an inventory it is handed, a scripted fingerprint dialog, and a transport to
 * the real Convex functions on convex-test (tests/cloud-transport.ts). A test can hold back reads of the inventory (`hold`), set
 * the machine's clock off (`clockOffset`) and make the system browser fail to open (`browserFails`).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { approve, type Backend } from './cloud-fixture';
import type { TestCloud, TestTransport } from './cloud-transport';
import { CloudService, type CloudConfig, type CloudOptions, type TrustCheck } from '../packages/cloud/service';
import type { RecoveryIO } from '../packages/cloud/lifecycle';
import { connectionKey, type SecretBox } from '../packages/cloud/vault';
import type { LocalInventory } from '../packages/cloud/schemas';
import type { FactSource } from '../packages/cloud/remote-inventory';
import type { CloudState } from '../packages/cloud/view';

export const CONFIG = { convexUrl: 'https://kiln-test.convex.cloud', accountUrl: 'https://account.kiln.test' };
export const digest = (seed: string) => seed.repeat(64).slice(0, 64);
export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const vaultFile = (folder: string, config: CloudConfig = CONFIG) => path.join(folder, `device-${connectionKey(config)}.bin`);
export const linksFile = (folder: string, config: CloudConfig = CONFIG) => path.join(folder, `links-${connectionKey(config)}.json`);
export const settingsFile = (folder: string, config: CloudConfig = CONFIG) => path.join(folder, `settings-${connectionKey(config)}.json`);

/** A stand-in for the OS keyring: real AES-GCM under a key that lives only in this test process. `locked` mimics a locked keyring. */
export type TestBox = SecretBox & { reads: number; locked: boolean; key: Buffer };
export function testBox(key = randomBytes(32)): TestBox {
  return {
    reads: 0, locked: false, key,
    unavailable() { return this.locked ? 'The keyring is locked.' : null; },
    encrypt(text) { const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, iv); const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), body]); },
    decrypt(data) { this.reads++; const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12)); decipher.setAuthTag(data.subarray(12, 28)); return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8'); },
  };
}

export type Machine = {
  service: CloudService; folder: string; box: TestBox; urls: string[]; local: LocalInventory; transport: () => TestTransport | undefined;
  /** Every approval dialog shown, and how the next ones are answered (a function may wait). `joined`: names from join notices; `asked`: codes from notices about waiting machines. */
  joined: string[]; asked: string[]; checks: TrustCheck[]; /** What the dialog that turns approval off listed, each time. */ opened: string[][]; answer: boolean | ((check: TrustCheck) => Promise<boolean>);
  /** While set, reads of the local inventory wait for it, then answer with `local` as it is then. `reading`: reads waiting. */
  hold: Promise<void> | null; reading: number;
  /** Added to the real time for this machine's clock. */
  clockOffset: number;
  /** The system browser can't be opened. */
  browserFails: boolean;
  /** The native recovery dialogs (apps/desktop/recovery-dialogs.ts), scripted by recovery tests; unset ones fail. */
  io: RecoveryIO;
  restart(): Machine;
};
export function machine(cloud: TestCloud | null, local: LocalInventory, options: { config?: CloudConfig | null; box?: TestBox; folder?: string; io?: RecoveryIO; /** The service's change notices, as the desktop main process receives them. */ onChange?: () => void; requestFacts?: () => FactSource[] | null; canReport?: CloudOptions['canReport']; timing?: CloudOptions['timing'] } = {}): Machine {
  const folder = options.folder ?? fs.mkdtempSync(path.join(process.env.KILN_TEST_TMP ?? os.tmpdir(), 'kiln-cloud-'));
  const made: TestTransport[] = [];
  const config = options.config === undefined ? CONFIG : options.config;
  const self: Machine = {
    folder, box: options.box ?? testBox(), urls: [], local, joined: [], asked: [], checks: [], opened: [], answer: true, hold: null, reading: 0, clockOffset: 0, browserFails: false, io: options.io ?? {},
    transport: () => made.at(-1),
    service: undefined as never,
    restart() { void self.service.close(); return machine(cloud, self.local, { config, box: self.box, folder, io: self.io, onChange: options.onChange, requestFacts: options.requestFacts, canReport: options.canReport, timing: options.timing }); },
  };
  self.service = new CloudService({
    config, folder, box: self.box, onChange: options.onChange, requestFacts: options.requestFacts, canReport: options.canReport,
    transport: url => { if (!cloud) throw new Error('no network in this test'); const t = cloud.factory(url) as TestTransport; made.push(t); return t; },
    openUrl: async url => { if (self.browserFails) throw new Error('No browser could be opened.'); self.urls.push(url); },
    localInventory: async () => {
      self.reading++;
      try { while (self.hold) await self.hold; } finally { self.reading--; }
      return self.local;
    },
    onJoined: ({ name }) => { self.joined.push(name); },
    onWaiting: ({ code }) => { self.asked.push(code); },
    confirmOpen: async codes => { self.opened.push(codes); return self.answer !== false; },
    confirmTrust: async check => { self.checks.push(check); return typeof self.answer === 'function' ? self.answer(check) : self.answer; },
    saveRecoveryFile: file => self.io.saveRecoveryFile ? self.io.saveRecoveryFile(file) : Promise.reject(new Error('no save dialog in this test')),
    chooseRecoveryFile: () => self.io.chooseRecoveryFile ? self.io.chooseRecoveryFile() : Promise.reject(new Error('no open dialog in this test')),
    confirmFreshStart: info => self.io.confirmFreshStart ? self.io.confirmFreshStart(info) : Promise.resolve(false),
    platform: 'linux', appVersion: '0.26.0', now: () => Date.now() + self.clockOffset,
    timing: { pollMs: 5, heartbeatMs: 3_600_000, publishDelayMs: 5, retryMs: 20, maxRetryMs: 150, syncRetryMs: 30, noticeMs: 1500, ...options.timing },
  });
  return self;
}
export async function until(cloud: TestCloud, check: () => boolean | Promise<boolean>, what: string, ms = 4000, detail?: () => string) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await cloud.settle(1); }
  assert.fail(`timed out waiting for ${what}${detail ? `: ${detail()}` : ''}`);
}
/** Kiln 0.31 reads the settings it knows and writes only those. Another file beside them stays. */
export function runOn031(m: Machine) {
  const known = ['schemaVersion', 'guided', 'name', 'sharing', 'removalPending', 'inventoryGeneration', 'sharedDigest', 'sharedKeyGeneration', 'sharedChoice', 'enrollment'];
  const saved = JSON.parse(fs.readFileSync(settingsFile(m.folder), 'utf8'));
  assert.deepEqual(Object.keys(saved).filter(key => !known.includes(key)), ['links'], 'only the mark is lost on 0.31');
  fs.writeFileSync(settingsFile(m.folder), JSON.stringify({ ...saved, links: undefined }));
}
export const status = (m: Machine) => m.service.state().status;
export type Connected = Extract<CloudState, { status: 'connected' }>;
export const connected = (m: Machine) => { const s = m.service.state(); assert.equal(s.status, 'connected', `expected connected, got ${JSON.stringify(s).slice(0, 300)}`); return s as Connected; };
export const selfId = (m: Machine) => connected(m).machines.find(x => x.self)!.id;
export const keyIdOf = (m: Machine) => (m.service.state() as { keyId: string }).keyId;
/** Another machine as `m` lists it. */
export const other = (m: Machine, id: string) => connected(m).machines.find(x => x.id === id);
export const waiting = (m: Machine) => connected(m).machines.filter(x => x.status === 'pending');

/**
 * Shares as the dialog does: reads the preview, then sends the choice with its token. Names and locations must be ones the
 * preview lists.
 */
export async function share(m: Machine, choice: { locations: string[]; skills?: string[]; excluded?: string[]; later?: boolean }) {
  const preview = await m.service.preview();
  return m.service.share({ enabled: true, ...choice, token: preview.token });
}
/** Holds back this machine's inventory reads until the returned function is called. */
export function holdReads(m: Machine) {
  let release!: () => void;
  m.hold = new Promise<void>(resolve => { release = () => { m.hold = null; resolve(); }; });
  return release;
}

/** Adds a machine as `subject`: starts in Kiln, approves on the "account site" with the code Kiln shows, waits for Kiln to redeem. */
export async function add(cloud: TestCloud, t: Backend, m: Machine, name: string, subject: string) {
  const state = await m.service.enroll({ name });
  assert.equal(state.status, 'enrolling');
  const request = new URL(m.urls.at(-1)!).searchParams.get('request')!;
  const approval = await approve(t, subject, { request, code: (state as { code: string }).code });
  assert.equal(approval.ok, true);
  await until(cloud, () => ['connected', 'pending'].includes(status(m)), `${name} to finish enrolling`);
}
/** A first machine, "Desk", which makes the library. */
export async function founder(cloud: TestCloud, t: Backend, options: Parameters<typeof machine>[2] = {}) {
  const desk = machine(cloud, deskLocal(), options); desk.service.start();
  await add(cloud, t, desk, 'Desk', 'ada');
  await until(cloud, () => status(desk) === 'connected' && connected(desk).ready, 'the founder to hold the library key');
  return desk;
}
/** Another machine signs in to the founder's account. */
export async function joins(cloud: TestCloud, t: Backend, name: string, scope = '2') {
  const m = machine(cloud, { ...laptopLocal(), scope: digest(scope) }); m.service.start();
  await add(cloud, t, m, name, 'ada');
  return m;
}
/** `newcomer` signed in to the same account: `host` (any linked machine that is running) links it without anybody confirming. */
export async function admit(cloud: TestCloud, host: Machine, newcomer: Machine) {
  const key = keyIdOf(newcomer), asked = [host, newcomer].map(m => m.checks.length);
  await until(cloud, () => status(newcomer) === 'connected' && connected(newcomer).ready, 'the new machine to be linked', 4000, () => JSON.stringify([host, newcomer].map(m => m.service.state())).slice(0, 600));
  await until(cloud, () => status(host) === 'connected' && connected(host).machines.some(m => m.status === 'trusted' && m.keyId === key), 'the other machine to list it');
  assert.deepEqual([host, newcomer].map(m => m.checks.length), asked, 'nobody was asked to compare anything');
}
/** In an account that requires approval: `host` approves `newcomer` after comparing its code, and the newcomer needs no step. */
export async function approveJoin(cloud: TestCloud, host: Machine, newcomer: Machine) {
  const key = keyIdOf(newcomer), asked = newcomer.checks.length;
  await until(cloud, () => status(host) === 'connected' && connected(host).ready && connected(host).machines.some(m => m.status === 'pending' && m.keyId === key), 'the waiting machine to show up');
  const waiting = connected(host).machines.find(m => m.status === 'pending' && m.keyId === key)!;
  assert.equal(waiting.code, (newcomer.service.state() as Extract<CloudState, { status: 'pending' }>).code, 'both screens show the same code');
  await host.service.trust({ deviceId: waiting.id });
  assert.deepEqual(host.checks.at(-1), { kind: 'admit', keyId: key, code: waiting.code, addedAt: waiting.addedAt, selfKeyId: keyIdOf(host) });
  await until(cloud, () => status(newcomer) === 'connected' && connected(newcomer).ready, 'the new machine to use the library key', 4000, () => JSON.stringify(newcomer.service.state()).slice(0, 400));
  assert.equal(newcomer.checks.length, asked, 'the new machine confirms nothing');
}

const item = { review: uuid(1), deploy: uuid(2), notes: uuid(3), translate: uuid(4), extra: uuid(5) };
export const LIBRARY = 'c'.repeat(32);
export const deskLocal = (): LocalInventory => ({
  scope: digest('1'), library: LIBRARY, locations: ['agents', 'claude'],
  copies: [
    { item: item.review, name: 'review', title: 'Code review', location: 'agents', state: 'installed', digest: digest('a'), approved: digest('a') },
    { item: item.review, name: 'review', title: 'Code review', location: 'claude', state: 'installed', digest: digest('a'), approved: digest('a') },
    { item: item.deploy, name: 'deploy', title: 'Deploy checklist', location: 'agents', state: 'changed', digest: digest('e'), approved: digest('d') },
    { item: item.notes, name: 'private-notes', title: 'Private notes', location: 'agents', state: 'installed', digest: digest('9'), approved: digest('9') },
  ],
  skills: [{ item: item.review, name: 'review', title: 'Code review', approved: digest('a') }, { item: item.deploy, name: 'deploy', title: 'Deploy checklist', approved: digest('d') }, { item: item.notes, name: 'private-notes', title: 'Private notes', approved: digest('9') }],
});
export const laptopLocal = (): LocalInventory => ({
  scope: digest('2'), library: LIBRARY, locations: ['agents'],
  copies: [
    { item: item.review, name: 'review', title: 'Code review', location: 'agents', state: 'installed', digest: digest('a'), approved: digest('a') },
    { item: item.deploy, name: 'deploy', title: 'Deploy checklist', location: 'agents', state: 'installed', digest: digest('c'), approved: digest('c') },
    { item: item.translate, name: 'translate', title: 'Translate docs', location: 'agents', state: 'external', digest: digest('f'), approved: null },
  ],
  skills: [{ item: item.review, name: 'review', title: 'Code review', approved: digest('a') }, { item: item.deploy, name: 'deploy', title: 'Deploy checklist', approved: digest('c') }],
});
export const extraCopy = (): LocalInventory['copies'][number] => ({ item: item.extra, name: 'new-skill', title: 'New skill', location: 'agents', state: 'installed', digest: digest('b'), approved: digest('b') });
