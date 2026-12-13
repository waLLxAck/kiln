/** Canonical origins shared by the desktop, account site, guest page and plain Node build scripts. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

// URL accepts empty labels, wildcards and punctuation that would change the meaning of the guest page's CSP.
// Require DNS labels, including for local names. A terminal dot would also bypass the suffix checks below.
const hostName = host => host.length <= 253 && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));

/** Hosts a public build must not point at: localhost names, IP literals and single-label names. */
function localHost(hostname) {
  return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(hostname) || !hostname.includes('.');
}

/**
 * Checks one configured address. `convex` adds the Convex deployment's own rule; `publicBuild` refuses local hosts.
 * Returns the origin, or the kind of problem.
 */
export function checkCloudOrigin(value, { publicBuild = false, convex = false } = {}) {
  if (value === undefined || value === null || value === '') return { problem: 'missing' };
  if (typeof value !== 'string') return { problem: 'malformed' };
  let url;
  try { url = new URL(value); } catch { return { problem: 'malformed' }; }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) return { problem: 'scheme' };
  if (url.username || url.password) return { problem: 'credentials' };
  if (value !== url.origin || url.port === '0' || (!url.hostname.startsWith('[') && !hostName(url.hostname))) return { problem: 'not-origin' };
  if (publicBuild && localHost(url.hostname)) return { problem: 'local' };
  if (convex && (url.hostname === 'convex.site' || url.hostname.endsWith('.convex.site'))) return { problem: 'convex-site' };
  return { origin: url.origin };
}

/** Only Convex's standard hosts and adjacent local ports have a predictable HTTP actions origin. */
export function cloudHttpOrigin(convexUrl, httpUrl) {
  if (checkCloudOrigin(convexUrl, { convex: true }).problem) return null;
  if (httpUrl !== undefined) return checkCloudOrigin(httpUrl).origin ?? null;
  const url = new URL(convexUrl);
  if (url.protocol === 'https:' && url.hostname.endsWith('.convex.cloud') && !url.port) {
    return `https://${url.hostname.slice(0, -'.convex.cloud'.length)}.convex.site`;
  }
  if (url.protocol === 'http:' && LOOPBACK.has(url.hostname) && url.port && Number(url.port) < 65535) {
    url.port = String(Number(url.port) + 1);
    return url.origin;
  }
  return null;
}
