/** Types for loopback-guard.mjs (plain JavaScript so plain `node --import` can load it in the Convex CLI processes). */
export function isLoopbackHost(host: unknown): boolean;
declare global {
  // Every connection the guard refused in this process, as `host:port`.
  // eslint-disable-next-line no-var
  var __kilnLoopbackRefused: string[] | undefined;
}
