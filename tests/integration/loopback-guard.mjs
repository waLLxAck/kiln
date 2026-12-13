/**
 * Refuses every TCP connection that doesn't go to this computer, for the local Kiln Cloud integration test
 * (tests/integration/cloud-local.test.ts). Loaded in the test process and, with `node --import`, in each Convex CLI process the
 * harness starts, so neither can reach a live Convex or Clerk service even when misconfigured.
 *
 * It patches `net.Socket.prototype.connect`, which every Node client goes through: `http`, `https`, `tls`, and undici behind
 * the global `fetch` and `WebSocket`. Unix sockets are allowed. A refused connection fails with ECONNREFUSED-like error
 * `KILN_LOOPBACK_ONLY` and is recorded in `globalThis.__kilnLoopbackRefused` (and printed on standard error) so the harness can
 * fail the run.
 */
import net from 'node:net';

const KEY = Symbol.for('kiln.loopbackGuard');
const refused = globalThis.__kilnLoopbackRefused ??= [];

/** Loopback hosts only: 127.0.0.0/8, ::1 and the name localhost. */
export function isLoopbackHost(host) {
  const h = String(host ?? 'localhost').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

if (!net.Socket.prototype[KEY]) {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    // net.connect hands over its normalised arguments as an array; direct callers pass (options) or (port, host) or (path).
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    let host, unix = false;
    if (first && typeof first === 'object') { host = first.host; unix = typeof first.path === 'string' && first.path !== ''; }
    else if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) host = typeof args[1] === 'string' ? args[1] : undefined;
    else if (typeof first === 'string') unix = true;
    if (!unix && !isLoopbackHost(host)) {
      const target = `${host}:${first && typeof first === 'object' ? first.port : first}`;
      refused.push(target);
      process.stderr.write(`[kiln loopback guard] refused a connection to ${target}\n`);
      const error = Object.assign(new Error(`Kiln's local Cloud test allows loopback connections only (refused ${target}).`), { code: 'KILN_LOOPBACK_ONLY' });
      process.nextTick(() => this.destroy(error));
      return this;
    }
    return connect.apply(this, args);
  };
  Object.defineProperty(net.Socket.prototype, KEY, { value: true });
}
