import type { BrowserWindow } from 'electron';
import { CloudError, type AccountConfirmation, type CloudService } from '../../packages/cloud/service';
import { invariant } from '../../packages/domain/errors';

/**
 * The person started this from Kiln and signed in, so there is nothing left to ask: bring Kiln back and connect. Kiln then says
 * which account it connected to. Nothing is published or installed before Cloud sync setup. A cancelled or expired sign-in
 * never connects.
 */
export async function returnToKiln(window: BrowserWindow, signal: AbortSignal) {
  if (signal.aborted || window.isDestroyed()) return false;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  return true;
}

/** Before the server returns a request the service still reports signedOut. Cover that interval too,
 * so two clicks cannot replace a request and Cancel stops even a late reply opening the browser. */
export class DesktopEnrollment {
  private starting?: ReturnType<CloudService['enroll']>;

  constructor(private readonly cloud: CloudService, private readonly confirm?: AccountConfirmation) {}

  get busy() { return Boolean(this.starting) || this.cloud.state().status === 'enrolling'; }

  start(input: { name: string }) { return this.begin(input, this.confirm); }

  /** Bind a switch to the waiting request the person saw. A failed initial start has no fingerprint yet. */
  async useCode(input: { name: string; keyId?: string }) {
    const state = this.cloud.state();
    invariant(this.confirm && !this.starting, 'CLOUD_STATE', 'Wait for Kiln Cloud to finish starting.');
    if (input.keyId !== undefined) {
      invariant(state.status === 'enrolling' && state.handoff === 'browser' && state.keyId === input.keyId && state.name === input.name,
        'CLOUD_STATE', 'This sign-in has changed. Try again.');
      this.cancel();
    }
    return this.begin({ name: input.name });
  }

  private async begin(input: { name: string }, confirm?: AccountConfirmation) {
    invariant(!this.busy, 'CLOUD_STATE', 'Finish or cancel adding this machine first.');
    const request = this.starting = this.cloud.enroll(input, confirm);
    try { return await request; }
    catch (error) {
      if (error instanceof CloudError) throw error;
      // Transport and response validation errors may contain server details. Keep those out of the window.
      throw new CloudError('CLOUD_UNREACHABLE', 'Couldn’t reach Kiln Cloud. Check your connection and try again.');
    } finally { if (this.starting === request) this.starting = undefined; }
  }

  cancel() {
    // close() invalidates the service generation synchronously. Never detach stored keys or a
    // machine whose approval already finished. Once a request exists, use normal enrollment cleanup.
    const state = this.cloud.state();
    if (this.starting && (state.status === 'signedOut' || (state.status === 'unavailable' && !state.stored))) void this.cloud.close();
    this.starting = undefined;
    return this.cloud.cancelEnrollment();
  }
}
