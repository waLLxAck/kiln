/**
 * Two issuers, never mixed (lib/access.ts tells them apart by `iss`):
 * - People: Clerk, through Clerk's Convex integration (audience `convex`). Convex drops Clerk's `fva` claim from the identity,
 *   so sensitive actions check a fresh session token themselves (lib/clerk.ts).
 * - Devices: this deployment's own ES256 issuer (sessions.ts), audience `kiln-device`, keys at /.well-known/jwks.json.
 *
 * `CLERK_JWT_ISSUER_DOMAIN` must be set before functions can be pushed: Convex refuses a push whose auth config reads an unset
 * variable (AuthConfigMissingEnvironmentVariable), and it cannot be tested for without reading it (`in process.env` is always
 * false here, which would silently drop the provider). The auth configuration is evaluated at push time, so push again after
 * changing it. On a new deployment, the first `npx convex dev` creates the deployment and then stops with that message; set the
 * variable and push again (docs/KILN_CLOUD_SETUP.md, "2. Convex").
 */
import type { AuthConfig } from 'convex/server';

const trim = (value: string | undefined) => (value ?? '').trim().replace(/\/+$/, '');
const site = trim(process.env.CONVEX_SITE_URL);

export default {
  providers: [
    { domain: trim(process.env.CLERK_JWT_ISSUER_DOMAIN), applicationID: 'convex' },
    { type: 'customJwt', applicationID: 'kiln-device', issuer: `${site}/device`, jwks: `${site}/.well-known/jwks.json`, algorithm: 'ES256' },
  ],
} satisfies AuthConfig;
