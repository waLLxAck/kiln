/**
 * How the Cloud service reaches Convex. The service speaks only these few verbs, so tests can run it against the real Convex
 * functions in convex-test (tests/cloud-transport.ts) and the desktop against a deployment, with the same code in between.
 *
 * Function names are fixed strings in packages/cloud/service.ts; nothing here takes a name from the renderer.
 */
import { checkCloudOrigin } from './origins.mjs';
import { ConvexClient, ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { ConvexError } from 'convex/values';

export type TokenFetcher = (args: { forceRefreshToken: boolean }) => Promise<string | null | undefined>;
export type CallKind = 'query' | 'mutation' | 'action';
export interface CloudTransport {
  /**
   * Calls without a device session, over plain HTTPS: enrollment (`enrollment:start` is an action) and session challenges. They
   * never wait on the live connection, which pauses while it fetches a token, so the token fetcher can use them.
   */
  call(kind: CallKind, name: string, args: Record<string, unknown>): Promise<unknown>;
  /** Calls as this device, over the live connection (opened on first use). */
  mutation(name: string, args: Record<string, unknown>): Promise<unknown>;
  query(name: string, args: Record<string, unknown>): Promise<unknown>;
  /** A live query: `onValue` runs with every new result, `onError` when the query fails (for example once the device is revoked). */
  watch(name: string, args: Record<string, unknown>, onValue: (value: unknown) => void, onError: (error: Error) => void): () => void;
  /** Device sessions: the fetcher is asked for a token whenever Convex needs one (connect, reconnect, expiry). */
  setAuth(fetcher: TokenFetcher, onChange: (authenticated: boolean) => void): void;
  /** Whether the live connection is up, now and whenever it changes. */
  onConnection(callback: (connected: boolean) => void): () => void;
  close(): Promise<void>;
}

/** The `code` of an error thrown by Kiln's Convex functions (convex/lib/access.ts `fail`), or null for anything else. */
export function cloudErrorCode(error: unknown): string | null {
  if (error instanceof ConvexError && error.data && typeof error.data === 'object' && typeof (error.data as { code?: unknown }).code === 'string') return (error.data as { code: string }).code;
  // Errors from a live query arrive as plain errors carrying the same data.
  const data = (error as { data?: unknown } | null)?.data;
  if (data && typeof data === 'object' && typeof (data as { code?: unknown }).code === 'string') return (data as { code: string }).code;
  return null;
}
/** A message fit to show: Kiln's own error messages as written, anything else (network, server internals) as a generic line. */
export function cloudErrorMessage(error: unknown): string {
  const data = error instanceof ConvexError ? error.data : (error as { data?: unknown } | null)?.data;
  if (data && typeof data === 'object' && typeof (data as { message?: unknown }).message === 'string') return (data as { message: string }).message.slice(0, 300);
  return 'Kiln Cloud could not be reached. Kiln keeps working on this machine and tries again.';
}

/**
 * The live connection's session handling. Convex asks the token fetcher for a session when it connects, and forced
 * (`forceRefreshToken: true`) when the server refused one or shortly before the one it holds expires.
 *
 * Only forced requests reach the desktop's fetcher (`deviceSessions`). Convex's first, cache-only request (`forceRefreshToken`
 * false) is answered "none" here, so Convex goes straight to its fresh-token path: it opens one device session (one signed
 * challenge), and once the server confirms it, schedules the renewal from the token's own lifetime (`exp - iat`) minus its
 * leeway. The cached-token path is never used: Convex 1.51 times a cached token's renewal from a clock-skew estimate whose
 * client time counts from when the process started (browser/sync/web_socket_manager.ts `monotonicMillis`), so a desktop that
 * connected minutes after starting renewed minutes late, after its session had already expired. `refreshLeewaySeconds` is
 * Convex's default unless a test shortens the wait.
 */
export type LiveOptions = { refreshLeewaySeconds?: number };
/** What Convex is handed as its token fetcher: forced requests go to `fetcher`, cache-only ones are answered "none". */
export const deviceSessions = (fetcher: TokenFetcher): TokenFetcher => async args => args.forceRefreshToken ? fetcher({ forceRefreshToken: true }) : null;

/** Convex also publishes in-flight request counts. A mutation must never look like a reconnect to its own caller. */
export function watchSocket(client: Pick<ConvexClient, 'connectionState' | 'subscribeToConnectionState'>, callback: (connected: boolean) => void) {
  let connected = client.connectionState().isWebSocketConnected, stopped = false;
  callback(connected);
  const unsubscribe = client.subscribeToConnectionState(state => {
    if (stopped || state.isWebSocketConnected === connected) return;
    connected = state.isWebSocketConnected;
    callback(connected);
  });
  return () => { stopped = true; unsubscribe(); };
}

export function convexTransport(url: string, options: LiveOptions = {}): CloudTransport {
  if (checkCloudOrigin(url, { convex: true }).problem) throw new Error('Invalid Kiln Cloud API origin.');
  // Bound the lifetime of enrollment and session proofs, including when the person cancels mid-request.
  // Never follow redirects or forward server diagnostics containing arguments to the desktop console.
  const closed = new AbortController();
  const http = new ConvexHttpClient(url, { logger: false, fetch: (input, init) => fetch(input, {
    ...init, redirect: 'error', credentials: 'omit', cache: 'no-store',
    signal: AbortSignal.any([closed.signal, AbortSignal.timeout(15_000)]),
  }) });
  let live: ConvexClient | null = null;
  const client = () => live ??= new ConvexClient(url, { unsavedChangesWarning: false, ...(options.refreshLeewaySeconds === undefined ? {} : { authRefreshTokenLeewaySeconds: options.refreshLeewaySeconds }) });
  return {
    call: (kind, name, args) => kind === 'query' ? http.query(makeFunctionReference<'query'>(name), args) : kind === 'mutation' ? http.mutation(makeFunctionReference<'mutation'>(name), args) : http.action(makeFunctionReference<'action'>(name), args),
    query: (name, args) => client().query(makeFunctionReference<'query'>(name), args),
    mutation: (name, args) => client().mutation(makeFunctionReference<'mutation'>(name), args),
    watch(name, args, onValue, onError) {
      const unsubscribe = client().onUpdate(makeFunctionReference<'query'>(name), args, onValue, onError);
      return () => unsubscribe();
    },
    setAuth: (fetcher, onChange) => client().setAuth(deviceSessions(fetcher), onChange),
    onConnection: callback => watchSocket(client(), callback),
    close: async () => { closed.abort(); await live?.close(); live = null; },
  };
}
