import { contextBridge, ipcRenderer } from 'electron';
import type { RpcResponse } from '../../packages/protocol/schema';
contextBridge.exposeInMainWorld('kiln', {
  platform: process.platform,
  call: async (method: string, args: unknown = {}) => {
    const result: RpcResponse = await ipcRenderer.invoke('kiln:call', method, args);
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
    return result.data;
  },
});
// Quick search's requests to the main window (`desktop.command`, validated in main.ts) arrive as a DOM event; see src/commands.ts.
ipcRenderer.on('kiln:command', (_event, detail: unknown) => window.dispatchEvent(new CustomEvent('kiln:command', { detail })));
ipcRenderer.on('kiln:library-changed', () => window.dispatchEvent(new Event('kiln:library-changed')));
// Kiln Cloud's state changed (a machine came online, was trusted or removed…); the Machines view reads `cloud.state` again.
ipcRenderer.on('kiln:cloud-changed', () => window.dispatchEvent(new Event('kiln:cloud-changed')));
// A local or synced preference changed. Each window refreshes from the active library.
ipcRenderer.on('kiln:preferences-applied', () => window.dispatchEvent(new Event('kiln:preferences-applied')));
