/**
 * The native, final confirmation for Kiln Cloud remote requests (packages/cloud/remote.ts `RemotePrompt`): turning remote
 * requests on, giving a machine permission, and each request this machine is asked to carry out. A dialog of the operating system,
 * owned by the main window: the renderer can't answer it, and nothing in a request can phrase it (the text is built here from
 * verified facts). Cancel is the default, so Enter or Escape never confirms.
 *
 * Takes `dialog` and the window as arguments so tests can run it without Electron.
 */
import type { BrowserWindow, MessageBoxOptions, MessageBoxReturnValue } from 'electron';
import type { RemotePrompt } from '../../packages/cloud/remote';

type Dialog = { showMessageBox(window: BrowserWindow, options: MessageBoxOptions): Promise<MessageBoxReturnValue> };

export async function confirmRemote(dialog: Dialog, window: BrowserWindow | undefined, prompt: RemotePrompt): Promise<boolean> {
  if (!window || window.isDestroyed()) return false;
  // A request arrives while Kiln may be in the background: bring the window that asks to the front first.
  if (window.isMinimized()) window.restore();
  window.show(); window.focus();
  const answer = await dialog.showMessageBox(window, {
    type: prompt.warning ? 'warning' : 'question', title: prompt.title, message: prompt.message, detail: prompt.detail,
    buttons: ['Cancel', prompt.button], defaultId: 0, cancelId: 0, noLink: true, normalizeAccessKeys: false,
  });
  return answer.response === 1 && !window.isDestroyed() && window.isVisible() && !window.isMinimized();
}
