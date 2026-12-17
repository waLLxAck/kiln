import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiagnostics } from '../apps/desktop/diagnostics';
test('performance logs remain valid JSONL and retain only one rotated file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-logs-'));
  const logger = createDiagnostics(root, 200);
  for (let n = 0; n < 30; n++) logger.log('test', { n });
  await logger.flush();
  assert.deepEqual(fs.readdirSync(root).sort(), ['performance.jsonl', 'performance.jsonl.1']);
  for (const name of fs.readdirSync(root)) for (const line of fs.readFileSync(path.join(root, name), 'utf8').trim().split('\n')) assert.equal(JSON.parse(line).event, 'test');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'performance.jsonl'), 'utf8').trim().split('\n').at(-1)!).n, 29);
});

test('renderer stall timing excludes a hidden or unfocused interval and resumes after returning', async t => {
  const events: unknown[] = [];
  const page = Object.assign(new EventTarget(), { hidden: false });
  const window = Object.assign(new EventTarget(), { kiln: { call: async (_method: string, args: unknown) => { events.push(args); } } });
  for (const [key, value] of Object.entries({ window, document: page, PerformanceObserver: { supportedEntryTypes: [] } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else Reflect.deleteProperty(globalThis, key); });
  }
  const { startDiagnostics } = await import('../apps/desktop/src/diagnostics');
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setInterval'] });
  startDiagnostics();
  page.hidden = true; page.dispatchEvent(new Event('visibilitychange'));
  now = 54_000;
  page.hidden = false; page.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(1000);
  now += 27_000; window.dispatchEvent(new Event('focus'));
  t.mock.timers.tick(1000);
  assert.deepEqual(events, []);
  now += 1800; t.mock.timers.tick(1000);
  assert.deepEqual(events, [{ event: 'renderer.stall', durationMs: 800 }]);
});
