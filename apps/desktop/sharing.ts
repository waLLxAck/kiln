/**
 * Guest share links in the desktop's main process (docs/KILN_CLOUD_SHARING.md). The renderer asks for a few fixed actions
 * (`share.*`, routed by main.ts for the main window only); it never gets a link's secrets, a device session or a generic way to
 * reach Kiln Cloud.
 *
 * Sending: `share.preview` shows exactly one locally approved revision as the bundle checks see it (cloudLocal.previewFreeze), with
 * the details that go with it and the account that will own the link, and answers a consent token. `share.create` needs the token,
 * the person's choices and `confirm: true`; it freezes exactly that revision (cloudLocal.freeze, under the library lock), keeps only
 * what a guest needs (title, description, tags, licence, a web source if the person keeps it, SKILL.md and its files), seals it
 * under fresh secrets (packages/cloud/sharing.ts), and copies the link to the clipboard here. The link is kept in memory for "Copy
 * again"; never on disk, never in a log, never sent to the renderer.
 *
 * Everything the sending side keeps belongs to one Kiln Cloud session (deployment, account, device and connection) and one library
 * instance: consent, the work of making a link, links kept for "Copy again". When the session or the library changes, all of it is
 * dropped at once; work under way stops before its next step (freeze, reserving room, every part, finishing, the clipboard), and
 * an answer that arrives later never brings anything back. The notes this machine keeps about its links (title, masked recipient)
 * are filed under the deployment, account and device that made them.
 *
 * Receiving: `share.inspect` (text the person typed or pasted) and `share.fromClipboard` read a link without any network. Only an
 * explicit `share.open` reaches Kiln Cloud, and only the deployment this build is configured for, whatever host a link names. No
 * sign-in is involved. The snapshot is checked end to end (packages/cloud/share-guest.ts) and previewed, with any share link inside
 * it hidden. `share.save` saves it once, as a new unapproved draft with a fresh ID in "Shared with me", into the library it was
 * previewed in: nothing is approved, installed, run, published or replaced, and a skill holding a share link is never saved.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import type { CloudConfig } from '../../packages/cloud/origins.mjs';
import { connectionKey } from '../../packages/cloud/vault';
import { createShare, listShares, ownerPut, revokeShare, shareSettings, ShareError, type OwnerPut, type OwnerSession } from '../../packages/cloud/sharing';
import { GuestLink, ShareGuestError, guestCallError, guestFileError, type GuestApi } from '../../packages/cloud/share-guest';
import {
  SHARE_LIMITS, decodeSharedSkill, holdsShareSecret, maskShareEmail, normaliseShareEmail, parseShareLink, shareSiteUrl, shareableSource,
  withoutShareLinks, SHARE_LINK_PATTERN, type SharedSkill,
} from '../../packages/protocol/shares';
import { fileProblems, invocationOf, nonportableReason, reviewFiles, scanFindings, codeUnitOrder, privateMaterial, withoutPrivateMaterial } from '../../packages/domain/portable';
import { readJson, writeJson } from '../../packages/storage/files';

export { convexGuestApi } from '../../packages/cloud/share-guest';
export const SHARED_COLLECTION = 'Shared with me';
const TOKEN_TTL_MS = 15 * 60_000;
const INCOMING_TTL_MS = 60 * 60_000;
const NOTES_TTL_MS = 60 * 24 * 60 * 60_000;
const TEXT_PREVIEW_BYTES = 256 * 1024;
const STALE = 'Kiln Cloud or the library changed while the link was being made. Nothing was shared. Open Share again.';
const LINK_INSIDE = 'This skill holds a private Kiln share link (in SKILL.md, a file or its details). Anyone who opened this skill would get that other skill too. Remove the link, approve that revision, then share.';
const NOT_OPEN = 'This shared skill is no longer open here. Paste the link again.';

export class SharingError extends Error { constructor(readonly code: string, message: string) { super(message); this.name = 'SharingError'; } }
const refuse = (code: string, message: string): never => { throw new SharingError(code, message); };

/** This machine's Kiln Cloud session while connected (CloudService `ownerSession`): who, on which deployment, in which connection. */
export type SharingOwner = CloudConfig & {
  transport: OwnerSession['transport']; token: () => Promise<string | null>;
  accountId: string; deviceId: string; accountHint: string;
  /** Changes whenever the machine connects again, signs out or is removed. */
  session: number | string;
};

/** What the main process gives this module. Every way out is here, so tests run it without Electron. */
export type SharingDeps = {
  /** The backend worker's RPC (`cloudLocal.*`, `items.create`, `items.revision`). */
  rpc: (method: string, args: unknown) => Promise<unknown>;
  /** This build's Kiln Cloud deployment, or null when it has none. */
  config: () => CloudConfig | null;
  /** This machine's device session while connected, or null. */
  owner: () => SharingOwner | null;
  /** Unauthenticated calls to the configured deployment, for guests. */
  guest: (convexUrl: string, siteUrl: string) => GuestApi;
  put?: (siteUrl: string) => OwnerPut;
  /** The library in use (its folder), for binding consent and received skills. main.ts also calls `libraryChanged`. */
  library: () => string;
  clipboard: { writeText(text: string): Promise<void> | void; readText(): Promise<string> | string };
  /** Asks the person for a .kilnskill file; null when they cancel. */
  chooseFile?: () => Promise<string | null>;
  /** Kiln's own notes about links this machine made (title, recipient hint): never a link or a secret. */
  notesFile: string;
  log?: (event: string, fields?: Record<string, unknown>) => void;
  now?: () => number;
};

/** The session owner state belongs to: compared by identity and by the connection object itself. */
type Binding = { key: string; transport: unknown };
/** What a piece of work started under: if any of it changed, the work stops and its answer is dropped. */
type Work = { ownerEpoch: number; libraryEpoch: number; library: string };
type Consent = Work & {
  itemId: string; revision: string; digest: string; metadata: string; owner: Binding | null; session: string; expiresAt: number; title: string;
};
type Kept = { link: string; owner: string; libraryEpoch: number };
type Incoming = {
  handle: string; from: 'link' | 'file'; guest: GuestLink | null; host: string; deployment: string | null; timer?: NodeJS.Timeout;
  skill: SharedSkill | null; expiresAt: number | null; restricted: boolean; createdAt: number;
  libraryEpoch: number; library: string | null; busy: boolean; closed: boolean;
};
const noteSchema = z.object({ title: z.string().max(200), recipient: z.string().max(260).nullable(), createdAt: z.number() });
const shareIdPattern = /^[A-Za-z0-9]{10,64}$/;
const notesSchema = z.object({ schemaVersion: z.literal(2), owners: z.record(z.string().regex(/^[a-f0-9]{32}$/), z.record(z.string().regex(shareIdPattern), noteSchema)) });
type Notes = z.infer<typeof notesSchema>;

const idSchema = z.string().uuid(), hashSchema = z.string().regex(/^[a-f0-9]{64}$/), handleSchema = z.string().regex(/^[a-f0-9]{32}$/);
const shareIdSchema = z.string().regex(shareIdPattern);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const keyOf = (owner: SharingOwner) => JSON.stringify([connectionKey(owner), owner.accountId, owner.deviceId, String(owner.session)]);
const bindingOf = (owner: SharingOwner): Binding => ({ key: keyOf(owner), transport: owner.transport });
const sameBinding = (a: Binding | null, b: Binding | null) => a === b || Boolean(a && b && a.key === b.key && a.transport === b.transport);
/** Where this machine's notes about an owner's links are filed: deployment, account and device, not the connection. */
const notesKeyOf = (owner: SharingOwner) => sha256(`kiln-share-notes/3\n${connectionKey(owner)}\n${owner.accountId}\n${owner.deviceId}`).slice(0, 32);

export class Sharing {
  /** This app session: consent from an earlier run of Kiln never counts. */
  private readonly session = randomUUID();
  private consents = new Map<string, Consent>();
  /** Links made in this Kiln Cloud session and library, for "Copy again". Memory only. */
  private links = new Map<string, Kept>();
  private incoming = new Map<string, Incoming>();
  /** The Kiln Cloud session that consent, kept links and work under way belong to. */
  private bound: Binding | null = null;
  private ownerEpoch = 0;
  private libraryEpoch = 0;

  constructor(private deps: SharingDeps) {}
  private now() { return (this.deps.now ?? Date.now)(); }
  private log(event: string, fields?: Record<string, unknown>) { this.deps.log?.(event, fields); }

  async call(method: string, args: unknown): Promise<unknown> {
    this.expire();
    this.syncOwner();
    try { return await this.route(method, args); }
    catch (error) {
      // Kiln's own refusals keep their code; the message never holds a link or a secret.
      if (error instanceof ShareError || error instanceof ShareGuestError) throw new SharingError(error.code, error.message);
      throw error;
    }
  }
  private async route(method: string, args: unknown): Promise<unknown> {
    switch (method) {
      case 'share.preview': return this.preview(args);
      case 'share.create': return this.create(args);
      case 'share.cleanDraft': return this.cleanDraft(args);
      case 'share.copy': return await this.copy(args);
      case 'share.list': return this.list();
      case 'share.revoke': return this.revoke(args);
      case 'share.inspect': return this.inspect(z.object({ text: z.string().max(4000) }).parse(args).text);
      case 'share.fromClipboard': {
        const epoch = this.libraryEpoch;
        let text: string;
        try { text = await this.deps.clipboard.readText(); }
        catch { return refuse('UNAVAILABLE', 'Kiln couldn’t read the clipboard. Paste the link into the field instead.'); }
        if (this.libraryEpoch !== epoch) return refuse('NOT_FOUND', NOT_OPEN);
        return this.inspect(text.slice(0, 4000));
      }
      case 'share.importFile': return this.importFile();
      case 'share.open': return this.open(args);
      case 'share.requestCode': return this.requestCode(args);
      case 'share.verifyCode': return this.verifyCode(args);
      case 'share.save': return this.save(args);
      case 'share.discard': { const { handle } = z.object({ handle: handleSchema }).parse(args); const entry = this.incoming.get(handle); if (entry) this.close(entry); return true; }
      default: return refuse('UNKNOWN_METHOD', 'Unknown sharing action.');
    }
  }

  /**
   * Kiln Cloud's state changed (main.ts calls this on every change). If this machine's session is no longer the one owner state
   * belongs to (signed out, another account or machine, connected again), all of it goes: consent, kept links, work under way.
   */
  ownerChanged() { this.syncOwner(); }
  /** Another library is being, or was, opened (main.ts, before and after attaching it). Nothing made for the previous one stays. */
  libraryChanged() {
    this.libraryEpoch++;
    this.consents.clear(); this.links.clear();
    for (const entry of [...this.incoming.values()]) this.close(entry);
  }
  private syncOwner() {
    const owner = this.deps.owner(), next = owner ? bindingOf(owner) : null;
    if (sameBinding(this.bound, next)) return;
    this.bound = next; this.ownerEpoch++;
    this.consents.clear(); this.links.clear();
  }
  private work(): Work { return { ownerEpoch: this.ownerEpoch, libraryEpoch: this.libraryEpoch, library: this.deps.library() }; }
  /** Whether work may go on: the same Kiln Cloud session and the same library instance as when it started. */
  private current(work: Work) {
    this.syncOwner();
    return work.ownerEpoch === this.ownerEpoch && work.libraryEpoch === this.libraryEpoch && work.library === this.deps.library();
  }
  private ownerCurrent(work: Work) { this.syncOwner(); return work.ownerEpoch === this.ownerEpoch; }

  /** Drops consent and received skills that are no longer needed, so nothing lingers in memory. */
  private expire() {
    const now = this.now();
    for (const [token, consent] of this.consents) if (consent.expiresAt <= now) this.consents.delete(token);
    for (const entry of [...this.incoming.values()]) if (now - entry.createdAt >= INCOMING_TTL_MS) this.close(entry);
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Sending

  private requireOwner(): SharingOwner {
    if (!this.deps.config()) return refuse('NOT_CONFIGURED', 'This copy of Kiln has no Kiln Cloud, so it can’t make share links.');
    return this.deps.owner() ?? refuse('NOT_CONNECTED', 'Connect this machine to Kiln Cloud first (Machines), then share.');
  }
  private sessionOf(owner: SharingOwner): OwnerSession {
    const config = this.deps.config();
    if (!config || connectionKey(owner) !== connectionKey(config)) return refuse('NOT_CONNECTED', STALE);
    const siteUrl = shareSiteUrl(owner.convexUrl, owner.httpUrl);
    if (!siteUrl) return refuse('NOT_CONFIGURED', 'This Kiln Cloud’s address isn’t one Kiln can upload shared skills to.');
    return { transport: owner.transport, token: owner.token, siteUrl, accountUrl: owner.accountUrl };
  }

  /** What would be shared, with a consent token for exactly that. Reaches Kiln Cloud only to read what this account may do. */
  private async preview(args: unknown) {
    const { itemId, revision } = z.strictObject({ itemId: idSchema, revision: hashSchema }).parse(args);
    // Captured before anything is awaited: an answer that arrives for another session or library mints nothing.
    const work = this.work(), owner = this.deps.owner();
    const view = await this.deps.rpc('cloudLocal.previewFreeze', { itemId, revision }) as FreezeView;
    const stored = await this.deps.rpc('items.revision', { id: itemId, revision }) as StoredRevision;
    let cloud: { connected: boolean; canShare: boolean; emailCodes: boolean; lifetimeDays: number[]; defaultLifetimeDays: number; message: string | null };
    const base = { lifetimeDays: [...SHARE_LIMITS.lifetimeDays], defaultLifetimeDays: SHARE_LIMITS.defaultLifetimeDays };
    if (!this.deps.config()) cloud = { connected: false, canShare: false, emailCodes: false, ...base, message: 'This copy of Kiln has no Kiln Cloud, so it can’t make share links.' };
    else if (!owner) cloud = { connected: false, canShare: false, emailCodes: false, ...base, message: 'Connect this machine to Kiln Cloud first (Machines), then share.' };
    else {
      try {
        const settings = await shareSettings(this.sessionOf(owner));
        cloud = { connected: true, canShare: settings.canShare, emailCodes: settings.emailCodes, lifetimeDays: settings.lifetimeDays, defaultLifetimeDays: settings.defaultLifetimeDays, message: settings.canShare ? null : 'Share links need an active Kiln Cloud subscription. Your local library keeps working, and Your links can still revoke links.' };
      } catch (error) {
        const e = error instanceof ShareError || error instanceof SharingError ? error : new ShareError('UNAVAILABLE', 'Kiln Cloud could not be reached.');
        cloud = { connected: false, canShare: false, emailCodes: false, ...base, message: e.code === 'DEVICE_NOT_TRUSTED' ? 'Trust this machine in Kiln Cloud first, then share.' : e.message };
      }
    }
    if (!this.current(work)) return refuse('PREVIEW_STALE', 'Kiln Cloud or the library changed while Kiln was checking this skill. Open Share again.');
    const metadata = metadataOf(stored), inside = carriesLinkSecret(stored, Object.values(stored.files ?? {}).map(b => Buffer.from(b, 'base64')));
    const blocked = inside ? [...view.blocked, { code: 'SHARE_LINK_INSIDE', message: LINK_INSIDE }] : view.blocked;
    const token = randomBytes(16).toString('hex');
    this.consents.set(token, {
      ...work, itemId, revision, digest: view.digest, metadata: metadataDigest(metadata), owner: owner ? bindingOf(owner) : null,
      session: this.session, expiresAt: this.now() + TOKEN_TTL_MS, title: view.title,
    });
    return withoutLinks({
      token, itemId, revision, title: view.title, description: view.description, name: view.name, current: view.current,
      approval: view.approval, files: view.files, fileCount: view.fileCount, totalBytes: view.totalBytes, invocation: view.invocation,
      findings: view.findings, scrub: view.scrub, blocked, ready: view.ready && !inside, cloud,
      // Exactly the details that go with the files, and whose link it will be.
      metadata: { title: metadata.title, description: metadata.description, tags: metadata.tags, licence: metadata.licence, source: metadata.source, sourceLeftOut: metadata.sourceLeftOut },
      owner: owner ? { account: owner.accountHint } : null,
    });
  }
  /** A consent token of this app run, library instance and Kiln Cloud session, not expired. */
  private consent(token: unknown): Consent {
    const value = typeof token === 'string' ? this.consents.get(token) : undefined;
    if (!value || value.session !== this.session || value.expiresAt <= this.now() || value.ownerEpoch !== this.ownerEpoch) return refuse('PREVIEW_STALE', 'This preview has expired. Open Share again.');
    if (value.libraryEpoch !== this.libraryEpoch || value.library !== this.deps.library()) { this.consents.delete(token as string); return refuse('PREVIEW_STALE', 'The library changed since this preview. Open Share again.'); }
    return value;
  }

  private async create(args: unknown) {
    const data = z.strictObject({
      token: z.string(), lifetimeDays: z.number().int().min(1).max(30), email: z.string().max(254).nullable(),
      acknowledgeFindings: z.boolean().default(false), includeSource: z.boolean().default(true), confirm: z.literal(true),
    }).parse(args);
    const consent = this.consent(data.token);
    if (!SHARE_LIMITS.lifetimeDays.includes(data.lifetimeDays)) refuse('INVALID_INPUT', 'Choose how long the link works.');
    let email: string | null = null;
    if (data.email !== null) email = normaliseShareEmail(data.email) ?? refuse('INVALID_INPUT', 'Enter one email address, like name@example.com.');
    const owner = this.requireOwner();
    // The link is made in exactly the session the person saw in the preview, or not at all.
    if (!consent.owner || !sameBinding(consent.owner, bindingOf(owner))) { this.consents.delete(data.token); return refuse('PREVIEW_STALE', 'Kiln Cloud changed since this preview. Open Share again.'); }
    const session = this.sessionOf(owner);
    // One use: a second click never makes a second link from the same consent.
    this.consents.delete(data.token);
    const work: Work = { ownerEpoch: consent.ownerEpoch, libraryEpoch: consent.libraryEpoch, library: consent.library };
    const check = () => { if (!this.current(work)) throw new ShareError('PREVIEW_STALE', STALE); };
    const { authoring } = await this.deps.rpc('cloudLocal.freeze', { guest: true, itemId: consent.itemId, revision: consent.revision, expect: consent.digest, acknowledgeFindings: data.acknowledgeFindings, confirm: true }) as { authoring: FrozenAuthoring };
    check();
    if (metadataDigest(metadataOf(authoring)) !== consent.metadata) refuse('PREVIEW_STALE', 'This skill’s details changed since the preview. Open Share again.');
    if (carriesLinkSecret(authoring, Object.values(authoring.files).map(b => Buffer.from(b, 'base64')))) refuse('SHARE_LINK_INSIDE', LINK_INSIDE);
    const skill = sharedSkillOf(authoring, this.now(), { includeSource: data.includeSource });
    const put = (this.deps.put ?? ownerPut)(session.siteUrl);
    const made = await createShare({ session, put, skill, lifetimeMs: data.lifetimeDays * 24 * 60 * 60_000, email, check });
    if (!this.current(work)) {
      // Finished for a session or library that has since ended: nobody gets the link, and it is turned off where that session can.
      void revokeShare(session, made.shareId).catch(() => {});
      this.log('share.discarded');
      return refuse('PREVIEW_STALE', STALE);
    }
    const kept: Kept = { link: made.link, owner: keyOf(owner), libraryEpoch: work.libraryEpoch };
    this.links.set(made.shareId, kept);
    let copied = true;
    try { await this.deps.clipboard.writeText(made.link); } catch { copied = false; }
    // A change during the copy still ends what is kept for this session.
    if (!this.current(work)) this.links.delete(made.shareId);
    this.writeNote(owner, made.shareId, { title: consent.title, recipient: email ? maskShareEmail(email) : null, createdAt: this.now() });
    this.log('share.created', { restricted: made.restricted, lifetimeDays: data.lifetimeDays, bytes: made.size });
    return { shareId: made.shareId, expiresAt: made.expiresAt, restricted: made.restricted, recipient: email ? maskShareEmail(email) : null, copied, host: new URL(session.accountUrl).host, account: owner.accountHint };
  }

  /** The existing "save a cleaned draft" for a revision that holds material that never leaves a machine. */
  private async cleanDraft(args: unknown) {
    const { token } = z.strictObject({ token: z.string(), confirm: z.literal(true) }).parse(args);
    const consent = this.consent(token);
    this.consents.delete(token);
    return this.deps.rpc('cloudLocal.saveCleanedDraft', { itemId: consent.itemId, revision: consent.revision, expect: consent.digest, confirm: true });
  }

  private async copy(args: unknown) {
    const { shareId } = z.object({ shareId: shareIdSchema }).parse(args);
    const kept = this.links.get(shareId), owner = this.deps.owner();
    if (!kept || !owner || kept.owner !== keyOf(owner) || kept.libraryEpoch !== this.libraryEpoch) {
      this.links.delete(shareId);
      return refuse('LINK_NOT_KEPT', 'Kiln keeps a link only in memory, while this machine stays connected to the same Kiln Cloud account and library, and never on disk. Revoke it and make a new link if you need it again.');
    }
    await this.deps.clipboard.writeText(kept.link);
    return true;
  }

  /** Every working link of the account and its recent history, with this machine's own notes. Works on any plan. */
  private async list() {
    const owner = this.requireOwner(), work = this.work();
    const answer = await listShares(this.sessionOf(owner));
    // A late answer for a previous session would show its links (and this machine's notes about them) to the next one.
    if (!this.ownerCurrent(work)) return refuse('PREVIEW_STALE', 'Kiln Cloud changed while your links were loading. Refresh.');
    const notes = this.readNotes().owners[notesKeyOf(owner)] ?? {}, key = keyOf(owner);
    const row = (r: (typeof answer.active)[number]) => {
      const kept = this.links.get(r.shareId);
      return { ...r, title: notes[r.shareId]?.title ?? null, recipient: notes[r.shareId]?.recipient ?? null, canCopy: r.state === 'active' && kept?.owner === key && kept.libraryEpoch === this.libraryEpoch };
    };
    return { account: owner.accountHint, active: answer.active.map(row), history: answer.history.map(row), olderHistory: answer.olderHistory, truncated: answer.truncated };
  }

  private async revoke(args: unknown) {
    const { shareId } = z.object({ shareId: shareIdSchema }).parse(args);
    const result = await revokeShare(this.sessionOf(this.requireOwner()), shareId);
    this.links.delete(shareId);
    this.log('share.revoked');
    return result;
  }

  private readNotes(): Notes {
    try {
      if (!fs.existsSync(this.deps.notesFile)) return { schemaVersion: 2, owners: {} };
      const parsed = notesSchema.safeParse(readJson(this.deps.notesFile));
      // Notes of the first format named no account: they can't be told apart, so they aren't shown to anyone.
      return parsed.success ? parsed.data : { schemaVersion: 2, owners: {} };
    } catch { return { schemaVersion: 2, owners: {} }; }
  }
  private writeNote(owner: SharingOwner, shareId: string, note: Notes['owners'][string][string]) {
    try {
      const notes = this.readNotes(), cutoff = this.now() - NOTES_TTL_MS;
      for (const [key, shares] of Object.entries(notes.owners)) {
        for (const [id, entry] of Object.entries(shares)) if (entry.createdAt < cutoff) delete shares[id];
        if (!Object.keys(shares).length) delete notes.owners[key];
      }
      (notes.owners[notesKeyOf(owner)] ??= {})[shareId] = note;
      writeJson(this.deps.notesFile, notes);
    } catch { this.log('share.note.failed'); }
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Receiving. None of it involves this machine's Kiln Cloud session: it works signed out, and signing in or out leaves it alone.

  /** Reads a link from text. No network: the person decides to open it. */
  private inspect(text: string) {
    const match = SHARE_LINK_PATTERN.exec(text);
    const link = match ? parseShareLink(match[0]) : null;
    if (!link) return refuse('NOT_A_SHARE_LINK', 'That isn’t a complete Kiln share link. Copy the whole link, including everything after “#”.');
    const config = this.deps.config();
    if (!config) return refuse('NOT_CONFIGURED', 'This copy of Kiln has no Kiln Cloud, so it can’t open share links. Open the link in a web browser instead.');
    const host = new URL(link.origin).host;
    // Kiln only ever asks its own deployment. A link from another Kiln Cloud would be sent nowhere.
    if (link.origin !== new URL(config.accountUrl).origin) return refuse('OTHER_CLOUD', 'This link is from another Kiln Cloud. Check the site with the sender before opening it in a browser.');
    const handle = randomBytes(16).toString('hex');
    this.remember({
      handle, from: 'link', guest: new GuestLink(link.secrets, () => this.now()), host, deployment: connectionKey(config), skill: null, expiresAt: null, restricted: false,
      createdAt: this.now(), libraryEpoch: this.libraryEpoch, library: null, busy: false, closed: false,
    });
    return { handle, host };
  }

  private remember(entry: Incoming) {
    this.incoming.set(entry.handle, entry);
    entry.timer = setTimeout(() => this.close(entry), INCOMING_TTL_MS);
    entry.timer.unref();
  }
  private entry(args: unknown) {
    const { handle } = z.object({ handle: handleSchema }).passthrough().parse(args);
    const entry = this.incoming.get(handle);
    if (!entry || entry.closed || entry.libraryEpoch !== this.libraryEpoch) { if (entry) this.close(entry); return refuse('NOT_FOUND', NOT_OPEN); }
    if (entry.busy) return refuse('BUSY', 'Kiln is still working on this shared skill.');
    return entry;
  }
  /** Forgets a received skill and its link's secrets; anything still on its way for it is dropped when it arrives. */
  private close(entry: Incoming) {
    clearTimeout(entry.timer);
    entry.closed = true;
    entry.guest?.close();
    entry.guest = null;
    entry.skill = null;
    if (this.incoming.get(entry.handle) === entry) this.incoming.delete(entry.handle);
  }
  /** After any wait: the entry is still open in the same library instance, or the late answer is dropped. */
  private still(entry: Incoming) {
    const config = this.deps.config();
    if (entry.closed || this.incoming.get(entry.handle) !== entry || entry.libraryEpoch !== this.libraryEpoch
      || this.now() - entry.createdAt >= INCOMING_TTL_MS || !config || entry.deployment !== connectionKey(config)) {
      this.close(entry);
      return refuse('NOT_FOUND', NOT_OPEN);
    }
    return config;
  }
  /** Runs one network step at a time. Discard or a library change wins even if the outstanding call failed. */
  private async step<T>(entry: Incoming, work: (link: GuestLink, api: GuestApi) => Promise<T>): Promise<T> {
    const link = entry.guest ?? refuse('NOT_OPENED', 'Open the link first.');
    const config = this.still(entry);
    const siteUrl = shareSiteUrl(config.convexUrl, config.httpUrl) ?? refuse('NOT_CONFIGURED', 'This Kiln Cloud’s address isn’t one Kiln can download shared skills from.');
    entry.busy = true;
    try {
      const result = await work(link, this.deps.guest(config.convexUrl, siteUrl));
      this.still(entry);
      return result;
    } catch (error) {
      this.still(entry);
      const fault = guestCallError(error);
      if (fault.ended) this.close(entry);
      this.log('share.open.failed', { code: fault.code });
      throw fault;
    } finally { entry.busy = false; }
  }

  private async open(args: unknown) {
    const entry = this.entry(args);
    if (entry.skill) return this.view(entry);
    const result = await this.step(entry, (link, api) => link.open(api));
    this.still(entry);
    if (result.state !== 'ready') {
      if (result.state !== 'code') this.close(entry);
      return { handle: entry.handle, ...result };
    }
    entry.guest?.close();
    entry.guest = null;
    entry.expiresAt = result.expiresAt;
    entry.restricted = result.restricted;
    entry.skill = result.skill;
    this.log('share.opened', { restricted: result.restricted });
    return this.view(entry);
  }

  private async requestCode(args: unknown) {
    const entry = this.entry(args);
    const { email } = z.object({ email: z.string().max(254) }).parse(args);
    const sent = await this.step(entry, (link, api) => link.request(api, email));
    return { handle: entry.handle, state: 'code-sent' as const, ...sent };
  }
  /** A successful exchange consumes the code. Only share.open follows it, including on retry. */
  private async verifyCode(args: unknown) {
    const entry = this.entry(args);
    const { code } = z.object({ code: z.string().max(20) }).parse(args);
    await this.step(entry, (link, api) => link.verify(api, code));
    return { handle: entry.handle, state: 'verified' as const };
  }

  /** A .kilnskill file downloaded from the share page: the same snapshot, checked the same way, with no link and no network. */
  private async importFile() {
    const work = this.work();
    let file: string | null | undefined;
    try { file = await this.deps.chooseFile?.(); }
    catch { return refuse('UNAVAILABLE', 'Kiln couldn’t open the file picker. Try again.'); }
    if (!file) return null;
    if (work.libraryEpoch !== this.libraryEpoch) return refuse('NOT_FOUND', 'Kiln switched libraries while the file was being chosen. Open it again.');
    let skill: SharedSkill;
    try { skill = decodeSharedSkill(readSnapshotFile(file)); }
    catch (error) { throw error instanceof SharingError ? error : guestFileError(error); }
    const handle = randomBytes(16).toString('hex');
    const entry: Incoming = {
      handle, from: 'file', guest: null, host: '', deployment: null, skill, expiresAt: null, restricted: false,
      createdAt: this.now(), libraryEpoch: this.libraryEpoch, library: null, busy: false, closed: false,
    };
    this.remember(entry);
    return this.view(entry);
  }

  /**
   * What the renderer shows: the skill as text, its files, scripts, invocation, findings and anything that blocks saving. Share
   * links inside it are hidden here, so the window never holds someone else's link. It is shown for this library: saving goes there.
   */
  private view(entry: Incoming) {
    const skill = entry.skill!, files = filesOf(skill);
    entry.library = this.deps.library();
    const rows = reviewFiles(skill.content, files);
    let previewBudget = 2 * 1024 * 1024;
    const bytesOf = new Map(skill.files.map(f => [f.path, f.bytes]));
    // Nor someone's Kiln Cloud recovery key: the window never holds one.
    const clean = (text: string) => withoutShareLinks(withoutPrivateMaterial(text));
    const listed = rows.map(row => {
      const bytes = row.path === 'SKILL.md' ? null : bytesOf.get(row.path)!;
      let text: string | null = null;
      if (bytes && row.text && !row.native && bytes.length <= TEXT_PREVIEW_BYTES && previewBudget >= bytes.length) {
        try { text = clean(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); previewBudget -= bytes.length; } catch { text = null; }
      }
      return { path: clean(row.path), size: row.size, text: row.text, script: row.script, native: row.native, preview: text };
    });
    return withoutLinks({
      handle: entry.handle, state: 'ready' as const, from: entry.from, host: entry.host, title: clean(skill.title), description: clean(skill.description), tags: skill.tags.map(clean),
      licence: clean(skill.licence), source: holdsShareSecret(skill.source) ? '' : skill.source, sharedAt: skill.sharedAt, expiresAt: entry.expiresAt, restricted: entry.restricted,
      content: clean(skill.content), files: listed, invocation: invocationOf({ content: skill.content, files }),
      findings: scanFindings(skill.content, files, skill).map(f => ({ ...f, path: clean(f.path), excerpt: clean(f.excerpt) })),
      problems: problemsOf(skill, files).map(clean), collection: SHARED_COLLECTION,
    });
  }

  /** Saves the previewed skill once, as a new draft, into the library it was previewed in. Its bytes are checked again first. */
  private async save(args: unknown) {
    const entry = this.entry(args);
    z.object({ confirm: z.literal(true) }).passthrough().parse(args);
    if (!entry.skill) refuse('NOT_OPENED', 'Open the shared skill first.');
    if (entry.library !== this.deps.library()) { this.close(entry); refuse('PREVIEW_STALE', 'Kiln switched libraries since this shared skill was opened. Open it again to save it into this library.'); }
    const skill = entry.skill!, files = filesOf(skill);
    const problems = problemsOf(skill, files);
    if (problems.length) refuse('UNSAFE_FILES', problems.map(p => withoutShareLinks(p)).join('\n'));
    // One use, from here on: a second click, a retry or a late answer can't save a second copy.
    const from = entry.from;
    this.close(entry);
    const item = await this.deps.rpc('items.create', {
      title: skill.title, kind: 'skill', description: skill.description, tags: skill.tags, collection: SHARED_COLLECTION,
      source: shareableSource(skill.source), licence: skill.licence || 'Unknown', content: skill.content, files,
    }) as { id: string; title: string; status: string };
    this.log('share.saved', { from });
    return { itemId: item.id, title: item.title, status: item.status, collection: SHARED_COLLECTION };
  }
}

type FreezeView = {
  digest: string; title: string; description: string; name: string; current: boolean; approval: unknown; files: unknown[]; fileCount: number; totalBytes: number;
  invocation: unknown; findings: unknown[]; scrub: unknown[]; blocked: { code: string; message: string }[]; ready: boolean;
};
type Details = { title: string; description: string; tags: string[]; source: string; licence: string };
type StoredRevision = Details & { content: string; files?: Record<string, string> };
type FrozenAuthoring = Details & { content: string; files: Record<string, string> };

/** A copy of what goes to the renderer with every share link (or bare link secret) in any text replaced: it never holds one. */
const withoutLinks = <T>(value: T): T => JSON.parse(JSON.stringify(value), (_key, v) => typeof v === 'string' ? withoutShareLinks(v) : v) as T;
/** The details that go with a shared skill, as the person sees them in the preview. A source that isn't a web address never goes. */
function metadataOf(value: Details) {
  const source = shareableSource(value.source ?? '');
  return {
    title: value.title.trim(), description: value.description.trim(), tags: value.tags.map(t => t.trim()).filter(Boolean), licence: value.licence, source,
    sourceLeftOut: Boolean((value.source ?? '').trim()) && !source,
  };
}
const metadataDigest = (metadata: ReturnType<typeof metadataOf>) => sha256(JSON.stringify(metadata));
/** Whether a skill carries a share link's secrets anywhere that would travel with it: SKILL.md, any file's bytes, its details. */
function carriesLinkSecret(value: { content: string; title?: string; description?: string; tags?: string[]; source?: string; licence?: string }, files: Iterable<Uint8Array>) {
  if ([value.content, value.title, value.description, value.source, value.licence, ...(value.tags ?? [])].some(holdsShareSecret)) return true;
  for (const bytes of files) if (holdsShareSecret(Buffer.from(bytes).toString('latin1'))) return true;
  return false;
}

/** The guest's copy of a frozen revision: no collection, no IDs, no revision, no local source; files as bytes in code-unit order. */
export function sharedSkillOf(authoring: FrozenAuthoring, sharedAt: number, options: { includeSource?: boolean } = {}): SharedSkill {
  return {
    title: authoring.title.trim(), description: authoring.description.trim(), tags: authoring.tags.map(t => t.trim()).filter(Boolean),
    licence: authoring.licence, source: options.includeSource === false ? '' : shareableSource(authoring.source), content: authoring.content, sharedAt,
    files: Object.keys(authoring.files).sort(codeUnitOrder).map(path => ({ path, bytes: new Uint8Array(Buffer.from(authoring.files[path], 'base64')) })),
  };
}
const filesOf = (skill: SharedSkill) => Object.fromEntries(skill.files.map(f => [f.path, Buffer.from(f.bytes).toString('base64')]));
/** Anything about a received skill that Kiln won't save: unsafe names, wrong encodings, material that never belongs in a library. */
function problemsOf(skill: SharedSkill, files: Record<string, string>) {
  const out = fileProblems(files).map(p => p.path ? `${p.path}: ${p.message}` : p.message);
  for (const file of skill.files) { const reason = nonportableReason(file.path); if (reason) out.push(`${file.path}: ${reason}`); }
  // Someone else's key to another shared skill: Kiln never keeps a share link in a library, where it could be committed or synced.
  if (carriesLinkSecret(skill, skill.files.map(f => f.bytes))) out.unshift('It holds a private Kiln share link (a key to another shared skill). Kiln never keeps share links in a library, so it won’t save this skill.');
  // Someone's Kiln Cloud recovery key, whatever file or field it is in: never kept in a library either.
  const secrets = privateMaterial(skill.content, files, skill);
  if (secrets.length) out.unshift(`It holds a ${secrets[0].label} (${secrets.slice(0, 5).map(f => f.path).join(', ')}). Kiln never keeps one in a library, so it won’t save this skill. Tell the person who shared it.`);
  return [...new Set(out)].slice(0, 20);
}
/** A chosen .kilnskill file, read once through one descriptor and never past the largest snapshot (a file swapped meanwhile can't). */
function readSnapshotFile(file: string) {
  const limit = SHARE_LIMITS.manifestBytes + SHARE_LIMITS.fileBytes + 16, fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) refuse('SHARE_TOO_LARGE', 'This file is larger than a shared skill can be.');
    const bytes = Buffer.alloc(stat.size);
    let read = 0;
    while (read < bytes.length) { const n = fs.readSync(fd, bytes, read, bytes.length - read, read); if (!n) break; read += n; }
    return new Uint8Array(bytes.subarray(0, read));
  } finally { fs.closeSync(fd); }
}

/**
 * Whether a renderer request carries a share link anywhere in its arguments (captures, notes, chats…), so it is never stored: the
 * whole link or only its secrets (`k1.<capability>.<key>`), which open it just the same.
 */
export function carriesShareLink(args: unknown) {
  let text = '';
  try { text = typeof args === 'string' ? args : JSON.stringify(args) ?? ''; } catch { return false; }
  return text.length <= 32 * 1024 * 1024 && holdsShareSecret(text);
}
