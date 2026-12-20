/** A failed sign-out must never turn into a sign-in on next launch. The marker is local, per deployment,
 * and contains no account details, file names or credentials. Only the three fixed paths below can be removed.
 * Retry is explicit and bound to the failed attempt and the files it left, even across a restart. */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import { atomicWrite } from '../storage/files';
import { sha256Hex } from '../protocol/cloud';
import type { Vault } from './vault';

const stamp = z.union([z.string().regex(/^[a-f0-9]{64}$/), z.literal('unknown')]).nullable();
/** `links`: the list of other machines (vault `linksFile`). Left out when there is nothing to do, so an older Kiln can read the marker. */
const marker = z.strictObject({ id: z.string().uuid(), keys: stamp, settings: stamp, links: stamp.optional() });
type Marker = z.infer<typeof marker>;

/** Also works with a locked keyring. Never follow a link or open a key file to identify it. */
function identity(file: string) {
  try {
    const s = fs.lstatSync(file, { bigint: true });
    return sha256Hex([s.dev, s.ino, s.birthtimeNs, s.mtimeNs, s.size].join('/'));
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'unknown'; }
}

export class SignOutCleanup {
  private pending: Marker | null = null;
  private persisted = false;
  private unreadable = false;
  private replaced = false;
  private readonly file: string;
  constructor(private vault: Vault) {
    this.file = vault.file + '.signout';
  }

  get token() { return this.pending?.id ?? (this.unreadable ? 'check' : undefined); }
  get warning() {
    const p = this.pending;
    if (!p) return this.unreadable ? 'Kiln can’t check a previous sign-out. Check access to local storage and retry before connecting.' : '';
    const settings = p.settings || p.links;
    const files = p.keys && settings ? 'device keys and sharing settings' : p.keys ? 'device keys' : settings ? 'sharing settings' : 'sign-out record';
    const risk = p.keys && !this.persisted ? ' Kiln couldn’t save the sign-out. Restarting may reconnect this machine with its previous permissions if it’s still listed. Remove it on the account site before restarting.' : '';
    if (this.replaced) return `Local Cloud files changed. Kiln left them in place to protect another enrollment.${risk} Check the files before retrying.`;
    return `Kiln couldn’t delete the local ${files}.${risk} Check file permissions and retry cleanup.`;
  }

  private read(): Marker | null {
    try { return marker.parse(JSON.parse(fs.readFileSync(this.file, 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  /** A marker we can't read also blocks automatic enrollment. Retry only checks for it again. */
  blocked() {
    if (this.pending) return true;
    try {
      this.pending = this.read(); this.persisted = Boolean(this.pending); this.unreadable = false;
      // A previous retry may have removed just one file, or both files but not the marker.
      if (this.pending) {
        if (identity(this.vault.file) === null) this.pending.keys = null;
        if (identity(this.vault.settingsFile) === null) this.pending.settings = null;
        if (identity(this.vault.linksFile) === null) delete this.pending.links;
      }
    }
    catch { this.unreadable = true; }
    return Boolean(this.token);
  }

  begin() {
    this.pending = { id: randomUUID(), keys: null, settings: null };
    this.remove(true);
  }
  retry() {
    if (!this.pending) { this.blocked(); return; }
    // Another process might already have finished this cleanup or started a different one.
    try {
      const current = this.read();
      this.unreadable = false;
      if (current?.id !== (this.persisted ? this.pending.id : undefined)) { this.pending = null; this.blocked(); return; }
    } catch { this.unreadable = true; return; }
    this.remove(false);
  }
  private remove(first: boolean) {
    const p = this.pending!;
    this.replaced = false;
    const remove = (file: string, expected: string | null, clear: () => void) => {
      if (!first && !expected) return null;
      const before = identity(file);
      if (!first) {
        if (before === null) return null;
        if (before === 'unknown') return expected;
        if (before !== expected) { this.replaced = true; return expected; }
      }
      try { clear(); return null; }
      catch { return before; }
    };
    p.keys = remove(this.vault.file, p.keys, () => this.vault.clear());
    p.settings = remove(this.vault.settingsFile, p.settings, () => fs.rmSync(this.vault.settingsFile, { force: true }));
    p.links = remove(this.vault.linksFile, p.links ?? null, () => fs.rmSync(this.vault.linksFile, { force: true })) ?? undefined;
    if (!p.keys && !p.settings && !p.links) {
      if (this.persisted) {
        try { fs.rmSync(this.file, { force: true }); } catch { return; }
      }
      this.pending = null; this.persisted = false;
    } else if (!this.persisted) {
      try { atomicWrite(this.file, JSON.stringify(p)); this.persisted = true; }
      catch { /* Keep blocking in this process and warn that a restart may undo it. */ }
    }
  }
}
