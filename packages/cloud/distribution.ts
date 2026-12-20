/**
 * Guided sync intent only. Approved skill content travels through ReleaseClient. This client has
 * no worker, command or renderer API. Reads verify the entire map before exposing any rule.
 */
import { createPrivateKey, randomBytes, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { canonical, isBase64UrlOf, sha256Hex, toBase64Url, utf8 } from '../protocol/cloud';
import {
  DISTRIBUTION_LIMITS, DISTRIBUTION_PROTOCOL, distributionAad, distributionDigest, distributionHead,
  distributionKeyAad, distributionKeyCheck, distributionKeyStatement, distributionStatement,
  validDistributionSeal, validDistributionWrite, verifyDistribution, type DistributionWrite,
} from '../protocol/distribution';
import { isHex64, WRAPPED_KEY_BYTES } from '../protocol/releases';
import { atomicWrite, noLinks, withLock } from '../storage/files';
import { decryptPayload, encryptPayload, type KeyPair } from './crypto';
import type { LibraryAccess } from './lifecycle';
import { signerAccepted } from './releases';
import type { SyncDeps } from './sync';
import { cloudErrorCode, type CloudTransport } from './transport';
import { connectionKey } from './vault';

export type DistributionRule = {
  scope: 'core' | 'selected' | 'removed';
  included: string[];
  excluded: string[];
  pending: boolean;
  variants: Record<string, { base: string; revision: string }>;
};
export type DistributionMap = Record<string, DistributionRule>;
/** `by`: the machine that signed this version of the whole map. */
export type DistributionSnapshot = { version: number; rules: DistributionMap; by: string | null };

const errors = {
  NOT_CONNECTED: 'Connect this machine to Kiln Cloud first.',
  PREVIEW_STALE: 'The Kiln Cloud connection changed. Check sync choices again.',
  NO_KEY: 'Wait for this machine to finish opening the library key.',
  CONFLICT: 'Sync choices changed. Review the latest choices and try again.',
  EXPIRED: 'Cloud access changed. Check sync choices again.',
  INVALID_INPUT: 'These sync choices are invalid. Review them and try again.',
  LIMIT_REACHED: 'There are too many sync choices to save together.',
  UNVERIFIED: 'Kiln couldn’t verify the sync choices for this library.',
  ROLLBACK: 'Kiln Cloud returned older or conflicting sync choices. Sync has stopped.',
  LOCAL_STORAGE: 'Kiln couldn’t verify the saved sync version on this machine. Check local storage.',
  PAYMENT_REQUIRED: 'Your account doesn’t currently have access to this Cloud operation.',
  PAUSED: 'Kiln Cloud uploads are paused. Try again later.',
  RATE_LIMITED: 'Too many changes. Wait a minute and try again.',
  DEVICE_REVOKED: 'This machine has been removed from Kiln Cloud.',
  DEVICE_NOT_TRUSTED: 'Verify this machine before syncing.',
  UNAUTHENTICATED: 'Connect this machine to Kiln Cloud again.',
  INVALID_SIGNATURE: 'Kiln couldn’t verify the signature on these sync choices.',
  UNAVAILABLE: 'Kiln couldn’t reach the sync choices. Try again when connected.',
};
type Code = keyof typeof errors;
class DistributionError extends Error {
  constructor(readonly code: Code) { super(errors[code]); }
}
function fail(code: Code): never { throw new DistributionError(code); }
/** Never expose server diagnostics, Zod data, crypto errors or local paths. */
function safeError(error: unknown): DistributionError {
  if (error instanceof DistributionError) return error;
  const code = cloudErrorCode(error);
  return new DistributionError(code && Object.hasOwn(errors, code) ? code as Code : 'UNAVAILABLE');
}

const digest = z.string().regex(/^[a-f0-9]{64}$/), id = z.string().regex(/^[a-z0-9]{10,64}$/);
const itemId = z.string().regex(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
const positive = z.number().int().positive(), count = z.number().int().nonnegative();
const machines = z.array(id).max(DISTRIBUTION_LIMITS.devices);
const rule = z.strictObject({
  scope: z.enum(['core', 'selected', 'removed']), included: machines, excluded: machines, pending: z.boolean(),
  variants: z.record(id, z.strictObject({ base: digest, revision: digest })),
}).refine(r => (!r.pending || r.scope === 'core') && Object.keys(r.variants).length <= DISTRIBUTION_LIMITS.devices
  && new Set([...r.included, ...r.excluded]).size === r.included.length + r.excluded.length);
const plain = z.strictObject({ protocol: z.literal(DISTRIBUTION_PROTOCOL), rules: z.record(itemId, rule) });
const signed = z.strictObject({
  protocol: z.number(), accountId: id, libraryId: digest, libraryFrom: positive, keyGeneration: positive, by: id,
  uploadsSince: count, version: positive, previous: digest.nullable(), value: digest, keyCheck: digest,
});
const signature = z.string().max(86), signingKey = z.string().max(43);
const served = z.strictObject({
  accountId: id, libraryId: digest, libraryFrom: positive, keyGeneration: positive,
  rotationNeeded: z.boolean(), uploadsSince: count, canPublish: z.boolean(), paused: z.boolean(),
  record: z.strictObject({
    write: signed, signature, signingKey, sealed: z.string().max(DISTRIBUTION_LIMITS.sealedChars),
    keys: z.array(z.strictObject({ keyGeneration: positive, by: id, signingKey, signature, wrapped: z.string().max(80) }))
      .min(1).max(DISTRIBUTION_LIMITS.keptKeyGenerations),
  }).nullable(),
});
type Served = z.infer<typeof served>;
type Session = { accountId: string; deviceId: string; deployment: string; identity: string; transport: CloudTransport };
type Base = Omit<Served, 'record'> & { version: number; head: string | null; session: Session };

function signatureOf(pair: KeyPair, bytes: Uint8Array) {
  const key = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: pair.d, x: pair.x }, format: 'jwk' });
  return sign(null, bytes, key).toString('base64url');
}

function wrapKey(access: LibraryAccess, write: DistributionWrite, contentKey: Uint8Array, generation: number) {
  const { deviceId, signing } = access.device(), key = access.keys(generation);
  if (!key?.encrypt || access.keyGeneration() !== generation) return fail('NO_KEY');
  const wrapped = encryptPayload(key.key, contentKey, distributionKeyAad(write, generation, deviceId));
  return { wrapped, signature: signatureOf(signing, distributionKeyStatement(write, generation, deviceId, wrapped)) };
}

function openRecord(access: LibraryAccess, state: Served, record: NonNullable<Served['record']>) {
  const trust = access.trust(), w = record.write;
  if (!validDistributionWrite(w) || w.accountId !== trust.accountId || w.libraryId !== state.libraryId
    || w.libraryFrom !== state.libraryFrom || w.keyGeneration > state.keyGeneration
    || !validDistributionSeal(record.sealed, w.value)
    || !verifyDistribution(record.signingKey, distributionStatement(w), record.signature)) return fail('UNVERIFIED');

  // A later trusted wrap vouches for the exact signed record to a new machine that never knew its
  // author. A changed pinned key or a signature after the author's removal can never be vouched for.
  const known = trust.pins.some(p => p.deviceId === w.by) || trust.removed.some(r => r.signingKey === record.signingKey);
  if (known && !signerAccepted(trust, w.by, record.signingKey, w.keyGeneration)) return fail('UNVERIFIED');
  const generations = new Set<number>();
  for (const k of record.keys) {
    if (k.keyGeneration < w.keyGeneration || k.keyGeneration > state.keyGeneration || generations.has(k.keyGeneration)
      || !isBase64UrlOf(k.wrapped, WRAPPED_KEY_BYTES)
      || !verifyDistribution(k.signingKey, distributionKeyStatement(w, k.keyGeneration, k.by, k.wrapped), k.signature)) return fail('UNVERIFIED');
    generations.add(k.keyGeneration);
  }
  for (const k of record.keys.sort((a, b) => b.keyGeneration - a.keyGeneration)) {
    if (!signerAccepted(trust, k.by, k.signingKey, k.keyGeneration)) continue;
    const key = access.keys(k.keyGeneration);
    if (!key) continue;
    try {
      const contentKey = decryptPayload(key.key, k.wrapped, distributionKeyAad(w, k.keyGeneration, k.by));
      if (contentKey.length !== 32 || distributionKeyCheck(w, contentKey) !== w.keyCheck) return fail('UNVERIFIED');
      const bytes = decryptPayload(toBase64Url(contentKey), record.sealed, distributionAad(w));
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const parsed = plain.parse(JSON.parse(text));
      if (Object.keys(parsed.rules).length > DISTRIBUTION_LIMITS.skills || canonical(parsed) !== text) return fail('UNVERIFIED');
      return { rules: parsed.rules, contentKey, wrappedThrough: k.keyGeneration };
    } catch { return fail('UNVERIFIED'); }
  }
  return fail('UNVERIFIED');
}

const memory = z.strictObject({
  libraryFrom: positive, keyGeneration: positive,
  heads: z.record(digest, z.strictObject({ version: positive, head: digest, observedAtGeneration: positive })),
});
/** Only opaque version marks persist. Check the exact base again under lock before sending any
 * write. An unreadable file is never mistaken for a new machine. A reset retires all marks together. */
function checkMemory(folder: string, base: Base, action: 'beforeWrite' | { previous: string | null; writtenAtGeneration: number }) {
  const { session, libraryId, libraryFrom, keyGeneration, version, head } = base;
  const file = path.join(folder, `distribution-${session.deployment}-${sha256Hex(session.accountId).slice(0, 32)}.json`);
  try {
    noLinks(file);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    withLock(folder, () => {
      let data: z.infer<typeof memory> | undefined;
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 16_384) return fail('LOCAL_STORAGE');
        data = memory.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return fail('LOCAL_STORAGE'); }
      const heads = data?.libraryFrom === libraryFrom ? data.heads : {};
      const old = heads[libraryId];
      if (action === 'beforeWrite') {
        if (!data) return fail('LOCAL_STORAGE');
        if (libraryFrom !== data.libraryFrom || keyGeneration !== data.keyGeneration
          || version !== (old?.version ?? 0) || head !== (old?.head ?? null)) return fail('CONFLICT');
        return;
      }
      if (data && (libraryFrom < data.libraryFrom || keyGeneration < data.keyGeneration
        || (libraryFrom > data.libraryFrom && libraryFrom <= data.keyGeneration))) return fail('ROLLBACK');
      if (old && (version < old.version || (version === old.version && head !== old.head)
        || (version === old.version + 1 && action.previous !== old.head)
        || (version > old.version && action.writtenAtGeneration < old.observedAtGeneration))) return fail('ROLLBACK');
      if (data?.keyGeneration === keyGeneration && (old?.version ?? 0) === version && (!old || old.observedAtGeneration === keyGeneration)) return;
      if (head) heads[libraryId] = { version, head, observedAtGeneration: keyGeneration };
      atomicWrite(file, JSON.stringify({ libraryFrom, keyGeneration, heads }));
      try { fs.chmodSync(file, 0o600); } catch { /* The folder ACL applies on Windows. */ }
    });
  } catch (error) { if (error instanceof DistributionError) throw error; fail('LOCAL_STORAGE'); }
}

export class DistributionClient {
  private bases = new Map<string, Base>();
  constructor(private deps: Pick<SyncDeps, 'cloud' | 'folder'>) {}

  private session(expected?: Session, generation?: number) {
    const owner = this.deps.cloud.ownerSession(), access = this.deps.cloud.libraryAccess();
    if (!owner || !access) return fail(expected ? 'PREVIEW_STALE' : 'NOT_CONNECTED');
    const { accountId, deviceId, signing } = access.device(), trust = access.trust();
    if (accountId !== owner.accountId || deviceId !== owner.deviceId || owner.session === undefined || trust.accountId !== accountId
      || !trust.pins.some(p => p.deviceId === deviceId && p.signingKey === signing.x)) return fail('PREVIEW_STALE');
    const deployment = connectionKey(owner), transport = owner.transport;
    const identity = JSON.stringify([deployment, accountId, deviceId, signing.x, owner.session]);
    if (expected && (expected.identity !== identity || expected.transport !== transport)) return fail('PREVIEW_STALE');
    if (generation !== undefined && generation !== access.keyGeneration()) return fail('PREVIEW_STALE');
    return { session: { accountId, deviceId, deployment, transport, identity }, access };
  }

  /** Invalidations carry no authority. The owner must call read again before using any choice. */
  /** `changed` gets the version the server announced, unverified: only a hint to read the signed assignments again. */
  watch(libraryId: string, changed: (announced?: number) => void): () => void {
    try {
      if (!isHex64(libraryId)) return fail('INVALID_INPUT');
      const { session } = this.session();
      let active = true;
      const invalidate = (value?: unknown) => {
        if (!active) return;
        try { this.session(session); } catch { return; }
        const announced = (value as { version?: unknown } | null)?.version;
        changed(typeof announced === 'number' ? announced : undefined);
      };
      const stop = session.transport.watch('distribution:version', { libraryId }, invalidate, invalidate);
      return () => { active = false; stop(); };
    } catch (error) { throw safeError(error); }
  }

  async read(libraryId: string): Promise<DistributionSnapshot> {
    try {
      if (!isHex64(libraryId)) return fail('INVALID_INPUT');
      const { session } = this.session();
      const raw = await session.transport.query('distribution:current', { libraryId });
      const { access } = this.session(session);
      const parsed = served.safeParse(raw);
      if (!parsed.success) return fail('UNVERIFIED');
      const state = parsed.data, { record, ...fields } = state;
      if (state.accountId !== session.accountId || state.libraryId !== libraryId || state.libraryFrom > state.keyGeneration) return fail('UNVERIFIED');
      const epoch = access.provenance().libraryFrom;
      if (epoch !== undefined && epoch !== state.libraryFrom) return fail('ROLLBACK');
      if (epoch === undefined && state.libraryFrom > 1) return fail('NO_KEY');
      if (state.keyGeneration !== access.keyGeneration() || !access.keys(state.keyGeneration)) return fail('NO_KEY');
      const opened = record && openRecord(access, state, record);
      const base: Base = { ...fields, session, version: record?.write.version ?? 0, head: record ? distributionHead(record.write) : null };
      const observed = { previous: record?.write.previous ?? null, writtenAtGeneration: record?.write.keyGeneration ?? state.keyGeneration };
      checkMemory(this.deps.folder, base, observed);
      if (record && opened && opened.wrappedThrough < state.keyGeneration && !state.rotationNeeded
        && state.canPublish && !state.paused && access.keys(state.keyGeneration)?.encrypt) {
        const key = wrapKey(access, record.write, opened.contentKey, state.keyGeneration);
        const result = await session.transport.mutation('distribution:rewrap', { libraryId, keyGeneration: state.keyGeneration, head: base.head, key });
        this.session(session, state.keyGeneration);
        if (!z.strictObject({ head: z.literal(base.head) }).safeParse(result).success) return fail('UNVERIFIED');
        checkMemory(this.deps.folder, base, observed);
      }
      this.bases.set(libraryId, base);
      return { version: base.version, rules: opened?.rules ?? {}, by: opened ? record!.write.by : null };
    } catch (error) { throw safeError(error); }
  }

  async write(libraryId: string, expectedVersion: number, rules: DistributionMap): Promise<DistributionSnapshot> {
    try {
      if (!isHex64(libraryId) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) return fail('INVALID_INPUT');
      const { session } = this.session();
      // Strict validation makes a private copy before the first await, so a caller cannot change what is signed.
      if (rules && Object.keys(rules).length > DISTRIBUTION_LIMITS.skills) return fail('LIMIT_REACHED');
      const parsed = plain.safeParse({ protocol: DISTRIBUTION_PROTOCOL, rules });
      if (!parsed.success) return fail('INVALID_INPUT');
      const bytes = utf8(canonical(parsed.data));
      if (Math.ceil((bytes.length + 28) * 4 / 3) > DISTRIBUTION_LIMITS.sealedChars) return fail('LIMIT_REACHED');
      if (!this.bases.has(libraryId)) await this.read(libraryId);
      const base = this.bases.get(libraryId)!;
      const { access } = this.session(session);
      if (base.session.identity !== session.identity || base.session.transport !== session.transport) return fail('PREVIEW_STALE');
      if (base.version !== expectedVersion) return fail('CONFLICT');
      if (!base.canPublish) return fail('PAYMENT_REQUIRED');
      if (base.paused) return fail('PAUSED');
      if (base.rotationNeeded || access.keyGeneration() !== base.keyGeneration) return fail('NO_KEY');
      checkMemory(this.deps.folder, base, 'beforeWrite');
      const { accountId, libraryFrom, keyGeneration, uploadsSince } = base;
      const scope = {
        protocol: DISTRIBUTION_PROTOCOL, accountId, libraryId, libraryFrom, keyGeneration, by: session.deviceId,
        uploadsSince, version: expectedVersion + 1, previous: base.head,
      };
      const contentKey = randomBytes(32);
      const sealed = encryptPayload(toBase64Url(contentKey), bytes, distributionAad(scope));
      const write = { ...scope, value: distributionDigest(sealed), keyCheck: distributionKeyCheck(scope, contentKey) };
      if (!validDistributionWrite(write)) return fail('INVALID_INPUT');
      const signature = signatureOf(access.device().signing, distributionStatement(write));
      const key = wrapKey(access, write, contentKey, keyGeneration);
      const result = await session.transport.mutation('distribution:set', { write, signature, sealed, key });
      this.session(session, keyGeneration);
      const head = distributionHead(write);
      if (!z.strictObject({ head: z.literal(head), version: z.literal(write.version) }).safeParse(result).success) return fail('UNVERIFIED');
      const next = { ...base, version: write.version, head };
      checkMemory(this.deps.folder, next, { previous: write.previous, writtenAtGeneration: keyGeneration });
      this.bases.set(libraryId, next);
      return { version: write.version, rules: parsed.data.rules, by: session.deviceId };
    } catch (error) { throw safeError(error); }
  }
}
