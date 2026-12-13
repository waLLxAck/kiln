import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { shareSiteUrl } from '../../packages/protocol/shares';
import { CloudConfigError, accountSiteConfig } from '../../packages/cloud/origins.mjs';

/**
 * The Kiln Cloud account site (docs/KILN_CLOUD_SETUP.md, "3. Account site"). A static single-page app, hosted on HTTPS at the root
 * of its own origin. /share/ must serve share/index.html before any fallback, and only other paths fall back to index.html, so
 * Kiln's fixed link /enroll?request=… opens the approval page. A host that rewrites /share/ to index.html opens share links in
 * the signed-in site, with Clerk's scripts and without the guest page's Content Security Policy.
 *
 * /share/ is a second, standalone entry (share/index.html, docs/KILN_CLOUD_SHARING.md), the guest page for share links. It loads
 * no Clerk, no React and nothing third-party, and a built copy carries a Content Security Policy that lets it reach only this
 * site's own files and the configured Kiln Cloud deployment. The host must add nothing to it either (no analytics, injected
 * scripts or fonts), and must send the headers in KILN_CLOUD_SETUP.md, since a meta tag can't forbid framing.
 *
 * These build-time values end up in public JavaScript, so they're checked before Vite writes or serves anything
 * (packages/cloud/origins.mjs): VITE_CONVEX_URL and the optional VITE_CONVEX_HTTP_URL must be exactly an HTTPS origin (http:// for loopback only, and no local host
 * at all with KILN_PUBLIC_BUILD=1), VITE_CLERK_PUBLISHABLE_KEY must be a publishable key, and no other VITE_ variable may be
 * set. A custom API requires its HTTP actions origin: no VITE_CONVEX_URL builds the "not configured" page, and a guest-only site needs no Clerk key.
 * A refusal names the variable, never its value.
 */
function shareCsp(convexUrl: string | undefined, httpUrl: string | undefined): Plugin {
  return {
    name: 'kiln-share-csp', apply: 'build',
    transformIndexHtml(html, context) {
      if (!context.path.endsWith('/share/index.html')) return html;
      if (!html.includes('<!--KILN_SHARE_CSP-->')) throw new Error('Missing guest page Content Security Policy placeholder.');
      const origins = [...new Set([convexUrl, httpUrl].filter(Boolean))];
      const policy = [
        "default-src 'none'", "script-src 'self'", "style-src 'self'", `connect-src ${origins.join(' ') || "'none'"}`,
        "img-src 'none'", "font-src 'none'", "media-src 'none'", "frame-src 'none'", "worker-src 'none'", "manifest-src 'none'", "object-src 'none'",
        "base-uri 'none'", "form-action 'none'", "require-trusted-types-for 'script'", "trusted-types 'none'",
      ].join('; ');
      return html.replace('<!--KILN_SHARE_CSP-->', `<meta http-equiv="Content-Security-Policy" content="${policy}" />`);
    },
  };
}

export default defineConfig(({ mode }) => {
  let site: ReturnType<typeof accountSiteConfig>;
  try { site = accountSiteConfig(loadEnv(mode, import.meta.dirname, 'VITE_'), { publicBuild: process.env.KILN_PUBLIC_BUILD === '1' }); } catch (error) {
    // The message names the variable only; no cause is attached, so Vite prints nothing of the value.
    if (error instanceof CloudConfigError) throw new Error(`Account site build refused: ${error.message}`);
    throw error;
  }
  const httpUrl = site.convexUrl ? shareSiteUrl(site.convexUrl, site.httpUrl) ?? undefined : undefined;
  return {
    root: import.meta.dirname, plugins: [react(), shareCsp(site.convexUrl, httpUrl)],
    // Only expose the values we just checked. The guest bundle and its CSP must use the same origin.
    envPrefix: [],
    define: {
      'import.meta.env.VITE_CONVEX_URL': JSON.stringify(site.convexUrl ?? ''),
      'import.meta.env.VITE_CONVEX_HTTP_URL': JSON.stringify(httpUrl ?? ''),
      'import.meta.env.VITE_CLERK_PUBLISHABLE_KEY': JSON.stringify(site.clerkKey ?? ''),
    },
    build: {
      outDir: '../../dist/account', emptyOutDir: true, sourcemap: false,
      rollupOptions: { input: { main: resolve(import.meta.dirname, 'index.html'), share: resolve(import.meta.dirname, 'share/index.html') } },
    },
    server: { host: '127.0.0.1', port: 5175, strictPort: true },
  };
});
