import { CloudError, type CloudService } from '../../packages/cloud/service';
import { invariant } from '../../packages/domain/errors';

/** Before the server returns a code the service still reports signedOut. Cover that interval too,
 * so two clicks cannot replace a request and Cancel stops even a late reply opening the browser. */
export class DesktopEnrollment {
  private starting?: ReturnType<CloudService['enroll']>;

  constructor(private readonly cloud: CloudService) {}

  get busy() { return Boolean(this.starting) || this.cloud.state().status === 'enrolling'; }

  async start(input: { name: string }) {
    invariant(!this.busy, 'CLOUD_STATE', 'Finish or cancel adding this machine first.');
    const request = this.starting = this.cloud.enroll(input);
    try { return await request; }
    catch (error) {
      if (error instanceof CloudError) throw error;
      // Transport and response validation errors may contain server details. Keep those out of the window.
      throw new CloudError('CLOUD_UNREACHABLE', 'Couldn’t get a code from Kiln Cloud. Check your connection and try again.');
    } finally { if (this.starting === request) this.starting = undefined; }
  }

  cancel() {
    // close() invalidates the service generation synchronously. Never detach stored keys or a
    // machine whose approval already finished. Once a code exists, use normal enrollment cleanup.
    const state = this.cloud.state();
    if (this.starting && (state.status === 'signedOut' || (state.status === 'unavailable' && !state.stored))) void this.cloud.close();
    this.starting = undefined;
    return this.cloud.cancelEnrollment();
  }
}
