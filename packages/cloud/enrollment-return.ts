/** One sign-in, one IPv4 loopback socket. Nothing from the URL or POST is reflected in the page. */
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';

const script = `(async () => {
  const ticket = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  const title = document.getElementById('title');
  const message = document.getElementById('message');
  try {
    if (/^[a-zA-Z0-9_-]{43}$/.test(ticket)) {
      const result = await fetch(location.pathname, {
        method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket })
      });
      if (result.ok) {
        title.textContent = 'Finish in Kiln';
        message.textContent = 'Confirm your account in the app. You can close this tab.';
        return;
      }
    }
  } catch {}
  title.textContent = 'Couldn’t return to Kiln';
  message.textContent = 'Go back to Kiln and try again or choose “Use a code instead”.';
})();`;
const style = `:root{color-scheme:dark;background:#141418;color:#ececf1;font:16px/1.5 system-ui,sans-serif}
body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center}
main{padding:clamp(1rem,5vh,3rem) 1.25rem;text-align:center;text-wrap:balance}
header{display:flex;align-items:center;justify-content:center;gap:.5rem;font-weight:600}
svg{width:2rem;background:#1f1c18;border-radius:.55rem}
h1{margin:clamp(1rem,4vh,2rem) 0 .5rem;font-size:clamp(1.5rem,5vw,2rem);line-height:1.2;letter-spacing:-.03em}
p{max-width:36ch;margin:auto;color:#c3c3cd}`;
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Kiln Cloud</title><style>${style}</style><main><header>
<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M8 25V16a8 8 0 0 1 16 0v9z" fill="#f6efe3"/><path d="M13 25v-5.5a3 3 0 0 1 6 0V25z" fill="#e8892b"/></svg>Kiln Cloud</header>
<div role="status" aria-atomic="true"><h1 id="title">Returning to Kiln…</h1><p id="message"></p></div>
<noscript>Enable JavaScript or choose “Use a code instead” in Kiln.</noscript></main><script>${script}</script></html>`;
const hash = (text: string) => createHash('sha256').update(text).digest('base64');
const headers = {
  'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(style)}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin', Connection: 'close',
};

async function readTicket(req: IncomingMessage) {
  // The browser sends a small, fixed-length JSON body. Reject chunked uploads, duplicate keys and extra fields.
  const size = Number(req.headers['content-length']);
  if (!size || size > 128 || req.headers['transfer-encoding']) return;
  let body = '';
  for await (const chunk of req) body += chunk.toString('latin1');
  // Two unused bits in the last base64url character of a 32-byte ticket must be zero.
  if (/[^\t\n\r\x20-\x7e]/.test(body)) return;
  return /^\s*\{\s*"ticket"\s*:\s*"([a-zA-Z0-9_-]{42}[AEIMQUYcgkosw048])"\s*\}\s*$/.exec(body)?.[1];
}

/** Only a successful signed inspection spends the listener. Its continuation runs after answering the browser. */
export async function listenForEnrollment(signal: AbortSignal, inspect: (ticket: string) => Promise<(() => void) | undefined>) {
  signal.throwIfAborted();
  const state = randomBytes(32).toString('base64url'), path = '/kiln/return/' + state;
  let host = '', pending = 0, checking = Promise.resolve();
  const server = createServer({ maxHeaderSize: 8192 }, async (req, res) => {
    const reject = () => res.writeHead(404, headers).end();
    const fields = req.headersDistinct;
    if (!server.listening || req.socket.remoteAddress !== '127.0.0.1' || req.url !== path ||
        fields.host?.length !== 1 || fields.host[0] !== host ||
        (fields.origin && (fields.origin.length !== 1 || fields.origin[0] !== 'http://' + host))) return reject();
    if (req.method === 'GET' && !req.headers['transfer-encoding'] && !Number(req.headers['content-length'])) {
      return res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    }
    if (req.method !== 'POST' || !fields.origin || fields['content-type']?.length !== 1 ||
        fields['content-type'][0] !== 'application/json') return reject();
    const ticket = await readTicket(req).catch(() => undefined);
    if (!ticket || pending >= server.maxConnections || !server.listening) return reject();
    // A well-formed but bogus ticket may already be in flight. Serialize inspections so the next
    // browser can still return and only the first verified ticket can reach the native prompt.
    pending++;
    checking = checking.then(async () => {
      if (!server.listening || res.destroyed) return;
      const accept = await inspect(ticket);
      if (!accept || !server.listening || res.destroyed) { reject(); return; }
      server.close();
      res.once('finish', () => server.closeAllConnections());
      res.writeHead(204, headers).end();
      accept();
    }).catch(() => { res.destroy(); }).finally(() => { pending--; });
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  server.on('connection', socket => {
    const deadline = setTimeout(() => socket.destroy(), 20_000);
    socket.once('close', () => clearTimeout(deadline));
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  const close = () => { server.close(); server.closeAllConnections(); };
  signal.addEventListener('abort', close, { once: true });
  server.once('close', () => signal.removeEventListener('abort', close));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal });
    const address = server.address();
    if (!address || typeof address === 'string' || address.port < 1024) throw new Error('No loopback port available.');
    host = '127.0.0.1:' + address.port;
    server.unref();
    return { port: address.port, state };
  } catch (error) { close(); throw error; }
}
