/**
 * A CloudTransport (packages/cloud/transport.ts) for tests: the desktop's real Cloud service talking to the real Convex functions
 * on convex-test, instead of a deployment. It behaves like Convex where the service depends on it:
 *
 * - `call` is unauthenticated; `query`, `mutation` and `watch` run as the device whose token the fetcher returned, after the token
 *   is verified like Convex verifies custom JWTs (tests/cloud-fixture.ts `asToken`).
 * - Live queries re-run after every mutation from any transport or test (`cloud.settle()`), and report errors to `onError`,
 *   so a revocation reaches an open subscription.
 * - A transport can go offline: calls fail, live queries pause, and on reconnect the session is fetched again.
 *
 * Every call is recorded per transport, so tests can prove that a signed-out or unconfigured desktop makes none, can be held
 * back (`gate`) to reproduce a race, and can have its answer lost after the backend did the work (`lose`).
 */
import { makeFunctionReference } from 'convex/server';
import { asToken, type Backend } from './cloud-fixture';
import type { CallKind, CloudTransport, TokenFetcher } from '../packages/cloud/transport';

type Watch = { name: string; args: Record<string, unknown>; onValue: (value: unknown) => void; onError: (error: Error) => void; last: string | undefined; closed: boolean };
type Caller = Pick<Backend, 'query' | 'mutation' | 'action'>;
const run = (caller: Caller, kind: CallKind, name: string, args: Record<string, unknown>) => (caller[kind] as any)(makeFunctionReference<any>(name), args) as Promise<unknown>;

export class TestCloud {
  readonly transports: TestTransport[] = [];
  /** Runs before every call of every transport: a test can hold a named call back (or fail it) to reproduce races. */
  gate: ((name: string) => Promise<void>) | null = null;
  /**
   * Runs after a call or mutation reached the backend and committed, with its answer: returning true loses the answer on the way
   * back, as a dropped connection would. The caller sees a network error although the backend changed.
   */
  lose: ((name: string, result: unknown) => boolean) | null = null;
  constructor(readonly t: Backend) {}
  /** The factory handed to CloudService. Records which URL each transport was made for. */
  readonly factory = (url: string): CloudTransport => { const transport = new TestTransport(this, url); this.transports.push(transport); return transport; };
  /** Re-runs every live query of every open transport (Convex does this whenever data they read changes). */
  async settle(rounds = 4) {
    for (let i = 0; i < rounds; i++) {
      for (const transport of this.transports) await transport.rerun();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
  get calls() { return this.transports.flatMap(t => t.calls); }
}

export class TestTransport implements CloudTransport {
  readonly calls: { kind: string; name: string }[] = [];
  private watches: Watch[] = [];
  private fetcher: TokenFetcher | null = null;
  private onAuth: ((authenticated: boolean) => void) | null = null;
  private identity: Caller | null = null;
  private connection: ((connected: boolean) => void)[] = [];
  online = true;
  closed = false;
  constructor(private cloud: TestCloud, readonly url: string) {}

  private ensureOnline() { if (!this.online || this.closed) throw new Error('fetch failed: network unreachable'); }
  async call(kind: CallKind, name: string, args: Record<string, unknown>) {
    this.calls.push({ kind, name }); this.ensureOnline();
    await this.cloud.gate?.(name); this.ensureOnline();
    const result = await run(this.cloud.t, kind, name, args);
    if (kind === 'mutation') void this.cloud.settle(1);
    return this.answer(name, result);
  }
  async query(name: string, args: Record<string, unknown>) {
    this.calls.push({ kind: 'query', name }); this.ensureOnline();
    await this.cloud.gate?.(name); this.ensureOnline();
    return run(this.identity ?? this.cloud.t, 'query', name, args);
  }
  async mutation(name: string, args: Record<string, unknown>) {
    this.calls.push({ kind: 'mutation', name }); this.ensureOnline();
    await this.cloud.gate?.(name); this.ensureOnline();
    const result = await run(this.identity ?? this.cloud.t, 'mutation', name, args);
    void this.cloud.settle(1);
    return this.answer(name, result);
  }
  /** The answer as it reaches the caller, unless the test loses it (`TestCloud.lose`). */
  private answer(name: string, result: unknown) {
    if (this.cloud.lose?.(name, result)) throw new Error('fetch failed: the connection was reset');
    return result;
  }
  watch(name: string, args: Record<string, unknown>, onValue: (value: unknown) => void, onError: (error: Error) => void) {
    const watch: Watch = { name, args, onValue, onError, last: undefined, closed: false };
    this.watches.push(watch);
    queueMicrotask(() => void this.runWatch(watch));
    return () => { watch.closed = true; this.watches = this.watches.filter(w => w !== watch); };
  }
  setAuth(fetcher: TokenFetcher, onChange: (authenticated: boolean) => void) {
    this.fetcher = fetcher; this.onAuth = onChange;
    void this.authenticate(false);
  }
  onConnection(callback: (connected: boolean) => void) {
    this.connection.push(callback); callback(this.online && !this.closed);
    return () => { this.connection = this.connection.filter(c => c !== callback); };
  }
  async close() { this.closed = true; this.watches = []; this.identity = null; }

  /** What Convex does when it (re)connects: ask for a token, verify it, then run the live queries as that identity. */
  async authenticate(force: boolean) {
    if (!this.fetcher || !this.online || this.closed) return;
    const token = await this.fetcher({ forceRefreshToken: force });
    if (this.closed) return;
    try { this.identity = token ? await asToken(this.cloud.t, token) : null; } catch { this.identity = null; }
    this.onAuth?.(Boolean(this.identity));
    await this.rerun();
  }
  async rerun() { for (const watch of [...this.watches]) await this.runWatch(watch); }
  private async runWatch(watch: Watch) {
    if (watch.closed || !this.online || this.closed) return;
    // Convex runs subscriptions as the connection's identity; before a session exists they run unauthenticated.
    try {
      const value = await run(this.identity ?? this.cloud.t, 'query', watch.name, watch.args);
      const serial = JSON.stringify(value);
      if (serial !== watch.last && !watch.closed) { watch.last = serial; watch.onValue(value); }
    } catch (error) {
      const serial = `error:${(error as { data?: { code?: string } }).data?.code ?? String(error)}`;
      if (serial !== watch.last && !watch.closed) { watch.last = serial; watch.onError(error as Error); }
    }
  }
  /** Convex also reports changes to in-flight requests without changing the socket or refreshing auth. */
  connectionNotice() {
    const callbacks = [...this.connection], online = this.online;
    return () => { for (const callback of callbacks) callback(online); };
  }
  notifyConnection() { this.connectionNotice()(); }
  /** Drops or restores the connection. On restore, Convex re-sends the session (a new one if asked) and re-runs subscriptions. */
  async setOnline(online: boolean) {
    this.online = online;
    this.notifyConnection();
    if (online) await this.authenticate(true);
  }
}
