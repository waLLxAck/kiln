/**
 * Two rules the main process applies to calls (main.ts), kept apart from Electron so tests can hold them (tests/call-policy.test.ts).
 */
import { reportTriggers } from '../../packages/fleet/triggers';

/**
 * Everything quick search may ask for. Its window opens over any app from a global shortcut, and it only searches, previews,
 * copies, opens an item and hands commands to the main window. Kiln Cloud (machines, keys, trust, sharing, sync, synced settings,
 * share links, recovery, billing, remote work), publishing approvals to GitHub and every other call answer the main window only.
 * tests/call-policy.test.ts checks that each call quick search's code makes is listed here.
 */
export const PALETTE_METHODS: ReadonlySet<string> = new Set([
  // Opening and diagnostics, as in every window.
  'backend.status', 'desktop.ready', 'desktop.telemetry',
  // Searching and previewing.
  'snapshot', 'items.search', 'items.read',
  // Acting on what was found, or asking the main window to.
  'desktop.copy', 'desktop.openItem', 'desktop.openContentUrl', 'desktop.command', 'desktop.workbench', 'desktop.hide',
]);
export const paletteMayCall = (method: string) => PALETTE_METHODS.has(method);

/**
 * Whether a worker call made by a main-process Kiln Cloud service (manual sync, share links) may have changed what this machine
 * would share, so the Cloud service reads its inventory again (debounced, and uploaded only when it changed). The window's own
 * calls follow `reportTriggers` in main.ts; these services call the worker directly, so their calls are checked here: the same
 * triggers (installs, undos, kept drafts, approvals), a library joining or getting its Kiln Cloud identity (which the shared
 * inventory names), and a new current revision of a skill (a cleaned draft or a received skill), which changes its row.
 */
export function changesInventory(method: string, args: unknown): boolean {
  if (reportTriggers.has(method)) return true;
  if (method === 'cloudLocal.identity') { const a = (args ?? {}) as { adopt?: unknown; create?: unknown }; return a.adopt !== undefined || a.create === true; }
  return method === 'cloudLocal.saveCleanedDraft' || method === 'cloudLocal.conflictDraft' || method === 'cloudLocal.compareAccept' || method === 'cloudLocal.guidedRemove' || method === 'items.create';
}

/**
 * The worker's RPC for a main-process service, telling `changed` after each call that succeeded and may have changed the
 * inventory: one by one, so each install of a batch counts even if a later one fails. Calls that fail change nothing here.
 */
export function inventoryRpc(rpc: (method: string, args: unknown) => Promise<unknown>, changed: () => void) {
  return async (method: string, args: unknown) => {
    const result = await rpc(method, args);
    if (changesInventory(method, args)) changed();
    return result;
  };
}
