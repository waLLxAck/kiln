/**
 * Kiln's real backend (Workbench and Router) for renderer tests, in a process of its own: cloud-details.spec.ts starts it with
 * fork() under tsx and an isolated environment (offline.ts), and it answers the renderer's calls over IPC for a local library at
 * KILN_LIBRARY. The desktop main process's own methods are reduced to what the renderer needs, as in tests/screenshots/harness.ts;
 * Kiln Cloud's are answered by the test, never here.
 */
import { Workbench } from '../../packages/domain/workbench';
import { Router } from '../../packages/domain/router';
import { LocalDiscovery } from '../../apps/desktop/local-discovery';

const wb = new Workbench(process.env.KILN_LIBRARY!, process.env.KILN_LOCAL!);
if (!process.env.KILN_TEST_WELCOME) wb.useLocally();
const router = new Router(wb, { composer: null });
// As in backend-worker.ts: the worker answers the location scan itself.
const discovery = new LocalDiscovery(wb, () => {});

async function call(method: string, args: any = {}): Promise<unknown> {
  switch (method) {
    case 'backend.status': return { pending: 0 };
    case 'desktop.settings': case 'desktop.theme': return wb.saveSettings({ ...wb.settings(), ...args });
    case 'desktop.updateCheck': return { current: '0.26.0', source: '', sourceKind: 'none', packaged: true, available: null, stage: { state: 'idle' }, commit: '' };
    case 'desktop.chooseDirectory': return null;
    case 'agent.jobs': case 'agent.models': return [];
    case 'locations.refresh': return discovery.scan(true);
  }
  if (method.startsWith('cloud.')) throw Object.assign(new Error('Kiln Cloud is answered by the test.'), { code: 'UNKNOWN_METHOD' });
  if (method.startsWith('desktop.')) return true;
  return router.call(method, args);
}
process.on('message', async (request: { id: number; method: string; args: unknown }) => {
  try { process.send!({ id: request.id, ok: true, data: JSON.parse(JSON.stringify(await call(request.method, request.args) ?? null)) }); }
  catch (error) { process.send!({ id: request.id, ok: false, error: { code: (error as { code?: string }).code ?? 'OPERATION_FAILED', message: error instanceof Error ? error.message : String(error) } }); }
});
process.on('disconnect', () => { discovery.close(); wb.close(); process.exit(0); });
process.send!({ ready: true });
