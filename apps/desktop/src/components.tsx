import { Children, cloneElement, createContext, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type ReactElement } from 'react';
import { Bot, X, FileText, Link, Image, File, Terminal, BookOpen, BookMarked, FolderSymlink, FileInput, Check, Lightbulb, ListOrdered, Loader2, ArrowUpRight, Wrench, Plug } from 'lucide-react';
import type { Item, ProviderId } from '../../../packages/protocol/schema';

/** The Kiln mark (cream kiln arch with an orange fire opening). Its dark rounded square is the `.brand-symbol` background. */
export function KilnMark() {
  return <svg viewBox="0 0 32 32" aria-hidden="true"><path d="M8 25V16a8 8 0 0 1 16 0v9z" fill="var(--brand-fg)" /><path d="M13 25v-5.5a3 3 0 0 1 6 0V25z" fill="var(--brand-fire)" /></svg>;
}
export const providerName: Record<ProviderId, string> = { codex: 'Codex', claude: 'Claude Code', copilot: 'GitHub Copilot' };
/** Plain-language meaning of each lifecycle status, shown wherever a status can be chosen or filtered. */
export const statusHelp: Record<string, string> = {
  captured: 'A draft. New in the library and only on this machine; nothing has been tried yet.',
  local: 'This library is used on this machine only, without GitHub. Nothing is committed, pushed or fetched.',
  testing: 'A draft with at least one experiment started for this revision. Still only on this machine.',
  approved: 'You approved this exact revision. It is committed to your Kiln repo on GitHub and can be installed.',
  publishing: 'Review recorded. This revision is not approved on GitHub until the commit and push finish.',
  publish_failed: 'Publishing failed. Your review is saved locally; retry publishing to finish approval on GitHub.',
  reviewed_locally: 'Review saved on this machine. Connect the library to GitHub to publish it.',
  approved_locally: 'You approved this exact revision on this machine, so it can be installed. This library is local: nothing is committed or pushed.',
  rejected: 'Kept for reference but hidden from the main library.',
  archived: 'Finished with. Hidden from the main library.',
};
/**
 * Whether approving in this library also commits and pushes to GitHub (a connected Kiln repository) or stays on this machine (a
 * local library). App provides it, so install dialogs and buttons describe what an approval will really do.
 */
export const PublishesToGitHub = createContext(true);
/** What installing an unapproved draft does, for the install dialogs. */
export const approvesOnInstall = (github: boolean) => github ? 'This draft is not approved yet. Installing approves exactly this revision and pushes it to your Kiln repo on GitHub.' : 'This draft is not approved yet. Installing approves exactly this revision on this machine.';
export function KindIcon({ kind, size = 19 }: { kind: Item['kind']; size?: number }) {
  const Icon = { prompt: FileText, agent: Bot, skill: Terminal, instruction: BookOpen, link: Link, insight: Lightbulb, technique: ListOrdered, tool: Wrench, resource: BookMarked, image: Image, file: File, reference: FolderSymlink, source: FileInput, mcp: Plug }[kind];
  return <Icon size={size} aria-hidden="true" />;
}
/** A status or state chip. The stored `captured` status reads as "draft", the word the rest of the app uses. */
export function Badge({ status }: { status: string }) { return <span className={`badge ${status}`} title={statusHelp[status]}>{(status === 'approved' || status === 'approved_locally') && <Check size={11} />}{status === 'captured' ? 'draft' : status.replaceAll('_', ' ')}</span>; }
export function Modal({ title, subtitle, children, onClose, wide = false, full = false }: { title: string; subtitle?: string; children: ReactNode; onClose: () => void; wide?: boolean; /** Nearly the whole window: side-by-side comparisons. */ full?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null), titleId = useId();
  const [error, setError] = useState('');
  useEffect(() => { const receive = (event: Event) => setError((event as CustomEvent<string>).detail); window.addEventListener('kiln:error', receive); return () => window.removeEventListener('kiln:error', receive); }, []);
  useEffect(() => { const dialog = ref.current!; dialog.showModal(); return () => dialog.close(); }, []);
  return <dialog ref={ref} className={`modal ${full ? 'full' : wide ? 'wide' : ''}`} onCancel={event => { event.preventDefault(); onClose(); }} aria-labelledby={titleId} onClick={event => { if (event.target === ref.current) onClose(); }}>
    <div className="modal-head"><div><h2 id={titleId}>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><button className="icon-button" aria-label="Close dialog" onClick={onClose}><X size={20} /></button></div>{error && <InlineError error={error} />}{children}
  </dialog>;
}
export function Empty({ icon, title, children, action }: { icon: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="empty"><div className="empty-icon">{icon}</div><h2>{title}</h2><p>{children}</p>{action}</div>;
}
export function Submit({ busy, children = 'Save' }: { busy: boolean; children?: ReactNode }) { return <button type="submit" className="button primary" disabled={busy}>{busy && <Loader2 size={16} className="spin" />}{children}</button>; }
export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  const id = useId();
  const labelled = Children.map(children, child => isValidElement(child) && ['input', 'textarea', 'select'].includes(String(child.type)) ? cloneElement(child as ReactElement<Record<string, unknown>>, { 'aria-labelledby': id, ...(hint ? { 'aria-describedby': `${id}-hint` } : {}) }) : child);
  return <label className="field"><span id={id}>{label}</span>{labelled}{hint && <small id={`${id}-hint`}>{hint}</small>}</label>;
}
export function InlineError({ error }: { error: string }) { return error ? <div role="alert" className="error-box">{error}</div> : null; }
export function ExternalLabel({ children }: { children: ReactNode }) { return <span className="inline">{children}<ArrowUpRight size={13} /></span>; }

/** Full-window image view. Click anywhere or press Escape to close. */
export function Lightbox({ src, name, onClose }: { src: string; name: string; onClose: () => void }) {
  useEffect(() => { const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); } }; window.addEventListener('keydown', key, true); return () => window.removeEventListener('keydown', key, true); }, [onClose]);
  return <div className="lightbox" role="dialog" aria-label={`Preview of ${name}`} onClick={onClose}>
    <img src={src} alt={name} /><div className="lightbox-caption"><span>{name}</span><button type="button" className="icon-button" aria-label="Close preview" onClick={onClose}><X size={18} /></button></div>
  </div>;
}
export const imageFile = (name: string) => /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(name);
export const imageSource = (name: string, base64: string) => { const ext = name.split('.').at(-1)?.toLowerCase() ?? 'png'; return `data:image/${ext === 'jpg' ? 'jpeg' : ext === 'svg' ? 'svg+xml' : ext};base64,${base64}`; };

export type MenuEntry = { label: string; icon?: ReactNode; danger?: boolean; disabled?: boolean; checked?: boolean; hint?: string; shortcut?: string; /** Right-aligned text such as a count; unlike `shortcut` it is not a key. */ note?: string; onSelect?: () => void } | 'separator' | { heading: string };
/** The enabled entry whose single-key shortcut matches this keyboard event, if any. Ignores modifier combinations. */
export function shortcutEntry(entries: MenuEntry[], event: KeyboardEvent | { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.key.length !== 1) return null;
  const key = event.key.toLowerCase();
  for (const entry of entries) if (typeof entry === 'object' && 'label' in entry && !entry.disabled && entry.shortcut?.toLowerCase() === key) return entry;
  return null;
}
/**
 * Where a menu opened by `event` goes: at the pointer, or under the element for the menu key and Shift+F10, which come
 * with no pointer position.
 */
export function menuPoint(event: { clientX: number; clientY: number; currentTarget: EventTarget | null }) {
  if (event.clientX || event.clientY || !(event.currentTarget instanceof Element)) return { x: event.clientX, y: event.clientY };
  const box = event.currentTarget.getBoundingClientRect();
  return { x: box.left + Math.min(24, box.width / 2), y: box.bottom + 4 };
}
/**
 * Right-click menu anchored at a screen position; keeps itself inside the window. It opens with its first enabled entry
 * focused: the arrows, Home and End move between entries, Enter or Space runs one, its letter runs it at once, and Esc or
 * Tab close the menu and hand focus back to whatever opened it.
 */
export function ContextMenu({ x, y, entries, onClose }: { x: number; y: number; entries: MenuEntry[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y });
  useLayoutEffect(() => { const box = ref.current?.getBoundingClientRect(); if (!box) return; setPosition({ left: Math.max(8, Math.min(x, window.innerWidth - box.width - 8)), top: Math.max(8, Math.min(y, window.innerHeight - box.height - 8)) }); }, [x, y]);
  // Focus starts on the first enabled entry (the menu itself when none is), and closing hands it back to the opener.
  useLayoutEffect(() => { const menu = ref.current; if (!menu) return; const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null; (menu.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? menu).focus({ preventScroll: true }); return () => { if (menu.contains(document.activeElement)) opener?.focus({ preventScroll: true }); }; }, []);
  const move = (event: React.KeyboardEvent<HTMLDivElement>) => {
    // Tab leaves the menu the way Esc does, rather than wandering off with the menu still open.
    if (event.key === 'Tab') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
    const entries = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')], at = entries.indexOf(document.activeElement as HTMLElement), last = entries.length - 1;
    const next = event.key === 'ArrowDown' ? (at < 0 || at === last ? 0 : at + 1) : event.key === 'ArrowUp' ? (at <= 0 ? last : at - 1) : event.key === 'Home' ? 0 : event.key === 'End' ? last : null;
    // Moving keys stay in the menu even when there is nowhere to go, so they never scroll or step the list behind it.
    if (next !== null || event.key === 'PageUp' || event.key === 'PageDown') { event.preventDefault(); event.stopPropagation(); }
    if (next !== null && last >= 0) entries[next].focus();
  };
  useEffect(() => {
    const away = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) onClose(); };
    // Esc closes only the menu: the menu is gone by the time the window's own Esc listener runs, so stop it here.
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return; } const hit = shortcutEntry(entries, event); if (hit) { event.preventDefault(); event.stopPropagation(); hit.onSelect?.(); onClose(); } };
    window.addEventListener('mousedown', away); window.addEventListener('keydown', key, true); window.addEventListener('blur', onClose); window.addEventListener('resize', onClose);
    return () => { window.removeEventListener('mousedown', away); window.removeEventListener('keydown', key, true); window.removeEventListener('blur', onClose); window.removeEventListener('resize', onClose); };
  }, [onClose, entries]);
  return <div ref={ref} className="context-menu" role="menu" tabIndex={-1} style={position} onContextMenu={event => event.preventDefault()} onKeyDown={move}>
    {entries.map((entry, i) => entry === 'separator' ? <hr key={i} /> : 'heading' in entry ? <div key={i} className="context-heading">{entry.heading}</div> : <button key={i} role="menuitem" className={entry.danger ? 'danger' : ''} disabled={entry.disabled} title={entry.hint}
      // The pointer moves focus too, so the arrows carry on from the entry under it.
      onPointerMove={event => { if (document.activeElement !== event.currentTarget) event.currentTarget.focus({ preventScroll: true }); }} onClick={() => { entry.onSelect?.(); onClose(); }}><span className="context-check">{entry.checked && <Check size={13} />}</span>{entry.icon}<span className="context-label">{entry.label}</span>{entry.shortcut && <kbd className="context-key" aria-label={`Shortcut ${entry.shortcut}`}>{entry.shortcut}</kbd>}{entry.note && <span className="context-note">{entry.note}</span>}</button>)}
  </div>;
}
