/** Both simulated desktops live in this child. Only test code can select a peer or change the scripted replies. */
import { remotePair } from '../cloud-remote-fixture';
import { share } from '../cloud-machines';

async function start() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const f = await remotePair(() => {
    if (!timer) timer = setTimeout(() => { timer = undefined; if (process.connected) process.send!({ changed: true }); }, 60);
  });
  const { A, B } = f;
  await f.publish();
  await share(B.m, { locations: ['agents'], skills: [], later: true });
  let here = B;
  async function call(method: string, args: any) {
    switch (method) {
      case 'fixture.desk': here = A; return;
      case 'fixture.laptop': here = B; return;
      case 'fixture.allowSigned': A.controls.signed = B.controls.signed = true; return;
      case 'fixture.failOnce':
        B.controls.before = async name => {
          if (name !== 'cloudLocal.remoteApply') return;
          B.controls.before = async () => {};
          throw new Error('Worker stopped before writing');
        };
        return;
      case 'fixture.ready': await f.review(); return;
      case 'fixture.eligible': await f.wait(() => !!A.m.service.machineInventory(B.id())?.inventory.requests?.wanted.length, 'wanted facts'); return;
      case 'fixture.prompts': return B.prompts.map(p => p.kind);
      case 'cloud.state': return here.m.service.state();
      case 'cloud.access': return null;
      case 'backend.status': return { pending: 0 };
      case 'desktop.settings': case 'desktop.theme': return here.wb.saveSettings({ ...here.wb.settings(), ...args });
      case 'desktop.updateCheck': return { current: '0.26.0', source: '', sourceKind: 'none', packaged: true, available: null, stage: { state: 'idle' }, commit: '' };
      case 'desktop.chooseDirectory': return null;
      case 'agent.jobs': case 'agent.models': case 'locations.refresh': return [];
    }
    if (method.startsWith('cloudRemote.')) return here.remote.call(method, args);
    if (method.startsWith('cloudSync.')) return here.sync.call(method, args);
    if (method.startsWith('desktop.')) return true;
    return here.router.call(method, args);
  }
  process.on('message', async ({ id, method, args }) => {
    try {
      const data = await call(method, args);
      if (process.connected) process.send!({ id, ok: true, data });
    } catch (error) {
      if (process.connected) process.send!({ id, ok: false, error: String(error) });
    }
  });
  process.on('disconnect', async () => { await f.close(); process.exit(0); });
  process.send!({ ready: true });
}
void start();
