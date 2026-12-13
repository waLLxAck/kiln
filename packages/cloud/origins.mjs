/**
 * Kiln Cloud's configured addresses, checked by one set of rules wherever they enter Kiln: when the desktop build records them
 * (scripts/build.mjs), when the account site is built (apps/account/vite.config.ts) and when the desktop reads them at run time
 * (apps/desktop/cloud-config.ts). Plain JavaScript so plain `node` can run the build script with it; types in origins.d.mts.
 *
 * A configured address is exactly an origin, `https://host[:port]` as the URL standard writes it: no user name or password,
 * path, trailing slash, query or fragment, and no spelling the parser would change (upper case, a default port, spaces).
 * `http://` is accepted only for localhost, 127.0.0.1 and [::1] (a local Convex backend and account site during development
 * and tests). A public build (`KILN_PUBLIC_BUILD=1`) accepts public host names only: no localhost, IP addresses or single-label
 * names.
 *
 * Every refusal names the variable and the kind of problem and never repeats the value, which may hold a credential.
 */

import { checkCloudOrigin, cloudHttpOrigin } from '../protocol/origins.mjs';
export { checkCloudOrigin, cloudHttpOrigin };

/** What follows the variable's name in a refusal. None of these repeats the value. */
const PROBLEMS = {
  missing: 'is not set',
  malformed: 'is not a URL',
  scheme: 'must start with https:// (http:// is accepted only for localhost, 127.0.0.1 or [::1] in a local build)',
  credentials: 'must not contain a user name or password',
  'not-origin': 'must be exactly an origin, like https://example.com: lower case, with no path, trailing slash, query, fragment or default port',
  local: 'must name a public host in a public build (KILN_PUBLIC_BUILD=1): localhost, IP addresses and single-label names are for local builds only',
  'convex-site': "is the deployment's HTTP actions address (.convex.site): use its .convex.cloud address",
};

/** A refusal of a configured value. Its message names the variable, never the value. */
export class CloudConfigError extends Error {
  constructor(message) { super(message); this.name = 'CloudConfigError'; }
}

const refuse = (variable, problem) => new CloudConfigError(`${variable} ${PROBLEMS[problem]}.`);
const set = value => value !== undefined && value !== '';

function actionsOrigin(convexUrl, httpUrl, publicBuild, variable) {
  if (httpUrl !== undefined) {
    const result = checkCloudOrigin(httpUrl, { publicBuild });
    if (result.problem) throw refuse(variable, result.problem);
    return result.origin;
  }
  const derived = cloudHttpOrigin(convexUrl);
  if (!derived) throw new CloudConfigError(`${variable} is required for this API origin. Use the deployment’s HTTP actions origin.`);
  return derived;
}

/** Resolve once before constructing services. A malformed explicit origin never falls back to a guess. */
export function resolveCloudConfig(source, { publicBuild = false } = {}) {
  const convex = checkCloudOrigin(source.convexUrl, { publicBuild, convex: true });
  const account = checkCloudOrigin(source.accountUrl, { publicBuild });
  if (convex.problem || account.problem) throw new CloudConfigError([
    convex.problem && refuse('KILN_CLOUD_CONVEX_URL', convex.problem).message, account.problem && refuse('KILN_CLOUD_ACCOUNT_URL', account.problem).message,
  ].filter(Boolean).join(' '));
  const httpUrl = actionsOrigin(convex.origin, source.httpUrl, publicBuild, 'KILN_CLOUD_HTTP_URL');
  return Object.freeze({ convexUrl: convex.origin, httpUrl, accountUrl: account.origin });
}

/** The build records only the configured values. Custom API domains need an explicit HTTP actions origin. */
export function recordedCloudConfig(env) {
  const convexUrl = env.KILN_CLOUD_CONVEX_URL, accountUrl = env.KILN_CLOUD_ACCOUNT_URL, httpUrl = env.KILN_CLOUD_HTTP_URL;
  if (!set(convexUrl) && !set(accountUrl) && !set(httpUrl)) return null;
  if (!set(convexUrl) && !set(accountUrl)) throw new CloudConfigError('KILN_CLOUD_HTTP_URL requires KILN_CLOUD_CONVEX_URL and KILN_CLOUD_ACCOUNT_URL.');
  if (!set(convexUrl) || !set(accountUrl)) {
    const [present, absent] = set(convexUrl) ? ['KILN_CLOUD_CONVEX_URL', 'KILN_CLOUD_ACCOUNT_URL'] : ['KILN_CLOUD_ACCOUNT_URL', 'KILN_CLOUD_CONVEX_URL'];
    throw new CloudConfigError(`${present} is set but ${absent} is not. Set both for a build with Kiln Cloud, or neither for one without.`);
  }
  const source = { convexUrl, accountUrl, ...(set(httpUrl) ? { httpUrl } : {}) };
  resolveCloudConfig(source, { publicBuild: env.KILN_PUBLIC_BUILD === '1' });
  return source;
}

/** The only `VITE_` variables the account site reads, and Vite's own. Anything else could end up in the published page. */
const ACCOUNT_VARIABLES = new Set(['VITE_CLERK_PUBLISHABLE_KEY', 'VITE_CONVEX_URL', 'VITE_CONVEX_HTTP_URL', 'VITE_USER_NODE_ENV']);

/** Clerk's publishable key: `pk_test_` or `pk_live_` and the base64 of its Frontend API host followed by `$`. */
function publishableKey(value) {
  const match = /^pk_(?:test|live)_([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return false;
  try { return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\$$/i.test(atob(match[1])); } catch { return false; }
}

/**
 * The account site's build-time values (`VITE_` variables, as Vite's loadEnv gives them) once they're safe to put in a public
 * page. The values are optional: without VITE_CONVEX_URL the site shows how to configure it, and a guest-only site (share links)
 * needs no Clerk key. Throws CloudConfigError for an unusable address, anything but a Clerk publishable key, or any other
 * `VITE_` variable, before Vite writes a file.
 */
export function accountSiteConfig(env, { publicBuild = false } = {}) {
  const unexpected = Object.keys(env).filter(name => name.startsWith('VITE_') && !ACCOUNT_VARIABLES.has(name)).sort();
  if (unexpected.length) throw new CloudConfigError(`The account site reads only VITE_CLERK_PUBLISHABLE_KEY, VITE_CONVEX_URL and VITE_CONVEX_HTTP_URL, but ${unexpected.join(', ')} ${unexpected.length > 1 ? 'are' : 'is'} also set. Remove ${unexpected.length > 1 ? 'them' : 'it'}: every VITE_ variable can end up in the published page.`);
  const config = {};
  if (set(env.VITE_CONVEX_URL)) {
    const convexUrl = checkCloudOrigin(env.VITE_CONVEX_URL, { publicBuild, convex: true });
    if (convexUrl.problem) throw refuse('VITE_CONVEX_URL', convexUrl.problem);
    config.convexUrl = convexUrl.origin;
    const httpUrl = actionsOrigin(config.convexUrl, set(env.VITE_CONVEX_HTTP_URL) ? env.VITE_CONVEX_HTTP_URL : undefined, publicBuild, 'VITE_CONVEX_HTTP_URL');
    if (set(env.VITE_CONVEX_HTTP_URL)) config.httpUrl = httpUrl;
  } else if (set(env.VITE_CONVEX_HTTP_URL)) throw new CloudConfigError('VITE_CONVEX_HTTP_URL requires VITE_CONVEX_URL.');
  const key = env.VITE_CLERK_PUBLISHABLE_KEY;
  if (set(key)) {
    if (/sk_(?:test|live)_/.test(key)) throw new CloudConfigError('VITE_CLERK_PUBLISHABLE_KEY holds a Clerk secret key (sk_…). It must never go into the account site, where anyone can read it: use the publishable key (pk_…), and rotate the secret key if it was shared.');
    if (!publishableKey(key)) throw new CloudConfigError('VITE_CLERK_PUBLISHABLE_KEY is not a Clerk publishable key (pk_test_… or pk_live_…, as the Clerk dashboard shows it).');
    config.clerkKey = key;
  }
  return config;
}
