import type { BrowserWindow, Dialog } from 'electron';

/**
 * Asked before new machines may join without approval. Every linked machine then links whoever is waiting, also one the person
 * didn't approve here, so the codes of those come first.
 */
export async function confirmOpenJoining(dialog: Pick<Dialog, 'showMessageBox'>, window: BrowserWindow, waiting: string[]) {
  const now = waiting.length === 1
    ? `A machine that shows ${waiting[0]} is waiting. It joins right away, even if you chose “Don’t approve”. If you don’t recognise it, cancel and remove it on the account site first.\n\n`
    : waiting.length ? `${waiting.length} machines are waiting. They join right away, even if you chose “Don’t approve”. They show:\n${waiting.join('\n')}\nIf you don’t recognise one, cancel and remove it on the account site first.\n\n` : '';
  const { response } = await dialog.showMessageBox(window, {
    type: waiting.length ? 'warning' : 'question', title: 'New machines', message: 'Let new machines join without approval?',
    detail: `${now}Anyone who can sign in to your account can then link a machine, and it can read your Kiln Cloud library. This applies to all your machines.`,
    buttons: ['Cancel', 'Let them join'], defaultId: 0, cancelId: 0,
  });
  return response === 1;
}
