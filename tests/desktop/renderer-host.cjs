/**
 * A bare Electron window for renderer tests (cloud-details.spec.ts): the built renderer (KILN_RENDERER_DIR, default dist/renderer)
 * served at kiln://app like the real app, with no preload, backend or Kiln Cloud. The test gives the page its `window.kiln` bridge
 * (Playwright's exposeFunction and an init script) before opening kiln://app/index.html, and answers every call itself.
 *
 * Any request that would leave the window (http, https, ws, a file outside the renderer…) is cancelled and recorded in
 * `globalThis.blockedRequests`, so a test can assert that nothing tried to reach the network.
 */
const { app, BrowserWindow, net, protocol, session } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

protocol.registerSchemesAsPrivileged([{ scheme: 'kiln', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
if (process.env.KILN_HOST_DATA) app.setPath('userData', process.env.KILN_HOST_DATA);
globalThis.blockedRequests = [];

app.whenReady().then(() => {
  const root = path.resolve(process.env.KILN_RENDERER_DIR || path.join(__dirname, '..', '..', 'dist', 'renderer'));
  protocol.handle('kiln', request => {
    const url = new URL(request.url), file = path.resolve(root, '.' + decodeURIComponent(url.pathname));
    if (url.host !== 'app' || !file.startsWith(root + path.sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).href);
  });
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    // The kiln: handler itself reads the renderer's files through file: URLs, and nothing else.
    const allowed = /^(kiln|data|blob|about|devtools|chrome|chrome-extension):/.test(details.url) || details.url.startsWith(pathToFileURL(root).href + '/');
    if (!allowed) globalThis.blockedRequests.push(details.url);
    callback({ cancel: !allowed });
  });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  const window = new BrowserWindow({ width: 1440, height: 940, backgroundColor: '#17171d', webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  void window.loadURL('about:blank');
});
app.on('window-all-closed', () => app.quit());
