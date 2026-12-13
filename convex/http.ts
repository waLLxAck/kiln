/** The device session issuer's public key, fetched by Convex to verify device tokens (auth.config.ts). */
import { httpRouter } from 'convex/server';
import { httpAction } from './_generated/server';
import { publicJwks } from './lib/jwt';
import { releaseRoutes } from './releaseHttp';
import { shareRoutes } from './shareHttp';

const http = httpRouter();
http.route({
  path: '/.well-known/jwks.json',
  method: 'GET',
  handler: httpAction(async () => {
    try { return new Response(JSON.stringify(publicJwks()), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } }); }
    catch { return new Response(JSON.stringify({ keys: [] }), { status: 503, headers: { 'Content-Type': 'application/json' } }); }
  }),
});
// Release parts: authenticated upload and private download (releaseHttp.ts).
for (const route of releaseRoutes) http.route(route);
// Guest share parts: owners upload with a device token, guests download with the link's capability (shareHttp.ts).
for (const route of shareRoutes) http.route(route);
export default http;
