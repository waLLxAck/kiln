/**
 * A locked library on the account site (docs/KILN_CLOUD_RECOVERY.md): the account has a library, but no trusted machine holds
 * its key any more. The person allows one waiting machine to recover it with the recovery key file, or to start a new library,
 * for ten minutes, after verifying a factor again (`recovery:authorize`). Nothing here sees a key or the recovery file: the
 * machine itself does the rest, in Kiln.
 *
 * Kiln opens this page as `/?device=<id>&allow=<recover|reset>` from the machine that asks; the link only points at a machine,
 * it allows nothing by itself.
 */
export type Allowed = { purpose: 'recover' | 'reset'; expiresAt: number } | null;
export type LockedDevice = { id: string; keyId: string; status: 'pending' | 'trusted' | 'revoked'; createdAt: number; allowed?: Allowed };
export type AccountRecovery = { recoveryId: string; createdAt: number; current: boolean } | null;

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { timeStyle: 'short' });
const date = (ms: number) => new Date(ms).toLocaleDateString([], { dateStyle: 'medium' });

/** Which machine and purpose Kiln asked about, from the page's link. */
export function askedFrom(search: string): { device: string; allow: 'recover' | 'reset' } | null {
  const params = new URLSearchParams(search), device = params.get('device') ?? '', allow = params.get('allow');
  return /^[a-z0-9]{1,64}$/.test(device) && (allow === 'recover' || allow === 'reset') ? { device, allow } : null;
}

export function LockedLibraryCard({ devices, recovery, now, busy, asked, onAllow }: { devices: LockedDevice[]; recovery: AccountRecovery; now: number; busy?: string; asked: { device: string; allow: 'recover' | 'reset' } | null; onAllow: (device: LockedDevice, purpose: 'recover' | 'reset') => void }) {
  const waiting = devices.filter(d => d.status === 'pending');
  const allowReset = (d: LockedDevice) => {
    if (!confirm(`Allow the machine with fingerprint ${d.keyId} to start a new library? Once it does, the current library can never be read again${recovery ? ', and your recovery key stops working' : ''}. Kiln asks once more on that machine.`)) return;
    onAllow(d, 'reset');
  };
  return <section className="card locked" aria-labelledby="locked-title">
    <h1 id="locked-title">Your library is locked</h1>
    <p>No trusted machine holds your library key any more. {recovery
      ? <>Your recovery key <code>{recovery.recoveryId}</code> (made {date(recovery.createdAt)}) can recover it on a new machine: allow that machine here, then choose the recovery key file in Kiln.</>
      : <>This account has no recovery key, so the library can’t be recovered. You can allow a new machine to start a new, empty library.</>}</p>
    {!waiting.length ? <p className="muted">No machine is waiting. In Kiln on a new machine, open <b>Machines</b> and add it to Kiln Cloud first.</p>
      : <table className="devices"><thead><tr><th>Fingerprint</th><th>Added</th><th>Allowed</th><th /></tr></thead>
        <tbody>{waiting.map(d => {
          const allowed = d.allowed && d.allowed.expiresAt > now ? d.allowed : null, highlighted = asked?.device === d.id;
          return <tr key={d.id} className={highlighted ? 'asked' : undefined}>
            <td><code>{d.keyId}</code>{highlighted && <div className="muted small">Kiln asked from this machine</div>}</td>
            <td>{date(d.createdAt)}</td>
            <td>{allowed ? `${allowed.purpose === 'recover' ? 'To recover' : 'To start over'} until ${clock(allowed.expiresAt)}` : '—'}</td>
            <td className="row-actions">
              {recovery && <button className={`button ${highlighted && asked?.allow === 'recover' ? 'primary' : ''}`} disabled={busy === d.id} onClick={() => onAllow(d, 'recover')}>Allow recovery</button>}
              <button className={`button ${recovery ? 'danger' : highlighted ? 'primary' : ''}`} disabled={busy === d.id} onClick={() => allowReset(d)}>Allow a new library…</button>
            </td>
          </tr>;
        })}</tbody>
      </table>}
    <p className="muted small">Compare the fingerprint with the one Kiln shows on that machine. A permission lasts ten minutes and works once, for that machine only. Recovering also needs the recovery key file, which never leaves your machines.</p>
  </section>;
}

/** What the "If you lose your machines" section says, by whether the account has a recovery key. */
export function LoseMachines({ recovery }: { recovery: AccountRecovery }) {
  return <>
    <h2>If you lose your machines</h2>
    <p>{recovery
      ? <>Your recovery key <code>{recovery.recoveryId}</code> can recover your library on a new machine after every machine is gone: add the machine, allow it here, then choose the recovery key file in Kiln.{!recovery.current && ' Your newest library key isn’t sealed to it yet; a trusted machine does that when it next comes online.'}</>
      : <>You have no recovery key yet. Make one in Kiln (Machines, Kiln Cloud, Recovery key) and keep the file offline. Without one, once every machine that holds your library key is removed, the library can’t be read again; you can only start a new one.</>}
      {' '}Kiln never starts a new library by itself. Your local files are never affected.</p>
  </>;
}
