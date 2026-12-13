import { useCallback, useEffect, useRef, useState } from 'react';
import { CreditCard, RefreshCw } from 'lucide-react';
import type { AccessView } from '../../../packages/cloud/access';
import { api } from './api';

/**
 * Kiln Cloud access on the Machines view (packages/cloud/access.ts). Only subscription notices link to billing.
 * Follow the same session as sync, ignoring superseded replies.
 */
export function CloudAccessNotice({ connection }: { connection: string }) {
  const [view, setView] = useState<AccessView | null>(null);
  const sequence = useRef(0);
  const read = useCallback(async (force = false) => {
    const request = ++sequence.current;
    const value = await api<AccessView>('cloud.access', { force }).catch(() => null);
    if (request === sequence.current) setView(value);
  }, []);
  useEffect(() => {
    setView(null);
    void read();
    const changed = () => void read();
    window.addEventListener('kiln:cloud-changed', changed);
    return () => { sequence.current++; window.removeEventListener('kiln:cloud-changed', changed); };
  }, [read, connection]);
  return <AccessLine view={view} onBilling={() => void api('cloud.billing')} onCheck={() => void read(true)} />;
}

/** The line itself, without data or effects. */
export function AccessLine({ view, onBilling, onCheck }: { view: AccessView | null; onBilling?: () => void; onCheck?: () => void }) {
  if (!view || view.status === 'offline') return null;
  const notice = view.status === 'error'
    ? { tone: 'warn', title: 'Can’t check Kiln Cloud access', detail: 'Publishing is paused. Your local library keeps working.', billing: false }
    : view.notice;
  if (!notice) return null;
  return <p className={`fleet-note ${notice.tone === 'ok' ? '' : 'warn'} cloud-notice cloud-access`} role="status">
    <b>{notice.title}.</b> {notice.detail}
    {notice.billing && <button className="button" onClick={onBilling} title="Opens the account site’s billing page"><CreditCard size={14} />Subscription…</button>}
    {(notice.billing || view.status === 'error' || view.access.state === 'none') && <button className="icon-button" aria-label="Check again" title="Check again" onClick={onCheck}><RefreshCw size={13} /></button>}
  </p>;
}
