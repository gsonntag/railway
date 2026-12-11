const { app, BrowserWindow, net, protocol, session } = require('electron');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const origin = 'railyard://workspace';
const contentPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
protocol.registerSchemesAsPrivileged([{ scheme: 'railyard', privileges: { standard: true, secure: true } }]);

function serveBundle(browserSession) {
  const dist = join(app.getAppPath(), 'dist');
  const assets = join(dist, 'assets');
  const files = new Map([['/', join(dist, 'index.html')]]);
  for (const file of readdirSync(assets, { withFileTypes: true })) {
    if (file.isFile()) files.set(`/assets/${file.name}`, join(assets, file.name));
  }
  browserSession.protocol.handle('railyard', async ({ url, method }) => {
    const { protocol, host, pathname, username, password, search } = new URL(url);
    const path = files.get(pathname);
    if (method !== 'GET' || protocol !== 'railyard:' || host !== 'workspace' || username || password || search || !path) {
      return new Response(null, { status: 404 });
    }
    const response = await net.fetch(pathToFileURL(path).href);
    const headers = new Headers(response.headers);
    headers.set('Content-Security-Policy', contentPolicy);
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(response.body, { status: response.status, headers });
  });
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  browserSession.setPermissionCheckHandler(() => false);
}

function createWindow() {
  const window = new BrowserWindow({
    title: 'Railyard',
    useContentSize: true,
    width: 1280,
    height: 800,
    backgroundColor: '#1a1b1e',
    show: false,
    webPreferences: {
      partition: 'railyard-preview',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    },
  });
  const [width, height] = window.getSize();
  const [contentWidth, contentHeight] = window.getContentSize();
  window.setMinimumSize(850 + width - contentWidth, 560 + height - contentHeight);
  window.webContents.on('will-frame-navigate', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.once('ready-to-show', () => window.show());
  return window.loadURL(`${origin}/`);
}

app.whenReady().then(async () => {
  serveBundle(session.fromPartition('railyard-preview'));
  await createWindow();
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) createWindow().catch(fail);
  });
}).catch(fail);

function fail(error) {
  console.error('Could not launch Railyard:', error);
  app.exit(1);
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
